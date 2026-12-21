import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBuiltinRecipeDir } from "./capabilities/recipes/builtin/index.ts";
import { CHILD_ENV_ALLOW } from "./child-env.ts";
import { loadConfig } from "./config.ts";
import { createApp } from "./http.ts";
import { createLogger } from "./log.ts";
import { resolveRequirementsUrl } from "./memory/recall/mnemosyne-install.ts";
import { resolvePlatformDir } from "./memory/wiki/store.ts";
import { resolveBundledRegistryFile } from "./registry/index.ts";
import { extractRuntimeMode } from "./runtime-cli.ts";
import { isCompiledRuntime } from "./runtimes/mcp.ts";
import { goKeyReadArgs, runReadGoKey } from "./runtimes/opencode-usage.ts";
import { resolveBundledSkillsDir } from "./skills/install.ts";
import { createUiServer } from "./static.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("runtime-cli mode dispatch", () => {
  test("extracts and strips --boky-mode=... from argv and clears BOKY_BIN_MODE", () => {
    const argv = [
      "bokybot-runtime",
      "entry",
      "--boky-mode=hub",
      "--check-migrations",
    ];
    const env: Record<string, string | undefined> = { BOKY_BIN_MODE: "node" };
    expect(extractRuntimeMode(argv, env)).toBe("hub");
    expect(argv).toEqual(["bokybot-runtime", "entry", "--check-migrations"]);
    expect(env.BOKY_BIN_MODE).toBeUndefined();
  });

  test("falls back to BOKY_BIN_MODE and then node by default", () => {
    const env1: Record<string, string | undefined> = { BOKY_BIN_MODE: "mcp" };
    expect(extractRuntimeMode(["bin", "entry"], env1)).toBe("mcp");
    expect(env1.BOKY_BIN_MODE).toBeUndefined();

    const env2: Record<string, string | undefined> = {};
    expect(extractRuntimeMode(["bin", "entry", "--self-check"], env2)).toBe(
      "node",
    );
  });
});

describe("read-only BOKY_RESOURCES_DIR resolution", () => {
  test("all 5 Hub asset resolvers and HubConfig honor BOKY_RESOURCES_DIR", () => {
    const resDir = resolve("/opt/bokybot/resources/hub");
    const env = { BOKY_RESOURCES_DIR: resDir };

    expect(resolveBundledSkillsDir(env)).toBe(join(resDir, "skills"));
    expect(
      resolveBundledSkillsDir({
        BOKY_RESOURCES_DIR: resDir,
        BOKY_BUNDLED_SKILLS_DIR: "/custom/skills",
      }),
    ).toBe(resolve("/custom/skills"));
    expect(fileURLToPath(resolvePlatformDir(env)).replace(/[/\\]+$/, "")).toBe(
      join(resDir, "platform"),
    );
    expect(resolveBundledRegistryFile(env)).toBe(
      join(resDir, "registry", "index.json"),
    );
    expect(resolveBuiltinRecipeDir(env)).toBe(join(resDir, "recipes"));
    expect(fileURLToPath(resolveRequirementsUrl(env))).toBe(
      join(resDir, "mnemosyne.requirements.txt"),
    );

    const cfg = loadConfig({ BOKY_RESOURCES_DIR: resDir });
    expect(cfg.resourcesDir).toBe(resDir);
  });
});

describe("compiled runtime helpers & desktop boot nonce", () => {
  test("detects compiled Bun virtual filesystem URLs across POSIX and Windows", () => {
    expect(isCompiledRuntime("file:///$bunfs/root/bokybot-runtime", {})).toBe(
      true,
    );
    expect(
      isCompiledRuntime("file:///B:/~BUN/root/bokybot-runtime.exe", {}),
    ).toBe(true);
    expect(
      isCompiledRuntime("file:///home/user/packages/hub/src/runtimes/mcp.ts", {
        BOKY_COMPILED_RUNTIME: "1",
      }),
    ).toBe(true);
    expect(
      isCompiledRuntime(
        "file:///home/user/packages/hub/src/runtimes/mcp.ts",
        {},
      ),
    ).toBe(false);
  });

  test("goKeyReadArgs switches to --boky-mode=opencode-go-key when compiled", () => {
    const compiledArgs = goKeyReadArgs(
      "/usr/bin/bwrap",
      "/app/bokybot-runtime",
      "/h",
      {
        compiled: true,
      },
    );
    expect(compiledArgs.slice(-2)).toEqual([
      "/app/bokybot-runtime",
      "--boky-mode=opencode-go-key",
    ]);
    expect(compiledArgs).not.toContain("-e");

    const devArgs = goKeyReadArgs("/usr/bin/bwrap", "/usr/bin/bun", "/h", {
      compiled: false,
    });
    expect(devArgs).toContain("-e");
  });

  test("runReadGoKey reads opencode-go key from auth.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-oc-gokey-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "auth.json"),
      JSON.stringify({ "opencode-go": { key: "go-test-key-1234567890" } }),
    );
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
      );
      return true;
    }) as typeof process.stdout.write;
    try {
      runReadGoKey(dir);
    } finally {
      process.stdout.write = origWrite;
    }
    expect(JSON.parse(chunks.join(""))).toEqual({
      key: "go-test-key-1234567890",
    });
  });

  test("CHILD_ENV_ALLOW includes Windows system env vars", () => {
    for (const key of [
      "SystemRoot",
      "SYSTEMDRIVE",
      "WINDIR",
      "COMSPEC",
      "PATHEXT",
      "TEMP",
      "TMP",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
    ]) {
      expect(CHILD_ENV_ALLOW).toContain(key);
    }
  });

  test("/healthz returns x-boky-boot-id only when BOKY_DESKTOP_BOOT_ID is set", async () => {
    const app = createApp({
      logger: createLogger({ level: "error" }),
      ui: createUiServer(tmpdir()),
      policy: () => ({ origins: new Set(), hosts: null }),
      upgrade: () => false,
    });
    const prev = process.env.BOKY_DESKTOP_BOOT_ID;
    try {
      delete process.env.BOKY_DESKTOP_BOOT_ID;
      const resUnset = await app.request("/healthz");
      expect(resUnset.status).toBe(200);
      expect(resUnset.headers.get("x-boky-boot-id")).toBeNull();

      process.env.BOKY_DESKTOP_BOOT_ID = "boot-nonce-abc123";
      const resSet = await app.request("/healthz");
      expect(resSet.status).toBe(200);
      expect(resSet.headers.get("x-boky-boot-id")).toBe("boot-nonce-abc123");
    } finally {
      if (prev === undefined) delete process.env.BOKY_DESKTOP_BOOT_ID;
      else process.env.BOKY_DESKTOP_BOOT_ID = prev;
    }
  });
});
