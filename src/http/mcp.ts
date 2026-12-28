import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { z } from "zod";
import { hasAdminAccess } from "../auth/accounts.js";
import { withoutCheckout } from "../operations/billing.js";
import type { Envelope } from "../operations/envelope.js";
import type { Operation } from "../operations/types.js";
import { credentialFrom, runOperation, type CallInfo, type GateDeps } from "./gate.js";
import { wwwAuthenticate } from "../web/oauth.js";
import { parseInput, toOperationError } from "./rest.js";
import { surfaceFor, type Surface } from "./surface.js";
import { APPS_EXTENSIONS, RESULTS_VIEW_URI, VIEW_MIME_TYPE, resultsViewHtml, viewResourceMeta, viewToolMeta } from "./views.js";
import { SITE_ORIGIN } from "../seo/config.js";

const INSTRUCTIONS_START =
  "WhichSitesUse answers two questions: which sites use a technology, and what a domain runs. " +
  "Start with find_technologies to get canonical slugs. count_sites is free and shows what a full " +
  "list would cost before you spend anything; pass max_credits on paid calls to cap spend. " +
  "Every response includes the crawl date, credits used and left, and an attribution line to keep. ";
const INSTRUCTIONS_SUPPORT =
  "If the person needs help you can't give from the docs (billing, their account, a wrong result, a bug), call " +
  "contact_support with their message once they agree; support replies to their account email.";

export const MCP_INSTRUCTIONS =
  INSTRUCTIONS_START +
  "Sign in with OAuth or send an API key as a Bearer token. When credits run out, call buy_credits and give the " +
  "person you're working for the checkout link: a human pays, and the credits show on the next get_balance. " +
  INSTRUCTIONS_SUPPORT;

/** Inside ChatGPT nothing is sold (see surface.ts): running out of credits is something to tell the person, not to fix. */
export const MCP_INSTRUCTIONS_NO_COMMERCE =
  INSTRUCTIONS_START +
  "If the credits run out, tell the person: the account owner adds credits on their WhichSitesUse account. " +
  INSTRUCTIONS_SUPPORT;

/**
 * The app icon, so a host can show it beside the connector (MCP serverInfo icons). The PNG is the same
 * file the ChatGPT plugin package uses; the SVG is the site's favicon.
 */
export const MCP_ICONS = [
  { src: `${SITE_ORIGIN}/assets/app-icon-512.png`, mimeType: "image/png", sizes: ["512x512"] },
  { src: `${SITE_ORIGIN}/assets/favicon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
];

export function buildMcpServer(
  operations: Operation<z.ZodRawShape, unknown>[],
  deps: GateDeps,
  call: CallInfo,
  version: string,
  surface: Surface = "default",
): McpServer {
  const noCommerce = surface === "chatgpt";
  const server = new McpServer(
    { name: "whichsitesuse", title: "WhichSitesUse", version, icons: MCP_ICONS },
    {
      instructions: noCommerce ? MCP_INSTRUCTIONS_NO_COMMERCE : MCP_INSTRUCTIONS,
      // MCP Apps: this server has views. Hosts that can't draw one just read the result.
      capabilities: { extensions: APPS_EXTENSIONS },
    },
  );

  server.registerResource(
    "results-view",
    RESULTS_VIEW_URI,
    {
      title: "WhichSitesUse results",
      description: "A card for lookup_domain, search_sites and count_sites results.",
      mimeType: VIEW_MIME_TYPE,
      _meta: viewResourceMeta(surface),
    },
    async () => ({
      contents: [{ uri: RESULTS_VIEW_URI, mimeType: VIEW_MIME_TYPE, text: resultsViewHtml(), _meta: viewResourceMeta(surface) }],
    }),
  );

  for (const op of operations) {
    if (op.adminOnly && !hasAdminAccess(call.caller)) continue;
    const variant = noCommerce ? op.noCommerce : undefined;
    if (variant === "hide") continue;
    server.registerTool(
      op.name,
      {
        title: op.title,
        description: variant?.description ?? op.description,
        inputSchema: op.input.shape,
        // Directories check these. No public tool deletes or overwrites anything: buy_credits only
        // makes a checkout link that a human opens and pays, and contact_support sends one message.
        annotations: {
          // The Claude directory reads the listing name from annotations.title, not the tool's title.
          title: op.title,
          readOnlyHint: op.rest.method === "get",
          destructiveHint: op.destructive ?? false,
          idempotentHint: op.rest.method === "get",
          openWorldHint: false,
        },
        ...(op.view ? { _meta: viewToolMeta(op.view.invoking, op.view.invoked) } : {}),
      },
      async (args: unknown) => {
        try {
          let body = await runOperation(op, parseInput(op, args), call, deps);
          if (variant?.data) body = { ...body, data: variant.data(body.data) } as Envelope<unknown>;
          return {
            content: [{ type: "text" as const, text: JSON.stringify(body) }],
            structuredContent: body as unknown as Record<string, unknown>,
          };
        } catch (err) {
          let opErr = toOperationError(err, op.name);
          if (noCommerce) opErr = withoutCheckout(opErr);
          return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(opErr.toJSON()) }] };
        }
      },
    );
  }
  return server;
}

/** Stateless Streamable HTTP: a fresh server and transport per request. */
export function mcpHandler(
  operations: Operation<z.ZodRawShape, unknown>[],
  deps: GateDeps,
  version: string,
) {
  return async (req: Request, res: Response) => {
    const call: CallInfo = {
      channel: "mcp",
      credential: credentialFrom(req.headers),
      ip: req.ip ?? "unknown",
      userAgent: req.get("user-agent"),
    };
    // With accounts on, MCP needs a credential. Claude, ChatGPT and other clients only start
    // OAuth when the transport answers 401 with WWW-Authenticate, so this can't be a tool error.
    if (deps.services) {
      const found = call.credential ? await deps.services.accounts.authenticate(call.credential) : null;
      if (!found) {
        res
          .status(401)
          .set("WWW-Authenticate", wwwAuthenticate(deps.services, call.credential ? "invalid_token" : undefined))
          .json({
            jsonrpc: "2.0",
            error: { code: -32001, message: "Sign in to WhichSitesUse (OAuth) or send an API key as a Bearer token." },
            id: null,
          });
        return;
      }
      call.caller = found;
    }
    const surface = await surfaceFor(deps.services, call.caller);
    const server = buildMcpServer(operations, deps, call, version, surface);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
}
