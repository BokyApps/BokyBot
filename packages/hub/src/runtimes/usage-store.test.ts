import { describe, expect, test } from "bun:test";
import { createUsageCache } from "./usage-store.ts";

describe("runtimes/usage-store: createUsageCache LRU and expiry sweep", () => {
  test("get() hit refreshes LRU position so recently read entries survive eviction", () => {
    const cache = createUsageCache<string>(2, 60_000);
    cache.set("a", "val-a", 1_000);
    cache.set("b", "val-b", 1_001);

    // Touch "a" via get() so "b" becomes the least recently used entry.
    expect(cache.get("a", 1_002)).toBe("val-a");

    // Inserting "c" must evict "b", keeping "a".
    cache.set("c", "val-c", 1_003);
    expect(cache.get("a", 1_004)).toBe("val-a");
    expect(cache.get("b", 1_004)).toBeUndefined();
    expect(cache.get("c", 1_004)).toBe("val-c");
  });

  test("set() overwrite refreshes LRU position", () => {
    const cache = createUsageCache<string>(2, 60_000);
    cache.set("a", "v1", 1_000);
    cache.set("b", "v1", 1_001);

    // Overwrite "a" so "b" becomes oldest.
    cache.set("a", "v2", 1_002);

    // Inserting "c" must evict "b", keeping updated "a".
    cache.set("c", "v1", 1_003);
    expect(cache.get("a", 1_004)).toBe("v2");
    expect(cache.get("b", 1_004)).toBeUndefined();
    expect(cache.get("c", 1_004)).toBe("v1");
  });

  test("sweeps expired entries before evicting fresh entries", () => {
    const cache = createUsageCache<string>(2, 1_000);
    // Insert "fresh" first, then "expired" later with an older timestamp
    // (or advance time so one entry is expired while another is refreshed).
    cache.set("old", "v-old", 1_000);
    cache.set("fresh", "v-fresh", 1_800);

    // Refresh "old" isn't happening; reverse insertion order where fresh is oldest in Map
    // but "stale" is expired by timestamp:
    const cache2 = createUsageCache<string>(2, 1_000);
    cache2.set("fresh-oldest-key", "keep-me", 5_000);
    cache2.set("expired-newer-key", "drop-me", 1_000);

    // At t = 5_500: "fresh-oldest-key" (age 500ms) is fresh, "expired-newer-key" (age 4500ms) is expired.
    // Adding "new-entry" must sweep "expired-newer-key" instead of evicting "fresh-oldest-key".
    cache2.set("new-entry", "added", 5_500);
    expect(cache2.get("fresh-oldest-key", 5_500)).toBe("keep-me");
    expect(cache2.get("new-entry", 5_500)).toBe("added");
    expect(cache2.get("expired-newer-key", 5_500)).toBeUndefined();
  });
});
