import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lock from "./cliproxy.lock.json";
import {
  CLIPROXY_VERSION,
  cliProxyCommand,
  cliProxyHome,
  cliProxyPlatform,
  installCliProxy,
} from "./install.ts";

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  dirs = [];
});
const tempDir = async () => {
  const d = await mkdtemp(join(tmpdir(), "boky-cliproxy-install-"));
  dirs.push(d);
  return d;
};

async function archive(files: Record<string, string>) {
  return new Bun.Archive(files, { compress: "gzip" }).bytes();
}

/** Pins naming `bytes` as the linux-x64 asset. */
const pinning = (bytes: Uint8Array) => ({
  ...lock.assets,
  "linux-x64": {
    file: lock.assets["linux-x64"].file,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  },
});

/** A fetch serving `bytes`, pretending they are the pinned linux-x64 asset. */
function serving(bytes: Uint8Array, seen: string[] = []) {
  return async (url: string) => {
    seen.push(url);
    return new Response(new Uint8Array(bytes));
  };
}

describe("OB-25 CLIProxyAPI pinned install", () => {
  test("only Linux x64 and arm64 have a pinned build", () => {
    expect(cliProxyPlatform("linux", "x64")).toBe("linux-x64");
    expect(cliProxyPlatform("linux", "arm64")).toBe("linux-arm64");
    expect(cliProxyPlatform("darwin", "arm64")).toBeNull();
    expect(cliProxyPlatform("linux", "ia32")).toBeNull();
  });

  test("the pins are the static no-plugin builds of one release", () => {
    for (const asset of Object.values(lock.assets)) {
      expect(asset.file).toContain(`_${CLIPROXY_VERSION}_`);
      expect(asset.file).toEndWith("_no-plugin.tar.gz");
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test("an archive whose hash isn't the pinned one is refused and leaves nothing to run", async () => {
    const dataDir = await tempDir();
    const bytes = await archive({ "cli-proxy-api": "binary", LICENSE: "MIT" });
    const seen: string[] = [];
    const out = await installCliProxy({
      dataDir,
      platform: "linux-x64",
      fetch: serving(bytes, seen),
    });
    expect(out).toEqual({
      ok: false,
      reason: "the CLIProxyAPI archive failed its hash check",
    });
    expect(seen).toEqual([
      `https://github.com/router-for-me/CLIProxyAPI/releases/download/v${CLIPROXY_VERSION}/${lock.assets["linux-x64"].file}`,
    ]);
    expect(
      await cliProxyCommand({ dataDir, platform: "linux-x64" }),
    ).toBeNull();
  });

  test("a matching archive installs only the binary (0700) and its LICENSE, once", async () => {
    const dataDir = await tempDir();
    const bytes = await archive({
      "cli-proxy-api": "binary",
      LICENSE: "MIT License",
      "README.md": "readme",
      "../escape": "x",
    });
    const pins = pinning(bytes);
    {
      const out = await installCliProxy({
        dataDir,
        platform: "linux-x64",
        pins,
        fetch: serving(bytes),
      });
      const home = cliProxyHome(dataDir);
      expect(out).toEqual({ ok: true, installed: true, bin: home.bin });
      expect((await stat(home.bin)).mode & 0o777).toBe(0o700);
      expect(await Bun.file(home.license).text()).toBe("MIT License");
      expect((await readdir(home.versionDir)).sort()).toEqual([
        "LICENSE",
        "cli-proxy-api",
        "installed.json",
      ]);
      expect(await Bun.file(join(dataDir, "escape")).exists()).toBe(false);
      expect(await Bun.file(join(home.dir, "escape")).exists()).toBe(false);
      // Already there: no download.
      const again = await installCliProxy({
        dataDir,
        platform: "linux-x64",
        pins,
        fetch: async () => {
          throw new Error("must not download again");
        },
      });
      expect(again).toEqual({ ok: true, installed: false, bin: home.bin });
      // The real pins don't match what was installed, so it doesn't count as installed.
      expect(
        await cliProxyCommand({ dataDir, platform: "linux-x64" }),
      ).toBeNull();
    }
  });

  test("an archive without the binary is refused", async () => {
    const dataDir = await tempDir();
    const bytes = await archive({ LICENSE: "MIT" });
    const out = await installCliProxy({
      dataDir,
      platform: "linux-x64",
      pins: pinning(bytes),
      fetch: serving(bytes),
    });
    expect(out).toEqual({
      ok: false,
      reason: "the CLIProxyAPI archive is invalid",
    });
  });

  test("an operator's binary is used as is, and nothing is downloaded", async () => {
    const dataDir = await tempDir();
    const out = await installCliProxy({
      dataDir,
      bin: "/opt/cliproxy/cli-proxy-api",
      fetch: async () => {
        throw new Error("must not download");
      },
    });
    expect(out).toEqual({
      ok: true,
      installed: false,
      bin: "/opt/cliproxy/cli-proxy-api",
    });
  });

  test("a host with no pinned build is told so, without a download", async () => {
    const dataDir = await tempDir();
    const out = await installCliProxy({
      dataDir,
      platform: null,
      fetch: async () => {
        throw new Error("must not download");
      },
    });
    expect(out.ok).toBe(false);
  });
});
