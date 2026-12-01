// Makes a password for the review account and the hash to put in REVIEW_LOGIN_PASSWORD_HASH.
// Usage: node scripts/review-password.mjs            (a new random password)
//        node scripts/review-password.mjs <password> (hash one you chose)
// Keep the password out of the repo: it goes to the directory's review form, the hash goes to Render.
import { randomBytes, scryptSync } from "node:crypto";

const password = process.argv[2] ?? randomBytes(18).toString("base64url");
const salt = randomBytes(16);
const hash = `scrypt:${salt.toString("hex")}:${scryptSync(password, salt, 64).toString("hex")}`;
console.log(`password: ${password}`);
console.log(`REVIEW_LOGIN_PASSWORD_HASH=${hash}`);
