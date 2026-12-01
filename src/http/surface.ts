import type { Caller } from "../operations/types.js";
import type { Services } from "../services.js";

/**
 * Which app a call comes through, where that changes what the server may say.
 *
 * ChatGPT's app rules don't allow selling digital goods inside ChatGPT: no checkout links, no
 * plans or prices, no upgrade prompts. So a call made through a ChatGPT connection gets the same
 * data with the buying left out (no buy_credits tool, no checkout links in errors, no prices in
 * get_balance), and a link to the docs that explain credits instead. Everyone else, Claude and
 * API keys included, keeps buy_credits.
 */
export type Surface = "default" | "chatgpt";

/** ChatGPT's own hosts: its client metadata documents and its OAuth return address live there. */
const CHATGPT_HOSTS = ["chatgpt.com", "openai.com"];

function isChatGptHost(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return CHATGPT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/**
 * Whether an OAuth client is ChatGPT: its client_id is a metadata document on ChatGPT's domain,
 * or it registered a return address there. Names are whatever a client typed, so they don't count.
 */
export function isChatGptClient(client: { client_id: string; redirect_uris: string[] }): boolean {
  return isChatGptHost(client.client_id) || client.redirect_uris.some(isChatGptHost);
}

/** Client ids don't change what they are, so one lookup per process is enough. */
const cache = new Map<string, Surface>();

/** The surface for a signed-in caller: an API key is "default"; an OAuth connection is whatever its client is. */
export async function surfaceFor(services: Services | null, caller: Caller | null | undefined): Promise<Surface> {
  const clientId = caller?.key.oauth_client_id;
  if (!services || !clientId) return "default";
  const known = cache.get(clientId);
  if (known) return known;
  const { rows } = await services.db.query<{ client_id: string; redirect_uris: string[] }>(
    `SELECT client_id, redirect_uris FROM oauth_clients WHERE client_id = $1`,
    [clientId],
  );
  const surface: Surface = rows[0] && isChatGptClient(rows[0]) ? "chatgpt" : "default";
  if (cache.size > 1000) cache.clear();
  cache.set(clientId, surface);
  return surface;
}
