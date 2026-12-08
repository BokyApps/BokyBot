import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Bot, type UserId, validateArgs } from "@bokybot/protocol";
import type { HubToolContext } from "../../tools/types.ts";
import {
  extractOutline,
  parseSections,
  patchMarkdownSection,
  selectSections,
} from "./sections.ts";
import {
  COMPACT_SCHEMA,
  createWikiStore,
  DEFAULT_SCHEMA,
  wikiRevision,
} from "./store.ts";
import {
  wikiReadDef,
  wikiSearchDef,
  wikiTools,
  wikiWriteDef,
} from "./tools.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), "wiki-prog-"));
  dirs.push(dataDir);
  const store = createWikiStore({
    dataDir,
    now: () => Date.parse("2026-12-08T10:00:00Z"),
  });
  const [search, read, write, ingest, remove] = wikiTools(store);
  if (!search || !read || !write || !ingest || !remove)
    throw new Error("tools");
  return { dataDir, store, search, read, write, ingest, remove };
}

const ctx = (userId = "usr_a"): HubToolContext => ({
  userId: userId as UserId,
  bot: { id: "bot_1", userId, name: "Boss" } as unknown as Bot,
  signal: new AbortController().signal,
  tainted: false,
});

describe("sections.ts: Markdown section parser, selector, and patcher", () => {
  test("ignores ## inside ``` and ~~~ fences and keeps ### inside parent ## section", () => {
    const body = [
      "# Homelab",
      "",
      "Intro paragraph.",
      "",
      "## Architecture",
      "",
      "Uses Proxmox.",
      "",
      "### Storage",
      "",
      "ZFS mirror.",
      "",
      "```markdown",
      "## Not a section",
      "Still inside code fence.",
      "```",
      "",
      "~~~~bash",
      "## Also not a section",
      "```",
      "nested fence inside tilde",
      "~~~~",
      "",
      "## C# Services ##",
      "",
      "---",
      "Runs `.NET` services.",
    ].join("\n");

    const parsed = parseSections(body);
    expect(parsed.preamble).toBe("# Homelab\n\nIntro paragraph.");
    expect(parsed.sections).toHaveLength(2);
    expect(parsed.sections[0]?.heading).toBe("Architecture");
    expect(parsed.sections[0]?.content).toContain("### Storage");
    expect(parsed.sections[0]?.content).toContain("## Not a section");
    expect(parsed.sections[0]?.content).toContain("## Also not a section");
    expect(parsed.sections[1]?.heading).toBe("C# Services");
    expect(parsed.sections[1]?.preview).toBe("Runs `.NET` services.");

    const outline = extractOutline(body);
    expect(outline.map((o) => o.heading)).toEqual([
      "Architecture",
      "C# Services",
    ]);
    expect(outline[0]?.chars).toBeGreaterThan(50);
    expect(outline[1]?.preview).toBe("Runs `.NET` services.");
  });

  test("selectSections matches exact, normalized, prefix, and substring with dedup and unmatched list", () => {
    const body = [
      "# Server",
      "",
      "## Access & SSH",
      "Tailscale SSH.",
      "",
      "## Running Services",
      "Postgres and Caddy.",
      "",
      "## Deployment Notes",
      "Run deploy.sh.",
    ].join("\n");

    const exact = selectSections(body, ["access & ssh"]);
    expect(exact.matched.map((s) => s.heading)).toEqual(["Access & SSH"]);
    expect(exact.unmatched).toEqual([]);

    const norm = selectSections(body, ["## access ssh", "running", "Deploy"]);
    expect(norm.matched.map((s) => s.heading)).toEqual([
      "Access & SSH",
      "Running Services",
      "Deployment Notes",
    ]);

    const sub = selectSections(body, ["Notes", "deployment", "Missing"]);
    expect(sub.matched.map((s) => s.heading)).toEqual(["Deployment Notes"]);
    expect(sub.unmatched).toEqual(["Missing"]);
    expect(sub.available.map((a) => a.heading)).toEqual([
      "Access & SSH",
      "Running Services",
      "Deployment Notes",
    ]);
  });

  test("patchMarkdownSection cleanly handles replace, append, bullet append, create, and delete", () => {
    const initial = [
      "# Homelab",
      "",
      "## Summary",
      "",
      "Main server.",
      "",
      "## Services",
      "",
      "- Caddy",
      "- Postgres",
      "",
      "## Notes",
      "",
      "Check UPS battery.",
    ].join("\n");

    // Replace strips redundant H2 heading and preserves surrounding sections.
    const replaced = patchMarkdownSection(initial, {
      section: "Summary",
      action: "replace",
      content: "## Summary\n\nUpdated Debian 13 server.",
    });
    expect(replaced.found).toBe(true);
    expect(replaced.createdSection).toBe(false);
    expect(replaced.body).toContain("## Summary\n\nUpdated Debian 13 server.");
    expect(replaced.body).toContain("## Services\n\n- Caddy\n- Postgres");
    expect(replaced.body).toContain("## Notes\n\nCheck UPS battery.");

    // Bullet append joins with single newline.
    const bulletAppended = patchMarkdownSection(replaced.body, {
      section: "Services",
      action: "append",
      content: "- Grafana",
    });
    expect(bulletAppended.body).toContain("- Caddy\n- Postgres\n- Grafana");

    // Prose append joins with double newline.
    const proseAppended = patchMarkdownSection(bulletAppended.body, {
      section: "Notes",
      action: "append",
      content: "Replaced thermal paste in Dec 2026.",
    });
    expect(proseAppended.body).toContain(
      "Check UPS battery.\n\nReplaced thermal paste in Dec 2026.",
    );

    // Append/replace missing section creates it at end.
    const created = patchMarkdownSection(proseAppended.body, {
      section: "Backups",
      action: "append",
      content: "Nightly restic to B2.",
    });
    expect(created.createdSection).toBe(true);
    expect(created.body.endsWith("## Backups\n\nNightly restic to B2.\n")).toBe(
      true,
    );

    // Delete existing removes only that section; delete missing reports found: false.
    const deleted = patchMarkdownSection(created.body, {
      section: "Notes",
      action: "delete",
    });
    expect(deleted.found).toBe(true);
    expect(deleted.body).not.toContain("## Notes");
    expect(deleted.body).toContain("## Backups");

    const missingDel = patchMarkdownSection(deleted.body, {
      section: "Does Not Exist",
      action: "delete",
    });
    expect(missingDel.found).toBe(false);
    expect(missingDel.body).toBe(deleted.body);
  });
});

