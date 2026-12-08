import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SeoDataset } from "../src/seo/dataset.js";

const state = vi.hoisted(() => ({ pointer: null as null | Record<string, string>, downloads: 0, builtAt: "" }));

vi.mock("../src/storage/r2.js", () => ({ r2Client: () => ({}), r2Configured: () => true }));
vi.mock("../src/seo/storage.js", () => ({
  readSeoPointer: async () => state.pointer,
  readSeoDatasetFile: async () => null,
  downloadSeoDataset: async () => {
    state.downloads++;
    return dataset(state.builtAt);
  },
}));

const { SeoHolder } = await import("../src/seo/holder.js");

const dataset = (built_at: string): SeoDataset =>
  ({
    format_version: 1, crawl_date: "2026-11-01", crux_date: null, built_at, total_sites: 1, by_rank: [],
    cwv: { tested: 0, good: 0 }, co_usage_sample_every: 25, technologies: [], categories: [],
  }) as unknown as SeoDataset;

const config = { SEO_DATASET_PATH: undefined, R2_BUCKET: "b", SNAPSHOT_POLL_MINUTES: 360 } as never;

describe("SeoHolder.refresh", () => {
  beforeEach(() => {
    state.downloads = 0;
  });

  it("reloads a same-month rebuild when built_at changes, and not otherwise", async () => {
    const holder = new SeoHolder(config);
    state.pointer = { crawl_date: "2026-11-01", key: "seo/2026-11-01/dataset.json", built_at: "2026-12-08T23:08:00Z" };
    state.builtAt = "2026-12-08T23:08:00Z";
    await holder.refresh();
    await holder.refresh();
    expect(state.downloads).toBe(1);

    state.pointer = { ...state.pointer, built_at: "2026-12-08T23:41:00Z" };
    state.builtAt = "2026-12-08T23:41:00Z";
    await holder.refresh();
    expect(state.downloads).toBe(2);
    expect(holder.get()!.data.built_at).toBe("2026-12-08T23:41:00Z");
  });

  it("goes by the crawl date alone for an older pointer without built_at", async () => {
    const holder = new SeoHolder(config);
    state.pointer = { crawl_date: "2026-11-01", key: "seo/2026-11-01/dataset.json" };
    state.builtAt = "2026-12-01T00:00:00Z";
    await holder.refresh();
    await holder.refresh();
    expect(state.downloads).toBe(1);
  });
});
