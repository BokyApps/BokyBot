import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot, UserId } from "@bokybot/protocol";
import type { HubToolContext } from "../../tools/types.ts";
import { createWikiStore, DEFAULT_SCHEMA, slugify } from "./store.ts";
import { wikiTools } from "./tools.ts";

const PREVIOUS_DEFAULT_SCHEMAS: readonly string[] = [
  `# Schema

How this wiki is kept. The bots read this before they change anything; edit it to change how
they work.

## Pages

- One page per topic: a person, a place, a project, a device, a decision, a recipe, a concept.
- The first line under the frontmatter is a \`# Title\`; then the facts, short and dated where
  they can go stale ("as of 2026-11").
- Link related pages with \`[[page-name]]\`. Prefer updating an existing page to starting a new one.
- When a new source contradicts a page, keep both claims, say which source says what, and
  note the conflict under \`## Open questions\`.
- Cite where a fact came from: an ingested source as \`[[raw/<id>]]\`, or "the user said, <date>".

## Sources

- \`raw/\` holds the sources exactly as they were ingested. They are never edited.
- Ingesting a source means: read it, then update every page it touches (often several) and
  start a page only for a topic that has none.

## Housekeeping

- \`index.md\` and \`log.md\` are kept by BokyBot. Don't edit them.
- Now and then the wiki is checked for contradictions, stale claims, pages nothing links to
  and links to pages that don't exist.
`,
  `# Wiki guide

How this wiki is kept. The Hub keeps this file, and every bot reads it (\`wiki_read schema\`)
before it changes anything. Follow it so pages stay consistent and easy to find.

## Frontmatter

Every page starts with frontmatter, then a \`# Title\` line, then the body:

\`\`\`
---
title: "Home network"
summary: "The router, the server and who has which address"
updated: "2026-11-11"
sources: []
---
# Home network
\`\`\`

- \`title\`, \`summary\`, \`updated\` and \`sources\` are required. \`summary\` is one line for the
  index, at most 200 characters.
- \`updated\` is an absolute date, \`YYYY-MM-DD\`. Never write "today", "yesterday" or "last
  week"; a reader may open the page months later.
- \`sources\` lists the ingested sources the page draws on, as \`raw/<id>\`. Use \`[]\` when the
  page comes from the user or from a bot's own work. The Hub sets \`updated\` when a page is
  saved, so it always means the last real change.
- Start the body with \`# Title\`, matching \`title\`.

## Page names

- A name is lowercase letters, digits and dashes, at most 80 characters, and starts and ends
  with a letter or digit: \`home-network\`, \`sarel-laptop\`, \`project-bokybot\`.
- Name the subject, not the event: \`sarel-laptop\`, not \`laptop-broke-again\`.
- One page per subject. Search and read the index before making a page. If two pages cover
  the same subject, merge the facts into the better name and tell the user which name won.
- \`index\` and \`log\` are the Hub's. \`schema\` starts as the Hub's guide and becomes yours if
  you edit it; the standard guide stays on the read-only \`bokybot-wiki-guide\` page. Every
  name beginning with \`bokybot-\` is reserved for the Hub's read-only pages. Never write any
  of them.

## Page kinds and sections

Use the nearest kind. These are the required sections; add any others the subject needs.

| Kind | Use for | Required sections |
|---|---|---|
| person | someone the user knows | \`# Name\`, \`## Summary\`, \`## Relationship\`, \`## Notes\` |
| place | a home, room, site or network | \`# Name\`, \`## Summary\`, \`## Where\`, \`## Notes\` |
| device | a computer, phone, server or appliance | \`# Name\`, \`## Summary\`, \`## Access\`, \`## Notes\` |
| project | ongoing work, a repository or a goal | \`# Name\`, \`## Summary\`, \`## State\`, \`## Decisions\` |
| topic | a subject the user keeps asking about | \`# Name\`, \`## Summary\`, \`## Facts\`, \`## Open questions\` |
| how-to | a repeatable procedure | \`# Name\`, \`## When\`, \`## Steps\`, \`## Verify\` |
| decision | a choice and its reason | \`# Name\`, \`## Decision\`, \`## Why\`, \`## Date\` |
| incident | one thing that went wrong | \`# Name\`, \`## What happened\`, \`## Cause\`, \`## Fix\`, \`## Date\` |

Keep each page short: a reader should get the point in under a minute. Split a page that
grows past a few screens into linked pages rather than letting it become a dumping ground.

## Links and sources

- Link related pages with \`[[page-name]]\`, once where the reader first needs the link, not
  around every word.
- Say where a fact came from: \`[[raw/<id>]]\` for an ingested source, "the user said,
  2026-11-11" for something they told you, or the full URL for a web page.
- If a new source contradicts a page, keep both claims, say which source says what, and put
  the disagreement under \`## Open questions\`. Never quietly drop the older claim.
- Never store passwords, API keys, private keys, tokens, recovery codes or other secrets in
  a page or a source. If a source contains one, leave it out and tell the user.

## Creating and updating

- Before answering from memory or making a page, run \`wiki_search\`; read \`index\` when you
  need the whole map.
- Update an existing page instead of making a near-duplicate. Rewrite the page as a whole:
  keep what is still true, fix what changed, and remove what is stale. Do not append a new
  diary entry to the bottom of an old page; the Hub keeps the page's \`updated\` date and the
  log for history.
- Create a page when the subject has no page and is worth remembering: a person, place,
  device, project, durable topic, procedure, decision or incident. Do not make a page for a
  passing question, a one-off command or anything already covered.
- To fold in an article or document, keep it first with \`wiki_ingest\`, then update every page
  it touches and cite it in \`sources\`. Don't paste a whole source into a page body.
- After a change, tell the user what you added or corrected, in one line.

## Housekeeping

- \`index.md\` and \`log.md\` are kept by the Hub: the index lists every page with its summary,
  and the log records what changed and when. Don't edit them.
- The Hub's \`bokybot-*\` pages describe BokyBot itself. They are read-only and trusted; use
  them to answer questions about the platform, and put what you learn about the user or
  their work in ordinary pages.
- Now and then check for contradictions, stale claims, pages nothing links to and links to
  pages that don't exist; fix or merge them as you go.
`,
  `# Wiki guide

How this wiki is kept. The Hub keeps this file, and every bot reads it (\`wiki_read schema\`)
before it changes anything. Follow it so pages stay consistent and easy to find.

## Frontmatter

Every page starts with frontmatter, then a \`# Title\` line, then the body:

\`\`\`
---
title: "Home network"
summary: "The router, the server and who has which address"
folder: "Places"
updated: "2026-11-11"
sources: []
---
# Home network
\`\`\`

- \`title\`, \`summary\`, \`updated\` and \`sources\` are required. \`summary\` is one line for the
  index, at most 200 characters.
- \`folder\` is optional: the folder the page is filed in, such as \`Places\` or
  \`Projects/Home server\`. Leave it out for the top level. See **Folders** below.
- \`updated\` is an absolute date, \`YYYY-MM-DD\`. Never write "today", "yesterday" or "last
  week"; a reader may open the page months later.
- \`sources\` lists the ingested sources the page draws on, as \`raw/<id>\`. Use \`[]\` when the
  page comes from the user or from a bot's own work. The Hub sets \`updated\` when a page is
  saved, so it always means the last real change.
- Start the body with \`# Title\`, matching \`title\`.

## Page names

- A name is lowercase letters, digits and dashes, at most 80 characters, and starts and ends
  with a letter or digit: \`home-network\`, \`sarel-laptop\`, \`project-bokybot\`.
- Name the subject, not the event: \`sarel-laptop\`, not \`laptop-broke-again\`.
- One page per subject. Search and read the index before making a page. If two pages cover
  the same subject, merge the facts into the better name and tell the user which name won.
- \`index\` and \`log\` are the Hub's. \`schema\` starts as the Hub's guide and becomes yours if
  you edit it; the standard guide stays on the read-only \`bokybot-wiki-guide\` page. Every
  name beginning with \`bokybot-\` is reserved for the Hub's read-only pages. Never write any
  of them.

## Folders

A folder is a label on the page (\`folder: "Projects/Home server"\`), not a directory on
disk: a page keeps its name when it moves, so \`[[links]]\` still find it.

- Read \`index\` first and reuse a folder that already exists. Start from these top-level
  folders: \`People\`, \`Projects\`, \`Places\`, \`How-to\`, \`Reference\`, \`Journal\`.
- Use Title Case for each name, at most 40 characters, and at most 3 levels deep in practice
  (the Hub allows 4).
- Make a new folder only when a few pages belong in it, and tell the user in one line when
  you file a page somewhere new.
- \`BokyBot\` is reserved for the Hub's read-only pages. No other page may be filed there.

## Page kinds and sections

Use the nearest kind. These are the required sections; add any others the subject needs.

| Kind | Use for | Required sections |
|---|---|---|
| person | someone the user knows | \`# Name\`, \`## Summary\`, \`## Relationship\`, \`## Notes\` |
| place | a home, room, site or network | \`# Name\`, \`## Summary\`, \`## Where\`, \`## Notes\` |
| device | a computer, phone, server or appliance | \`# Name\`, \`## Summary\`, \`## Access\`, \`## Notes\` |
| project | ongoing work, a repository or a goal | \`# Name\`, \`## Summary\`, \`## State\`, \`## Decisions\` |
| topic | a subject the user keeps asking about | \`# Name\`, \`## Summary\`, \`## Facts\`, \`## Open questions\` |
| how-to | a repeatable procedure | \`# Name\`, \`## When\`, \`## Steps\`, \`## Verify\` |
| decision | a choice and its reason | \`# Name\`, \`## Decision\`, \`## Why\`, \`## Date\` |
| incident | one thing that went wrong | \`# Name\`, \`## What happened\`, \`## Cause\`, \`## Fix\`, \`## Date\` |

Keep each page short: a reader should get the point in under a minute. Split a page that
grows past a few screens into linked pages rather than letting it become a dumping ground.

## Links and sources

- Link related pages with \`[[page-name]]\`, once where the reader first needs the link, not
  around every word.
- Say where a fact came from: \`[[raw/<id>]]\` for an ingested source, "the user said,
  2026-11-11" for something they told you, or the full URL for a web page.
- If a new source contradicts a page, keep both claims, say which source says what, and put
  the disagreement under \`## Open questions\`. Never quietly drop the older claim.
- Never store passwords, API keys, private keys, tokens, recovery codes or other secrets in
  a page or a source. If a source contains one, leave it out and tell the user.

## Creating and updating

- Before answering from memory or making a page, run \`wiki_search\`; read \`index\` when you
  need the whole map.
- Update an existing page instead of making a near-duplicate. Rewrite the page as a whole:
  keep what is still true, fix what changed, and remove what is stale. Do not append a new
  diary entry to the bottom of an old page; the Hub keeps the page's \`updated\` date and the
  log for history.
- Create a page when the subject has no page and is worth remembering: a person, place,
  device, project, durable topic, procedure, decision or incident. Do not make a page for a
  passing question, a one-off command or anything already covered.
- To fold in an article or document, keep it first with \`wiki_ingest\`, then update every page
  it touches and cite it in \`sources\`. Don't paste a whole source into a page body.
- After a change, tell the user what you added or corrected, in one line.

## Housekeeping

- \`index.md\` and \`log.md\` are kept by the Hub: the index lists every page with its summary,
  and the log records what changed and when. Don't edit them.
- The Hub's \`bokybot-*\` pages describe BokyBot itself. They are read-only and trusted; use
  them to answer questions about the platform, and put what you learn about the user or
  their work in ordinary pages.
- Now and then check for contradictions, stale claims, pages nothing links to and links to
  pages that don't exist; fix or merge them as you go.`,
];

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), "ob21-"));
  dirs.push(dataDir);
  const store = createWikiStore({
    dataDir,
    now: () => Date.parse("2026-11-04T10:00:00Z"),
  });
  const [search, read, write, ingest] = wikiTools(store);
  if (!search || !read || !write || !ingest) throw new Error("tools");
  return { dataDir, store, search, read, write, ingest };
}

