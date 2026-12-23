import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  type DeviceId,
  ErrorCode,
  exportPublicKey,
  generateSigningKeyPair,
  NODE_UPDATE_EXIT_CODE,
  type NodeUpdateParams,
  type NodeUpdateProgressParams,
  type NodeUpdateUnsigned,
  newNonce,
  nodeUpdateSigningInput,
  RpcError,
  sign,
} from "@bokybot/protocol";
import type { SelfUpdateInfo } from "./device.ts";
import {
  type RestartMode,
  restartModeFor,
  SelfUpdater,
  type SelfUpdaterOptions,
  selfCheckPassed,
  tryRestartLinuxGuiHelper,
  type UpdateContext,
  updateOrigin,
} from "./self-update.ts";

const NOW = 1_790_000_000_000;
const DEVICE = "dev_selfupdate01" as DeviceId;
const SESSION = `sha256:${"a".repeat(64)}`;
const TARGET = "bokybot-node-linux-x64" as const;
const HUB = "https://hub.example.com";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

const keys = await generateSigningKeyPair();
const hubPublicKey = await exportPublicKey(keys.publicKey);
const otherKeys = await generateSigningKeyPair();

const OLD = "#!/bin/sh\necho old\n";
const NEW = new TextEncoder().encode(`NEW-BINARY-${"x".repeat(4096)}`);

function installDir() {
  const dir = mkdtempSync(join(tmpdir(), "nu01-"));
  dirs.push(dir);
  const binDir = join(dir, "bin");
  mkdirSync(binDir);
  const bin = join(binDir, "bokybot-node");
  writeFileSync(bin, OLD, { mode: 0o755 });
  return { dir, binDir, bin };
}

function info(bin: string, over: Partial<SelfUpdateInfo> = {}) {
  return async (): Promise<SelfUpdateInfo> => ({
    compiled: true,
    targetName: TARGET,
    binPath: bin,
    sha256: sha(OLD),
    supported: true,
    writable: true,
    reason: "ok",
    ...over,
  });
}

async function signed(
  over: Partial<NodeUpdateUnsigned> = {},
  {
    sessionId = SESSION,
    signer = keys.privateKey,
  }: { sessionId?: string; signer?: CryptoKey } = {},
): Promise<NodeUpdateParams> {
  const unsigned: NodeUpdateUnsigned = {
    updateId: "nup_0123456789abcdef",
    deviceId: DEVICE,
    targetName: TARGET,
    sha256: sha(NEW),
    version: "1.2.3",
    commit: "abc1234",
    nonce: newNonce(),
    expiresAt: NOW + 60_000,
    ...over,
  };
  return {
    ...unsigned,
    sig: await sign(signer, nodeUpdateSigningInput(unsigned, sessionId)),
  };
}

/** Serves `bytes` at the Hub's /install path; anything else is up to `route`. */
function hubFetch(
  bytes: Uint8Array,
  route?: (url: string) => Response | undefined,
) {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const custom = route?.(url);
    if (custom) return custom;
    if (url === `${HUB}/install/${TARGET}`) {
      return new Response(new Uint8Array(bytes), {
        headers: { "content-length": String(bytes.byteLength) },
      });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetch, seen };
}

function context(over: Partial<UpdateContext> = {}) {
  const reports: NodeUpdateProgressParams[] = [];
  const restarts: RestartMode[] = [];
  const ctx: UpdateContext = {
    joined: { hubPublicKey, deviceId: DEVICE },
    sessionId: SESSION,
    nonces: new Set(),
    report: async (p) => {
      reports.push(p);
    },
    restart: (mode) => restarts.push(mode),
    ...over,
  };
  return { ctx, reports, restarts };
}

