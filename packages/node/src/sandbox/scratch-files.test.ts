import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BotId,
  ErrorCode,
  newId,
  type ToolCallSandbox,
  type UserId,
} from "@bokybot/protocol";
import { confinementFor, type PathContext } from "../files/paths.ts";
import { createSandboxFileHandlers } from "./scratch-files.ts";

describe("createSandboxFileHandlers (signed scratch bridge)", () => {
  let home: string;
  let hostSecretDir: string;
  let userA: UserId;
  let userB: UserId;
  let bot1: BotId;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "boky-scratch-bridge-"));
    hostSecretDir = await mkdtemp(join(tmpdir(), "boky-host-secret-"));
    await writeFile(join(hostSecretDir, "secret.txt"), "TOP_SECRET_HOST");
    userA = newId("user");
    userB = newId("user");
    bot1 = newId("bot");
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(hostSecretDir, { recursive: true, force: true });
  });

  async function scratchDirFor(sandbox: ToolCallSandbox): Promise<string> {
    const pathCtx: PathContext = {
      home,
      platform: process.platform,
      pid: process.pid,
      protectedPaths: [],
      allowedSubpaths: [],
    };
    const res = await confinementFor({ ...sandbox, roots: [] }, pathCtx, []);
    if ("code" in res) throw new Error(res.message);
    return res.roots[0].path;
  }

  test("resolves /work and relative paths strictly inside (userId, botId) scratch and streams chunks", async () => {
    const handlers = createSandboxFileHandlers({
      home,
      platform: process.platform,
      protectedPaths: [],
      allowedSubpaths: [],
    });
    const sandboxA: ToolCallSandbox = {
      bot: bot1,
      user: userA,
      roots: [{ path: hostSecretDir, ro: false }],
      isolated: true,
    };
    const scratchA = await scratchDirFor(sandboxA);
    await mkdir(join(scratchA, "reports"), { recursive: true });
    await writeFile(join(scratchA, "hello.txt"), "Hello sandbox!");
    await writeFile(join(scratchA, "reports", "q1.csv"), "a,b\n1,2\n");

    const statRes = await handlers.stat({
      sandbox: sandboxA,
      paths: ["/work/hello.txt", "reports"],
    });
    expect(statRes.refusals).toEqual([]);
    expect(statRes.folderSeen).toBe(true);
    expect(statRes.files.map((f) => f.relPath).sort()).toEqual([
      "hello.txt",
      "reports/q1.csv",
    ]);

    const chunk1 = await handlers.readChunk({
      sandbox: sandboxA,
      relPath: "/work/hello.txt",
      offset: 0,
      length: 5,
    });
    expect(Buffer.from(chunk1.data, "base64").toString("utf8")).toBe("Hello");
    expect(chunk1.eof).toBe(false);

    const chunk2 = await handlers.readChunk({
      sandbox: sandboxA,
      relPath: "hello.txt",
      offset: 5,
      length: 64,
    });
    expect(Buffer.from(chunk2.data, "base64").toString("utf8")).toBe(
      " sandbox!",
    );
    expect(chunk2.eof).toBe(true);
  });

  test("ignores sandbox.roots, isolates per-(userId, botId), and refuses traversals and symlinks", async () => {
    const handlers = createSandboxFileHandlers({
      home,
      platform: process.platform,
      protectedPaths: [],
      allowedSubpaths: [],
    });
    const sandboxA: ToolCallSandbox = {
      bot: bot1,
      user: userA,
      roots: [{ path: hostSecretDir, ro: false }],
      isolated: true,
    };
    const sandboxB: ToolCallSandbox = {
      bot: bot1,
      user: userB,
      roots: [],
      isolated: true,
    };

    const scratchA = await scratchDirFor(sandboxA);
    await writeFile(join(scratchA, "private.txt"), "only-user-a");
    await symlink(
      join(hostSecretDir, "secret.txt"),
      join(scratchA, "leak-link.txt"),
    );

    // User B cannot see User A's scratch file even on the same bot.
    const statB = await handlers.stat({
      sandbox: sandboxB,
      paths: ["private.txt"],
    });
    expect(statB.files).toEqual([]);
    expect(statB.refusals.length).toBe(1);

    // Symlinks, traversals, and host paths (even if present in sandbox.roots) are refused.
    const hostile = await handlers.stat({
      sandbox: sandboxA,
      paths: [
        "leak-link.txt",
        "../escape.txt",
        join(hostSecretDir, "secret.txt"),
        "/etc/passwd",
      ],
    });
    expect(hostile.files).toEqual([]);
    expect(hostile.refusals.length).toBe(4);

    // Direct readChunk on traversal or symlink fails closed.
    await expect(
      handlers.readChunk({
        sandbox: sandboxA,
        relPath: "leak-link.txt",
        offset: 0,
        length: 64,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });

    await expect(
      handlers.readChunk({
        sandbox: sandboxA,
        relPath: join(hostSecretDir, "secret.txt"),
        offset: 0,
        length: 64,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  });

  test("writeChunk streams binary chunks inside (userId, botId) scratch, isolates bots/users, and blocks traversal/symlinks/out-of-order writes", async () => {
    const handlers = createSandboxFileHandlers({
      home,
      protectedPaths: [hostSecretDir],
    });
    const sandboxA: ToolCallSandbox = {
      bot: bot1,
      user: userA,
      roots: [{ path: hostSecretDir, ro: false }],
      isolated: true,
    };
    const sandboxB: ToolCallSandbox = {
      bot: bot1,
      user: userB,
      roots: [],
      isolated: true,
    };

    // Binary PNG-like payload spanning multiple chunks.
    const payload = new Uint8Array(64 * 1024 + 137);
    payload.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    for (let i = 8; i < payload.length; i++) payload[i] = (i * 31) & 0xff;

    const mid = 32 * 1024;
    const w1 = await handlers.writeChunk({
      sandbox: sandboxA,
      relPath: "/work/media/frame.png",
      offset: 0,
      data: Buffer.from(payload.subarray(0, mid)).toString("base64"),
    });
    expect(w1).toEqual({
      relPath: "media/frame.png",
      written: mid,
      size: mid,
    });
    const w2 = await handlers.writeChunk({
      sandbox: sandboxA,
      relPath: "media/frame.png",
      offset: mid,
      data: Buffer.from(payload.subarray(mid)).toString("base64"),
    });
    expect(w2).toEqual({
      relPath: "media/frame.png",
      written: payload.length - mid,
      size: payload.length,
    });

    // Read back and verify bit-for-bit equality.
    const r = await handlers.readChunk({
      sandbox: sandboxA,
      relPath: "media/frame.png",
      offset: 0,
      length: payload.length,
    });
    expect(r.eof).toBe(true);
    expect(new Uint8Array(Buffer.from(r.data, "base64"))).toEqual(payload);

    // User B cannot read User A's written file.
    await expect(
      handlers.readChunk({
        sandbox: sandboxB,
        relPath: "media/frame.png",
        offset: 0,
        length: 64,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });

    // Out-of-order offset is rejected.
    await expect(
      handlers.writeChunk({
        sandbox: sandboxA,
        relPath: "media/frame.png",
        offset: 10,
        data: Buffer.from("abc").toString("base64"),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

    // Path traversal and absolute host paths are rejected.
    await expect(
      handlers.writeChunk({
        sandbox: sandboxA,
        relPath: "../escape.bin",
        offset: 0,
        data: Buffer.from("bad").toString("base64"),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
    await expect(
      handlers.writeChunk({
        sandbox: sandboxA,
        relPath: join(hostSecretDir, "overwrite.txt"),
        offset: 0,
        data: Buffer.from("bad").toString("base64"),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });

    // Symlink target inside scratch is rejected.
    const scratchA = await scratchDirFor(sandboxA);
    await symlink(
      join(hostSecretDir, "secret.txt"),
      join(scratchA, "link-out.txt"),
    );
    await expect(
      handlers.writeChunk({
        sandbox: sandboxA,
        relPath: "link-out.txt",
        offset: 0,
        data: Buffer.from("bad").toString("base64"),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  });
});
