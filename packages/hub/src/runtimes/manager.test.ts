import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_MANIFEST_BASE,
  ANTIGRAVITY_TARGETS,
  antigravityArtifact,
  CLAUDE_NATIVE,
  type ClaudeNative,
  CODEX_ASSETS,
  CODEX_CODE_MODE_HOST,
  claudeNativeArtifact,
  codexArtifact,
  npmArtifact,
  parseRuntimeLock,
} from "./lock.ts";
import {
  createRuntimeManager,
  detectLibc,
  type Libc,
  lockTreeReadOnly,
  parseRuntimeVersion,
  type RuntimeCommand,
  RuntimeVerificationError,
  sha256File,
  unlockTree,
} from "./manager.ts";
import realLock from "./runtimes.lock.json";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
const digest = (
  data: Uint8Array | string,
  algorithm = "sha256",
  encoding: "hex" | "base64" = "hex",
) => createHash(algorithm).update(data).digest(encoding);
async function setup(
  platform: keyof typeof CODEX_ASSETS = "linux-x64",
  linked = false,
  libc: Libc | null = "glibc",
) {
  const realDir = await mkdtemp(join(tmpdir(), "df33-"));
  cleanup.push(() =>
    unlockTree(realDir).then(() =>
      rm(realDir, { recursive: true, force: true }),
    ),
  );
  const dataDir = linked ? `${realDir}-link` : realDir;
  if (linked) {
    await symlink(realDir, dataDir);
    cleanup.push(() => rm(dataDir, { force: true }));
  }
  const archive = async (version: string) =>
    new Uint8Array(
      await new Bun.Archive({ [CODEX_ASSETS[platform]]: version }).bytes(),
    );
  const antigravityArchive = async (version: string) =>
    new Uint8Array(await new Bun.Archive({ antigravity: version }).bytes());
  // DF-54: npm's layout, a `package/` dir; from 2.1.248 the main package's bin is a stub.
  const mainTarball = async (version: string) =>
    new Uint8Array(
      await new Bun.Archive({
        "package/package.json": JSON.stringify({ version }),
        "package/bin/claude.exe": "stub",
      }).bytes(),
    );
  const nativeTarball = async (version: string) =>
    new Uint8Array(
      await new Bun.Archive({
        "package/package.json": "{}",
        "package/claude": version,
      }).bytes(),
    );
  // OB-B3: Codex's code-mode host, a separate release asset installed beside it.
  const hostArchive = async (version: string) =>
    new Uint8Array(
      await new Bun.Archive({
        [CODEX_CODE_MODE_HOST[platform]]: `host ${version}`,
      }).bytes(),
    );
  const bytes = await archive("1.0.0");
  const hostBytes = await hostArchive("1.0.0");
  const agyBytes = await antigravityArchive("1.5.0");
  const agyLatestBytes = await antigravityArchive("1.6.0");
  const lock = structuredClone(realLock);
  lock.codex.version = "1.0.0";
  lock.codex.assets[platform].sha256 = digest(bytes);
  lock.codex.assets[platform].codeModeHost.sha256 = digest(hostBytes);
  const sri = (data: Uint8Array) =>
    `sha512-${digest(data, "sha512", "base64")}`;
  const claude = new Map<
    string,
    { main: Uint8Array<ArrayBuffer>; native: Uint8Array<ArrayBuffer> }
  >();
  const claudeVersion = async (version: string) => {
    const pair = {
      main: await mainTarball(version),
      native: await nativeTarball(version),
    };
    claude.set(version, pair);
    return pair;
  };
  const pin = await claudeVersion("1.0.0");
  lock["claude-code"].version = "1.0.0";
  lock["claude-code"].integrity = sri(pin.main);
  for (const plat of CLAUDE_NATIVE)
    lock["claude-code"].native[plat] = sri(pin.native);
  lock.antigravity.version = "1.5.0";
  lock.antigravity.build = "100";
  for (const plat of CLAUDE_NATIVE)
    lock.antigravity.assets[plat].sha512 = digest(agyBytes, "sha512");
  let latest = "1.1.0";
  let latestBytes = await archive(latest);
  let latestHostBytes = await hostArchive(latest);
  let claudeLatest = "1.0.0";
  const agyLatest = "1.5.0";
  let corrupt = false;
  let corruptNative = false;
  let failVersion = false;
  let noHash = false;
  let noNative = false;
  let system = false;
  let status = 200;
  let hang = false;
  let downloads = 0;
  let redirect: string | undefined;
  const urls: string[] = [];
  const calls: { argv: string[]; env: Record<string, string> }[] = [];
  const command: RuntimeCommand = async (argv, { env }) => {
    calls.push({ argv, env });
    if (failVersion && !argv[0]?.includes("/1.0.0/"))
      throw new Error("CANARY-secret-command-error");
    if (argv[0] === "/system/codex") return "codex-cli 0.9.0";
    const path = argv[0];
    if (!path) throw new Error("missing executable");
    if (path.endsWith("claude"))
      return `${await readFile(path, "utf8")} (Claude Code)`;
    if (path.endsWith("antigravity"))
      return `${await readFile(path, "utf8")}-100`;
    return `codex-cli ${await readFile(path, "utf8")}`;
  };
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const value = String(url);
    urls.push(value);
    if (hang)
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted CANARY-header")),
        ),
      );
    if (value.endsWith("releases/latest")) {
      const asset = codexArtifact(
        latest,
        platform,
        digest(latestBytes),
        digest(latestHostBytes),
      );
      return Response.json({
        tag_name: `rust-v${latest}`,
        assets: [
          {
            name: `${CODEX_ASSETS[platform]}.tar.gz`,
            digest: noHash ? null : asset.integrity,
            browser_download_url: asset.url,
          },
          {
            name: `${CODEX_CODE_MODE_HOST[platform]}.tar.gz`,
            digest: noHash ? null : asset.native?.integrity,
            browser_download_url: asset.native?.url,
          },
        ],
      });
    }
    if (
      value.startsWith(`${ANTIGRAVITY_MANIFEST_BASE}/`) &&
      value.endsWith(".json")
    ) {
      const target = (Object.keys(ANTIGRAVITY_TARGETS) as ClaudeNative[]).find(
        (key) => value.endsWith(`/${ANTIGRAVITY_TARGETS[key].manifest}.json`),
      );
      if (!target) return new Response("not found", { status: 404 });
      const data = agyLatest === "1.5.0" ? agyBytes : agyLatestBytes;
      const artifact = antigravityArtifact(
        agyLatest,
        "200",
        target,
        digest(data, "sha512"),
      );
      return Response.json({
        version: agyLatest,
        url: artifact.url,
        sha512: noHash ? "" : digest(data, "sha512"),
      });
    }
    if (value.endsWith("/latest")) {
      const pair = claude.get(claudeLatest);
      if (!pair) throw new Error("no fixture");
      const artifact = npmArtifact(claudeLatest, sri(pair.main));
      return Response.json({
        name: "@anthropic-ai/claude-code",
        version: artifact.version,
        dist: {
          tarball: artifact.url,
          integrity: noHash ? "" : artifact.integrity,
        },
      });
    }
    const meta = value.match(
      /^https:\/\/registry\.npmjs\.org\/@anthropic-ai\/claude-code-([a-z0-9-]+)\/(\d+\.\d+\.\d+)$/,
    );
    if (meta?.[1] && meta[2]) {
      const pair = claude.get(meta[2]);
      if (noNative || !pair) return new Response("not found", { status: 404 });
      const artifact = claudeNativeArtifact(
        meta[2],
        meta[1] as ClaudeNative,
        sri(pair.native),
      );
      return Response.json({
        name: `@anthropic-ai/claude-code-${meta[1]}`,
        version: meta[2],
        dist: { tarball: artifact.url, integrity: artifact.integrity },
      });
    }
    if (redirect && value.startsWith("https://github.com/"))
      return new Response(null, {
        status: 302,
        headers: { location: redirect },
      });
    downloads++;
    if (status !== 200) return new Response("denied", { status });
    if (value.includes("/antigravity-cli/")) {
      if (corrupt) return new Response("corrupt artifact");
      return new Response(
        value.includes("/1.5.0-") ? agyBytes : agyLatestBytes,
      );
    }
    if (value.includes("claude-code")) {
      const version = value.match(/-(\d+\.\d+\.\d+)\.tgz$/)?.[1] ?? "";
      const pair = claude.get(version);
      if (!pair) return new Response("not found", { status: 404 });
      const isNative = value.includes("/claude-code-linux-");
      if (corrupt || (isNative && corruptNative))
        return new Response("corrupt artifact");
      return new Response(isNative ? pair.native : pair.main);
    }
    if (value.includes("codex-code-mode-host"))
      return new Response(
        corrupt
          ? "corrupt artifact"
          : value.includes("rust-v1.0.0")
            ? hostBytes
            : latestHostBytes,
      );
    return new Response(
      corrupt
        ? "corrupt artifact"
        : value.includes("rust-v1.0.0")
          ? bytes
          : latestBytes,
    );
  }) as typeof fetch;
  const logs: { msg: string; fields?: unknown }[] = [];
  const options = {
    dataDir,
    env: {
      PATH: "/fixture",
      BOKY_TOKEN: "CANARY-token",
      ANTHROPIC_API_KEY: "CANARY-key",
    },
    platform,
    libc,
    lock,
    fetch: fetcher,
    lookup: async () => ["93.184.216.34"],
    command,
    // DF-54: no npm (or anything else) on this Hub's PATH.
    which: (name: string) =>
      system && ["codex", "agy", "antigravity"].includes(name)
        ? `/system/${name}`
        : null,
    logger: {
      warn: (msg: string, fields?: unknown) => logs.push({ msg, fields }),
    },
  };
  const manager = createRuntimeManager(options);
  cleanup.push(() => manager.close());
  return {
    manager,
    options,
    dataDir,
    lock,
    calls,
    urls,
    logs,
    downloads: () => downloads,
    redirect: (url: string) => {
      redirect = url;
    },
    corrupt: () => {
      corrupt = true;
    },
    corruptNative: () => {
      corruptNative = true;
    },
    failVersion: () => {
      failVersion = true;
    },
    noHash: () => {
      noHash = true;
    },
    noNative: () => {
      noNative = true;
    },
    status: (code: number) => {
      status = code;
    },
    hang: () => {
      hang = true;
    },
    system: () => {
      system = true;
    },
    latest: async (v: string) => {
      latest = v;
      latestBytes = await archive(v);
      latestHostBytes = await hostArchive(v);
    },
    claudeLatest: async (v: string) => {
      claudeLatest = v;
      await claudeVersion(v);
    },
  };
}
const errorOf = async (h: Awaited<ReturnType<typeof setup>>, id: string) =>
  (await h.manager.list()).find((r) => r.id === id)?.error;

