/**
 * NU-01: the node replacing its own binary when its Hub asks.
 *
 * Every check runs before a single byte is downloaded:
 *  1. only a joined device (Hub key pinned) on a device-signature connection takes one;
 *  2. the request names this device;
 *  3. it is fresh (`expiresAt`) and its nonce is new on this connection;
 *  4. the Hub key this device pinned signed it, for this connection's session id;
 *  5. `targetName` is exactly the allowlisted build for this host: never a URL or a path;
 *  6. no update is already running, and this is a compiled binary in a folder we may write.
 *
 * Then, in the background: the binary is downloaded from the pinned Hub origin only (no
 * redirect to another origin, so never down to plain http), hashed while it streams into a
 * private file beside the running one, refused unless its digest is the signed one, run once
 * with `--self-check`, and only then renamed over the running binary (with a backup to roll
 * back to). The running binary is never touched by a failed update. Finally the node shuts
 * down cleanly: under systemd or launchd with `NODE_UPDATE_EXIT_CODE`, so the service manager
 * starts the new binary; anywhere else it starts the new binary itself first.
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  lstat,
  open,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  buildGitHubNodeAssetUrl,
  DEFAULT_NODE_RELEASE_REPO,
  type DeviceId,
  ErrorCode,
  isAllowedGitHubNodeUrl,
  isValidGitHubRepo,
  type NodeUpdateErrorCode,
  type NodeUpdateParams,
  type NodeUpdateProgressParams,
  nodeUpdateSigningInput,
  RpcError,
  resolveGitHubTagForNodeVersion,
  verify,
} from "@bokybot/protocol";
import { collectSelfUpdateInfo, type SelfUpdateInfo } from "./device.ts";
import { type Logger, silentLogger } from "./log.ts";
import { childEnv } from "./shell/env.ts";
import { resolveHubUrl } from "./url.ts";
import { refreshWindowsGuiHelper } from "./win32/autostart.ts";

export { NODE_UPDATE_EXIT_CODE } from "@bokybot/protocol";

/** How the new binary gets started once it is in place. */
export type RestartMode = "service" | "respawn";

/** How long the whole download may take. */
export const DOWNLOAD_TIMEOUT_MS = 120_000;
/** The largest binary the node will take. Today's builds are ~85 MB. */
export const MAX_BINARY_BYTES = 256 * 1024 * 1024;
/** How long the new binary's `--self-check` may take. */
export const SELF_CHECK_TIMEOUT_MS = 10_000;
/** How long to wait for the Hub to acknowledge "restarting" before restarting anyway. */
export const RESTART_ACK_TIMEOUT_MS = 5_000;
/** How long to wait when refreshing an active Linux GUI helper unit after a swap. */
export const HELPER_RESTART_TIMEOUT_MS = 5_000;
const GUI_HELPER_UNIT = "bokybot-gui-helper.service";
/** A signed request further in the future than this is refused (the Hub signs for 60 s). */
const MAX_FUTURE_MS = 5 * 60_000;
/** Nonces remembered per connection. A connection that fills it is refused further updates. */
const MAX_NONCES = 1_000;
const MAX_REDIRECTS = 3;

/**
 * Under systemd (`INVOCATION_ID`) or launchd (`XPC_SERVICE_NAME`, which launchd sets to "0"
 * for a process it didn't start), the service manager restarts the node on exit 75. Anything
 * else (Windows' scheduled task, a node run by hand) starts the new binary itself.
 */
export function restartModeFor(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): RestartMode {
  if (platform === "win32") return "respawn";
  if (env.INVOCATION_ID) return "service";
  if (env.XPC_SERVICE_NAME && env.XPC_SERVICE_NAME !== "0") return "service";
  return "respawn";
}

/**
 * The origin a joined node downloads from: its pinned Hub address, `https` (or plain `http`
 * only for a loopback Hub, which `resolveHubUrl` already enforces), with no path.
 */
export function updateOrigin(hub: string): string {
  const ws = resolveHubUrl(hub);
  return `${ws.protocol === "wss:" ? "https:" : "http:"}//${ws.host}`;
}

/** The filesystem calls the swap makes; tests make one of them fail. */
export interface SelfUpdateFs {
  rename(from: string, to: string): Promise<void>;
  link(existing: string, target: string): Promise<void>;
  copyFile(from: string, to: string): Promise<void>;
  rm(path: string): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  exists(path: string): Promise<boolean>;
  readdir(dir: string): Promise<string[]>;
}

