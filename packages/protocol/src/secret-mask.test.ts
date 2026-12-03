import { describe, expect, test } from "bun:test";
import {
  createSecretMasker,
  maskSecret,
  maskSecrets,
  mentionsSudo,
  SECRET_MASK,
} from "./secret-mask.ts";

const M = SECRET_MASK;

describe("maskSecret (OB-95)", () => {
  test("masks every occurrence, byte for byte", () => {
    expect(maskSecret("a hunter2 b hunter2", "hunter2")).toBe(`a ${M} b ${M}`);
    expect(maskSecret("nothing here", "hunter2")).toBe("nothing here");
    expect(maskSecret("text", "")).toBe("text");
  });

  test("is case-insensitive", () => {
    expect(maskSecret("HUNTER2 and Hunter2", "hunter2")).toBe(`${M} and ${M}`);
  });

  test("spans line breaks, wraps and cursor movement between characters", () => {
    expect(maskSecret("x hun\r\nter2 y", "hunter2")).toBe(`x ${M} y`);
    expect(maskSecret("hu\nnt\rer2", "hunter2")).toBe(M);
    // A terminal's wrap: cursor moves (CSI) and save/restore (ESC 7 / ESC 8).
    expect(maskSecret("hunt\x1b[2;1Her2", "hunter2")).toBe(M);
    expect(maskSecret("hun\x1b7\x1b8ter2", "hunter2")).toBe(M);
    expect(maskSecret("hun\x1b[?25lter2", "hunter2")).toBe(M);
  });

  test("leaves separators outside a match alone, and doesn't match across other text", () => {
    expect(maskSecret("\r\nhunter2\r\n", "hunter2")).toBe(`\r\n${M}\r\n`);
    expect(maskSecret("hun ter2", "hunter2")).toBe("hun ter2");
    expect(maskSecret("hunte", "hunter2")).toBe("hunte");
  });

  test("maskSecrets masks the longest first", () => {
    expect(maskSecrets("abcdef abc", ["abc", "abcdef"])).toBe(`${M} ${M}`);
  });
});

describe("createSecretMasker (OB-95)", () => {
  const run = (secret: string, chunks: string[]) => {
    const m = createSecretMasker(secret);
    const out = chunks.map((c) => m.push(c));
    return { out, all: out.join("") + m.end() };
  };

  test("catches a secret split across chunks, and never emits a byte of it", () => {
    const { out, all } = run("hunter2", ["xx hu", "nT", "\r\n", "er2 yy"]);
    expect(all).toBe(`xx ${M} yy`);
    for (const o of out) expect(o.replace(M, "")).not.toMatch(/[hunter2]/i);
  });

  test("a two-character secret split at every boundary", () => {
    expect(run("ab", ["xxa", "byy"]).all).toBe(`xx${M}yy`);
    expect(run("ab", ["a", "", "b"]).all).toBe(M);
  });

  test("a held prefix that turns out not to be the secret is released", () => {
    expect(run("hunter2", ["say hun", "gry"]).all).toBe("say hungry");
    expect(run("hunter2", ["tail hun"]).all).toBe("tail hun");
  });

  test("an escape cut in half at a chunk boundary is held, not mistaken", () => {
    expect(run("hunter2", ["hun\x1b", "[1Cter2"]).all).toBe(M);
  });
});

describe("mentionsSudo (OB-95)", () => {
  test("a sudo word anywhere in the line", () => {
    for (const c of [
      "sudo apt update",
      "/usr/bin/sudo -v",
      "echo x && sudo systemctl restart y",
      "FOO=1 sudo -E make install",
      ": sudo",
    ]) {
      expect(mentionsSudo(c)).toBe(true);
    }
  });

  test("not a word inside another one", () => {
    for (const c of ["pseudo", "sudoku", "ls -la", "echo sudoers_x"]) {
      expect(mentionsSudo(c)).toBe(false);
    }
  });
});
