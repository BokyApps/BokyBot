/**
 * OB-30: the Memory screen's wiki and long-term memory. Each user's own, picked from the
 * session (INV-03, INV-04): no parameter reaches another user's pages or memories.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErrorCode } from "@bokybot/protocol";
import type { ClientConnection } from "../../packages/hub/src/connection.ts";
import { knowledgeHandler } from "../../packages/hub/src/memory/knowledge.ts";
import type { RecallProvider } from "../../packages/hub/src/memory/recall/types.ts";
import {
  createWikiStore,
  wikiRevision,
} from "../../packages/hub/src/memory/wiki/store.ts";

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  dirs = [];
});

async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), "boky-memscreen-"));
  dirs.push(dataDir);
  const wiki = createWikiStore({ dataDir });
  const touched: string[] = [];
  const recall: RecallProvider = {
    name: "mnemosyne",
    retain: async () => {},
    recall: async () => [],
    manage: {
      list: async (bank) =>
        bank === "bokybot-usr_victim"
          ? [{ id: "victimmemory0001", content: "private", kind: "working" }]
          : [],
      update: async (bank, id) => {
        touched.push(`${bank}/${id}`);
      },
      forget: async (bank, id) => {
        touched.push(`${bank}/${id}`);
      },
    },
  };
  const m = knowledgeHandler({ wiki, recall }).client?.methods as Record<
    string,
    (conn: ClientConnection, params: unknown) => Promise<unknown>
  >;
  const as = (userId: string, method: string, params: unknown) => {
    const fn = m[method];
    if (!fn) throw new Error(`no ${method}`);
    return fn({ identity: { userId } } as unknown as ClientConnection, params);
  };
  return { wiki, as, touched };
}

describe("OB-30 the Memory screen never crosses users", () => {
  test("another user's wiki page can't be listed, read or overwritten by name", async () => {
    const { wiki, as } = await setup();
    await wiki.write(
      "usr_victim",
      { slug: "bank-pin", title: "Bank PIN", summary: "", body: "1234" },
      "Bot",
    );
    const listed = await as("usr_attacker", "wiki.list", {});
    expect(
      (listed as { pages: { platform?: true }[] }).pages.filter(
        (p) => !p.platform,
      ),
    ).toEqual([]);
    expect(
      (listed as { pages: { platform?: true }[] }).pages.some(
        (p) => p.platform === true,
      ),
    ).toBe(true);
    await expect(
      as("usr_attacker", "wiki.read", { slug: "bank-pin" }),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    // Writing the same name makes the attacker's own page, never touches the victim's.
    await as("usr_attacker", "wiki.write", {
      slug: "bank-pin",
      title: "Bank PIN",
      summary: "",
      body: "0000",
    });
    const doc = await wiki.read("usr_victim", "bank-pin");
    expect(doc.kind === "page" && doc.page.body).toContain("1234");
  });

  test("another user's page can't be deleted or refiled by a folder rename", async () => {
    const { wiki, as } = await setup();
    const written = await wiki.write(
      "usr_victim",
      {
        slug: "bank-pin",
        title: "Bank PIN",
        summary: "",
        body: "1234",
        folder: "Private",
      },
      "Bot",
    );
    // The revision is the victim's real one, so only the authenticated identity can refuse.
    await expect(
      as("usr_attacker", "wiki.delete", {
        slug: "bank-pin",
        base: wikiRevision(written.page),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    expect(
      await as("usr_attacker", "wiki.folder.rename", {
        from: "Private",
        to: "Public",
      }),
    ).toEqual({ moved: 0 });
    const doc = await wiki.read("usr_victim", "bank-pin");
    expect(doc.kind).toBe("page");
    if (doc.kind !== "page") throw new Error("expected a page");
    expect(doc.page.folder).toBe("Private");
    expect(doc.page.body).toContain("1234");
  });

  test("another user's memory id is NotFound and nothing reaches the provider", async () => {
    const { as, touched } = await setup();
    await expect(
      as("usr_attacker", "recall.update", {
        id: "victimmemory0001",
        content: "x",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    await expect(
      as("usr_attacker", "recall.forget", { id: "victimmemory0001" }),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    expect(touched).toEqual([]);
    expect(await as("usr_attacker", "recall.list", {})).toMatchObject({
      memories: [],
    });
  });

  test("OB-60 a cursor and a bot filter page only the caller's own bank", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "boky-memscreen-"));
    dirs.push(dataDir);
    const wiki = createWikiStore({ dataDir });
    const banks: Record<
      string,
      {
        id: string;
        content: string;
        kind: "working" | "episodic";
        createdAt: string;
        botId?: string;
      }[]
    > = {
      "bokybot-usr_attacker": [
        {
          id: "attackermemory01",
          content: "attacker newest",
          kind: "working",
          createdAt: "2026-11-13 10:00:00",
          botId: "bot_attacker01",
        },
        {
          id: "attackermemory02",
          content: "attacker older",
          kind: "working",
          createdAt: "2026-11-12 10:00:00",
        },
      ],
      "bokybot-usr_victim": [
        {
          id: "victimmemory0001",
          content: "the victim's private memory",
          kind: "working",
          createdAt: "2026-11-11 10:00:00",
          botId: "bot_victim0001",
        },
      ],
    };
    const recall: RecallProvider = {
      name: "mnemosyne",
      retain: async () => {},
      recall: async () => [],
      manage: {
        list: async (bank) => banks[bank] ?? [],
        update: async () => {},
        forget: async () => {},
      },
    };
    const m = knowledgeHandler({ wiki, recall }).client?.methods as Record<
      string,
      (conn: ClientConnection, params: unknown) => Promise<unknown>
    >;
    const as = (userId: string, method: string, params: unknown) => {
      const fn = m[method];
      if (!fn) throw new Error(`no ${method}`);
      return fn(
        { identity: { userId } } as unknown as ClientConnection,
        params,
      );
    };
    const first = (await as("usr_attacker", "recall.list", {
      limit: 1,
    })) as {
      memories: { id: string }[];
      nextCursor: string;
    };
    expect(first.memories.map((m) => m.id)).toEqual(["attackermemory01"]);
    // The cursor is this Hub's own and valid, but the bank still comes from the session.
    const next = (await as("usr_attacker", "recall.list", {
      limit: 5,
      cursor: first.nextCursor,
    })) as { memories: { id: string; content: string }[] };
    expect(next.memories.map((m) => m.id)).toEqual(["attackermemory02"]);
    expect(next.memories.some((m) => m.content.includes("victim"))).toBe(false);
    // The victim's bot id is only a filter over the attacker's own bank.
    const byBot = (await as("usr_attacker", "recall.list", {
      botId: "bot_victim0001",
    })) as { memories: unknown[]; bots?: unknown[] };
    expect(byBot.memories).toEqual([]);
    expect(byBot.bots ?? []).toEqual([]);
  });
});
