import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RateLimiter } from "../src/abuse/rateLimit.js";
import { attributionFields, attributionFrom, attributionProperties, cleanReferrer } from "../src/analytics/attribution.js";
import { createAnalytics, noAnalytics, PostHogAnalytics } from "../src/analytics/posthog.js";
import { createApp } from "../src/app.js";
import { TOPUP } from "../src/billing/plans.js";
import { Snapshot } from "../src/data/snapshot.js";
import { Browser, listen } from "./helpers/browser.js";
import { testConfig } from "./helpers/config.js";
import { createTestDb, makeAccount, TEST_DATABASE_URL, type TestDb } from "./helpers/db.js";
import { fakeStripe, signWebhook, WEBHOOK_SECRET } from "./helpers/fakeStripe.js";
import { buildFixtureSnapshot, QUERY_FIXTURE_ROWS } from "./helpers/fixtureSnapshot.js";

describe("sign-up attribution", () => {
  it("reads UTM tags, the referrer and the landing page, and drops junk", () => {
    expect(
      attributionFrom({
        utm_source: "twitter",
        utm_medium: " social\n",
        utm_campaign: "",
        ref: "https://news.ycombinator.com/item?id=1",
        landing: "/wappalyzer-alternative/",
        other: "x",
      }),
    ).toEqual({ utm_source: "twitter", utm_medium: "social", referrer: "https://news.ycombinator.com/item", landing_page: "/wappalyzer-alternative/" });
  });

  it("falls back to the Referer header, but never counts our own sites or odd schemes", () => {
    expect(attributionFrom({}, "https://www.google.com/")).toEqual({ referrer: "https://www.google.com/" });
    expect(attributionFrom({}, "https://whichsitesuse.com/docs/")).toEqual({});
    expect(cleanReferrer("https://api.whichsitesuse.com/login")).toBeUndefined();
    expect(cleanReferrer("javascript:alert(1)")).toBeUndefined();
    expect(attributionFrom({ landing: "https://evil.test/" })).toEqual({});
  });

  it("round-trips through the form fields", () => {
    const a = attributionFrom({ utm_source: "x", ref: "https://claude.ai/chat", landing: "/" });
    expect(attributionFrom(attributionFields(a))).toEqual(a);
  });

  it("becomes event properties plus first-touch person properties", () => {
    expect(attributionProperties({ utm_source: "x", oauth_client: "Claude" })).toEqual({
      utm_source: "x",
      oauth_client: "Claude",
      $set_once: { initial_utm_source: "x", initial_oauth_client: "Claude" },
    });
    expect(attributionProperties(null)).toEqual({});
  });
});

