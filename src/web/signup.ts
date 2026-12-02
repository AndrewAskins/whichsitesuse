import { Router, type Request, type Response } from "express";
import { recordSignal } from "../abuse/alerts.js";
import { attributionFields, attributionFrom, attributionProperties, type Attribution } from "../analytics/attribution.js";
import { RateLimiter } from "../abuse/rateLimit.js";
import { parseEmail } from "../auth/email.js";
import { emailDomainStatus } from "../auth/emailLists.js";
import { decideFreeGrant } from "../auth/freeGrant.js";
import { consumeMagicLink, magicLinkValid, sendMagicLink, sendResetLink } from "../auth/magicLinks.js";
import {
  LOCK_MINUTES,
  PASSWORD_MIN,
  burnTime,
  checkAccountPassword,
  clearFailures,
  endOtherSessions,
  hashPassword,
  passwordProblem,
  setPasswordHash,
} from "../auth/passwords.js";
import type { Account } from "../auth/accounts.js";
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
/** Password sign-in and reset tries per IP per hour. Each account also locks after 10 misses in a row (auth/passwords.ts). */
const PASSWORD_TRIES_PER_IP_PER_HOUR = 30;
/** Reset emails per account per hour, so one inbox can't be flooded from many networks. */
const RESETS_PER_ACCOUNT_PER_HOUR = 3;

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

  const hiddenFields = (res: Response, next: string, attribution: Attribution | undefined) =>
    html`${csrfField(locals(res).csrf)}<input type="hidden" name="fp" value=""><input type="hidden" name="next" value="${next}">
${Object.entries(attributionFields(attribution ?? {})).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}`;

  /**
   * Sign in: a password, or a blank password for an emailed link (which also makes an account for a new
   * email, as this form always has). Agents and older pages that post only an email get a link.
   */
  const signInPage = (res: Response, opts: { error?: string; email?: string; next?: string; attribution?: Attribution } = {}) => {
    const next = opts.next ?? "";
    return res.status(opts.error ? 400 : 200).send(
      page({
        title: "Sign in",
        head: turnstileHead,
        body: html`<h1>Sign <span class="mark">in</span></h1>
<p>Enter your password, or leave it blank and we'll email you a sign-in link.</p>
${notice(opts.error)}
<form method="post" action="/login">${hiddenFields(res, next, opts.attribution)}
<label for="email" class="label">Email</label>
<input id="email" name="email" type="email" required autocomplete="username" value="${opts.email ?? ""}" placeholder="you@company.com">
<label for="password" class="label">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" maxlength="200">
${turnstileWidget}
<div class="row"><button>sign in</button><button class="secondary" name="method" value="link" formnovalidate>email me a link</button></div></form>${FINGERPRINT_SCRIPT}
<p class="muted"><a href="${withNext("/login/forgot", next)}">Forgot your password?</a> New here? <a href="${withNext("/signup", next)}">Create an account</a>.</p>
${reviewLoginEnabled(config) ? html`<p class="muted">Reviewing WhichSitesUse for an app directory? <a href="${withNext("/login/review", next)}">Sign in to the review account with its password</a>.</p>` : html``}`,
      }),
    );
  };

  /** Sign up: an email, and a password if they want one, set once the emailed link confirms the address. */
  const signUpPage = (res: Response, opts: { error?: string; email?: string; next?: string; attribution?: Attribution } = {}) => {
    const next = opts.next ?? "";
    return res.status(opts.error ? 400 : 200).send(
      page({
        title: "Sign up",
        head: turnstileHead,
        body: html`<h1>Create an <span class="mark">account</span></h1>
<p>We'll email you a link to confirm your address. Verified work emails get ${FREE_GRANT.credits} free credits, once.</p>
${notice(opts.error)}
<form method="post" action="/signup">${hiddenFields(res, next, opts.attribution)}
<label for="email" class="label">Email</label>
<input id="email" name="email" type="email" required autocomplete="email" value="${opts.email ?? ""}" placeholder="you@company.com">
<label for="password" class="label">Password (optional)</label>
<input id="password" name="password" type="password" autocomplete="new-password" minlength="${PASSWORD_MIN}" maxlength="200" aria-describedby="password-help">
<p id="password-help" class="muted hint">At least ${PASSWORD_MIN} characters, or leave it blank and sign in with emailed links.</p>
${turnstileWidget}
<button>create account</button></form>${FINGERPRINT_SCRIPT}
<p class="muted">Already have an account? <a href="${withNext("/login", next)}">Sign in</a>.</p>`,
      }),
    );
  };

  const checkInbox = (res: Response, email: string, next: string, withPassword = false) =>
    res.send(
      page({
        title: "Check your inbox",
        body: html`<h1>Check your <span class="mark">inbox</span></h1>
<p>We sent a link to <b>${email}</b>. Open it on this device to carry on. It works once.</p>
${withPassword ? html`<p>Your password starts working once you've confirmed your email with that link.</p>` : html``}
<p class="muted">Nothing after a few minutes? Check spam, or <a href="${withNext("/login", next)}">try a different email</a>.</p>`,
      }),
    );

  const limited = (req: Request) => emailLimiter.hit(`email:${req.ip}`, EMAILS_PER_IP_PER_HOUR) > 0;

  const showForm = (form: typeof signInPage) => (req: Request, res: Response) => {
    const next = safeNext(req.query.next);
    if (locals(res).account) return res.redirect(303, next ?? "/account");
    form(res, { next: next ?? "", attribution: attributionFrom(req.query as Record<string, unknown>, req.get("referer")) });
  };
  router.get("/login", showForm(signInPage));
  router.get("/signup", showForm(signUpPage));

  // Every answer is the same for known and new emails, so the form doesn't reveal who has an account.
  // A password typed at sign-up is hashed here and rides on the confirm link; it is never stored on an
  // account whose inbox hasn't been proved, and an existing account just gets a sign-in link.
  const continueWithEmail = async (req: Request, res: Response, form: typeof signInPage, password = "") => {
    const rawEmail = String(req.body.email ?? "");
    const next = safeNext(req.body.next) ?? "";
    const attribution = attributionFrom(req.body as Record<string, unknown>);
    const again = (error: string) => form(res, { error, email: rawEmail, next, attribution });
    const parsed = parseEmail(rawEmail);
    if (!parsed) return again("That doesn't look like an email address.");
    const problem = password ? passwordProblem(password, parsed.email) : null;
    if (problem) return again(problem);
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
    const passwordHash = password && account && !account.email_verified_at ? await hashPassword(password) : null;
    if (account) await sendMagicLink(services, account, next || null, { passwordHash });
    checkInbox(res, parsed.email, next, Boolean(password));
  };

  const passwordLimiter = new RateLimiter(3600_000);
  const passwordLimited = (req: Request) => passwordLimiter.hit(`pw:${req.ip}`, PASSWORD_TRIES_PER_IP_PER_HOUR) > 0;

  /** Signs someone in after a correct password. ADMIN_EMAILS can gain an address, as on a link sign-in. */
  const signInWithPassword = async (req: Request, res: Response) => {
    const email = String(req.body.email ?? "");
    const password = String(req.body.password ?? "");
    const next = safeNext(req.body.next) ?? "";
    const attribution = attributionFrom(req.body as Record<string, unknown>);
    const again = (error: string) => signInPage(res, { error, email, next, attribution });
    if (passwordLimited(req)) return again("Too many tries from this network. Try again in an hour, or use an email link.");
    const parsed = parseEmail(email);
    if (!parsed) return again("That doesn't look like an email address.");
    // The review account's env-var password works here too, since reviewers land on this form when they connect.
    const review = password.length <= 200 ? checkReviewLogin(config, email, password) : null;
    if (review) return signInReviewAccount(req, res, review, next);

    const wrong = "That email and password don't match. Try again, or leave the password blank and we'll email you a link.";
    let account = await services.accounts.byNormalizedEmail(parsed.normalized);
    if (!account || !account.email_verified_at || password.length > 200) {
      await burnTime(password.slice(0, 200));
      log.warn({ ip: req.ip }, "password sign-in refused");
      return again(wrong);
    }
    const check = await checkAccountPassword(services, account.id, password);
    if (!check.ok) {
      log.warn({ ip: req.ip, account: account.id, reason: check.reason }, "password sign-in refused");
      if (check.reason === "locked") {
        return again(`Too many wrong passwords for this account, so password sign-in is paused for up to ${LOCK_MINUTES} minutes. You can still get an email link by leaving the password blank.`);
      }
      return again(wrong);
    }
    if (adminEmails(config).has(account.email.toLowerCase()) && !account.is_admin) {
      account = await services.accounts.markVerified(account.id, true);
    }
    await startSession(services, res, account.id);
    res.redirect(303, next || "/account");
  };

  router.post("/login", requireCsrf, (req, res) => {
    const password = String(req.body.password ?? "");
    if (password && req.body.method !== "link") return signInWithPassword(req, res);
    return continueWithEmail(req, res, signInPage);
  });
  // The sign-up page, and older pages and agents that post an email here.
  router.post("/signup", requireCsrf, (req, res) => continueWithEmail(req, res, signUpPage, String(req.body.password ?? "")));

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
    // The link proves the inbox: a password chosen with this sign-up applies now, and any lock lifts.
    if (used.passwordHash) await setPasswordHash(services, account.id, used.passwordHash);
    else await clearFailures(services, account.id);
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
          with_password: Boolean(used.passwordHash),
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
<p>For app directory reviewers. This page takes the review account only, and the same email and password also work on the <a href="${withNext("/login", opts.next)}">normal sign-in page</a>.</p>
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
    await signInReviewAccount(req, res, normalized, next);
  });

  /**
   * The review account after its env-var password matched, on /login or /login/review. The password proves
   * this is the review account, so the first sign-in makes it (verified, with no free grant: an admin gives
   * it credits); its inbox may not exist, so it never waits on a magic link. Its hash is also copied onto the
   * account, which makes it an ordinary password account: once that's happened in production, the two
   * REVIEW_LOGIN_* env vars can go and the same email and password keep working on /login.
   */
  async function signInReviewAccount(req: Request, res: Response, normalized: string, next: string) {
    let account: Account | null = await services.accounts.byNormalizedEmail(normalized);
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
    if (!account.password_set_at) await setPasswordHash(services, account.id, config.REVIEW_LOGIN_PASSWORD_HASH!);
    await startSession(services, res, account.id);
    res.redirect(303, next || "/account");
  }

  // Forgotten passwords: a link to choose a new one, emailed to a verified account. The answer is the same
  // whether or not the email has an account. An unverified account gets its confirm link instead.
  const resetLimiter = new RateLimiter(3600_000);
  const forgotPage = (res: Response, opts: { error?: string; email?: string; next: string }) =>
    res.status(opts.error ? 400 : 200).send(
      page({
        title: "Reset your password",
        body: html`<h1>Reset your <span class="mark">password</span></h1>
<p>Enter your account's email and we'll send you a link to choose a new password. The link works even if you've never set a password.</p>
${notice(opts.error)}
<form method="post" action="/login/forgot">${csrfField(locals(res).csrf)}<input type="hidden" name="next" value="${opts.next}">
<label for="email" class="label">Email</label>
<input id="email" name="email" type="email" required autocomplete="username" value="${opts.email ?? ""}" placeholder="you@company.com">
<div><button>email me a reset link</button></div></form>
<p class="muted">Remembered it? <a href="${withNext("/login", opts.next)}">Sign in</a>.</p>`,
      }),
    );
  router.get("/login/forgot", (req, res) => forgotPage(res, { next: safeNext(req.query.next) ?? "" }));
  router.post("/login/forgot", requireCsrf, async (req, res) => {
    const email = String(req.body.email ?? "");
    const next = safeNext(req.body.next) ?? "";
    const parsed = parseEmail(email);
    if (!parsed) return forgotPage(res, { error: "That doesn't look like an email address.", email, next });
    if (limited(req)) return forgotPage(res, { error: "Too many emails from this network. Try again in an hour.", email, next });
    const account = await services.accounts.byNormalizedEmail(parsed.normalized);
    if (account && resetLimiter.hit(`reset:${account.id}`, RESETS_PER_ACCOUNT_PER_HOUR) === 0) {
      if (account.email_verified_at) await sendResetLink(services, account, next || null);
      else await sendMagicLink(services, account, next || null);
    }
    res.send(
      page({
        title: "Check your inbox",
        body: html`<h1>Check your <span class="mark">inbox</span></h1>
<p>If <b>${parsed.email}</b> has an account, we've sent it a link to choose a new password. The link works once and lasts 30 minutes.</p>
<p class="muted">Nothing after a few minutes? Check spam, or <a href="${withNext("/login/forgot", next)}">try a different email</a>.</p>`,
      }),
    );
  });

  // As with sign-in links, GET only shows the form, so a mail scanner opening the link doesn't use it up.
  const resetForm = (res: Response, token: string, next: string, error?: string) =>
    res.status(error ? 400 : 200).send(
      page({
        title: "Choose a new password",
        body: html`<h1>Choose a new <span class="mark">password</span></h1>
${notice(error)}
<form method="post" action="${withNext(`/reset/${token}`, next)}">${csrfField(locals(res).csrf)}
<label for="password" class="label">New password</label>
<input id="password" name="password" type="password" required autocomplete="new-password" minlength="${PASSWORD_MIN}" maxlength="200" aria-describedby="password-help">
<p id="password-help" class="muted hint">At least ${PASSWORD_MIN} characters. Saving it signs you out of every other browser.</p>
<button>save password</button></form>`,
      }),
    );
  const expiredReset = () =>
    page({
      title: "Link expired",
      body: html`<h1>That link has <span class="mark">expired</span></h1>
<p>Reset links work once and last 30 minutes. <a href="/login/forgot">Get a new one</a>.</p>`,
    });
  router.get("/reset/:token", async (req, res) => {
    const token = String(req.params.token);
    if (!(await magicLinkValid(services, token, ["reset"]))) return res.status(400).send(expiredReset());
    resetForm(res, token, safeNext(req.query.next) ?? "");
  });
  router.post("/reset/:token", requireCsrf, async (req, res) => {
    const token = String(req.params.token);
    const next = safeNext(req.query.next) ?? "";
    if (passwordLimited(req)) return resetForm(res, token, next, "Too many tries from this network. Try again in an hour.");
    const password = String(req.body.password ?? "");
    const problem = passwordProblem(password);
    // Checked before the link is used, so a too-short password doesn't cost the link.
    if (problem) return resetForm(res, token, next, problem);
    const used = await consumeMagicLink(services, token, ["reset"]);
    const account = used ? await services.accounts.byId(used.accountId) : null;
    if (!account) return res.status(400).send(expiredReset());
    await setPasswordHash(services, account.id, await hashPassword(password));
    await endOtherSessions(services, account.id, null);
    await startSession(services, res, account.id);
    res.redirect(303, next || "/account?msg=password_reset");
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
