import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BotId,
  ErrorCode,
  MAX_FILE_TRANSFER_BYTES,
  SANDBOX_FILE_CHUNK_BYTES,
  type ToolCallSandbox,
  type UserId,
} from "@bokybot/protocol";
import { createFileTransferHandlers } from "./transfer.ts";

describe("createFileTransferHandlers (binary-safe device transfer)", () => {
  let root: string;
  let home: string;
  let protectedDir: string;
  let scopedRw: string;
  let scopedRo: string;
  const botId = "bot_scorsese01" as BotId;
  const userId = "usr_owner00001" as UserId;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "boky-transfer-"));
    home = join(root, "home");
    protectedDir = join(root, "protected");
    scopedRw = join(home, "allowed-rw");
    scopedRo = join(home, "allowed-ro");
    await mkdir(join(home, "Pictures"), { recursive: true });
    await mkdir(join(home, ".ssh"), { recursive: true });
    await mkdir(protectedDir, { recursive: true });
    await mkdir(scopedRw, { recursive: true });
    await mkdir(scopedRo, { recursive: true });
    await writeFile(join(home, ".ssh", "id_ed25519"), "SECRET-KEY");
    await writeFile(join(protectedDir, "node.key"), "NODE-KEY");
    await writeFile(join(scopedRo, "ref.bin"), new Uint8Array([1, 2, 3, 4]));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("streams multi-chunk binary PNG/video bytes intact in both readChunk and writeChunk", async () => {
    const handlers = createFileTransferHandlers({
      home,
      protectedPaths: [protectedDir],
    });
    // 600 KB binary payload (> 2 chunks of 256 KB).
    const payload = new Uint8Array(600 * 1024 + 42);
    payload.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    for (let i = 8; i < payload.length; i++) payload[i] = (i * 73 + 19) & 0xff;
    const srcPath = join(home, "Pictures", "selfie-still.png");
    await writeFile(srcPath, payload);

    // Read in chunks via readChunk.
    const parts: Uint8Array[] = [];
    let offset = 0;
    let totalSize = 0;
    for (;;) {
      const chunk = await handlers.readChunk({
        path: "~/Pictures/selfie-still.png",
        offset,
        length: SANDBOX_FILE_CHUNK_BYTES,
      });
      expect(chunk.name).toBe("selfie-still.png");
      totalSize = chunk.size;
      const bytes = new Uint8Array(Buffer.from(chunk.data, "base64"));
      parts.push(bytes);
      offset += bytes.byteLength;
      if (chunk.eof) break;
    }
    expect(totalSize).toBe(payload.length);
    const reassembled = Buffer.concat(parts);
    expect(new Uint8Array(reassembled)).toEqual(payload);

    // Write back in chunks via writeChunk into a new nested folder.
    let writeOffset = 0;
    for (const part of parts) {
      const res = await handlers.writeChunk({
        path: "~/Pictures/X profile/avatar.png",
        offset: writeOffset,
        data: Buffer.from(part).toString("base64"),
      });
      writeOffset += part.byteLength;
      expect(res.written).toBe(part.byteLength);
      expect(res.size).toBe(writeOffset);
    }
    const written = new Uint8Array(
      await readFile(join(home, "Pictures", "X profile", "avatar.png")),
    );
    expect(written).toEqual(payload);
  });

  test("rejects symlinks, protected paths (.ssh, node config), directories, and oversized transfers", async () => {
    const handlers = createFileTransferHandlers({
      home,
      protectedPaths: [protectedDir],
    });
    const linkFile = join(home, "Pictures", "sneaky.png");
    await symlink(join(home, ".ssh", "id_ed25519"), linkFile);
    const linkDir = join(home, "Pictures", "sneaky-dir");
    await symlink(protectedDir, linkDir);

    // Protected paths & symlinks blocked on read.
    await expect(
      handlers.readChunk({ path: "~/.ssh/id_ed25519", offset: 0, length: 64 }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
    await expect(
      handlers.readChunk({
        path: join(protectedDir, "node.key"),
        offset: 0,
        length: 64,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
    await expect(
      handlers.readChunk({ path: linkFile, offset: 0, length: 64 }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
    await expect(
      handlers.readChunk({
        path: join(home, "Pictures"),
        offset: 0,
        length: 64,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });

    // Protected paths, symlink targets, symlinked parent dirs, and oversized offset blocked on write.
    await expect(
      handlers.writeChunk({
        path: "~/.ssh/authorized_keys",
        offset: 0,
        data: Buffer.from("bad").toString("base64"),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
    await expect(
      handlers.writeChunk({
        path: linkFile,
        offset: 0,
        data: Buffer.from("bad").toString("base64"),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
    await expect(
      handlers.writeChunk({
        path: join(linkDir, "pwn.txt"),
        offset: 0,
        data: Buffer.from("bad").toString("base64"),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
    await expect(
      handlers.writeChunk({
        path: "~/Pictures/huge.bin",
        offset: MAX_FILE_TRANSFER_BYTES,
        data: Buffer.from("x").toString("base64"),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  });

  test("enforces scoped roots (ro vs rw) and maxSandboxMode ceiling fail-closed", async () => {
    const scopedSandbox: ToolCallSandbox = {
      bot: botId,
      user: userId,
      roots: [
        { path: scopedRw, ro: false },
        { path: scopedRo, ro: true },
      ],
    };
    const handlers = createFileTransferHandlers({
      home,
      protectedPaths: [protectedDir],
      maxSandboxMode: "scoped",
    });

    // Unconfined call rejected when device ceiling is scoped.
    await expect(
      handlers.readChunk({
        path: join(scopedRo, "ref.bin"),
        offset: 0,
        length: 64,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });

    // Scoped read inside ro root succeeds.
    const roRead = await handlers.readChunk({
      path: join(scopedRo, "ref.bin"),
      offset: 0,
      length: 64,
      sandbox: scopedSandbox,
    });
    expect(new Uint8Array(Buffer.from(roRead.data, "base64"))).toEqual(
      new Uint8Array([1, 2, 3, 4]),
    );

    // Scoped write inside ro root is refused; write inside rw root succeeds.
    await expect(
      handlers.writeChunk({
        path: join(scopedRo, "mutate.bin"),
        offset: 0,
        data: Buffer.from("no").toString("base64"),
        sandbox: scopedSandbox,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });

    const rwWrite = await handlers.writeChunk({
      path: join(scopedRw, "ok.bin"),
      offset: 0,
      data: Buffer.from("yes").toString("base64"),
      sandbox: scopedSandbox,
    });
    expect(rwWrite.written).toBe(3);

    // Path outside scoped roots is refused.
    await writeFile(join(home, "Pictures", "other.png"), "outside");
    await expect(
      handlers.readChunk({
        path: join(home, "Pictures", "other.png"),
        offset: 0,
        length: 64,
        sandbox: scopedSandbox,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  });
});
