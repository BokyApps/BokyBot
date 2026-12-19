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
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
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
import { killProcessGroup } from "./stdio-rpc.ts";
import type { RuntimeAdapter } from "./types.ts";

const gunzipAsync = promisify(gunzip);
const IDS = ManagedRuntimeId.options;
const INSTALLABLE = [
  "claude-code",
  "codex",
  "antigravity",
  "grok",
  "opencode",
] as const;
const installable = (id: ManagedRuntimeId) =>
  (INSTALLABLE as readonly string[]).includes(id);
const BIN: Record<ManagedRuntimeId, string> = {
  "claude-code": "claude",
  codex: "codex",
  grok: "grok",
  opencode: "opencode",
  commandcode: "commandcode",
  antigravity: "agy",
};
const NAMES: Record<ManagedRuntimeId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  opencode: "OpenCode",
  commandcode: "Command Code",
  antigravity: "Antigravity",
};
const SIX_HOURS = 6 * 60 * 60 * 1000;
const MAX_DOWNLOAD = 512 * 1024 * 1024;
const INSTALL_TIMEOUT = 10 * 60 * 1000;
const SHARED_VERIFY_TIMEOUT_MS = 5 * 60_000;
const RACY_WINDOW_NS = 25_000_000n;
const SYSTEM_VERSION_TTL_MS = 5 * 60_000;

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
const GithubRelease = z.object({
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
});

export type RuntimeCommand = (
  argv: string[],
  options: { env: Record<string, string>; signal: AbortSignal },
) => Promise<string>;

export const runtimeCommand: RuntimeCommand = async (argv, options) => {
  options.signal.throwIfAborted();
  const group = process.platform !== "win32";
  const child = Bun.spawn(argv, {
    env: options.env,
    detached: group,
    stdout: "pipe",
    stderr: "ignore",
  });
  const abort = () => killProcessGroup(child, group);
  options.signal.addEventListener("abort", abort, { once: true });
  if (options.signal.aborted) abort();
  try {
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let output = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        output += decoder.decode(value, { stream: true });
        if (output.length > 64 * 1024)
          throw new Error("Runtime command output limit");
      }
    } finally {
      reader.releaseLock();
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

export function detachedSignal(
  ms: number,
  parent?: AbortSignal,
): { signal: AbortSignal; done: () => void } {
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

/** Streamed SHA-256 yielding between chunks so large binaries never block the event loop. */
export async function sha256File(
  path: string,
  chunkBytes = 1024 * 1024,
): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, {
    highWaterMark: chunkBytes,
  })) {
    hash.update(chunk as Uint8Array);
    await new Promise<void>((r) => setImmediate(r));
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
  return a.target || b.target
    ? !!a.target && !!b.target && sameStamp(a.target, b.target, nowNs)
    : true;
}

function sameTree(cached: VerifiedTree, nowTree: VerifiedTree, nowNs: bigint) {
  if (!sameStamp(cached.installJson, nowTree.installJson, nowNs)) return false;
  if (cached.entries.size !== nowTree.entries.size) return false;
  for (const [rel, stamp] of cached.entries) {
    const cur = nowTree.entries.get(rel);
    if (!cur || !sameStamp(stamp, cur, nowNs)) return false;
  }
  return true;
}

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

