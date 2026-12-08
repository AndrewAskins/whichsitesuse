import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Snapshot } from "../src/data/snapshot.js";
import {
  ADULT_BLOCKLIST_MIN,
  ADULT_DOMAINS_EXTRA,
  adultListSql,
  excludedSitesSql,
  fetchAdultBlocklist,
  isGamblingDomain,
  isPiracyDomain,
  parseHostsList,
} from "../src/seo/adult.js";
import { checkPassed, checkSeoDataset } from "../src/seo/check.js";
import { buildSeoDataset, type SeoDataset } from "../src/seo/dataset.js";
import { buildFixtureSnapshot, detection, QUERY_FIXTURE_ROWS, site } from "./helpers/fixtureSnapshot.js";

let snapshot: Snapshot;
let data: SeoDataset;

// Shopify gains ten top-1k sites: one with an adult term in its domain, one that
// runs an adult ad network, one in Essex, whose name only looks like a match,
// two caught only by the blocklist (qorno.com itself, and a subdomain of a listed site),
// three gambling sites that really showed up in Shopify's list (Nov 2026), and two whose
// names only look like gambling (a Swedish royal palace, slott; a sloth sanctuary).
beforeAll(async () => {
  snapshot = await Snapshot.open(
    await buildFixtureSnapshot({
      technologies: [
        ...QUERY_FIXTURE_ROWS.technologies,
        { tech_id: 6, name: "ExoClick", slug: "exoclick", categories: ["Advertising"], vendor_domain: null, aliases: [], note: null, site_count: 1 },
      ],
      sites: [
        ...QUERY_FIXTURE_ROWS.sites,
        site({ site_id: 9, domain: "hotporn.com", root_url: "https://hotporn.com/", rank_bucket: 1000, tld: "com" }),
        site({ site_id: 10, domain: "tube-j.net", root_url: "https://tube-j.net/", rank_bucket: 1000, tld: "net" }),
        site({ site_id: 11, domain: "essex-shop.co.uk", root_url: "https://essex-shop.co.uk/", rank_bucket: 1000, tld: "co.uk" }),
        site({ site_id: 12, domain: "qorno.com", root_url: "https://qorno.com/", rank_bucket: 1000, tld: "com" }),
        site({ site_id: 13, domain: "m.listed-k.com", root_url: "https://m.listed-k.com/", rank_bucket: 1000, tld: "com" }),
        site({ site_id: 14, domain: "2alexistogel.com", root_url: "https://2alexistogel.com/", rank_bucket: 1000, tld: "com" }),
        site({ site_id: 15, domain: "alexistogel-center.com", root_url: "https://alexistogel-center.com/", rank_bucket: 1000, tld: "com" }),
        site({ site_id: 16, domain: "fon.bet", root_url: "https://fon.bet/", rank_bucket: 1000, tld: "bet" }),
        site({ site_id: 17, domain: "kungligaslotten.se", root_url: "https://kungligaslotten.se/", rank_bucket: 1000, tld: "se" }),
        site({ site_id: 18, domain: "slothsanctuary.com", root_url: "https://slothsanctuary.com/", rank_bucket: 1000, tld: "com" }),
      ],
      site_tech: [
        ...QUERY_FIXTURE_ROWS.site_tech,
        detection(9, 1),
        detection(10, 1),
        detection(10, 6),
        detection(11, 1),
        detection(12, 1),
        detection(13, 1),
        ...[14, 15, 16, 17, 18].map((id) => detection(id, 1)),
      ],
    }),
    { serveHttpArchive: true },
  );
  data = await buildSeoDataset(snapshot, { rules: { minPageSites: 1 }, adultDomains: ["qorno.com", "listed-k.com"] });
});
afterAll(() => snapshot.close());

describe("adult sites on the programmatic pages", () => {
  const shopify = () => data.technologies.find((t) => t.slug === "shopify")!;

  it("leaves adult and gambling domains and sites on adult ad networks out of the named top sites", () => {
    expect(shopify().top_sites.map((s) => s.domain)).toEqual([
      "essex-shop.co.uk",
      "kungligaslotten.se",
      "slothsanctuary.com",
      "store-d.co.uk",
      "shop-a.com",
      "shop-h.com",
      "store-e.com",
    ]);
  });

  it("still counts them", () => {
    expect(shopify().sites).toBe(15);
    expect(shopify().by_rank[0]).toEqual({ rank_bucket: 1000, sites: 11 });
  });
});

