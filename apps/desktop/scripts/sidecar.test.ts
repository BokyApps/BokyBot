import { describe, expect, test } from "bun:test";
import { sidecarFileName } from "./sidecar.ts";

describe("the sidecar's file name", () => {
  test("carries the target triple, the way Tauri names it", () => {
    expect(sidecarFileName("x86_64-unknown-linux-gnu", "linux")).toBe(
      "bokybot-node-x86_64-unknown-linux-gnu",
    );
  });

  test("ends in .exe on Windows, as Tauri expects there", () => {
    expect(sidecarFileName("x86_64-pc-windows-msvc", "win32")).toBe(
      "bokybot-node-x86_64-pc-windows-msvc.exe",
    );
  });
});