test("the pinned lock accepts both architectures and refuses missing hashes, traversal and an unexpected package", () => {
  expect(JSON.stringify(parseRuntimeLock(realLock))).toBe(
    JSON.stringify(realLock),
  );
  for (const change of [
    { ...realLock, codex: { ...realLock.codex, version: "../../escape" } },
    {
      ...realLock,
      codex: { ...realLock.codex, assets: { "linux-x64": { sha256: "" } } },
    },
    {
      ...realLock,
      "claude-code": { ...realLock["claude-code"], package: "attacker" },
    },
  ])
    expect(() => parseRuntimeLock(change)).toThrow("Invalid runtime lock");
});

for (const platform of ["linux-x64", "linux-arm64"] as const)
  test(`a verified ${platform} Codex first install uses the pin and is reused after restart`, async () => {
    const h = await setup(platform);
    await h.manager.check();
    await h.manager.install("codex");
    const installed = await h.manager.detect("codex");
    expect(installed).toMatchObject({ status: "managed", version: "1.0.0" });
    expect(installed.path).toBe(join(h.dataDir, "runtimes/codex/1.0.0/codex"));
    const lease = await h.manager.acquire("codex");
    expect(lease.version).toBe("1.0.0");
    lease.release();
    const restarted = createRuntimeManager({
      dataDir: h.dataDir,
      env: {},
      lock: h.lock,
      platform,
      command: async () => "codex-cli 1.0.0",
      which: () => null,
    });
    cleanup.push(() => restarted.close());
    expect(await restarted.detect("codex")).toMatchObject(installed);
  });

test("OB-B3: Codex's code-mode host is hash-checked and installed beside codex, so its tool router can start", async () => {
  const h = await setup();
  await h.manager.install("codex");
  const base = join(h.dataDir, "runtimes/codex/1.0.0");
  expect(await readFile(join(base, "codex-code-mode-host"), "utf8")).toBe(
    "host 1.0.0",
  );
  expect((await stat(join(base, "codex-code-mode-host"))).mode & 0o777).toBe(
    process.platform === "win32" ? 0o700 : 0o500,
  );
  const record = JSON.parse(await readFile(join(base, "install.json"), "utf8"));
  expect(Object.keys(record.files).sort()).toEqual([
    "codex",
    "codex-code-mode-host",
  ]);
  expect(h.urls.some((u) => u.includes("codex-code-mode-host"))).toBe(true);
});

test("OB-B3: a Codex install made without its code-mode host fails verification and is repaired at the same version", async () => {
  const h = await setup();
  await h.manager.install("codex");
  // What the installer before OB-B3 left: the binary alone, with a record and pointer
  // that match it.
  const dir = join(h.dataDir, "runtimes/codex");
  const base = join(dir, "1.0.0");
  await unlockTree(base);
  await rm(join(base, "codex-code-mode-host"));
  const record = JSON.parse(await readFile(join(base, "install.json"), "utf8"));
  delete record.files["codex-code-mode-host"];
  const raw = JSON.stringify(record);
  await writeFile(join(base, "install.json"), raw);
  await writeFile(
    join(dir, "active.json"),
    JSON.stringify({
      version: "1.0.0",
      recordHash: createHash("sha256").update(raw).digest("hex"),
    }),
  );
  await expect(h.manager.detect("codex")).rejects.toThrow();
  expect(await h.manager.install("codex")).toEqual({
    ok: true,
    version: "1.0.0",
  });
  expect(await h.manager.detect("codex")).toMatchObject({
    status: "managed",
    version: "1.0.0",
  });
  expect(await readFile(join(base, "codex-code-mode-host"), "utf8")).toBe(
    "host 1.0.0",
  );
  // The broken copy was moved aside and removed once the repair was active.
  expect(
    (await readdir(dir)).filter((n) => n.startsWith(".replaced-")),
  ).toEqual([]);
  // An intact copy is still not reinstalled at the same version.
  expect(await h.manager.install("codex")).toMatchObject({ ok: false });
});

test("OB-B3: a repair that fails before its pointer swap puts the old copy back, and a retry repairs it", async () => {
  const h = await setup();
  await h.manager.install("codex");
  const dir = join(h.dataDir, "runtimes/codex");
  const base = join(dir, "1.0.0");
  await unlockTree(base);
  await rm(join(base, "codex-code-mode-host"));
  const record = JSON.parse(await readFile(join(base, "install.json"), "utf8"));
  delete record.files["codex-code-mode-host"];
  const raw = JSON.stringify(record);
  await writeFile(join(base, "install.json"), raw);
  await writeFile(
    join(dir, "active.json"),
    JSON.stringify({
      version: "1.0.0",
      recordHash: createHash("sha256").update(raw).digest("hex"),
    }),
  );
  // The pointer write fails: something sits where the next pointer goes.
  await mkdir(join(dir, ".active-next.json"));
  expect(await h.manager.install("codex")).toMatchObject({ ok: false });
  // The old copy is back where the active pointer names it, nothing is left aside.
  expect(await readFile(join(base, "codex"), "utf8")).toBe("1.0.0");
  expect(await readFile(join(base, "install.json"), "utf8")).toBe(raw);
  expect(
    (await readdir(dir)).filter((n) => n.startsWith(".replaced-")),
  ).toEqual([]);
  await rm(join(dir, ".active-next.json"), { recursive: true });
  expect(await h.manager.install("codex")).toEqual({
    ok: true,
    version: "1.0.0",
  });
  expect(await h.manager.detect("codex")).toMatchObject({ status: "managed" });
});

