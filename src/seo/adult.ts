import { registrableName, registrableNameSql, tldOf, tldSql } from "../data/tld.js";

/**
 * Adult, gambling and piracy sites are left out of the named top-sites tables on the programmatic
 * pages (they're still counted everywhere else). For adult sites three signals, any one is
 * enough: the domain (or its parent) is on a maintained adult blocklist, the site runs an ad
 * network that only serves adult sites, or its domain has an adult term in it. Gambling sites
 * (mostly togel and slot spam that lands in the top lists) are caught by a gambling term in
 * the domain's registrable name or a gambling TLD. A false match only drops a site from a
 * table, so the signals lean wide.
 */

/**
 * StevenBlack's "porn-only" hosts file: about 77k domains merged from five maintained
 * adult blocklists, updated weekly. Downloaded at each dataset build, never stored.
 */
export const ADULT_BLOCKLIST_URL = "https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/porn-only/hosts";

/** Below this many domains the download is treated as broken rather than used. */
export const ADULT_BLOCKLIST_MIN = 10_000;

/** Domains from a hosts file ("0.0.0.0 example.com"), lowercased, without www., unique. */
export function parseHostsList(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    const m = /^\s*(?:0\.0\.0\.0|127\.0\.0\.1)\s+([a-z0-9.-]+)\s*(?:#.*)?$/i.exec(line);
    if (!m) continue;
    const domain = m[1]!.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    if (domain.includes(".") && domain !== "0.0.0.0" && domain !== "localhost") out.add(domain);
  }
  return [...out];
}

/** Downloads the blocklist. Throws rather than return a short list, so pages never publish unfiltered. */
export async function fetchAdultBlocklist(fetchFn: typeof fetch = fetch): Promise<string[]> {
  const res = await fetchFn(ADULT_BLOCKLIST_URL);
  if (!res.ok) throw new Error(`adult blocklist download failed: HTTP ${res.status}`);
  const domains = parseHostsList(await res.text());
  if (domains.length < ADULT_BLOCKLIST_MIN) throw new Error(`adult blocklist has only ${domains.length} domains`);
  return [...new Set([...domains, ...ADULT_DOMAINS_EXTRA])];
}

/**
 * Adult sites the blocklist misses, added by hand. Add a domain here when one shows up
 * in a top-sites table; it's matched like a blocklist entry, subdomains included.
 */
export const ADULT_DOMAINS_EXTRA: readonly string[] = [
  "av19t.com", // Korean adult video site, Google Analytics top 1k (Nov 2026)
  "javwow.com", // Japanese adult video site, WordPress top sites (Nov 2026)
  "19damoa.org", // Korean adult link directory, Wix top sites (Nov 2026)
  "xn--18-3qi3cza3b2a2dxc4b9a.com", // Thai "free 18+ movies" site, WordPress top sites (Nov 2026)
  "xn--12c1ezaww.com", // Thai adult site (explicit Thai name), WordPress top sites (Nov 2026)
  "xn--42cf7cgd7gxbd4m7c.cc", // Thai "porn movies" site, WordPress top sites (Nov 2026)
  "xn--l3ca4b6dsc1b.com", // Thai adult site (explicit Thai name), WordPress top sites (Nov 2026)
];

/** HTTP Archive technology names of ad networks that serve adult sites. */
export const ADULT_AD_NETWORKS: readonly string[] = [
  "ExoClick",
  "JuicyAds",
  "TrafficJunky",
  "TrafficStars",
  "EroAdvertising",
  "PlugRush",
];

/** Substrings of a domain that mark it as adult. */
export const ADULT_DOMAIN_TERMS: readonly string[] = [
  "porn", "xxx", "xvideo", "xvidio", "xnxx", "xhamster", "hentai", "hanime", "sex", "nude", "nsfw",
  "erotic", "fuck", "milf", "rule34", "onlyfans", "chaturbate", "stripchat", "bongacams", "livejasmin",
  "camsoda", "spankbang", "redtube", "youporn", "brazzers", "eporner", "imagefap", "doujin", "bokep",
  "javhd", "orgasm", "escort", "fap",
  "vasna", // Hindi erotic story sites (antarvasna, kamvasna) that reach the Wix and WordPress top sites
];

/** Place names and words that contain a term above but aren't adult. */
export const ADULT_DOMAIN_EXCEPTIONS: readonly string[] = ["essex", "sussex", "middlesex", "wessex", "sextant", "sexton"];

