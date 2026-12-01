import { scryptSync, timingSafeEqual } from "node:crypto";
import type { Config } from "../config.js";
import { parseEmail } from "./email.js";

/**
 * The review account's password sign-in. App directories review a connector by signing in themselves,
 * and ChatGPT's review rules ask for a working login with no sign-up step and no second factor, which a
 * magic link can't give. So one account, named in REVIEW_LOGIN_EMAIL, can also sign in with a password
 * whose scrypt hash is in REVIEW_LOGIN_PASSWORD_HASH. Every other account signs in by email only.
 */

const KEY_LENGTH = 64;

export function reviewLoginEnabled(config: Config): boolean {
  return Boolean(config.REVIEW_LOGIN_EMAIL && config.REVIEW_LOGIN_PASSWORD_HASH);
}

/** "scrypt:<salt hex>:<hash hex>", the format REVIEW_LOGIN_PASSWORD_HASH takes. */
export function hashReviewPassword(password: string, salt: Buffer): string {
  return `scrypt:${salt.toString("hex")}:${scryptSync(password, salt, KEY_LENGTH).toString("hex")}`;
}

/**
 * The review account's normalized email when this email and password are its own, otherwise null.
 * The hash is checked even when the email doesn't match, so a wrong email takes as long as a wrong password.
 */
export function checkReviewLogin(config: Config, email: string, password: string): string | null {
  if (!reviewLoginEnabled(config)) return null;
  // An empty password never signs in, even if the stored hash was made from one by mistake.
  if (password.length === 0) return null;
  const [, saltHex, hashHex] = config.REVIEW_LOGIN_PASSWORD_HASH!.split(":");
  const expected = Buffer.from(hashHex!, "hex");
  const actual = scryptSync(password, Buffer.from(saltHex!, "hex"), KEY_LENGTH);
  const passwordOk = timingSafeEqual(actual, expected);
  const given = parseEmail(email)?.normalized;
  const review = parseEmail(config.REVIEW_LOGIN_EMAIL!)?.normalized;
  return passwordOk && given && review && given === review ? review : null;
}