function updater(
  bin: string,
  over: Partial<SelfUpdaterOptions> = {},
  bytes: Uint8Array = NEW,
) {
  const net = hubFetch(bytes);
  const checks: string[] = [];
  let helperRestarts = 0;
  const u = new SelfUpdater({
    hub: HUB,
    info: info(bin),
    fetch: net.fetch,
    selfCheck: async (path) => {
      checks.push(path);
      return true;
    },
    restartGuiHelper: async () => {
      helperRestarts++;
    },
    platform: "linux",
    env: { INVOCATION_ID: "abc" },
    now: () => NOW,
    ...over,
  });
  return {
    u,
    net,
    checks,
    get helperRestarts() {
      return helperRestarts;
    },
  };
}

async function rejected(promise: Promise<unknown>): Promise<RpcError> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof RpcError) return e;
    throw e;
  }
  throw new Error("expected a rejection");
}

const stages = (reports: NodeUpdateProgressParams[]) =>
  reports.map((r) => r.stage).filter((s, i, a) => a[i - 1] !== s);

describe("a valid signed update", () => {
  test("downloads from the pinned Hub, checks the digest, self-checks, swaps and asks for a service restart", async () => {
    const { bin, binDir } = installDir();
    const { u, net, checks } = updater(bin);
    const { ctx, reports, restarts } = context();

    const work = await u.accept(await signed(), ctx);
    expect(u.busy).toBe(true);
    // Nothing is downloaded before the caller starts the work.
    expect(net.seen).toHaveLength(0);
    work.start();
    await u.idle();

    expect(net.seen.map((s) => s.url)).toEqual([`${HUB}/install/${TARGET}`]);
    expect(net.seen[0]?.init.redirect).toBe("manual");
    expect(checks).toHaveLength(1);
    expect(checks[0]?.startsWith(join(binDir, ".bokybot-node.update-"))).toBe(
      true,
    );
    expect(new Uint8Array(readFileSync(bin))).toEqual(NEW);
    expect(statSync(bin).mode & 0o777).toBe(0o755);
    // The old binary is kept beside it until the next start cleans it up.
    expect(readFileSync(`${bin}.bak`, "utf8")).toBe(OLD);
    expect(stages(reports)).toEqual([
      "downloading",
      "verifying",
      "installing",
      "restarting",
    ]);
    expect(reports.every((r) => r.updateId === "nup_0123456789abcdef")).toBe(
      true,
    );
    expect(restarts).toEqual(["service"]);
    expect(u.installedPath).toBe(bin);
    // Still busy: the node is going down for the new binary.
    expect(u.busy).toBe(true);
  });

  test("a node no service manager runs starts the new binary itself", async () => {
    const { bin } = installDir();
    const { u } = updater(bin, { env: {} });
    const { ctx, restarts } = context();
    (await u.accept(await signed(), ctx)).start();
    await u.idle();
    expect(restarts).toEqual(["respawn"]);
  });

  test("refreshes the active GUI helper after swapping the binary and before restarting the node", async () => {
    const { bin } = installDir();
    const events: string[] = [];
    const { u } = updater(bin, {
      restartGuiHelper: async () => {
        // The new binary must already be in place before the helper restarts.
        expect(new Uint8Array(readFileSync(bin))).toEqual(NEW);
        events.push("helper");
      },
    });
    const { ctx, restarts } = context({
      restart: (mode) => {
        events.push(`node:${mode}`);
        restarts.push(mode);
      },
    });
    (await u.accept(await signed(), ctx)).start();
    await u.idle();
    expect(events).toEqual(["helper", "node:service"]);
    expect(restarts).toEqual(["service"]);
  });

  test("a failing GUI helper refresh never blocks the node's own restart", async () => {
    const { bin } = installDir();
    const { u } = updater(bin, {
      restartGuiHelper: async () => {
        throw new Error("systemctl unavailable");
      },
    });
    const { ctx, restarts } = context();
    (await u.accept(await signed(), ctx)).start();
    await u.idle();
    expect(restarts).toEqual(["service"]);
  });

  test("tryRestartLinuxGuiHelper is a no-op outside Linux systemd service mode", async () => {
    await expect(
      tryRestartLinuxGuiHelper({}, "linux"),
    ).resolves.toBeUndefined();
    await expect(
      tryRestartLinuxGuiHelper({ INVOCATION_ID: "abc" }, "darwin"),
    ).resolves.toBeUndefined();
    await expect(
      tryRestartLinuxGuiHelper({ INVOCATION_ID: "abc" }, "win32"),
    ).resolves.toBeUndefined();
  });

  test("cleanup removes the backup and stray downloads", async () => {
    const { bin, binDir } = installDir();
    writeFileSync(`${bin}.bak`, OLD);
    writeFileSync(`${bin}.old`, OLD);
    writeFileSync(join(binDir, ".bokybot-node.update-deadbeef"), "partial");
    writeFileSync(join(binDir, "keep-me"), "other");
    const { u } = updater(bin);
    await u.cleanup();
    expect(readdirSync(binDir).sort()).toEqual(["bokybot-node", "keep-me"]);
  });
});