/**
 * Substrings of a domain's registrable name ("2alexistogel" in 2alexistogel.com) that mark
 * it as a gambling site. Togel, toto, judi, gacor, maxwin and sbobet are Indonesian gambling
 * spam; the rest are sportsbooks, casinos and lotteries in several languages. Winbox is a
 * Malaysian online casino (winboxmy.ai reached the Wix top sites, Nov 2026).
 */
export const GAMBLING_DOMAIN_TERMS: readonly string[] = [
  "togel", "toto", "casino", "kasino", "judi", "gacor", "maxwin", "sbobet", "slot", "poker", "bingo", "jackpot",
  "lotto", "lottery", "apuesta", "aposta", "betting", "wager", "melbet", "winbox",
];

/**
 * "bet" as its own part of the name: at the start or end, or next to a digit or hyphen
 * (betway, superbet, bet365, 1x-betpk, kingsofbets). Inside a word it's left alone (diabetes).
 */
export const GAMBLING_BET_PATTERN = "(^|[-0-9])bet|bets?($|[-0-9])";

/**
 * Words that contain a gambling term but aren't gambling, cut out of the name before matching:
 * Swedish and Danish castles (slotten, slottet), slotted shelving, Dutch locks (sloten), sloths, slot cars, booking time
 * slots, Judith, judicial, prejudice, motor and auto names (mototorque, autotoolworld), a Greek
 * news site (pentapostagma), a Pokémon fan game, and names that start or end in "bet" without
 * being bets (better, Betty, Betsey Johnson, Bettinardi, Bethesda, between, Betadine, alphabet,
 * Tibet, sorbet, German bedding: bett1, bettwaren, Danish "selskabet").
 */
export const GAMBLING_DOMAIN_EXCEPTIONS: readonly string[] = [
  "slotted", "slotten", "slottet", "slotts", "sloten", "sloth", "slotcar", "timeslot", "judit", "judie", "judic", "mototo", "autoto", "apostagma",
  "pokerogue", "better", "betty", "betsey", "bettina", "bethe", "beth", "between", "betadine", "bett1", "bettw",
  "alphabet", "alfabet", "tibet", "sorbet", "skabet",
];

/** Registrable names that are a term on their own but aren't gambling (TOTO, the toilet maker). */
export const GAMBLING_NAME_EXCEPTIONS: readonly string[] = ["toto"];

/**
 * Substrings of a domain's registrable name that mark a piracy or modded-app site: APK
 * repackagers (liteapks, apkvision), torrent indexes and warez sites.
 */
export const PIRACY_DOMAIN_TERMS: readonly string[] = ["apk", "torrent", "warez"];

/** Words that contain a piracy term but aren't piracy (napkins). */
export const PIRACY_DOMAIN_EXCEPTIONS: readonly string[] = ["napkin"];

/**
 * Piracy sites no term catches, added by hand when one shows up in a top-sites table;
 * matched like a blocklist entry, subdomains included.
 */
export const PIRACY_DOMAINS: readonly string[] = [
  "tamildhool.tech", // Tamil TV serials without a licence, WordPress top sites (Nov 2026)
  "blacktoonurls.com", // links to Blacktoon, a webtoon piracy site, Wix top sites (Nov 2026)
  "tvwikilnk1.org", // links to TVWiki, a Korean TV piracy site, Wix top sites (Nov 2026)
  "animewitcher.com", // anime streaming without a licence, Wix top sites (Nov 2026)
];

/** The same test excludedSitesSql runs in SQL for piracy, for checking a published dataset. */
export function isPiracyDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  if (PIRACY_DOMAINS.includes(d) || PIRACY_DOMAINS.includes(d.replace(/^[^.]+\./, ""))) return true;
  let name = registrableName(d, tldOf(d));
  for (const e of PIRACY_DOMAIN_EXCEPTIONS) name = name.split(e).join("");
  return PIRACY_DOMAIN_TERMS.some((t) => name.includes(t));
}

/** TLDs only gambling sites use (fon.bet). */
export const GAMBLING_TLDS: readonly string[] = ["bet", "casino", "poker"];

/**
 * Country suffixes like co.tz, com.ph and co.mz, which TWO_PART_TLDS doesn't list (it only lists
 * the common ones, and sites.tld depends on it). Without this, betpawa.co.tz reads as "co".
 */
const CC_SECOND_LEVEL = "\\.(co|com|net|org|gob|gov|ac|edu|or|ne)\\.[a-z]{2}$";
const CC_SECOND_LEVEL_RE = new RegExp(CC_SECOND_LEVEL);