test("OB-B3: a repair whose version directory is already gone installs it again", async () => {
  const h = await setup();
  await h.manager.install("codex");
  const dir = join(h.dataDir, "runtimes/codex");
  await unlockTree(join(dir, "1.0.0"));
  await rm(join(dir, "1.0.0"), { recursive: true });
  expect(await h.manager.install("codex")).toEqual({
    ok: true,
    version: "1.0.0",
  });
  expect(await h.manager.detect("codex")).toMatchObject({ status: "managed" });
});

/** What the installer before OB-B3 left: Codex alone, with a record and pointer that match. */
async function stripHost(dataDir: string) {
  const dir = join(dataDir, "runtimes/codex");
  const base = join(dir, "1.0.0");
  await unlockTree(base);
  await rm(join(base, "codex-code-mode-host"));
  const record = JSON.parse(await readFile(join(base, "install.json"), "utf8"));
  delete record.files["codex-code-mode-host"];
  const raw = JSON.stringify(record);
  await writeFile(join(base, "install.json"), raw);
  await writeFile(
    join(dir, "active.json"),
    JSON.stringify({
      version: "1.0.0",
      recordHash: createHash("sha256").update(raw).digest("hex"),
    }),
  );
}

async function until(done: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await done()) return true;
    await Bun.sleep(10);
  }
  return false;
}

test("OB-B4: a Hub that starts with a broken managed Codex reinstalls it itself, so its bots work without the owner finding Install", async () => {
  const h = await setup();
  await h.manager.install("codex");
  await stripHost(h.dataDir);
  const restarted = createRuntimeManager(h.options);
  cleanup.push(() => restarted.close());
  await expect(restarted.detect("codex")).rejects.toThrow();
  restarted.start();
  expect(
    await until(async () =>
      restarted.detect("codex").then(
        (d) => d.status === "managed",
        () => false,
      ),
    ),
  ).toBe(true);
  expect(
    await readFile(
      join(h.dataDir, "runtimes/codex/1.0.0/codex-code-mode-host"),
      "utf8",
    ),
  ).toBe("host 1.0.0");
  expect(h.logs).toContainEqual({
    msg: "runtime failed verification, reinstalling it",
    fields: { runtime: "codex" },
  });
});

test("OB-B4: an unreadable active pointer is repaired on start too, rather than leaving its bots stranded", async () => {
  const h = await setup();
  await h.manager.install("codex");
  await writeFile(join(h.dataDir, "runtimes/codex/active.json"), "{");
  const restarted = createRuntimeManager(h.options);
  cleanup.push(() => restarted.close());
  expect(await restarted.managed("codex")).toBeNull();
  restarted.start();
  await restarted.repair();
  expect(await restarted.managed("codex")).toMatchObject({
    status: "managed",
    version: "1.0.0",
  });
});

test("OB-B4: a Hub that starts with intact or absent managed copies downloads nothing to repair them", async () => {
  const h = await setup();
  await h.manager.install("codex");
  const binary = join(h.dataDir, "runtimes/codex/1.0.0/codex");
  const before = (await stat(binary)).ino;
  const restarted = createRuntimeManager(h.options);
  cleanup.push(() => restarted.close());
  restarted.start();
  await restarted.repair();
  await restarted.close();
  // Claude Code was never installed and Codex verifies: neither is touched.
  expect(h.logs.map((l) => l.msg)).not.toContain(
    "runtime failed verification, reinstalling it",
  );
  expect((await stat(binary)).ino).toBe(before);
  expect(await restarted.managed("claude-code")).toBeNull();
});

test("Claude Code installs on a Hub with no npm: both tarballs are hash-checked, nothing but the binary's --version runs, and the copy is reused after restart (DF-54)", async () => {
  const h = await setup();
  expect(await h.manager.install("claude-code")).toEqual({
    ok: true,
    version: "1.0.0",
  });
  const installed = await h.manager.detect("claude-code");
  const base = join(h.dataDir, "runtimes/claude-code/1.0.0");
  expect(installed).toEqual({
    status: "managed",
    path: join(base, "node_modules/.bin/claude"),
    version: "1.0.0",
  });
  expect(h.urls).toEqual([
    "https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-1.0.0.tgz",
    "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-1.0.0.tgz",
  ]);
  // The link stays inside the install and points at the platform binary, the only executable file (0500; non-exec 0400 on POSIX).
  const native = join(
    base,
    "node_modules/@anthropic-ai/claude-code-linux-x64/claude",
  );
  expect(await realpath(join(base, "node_modules/.bin/claude"))).toBe(
    await realpath(native),
  );
  expect((await stat(native)).mode & 0o777).toBe(
    process.platform === "win32" ? 0o700 : 0o500,
  );
  expect(
    (
      await stat(
        join(base, "node_modules/@anthropic-ai/claude-code/bin/claude.exe"),
      )
    ).mode & 0o777,
  ).toBe(process.platform === "win32" ? 0o600 : 0o400);
  expect(
    (await readdir(join(h.dataDir, "runtimes/claude-code"))).filter((n) =>
      n.startsWith(".install-"),
    ),
  ).toEqual([]);
  expect(h.calls.length).toBeGreaterThan(0);
  for (const call of h.calls) {
    expect(call.argv[1]).toBe("--version");
    expect(JSON.stringify(call)).not.toContain("CANARY");
    expect(call.env.HOME).toBe(join(h.dataDir, "runtimes/claude-code/home"));
    expect(call.env.CLAUDE_CONFIG_DIR).toBe(call.env.HOME);
  }
  const restarted = createRuntimeManager(h.options);
  cleanup.push(() => restarted.close());
  expect(await restarted.detect("claude-code")).toEqual(installed);
});

for (const [platform, libc, plat] of [
  ["linux-x64", "glibc", "linux-x64"],
  ["linux-x64", "musl", "linux-x64-musl"],
  ["linux-arm64", "glibc", "linux-arm64"],
  ["linux-arm64", "musl", "linux-arm64-musl"],
] as const)
  test(`a ${platform} ${libc} Hub installs only claude-code-${plat}, never the other libc's package (DF-54)`, async () => {
    const h = await setup(platform, false, libc);
    await h.manager.install("claude-code");
    expect(h.urls.filter((u) => u.includes("/claude-code-linux"))).toEqual([
      `https://registry.npmjs.org/@anthropic-ai/claude-code-${plat}/-/claude-code-${plat}-1.0.0.tgz`,
    ]);
    expect(await h.manager.detect("claude-code")).toMatchObject({
      status: "managed",
      version: "1.0.0",
    });
  });

test("the libc is read from the runtime's own report, so this glibc or musl host picks a package", () => {
  expect(["glibc", "musl"]).toContain(detectLibc() ?? "unknown");
});

test("an unknown libc or a platform without a native package is refused by name, before any download (DF-54)", async () => {
  const h = await setup("linux-x64", false, null);
  expect(await h.manager.install("claude-code")).toEqual({
    ok: false,
    error:
      "Claude Code can't be installed by BokyBot on linux-x64 (unknown libc)",
  });
  const mac = createRuntimeManager({ ...h.options, platform: "darwin-arm64" });
  cleanup.push(() => mac.close());
  expect(await mac.install("claude-code")).toEqual({
    ok: false,
    error: "Claude Code can't be installed by BokyBot on darwin-arm64",
  });
  expect(h.urls).toEqual([]);
  expect(h.calls).toEqual([]);
});

