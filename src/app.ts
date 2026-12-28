import express from "express";
import { RateLimiter } from "./abuse/rateLimit.js";
import { turnstileEnabled } from "./auth/turnstile.js";
import { stripeWebhookHandler } from "./billing/webhooks.js";
import type { Config } from "./config.js";
import type { Snapshot } from "./data/snapshot.js";
import type { GateDeps } from "./http/gate.js";
import { mcpHandler } from "./http/mcp.js";
import { publicCors, publicRouter } from "./http/public.js";
import { restRouter } from "./http/rest.js";
import { adminOperations, operations as publicOperations } from "./operations/index.js";
import type { Operation } from "./operations/types.js";
import { ogRouter } from "./og/routes.js";
import { seoRouter } from "./seo/routes.js";
import { SITE_ORIGIN } from "./seo/config.js";
import type { PagePlan } from "./seo/pages.js";
import type { Services } from "./services.js";
import { cors, oauthApiRoutes } from "./web/oauth.js";
import { webRouter } from "./web/router.js";

export const VERSION = "0.1.1";

export interface AppDeps {
  config: Config;
  getSnapshot: () => Snapshot | null;
  /** App database services; without them only the free tools answer, anonymously. */
  services?: Services | null;
  limiter?: RateLimiter;
  /** Tests swap in extra operations; the app serves the real list. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  operations?: Operation<any, any>[];
  /** The programmatic SEO pages' data; without it those routes answer 404. */
  getSeoPlan?: () => PagePlan | null;
}

export function createApp({
  config,
  getSnapshot,
  services = null,
  limiter = new RateLimiter(),
  operations = publicOperations,
  getSeoPlan = () => null,
}: AppDeps) {
  const app = express();
  app.disable("x-powered-by");
  // Render puts one proxy in front of the service; req.ip is then the caller's address.
  app.set("trust proxy", 1);

  // Stripe signs the raw body, so this route must come before express.json().
  if (services) app.post("/stripe/webhook", express.raw({ type: "application/json", limit: "1mb" }), stripeWebhookHandler(services));

  app.use(express.json({ limit: "256kb" }));

  const deps: GateDeps = { config, getSnapshot, services, limiter };

  app.get("/health", publicCors(), (_req, res) => {
    const snapshot = getSnapshot();
    res.json({
      ok: true,
      version: VERSION,
      snapshot: snapshot ? { crawl_date: snapshot.manifest.crawl_date, counts: snapshot.manifest.counts } : null,
      serving_httparchive: config.SERVE_HTTPARCHIVE,
      accounts: services !== null,
      billing: services?.stripe != null,
      // The site key is public; the homepage needs it to show the bot check.
      turnstile_site_key: turnstileEnabled(config) ? config.TURNSTILE_SITE_KEY : null,
    });
  });

  app.use("/v1/public", publicRouter({ config, getSnapshot, services }));
  // The admin tools need accounts to check who's calling; the gate hides them from everyone else.
  const served = services ? [...operations, ...adminOperations] : operations;
  app.use("/v1", restRouter(served, deps));

  if (services) app.use(oauthApiRoutes(services));

  // OpenAI's plugin portal checks this token to confirm we own the MCP server's domain.
  app.get("/.well-known/openai-apps-challenge", (_req, res) => {
    if (!config.OPENAI_APPS_CHALLENGE) return res.status(404).type("text/plain").send("Not found");
    res.type("text/plain").send(config.OPENAI_APPS_CHALLENGE);
  });

  const mcp = mcpHandler(served, deps, VERSION);
  app.use("/mcp", cors);
  app.post("/mcp", mcp);
  // Stateless server: no SSE stream to resume and no session to delete.
  app.get("/mcp", (_req, res) => res.status(405).set("Allow", "POST").end());
  app.delete("/mcp", (_req, res) => res.status(405).set("Allow", "POST").end());

  // Before the web router, so public pages never set a session cookie.
  app.use(seoRouter(getSeoPlan));
  app.use(ogRouter(getSeoPlan));

  if (services) app.use(webRouter(services));

  // People who open api.whichsitesuse.com in a browser land in their account (or sign-in), not on a JSON 404.
  app.get("/", (_req, res) => res.redirect(302, services ? "/account" : SITE_ORIGIN));

  app.use((_req, res) => res.status(404).json({ error: { code: "not_found", message: "No such endpoint." } }));
  return app;
}
