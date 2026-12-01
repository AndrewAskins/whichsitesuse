-- Lets the admin Support tab mark a request done (src/web/admin.ts). Null while it's open.
ALTER TABLE support_requests ADD COLUMN resolved_at timestamptz;
