import { log } from "../log.js";
import { SEO_RULES, type SeoRules } from "./config.js";
import type { GeoBreakdown, SeoDataset, TrendPoint } from "./dataset.js";
import { PagePlan } from "./pages.js";

/**
 * Adoption history and the country breakdown for the technology pages, from HTTP Archive's
 * public Tech Report API (free, no key; the same Wappalyzer names our technologies carry).
 * Read once a month by the pipeline for the indexable technologies only. Both are extras:
 * any failure leaves a technology's trend and geo null and never stops the publish.
 */
export const TECH_REPORT_BASE = "https://cdn.httparchive.org/v1";

/**
 * Technologies per adoption request, requests in flight, and each request's timeout. The country
 * breakdown goes one technology per request: the API takes about 4 seconds per technology on a
 * cold cache (Dec 2026), so a batch of 10 ran past 30 seconds and every batch timed out.
 */
export const TECH_REPORT_BATCH = 10;
export const TECH_REPORT_CONCURRENCY = 6;
export const TECH_REPORT_TIMEOUT_MS = 60_000;
/** A trend with fewer months than this isn't worth drawing. */
export const TREND_MIN_POINTS = 6;

interface AdoptionRow {
  technology?: string;
  date?: string;
  adoption?: { mobile?: number | null; desktop?: number | null } | null;
}

interface GeoVital {
  name?: string;
  mobile?: { good_number?: number | null; tested?: number | null } | null;
}

interface GeoRow {
  technology?: string;
  date?: string;
  geo?: string;
  vitals?: GeoVital[] | null;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** The first day of the month `months - 1` months before the crawl, and the crawl date itself. */
export function trendRange(crawlDate: string, months: number): { start: string; end: string } {
  const [y, m] = crawlDate.split("-").map(Number) as [number, number];
  const first = new Date(Date.UTC(y, m - 1 - (months - 1), 1));
  return { start: first.toISOString().slice(0, 10), end: crawlDate };
}

/** Monthly points per requested technology, oldest first, up to the crawl's month; short series are left out. */
export function parseAdoption(rows: unknown, names: readonly string[], crawlDate: string): Map<string, TrendPoint[]> {
  const wanted = new Set(names);
  const lastMonth = crawlDate.slice(0, 7);
  const byTech = new Map<string, Map<string, TrendPoint>>();
  for (const r of Array.isArray(rows) ? (rows as AdoptionRow[]) : []) {
    if (!r?.technology || !wanted.has(r.technology) || typeof r.date !== "string" || !r.adoption) continue;
    const month = r.date.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month) || month > lastMonth) continue;
    const points = byTech.get(r.technology) ?? byTech.set(r.technology, new Map()).get(r.technology)!;
    points.set(month, { month, mobile: num(r.adoption.mobile), desktop: num(r.adoption.desktop) });
  }
  const out = new Map<string, TrendPoint[]>();
  for (const [name, points] of byTech) {
    if (points.size < TREND_MIN_POINTS) continue;
    out.set(name, [...points.values()].sort((a, b) => a.month.localeCompare(b.month)));
  }
  return out;
}

/** The "overall" vital's mobile counts: origins tested, and how many pass. */
function overall(r: GeoRow): { origins: number; good: number } | null {
  const v = (r.vitals ?? []).find((x) => x?.name === "overall")?.mobile;
  return v ? { origins: num(v.tested), good: num(v.good_number) } : null;
}

/**
 * Per requested technology: the ALL row and its top countries by origins, from the latest
 * month the API returned for it. No ALL row (or no origins in it) means no breakdown.
 */
export function parseGeo(rows: unknown, names: readonly string[], maxCountries: number): Map<string, GeoBreakdown> {
  const wanted = new Set(names);
  const byTech = new Map<string, GeoRow[]>();
  for (const r of Array.isArray(rows) ? (rows as GeoRow[]) : []) {
    if (!r?.technology || !wanted.has(r.technology) || typeof r.date !== "string" || typeof r.geo !== "string") continue;
    (byTech.get(r.technology) ?? byTech.set(r.technology, []).get(r.technology)!).push(r);
  }
  const out = new Map<string, GeoBreakdown>();
  for (const [name, all] of byTech) {
    const latest = all.reduce((d, r) => (r.date! > d ? r.date! : d), "");
    const rows = all.filter((r) => r.date === latest);
    const total = rows.find((r) => r.geo === "ALL");
    const totals = total ? overall(total) : null;
    if (!totals || totals.origins <= 0) continue;
    const countries = rows
      .filter((r) => r.geo !== "ALL")
      .flatMap((r) => {
        const o = overall(r);
        return o && o.origins > 0 ? [{ country: r.geo!, ...o }] : [];
      })
      .sort((a, b) => b.origins - a.origins || a.country.localeCompare(b.country))
      .slice(0, maxCountries);
    out.set(name, { all: totals, countries });
  }
  return out;
}

