import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, readdirSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  ManagedRuntimeId,
  RuntimeVersion,
  type RuntimeView,
} from "@bokybot/protocol";
import { z } from "zod";
import { hubChildEnv } from "../child-env.ts";
import type { Logger } from "../log.ts";
import { egressPolicy, type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup } from "../providers/hosts.ts";
import { runtimeRegistry } from "./index.ts";
import {
  ANTIGRAVITY_MANIFEST_BASE,
  ANTIGRAVITY_TARGETS,
  antigravityArtifact,
  CLAUDE_PACKAGE,
  type ClaudeNative,
  CODE_MODE_HOST_FILE,
  CODEX_ASSETS,
  CODEX_CODE_MODE_HOST,
  codexArtifact,
  grokArtifact,
  npmArtifact,
  OPENCODE_ASSETS,
  opencodeArtifact,
  parseAntigravityManifest,
  parseRuntimeLock,
  type RuntimeArtifact,
  type RuntimePlatform,
} from "./lock.ts";
import lockJson from "./runtimes.lock.json";
import { harnessWhich } from "./scan.ts";
import type { RuntimeAdapter } from "./types.ts";

const IDS = ManagedRuntimeId.options;
/** The runtimes the Hub installs, updates and repairs. */
const INSTALLABLE = [
  "claude-code",
  "codex",
  "antigravity",
  "grok",
  "opencode",
] as const;
const installable = (id: ManagedRuntimeId) =>
  (INSTALLABLE as readonly string[]).includes(id);
/** The command each runtime is found by on the machine. */
const BIN: Record<ManagedRuntimeId, string> = {
  "claude-code": "claude",
  codex: "codex",
  grok: "grok",
  opencode: "opencode",
  commandcode: "commandcode",
  antigravity: "agy",
};
const SIX_HOURS = 6 * 60 * 60 * 1000;
const MAX_DOWNLOAD = 512 * 1024 * 1024;
const INSTALL_TIMEOUT = 10 * 60 * 1000;
const NAMES: Record<ManagedRuntimeId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  opencode: "OpenCode",
  commandcode: "Command Code",
  antigravity: "Antigravity",
};
const sha = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");
const safePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (p) =>
      !isAbsolute(p) &&
      !p.split(/[\\/]/).some((s) => s === ".." || s === "." || !s),
  );
const RecordSchema = z.object({
  version: RuntimeVersion,
  files: z
    .record(safePath, z.string().regex(/^[a-f0-9]{64}$/))
    .refine((f) => Object.keys(f).length > 0),
});
const Pointer = z.object({
  version: RuntimeVersion,
  recordHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type RuntimeCommand = (
  argv: string[],
  options: { env: Record<string, string>; signal: AbortSignal },
) => Promise<string>;

/** Bounded output is discarded on failure: package scripts/stderr must never leak Hub secrets. */
export const runtimeCommand: RuntimeCommand = async (argv, options) => {
  options.signal.throwIfAborted();
  const child = Bun.spawn(argv, {
    env: options.env,
    detached: true,
    stdout: "pipe",
    stderr: "ignore",
  });
  const abort = () => {
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch {
      /* The command may already have exited. */
    }
  };
  options.signal.addEventListener("abort", abort, { once: true });
  if (options.signal.aborted) abort();
  try {
    const reader = child.stdout.getReader();
    let output = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      output += new TextDecoder().decode(value);
      if (output.length > 64 * 1024)
        throw new Error("Runtime command output limit");
    }
    if ((await child.exited) !== 0 || options.signal.aborted)
      throw new Error("Runtime command failed");
    return output;
  } finally {
    abort();
    await child.exited;
    options.signal.removeEventListener("abort", abort);
  }
};

/**
 * Bound on a verification/detection shared by concurrent callers. It runs under its own
 * signal (never a caller's), so one caller cancelling cannot abort it for the others.
 */
const SHARED_VERIFY_TIMEOUT_MS = 5 * 60_000;

/** An internal signal that aborts after `ms` (or when `parent` aborts); `done()` cleans up. */
export function detachedSignal(
  ms: number,
  parent?: AbortSignal,
): {
  signal: AbortSignal;
  done: () => void;
} {
  const controller = new AbortController();
  const onParentAbort = () =>
    controller.abort(parent?.reason ?? new Error("Runtime manager closed"));
  if (parent?.aborted) {
    onParentAbort();
    return { signal: controller.signal, done: () => {} };
  }
  parent?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error("Runtime operation timed out")),
    ms,
  );
  (timer as { unref?: () => void }).unref?.();
  return {
    signal: controller.signal,
    done: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

/**
 * SHA-256 of a file, streamed in bounded chunks and yielding to the event loop between
 * them, so hashing a 400+ MB runtime binary (Claude Code 2.1.x) never blocks the Hub's
 * event loop or starves node WebSocket heartbeats, and never holds the whole file in memory.
 */
export async function sha256File(
  path: string,
  chunkBytes = 1024 * 1024,
): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(path, { highWaterMark: chunkBytes });
  for await (const chunk of stream) {
    hash.update(chunk as Uint8Array);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return hash.digest("hex");
}

function abortable<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task;
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("Runtime operation cancelled"));
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void task.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/**
 * M5: Re-stat caching cannot trust files whose mtime or ctime fell within 25 ms of lookup,
 * because coarse filesystem timestamp ticks could otherwise mask a same-length overwrite.
 */
const RACY_WINDOW_NS = 25_000_000n;
const SYSTEM_VERSION_TTL_MS = 5 * 60_000;

interface StatStamp {
  kind: "dir" | "file" | "symlink";
  dev: bigint;
  ino: bigint;
  mode: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  target?: StatStamp;
}

interface VerifiedTree {
  installJson: StatStamp;
  entries: Map<string, StatStamp>;
}

interface VerifiedCacheEntry {
  version: string;
  recordHash: string;
  tree: VerifiedTree;
}

function toStamp(
  kind: StatStamp["kind"],
  st: Awaited<ReturnType<typeof lstat>>,
  target?: StatStamp,
): StatStamp {
  const b = st as unknown as {
    dev: bigint | number;
    ino: bigint | number;
    mode: bigint | number;
    size: bigint | number;
    mtimeNs?: bigint;
    ctimeNs?: bigint;
    mtimeMs: number;
    ctimeMs: number;
  };
  return {
    kind,
    dev: BigInt(b.dev),
    ino: BigInt(b.ino),
    mode: BigInt(b.mode),
    size: BigInt(b.size),
    mtimeNs: b.mtimeNs ?? BigInt(Math.trunc(b.mtimeMs * 1_000_000)),
    ctimeNs: b.ctimeNs ?? BigInt(Math.trunc(b.ctimeMs * 1_000_000)),
    ...(target ? { target } : {}),
  };
}

