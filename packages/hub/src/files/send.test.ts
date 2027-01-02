import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import type { Bot, ToolCallId, UserId } from "@bokybot/protocol";
import type { HubToolContext } from "../tools/types.ts";
import { type SendFolders, sendFileTool } from "./send.ts";

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  dirs = [];
});

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), "boky-scratch-send-"));
  dirs.push(dir);
  return dir;
}

/** The entries of a zip, read from its central directory and inflated: no unzip needed. */
export function readZip(bytes: Buffer): Record<string, string> {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    const packed = bytes.readUInt32LE(at + 20);
    const nameLen = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLen).toString("utf8");
    const dataAt = local + 30 + bytes.readUInt16LE(local + 26);
    out[name] = inflateRawSync(
      bytes.subarray(dataAt, dataAt + packed),
    ).toString("utf8");
    at += 46 + nameLen;
  }
  return out;
}

const ctx = (): HubToolContext => ({
  userId: "usr_a" as UserId,
  bot: { id: "bot_a", userId: "usr_a" } as Bot,
  callId: "call_1" as ToolCallId,
  tainted: false,
  signal: new AbortController().signal,
});

/** A tool over `folders`, keeping what it stored, bytes and all. */
function setup(folders: SendFolders | null, maxBytes = 1024 * 1024) {
  const saved: { name: string; size: number; bytes: Buffer }[] = [];
  const tool = sendFileTool({
    folders: async () => folders,
    maxBytes,
    attachments: {
      async saveFile(_userId, _callId, file) {
        const bytes = Buffer.from(
          await new Response(file.source).arrayBuffer(),
        );
        expect(bytes.length).toBe(file.size);
        saved.push({ name: file.name, size: file.size, bytes });
        return {
          id: `att_${saved.length}` as never,
          mediaType: "application/octet-stream",
          size: file.size,
          name: file.name,
        };
      },
    },
  });
  return {
    saved,
    send: (args: Record<string, unknown>) => tool.run(args, ctx()),
  };
}

async function bot() {
  const root = await scratch();
  const work = join(root, "work");
  await mkdir(join(work, "site", "css"), { recursive: true });
  await writeFile(join(work, "report.txt"), "the report");
  await writeFile(join(work, "page.html"), "<script>alert(1)</script>");
  await writeFile(join(work, "site", "index.html"), "<h1>hi</h1>");
  await writeFile(join(work, "site", "css", "a.css"), "h1{}");
  await writeFile(join(work, "empty.txt"), "");
  const folders: SendFolders = {
    cwd: work,
    roots: [work],
    deny: [],
    allow: [],
  };
  return { root, work, folders };
}

