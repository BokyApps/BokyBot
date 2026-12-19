/**
 * OB-54: a wiki folder is a frontmatter label, not a directory. These tests pin the behaviour
 * a move must keep: slugs never change, an all-or-none rename validates before it writes, the
 * Hub's BokyBot pages are the only ones in `BokyBot`, and links survive because they are
 * names, not paths.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type Bot,
  type MemoryRevision,
  type UserId,
  WikiFolder,
} from "@bokybot/protocol";
import type { HubToolContext } from "../../tools/types.ts";
import { createWikiStore, DEFAULT_SCHEMA, wikiRevision } from "./store.ts";
import { wikiTools } from "./tools.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(
  options: {
    platformDir?: URL;
    writePage?: (file: string, text: string) => Promise<void>;
  } = {},
) {
  const dataDir = await mkdtemp(join(tmpdir(), "ob54-"));
  dirs.push(dataDir);
  const store = createWikiStore({
    dataDir,
    now: () => Date.parse("2026-11-13T10:00:00Z"),
    ...(options.platformDir ? { platformDir: options.platformDir } : {}),
    ...(options.writePage ? { writePage: options.writePage } : {}),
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

const home = (dataDir: string) => join(dataDir, "wiki", "usr_a");

async function pageFile(dataDir: string, slug: string) {
  return readFile(join(home(dataDir), "pages", `${slug}.md`), "utf8");
}

async function write(
  w: Awaited<ReturnType<typeof setup>>,
  slug: string,
  folder?: string,
  body = `# ${slug}`,
) {
  return w.store.write(
    "usr_a",
    {
      slug,
      title: slug,
      summary: "",
      body,
      ...(folder === undefined ? {} : { folder }),
    },
    "Boss",
  );
}

describe("OB-54: a page's folder is a frontmatter label", () => {
  test("a write without folder keeps it, a folder moves it, and an empty folder clears it", async () => {
    const w = await setup();
    await write(w, "alpha", "Projects/Alpha");
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "alpha")?.folder,
    ).toBe("Projects/Alpha");
    // A save that doesn't name a folder leaves the page where it is: an older client must
    // not move a page it never knew about.
    await write(w, "alpha");
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "alpha")?.folder,
    ).toBe("Projects/Alpha");
    expect(await pageFile(w.dataDir, "alpha")).toContain(
      'folder: "Projects/Alpha"',
    );
    await write(w, "alpha", "Places");
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "alpha")?.folder,
    ).toBe("Places");
    const logText = await readFile(join(home(w.dataDir), "log.md"), "utf8");
    expect(logText).toContain("move | alpha (alpha)");
    await write(w, "alpha", "");
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "alpha")?.folder,
    ).toBeUndefined();
    expect(await pageFile(w.dataDir, "alpha")).not.toContain("folder:");
  });

  test("a new page with no folder is at the top level and has no folder line", async () => {
    const w = await setup();
    await write(w, "fresh");
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "fresh")?.folder,
    ).toBeUndefined();
    expect(await pageFile(w.dataDir, "fresh")).not.toContain("folder:");
  });

  test("a folder with a colon, a hash, quotes, an apostrophe and accents round-trips exactly", async () => {
    const w = await setup();
    const folders = [
      "People/Café's notes",
      'Projects/Home server: #1 "the rack"',
      "Reference/it's 'quoted'",
    ];
    for (const [i, folder] of folders.entries()) {
      expect(WikiFolder.safeParse(folder).success).toBe(true);
      const slug = `odd-${i}`;
      await write(w, slug, folder);
      const page = await w.store.read("usr_a", slug);
      expect(page.kind).toBe("page");
      if (page.kind !== "page") throw new Error("expected a page");
      expect(page.page.folder).toBe(folder);
      expect(await pageFile(w.dataDir, slug)).toContain(
        `folder: ${JSON.stringify(folder)}`,
      );
    }
  });

  test("an invalid folder in the frontmatter reads as the top level and never throws", async () => {
    const w = await setup();
    await w.store.list("usr_a");
    await mkdir(join(home(w.dataDir), "pages"), { recursive: true });
    await Bun.write(
      join(home(w.dataDir), "pages", "hand-made.md"),
      '---\ntitle: "Hand made"\nsummary: ""\nfolder: "../etc/passwd"\nupdated: "2026-11-13"\nsources: []\n---\n# Hand made\n',
    );
    const page = await w.store.read("usr_a", "hand-made");
    expect(page.kind).toBe("page");
    if (page.kind !== "page") throw new Error("expected a page");
    expect(page.page.folder).toBeUndefined();
    // It is still indexed at the top level rather than dropped or crashing the list.
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "hand-made")?.folder,
    ).toBeUndefined();
  });

  test("BokyBot is refused case-insensitively, while a user page may use it deeper", async () => {
    const w = await setup();
    for (const folder of ["BokyBot", "bokybot", "BOKYBOT/Sub"]) {
      await expect(
        w.store.write(
          "usr_a",
          { slug: "nope", title: "No", summary: "", body: "# No", folder },
          "Boss",
        ),
      ).rejects.toMatchObject({ code: "reserved" });
    }
    // The reserved check is the first folder name, as the protocol says; a nested name is
    // an ordinary word.
    await write(w, "allowed", "Projects/BokyBot");
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "allowed")?.folder,
    ).toBe("Projects/BokyBot");
  });

  test("an untouched previous default schema upgrades to the folder guide", async () => {
    const w = await setup();
    await w.store.list("usr_a");
    const previous = `# Wiki guide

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
`;
    if (!previous) throw new Error("expected the previous default");
    // OB-54 appended the guide that shipped before folders; a wiki nobody customized gets
    // the new one, and a customized one is still left alone (OB-51).
    expect(previous).not.toBe(DEFAULT_SCHEMA);
    expect(previous).not.toContain("## Folders");
    await Bun.write(join(home(w.dataDir), "SCHEMA.md"), previous);
    const schema = await w.store.read("usr_a", "schema");
    expect(schema.kind).toBe("schema");
    if (schema.kind !== "schema") throw new Error("expected the schema");
    expect(schema.text).toBe(DEFAULT_SCHEMA);
  });

  test("a user page hand-edited into the BokyBot folder reads as top level", async () => {
    const w = await setup();
    await w.store.list("usr_a");
    await Bun.write(
      join(home(w.dataDir), "pages", "pretender.md"),
      '---\ntitle: "Pretender"\nsummary: ""\nfolder: "bokybot"\nupdated: "2026-11-13"\nsources: []\n---\n# Pretender\n',
    );
    const page = await w.store.read("usr_a", "pretender");
    expect(page.kind).toBe("page");
    if (page.kind !== "page") throw new Error("expected a page");
    expect(page.page.folder).toBeUndefined();
    const index = await w.store.read("usr_a", "index");
    expect(index.kind).toBe("index");
    if (index.kind !== "index") throw new Error("expected the index");
    expect(index.text).not.toContain("## bokybot");
  });
});

describe("OB-54: the Hub's BokyBot pages live in the BokyBot folder", () => {
  test("a platform page is in BokyBot whatever its frontmatter says", async () => {
    const platformDir = await mkdtemp(join(tmpdir(), "ob54-platform-"));
    dirs.push(platformDir);
    await Bun.write(
      join(platformDir, "bokybot-probe.md"),
      '---\ntitle: "Probe"\nsummary: "a shipped page"\nfolder: "Projects"\nupdated: "2026-11-13"\nsources: []\n---\n# Probe\n',
    );
    const w = await setup({
      platformDir: pathToFileURL(`${platformDir}/`),
    });
    const listed = (await w.store.list("usr_a")).find(
      (p) => p.slug === "bokybot-probe",
    );
    expect(listed?.folder).toBe("BokyBot");
    const read = await w.store.read("usr_a", "bokybot-probe");
    expect(read.kind).toBe("page");
    if (read.kind !== "page") throw new Error("expected a page");
    expect(read.page.folder).toBe("BokyBot");
    const index = await w.store.read("usr_a", "index");
    if (index.kind !== "index") throw new Error("expected the index");
    expect(index.text).toContain("## BokyBot (read-only)");
    // The platform page's own frontmatter label did not create a user folder.
    expect(index.text).not.toContain("## Projects");
  });

  test("the shipped pages are listed and read with the BokyBot folder", async () => {
    const w = await setup();
    const page = await w.store.read("usr_a", "bokybot-overview");
    expect(page.kind).toBe("page");
    if (page.kind !== "page") throw new Error("expected a page");
    expect(page.page.folder).toBe("BokyBot");
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "bokybot-overview")
        ?.folder,
    ).toBe("BokyBot");
  });
});

describe("OB-54: renaming a folder", () => {
  test("renames nested folders, keeps slugs and content, and logs one move", async () => {
    const w = await setup();
    await write(w, "work", "Projects", "# Work\n\nstill here");
    await write(w, "server", "Projects/Home server");
    await write(w, "rack", "Projects/Home server/Rack");
    await write(w, "other", "Places");
    await write(w, "top");
    // A hand-added frontmatter key survives the move: a rename must not rewrite the page.
    await w.store.list("usr_a");
    const custom = (await pageFile(w.dataDir, "work")).replace(
      "\n---\n",
      '\ncustom: "kept"\n---\n',
    );
    await Bun.write(join(home(w.dataDir), "pages", "work.md"), custom);
    const moved = await w.store.renameFolder(
      "usr_a",
      "Projects",
      "Work",
      "Boss",
    );
    expect(moved).toBe(3);
    const pages = await w.store.list("usr_a");
    expect(pages.find((p) => p.slug === "work")?.folder).toBe("Work");
    expect(pages.find((p) => p.slug === "server")?.folder).toBe(
      "Work/Home server",
    );
    expect(pages.find((p) => p.slug === "rack")?.folder).toBe(
      "Work/Home server/Rack",
    );
    expect(pages.find((p) => p.slug === "other")?.folder).toBe("Places");
    expect(pages.find((p) => p.slug === "top")?.folder).toBeUndefined();
    const work = await pageFile(w.dataDir, "work");
    expect(work).toContain('folder: "Work"');
    expect(work).toContain('custom: "kept"');
    expect(work).toContain("still here");
    const log = await readFile(join(home(w.dataDir), "log.md"), "utf8");
    expect(log.match(/move \|/g)).toHaveLength(1);
  });

  test("moves a nested folder up to the top level without leaving an empty name", async () => {
    const w = await setup();
    await write(w, "server", "Projects/Home server");
    await write(w, "rack", "Projects/Home server/Rack");
    expect(await w.store.renameFolder("usr_a", "Projects", "")).toBe(2);
    const pages = await w.store.list("usr_a");
    expect(pages.find((p) => p.slug === "server")?.folder).toBe("Home server");
    expect(pages.find((p) => p.slug === "rack")?.folder).toBe(
      "Home server/Rack",
    );
  });

  test("refuses a result too deep and changes nothing at all", async () => {
    const w = await setup();
    await write(w, "one", "A");
    await write(w, "three", "A/B/C");
    const before = await w.store.list("usr_a");
    const oneBefore = await pageFile(w.dataDir, "one");
    const logBefore = await readFile(join(home(w.dataDir), "log.md"), "utf8");
    await expect(
      w.store.renameFolder("usr_a", "A", "X/Y/Z"),
    ).rejects.toMatchObject({ code: "bad_name" });
    expect(await w.store.list("usr_a")).toEqual(before);
    expect(await pageFile(w.dataDir, "one")).toBe(oneBefore);
    expect(await readFile(join(home(w.dataDir), "log.md"), "utf8")).toBe(
      logBefore,
    );
  });

  test("refuses BokyBot on either side", async () => {
    const w = await setup();
    await write(w, "work", "Projects");
    for (const [from, to] of [
      ["BokyBot", "Elsewhere"],
      ["BokyBot/Sub", "Elsewhere"],
      ["Projects", "BokyBot"],
      ["Projects", "bokybot/Sub"],
    ] as const) {
      await expect(
        w.store.renameFolder("usr_a", from, to),
      ).rejects.toMatchObject({ code: "reserved" });
    }
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "work")?.folder,
    ).toBe("Projects");
  });

  test("an unchanged rename moves nothing and writes no log line", async () => {
    const w = await setup();
    await write(w, "work", "Projects");
    const before = await readFile(join(home(w.dataDir), "log.md"), "utf8");
    expect(await w.store.renameFolder("usr_a", "Projects", "Projects")).toBe(0);
    expect(await readFile(join(home(w.dataDir), "log.md"), "utf8")).toBe(
      before,
    );
    await expect(
      w.store.renameFolder("usr_a", "", "Elsewhere"),
    ).rejects.toMatchObject({ code: "bad_name" });
  });
});

describe("OB-54 (Sol, #465): a rename that fails part-way is undone", () => {
  test("pages already refiled are put back and the index still matches them", async () => {
    let writes = 0;
    let failing = false;
    const w = await setup({
      writePage: async (file, text) => {
        if (failing && ++writes === 2) throw new Error("disk full");
        await Bun.write(file, text);
      },
    });
    await write(w, "one", "Projects");
    await write(w, "two", "Projects/Sub");
    await write(w, "three", "Projects/Sub/Deeper");
    const before = await Promise.all(
      ["one", "two", "three"].map((s) => pageFile(w.dataDir, s)),
    );
    failing = true;
    await expect(
      w.store.renameFolder("usr_a", "Projects", "Work", "Boss"),
    ).rejects.toThrow("disk full");
    const after = await Promise.all(
      ["one", "two", "three"].map((s) => pageFile(w.dataDir, s)),
    );
    expect(after).toEqual(before);
    const pages = await w.store.list("usr_a");
    expect(
      pages
        .filter((p) => !p.platform)
        .map((p) => p.folder)
        .sort(),
    ).toEqual(["Projects", "Projects/Sub", "Projects/Sub/Deeper"]);
    const index = await w.store.read("usr_a", "index");
    if (index.kind !== "index") throw new Error("expected the index");
    expect(index.text).toContain("## Projects");
    expect(index.text).not.toContain("## Work");
    const log = await readFile(join(home(w.dataDir), "log.md"), "utf8");
    expect(log).not.toContain("move |");
  });
});

describe("OB-54: deleting a page", () => {
  test("a stale base is a conflict and the page stays", async () => {
    const w = await setup();
    const first = await write(w, "car", "Projects", "# Car\n\nBlue.");
    const old = wikiRevision(first.page);
    await write(w, "car", "Projects", "# Car\n\nRed now.");
    await expect(
      w.store.delete("usr_a", "car", old, "Boss"),
    ).rejects.toMatchObject({ code: "conflict" });
    const page = await w.store.read("usr_a", "car");
    expect(page.kind).toBe("page");
    if (page.kind !== "page") throw new Error("expected a page");
    expect(page.page.body).toContain("Red now.");
  });

  test("a page with the revision it was read at is deleted, indexed and logged", async () => {
    const w = await setup();
    const written = await write(w, "car");
    expect(
      await w.store.delete("usr_a", "car", wikiRevision(written.page), "Boss"),
    ).toEqual({ slug: "car" });
    await expect(w.store.read("usr_a", "car")).rejects.toMatchObject({
      code: "not_found",
    });
    const index = await w.store.read("usr_a", "index");
    if (index.kind !== "index") throw new Error("expected the index");
    expect(index.text).not.toContain("[[car]]");
    const log = await readFile(join(home(w.dataDir), "log.md"), "utf8");
    expect(log).toContain("delete | car (car)");
  });

  test("a platform page, and the Hub's own index, log and schema, cannot be deleted", async () => {
    const w = await setup();
    const base = `sha256:${"0".repeat(64)}` as MemoryRevision;
    for (const slug of [
      "bokybot-overview",
      "bokybot-does-not-exist",
      "index",
      "log",
      "schema",
    ]) {
      await expect(
        w.store.delete("usr_a", slug, base, "Boss"),
      ).rejects.toMatchObject({ code: "reserved" });
    }
  });
});

describe("OB-54: the index, links and tools", () => {
  test("the index groups by folder: top level first, folders sorted, BokyBot last", async () => {
    const w = await setup();
    await write(w, "root-page");
    await write(w, "person", "People");
    await write(w, "project", "Projects");
    await write(w, "nested", "Projects/Home server");
    const index = await w.store.read("usr_a", "index");
    if (index.kind !== "index") throw new Error("expected the index");
    const text = index.text;
    expect(text).toContain("- [[root-page]] root-page");
    expect(text.indexOf("[[root-page]]")).toBeLessThan(
      text.indexOf("## People"),
    );
    expect(text.indexOf("## People")).toBeLessThan(text.indexOf("## Projects"));
    expect(text.indexOf("## Projects/Home server")).toBeLessThan(
      text.indexOf("## BokyBot (read-only)"),
    );
    expect(text.indexOf("## BokyBot (read-only)")).toBeGreaterThan(
      text.indexOf("[[nested]]"),
    );
    expect(text).toContain("- [[project]] project");
    expect(text).toContain("- [[bokybot-overview]] BokyBot overview");
  });

  test("links are parsed, deduped, first-seen, and only valid slugs survive", async () => {
    const w = await setup();
    await write(
      w,
      "linked",
      undefined,
      "# Linked\n\nSee [[alpha]], [[alpha|the alpha page]], [[beta|B]], [[Not A Slug]], [[raw/notes]] and [[gamma]].",
    );
    const page = await w.store.read("usr_a", "linked");
    if (page.kind !== "page") throw new Error("expected a page");
    expect(page.page.links).toEqual(["alpha", "beta", "gamma"]);
    // A page from the list carries the same links, for the UI's backlinks.
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "linked")?.links,
    ).toEqual(["alpha", "beta", "gamma"]);
  });

  test("at most 100 links are kept", async () => {
    const w = await setup();
    const links = Array.from(
      { length: 120 },
      (_, i) => `[[page-${i}|label ${i}]]`,
    ).join(" ");
    const written = await write(w, "many", undefined, `# Many\n\n${links}`);
    expect(written.page.links).toHaveLength(100);
    expect(written.page.links[0]).toBe("page-0");
    expect(written.page.links[99]).toBe("page-99");
  });

  test("wiki_write files a page, keeps it when folder is omitted, and clears it with an empty string", async () => {
    const w = await setup();
    const made = await w.write.run(
      {
        title: "Home server",
        summary: "the rack",
        content: "# Home server\n\nIn the garage.",
        folder: "Projects/Home server",
      },
      ctx(),
    );
    expect(made.status).toBe("ok");
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "home-server")
        ?.folder,
    ).toBe("Projects/Home server");
    const kept = await w.write.run(
      {
        page: "home-server",
        title: "Home server",
        summary: "the rack",
        content: "# Home server\n\nStill here.",
      },
      ctx(),
    );
    expect(kept.status).toBe("ok");
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "home-server")
        ?.folder,
    ).toBe("Projects/Home server");
    const read = await w.read.run({ page: "home-server" }, ctx());
    expect(read.output).toContain("folder: Projects/Home server");
    const search = await w.search.run({ query: "server" }, ctx());
    expect(search.output).toContain("Projects/Home server");
    const projectsIndex = await w.read.run(
      { page: "index", folder: "Projects" },
      ctx(),
    );
    expect(projectsIndex.output).toContain("[[home-server]]");
    expect(projectsIndex.output).not.toContain("[[bokybot-overview]]");
    const fullIndex = await w.read.run({ page: "index", mode: "full" }, ctx());
    expect(fullIndex.output).toContain(
      "- [[home-server]] Home server — the rack",
    );
    await w.write.run(
      {
        page: "home-server",
        title: "Home server",
        summary: "the rack",
        content: "# Home server\n\nTop now.",
        folder: "",
      },
      ctx(),
    );
    expect(
      (await w.store.list("usr_a")).find((p) => p.slug === "home-server")
        ?.folder,
    ).toBeUndefined();
    expect((await w.read.run({ page: "home-server" }, ctx())).output).toContain(
      "top level",
    );
  });

  test("a bad folder is a tool error that names the field and never echoes the value", async () => {
    const w = await setup();
    for (const folder of ["../etc/passwd", "a/b/c/d/e", " Projects"]) {
      const out = await w.write.run(
        {
          title: "Nope",
          summary: "",
          content: "# Nope",
          folder,
        },
        ctx(),
      );
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("bad_name");
      expect(out.error?.message).toContain("folder");
      expect(out.error?.message).not.toContain(folder);
    }
    const reserved = await w.write.run(
      {
        title: "Nope",
        summary: "",
        content: "# Nope",
        folder: "bokybot",
      },
      ctx(),
    );
    expect(reserved.status).toBe("error");
    expect(reserved.error?.code).toBe("reserved");
  });
});
