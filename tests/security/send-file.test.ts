/**
 * OB-31: `send_file` and the download route, attacked.
 *
 * A bot sends files from its own Hub folders to its user's chat. What must hold:
 * - nothing outside those folders is sent: not an absolute path, not `..`, not through a
 *   link, and not the Hub's data dir that sits beside the bot's workspace;
 * - a file is only ever downloaded: an HTML or SVG file a bot sent never runs as a page on
 *   the Hub's origin;
 * - one user's file is never another's;
 * - a device can't use the widened types: its uploads stay images, sounds and videos.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Bot,
  type DeviceId,
  newId,
  type ToolCallId,
} from "@bokybot/protocol";
import { attachmentRoutes } from "../../packages/hub/src/attachments/routes.ts";
import { createAttachmentStore } from "../../packages/hub/src/attachments/store.ts";
import type { NodeConnection } from "../../packages/hub/src/connection.ts";
import {
  type SendFolders,
  sendFileTool,
} from "../../packages/hub/src/files/send.ts";
import { createApp } from "../../packages/hub/src/http.ts";
import { silentLogger } from "../../packages/hub/src/log.ts";
import { openStorage } from "../../packages/hub/src/storage/index.ts";

let dirs: string[] = [];
const closers: (() => void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) c();
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  dirs = [];
});

const TOKEN_A = "a".repeat(32);
const TOKEN_B = "b".repeat(32);

async function world() {
  const root = await mkdtemp(join(tmpdir(), "boky-scratch-sendsec-"));
  dirs.push(root);
  // The Hub's data dir, with the bot's workspace inside it (PR-355), as on a real Hub.
  const dataDir = join(root, "data");
  const workspace = join(dataDir, "bots", "bot_a", "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(dataDir, "vault.key"), "KEY-0123456789abcdef");
  await writeFile(join(workspace, "ok.txt"), "mine to send");
  await writeFile(
    join(workspace, "evil.html"),
    "<script>fetch('/api/x')</script>",
  );
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "not the bot's");

  const storage = openStorage({ dir: dataDir, now: () => 1_000 });
  closers.push(() => storage.close());
  const owner = newId("user");
  const other = newId("user");
  for (const [id, role] of [
    [owner, "owner"],
    [other, "member"],
  ] as const)
    storage.users.create({ id, displayName: id, role, createdAt: 1 });
  const store = createAttachmentStore({
    dir: dataDir,
    attachments: storage.attachments,
    logger: silentLogger,
    now: () => 1_000,
  });
  // The real app, so the Hub-wide security headers are applied as in production.
  const app = createApp({
    logger: silentLogger,
    ui: {
      serve: async () => new Response("ui"),
      available: async () => true,
    },
    policy: () => ({ origins: new Set(), hosts: null }),
    upgrade: () => false,
    routes: attachmentRoutes({
      attachments: store,
      sessionUser: (t) =>
        t === TOKEN_A ? owner : t === TOKEN_B ? other : null,
      logger: silentLogger,
    }),
  });
  return {
    root,
    dataDir,
    workspace,
    outside,
    storage,
    store,
    app,
    owner,
    other,
  };
}

type World = Awaited<ReturnType<typeof world>>;

function sender(w: World, folders: SendFolders) {
  const tool = sendFileTool({
    folders: async () => folders,
    attachments: w.store,
    maxBytes: 1024 * 1024,
  });
  return (paths: string[], zip?: string) =>
    tool.run(zip ? { paths, zip } : { paths }, {
      userId: w.owner,
      bot: { id: "bot_a", userId: w.owner } as Bot,
      callId: "call_1" as ToolCallId,
      tainted: false,
      signal: new AbortController().signal,
    });
}

/** The bot's workspace as its root, with the Hub's data dir denied, as `assemble.ts` sets. */
const workspaceFolders = (w: World): SendFolders => ({
  cwd: w.workspace,
  roots: [w.workspace],
  deny: [w.dataDir],
  allow: [w.workspace],
});

