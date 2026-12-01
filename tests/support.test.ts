import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RateLimiter } from "../src/abuse/rateLimit.js";
import { createApp } from "../src/app.js";
import { randomToken, sha256 } from "../src/auth/tokens.js";
import { SUPPORT_LIMITS, sendSupportRequest } from "../src/support/requests.js";
import { Browser, listen } from "./helpers/browser.js";
import { createTestDb, makeAccount, TEST_DATABASE_URL, type TestDb } from "./helpers/db.js";

describe.skipIf(!TEST_DATABASE_URL)("support requests", () => {
  let t: TestDb;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    t = await createTestDb({ config: { SUPPORT_EMAIL: "help@whichsitesuse.test" } });
    ({ server, base } = await listen(createApp({ config: t.config, getSnapshot: () => null, services: t.services, limiter: new RateLimiter() })));
  });
  afterAll(async () => {
    server?.close();
    await t?.drop();
  });
  beforeEach(() => {
    t.mailer.sent.length = 0;
  });

  /** Signs up through the emailed link, so the browser carries a real session. */
  async function signedIn(email: string) {
    const b = new Browser(base, `198.51.100.${Math.floor(Math.random() * 200) + 1}`);
    await b.post("/signup", { email, fp: "" });
    const link = t.mailer.sent.at(-1)!.text.match(/(http\S+\/auth\/\S+)/)![1]!;
    const path = new URL(link).pathname;
    await b.post(path, {}, path);
    t.mailer.sent.length = 0;
    return b;
  }

  const supportMails = () => t.mailer.sent.filter((m) => m.to === "help@whichsitesuse.test");

  it("gives signed-out visitors the support address and a way to sign in, with no form", async () => {
    const page = await (await new Browser(base).get("/help")).text();
    expect(page).toContain('href="mailto:help@whichsitesuse.test?subject=WhichSitesUse%20support"');
    expect(page).toContain('href="/login?next=%2Fhelp"');
    expect(page).not.toContain('action="/help"');
    // Posting without a session goes to sign-in, and sends nothing.
    const res = await new Browser(base).request("/help", { method: "POST" });
    expect(res.status).toBe(303);
    expect(supportMails()).toHaveLength(0);
  });

  it("links help from the account page and the header", async () => {
    const b = await signedIn("ana@acme-agency.com");
    const page = await (await b.get("/account")).text();
    expect(page).toContain("<h2>Need help?</h2>");
    expect(page).toContain('<a href="/help">Send us a message</a>');
    expect(page).toContain('<a href="/help">help</a>');
  });

  it("emails support from the help form with the account attached, and confirms on the page", async () => {
    const b = await signedIn("bo@acme-agency.com");
    const res = await b.post("/help", { topic: "billing", message: "My top-up didn't show up in my balance." });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/help?sent=1");
    expect(await (await b.get("/help?sent=1")).text()).toContain("Sent. We'll reply by email to <b>bo@acme-agency.com</b>.");

    const [mail] = supportMails();
    expect(mail).toMatchObject({ template: "adminAlert", subject: "[WhichSitesUse] Support: bo@acme-agency.com (Billing or credits)" });
    expect(mail!.data.subject).toBe("Support: bo@acme-agency.com (Billing or credits)");
    // Without the support template's id, it goes out as an admin alert and says who to reply to.
    expect(mail!.text).toContain("From: bo@acme-agency.com. Reply to that address");
    expect(mail!.text).toContain("Billing or credits · the help form on the account page");
    expect(mail!.text).toContain("My top-up didn't show up in my balance.");
    expect(mail!.text).toContain("- Plan: no plan");
    expect(mail!.text).toContain("- Credits: 250");
    const { rows } = await t.db.query("SELECT source, topic, status FROM support_requests");
    expect(rows).toContainEqual({ source: "portal", topic: "billing", status: "sent" });
  });

  it("keeps a too-short message on the page instead of sending it", async () => {
    const b = await signedIn("cy@acme-agency.com");
    const res = await b.post("/help", { topic: "nonsense", message: "help" });
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).toContain(`at least ${SUPPORT_LIMITS.minChars} characters`);
    expect(page).toContain(">help</textarea>");
    expect(supportMails()).toHaveLength(0);
  });

  it("sends a repeat once, and stops an account at the hourly limit", async () => {
    const { account } = await makeAccount(t.services, "di@acme.com", { credits: 5 });
    const first = await sendSupportRequest(t.services, { account, message: "The same message twice.", source: "mcp" });
    const again = await sendSupportRequest(t.services, { account, message: "The same message twice.", source: "mcp" });
    expect(again).toEqual({ id: first.id, duplicate: true });
    expect(supportMails()).toHaveLength(1);

    for (let i = 1; i < SUPPORT_LIMITS.perHour; i++) {
      await sendSupportRequest(t.services, { account, message: `Another question, number ${i}.`, source: "portal" });
    }
    await expect(sendSupportRequest(t.services, { account, message: "One more than the limit.", source: "portal" })).rejects.toMatchObject({
      code: "rate_limited",
    });
    expect(supportMails()).toHaveLength(SUPPORT_LIMITS.perHour);
  });

  it("sets Reply-To to the customer once the support template is configured", async () => {
    const { account } = await makeAccount(t.services, "ha@acme.com");
    const services = { ...t.services, config: { ...t.config, LOOPS_TEMPLATE_SUPPORT: "cm_support" } };
    await sendSupportRequest(services, { account, message: "Can I get an invoice with my VAT number?", topic: "billing", source: "portal" });
    const [mail] = supportMails();
    expect(mail).toMatchObject({ template: "support", data: { replyTo: "ha@acme.com", subject: "Support: ha@acme.com (Billing or credits)" } });
    // Each detail goes as its own array item, so the template puts it on its own line.
    expect(mail!.data).toMatchObject({
      email: "ha@acme.com",
      summary: "Billing or credits · the help form on the account page",
      message: [{ line: "Can I get an invoice with my VAT number?" }],
      errors: [{ line: "none" }],
    });
    expect((mail!.data.details as { label: string }[]).map((d) => d.label)).toEqual(["Plan", "Credits", "Trial limits", "Status", "Signed up", "Account id"]);
    expect(mail!.text).toContain("From: ha@acme.com (replying to this email reaches them)");
  });

  it("tells the person to email directly when the email can't be sent", async () => {
    const { account } = await makeAccount(t.services, "ed@acme.com");
    const send = t.mailer.send;
    t.mailer.send = async () => {
      throw new Error("Loops is down");
    };
    try {
      await expect(sendSupportRequest(t.services, { account, message: "This one won't go through.", source: "portal" })).rejects.toMatchObject({
        code: "unavailable",
        message: expect.stringContaining("help@whichsitesuse.test"),
      });
    } finally {
      t.mailer.send = send;
    }
    const { rows } = await t.db.query("SELECT status FROM support_requests WHERE account_id = $1", [account.id]);
    expect(rows).toEqual([{ status: "failed" }]);
  });

  it("lets an agent contact support over MCP with the account and client attached", async () => {
    const { account, secret } = await makeAccount(t.services, "fi@acme.com", { credits: 40, paid: true });
    await t.db.query(
      `INSERT INTO usage_events (account_id, api_key_id, operation, channel, credits, status, error_code, params)
       SELECT $1, id, 'search_sites', 'mcp', 0, 'error', 'insufficient_credits', '{}' FROM api_keys WHERE account_id = $1`,
      [account.id],
    );
    const mcp = new Client({ name: "test", version: "0.0.0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }));
    const result = await mcp.callTool({ name: "contact_support", arguments: { message: "search_sites says I'm out of credits but I just paid.", topic: "billing" } });
    await mcp.close();

    expect(result.isError).toBeFalsy();
    const body = result.structuredContent as { data: Record<string, any>; meta: { credits_used: number } };
    expect(body.meta.credits_used).toBe(0);
    expect(body.data).toMatchObject({
      sent: true,
      reply_to: "fi@acme.com",
      help: { email: "help@whichsitesuse.test", help_url: `${t.config.PUBLIC_BASE_URL}/help` },
    });
    const [mail] = supportMails();
    expect(mail!.text).toContain('Billing or credits · an agent, through the contact_support tool (API key "test")');
    expect(mail!.text).toContain("search_sites (mcp): insufficient_credits");
    expect(mail!.text).toContain("- Trial limits: no");
  });

  it("answers the REST endpoint too, and refuses anonymous calls", async () => {
    const { secret } = await makeAccount(t.services, "gu@acme.com");
    const post = (key?: string) =>
      fetch(`${base}/v1/support`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ message: "How do I export a list as CSV?" }),
      });
    expect((await post()).status).toBe(401);
    const res = await post(secret);
    expect(res.status).toBe(200);
    expect(supportMails()[0]!.text).toContain("Something else · the REST API (POST /v1/support)");
    const { rows } = await t.db.query("SELECT topic FROM support_requests WHERE message = 'How do I export a list as CSV?'");
    expect(rows).toEqual([{ topic: "other" }]);
  });

  describe("admin Support tab", () => {
    async function sessionFor(accountId: string) {
      const token = randomToken(32);
      await t.db.query(`INSERT INTO web_sessions (account_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')`, [accountId, sha256(token)]);
      return `wsu_session=${token}`;
    }
    const get = (path: string, cookie: string) => fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
    async function post(path: string, cookie: string) {
      const csrf = /name="csrf" value="([^"]+)"/.exec(await (await get("/admin/support", cookie)).text())![1]!;
      return fetch(`${base}${path}`, {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf }).toString(),
        redirect: "manual",
      });
    }

    it("lists open requests with the account's plan and credits, and moves them to done and back", async () => {
      await t.db.query("DELETE FROM support_requests");
      const admin = await makeAccount(t.services, "boss@whichsitesuse.test", { admin: true });
      const cookie = await sessionFor(admin.account.id);
      const { account } = await makeAccount(t.services, "jo@acme.com", { credits: 1200, bucket: "topup" });
      const { id } = await sendSupportRequest(t.services, { account, message: "Line one.\nLine two of my question.", topic: "data", source: "mcp", client: "Claude" });

      let page = await (await get("/admin/support", cookie)).text();
      expect(page).toContain('<a href="/admin/support">support <span class="mark">1</span></a>');
      const open = page.slice(page.indexOf("<h2>Open"), page.indexOf("<h2>Done"));
      expect(open).toContain("<b>jo@acme.com</b>");
      expect(open).toContain("no plan · 1,200 credits · MCP (Claude) · The data (a missing or wrong result)");
      expect(open).toContain('<p class="message">Line one.\nLine two of my question.</p>');
      expect(open).toContain('href="mailto:jo@acme.com?subject=');

      expect((await post(`/admin/support/${id}/done`, cookie)).headers.get("location")).toBe("/admin/support?msg=support_done");
      page = await (await get("/admin/support", cookie)).text();
      expect(page).toContain('<a href="/admin/support">support</a>');
      expect(page).toContain("Nothing open.");
      expect(page.slice(page.indexOf("<h2>Done"))).toContain("<b>jo@acme.com</b>");

      expect((await post(`/admin/support/${id}/reopen`, cookie)).headers.get("location")).toBe("/admin/support?msg=support_reopened");
      expect((await post(`/admin/support/${id}/reopen`, cookie)).headers.get("location")).toBe("/admin/support?msg=support_unchanged");
    });

    it("is hidden from accounts that aren't admins", async () => {
      const { account } = await makeAccount(t.services, "nosy@acme.com");
      expect((await get("/admin/support", await sessionFor(account.id))).status).toBe(404);
    });
  });
});