describe("refused before a byte is downloaded", () => {
  const cases: [
    string,
    () => Promise<NodeUpdateParams>,
    Partial<UpdateContext>?,
  ][] = [
    ["a forged signature", () => signed({}, { signer: otherKeys.privateKey })],
    [
      "a signature for another connection",
      () => signed({}, { sessionId: `sha256:${"b".repeat(64)}` }),
    ],
    ["an expired request", () => signed({ expiresAt: NOW - 1 })],
    [
      "a request too far in the future",
      () => signed({ expiresAt: NOW + 10 * 60_000 }),
    ],
    [
      "another device's request",
      () => signed({ deviceId: "dev_someoneelse01" as DeviceId }),
    ],
    [
      "another platform's build",
      () => signed({ targetName: "bokybot-node-darwin-arm64" }),
    ],
    ["a token-only connection", () => signed(), { joined: undefined }],
    [
      "a connection without a session",
      () => signed(),
      { sessionId: undefined },
    ],
  ];
  for (const [name, make, over] of cases) {
    test(name, async () => {
      const { bin } = installDir();
      const { u, net } = updater(bin);
      const { ctx } = context(over);
      const e = await rejected(u.accept(await make(), ctx));
      expect(e.code).toBe(ErrorCode.Forbidden);
      expect(net.seen).toHaveLength(0);
      expect(u.busy).toBe(false);
      expect(readFileSync(bin, "utf8")).toBe(OLD);
    });
  }

  test("a replayed nonce is refused on the same connection", async () => {
    const { bin } = installDir();
    const { u } = updater(bin);
    const { ctx } = context();
    const params = await signed();
    const first = await u.accept(params, ctx);
    first.cancel();
    const e = await rejected(u.accept(params, ctx));
    expect(e.code).toBe(ErrorCode.Forbidden);
  });

  test("a second update while one runs is a Conflict", async () => {
    const { bin } = installDir();
    const { u } = updater(bin);
    const { ctx } = context();
    await u.accept(await signed(), ctx);
    const e = await rejected(u.accept(await signed(), ctx));
    expect(e.code).toBe(ErrorCode.Conflict);
  });

  test("an install folder this user can't write is PermissionDenied", async () => {
    const { bin } = installDir();
    const { u, net } = updater(bin, {
      info: info(bin, {
        writable: false,
        supported: false,
        reason: "not_writable",
      }),
    });
    const { ctx } = context();
    const e = await rejected(u.accept(await signed(), ctx));
    expect(e.code).toBe(ErrorCode.PermissionDenied);
    expect(net.seen).toHaveLength(0);
    expect(u.busy).toBe(false);
  });

  test("a node run from source can't replace itself", async () => {
    const { bin } = installDir();
    const { u } = updater(bin, {
      info: info(bin, {
        compiled: false,
        binPath: undefined,
        supported: false,
        writable: false,
        reason: "not_compiled",
      }),
    });
    const { ctx } = context();
    const e = await rejected(u.accept(await signed(), ctx));
    expect(e.code).toBe(ErrorCode.Forbidden);
  });

  test("a Hub address that isn't https (or loopback) disables updates", async () => {
    const { bin } = installDir();
    const { u } = updater(bin, { hub: "http://hub.example.com" });
    const { ctx } = context();
    const e = await rejected(u.accept(await signed(), ctx));
    expect(e.code).toBe(ErrorCode.Forbidden);
  });
});

