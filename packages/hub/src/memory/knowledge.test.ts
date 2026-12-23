import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErrorCode } from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import { knowledgeHandler } from "./knowledge.ts";
import { createWikiStore, wikiRevision } from "./wiki/store.ts";

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  dirs = [];
});

const as = (userId: string) =>
  ({ identity: { userId } }) as unknown as ClientConnection;

async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), "boky-knowledge-"));
  dirs.push(dataDir);
  const wiki = createWikiStore({ dataDir });
  const handler = knowledgeHandler({ wiki });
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