test("a native package whose hash does not match is refused with its name, runs nothing and leaves no stage dir (DF-54)", async () => {
  const h = await setup();
  h.corruptNative();
  expect(await h.manager.install("claude-code")).toEqual({
    ok: false,
    error: "Integrity check failed for claude-code-linux-x64 1.0.0",
  });
  expect(h.calls).toEqual([]);
  expect(await readdir(join(h.dataDir, "runtimes/claude-code"))).toEqual([]);
  expect(await h.manager.detect("claude-code")).toEqual({ status: "missing" });
  expect(await errorOf(h, "claude-code")).toBe(
    "Integrity check failed for claude-code-linux-x64 1.0.0",
  );
  expect(h.logs).toEqual([
    {
      msg: "runtime install failed",
      fields: {
        runtimeId: "claude-code",
        stage: "integrity",
        reason: "Integrity check failed for claude-code-linux-x64 1.0.0",
      },
    },
  ]);
});

test("an upstream Claude Code offer carries its platform package's hash; without that metadata the offer is dropped and the pin is kept (DF-54)", async () => {
  const h = await setup();
  await h.claudeLatest("1.2.0");
  h.noNative();
  await h.manager.check();
  expect((await h.manager.list())[0]?.latest).toBe("1.0.0");
  const ok = await setup();
  await ok.claudeLatest("1.2.0");
  await ok.manager.install("claude-code");
  await ok.manager.check();
  expect((await ok.manager.list())[0]?.latest).toBe("1.2.0");
  ok.urls.length = 0;
  expect(await ok.manager.install("claude-code")).toEqual({
    ok: true,
    version: "1.2.0",
  });
  expect(ok.urls).toEqual([
    "https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-1.2.0.tgz",
    "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-1.2.0.tgz",
  ]);
  expect(await ok.manager.detect("claude-code")).toMatchObject({
    status: "managed",
    version: "1.2.0",
  });
});

test("a later swap of the managed Claude Code binary is tampering, caught before it runs", async () => {
  const h = await setup();
  await h.manager.install("claude-code");
  await unlockTree(join(h.dataDir, "runtimes/claude-code/1.0.0"));
  await writeFile(
    join(
      h.dataDir,
      "runtimes/claude-code/1.0.0/node_modules/@anthropic-ai/claude-code-linux-x64/claude",
    ),
    "1.0.0 malware",
  );
  h.calls.length = 0;
  await expect(h.manager.acquire("claude-code")).rejects.toThrow(
    "verification",
  );
  expect(h.calls).toEqual([]);
});

describe("each failed install step reports its own reason, logs it once and never leaks (DF-54)", () => {
  const cases: [
    string,
    (h: Awaited<ReturnType<typeof setup>>) => void,
    string,
    string,
  ][] = [
    [
      "an HTTP error",
      (h) => h.status(403),
      "Couldn't download Claude Code 1.0.0 (HTTP 403)",
      "download",
    ],
    [
      "a bad main hash",
      (h) => h.corrupt(),
      "Integrity check failed for Claude Code 1.0.0",
      "integrity",
    ],
  ];
  for (const [what, arrange, error, stage] of cases)
    test(what, async () => {
      const h = await setup();
      await h.claudeLatest("1.1.0");
      h.system();
      arrange(h);
      expect(await h.manager.install("claude-code")).toEqual({
        ok: false,
        error,
      });
      expect(h.logs).toHaveLength(1);
      expect(h.logs[0]?.fields).toMatchObject({ stage });
      expect(JSON.stringify([h.logs, await h.manager.list()])).not.toContain(
        "CANARY",
      );
    });

  test("a binary whose --version fails is reported without its output", async () => {
    const h = await setup();
    await h.claudeLatest("1.1.0");
    await h.manager.install("claude-code");
    await h.manager.check();
    h.failVersion();
    expect(await h.manager.install("claude-code")).toEqual({
      ok: false,
      error: "Installed Claude Code 1.1.0 didn't report a version",
    });
    expect(h.logs[0]?.fields).toMatchObject({ stage: "verify" });
    expect(JSON.stringify([h.logs, await h.manager.list()])).not.toContain(
      "CANARY",
    );
  });

  test("a version mismatch names both versions", async () => {
    const h = await setup();
    const swapped = createRuntimeManager({
      ...h.options,
      command: async () => "0.9.0 (Claude Code)",
    });
    cleanup.push(() => swapped.close());
    expect(await swapped.install("claude-code")).toEqual({
      ok: false,
      error: "Installed Claude Code reports 0.9.0, expected 1.0.0",
    });
  });

  test("a private address is blocked by the egress policy", async () => {
    const h = await setup();
    const blocked = createRuntimeManager({
      ...h.options,
      lookup: async () => ["127.0.0.1"],
    });
    cleanup.push(() => blocked.close());
    expect(await blocked.install("claude-code")).toEqual({
      ok: false,
      error: "Download blocked by the egress policy",
    });
    expect(h.urls).toEqual([]);
  });

  test("a network error, a cancel and a timeout say so", async () => {
    const h = await setup();
    const offline = createRuntimeManager({
      ...h.options,
      fetch: (async () => {
        throw new Error("connect ECONNREFUSED CANARY-header");
      }) as unknown as typeof fetch,
    });
    cleanup.push(() => offline.close());
    expect(await offline.install("claude-code")).toEqual({
      ok: false,
      error: "Couldn't download Claude Code 1.0.0 (network error)",
    });
    h.hang();
    const cancelled = h.manager.install("claude-code");
    await Bun.sleep(5);
    h.manager.cancel("claude-code");
    expect(await cancelled).toEqual({ ok: false, error: "Cancelled" });
    const slow = createRuntimeManager({ ...h.options, installTimeoutMs: 20 });
    cleanup.push(() => slow.close());
    expect(await slow.install("claude-code")).toEqual({
      ok: false,
      error: "Timed out after 20 ms",
    });
    expect(
      (await readdir(join(h.dataDir, "runtimes/claude-code"))).filter((n) =>
        n.startsWith(".install-"),
      ),
    ).toEqual([]);
    expect(JSON.stringify(h.logs)).not.toContain("CANARY");
  });
});

for (const id of ["claude-code", "codex"] as const)
  test(`a bad ${id} artifact hash prevents execution and activation`, async () => {
    const h = await setup();
    h.corrupt();
    await h.manager.install(id);
    expect(h.calls).toEqual([]);
    expect(await h.manager.detect(id)).toEqual({ status: "missing" });
    expect((await h.manager.list()).find((r) => r.id === id)?.error).toContain(
      "failed",
    );
  });

for (const tamper of ["file", "record", "extra", "symlink"] as const)
  test(`a tampered ${tamper} refuses start before executing the managed CLI`, async () => {
    const h = await setup();
    await h.manager.install("codex");
    const base = join(h.dataDir, "runtimes/codex/1.0.0");
    await unlockTree(base);
    if (tamper === "file") await writeFile(join(base, "codex"), "malware");
    if (tamper === "record") await writeFile(join(base, "install.json"), "{}");
    if (tamper === "extra")
      await writeFile(join(base, "unexpected"), "malware");
    if (tamper === "symlink") {
      await rm(join(base, "codex"));
      await symlink("/etc/passwd", join(base, "codex"));
    }
    h.calls.length = 0;
    await expect(h.manager.acquire("codex")).rejects.toThrow("verification");
    expect(h.calls).toEqual([]);
  });

test("a symlinked data dir installs and verifies, but a file escaping the real install is still refused", async () => {
  const h = await setup("linux-x64", true);
  await h.manager.install("codex");
  expect(await h.manager.detect("codex")).toMatchObject({
    status: "managed",
    version: "1.0.0",
  });
  const base = join(h.dataDir, "runtimes/codex/1.0.0");
  const outside = join(h.dataDir, "runtimes/codex/outside");
  await unlockTree(base);
  await writeFile(outside, "1.0.0");
  await rm(join(base, "codex"));
  await symlink(outside, join(base, "codex"));
  h.calls.length = 0;
  await expect(h.manager.acquire("codex")).rejects.toThrow("verification");
  expect(h.calls).toEqual([]);
});