const realFs: SelfUpdateFs = {
  rename: (from, to) => rename(from, to),
  link: (existing, target) => link(existing, target),
  copyFile: (from, to) => copyFile(from, to, constants.COPYFILE_EXCL),
  rm: (path) => rm(path, { force: true }),
  chmod: (path, mode) => chmod(path, mode),
  exists: async (path) => {
    try {
      await lstat(path);
      return true;
    } catch {
      return false;
    }
  },
  readdir: (dir) => readdir(dir),
};

export interface SelfUpdaterOptions {
  /** The Hub address this device joined (`DeviceIdentity.hub`). */
  hub: string;
  /** What this process is. Default: `collectSelfUpdateInfo()` (worked out once). */
  info?: () => Promise<SelfUpdateInfo>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Runs `<path> --self-check`; true only for exit 0 and `{"ok":true}`. */
  selfCheck?: (path: string, timeoutMs: number) => Promise<boolean>;
  /**
   * Refreshes any active sibling helper process (e.g. `bokybot-gui-helper.service` on Linux)
   * after the binary is swapped on disk and before the node exits to restart. Best effort.
   */
  restartGuiHelper?: () => Promise<void>;
  fs?: Partial<SelfUpdateFs>;
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  logger?: Logger;
  downloadTimeoutMs?: number;
  maxBytes?: number;
  selfCheckTimeoutMs?: number;
  ackTimeoutMs?: number;
  /** Pinned GitHub repository for direct `.gz` release downloads (null disables direct GitHub fetch). */
  githubRepo?: string | null;
}

/** What `accept` needs from the connection the request came on. */
export interface UpdateContext {
  /** The pinned identity; undefined for a token-only node. */
  joined: { hubPublicKey: string; deviceId: DeviceId } | undefined;
  /** This connection's session id; undefined unless it authenticated by device signature. */
  sessionId: string | undefined;
  /** Nonces already used on this connection. */
  nonces: Set<string>;
  /** Sends progress to the Hub over the live link and resolves once it is acknowledged. */
  report(progress: NodeUpdateProgressParams, timeoutMs: number): Promise<void>;
  /** Shuts the node down so the new binary can take over. */
  restart(mode: RestartMode): void;
}

class UpdateFailure extends Error {
  constructor(
    readonly code: NodeUpdateErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "UpdateFailure";
  }
}

const refuse = () => new RpcError(ErrorCode.Forbidden, "not allowed");

/** Runs `--self-check` with the same narrowed environment every node child gets (INV-24). */
function runSelfCheck(path: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolveCheck) => {
    execFile(
      path,
      ["--self-check"],
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
        maxBuffer: 64 * 1024,
        env: childEnv(process.env, {}, process.platform),
      },
      (error, stdout) => {
        if (error) {
          resolveCheck(false);
          return;
        }
        resolveCheck(selfCheckPassed(stdout));
      },
    );
  });
}

/** The last line of `--self-check`'s output is `{"ok":true,…}`. */
export function selfCheckPassed(stdout: string): boolean {
  const line = stdout.trim().split(/\r?\n/).pop() ?? "";
  try {
    const parsed = JSON.parse(line) as unknown;
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { ok?: unknown }).ok === true
    );
  } catch {
    return false;
  }
}

/**
 * Best-effort refresh of the separate Linux `bokybot-gui-helper.service` user unit after
 * replacing the `bokybot-node` binary. Uses `try-restart` so an inactive or disabled helper
 * is never started (preserving GUI deny-first opt-in), and swallows errors so an absent
 * systemd user bus or headless host never blocks the node's own restart.
 */
export function tryRestartLinuxGuiHelper(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  timeoutMs: number = HELPER_RESTART_TIMEOUT_MS,
): Promise<void> {
  if (platform !== "linux" || restartModeFor(env, platform) !== "service") {
    return Promise.resolve();
  }
  const extra: Record<string, string> = {};
  if (env.DBUS_SESSION_BUS_ADDRESS) {
    extra.DBUS_SESSION_BUS_ADDRESS = env.DBUS_SESSION_BUS_ADDRESS;
  }
  return new Promise((resolve) => {
    execFile(
      "systemctl",
      ["--user", "try-restart", GUI_HELPER_UNIT],
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
        maxBuffer: 64 * 1024,
        env: childEnv(env, extra, platform),
      },
      () => resolve(),
    );
  });
}