async function setTreeMode(rootPath: string, lock: boolean): Promise<boolean> {
  if (process.platform === "win32") return false;
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(rootPath);
  } catch (err) {
    if (!lock && (err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  if (st.isSymbolicLink()) return false;
  if (st.isDirectory()) {
    const mode = lock ? 0o500 : 0o700;
    let changed = false;
    if (!lock && (st.mode & 0o777) !== mode) {
      await chmod(rootPath, mode);
      changed = true;
    }
    for (const name of await readdir(rootPath))
      if (await setTreeMode(join(rootPath, name), lock)) changed = true;
    if (lock && (st.mode & 0o777) !== mode) {
      await chmod(rootPath, mode);
      changed = true;
    }
    return changed;
  }
  if (st.isFile()) {
    const exec = (st.mode & 0o111) !== 0;
    const target = lock ? (exec ? 0o500 : 0o400) : exec ? 0o700 : 0o600;
    if ((st.mode & 0o777) !== target) {
      await chmod(rootPath, target);
      return true;
    }
  }
  return false;
}

export const lockTreeReadOnly = (rootPath: string) =>
  setTreeMode(rootPath, true);
export const unlockTree = async (rootPath: string): Promise<void> => {
  await setTreeMode(rootPath, false);
};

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
    /* Fall back to loader check. */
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

async function writeExecutable(path: string, bytes: Uint8Array) {
  await writeFile(path, bytes, { mode: 0o700 });
  await chmod(path, 0o700);
}

async function extractArchiveEntry(
  bytes: Uint8Array,
  entryName: string,
  destPath: string,
  label: string,
  requireSingle = false,
) {
  let files: Map<string, Blob>;
  try {
    files = await new Bun.Archive(bytes).files();
  } catch {
    throw new InstallError(`The ${label} archive is invalid`);
  }
  const entry = files.get(entryName);
  if (
    (requireSingle && files.size !== 1) ||
    !entry ||
    entry.size === 0 ||
    entry.size > MAX_DOWNLOAD
  )
    throw new InstallError(`The ${label} archive is invalid`);
  await writeExecutable(destPath, await entry.bytes());
}

export interface RuntimeManagerOptions {
  dataDir: string;
  env: Record<string, string>;
  platform?: string;
  lock?: unknown;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  command?: RuntimeCommand;
  which?: (name: string) => string | null;
  libc?: Libc | null;
  logger?: Pick<Logger, "warn">;
  installTimeoutMs?: number;
  onChange?: (id?: ManagedRuntimeId, ok?: boolean) => void;
}

/** DF-33: artifacts are hash-verified before execution; atomic pointer rename activates them. */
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
  const verifiedCache = new Map<
    ManagedRuntimeId,
    { version: string; recordHash: string; tree: VerifiedTree }
  >();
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
      | { status: "managed" | "system"; path: string; version: string }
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
          : id === "opencode"
            ? {
                XDG_CONFIG_HOME: join(home, ".config"),
                XDG_DATA_HOME: join(home, ".local", "share"),
              }
            : id === "commandcode"
              ? { COMMANDCODE_SKIP_UPDATES: "1" }
              : id === "grok"
                ? {}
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
  const shipsCodeModeHost = (ver: string) =>
    [pinned("codex"), offers.get("codex")].some(
      (a) => a?.version === ver && a.native !== undefined,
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
      AbortSignal.any([checks.signal, AbortSignal.timeout(15_000)]),
      "runtime metadata",
      2 * 1024 * 1024,
    );
    return JSON.parse(bytes.toString()) as unknown;
  }

  async function check() {
    if (checking) return checking;
    checking = Promise.all(
      INSTALLABLE.map(async (id) => {
        try {
          if (id === "claude-code") {
            if (!native) throw new Error("Unsupported platform");
            const npmSchema = (name: string) =>
              z.object({
                name: z.literal(name),
                version: RuntimeVersion,
                dist: z.object({ integrity: z.string(), tarball: z.string() }),
              });
            const data = npmSchema(CLAUDE_PACKAGE).parse(
              await metadata(
                `https://registry.npmjs.org/${CLAUDE_PACKAGE}/latest`,
              ),
            );
            const binPkg = npmSchema(`${CLAUDE_PACKAGE}-${native}`)
              .extend({ version: z.literal(data.version) })
              .parse(
                await metadata(
                  `https://registry.npmjs.org/${CLAUDE_PACKAGE}-${native}/${data.version}`,
                ),
              );
            const artifact = npmArtifact(data.version, data.dist.integrity, {
              platform: native,
              integrity: binPkg.dist.integrity,
            });
            if (
              data.dist.tarball !== artifact.url ||
              binPkg.dist.tarball !== artifact.native?.url
            )
              throw new Error("Unexpected artifact URL");
            offers.set(id, artifact);
          } else if (id === "antigravity") {
            if (!native) throw new Error("Unsupported platform");
            const artifact = parseAntigravityManifest(
              await metadata(
                `${ANTIGRAVITY_MANIFEST_BASE}/${ANTIGRAVITY_TARGETS[native].manifest}.json`,
              ),
              native,
            );
            if (!artifact) throw new Error("Unexpected artifact manifest");
            offers.set(id, artifact);
          } else if (id === "opencode" && native) {
            const data = GithubRelease.parse(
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
            const data = GithubRelease.parse(
              await metadata(
                "https://api.github.com/repos/openai/codex/releases/latest",
              ),
            );
            const asset = data.assets.find(
              (a) => a.name === `${CODEX_ASSETS[target]}.tar.gz`,
            );
            if (!asset?.digest?.match(/^sha256:[a-f0-9]{64}$/))
              throw new Error("Missing artifact hash");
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
    )
      .then(() => undefined)
      .finally(() => {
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
    if (id === "antigravity")
      await mkdir(join(dir(id), "home", "antigravity-acp", "tmp"), {
        recursive: true,
        mode: 0o700,
      });
    let output: string;
    try {
      output = await command([path, "--version"], {
        env: childEnv(id),
        signal: AbortSignal.any([
          AbortSignal.timeout(15_000),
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
    const hashed = new Map<string, string>();
    const real = await realpath(base);
    let count = 0;
    let total = 0;
    const visit = async (sub: string) => {
      for (const entry of await readdir(join(base, sub), {
        withFileTypes: true,
      })) {
        const rel = sub ? `${sub}/${entry.name}` : entry.name;
        if (!sub && entry.name === "install.json") continue;
        safePath.parse(rel);
        if (++count > 50_000) throw new Error("Runtime file limit");
        if (entry.isDirectory()) await visit(rel);
        else {
          const actual = await realpath(join(base, rel));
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
        if (++count > 50_000) throw new Error("Runtime file limit");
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
          const targetSt = await lstat(actual, { bigint: true });
          if (!targetSt.isFile())
            throw new Error("Runtime file escapes install");
          entries.set(
            rel,
            toStamp("symlink", st as never, toStamp("file", targetSt as never)),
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
        const targetSt = await lstat(await realpath(filePath), {
          bigint: true,
        });
        return targetSt.isFile()
          ? toStamp("symlink", st as never, toStamp("file", targetSt as never))
          : null;
      }
      return st.isFile() ? toStamp("file", st as never) : null;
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
        if (
          sameTree(
            cached.tree,
            await statTree(base),
            BigInt(Date.now()) * 1_000_000n,
          )
        )
          return {
            status: "managed" as const,
            path: join(base, binary(id)),
            version: current.version,
          };
      } catch {
        /* Fall through to full hash verification. */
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
    if (tree)
      verifiedCache.set(id, {
        version: current.version,
        recordHash: current.recordHash,
        tree,
      });
    return { status: "managed" as const, path, version: current.version };
  }

  function sharedTask<T>(
    map: Map<string, Promise<T>>,
    key: string,
    work: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ) {
    let task = map.get(key);
    if (!task) {
      const shared = detachedSignal(SHARED_VERIFY_TIMEOUT_MS, checks.signal);
      task = work(shared.signal).finally(() => {
        shared.done();
        if (map.get(key) === task) map.delete(key);
      });
      map.set(key, task);
    }
    return signal ? abortable(task, signal) : task;
  }

  const verifyManaged = (
    id: ManagedRuntimeId,
    current: z.infer<typeof Pointer>,
    signal?: AbortSignal,
  ) =>
    sharedTask(
      verifiedPending,
      `${id}:${current.version}:${current.recordHash}`,
      (s) => verified(id, current, s),
      signal,
    );

  async function runDetect(id: ManagedRuntimeId, signal?: AbortSignal) {
    const current = await pointer(id);
    if (current) return verifyManaged(id, current, signal);
    // OB-99 (#566): Antigravity runs only the Hub's pinned, SHA-512-verified copy.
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
      )
        return { status: "system" as const, path, version: cached.version };
      systemCache.delete(id);
      const ver = await version(id, path, signal);
      if (stamp)
        systemCache.set(id, {
          path,
          stamp,
          version: ver,
          cachedAt: Date.now(),
        });
      return { status: "system" as const, path, version: ver };
    }
    systemCache.delete(id);
    return { status: "missing" as const };
  }

  const detect = (id: ManagedRuntimeId, signal?: AbortSignal) =>
    sharedTask(
      detectPending as Map<
        string,
        Promise<Awaited<ReturnType<typeof runDetect>>>
      >,
      id,
      (s) => runDetect(id, s),
      signal,
    );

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

  const cancel = (id: ManagedRuntimeId) => states.get(id)?.controller?.abort();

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
      if (total > MAX_DOWNLOAD) throw invalid;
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
        const previous = await pointer(id).catch(() => null);
        const system = previous ? null : which(BIN[id]);
        const artifact = previous || system ? candidate(id) : pinned(id);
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
        const bytes = await fetchVerified(artifact, signal);
        const nativeBytes = artifact.native
          ? await fetchVerified(artifact.native, signal)
          : undefined;
        await mkdir(join(dir(id), "home"), { recursive: true, mode: 0o700 });
        state.progress = "installing";
        step = "extract";
        const label = `${artifact.name} ${artifact.version}`;
        if (id === "claude-code") {
          if (!artifact.native || !nativeBytes)
            throw new InstallError(`The ${name} artifact has no native binary`);
          const scope = join(staging, "node_modules/@anthropic-ai");
          await unpack(bytes, join(scope, "claude-code"), label);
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
        } else if (id === "grok") {
          let decompressed: Buffer;
          try {
            decompressed = await gunzipAsync(bytes, {
              maxOutputLength: MAX_DOWNLOAD,
            });
          } catch {
            throw new InstallError(`The ${label} archive is invalid`);
          }
          if (decompressed.length === 0)
            throw new InstallError(`The ${label} archive is invalid`);
          await writeExecutable(join(staging, "grok"), decompressed);
        } else if (id === "antigravity" || id === "opencode") {
          await extractArchiveEntry(bytes, id, join(staging, id), label, true);
        } else {
          await extractArchiveEntry(
            bytes,
            CODEX_ASSETS[target],
            join(staging, "codex"),
            label,
          );
          if (artifact.native) {
            if (!nativeBytes)
              throw new InstallError(
                `The ${name} artifact has no code-mode host`,
              );
            await extractArchiveEntry(
              nativeBytes,
              CODEX_CODE_MODE_HOST[target],
              join(staging, CODE_MODE_HOST_FILE),
              `${artifact.native.name} ${artifact.version}`,
            );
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
        if (previous?.version !== artifact.version) {
          await unlockTree(destination);
          await rm(destination, { recursive: true, force: true });
        } else if (await exists(destination)) {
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
              : `Couldn't install ${name} (${step}${typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? `, ${code}` : ""})`;
        outcome = { ok: false, error: reason.slice(0, 240) };
        state.error = outcome.error;
        options.logger?.warn("runtime install failed", {
          runtimeId: id,
          stage: (error instanceof InstallError && error.step) || step,
          reason: outcome.error,
        });
      } finally {
        if (!outcome.ok) verifiedCache.delete(id);
        for (const temp of [staging, unactivated])
          if (temp)
            await unlockTree(temp)
              .then(() => rm(temp, { recursive: true, force: true }))
              .catch(() =>
                options.logger?.warn("runtime install left temporary files", {
                  runtimeId: id,
                }),
              );
        if (replaced) {
          const { aside, destination } = replaced;
          await unlockTree(aside)
            .then(() => rename(join(aside, "old"), destination))
            .then(() => rm(aside, { recursive: true, force: true }))
            .catch(() =>
              options.logger?.warn("runtime install left temporary files", {
                runtimeId: id,
              }),
            );
        }
        state.progress = undefined;
        state.task = undefined;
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
      const reason =
        error instanceof RuntimeVerificationError
          ? error.reason
          : error instanceof Error && VERIFICATION_REASONS.has(error.message)
            ? error.message
            : VERIFICATION_FALLBACK_REASON;
      options.logger?.warn("managed runtime unavailable", {
        runtimeId: id,
        reason,
      });
      throw new RuntimeVerificationError(id, reason);
    }
  }

  let repairing: Promise<void> | undefined;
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
            if (
              await lockTreeReadOnly(join(dir(id), current.version)).catch(
                () => false,
              )
            )
              verifiedCache.delete(id);
          }
          continue;
        }
        if (!(unreadable || !!current) || states.get(id)?.task) continue;
        options.logger?.warn("runtime failed verification, reinstalling it", {
          runtime: id,
        });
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
    registry: (adapters: readonly RuntimeAdapter[]) =>
      runtimeRegistry(
        adapters,
        async (id, signal) =>
          (await acquire(ManagedRuntimeId.parse(id), signal)).release,
      ),
    start() {
      if (timer || closed) return;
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
