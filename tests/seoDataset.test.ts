import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Snapshot } from "../src/data/snapshot.js";
import { buildSeoDataset, slugify, type SeoDataset } from "../src/seo/dataset.js";
import { buildFixtureSnapshot, detection, QUERY_FIXTURE_ROWS, site } from "./helpers/fixtureSnapshot.js";

let snapshot: Snapshot;
let data: SeoDataset;
const rules = { minPageSites: 1, coUsageSampleEvery: 1, coUsageMinSample: 1, coUsageMinLift: 0, coUsageMinPair: 1 };

beforeAll(async () => {
  snapshot = await Snapshot.open(await buildFixtureSnapshot(QUERY_FIXTURE_ROWS), { serveHttpArchive: true });
  data = await buildSeoDataset(snapshot, { rules, now: new Date("2026-11-20T00:00:00Z") });
});
afterAll(() => snapshot.close());

const tech = (slug: string) => data.technologies.find((t) => t.slug === slug)!;

describe("buildSeoDataset", () => {
  it("carries the crawl and site totals", () => {
    expect(data.crawl_date).toBe("2026-10-01");
    expect(data.total_sites).toBe(8);
    expect(data.by_rank.at(-1)).toEqual({ rank_bucket: null, sites: 2 });
  });

  it("counts a technology by rank bucket, best bucket first", () => {
    const shopify = tech("shopify");
    expect(shopify.by_rank).toEqual([
      { rank_bucket: 1000, sites: 1 },
      { rank_bucket: 10000, sites: 2 },
      { rank_bucket: 100000, sites: 1 },
      { rank_bucket: null, sites: 1 },
    ]);
  });

  it("lists named sites best rank first and leaves unranked sites out", () => {
    expect(tech("shopify").top_sites.map((s) => s.domain)).toEqual(["store-d.co.uk", "shop-a.com", "shop-h.com", "store-e.com"]);
  });

  it("counts CWV passes on mobile field data", () => {
    // shop-a passes all three, store-d fails LCP, shop-h fails LCP; store-e and live-c have no mobile data.
    expect(tech("shopify").cwv).toEqual({ tested: 3, good: 1 });
  });

  it("groups versions to major.minor and counts TLDs", () => {
    expect(tech("wordpress").versions).toEqual(
      expect.arrayContaining([{ version: "6.8", sites: 1 }, { version: "6.4", sites: 1 }, { version: "5.9", sites: 1 }]),
    );
    expect(tech("shopify").tlds[0]).toEqual({ tld: "com", sites: 3 });
  });

  it("finds technologies used alongside", () => {
    const co = tech("shopify").co_used!;
    expect(co.map((c) => c.slug)).toContain("klaviyo");
    const klaviyo = co.find((c) => c.slug === "klaviyo")!;
    expect(klaviyo.share).toBe(0.4); // 2 of 5 Shopify sites
  });

  it("groups pages into categories", () => {
    const email = data.categories.find((c) => c.slug === "email-marketing")!;
    expect(email.technologies).toEqual(["klaviyo", "doppler"]);
    expect(email.sites_estimate).toBe(4);
  });

  it("records last month's count for change", async () => {
    const next = await buildSeoDataset(snapshot, { rules, previous: data });
    expect(next.technologies.find((t) => t.slug === "shopify")!.previous_sites).toBe(tech("shopify").sites);
  });

  it("leaves out technologies under the page threshold", async () => {
    const strict = await buildSeoDataset(snapshot, { rules: { ...rules, minPageSites: 3 } });
    // The fixture's technologies.site_count is hand-set (Shopify 3, the rest lower), and it is the first filter.
    expect(strict.technologies.map((t) => t.slug)).toEqual(["shopify"]);
  });

  it("slugifies category names", () => {
    expect(slugify("Email marketing")).toBe("email-marketing");
    expect(slugify("Tag managers & analytics")).toBe("tag-managers-and-analytics");
  });
});

