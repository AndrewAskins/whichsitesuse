-- Support requests from the account page's help form and the contact_support tool (src/support/requests.ts).
-- Kept so the per-account limits survive restarts, and so a request whose email failed isn't lost.
CREATE TABLE support_requests (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  source      text NOT NULL CHECK (source IN ('portal', 'mcp', 'api')),
  topic       text NOT NULL,
  message     text NOT NULL,
  -- The app that sent it (an OAuth client's name, or the API key's name), for MCP and API requests.
  client      text,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_requests_account_idx ON support_requests (account_id, created_at DESC);
