import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

/** An env var left empty counts as unset. */
const optional = <T extends z.ZodType>(type: T) =>
  z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), type.optional());

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:3000"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  // App database (accounts, keys, credits). Optional so the query service can run read-only.
  DATABASE_URL: z.string().optional(),

  // Snapshot of the monthly dataset, as Parquet files on local disk.
  SNAPSHOT_DIR: z.string().default("./data/snapshot"),

  // Kill switch: when false, rows whose source is "httparchive" are never served.
  SERVE_HTTPARCHIVE: bool.default(true),

  // BigQuery, in the WhichSitesUse Google Cloud project only.
  GCP_PROJECT_ID: z.string().optional(),
  GOOGLE_APPLICATION_CREDENTIALS_JSON: z.string().optional(),
  BIGQUERY_MAX_BYTES_BILLED: z.coerce.number().int().positive().default(200 * 1024 ** 3),

  // Pipeline cron job mode.
  PIPELINE_MODE: z.enum(["dry-run", "measure", "sample", "monthly", "seo", "report"]).default("dry-run"),
  // report mode: technologies (slugs or names) to profile from the published snapshot, for site copy.
  REPORT_TECHNOLOGIES: z.string().default("hubspot,salesforce,shopify,stripe"),
  // sample mode: one real domain and a few technology counts, for site copy.
  SAMPLE_ORIGIN: z.string().url().default("https://www.allbirds.com"),
  SAMPLE_TECHNOLOGIES: z.string().default("Shopify,React,HubSpot,Stripe,WordPress,Next.js"),
  // sample mode skips any query whose dry run is bigger than this many GiB.
  SAMPLE_MAX_GIB: z.coerce.number().positive().default(60),
  // Pipeline storage. GCS holds BigQuery's raw Parquet export for a few hours;
  // R2 holds the finished snapshots the query service downloads.
  GCS_BUCKET: z.string().optional(),
  PIPELINE_WORK_DIR: z.string().default("./data/pipeline"),
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().default("whichsitesuse-snapshots"),
  // DuckDB memory caps; DuckDB spills to disk beyond them.
  PIPELINE_MEMORY_LIMIT: z.string().default("1200MB"),
  PIPELINE_THREADS: z.coerce.number().int().positive().default(2),
  SNAPSHOT_MEMORY_LIMIT: z.string().default("256MB"),
  // A local SEO dataset file for the programmatic pages (local work and the static preview).
  // Unset in production, where the API reads seo/current.json from R2.
  SEO_DATASET_PATH: z.string().optional(),
  // How often the query service checks R2 for a newer snapshot (and SEO dataset).
  SNAPSHOT_POLL_MINUTES: z.coerce.number().int().positive().default(360),

  // Pins the monthly run to one crawl month. Empty means unpinned (the newest crawl).
  CRAWL_DATE: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().regex(/^\d{4}-\d{2}-01$/).optional(),
  ),

  // Signs magic links, sessions, CSRF tokens, checkout links and hashes device fingerprints.
  // Required in production; a fixed dev value is used elsewhere.
  SESSION_SECRET: z.string().min(32).optional(),

  // The token OpenAI's plugin portal shows when it verifies that we own the MCP server's domain. Served
  // as plain text at /.well-known/openai-apps-challenge; unset, that path is a 404.
  OPENAI_APPS_CHALLENGE: optional(z.string().trim().max(512)),

  // One review account that app directories (ChatGPT's reviewers) sign in to with a password, since they
  // can't open a magic link. Both unset (the default) turns the password sign-in off. The hash comes from
  // `node scripts/review-password.mjs`: scrypt:<salt hex>:<hash hex>.
  REVIEW_LOGIN_EMAIL: optional(z.string().email()),
  REVIEW_LOGIN_PASSWORD_HASH: optional(z.string().regex(/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/)),

  // Stripe, WhichSitesUse's own account (test mode until launch).
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),

  // Transactional email through Loops (magic links, alerts). Without the key, emails are logged instead
  // of sent. Each email is a Loops transactional template; the ids aren't secret (see src/mail/mailer.ts).
  LOOPS_API_KEY: z.string().optional(),
  LOOPS_TEMPLATE_VERIFY: z.string().optional(),
  LOOPS_TEMPLATE_LOGIN: z.string().optional(),
  // Password reset links. Until it's set, they go out with the sign-in template.
  LOOPS_TEMPLATE_RESET: z.string().optional(),
  LOOPS_TEMPLATE_CREDITS_APPROVED: z.string().optional(),
  LOOPS_TEMPLATE_CREDITS_DENIED: z.string().optional(),
  LOOPS_TEMPLATE_ADMIN_ALERT: z.string().optional(),
  // Support requests. Until it's set, they go out with the admin-alert template (no Reply-To).
  LOOPS_TEMPLATE_SUPPORT: z.string().optional(),

  // PostHog, for product events sent from the server (sign-ups, MCP and API calls, payments).
  // Without the key no events are sent. The key is a project token, not a secret.
  POSTHOG_KEY: z.string().optional(),
  POSTHOG_HOST: z.string().url().default("https://us.i.posthog.com"),

  // Cloudflare Turnstile on sign-up. Without both keys the check is skipped (local work only).
  TURNSTILE_SITE_KEY: z.string().optional(),
  TURNSTILE_SECRET_KEY: z.string().optional(),

  // Comma-separated emails that become admins when they verify, and where abuse alerts go.
  ADMIN_EMAILS: z.string().default(""),
  ADMIN_ALERT_EMAIL: z.string().optional(),
  // Where support requests from the account page and the contact_support tool go, and the address
  // the help page shows for email. The same address the terms and privacy pages give.
  SUPPORT_EMAIL: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().email().default("andrew@discoshrimp.lol"),
  ),
  // Alert when more free grants than this go out in one UTC day.
  ALERT_GRANTS_PER_DAY: z.coerce.number().int().positive().default(25),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment:\n${issues.join("\n")}`);
  }
  return parsed.data;
}

const DEV_SECRET = "dev-only-secret-not-for-production-use-000000";

/** The signing secret; refuses to run production without a real one. */
export function sessionSecret(config: Config): string {
  if (config.SESSION_SECRET) return config.SESSION_SECRET;
  if (config.NODE_ENV === "production") throw new Error("SESSION_SECRET must be set in production");
  return DEV_SECRET;
}

export function adminEmails(config: Config): Set<string> {
  return new Set(
    config.ADMIN_EMAILS.split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

export const ATTRIBUTION =
  "Technology data from HTTP Archive (httparchive.org), detected with its open-source Wappalyzer fork. Core Web Vitals from the Chrome UX Report.";
