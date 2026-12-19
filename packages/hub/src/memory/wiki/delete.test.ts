/**
 * OB-97: `wiki_delete`, the bot's own way to remove a wrong or stale page. The abuse cases
 * (reserved pages, another user's bot, the policy never asked) are in
 * `tests/security/wiki-staging.test.ts`; these pin the ordinary results.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryStorage, seedTenant } from "../../../testing/storage/testing.ts";
import type { HubToolContext } from "../../tools/types.ts";
import { createWikiStore } from "./store.ts";
import { wikiTools } from "./tools.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const dataDir = await mkdtemp(join(tmpdir(), "boky-scratch-ob97-"));
  dirs.push(dataDir);
  const store = createWikiStore({
    dataDir,
    now: () => Date.parse("2026-11-27T10:00:00Z"),
  });
  const tools = wikiTools(store);
  const byName = (name: string) => {
    const tool = tools.find((t) => t.def.spec.name === name);
    if (!tool) throw new Error(name);
    return tool;
  };
  const ctx: HubToolContext = {
    userId: alice.user.id,
    bot: alice.bot,
    signal: new AbortController().signal,
    tainted: false,
  };
  return {
    alice,
    store,
    write: byName("wiki_write"),
    remove: byName("wiki_delete"),
    ctx,
  };
}

describe("OB-97: a bot deletes a wiki page itself", () => {
  test("deleting a page removes it from the wiki, the index and the search, and logs it", async () => {
    const w = await setup();
    await w.write.run(
      { title: "Old router", summary: "gone", content: "# Old router\n\nx" },
      w.ctx,
    );
    const out = await w.remove.run({ page: "old-router" }, w.ctx);
    expect(out).toMatchObject({
      status: "ok",
      output: "Deleted [[old-router]]. The index and log are up to date.",
    });
    await expect(
      w.store.read(w.alice.user.id, "old-router"),
    ).rejects.toMatchObject({ code: "not_found" });
    const index = await w.store.read(w.alice.user.id, "index");
    expect(index.kind === "index" ? index.text : "").not.toContain(
      "old-router",
    );
    const hits = await w.store.search(w.alice.user.id, "router");
    expect(hits.map((h) => h.slug)).not.toContain("old-router");
    const log = await w.store.read(w.alice.user.id, "log");
    expect(log.kind === "log" ? log.text : "").toContain(
      "Old router (old-router)",
    );
  });

  test("a page that isn't there is a not-found error, not a silent success", async () => {
    const w = await setup();
    const out = await w.remove.run({ page: "never-was" }, w.ctx);
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("not_found");
  });

  test("the tool is a write that names no approval", () => {
    const tools = wikiTools(
      createWikiStore({ dataDir: "/nonexistent", now: () => 0 }),
    );
    const remove = tools.find((t) => t.def.spec.name === "wiki_delete");
    expect(remove?.def.spec.risk).toBe("write");
    expect(remove?.ownWiki).toBe(true);
    for (const name of ["wiki_write", "wiki_ingest"])
      expect(tools.find((t) => t.def.spec.name === name)?.ownWiki).toBe(true);
    for (const name of ["wiki_search", "wiki_read"])
      expect(
        tools.find((t) => t.def.spec.name === name)?.ownWiki,
      ).toBeUndefined();
  });
});