describe("failures leave the running binary untouched", () => {
  async function runFailing(
    over: Partial<SelfUpdaterOptions>,
    bytes: Uint8Array = NEW,
    params?: NodeUpdateParams,
  ) {
    const { bin, binDir } = installDir();
    const { u } = updater(bin, over, bytes);
    const { ctx, reports, restarts } = context();
    (await u.accept(params ?? (await signed()), ctx)).start();
    await u.idle();
    const failed = reports.find((r) => r.stage === "failed");
    return { bin, binDir, u, reports, restarts, failed };
  }

  const leftovers = (binDir: string) =>
    readdirSync(binDir).filter((n) => n.includes(".update-"));

  test("a digest that isn't the signed one", async () => {
    const r = await runFailing({}, new TextEncoder().encode("tampered"));
    expect(r.failed?.errorCode).toBe("checksum_mismatch");
    expect(readFileSync(r.bin, "utf8")).toBe(OLD);
    expect(leftovers(r.binDir)).toEqual([]);
    expect(r.restarts).toEqual([]);
    expect(r.u.busy).toBe(false);
  });

  test("a binary that fails its --self-check", async () => {
    const r = await runFailing({ selfCheck: async () => false });
    expect(r.failed?.errorCode).toBe("self_check_failed");
    expect(readFileSync(r.bin, "utf8")).toBe(OLD);
    expect(leftovers(r.binDir)).toEqual([]);
    expect(r.restarts).toEqual([]);
  });

  test("a redirect to plain http is refused", async () => {
    const net = hubFetch(NEW, (url) =>
      url.startsWith(`${HUB}/install/`)
        ? new Response(null, {
            status: 302,
            headers: { location: `http://hub.example.com/install/${TARGET}` },
          })
        : undefined,
    );
    const r = await runFailing({ fetch: net.fetch });
    expect(r.failed?.errorCode).toBe("download_failed");
    expect(net.seen).toHaveLength(1);
  });

  test("a redirect to another origin is refused", async () => {
    const net = hubFetch(NEW, (url) =>
      url.startsWith(`${HUB}/install/`)
        ? new Response(null, {
            status: 307,
            headers: { location: "https://evil.example.net/bokybot-node" },
          })
        : undefined,
    );
    const r = await runFailing({ fetch: net.fetch });
    expect(r.failed?.errorCode).toBe("download_failed");
    expect(net.seen).toHaveLength(1);
    expect(readFileSync(r.bin, "utf8")).toBe(OLD);
  });

  test("a same-origin redirect is followed", async () => {
    const net = hubFetch(NEW, (url) =>
      url === `${HUB}/install/${TARGET}`
        ? new Response(null, {
            status: 302,
            headers: { location: "/install/mirror" },
          })
        : url === `${HUB}/install/mirror`
          ? new Response(NEW)
          : undefined,
    );
    const r = await runFailing({ fetch: net.fetch });
    expect(r.failed).toBeUndefined();
    expect(new Uint8Array(readFileSync(r.bin))).toEqual(NEW);
  });

  test("a download over the size cap", async () => {
    const r = await runFailing({ maxBytes: 100 });
    expect(r.failed?.errorCode).toBe("too_large");
    expect(readFileSync(r.bin, "utf8")).toBe(OLD);
    expect(leftovers(r.binDir)).toEqual([]);
  });

  test("a rename that fails restores the backup and keeps running", async () => {
    let calls = 0;
    const r = await runFailing({
      fs: {
        rename: async (from, to) => {
          calls++;
          if (calls === 1) {
            // Simulate a failed swap that lost the running binary on the way.
            rmSync(to, { force: true });
            throw new Error("EXDEV");
          }
          const { rename } = await import("node:fs/promises");
          await rename(from, to);
        },
      },
    });
    expect(r.failed?.errorCode).toBe("swap_failed");
    expect(readFileSync(r.bin, "utf8")).toBe(OLD);
    expect(leftovers(r.binDir)).toEqual([]);
    expect(r.restarts).toEqual([]);
    expect(r.u.busy).toBe(false);
  });

  test("Windows moves the running .exe aside and back if the swap fails", async () => {
    const renames: [string, string][] = [];
    let n = 0;
    const r = await runFailing({
      platform: "win32",
      fs: {
        rename: async (from, to) => {
          renames.push([from, to]);
          n++;
          if (n === 2) throw new Error("EBUSY");
          const { rename } = await import("node:fs/promises");
          await rename(from, to);
        },
      },
    });
    expect(r.failed?.errorCode).toBe("swap_failed");
    expect(renames[0]).toEqual([r.bin, `${r.bin}.old`]);
    expect(renames[2]).toEqual([`${r.bin}.old`, r.bin]);
    expect(readFileSync(r.bin, "utf8")).toBe(OLD);
  });
});

