import { Router, type Request, type Response } from "express";
import { recordSignal } from "../abuse/alerts.js";
import { attributionFields, attributionFrom, attributionProperties, type Attribution } from "../analytics/attribution.js";
import { RateLimiter } from "../abuse/rateLimit.js";
import { parseEmail } from "../auth/email.js";
import { emailDomainStatus } from "../auth/emailLists.js";
import { decideFreeGrant } from "../auth/freeGrant.js";
import { consumeMagicLink, magicLinkValid, sendMagicLink } from "../auth/magicLinks.js";
import { checkReviewLogin, reviewLoginEnabled } from "../auth/reviewLogin.js";
import { hmac } from "../auth/tokens.js";
import { turnstileEnabled, verifyTurnstile } from "../auth/turnstile.js";
import { FREE_GRANT } from "../billing/plans.js";
import { adminEmails, sessionSecret } from "../config.js";
import { isUniqueViolation } from "../db/pool.js";
import { log } from "../log.js";
import type { Services } from "../services.js";
import { csrfField, html, notice, page, raw, type Html } from "./layout.js";
import { endSession, locals, requireAccount, requireCsrf, startSession } from "./session.js";

/** Sign-up and sign-in emails per IP per hour, so the forms can't be used to spam inboxes. */
const EMAILS_PER_IP_PER_HOUR = 10;
/** Review-password tries per IP per hour, so the password can't be guessed. */
const REVIEW_TRIES_PER_IP_PER_HOUR = 10;

/**
 * A rough browser fingerprint, hashed in the browser. It only needs to be
 * stable enough to spot the same device making a second account; the server
 * HMACs it again before storing.
 */
const FINGERPRINT_SCRIPT = raw(`<script>
(async () => {
  try {
    const c = document.createElement("canvas"); const x = c.getContext("2d");
    x.textBaseline = "top"; x.font = "14px Arial"; x.fillText("whichsitesuse 🧙", 2, 2);
    const parts = [navigator.userAgent, navigator.language, (navigator.languages || []).join(","), screen.width + "x" + screen.height,
      screen.colorDepth, Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.hardwareConcurrency, navigator.platform, c.toDataURL()];
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(parts.join("|")));
    const hex = Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
    document.querySelectorAll("input[name=fp]").forEach((i) => (i.value = hex));
  } catch (e) {}
})();
</script>`);

