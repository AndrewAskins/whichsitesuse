/**
 * Second-level suffixes common enough to matter for a TLD filter. Not a full public suffix list.
 * The pipeline uses it for sites.tld (src/pipeline/transform.ts) and the SEO filters for a
 * domain's registrable name (src/seo/adult.ts), so both split a domain the same way.
 */
export const TWO_PART_TLDS: readonly string[] = [
  "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "com.br", "com.mx", "co.in", "co.za", "com.ar", "com.tr", "com.cn", "com.sg",
];

/** The domain's TLD as sites.tld stores it: a listed two-part suffix, else the last label. */
export function tldOf(domain: string): string {
  const d = domain.toLowerCase();
  return TWO_PART_TLDS.find((t) => d.endsWith(`.${t}`)) ?? d.slice(d.lastIndexOf(".") + 1);
}

/** The label just before the TLD: "shop" for m.shop.co.uk. */
export function registrableName(domain: string, tld: string = tldOf(domain)): string {
  const d = domain.toLowerCase();
  const rest = d.endsWith(`.${tld}`) ? d.slice(0, -(tld.length + 1)) : d;
  return rest.slice(rest.lastIndexOf(".") + 1);
}

/** tldOf() as a DuckDB expression over a lowercase domain column or expression. */
export function tldSql(domain: string): string {
  const lit = (v: string) => `'${v.replaceAll("'", "''")}'`;
  return `CASE ${TWO_PART_TLDS.map((t) => `WHEN suffix(${domain}, ${lit("." + t)}) THEN ${lit(t)}`).join(" ")} ELSE regexp_extract(${domain}, '[^.]+$') END`;
}

/** registrableName() as a DuckDB expression over a lowercase domain column or expression. */
export function registrableNameSql(domain: string): string {
  const tld = tldSql(domain);
  return `regexp_extract(CASE WHEN suffix(${domain}, '.' || ${tld}) THEN left(${domain}, length(${domain}) - length(${tld}) - 1) ELSE ${domain} END, '[^.]*$')`;
}
