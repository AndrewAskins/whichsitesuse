import { readFileSync } from "node:fs";
import { SITE_ORIGIN } from "../seo/config.js";
import type { Surface } from "./surface.js";

/**
 * MCP Apps views: small HTML cards an AI app (ChatGPT, Claude) draws in the conversation next to a
 * tool's result. A tool names its view in `_meta.ui.resourceUri`; the app reads that `ui://` resource
 * and sends the view the tool's result over postMessage. The view (src/views/results.html) is one
 * self-contained file: it loads nothing, so its content security policy allows nothing extra.
 *
 * Hosts cache a view by its URI, so a breaking change to the view gets a new one (results-v2).
 */

export const RESULTS_VIEW_URI = "ui://whichsitesuse/results-v1";
export const VIEW_MIME_TYPE = "text/html;profile=mcp-app";
/** Where a server announces it has views, in `capabilities.extensions`. */
export const APPS_EXTENSION_ID = "io.modelcontextprotocol/ui";
export const APPS_EXTENSIONS = { [APPS_EXTENSION_ID]: { mimeTypes: [VIEW_MIME_TYPE] } };

/** The view's `_meta` on the tool: the standard link, plus the names older ChatGPT builds read. */
export function viewToolMeta(invoking: string, invoked: string): Record<string, unknown> {
  return {
    ui: { resourceUri: RESULTS_VIEW_URI },
    "ui/resourceUri": RESULTS_VIEW_URI,
    "openai/outputTemplate": RESULTS_VIEW_URI,
    "openai/toolInvocation/invoking": invoking,
    "openai/toolInvocation/invoked": invoked,
  };
}

/**
 * The view resource's `_meta`. ChatGPT requires a widget domain for a submitted app: our own origin,
 * as `ui.domain` (MCP Apps) and `openai/widgetDomain` (its older name). Claude checks `ui.domain`
 * against its own format and won't draw a view with any other value, so other hosts only get the
 * ChatGPT-specific name.
 */
export function viewResourceMeta(surface: Surface): Record<string, unknown> {
  return {
    ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true, ...(surface === "chatgpt" ? { domain: SITE_ORIGIN } : {}) },
    "openai/widgetDomain": SITE_ORIGIN,
    "openai/widgetPrefersBorder": true,
    "openai/widgetCSP": { connect_domains: [], resource_domains: [] },
    "openai/widgetDescription":
      "Shows the result as a card: a domain's stack grouped by category with Core Web Vitals, a table of matching sites, " +
      "or a count by popularity rank. Don't repeat the card's rows; summarise what stands out and suggest a next step.",
  };
}

let cached: string | null = null;
/** The view's HTML, read once from next to this file (dist/views after a build, src/views in dev and tests). */
export function resultsViewHtml(): string {
  cached ??= readFileSync(new URL("../views/results.html", import.meta.url), "utf8");
  return cached;
}
