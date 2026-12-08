import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { Snapshot } from "../src/data/snapshot.js";
import { SEO_RULES, type SeoRules } from "../src/seo/config.js";
import { buildSeoDataset, type SeoDataset } from "../src/seo/dataset.js";
import { exportSite } from "../src/seo/export.js";
import {
  lowerName,
  PagePlan,
  rankLabels,
  renderCategoryIndex,
  renderCategoryPage,
  renderHub,
  renderSitemap,
  renderTechPage,
} from "../src/seo/pages.js";
import { testConfig } from "./helpers/config.js";
import { buildFixtureSnapshot, QUERY_FIXTURE_ROWS } from "./helpers/fixtureSnapshot.js";

// The fixture is tiny, so every threshold is lowered; production uses SEO_RULES as is.
const rules: SeoRules = {
  ...SEO_RULES,
  minPageSites: 1,
  minIndexSites: 3,
  minIndexTopSites: 1,
  minCategoryTechs: 1,
  coUsageSampleEvery: 1,
  coUsageMinSample: 1,
  coUsageMinLift: 0,
  coUsageMinPair: 1,
  cwvMinTested: 1,
};

let data: SeoDataset;
let plan: PagePlan;
let server: Server;
let base: string;

beforeAll(async () => {
  const snapshot = await Snapshot.open(await buildFixtureSnapshot(QUERY_FIXTURE_ROWS), { serveHttpArchive: true });
  data = await buildSeoDataset(snapshot, { rules, now: new Date("2026-11-20T00:00:00Z") });
  snapshot.close();
  plan = new PagePlan(data, rules);
  const app = createApp({ config: testConfig(), getSnapshot: () => null, getSeoPlan: () => plan });
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

describe("PagePlan", () => {
  it("indexes technologies over the bar and keeps the rest noindex", () => {
    expect(plan.indexedTech.has("shopify")).toBe(true); // 5 sites
    expect(plan.tech.has("doppler")).toBe(true);
    expect(plan.indexedTech.has("doppler")).toBe(false); // 1 site
  });

  it("caps indexing to the biggest technologies", () => {
    const capped = new PagePlan(data, { ...rules, maxIndexedTechPages: 1 });
    expect([...capped.indexedTech]).toEqual(["shopify"]);
  });

  it("drops technologies under the page bar entirely", () => {
    const strict = new PagePlan(data, { ...rules, minPageSites: 2 });
    expect(strict.tech.has("doppler")).toBe(false);
    expect(renderTechPage(strict, "doppler")).toBeNull();
  });

  it("lists the hub, the categories and every indexable technology in the sitemap", () => {
    const xml = renderSitemap(plan);
    expect(xml).toContain("https://whichsitesuse.com/companies-using/</loc>");
    expect(xml).toContain("https://whichsitesuse.com/companies-using/shopify/");
    expect(xml).toContain("https://whichsitesuse.com/categories/");
    expect(xml).not.toContain("/companies-using/doppler/");
  });

  it("labels rank buckets from the data", () => {
    const labels = rankLabels([{ rank_bucket: 1000, sites: 1 }, { rank_bucket: 5000, sites: 1 }, { rank_bucket: null, sites: 1 }]);
    expect(labels.get(1000)).toBe("Top 1k");
    expect(labels.get(5000)).toBe("1k to 5k");
    expect(labels.get(null)).toBe("No CrUX rank");
  });
});

describe("technology page", () => {
  it("answers the question with real counts and the shared header", () => {
    const html = renderTechPage(plan, "shopify")!.html;
    expect(html).toContain("<h1>Shopify store examples</h1>");
    expect(html).toContain("Shopify store examples from HTTP Archive's October 2026 crawl include store-d.co.uk, shop-a.com, shop-h.com and store-e.com, out of 5 live stores running Shopify.");
    expect(html).toContain('<link rel="canonical" href="https://whichsitesuse.com/companies-using/shopify/">');
    expect(html).toContain('content="index,follow"');
    expect(html).toContain('class="site-header"');
    expect(html).toContain("store-d.co.uk");
    expect(html).toContain("/v1/sites?technologies=shopify");
  });

  it("puts the list of sites above the explanation", () => {
    const html = renderTechPage(plan, "shopify")!.html;
    expect(html.indexOf('id="sites"')).toBeGreaterThan(0);
    expect(html.indexOf('id="sites"')).toBeLessThan(html.indexOf('id="notes"'));
    expect(html.indexOf('id="sites"')).toBeLessThan(html.indexOf('id="faq"'));
  });

  it("frames examples pages around the live sites, not templates", () => {
    const html = renderTechPage(plan, "shopify")!.html;
    expect(html).toContain('<p class="seo-intro">Every store here is a live Shopify shop');
    expect(html).toContain("<h2>Most visited Shopify stores</h2>");
    expect(html).toContain("What are some examples of Shopify stores?");
    expect(html).not.toContain("What are the biggest websites using Shopify?");
    expect(html).toContain('<meta name="description" content="Shopify store examples from HTTP Archive&#39;s October 2026 crawl: 5 live stores, most visited first, like store-d.co.uk, shop-a.com and shop-h.com. Real sites, not templates.">');
  });

  it("leads with the featured sites the dataset confirmed, and falls back to the most visited", () => {
    const t = plan.tech.get("shopify")!;
    expect(t.featured).toEqual([]); // none of the featured stores are in the fixture
    t.featured = [
      { domain: "shop-h.com", rank_bucket: 10000 },
      { domain: "store-e.com", rank_bucket: 100000 },
      { domain: "shop-a.com", rank_bucket: 1000 },
    ];
    try {
      const html = renderTechPage(plan, "shopify")!.html;
      expect(html).toContain("Shopify store examples from HTTP Archive's October 2026 crawl include shop-h.com, store-e.com and shop-a.com, out of 5 live stores");
      expect(html).toContain("like shop-h.com, store-e.com and shop-a.com. Real sites, not templates.");
      expect(html).toContain("Well-known live stores running Shopify in HTTP Archive's October 2026 crawl include shop-h.com, store-e.com and shop-a.com.");
      expect(html).toMatch(/shop-a\.com\. The most visited include store-d\.co\.uk[^.]*\./);
      expect(html).not.toMatch(/The most visited include [^<]*shop-h\.com/);
      expect(html).toContain("<h2>Well-known and most visited Shopify stores</h2>");
      expect(html).toContain("Well-known sites running it include shop-h.com, store-e.com and shop-a.com.");
      const cards = [...html.matchAll(/<li class="seo-card">.*?<strong>(.*?)<\/strong>/g)].map((m) => m[1]);
      expect(cards.slice(0, 4)).toEqual(["shop-h.com", "store-e.com", "shop-a.com", "store-d.co.uk"]);
    } finally {
      t.featured = [];
    }
  });

  it("keeps the plain framing for pages without examples", () => {
    const html = renderTechPage(plan, "klaviyo")!.html;
    expect(html).not.toContain('class="seo-intro"');
    expect(html).toContain("Top sites using Klaviyo");
  });

  it("uses the generated heading when there is no override", () => {
    expect(renderTechPage(plan, "klaviyo")!.html).toContain("<h1>Which sites use Klaviyo?</h1>");
  });

  it("has unique metadata, an OG image and JSON-LD", () => {
    const html = renderTechPage(plan, "shopify")!.html;
    expect(html).toMatch(/<title>Shopify store examples: 5 live stores \(October 2026\) \| WhichSitesUse<\/title>/);
    expect(html).toContain('<meta property="og:image" content="https://api.whichsitesuse.com/og/companies-using/shopify.png">');
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)![1]!);
    const types = ld["@graph"].map((n: { "@type": string }) => n["@type"]);
    expect(types).toEqual(expect.arrayContaining(["Organization", "WebSite", "WebPage", "BreadcrumbList", "ItemList", "Dataset", "FAQPage"]));
    const titles = new Set([...plan.tech.keys()].map((slug) => renderTechPage(plan, slug)!.html.match(/<title>(.*?)<\/title>/)![1]));
    expect(titles.size).toBe(plan.tech.size);
  });

  it("marks small technologies noindex", () => {
    expect(renderTechPage(plan, "doppler")!.html).toContain('content="noindex,follow"');
  });

  it("shows the disambiguation note", () => {
    expect(renderTechPage(plan, "doppler")!.html).toContain("not the secrets manager");
  });

  it("hides sections without enough data", () => {
    const html = renderTechPage(new PagePlan(data, { ...rules, cwvMinTested: 1000 }), "shopify")!.html;
    expect(html).not.toContain("<h3>Core Web Vitals</h3>");
    expect(renderTechPage(plan, "shopify")!.html).toContain("<h3>Core Web Vitals</h3>");
  });

  it("escapes names from the data", () => {
    const evil: SeoDataset = {
      ...data,
      technologies: data.technologies.map((t) => (t.slug === "klaviyo" ? { ...t, name: '<script>alert("x")</script>' } : t)),
    };
    const html = renderTechPage(new PagePlan(evil, rules), "klaviyo")!.html;
    expect(html).not.toContain('<script>alert("x")</script>');
    expect(html).toContain("&lt;script&gt;");
  });

  it("says how the count changed when last month is known", () => {
    const withPrev: SeoDataset = { ...data, technologies: data.technologies.map((t) => ({ ...t, previous_sites: t.slug === "shopify" ? 4 : null })) };
    expect(renderTechPage(new PagePlan(withPrev, rules), "shopify")!.html).toContain("That's 1 more than September 2026 (+25%).");
  });
});