describe("helpers", () => {
  test("restart mode follows the service manager", () => {
    expect(restartModeFor({ INVOCATION_ID: "x" }, "linux")).toBe("service");
    expect(
      restartModeFor({ XPC_SERVICE_NAME: "com.bokybot.node" }, "darwin"),
    ).toBe("service");
    expect(restartModeFor({ XPC_SERVICE_NAME: "0" }, "darwin")).toBe("respawn");
    expect(restartModeFor({}, "linux")).toBe("respawn");
    expect(restartModeFor({ INVOCATION_ID: "x" }, "win32")).toBe("respawn");
    expect(NODE_UPDATE_EXIT_CODE).toBe(75);
  });

  test("the download origin is the pinned Hub's, https unless loopback", () => {
    expect(updateOrigin("https://hub.example.com")).toBe(
      "https://hub.example.com",
    );
    expect(updateOrigin("wss://hub.example.com:8443/ws/node")).toBe(
      "https://hub.example.com:8443",
    );
    expect(updateOrigin("ws://127.0.0.1:8080/ws/node")).toBe(
      "http://127.0.0.1:8080",
    );
    expect(() => updateOrigin("http://hub.example.com")).toThrow();
  });

  test("--self-check output must say ok", () => {
    expect(selfCheckPassed('{"ok":true,"version":"1"}\n')).toBe(true);
    expect(selfCheckPassed('noise\n{"ok":true}')).toBe(true);
    expect(selfCheckPassed('{"ok":false}')).toBe(false);
    expect(selfCheckPassed("")).toBe(false);
  });

  test("a real --self-check runs the binary with a narrowed environment", async () => {
    if (process.platform === "win32") return;
    const { bin } = installDir();
    const script = join(bin, "..", "fake-node");
    writeFileSync(
      script,
      '#!/bin/sh\nif [ -n "$BOKY_SECRET_TEST" ]; then echo leaked; exit 3; fi\necho \'{"ok":true}\'\n',
    );
    chmodSync(script, 0o755);
    process.env.BOKY_SECRET_TEST = "nope";
    try {
      const u = new SelfUpdater({ hub: HUB });
      // biome-ignore lint/suspicious/noExplicitAny: reaching the default self-check
      const check = (u as any).selfCheck as (
        p: string,
        t: number,
      ) => Promise<boolean>;
      expect(await check(script, 5000)).toBe(true);
    } finally {
      delete process.env.BOKY_SECRET_TEST;
    }
    expect(existsSync(script)).toBe(true);
  });
});

