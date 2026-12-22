import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErrorCode } from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import { knowledgeHandler } from "./knowledge.ts";
import type { RecallEntry, RecallProvider } from "./recall/types.ts";
import { createWikiStore, wikiRevision } from "./wiki/store.ts";

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  dirs = [];
});

const as = (userId: string) =>
  ({ identity: { userId } }) as unknown as ClientConnection;

/** A provider whose banks are plain arrays, recording which bank each call named. */
function fakeRecall(banks: Record<string, RecallEntry[]>) {
  const calls: string[] = [];
  const provider: RecallProvider = {
    name: "mnemosyne",
    retain: async () => {},
    recall: async () => [],
    manage: {
      list: async (bank) => {
        calls.push(`list ${bank}`);
        return banks[bank] ?? [];
      },
      update: async (bank, id, content) => {
        calls.push(`update ${bank} ${id}`);
        const m = banks[bank]?.find((e) => e.id === id);
        if (m) m.content = content;
      },
      forget: async (bank, id) => {
        calls.push(`forget ${bank} ${id}`);
        banks[bank] = (banks[bank] ?? []).filter((e) => e.id !== id);
      },
    },
  };
  return { provider, calls };
}

async function setup(
  recall: RecallProvider | null = null,
  bots: { id: string; name: string }[] = [],
) {
  const dataDir = await mkdtemp(join(tmpdir(), "boky-knowledge-"));
  dirs.push(dataDir);
  const wiki = createWikiStore({ dataDir });
  const handler = knowledgeHandler({ wiki, recall, bots: () => bots });
  const m = handler.client?.methods as Record<
    string,
    (conn: ClientConnection, params: unknown) => Promise<unknown>
  >;
  // biome-ignore lint/suspicious/noExplicitAny: a test helper over every method's result
  const call = <T = any>(
    method: string,
    params: unknown,
    user = "usr_owner",
  ): Promise<T> => {
    const fn = m[method];
    if (!fn) throw new Error(`no ${method}`);
    return fn(as(user), params) as Promise<T>;
  };
  return { wiki, call };
}

type Read = {
  page: { title: string; body: string; summary: string };
  revision: string;
};

