import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type McpStdio, mnemosyneProvider } from "./mnemosyne.ts";
import {
  importSqliteRecall,
  installMnemosyne,
  mnemosyneCommand,
  mnemosyneHome,
} from "./mnemosyne-install.ts";
import { RecallError, type RecallProvider } from "./types.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

type Call = { name: string; args: Record<string, unknown> };

/** A fake `mnemosyne mcp`: answers initialize and the two tools, records every call. */
function fakeServer(
  answer: (call: Call) => unknown = () => ({ status: "ok", results: [] }),
) {
  const calls: Call[] = [];
  let spawned = 0;
  let exitCurrent: () => void = () => {};
  const spawn = (): McpStdio => {
    spawned++;
    const queue: string[] = [];
    let wake: (() => void) | undefined;
    let open = true;
    exitCurrent = () => {
      open = false;
      wake?.();
    };
    return {
      write(line) {
        const msg = JSON.parse(line) as {
          id?: number;
          method: string;
          params?: { name: string; arguments: Record<string, unknown> };
        };
        if (msg.id === undefined) return;
        let result: unknown = {};
        if (msg.method === "tools/call" && msg.params) {
          const call = { name: msg.params.name, args: msg.params.arguments };
          calls.push(call);
          const value = answer(call);
          result =
            value === "error"
              ? { isError: true, content: [{ type: "text", text: "boom" }] }
              : { content: [{ type: "text", text: JSON.stringify(value) }] };
        }
        queue.push(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        wake?.();
      },
      lines: (async function* () {
        for (;;) {
          while (queue.length) yield queue.shift() as string;
          if (!open) return;
          await new Promise<void>((r) => {
            wake = r;
          });
          wake = undefined;
        }
      })(),
      close: () => exitCurrent(),
    };
  };
  return { calls, spawn, spawned: () => spawned, exit: () => exitCurrent() };
}

const ready = async () => ({ path: "/opt/mnemosyne", env: {} });

describe("OB-20: Mnemosyne recall", () => {
  test("a finished exchange is remembered in the user's own bank, visible to every later recall", async () => {
    const s = fakeServer(() => ({ status: "stored" }));
    const p = mnemosyneProvider({ command: ready, spawn: s.spawn });
    await p.retain("bokybot-usr_a", {
      content: "user: my server is homelab",
      at: 1,
      documentId: "run_1",
      context: "chat with Boss",
      tags: ["bot:bot_1"],
    });
    expect(s.calls).toEqual([
      {
        name: "mnemosyne_remember",
        args: {
          bank: "bokybot-usr_a",
          content: "user: my server is homelab",
          source: "chat with Boss",
          scope: "global",
          metadata: { documentId: "run_1", at: 1, tags: ["bot:bot_1"] },
        },
      },
    ]);
  });

  test("recall asks the user's bank and returns the remembered text, capped by the token budget", async () => {
    const long = "x".repeat(10_000);
    const s = fakeServer(() => ({
      status: "ok",
      results: [
        { content: "my server is homelab", timestamp: "2026-11-01T10:00:00" },
        { content: long },
        { content: 42 },
      ],
    }));
    const p = mnemosyneProvider({ command: ready, spawn: s.spawn });
    const hits = await p.recall("bokybot-usr_a", "which server?", {
      maxTokens: 500,
    });
    expect(s.calls[0]).toEqual({
      name: "mnemosyne_recall",
      args: { bank: "bokybot-usr_a", query: "which server?", limit: 8 },
    });
    expect(hits[0]).toEqual({
      text: "my server is homelab",
      when: "2026-11-01T10:00:00",
    });
    expect(hits.map((h) => h.text).join("").length).toBeLessThanOrEqual(2000);
  });

  test("not installed yet: recall fails as unreachable and nothing is started", async () => {
    const s = fakeServer();
    const p = mnemosyneProvider({ command: async () => null, spawn: s.spawn });
    await expect(
      p.recall("bokybot-usr_a", "q", { maxTokens: 100 }),
    ).rejects.toBeInstanceOf(RecallError);
    expect(s.spawned()).toBe(0);
  });

  test("a tool error is a RecallError, and a server that exits is started again on the next call", async () => {
    let fail = true;
    const s = fakeServer(() =>
      fail ? "error" : { status: "ok", results: [] },
    );
    const p = mnemosyneProvider({ command: ready, spawn: s.spawn });
    await expect(
      p.recall("bokybot-usr_a", "q", { maxTokens: 100 }),
    ).rejects.toBeInstanceOf(RecallError);
    fail = false;
    s.exit();
    await Bun.sleep(5);
    expect(await p.recall("bokybot-usr_a", "q", { maxTokens: 100 })).toEqual(
      [],
    );
    expect(s.spawned()).toBe(2);
  });
});

describe("OB-20: Mnemosyne that stops answering", () => {
  test("a call it never answers fails as unreachable within the timeout", async () => {
    const spawn = (): McpStdio => ({
      write() {},
      lines: (async function* () {
        await new Promise(() => {});
      })(),
      close() {},
    });
    const p = mnemosyneProvider({ command: ready, spawn, timeoutMs: 20 });
    const error = await p
      .recall("bokybot-usr_a", "my-private-query", { maxTokens: 100 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RecallError);
    expect((error as RecallError).message).not.toContain("my-private-query");
  });
});

describe("OB-20: the bundled install", () => {
  async function dataDir() {
    const d = await mkdtemp(join(tmpdir(), "ob20-"));
    dirs.push(d);
    return d;
  }

  test("installs a hash-checked pinned copy with its own Python into the data dir, once", async () => {
    const d = await dataDir();
    const runs: { argv: string[]; env: Record<string, string> }[] = [];
    const run = async (argv: string[], env: Record<string, string>) => {
      runs.push({ argv, env });
      return true;
    };
    expect(await mnemosyneCommand({ dataDir: d, env: {} })).toBeNull();
    expect(
      await installMnemosyne({ dataDir: d, env: {}, uv: "/opt/uv", run }),
    ).toEqual({ ok: true, installed: true });
    const home = mnemosyneHome(d);
    const [venv, install, warm] = runs;
    expect(venv?.argv).toEqual([
      "/opt/uv",
      "venv",
      "--quiet",
      "--python",
      "3.12",
      join(home.dir, "venv"),
    ]);
    expect(install?.argv).toContain("--require-hashes");
    expect(install?.argv).toContain("--no-deps");
    expect(install?.env.UV_CACHE_DIR).toBe(join(home.dir, "uv-cache"));
    expect(install?.env.UV_PYTHON_INSTALL_DIR).toBe(join(home.dir, "python"));
    // The embedding model is fetched now, into the data dir, not at the first recall.
    expect(warm?.argv[0]).toBe(home.bin);
    expect(warm?.env.HF_HOME).toBe(join(home.dir, "hf"));
    expect(await mnemosyneCommand({ dataDir: d, env: {} })).toMatchObject({
      path: home.bin,
      env: { MNEMOSYNE_DATA_DIR: join(home.dir, "data") },
    });
    // Installed: a second start does nothing.
    expect(
      await installMnemosyne({ dataDir: d, env: {}, uv: "/opt/uv", run }),
    ).toEqual({ ok: true, installed: false });
    expect(runs).toHaveLength(3);
  });

  test("a failed install leaves no marker, so recall stays off rather than running half an install", async () => {
    const d = await dataDir();
    const outcome = await installMnemosyne({
      dataDir: d,
      env: {},
      uv: "/opt/uv",
      run: async (argv) => !argv.includes("--require-hashes"),
    });
    expect(outcome.ok).toBe(false);
    expect(await mnemosyneCommand({ dataDir: d, env: {} })).toBeNull();
  });

  test("a model fetch that fails leaves no marker, so the next start fetches it again", async () => {
    const d = await dataDir();
    const home = mnemosyneHome(d);
    const outcome = await installMnemosyne({
      dataDir: d,
      env: {},
      uv: "/opt/uv",
      run: async (argv) => argv[0] !== home.bin,
    });
    expect(outcome.ok).toBe(false);
    expect(await mnemosyneCommand({ dataDir: d, env: {} })).toBeNull();
  });

  test("two starts at once install once: the second waits rather than deleting the first's venv", async () => {
    const d = await dataDir();
    const runs: string[][] = [];
    const run = async (argv: string[]) => {
      runs.push(argv);
      await Bun.sleep(2);
      return true;
    };
    const both = await Promise.all([
      installMnemosyne({ dataDir: d, env: {}, uv: "/opt/uv", run }),
      installMnemosyne({ dataDir: d, env: {}, uv: "/opt/uv", run }),
    ]);
    expect(both.every((o) => o.ok)).toBe(true);
    expect(runs).toHaveLength(3);
  });

  test("another live process's install lock is respected; a dead one's is taken over", async () => {
    const d = await dataDir();
    const home = mnemosyneHome(d);
    await mkdir(home.dir, { recursive: true });
    const lock = join(home.dir, "install.lock");
    const runs: string[][] = [];
    const run = async (argv: string[]) => {
      runs.push(argv);
      return true;
    };
    // The parent process is alive and is not us.
    await writeFile(lock, `${process.ppid}\n`);
    expect(
      await installMnemosyne({ dataDir: d, env: {}, uv: "/opt/uv", run }),
    ).toEqual({ ok: false, reason: "another Mnemosyne install is running" });
    expect(runs).toHaveLength(0);
    // No process has this pid: the lock is stale.
    await writeFile(lock, "999999999\n");
    expect(
      await installMnemosyne({ dataDir: d, env: {}, uv: "/opt/uv", run }),
    ).toEqual({ ok: true, installed: true });
    expect(await Bun.file(lock).exists()).toBe(false);
  });

  test("an operator's own binary is used as is, with nothing installed", async () => {
    const d = await dataDir();
    expect(
      await mnemosyneCommand({
        dataDir: d,
        env: {},
        bin: "/usr/bin/mnemosyne",
      }),
    ).toMatchObject({ path: "/usr/bin/mnemosyne" });
  });

  test("what the SQLite provider remembered moves into Mnemosyne once, bank by bank", async () => {
    const d = await dataDir();
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE recall_memories (bank TEXT, document_id TEXT, content TEXT, context TEXT, tags TEXT, at INTEGER);
      INSERT INTO recall_memories VALUES ('bokybot-usr_a', 'run_1', 'homelab is the server', 'chat', '["bot:b"]', 1),
        ('bokybot-usr_b', 'run_2', 'likes tea', 'chat', 'nope', 2);`);
    const seen: [string, string, readonly string[]][] = [];
    const provider: RecallProvider = {
      name: "fake",
      retain: async (bank, item) => {
        seen.push([bank, item.content, item.tags]);
      },
      recall: async () => [],
    };
    expect(await importSqliteRecall({ dataDir: d, db, provider })).toEqual({
      moved: 2,
      failed: 0,
    });
    expect(seen).toEqual([
      ["bokybot-usr_a", "homelab is the server", ["bot:b"]],
      ["bokybot-usr_b", "likes tea", []],
    ]);
    expect(await importSqliteRecall({ dataDir: d, db, provider })).toBeNull();
    expect(
      await readFile(join(mnemosyneHome(d).dir, "imported-sqlite"), "utf8"),
    ).toBe("2\n");
  });

  test("an import that loses a row is tried again on the next start, so no memory is dropped", async () => {
    const d = await dataDir();
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE recall_memories (bank TEXT, document_id TEXT, content TEXT, context TEXT, tags TEXT, at INTEGER);
      INSERT INTO recall_memories VALUES ('bokybot-usr_a', 'run_1', 'homelab is the server', 'chat', '[]', 1);`);
    let up = false;
    const provider: RecallProvider = {
      name: "fake",
      retain: async () => {
        if (!up) throw new RecallError("unreachable", "down");
      },
      recall: async () => [],
    };
    expect(await importSqliteRecall({ dataDir: d, db, provider })).toEqual({
      moved: 0,
      failed: 1,
    });
    up = true;
    expect(await importSqliteRecall({ dataDir: d, db, provider })).toEqual({
      moved: 1,
      failed: 0,
    });
  });
});

describe("OB-30: the Memory screen's view of a Mnemosyne bank", () => {
  interface BankRow {
    id: string;
    content: string;
    superseded?: string;
    source?: string;
    /** `YYYY-MM-DD HH:MM:SS`; defaults to a day per row. */
    at?: string;
    botId?: string;
    importance?: number;
    episodic?: boolean;
  }

  async function bankDb(rows: BankRow[], options: { fts?: boolean } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "boky-mnemo-bank-"));
    dirs.push(dir);
    const file = join(dir, "mnemosyne.db");
    const db = new Database(file);
    for (const table of ["working_memory", "episodic_memory"])
      db.run(
        `create table ${table} (id text, content text, source text, created_at text,
          importance real, metadata_json text, superseded_by text)`,
      );
    if (options.fts) {
      db.run(
        "create virtual table fts_working using fts5(id unindexed, content)",
      );
      db.run("create virtual table fts_episodes using fts5(content)");
    }
    for (const [i, r] of rows.entries()) {
      const table = r.episodic ? "episodic_memory" : "working_memory";
      const createdAt = r.at ?? `2026-11-0${i + 1} 08:00:00`;
      db.run(
        `insert into ${table} (id, content, source, created_at, importance, metadata_json, superseded_by)
         values (?, ?, ?, ?, ?, ?, ?)`,
        [
          r.id,
          r.content,
          r.source ?? "chat with Boss",
          createdAt,
          r.importance ?? 0.5,
          r.botId ? JSON.stringify({ tags: [`bot:${r.botId}`] }) : "{}",
          r.superseded ?? null,
        ],
      );
      if (options.fts) {
        if (r.episodic)
          db.run("insert into fts_episodes(rowid, content) values (?, ?)", [
            i + 1,
            r.content,
          ]);
        else
          db.run("insert into fts_working(id, content) values (?, ?)", [
            r.id,
            r.content,
          ]);
      }
    }
    db.close();
    return file;
  }

  test("a bank is listed newest first from its own file, without superseded memories", async () => {
    const file = await bankDb([
      { id: "aaaa1111bbbb2222", content: "old fact" },
      { id: "cccc3333dddd4444", content: "new fact" },
      {
        id: "eeee5555ffff6666",
        content: "replaced",
        superseded: "cccc3333dddd4444",
      },
    ]);
    const asked: string[] = [];
    const p = mnemosyneProvider({
      command: ready,
      spawn: fakeServer().spawn,
      bankFile: (bank) => {
        asked.push(bank);
        return file;
      },
    });
    const list = await p.manage?.list("bokybot-usr_a", 50);
    expect(list?.map((m) => m.content)).toEqual(["new fact", "old fact"]);
    expect(list?.[0]).toMatchObject({
      kind: "working",
      source: "chat with Boss",
    });
    expect(asked).toEqual(["bokybot-usr_a"]);
  });

  test("OB-60 a page is filtered by words and bot, newest first, with a stable total and cursor", async () => {
    const file = await bankDb([
      {
        id: "aaaa1111bbbb2222",
        content: "Sarel likes tea",
        at: "2026-11-05 08:00:00",
        botId: "bot_boss0001",
      },
      {
        id: "bbbb2222cccc3333",
        content: "The server is homelab",
        at: "2026-11-04 08:00:00",
        source: "conversation with the bot Boss",
      },
      {
        id: "cccc3333dddd4444",
        content: "Anna likes coffee",
        at: "2026-11-03 08:00:00",
        botId: "bot_household01",
        importance: 0.9,
      },
      {
        id: "dddd4444eeee5555",
        content: "100% sure about this",
        at: "2026-11-02 08:00:00",
      },
      {
        id: "eeee5555ffff6666",
        content: "100x sure about that",
        at: "2026-11-01 08:00:00",
      },
    ]);
    const p = mnemosyneProvider({
      command: ready,
      spawn: fakeServer().spawn,
      bankFile: () => file,
    });
    const manage = p.manage;
    if (!manage?.page) throw new Error("expected a paging manager");
    const first = await manage.page("bokybot-usr_a", { limit: 2 });
    expect(first.memories.map((m) => m.content)).toEqual([
      "Sarel likes tea",
      "The server is homelab",
    ]);
    expect(first.memories[0]).toMatchObject({
      botId: "bot_boss0001",
      importance: 0.5,
    });
    expect(first.total).toBe(5);
    expect(first.hasMore).toBe(true);
    const last = first.memories[1];
    const second = await manage.page("bokybot-usr_a", {
      limit: 2,
      after: { at: last?.createdAt ?? "", id: last?.id ?? "" },
    });
    expect(second.memories.map((m) => m.content)).toEqual([
      "Anna likes coffee",
      "100% sure about this",
    ]);
    expect(second.total).toBe(5);
    expect(second.hasMore).toBe(true);
    const tea = await manage.page("bokybot-usr_a", {
      limit: 10,
      query: "tea",
    });
    expect(tea.memories.map((m) => m.content)).toEqual(["Sarel likes tea"]);
    expect(tea.total).toBe(1);
    // A LIKE wildcard is escaped, so `100%` is not "100 followed by anything".
    const percent = await manage.page("bokybot-usr_a", {
      limit: 10,
      query: "100%",
    });
    expect(percent.memories.map((m) => m.content)).toEqual([
      "100% sure about this",
    ]);
    // The bot filter trusts stored metadata first, then the Hub's own legacy label.
    const boss = await manage.page("bokybot-usr_a", {
      limit: 10,
      botId: "bot_boss0001",
      botName: "Boss",
    });
    expect(boss.memories.map((m) => m.content)).toEqual([
      "Sarel likes tea",
      "The server is homelab",
    ]);
    expect([...(boss.botIds ?? [])].sort()).toEqual([
      "bot_boss0001",
      "bot_household01",
    ]);
    expect(boss.sources).toEqual(["conversation with the bot Boss"]);
  });

  test("OB-60 paging one row at a time returns every memory exactly once, whatever the ids' case (Sol, #477)", async () => {
    // Same timestamp, so the id decides. SQLite orders text by bytes ("a" > "B"); a
    // locale-aware sort puts "B" first, and paging would then skip "aaaa…".
    const at = "2026-11-05 08:00:00";
    const file = await bankDb([
      { id: "aaaa1111bbbb2222", content: "lower a", at },
      { id: "BBBB2222cccc3333", content: "upper B", at },
      { id: "cccc3333dddd4444", content: "lower c", at },
    ]);
    const p = mnemosyneProvider({
      command: ready,
      spawn: fakeServer().spawn,
      bankFile: () => file,
    });
    const page = p.manage?.page;
    if (!page) throw new Error("expected a paging manager");
    const seen: string[] = [];
    let after: { at: string; id: string } | undefined;
    for (let i = 0; i < 5; i++) {
      const got = await page("bokybot-usr_a", {
        limit: 1,
        ...(after ? { after } : {}),
      });
      const m = got.memories[0];
      if (!m) break;
      seen.push(m.content);
      after = { at: m.createdAt ?? "", id: m.id };
      if (!got.hasMore) break;
    }
    expect(seen).toEqual(["lower c", "lower a", "upper B"]);
  });

  test("OB-60 search uses Mnemosyne's keyword index when the bank has one", async () => {
    const file = await bankDb(
      [
        { id: "aaaa1111bbbb2222", content: "Sarel likes tea" },
        { id: "bbbb2222cccc3333", content: "The server is homelab" },
      ],
      { fts: true },
    );
    const p = mnemosyneProvider({
      command: ready,
      spawn: fakeServer().spawn,
      bankFile: () => file,
    });
    const page = p.manage?.page;
    if (!page) throw new Error("expected a paging manager");
    const tea = await page("bokybot-usr_a", { limit: 10, query: "tea" });
    expect(tea.memories.map((m) => m.content)).toEqual(["Sarel likes tea"]);
    expect(tea.total).toBe(1);
    const none = await page("bokybot-usr_a", { limit: 10, query: "coffee" });
    expect(none.memories).toEqual([]);
    expect(none.total).toBe(0);
  });

  test("OB-60 one memory can be read by id, so a page past 500 stays correctable", async () => {
    const file = await bankDb([
      { id: "aaaa1111bbbb2222", content: "first" },
      { id: "bbbb2222cccc3333", content: "second", importance: 0.8 },
    ]);
    const p = mnemosyneProvider({
      command: ready,
      spawn: fakeServer().spawn,
      bankFile: () => file,
    });
    const get = p.manage?.get;
    if (!get) throw new Error("expected a readable manager");
    expect(await get("bokybot-usr_a", "bbbb2222cccc3333")).toEqual({
      id: "bbbb2222cccc3333",
      content: "second",
      kind: "working",
      source: "chat with Boss",
      createdAt: "2026-11-02 08:00:00",
      importance: 0.8,
    });
    expect(await get("bokybot-usr_a", "nope")).toBeNull();
  });

  test("a correction and a forget go through Mnemosyne's own tools, in the given bank", async () => {
    const s = fakeServer((c) => ({
      status: c.name === "mnemosyne_update" ? "updated" : "deleted",
    }));
    const p = mnemosyneProvider({
      command: ready,
      spawn: s.spawn,
      bankFile: () => "/nonexistent",
    });
    await p.manage?.update("bokybot-usr_a", "aaaa1111bbbb2222", "fixed");
    await p.manage?.forget("bokybot-usr_a", "aaaa1111bbbb2222");
    expect(s.calls).toEqual([
      {
        name: "mnemosyne_update",
        args: {
          bank: "bokybot-usr_a",
          memory_id: "aaaa1111bbbb2222",
          content: "fixed",
        },
      },
      {
        name: "mnemosyne_forget",
        args: { bank: "bokybot-usr_a", memory_id: "aaaa1111bbbb2222" },
      },
    ]);
  });

  test("a bank name or id that isn't the Hub's shape is refused before any file or tool", async () => {
    const s = fakeServer();
    const opened: string[] = [];
    const p = mnemosyneProvider({
      command: ready,
      spawn: s.spawn,
      bankFile: (bank) => {
        opened.push(bank);
        return "/nonexistent";
      },
    });
    await expect(p.manage?.list("../../etc", 5)).rejects.toThrow(RecallError);
    await expect(
      p.manage?.forget("bokybot-usr_a", "x; drop table"),
    ).rejects.toThrow(RecallError);
    expect(opened).toEqual([]);
    expect(s.calls).toEqual([]);
    // A provider without a bank file can't list or change: the screen says so.
    expect(mnemosyneProvider({ command: ready }).manage).toBeUndefined();
  });
});

describe("OB-30 fix round (Sol, #409): Mnemosyne's own outcome counts", () => {
  test("an update or forget Mnemosyne answers with not_found or filtered is an error, not a success", async () => {
    for (const status of ["not_found", "filtered"]) {
      const p = mnemosyneProvider({
        command: ready,
        spawn: fakeServer(() => ({ status, memory_id: "aaaa1111bbbb2222" }))
          .spawn,
        bankFile: () => "/nonexistent",
      });
      await expect(
        p.manage?.update("bokybot-usr_a", "aaaa1111bbbb2222", "x"),
      ).rejects.toThrow(RecallError);
      await expect(
        p.manage?.forget("bokybot-usr_a", "aaaa1111bbbb2222"),
      ).rejects.toThrow(RecallError);
    }
    const ok = mnemosyneProvider({
      command: ready,
      spawn: fakeServer((c) => ({
        status: c.name === "mnemosyne_update" ? "updated" : "deleted",
      })).spawn,
      bankFile: () => "/nonexistent",
    });
    await ok.manage?.update("bokybot-usr_a", "aaaa1111bbbb2222", "x");
    await ok.manage?.forget("bokybot-usr_a", "aaaa1111bbbb2222");
  });
});