describe("gambling domains", () => {
  it("catches togel spam and gambling TLDs", () => {
    for (const d of ["2alexistogel.com", "alexistogel-center.com", "fon.bet", "www.fon.bet", "m.slotgacor88.co.uk", "judionline.net", "sbobet88.com", "royal.casino", "pokerstars.poker", "bestcasino.de",
      // Seen in the Nov 2026 top-site lists after the first filter: sportsbooks, togel/toto spam, lotteries.
      "bet365.com", "betway.co.za", "betpawa.co.tz", "casinoplus.com.ph", "elephantbet.co.mz", "superbet.pl", "1x-betpk.mobi",
      "id-1xbet-mobile.com", "kingsofbets.com", "166bet.com", "melbetegypt.com", "olxtoto333.com", "mawartotobersih.com",
      "maxwinexch99.com", "apuestatotal.com", "centraldasapostas.net", "ohiolottery.com", "mybarbadoslottery.com",
      "pba.bplay.bet.ar", "unibet.co.uk", "politicalbetting.com", "youwager.lv", "jackpotcity.co.za", "meccabingo.com",
      "winboxmy.ai", "bettomax.com"]) {
      expect(isGamblingDomain(d), d).toBe(true);
    }
  });

  it("leaves words that only contain a term alone", () => {
    for (const d of ["kungligaslotten.se", "slotted-shelving.com", "slothsanctuary.com", "sloten.nl", "slotcar-union.com", "timeslots.io", "judithleiber.com", "judicial-review.org", "prejudice.net", "betterhelp.com", "alphabet.com", "slot.example.com",
      "diabetes.org", "betty.com", "bettinardi.com", "betseyjohnson.com", "bett1.de", "bettwaren-shop.de", "between-us-girls.ru",
      "creations.bethesda.net", "ph.betadine.global", "tubetranscript.com", "bibelselskabet.dk", "arbetsformedlingen.se",
      "pentapostagma.gr", "mototorque.in", "autotoolworld.com", "toto.com", "bola.com", "unsloth.ai", "symbolab.com"]) {
      expect(isGamblingDomain(d), d).toBe(false);
    }
  });

  it("matches the registrable name only, so a gambling word in a subdomain or a long TLD doesn't count", () => {
    expect(isGamblingDomain("casino.bbc.co.uk")).toBe(false);
    expect(isGamblingDomain("casino-x.co.uk")).toBe(true);
  });

  it("agrees with the SQL the dataset runs", async () => {
    const domains = [
      "2alexistogel.com", "alexistogel-center.com", "fon.bet", "casino-x.co.uk", "casino.bbc.co.uk", "kungligaslotten.se",
      "slothsanctuary.com", "judithleiber.com", "prejudice.net", "judionline.net", "Royal.Casino", "timeslots.io",
      "bet365.com", "betpawa.co.tz", "casinoplus.com.ph", "1x-betpk.mobi", "kingsofbets.com", "olxtoto333.com", "pba.bplay.bet.ar",
      "diabetes.org", "betterhelp.com", "bett1.de", "toto.com", "bibelselskabet.dk", "shop.co.uk",
    ];
    const snap = await Snapshot.open(
      await buildFixtureSnapshot({
        technologies: QUERY_FIXTURE_ROWS.technologies,
        sites: domains.map((domain, i) => site({ site_id: i + 1, domain, root_url: `https://${domain}/`, rank_bucket: 1000, tld: null })),
        site_tech: [],
      }),
      { serveHttpArchive: true },
    );
    try {
      await snap.query(adultListSql([]));
      await snap.query(excludedSitesSql());
      const rows = await snap.query<{ domain: string }>("SELECT domain FROM sites JOIN excluded_sites USING (site_id) ORDER BY domain");
      expect(rows.map((r) => r.domain)).toEqual(domains.filter(isGamblingDomain).sort());
      expect(rows).toHaveLength(13);
    } finally {
      snap.close();
    }
  });
});