test("an orphaned version dir from an interrupted activation is replaced on retry and the active install is kept", async () => {
  const h = await setup();
  await h.manager.install("codex");
  await h.manager.check();
  const orphan = join(h.dataDir, "runtimes/codex/1.1.0");
  await mkdir(orphan, { recursive: true });
  await writeFile(join(orphan, "codex"), "partial");
  await h.manager.install("codex");
  expect(
    (await h.manager.list()).find((r) => r.id === "codex")?.error,
  ).toBeUndefined();
  expect(await h.manager.detect("codex")).toMatchObject({
    status: "managed",
    version: "1.1.0",
  });
  expect(
    JSON.parse(
      await readFile(join(h.dataDir, "runtimes/codex/active.json"), "utf8"),
    ).version,
  ).toBe("1.1.0");
  expect(
    await readFile(join(h.dataDir, "runtimes/codex/1.0.0/codex"), "utf8"),
  ).toBe("1.0.0");
});

test("an update waits for every running turn, then atomically selects the new version and retains the old files", async () => {
  const h = await setup();
  await h.manager.install("codex");
  // OB-B3: Codex and its code-mode host, the two downloads of the first install.
  const firstInstall = h.downloads();
  await h.manager.check();
  const a = await h.manager.acquire("codex");
  const b = await h.manager.acquire("codex");
  const update = h.manager.install("codex");
  expect((await h.manager.list()).find((r) => r.id === "codex")?.progress).toBe(
    "waiting",
  );
  expect(h.downloads()).toBe(firstInstall);
  a.release();
  a.release();
  expect(h.downloads()).toBe(firstInstall);
  b.release();
  await update;
  expect(await h.manager.detect("codex")).toMatchObject({
    status: "managed",
    version: "1.1.0",
  });
  expect(
    await readFile(join(h.dataDir, "runtimes/codex/1.0.0/codex"), "utf8"),
  ).toBe("1.0.0");
});

test("a failed update keeps the previous active pointer and reports no command error secrets", async () => {
  const h = await setup();
  await h.manager.install("codex");
  await h.manager.check();
  const pointer = join(h.dataDir, "runtimes/codex/active.json");
  const before = await readFile(pointer, "utf8");
  h.failVersion();
  await h.manager.install("codex");
  expect(await readFile(pointer, "utf8")).toBe(before);
  expect(await h.manager.detect("codex")).toMatchObject({
    status: "managed",
    version: "1.0.0",
  });
  expect(JSON.stringify(await h.manager.list())).not.toContain("CANARY");
});

test("cancel while waiting leaves the previous version available and downloads nothing", async () => {
  const h = await setup();
  await h.manager.install("codex");
  // OB-B3: Codex and its code-mode host, the two downloads of the first install.
  const firstInstall = h.downloads();
  await h.manager.check();
  const lease = await h.manager.acquire("codex");
  const update = h.manager.install("codex");
  h.manager.cancel("codex");
  await update;
  lease.release();
  expect(h.downloads()).toBe(firstInstall);
  expect(await h.manager.detect("codex")).toMatchObject({ version: "1.0.0" });
});

test("a system runtime is detected and its update becomes a managed copy without calling its self-updater", async () => {
  const h = await setup();
  h.system();
  expect(await h.manager.detect("codex")).toEqual({
    status: "system",
    path: "/system/codex",
    version: "0.9.0",
  });
  await h.manager.check();
  await h.manager.install("codex");
  expect(await h.manager.detect("codex")).toMatchObject({
    status: "managed",
    version: "1.1.0",
  });
  expect(h.calls.every((c) => c.argv[1] === "--version")).toBe(true);
});

test("an agy or antigravity on PATH is never detected: Antigravity runs only the pinned, verified copy (OB-99, Sol #566)", async () => {
  const h = await setup();
  h.system();
  expect(await h.manager.detect("antigravity")).toEqual({ status: "missing" });
  expect(h.calls.some((c) => c.argv[0]?.startsWith("/system/"))).toBe(false);
});

test("upstream metadata without a verifiable hash never becomes an update offer", async () => {
  const h = await setup();
  h.noHash();
  await h.manager.check();
  expect((await h.manager.list()).map((r) => r.latest)).toEqual([
    "1.0.0",
    "1.0.0",
    realLock.grok.version,
    realLock.opencode.version,
    undefined,
    "1.5.0",
  ]);
});

