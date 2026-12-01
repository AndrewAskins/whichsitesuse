import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { checkReviewLogin, hashReviewPassword } from "../src/auth/reviewLogin.js";
import { Snapshot } from "../src/data/snapshot.js";
import { MCP_INSTRUCTIONS_NO_COMMERCE } from "../src/http/mcp.js";
import { isChatGptClient } from "../src/http/surface.js";
import { RESULTS_VIEW_URI, VIEW_MIME_TYPE } from "../src/http/views.js";
import { insufficientCredits, withoutCheckout } from "../src/operations/billing.js";
import { Browser, listen } from "./helpers/browser.js";
import { testConfig } from "./helpers/config.js";
import { createTestDb, makeAccount, TEST_DATABASE_URL, type TestDb } from "./helpers/db.js";
import { buildFixtureSnapshot, QUERY_FIXTURE_ROWS } from "./helpers/fixtureSnapshot.js";

const CHATGPT_CLIENT = "https://chatgpt.com/oauth/client.json";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";

describe("which app a call comes through", () => {
  it("recognises ChatGPT by its domains, not by the name a client typed", () => {
    expect(isChatGptClient({ client_id: CHATGPT_CLIENT, redirect_uris: [CHATGPT_REDIRECT] })).toBe(true);
    expect(isChatGptClient({ client_id: "dcr_abc", redirect_uris: [CHATGPT_REDIRECT] })).toBe(true);
    expect(isChatGptClient({ client_id: "dcr_abc", redirect_uris: ["https://chat.openai.com/aip/x/oauth/callback"] })).toBe(true);
    expect(isChatGptClient({ client_id: "dcr_abc", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] })).toBe(false);
    expect(isChatGptClient({ client_id: "dcr_abc", redirect_uris: ["https://chatgpt.com.evil.example/cb"] })).toBe(false);
    expect(isChatGptClient({ client_id: "dcr_abc", redirect_uris: ["https://notchatgpt.com/cb"] })).toBe(false);
  });

  it("drops checkout links and prices from an out-of-credits error, keeping the numbers", () => {
    const err = withoutCheckout(insufficientCredits(testConfig(), "acct", 50, 10));
    const body = JSON.stringify(err.toJSON());
    expect(err.code).toBe("insufficient_credits");
    expect(err.details).toMatchObject({ credits_needed: 50, credits_available: 10, credits_short: 40, reason: "balance" });
    expect(err.details.about_credits_url).toBe("https://whichsitesuse.com/docs/credits/");
    expect(body).not.toMatch(/checkout|\$|buy_credits/);
    // A max_credits shortfall isn't about buying: its message stands.
    const capped = withoutCheckout(insufficientCredits(testConfig(), "acct", 50, 10, "max_credits"));
    expect(capped.message).toMatch(/max_credits/);
  });

  it("keeps buy_credits out of the ChatGPT instructions", () => {
    expect(MCP_INSTRUCTIONS_NO_COMMERCE).not.toMatch(/buy_credits|checkout/);
  });
});

describe("review account password", () => {
  const hash = hashReviewPassword("correct horse battery", randomBytes(16));
  const config = testConfig({ REVIEW_LOGIN_EMAIL: "review@whichsitesuse.com", REVIEW_LOGIN_PASSWORD_HASH: hash });

  it("accepts the review email and password only", () => {
    expect(checkReviewLogin(config, "Review@WhichSitesUse.com", "correct horse battery")).toBe("review@whichsitesuse.com");
    expect(checkReviewLogin(config, "review@whichsitesuse.com", "wrong")).toBeNull();
    expect(checkReviewLogin(config, "ana@acme.com", "correct horse battery")).toBeNull();
    expect(checkReviewLogin(testConfig(), "review@whichsitesuse.com", "correct horse battery")).toBeNull();
  });

  it("never accepts an empty password, even when the hash was made from one", () => {
    const empty = testConfig({ REVIEW_LOGIN_EMAIL: "review@whichsitesuse.com", REVIEW_LOGIN_PASSWORD_HASH: hashReviewPassword("", randomBytes(16)) });
    expect(checkReviewLogin(empty, "review@whichsitesuse.com", "")).toBeNull();
  });

  it("treats empty env vars as unset", () => {
    expect(() => testConfig({ REVIEW_LOGIN_EMAIL: "", REVIEW_LOGIN_PASSWORD_HASH: "", OPENAI_APPS_CHALLENGE: "" })).not.toThrow();
  });
});