/** GET a JSON array, retrying once on a network error, timeout or 5xx. Null when it still fails. */
async function getJson(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<unknown[] | null> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { final: true });
      const body = (await res.json()) as unknown;
      return Array.isArray(body) ? body : [];
    } catch (err) {
      lastErr = err;
      if ((err as { final?: boolean }).final) break;
    }
  }
  log.warn({ url, err: String(lastErr) }, "tech report request failed; those technologies keep no trend or geo");
  return null;
}

/** Runs tasks with at most `limit` at once. */
async function pool<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

const technologyParam = (names: readonly string[]) => names.map(encodeURIComponent).join(",");

/** Trend and geo for the given HTTP Archive technology names, as far as the API answers. */
export async function fetchTechReport(
  names: readonly string[],
  crawlDate: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; rules?: Pick<SeoRules, "trendMonths" | "maxCountries"> } = {},
): Promise<{ trend: Map<string, TrendPoint[]>; geo: Map<string, GeoBreakdown>; failedRequests: number }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? TECH_REPORT_TIMEOUT_MS;
  const rules = opts.rules ?? SEO_RULES;
  const { start, end } = trendRange(crawlDate, rules.trendMonths);
  // A comma would split one name into two in the request, so such names are skipped.
  const usable = [...new Set(names)].filter((n) => n && !n.includes(","));
  const batches: string[][] = [];
  for (let i = 0; i < usable.length; i += TECH_REPORT_BATCH) batches.push(usable.slice(i, i + TECH_REPORT_BATCH));

  const trend = new Map<string, TrendPoint[]>();
  const geo = new Map<string, GeoBreakdown>();
  let failedRequests = 0;
  const adoptionTasks = batches.map((batch) => async () => {
    const rows = await getJson(`${TECH_REPORT_BASE}/adoption?technology=${technologyParam(batch)}&geo=ALL&rank=ALL&start=${start}&end=${end}`, fetchImpl, timeoutMs);
    if (rows === null) return void failedRequests++;
    for (const [name, points] of parseAdoption(rows, batch, crawlDate)) trend.set(name, points);
  });
  const geoTasks = usable.map((name) => async () => {
    const rows = await getJson(`${TECH_REPORT_BASE}/geo-breakdown?technology=${technologyParam([name])}&rank=ALL&start=${end}&end=${end}`, fetchImpl, timeoutMs);
    if (rows === null) return void failedRequests++;
    for (const [n, breakdown] of parseGeo(rows, [name], rules.maxCountries)) geo.set(n, breakdown);
  });
  const tasks = [...adoptionTasks, ...geoTasks];
  await pool(tasks, TECH_REPORT_CONCURRENCY);
  return { trend, geo, failedRequests };
}

/**
 * Fills `trend` and `geo` on the indexable technologies (PagePlan decides which). Never throws:
 * a technology the API doesn't answer for keeps null.
 */
export async function addTechReport(
  data: SeoDataset,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; rules?: SeoRules } = {},
): Promise<{ data: SeoDataset; requested: number; trend: number; geo: number; failedRequests: number }> {
  const rules = opts.rules ?? SEO_RULES;
  const plan = new PagePlan(data, rules);
  const indexed = data.technologies.filter((t) => plan.indexedTech.has(t.slug));
  let report: Awaited<ReturnType<typeof fetchTechReport>>;
  try {
    report = await fetchTechReport(
      indexed.map((t) => t.name),
      data.crawl_date,
      { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs, rules },
    );
  } catch (err) {
    log.warn({ err: String(err) }, "tech report unavailable; pages show no trend or geo");
    report = { trend: new Map(), geo: new Map(), failedRequests: 0 };
  }
  const indexedSlugs = new Set(indexed.map((t) => t.slug));
  let trend = 0;
  let geo = 0;
  const technologies = data.technologies.map((t) => {
    if (!indexedSlugs.has(t.slug)) return t;
    const tr = report.trend.get(t.name) ?? null;
    const g = report.geo.get(t.name) ?? null;
    if (tr) trend++;
    if (g) geo++;
    return { ...t, trend: tr, geo: g };
  });
  return { data: { ...data, technologies }, requested: indexed.length, trend, geo, failedRequests: report.failedRequests };
}
