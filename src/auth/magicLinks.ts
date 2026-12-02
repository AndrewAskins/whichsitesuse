import type { Account } from "./accounts.js";
import { randomToken, sha256 } from "./tokens.js";
import type { Services } from "../services.js";

const TTL_MINUTES = { verify: 24 * 60, login: 30, reset: 30 } as const;
export type LinkPurpose = keyof typeof TTL_MINUTES;
/** The purposes /auth/:token signs in with. Reset links only work on /reset/:token. */
export const SIGN_IN_PURPOSES: readonly LinkPurpose[] = ["verify", "login"];

async function createToken(
  services: Services,
  accountId: string,
  purpose: LinkPurpose,
  passwordHash: string | null = null,
): Promise<string> {
  const token = randomToken(32);
  await services.db.query(
    `INSERT INTO login_tokens (account_id, token_hash, purpose, expires_at, password_hash)
     VALUES ($1, $2, $3, now() + make_interval(mins => $4), $5)`,
    [accountId, sha256(token), purpose, TTL_MINUTES[purpose], passwordHash],
  );
  return token;
}

function linkUrl(services: Services, path: string, next: string | null): string {
  // `next` is a same-site path (checked by the caller), e.g. an OAuth consent page to return to.
  return `${services.config.PUBLIC_BASE_URL}${path}${next ? `?next=${encodeURIComponent(next)}` : ""}`;
}

/**
 * Emails a one-time sign-in link. An unverified account always gets a "verify" link, and only a verify
 * link carries a password chosen at sign-up (set when that same link is used).
 */
export async function sendMagicLink(
  services: Services,
  account: Account,
  next: string | null = null,
  opts: { passwordHash?: string | null } = {},
): Promise<void> {
  const purpose: LinkPurpose = account.email_verified_at ? "login" : "verify";
  const verify = purpose === "verify";
  const token = await createToken(services, account.id, purpose, verify ? (opts.passwordHash ?? null) : null);
  const url = linkUrl(services, `/auth/${token}`, next);
  await services.mailer.send({
    to: account.email,
    template: verify ? "verify" : "login",
    data: { link: url },
    subject: verify ? "Confirm your WhichSitesUse email" : "Your WhichSitesUse sign-in link",
    text: verify
      ? `Hi,\n\nConfirm your email to finish signing up for WhichSitesUse:\n\n${url}\n\n` +
        `The link works once and lasts 24 hours. If you didn't sign up, ignore this email.\n`
      : `Hi,\n\nHere's your link to sign in to WhichSitesUse:\n\n${url}\n\n` +
        `It works once and lasts 30 minutes. If you didn't ask for it, ignore this email.\n`,
  });
}

/**
 * Emails a link to choose a new password (a verified account only). Until LOOPS_TEMPLATE_RESET is set,
 * it goes out with the sign-in template, whose button opens the same page.
 */
export async function sendResetLink(services: Services, account: Account, next: string | null = null): Promise<void> {
  const token = await createToken(services, account.id, "reset");
  const url = linkUrl(services, `/reset/${token}`, next);
  const ownTemplate = Boolean(services.config.LOOPS_TEMPLATE_RESET?.trim());
  await services.mailer.send({
    to: account.email,
    template: ownTemplate ? "reset" : "login",
    data: { link: url },
    subject: "Reset your WhichSitesUse password",
    text:
      `Hi,\n\nHere's your link to choose a new WhichSitesUse password:\n\n${url}\n\n` +
      `It works once and lasts 30 minutes. If you didn't ask for it, ignore this email and your password stays as it was.\n`,
  });
}

/**
 * Uses a link once. Returns its account, purpose and any password chosen with it, or null if it's
 * unknown, used, expired or not one of `purposes`.
 */
export async function consumeMagicLink(
  services: Services,
  token: string,
  purposes: readonly LinkPurpose[] = SIGN_IN_PURPOSES,
): Promise<{ accountId: string; purpose: LinkPurpose; passwordHash: string | null } | null> {
  const { rows } = await services.db.query<{ account_id: string; purpose: LinkPurpose; password_hash: string | null }>(
    `UPDATE login_tokens SET used_at = now()
      WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() AND purpose = ANY($2::text[])
      RETURNING account_id, purpose, password_hash`,
    [sha256(token), purposes],
  );
  const row = rows[0];
  return row ? { accountId: row.account_id, purpose: row.purpose, passwordHash: row.password_hash } : null;
}

/** True while a link is still usable, without using it (for the confirm page). */
export async function magicLinkValid(
  services: Services,
  token: string,
  purposes: readonly LinkPurpose[] = SIGN_IN_PURPOSES,
): Promise<boolean> {
  const { rowCount } = await services.db.query(
    `SELECT 1 FROM login_tokens WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() AND purpose = ANY($2::text[])`,
    [sha256(token), purposes],
  );
  return (rowCount ?? 0) > 0;
}
