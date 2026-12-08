import { describe, expect, it } from "vitest";
import { SEO_RULES } from "../src/seo/config.js";
import type { SeoDataset, SeoTechnology } from "../src/seo/dataset.js";
import { addTechReport, parseAdoption, parseGeo, TECH_REPORT_BASE, trendRange } from "../src/seo/techReport.js";

const CRAWL = "2026-11-01";

/** Recorded-shape fixtures: what /adoption and /geo-breakdown return, one technology at a time. */
const months = (n: number, last = "2026-11") => {
  const [y, m] = last.split("-").map(Number) as [number, number];
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(y, m - 1 - (n - 1 - i), 1)).toISOString().slice(0, 10));
};
const adoptionRows = (technology: string, n = 25) =>
  months(n).map((date, i) => ({ technology, date, adoption: { mobile: 1000 + i, desktop: 800 + i } }));
const vitals = (tested: number, good: number) => [
  { name: "overall", desktop: null, mobile: { good_number: good, tested } },
  { name: "LCP", desktop: null, mobile: { good_number: good + 1, tested } },
];
const geoRows = (technology: string) => [
  { date: "2026-11-01", geo: "ALL", technology, vitals: vitals(500_000, 200_000) },
  { date: "2026-11-01", geo: "United States of America", technology, vitals: vitals(180_000, 70_000) },
  { date: "2026-11-01", geo: "Brazil", technology, vitals: vitals(40_000, 9_000) },
  { date: "2026-11-01", geo: "Comoros", technology, vitals: vitals(0, 0) },
  { date: "2026-10-01", geo: "Germany", technology, vitals: vitals(900_000, 1) }, // an older month: ignored
];

const tech = (i: number, sites: number): SeoTechnology => ({
  slug: `tech-${i}`,
  name: i === 0 ? "Shopify" : `Tech ${i}`,
  categories: ["Ecommerce"],
  vendor_domain: null,
  note: null,
  sites,
  previous_sites: null,
  by_rank: [],
  top_sites: [],
  co_used: null,
  cwv: { tested: 0, good: 0 },
  versions: [],
  tlds: [],
});

/** 23 indexable technologies (3 batches) and one under the index bar. */
const dataset = (): SeoDataset => ({
  format_version: 1,
  crawl_date: CRAWL,
  crux_date: null,
  built_at: "2026-11-20T00:00:00.000Z",
  total_sites: 1_000_000,
  by_rank: [],
  cwv: { tested: 0, good: 0 },
  co_usage_sample_every: 25,
  technologies: [...Array.from({ length: 23 }, (_, i) => tech(i, 100_000 - i)), tech(99, 50)],
  categories: [],
});
const rules = { ...SEO_RULES, minPageSites: 1, minIndexSites: 1_000, minIndexTopSites: 0 };

interface Call {
  url: URL;
}

/** A fake Tech Report API: answers from the fixtures, tracks requests in flight, and fails on cue. */
function fakeApi(opts: { fail?: (u: URL, attempt: number) => "500" | "network" | null; missing?: Set<string> } = {}) {
  const calls: Call[] = [];
  const attempts = new Map<string, number>();
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = (async (input: string) => {
    const url = new URL(input);
    calls.push({ url });
    const attempt = (attempts.get(input) ?? 0) + 1;
    attempts.set(input, attempt);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 5));
      const failure = opts.fail?.(url, attempt);
      if (failure === "network") throw new TypeError("fetch failed");
      if (failure === "500") return new Response("oops", { status: 500 });
      const names = url.searchParams.get("technology")!.split(",").filter((n) => !opts.missing?.has(n));
      const rows = url.pathname.endsWith("/adoption") ? names.flatMap((n) => adoptionRows(n)) : names.flatMap(geoRows);
      return new Response(JSON.stringify(rows), { headers: { "content-type": "application/json" } });
    } finally {
      inFlight--;
    }
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, attempts, maxInFlight: () => maxInFlight };
}