function sameStamp(a: StatStamp, b: StatStamp, nowNs: bigint): boolean {
  if (
    a.kind !== b.kind ||
    a.dev !== b.dev ||
    a.ino !== b.ino ||
    a.mode !== b.mode ||
    a.size !== b.size ||
    a.mtimeNs !== b.mtimeNs ||
    a.ctimeNs !== b.ctimeNs
  )
    return false;
  if (nowNs - b.mtimeNs < RACY_WINDOW_NS || nowNs - b.ctimeNs < RACY_WINDOW_NS)
    return false;
  if (a.target || b.target) {
    if (!a.target || !b.target) return false;
    return sameStamp(a.target, b.target, nowNs);
  }
  return true;
}

function sameTree(
  cached: VerifiedTree,
  nowTree: VerifiedTree,
  nowNs: bigint,
): boolean {
  if (!sameStamp(cached.installJson, nowTree.installJson, nowNs)) return false;
  if (cached.entries.size !== nowTree.entries.size) return false;
  for (const [rel, stamp] of cached.entries) {
    const current = nowTree.entries.get(rel);
    if (!current || !sameStamp(stamp, current, nowNs)) return false;
  }
  return true;
}

/** DF-54: why an install failed, written for the owner: never a header, token or child output. */
class InstallError extends Error {
  constructor(
    message: string,
    readonly step?: InstallStep,
  ) {
    super(message);
  }
}

const VERIFICATION_FALLBACK_REASON =
  "Runtime failed verification or is unavailable";

const VERIFICATION_REASONS = new Set<string>([
  "Runtime files failed verification",
  "Runtime install record failed verification",
  "Runtime version check failed",
  "Runtime file escapes install",
  "Runtime file limit",
  "Runtime size limit",
  "Runtime unavailable",
  VERIFICATION_FALLBACK_REASON,
]);

function classifyVerificationReason(error: unknown): string {
  if (error instanceof RuntimeVerificationError) return error.reason;
  if (error instanceof Error && VERIFICATION_REASONS.has(error.message)) {
    return error.message;
  }
  return VERIFICATION_FALLBACK_REASON;
}

/**
 * Safe, Hub-authored error thrown when a managed runtime fails verification or is
 * unavailable on `acquire()`. `reason` is strictly limited to fixed Hub-authored
 * classifications (never child output, file paths, or secrets — INV-07).
 */
export class RuntimeVerificationError extends Error {
  override readonly name = "RuntimeVerificationError";
  readonly runtimeId: ManagedRuntimeId;
  readonly reason: string;

  constructor(runtimeId: ManagedRuntimeId, reason: string) {
    super(VERIFICATION_FALLBACK_REASON);
    this.runtimeId = runtimeId;
    this.reason = VERIFICATION_REASONS.has(reason)
      ? reason
      : VERIFICATION_FALLBACK_REASON;
  }
}

/**
 * Recursively locks a managed runtime version tree read-only on POSIX (`0o500` on
 * directories bottom-up and executable files, `0o400` on non-executable files),
 * using `lstat` so symlinks are never followed. Returns whether any mode changed.
 */