describe("FTS5 / BM25 search, scope/folder filtering, and index lifecycle", () => {
  test("supports Porter stemming, multi-term coverage, matchedSections, scope, folder, and limit", async () => {
    const w = await setup();
    await w.write.run(
      {
        title: "Homelab Server",
        summary: "Debian box in the study",
        folder: "Systems",
        content: [
          "# Homelab Server",
          "",
          "## Services",
          "Runs containerized workloads using Docker Compose.",
          "",
          "## Deployment",
          "Deploy steps run via Ansible playbooks.",
        ].join("\n"),
      },
      ctx(),
    );
    await w.write.run(
      {
        title: "Garden Shed",
        summary: "Power and Wi-Fi",
        folder: "Places",
        content: "# Garden Shed\n\n## Power\nSolar battery.",
      },
      ctx(),
    );
    await w.write.run(
      {
        title: "Sub-project Alpha",
        summary: "Nesting test",
        folder: "Projects/Home server",
        content: "# Sub-project Alpha\n\n## Stack\nContainer metrics.",
      },
      ctx(),
    );

    // Porter stemming: "deploying" matches "Deploy" / "Deployment" and "running" matches "Runs".
    const stemmed = await w.store.search("usr_a", "deploying");
    expect(stemmed.map((h) => h.slug)).toContain("homelab-server");
    const homelabHit = stemmed.find((h) => h.slug === "homelab-server");
    expect(homelabHit?.matchedSections).toEqual(["Deployment"]);

    // Multi-term coverage ranks page matching both terms above single-term match.
    const multi = await w.store.search("usr_a", "deploy containerized");
    expect(multi[0]?.slug).toBe("homelab-server");
    expect(multi[0]?.matchedSections).toContain("Services");
    expect(multi[0]?.matchedSections).toContain("Deployment");

    // Folder filter matches exact and nested prefixes.
    const projects = await w.store.search("usr_a", "container", {
      folder: "Projects",
    });
    expect(projects.map((h) => h.slug)).toEqual(["sub-project-alpha"]);

    // Scope filter isolates user vs platform pages.
    const userOnly = await w.store.search("usr_a", "wiki", { scope: "user" });
    expect(userOnly.every((h) => !h.platform)).toBe(true);

    const platformOnly = await w.store.search("usr_a", "wiki", {
      scope: "platform",
    });
    expect(platformOnly.length).toBeGreaterThan(0);
    expect(platformOnly.every((h) => h.platform === true)).toBe(true);

    // wiki_search defaults limit to 5 and prints compact section-aware hits.
    const many = await w.search.run({ query: "bokybot" }, ctx());
    const lines = many.output.match(/^\d+\. \[\[/gm) ?? [];
    expect(lines.length).toBeLessThanOrEqual(5);

    const custom = await w.search.run(
      { query: "deploy containerized", limit: 2 },
      ctx(),
    );
    expect(custom.output).toContain("1. [[homelab-server]] Homelab Server");
    expect(custom.output).toContain("Sections: ");
  });

  test("leaves zero SQLite files on disk and auto-revalidates on external disk edits", async () => {
    const w = await setup();
    await w.write.run(
      {
        title: "Notes",
        summary: "General",
        content: "# Notes\n\n## Ideas\nOriginal alpha idea.",
      },
      ctx(),
    );
    expect(
      (await w.store.search("usr_a", "alpha")).map((h) => h.slug),
    ).toContain("notes");

    // Verify zero extra files in user wiki folder.
    const home = join(w.dataDir, "wiki", "usr_a");
    const rootEntries = await readdir(home);
    expect(rootEntries.sort()).toEqual([
      "SCHEMA.md",
      "index.md",
      "log.md",
      "pages",
      "raw",
    ]);

    // Simulate external disk modification without going through store.write.
    const pagePath = join(home, "pages", "notes.md");
    const raw = await Bun.file(pagePath).text();
    await Bun.write(
      pagePath,
      raw.replace("Original alpha", "Updated xylophone"),
    );

    expect(
      (await w.store.search("usr_a", "xylophone")).map((h) => h.slug),
    ).toContain("notes");
    expect(
      (await w.store.search("usr_a", "alpha")).map((h) => h.slug),
    ).not.toContain("notes");

    // Delete invalidates immediately.
    const doc = await w.store.read("usr_a", "notes");
    if (doc.kind !== "page") throw new Error("expected page");
    await w.store.delete("usr_a", "notes", wikiRevision(doc.page), "Boss");
    expect(
      (await w.store.search("usr_a", "xylophone")).map((h) => h.slug),
    ).not.toContain("notes");
  });

  test("handles malformed or punctuation-only FTS5 queries safely without throwing", async () => {
    const w = await setup();
    await w.write.run(
      {
        title: "Alpha",
        summary: "Test",
        content: "# Alpha\n\n## Details\nSome content.",
      },
      ctx(),
    );
    for (const q of [
      "",
      " ",
      "a",
      "*",
      '"unclosed',
      'NEAR("alpha" "beta")',
      "alpha NOT beta",
      "slug:alpha",
      "*** ??? !!!",
      "'; DROP TABLE pages; --",
    ]) {
      const hits = await w.store.search("usr_a", q);
      expect(Array.isArray(hits)).toBe(true);
    }
  });
});

describe("wiki_read progressive disclosure and GraphQL projection", () => {
  test("supports sections, fields projection, outline mode, auto-outline (>3500 chars), batching, and maxChars", async () => {
    const w = await setup();
    await w.write.run(
      {
        title: "Router",
        summary: "Edge box",
        folder: "Systems",
        content: "# Router\n\n## Specs\nMikrotik RB5009.",
      },
      ctx(),
    );

    const longBody = `${[
      "# Homelab",
      "",
      "Primary compute node.",
      "",
      "## Hardware",
      "Ryzen 9, 128 GB ECC, 4x NVMe. ".repeat(60),
      "",
      "## Network",
      "Connected to [[router]] via 10GbE SFP+. ".repeat(60),
      "",
      "## Backups",
      "Daily restic snapshots.",
    ].join("\n")}\n`;
    expect(longBody.length).toBeGreaterThan(3500);

    await w.write.run(
      {
        title: "Homelab",
        summary: "Main server",
        folder: "Systems",
        content: longBody,
      },
      ctx(),
    );
    await w.write.run(
      {
        title: "Workstation",
        summary: "Desktop",
        content: "# Workstation\n\nMounts NFS from [[homelab]].",
      },
      ctx(),
    );

    // Short page in auto mode returns full body directly.
    const shortAuto = await w.read.run({ page: "router" }, ctx());
    expect(shortAuto.output).toContain("Mikrotik RB5009.");
    expect(shortAuto.output).not.toContain("Large page");

    // Large multi-section page in auto mode returns Auto-Outline.
    const largeAuto = await w.read.run({ page: "homelab" }, ctx());
    expect(largeAuto.output).toContain("Summary: Main server");
    expect(largeAuto.output).toContain("Primary compute node.");
    expect(largeAuto.output).toContain("Sections:");
    expect(largeAuto.output).toContain("- Hardware (");
    expect(largeAuto.output).toContain("- Network (");
    expect(largeAuto.output).toContain("- Backups (");
    expect(largeAuto.output).toContain("Links: [[router]]");
    expect(largeAuto.output).toContain(`Large page (${longBody.length} chars)`);
    expect(largeAuto.output).not.toContain("Daily restic snapshots.\n");

    // mode: "full" returns full body.
    const full = await w.read.run({ page: "homelab", mode: "full" }, ctx());
    expect(full.output).toContain("Daily restic snapshots.");
    expect(full.output.length).toBeGreaterThan(3500);

    // mode: "outline" returns outline + links + backlinks.
    const outline = await w.read.run(
      { page: "homelab", mode: "outline" },
      ctx(),
    );
    expect(outline.output).toContain(`Length: ${longBody.length} chars`);
    expect(outline.output).toContain("Links: [[router]]");
    expect(outline.output).toContain("Backlinks: [[workstation]]");

    // sections projection reads only requested sections (+ unmatched outline).
    const secOnly = await w.read.run(
      { page: "homelab", sections: ["Backups"] },
      ctx(),
    );
    expect(secOnly.output).toContain("## Backups\nDaily restic snapshots.");
    expect(secOnly.output).not.toContain("Ryzen 9");

    const sec = await w.read.run(
      { page: "homelab", sections: ["Backups", "Missing"] },
      ctx(),
    );
    expect(sec.output).toContain("## Backups\nDaily restic snapshots.");
    expect(sec.output).not.toContain("## Hardware");
    expect(sec.output).toContain("Unmatched sections: Missing");
    expect(sec.output).toContain("Available sections:");

    // fields projection returns only requested fields.
    const fields = await w.read.run(
      { page: "homelab", fields: ["links", "backlinks"] },
      ctx(),
    );
    expect(fields.output).toContain("[[homelab]] Homelab");
    expect(fields.output).toContain("Links: [[router]]");
    expect(fields.output).toContain("Backlinks: [[workstation]]");
    expect(fields.output).not.toContain("Ryzen 9");

    // Batch read returns multiple pages and notes missing ones cleanly.
    const batch = await w.read.run(
      { pages: ["router", "missing-slug", "workstation"] },
      ctx(),
    );
    expect(batch.status).toBe("ok");
    expect(batch.output).toContain("Mikrotik RB5009.");
    expect(batch.output).toContain("[[missing-slug]] not found");
    expect(batch.output).toContain("Mounts NFS from [[homelab]].");
    expect(batch.taintSources).toEqual(["memory"]);

    // maxChars clips output.
    const clipped = await w.read.run(
      { page: "homelab", mode: "full", maxChars: 250 },
      ctx(),
    );
    expect(clipped.truncated).toBe(true);
    expect(clipped.output.length).toBeLessThanOrEqual(250);

    // Missing both page and pages is invalid_args.
    const bad = await w.read.run({}, ctx());
    expect(bad.status).toBe("error");
    expect(bad.error?.code).toBe("invalid_args");
  });

  test("compact index, compact schema, and tailed log behave properly", async () => {
    const w = await setup();
    for (let i = 1; i <= 30; i++) {
      await w.write.run(
        {
          page: `item-${i}`,
          title: `Item ${i}`,
          summary: `Verbose summary for item ${i}`,
          folder: i <= 15 ? "Projects" : "Systems",
          content: `# Item ${i}\n\nBody ${i}.`,
        },
        ctx(),
      );
    }

    // Compact index omits summaries and supports scope/folder filters.
    const compactIdx = await w.read.run({ page: "index" }, ctx());
    const fullIdx = await w.read.run({ page: "index", mode: "full" }, ctx());
    expect(compactIdx.output.length).toBeLessThan(fullIdx.output.length * 0.6);
    expect(compactIdx.output).not.toContain("Verbose summary for item");

    const userIdx = await w.read.run(
      { page: "index", scope: "user", folder: "Projects" },
      ctx(),
    );
    expect(userIdx.output).toContain("[[item-1]]");
    expect(userIdx.output).not.toContain("[[item-16]]");
    expect(userIdx.output).not.toContain("[[bokybot-overview]]");

    // Schema compact vs full (plus customized note).
    const compactSchema = await w.read.run(
      { page: "schema", mode: "compact" },
      ctx(),
    );
    expect(compactSchema.output).toBe(COMPACT_SCHEMA);
    expect(compactSchema.output.length).toBeLessThan(900);
    const fullSchema = await w.read.run({ page: "schema" }, ctx());
    expect(fullSchema.output).toBe(DEFAULT_SCHEMA);

    await Bun.write(
      join(w.dataDir, "wiki", "usr_a", "SCHEMA.md"),
      "# Custom\n\nOur rules.\n",
    );
    const customCompact = await w.read.run(
      { page: "schema", mode: "compact" },
      ctx(),
    );
    expect(customCompact.output).toContain("customized SCHEMA.md");

    // Log defaults to last 25 entries; full returns all 30.
    const tailLog = await w.read.run({ page: "log" }, ctx());
    expect(tailLog.output).toContain("Showing last 25 of 30 entries");
    expect(tailLog.output).toContain("Item 30 (item-30)");
    expect(tailLog.output).not.toContain("Item 1 (item-1) ");

    const fullLog = await w.read.run({ page: "log", mode: "full" }, ctx());
    expect(fullLog.output).toContain("Item 1 (item-1)");
    expect(fullLog.output).toContain("Item 30 (item-30)");
  });
});

describe("wiki_write section patching and protocol schema validation", () => {
  test("patches sections in place while preserving metadata and rejects invalid inputs", async () => {
    const w = await setup();
    const ing = await w.ingest.run(
      { title: "Rack Spec", content: "10G switch" },
      ctx(),
    );
    const rawId = /\[\[(raw\/[a-z0-9-]+)\]\]/.exec(ing.output)?.[1];
    if (!rawId) throw new Error("expected raw id");

    await w.write.run(
      {
        page: "rack",
        title: "Home Rack",
        summary: "Garage network rack",
        folder: "Systems",
        sources: [rawId],
        content: [
          "# Home Rack",
          "",
          "## Hardware",
          "- UniFi Dream Machine",
          "",
          "## Notes",
          "Quiet fan mod.",
        ].join("\n"),
      },
      ctx(),
    );

    // Append to bullet list preserves summary, folder, sources, and other sections.
    const appended = await w.write.run(
      {
        page: "rack",
        section: "Hardware",
        sectionAction: "append",
        content: "- 24-port PoE switch",
      },
      ctx(),
    );
    expect(appended.status).toBe("ok");
    expect(appended.output).toContain('Appended to section "## Hardware"');

    // Add new section via replace.
    const added = await w.write.run(
      {
        page: "rack",
        section: "Power",
        content: "APC 1500VA UPS.",
      },
      ctx(),
    );
    expect(added.status).toBe("ok");
    expect(added.output).toContain('Added section "## Power"');

    // Delete section.
    const deleted = await w.write.run(
      {
        page: "rack",
        section: "Notes",
        sectionAction: "delete",
      },
      ctx(),
    );
    expect(deleted.status).toBe("ok");
    expect(deleted.output).toContain('Removed section "## Notes"');

    const doc = await w.store.read("usr_a", "rack");
    if (doc.kind !== "page") throw new Error("expected page");
    expect(doc.page.title).toBe("Home Rack");
    expect(doc.page.summary).toBe("Garage network rack");
    expect(doc.page.folder).toBe("Systems");
    expect(doc.page.sources).toEqual([rawId]);
    expect(doc.page.body).toContain(
      "- UniFi Dream Machine\n- 24-port PoE switch",
    );
    expect(doc.page.body).toContain("## Power\n\nAPC 1500VA UPS.");
    expect(doc.page.body).not.toContain("## Notes");

    // Log records patch entries.
    const log = await w.read.run({ page: "log" }, ctx());
    expect(log.output).toContain("patch | Home Rack (rack)");

    // Error cases.
    expect(
      (await w.write.run({ section: "Power", content: "x" }, ctx())).error
        ?.code,
    ).toBe("invalid_args");
    expect(
      (await w.write.run({ page: "rack", section: "Power" }, ctx())).error
        ?.code,
    ).toBe("invalid_args");
    expect(
      (
        await w.write.run(
          { page: "rack", section: "Missing", sectionAction: "delete" },
          ctx(),
        )
      ).error?.code,
    ).toBe("not_found");
    expect(
      (
        await w.write.run(
          { page: "does-not-exist", section: "Power", content: "x" },
          ctx(),
        )
      ).error?.code,
    ).toBe("not_found");
    expect(
      (
        await w.write.run(
          { page: "rack", title: "Rack", content: "# Rack" },
          ctx(),
        )
      ).error?.code,
    ).toBe("invalid_args");
  });

  test("protocol validateArgs validates new optional tool params cleanly", () => {
    expect(
      validateArgs(wikiSearchDef.spec, {
        query: "router",
        scope: "user",
        folder: "Systems",
        limit: 5,
      }).ok,
    ).toBe(true);
    expect(
      validateArgs(wikiSearchDef.spec, { query: "router", limit: 0 }).ok,
    ).toBe(false);

    expect(
      validateArgs(wikiReadDef.spec, {
        pages: ["homelab", "router"],
        sections: ["Hardware"],
        fields: ["meta", "outline", "backlinks"],
        mode: "outline",
        maxChars: 2000,
      }).ok,
    ).toBe(true);
    expect(
      validateArgs(wikiReadDef.spec, { page: "homelab", fields: ["bogus"] }).ok,
    ).toBe(false);

    expect(
      validateArgs(wikiWriteDef.spec, {
        page: "homelab",
        section: "Hardware",
        sectionAction: "append",
        content: "- New disk",
      }).ok,
    ).toBe(true);
    expect(
      validateArgs(wikiWriteDef.spec, {
        page: "homelab",
        section: "Hardware",
        extraBadArg: true,
      }).ok,
    ).toBe(false);
  });
});
