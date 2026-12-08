/**
 * Per-technology settings that the template can't derive: the keyword each page targets
 * (from the search demand research in Notion) and a short note on how detection works
 * where it matters. The general description lives in content/technologies.json (src/seo/techCopy.ts).
 * Numbers never go here; they come from the dataset.
 */
export interface TechPageOverride {
  /** H1 and the start of the <title>, e.g. "Shopify stores list". */
  heading: string;
  /** One or two sentences on what the count includes and misses. */
  detection?: string;
  /**
   * For platforms people browse for inspiration ("wordpress website examples"): the page leads with the
   * live sites as examples. `noun` names them in the title and headings ("websites", "stores"), and `intro`
   * is the line under the count that says these are real sites, not templates. `featured` names well-known
   * sites to lead with, because the most visited sites in the crawl are often ones nobody has heard of.
   * Each must run the technology in the crawl: the dataset build keeps only those it detects
   * (SeoTechnology.featured), and pages fall back to the top sites when fewer than three are left.
   */
  examples?: { noun: string; intro: string; featured: string[] };
}

export const TECH_PAGE_OVERRIDES: Record<string, TechPageOverride> = {
  wordpress: {
    heading: "WordPress website examples",
    examples: {
      noun: "websites",
      // Checked in the November 2026 crawl (search_sites), December 2026.
      featured: ["techcrunch.com", "flightradar24.com", "discogs.com", "celsius.com"],
      intro:
        "Every site here is a live website running WordPress, not a theme demo, ordered by Chrome UX Report popularity so the most visited come first. When a few examples aren't enough, you can pull the full list of companies using WordPress.",
    },
  },
  squarespace: {
    heading: "Squarespace website examples",
    examples: {
      noun: "websites",
      // Checked in the November 2026 crawl (search_sites), December 2026.
      featured: ["pixar.com", "comicconla.com", "blinkforhome.com", "datareportal.com"],
      intro:
        "Every site here is a live Squarespace website run by a real business or person, not a template from Squarespace's gallery. They're ordered by Chrome UX Report popularity, and the full list is there when you need more than a few examples.",
    },
  },
  wix: {
    heading: "Wix website examples",
    examples: {
      noun: "websites",
      // Checked in the November 2026 crawl (search_sites), December 2026.
      featured: ["brainpop.com", "allelitewrestling.com", "isracard.co.il", "cinema-city.co.il"],
      intro:
        "Every site here is a live website built with Wix, taken from the latest crawl rather than an old roundup, and ordered by Chrome UX Report popularity. When a few examples aren't enough, you can pull the full list of companies using Wix.",
    },
  },
  shopify: {
    heading: "Shopify store examples",
    examples: {
      noun: "stores",
      // Checked in the November 2026 crawl (search_sites), December 2026.
      featured: ["aloyoga.com", "fashionnova.com", "ring.com", "jbhifi.com.au"],
      intro:
        "Every store here is a live Shopify shop, ordered by Chrome UX Report popularity so the most visited stores come first. Below the examples you can get the full Shopify stores list and filter it by popularity, country domain or the apps a store runs.",
    },
    detection:
      "A store counts when the crawler sees one of Shopify's own signals, such as its cookies, a powered-by header or requests to a myshopify.com address, or one of the Shopify apps that imply it. Plus and standard stores can't be told apart, and a custom headless front end that loads none of these signals can be missed.",
  },
  hubspot: {
    heading: "Companies using HubSpot",
    detection:
      "The HubSpot entry already takes in sites matched by CMS Hub and the WordPress plugin. HubSpot's analytics, chat and cookie banner entries are separate, so search for any of them for the widest list. Code that only sits on forms or landing pages deeper in a site can be missed.",
  },
  salesforce: {
    heading: "Companies using Salesforce",
    detection:
      "Sales Cloud runs behind a login, so a company that uses Salesforce only as its CRM looks like any other site. What the crawl sees is what the website loads: Commerce Cloud, Service Cloud chat, Pardot and Marketing Cloud tags, each its own entry.",
  },
  stripe: {
    heading: "Who uses Stripe",
    detection:
      "A business that only uses Stripe Checkout or Payment Links sends customers to a page on Stripe's own domain, so it isn't counted unless Stripe.js also loads on its own pages. The same goes for checkouts on a separate app subdomain.",
  },
};
