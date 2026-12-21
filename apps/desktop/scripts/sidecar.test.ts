import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compileArgs,
  EXTERNAL_PACKAGES,
  parseSidecarArgs,
  REPO,
  sidecarFileName,
  stageHubResources,
} from "./sidecar.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("the sidecar's file name", () => {
  test("carries the target triple, the way Tauri names it", () => {
    expect(sidecarFileName("x86_64-unknown-linux-gnu", "linux")).toBe(
      "bokybot-runtime-x86_64-unknown-linux-gnu",
    );
    expect(sidecarFileName("aarch64-apple-darwin", "darwin")).toBe(
      "bokybot-runtime-aarch64-apple-darwin",
    );
  });

  test("ends in .exe on Windows or for Windows target triples", () => {
    expect(sidecarFileName("x86_64-pc-windows-msvc", "win32")).toBe(
      "bokybot-runtime-x86_64-pc-windows-msvc.exe",
    );
    expect(sidecarFileName("x86_64-pc-windows-msvc", "linux")).toBe(
      "bokybot-runtime-x86_64-pc-windows-msvc.exe",
    );
  });
});

describe("sidecar CLI flags and compile arguments", () => {
  test("parses target, bun-target, and skip flags", () => {
    expect(
      parseSidecarArgs([
        "--target",
        "aarch64-apple-darwin",
        "--bun-target=bun-darwin-arm64",
        "--skip-ui-build",
        "--skip-smoke",
      ]),
    ).toEqual({
      target: "aarch64-apple-darwin",
      bunTarget: "bun-darwin-arm64",
      skipUiBuild: true,
      skipSmoke: true,
    });
    expect(() => parseSidecarArgs(["--target"])).toThrow();
    expect(() => parseSidecarArgs(["--bun-target="])).toThrow();
    expect(() => parseSidecarArgs(["--bogus"])).toThrow();
  });

  test("compileArgs disables autoloading dotenv/bunfig and bundles runtime-cli + grep-worker", () => {
    const args = compileArgs({
      outFile: "/tmp/bokybot-runtime-x86_64-unknown-linux-gnu",
      bunTarget: "bun-linux-x64",
      wasmFiles: [
        "packages/node/src/files/wasm/simd.wasm",
        "packages/node/src/files/wasm/nosimd.wasm",
      ],
    });
    expect(args).toContain("--compile");
    expect(args).toContain("--no-compile-autoload-dotenv");
    expect(args).toContain("--no-compile-autoload-bunfig");
    expect(args).toContain("--root");
    expect(args).toContain("packages/node/src/files");
    expect(args).toContain("--target");
    expect(args).toContain("bun-linux-x64");
    for (const pkg of EXTERNAL_PACKAGES) {
      expect(args).toContain(pkg);
    }
    expect(args).toContain("packages/hub/src/runtime-cli.ts");
    expect(args).toContain("packages/node/src/files/grep-worker.ts");
    expect(args).toContain("packages/node/src/files/wasm/simd.wasm");
  });
});

describe("stageHubResources", () => {
  test("stages UI, skills, platform wiki, registry, recipes, mnemosyne requirements, and WASM notices", () => {
    const uiDist = join(REPO, "packages", "ui", "dist");
    const createdStubUi = !existsSync(join(uiDist, "index.html"));
    if (createdStubUi) {
      mkdirSync(uiDist, { recursive: true });
      writeFileSync(
        join(uiDist, "index.html"),
        "<!doctype html><title>test</title>",
      );
    }
    const out = mkdtempSync(join(tmpdir(), "boky-stage-res-"));
    tempDirs.push(out);
    try {
      stageHubResources(REPO, out);
      expect(existsSync(join(out, "ui", "index.html"))).toBe(true);
      expect(existsSync(join(out, "registry", "index.json"))).toBe(true);
      expect(existsSync(join(out, "mnemosyne.requirements.txt"))).toBe(true);
      expect(existsSync(join(out, "wasm", "THIRD_PARTY_LICENSES.md"))).toBe(
        true,
      );
      expect(existsSync(join(out, "platform", "bokybot-overview.md"))).toBe(
        true,
      );
      expect(existsSync(join(out, "recipes", "brave-search.json"))).toBe(true);
      expect(existsSync(join(out, "recipes", "index.ts"))).toBe(false);
      expect(existsSync(join(out, "skills", "git-workflows", "SKILL.md"))).toBe(
        true,
      );
    } finally {
      if (createdStubUi) {
        rmSync(uiDist, { recursive: true, force: true });
      }
    }
  });
});