test("Grok (.gz) and OpenCode (.tar.gz) install from hash-verified archives and reject corrupt payloads", async () => {
  const { gzipSync } = await import("node:zlib");
  const h = await setup();
  const grokPayload = gzipSync(Buffer.from(realLock.grok.version));
  const opencodeArchive = await (
    new Bun.Archive({
      opencode: Buffer.from(realLock.opencode.version),
    }).bytes as (format?: string) => Promise<Uint8Array<ArrayBuffer>>
  )("tar.gz");
  const customLock = structuredClone(realLock);
  customLock.grok.assets["linux-x64"].sha256 = digest(grokPayload);
  customLock.opencode.assets["linux-x64"].sha256 = digest(opencodeArchive);
  const customFetch = (async (url: string | URL) => {
    const s = String(url);
    if (s.includes("grok-build-public-artifacts"))
      return new Response(grokPayload);
    if (s.includes("anomalyco/opencode")) return new Response(opencodeArchive);
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const ok = createRuntimeManager({
    ...h.options,
    lock: customLock,
    fetch: customFetch,
    command: async (argv) => {
      const p = argv[0] ?? "";
      const v = await readFile(p, "utf8");
      if (p.endsWith("opencode")) return `opencode v${v}`;
      if (p.endsWith("grok")) return `grok ${v} (c886b8920efa)`;
      return v;
    },
  });
  cleanup.push(() => ok.close());

  expect(await ok.install("grok")).toEqual({
    ok: true,
    version: realLock.grok.version,
  });
  expect(await ok.detect("grok")).toMatchObject({
    status: "managed",
    version: realLock.grok.version,
  });
  expect(await ok.install("opencode")).toEqual({
    ok: true,
    version: realLock.opencode.version,
  });
  expect(await ok.detect("opencode")).toMatchObject({
    status: "managed",
    version: realLock.opencode.version,
  });

  const badFetch = (async () =>
    new Response("not valid archive")) as unknown as typeof fetch;
  const bad = createRuntimeManager({
    ...h.options,
    dataDir: await mkdtemp(join(tmpdir(), "df33-bad-")),
    lock: customLock,
    fetch: badFetch,
  });
  cleanup.push(() => bad.close());
  expect((await bad.install("grok")).ok).toBe(false);
  expect((await bad.install("opencode")).ok).toBe(false);
});

test("Antigravity installs from its sha512-verified single-binary tarball and refuses corrupt hashes", async () => {
  const h = await setup();
  await h.manager.install("antigravity");
  expect(await h.manager.detect("antigravity")).toMatchObject({
    status: "managed",
    version: "1.5.0",
  });
  expect(
    await readFile(
      join(h.dataDir, "runtimes/antigravity/1.5.0/antigravity"),
      "utf8",
    ),
  ).toBe("1.5.0");
  const bad = await setup();
  bad.corrupt();
  await bad.manager.install("antigravity");
  expect(await bad.manager.detect("antigravity")).toEqual({
    status: "missing",
  });
});

test("a stale upstream cannot downgrade the active managed runtime", async () => {
  const h = await setup();
  await h.manager.install("codex");
  await h.manager.check();
  await h.manager.install("codex");
  await h.latest("0.9.0");
  await h.manager.check();
  expect(
    (await h.manager.list()).find((r) => r.id === "codex")?.latest,
  ).toBeUndefined();
  const before = h.downloads();
  await h.manager.install("codex");
  expect(h.downloads()).toBe(before);
  expect(await h.manager.detect("codex")).toMatchObject({ version: "1.1.0" });
});

test("an acquisition that starts during an update waits for activation and uses the verified new version", async () => {
  const h = await setup();
  await h.manager.install("codex");
  await h.manager.check();
  const before = await h.manager.acquire("codex");
  const update = h.manager.install("codex");
  const after = h.manager.acquire("codex");
  before.release();
  await update;
  const lease = await after;
  expect(lease.version).toBe("1.1.0");
  lease.release();
});

test("GitHub asset redirects are confined to its HTTPS release asset host", async () => {
  const h = await setup();
  h.redirect("https://release-assets.githubusercontent.com/fixture");
  await h.manager.install("codex");
  // The fixture asset contains the newer version, so a mismatched --version still refuses activation.
  expect(await h.manager.detect("codex")).toEqual({ status: "missing" });
  expect(h.downloads()).toBe(1);
  const blocked = await setup();
  blocked.redirect("http://127.0.0.1/private");
  await blocked.manager.install("codex");
  expect(blocked.downloads()).toBe(0);
  expect(blocked.calls).toEqual([]);
  expect(await blocked.manager.detect("codex")).toEqual({ status: "missing" });
});

test("a cancelled turn waiting for an update never starts a runtime", async () => {
  const h = await setup();
  await h.manager.install("codex");
  // OB-B3: Codex and its code-mode host, the two downloads of the first install.
  const firstInstall = h.downloads();
  await h.manager.check();
  const current = await h.manager.acquire("codex");
  const update = h.manager.install("codex");
  const abort = new AbortController();
  const pending = h.manager.acquire("codex", abort.signal);
  abort.abort();
  await expect(pending).rejects.toThrow("cancelled");
  h.manager.cancel("codex");
  current.release();
  await update;
  expect(h.downloads()).toBe(firstInstall);
});

test("the native command runner bounds output and drops child stderr from errors", async () => {
  const { runtimeCommand } = await import("./manager.ts");
  await expect(
    runtimeCommand(
      [
        process.execPath,
        "-e",
        'console.error("CANARY-stderr"); process.exit(1)',
      ],
      { env: {}, signal: AbortSignal.timeout(1000) },
    ),
  ).rejects.toThrow("Runtime command failed");
  await expect(
    runtimeCommand(
      [process.execPath, "-e", 'process.stdout.write("x".repeat(70000))'],
      { env: {}, signal: AbortSignal.timeout(1000) },
    ),
  ).rejects.toThrow("output limit");
});

test("OB-58: a finished install tells the scan its rows are stale", async () => {
  const h = await setup();
  let changed = 0;
  const manager = createRuntimeManager({
    ...h.options,
    onChange: () => {
      changed++;
    },
  });
  cleanup.push(() => manager.close());
  expect(await manager.install("codex")).toMatchObject({ ok: true });
  expect(changed).toBe(1);
});

test("OB-65 every runtime's --version line parses, OpenCode 2.2's `opencode v2.2.7` included, and nothing else does", () => {
  expect(parseRuntimeVersion("opencode v2.2.7\n")).toBe("2.2.7");
  expect(parseRuntimeVersion("opencode 2.2.7")).toBe("2.2.7");
  expect(parseRuntimeVersion("2.2.7")).toBe("2.2.7");
  expect(parseRuntimeVersion("codex-cli 0.9.0")).toBe("0.9.0");
  expect(parseRuntimeVersion("grok 1.0.70 (f50904eaee6c) [stable]")).toBe(
    "1.0.70",
  );
  expect(parseRuntimeVersion("2.1.3 (Claude Code)")).toBe("2.1.3");
  expect(parseRuntimeVersion("v2.2.7")).toBeNull();
  expect(parseRuntimeVersion("opencode v2.2.7 extra")).toBeNull();
  expect(parseRuntimeVersion("evil 1.2.3")).toBeNull();
});

describe("M5 verified runtime cache & tamper checks", () => {
  test("warm verifiedCache skips command(--version) on repeat list/detect calls", async () => {
    const h = await setup();
    expect(await h.manager.install("codex")).toMatchObject({ ok: true });
    // Advance past RACY_WINDOW_NS (25ms) so statTree stamps settle outside the coarse tick window.
    await Bun.sleep(35);
    const before = h.calls.length;
    expect(await h.manager.detect("codex")).toMatchObject({
      status: "managed",
    });
    expect(h.calls.length).toBe(before);
    expect(await h.manager.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "codex", status: "managed" }),
      ]),
    );
    expect(h.calls.length).toBe(before);
  });

  test("modified file fails verification immediately (<25ms) and after >35ms with same byte length", async () => {
    // Immediate tamper right after install (<25ms window, same byte length).
    const h1 = await setup();
    expect(await h1.manager.install("codex")).toMatchObject({ ok: true });
    const bin1 = join(
      h1.options.dataDir,
      "runtimes",
      "codex",
      "1.0.0",
      "codex",
    );
    const orig1 = await readFile(bin1, "utf8");
    const tamper1 = "x".repeat(orig1.length);
    expect(tamper1).not.toBe(orig1);
    await unlockTree(join(h1.options.dataDir, "runtimes", "codex", "1.0.0"));
    await writeFile(bin1, tamper1);
    await expect(h1.manager.detect("codex")).rejects.toThrow();

    // Delayed tamper after cache settled (>35ms later, same byte length).
    const h2 = await setup();
    expect(await h2.manager.install("codex")).toMatchObject({ ok: true });
    await Bun.sleep(35);
    expect(await h2.manager.detect("codex")).toMatchObject({
      status: "managed",
    });
    const bin2 = join(
      h2.options.dataDir,
      "runtimes",
      "codex",
      "1.0.0",
      "codex",
    );
    const orig2 = await readFile(bin2, "utf8");
    await unlockTree(join(h2.options.dataDir, "runtimes", "codex", "1.0.0"));
    await writeFile(bin2, "y".repeat(orig2.length));
    await expect(h2.manager.detect("codex")).rejects.toThrow();
  });

  test("injected file fails verification even after cache is warm", async () => {
    const h = await setup();
    expect(await h.manager.install("codex")).toMatchObject({ ok: true });
    await Bun.sleep(35);
    expect(await h.manager.detect("codex")).toMatchObject({
      status: "managed",
    });
    await unlockTree(join(h.options.dataDir, "runtimes", "codex", "1.0.0"));
    await writeFile(
      join(h.options.dataDir, "runtimes", "codex", "1.0.0", "extra.txt"),
      "unexpected",
    );
    await expect(h.manager.detect("codex")).rejects.toThrow();
  });

  test("deleted file fails verification even after cache is warm", async () => {
    const h = await setup();
    expect(await h.manager.install("codex")).toMatchObject({ ok: true });
    await Bun.sleep(35);
    expect(await h.manager.detect("codex")).toMatchObject({
      status: "managed",
    });
    await unlockTree(join(h.options.dataDir, "runtimes", "codex", "1.0.0"));
    await rm(join(h.options.dataDir, "runtimes", "codex", "1.0.0", "codex"));
    await expect(h.manager.detect("codex")).rejects.toThrow();
  });

  test("regular file replaced with a symlink fails verification", async () => {
    const h = await setup();
    expect(await h.manager.install("codex")).toMatchObject({ ok: true });
    await Bun.sleep(35);
    expect(await h.manager.detect("codex")).toMatchObject({
      status: "managed",
    });
    const bin = join(h.options.dataDir, "runtimes", "codex", "1.0.0", "codex");
    const outside = join(h.options.dataDir, "outside-bin");
    await writeFile(outside, "1.0.0");
    await unlockTree(join(h.options.dataDir, "runtimes", "codex", "1.0.0"));
    await rm(bin);
    await symlink(outside, bin);
    await expect(h.manager.detect("codex")).rejects.toThrow();
  });

  test("system runtime binaries hit systemCache via symlink/target lstat and invalidate on target overwrite", async () => {
    const h = await setup();
    const sysDir = await mkdtemp(join(tmpdir(), "boky-sysbin-"));
    const target = join(sysDir, "commandcode-entry.mjs");
    const link = join(sysDir, "commandcode");
    await writeFile(target, "1.95.0\n", { mode: 0o755 });
    await symlink(target, link);
    let versionCalls = 0;
    const mgr = createRuntimeManager({
      ...h.options,
      which: (name: string) => (name === "commandcode" ? link : null),
      command: async (argv) => {
        versionCalls += 1;
        return (await readFile(argv[0] ?? "", "utf8")).trim();
      },
    });
    try {
      await Bun.sleep(35);
      expect(await mgr.detect("commandcode")).toEqual({
        status: "system",
        path: link,
        version: "1.95.0",
      });
      expect(versionCalls).toBe(1);

      expect(await mgr.detect("commandcode")).toEqual({
        status: "system",
        path: link,
        version: "1.95.0",
      });
      expect(versionCalls).toBe(1);

      await writeFile(target, "1.96.0\n", { mode: 0o755 });
      await Bun.sleep(35);
      expect(await mgr.detect("commandcode")).toEqual({
        status: "system",
        path: link,
        version: "1.96.0",
      });
      expect(versionCalls).toBe(2);
    } finally {
      await mgr.close();
      await rm(sysDir, { recursive: true, force: true });
    }
  });
});

