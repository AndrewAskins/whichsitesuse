import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryAnalytics } from "../src/analytics/posthog.js";
import { createApp } from "../src/app.js";
import { hashPassword, passwordProblem, verifyPassword } from "../src/auth/passwords.js";
import { hashReviewPassword } from "../src/auth/reviewLogin.js";
import { LogMailer } from "../src/mail/mailer.js";
import { createServices } from "../src/services.js";
import { Browser, listen } from "./helpers/browser.js";
import { testConfig } from "./helpers/config.js";
import { createTestDb, makeAccount, TEST_DATABASE_URL, type TestDb } from "./helpers/db.js";

describe("password hashing", () => {
  it("hashes with a salt and checks only the right password", async () => {
    const a = await hashPassword("correct horse battery");
    const b = await hashPassword("correct horse battery");
    expect(a).not.toBe(b);
    expect(a).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(a).not.toContain("correct horse");
    expect(await verifyPassword("correct horse battery", a)).toBe(true);
    expect(await verifyPassword("correct horse batterY", a)).toBe(false);
  });

  it("checks the review account's env-var hash format too", async () => {
    const legacy = hashReviewPassword("review-pass-123", randomBytes(16));
    expect(await verifyPassword("review-pass-123", legacy)).toBe(true);
    expect(await verifyPassword("review-pass-124", legacy)).toBe(false);
  });

  it("asks for 10 to 200 characters that aren't the email", () => {
    expect(passwordProblem("short")).toMatch(/at least 10/);
    expect(passwordProblem("x".repeat(201))).toMatch(/at most 200/);
    expect(passwordProblem("Ana@Acme.com", "ana@acme.com")).toMatch(/isn't your email/);
    expect(passwordProblem("a fine long password", "ana@acme.com")).toBeNull();
  });
});

describe.skipIf(!TEST_DATABASE_URL)("password sign-up, sign-in and reset", () => {
  let t: TestDb;
  let server: Server;
  let base: string;
  let nextNet = 1;
  const PW = "lantern-orbit-42";

  beforeAll(async () => {
    t = await createTestDb({
      config: { REVIEW_LOGIN_EMAIL: "review@whichsitesuse.com", REVIEW_LOGIN_PASSWORD_HASH: hashReviewPassword("review-pass-123", randomBytes(16)) },
    });
    ({ server, base } = await listen(createApp({ config: t.config, getSnapshot: () => null, services: t.services })));
  });
  afterAll(async () => {
    server?.close();
    await t?.drop();
  });
  beforeEach(() => {
    t.mailer.sent.length = 0;
  });

  const browser = () => new Browser(base, `198.51.${nextNet++}.20`);
  const lastLink = (kind: "auth" | "reset") => {
    const link = new URL(t.mailer.sent.at(-1)!.text.match(new RegExp(`(http\\S+/${kind}/\\S+)`))![1]!);
    return link.pathname + link.search;
  };
  const openLink = (b: Browser, path: string) => b.post(path, {}, path);
  const signIn = (b: Browser, email: string, password: string, next = "") => b.post("/login", { email, password, next }, "/login");
  const hashOf = async (email: string) =>
    (await t.db.query<{ password_hash: string | null }>("SELECT password_hash FROM accounts WHERE email = $1", [email])).rows[0]?.password_hash;

  it("sets a sign-up password only once the confirm link is used, then signs in with it", async () => {
    const b = browser();
    const res = await b.post("/signup", { email: "pia@acme-agency.com", password: PW }, "/signup");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("starts working once you've confirmed");
    expect(await hashOf("pia@acme-agency.com")).toBeNull();
    expect(JSON.stringify(t.mailer.sent)).not.toContain(PW);
    // Not usable before the inbox is proved.
    expect((await signIn(browser(), "pia@acme-agency.com", PW)).status).toBe(400);

    const done = await openLink(b, lastLink("auth"));
    expect(done.headers.get("location")).toBe("/account?welcome=granted");
    expect(await hashOf("pia@acme-agency.com")).toMatch(/^scrypt\$/);
    expect(t.analytics.events.find((e) => e.event === "user_signed_up" && e.distinctId)?.properties).toMatchObject({ with_password: true });

    const fresh = browser();
    const ok = await signIn(fresh, "Pia@Acme-Agency.com", PW);
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/account");
    expect(await (await fresh.get("/account")).text()).toContain("pia@acme-agency.com");
  });

  it("refuses a short sign-up password without making an account", async () => {
    const res = await browser().post("/signup", { email: "shorty@acme.com", password: "abc" }, "/signup");
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("at least 10 characters");
    expect(await t.services.accounts.byEmail("shorty@acme.com")).toBeNull();
  });

  it("never puts a sign-up password on an account that already exists", async () => {
    await makeAccount(t.services, "owner@acme.com");
    const res = await browser().post("/signup", { email: "owner@acme.com", password: PW }, "/signup");
    expect(res.status).toBe(200);
    expect(t.mailer.sent.at(-1)!.template).toBe("login");
    await openLink(browser(), lastLink("auth"));
    expect(await hashOf("owner@acme.com")).toBeNull();
  });

  it("drops a password someone typed for an inbox when the owner confirms with their own link", async () => {
    await browser().post("/signup", { email: "victim@acme.com", password: PW }, "/signup");
    await browser().post("/login", { email: "victim@acme.com" }, "/login");
    await openLink(browser(), lastLink("auth"));
    expect(await hashOf("victim@acme.com")).toBeNull();
  });

  it("keeps the email-link sign-in for a blank password and for the link button", async () => {
    const { account } = await makeAccount(t.services, "linky@acme.com");
    await t.db.query("UPDATE accounts SET password_hash = $2, password_set_at = now() WHERE id = $1", [account.id, await hashPassword(PW)]);
    expect((await browser().post("/login", { email: "linky@acme.com", password: "" }, "/login")).status).toBe(200);
    expect(t.mailer.sent.at(-1)!.template).toBe("login");
    expect((await browser().post("/login", { email: "linky@acme.com", password: "typed anyway", method: "link" }, "/login")).status).toBe(200);
    expect(t.mailer.sent).toHaveLength(2);
  });

  it("gives the same answer for a wrong password and an unknown email", async () => {
    await makeAccount(t.services, "same@acme.com");
    const wrong = await signIn(browser(), "same@acme.com", "not the password");
    const unknown = await signIn(browser(), "nobody@acme.com", "not the password");
    expect(wrong.status).toBe(400);
    expect(unknown.status).toBe(400);
    const msg = "That email and password don&#39;t match.";
    expect(await wrong.text()).toContain(msg);
    expect(await unknown.text()).toContain(msg);
  });

  it("locks password sign-in after 10 misses in a row, and an email link lifts it", async () => {
    const { account } = await makeAccount(t.services, "locky@acme.com");
    await t.db.query("UPDATE accounts SET password_hash = $2, password_set_at = now() WHERE id = $1", [account.id, await hashPassword(PW)]);
    for (let i = 0; i < 10; i++) expect((await signIn(browser(), "locky@acme.com", `guess-number-${i}`)).status).toBe(400);
    const locked = await signIn(browser(), "locky@acme.com", PW);
    expect(locked.status).toBe(400);
    expect(await locked.text()).toContain("paused");

    await browser().post("/login", { email: "locky@acme.com" }, "/login");
    await openLink(browser(), lastLink("auth"));
    expect((await signIn(browser(), "locky@acme.com", PW)).status).toBe(303);
  });

  it("limits password tries per network", async () => {
    const b = new Browser(base, "192.0.2.99");
    for (let i = 0; i < 30; i++) await signIn(b, "nobody@acme.com", `guess-number-${i}`);
    expect(await (await signIn(b, "nobody@acme.com", "guess-again-1")).text()).toContain("Too many tries from this network");
  });

  it("returns to the app being connected after a password sign-in", async () => {
    const { account } = await makeAccount(t.services, "connect@acme.com");
    await t.db.query("UPDATE accounts SET password_hash = $2, password_set_at = now() WHERE id = $1", [account.id, await hashPassword(PW)]);
    const next = "/oauth/authorize?client_id=x&state=y";
    const page = await (await browser().get(`/login?next=${encodeURIComponent(next)}`)).text();
    expect(page).toContain(`name="next" value="${next.replace("&", "&amp;")}"`);
    const res = await signIn(browser(), "connect@acme.com", PW, next);
    expect(res.headers.get("location")).toBe(next);
  });

  it("sets a first password on the account page, and changing it needs the current one", async () => {
    const other = browser();
    await other.post("/login", { email: "setter@acme-agency.com" }, "/login");
    await openLink(other, lastLink("auth"));
    const b = browser();
    await b.post("/login", { email: "setter@acme-agency.com" }, "/login");
    await openLink(b, lastLink("auth"));

    expect(await (await b.get("/account")).text()).toContain("set password");
    const set = await b.post("/account/password", { password: PW }, "/account");
    expect(set.headers.get("location")).toBe("/account?msg=password_set#password");
    expect((await signIn(browser(), "setter@acme-agency.com", PW)).status).toBe(303);
    // Setting a first password leaves other browsers signed in.
    expect((await other.get("/account")).status).toBe(200);

    const page = await (await b.get("/account")).text();
    expect(page).toContain("change password");
    const noCurrent = await b.post("/account/password", { current: "wrong-current-1", password: "a-new-password-9" }, "/account");
    expect(noCurrent.status).toBe(400);
    expect(await noCurrent.text()).toContain("current password isn");
    const changed = await b.post("/account/password", { current: PW, password: "a-new-password-9" }, "/account");
    expect(changed.headers.get("location")).toBe("/account?msg=password_changed#password");
    expect((await other.get("/account")).status).toBe(303);
    expect((await b.get("/account")).status).toBe(200);
    expect((await signIn(browser(), "setter@acme-agency.com", "a-new-password-9")).status).toBe(303);
  });

  it("emails a reset link only to an account, and the page says the same either way", async () => {
    await makeAccount(t.services, "forgetful@acme.com");
    const known = await browser().post("/login/forgot", { email: "forgetful@acme.com" }, "/login/forgot");
    const unknown = await browser().post("/login/forgot", { email: "ghost@acme.com" }, "/login/forgot");
    expect(t.mailer.sent.map((m) => m.to)).toEqual(["forgetful@acme.com"]);
    // Without LOOPS_TEMPLATE_RESET it goes out with the sign-in template.
    expect(t.mailer.sent[0]!.template).toBe("login");
    expect((await unknown.text()).replace("ghost@acme.com", "forgetful@acme.com")).toBe(await known.text());
  });

  it("resets a password with the link, signs out other browsers, and keeps links to their own pages", async () => {
    const { account } = await makeAccount(t.services, "resetme@acme.com");
    await t.db.query("UPDATE accounts SET password_hash = $2, password_set_at = now() WHERE id = $1", [account.id, await hashPassword(PW)]);
    const elsewhere = browser();
    await signIn(elsewhere, "resetme@acme.com", PW);

    await browser().post("/login/forgot", { email: "resetme@acme.com" }, "/login/forgot");
    const reset = lastLink("reset");
    // A reset link doesn't sign in at /auth, and a sign-in link doesn't reset.
    expect((await browser().get(reset.replace("/reset/", "/auth/"))).status).toBe(400);
    await browser().post("/login", { email: "resetme@acme.com" }, "/login");
    expect((await browser().get(lastLink("auth").replace("/auth/", "/reset/"))).status).toBe(400);

    const b = browser();
    expect((await b.get(reset)).status).toBe(200);
    expect((await b.get(reset)).status).toBe(200); // GET doesn't use it up
    const short = await b.post(reset, { password: "short" }, reset);
    expect(short.status).toBe(400);
    const saved = await b.post(reset, { password: "brand-new-password" }, reset);
    expect(saved.headers.get("location")).toBe("/account?msg=password_reset");
    expect((await b.get("/account")).status).toBe(200);
    expect((await elsewhere.get("/account")).status).toBe(303);
    expect((await signIn(browser(), "resetme@acme.com", PW)).status).toBe(400);
    expect((await signIn(browser(), "resetme@acme.com", "brand-new-password")).status).toBe(303);
    expect((await browser().get(reset)).status).toBe(400); // used
  });

  it("uses the reset template once its Loops id is set", async () => {
    const config = testConfig({ DATABASE_URL: t.config.DATABASE_URL!, LOOPS_TEMPLATE_RESET: "cm_reset" });
    const mailer = new LogMailer();
    const services = createServices(config, t.db, mailer, null, new MemoryAnalytics());
    const { server: s, base: b } = await listen(createApp({ config, getSnapshot: () => null, services }));
    try {
      await makeAccount(services, "templated@acme.com");
      await new Browser(b).post("/login/forgot", { email: "templated@acme.com" }, "/login/forgot");
      expect(mailer.sent.map((m) => m.template)).toEqual(["reset"]);
    } finally {
      s.close();
    }
  });

  it("lets the review account sign in on /login, and keeps it signing in once the env vars are gone", async () => {
    const b = browser();
    const ok = await signIn(b, "review@whichsitesuse.com", "review-pass-123", "/account");
    expect(ok.status).toBe(303);
    const review = (await t.services.accounts.byNormalizedEmail("review@whichsitesuse.com"))!;
    expect(review.email_verified_at).toBeTruthy();
    expect(review.password_set_at).toBeTruthy();
    expect((await t.services.ledger.balance(review.id)).total).toBe(0);

    // The same database, with REVIEW_LOGIN_* unset: an ordinary password account now.
    const config = testConfig({ DATABASE_URL: t.config.DATABASE_URL! });
    const services = createServices(config, t.db, new LogMailer(), null, new MemoryAnalytics());
    const { server: s, base: other } = await listen(createApp({ config, getSnapshot: () => null, services }));
    try {
      const after = new Browser(other, "198.18.0.1");
      expect((await after.get("/login/review")).headers.get("location")).toBe("/login");
      const res = await after.post("/login", { email: "review@whichsitesuse.com", password: "review-pass-123" }, "/login");
      expect(res.status).toBe(303);
      const wrong = new Browser(other, "198.18.0.2");
      expect((await wrong.post("/login", { email: "review@whichsitesuse.com", password: "review-pass-12" }, "/login")).status).toBe(400);
    } finally {
      s.close();
    }
  });
});
