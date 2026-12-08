import { describe, expect, it } from "vitest";
import { categoryNoun, hasCategoryNoun } from "../src/seo/categoryNouns.js";

/** Every category in the November 2026 dataset (seo/2026-11-01/dataset.json). */
const LIVE_CATEGORIES = [
  "Miscellaneous", "JavaScript libraries", "Analytics", "Security", "CDN", "Programming languages", "Font scripts",
  "Performance", "CMS", "Web servers", "UI frameworks", "JavaScript frameworks", "Blogs", "Databases", "Email",
  "WordPress plugins", "Webmail", "Ecommerce", "Tag managers", "Advertising", "Hosting", "Reverse proxies", "PaaS",
  "Page builders", "SEO", "Live chat", "Web frameworks", "RUM", "Video players", "Cookie compliance", "Maps",
  "Form builders", "Caching", "Marketing automation", "WordPress themes", "Widgets", "Issue trackers",
  "Payment processors", "Photo galleries", "Development", "Operating systems", "Authentication",
  "JavaScript graphics", "IaaS", "Reviews", "A/B Testing", "Translation", "CRM", "Hosting panels", "Load balancers",
  "Documentation", "Static site generator", "Comment systems", "Accessibility", "Retargeting", "Rich text editors",
  "Mobile frameworks", "Shopify apps", "Affiliate programs", "Segmentation", "Customer data platform",
  "Personalisation", "Buy now pay later", "Appointment scheduling", "Editors", "Digital asset management",
  "Web server extensions", "Surveys", "Search engines", "Browser fingerprinting", "LMS", "Fundraising & donations",
  "Reservations & delivery", "Loyalty & rewards", "Wikis", "Message boards", "Recruitment & staffing",
  "User onboarding", "Cart abandonment", "DMS", "Feature management", "Content curation", "Livestreaming",
  "Geolocation", "Ecommerce frontends", "Cross border ecommerce", "Referral marketing", "Fulfilment",
  "Augmented reality", "Returns", "Shipping carriers", "Ticket booking", "Feed readers", "Containers",
  "Network storage", "Remote access",
];

describe("categoryNoun", () => {
  it("has words for every live category", () => {
    expect(LIVE_CATEGORIES.filter((c) => !hasCategoryNoun(c))).toEqual([]);
  });

  it("gives a singular and a plural that read in a sentence", () => {
    expect(categoryNoun("JavaScript libraries")).toBe("JavaScript library");
    expect(categoryNoun("JavaScript libraries", 3)).toBe("JavaScript libraries");
    expect(categoryNoun("Blogs")).toBe("blog platform");
    expect(categoryNoun("Ecommerce", 2)).toBe("ecommerce platforms");
    expect(categoryNoun("CMS")).toBe("CMS");
  });

  it("never stacks a plural category name onto 'technology'", () => {
    for (const c of LIVE_CATEGORIES) {
      const one = categoryNoun(c);
      const many = categoryNoun(c, 2);
      expect(one).not.toMatch(/technolog/);
      expect(many).not.toBe(one);
      // The singular ends in a singular word: no "libraries", "frameworks", "blogs".
      expect(one).not.toMatch(/(ies|[^s]s)$/);
    }
  });

  it("falls back for a category it doesn't know", () => {
    expect(categoryNoun("Quantum widgets")).toBe("quantum widgets technology");
    expect(categoryNoun("Quantum widgets", 2)).toBe("quantum widgets technologies");
  });
});