describe("OB-51 the wiki's BokyBot pages on the Memory screen", () => {
  test("wiki.list marks the platform pages and wiki.read returns one read-only", async () => {
    const { call } = await setup();
    const listed = await call<{
      pages: { slug: string; platform?: true }[];
    }>("wiki.list", {});
    expect(listed.pages).toContainEqual(
      expect.objectContaining({ slug: "bokybot-overview", platform: true }),
    );
    const read = await call<Read & { page: { platform?: true } }>("wiki.read", {
      slug: "bokybot-overview",
    });
    expect(read.page.platform).toBe(true);
    expect(read.page.body).toContain("BokyBot is a personal");
  });

  test("wiki.write refuses a bokybot-* page, including one that doesn't exist yet", async () => {
    const { call } = await setup();
    for (const slug of ["bokybot-overview", "bokybot-made-up-later"]) {
      await expect(
        call("wiki.write", {
          slug,
          title: "Fake",
          summary: "",
          body: "# Fake",
        }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
    const read = await call<Read & { page: { platform?: true } }>("wiki.read", {
      slug: "bokybot-overview",
    });
    expect(read.page.platform).toBe(true);
  });
});

describe("OB-30 the wiki on the Memory screen", () => {
  test("a page a bot wrote can be read and edited, and the edit is what the next read sees", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_owner",
      {
        slug: "solar",
        title: "Solar",
        summary: "The panels",
        body: "12 panels.",
      },
      "Boss",
    );
    const listed = await call<{
      pages: { slug: string; title: string; platform?: true }[];
    }>("wiki.list", {});
    expect(listed.pages).toContainEqual(
      expect.objectContaining({ slug: "solar", title: "Solar" }),
    );
    const read = await call<Read>("wiki.read", { slug: "solar" });
    expect(read.page.body).toContain("12 panels.");
    const saved = await call<{ revision: string; created: boolean }>(
      "wiki.write",
      {
        slug: "solar",
        title: "Solar",
        summary: "The panels",
        body: "14 panels.",
        base: read.revision,
      },
    );
    expect(saved.created).toBe(false);
    const again = await call<Read>("wiki.read", { slug: "solar" });
    expect(again.page.body).toContain("14 panels.");
    expect(again.revision).toBe(saved.revision);
  });

  test("a save over a page that changed since it was read is refused and stores nothing", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_owner",
      { slug: "car", title: "Car", summary: "", body: "Blue." },
      "Boss",
    );
    const read = await call<Read>("wiki.read", { slug: "car" });
    await wiki.write(
      "usr_owner",
      { slug: "car", title: "Car", summary: "", body: "Red now." },
      "Boss",
    );
    await expect(
      call("wiki.write", {
        slug: "car",
        title: "Car",
        summary: "",
        body: "Mine.",
        base: read.revision,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
    // A write with no base can only create; it never overwrites blind.
    await expect(
      call("wiki.write", { slug: "car", title: "Car", summary: "", body: "x" }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
    expect(
      (await call<Read>("wiki.read", { slug: "car" })).page.body,
    ).toContain("Red now.");
    const made = await call<{ created: boolean }>("wiki.write", {
      slug: "new-page",
      title: "New page",
      summary: "",
      body: "Fresh.",
    });
    expect(made.created).toBe(true);
  });

  test("each user sees only their own wiki, and the Hub's own pages aren't writable here", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_other",
      { slug: "secret", title: "Secret", summary: "", body: "theirs" },
      "Bot",
    );
    const listed = await call<{
      pages: { slug: string; platform?: true }[];
    }>("wiki.list", {});
    expect(listed.pages.filter((p) => !p.platform)).toEqual([]);
    expect(listed.pages.some((p) => p.platform === true)).toBe(true);
    await expect(call("wiki.read", { slug: "secret" })).rejects.toMatchObject({
      code: ErrorCode.NotFound,
    });
    await expect(
      call("wiki.write", { slug: "index", title: "x", summary: "", body: "x" }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });
});

describe("OB-30 long-term memory on the Memory screen", () => {
  const entry = (id: string, content: string): RecallEntry => ({
    id,
    content,
    kind: "working",
  });

  test("the caller's own bank is listed, and a memory in it can be corrected or forgotten", async () => {
    const { provider, calls } = fakeRecall({
      "bokybot-usr_owner": [entry("a1", "Sarel likes tea"), entry("b2", "old")],
    });
    const { call } = await setup(provider);
    expect(await call<unknown>("recall.list", {})).toEqual({
      provider: "mnemosyne",
      editable: true,
      memories: [entry("a1", "Sarel likes tea"), entry("b2", "old")],
      total: 2,
    });
    await call<unknown>("recall.update", {
      id: "a1",
      content: "Sarel likes rooibos",
    });
    await call<unknown>("recall.forget", { id: "b2" });
    expect(await call<unknown>("recall.list", {})).toMatchObject({
      memories: [{ id: "a1", content: "Sarel likes rooibos" }],
    });
    expect(calls.every((c) => c.includes("bokybot-usr_owner"))).toBe(true);
  });

  test("a memory id from someone else's bank is not found, and nothing is changed", async () => {
    const { provider, calls } = fakeRecall({
      "bokybot-usr_owner": [entry("a1", "mine")],
      "bokybot-usr_other": [entry("z9", "theirs")],
    });
    const { call } = await setup(provider);
    await expect(
      call("recall.update", { id: "z9", content: "pwned" }),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    await expect(call("recall.forget", { id: "z9" })).rejects.toMatchObject({
      code: ErrorCode.NotFound,
    });
    expect(
      calls.some((c) => c.startsWith("update") || c.startsWith("forget")),
    ).toBe(false);
  });

  test("with memory off, or a provider that can't list, the screen is told so and edits are refused", async () => {
    const off = await setup(null);
    expect(await off.call<unknown>("recall.list", {})).toEqual({
      provider: null,
      editable: false,
      memories: [],
    });
    const plain = await setup({
      name: "hindsight",
      retain: async () => {},
      recall: async () => [],
    });
    expect(await plain.call<unknown>("recall.list", {})).toEqual({
      provider: "hindsight",
      editable: false,
      memories: [],
    });
    await expect(
      plain.call("recall.forget", { id: "a1" }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
  });
});

describe("OB-60 browsing long-term memory", () => {
  const at = (day: number) =>
    `2026-11-${String(day).padStart(2, "0")} 08:00:00`;
  const entry = (
    id: string,
    content: string,
    day: number,
    extra: Partial<RecallEntry> = {},
  ): RecallEntry => ({
    id,
    content,
    kind: "working",
    createdAt: at(day),
    ...extra,
  });
  const bots = [
    { id: "bot_boss0001", name: "Boss" },
    { id: "bot_household01", name: "Household" },
  ];
  const many = Array.from({ length: 12 }, (_, i) =>
    entry(
      `m${String(i + 1).padStart(2, "0")}`,
      `memory ${i + 1}`,
      12 - i,
      i % 2 === 0
        ? { botId: "bot_boss0001" }
        : {
            source: "conversation with the bot Household",
          },
    ),
  );

  test("a bare {} from an old client still gets every memory up to 500, not one page (Sol, #477)", async () => {
    const lots = Array.from({ length: 120 }, (_, i) =>
      entry(
        `old${String(i).padStart(3, "0")}`,
        `old memory ${i}`,
        1 + (i % 30),
      ),
    );
    const { provider } = fakeRecall({ "bokybot-usr_owner": lots });
    const { call } = await setup(provider, bots);
    const bare = await call<{ memories: RecallEntry[] }>("recall.list", {});
    expect(bare.memories).toHaveLength(120);
    // Any paging field opts in to pages of 50.
    const paged = await call<{ memories: RecallEntry[] }>("recall.list", {
      query: "old",
    });
    expect(paged.memories).toHaveLength(50);
  });

  test("pages are disjoint and together cover every memory, newest first", async () => {
    const { provider } = fakeRecall({ "bokybot-usr_owner": [...many] });
    const { call } = await setup(provider, bots);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const answer = await call<{
        memories: RecallEntry[];
        total?: number;
        nextCursor?: string;
      }>("recall.list", {
        limit: 5,
        ...(cursor ? { cursor } : {}),
      });
      expect(answer.total).toBe(12);
      expect(answer.memories.length).toBeLessThanOrEqual(5);
      seen.push(...answer.memories.map((m) => m.id));
      cursor = answer.nextCursor;
      if (!cursor) break;
    }
    expect(cursor).toBeUndefined();
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
    expect(seen).toEqual(many.map((m) => m.id));
  });

  test("query and botId filter the caller's bank, and the bot filter is named from visible bots", async () => {
    const list = [
      entry("a1", "Sarel likes tea", 4, { botId: "bot_boss0001" }),
      entry("b2", "The server is homelab", 3, {
        source: "conversation with the bot Boss",
      }),
      entry("c3", "Anna likes coffee", 2, {
        source: "conversation with the bot Household",
      }),
      entry("d4", "Nothing relevant", 1),
    ];
    const { provider } = fakeRecall({ "bokybot-usr_owner": list });
    const { call } = await setup(provider, bots);
    const tea = await call<{
      memories: RecallEntry[];
      total: number;
      bots?: { id: string; name: string }[];
    }>("recall.list", { query: "tea" });
    expect(tea.memories.map((m) => m.id)).toEqual(["a1"]);
    expect(tea.total).toBe(1);
    // The Hub's own legacy label names a visible bot for the chip and the filter.
    const boss = await call<{ memories: RecallEntry[] }>("recall.list", {
      botId: "bot_boss0001",
    });
    expect(boss.memories.map((m) => m.id)).toEqual(["a1", "b2"]);
    expect(boss.memories[1]?.botId).toBe("bot_boss0001");
    const house = await call<{
      memories: RecallEntry[];
      bots?: { id: string; name: string }[];
    }>("recall.list", { botId: "bot_household01" });
    expect(house.memories.map((m) => m.id)).toEqual(["c3"]);
    expect(house.bots).toEqual([
      { id: "bot_boss0001", name: "Boss" },
      { id: "bot_household01", name: "Household" },
    ]);
    // A bot id the caller can't see is just an empty filter, never a leak.
    expect(
      (
        await call<{ memories: RecallEntry[] }>("recall.list", {
          botId: "bot_someoneelse1",
        })
      ).memories,
    ).toEqual([]);
  });

  test("a garbage cursor, a tampered one, or one from another filter is InvalidParams", async () => {
    const { provider } = fakeRecall({ "bokybot-usr_owner": [...many] });
    const { call } = await setup(provider, bots);
    const first = await call<{ nextCursor: string }>("recall.list", {
      limit: 2,
    });
    for (const cursor of [
      "garbage",
      `${first.nextCursor}x`,
      first.nextCursor.replace(/^./, (c) => (c === "a" ? "b" : "a")),
    ]) {
      await expect(
        call("recall.list", { limit: 2, cursor }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
    // The same cursor belongs to the filter it was issued for (an empty search here).
    await expect(
      call("recall.list", { limit: 2, cursor: first.nextCursor, query: "tea" }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  test("a provider that pages itself gets the filter, the bot's name and the position", async () => {
    const asked: unknown[] = [];
    const provider: RecallProvider = {
      name: "mnemosyne",
      retain: async () => {},
      recall: async () => [],
      manage: {
        list: async () => {
          throw new Error("the Hub should use page");
        },
        page: async (_bank, options) => {
          asked.push(options);
          return {
            memories: [
              entry("a1", "Sarel likes tea", 4, { botId: "bot_boss0001" }),
            ],
            total: 7,
            hasMore: true,
            botIds: ["bot_boss0001", "bot_someoneelse1"],
            sources: ["conversation with the bot Boss"],
          };
        },
        update: async () => {},
        forget: async () => {},
      },
    };
    const { call } = await setup(provider, bots);
    const answer = await call<{
      memories: RecallEntry[];
      total: number;
      nextCursor: string;
      bots: { id: string; name: string }[];
    }>("recall.list", { query: "tea", botId: "bot_boss0001", limit: 2 });
    expect(asked).toEqual([
      {
        query: "tea",
        botId: "bot_boss0001",
        botName: "Boss",
        limit: 2,
      },
    ]);
    expect(answer.total).toBe(7);
    expect(answer.bots).toEqual([{ id: "bot_boss0001", name: "Boss" }]);
    expect(answer.nextCursor).toBeTruthy();
    await call("recall.list", {
      query: "tea",
      botId: "bot_boss0001",
      limit: 2,
      cursor: answer.nextCursor,
    });
    expect(asked[1]).toMatchObject({ after: { at: at(4), id: "a1" } });
  });
});

describe("OB-30 fix round (Sol, #409)", () => {
  test("two saves of the same page at once: one wins, the other is refused, no edit is lost silently", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_owner",
      { slug: "plan", title: "Plan", summary: "", body: "v1" },
      "Boss",
    );
    const read = await call<Read>("wiki.read", { slug: "plan" });
    const save = (body: string) =>
      call("wiki.write", {
        slug: "plan",
        title: "Plan",
        summary: "",
        body,
        base: read.revision,
      }).then(
        () => "ok",
        (e: { code?: number }) => e.code,
      );
    const outcomes = await Promise.all([
      save("from tab A"),
      save("from tab B"),
    ]);
    expect(outcomes.filter((o) => o === "ok")).toHaveLength(1);
    expect(outcomes).toContain(ErrorCode.Conflict);
    // Two creates of one new name: the second never overwrites the first.
    const create = (body: string) =>
      call("wiki.write", {
        slug: "fresh",
        title: "Fresh",
        summary: "",
        body,
      }).then(
        () => "ok",
        (e: { code?: number }) => e.code,
      );
    const made = await Promise.all([create("first"), create("second")]);
    expect(made.filter((o) => o === "ok")).toHaveLength(1);
    expect(made).toContain(ErrorCode.Conflict);
  });

  test("a change the memory service didn't make is reported, never as success", async () => {
    const { RecallError } = await import("./recall/types.ts");
    const failing = (reason: "not_found" | "denied") => ({
      name: "mnemosyne",
      retain: async () => {},
      recall: async () => [],
      manage: {
        list: async () => [
          { id: "a1", content: "x", kind: "working" as const },
        ],
        update: async () => {
          throw new RecallError(reason, "no");
        },
        forget: async () => {
          throw new RecallError(reason, "no");
        },
      },
    });
    const gone = await setup(failing("not_found"));
    await expect(
      gone.call("recall.update", { id: "a1", content: "y" }),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    await expect(
      gone.call("recall.forget", { id: "a1" }),
    ).rejects.toMatchObject({
      code: ErrorCode.NotFound,
    });
    const filtered = await setup(failing("denied"));
    await expect(
      filtered.call("recall.update", { id: "a1", content: "y" }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  test("an episodic memory can be forgotten but not edited", async () => {
    const { provider, calls } = fakeRecall({
      "bokybot-usr_owner": [
        { id: "ep1", content: "summary", kind: "episodic" },
      ],
    });
    const { call } = await setup(provider);
    await expect(
      call("recall.update", { id: "ep1", content: "changed" }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
    expect(calls.some((c) => c.startsWith("update"))).toBe(false);
    await call("recall.forget", { id: "ep1" });
    expect(calls).toContain("forget bokybot-usr_owner ep1");
  });
});

describe("OB-54 wiki folders on the Memory screen", () => {
  test("wiki.list and wiki.read carry the folder and links, and the top level has no folder", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_owner",
      {
        slug: "server",
        title: "Server",
        summary: "",
        body: "# Server\n\nSee [[router]].",
        folder: "Projects/Home server",
      },
      "Boss",
    );
    await wiki.write(
      "usr_owner",
      { slug: "router", title: "Router", summary: "", body: "# Router" },
      "Boss",
    );
    const listed = await call<{
      pages: { slug: string; folder?: string; links?: string[] }[];
    }>("wiki.list", {});
    expect(listed.pages.find((p) => p.slug === "server")).toMatchObject({
      folder: "Projects/Home server",
      links: ["router"],
    });
    expect(
      listed.pages.find((p) => p.slug === "router")?.folder,
    ).toBeUndefined();
    const read = await call<
      Read & { page: { folder?: string; links?: string[] } }
    >("wiki.read", { slug: "server" });
    expect(read.page.folder).toBe("Projects/Home server");
    expect(read.page.links).toEqual(["router"]);
  });

  test("a bad folder on a save is InvalidParams, and a page moved with an empty folder is at the top level", async () => {
    const { wiki, call } = await setup();
    await expect(
      call("wiki.write", {
        slug: "bad",
        title: "Bad",
        summary: "",
        body: "# Bad",
        folder: "../etc",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    await wiki.write(
      "usr_owner",
      {
        slug: "placed",
        title: "Placed",
        summary: "",
        body: "# Placed",
        folder: "Projects",
      },
      "Boss",
    );
    const read = await call<Read>("wiki.read", { slug: "placed" });
    await call("wiki.write", {
      slug: "placed",
      title: "Placed",
      summary: "",
      body: "# Placed",
      base: read.revision,
      folder: "",
    });
    const listed = await call<{ pages: { slug: string; folder?: string }[] }>(
      "wiki.list",
      {},
    );
    expect(
      listed.pages.find((p) => p.slug === "placed")?.folder,
    ).toBeUndefined();
  });

  test("a delete with a stale base is Conflict and the page stays", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_owner",
      { slug: "car", title: "Car", summary: "", body: "Blue." },
      "Boss",
    );
    const read = await call<Read>("wiki.read", { slug: "car" });
    await wiki.write(
      "usr_owner",
      { slug: "car", title: "Car", summary: "", body: "Red now." },
      "Boss",
    );
    await expect(
      call("wiki.delete", { slug: "car", base: read.revision }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
    expect(
      (await call<Read>("wiki.read", { slug: "car" })).page.body,
    ).toContain("Red now.");
  });

  test("a delete with the revision read removes the page, and a platform page is refused", async () => {
    const { call } = await setup();
    await call("wiki.write", {
      slug: "gone",
      title: "Gone",
      summary: "",
      body: "# Gone",
    });
    const read = await call<Read>("wiki.read", { slug: "gone" });
    expect(
      await call<{ ok: true }>("wiki.delete", {
        slug: "gone",
        base: read.revision,
      }),
    ).toEqual({ ok: true });
    await expect(call("wiki.read", { slug: "gone" })).rejects.toMatchObject({
      code: ErrorCode.NotFound,
    });
    await expect(
      call("wiki.delete", { slug: "bokybot-overview", base: read.revision }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  test("another user's page can't be deleted: it is NotFound and the owner's page stays", async () => {
    const { wiki, call } = await setup();
    const written = await wiki.write(
      "usr_other",
      { slug: "secret", title: "Secret", summary: "", body: "# Secret" },
      "Bot",
    );
    // The revision is the real one, so only the identity can be the thing that refuses it.
    await expect(
      call("wiki.delete", {
        slug: "secret",
        base: wikiRevision(written.page),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    const page = await wiki.read("usr_other", "secret");
    expect(page.kind).toBe("page");
    if (page.kind !== "page") throw new Error("expected a page");
    expect(page.page.body).toContain("Secret");
  });

  test("a folder rename moves the caller's pages and answers the count", async () => {
    const { wiki, call } = await setup();
    for (const [slug, folder] of [
      ["one", "Projects"],
      ["two", "Projects/Home server"],
      ["three", "Places"],
    ] as const)
      await wiki.write(
        "usr_owner",
        {
          slug,
          title: slug,
          summary: "",
          body: `# ${slug}`,
          folder,
        },
        "Boss",
      );
    expect(
      await call<{ moved: number }>("wiki.folder.rename", {
        from: "Projects",
        to: "Work",
      }),
    ).toEqual({ moved: 2 });
    const listed = await call<{ pages: { slug: string; folder?: string }[] }>(
      "wiki.list",
      {},
    );
    expect(listed.pages.find((p) => p.slug === "one")?.folder).toBe("Work");
    expect(listed.pages.find((p) => p.slug === "two")?.folder).toBe(
      "Work/Home server",
    );
    expect(listed.pages.find((p) => p.slug === "three")?.folder).toBe("Places");
  });

  test("another user's folder rename moves nothing and leaves the owner's pages alone", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_other",
      {
        slug: "theirs",
        title: "Theirs",
        summary: "",
        body: "# Theirs",
        folder: "Projects",
      },
      "Bot",
    );
    expect(
      await call<{ moved: number }>("wiki.folder.rename", {
        from: "Projects",
        to: "Work",
      }),
    ).toEqual({ moved: 0 });
    const page = await wiki.read("usr_other", "theirs");
    expect(page.kind).toBe("page");
    if (page.kind !== "page") throw new Error("expected a page");
    expect(page.page.folder).toBe("Projects");
  });

  test("a rename that would go too deep is InvalidParams and stores nothing", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_owner",
      {
        slug: "one",
        title: "One",
        summary: "",
        body: "# One",
        folder: "A",
      },
      "Boss",
    );
    await wiki.write(
      "usr_owner",
      {
        slug: "three",
        title: "Three",
        summary: "",
        body: "# Three",
        folder: "A/B/C",
      },
      "Boss",
    );
    await expect(
      call("wiki.folder.rename", { from: "A", to: "X/Y/Z" }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    const listed = await call<{ pages: { slug: string; folder?: string }[] }>(
      "wiki.list",
      {},
    );
    expect(listed.pages.find((p) => p.slug === "one")?.folder).toBe("A");
    expect(listed.pages.find((p) => p.slug === "three")?.folder).toBe("A/B/C");
  });
});

describe("OB-54 (Sol, #465): a move makes an older revision stale", () => {
  test("a save and a delete read before someone moved the page are refused, and the move stays", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_owner",
      {
        slug: "car",
        title: "Car",
        summary: "",
        body: "Blue.",
        folder: "Garage",
      },
      "Boss",
    );
    const read = await call<Read>("wiki.read", { slug: "car" });
    await wiki.write(
      "usr_owner",
      {
        slug: "car",
        title: "Car",
        summary: "",
        body: "Blue.",
        folder: "Vehicles",
      },
      "Boss",
    );
    await expect(
      call("wiki.write", {
        slug: "car",
        title: "Car",
        summary: "",
        body: "Blue.",
        folder: "Garage",
        base: read.revision,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
    await expect(
      call("wiki.delete", { slug: "car", base: read.revision }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
    const listed = await call<{ pages: { slug: string; folder?: string }[] }>(
      "wiki.list",
      {},
    );
    expect(listed.pages.find((p) => p.slug === "car")?.folder).toBe("Vehicles");
  });

  test("a delete read before its folder was renamed is refused", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_owner",
      {
        slug: "car",
        title: "Car",
        summary: "",
        body: "Blue.",
        folder: "Garage",
      },
      "Boss",
    );
    const read = await call<Read>("wiki.read", { slug: "car" });
    await call("wiki.folder.rename", { from: "Garage", to: "Vehicles" });
    await expect(
      call("wiki.delete", { slug: "car", base: read.revision }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
    const again = await call<Read>("wiki.read", { slug: "car" });
    expect(again.page.body).toContain("Blue.");
  });

  test("a top-level page keeps the revision it had before folders existed", () => {
    const page = { title: "Car", summary: "s", body: "b" };
    expect(wikiRevision(page)).toBe(wikiRevision({ ...page, folder: "" }));
    expect(wikiRevision(page)).not.toBe(
      wikiRevision({ ...page, folder: "Garage" }),
    );
  });
});

describe("Pinned wiki pages RPCs", () => {
  test("wiki.pin toggles pinned state, updates revision, and exposes pinned on wiki.list and wiki.read", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_owner",
      {
        slug: "preferences",
        title: "Preferences",
        summary: "Core preferences",
        body: "# Preferences\n\nLikes concise replies.",
      },
      "Boss",
    );
    const before = await call<Read & { page: { pinned?: true } }>("wiki.read", {
      slug: "preferences",
    });
    expect(before.page.pinned).toBeUndefined();

    const pinned = await call<{
      slug: string;
      pinned: boolean;
      revision: string;
    }>("wiki.pin", {
      slug: "preferences",
      pinned: true,
      base: before.revision,
    });
    expect(pinned.slug).toBe("preferences");
    expect(pinned.pinned).toBe(true);
    expect(pinned.revision).not.toBe(before.revision);

    const listed = await call<{
      pages: { slug: string; pinned?: true }[];
    }>("wiki.list", {});
    expect(listed.pages.find((p) => p.slug === "preferences")?.pinned).toBe(
      true,
    );
    const readPinned = await call<Read & { page: { pinned?: true } }>(
      "wiki.read",
      { slug: "preferences" },
    );
    expect(readPinned.page.pinned).toBe(true);
    expect(readPinned.revision).toBe(pinned.revision);

    // Stale base from before pin is rejected with Conflict.
    await expect(
      call("wiki.pin", {
        slug: "preferences",
        pinned: false,
        base: before.revision,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });

    // Unpinning with the current revision succeeds and removes pinned.
    const unpinned = await call<{
      slug: string;
      pinned: boolean;
      revision: string;
    }>("wiki.pin", {
      slug: "preferences",
      pinned: false,
      base: pinned.revision,
    });
    expect(unpinned.pinned).toBe(false);
    expect(unpinned.revision).toBe(before.revision);
    const readUnpinned = await call<Read & { page: { pinned?: true } }>(
      "wiki.read",
      { slug: "preferences" },
    );
    expect(readUnpinned.page.pinned).toBeUndefined();
  });

  test("wiki.write supports pinned on create, preserves pinned when omitted, and unpins on false", async () => {
    const { call } = await setup();
    const created = await call<{
      slug: string;
      revision: string;
      created: boolean;
    }>("wiki.write", {
      slug: "priorities",
      title: "Priorities",
      summary: "Top focus",
      body: "# Priorities\n\nShip v1.",
      pinned: true,
    });
    expect(created.created).toBe(true);
    const firstRead = await call<Read & { page: { pinned?: true } }>(
      "wiki.read",
      { slug: "priorities" },
    );
    expect(firstRead.page.pinned).toBe(true);

    // Omitting pinned preserves pinned: true.
    const updated = await call<{ revision: string }>("wiki.write", {
      slug: "priorities",
      title: "Priorities",
      summary: "Top focus",
      body: "# Priorities\n\nShip v2.",
      base: firstRead.revision,
    });
    const secondRead = await call<Read & { page: { pinned?: true } }>(
      "wiki.read",
      { slug: "priorities" },
    );
    expect(secondRead.page.pinned).toBe(true);

    // Passing pinned: false unpins.
    await call("wiki.write", {
      slug: "priorities",
      title: "Priorities",
      summary: "Top focus",
      body: "# Priorities\n\nShip v2.",
      base: updated.revision,
      pinned: false,
    });
    const thirdRead = await call<Read & { page: { pinned?: true } }>(
      "wiki.read",
      { slug: "priorities" },
    );
    expect(thirdRead.page.pinned).toBeUndefined();
  });

  test("wiki.pin refuses platform pages, missing pages, and other users' pages", async () => {
    const { wiki, call } = await setup();
    await wiki.write(
      "usr_other",
      { slug: "theirs", title: "Theirs", summary: "", body: "# Theirs" },
      "Bot",
    );
    await expect(
      call("wiki.pin", { slug: "bokybot-overview", pinned: true }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    await expect(
      call("wiki.pin", { slug: "missing-page", pinned: true }),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    await expect(
      call("wiki.pin", { slug: "theirs", pinned: true }),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
  });
});
