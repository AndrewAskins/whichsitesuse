import { Router, type Response } from "express";
import {
  SUPPORT_LIMITS,
  SUPPORT_TOPICS,
  SupportError,
  TOPIC_LABELS,
  sendSupportRequest,
  supportLinks,
  type SupportTopic,
} from "../support/requests.js";
import type { Services } from "../services.js";
import { csrfField, html, notice, page } from "./layout.js";
import { locals, requireAccount, requireCsrf } from "./session.js";

/**
 * The help page. Signed in, it has a short form that emails support with the account attached;
 * signed out, it gives the support address and a way to sign in. Email is always offered too.
 */
export function helpRoutes(services: Services): Router {
  const router = Router();
  const links = supportLinks(services.config);
  const mailto = `mailto:${links.email}?subject=${encodeURIComponent("WhichSitesUse support")}`;

  const render = (res: Response, opts: { sent?: boolean; error?: string; message?: string; topic?: string; status?: number } = {}) => {
    const { account, csrf } = locals(res);
    res.status(opts.status ?? 200).send(
      page({
        title: "Help",
        signedIn: Boolean(account),
        isAdmin: account?.is_admin,
        body: html`<h1>Need <span class="mark">help</span>?</h1>
${opts.sent ? notice(html`Sent. We'll reply by email to <b>${account?.email ?? ""}</b>.`, "ok") : ""}
${opts.error ? notice(opts.error) : ""}
${account
  ? html`<p>Tell us what's going on and we'll reply to <b class="nowrap">${account.email}</b>. Your plan, credits and recent errors are attached, so you don't need to explain who you are.</p>
<form method="post" action="/help" class="help-form">${csrfField(csrf)}
  <label for="topic" class="label">Topic</label>
  <select id="topic" name="topic">${SUPPORT_TOPICS.map(
    (t) => html`<option value="${t}"${opts.topic === t ? html` selected` : ""}>${TOPIC_LABELS[t]}</option>`,
  )}</select>
  <label for="message" class="label">Message</label>
  <textarea id="message" name="message" rows="7" minlength="${SUPPORT_LIMITS.minChars}" maxlength="${SUPPORT_LIMITS.maxChars}" required placeholder="What you tried, what happened, and any error code">${opts.message ?? ""}</textarea>
  <button class="primary">send message</button>
</form>
<p class="muted">Rather use email? Write to <a href="${mailto}">${links.email}</a>.</p>`
  : html`<p>Email <a href="${mailto}">${links.email}</a> and we'll get back to you. If you have an account, <a href="/login?next=%2Fhelp">sign in</a> to send a message with your account details attached.</p>`}
<h2>Answers in the docs</h2>
<ul class="help-links">
  <li><a href="${links.docs_url}">Quickstart</a>: keys, the first call and connecting an MCP client.</li>
  <li><a href="${links.errors_url}">Errors and limits</a>: what each error code means and the rate limits.</li>
</ul>
<p class="muted">Using WhichSitesUse through an agent? It can send us a message for you with the <code>contact_support</code> tool.</p>`,
      }),
    );
  };

  router.get("/help", (req, res) => render(res, { sent: req.query.sent === "1" }));

  router.post("/help", requireAccount, requireCsrf, async (req, res) => {
    const account = locals(res).account!;
    const message = String(req.body.message ?? "");
    const raw = String(req.body.topic ?? "");
    const topic = (SUPPORT_TOPICS as readonly string[]).includes(raw) ? (raw as SupportTopic) : "other";
    try {
      await sendSupportRequest(services, { account, message, topic, source: "portal" });
      res.redirect(303, "/help?sent=1");
    } catch (err) {
      if (!(err instanceof SupportError)) throw err;
      // Keep what they wrote, so a refused message isn't lost.
      render(res, { error: err.message, message, topic, status: err.code === "rate_limited" ? 429 : err.code === "invalid_input" ? 400 : 503 });
    }
  });

  return router;
}