export class SelfUpdater {
  private readonly origin: string | undefined;
  private readonly info: () => Promise<SelfUpdateInfo>;
  private readonly fetchFn: (
    url: string,
    init: RequestInit,
  ) => Promise<Response>;
  private readonly selfCheck: (
    path: string,
    timeoutMs: number,
  ) => Promise<boolean>;
  private readonly restartGuiHelper: () => Promise<void>;
  private readonly fs: SelfUpdateFs;
  private readonly platform: NodeJS.Platform;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly downloadTimeoutMs: number;
  private readonly maxBytes: number;
  private readonly selfCheckTimeoutMs: number;
  private readonly ackTimeoutMs: number;
  private readonly githubRepo: string | null;
  private running: Promise<void> | undefined;
  private installed: string | undefined;

  constructor(options: SelfUpdaterOptions) {
    let origin: string | undefined;
    try {
      origin = updateOrigin(options.hub);
    } catch {
      origin = undefined;
    }
    this.origin = origin;
    this.info = options.info ?? (() => collectSelfUpdateInfo());
    this.fetchFn =
      options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.selfCheck = options.selfCheck ?? runSelfCheck;
    this.fs = { ...realFs, ...options.fs };
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.restartGuiHelper =
      options.restartGuiHelper ??
      (async () => {
        if (this.platform === "win32") {
          await refreshWindowsGuiHelper({ platform: this.platform });
          return;
        }
        await tryRestartLinuxGuiHelper(this.env, this.platform);
      });
    this.now = options.now ?? Date.now;
    this.log = options.logger ?? silentLogger;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? MAX_BINARY_BYTES;
    this.selfCheckTimeoutMs =
      options.selfCheckTimeoutMs ?? SELF_CHECK_TIMEOUT_MS;
    this.ackTimeoutMs = options.ackTimeoutMs ?? RESTART_ACK_TIMEOUT_MS;
    this.githubRepo =
      options.githubRepo === null
        ? null
        : options.githubRepo && isValidGitHubRepo(options.githubRepo)
          ? options.githubRepo
          : DEFAULT_NODE_RELEASE_REPO;
  }

  /** True while an update is downloading, checking, installing or restarting. */
  get busy(): boolean {
    return this.running !== undefined;
  }

  /** Where the last successful update put the new binary (for a respawn). */
  get installedPath(): string | undefined {
    return this.installed;
  }

  /** Resolves when the running update (if any) has finished, for better or worse. */
  async idle(): Promise<void> {
    await this.running;
  }

  /**
   * Checks a `node.update` request. Throws an `RpcError` (Forbidden for anything a forged or
   * replayed request could have caused and for a node that can't replace itself, Conflict
   * while another update runs, PermissionDenied for an install folder it can't write)
   * and changes nothing; otherwise reserves the nonce and the update slot and returns the
   * work, which the caller starts once it has answered the Hub (or cancels, if it couldn't).
   */
  async accept(
    params: NodeUpdateParams,
    ctx: UpdateContext,
  ): Promise<{ start(): void; cancel(): void }> {
    const { joined, sessionId, nonces } = ctx;
    // 1. A token-only node has no Hub key to check a signature with.
    if (!joined || !sessionId || !this.origin) throw refuse();
    // 2. Only for this device.
    if (params.deviceId !== joined.deviceId) throw refuse();
    // 3. Fresh, and never seen on this connection.
    const now = this.now();
    if (params.expiresAt < now || params.expiresAt > now + MAX_FUTURE_MS)
      throw refuse();
    if (nonces.has(params.nonce) || nonces.size >= MAX_NONCES) throw refuse();
    // 4. Signed by the Hub this device joined, for this connection.
    const signed = await verify(
      joined.hubPublicKey,
      nodeUpdateSigningInput(params, sessionId),
      params.sig,
    );
    if (!signed) {
      this.log.warn("refused an update the Hub didn't sign");
      throw refuse();
    }
    // Reserved before anything slow, so a replay racing this one is refused (INV-01).
    if (
      nonces.has(params.nonce) ||
      nonces.size >= MAX_NONCES ||
      params.expiresAt < this.now()
    )
      throw refuse();
    nonces.add(params.nonce);
    // 5. Exactly this host's build.
    const info = await this.info();
    if (!info.targetName || params.targetName !== info.targetName) {
      this.log.warn("refused an update for another platform's build");
      throw refuse();
    }
    // 6. One at a time, and only where we can actually replace the binary.
    if (this.running) {
      throw new RpcError(ErrorCode.Conflict, "an update is already running");
    }
    if (!info.compiled || !info.binPath || info.reason === "unsupported_os") {
      throw new RpcError(
        ErrorCode.Forbidden,
        "this node can't replace its own binary",
      );
    }
    if (!info.writable) {
      throw new RpcError(
        ErrorCode.PermissionDenied,
        "this node's install folder isn't writable",
      );
    }
    const binPath = info.binPath;
    let release: () => void = () => {};
    this.running = new Promise<void>((done) => {
      release = done;
    });
    return {
      start: () => {
        void this.run(params, binPath, ctx).finally(release);
      },
      cancel: () => {
        this.running = undefined;
        release();
      },
    };
  }