describe("category pages", () => {
  it("ranks a category's technologies", () => {
    const html = renderCategoryPage(plan, "email-marketing")!.html;
    expect(html).toContain("<h1>Most popular email marketing technologies</h1>");
    expect(html.indexOf("/companies-using/klaviyo/")).toBeLessThan(html.indexOf("/companies-using/doppler/"));
  });

  it("lists every category on the index", () => {
    const html = renderCategoryIndex(plan).html;
    expect(html).toContain('href="/categories/email-marketing/"');
    expect(html).toContain('"@type":"CollectionPage"');
  });

  it("has a hub that searches every technology with a page", () => {
    const html = renderHub(plan).html;
    expect(html).toContain("<h1>Find companies by technology</h1>");
    expect(html).toContain('id="tech-index"');
    expect(html).toContain('href="/companies-using/klaviyo/"');
    expect(html).toContain('<link rel="canonical" href="https://whichsitesuse.com/companies-using/">');
  });

  it("has no page for a category with one technology", () => {
    expect(renderCategoryPage(plan, "ecommerce")).toBeNull();
  });
});

describe("routes", () => {
  it("serves a technology page", async () => {
    const res = await fetch(`${base}/companies-using/doppler/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, follow");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("redirects to the trailing slash", async () => {
    const res = await fetch(`${base}/companies-using/klaviyo`, { redirect: "manual" });
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("/companies-using/klaviyo/");
  });

  it("serves the hub and redirects to its trailing slash", async () => {
    expect((await fetch(`${base}/companies-using/`)).status).toBe(200);
    const res = await fetch(`${base}/companies-using`, { redirect: "manual" });
    expect(res.status).toBe(301);
  });

  it("serves OG images as PNG", async () => {
    for (const path of ["/og/companies-using/doppler.png", "/og/categories/email-marketing.png", "/og/companies-using.png", "/og/categories.png"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
    }
    expect((await fetch(`${base}/og/companies-using/nope.png`)).status).toBe(404);
  });

  it("serves homepage tiles with live counts, in the order asked", async () => {
    const res = await fetch(`${base}/companies-using/technologies.json?slugs=klaviyo,nope,doppler,klaviyo`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    const body = (await res.json()) as { crawl_date: string; technologies: { slug: string; sites: number; path: string; sites_label: string }[] };
    expect(body.technologies.map((t) => t.slug)).toEqual(["klaviyo", "doppler"]);
    for (const t of body.technologies) {
      expect(t.sites).toBe(plan.tech.get(t.slug)!.sites);
      expect(t.path).toBe(`/companies-using/${t.slug}/`);
      expect(t.sites_label).toMatch(/ sites$/);
    }
    expect(body.crawl_date).toBe(plan.data.crawl_date);
    const icon = Object.fromEntries((body.technologies as unknown as { slug: string; icon: string | null }[]).map((t) => [t.slug, t.icon]));
    expect(icon.klaviyo).toBe("https://whichsitesuse.com/logos/klaviyo.svg");
    expect(icon.doppler ?? "").not.toContain("/logos/");
  });

  it("gives every homepage tile a vector logo in site/logos", () => {
    const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
    const slugs = [...html.matchAll(/data-slug="([a-z0-9-]+)"/g)].map((m) => m[1]);
    expect(slugs.length).toBeGreaterThan(0);
    for (const slug of slugs) {
      expect(html).toContain(`<img src="/logos/${slug}.svg"`);
      expect(existsSync(new URL(`../site/logos/${slug}.svg`, import.meta.url))).toBe(true);
    }
  });

  it("404s an unknown technology", async () => {
    expect((await fetch(`${base}/companies-using/nope/`)).status).toBe(404);
  });

  it("serves the sitemap and keeps crawlers off the API host's copies", async () => {
    expect(await (await fetch(`${base}/sitemaps/technologies.xml`)).text()).toContain("<urlset");
    expect(await (await fetch(`${base}/robots.txt`)).text()).toContain("Disallow: /companies-using/");
  });

  it("404s everything before a dataset is loaded", async () => {
    const app = createApp({ config: testConfig(), getSnapshot: () => null });
    const s = app.listen(0);
    await new Promise((r) => s.once("listening", r));
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/categories/`);
    s.close();
    expect(res.status).toBe(404);
  });
});