/** The name the gambling test reads: "betpawa" for m.betpawa.co.tz, "shop" for shop.co.uk. */
export function gamblingName(domain: string): string {
  const d = domain.toLowerCase();
  if (CC_SECOND_LEVEL_RE.test(d)) {
    const rest = d.replace(CC_SECOND_LEVEL_RE, "");
    return rest.slice(rest.lastIndexOf(".") + 1);
  }
  return registrableName(d);
}

/** gamblingName() as a DuckDB expression over a lowercase domain column or expression. */
function gamblingNameSql(domain: string): string {
  return `CASE WHEN regexp_matches(${domain}, '${CC_SECOND_LEVEL}') THEN regexp_extract(regexp_replace(${domain}, '${CC_SECOND_LEVEL}', ''), '[^.]*$') ELSE ${registrableNameSql(domain)} END`;
}

const GAMBLING_TERMS_RE = new RegExp(`${GAMBLING_DOMAIN_TERMS.join("|")}|${GAMBLING_BET_PATTERN}`);

/**
 * The same test excludedSitesSql runs in SQL, for checking a published dataset (src/seo/check.ts).
 * Exceptions are cut out of the name first, then any term left marks it.
 */
export function isGamblingDomain(domain: string): boolean {
  const tld = tldOf(domain);
  if (GAMBLING_TLDS.includes(tld)) return true;
  let name = gamblingName(domain);
  if (GAMBLING_NAME_EXCEPTIONS.includes(name)) return false;
  for (const e of GAMBLING_DOMAIN_EXCEPTIONS) name = name.split(e).join("");
  return GAMBLING_TERMS_RE.test(name);
}

/** Strings as a SQL list ('a', 'b'), quotes doubled. Only for constants, never for input. */
export const sqlList = (xs: Iterable<string>) => [...xs].map((x) => `'${x.replace(/'/g, "''")}'`).join(", ");

/**
 * SQL that creates TEMP TABLE excluded_sites (site_id): the adult, gambling and piracy sites, from
 * the snapshot's sites, technologies and site_tech tables plus TEMP TABLE adult_list (domain),
 * which adultListSql fills. Only constants from this file go into it.
 */
export function excludedSitesSql(): string {
  const pattern = ADULT_DOMAIN_TERMS.join("|");
  const exceptions = ADULT_DOMAIN_EXCEPTIONS.join("|");
  return `
    CREATE OR REPLACE TEMP TABLE excluded_sites AS
    SELECT DISTINCT st.site_id FROM site_tech st JOIN technologies t USING (tech_id)
    WHERE t.name IN (${sqlList(ADULT_AD_NETWORKS)})
    UNION
    SELECT site_id FROM sites
    WHERE regexp_matches(regexp_replace(domain, '${exceptions}', '', 'g'), '${pattern}')
    UNION
    SELECT site_id FROM sites
    WHERE ${tldSql("lower(domain)")} IN (${sqlList(GAMBLING_TLDS)})
      OR (${gamblingNameSql("lower(domain)")} NOT IN (${sqlList(GAMBLING_NAME_EXCEPTIONS)})
        AND regexp_matches(regexp_replace(${gamblingNameSql("lower(domain)")}, '${GAMBLING_DOMAIN_EXCEPTIONS.join("|")}', '', 'g'), '${GAMBLING_DOMAIN_TERMS.join("|")}|${GAMBLING_BET_PATTERN}'))
    UNION
    SELECT site_id FROM sites
    WHERE regexp_matches(regexp_replace(${registrableNameSql("lower(domain)")}, '${PIRACY_DOMAIN_EXCEPTIONS.join("|")}', '', 'g'), '${PIRACY_DOMAIN_TERMS.join("|")}')
      OR lower(domain) IN (${sqlList(PIRACY_DOMAINS)})
      OR regexp_replace(lower(domain), '^[^.]+\\.', '') IN (${sqlList(PIRACY_DOMAINS)})
    UNION
    SELECT s.site_id FROM sites s JOIN adult_list a ON a.domain = s.domain
    UNION
    -- m.example.com, de.example.com: a listed parent marks the subdomain too.
    SELECT s.site_id FROM sites s JOIN adult_list a ON a.domain = regexp_replace(s.domain, '^[^.]+\\.', '')`;
}

/** The blocklist domains as one SQL statement creating TEMP TABLE adult_list. */
export function adultListSql(domains: readonly string[]): string {
  const clean = domains.filter((d) => /^[a-z0-9.-]+$/.test(d));
  if (clean.length === 0) return "CREATE OR REPLACE TEMP TABLE adult_list (domain VARCHAR)";
  return `CREATE OR REPLACE TEMP TABLE adult_list AS SELECT DISTINCT unnest([${clean.map((d) => `'${d}'`).join(",")}]) AS domain`;
}
