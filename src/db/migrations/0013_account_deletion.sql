-- Deleting an account at its owner's request (src/auth/deleteAccount.ts).

-- The privacy page keeps abuse records and free-credit decisions after an account closes, so those rows
-- now outlive the account with the link removed, as usage_events already do.
ALTER TABLE abuse_signals DROP CONSTRAINT abuse_signals_account_id_fkey;
ALTER TABLE abuse_signals ADD CONSTRAINT abuse_signals_account_id_fkey
  FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE SET NULL;

ALTER TABLE free_grants ALTER COLUMN account_id DROP NOT NULL;
ALTER TABLE free_grants DROP CONSTRAINT free_grants_account_id_fkey;
ALTER TABLE free_grants ADD CONSTRAINT free_grants_account_id_fkey
  FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE SET NULL;
-- When the account closed, which starts the clock on how long the decision is kept. From then on
-- email_normalized holds a keyed hash of the address, not the address.
ALTER TABLE free_grants ADD COLUMN account_closed_at timestamptz;
-- One decision per open account's inbox. Someone who comes back after closing gets a new row beside the old one.
ALTER TABLE free_grants DROP CONSTRAINT free_grants_email_normalized_key;
CREATE UNIQUE INDEX free_grants_email_normalized_open ON free_grants (email_normalized) WHERE account_id IS NOT NULL;
CREATE INDEX free_grants_email_normalized_idx ON free_grants (email_normalized);

-- Admin tools over MCP and the API are off for every key and connection, an admin's own included,
-- until that admin turns them on for one from the admin page.
ALTER TABLE api_keys ADD COLUMN admin_access boolean NOT NULL DEFAULT false;