  /** Removes what an earlier update left beside the binary: its backup and stray downloads. */
  async cleanup(): Promise<void> {
    if (this.running) return;
    let info: SelfUpdateInfo;
    try {
      info = await this.info();
    } catch {
      return;
    }
    if (this.running || !info.compiled || !info.binPath || !info.writable)
      return;
    const bin = info.binPath;
    const dir = dirname(bin);
    const stray = `.${basename(bin)}.update-`;
    try {
      await this.fs.rm(`${bin}.bak`);
      await this.fs.rm(`${bin}.old`);
      for (const name of await this.fs.readdir(dir)) {
        if (name.startsWith(stray)) await this.fs.rm(join(dir, name));
      }
    } catch {
      // Best effort: a leftover file costs disk space, not correctness.
    }
  }

  private async run(
    params: NodeUpdateParams,
    binPath: string,
    ctx: UpdateContext,
  ): Promise<void> {
    const report = (progress: Omit<NodeUpdateProgressParams, "updateId">) =>
      ctx
        .report({ updateId: params.updateId, ...progress }, this.ackTimeoutMs)
        .catch(() => {
          // Progress is best effort: the Hub's own timers notice a node that went quiet.
        });
    const dir = dirname(binPath);
    const ext = this.platform === "win32" ? ".exe" : "";
    const temp = join(
      dir,
      `.${basename(binPath)}.update-${randomBytes(8).toString("hex")}${ext}`,
    );
    let swapped = false;
    try {
      this.log.info("updating this node", {
        version: params.version,
        updateId: params.updateId,
      });
      await report({ stage: "downloading", progressPct: 0 });
      const sha256 = await this.download(params, temp, (pct) => {
        void report({ stage: "downloading", progressPct: pct });
      });

      await report({ stage: "verifying" });
      if (sha256 !== params.sha256) {
        throw new UpdateFailure(
          "checksum_mismatch",
          "the download's SHA-256 isn't the signed one",
        );
      }
      if (this.platform !== "win32") await this.fs.chmod(temp, 0o755);
      if (!(await this.selfCheck(temp, this.selfCheckTimeoutMs))) {
        throw new UpdateFailure(
          "self_check_failed",
          "the new binary failed its self-check",
        );
      }

      await report({ stage: "installing" });
      await this.swap(temp, binPath);
      swapped = true;
      this.installed = binPath;

      // Refresh an active Linux GUI helper before exiting so it picks up the new binary
      // (instead of staying on the old deleted executable) and is already listening when
      // the restarted node connects to the Hub.
      await this.restartGuiHelper().catch(() => {});

      // Await the Hub's acknowledgement (bounded), so it knows to expect a reconnect.
      await report({ stage: "restarting" });
      const mode = restartModeFor(this.env, this.platform);
      this.log.info("update installed; restarting", { mode });
      ctx.restart(mode);
    } catch (error) {
      const failure =
        error instanceof UpdateFailure
          ? error
          : new UpdateFailure("internal", "the update failed");
      this.log.warn("update failed; still running the current binary", {
        code: failure.code,
      });
      if (!swapped) await this.fs.rm(temp).catch(() => {});
      await report({
        stage: "failed",
        errorCode: failure.code,
        message: failure.message,
      });
      this.running = undefined;
      return;
    }
    // Success keeps `running` set: the node is shutting down for the new binary, and a
    // second update must not start meanwhile.
  }