describe("OB-31: send_file only sends the bot's own files", () => {
  test("an absolute path, a .. path and a link out of the workspace are all refused, and nothing is stored", async () => {
    const w = await world();
    await symlink(join(w.outside, "secret.txt"), join(w.workspace, "link.txt"));
    const send = sender(w, workspaceFolders(w));
    for (const path of [
      join(w.outside, "secret.txt"),
      "../../../outside/secret.txt",
      "link.txt",
      "/etc/passwd",
    ]) {
      const out = await send([path]);
      expect(out.status).toBe("error");
      expect(out.output).not.toContain("not the bot's");
    }
    // Zipping a folder doesn't follow the link either.
    const zipped = await send(["."], "all");
    expect(zipped.status).toBe("ok");
    expect(w.storage.attachments.count(w.owner)).toBe(1);
  });

  test("a bot whose folder holds the Hub's data dir still can't send the database or a key, only its workspace", async () => {
    const w = await world();
    // A scoped root above the data dir (say, the owner's home): its own files go, the Hub's don't.
    await writeFile(join(w.root, "notes.txt"), "the owner's notes");
    const send = sender(w, {
      cwd: w.root,
      roots: [w.root],
      deny: [w.dataDir],
      allow: [w.workspace],
    });
    for (const path of ["data/bokybot.db", "data/vault.key", "data"]) {
      const out = await send([path], path === "data" ? "x" : undefined);
      expect(out.status).toBe("error");
    }
    expect(w.storage.attachments.count(w.owner)).toBe(0);
    expect((await send(["notes.txt"])).status).toBe("ok");
    expect((await send(["data/bots/bot_a/workspace/ok.txt"])).status).toBe(
      "ok",
    );
  });

  test("a whole-root zip leaves the Hub's data dir out and keeps the rest", async () => {
    const w = await world();
    await writeFile(join(w.root, "notes.txt"), "the owner's notes");
    const send = sender(w, {
      cwd: w.root,
      roots: [w.root],
      deny: [w.dataDir],
      allow: [w.workspace],
    });
    const out = await send(["."], "everything");
    expect(out.status).toBe("ok");
    const id = out.attachments?.[0]?.id as Parameters<
      typeof w.store.fileFor
    >[0];
    // Zip entry names are stored as plain text, so the bytes show what went in.
    const zip = await Bun.file(w.store.fileFor(id)).text();
    expect(zip).toContain("notes.txt");
    expect(zip).toContain("secret.txt");
    expect(zip).not.toContain("vault.key");
    expect(zip).not.toContain("bokybot.db");
  });
});

describe("OB-31: what is opened is what was checked", () => {
  test("a folder swapped for a link between the check and the open sends nothing from outside", async () => {
    const w = await world();
    const sub = join(w.workspace, "sub");
    await mkdir(sub);
    await writeFile(join(sub, "a.txt"), "the bot's own");
    await writeFile(join(w.outside, "a.txt"), "not the bot's");
    const tool = sendFileTool({
      folders: async () => workspaceFolders(w),
      attachments: w.store,
      maxBytes: 1024 * 1024,
      // After the path was checked, the bot's folder becomes a link to someone else's.
      beforeOpen: async () => {
        await rename(sub, `${sub}.was`);
        await symlink(w.outside, sub);
      },
    });
    const out = await tool.run(
      { paths: ["sub/a.txt"] },
      {
        userId: w.owner,
        bot: { id: "bot_a", userId: w.owner } as Bot,
        callId: "call_1" as ToolCallId,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(out.status).toBe("error");
    expect(out.output).toContain("outside the folders you may send from");
    expect(w.storage.attachments.count(w.owner)).toBe(0);
  });
});

describe("OB-31: a sent file is a download, and only its owner's", () => {
  test("an HTML file is served as an attachment with a sandbox CSP and nosniff, never inline", async () => {
    const w = await world();
    const out = await sender(w, workspaceFolders(w))(["evil.html"]);
    const id = out.attachments?.[0]?.id;
    expect(out.attachments?.[0]?.mediaType).toBe("application/octet-stream");
    const res = await w.app.request(`/api/attachments/${id}`, {
      headers: { cookie: `boky_session=${TOKEN_A}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toStartWith("attachment;");
    expect(res.headers.get("content-disposition")).toContain("evil.html");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("another user's session gets 404 for it, the same as for an id that doesn't exist", async () => {
    const w = await world();
    const out = await sender(w, workspaceFolders(w))(["ok.txt"]);
    const id = out.attachments?.[0]?.id;
    const theirs = await w.app.request(`/api/attachments/${id}`, {
      headers: { cookie: `boky_session=${TOKEN_B}` },
    });
    const none = await w.app.request(
      `/api/attachments/${newId("attachment")}`,
      { headers: { cookie: `boky_session=${TOKEN_B}` } },
    );
    expect(theirs.status).toBe(404);
    expect(none.status).toBe(404);
    expect(await theirs.text()).toBe(await none.text());
  });

  test("a file name can't break out of the content-disposition header", async () => {
    const w = await world();
    const name = 'a"; filename=evil.exe\r\nX-Injected: 1.txt';
    await writeFile(join(w.workspace, "plain.txt"), "x");
    const saved = await w.store.saveFile(w.owner, "call_2" as ToolCallId, {
      source: new Response("x").body as ReadableStream<Uint8Array>,
      size: 1,
      name,
      maxBytes: 10,
    });
    const res = await w.app.request(`/api/attachments/${saved.id}`, {
      headers: { cookie: `boky_session=${TOKEN_A}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-injected")).toBeNull();
    // The quote and the line break are gone: one quoted name, and the UTF-8 form encoded.
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="a_; filename=evil.exe__X-Injected: 1.txt"; filename*=UTF-8''a_%3B%20filename%3Devil.exe__X-Injected%3A%201.txt`,
    );
  });

  test("a device can't upload a file of the widened types: its uploads stay media", async () => {
    const w = await world();
    const conn = {
      identity: { deviceId: "dev_x" as DeviceId },
      closed: false,
    } as unknown as NodeConnection;
    const data = Buffer.from("<html></html>");
    await expect(
      w.store.put(
        conn,
        {
          callId: newId("toolCall"),
          chunk: 0,
          data: data.toString("base64"),
          last: true,
          mediaType: "application/octet-stream",
          size: data.length,
        },
        () => true,
      ),
    ).rejects.toThrow("unsupported media type");
  });
});
