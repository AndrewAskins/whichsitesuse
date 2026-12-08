import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The written part of each technology page: what it is (a clause that reads after "<Name> is ")
 * and a two-paragraph overview. One file, content/technologies.json, keyed by slug, reviewed like
 * code. It holds no numbers, so it doesn't go stale when the monthly data changes; every number on
 * a page comes from the dataset. A technology without an entry falls back to its catalog description.
 */
export interface TechCopy {
  tagline: string;
  overview: string[];
}

const COPY_FILE = fileURLToPath(new URL("../../content/technologies.json", import.meta.url));

function load(): Record<string, TechCopy> {
  try {
    return JSON.parse(readFileSync(COPY_FILE, "utf8")) as Record<string, TechCopy>;
  } catch {
    return {};
  }
}

export const TECH_COPY: Readonly<Record<string, TechCopy>> = load();