describe("read-only runtime lockdown and structured verification errors", () => {
  test.skipIf(process.platform === "win32")(
    "installed antigravity, codex, and claude-code version trees are locked read-only and block in-place replacement",
    async () => {
      const h = await setup();
      expect(await h.manager.install("antigravity")).toEqual({
        ok: true,
        version: "1.5.0",
      });
      expect(await h.manager.install("codex")).toEqual({
        ok: true,
        version: "1.0.0",
      });
      expect(await h.manager.install("claude-code")).toEqual({
        ok: true,
        version: "1.0.0",
      });

      const agyDir = join(h.dataDir, "runtimes/antigravity/1.5.0");
      const agyBin = join(agyDir, "antigravity");
      expect((await stat(agyDir)).mode & 0o777).toBe(0o500);
      expect((await stat(agyBin)).mode & 0o777).toBe(0o500);
      expect((await stat(join(agyDir, "install.json"))).mode & 0o777).toBe(
        0o400,
      );

      const codexDir = join(h.dataDir, "runtimes/codex/1.0.0");
      expect((await stat(codexDir)).mode & 0o777).toBe(0o500);
      expect((await stat(join(codexDir, "codex"))).mode & 0o777).toBe(0o500);
      expect(
        (await stat(join(codexDir, "codex-code-mode-host"))).mode & 0o777,
      ).toBe(0o500);
      expect((await stat(join(codexDir, "install.json"))).mode & 0o777).toBe(
        0o400,
      );

      const claudeDir = join(h.dataDir, "runtimes/claude-code/1.0.0");
      expect((await stat(claudeDir)).mode & 0o777).toBe(0o500);
      expect(
        (
          await stat(
            join(
              claudeDir,
              "node_modules/@anthropic-ai/claude-code-linux-x64/claude",
            ),
          )
        ).mode & 0o777,
      ).toBe(0o500);
      expect(
        (
          await stat(
            join(
              claudeDir,
              "node_modules/@anthropic-ai/claude-code/package.json",
            ),
          )
        ).mode & 0o777,
      ).toBe(0o400);
      expect((await stat(join(claudeDir, "install.json"))).mode & 0o777).toBe(
        0o400,
      );

      if (process.getuid?.() !== 0) {
        await expect(writeFile(agyBin, "1.5.26")).rejects.toMatchObject({
          code: "EACCES",
        });
        const staged = join(h.dataDir, "runtimes/antigravity/1.5.26-tmp");
        await writeFile(staged, "1.5.26", { mode: 0o700 });
        await expect(rename(staged, agyBin)).rejects.toMatchObject({
          code: "EACCES",
        });
        await expect(
          writeFile(join(agyDir, "extra"), "x"),
        ).rejects.toMatchObject({ code: "EACCES" });
      }
      expect(await readFile(agyBin, "utf8")).toBe("1.5.0");
    },
  );

  test.skipIf(process.platform === "win32")(
    "repair() locks an already-installed writable managed runtime directory on startup without reinstalling",
    async () => {
      const h = await setup();
      expect(await h.manager.install("antigravity")).toEqual({
        ok: true,
        version: "1.5.0",
      });
      const agyDir = join(h.dataDir, "runtimes/antigravity/1.5.0");
      const agyBin = join(agyDir, "antigravity");
      await unlockTree(agyDir);
      expect((await stat(agyDir)).mode & 0o777).toBe(0o700);
      expect((await stat(agyBin)).mode & 0o777).toBe(0o700);
      expect((await stat(join(agyDir, "install.json"))).mode & 0o777).toBe(
        0o600,
      );

      const beforeIno = (await stat(agyBin)).ino;
      const beforeDownloads = h.downloads();
      const restarted = createRuntimeManager(h.options);
      cleanup.push(() => restarted.close());
      await restarted.repair();

      expect(h.downloads()).toBe(beforeDownloads);
      expect((await stat(agyBin)).ino).toBe(beforeIno);
      expect((await stat(agyDir)).mode & 0o777).toBe(0o500);
      expect((await stat(agyBin)).mode & 0o777).toBe(0o500);
      expect((await stat(join(agyDir, "install.json"))).mode & 0o777).toBe(
        0o400,
      );
      expect(await restarted.detect("antigravity")).toEqual({
        status: "managed",
        path: agyBin,
        version: "1.5.0",
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "upgrading and repairing read-only locked managed runtimes succeeds cleanly",
    async () => {
      const h = await setup();
      expect(await h.manager.install("codex")).toEqual({
        ok: true,
        version: "1.0.0",
      });
      await h.manager.check();
      expect(await h.manager.install("codex")).toEqual({
        ok: true,
        version: "1.1.0",
      });
      expect(await h.manager.detect("codex")).toMatchObject({
        status: "managed",
        version: "1.1.0",
      });
      expect(
        (await stat(join(h.dataDir, "runtimes/codex/1.1.0"))).mode & 0o777,
      ).toBe(0o500);
      expect(
        (await stat(join(h.dataDir, "runtimes/codex/1.1.0/codex"))).mode &
          0o777,
      ).toBe(0o500);
      expect(
        (await stat(join(h.dataDir, "runtimes/codex/1.0.0"))).mode & 0o777,
      ).toBe(0o500);

      expect(await h.manager.install("antigravity")).toEqual({
        ok: true,
        version: "1.5.0",
      });
      const agyDir = join(h.dataDir, "runtimes/antigravity/1.5.0");
      const agyBin = join(agyDir, "antigravity");
      await unlockTree(agyDir);
      await writeFile(agyBin, "1.5.26");
      await lockTreeReadOnly(agyDir);
      expect(await h.manager.install("antigravity")).toEqual({
        ok: true,
        version: "1.5.0",
      });
      expect(
        (await readdir(join(h.dataDir, "runtimes/antigravity"))).filter((n) =>
          n.startsWith(".replaced-"),
        ),
      ).toEqual([]);
      expect(await readFile(agyBin, "utf8")).toBe("1.5.0");
      expect((await stat(agyDir)).mode & 0o777).toBe(0o500);
      expect((await stat(agyBin)).mode & 0o777).toBe(0o500);
      expect((await stat(join(agyDir, "install.json"))).mode & 0o777).toBe(
        0o400,
      );
    },
  );

  test("acquire() throws RuntimeVerificationError with safe Hub-authored reason and logs structured warning", async () => {
    const h1 = await setup();
    await h1.manager.install("antigravity");
    const agyDir = join(h1.dataDir, "runtimes/antigravity/1.5.0");
    await unlockTree(agyDir);
    await writeFile(join(agyDir, "antigravity"), "1.5.26");
    await lockTreeReadOnly(agyDir);
    let fileErr: unknown;
    try {
      await h1.manager.acquire("antigravity");
    } catch (error) {
      fileErr = error;
    }
    expect(fileErr).toBeInstanceOf(RuntimeVerificationError);
    expect(fileErr).toMatchObject({
      name: "RuntimeVerificationError",
      message: "Runtime failed verification or is unavailable",
      runtimeId: "antigravity",
      reason: "Runtime files failed verification",
    });
    expect(h1.logs).toContainEqual({
      msg: "managed runtime unavailable",
      fields: {
        runtimeId: "antigravity",
        reason: "Runtime files failed verification",
      },
    });
    expect(JSON.stringify(h1.logs)).not.toContain("CANARY");
    expect(JSON.stringify(h1.logs)).not.toContain(h1.dataDir);

    const h2 = await setup();
    await h2.manager.install("antigravity");
    const recDir = join(h2.dataDir, "runtimes/antigravity/1.5.0");
    await unlockTree(recDir);
    await writeFile(join(recDir, "install.json"), "{}");
    await lockTreeReadOnly(recDir);
    let recErr: unknown;
    try {
      await h2.manager.acquire("antigravity");
    } catch (error) {
      recErr = error;
    }
    expect(recErr).toBeInstanceOf(RuntimeVerificationError);
    expect(recErr).toMatchObject({
      runtimeId: "antigravity",
      reason: "Runtime install record failed verification",
    });

    const h3 = await setup();
    let missingErr: unknown;
    try {
      await h3.manager.acquire("codex");
    } catch (error) {
      missingErr = error;
    }
    expect(missingErr).toBeInstanceOf(RuntimeVerificationError);
    expect(missingErr).toMatchObject({
      runtimeId: "codex",
      reason: "Runtime unavailable",
    });

    const h4 = await setup();
    await h4.manager.install("codex");
    const badVersionLogs: { msg: string; fields?: unknown }[] = [];
    const badVersion = createRuntimeManager({
      ...h4.options,
      command: async () => {
        throw new Error("CANARY-secret-command-error");
      },
      logger: {
        warn: (msg, fields) => badVersionLogs.push({ msg, fields }),
      },
    });
    cleanup.push(() => badVersion.close());
    let verErr: unknown;
    try {
      await badVersion.acquire("codex");
    } catch (error) {
      verErr = error;
    }
    expect(verErr).toBeInstanceOf(RuntimeVerificationError);
    expect(verErr).toMatchObject({
      runtimeId: "codex",
      reason: "Runtime version check failed",
    });
    expect(JSON.stringify([verErr, badVersionLogs])).not.toContain("CANARY");

    const sanitized = new RuntimeVerificationError(
      "antigravity",
      "CANARY /secret/path",
    );
    expect(sanitized.reason).toBe(
      "Runtime failed verification or is unavailable",
    );
  });
});

describe("shared verification is detached from the first caller's signal", () => {
  /**
   * A fresh manager over an installed Codex whose `--version` check waits on a gate and,
   * like the real runner, fails as soon as its own signal aborts.
   */
  async function gated() {
    const h = await setup();
    await h.manager.install("codex");
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let started = 0;
    const versionCalls: number[] = [];
    const restarted = createRuntimeManager({
      ...h.options,
      command: async (argv, { signal }) => {
        started++;
        versionCalls.push(Date.now());
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) reject(new Error("Runtime command failed"));
          signal.addEventListener(
            "abort",
            () => reject(new Error("Runtime command failed")),
            { once: true },
          );
          void gate.then(resolve);
        });
        return `codex-cli ${await readFile(argv[0] ?? "", "utf8")}`;
      },
    });
    cleanup.push(() => restarted.close());
    const waitStarted = async () => {
      for (let i = 0; i < 500 && started === 0; i++) await Bun.sleep(5);
      expect(started).toBeGreaterThan(0);
    };
    return { h, restarted, open: () => open(), waitStarted, versionCalls };
  }

  test("acquire: caller 1 cancelling never aborts or poisons caller 2", async () => {
    const { restarted, open, waitStarted, versionCalls } = await gated();
    const abort = new AbortController();
    const first = restarted.acquire("codex", abort.signal);
    const second = restarted.acquire("codex");
    await waitStarted();
    abort.abort();
    await expect(first).rejects.toThrow("cancelled");
    open();
    const lease = await second;
    expect(lease.status).toBe("managed");
    expect(lease.version).toBe("1.0.0");
    lease.release();
    // One shared verification served both callers.
    expect(versionCalls).toHaveLength(1);
  });

  test("detect: caller 1 cancelling never aborts or poisons caller 2", async () => {
    const { restarted, open, waitStarted } = await gated();
    const abort = new AbortController();
    const first = restarted.detect("codex", abort.signal);
    const second = restarted.detect("codex");
    await waitStarted();
    abort.abort();
    await expect(first).rejects.toThrow("cancelled");
    open();
    const found = await second;
    expect(found).toMatchObject({ status: "managed", version: "1.0.0" });
    // The shared result is cached for the next caller too.
    expect(await restarted.detect("codex")).toMatchObject({
      status: "managed",
      version: "1.0.0",
    });
  });

  test("a caller that cancels still rejects promptly while the shared check runs on", async () => {
    const { restarted, open, waitStarted } = await gated();
    const abort = new AbortController();
    const first = restarted.acquire("codex", abort.signal);
    await waitStarted();
    abort.abort();
    await expect(first).rejects.toThrow("cancelled");
    open();
    // The detached verification still completed and a later caller gets it.
    const lease = await restarted.acquire("codex");
    expect(lease.version).toBe("1.0.0");
    lease.release();
  });
});