describe("static export", () => {
  it("writes every page and never overwrites a hand-written one", async () => {
    const site = await mkdtemp(join(tmpdir(), "wsu-site-"));
    const out = await mkdtemp(join(tmpdir(), "wsu-out-"));
    await mkdir(join(site, "companies-using", "shopify"), { recursive: true });
    await writeFile(join(site, "companies-using", "shopify", "index.html"), "hand-written");
    const written = await exportSite(plan, site, out);
    expect(written).toBe(plan.tech.size - 1 + plan.category.size + 2);
    expect(await readFile(join(out, "companies-using", "shopify", "index.html"), "utf8")).toBe("hand-written");
    expect(existsSync(join(out, "companies-using", "klaviyo", "index.html"))).toBe(true);
    expect(existsSync(join(out, "sitemaps", "technologies.xml"))).toBe(true);
  });
});

describe("lowerName", () => {
  it("lowercases category names but keeps acronyms", () => {
    expect(["Ecommerce", "CMS", "A/B Testing", "PaaS", "JavaScript frameworks"].map(lowerName)).toEqual([
      "ecommerce",
      "CMS",
      "A/B testing",
      "PaaS",
      "JavaScript frameworks",
    ]);
  });
});

describe("technology page content", () => {
  const withReport = (): SeoDataset => ({
    ...data,
    technologies: data.technologies.map((t) =>
      t.slug === "shopify"
        ? {
            ...t,
            trend: Array.from({ length: 12 }, (_, i) => ({ month: `2026-${String(i + 1).padStart(2, "0")}`, mobile: 100 + i * 10, desktop: 80 + i * 5 })),
            geo: {
              all: { origins: 500, good: 400 },
              countries: [
                { country: "United States of America", origins: 200, good: 180 },
                { country: "United Kingdom of Great Britain and Northern Ireland", origins: 90, good: 80 },
                { country: "Germany", origins: 60, good: 50 },
              ],
            },
          }
        : t,
    ),
  });

  it("opens with a TL;DR that starts from the written description", () => {
    const html = renderTechPage(plan, "shopify")!.html;
    expect(html).toContain('<div class="seo-tldr">');
    expect(html).toContain("<li>Shopify is a hosted store builder");
    expect(html.indexOf("seo-tldr")).toBeLessThan(html.indexOf('id="sites"'));
  });

  it("lists every rendered section in the table of contents, in page order", () => {
    const html = renderTechPage(new PagePlan(withReport(), rules), "shopify")!.html;
    const toc = [...html.match(/<nav class="seo-toc"[^]*?<\/nav>/)![0].matchAll(/href="#([a-z-]+)"/g)].map((m) => m[1]);
    const sections = [...html.matchAll(/<section class="seo-block" id="([a-z-]+)">/g)].map((m) => m[1]);
    expect(toc).toEqual(sections);
    expect(toc).toContain("trend");
    expect(toc).toContain("countries");
  });

  it("shows the written overview and a paragraph read from the numbers", () => {
    const html = renderTechPage(plan, "shopify")!.html;
    expect(html).toContain('id="about"');
    expect(html).toContain("Merchants pay a monthly fee");
    expect(html).toContain("<h3>In the data</h3>");
    expect(html).toContain("<h3>How it's detected</h3>");
  });

  it("draws the adoption chart and the countries only when the Tech Report has them", () => {
    const html = renderTechPage(new PagePlan(withReport(), rules), "shopify")!.html;
    expect(html).toContain('class="seo-chart"');
    expect(html).toContain("sites with Chrome traffic are up");
    expect(html).toContain('<span class="seo-country">United States</span>');
    expect(html).toContain("the United States is first");
    const plain = renderTechPage(plan, "shopify")!.html;
    expect(plain).not.toContain('id="trend"');
    expect(plain).not.toContain('id="countries"');
  });

  it("explains each alternative under the comparison table", () => {
    // The fixture's Ecommerce category has one technology; give Shopify two rivals there.
    const rival = (slug: string, name: string, sites: number) => ({ ...data.technologies.find((t) => t.slug === "shopify")!, slug, name, sites, top_sites: [] });
    const withRivals: SeoDataset = {
      ...data,
      technologies: [...data.technologies, rival("woocommerce", "WooCommerce", 9), rival("magento", "Magento", 2), rival("no-copy-shop", "NoCopyShop", 1)],
      categories: data.categories.map((c) => (c.name === "Ecommerce" ? { ...c, technologies: [...c.technologies, "woocommerce", "magento", "no-copy-shop"] } : c)),
    };
    const html = renderTechPage(new PagePlan(withRivals, rules), "shopify")!.html;
    expect(html).toContain('id="compare"');
    const alts = html.match(/<ul class="seo-alts">[^]*?<\/ul>/)?.[0] ?? "";
    expect(alts).toContain('<li><a href="/companies-using/woocommerce/">WooCommerce</a> is a free plugin');
    expect(alts).toContain("times as many sites as Shopify");
    // A rival with no written tagline still reads as a sentence.
    expect(alts).toContain('<a href="/companies-using/no-copy-shop/">NoCopyShop</a> is on ');
    expect(alts).not.toMatch(/<\/a>\. It's/);
  });

  it("keeps the written copy free of numbers, so it never goes stale", async () => {
    const copy = JSON.parse(readFileSync(new URL("../content/technologies.json", import.meta.url), "utf8")) as Record<string, { tagline: string; overview: string[] }>;
    expect(Object.keys(copy).length).toBeGreaterThanOrEqual(500);
    for (const [slug, c] of Object.entries(copy)) {
      expect(c.tagline.length, slug).toBeLessThanOrEqual(110);
      expect(c.overview.length, slug).toBe(2);
      expect(`${c.tagline} ${c.overview.join(" ")}`, slug).not.toMatch(/[—“”]/);
    }
  });
});