const byName = (d: SeoDataset, name: string) => d.technologies.find((t) => t.name === name)!;

describe("trendRange", () => {
  it("covers trendMonths months ending at the crawl", () => {
    expect(trendRange("2026-11-01", 25)).toEqual({ start: "2024-11-01", end: "2026-11-01" });
    expect(trendRange("2026-02-01", 3)).toEqual({ start: "2025-12-01", end: "2026-02-01" });
  });
});

describe("parseAdoption", () => {
  it("maps rows to months, sorted, up to the crawl's month, per requested technology", () => {
    const rows = [
      { technology: "Shopify", date: "2026-12-01", adoption: { mobile: 9, desktop: 9 } }, // after the crawl
      ...adoptionRows("Shopify", 8).reverse(),
      ...adoptionRows("Not asked for", 8),
    ];
    const out = parseAdoption(rows, ["Shopify"], CRAWL);
    expect([...out.keys()]).toEqual(["Shopify"]);
    const points = out.get("Shopify")!;
    expect(points).toHaveLength(8);
    expect(points[0]).toEqual({ month: "2026-04", mobile: 1000, desktop: 800 });
    expect(points.at(-1)).toEqual({ month: "2026-11", mobile: 1007, desktop: 807 });
  });

  it("skips a technology with fewer than 6 months", () => {
    expect(parseAdoption(adoptionRows("Shopify", 5), ["Shopify"], CRAWL).size).toBe(0);
    expect(parseAdoption({ error: "nope" }, ["Shopify"], CRAWL).size).toBe(0);
  });
});

describe("parseGeo", () => {
  it("takes ALL as the total and the latest month's countries by origins, dropping empty ones", () => {
    const geo = parseGeo(geoRows("Shopify"), ["Shopify"], 10).get("Shopify")!;
    expect(geo.all).toEqual({ origins: 500_000, good: 200_000 });
    expect(geo.countries).toEqual([
      { country: "United States of America", origins: 180_000, good: 70_000 },
      { country: "Brazil", origins: 40_000, good: 9_000 },
    ]);
  });

  it("keeps the top maxCountries", () => {
    expect(parseGeo(geoRows("Shopify"), ["Shopify"], 1).get("Shopify")!.countries.map((c) => c.country)).toEqual([
      "United States of America",
    ]);
  });

  it("leaves geo out without an ALL row in the latest month", () => {
    const noAll = geoRows("Shopify").filter((r) => r.geo !== "ALL");
    expect(parseGeo(noAll, ["Shopify"], 10).has("Shopify")).toBe(false);
    // An ALL row from an older month doesn't count either.
    const staleAll = [...noAll, { date: "2026-10-01", geo: "ALL", technology: "Shopify", vitals: vitals(10, 5) }];
    expect(parseGeo(staleAll, ["Shopify"], 10).has("Shopify")).toBe(false);
  });
});

