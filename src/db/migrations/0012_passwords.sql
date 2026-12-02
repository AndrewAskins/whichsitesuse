-- Optional passwords for every account, beside magic links (src/auth/passwords.ts).

-- "scrypt$N$r$p$<salt b64url>$<hash b64url>"; null means the account signs in by email link only.
ALTER TABLE accounts ADD COLUMN password_hash text;
ALTER TABLE accounts ADD COLUMN password_set_at timestamptz;
-- Wrong passwords in a row; reaching the limit locks password sign-in until password_locked_until.
ALTER TABLE accounts ADD COLUMN password_failures integer NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN password_locked_until timestamptz;

-- Password reset links ride on the magic-link table, with their own purpose.
ALTER TABLE login_tokens DROP CONSTRAINT login_tokens_purpose_check;
ALTER TABLE login_tokens ADD CONSTRAINT login_tokens_purpose_check CHECK (purpose IN ('verify', 'login', 'reset'));
-- A password chosen at sign-up waits on that sign-up's confirm link and is set only when that link is used,
-- so a password someone typed for an inbox they don't own never applies to it unless the owner opens that link.
ALTER TABLE login_tokens ADD COLUMN password_hash text;