export function signupRoutes(services: Services): Router {
  const router = Router();
  const config = services.config;
  const emailLimiter = new RateLimiter(3600_000);
  const turnstileHead = turnstileEnabled(config)
    ? raw(`<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`)
    : undefined;
  const turnstileWidget = turnstileEnabled(config)
    ? html`<div class="cf-turnstile" data-sitekey="${config.TURNSTILE_SITE_KEY}" style="margin-top:16px"></div>`
    : html``;

  /** The one email form: an existing account gets a sign-in link, a new email gets an account and a confirm link. */
  const emailPage = (
    res: Response,
    opts: { error?: string; email?: string; next?: string; title?: string; attribution?: Attribution } = {},
  ) =>
    res.status(opts.error ? 400 : 200).send(
      page({
        title: opts.title ?? "Sign in",
        head: turnstileHead,
        body: html`<h1>Sign in or <span class="mark">sign up</span></h1>
<p>Enter your email and we'll send you a link. New here? The link creates your account, and verified work emails get ${FREE_GRANT.credits} free credits, once.</p>
${notice(opts.error)}
<form method="post" action="/login">${csrfField(locals(res).csrf)}<input type="hidden" name="fp" value=""><input type="hidden" name="next" value="${opts.next ?? ""}">
${Object.entries(attributionFields(opts.attribution ?? {})).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}
<label for="email" class="label">Email</label>
<input id="email" name="email" type="email" required autocomplete="email" value="${opts.email ?? ""}" placeholder="you@company.com">
${turnstileWidget}
<button>email me a link</button></form>${FINGERPRINT_SCRIPT}
${reviewLoginEnabled(config) ? html`<p class="muted">Reviewing WhichSitesUse for an app directory? <a href="${withNext("/login/review", opts.next ?? "")}">Sign in to the review account with its password</a>.</p>` : html``}`,
      }),
    );

  const checkInbox = (res: Response, email: string, next: string) =>
    res.send(
      page({
        title: "Check your inbox",
        body: html`<h1>Check your <span class="mark">inbox</span></h1>
<p>We sent a link to <b>${email}</b>. Open it on this device to carry on. It works once.</p>
<p class="muted">Nothing after a few minutes? Check spam, or <a href="${withNext("/login", next)}">try a different email</a>.</p>`,
      }),
    );

  const limited = (req: Request) => emailLimiter.hit(`email:${req.ip}`, EMAILS_PER_IP_PER_HOUR) > 0;

  const showForm = (title: string) => (req: Request, res: Response) => {
    const next = safeNext(req.query.next);
    if (locals(res).account) return res.redirect(303, next ?? "/account");
    emailPage(res, { next: next ?? "", title, attribution: attributionFrom(req.query as Record<string, unknown>, req.get("referer")) });
  };
  router.get("/login", showForm("Sign in"));
  router.get("/signup", showForm("Sign up"));

  // Every answer is the same for known and new emails, so the form doesn't reveal who has an account.
  const continueWithEmail = async (req: Request, res: Response) => {
    const rawEmail = String(req.body.email ?? "");
    const next = safeNext(req.body.next) ?? "";
    const attribution = attributionFrom(req.body as Record<string, unknown>);
    const again = (error: string) => emailPage(res, { error, email: rawEmail, next, attribution });
    const parsed = parseEmail(rawEmail);
    if (!parsed) return again("That doesn't look like an email address.");
    if (limited(req)) return again("Too many emails from this network. Try again in an hour.");

    if (!(await verifyTurnstile(config, String(req.body["cf-turnstile-response"] ?? "") || undefined, req.ip))) {
      await recordSignal(services, { kind: "turnstile_failed", ip: req.ip, emailDomain: parsed.domain });
      return again("The bot check didn't pass. Reload the page and try again.");
    }
    if ((await emailDomainStatus(services, parsed.domain)) === "disposable") {
      await recordSignal(services, { kind: "disposable_signup", ip: req.ip, emailDomain: parsed.domain });
      return again("Disposable email addresses can't sign up. Use your work email.");
    }

    // The same inbox (dots and +tags aside) is the same account.
    let account = await services.accounts.byNormalizedEmail(parsed.normalized);
    if (!account) {
      const fp = typeof req.body.fp === "string" && /^[0-9a-f]{64}$/.test(req.body.fp) ? req.body.fp : null;
      try {
        account = await services.accounts.create({
          ...parsed,
          ip: req.ip ?? null,
          fingerprintHash: fp ? hmac(sessionSecret(config), `fp:${fp}`) : null,
          attribution: { ...attribution, ...(await oauthClientFor(services, next)) },
        });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        account = await services.accounts.byNormalizedEmail(parsed.normalized);
      }
    }
    if (account) await sendMagicLink(services, account, next || null);
    checkInbox(res, parsed.email, next);
  };
  router.post("/login", requireCsrf, continueWithEmail);
  // Older pages and agents post here; it's the same flow.
  router.post("/signup", requireCsrf, continueWithEmail);

  // Mail scanners open links, so GET only shows a button; the POST uses the link.
  router.get("/auth/:token", async (req, res) => {
    const valid = await magicLinkValid(services, String(req.params.token));
    res.status(valid ? 200 : 400).send(
      page({
        title: "Sign in",
        body: valid
          ? html`<h1>One <span class="mark">click</span> left</h1>
<form method="post" action="${withNext(`/auth/${String(req.params.token)}`, safeNext(req.query.next) ?? "")}">${csrfField(locals(res).csrf)}<button>continue to whichsitesuse</button></form>`
          : expiredLink(),
      }),
    );
  });

  router.post("/auth/:token", requireCsrf, async (req, res) => {
    const used = await consumeMagicLink(services, String(req.params.token));
    if (!used) return res.status(400).send(page({ title: "Link expired", body: expiredLink() }));
    let account = await services.accounts.byId(used.accountId);
    if (!account) return res.status(400).send(page({ title: "Link expired", body: expiredLink() }));
    let welcome = "";
    const listedAdmin = adminEmails(config).has(account.email.toLowerCase());
    if (account.email_verified_at && listedAdmin && !account.is_admin) {
      // ADMIN_EMAILS can gain an address after its account was verified; the next sign-in makes it an admin.
      account = await services.accounts.markVerified(account.id, true);
    }
    if (!account.email_verified_at) {
      account = await services.accounts.markVerified(account.id, listedAdmin);
      try {
        const decision = await decideFreeGrant(services, account);
        welcome = decision.status === "granted" ? "granted" : "withheld";
      } catch (err) {
        log.error({ err, account: account.id }, "free grant check failed");
      }
      services.analytics.capture({
        event: "user_signed_up",
        distinctId: account.id,
        properties: {
          free_credits: welcome || "unknown",
          email_domain: account.email_domain,
          via_oauth: Boolean(account.signup_attribution?.oauth_client),
          ...attributionProperties(account.signup_attribution),
          $set: { email: account.email, email_domain: account.email_domain, signed_up_at: new Date().toISOString() },
        },
      });
    }
    await startSession(services, res, account.id);
    // Someone connecting an app (OAuth) goes straight back to it.
    const next = safeNext(req.query.next);
    res.redirect(303, next ?? (welcome ? `/account?welcome=${welcome}` : "/account"));
  });

  // The review account's password sign-in (see auth/reviewLogin.ts). Off unless both env vars are set.
  const reviewLimiter = new RateLimiter(3600_000);
  const reviewPage = (res: Response, opts: { error?: string; email?: string; next: string }) =>
    res.status(opts.error ? 400 : 200).send(
      page({
        title: "Review sign-in",
        body: html`<h1>Review <span class="mark">sign-in</span></h1>
<p>For app directory reviewers. This works for the review account only; everyone else signs in with an email link.</p>
${notice(opts.error)}
<form method="post" action="/login/review">${csrfField(locals(res).csrf)}<input type="hidden" name="next" value="${opts.next}">
<label for="email" class="label">Email</label>
<input id="email" name="email" type="email" required autocomplete="username" value="${opts.email ?? ""}">
<label for="password" class="label">Password</label>
<input id="password" name="password" type="password" required autocomplete="current-password">
<button>sign in</button></form>`,
      }),
    );
  router.get("/login/review", (req, res) => {
    if (!reviewLoginEnabled(config)) return res.redirect(303, "/login");
    const next = safeNext(req.query.next) ?? "";
    if (locals(res).account) return res.redirect(303, next || "/account");
    reviewPage(res, { next });
  });
  router.post("/login/review", requireCsrf, async (req, res) => {
    if (!reviewLoginEnabled(config)) return res.redirect(303, "/login");
    const next = safeNext(req.body.next) ?? "";
    const email = String(req.body.email ?? "");
    if (reviewLimiter.hit(`review:${req.ip}`, REVIEW_TRIES_PER_IP_PER_HOUR) > 0) {
      return reviewPage(res, { error: "Too many tries from this network. Try again in an hour.", email, next });
    }
    const normalized = checkReviewLogin(config, email, String(req.body.password ?? ""));
    if (!normalized) {
      log.warn({ ip: req.ip }, "review sign-in refused");
      return reviewPage(res, { error: "That email and password don't match the review account.", email, next });
    }
    // The password proves this is the review account, so the first sign-in makes it (verified, with no
    // free grant: an admin gives it credits). Its inbox may not exist, so it never waits on a magic link.
    let account = await services.accounts.byNormalizedEmail(normalized);
    if (!account) {
      const parsed = parseEmail(config.REVIEW_LOGIN_EMAIL!)!;
      try {
        account = await services.accounts.create({ ...parsed, ip: req.ip ?? null });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        account = (await services.accounts.byNormalizedEmail(normalized))!;
      }
    }
    if (!account.email_verified_at) account = await services.accounts.markVerified(account.id, false);
    await startSession(services, res, account.id);
    res.redirect(303, next || "/account");
  });

  router.post("/logout", async (req, res) => {
    await endSession(services, req, res);
    res.redirect(303, "/login");
  });

  // The "request free credits" form for people the work-email check turned away.
  router.get("/request-credits", requireAccount, async (_req, res) => {
    const account = locals(res).account!;
    const pending = await services.db.query(
      `SELECT 1 FROM free_credit_requests WHERE account_id = $1 AND status = 'pending'`,
      [account.id],
    );
    res.send(
      page({
        title: "Request free credits",
        signedIn: true,
        isAdmin: account.is_admin,
        body: requestForm(locals(res).csrf, Boolean(pending.rowCount)),
      }),
    );
  });

  router.post("/request-credits", requireAccount, requireCsrf, async (req, res) => {
    const account = locals(res).account!;
    const message = String(req.body.message ?? "").trim().slice(0, 2000);
    await services.db
      .query(`INSERT INTO free_credit_requests (account_id, message) VALUES ($1, $2)`, [account.id, message || null])
      .catch((err: unknown) => {
        if (!isUniqueViolation(err)) throw err;
      });
    res.redirect(303, "/account?requested=1");
  });

  return router;
}