describe("PostHog client", () => {
  it("sends nothing without a key", () => {
    expect(createAnalytics(testConfig())).toBe(noAnalytics);
    expect(createAnalytics(testConfig({ POSTHOG_KEY: "phc_test" }))).toBeInstanceOf(PostHogAnalytics);
  });

  it("posts one event to the capture endpoint with GeoIP off", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    new PostHogAnalytics("phc_test", "https://us.i.posthog.com/", fetchFn).capture({ event: "e", distinctId: "acct", properties: { a: 1 } });
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://us.i.posthog.com/i/v0/e/");
    expect(calls[0]!.body).toMatchObject({ api_key: "phc_test", event: "e", distinct_id: "acct", properties: { a: 1, $geoip_disable: true } });
  });

  it("never throws when PostHog is down", async () => {
    const fetchFn = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(() => new PostHogAnalytics("k", "https://x.test", fetchFn).capture({ event: "e", distinctId: "a" })).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe.skipIf(!TEST_DATABASE_URL)("product events", () => {
  let t: TestDb;
  let snapshot: Snapshot;
  let server: Server;
  let base: string;
  const fake = fakeStripe({ prices: [{ id: "price_topup", lookup_key: TOPUP.lookupKey, unit_amount: TOPUP.priceCentsPerUnit, active: true }] });

  beforeAll(async () => {
    t = await createTestDb({ stripe: fake.stripe, config: { STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET } });
    snapshot = await Snapshot.open(await buildFixtureSnapshot(QUERY_FIXTURE_ROWS), { serveHttpArchive: true });
    const app = createApp({ config: t.config, getSnapshot: () => snapshot, services: t.services, limiter: new RateLimiter() });
    ({ server, base } = await listen(app));
  });
  afterAll(async () => {
    server?.close();
    snapshot?.close();
    await t?.drop();
  });
  beforeEach(() => {
    t.analytics.events.length = 0;
  });

  it("stores the first touch on the account and sends user_signed_up once the email is verified", async () => {
    const b = new Browser(base, "198.51.100.40");
    const form = await (await b.get("/signup?utm_source=newsletter&utm_campaign=launch&ref=https%3A%2F%2Fnews.ycombinator.com%2F&landing=%2Fdocs%2F")).text();
    expect(form).toContain('name="utm_source" value="newsletter"');
    await b.post("/login", { email: "first@touch-agency.com", utm_source: "newsletter", utm_campaign: "launch", ref: "https://news.ycombinator.com/", landing: "/docs/" }, "/signup");
    const account = (await t.services.accounts.byEmail("first@touch-agency.com"))!;
    expect(account.signup_attribution).toEqual({ utm_source: "newsletter", utm_campaign: "launch", referrer: "https://news.ycombinator.com/", landing_page: "/docs/" });
    expect(t.analytics.named("user_signed_up")).toHaveLength(0);

    const link = t.mailer.sent.at(-1)!.text.match(/(http\S+\/auth\/\S+)/)![1]!;
    const path = new URL(link).pathname;
    await b.post(path, {}, path);
    const [signedUp] = t.analytics.named("user_signed_up");
    expect(signedUp).toMatchObject({
      distinctId: account.id,
      properties: {
        utm_source: "newsletter",
        referrer: "https://news.ycombinator.com/",
        free_credits: "granted",
        via_oauth: false,
        $set: { email: "first@touch-agency.com", email_domain: "touch-agency.com" },
        $set_once: { initial_utm_source: "newsletter", initial_landing_page: "/docs/" },
      },
    });
  });

  it("sends mcp_tool_called with the tool, client and error flag", async () => {
    const { account, secret } = await makeAccount(t.services, "mcp@acme.com", { credits: 10, paid: true });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }),
    );
    await client.callTool({ name: "find_technologies", arguments: { q: "shop" } });
    await client.callTool({ name: "lookup_domain", arguments: { domain: "not a domain" } });
    await client.close();

    const calls = t.analytics.named("mcp_tool_called");
    expect(calls.map((c) => [c.distinctId, c.properties?.tool, c.properties?.error, c.properties?.client])).toEqual([
      [account.id, "find_technologies", false, "api_key"],
      [account.id, "lookup_domain", true, "api_key"],
    ]);
  });

  it("sends api_called for REST calls", async () => {
    const { secret } = await makeAccount(t.services, "rest@acme.com", { credits: 10, paid: true });
    await fetch(`${base}/v1/technologies?q=shop`, { headers: { authorization: `Bearer ${secret}`, "user-agent": "clay/1.0" } });
    expect(t.analytics.named("api_called")[0]?.properties).toMatchObject({ tool: "find_technologies", user_agent: "clay/1.0", error: false });
  });

  it("sends credits_purchased with the account's sign-up source after a top-up, once", async () => {
    const { account } = await makeAccount(t.services, "buyer@acme.com");
    await t.db.query(`UPDATE accounts SET signup_attribution = '{"utm_source":"x"}' WHERE id = $1`, [account.id]);
    const evt = {
      id: "evt_analytics_topup",
      object: "event",
      type: "checkout.session.completed",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: "cs_analytics",
          object: "checkout.session",
          mode: "payment",
          payment_status: "paid",
          amount_total: 1500,
          currency: "usd",
          total_details: { amount_discount: 0 },
          client_reference_id: account.id,
          customer: null,
          metadata: { account_id: account.id, item: "topup", units: "1" },
        },
      },
    };
    const payload = JSON.stringify(evt);
    const post = () => fetch(`${base}/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": signWebhook(payload) }, body: payload });
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200); // a replay sends nothing more
    const bought = t.analytics.named("credits_purchased");
    expect(bought).toHaveLength(1);
    expect(bought[0]).toMatchObject({
      distinctId: account.id,
      properties: { units: 1, credits: TOPUP.creditsPerUnit, amount_usd: 15, first_payment: true, utm_source: "x", discounted: false },
    });
  });
});
