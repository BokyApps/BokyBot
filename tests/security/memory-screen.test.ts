/**
 * OB-30: the Memory screen's wiki. Each user's own, picked from the
 * session (INV-03, INV-04): no parameter reaches another user's pages.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErrorCode } from "@bokybot/protocol";
import type { ClientConnection } from "../../packages/hub/src/connection.ts";
import { knowledgeHandler } from "../../packages/hub/src/memory/knowledge.ts";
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
  const m = knowledgeHandler({ wiki }).client?.methods as Record<
    string,
    (conn: ClientConnection, params: unknown) => Promise<unknown>
  >;
  const as = (userId: string, method: string, params: unknown) => {
    const fn = m[method];
    if (!fn) throw new Error(`no ${method}`);
    return fn({ identity: { userId } } as unknown as ClientConnection, params);
  };
  return { wiki, as };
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
});
