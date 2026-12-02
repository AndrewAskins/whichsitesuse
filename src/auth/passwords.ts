import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { Services } from "../services.js";

/**
 * Passwords, optional on every account beside magic links. Only a salted scrypt hash is stored, and
 * nothing here ever logs a password. Wrong passwords count against the account: after
 * MAX_FAILURES in a row, password sign-in is locked for LOCK_MINUTES (email links still work).
 * The review account's env-var password (reviewLogin.ts) is separate and unchanged.
 */

export const PASSWORD_MIN = 10;
/** scrypt's cost grows with input only a little, but there's no reason to hash megabytes. */
export const PASSWORD_MAX = 200;
export const MAX_FAILURES = 10;
export const LOCK_MINUTES = 15;

// N=2^15, r=8: 32 MiB and roughly 50-100 ms per hash. The parameters are stored with each hash,
// so they can be raised later without breaking old ones.
const PARAMS = { N: 32768, r: 8, p: 1 };
const KEY_LENGTH = 32;
const MAXMEM = 64 * 1024 * 1024;

function derive(password: string, salt: Buffer, p: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, KEY_LENGTH, { ...p, maxmem: MAXMEM }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, PARAMS);
  return `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  // The review account's REVIEW_LOGIN_PASSWORD_HASH format (reviewLogin.ts), copied onto that account at its
  // sign-in: scrypt:<salt hex>:<hash hex>, Node's default N=16384, r=8, p=1, 64 bytes, no normalization.
  const legacy = stored.match(/^scrypt:([0-9a-f]{32}):([0-9a-f]{128})$/);
  if (legacy) {
    const expected = Buffer.from(legacy[2]!, "hex");
    const actual = await new Promise<Buffer>((resolve, reject) =>
      scrypt(password, Buffer.from(legacy[1]!, "hex"), 64, (err, key) => (err ? reject(err) : resolve(key))),
    );
    return timingSafeEqual(actual, expected);
  }
  const [scheme, n, r, p, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = await derive(password, Buffer.from(salt, "base64url"), { N: Number(n), r: Number(r), p: Number(p) });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Hashed once at start-up and checked when there's no account, so a missing account takes as long as a wrong password. */
let dummy: Promise<string> | null = null;
export function burnTime(password: string): Promise<boolean> {
  dummy ??= hashPassword(randomBytes(16).toString("hex"));
  return dummy.then((h) => verifyPassword(password, h));
}

/** Why a new password can't be used, or null when it's fine. */
export function passwordProblem(password: string, email?: string): string | null {
  if (password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  if (email && password.trim().toLowerCase() === email.trim().toLowerCase()) return "Pick a password that isn't your email address.";
  return null;
}

export type PasswordCheck =
  | { ok: true }
  | { ok: false; reason: "wrong" | "locked" };

/**
 * Checks an account's password and keeps its failure count: a match clears it, a miss adds one, and the
 * MAX_FAILURES-th miss in a row locks password sign-in for LOCK_MINUTES. An account without a password
 * is a miss that counts nothing (there's nothing to guess).
 */
export async function checkAccountPassword(services: Services, accountId: string, password: string): Promise<PasswordCheck> {
  const { rows } = await services.db.query<{ password_hash: string | null; locked: boolean }>(
    `SELECT password_hash, coalesce(password_locked_until > now(), false) AS locked FROM accounts WHERE id = $1`,
    [accountId],
  );
  const row = rows[0];
  if (!row?.password_hash) {
    await burnTime(password);
    return { ok: false, reason: "wrong" };
  }
  if (row.locked) return { ok: false, reason: "locked" };
  if (await verifyPassword(password, row.password_hash)) {
    await clearFailures(services, accountId);
    return { ok: true };
  }
  const { rows: after } = await services.db.query<{ locked: boolean }>(
    `UPDATE accounts
        SET password_failures = CASE WHEN password_failures + 1 >= $2 THEN 0 ELSE password_failures + 1 END,
            password_locked_until = CASE WHEN password_failures + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE password_locked_until END
      WHERE id = $1
      RETURNING coalesce(password_locked_until > now(), false) AS locked`,
    [accountId, MAX_FAILURES, LOCK_MINUTES],
  );
  return { ok: false, reason: after[0]?.locked ? "locked" : "wrong" };
}

/** Proving the inbox (an email link) or knowing the password lifts a lock. */
export async function clearFailures(services: Services, accountId: string): Promise<void> {
  await services.db.query(
    `UPDATE accounts SET password_failures = 0, password_locked_until = NULL
      WHERE id = $1 AND (password_failures <> 0 OR password_locked_until IS NOT NULL)`,
    [accountId],
  );
}

/** Sets an already-hashed password and clears any lock. */
export async function setPasswordHash(services: Services, accountId: string, hash: string): Promise<void> {
  await services.db.query(
    `UPDATE accounts SET password_hash = $2, password_set_at = now(), password_failures = 0, password_locked_until = NULL, updated_at = now()
      WHERE id = $1`,
    [accountId, hash],
  );
}

/** Signs out every other browser, after a password change or reset. */
export async function endOtherSessions(services: Services, accountId: string, keepSessionId: string | null): Promise<void> {
  await services.db.query(`DELETE FROM web_sessions WHERE account_id = $1 AND id IS DISTINCT FROM $2`, [accountId, keepSessionId]);
}