describe("OB-31 send_file", () => {
  test("a file the bot made reaches the chat as an attachment; the model sees its name and size, never its contents", async () => {
    const b = await bot();
    const h = setup(b.folders);
    const out = await h.send({ paths: ["report.txt"] });
    expect(out.status).toBe("ok");
    expect(out.attachments?.map((a) => a.name)).toEqual(["report.txt"]);
    expect(h.saved[0]?.bytes.toString()).toBe("the report");
    expect(out.output).toContain("report.txt (10 B)");
    expect(out.output).not.toContain("the report");
  });

  test("several files are sent one by one, any type, HTML included", async () => {
    const b = await bot();
    const h = setup(b.folders);
    const out = await h.send({
      paths: ["report.txt", join(b.work, "page.html")],
    });
    expect(out.attachments?.map((a) => a.name)).toEqual([
      "report.txt",
      "page.html",
    ]);
    expect(h.saved[1]?.bytes.toString()).toContain("<script>");
  });

  test("a folder goes as one zip that opens to the same names and bytes", async () => {
    const b = await bot();
    const h = setup(b.folders);
    const out = await h.send({ paths: ["site", "report.txt"], zip: "My site" });
    expect(out.status).toBe("ok");
    expect(out.attachments).toHaveLength(1);
    expect(h.saved[0]?.name).toBe("My site.zip");
    expect(readZip(h.saved[0]?.bytes as Buffer)).toEqual({
      "site/index.html": "<h1>hi</h1>",
      "site/css/a.css": "h1{}",
      "report.txt": "the report",
    });
    expect(out.output).toContain("3 files zipped");
  });

  test("more than eight files are zipped without being asked", async () => {
    const b = await bot();
    const many = [];
    for (let i = 0; i < 9; i++) {
      await writeFile(join(b.work, `f${i}.txt`), `file ${i}`);
      many.push(`f${i}.txt`);
    }
    const h = setup(b.folders);
    const out = await h.send({ paths: many });
    expect(out.attachments).toHaveLength(1);
    expect(h.saved[0]?.name).toBe("files.zip");
    expect(Object.keys(readZip(h.saved[0]?.bytes as Buffer))).toHaveLength(9);
  });

  test("a file over the limit, or an empty one, is refused and nothing is stored", async () => {
    const b = await bot();
    await writeFile(join(b.work, "big.bin"), Buffer.alloc(2048, 1));
    const h = setup(b.folders, 1024);
    const big = await h.send({ paths: ["big.bin"] });
    expect(big.status).toBe("error");
    expect(big.output).toContain("over the 1.0 KB limit");
    const empty = await h.send({ paths: ["empty.txt"] });
    expect(empty.status).toBe("error");
    const zipped = await h.send({ paths: ["big.bin"], zip: "z" });
    expect(zipped.status).toBe("error");
    expect(h.saved).toEqual([]);
  });

  test("a bot with no Hub folders the user can reach sends nothing", async () => {
    const h = setup(null);
    const out = await h.send({ paths: ["x"] });
    expect(out.error?.code).toBe("no_folders");
  });

  test("a missing path is named; the rest still go", async () => {
    const b = await bot();
    const h = setup(b.folders);
    const out = await h.send({ paths: ["nope.txt", "report.txt"] });
    expect(out.status).toBe("ok");
    expect(out.output).toContain("nope.txt: not found");
    expect(h.saved).toHaveLength(1);
  });

  test("links inside a zipped folder are skipped, never followed", async () => {
    const b = await bot();
    const outside = await scratch();
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(join(outside, "secret.txt"), join(b.work, "site", "s.txt"));
    const h = setup(b.folders);
    await h.send({ paths: ["site"] });
    expect(Object.keys(readZip(h.saved[0]?.bytes as Buffer))).not.toContain(
      "site/s.txt",
    );
  });

  test("zipping opens files lazily one by one and rejects a TOCTOU symlink swap mid-zip", async () => {
    const b = await bot();
    const outside = await scratch();
    const secretFile = join(outside, "secret.txt");
    await writeFile(secretFile, "top-secret");
    const many: string[] = [];
    for (let i = 0; i < 20; i++) {
      await writeFile(join(b.work, `item-${i}.txt`), `row-${i}`);
      many.push(`item-${i}.txt`);
    }

    const saved: unknown[] = [];
    let swapped = false;
    const tool = sendFileTool({
      folders: async () => b.folders,
      maxBytes: 1024 * 1024,
      beforeOpen: async (p) => {
        if (!swapped && p.endsWith("item-19.txt")) {
          swapped = true;
          await rm(p);
          await symlink(secretFile, p);
        }
      },
      attachments: {
        async saveFile(_u, _c, file) {
          saved.push(file.name);
          return {
            id: "att_1" as never,
            mediaType: "application/octet-stream",
            size: file.size,
            name: file.name,
          };
        },
      },
    });
    const out = await tool.run({ paths: many }, ctx());
    expect(out.status).toBe("error");
    expect(saved).toEqual([]);
  });

  test("host-mode bots can deliver binary files from their isolated sandbox /work via sandboxFiles bridge without workspace block", async () => {
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42,
    ]);
    const saved: { name: string; bytes: Uint8Array }[] = [];
    const hostBot = {
      id: "bot_scorsese" as Bot["id"],
      userId: "usr_owner" as UserId,
      visibility: "personal" as const,
      allowedDevices: ["dev_asus" as never],
      sandbox: { mode: "host" as const },
    } as unknown as Bot;

    const tool = sendFileTool({
      folders: async () => null,
      sandboxFiles: {
        async stat(userId, bot, paths) {
          expect(userId).toBe(hostBot.userId);
          expect(bot.id).toBe(hostBot.id);
          expect(paths).toEqual(["/work/avatar.png"]);
          return {
            files: [
              {
                relPath: "avatar.png",
                name: "avatar.png",
                size: pngBytes.byteLength,
                mtimeMs: 1_790_000_000_000,
              },
            ],
            folderSeen: false,
            refusals: [],
          };
        },
        readStream() {
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(pngBytes);
              controller.close();
            },
          });
        },
      },
      attachments: {
        async saveFile(_u, _c, file) {
          const chunks: Uint8Array[] = [];
          const reader = file.source.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) chunks.push(value);
          }
          saved.push({ name: file.name, bytes: Buffer.concat(chunks) });
          return {
            id: "att_avatar" as never,
            mediaType: "image/png",
            size: file.size,
            name: file.name,
          };
        },
      },
      maxBytes: 1024 * 1024,
    });

    const out = await tool.run(
      { paths: ["/work/avatar.png"] },
      { ...ctx(), userId: hostBot.userId, bot: hostBot },
    );
    expect(out.status).toBe("ok");
    expect(out.attachments).toHaveLength(1);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.name).toBe("avatar.png");
    expect(new Uint8Array(saved[0]?.bytes ?? [])).toEqual(pngBytes);
  });
});