describe("co-usage companions", () => {
  // Shopify runs on sites 1, 3, 4, 5 and 8. Cloudflare (a CDN) is on all five and Cart Functionality
  // (a generic detection) on three, so before the filter they'd take the top places ahead of Klaviyo (two).
  // Mystery has no categories at all and still counts as useful.
  let snap: Snapshot;
  beforeAll(async () => {
    snap = await Snapshot.open(
      await buildFixtureSnapshot({
        technologies: [
          ...QUERY_FIXTURE_ROWS.technologies,
          { tech_id: 7, name: "Cloudflare", slug: "cloudflare", categories: ["CDN"], vendor_domain: null, aliases: [], note: null, site_count: 5 },
          { tech_id: 8, name: "Cart Functionality", slug: "cart-functionality", categories: ["Ecommerce"], vendor_domain: null, aliases: [], note: null, site_count: 3 },
          { tech_id: 9, name: "Mystery", slug: "mystery", categories: null, vendor_domain: null, aliases: [], note: null, site_count: 3 },
        ],
        sites: QUERY_FIXTURE_ROWS.sites,
        site_tech: [
          ...QUERY_FIXTURE_ROWS.site_tech,
          ...[1, 3, 4, 5, 8].map((s) => detection(s, 7)),
          ...[1, 3, 4].map((s) => detection(s, 8)),
          ...[1, 3, 4].map((s) => detection(s, 9)),
        ],
      }),
      { serveHttpArchive: true },
    );
  });
  afterAll(() => snap.close());

  it("leaves plumbing and generic detections out before taking the top companions", async () => {
    const d = await buildSeoDataset(snap, { rules: { ...rules, coUsageMax: 2 } });
    const shopify = d.technologies.find((t) => t.slug === "shopify")!;
    expect(shopify.co_used!.map((c) => c.slug)).toEqual(["mystery", "klaviyo"]);
    const all = await buildSeoDataset(snap, { rules });
    const slugs = all.technologies.find((t) => t.slug === "shopify")!.co_used!.map((c) => c.slug);
    expect(slugs).not.toContain("cloudflare");
    expect(slugs).not.toContain("cart-functionality");
    // The filter is on the companion only: Cloudflare's own page still lists Shopify.
    expect(all.technologies.find((t) => t.slug === "cloudflare")!.co_used!.map((c) => c.slug)).toContain("shopify");
  });
});

describe("buildSeoDataset vendor sites and featured examples", () => {
  it("leaves the vendor's own site out of top sites and keeps featured sites the crawl confirms", async () => {
    const rows = {
      ...QUERY_FIXTURE_ROWS,
      sites: [
        ...QUERY_FIXTURE_ROWS.sites,
        site({ site_id: 20, domain: "accounts.shopify.com", root_url: "https://accounts.shopify.com/", rank_bucket: 1000, tld: "com" }),
        site({ site_id: 21, domain: "aloyoga.com", root_url: "https://aloyoga.com/", rank_bucket: 10000, tld: "com" }),
        site({ site_id: 22, domain: "ring.com", root_url: "https://ring.com/", rank_bucket: 1000, tld: "com" }),
      ],
      // ring.com is featured but the crawl doesn't detect Shopify on it here.
      site_tech: [...QUERY_FIXTURE_ROWS.site_tech, detection(20, 1), detection(21, 1)],
    };
    const snap = await Snapshot.open(await buildFixtureSnapshot(rows), { serveHttpArchive: true });
    try {
      const d = await buildSeoDataset(snap, { rules, now: new Date("2026-11-20T00:00:00Z") });
      const shopify = d.technologies.find((t) => t.slug === "shopify")!;
      expect(shopify.top_sites.map((s) => s.domain)).not.toContain("accounts.shopify.com");
      expect(shopify.top_sites.map((s) => s.domain)).toContain("aloyoga.com");
      expect(shopify.featured).toEqual([{ domain: "aloyoga.com", rank_bucket: 10000 }]);
    } finally {
      snap.close();
    }
  });
});