export async function lockTreeReadOnly(rootPath: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  const st = await lstat(rootPath);
  if (st.isSymbolicLink()) return false;
  if (st.isDirectory()) {
    let changed = false;
    for (const name of await readdir(rootPath)) {
      if (await lockTreeReadOnly(join(rootPath, name))) changed = true;
    }
    if ((st.mode & 0o777) !== 0o500) {
      await chmod(rootPath, 0o500);
      changed = true;
    }
    return changed;
  }
  if (st.isFile()) {
    const target = (st.mode & 0o111) !== 0 ? 0o500 : 0o400;
    if ((st.mode & 0o777) !== target) {
      await chmod(rootPath, target);
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Recursively restores owner write permissions on a locked runtime tree on POSIX
 * (`0o700` on directories top-down and executable files, `0o600` on non-executable
 * files), skipping symlinks and ignoring `ENOENT`.
 */
export async function unlockTree(rootPath: string): Promise<void> {
  if (process.platform === "win32") return;
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(rootPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    if ((st.mode & 0o777) !== 0o700) {
      await chmod(rootPath, 0o700);
    }
    for (const name of await readdir(rootPath)) {
      await unlockTree(join(rootPath, name));
    }
  } else if (st.isFile()) {
    const target = (st.mode & 0o111) !== 0 ? 0o700 : 0o600;
    if ((st.mode & 0o777) !== target) {
      await chmod(rootPath, target);
    }
  }
}
type InstallStep =
  | "wait"
  | "download"
  | "integrity"
  | "extract"
  | "verify"
  | "activate";
export type InstallOutcome =
  | { ok: true; version: string }
  | { ok: false; error: string };

export type Libc = "glibc" | "musl";
/**
 * DF-54: which Claude Code platform package runs here. A glibc runtime reports its version;
 * otherwise a musl loader in /lib means musl. Neither: unknown, and nothing is installed.
 */

/**
 * The `x.y.z` a runtime's `--version` prints, or null. Codex prints `codex-cli 0.9.0`, Grok
 * `grok 1.0.70 (f50904eaee6c) [stable]` (OB-11), Claude Code `2.1.3 (Claude Code)`, OpenCode
 * 2.2 `opencode v2.2.7` (OB-65), and Antigravity CLI `1.5.14` (or `antigravity 1.5.14`).
 */
export function parseRuntimeVersion(output: string): string | null {
  const pattern =
    /^(?:codex-cli\s+|grok\s+|opencode\s+v?|antigravity\s+v?|agy\s+v?)?(\d+\.\d+\.\d+)(?:-\d+)?(?:\s+\(Claude Code\)|\s+\([0-9a-f]{6,40}\)(?:\s+\[[a-z]+\])?)?$/;
  return output.trim().match(pattern)?.[1] ?? null;
}

export function detectLibc(): Libc | null {
  try {
    const report = process.report?.getReport?.() as
      | { header?: { glibcVersionRuntime?: unknown } }
      | undefined;
    if (typeof report?.header?.glibcVersionRuntime === "string") return "glibc";
  } catch {
    /* No report on this runtime: fall back to the loader. */
  }
  try {
    if (readdirSync("/lib").some((n) => n.startsWith("ld-musl-")))
      return "musl";
  } catch {
    /* No /lib. */
  }
  return null;
}
const duration = (ms: number) =>
  ms >= 60_000
    ? `${Math.round(ms / 60_000)} minutes`
    : ms >= 1000
      ? `${Math.round(ms / 1000)} seconds`
      : `${ms} ms`;

export interface RuntimeManagerOptions {
  dataDir: string;
  env: Record<string, string>;
  platform?: string;
  lock?: unknown;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  command?: RuntimeCommand;
  which?: (name: string) => string | null;
  /** Detected when absent (`detectLibc`); `null` is an unknown libc. */
  libc?: Libc | null;
  /** One line per failed install: runtime, step and reason only. */
  logger?: Pick<Logger, "warn">;
  installTimeoutMs?: number;
  /** OB-58: an install, repair or update changed what a harness scan would report. */
  onChange?: (id?: ManagedRuntimeId, ok?: boolean) => void;
}

/** DF-33: artifacts are verified before executing them; pointer rename is the activation boundary. */
export function createRuntimeManager(options: RuntimeManagerOptions) {
  const lock = parseRuntimeLock(options.lock ?? lockJson);
  const platform = options.platform ?? `${process.platform}-${process.arch}`;
  const supported = Object.hasOwn(CODEX_ASSETS, platform);
  const target = platform as RuntimePlatform;
  const libc = supported
    ? options.libc !== undefined
      ? options.libc
      : detectLibc()
    : null;
  const native: ClaudeNative | undefined =
    supported && libc
      ? `${target}${libc === "musl" ? "-musl" : ""}`
      : undefined;
  const installTimeout = options.installTimeoutMs ?? INSTALL_TIMEOUT;
  const root = resolve(options.dataDir, "runtimes");
  const env = hubChildEnv(options.env);
  const command = options.command ?? runtimeCommand;
  // PR-355: the scan's resolver, so the CLI setup found is the one that runs.
  const which =
    options.which ?? ((name: string) => harnessWhich(name, options.env));
  const fetcher = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const egress = egressPolicy();
  async function request(url: string | URL, signal: AbortSignal, what: string) {
    const host = new URL(url).hostname;
    let addresses: string[];
    try {
      addresses = await abortable(lookup(host), signal);
    } catch (error) {
      if (signal.aborted) throw error;
      throw new InstallError(`Couldn't look up ${host}`);
    }
    if (egress.check(addresses) !== "ok")
      throw new InstallError("Download blocked by the egress policy");
    try {
      return await fetcher(
        String(url),
        {
          method: "GET",
          headers: { "User-Agent": "BokyBot-runtime-manager" },
          redirect: "manual",
          signal,
        },
        addresses,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      throw new InstallError(`Couldn't download ${what} (network error)`);
    }
  }
  const states = new Map<
    ManagedRuntimeId,
    {
      progress?: RuntimeView["progress"];
      error?: string | undefined;
      controller?: AbortController;
      task?: Promise<InstallOutcome> | undefined;
    }
  >();
  const offers = new Map<ManagedRuntimeId, RuntimeArtifact>();
  const active = new Map<ManagedRuntimeId, number>();
  const idle = new Map<ManagedRuntimeId, Set<() => void>>();
  const verifiedCache = new Map<ManagedRuntimeId, VerifiedCacheEntry>();
  const systemCache = new Map<
    ManagedRuntimeId,
    { path: string; stamp: StatStamp; version: string; cachedAt: number }
  >();
  const verifiedPending = new Map<
    string,
    Promise<{ status: "managed"; path: string; version: string }>
  >();
  const detectPending = new Map<
    ManagedRuntimeId,
    Promise<
      | { status: "managed"; path: string; version: string }
      | { status: "system"; path: string; version: string }
      | { status: "missing"; path?: string; version?: string }
    >
  >();
  let timer: ReturnType<typeof setInterval> | undefined;
  let checking: Promise<void> | undefined;
  const checks = new AbortController();
  let closed = false;
  const dir = (id: ManagedRuntimeId) => join(root, id);
  const binary = (id: ManagedRuntimeId) =>
    id === "codex"
      ? "codex"
      : id === "antigravity"
        ? "antigravity"
        : id === "grok"
          ? "grok"
          : id === "opencode"
            ? "opencode"
            : "node_modules/.bin/claude";
  const childEnv = (id: ManagedRuntimeId) => {
    const home = join(dir(id), "home");
    return {
      ...env,
      HOME: home,
      ...(id === "codex"
        ? { CODEX_HOME: home }
        : id === "antigravity"
          ? {
              GEMINI_HOME: home,
              TMPDIR: join(home, "antigravity-acp", "tmp"),
              AGY_CLI_DISABLE_AUTO_UPDATE: "1",
            }
          : id === "grok"
            ? {}
            : id === "opencode"
              ? {
                  XDG_CONFIG_HOME: join(home, ".config"),
                  XDG_DATA_HOME: join(home, ".local", "share"),
                }
              : id === "commandcode"
                ? { COMMANDCODE_SKIP_UPDATES: "1" }
                : { CLAUDE_CONFIG_DIR: home, DISABLE_AUTOUPDATER: "1" }),
    };
  };
  const newer = (a: string, b: string) => {
    const left = a.split(".").map(Number);
    const right = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) {
      const delta = (left[i] ?? 0) - (right[i] ?? 0);
      if (delta) return delta > 0;
    }
    return false;
  };
  const pinned = (id: ManagedRuntimeId): RuntimeArtifact | undefined =>
    !installable(id)
      ? undefined
      : id === "claude-code"
        ? native
          ? npmArtifact(lock[id].version, lock[id].integrity, {
              platform: native,
              integrity: lock[id].native[native],
            })
          : undefined
        : id === "antigravity"
          ? native
            ? antigravityArtifact(
                lock.antigravity.version,
                lock.antigravity.build,
                native,
                lock.antigravity.assets[native].sha512,
              )
            : undefined
          : id === "grok"
            ? supported
              ? grokArtifact(
                  lock.grok.version,
                  target,
                  lock.grok.assets[target].sha256,
                )
              : undefined
            : id === "opencode"
              ? native
                ? opencodeArtifact(
                    lock.opencode.version,
                    native,
                    lock.opencode.assets[native].sha256,
                  )
                : undefined
              : supported
                ? codexArtifact(
                    lock.codex.version,
                    target,
                    lock.codex.assets[target].sha256,
                    lock.codex.assets[target].codeModeHost.sha256,
                  )
                : undefined;

  /** OB-B3: whether the verified artifact for this Codex version carries a code-mode host. */
  const shipsCodeModeHost = (version: string) =>
    [pinned("codex"), offers.get("codex")].some(
      (a) => a?.version === version && a.native !== undefined,
    );
  const candidate = (id: ManagedRuntimeId) => {
    const pin = pinned(id);
    const offer = offers.get(id);
    return offer && (!pin || newer(offer.version, pin.version)) ? offer : pin;
  };
  async function download(
    url: string,
    signal: AbortSignal,
    what: string,
    limit = MAX_DOWNLOAD,
  ) {
    let response = await request(url, signal, what);
    if (
      response.status === 302 &&
      (url.startsWith("https://github.com/openai/codex/releases/download/") ||
        url.startsWith(
          "https://github.com/anomalyco/opencode/releases/download/",
        ))
    ) {
      const location = response.headers.get("location");
      const refused = new InstallError(`Download redirect refused for ${what}`);
      if (!location || !URL.canParse(location)) throw refused;
      const next = new URL(location);
      if (
        next.protocol !== "https:" ||
        next.hostname !== "release-assets.githubusercontent.com" ||
        next.port ||
        next.username ||
        next.password
      )
        throw refused;
      await response.body?.cancel();
      response = await request(next, signal, what);
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new InstallError(
        `Couldn't download ${what} (HTTP ${response.status})`,
      );
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit)
          throw new InstallError(`${what} is larger than the download limit`);
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    return Buffer.concat(chunks);
  }
  async function metadata(url: string) {
    const bytes = await download(
      url,
      AbortSignal.any([checks.signal, AbortSignal.timeout(15000)]),
      "runtime metadata",
      2 * 1024 * 1024,
    );
    return JSON.parse(bytes.toString()) as unknown;
  }
  async function check() {
    if (checking) return checking;
    checking = (async () => {
      await Promise.all(
        INSTALLABLE.map(async (id) => {
          try {
            if (id === "claude-code") {
              if (!native) throw new Error("Unsupported platform");
              const data = z
                .object({
                  name: z.literal(CLAUDE_PACKAGE),
                  version: RuntimeVersion,
                  dist: z.object({
                    integrity: z.string(),
                    tarball: z.string(),
                  }),
                })
                .parse(
                  await metadata(
                    `https://registry.npmjs.org/${CLAUDE_PACKAGE}/latest`,
                  ),
                );
              // DF-54: an offer must carry its platform package's hash too, or the pin stays.
              const binary = z
                .object({
                  name: z.literal(`${CLAUDE_PACKAGE}-${native}`),
                  version: z.literal(data.version),
                  dist: z.object({
                    integrity: z.string(),
                    tarball: z.string(),
                  }),
                })
                .parse(
                  await metadata(
                    `https://registry.npmjs.org/${CLAUDE_PACKAGE}-${native}/${data.version}`,
                  ),
                );
              const artifact = npmArtifact(data.version, data.dist.integrity, {
                platform: native,
                integrity: binary.dist.integrity,
              });
              if (
                data.dist.tarball !== artifact.url ||
                binary.dist.tarball !== artifact.native?.url
              )
                throw new Error("Unexpected artifact URL");
              offers.set(id, artifact);
            } else if (id === "antigravity") {
              if (!native) throw new Error("Unsupported platform");
              const manifest = await metadata(
                `${ANTIGRAVITY_MANIFEST_BASE}/${ANTIGRAVITY_TARGETS[native].manifest}.json`,
              );
              const artifact = parseAntigravityManifest(manifest, native);
              if (!artifact) throw new Error("Unexpected artifact manifest");
              offers.set(id, artifact);
            } else if (id === "opencode" && native) {
              const data = z
                .object({
                  tag_name: z.string(),
                  assets: z
                    .array(
                      z.object({
                        name: z.string(),
                        digest: z.string().nullable().optional(),
                        browser_download_url: z.string(),
                      }),
                    )
                    .max(256),
                })
                .parse(
                  await metadata(
                    "https://api.github.com/repos/anomalyco/opencode/releases/latest",
                  ),
                );
              const asset = data.assets.find(
                (a) => a.name === `${OPENCODE_ASSETS[native]}.tar.gz`,
              );
              if (!asset?.digest?.match(/^sha256:[a-f0-9]{64}$/))
                throw new Error("Missing artifact hash");
              const artifact = opencodeArtifact(
                data.tag_name.replace(/^v/, ""),
                native,
                asset.digest.slice(7),
              );
              if (artifact.url !== asset.browser_download_url)
                throw new Error("Unexpected artifact URL");
              offers.set(id, artifact);
            } else if (id === "codex" && supported) {
              const data = z
                .object({
                  tag_name: z.string(),
                  assets: z
                    .array(
                      z.object({
                        name: z.string(),
                        digest: z.string().nullable().optional(),
                        browser_download_url: z.string(),
                      }),
                    )
                    .max(256),
                })
                .parse(
                  await metadata(
                    "https://api.github.com/repos/openai/codex/releases/latest",
                  ),
                );
              const asset = data.assets.find(
                (a) => a.name === `${CODEX_ASSETS[target]}.tar.gz`,
              );
              if (!asset?.digest?.match(/^sha256:[a-f0-9]{64}$/))
                throw new Error("Missing artifact hash");
              // OB-B3: a release that ships a code-mode host must have it hashed too.
              const host = data.assets.find(
                (a) => a.name === `${CODEX_CODE_MODE_HOST[target]}.tar.gz`,
              );
              if (host && !host.digest?.match(/^sha256:[a-f0-9]{64}$/))
                throw new Error("Missing artifact hash");
              const artifact = codexArtifact(
                data.tag_name.replace(/^rust-v/, ""),
                target,
                asset.digest.slice(7),
                host?.digest?.slice(7),
              );
              if (
                artifact.url !== asset.browser_download_url ||
                (host && artifact.native?.url !== host.browser_download_url)
              )
                throw new Error("Unexpected artifact URL");
              offers.set(id, artifact);
            }
          } catch {
            offers.delete(id);
          }
        }),
      );
    })().finally(() => {
      checking = undefined;
    });
    return checking;
  }
  async function version(
    id: ManagedRuntimeId,
    path: string,
    signal?: AbortSignal,
  ) {
    await mkdir(join(dir(id), "home"), { recursive: true, mode: 0o700 });
    if (id === "antigravity") {
      await mkdir(join(dir(id), "home", "antigravity-acp", "tmp"), {
        recursive: true,
        mode: 0o700,
      });
    }
    let output: string;
    try {
      output = await command([path, "--version"], {
        env: childEnv(id),
        signal: AbortSignal.any([
          AbortSignal.timeout(15000),
          ...(signal ? [signal] : []),
        ]),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error("Runtime version check failed");
    }
    const parsed = parseRuntimeVersion(output);
    if (!parsed) throw new Error("Runtime version check failed");
    return RuntimeVersion.parse(parsed);
  }
  async function inventory(base: string) {
    const files = Object.create(null) as Record<string, string>;
    let count = 0;
    let total = 0;
    // DF-54: `.bin/claude` links to the 250 MB platform binary; hash each real file once.
    const hashed = new Map<string, string>();
    // `actual` is canonical, so the boundary must be too: a symlinked data dir is valid.
    const real = await realpath(base);
    const visit = async (sub: string) => {
      for (const entry of await readdir(join(base, sub), {
        withFileTypes: true,
      })) {
        const rel = sub ? `${sub}/${entry.name}` : entry.name;
        if (!sub && entry.name === "install.json") continue;
        safePath.parse(rel);
        if (++count > 50000) throw new Error("Runtime file limit");
        if (entry.isDirectory()) await visit(rel);
        else {
          const path = join(base, rel);
          const actual = await realpath(path);
          const boundary = relative(real, actual);
          if (
            isAbsolute(boundary) ||
            boundary === ".." ||
            boundary.startsWith("../") ||
            !(await lstat(actual)).isFile()
          )
            throw new Error("Runtime file escapes install");
          let hash = hashed.get(actual);
          if (!hash) {
            total += (await lstat(actual)).size;
            if (total > 1024 * 1024 * 1024)
              throw new Error("Runtime size limit");
            hash = await sha256File(actual);
            hashed.set(actual, hash);
          }
          files[rel] = hash;
        }
      }
    };
    await visit("");
    return files;
  }
  const exists = (path: string) =>
    lstat(path).then(
      () => true,
      () => false,
    );
  async function pointer(id: ManagedRuntimeId) {
    try {
      return Pointer.parse(
        JSON.parse(await readFile(join(dir(id), "active.json"), "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error("Runtime install record failed verification");
    }
  }
  async function statTree(base: string): Promise<VerifiedTree> {
    const ij = await lstat(join(base, "install.json"), { bigint: true });
    if (ij.isSymbolicLink() || !ij.isFile())
      throw new Error("Runtime install record failed verification");
    const installJson = toStamp("file", ij as never);
    const entries = new Map<string, StatStamp>();
    let count = 0;
    let realBase: string | undefined;
    const visit = async (sub: string) => {
      for (const entry of await readdir(join(base, sub), {
        withFileTypes: true,
      })) {
        const rel = sub ? `${sub}/${entry.name}` : entry.name;
        if (!sub && entry.name === "install.json") continue;
        safePath.parse(rel);
        if (++count > 50000) throw new Error("Runtime file limit");
        const full = join(base, rel);
        const st = await lstat(full, { bigint: true });
        if (st.isDirectory()) {
          entries.set(rel, toStamp("dir", st as never));
          await visit(rel);
        } else if (st.isSymbolicLink()) {
          realBase ??= await realpath(base);
          const actual = await realpath(full);
          const boundary = relative(realBase, actual);
          if (
            isAbsolute(boundary) ||
            boundary === ".." ||
            boundary.startsWith("../")
          )
            throw new Error("Runtime file escapes install");
          const target = await lstat(actual, { bigint: true });
          if (!target.isFile()) throw new Error("Runtime file escapes install");
          entries.set(
            rel,
            toStamp("symlink", st as never, toStamp("file", target as never)),
          );
        } else if (st.isFile()) {
          entries.set(rel, toStamp("file", st as never));
        } else {
          throw new Error("Runtime file escapes install");
        }
      }
    };
    await visit("");
    return { installJson, entries };
  }
  async function statBinary(filePath: string): Promise<StatStamp | null> {
    try {
      const st = await lstat(filePath, { bigint: true });
      if (st.isSymbolicLink()) {
        const actual = await realpath(filePath);
        const target = await lstat(actual, { bigint: true });
        if (!target.isFile()) return null;
        return toStamp(
          "symlink",
          st as never,
          toStamp("file", target as never),
        );
      }
      if (st.isFile()) return toStamp("file", st as never);
      return null;
    } catch {
      return null;
    }
  }
  async function verified(
    id: ManagedRuntimeId,
    current: z.infer<typeof Pointer>,
    signal?: AbortSignal,
  ) {
    const base = join(dir(id), current.version);
    const cached = verifiedCache.get(id);
    if (
      cached &&
      cached.version === current.version &&
      cached.recordHash === current.recordHash
    ) {
      try {
        const nowNs = BigInt(Date.now()) * 1_000_000n;
        const nowTree = await statTree(base);
        if (sameTree(cached.tree, nowTree, nowNs)) {
          return {
            status: "managed" as const,
            path: join(base, binary(id)),
            version: current.version,
          };
        }
      } catch {
        // Fall through to full SHA-256 verification so tampering rejects cleanly.
      }
      verifiedCache.delete(id);
    }
    let record: z.infer<typeof RecordSchema>;
    try {
      const ijStat = await lstat(join(base, "install.json"), { bigint: true });
      if (ijStat.isSymbolicLink() || !ijStat.isFile())
        throw new Error("Runtime install record failed verification");
      const raw = await readFile(join(base, "install.json"));
      if (raw.length > 8 * 1024 * 1024 || sha(raw) !== current.recordHash)
        throw new Error("Runtime install record failed verification");
      record = RecordSchema.parse(JSON.parse(raw.toString()));
    } catch {
      throw new Error("Runtime install record failed verification");
    }
    const files = await inventory(base);
    if (
      record.version !== current.version ||
      !files[binary(id)] ||
      (id === "codex" &&
        shipsCodeModeHost(current.version) &&
        !files[CODE_MODE_HOST_FILE]) ||
      Object.keys(files).length !== Object.keys(record.files).length ||
      Object.entries(files).some(([p, hash]) => record.files[p] !== hash)
    )
      throw new Error("Runtime files failed verification");
    const path = join(base, binary(id));
    if ((await version(id, path, signal)) !== current.version)
      throw new Error("Runtime version check failed");
    const tree = await statTree(base).catch(() => undefined);
    if (tree) {
      verifiedCache.set(id, {
        version: current.version,
        recordHash: current.recordHash,
        tree,
      });
    }
    return { status: "managed" as const, path, version: current.version };
  }
  async function verifyManaged(
    id: ManagedRuntimeId,
    current: z.infer<typeof Pointer>,
    signal?: AbortSignal,
  ) {
    const key = `${id}:${current.version}:${current.recordHash}`;
    let task = verifiedPending.get(key);
    if (!task) {
      // Shared by every concurrent caller, so it runs under its own bounded signal, never
      // the first caller's: that caller cancelling must not abort (and poison with a
      // `RuntimeVerificationError`) the verification a second caller is still waiting on.
      const shared = detachedSignal(SHARED_VERIFY_TIMEOUT_MS, checks.signal);
      task = verified(id, current, shared.signal).finally(() => {
        shared.done();
        if (verifiedPending.get(key) === task) verifiedPending.delete(key);
      });
      verifiedPending.set(key, task);
    }
    // Each caller races only its own signal against the shared task.
    return signal ? abortable(task, signal) : task;
  }
  async function runDetect(id: ManagedRuntimeId, signal?: AbortSignal) {
    const current = await pointer(id);
    if (current) return verifyManaged(id, current, signal);
    // OB-99 (Sol, #566): Antigravity runs only the Hub's own pinned, SHA-512-verified copy of
    // Google's binary; an `agy` on PATH can't be verified, so it is never offered.
    const path = id === "antigravity" ? null : which(BIN[id]);
    if (path) {
      const stamp = await statBinary(path);
      const cached = systemCache.get(id);
      const nowMs = Date.now();
      if (
        stamp &&
        cached &&
        cached.path === path &&
        nowMs - cached.cachedAt < SYSTEM_VERSION_TTL_MS &&
        sameStamp(cached.stamp, stamp, BigInt(nowMs) * 1_000_000n)
      ) {
        return {
          status: "system" as const,
          path,
          version: cached.version,
        };
      }
      systemCache.delete(id);
      const ver = await version(id, path, signal);
      if (stamp) {
        systemCache.set(id, {
          path,
          stamp,
          version: ver,
          cachedAt: Date.now(),
        });
      }
      return {
        status: "system" as const,
        path,
        version: ver,
      };
    }
    systemCache.delete(id);
    return { status: "missing" as const };
  }
  async function detect(id: ManagedRuntimeId, signal?: AbortSignal) {
    let task = detectPending.get(id);
    if (!task) {
      // As in `verifyManaged`: the shared detection is detached from caller 1's signal.
      const shared = detachedSignal(SHARED_VERIFY_TIMEOUT_MS, checks.signal);
      task = runDetect(id, shared.signal).finally(() => {
        shared.done();
        if (detectPending.get(id) === task) detectPending.delete(id);
      });
      detectPending.set(id, task);
    }
    return signal ? abortable(task, signal) : task;
  }
  /** DF-47: the verified DF-33 copy only; one that fails verification is not offered. */
  async function managed(id: ManagedRuntimeId, signal?: AbortSignal) {
    try {
      const current = await pointer(id);
      return current ? await verifyManaged(id, current, signal) : null;
    } catch {
      return null;
    }
  }
  async function list(): Promise<Omit<RuntimeView, "bots">[]> {
    return Promise.all(
      IDS.map(async (id) => {
        const state = states.get(id);
        let install: Awaited<ReturnType<typeof detect>>;
        let error = state?.error;
        try {
          install = await detect(id);
        } catch {
          install = { status: "missing" };
          error =
            "Runtime install failed verification. Check managed runtime files.";
        }
        const latest = candidate(id);
        const available =
          latest &&
          (!install.version || !newer(install.version, latest.version));
        return {
          id,
          ...install,
          ...(available && latest ? { latest: latest.version } : {}),
          ...(state?.progress ? { progress: state.progress } : {}),
          ...(error ? { error } : {}),
        };
      }),
    );
  }
  function cancel(id: ManagedRuntimeId) {
    states.get(id)?.controller?.abort();
  }
  /** The bytes of one artifact, kept only if they match its pinned or upstream hash. */
  async function fetchVerified(artifact: RuntimeArtifact, signal: AbortSignal) {
    const what = `${artifact.name} ${artifact.version}`;
    const bytes = await download(artifact.url, signal, what);
    const algo = artifact.integrity.startsWith("sha256:") ? "sha256" : "sha512";
    const encoding =
      artifact.integrity.startsWith("sha256:") ||
      artifact.integrity.startsWith("sha512:")
        ? "hex"
        : "base64";
    const expected = Buffer.from(artifact.integrity.slice(7), encoding);
    const actual = createHash(algo).update(bytes).digest();
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
      throw new InstallError(`Integrity check failed for ${what}`, "integrity");
    return bytes;
  }
  /**
   * DF-54: an npm tarball's `package/` files under `dest`, written by us (never a package
   * manager, never its scripts). Only `executable` gets 0700; anything else is 0600.
   */
  async function unpack(
    bytes: Uint8Array,
    dest: string,
    what: string,
    executable?: string,
  ) {
    const invalid = new InstallError(`The ${what} archive is invalid`);
    let entries: Map<string, Blob>;
    try {
      entries = await new Bun.Archive(bytes).files();
    } catch {
      throw invalid;
    }
    let total = 0;
    let found = false;
    for (const [name, file] of entries) {
      if (!name.startsWith("package/")) continue;
      const rel = name.slice("package/".length);
      if (!safePath.safeParse(rel).success) throw invalid;
      total += file.size;
      if (total > 512 * 1024 * 1024) throw invalid;
      const path = join(dest, rel);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const mode = rel === executable ? 0o700 : 0o600;
      await writeFile(path, await file.bytes(), { mode });
      await chmod(path, mode);
      if (rel === executable) found = file.size > 0;
    }
    if (executable !== undefined && !found) throw invalid;
  }
  function install(id: ManagedRuntimeId): Promise<InstallOutcome> {
    if (closed || states.get(id)?.task)
      throw new Error("Runtime install already in progress");
    const controller = new AbortController();
    const state = {
      controller,
      progress: "waiting" as RuntimeView["progress"],
      error: undefined as string | undefined,
      task: undefined as Promise<InstallOutcome> | undefined,
    };
    states.set(id, state);
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(installTimeout),
    ]);
    const name = NAMES[id];
    state.task = (async (): Promise<InstallOutcome> => {
      let step: InstallStep = "wait";
      let staging: string | undefined;
      let unactivated: string | undefined;
      /** OB-B3: a repair's broken copy, moved aside until the new one is active. */
      let replaced: { aside: string; destination: string } | undefined;
      let outcome: InstallOutcome = { ok: false, error: "Couldn't install" };
      try {
        if ((active.get(id) ?? 0) > 0)
          await new Promise<void>((resolve, reject) => {
            const listeners = idle.get(id) ?? new Set();
            idle.set(id, listeners);
            const done = () => {
              listeners.delete(done);
              signal.removeEventListener("abort", abort);
              resolve();
            };
            const abort = () => {
              listeners.delete(done);
              reject(new Error("Cancelled"));
            };
            listeners.add(done);
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) abort();
          });
        signal.throwIfAborted();
        // OB-B4: an unreadable pointer names no copy to keep, so the pin goes in over it.
        const previous = await pointer(id).catch(() => null);
        const system = previous ? null : which(BIN[id]);
        const artifact = previous || system ? candidate(id) : pinned(id);
        // OB-B3: a managed copy that fails verification (Codex 0.164 installed without its
        // code-mode host) may be installed again at the same version, to repair it.
        const intact = previous
          ? await verified(id, previous, signal).then(
              () => true,
              () => false,
            )
          : false;
        if (!installable(id))
          throw new InstallError(
            `${name} isn't installed by BokyBot: install it with its own installer, and it updates itself`,
          );
        if (!artifact)
          throw new InstallError(
            `${name} can't be installed by BokyBot on ${platform}${supported && !libc ? " (unknown libc)" : ""}`,
          );
        if (previous && intact && !newer(artifact.version, previous.version))
          throw new InstallError(
            `${name} ${previous.version} is already the newest verified version`,
          );
        await mkdir(dir(id), { recursive: true, mode: 0o700 });
        staging = await mkdtemp(join(dir(id), ".install-"));
        state.progress = "downloading";
        step = "download";
        // Every byte is hash-checked before any of it is written (DF-33).
        const bytes = await fetchVerified(artifact, signal);
        const nativeBytes = artifact.native
          ? await fetchVerified(artifact.native, signal)
          : undefined;
        await mkdir(join(dir(id), "home"), { recursive: true, mode: 0o700 });
        state.progress = "installing";
        step = "extract";
        if (id === "claude-code") {
          // DF-54: no npm. The main package is kept as npm would lay it out, and `.bin/claude`
          // links to the platform package's binary, the one thing that runs.
          if (!artifact.native || !nativeBytes)
            throw new InstallError(`The ${name} artifact has no native binary`);
          const scope = join(staging, "node_modules/@anthropic-ai");
          await unpack(
            bytes,
            join(scope, "claude-code"),
            `${artifact.name} ${artifact.version}`,
          );
          await unpack(
            nativeBytes,
            join(scope, artifact.native.name),
            `${artifact.native.name} ${artifact.version}`,
            "claude",
          );
          await mkdir(join(staging, "node_modules/.bin"), { mode: 0o700 });
          await symlink(
            `../@anthropic-ai/${artifact.native.name}/claude`,
            join(staging, binary(id)),
          );
        } else if (id === "antigravity") {
          const files = await new Bun.Archive(bytes).files();
          const executable = files.get("antigravity");
          if (
            files.size !== 1 ||
            !executable ||
            executable.size === 0 ||
            executable.size > 512 * 1024 * 1024
          )
            throw new InstallError(
              `The ${artifact.name} ${artifact.version} archive is invalid`,
            );
          await writeFile(
            join(staging, "antigravity"),
            await executable.bytes(),
            { mode: 0o700 },
          );
          await chmod(join(staging, "antigravity"), 0o700);
        } else if (id === "grok") {
          let decompressed: Buffer;
          try {
            decompressed = gunzipSync(bytes, { maxOutputLength: MAX_DOWNLOAD });
          } catch {
            throw new InstallError(
              `The ${artifact.name} ${artifact.version} archive is invalid`,
            );
          }
          if (decompressed.length === 0)
            throw new InstallError(
              `The ${artifact.name} ${artifact.version} archive is invalid`,
            );
          await writeFile(join(staging, "grok"), decompressed, { mode: 0o700 });
          await chmod(join(staging, "grok"), 0o700);
        } else if (id === "opencode") {
          let files: Map<string, Blob>;
          try {
            files = await new Bun.Archive(bytes).files();
          } catch {
            throw new InstallError(
              `The ${artifact.name} ${artifact.version} archive is invalid`,
            );
          }
          const executable = files.get("opencode");
          if (
            files.size !== 1 ||
            !executable ||
            executable.size === 0 ||
            executable.size > MAX_DOWNLOAD
          )
            throw new InstallError(
              `The ${artifact.name} ${artifact.version} archive is invalid`,
            );
          await writeFile(join(staging, "opencode"), await executable.bytes(), {
            mode: 0o700,
          });
          await chmod(join(staging, "opencode"), 0o700);
        } else {
          const files = await new Bun.Archive(bytes).files();
          const executable = files.get(CODEX_ASSETS[target]);
          if (!executable || executable.size > 512 * 1024 * 1024)
            throw new InstallError(
              `The ${artifact.name} ${artifact.version} archive is invalid`,
            );
          await writeFile(join(staging, "codex"), await executable.bytes(), {
            mode: 0o700,
          });
          await chmod(join(staging, "codex"), 0o700);
          // OB-B3: Codex spawns its code-mode host from beside its own binary.
          if (artifact.native) {
            if (!nativeBytes)
              throw new InstallError(
                `The ${name} artifact has no code-mode host`,
              );
            const host = (await new Bun.Archive(nativeBytes).files()).get(
              CODEX_CODE_MODE_HOST[target],
            );
            if (!host || host.size > 512 * 1024 * 1024)
              throw new InstallError(
                `The ${artifact.native.name} ${artifact.version} archive is invalid`,
              );
            const path = join(staging, CODE_MODE_HOST_FILE);
            await writeFile(path, await host.bytes(), { mode: 0o700 });
            await chmod(path, 0o700);
          }
        }
        state.progress = "verifying";
        step = "verify";
        const record = JSON.stringify({
          version: artifact.version,
          files: await inventory(staging),
        });
        await writeFile(join(staging, "install.json"), record, { mode: 0o600 });
        let reported: string;
        try {
          reported = await version(id, join(staging, binary(id)), signal);
        } catch (error) {
          if (signal.aborted) throw error;
          // The child's own output may hold anything: only the fact is reported.
          throw new InstallError(
            `Installed ${name} ${artifact.version} didn't report a version`,
          );
        }
        if (reported !== artifact.version)
          throw new InstallError(
            `Installed ${name} reports ${reported}, expected ${artifact.version}`,
          );
        signal.throwIfAborted();
        step = "activate";
        verifiedCache.delete(id);
        systemCache.delete(id);
        const destination = join(dir(id), artifact.version);
        // A crash between this rename and the pointer swap leaves an orphan
        // version dir; it is never the active one (install only moves forward).
        if (previous?.version !== artifact.version) {
          await unlockTree(destination);
          await rm(destination, { recursive: true, force: true });
        } else if (await exists(destination)) {
          // A repair: the broken copy moves aside, goes once the new one is active, and
          // comes back if anything fails before then, so the pointer never dangles.
          await unlockTree(destination);
          const aside = await mkdtemp(join(dir(id), ".replaced-"));
          await rename(destination, join(aside, "old"));
          replaced = { aside, destination };
        }
        await rename(staging, destination);
        staging = undefined;
        unactivated = destination;
        await lockTreeReadOnly(destination);
        const nextPointer = {
          version: artifact.version,
          recordHash: sha(record),
        };
        await verified(id, nextPointer, signal);
        const next = join(dir(id), ".active-next.json");
        await writeFile(next, JSON.stringify(nextPointer), { mode: 0o600 });
        signal.throwIfAborted();
        await rename(next, join(dir(id), "active.json"));
        unactivated = undefined;
        if (replaced) {
          const { aside } = replaced;
          replaced = undefined;
          await unlockTree(aside);
          await rm(aside, { recursive: true, force: true });
        }
        outcome = { ok: true, version: artifact.version };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        const reason = controller.signal.aborted
          ? "Cancelled"
          : signal.aborted
            ? `Timed out after ${duration(installTimeout)}`
            : error instanceof InstallError
              ? error.message
              : // A file-system failure: its errno names the cause (ENOSPC), never a value.
                `Couldn't install ${name} (${step}${typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? `, ${code}` : ""})`;
        outcome = { ok: false, error: reason.slice(0, 240) };
        state.error = outcome.error;
        options.logger?.warn("runtime install failed", {
          runtimeId: id,
          stage: (error instanceof InstallError && error.step) || step,
          reason: outcome.error,
        });
      } finally {
        if (!outcome.ok) verifiedCache.delete(id);
        for (const temporary of [staging, unactivated])
          if (temporary)
            await unlockTree(temporary)
              .then(() => rm(temporary, { recursive: true, force: true }))
              .catch(() => {
                options.logger?.warn("runtime install left temporary files", {
                  runtimeId: id,
                });
              });
        // A repair that failed before its pointer swap puts the old copy back.
        if (replaced) {
          const { aside, destination } = replaced;
          await unlockTree(aside)
            .then(() => rename(join(aside, "old"), destination))
            .then(() => rm(aside, { recursive: true, force: true }))
            .catch(() => {
              options.logger?.warn("runtime install left temporary files", {
                runtimeId: id,
              });
            });
        }
        state.progress = undefined;
        state.task = undefined;
        // OB-58: whether it succeeded or failed, a scan taken during the install may be stale.
        options.onChange?.(id, outcome.ok);
      }
      return outcome;
    })();
    return state.task;
  }
  async function acquire(id: ManagedRuntimeId, signal?: AbortSignal) {
    while (states.get(id)?.task) {
      const task = states.get(id)?.task;
      if (task) await abortable(task, signal);
    }
    signal?.throwIfAborted();
    if (closed) throw new Error("Runtime manager closed");
    active.set(id, (active.get(id) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const count = (active.get(id) ?? 1) - 1;
      active.set(id, count);
      if (!count) for (const done of idle.get(id) ?? []) done();
    };
    try {
      const found = await detect(id, signal);
      signal?.throwIfAborted();
      if (found.status === "missing") throw new Error("Runtime unavailable");
      return { ...found, release };
    } catch (error) {
      release();
      if (signal?.aborted) throw error;
      const reason = classifyVerificationReason(error);
      options.logger?.warn("managed runtime unavailable", {
        runtimeId: id,
        reason,
      });
      throw new RuntimeVerificationError(id, reason);
    }
  }
  let repairing: Promise<void> | undefined;
  /**
   * OB-B4: a managed copy that stopped verifying (one installed before a new check, as
   * OB-B3's Codex without its code-mode host) is reinstalled when the Hub starts. Left
   * alone, every bot on it fails and Settings has no row to repair it from; the pinned
   * download is hash-checked as any install is. A copy that verifies is never touched.
   */
  function repair(): Promise<void> {
    repairing ??= (async () => {
      for (const id of INSTALLABLE) {
        if (closed) return;
        let current: z.infer<typeof Pointer> | null = null;
        let unreadable = false;
        try {
          current = await pointer(id);
        } catch {
          unreadable = true;
        }
        const ok = current ? !!(await managed(id)) : false;
        if (current && ok) {
          if (!states.get(id)?.task) {
            const changed = await lockTreeReadOnly(
              join(dir(id), current.version),
            ).catch(() => false);
            if (changed) verifiedCache.delete(id);
          }
          continue;
        }
        const broken = unreadable || !!current;
        if (!broken || states.get(id)?.task) continue;
        options.logger?.warn("runtime failed verification, reinstalling it", {
          runtime: id,
        });
        // A failed install logs its own reason and leaves the Hub running; `install`
        // throws at once when the Hub is closing.
        try {
          await install(id);
        } catch {
          return;
        }
      }
    })();
    return repairing;
  }
  return {
    list,
    detect,
    managed,
    install,
    cancel,
    check,
    acquire,
    repair,
    registry(adapters: readonly RuntimeAdapter[]) {
      return runtimeRegistry(adapters, async (id, signal) => {
        const lease = await acquire(ManagedRuntimeId.parse(id), signal);
        return lease.release;
      });
    },
    start() {
      if (timer || closed) return;
      // Repair first: a check finishing first could turn the repair into an update.
      void repair().then(() => {
        if (!closed) void check();
      });
      timer = setInterval(() => void check(), SIX_HOURS);
      timer.unref();
    },
    async close() {
      closed = true;
      verifiedCache.clear();
      systemCache.clear();
      clearInterval(timer);
      checks.abort();
      for (const id of IDS) cancel(id);
      await repairing;
      await Promise.all([...states.values()].map((s) => s.task));
      await checking;
    },
  };
}
export type RuntimeManager = ReturnType<typeof createRuntimeManager>;
