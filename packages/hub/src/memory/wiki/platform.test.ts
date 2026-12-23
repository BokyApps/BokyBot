/**
 * OB-51: the BokyBot pages the Hub ships. They are read by every bot and every user, so
 * their shape is a contract: the store parses a fixed frontmatter, the guide names the same
 * fields, and a page with a broken slug or an oversized body must fail the gate, not reach a
 * single user's wiki.
 */
import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import {
  DEFAULT_SCHEMA,
  isSlug,
  loadPlatformPages,
  PLATFORM_DIR,
  PLATFORM_PREFIX,
  WIKI_LIMITS,
} from "./store.ts";

const EXPECTED = [
  "bokybot-android-app",
  "bokybot-approvals-and-sandboxes",
  "bokybot-boss",
  "bokybot-bots-and-brains",
  "bokybot-browser",
  "bokybot-capabilities",
  "bokybot-capability-recipes",
  "bokybot-chat",
  "bokybot-connectors",
  "bokybot-desktop",
  "bokybot-devices-and-remote-agent",
  "bokybot-email",
  "bokybot-errands",
  "bokybot-faq",
  "bokybot-gateways",
  "bokybot-memory-and-wiki",
  "bokybot-overview",
  "bokybot-settings",
  "bokybot-subscriptions-and-usage",
  "bokybot-tasks",
  "bokybot-updates-and-architecture",
  "bokybot-vault",
  "bokybot-wiki-guide",
] as const;

const FIELDS = ["title", "summary", "updated", "sources"] as const;

function frontmatter(text: string): Record<string, unknown> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match?.[1]) throw new Error("no frontmatter");
  const out: Record<string, unknown> = {};
  for (const row of match[1].split("\n")) {
    const field = /^([a-z]+): (.*)$/.exec(row);
    if (!field?.[1]) throw new Error(`bad frontmatter row: ${row}`);
    out[field[1]] = JSON.parse(field[2] ?? "");
  }
  return out;
}

describe("OB-51: the shipped BokyBot wiki pages", () => {
  test("every expected page exists, and no other markdown file is shipped", async () => {
    const names = (await readdir(PLATFORM_DIR))
      .filter((n) => n.endsWith(".md"))
      .sort();
    expect(names.map((n) => n.slice(0, -3))).toEqual([...EXPECTED]);
    expect(
      loadPlatformPages()
        .map((p) => p.slug)
        .sort(),
    ).toEqual([...EXPECTED]);
    for (const page of loadPlatformPages()) expect(page.platform).toBe(true);
  });

  test("each page has the guide's frontmatter, a matching # Title and a bokybot- slug", async () => {
    for (const slug of EXPECTED) {
      const text = await readFile(new URL(`${slug}.md`, PLATFORM_DIR), "utf8");
      const meta = frontmatter(text);
      expect(Object.keys(meta).sort()).toEqual([...FIELDS].sort());
      const title = meta.title;
      const summary = meta.summary;
      const updated = meta.updated;
      expect(typeof title).toBe("string");
      expect(typeof summary).toBe("string");
      expect(typeof updated).toBe("string");
      expect((title as string).length).toBeGreaterThan(0);
      expect((title as string).length).toBeLessThanOrEqual(WIKI_LIMITS.title);
      expect((summary as string).length).toBeLessThanOrEqual(
        WIKI_LIMITS.summary,
      );
      expect(updated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Array.isArray(meta.sources)).toBe(true);
      // The file's own name is a valid reserved slug, so the store loads it.
      expect(slug.startsWith(PLATFORM_PREFIX)).toBe(true);
      expect(isSlug(slug)).toBe(true);
      const body = text.slice(text.indexOf("\n---\n", 4) + 5);
      expect(body).toMatch(/^# .+/);
      expect(body.split("\n")[0]).toBe(`# ${title}`);
      expect(body.length).toBeLessThan(WIKI_LIMITS.page);
    }
  });

  test("the standard guide ships as a platform page, with the default schema's own text", async () => {
    // Sol's review of #455: a user who customized SCHEMA.md keeps their copy, so the
    // standard guide has to be reachable somewhere the Hub controls.
    const guide = loadPlatformPages().find(
      (p) => p.slug === "bokybot-wiki-guide",
    );
    expect(guide?.title).toBe("Wiki guide");
    expect(guide?.platform).toBe(true);
    expect(guide?.body).toBe(DEFAULT_SCHEMA);
  });

  test("the pages link to each other inside the wiki and never leave it", async () => {
    const slugs: ReadonlySet<string> = new Set(EXPECTED);
    for (const slug of EXPECTED) {
      const text = await readFile(new URL(`${slug}.md`, PLATFORM_DIR), "utf8");
      // Fenced code and inline code may show the link syntax itself; only real links count.
      const links = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
      for (const link of links.matchAll(/\[\[([a-z0-9-]+)\]\]/g)) {
        const target = link[1];
        if (!target) continue;
        expect(slugs.has(target)).toBe(true);
      }
    }
  });
});
