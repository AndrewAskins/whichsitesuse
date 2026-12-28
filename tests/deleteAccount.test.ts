import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/app.js";
import { alertAdmin, recordSignal } from "../src/abuse/alerts.js";
import { closedInbox, deleteAccount, planDeletion } from "../src/auth/deleteAccount.js";
import { decideFreeGrant, grantFreeCredits } from "../src/auth/freeGrant.js";
import { createCode, exchangeCode, getClient, pkceChallenge, registerClient } from "../src/auth/oauth.js";
import { sendMagicLink } from "../src/auth/magicLinks.js";
import { randomToken, sha256 } from "../src/auth/tokens.js";
import { LoopsMailer } from "../src/mail/mailer.js";
import type { Services } from "../src/services.js";
import { sendSupportRequest } from "../src/support/requests.js";
import { listen } from "./helpers/browser.js";
import { createTestDb, makeAccount, TEST_DATABASE_URL, type TestDb } from "./helpers/db.js";
import { fakeStripe } from "./helpers/fakeStripe.js";

const NOBODY = "00000000-0000-4000-8000-000000000000";

describe.skipIf(!TEST_DATABASE_URL)("deleting an account", () => {
  let t: TestDb;
  let services: Services;
  let server: Server;
  let base: string;
  let adminId: string;
  let adminCookie: string;
  let adminSecret: string;
  let adminKeyId: string;
  const stripe = fakeStripe({
    subscriptions: {
      sub_live: { customer: "cus_live", status: "active" },
      sub_unpaid: { customer: "cus_unpaid", status: "unpaid" },
      sub_old: { customer: "cus_old", status: "canceled" },
    },
    openSessions: { cus_old: [{ id: "cs_open", mode: "payment" }] },
  });

  beforeAll(async () => {
    t = await createTestDb({ stripe: stripe.stripe });
    services = t.services;
    ({ server, base } = await listen(createApp({ config: t.config, getSnapshot: () => null, services })));
    const admin = await makeAccount(services, "admin@example.com", { admin: true });
    adminId = admin.account.id;
    adminSecret = admin.secret;
    adminKeyId = admin.key.id;
    adminCookie = await signIn(adminId);
  });
  afterAll(async () => {
    server?.close();
    await t?.drop();
  });

  async function signIn(accountId: string) {
    const token = randomToken(32);
    await services.db.query(`INSERT INTO web_sessions (account_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')`, [
      accountId,
      sha256(token),
    ]);
    return `wsu_session=${token}`;
  }

  async function post(path: string, fields: Record<string, string>, cookie = adminCookie, csrf = true) {
    const form = new URLSearchParams(fields);
    if (csrf) {
      const body = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
      form.set("csrf", /name="csrf" value="([^"]+)"/.exec(body)![1]!);
    }
    return fetch(`${base}${path}`, { method: "POST", headers: { cookie }, body: form, redirect: "manual" });
  }

  const api = (id: string, body: unknown, secret?: string) =>
    fetch(`${base}/v1/admin/accounts/${id}/delete`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
      body: JSON.stringify(body),
    });

  async function mcp<T>(secret: string, fn: (c: Client) => Promise<T>): Promise<T> {
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }),
    );
    try {
      return await fn(client);
    } finally {
      await client.close();
    }
  }

  const exists = async (id: string) => (await services.accounts.byId(id)) !== null;

  /** An account with a row in every table that can hold one. */
  async function busyAccount(email: string) {
    const { account, key, secret } = await makeAccount(services, email);
    await services.db.query(`UPDATE accounts SET signup_ip = '198.51.100.9', signup_fingerprint_hash = $2 WHERE id = $1`, [account.id, sha256(email)]);
    await decideFreeGrant(services, account);
    await signIn(account.id);
    await sendMagicLink(services, account);
    await services.db.query(`INSERT INTO free_credit_requests (account_id, message) VALUES ($1, 'please')`, [account.id]);
    await sendSupportRequest(services, { account, message: "Can you please delete my account", source: "portal" });
    await recordSignal(services, { accountId: account.id, kind: "grant_withheld_device", ip: "198.51.100.9", emailDomain: account.email_domain });
    await alertAdmin(services, "second_subscription", `second-subscription:sub_${sha256(email)}`, `About ${email}`, `Account ${account.id} (${email}) has two plans.`);
    await services.db.query(
      `INSERT INTO usage_events (account_id, api_key_id, operation, channel, status, params) VALUES ($1, $2, 'lookup_domain', 'rest', 'ok', '{"domain":"a.com"}')`,
      [account.id, key.id],
    );
    // A connected app, registered from the person's own computer.
    const reg = await registerClient(services, { redirect_uris: ["http://localhost/cb"], client_name: "Some CLI" }, "198.51.100.9");
    const clientId = reg.client_id as string;
    const verifier = randomToken(48);
    const code = await createCode(services, {
      clientId,
      accountId: account.id,
      redirectUri: "http://localhost/cb",
      codeChallenge: pkceChallenge(verifier),
      monthlyCap: null,
    });
    const tokens = await exchangeCode(services, (await getClient(services, clientId))!, {
      code,
      redirectUri: "http://localhost/cb",
      codeVerifier: verifier,
    });
    return { account, secret, clientId, access: tokens.access_token };
  }

  /** Every row of every table that mentions `needle`, as "table: row". */
  async function mentions(needle: string): Promise<string[]> {
    const { rows } = await services.db.query<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    const found: string[] = [];
    for (const { name } of rows) {
      const hit = await services.db.query<{ row: string }>(`SELECT t::text AS row FROM "${name}" t WHERE position($1 in lower(t::text)) > 0`, [needle.toLowerCase()]);
      found.push(...hit.rows.map((r) => `${name}: ${r.row}`));
    }
    return found;
  }

  it("removes every trace of the address and the id, and keeps the unlinked records the privacy page lists", async () => {
    const other = await busyAccount("bystander@other.test");
    const { account, secret, clientId, access } = await busyAccount("Leaving@Agency.test");
    const everything = async () => (await mentions(other.account.id)).length + (await mentions("bystander@other.test")).length;
    const othersBefore = await everything();
    expect((await mentions(account.id)).length).toBeGreaterThan(8);

    const done = await deleteAccount(services, { accountId: account.id, email: "leaving@agency.test", deletedBy: "admin@example.com" });
    expect(done.erased).toEqual({
      sessions: 1,
      sign_in_links: 1,
      api_keys: 1,
      connected_apps: 1,
      credit_records: 1,
      support_messages: 1,
      free_credit_requests: 1,
    });
    expect(done.kept).toEqual({ usage_records: 1, abuse_records: 1, free_credit_decisions: 1 });
    expect(done.credits_lost).toBe(250);
    expect(done.by_hand).toEqual([expect.stringContaining(`distinct ID ${account.id}`)]);

    expect(await mentions("leaving@agency.test")).toEqual([]);
    expect(await mentions(account.id)).toEqual([]);
    expect(await services.accounts.authenticate(secret)).toBeNull();
    expect(await services.accounts.authenticate(access)).toBeNull();

    const grant = await services.db.query(`SELECT * FROM free_grants WHERE email_normalized = $1`, [closedInbox(t.config, account.email_normalized)]);
    expect(grant.rows).toEqual([expect.objectContaining({ account_id: null, status: "granted", fingerprint_hash: sha256("Leaving@Agency.test") })]);
    expect(grant.rows[0].account_closed_at).toBeInstanceOf(Date);
    const signal = await services.db.query(`SELECT 1 FROM abuse_signals WHERE account_id IS NULL AND email_domain = $1`, [account.email_domain]);
    expect(signal.rowCount).toBe(1);
    const usage = await services.db.query(`SELECT api_key_id, params FROM usage_events WHERE account_id IS NULL`);
    expect(usage.rows).toEqual([{ api_key_id: null, params: { domain: "a.com" } }]);
    // The app's registration survives without the computer it came from; the bystander's is untouched.
    const ips = await services.db.query(`SELECT client_id, created_ip FROM oauth_clients WHERE client_id = ANY($1)`, [[clientId, other.clientId]]);
    expect(new Map(ips.rows.map((r) => [r.client_id, r.created_ip]))).toEqual(new Map([[clientId, null], [other.clientId, "198.51.100.9"]]));

    expect(await exists(other.account.id)).toBe(true);
    expect(await everything()).toBe(othersBefore);
    expect(await services.accounts.authenticate(other.access)).not.toBeNull();
  });

  it("doesn't give a returning inbox a second grant, but lets an admin give one", async () => {
    const first = await makeAccount(services, "back@again.test");
    expect((await decideFreeGrant(services, first.account)).status).toBe("granted");
    const remove = (id: string) => deleteAccount(services, { accountId: id, email: "back@again.test", deletedBy: "admin@example.com" });
    await remove(first.account.id);

    const second = await makeAccount(services, "back@again.test");
    expect(await decideFreeGrant(services, second.account)).toEqual({ status: "withheld", reason: "already_granted" });
    // Recorded for the new account, so the account page reads the same decision back.
    expect(await decideFreeGrant(services, second.account)).toEqual({ status: "withheld", reason: "already_granted" });
    expect((await services.ledger.balance(second.account.id)).total).toBe(0);
    expect(await grantFreeCredits(services, second.account.id, { status: "manual", by: "admin@example.com" })).toBe(true);

    // Closing twice leaves both decisions.
    await remove(second.account.id);
    const { rowCount } = await services.db.query(`SELECT 1 FROM free_grants WHERE email_normalized = $1`, [closedInbox(t.config, "back@again.test")]);
    expect(rowCount).toBe(2);
  });

  it("refuses unless the id and the email belong to the same account", async () => {
    const a = (await makeAccount(services, "a@match.test")).account;
    const b = (await makeAccount(services, "b@match.test")).account;
    for (const [accountId, email] of [[a.id, b.email], [NOBODY, a.email], [a.id, ""], [a.id, "%"]] as const) {
      await expect(deleteAccount(services, { accountId, email, deletedBy: "x" })).rejects.toMatchObject({ code: "no_match" });
    }
    expect([await exists(a.id), await exists(b.id)]).toEqual([true, true]);
  });

  it("refuses admins and anything that could still bill, and closes open checkouts", async () => {
    await expect(deleteAccount(services, { accountId: adminId, email: "admin@example.com", deletedBy: "x" })).rejects.toMatchObject({ code: "admin_account" });

    const make = async (email: string, customer: string, set = "") => {
      const { account } = await makeAccount(services, email);
      await services.db.query(`UPDATE accounts SET stripe_customer_id = $2 ${set} WHERE id = $1`, [account.id, customer]);
      return account;
    };
    // Stripe knows about a subscription that our row missed, or one that stopped collecting but isn't over.
    for (const customer of ["cus_live", "cus_unpaid"]) {
      const account = await make(`${customer}@sub.test`, customer);
      const args = { accountId: account.id, email: account.email, deletedBy: "x" };
      await expect(planDeletion(services, args)).rejects.toMatchObject({ code: "subscription_active" });
      await expect(deleteAccount(services, args)).rejects.toMatchObject({ code: "subscription_active" });
      expect(await exists(account.id)).toBe(true);
    }
    // Our row says there's a plan.
    const planned = await make("planned@sub.test", "cus_none", ", stripe_subscription_id = 'sub_x', plan = 'starter', plan_status = 'active'");
    await expect(deleteAccount(services, { accountId: planned.id, email: planned.email, deletedBy: "x" })).rejects.toMatchObject({ code: "subscription_active" });
    // No way to ask Stripe.
    const noStripe = { ...services, stripe: null };
    await expect(deleteAccount(noStripe, { accountId: planned.id, email: planned.email, deletedBy: "x" })).rejects.toMatchObject({ code: "subscription_active" });
    const customerOnly = await make("customer@sub.test", "cus_only");
    await expect(deleteAccount(noStripe, { accountId: customerOnly.id, email: customerOnly.email, deletedBy: "x" })).rejects.toMatchObject({ code: "billing_unavailable" });

    // A past customer whose subscription is over can go.
    const past = await make("past@sub.test", "cus_old", ", first_paid_at = now()");
    expect(stripe.calls.sessionsExpire).toEqual([]);
    const done = await deleteAccount(services, { accountId: past.id, email: past.email, deletedBy: "x" });
    expect(stripe.calls.sessionsExpire).toEqual(["cs_open"]);
    expect(done.by_hand.join()).not.toContain("Stripe");
    expect(await exists(past.id)).toBe(false);
  });

  it("deletes from the admin page once the email and id are typed", async () => {
    const { account } = await makeAccount(services, "page@delete.test");
    const path = `/admin/accounts/${account.id}`;
    const body = await (await fetch(`${base}${path}`, { headers: { cookie: adminCookie } })).text();
    expect(body).toContain("delete for good");
    expect(await (await fetch(`${base}/admin/accounts/${adminId}`, { headers: { cookie: adminCookie } })).text()).not.toContain("delete for good");

    const good = { email: "page@delete.test", account_id: account.id };
    expect((await post(`${path}/delete`, good, adminCookie, false)).status).toBe(403);
    const customer = await makeAccount(services, "customer@delete.test");
    expect((await post(`${path}/delete`, good, await signIn(customer.account.id))).status).toBe(404);
    for (const bad of [{ ...good, email: "other@delete.test" }, { ...good, account_id: customer.account.id }, { email: good.email, account_id: "" }]) {
      expect((await post(`${path}/delete`, bad)).headers.get("location")).toBe(`${path}?msg=delete_no_match`);
    }
    expect(await exists(account.id)).toBe(true);

    const res = await post(`${path}/delete`, good);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain("Account deleted");
    expect(page).toContain(`distinct ID ${account.id}`);
    expect(await exists(account.id)).toBe(false);
    expect((await post(`${path}/delete`, good)).status).toBe(404);
  });

  it("answers 404 on the API to everyone but an admin's key with admin tools on", async () => {
    const { account, secret } = await makeAccount(services, "target@api.test");
    const body = { email: "target@api.test", confirm: true };
    const missing: any = await (await fetch(`${base}/v1/nope`, { method: "POST" })).json();
    // No key, a wrong key, a customer's own key, and an admin's ordinary key, with good and bad inputs.
    for (const key of [undefined, "wsu_live_wrong", secret, adminSecret]) {
      for (const input of [body, {}]) {
        const res = await api(account.id, input, key);
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual(missing);
      }
    }
    // A customer's key doesn't pass even with the flag set by hand, and can't be given it.
    expect(await services.accounts.setKeyAdminAccess(account.id, (await services.accounts.listKeys(account.id))[0]!.id, true)).toBe(false);
    await services.db.query(`UPDATE api_keys SET admin_access = true WHERE account_id = $1`, [account.id]);
    expect((await api(account.id, body, secret)).status).toBe(404);
    expect(await exists(account.id)).toBe(true);
  });

  it("turns admin tools on per key, previews first, and keeps the address out of usage records", async () => {
    const names = (secret: string) => mcp(secret, async (c) => (await c.listTools()).tools.map((x) => x.name));
    expect(await names(adminSecret)).not.toContain("delete_account");

    // Only the admin's own keys can be turned on.
    const someone = await makeAccount(services, "someone@api.test");
    expect((await post(`/admin/keys/${someone.key.id}/admin-tools`, { on: "1" })).headers.get("location")).toContain("msg=key_unchanged");
    expect((await post(`/admin/keys/${adminKeyId}/admin-tools`, { on: "1" })).headers.get("location")).toContain("msg=admin_tools_on");
    const second = await services.accounts.createKey(adminId, "another");
    expect(await names(second.secret)).not.toContain("delete_account");
    expect(await names(someone.secret)).not.toContain("delete_account");

    const { account } = await makeAccount(services, "target2@api.test", { credits: 40 });
    const args = { account_id: account.id, email: "target2@api.test" };
    await mcp(adminSecret, async (c) => {
      const tool = (await c.listTools()).tools.find((x) => x.name === "delete_account")!;
      expect(tool.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false });
      const preview: any = (await c.callTool({ name: "delete_account", arguments: args })).structuredContent;
      expect(preview.data).toMatchObject({ deleted: false, credits_lost: 40, erased: { api_keys: 1 } });
      expect(await exists(account.id)).toBe(true);
      const wrong = await c.callTool({ name: "delete_account", arguments: { ...args, email: "no@api.test", confirm: true } });
      expect(wrong.isError).toBe(true);
      expect(await exists(account.id)).toBe(true);
      const done: any = (await c.callTool({ name: "delete_account", arguments: { ...args, confirm: true } })).structuredContent;
      expect(done.data).toMatchObject({ deleted: true, credits_lost: 40 });
      expect(await exists(account.id)).toBe(false);
    });

    // The API does the same, with 400, 404 and 409 where they belong.
    expect((await api(account.id, args, adminSecret)).status).toBe(404);
    expect((await api(adminId, {}, adminSecret)).status).toBe(400);
    expect((await api(adminId, { email: "admin@example.com", confirm: true }, adminSecret)).status).toBe(409);
    const third = await makeAccount(services, "target3@api.test");
    const res: any = await (await api(third.account.id, { email: "target3@api.test", confirm: true }, adminSecret)).json();
    expect(res.data.deleted).toBe(true);
    expect(await exists(third.account.id)).toBe(false);

    await expect.poll(async () => (await services.db.query(`SELECT 1 FROM usage_events WHERE operation = 'delete_account'`)).rowCount).toBeGreaterThanOrEqual(5);
    expect(await mentions("target2@api.test")).toEqual([]);
    expect(await mentions("target3@api.test")).toEqual([]);

    // Off again, and it's gone.
    await post(`/admin/keys/${adminKeyId}/admin-tools`, { on: "0" });
    expect((await api(third.account.id, args, adminSecret)).status).toBe(404);
  });
});

describe("the Loops contact check", () => {
  const mailer = (res: () => Promise<Response>) => new LoopsMailer("key", {}, res as unknown as typeof fetch);
  it("says whether there's a contact, or that it couldn't tell", async () => {
    expect(await mailer(async () => Response.json([])).hasContact("a@b.test")).toBe(false);
    expect(await mailer(async () => Response.json([{ id: "c1" }])).hasContact("a@b.test")).toBe(true);
    expect(await mailer(async () => new Response("no", { status: 500 })).hasContact("a@b.test")).toBeNull();
    expect(await mailer(async () => Promise.reject(new Error("offline"))).hasContact("a@b.test")).toBeNull();
  });
});