function expiredLink(): Html {
  return html`<h1>That link has <span class="mark">expired</span></h1>
<p>Links work once and don't last long. <a href="/login">Send a new one</a>.</p>`;
}

function requestForm(csrf: string, pending: boolean): Html {
  if (pending) {
    return html`<h1>Request <span class="mark">sent</span></h1><p>We'll look at it soon and email you when it's done.</p>`;
  }
  return html`<h1>Request <span class="mark">free credits</span></h1>
<p>Free credits go to verified work emails, once per person. If you run a small company or work freelance and the
check got it wrong, tell us who you are and what you'll use WhichSitesUse for. A person reads every request.</p>
<form method="post" action="/request-credits">${csrfField(csrf)}
<label for="message" class="label">About you</label>
<textarea id="message" name="message" maxlength="2000" required placeholder="Your company or site, and what you're building"></textarea>
<button>send request</button></form>`;
}

/** The app (OAuth client) that sent someone to sign in, from the authorize link they'll return to. */
async function oauthClientFor(services: Services, next: string): Promise<Pick<Attribution, "oauth_client">> {
  if (!next.startsWith("/oauth/authorize?")) return {};
  const clientId = new URLSearchParams(next.slice(next.indexOf("?") + 1)).get("client_id");
  if (!clientId) return {};
  const { rows } = await services.db.query<{ client_name: string }>(`SELECT client_name FROM oauth_clients WHERE client_id = $1`, [clientId]);
  return rows[0] ? { oauth_client: rows[0].client_name.slice(0, 100) } : {};
}

/** A same-site path to return to after signing in, or null. Never another host. */
export function safeNext(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return null;
  if (value.length > 4000 || /[\r\n]/.test(value)) return null;
  return value;
}

function withNext(path: string, next: string): string {
  return next ? `${path}?next=${encodeURIComponent(next)}` : path;
}
