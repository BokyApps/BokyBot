import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotId, UserId } from "@bokybot/protocol";
import {
  ownerScratchDir,
  readScratchFileBounded,
  validateScratchPath,
  writeScratchFileAtomic,
} from "./scratch.ts";

const dirs: string[] = [];
const makeDir = () => {
  const d = mkdtempSync(join(tmpdir(), "boky-scratch-test-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("validateScratchPath", () => {
  test("accepts clean relative paths and nested subdirectories", () => {
    expect(validateScratchPath("report.pdf")).toEqual({
      ok: true,
      relPath: "report.pdf",
      segments: ["report.pdf"],
    });
    expect(validateScratchPath("exports/2026/summary-1.json")).toEqual({
      ok: true,
      relPath: "exports/2026/summary-1.json",
      segments: ["exports", "2026", "summary-1.json"],
    });
  });

  test("rejects traversal, absolute paths, dotfiles, backslashes, and control chars", () => {
    const bad = [
      "",
      "/etc/passwd",
      "~/secret.txt",
      "C:evil.txt",
      "../escape.txt",
      "a/../../escape.txt",
      "a/./b.txt",
      "a//b.txt",
      "sub\\evil.txt",
      ".env",
      "dir/.hidden",
      "bad\0name.txt",
      "bad\nname.txt",
      "trailing.",
      "trailing ",
      "a/b/c/d/e/f/g/h/i.txt",
    ];
    for (const candidate of bad) {
      expect(validateScratchPath(candidate).ok).toBe(false);
    }
  });
});

describe("writeScratchFileAtomic & readScratchFileBounded", () => {
  test("atomically writes and reads nested files inside scratch", async () => {
    const root = makeDir();
    const payload = new TextEncoder().encode("hello sandboxed world");
    const written = await writeScratchFileAtomic({
      rootDir: root,
      relPath: "downloads/report.txt",
      bytes: payload,
      maxBytes: 1024,
    });
    expect(written).toEqual({
      ok: true,
      relPath: "downloads/report.txt",
      size: payload.byteLength,
    });
    expect(readFileSync(join(root, "downloads", "report.txt"), "utf8")).toBe(
      "hello sandboxed world",
    );

    const read = await readScratchFileBounded({
      rootDir: root,
      relPath: "downloads/report.txt",
      maxBytes: 1024,
    });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(new TextDecoder().decode(read.bytes)).toBe(
        "hello sandboxed world",
      );
    }
  });

  test("enforces maxBytes on both writes and reads", async () => {
    const root = makeDir();
    const big = new Uint8Array(200);
    const w = await writeScratchFileAtomic({
      rootDir: root,
      relPath: "big.bin",
      bytes: big,
      maxBytes: 100,
    });
    expect(w).toMatchObject({ ok: false, code: "response_too_large" });

    writeFileSync(join(root, "existing.bin"), big);
    const r = await readScratchFileBounded({
      rootDir: root,
      relPath: "existing.bin",
      maxBytes: 100,
    });
    expect(r).toMatchObject({ ok: false, code: "file_too_large" });
  });

  test("fails closed on symlinked parent directory or symlinked target file", async () => {
    const root = makeDir();
    const outside = makeDir();
    const outsideFile = join(outside, "sensitive.txt");
    writeFileSync(outsideFile, "do-not-touch");

    // Symlinked directory pointing outside scratch
    symlinkSync(outside, join(root, "escape-dir"));
    const writeViaDir = await writeScratchFileAtomic({
      rootDir: root,
      relPath: "escape-dir/sensitive.txt",
      bytes: new TextEncoder().encode("pwned"),
      maxBytes: 1024,
    });
    expect(writeViaDir).toMatchObject({
      ok: false,
      code: "path_outside_sandbox",
    });
    expect(readFileSync(outsideFile, "utf8")).toBe("do-not-touch");

    const readViaDir = await readScratchFileBounded({
      rootDir: root,
      relPath: "escape-dir/sensitive.txt",
      maxBytes: 1024,
    });
    expect(readViaDir).toMatchObject({
      ok: false,
      code: "path_outside_sandbox",
    });

    // Symlinked file inside scratch pointing outside
    mkdirSync(join(root, "sub"), { recursive: true });
    symlinkSync(outsideFile, join(root, "sub", "link.txt"));
    const writeViaFile = await writeScratchFileAtomic({
      rootDir: root,
      relPath: "sub/link.txt",
      bytes: new TextEncoder().encode("pwned"),
      maxBytes: 1024,
    });
    expect(writeViaFile).toMatchObject({
      ok: false,
      code: "path_outside_sandbox",
    });
    expect(readFileSync(outsideFile, "utf8")).toBe("do-not-touch");

    const readViaFile = await readScratchFileBounded({
      rootDir: root,
      relPath: "sub/link.txt",
      maxBytes: 1024,
    });
    expect(readViaFile).toMatchObject({
      ok: false,
      code: "path_outside_sandbox",
    });
  });
});

describe("ownerScratchDir", () => {
  test("returns the workspace only for the bot's owner, never for another user", () => {
    const owner = "usr_owner" as UserId;
    const member = "usr_member" as UserId;
    const botId = "bot_sandboxed" as BotId;
    const ws = (id: BotId) => `/data/bots/${id}/workspace`;

    expect(
      ownerScratchDir(ws, { userId: owner, bot: { id: botId, userId: owner } }),
    ).toBe(`/data/bots/${botId}/workspace`);
    expect(
      ownerScratchDir(ws, {
        userId: member,
        bot: { id: botId, userId: owner },
      }),
    ).toBeNull();
    expect(
      ownerScratchDir(undefined, {
        userId: owner,
        bot: { id: botId, userId: owner },
      }),
    ).toBeNull();
  });
});
