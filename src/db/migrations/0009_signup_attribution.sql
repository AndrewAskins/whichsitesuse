-- Where an account came from, stored once when it's created (src/analytics/attribution.ts):
-- the first visit's UTM tags, referrer and landing page, and the app that sent them, if any.
ALTER TABLE accounts ADD COLUMN signup_attribution jsonb;