describe("MCP Apps view and the domain check, without accounts", () => {
  let server: Server;
  let base: string;
  let snapshot: Snapshot | null;
  beforeAll(async () => {
    snapshot = await Snapshot.open(await buildFixtureSnapshot(QUERY_FIXTURE_ROWS), { serveHttpArchive: true });
    ({ server, base } = await listen(createApp({ config: testConfig({ OPENAI_APPS_CHALLENGE: "tok_123" }), getSnapshot: () => snapshot })));
  });
  afterAll(() => {
    server?.close();
    snapshot?.close();
  });

  it("serves the domain-check token as plain text", async () => {
    const res = await fetch(`${base}/.well-known/openai-apps-challenge`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await res.text()).toBe("tok_123");
  });

  it("links the result tools to one view and serves it", async () => {
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    expect(client.getServerVersion()?.icons?.map((i) => i.src)).toContain("https://whichsitesuse.com/assets/app-icon-512.png");
    expect(client.getServerCapabilities()?.extensions).toMatchObject({ "io.modelcontextprotocol/ui": { mimeTypes: [VIEW_MIME_TYPE] } });

    const { tools } = await client.listTools();
    const withView = tools.filter((t) => (t._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri === RESULTS_VIEW_URI);
    expect(withView.map((t) => t.name).sort()).toEqual(["count_sites", "lookup_domain", "search_sites"]);
    for (const tool of withView) expect(tool._meta?.["openai/outputTemplate"]).toBe(RESULTS_VIEW_URI);

    const { resources } = await client.listResources();
    expect(resources.find((r) => r.uri === RESULTS_VIEW_URI)?.mimeType).toBe(VIEW_MIME_TYPE);
    const read = await client.readResource({ uri: RESULTS_VIEW_URI });
    const view = read.contents[0] as { mimeType: string; text: string; _meta: Record<string, unknown> };
    expect(view.mimeType).toBe(VIEW_MIME_TYPE);
    expect(view.text).toContain("ui/initialize");
    // A view that loads nothing from outside: no external scripts, styles or fonts.
    expect(view.text).not.toMatch(/<script[^>]+src=|<link[^>]+href=|@import|https:\/\/fonts\./);
    expect(view._meta["openai/widgetDomain"]).toBe("https://whichsitesuse.com");
    // Claude rejects a ui.domain that isn't its own format, so only ChatGPT callers get one.
    expect((view._meta.ui as Record<string, unknown>).domain).toBeUndefined();
    await client.close();
  });
});

describe.skipIf(!TEST_DATABASE_URL)("ChatGPT connections sell nothing", () => {
  let t: TestDb;
  let server: Server;
  let base: string;
  let snapshot: Snapshot | null;

  beforeAll(async () => {
    t = await createTestDb({
      config: { REVIEW_LOGIN_EMAIL: "review@whichsitesuse.com", REVIEW_LOGIN_PASSWORD_HASH: hashReviewPassword("review-pass-123", randomBytes(16)) },
    });
    snapshot = await Snapshot.open(await buildFixtureSnapshot(QUERY_FIXTURE_ROWS), { serveHttpArchive: true });
    ({ server, base } = await listen(createApp({ config: t.config, getSnapshot: () => snapshot, services: t.services })));
    await t.db.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method, metadata_document, metadata_expires_at)
       VALUES ($1, 'ChatGPT', $2, 'none', true, now() + interval '1 day'), ('dcr_claude', 'Claude', $3, 'none', false, null)`,
      [CHATGPT_CLIENT, [CHATGPT_REDIRECT], ["https://claude.ai/api/mcp/auth_callback"]],
    );
  });
  afterAll(async () => {
    server?.close();
    snapshot?.close();
    await t?.drop();
  });

  async function connect(email: string, clientId: string | null, credits = 100) {
    const made = await makeAccount(t.services, email, { credits, paid: true });
    if (clientId) await t.db.query(`UPDATE api_keys SET oauth_client_id = $1 WHERE id = $2`, [clientId, made.key.id]);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${made.secret}` } } }),
    );
    return client;
  }
  const errorOf = (result: Record<string, unknown>) => JSON.parse((result.content as { text: string }[])[0]!.text) as { error: Record<string, unknown> };

  it("hides buy_credits, prices and checkout links from ChatGPT", async () => {
    const client = await connect("ana@chatgpt-user.com", CHATGPT_CLIENT, 1);
    expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS_NO_COMMERCE);
    const { tools } = await client.listTools();
    expect(tools.map((x) => x.name)).not.toContain("buy_credits");
    expect(tools.find((x) => x.name === "get_balance")?.description).not.toMatch(/buy/);

    const balance = await client.callTool({ name: "get_balance", arguments: {} });
    const data = (balance.structuredContent as { data: Record<string, unknown> }).data;
    expect(data).not.toHaveProperty("buy_credits_url");
    expect(data).not.toHaveProperty("prices");
    expect(data.about_credits_url).toBe("https://whichsitesuse.com/docs/credits/");

    // 1 credit left, lookup costs 2.
    const short = await client.callTool({ name: "lookup_domain", arguments: { domain: "shop-a.com" } });
    expect(short.isError).toBe(true);
    const { error } = errorOf(short);
    expect(error.code).toBe("insufficient_credits");
    expect(JSON.stringify(error)).not.toMatch(/checkout|\$/);

    const read = await client.readResource({ uri: RESULTS_VIEW_URI });
    expect(((read.contents[0]!._meta as Record<string, unknown>).ui as Record<string, unknown>).domain).toBe("https://whichsitesuse.com");
    await client.close();
  });

  it("keeps buying for Claude and API keys", async () => {
    for (const [email, clientId] of [["bo@claude-user.com", "dcr_claude"], ["cy@key-user.com", null]] as const) {
      const client = await connect(email, clientId, 1);
      const { tools } = await client.listTools();
      expect(tools.map((x) => x.name)).toContain("buy_credits");
      const short = await client.callTool({ name: "lookup_domain", arguments: { domain: "shop-a.com" } });
      expect(JSON.stringify(errorOf(short).error)).toMatch(/checkout_url/);
      await client.close();
    }
  });

  it("signs the review account in with its password, and nobody else", async () => {
    const b = new Browser(base);
    const login = await (await b.get("/login?next=%2Foauth%2Fauthorize%3Fx%3D1")).text();
    expect(login).toContain("/login/review?next=");

    const wrong = await b.post("/login/review", { email: "review@whichsitesuse.com", password: "nope", next: "/account" }, "/login/review");
    expect(wrong.status).toBe(400);
    const ok = await b.post("/login/review", { email: "review@whichsitesuse.com", password: "review-pass-123", next: "/account" }, "/login/review");
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/account");
    expect(await (await b.get("/account")).text()).toContain("review@whichsitesuse.com");
    // The first sign-in made the account, verified, with no free credits.
    const review = await t.services.accounts.byNormalizedEmail("review@whichsitesuse.com");
    expect(review?.email_verified_at).toBeTruthy();
    expect((await t.services.ledger.balance(review!.id)).total).toBe(0);

    // Another account with the same password gets nothing.
    await makeAccount(t.services, "ana@acme.com");
    const other = new Browser(base, "203.0.113.9");
    const refused = await other.post("/login/review", { email: "ana@acme.com", password: "review-pass-123" }, "/login/review");
    expect(refused.status).toBe(400);
  });
});