  /** Downloads into `temp` (created private, never followed) and returns its SHA-256. */
  private async download(
    params: NodeUpdateParams,
    temp: string,
    onProgress: (pct: number) => void,
  ): Promise<string> {
    const ghTag = this.githubRepo
      ? resolveGitHubTagForNodeVersion(params.version)
      : null;
    if (this.githubRepo && ghTag) {
      const ghUrl = buildGitHubNodeAssetUrl(
        this.githubRepo,
        ghTag,
        `${params.targetName}.gz`,
      );
      if (ghUrl) {
        try {
          const got = await this.downloadFromGitHub(
            ghUrl,
            this.githubRepo,
            temp,
            onProgress,
          );
          if (got === params.sha256) return got;
          this.log.warn(
            "GitHub Release binary digest differed from Hub-signed digest; falling back to Hub proxy",
            { version: params.version, tag: ghTag },
          );
          await this.fs.rm(temp).catch(() => {});
        } catch {
          this.log.warn(
            "direct GitHub Release download failed; falling back to Hub proxy",
            { version: params.version, tag: ghTag },
          );
          await this.fs.rm(temp).catch(() => {});
        }
      }
    }
    return this.downloadFromHub(params, temp, onProgress);
  }

  /**
   * Direct download from allowlisted GitHub Releases `.gz` asset, streaming gunzip
   * into `temp` while computing the uncompressed SHA-256. Every redirect hop is
   * restricted to GitHub's official HTTPS release CDN hosts.
   */
  private async downloadFromGitHub(
    initialUrl: string,
    repo: string,
    temp: string,
    onProgress: (pct: number) => void,
  ): Promise<string> {
    if (!isAllowedGitHubNodeUrl(initialUrl, repo, false)) {
      throw new UpdateFailure(
        "download_failed",
        "refused non-allowlisted GitHub URL",
      );
    }
    let current = initialUrl;
    const signal = AbortSignal.timeout(this.downloadTimeoutMs);
    let response: Response | undefined;
    for (let hops = 0; ; hops++) {
      try {
        response = await this.fetchFn(current, {
          redirect: "manual",
          signal,
          headers: { accept: "application/octet-stream" },
        });
      } catch {
        throw new UpdateFailure(
          "download_failed",
          "couldn't download the binary from GitHub Releases",
        );
      }
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      let next: URL | undefined;
      try {
        next = location ? new URL(location, current) : undefined;
      } catch {
        next = undefined;
      }
      if (
        !next ||
        !isAllowedGitHubNodeUrl(next.href, repo, true) ||
        hops >= MAX_REDIRECTS + 2
      ) {
        throw new UpdateFailure(
          "download_failed",
          "GitHub Release redirected to a non-allowlisted host",
        );
      }
      current = next.href;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new UpdateFailure(
        "download_failed",
        "GitHub Releases didn't serve the binary",
      );
    }
    const declared = Number(response.headers.get("content-length"));
    const total =
      Number.isFinite(declared) && declared > 0 ? declared : undefined;
    if (total !== undefined && total > this.maxBytes) {
      await response.body.cancel().catch(() => {});
      throw new UpdateFailure("too_large", "the binary is too large");
    }

    const hash = createHash("sha256");
    const file = await open(temp, "wx", 0o700).catch(() => {
      throw new UpdateFailure(
        "not_writable",
        "couldn't write beside the binary",
      );
    });
    let compressedReceived = 0;
    let uncompressedReceived = 0;
    let lastPct = 0;
    const rawBody = response.body;
    const metered = new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        compressedReceived += chunk.byteLength;
        if (compressedReceived > this.maxBytes) {
          controller.error(
            new UpdateFailure("too_large", "the binary is too large"),
          );
          return;
        }
        if (total !== undefined) {
          const pct = Math.min(
            99,
            Math.floor((compressedReceived / total) * 100),
          );
          if (pct >= lastPct + 10) {
            lastPct = pct - (pct % 10);
            onProgress(lastPct);
          }
        }
        controller.enqueue(chunk);
      },
    });
    const gunzipped = rawBody
      .pipeThrough(metered)
      .pipeThrough(
        new DecompressionStream("gzip") as unknown as ReadableWritablePair<
          Uint8Array,
          Uint8Array
        >,
      );
    try {
      const reader = gunzipped.getReader();
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (err) {
          if (err instanceof UpdateFailure) throw err;
          throw new UpdateFailure(
            "download_failed",
            "the GitHub download was interrupted",
          );
        }
        if (chunk.done) break;
        uncompressedReceived += chunk.value.byteLength;
        if (uncompressedReceived > this.maxBytes) {
          await reader.cancel().catch(() => {});
          throw new UpdateFailure("too_large", "the binary is too large");
        }
        hash.update(chunk.value);
        await file.writeFile(chunk.value);
      }
      await file.sync().catch(() => {});
    } finally {
      await file.close().catch(() => {});
    }
    return hash.digest("hex");
  }

  private async downloadFromHub(
    params: NodeUpdateParams,
    temp: string,
    onProgress: (pct: number) => void,
  ): Promise<string> {
    const origin = this.origin as string;
    let url = new URL(`/install/${params.targetName}`, origin);
    const signal = AbortSignal.timeout(this.downloadTimeoutMs);
    let response: Response | undefined;
    for (let hops = 0; ; hops++) {
      try {
        response = await this.fetchFn(url.href, {
          redirect: "manual",
          signal,
          headers: { accept: "application/octet-stream" },
        });
      } catch {
        throw new UpdateFailure(
          "download_failed",
          "couldn't download the binary",
        );
      }
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      let next: URL | undefined;
      try {
        next = location ? new URL(location, url) : undefined;
      } catch {
        next = undefined;
      }
      // INV-18: the binary comes from the Hub this device joined, over the same scheme.
      // A redirect elsewhere (or from https down to http) ends the update.
      if (!next || next.origin !== origin || hops >= MAX_REDIRECTS) {
        throw new UpdateFailure(
          "download_failed",
          "the download redirected away from the Hub",
        );
      }
      url = next;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new UpdateFailure(
        "download_failed",
        "the Hub didn't serve the binary",
      );
    }
    const declared = Number(response.headers.get("content-length"));
    const total =
      Number.isFinite(declared) && declared > 0 ? declared : undefined;
    if (total !== undefined && total > this.maxBytes) {
      await response.body.cancel().catch(() => {});
      throw new UpdateFailure("too_large", "the binary is too large");
    }

    const hash = createHash("sha256");
    // `wx`: never follow or reuse something already at this name; 0700: private until checked.
    const file = await open(temp, "wx", 0o700).catch(() => {
      throw new UpdateFailure(
        "not_writable",
        "couldn't write beside the binary",
      );
    });
    let received = 0;
    let lastPct = 0;
    try {
      const reader = response.body.getReader();
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch {
          throw new UpdateFailure(
            "download_failed",
            "the download was interrupted",
          );
        }
        if (chunk.done) break;
        received += chunk.value.byteLength;
        if (received > this.maxBytes) {
          await reader.cancel().catch(() => {});
          throw new UpdateFailure("too_large", "the binary is too large");
        }
        hash.update(chunk.value);
        await file.writeFile(chunk.value);
        if (total !== undefined) {
          const pct = Math.min(99, Math.floor((received / total) * 100));
          if (pct >= lastPct + 10) {
            lastPct = pct - (pct % 10);
            onProgress(lastPct);
          }
        }
      }
    } finally {
      await file.close().catch(() => {});
    }
    return hash.digest("hex");
  }

  /**
   * Puts `temp` where `binPath` is, keeping the old binary to roll back to. POSIX renames over
   * the running binary atomically; Windows can't, but it can rename the running .exe aside.
   */
  private async swap(temp: string, binPath: string): Promise<void> {
    const fs = this.fs;
    if (this.platform === "win32") {
      const old = `${binPath}.old`;
      await fs.rm(old).catch(() => {});
      try {
        await fs.rename(binPath, old);
      } catch {
        throw new UpdateFailure("swap_failed", "couldn't move the old binary");
      }
      try {
        await fs.rename(temp, binPath);
      } catch {
        await fs.rename(old, binPath).catch(() => {});
        throw new UpdateFailure(
          "swap_failed",
          "couldn't put the new binary in place",
        );
      }
      return;
    }
    const backup = `${binPath}.bak`;
    await fs.rm(backup).catch(() => {});
    try {
      // A hard link costs no space; a copy covers a filesystem without them.
      await fs.link(binPath, backup).catch(() => fs.copyFile(binPath, backup));
    } catch {
      throw new UpdateFailure("swap_failed", "couldn't back up the binary");
    }
    try {
      await fs.rename(temp, binPath);
    } catch {
      // rename(2) is atomic, so the old binary is normally still there. If it isn't,
      // the backup goes back.
      if (!(await fs.exists(binPath))) {
        await fs.rename(backup, binPath).catch(() => {});
      }
      throw new UpdateFailure(
        "swap_failed",
        "couldn't put the new binary in place",
      );
    }
  }
}