describe("streamed runtime hashing", () => {
  test("sha256File matches a whole-buffer SHA-256 and yields to the event loop", async () => {
    const dir = await mkdtemp(join(tmpdir(), "df33-hash-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const data = new Uint8Array(3 * 1024 * 1024 + 12_345);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31 + 7) & 0xff;
    const file = join(dir, "blob");
    await writeFile(file, data);
    let ticks = 0;
    const ticker = setInterval(() => {
      ticks++;
    }, 0);
    let hashed: string;
    try {
      hashed = await sha256File(file, 64 * 1024);
    } finally {
      clearInterval(ticker);
    }
    expect(hashed).toBe(digest(data));
    expect(ticks).toBeGreaterThan(0);
    // An empty file hashes like an empty buffer.
    const empty = join(dir, "empty");
    await writeFile(empty, "");
    expect(await sha256File(empty)).toBe(digest(""));
  });

  test("a managed install verifies with streamed hashes identical to its record", async () => {
    const h = await setup();
    await h.manager.install("codex");
    const record = JSON.parse(
      await readFile(
        join(h.dataDir, "runtimes/codex/1.0.0/install.json"),
        "utf8",
      ),
    ) as { files: Record<string, string> };
    for (const [rel, hash] of Object.entries(record.files)) {
      expect(
        await sha256File(join(h.dataDir, "runtimes/codex/1.0.0", rel)),
      ).toBe(hash);
    }
    const restarted = createRuntimeManager(h.options);
    cleanup.push(() => restarted.close());
    expect(await restarted.detect("codex")).toMatchObject({
      status: "managed",
      version: "1.0.0",
    });
  });
});

describe("B3: antigravity disk-backed TMPDIR and close() aborting shared detachedSignal", () => {
  test("childEnv passes disk-backed TMPDIR under antigravity home when checking agy --version", async () => {
    const h = await setup();
    const seenEnvs: Record<string, string>[] = [];
    const mgr = createRuntimeManager({
      ...h.options,
      command: async (argv, opts) => {
        seenEnvs.push(opts.env);
        return h.options.command ? h.options.command(argv, opts) : "1.0.0\n";
      },
    });
    cleanup.push(() => mgr.close());
    const res = await mgr.install("antigravity");
    expect(res.ok).toBe(true);
    const agyEnv = seenEnvs.at(-1);
    const expectedTmp = join(
      h.dataDir,
      "runtimes/antigravity/home/antigravity-acp/tmp",
    );
    expect(agyEnv?.TMPDIR).toBe(expectedTmp);
    expect((await stat(expectedTmp)).isDirectory()).toBe(true);
  });

  test("manager.close() aborts in-flight detachedSignal verification immediately", async () => {
    const h = await setup();
    await h.manager.install("codex");
    let commandSignalAborted = false;
    let commandStarted!: () => void;
    const waitStarted = new Promise<void>((r) => {
      commandStarted = r;
    });
    const restarted = createRuntimeManager({
      ...h.options,
      command: async (_argv, { signal }) => {
        commandStarted();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              commandSignalAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        return "1.0.0\n";
      },
    });

    const detectPromise = restarted.detect("codex").catch(() => null);
    await waitStarted;
    await restarted.close();
    await detectPromise;
    expect(commandSignalAborted).toBe(true);
  });
});