describe("GitHub Releases direct download with Hub proxy fallback", () => {
  test("downloads and gunzips directly from allowlisted GitHub Releases + CDN redirect for edge-/v-tags", async () => {
    const { bin } = installDir();
    const gz = new Uint8Array(gzipSync(NEW));
    const seen: string[] = [];
    const customFetch = async (url: string) => {
      seen.push(url);
      if (
        url ===
        `https://github.com/BokyApps/BokyBot/releases/download/node-edge/${TARGET}.gz`
      ) {
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://objects.githubusercontent.com/assets/node.gz",
          },
        });
      }
      if (url === "https://objects.githubusercontent.com/assets/node.gz") {
        return new Response(gz, {
          status: 200,
          headers: { "content-length": String(gz.byteLength) },
        });
      }
      return new Response("unexpected", { status: 500 });
    };

    const { u } = updater(bin, { fetch: customFetch });
    const { ctx, reports, restarts } = context();
    const work = await u.accept(
      await signed({ version: "edge-abc1234", commit: "abc1234" }),
      ctx,
    );
    work.start();
    await u.idle();

    expect(seen).toEqual([
      `https://github.com/BokyApps/BokyBot/releases/download/node-edge/${TARGET}.gz`,
      "https://objects.githubusercontent.com/assets/node.gz",
    ]);
    expect(readFileSync(bin)).toEqual(Buffer.from(NEW));
    expect(restarts).toEqual(["service"]);
    expect(stages(reports)).toEqual([
      "downloading",
      "verifying",
      "installing",
      "restarting",
    ]);
  });

  test("falls back cleanly to pinned Hub proxy when GitHub redirects to an evil host or serves a stale rolling binary", async () => {
    const { bin } = installDir();
    const staleGz = new Uint8Array(gzipSync(Buffer.from("stale-edge-binary")));
    const seen: string[] = [];
    const customFetch = async (url: string) => {
      seen.push(url);
      if (
        url ===
        `https://github.com/BokyApps/BokyBot/releases/download/node-edge/${TARGET}.gz`
      ) {
        return new Response(staleGz, { status: 200 });
      }
      if (url === `${HUB}/install/${TARGET}`) {
        return new Response(new Uint8Array(NEW), {
          status: 200,
          headers: { "content-length": String(NEW.byteLength) },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const { u } = updater(bin, { fetch: customFetch });
    const { ctx, restarts } = context();
    const work = await u.accept(
      await signed({ version: "edge-def5678", commit: "def5678" }),
      ctx,
    );
    work.start();
    await u.idle();

    expect(seen).toEqual([
      `https://github.com/BokyApps/BokyBot/releases/download/node-edge/${TARGET}.gz`,
      `${HUB}/install/${TARGET}`,
    ]);
    expect(readFileSync(bin)).toEqual(Buffer.from(NEW));
    expect(restarts).toEqual(["service"]);
  });

  test("refuses non-allowlisted GitHub redirect host and falls back to Hub proxy", async () => {
    const { bin } = installDir();
    const seen: string[] = [];
    const customFetch = async (url: string) => {
      seen.push(url);
      if (url.startsWith("https://github.com/")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/pwn.gz" },
        });
      }
      if (url === `${HUB}/install/${TARGET}`) {
        return new Response(new Uint8Array(NEW), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const { u } = updater(bin, { fetch: customFetch });
    const { ctx, restarts } = context();
    const work = await u.accept(
      await signed({ version: "v1.2.3", commit: "abc1234" }),
      ctx,
    );
    work.start();
    await u.idle();

    expect(seen.some((u) => u.includes("evil.example"))).toBe(false);
    expect(seen).toEqual([
      `https://github.com/BokyApps/BokyBot/releases/download/v1.2.3/${TARGET}.gz`,
      `${HUB}/install/${TARGET}`,
    ]);
    expect(readFileSync(bin)).toEqual(Buffer.from(NEW));
    expect(restarts).toEqual(["service"]);
  });
});
