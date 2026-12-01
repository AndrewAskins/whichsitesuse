import { isTrial, type Account } from "../auth/accounts.js";
import { PLANS } from "../billing/plans.js";
import type { Config } from "../config.js";
import { log } from "../log.js";
import { SITE_ORIGIN } from "../seo/config.js";
import type { Services } from "../services.js";

/**
 * Support requests, from the help form on the account pages and from the contact_support
 * tool. Each one is stored, then emailed to SUPPORT_EMAIL with the account's context (email,
 * plan, credits, recent errors) so nobody has to ask who they are. It goes out with the support
 * Loops template (Reply-To set to the customer), or the admin-alert one until that is configured.
 */

export const SUPPORT_TOPICS = ["billing", "account", "data", "bug", "other"] as const;
export type SupportTopic = (typeof SUPPORT_TOPICS)[number];

export const TOPIC_LABELS: Record<SupportTopic, string> = {
  billing: "Billing or credits",
  account: "Account or API keys",
  data: "The data (a missing or wrong result)",
  bug: "Something's broken",
  other: "Something else",
};

/** Per account, across the help form and the tool, so an agent in a loop can't flood the inbox. */
export const SUPPORT_LIMITS = {
  minChars: 10,
  maxChars: 4000,
  perHour: 3,
  perDay: 10,
} as const;

export type SupportSource = "portal" | "mcp" | "api";

