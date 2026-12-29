import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { createWikiIndex, type PageStat } from "./index-db.ts";
import type { WikiPage } from "./store.ts";

function makePage(
  slug: string,
  opts: { title?: string; folder?: string; body: string; summary?: string },
): WikiPage {
  return {
    slug,
    title: opts.title ?? slug,
    summary: opts.summary ?? "",
    ...(opts.folder ? { folder: opts.folder } : {}),
    updated: "2026-12-29",
    sources: [],
    links: [],
    body: opts.body,
  };
}

describe("wiki/index-db: concurrency, folder-filter cap, and bounded query count", () => {
  test("coalesces concurrent cold search() calls and never crashes with closed DB under maxUsers=1 eviction", async () => {
    const users = new Map<string, WikiPage[]>([
      [
        "usr_1",
        [
          makePage("alpha-guide", {
            title: "Alpha Guide",
            body: "# Alpha Guide\n\n## Deploy\n\nDeploy alpha service cleanly.",
          }),
        ],
      ],
      [
        "usr_2",
        [
          makePage("beta-guide", {
            title: "Beta Guide",
            body: "# Beta Guide\n\n## Deploy\n\nDeploy beta service cleanly.",
          }),
        ],
      ],
    ]);

    const readCounts = new Map<string, number>();
    const idx = createWikiIndex({
      platformPages: [],
      maxUsers: 1,
      listDiskSlugs: async (userId) =>
        (users.get(userId) ?? []).map((p) => p.slug),
      statPages: async (_userId, slugs) => {
        await Bun.sleep(5);
        const map = new Map<string, PageStat>();
        for (const s of slugs) {
          map.set(s, { size: 100, mtimeNs: 1n, ino: 1 });
        }
        return map;
      },
      readPage: async (userId, slug) => {
        readCounts.set(userId, (readCounts.get(userId) ?? 0) + 1);
        await Bun.sleep(10);
        return (users.get(userId) ?? []).find((p) => p.slug === slug) ?? null;
      },
    });

    try {
      // 1. Concurrent cold searches for the same user coalesce into a single load.
      const sameUserResults = await Promise.all(
        Array.from({ length: 8 }, () => idx.search("usr_1", "deploy alpha")),
      );
      for (const hits of sameUserResults) {
        expect(hits.map((h) => h.slug)).toEqual(["alpha-guide"]);
      }
      expect(readCounts.get("usr_1")).toBe(1);

      // 2. Concurrent searches across two users with maxUsers=1 never fail with closed DB.
      const mixed = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          i % 2 === 0
            ? idx.search("usr_1", "alpha")
            : idx.search("usr_2", "beta"),
        ),
      );
      for (let i = 0; i < mixed.length; i++) {
        expect(mixed[i]?.[0]?.slug).toBe(
          i % 2 === 0 ? "alpha-guide" : "beta-guide",
        );
      }
    } finally {
      idx.close();
    }
  });

  test("folder-filtered search returns matched sections and snippets even with >500 matches in other folders", async () => {
    const pages: WikiPage[] = [];
    // 600 matching sections in "Noise" folder (exceeds 500-row cap if unfiltered)
    for (let i = 0; i < 60; i++) {
      const sections = Array.from(
        { length: 10 },
        (_, s) =>
          `## Noise Section ${s}\n\nKubernetes cluster failover checklist item ${i}-${s}.`,
      ).join("\n\n");
      pages.push(
        makePage(`noise-${i}`, {
          title: `Noise ${i}`,
          folder: "Noise",
          body: `# Noise ${i}\n\n${sections}`,
        }),
      );
    }
    // 1 target page in "Systems/Ops" folder
    pages.push(
      makePage("target-ops", {
        title: "Target Ops",
        folder: "Systems/Ops",
        body: "# Target Ops\n\n## Failover Steps\n\nRun kubernetes failover procedure on standby.",
      }),
    );

    const bySlug = new Map(pages.map((p) => [p.slug, p]));
    const idx = createWikiIndex({
      platformPages: [],
      listDiskSlugs: async () => pages.map((p) => p.slug),
      statPages: async (_u, slugs) =>
        new Map(slugs.map((s) => [s, { size: 1, mtimeNs: 1n, ino: 1 }])),
      readPage: async (_u, slug) => bySlug.get(slug) ?? null,
    });

    try {
      const hits = await idx.search("usr_a", "kubernetes failover", {
        folder: "Systems",
      });
      expect(hits).toHaveLength(1);
      expect(hits[0]?.slug).toBe("target-ops");
      expect(hits[0]?.matchedSections).toEqual(["Failover Steps"]);
      expect(hits[0]?.snippet.toLowerCase()).toContain("failover");
    } finally {
      idx.close();
    }
  });

  test("bounds SQLite query count per multi-term search (eliminates 17-query fan-out)", async () => {
    const pages = [
      makePage("full-match", {
        title: "Backup Restore Guide",
        body: "# Backup Restore Guide\n\n## Procedure\n\nVerify sqlite snapshot backup restore checksum archive rotation.",
      }),
      makePage("partial-match", {
        title: "Notes",
        body: "# Notes\n\n## Misc\n\nJust mentions sqlite once.",
      }),
    ];
    const bySlug = new Map(pages.map((p) => [p.slug, p]));
    const idx = createWikiIndex({
      platformPages: [],
      listDiskSlugs: async () => pages.map((p) => p.slug),
      statPages: async (_u, slugs) =>
        new Map(slugs.map((s) => [s, { size: 1, mtimeNs: 1n, ino: 1 }])),
      readPage: async (_u, slug) => bySlug.get(slug) ?? null,
    });

    try {
      // Warm cache first
      await idx.sync("usr_a");

      const spy = spyOn(Database.prototype, "query");
      try {
        const hits = await idx.search(
          "usr_a",
          "sqlite snapshot backup restore checksum archive rotation procedure",
        );
        expect(hits[0]?.slug).toBe("full-match");
        expect(hits[0]?.matchedSections).toEqual(["Procedure"]);
        // 8-term query previously ran 1 + 1 + 8 + 3 = 13 queries (up to 17 for 12 terms).
        // Now bounded to at most 2 SQL queries (1 main + 1 consolidated coverage).
        expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
      } finally {
        spy.mockRestore();
      }
    } finally {
      idx.close();
    }
  });

  test("never caches an empty user DB when concurrent invalidations retire an incremental sync", async () => {
    const pages = new Map<string, WikiPage>([
      [
        "keep-me",
        makePage("keep-me", {
          title: "Keep Me",
          body: "# Keep Me\n\n## Details\n\nImportant surviving wiki content.",
        }),
      ],
    ]);
    let version = 1;
    let readCount = 0;
    const idx = createWikiIndex({
      platformPages: [],
      listDiskSlugs: async () => [...pages.keys()],
      statPages: async (_u, slugs) =>
        new Map(
          slugs.map((s) => [
            s,
            { size: version, mtimeNs: BigInt(version), ino: 1 },
          ]),
        ),
      readPage: async (u, slug) => {
        readCount += 1;
        // Trigger invalidations during both incremental attempts so `existing` is retired.
        if (readCount === 2 || readCount === 3) {
          idx.invalidate(u);
        }
        return pages.get(slug) ?? null;
      },
    });

    try {
      await idx.sync("usr_a");
      version = 2;
      const hits = await idx.search("usr_a", "surviving");
      expect(hits).toHaveLength(1);
      expect(hits[0]?.slug).toBe("keep-me");
      // Follow-up skipSync listMeta must also see the rebuilt page, never an empty DB.
      const meta = await idx.listMeta("usr_a");
      expect(meta.map((m) => m.slug)).toContain("keep-me");
    } finally {
      idx.close();
    }
  });
});