describe("addTechReport", () => {
  it("asks for the indexable technologies only: adoption 10 a request, countries 1 a request, at most 6 at once", async () => {
    const api = fakeApi();
    const out = await addTechReport(dataset(), { fetchImpl: api.fetchImpl, rules });
    expect(out.requested).toBe(23);
    expect(api.calls).toHaveLength(26); // 3 adoption batches + 23 single-technology geo requests
    expect(api.maxInFlight()).toBeLessThanOrEqual(6);
    const adoption = api.calls.filter((c) => c.url.pathname === "/v1/adoption");
    expect(adoption.map((c) => c.url.searchParams.get("technology")!.split(",").length)).toEqual([10, 10, 3]);
    expect(adoption[0]!.url.origin + "/v1").toBe(TECH_REPORT_BASE);
    expect(Object.fromEntries(adoption[0]!.url.searchParams)).toMatchObject({ geo: "ALL", rank: "ALL", start: "2024-11-01", end: CRAWL });
    const geo = api.calls.filter((c) => c.url.pathname === "/v1/geo-breakdown");
    expect(geo.map((c) => c.url.searchParams.get("technology")!.split(",").length)).toEqual(Array(23).fill(1));
    expect(Object.fromEntries(geo[0]!.url.searchParams)).toMatchObject({ rank: "ALL", start: CRAWL, end: CRAWL });
    expect(api.calls.every((c) => !c.url.searchParams.get("technology")!.includes("Tech 99"))).toBe(true);

    expect(out).toMatchObject({ trend: 23, geo: 23, failedRequests: 0 });
    const shopify = byName(out.data, "Shopify");
    expect(shopify.trend).toHaveLength(25);
    expect(shopify.geo!.all.origins).toBe(500_000);
    expect(byName(out.data, "Tech 99").trend).toBeUndefined();
  });

  it("URL-encodes names in the comma list", async () => {
    const api = fakeApi();
    const d = dataset();
    d.technologies[1] = { ...d.technologies[1]!, name: "Google Tag Manager & Co" };
    const out = await addTechReport(d, { fetchImpl: api.fetchImpl, rules });
    expect(api.calls[0]!.url.search).toContain("Google%20Tag%20Manager%20%26%20Co");
    expect(byName(out.data, "Google Tag Manager & Co").trend).toHaveLength(25);
  });

  it("leaves technologies the API doesn't know at null", async () => {
    const api = fakeApi({ missing: new Set(["Tech 3", "Tech 15"]) });
    const out = await addTechReport(dataset(), { fetchImpl: api.fetchImpl, rules });
    expect(byName(out.data, "Tech 3")).toMatchObject({ trend: null, geo: null });
    expect(byName(out.data, "Tech 15")).toMatchObject({ trend: null, geo: null });
    expect(out).toMatchObject({ trend: 21, geo: 21 });
  });

  it("retries a failed request once, then gives up on that batch without failing", async () => {
    // The second adoption batch answers 500 every time; Shopify's geo request fails once and then works.
    const api = fakeApi({
      fail: (u, attempt) =>
        u.pathname.endsWith("/adoption") && u.searchParams.get("technology")!.startsWith("Tech 10,")
          ? "500"
          : u.pathname.endsWith("/geo-breakdown") && u.searchParams.get("technology") === "Shopify" && attempt === 1
            ? "network"
            : null,
    });
    const out = await addTechReport(dataset(), { fetchImpl: api.fetchImpl, rules });
    expect(api.calls).toHaveLength(28); // 26 + one retry each
    expect(out.failedRequests).toBe(1);
    expect(byName(out.data, "Tech 12")).toMatchObject({ trend: null });
    expect(byName(out.data, "Tech 12").geo).not.toBeNull();
    expect(byName(out.data, "Shopify").geo).not.toBeNull();
    expect(out).toMatchObject({ trend: 13, geo: 23 });
  });

  it("doesn't retry a 4xx, and never throws", async () => {
    let calls = 0;
    const notFound = (async () => (calls++, new Response("no", { status: 404 }))) as unknown as typeof fetch;
    const out = await addTechReport(dataset(), { fetchImpl: notFound, rules });
    expect(calls).toBe(26);
    expect(out).toMatchObject({ trend: 0, geo: 0, failedRequests: 26 });

    const broken = (() => {
      throw new Error("boom");
    }) as unknown as typeof fetch;
    const none = await addTechReport(dataset(), { fetchImpl: broken, rules });
    expect(none).toMatchObject({ trend: 0, geo: 0 });
    expect(byName(none.data, "Shopify")).toMatchObject({ trend: null, geo: null });
  });

  it("times out a request that hangs", async () => {
    const hang = ((_: string, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const out = await addTechReport(dataset(), { fetchImpl: hang, rules, timeoutMs: 20 });
    expect(out).toMatchObject({ trend: 0, geo: 0, failedRequests: 26 });
  });
});