export class SupportError extends Error {
  constructor(
    readonly code: "invalid_input" | "rate_limited" | "unavailable",
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export interface SupportRequest {
  account: Account;
  message: string;
  topic?: SupportTopic;
  source: SupportSource;
  /** The app that sent it: an OAuth client's name or the API key's name. */
  client?: string | null;
}

export interface SupportResult {
  id: string;
  /** True when the same message was already sent in the last day; nothing new was emailed. */
  duplicate: boolean;
}

/** Where to get help, for the help page, tool results and errors. One source for the links. */
export function supportLinks(config: Config) {
  return {
    email: config.SUPPORT_EMAIL,
    help_url: `${config.PUBLIC_BASE_URL}/help`,
    docs_url: `${SITE_ORIGIN}/docs/`,
    errors_url: `${SITE_ORIGIN}/docs/errors/`,
  };
}

/** Checks the limits, stores the request and emails it. Throws SupportError when it can't. */
export async function sendSupportRequest(services: Services, req: SupportRequest): Promise<SupportResult> {
  const message = req.message.trim();
  if (message.length < SUPPORT_LIMITS.minChars) {
    throw new SupportError("invalid_input", `Write a little more (at least ${SUPPORT_LIMITS.minChars} characters) so we know what's wrong.`);
  }
  if (message.length > SUPPORT_LIMITS.maxChars) {
    throw new SupportError("invalid_input", `Keep it under ${SUPPORT_LIMITS.maxChars.toLocaleString("en-US")} characters.`);
  }
  const topic: SupportTopic = req.topic ?? "other";
  const { account } = req;

  const { rows: recent } = await services.db.query<{ last_hour: number; last_day: number; oldest_hour: Date | null; oldest_day: Date | null; same: string | null }>(
    `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS last_hour,
            count(*)::int AS last_day,
            min(created_at) FILTER (WHERE created_at > now() - interval '1 hour') AS oldest_hour,
            min(created_at) AS oldest_day,
            (array_agg(id::text ORDER BY created_at DESC) FILTER (WHERE status = 'sent' AND message = $2))[1] AS same
       FROM support_requests
      WHERE account_id = $1 AND created_at > now() - interval '1 day'`,
    [account.id, message],
  );
  const r = recent[0]!;
  // A repeat (an agent retrying, a double submit) is answered as sent, without a second email.
  if (r.same) return { id: r.same, duplicate: true };
  if (r.last_hour >= SUPPORT_LIMITS.perHour || r.last_day >= SUPPORT_LIMITS.perDay) {
    const hourly = r.last_hour >= SUPPORT_LIMITS.perHour;
    const oldest = new Date((hourly ? r.oldest_hour : r.oldest_day) ?? Date.now());
    const wait = Math.max(60, Math.ceil((oldest.getTime() + (hourly ? 3600_000 : 86400_000) - Date.now()) / 1000));
    throw new SupportError(
      "rate_limited",
      `You've sent ${hourly ? `${SUPPORT_LIMITS.perHour} requests in the last hour` : `${SUPPORT_LIMITS.perDay} requests today`}. ` +
        `We have them and will reply by email. For anything new, write to ${services.config.SUPPORT_EMAIL}.`,
      wait,
    );
  }

  const { rows } = await services.db.query<{ id: string }>(
    `INSERT INTO support_requests (account_id, source, topic, message, client) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [account.id, req.source, topic, message, req.client?.slice(0, 120) ?? null],
  );
  const id = rows[0]!.id;

  try {
    // The support template sets Reply-To to the customer, so a reply reaches them, and lays each
    // detail out on its own line from the structured parts. Until its id is configured, the
    // admin-alert template carries the same content as plain text, and the reply goes to its sender.
    const replyable = Boolean(services.config.LOOPS_TEMPLATE_SUPPORT?.trim());
    const parts = await supportEmailParts(services, { ...req, message, topic }, id);
    const text = supportEmailText(parts, replyable);
    const subject = `Support: ${account.email} (${TOPIC_LABELS[topic]})`;
    await services.mailer.send({
      to: services.config.SUPPORT_EMAIL,
      template: replyable ? "support" : "adminAlert",
      data: replyable
        ? {
            subject,
            replyTo: account.email,
            // Also sent so a template that still lays out \`text\` keeps working while a new one is set up.
            text,
            email: parts.email,
            summary: parts.summary,
            message: parts.message.map((line) => ({ line })),
            details: parts.details,
            errors: parts.errors.map((line) => ({ line })),
            requestId: parts.requestId,
          }
        : { subject, text },
      subject: `[WhichSitesUse] ${subject}`,
      text,
    });
  } catch (err) {
    log.error({ err, supportRequest: id }, "support request email failed");
    await services.db.query(`UPDATE support_requests SET status = 'failed' WHERE id = $1`, [id]);
    throw new SupportError(
      "unavailable",
      `Your message didn't go through on our side. Please email ${services.config.SUPPORT_EMAIL} instead.`,
    );
  }
  await services.db.query(`UPDATE support_requests SET status = 'sent' WHERE id = $1`, [id]);
  return { id, duplicate: false };
}

const SOURCE_LABELS: Record<SupportSource, string> = {
  portal: "the help form on the account page",
  mcp: "an agent, through the contact_support tool",
  api: "the REST API (POST /v1/support)",
};

/** What a support email says, in parts the template lays out one per line. */
export interface SupportEmailParts {
  email: string;
  /** Topic and where it came from, e.g. "Billing or credits · the help form on the account page". */
  summary: string;
  /** The message's lines, blank lines dropped (email clients collapse newlines inside one value). */
  message: string[];
  details: { label: string; value: string }[];
  /** Errors from the last 7 days, newest first, or one line saying there were none. */
  errors: string[];
  requestId: string;
}

/** Who, what, and the account context that usually answers "what happened?". */
export async function supportEmailParts(
  services: Services,
  req: SupportRequest & { topic: SupportTopic },
  id: string,
): Promise<SupportEmailParts> {
  const { account } = req;
  const [balance, errors] = await Promise.all([
    services.ledger.balance(account.id),
    services.db.query<{ operation: string; channel: string; error_code: string | null; created_at: Date }>(
      `SELECT operation, channel, error_code, created_at FROM usage_events
        WHERE account_id = $1 AND status = 'error' AND created_at > now() - interval '7 days'
        ORDER BY created_at DESC LIMIT 5`,
      [account.id],
    ),
  ]);
  const n = (v: number) => v.toLocaleString("en-US");
  const plan = account.plan === "none" ? "no plan" : `${PLANS[account.plan].name}${account.plan_renews_at ? `, renews ${day(account.plan_renews_at)}` : ""}`;
  return {
    email: account.email,
    summary: `${TOPIC_LABELS[req.topic]} · ${SOURCE_LABELS[req.source]}${req.client ? ` (${req.client})` : ""}`,
    message: req.message.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
    details: [
      { label: "Plan", value: plan },
      { label: "Credits", value: `${n(balance.total)} (plan ${n(balance.plan)}, top-up ${n(balance.topup)}, free ${n(balance.trial)})` },
      { label: "Trial limits", value: isTrial(account) ? "yes (never paid, no active plan)" : "no" },
      { label: "Status", value: `${account.status}${account.suspended_reason ? ` (${account.suspended_reason})` : ""}` },
      { label: "Signed up", value: day(account.created_at) },
      { label: "Account id", value: account.id },
    ],
    errors: errors.rows.length
      ? errors.rows.map((e) => `${e.created_at.toISOString().slice(0, 16).replace("T", " ")} UTC ${e.operation} (${e.channel}): ${e.error_code ?? "error"}`)
      : ["none"],
    requestId: id,
  };
}

/** The same content as plain text: for the admin-alert fallback, the log mailer and tests. */
export function supportEmailText(p: SupportEmailParts, replyable = false): string {
  return [
    replyable
      ? `From: ${p.email} (replying to this email reaches them)`
      : `From: ${p.email}. Reply to that address: replying to this email reaches you, not them.`,
    p.summary,
    "",
    "Message:",
    ...p.message,
    "",
    "Account:",
    ...p.details.map((d) => `- ${d.label}: ${d.value}`),
    "",
    "Errors in the last 7 days:",
    ...p.errors.map((e) => `- ${e}`),
    "",
    `Request id: ${p.requestId}`,
  ].join("\n");
}

const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

export interface SupportRow {
  id: string;
  account_id: string;
  email: string;
  plan: Account["plan"];
  source: SupportSource;
  topic: SupportTopic;
  message: string;
  client: string | null;
  /** Delivery: "failed" means the email never went out, so the request only lives here. */
  status: "pending" | "sent" | "failed";
  created_at: Date;
  resolved_at: Date | null;
  /** The account's balance now, all buckets. */
  credits: number;
}

/** Support requests for the admin tab: open ones (all, newest first) or the latest done ones. */
export async function listSupportRequests(services: Services, which: "open" | "done", limit = 100): Promise<SupportRow[]> {
  const { rows } = await services.db.query<Omit<SupportRow, "credits">>(
    `SELECT r.id, r.account_id, a.email::text AS email, a.plan, r.source, r.topic, r.message, r.client, r.status,
            r.created_at, r.resolved_at
       FROM support_requests r JOIN accounts a ON a.id = r.account_id
      WHERE ${which === "open" ? "r.resolved_at IS NULL" : "r.resolved_at IS NOT NULL"}
      ORDER BY ${which === "open" ? "r.created_at" : "r.resolved_at"} DESC
      LIMIT $1`,
    [limit],
  );
  const balances = new Map<string, number>();
  for (const id of new Set(rows.map((r) => r.account_id))) balances.set(id, (await services.ledger.balance(id)).total);
  return rows.map((r) => ({ ...r, credits: balances.get(r.account_id) ?? 0 }));
}

export async function openSupportCount(services: Services): Promise<number> {
  const { rows } = await services.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM support_requests WHERE resolved_at IS NULL`);
  return rows[0]!.n;
}

/** Marks a request done (or open again). Returns false when nothing changed. */
export async function setSupportResolved(services: Services, id: string, done: boolean): Promise<boolean> {
  const { rowCount } = await services.db.query(
    done
      ? `UPDATE support_requests SET resolved_at = now() WHERE id = $1 AND resolved_at IS NULL`
      : `UPDATE support_requests SET resolved_at = NULL WHERE id = $1 AND resolved_at IS NOT NULL`,
    [id],
  );
  return Boolean(rowCount);
}
