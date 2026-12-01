import type { Config } from "../config.js";
import { log } from "../log.js";

/**
 * Product events go to PostHog from the server only: sign-ups, MCP and API calls, and payments.
 * The person is always the account id. Nothing here runs in a visitor's browser.
 */
export interface AnalyticsEvent {
  event: string;
  /** The account id. */
  distinctId: string;
  properties?: Record<string, unknown>;
}

export interface Analytics {
  /** Fire and forget: never throws and never holds up the request that sent it. */
  capture(event: AnalyticsEvent): void;
}

/** How long one send to PostHog may take before it's dropped. */
export const CAPTURE_TIMEOUT_MS = 3000;

/** Sends each event to PostHog's capture endpoint. A failure is logged and dropped. */
export class PostHogAnalytics implements Analytics {
  private readonly url: string;

  constructor(
    private readonly key: string,
    host: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.url = `${host.replace(/\/+$/, "")}/i/v0/e/`;
  }

  capture({ event, distinctId, properties = {} }: AnalyticsEvent): void {
    const body = JSON.stringify({
      api_key: this.key,
      event,
      distinct_id: distinctId,
      // The server's own address isn't the visitor's, so GeoIP would only place everyone in Render's region.
      properties: { $lib: "whichsitesuse-server", $geoip_disable: true, ...properties },
      timestamp: new Date().toISOString(),
    });
    void this.fetchFn(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS),
    })
      .then((res) => {
        if (!res.ok) log.warn({ event, status: res.status }, "PostHog rejected an event");
      })
      .catch((err: unknown) => log.warn({ event, err: (err as Error).message }, "PostHog event not sent"));
  }
}

/** Without POSTHOG_KEY (local work and tests), events go nowhere. */
export const noAnalytics: Analytics = { capture() {} };

export function createAnalytics(config: Config): Analytics {
  return config.POSTHOG_KEY ? new PostHogAnalytics(config.POSTHOG_KEY, config.POSTHOG_HOST) : noAnalytics;
}

/** Keeps every event, for tests. */
export class MemoryAnalytics implements Analytics {
  readonly events: AnalyticsEvent[] = [];
  capture(event: AnalyticsEvent): void {
    this.events.push(event);
  }
  named(name: string): AnalyticsEvent[] {
    return this.events.filter((e) => e.event === name);
  }
}