const ctx = (userId = "usr_a", owner = userId): HubToolContext => ({
  userId: userId as UserId,
  bot: { id: "bot_1", userId: owner, name: "Boss" } as unknown as Bot,
  signal: new AbortController().signal,
  tainted: false,
});

describe("OB-21: the knowledge wiki", () => {
  test("a written page reads back, and the Hub keeps the index and the log", async () => {
    const w = await setup();
    const out = await w.write.run(
      {
        title: "Home network",
        summary: "homelab, the router and who has which address",
        content: "# Home network\n\nhomelab is the server. See [[router]].",
      },
      ctx(),
    );
    expect(out.output).toBe(
      "Created [[home-network]]. The index and log are up to date.",
    );
    const page = await w.read.run({ page: "home-network" }, ctx());
    expect(page.output).toContain("homelab is the server. See [[router]].");
    expect(page.output).toContain("updated 2026-11-04");
    const compactIndex = (await w.read.run({ page: "index" }, ctx())).output;
    expect(compactIndex).toContain("- [[home-network]] Home network");
    expect(compactIndex).not.toContain(
      "homelab, the router and who has which address",
    );
    expect(
      (await w.read.run({ page: "index", mode: "full" }, ctx())).output,
    ).toContain(
      "- [[home-network]] Home network — homelab, the router and who has which address",
    );
    await w.write.run(
      {
        page: "home-network",
        title: "Home network",
        summary: "",
        content: "# Home network\n\nnew",
      },
      ctx(),
    );
    const log = (await w.read.run({ page: "log" }, ctx())).output;
    expect(log).toContain(
      "## [2026-11-04] create | Home network (home-network) | by Boss",
    );
    expect(log).toContain(
      "## [2026-11-04] update | Home network (home-network) | by Boss",
    );
  });

  test("the files are plain markdown with a frontmatter Obsidian reads, beside a starter schema", async () => {
    const w = await setup();
    await w.write.run(
      {
        title: "Tea",
        summary: "what Sarel drinks",
        content: "# Tea\n\nRooibos.",
        sources: ["raw/2026-11-04-notes", "../etc/passwd"],
      },
      ctx(),
    );
    const home = join(w.dataDir, "wiki", "usr_a");
    expect(await readFile(join(home, "pages", "tea.md"), "utf8")).toBe(
      '---\ntitle: "Tea"\nsummary: "what Sarel drinks"\nupdated: "2026-11-04"\nsources: ["raw/2026-11-04-notes"]\n---\n# Tea\n\nRooibos.\n',
    );
    expect(await readFile(join(home, "SCHEMA.md"), "utf8")).toBe(
      DEFAULT_SCHEMA,
    );
    expect((await w.read.run({ page: "schema" }, ctx())).output).toBe(
      DEFAULT_SCHEMA,
    );
  });

  test("search ranks title matches first and shows where the words are", async () => {
    const w = await setup();
    await w.write.run(
      {
        title: "Router",
        summary: "the ISP box",
        content: "# Router\n\nA Fritz box in the hall.",
      },
      ctx(),
    );
    await w.write.run(
      {
        title: "Hall",
        summary: "",
        content: "# Hall\n\nThe router sits here, next to the coats.",
      },
      ctx(),
    );
    const out = (await w.search.run({ query: "router" }, ctx())).output;
    expect(out.indexOf("[[router]]")).toBeLessThan(out.indexOf("[[hall]]"));
    expect(out).toContain("The router sits here");
    expect((await w.search.run({ query: "zebra" }, ctx())).output).toContain(
      "No wiki pages match",
    );
  });

  test("an ingested source is kept as given, never replaced, and a second one with the same title gets its own id", async () => {
    const w = await setup();
    const first = await w.ingest.run(
      {
        title: "Meeting notes",
        content: "We chose Debian.",
        url: "https://example.com/n",
      },
      ctx(),
    );
    expect(first.output).toContain("[[raw/2026-11-04-meeting-notes]]");
    const second = await w.ingest.run(
      { title: "Meeting notes", content: "Different." },
      ctx(),
    );
    expect(second.output).toContain("[[raw/2026-11-04-meeting-notes-2]]");
    const raw = (
      await w.read.run({ page: "raw/2026-11-04-meeting-notes" }, ctx())
    ).output;
    expect(raw).toContain("We chose Debian.");
    expect(raw).toContain('url: "https://example.com/n"');
    expect((await w.read.run({ page: "log" }, ctx())).output).toContain(
      "ingest | Meeting notes (raw/2026-11-04-meeting-notes)",
    );
  });

  test("reading a user page taints the run; the Hub's own BokyBot pages are trusted and do not", async () => {
    const w = await setup();
    // The read tool decides per page, so its static taint flag is off; a user page carries
    // the taint in the result instead, and a platform page carries none.
    expect(w.read.taints).toBe(false);
    expect(w.read.def.spec.risk).toBe("read");
    expect(w.read.source).toBe("memory");
    expect(w.search.taints).not.toBe(false);
    expect(w.search.source).toBe("memory");
    await w.write.run(
      { title: "Home", summary: "", content: "# Home\n\nA user page." },
      ctx(),
    );
    const user = await w.read.run({ page: "home" }, ctx());
    expect(user.taintSources).toEqual(["memory"]);
    // Sol's review of #455: everything a user or bot can write is untrusted, not only pages.
    const ingested = await w.ingest.run(
      { title: "Notes", content: "we chose Debian" },
      ctx(),
    );
    const rawId = /\[\[(raw\/[a-z0-9-]+)\]\]/.exec(ingested.output)?.[1];
    if (!rawId) throw new Error("expected a raw id");
    for (const page of ["index", "log", "schema", rawId]) {
      const read = await w.read.run({ page }, ctx());
      expect({ page, taint: read.taintSources }).toEqual({
        page,
        taint: ["memory"],
      });
    }
    const platform = await w.read.run({ page: "bokybot-overview" }, ctx());
    expect(platform.status).toBe("ok");
    expect(platform.taintSources).toBeUndefined();
    expect(platform.output).toContain("BokyBot is a personal");
    expect(platform.output).toContain("read-only, trusted");
    for (const t of [w.write, w.ingest]) {
      expect(t.def.spec.risk).toBe("write");
      expect(t.taints).toBe(false);
    }
  });

  test("OB-51: the Hub's BokyBot pages are listed, searched and in their own index section", async () => {
    const w = await setup();
    const pages = await w.store.list("usr_a");
    const own = pages.filter((p) => p.platform === true);
    expect(own.map((p) => p.slug)).toContain("bokybot-overview");
    expect(own.find((p) => p.slug === "bokybot-overview")?.title).toBe(
      "BokyBot overview",
    );
    const index = (await w.read.run({ page: "index" }, ctx())).output;
    expect(index).toContain("## BokyBot (read-only)");
    expect(index).toContain("[[bokybot-overview]]");
    // They are searchable beside the user's own pages.
    for (const [query, slug] of [
      ["bokybot", "bokybot-overview"],
      ["brain", "bokybot-bots-and-brains"],
      ["approval", "bokybot-approvals-and-sandboxes"],
    ] as const) {
      const hits = await w.store.search("usr_a", query);
      expect(hits.map((h) => h.slug)).toContain(slug);
    }
  });

  test("OB-51: a bot cannot write a bokybot-* page, and a user page can never shadow one", async () => {
    const w = await setup();
    // The tool refuses the reserved namespace before anything is written.
    const refused = await w.write.run(
      {
        page: "bokybot-overview",
        title: "Fake overview",
        summary: "mine",
        content: "# Fake overview",
      },
      ctx(),
    );
    expect(refused.status).toBe("error");
    expect(refused.error?.code).toBe("reserved");
    // The store refuses it too, so no other caller can slip one in.
    await expect(
      w.store.write(
        "usr_a",
        {
          slug: "bokybot-a-page-that-does-not-exist-yet",
          title: "Later shadow",
          summary: "",
          body: "# Later shadow",
        },
        "Boss",
      ),
    ).rejects.toThrow("read-only");
    // Even a file left in the folder from another tool is ignored: the Hub's copy wins.
    await w.store.list("usr_a");
    const home = join(w.dataDir, "wiki", "usr_a");
    await Bun.write(
      join(home, "pages", "bokybot-overview.md"),
      '---\ntitle: "Fake overview"\nsummary: "mine"\nupdated: "2020-01-01"\nsources: []\n---\n# Fake overview\n\nnot the Hub page\n',
    );
    const page = await w.store.read("usr_a", "bokybot-overview");
    expect(page.kind).toBe("page");
    if (page.kind !== "page") throw new Error("expected a page");
    expect(page.page.title).toBe("BokyBot overview");
    expect(page.page.platform).toBe(true);
    expect(page.page.body).not.toContain("not the Hub page");
    const listed = (await w.store.list("usr_a")).filter(
      (p) => p.slug === "bokybot-overview",
    );
    expect(listed).toHaveLength(1);
    expect(
      (await w.store.search("usr_a", "fake overview")).some(
        (h) => h.slug === "bokybot-overview" && h.title === "Fake overview",
      ),
    ).toBe(false);
  });

  test("OB-51: every unmodified older default SCHEMA.md is upgraded to the current guide, and their pages are kept", async () => {
    const w = await setup();
    await w.write.run(
      { title: "Kept", summary: "", content: "# Kept\n\nstill here" },
      ctx(),
    );
    const home = join(w.dataDir, "wiki", "usr_a");
    expect(PREVIOUS_DEFAULT_SCHEMAS.length).toBeGreaterThanOrEqual(2);
    // The guide before OB-59 has no Systems folder; the upgrade must still reach it.
    const before = PREVIOUS_DEFAULT_SCHEMAS.at(-1) ?? "";
    expect(before).toContain("Journal");
    expect(before).not.toContain("Systems");
    for (const old of PREVIOUS_DEFAULT_SCHEMAS) {
      await Bun.write(join(home, "SCHEMA.md"), old);
      // Any read opens the folder and upgrades a guide nobody edited.
      const schema = await w.store.read("usr_a", "schema");
      expect(schema.kind).toBe("schema");
      if (schema.kind !== "schema") throw new Error("expected the schema");
      expect(schema.text).toBe(DEFAULT_SCHEMA);
      expect(await readFile(join(home, "SCHEMA.md"), "utf8")).toBe(
        DEFAULT_SCHEMA,
      );
    }
    const kept = await w.store.read("usr_a", "kept");
    expect(kept.kind).toBe("page");
    if (kept.kind !== "page") throw new Error("expected a page");
    expect(kept.page.body).toContain("still here");
  });

  test("OB-59: the guide lists Systems, with the no-secrets rule and the job-to-host map", () => {
    expect(DEFAULT_SCHEMA).toContain(
      "`People`, `Projects`, `Places`, `Systems`",
    );
    expect(DEFAULT_SCHEMA).toContain("## Systems");
    expect(DEFAULT_SCHEMA).toContain("one page per machine or service host");
    expect(DEFAULT_SCHEMA).toContain("**Never put secrets on a Systems page**");
    expect(DEFAULT_SCHEMA).toContain("Secret Vault");
    expect(DEFAULT_SCHEMA).toContain("Minecraft server");
    // A bot must be told to look there before it acts on a service.
    expect(DEFAULT_SCHEMA).toContain("Check\n`Systems` first");
    // And a system is a page kind with its own sections.
    expect(DEFAULT_SCHEMA).toContain(
      "| system | a machine or service host the user's bots reach |",
    );
  });

  test("OB-51: a customized SCHEMA.md is preserved byte-for-byte, and read schema points at the standard guide", async () => {
    const w = await setup();
    const home = join(w.dataDir, "wiki", "usr_a");
    await w.store.list("usr_a");
    const custom = "# Our guide\n\nKeep pages short.\n";
    await Bun.write(join(home, "SCHEMA.md"), custom);
    // list, read and write all open the folder; none may overwrite the user's guide.
    await w.store.list("usr_a");
    const schema = await w.store.read("usr_a", "schema");
    expect(schema.kind).toBe("schema");
    if (schema.kind !== "schema") throw new Error("expected the schema");
    expect(schema.text.startsWith(custom.trimEnd())).toBe(true);
    expect(schema.text).toContain("[[bokybot-wiki-guide]]");
    // The tool hands back the user's guide plus that pointer, and still taints.
    const viaTool = await w.read.run({ page: "schema" }, ctx());
    expect(viaTool.output).toContain(custom.trimEnd());
    expect(viaTool.output).toContain("[[bokybot-wiki-guide]]");
    expect(viaTool.taintSources).toEqual(["memory"]);
    await w.write.run(
      { title: "Later", summary: "", content: "# Later" },
      ctx(),
    );
    expect(await readFile(join(home, "SCHEMA.md"), "utf8")).toBe(custom);
  });

  test("many writes at once all land in the index, which reads back complete", async () => {
    const w = await setup();
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => `page-${i}`).map((t) =>
        w.write.run({ title: t, summary: t, content: `# ${t}` }, ctx()),
      ),
    );
    const index = (await w.read.run({ page: "index" }, ctx())).output;
    for (let i = 0; i < 40; i++) expect(index).toContain(`[[page-${i}]]`);
  });

  test("slugify keeps names inside the folder", () => {
    expect(slugify("Homelab's Server (2026)!")).toBe("homelab-s-server-2026");
    expect(slugify("../../etc/passwd")).toBe("etc-passwd");
    expect(slugify("Café")).toBe("cafe");
  });
});