describe("piracy sites", () => {
  const piracy = ["liteapks.com", "apkvision.org", "thepiratetorrents.net", "tamildhool.tech", "www.tamildhool.tech", "TVwikilnk1.org"];
  const fine = ["napkins.com", "discogs.com", "techcrunch.com", "apple.com"];

  it("matches APK, torrent and listed piracy sites, not napkins", () => {
    for (const d of piracy) expect(isPiracyDomain(d), d).toBe(true);
    for (const d of fine) expect(isPiracyDomain(d), d).toBe(false);
  });

  it("agrees with the SQL the dataset runs", async () => {
    const domains = [...piracy, ...fine].map((d) => d.toLowerCase());
    const snap = await Snapshot.open(
      await buildFixtureSnapshot({
        technologies: QUERY_FIXTURE_ROWS.technologies,
        sites: domains.map((domain, i) => site({ site_id: i + 1, domain, root_url: `https://${domain}/`, rank_bucket: 1000, tld: null })),
        site_tech: [],
      }),
      { serveHttpArchive: true },
    );
    try {
      await snap.query(adultListSql([]));
      await snap.query(excludedSitesSql());
      const rows = await snap.query<{ domain: string }>("SELECT domain FROM sites JOIN excluded_sites USING (site_id) ORDER BY domain");
      expect(rows.map((r) => r.domain)).toEqual(domains.filter(isPiracyDomain).sort());
      expect(rows).toHaveLength(piracy.length);
    } finally {
      snap.close();
    }
  });
});

describe("the adult blocklist", () => {
  it("reads domains from a hosts file", () => {
    const text = "# comment\n0.0.0.0 0.0.0.0\n127.0.0.1 localhost\n0.0.0.0 qorno.com\n0.0.0.0 www.Qorno.com\n0.0.0.0 okxxx1.com # note\n\n";
    expect(parseHostsList(text)).toEqual(["qorno.com", "okxxx1.com"]);
  });

  it("refuses a short or failed download, so pages never publish unfiltered", async () => {
    const ok = (body: string) => (async () => new Response(body)) as unknown as typeof fetch;
    await expect(fetchAdultBlocklist(ok("0.0.0.0 qorno.com\n"))).rejects.toThrow("only 1 domains");
    await expect(fetchAdultBlocklist((async () => new Response("", { status: 500 })) as unknown as typeof fetch)).rejects.toThrow("HTTP 500");
    const big = Array.from({ length: ADULT_BLOCKLIST_MIN }, (_, i) => `0.0.0.0 site${i}.com`).join("\n");
    const list = await fetchAdultBlocklist(ok(big));
    expect(list).toHaveLength(ADULT_BLOCKLIST_MIN + ADULT_DOMAINS_EXTRA.length);
    expect(list).toContain("av19t.com");
  });
});

describe("checkSeoDataset", () => {
  it("passes the filtered dataset", () => {
    const check = checkSeoDataset(data, ["qorno.com", "listed-k.com"]);
    expect(check).toMatchObject({ duplicate_lists: 0, adult_top_sites: 0, gambling_top_sites: 0, piracy_top_sites: 0, co_usage_over_100: 0 });
    expect(checkPassed(check)).toBe(true);
  });

  it("counts duplicates, listed adult sites and shares over 100%", () => {
    const shopify = data.technologies.find((t) => t.slug === "shopify")!;
    const bad = {
      ...data,
      technologies: [
        {
          ...shopify,
          top_sites: [
            ...shopify.top_sites,
            shopify.top_sites[0]!,
            { domain: "aznude.com", rank_bucket: 1000 },
            { domain: "2alexistogel.com", rank_bucket: 1000 },
            { domain: "fon.bet", rank_bucket: 1000 },
            { domain: "liteapks.com", rank_bucket: 1000 },
          ],
          co_used: [{ slug: "klaviyo", share: 1.6, base_share: 0.4 }],
        },
      ],
    };
    const check = checkSeoDataset(bad, ["aznude.com"]);
    expect(check).toMatchObject({ duplicate_lists: 1, adult_top_sites: 1, gambling_top_sites: 2, piracy_top_sites: 1, co_usage_over_100: 1 });
    expect(checkPassed(check)).toBe(false);
  });
});
