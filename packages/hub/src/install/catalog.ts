import { createHash, randomBytes } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import {
  buildGitHubNodeAssetUrl,
  DEFAULT_NODE_RELEASE_REPO,
  isAllowedGitHubNodeUrl,
  isValidGitHubRepo,
  isValidReleaseTag,
  NODE_BINARY_TARGETS,
  NODE_EDGE_RELEASE_TAG,
  type NodeBinaryName,
  NodeReleaseManifest,
  type NodeReleaseTarget,
  type NodeUpdateTarget,
} from "@bokybot/protocol";

export interface NodeBinaryTarget {
  readonly name: NodeBinaryName;
  readonly os: "linux" | "windows" | "darwin";
  readonly arch: "x64" | "arm64";
}

export const NODE_TARGETS: readonly NodeBinaryTarget[] = NODE_BINARY_TARGETS;

const TARGET_NAMES: ReadonlySet<string> = new Set(
  NODE_TARGETS.map((t) => t.name),
);
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const STABLE_SEMVER_RE = /^v?(\d+\.\d+\.\d+(?:\.\d+)?)$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of version/commit metadata
const ASCII_CONTROL_RE = /[\u0000-\u001F\u007F]/g;

const DEFAULT_MANIFEST_TTL_MS = 5 * 60_000;
const DEFAULT_MIN_REFRESH_INTERVAL_MS = 10_000;
const TRANSIENT_ERROR_COOLDOWN_MS = 30_000;
const MANIFEST_TIMEOUT_MS = 15_000;
const MAX_MANIFEST_BYTES = 256 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_BINARY_BYTES = 256 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export type ResolvedBinary =
  | { kind: "raw"; path: string; file: Bun.BunFile }
  | { kind: "gz"; path: string; file: Bun.BunFile };

export interface ResolvedReleaseMeta {
  readonly version: string;
  readonly commit: string;
  readonly tag: string | null;
  readonly source: "local" | "github";
}

export type CatalogFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export interface NodeCatalogOptions {
  /** Optional local directory containing pre-baked or air-gapped node binaries. */
  nodeDir?: string | undefined;
  /** Persistent cache directory (e.g. `<dataDir>/node-cache`) for on-demand verified GitHub proxy downloads. */
  cacheDir?: string | undefined;
  version?: string | undefined;
  commit?: string | undefined;
  channel?: "release" | "branch" | undefined;
  githubRepo?: string | undefined;
  githubTag?: string | undefined;
  /** Enable GitHub Releases fallback when local binaries are absent. Defaults to true only when explicitly enabled or cacheDir/fetch is provided without local binaries. */
  enableGithub?: boolean | undefined;
  manifestTtlMs?: number | undefined;
  minRefreshIntervalMs?: number | undefined;
  fetch?: CatalogFetch | undefined;
  now?: (() => number) | undefined;
}

function regularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

export function sanitizeMeta(
  raw: string | undefined,
  max: number,
  fallback: string,
): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(ASCII_CONTROL_RE, "").trim().slice(0, max).trim();
  return cleaned || fallback;
}

function hasAnyLocalBinary(nodeDir: string | undefined): boolean {
  if (!nodeDir) return false;
  for (const t of NODE_TARGETS) {
    const rawPath = join(nodeDir, t.name);
    if (regularFile(rawPath) || regularFile(`${rawPath}.gz`)) return true;
  }
  return false;
}

/**
 * Selects the default GitHub Release tag for this Hub:
 * - Explicit `githubTag` override if valid
 * - `vx.y.z.a` (or legacy `vx.y.z`) for stable release builds (unless channel is explicitly `"branch"`)
 * - `node-edge` for `main` / `dev-*` / branch builds
 */
export function resolveDefaultNodeReleaseTag(options: {
  version: string;
  channel?: "release" | "branch" | undefined;
  githubTag?: string | undefined;
}): string {
  if (options.githubTag && isValidReleaseTag(options.githubTag)) {
    return options.githubTag;
  }
  if (options.channel !== "branch") {
    const m = STABLE_SEMVER_RE.exec(options.version.trim());
    if (m?.[1]) return `v${m[1]}`;
  }
  return NODE_EDGE_RELEASE_TAG;
}

function streamSha256(path: string, gunzip: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const src = createReadStream(path);
    const out = gunzip ? src.pipe(createGunzip()) : src;
    const fail = (err: Error) => {
      src.destroy();
      if (out !== src) out.destroy();
      reject(err);
    };
    src.on("error", fail);
    if (out !== src) out.on("error", fail);
    out.on("data", (chunk: Buffer) => {
      hash.update(chunk);
    });
    out.on("end", () => {
      resolve(hash.digest("hex"));
    });
  });
}

async function fetchAllowlistedGitHub(
  fetchFn: CatalogFetch,
  initialUrl: string,
  repo: string,
  signal: AbortSignal,
  accept: string,
): Promise<Response> {
  if (!isAllowedGitHubNodeUrl(initialUrl, repo, false)) {
    throw new Error("refused non-allowlisted GitHub node release URL");
  }
  let current = initialUrl;
  for (let hops = 0; ; hops += 1) {
    const res = await fetchFn(current, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        accept,
        "user-agent": "BokyBot-Hub-NodeCatalog",
      },
    });
    if (res.status < 300 || res.status >= 400) return res;
    const loc = res.headers.get("location");
    await res.body?.cancel().catch(() => {});
    if (!loc || hops >= MAX_REDIRECTS) {
      throw new Error("too many redirects fetching GitHub node release asset");
    }
    let next: URL;
    try {
      next = new URL(loc, current);
    } catch {
      throw new Error("invalid redirect URL from GitHub");
    }
    if (!isAllowedGitHubNodeUrl(next.href, repo, true)) {
      throw new Error("refused redirect to non-allowlisted host");
    }
    current = next.href;
  }
}

async function readBoundedText(
  res: Response,
  maxBytes: number,
): Promise<string> {
  const cl = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error("GitHub node manifest exceeds size limit");
  }
  const body = res.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("GitHub node manifest exceeds size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function streamVerifiedGzipToFile(
  res: Response,
  destTempPath: string,
  expectedSha256: string,
  expectedGzipSha256: string | undefined,
  isGzip: boolean,
): Promise<void> {
  const body = res.body;
  if (!body) throw new Error("empty download response");
  const gzHash = createHash("sha256");
  const rawHash = createHash("sha256");
  let rawBytes = 0;
  let gzBytes = 0;

  const out = createWriteStream(destTempPath, { mode: 0o600, flags: "wx" });
  const gunzip = isGzip ? createGunzip() : null;
  let streamErr: Error | null = null;

  const writeFinished = new Promise<void>((resolve, reject) => {
    const onFail = (err: Error) => {
      streamErr ??= err;
      reject(err);
    };
    out.on("finish", resolve);
    out.on("error", (err: Error) => {
      onFail(err);
      // Forward sink errors to gunzip so a paused gunzip drain wait never deadlocks.
      if (gunzip && !gunzip.destroyed) gunzip.destroy(err);
    });
    if (gunzip) {
      gunzip.on("error", onFail);
      gunzip.on("data", (chunk: Buffer) => {
        rawBytes += chunk.length;
        if (rawBytes > MAX_BINARY_BYTES) {
          gunzip.destroy(new Error("node binary exceeds size limit"));
          return;
        }
        rawHash.update(chunk);
        if (!out.write(chunk)) {
          gunzip.pause();
          out.once("drain", () => {
            if (!gunzip.destroyed && !streamErr) gunzip.resume();
          });
        }
      });
      gunzip.on("end", () => {
        out.end();
      });
    }
  });
  // Prevent unhandled rejection if the write/gunzip pipeline errors while reading.
  writeFinished.catch(() => {});

  const waitForDrain = (
    target: NodeJS.WritableStream,
    peer?: NodeJS.WritableStream | null,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (streamErr) {
        reject(streamErr);
        return;
      }
      const cleanup = () => {
        target.off("drain", onDrain);
        target.off("error", onErr);
        target.off("close", onClose);
        peer?.off("error", onErr);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onErr = (e: Error) => {
        cleanup();
        reject(e);
      };
      const onClose = () => {
        cleanup();
        reject(streamErr ?? new Error("stream closed before drain"));
      };
      target.once("drain", onDrain);
      target.once("error", onErr);
      target.once("close", onClose);
      peer?.once("error", onErr);
    });

  const reader = body.getReader();
  try {
    for (;;) {
      if (streamErr) throw streamErr;
      const { done, value } = await reader.read();
      if (streamErr) throw streamErr;
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      gzBytes += buf.length;
      if (gzBytes > MAX_BINARY_BYTES) {
        throw new Error("node archive exceeds size limit");
      }
      if (gunzip) {
        gzHash.update(buf);
        if (!gunzip.write(buf)) {
          await waitForDrain(gunzip, out);
        }
      } else {
        rawBytes += buf.length;
        if (rawBytes > MAX_BINARY_BYTES) {
          throw new Error("node binary exceeds size limit");
        }
        rawHash.update(buf);
        if (!out.write(buf)) {
          await waitForDrain(out);
        }
      }
    }
    if (gunzip) {
      gunzip.end();
    } else {
      out.end();
    }
    await writeFinished;
  } catch (err) {
    try {
      await reader.cancel();
    } catch {}
    if (gunzip) gunzip.destroy();
    out.destroy();
    try {
      rmSync(destTempPath, { force: true });
    } catch {}
    throw err;
  } finally {
    reader.releaseLock();
  }

  if (isGzip && expectedGzipSha256) {
    const gotGz = gzHash.digest("hex");
    if (gotGz !== expectedGzipSha256.toLowerCase()) {
      rmSync(destTempPath, { force: true });
      throw new Error("node archive gzip SHA-256 mismatch");
    }
  }
  const gotRaw = rawHash.digest("hex");
  if (gotRaw !== expectedSha256.toLowerCase()) {
    rmSync(destTempPath, { force: true });
    throw new Error("node binary SHA-256 mismatch");
  }
}

export function createNodeCatalog(options: NodeCatalogOptions) {
  const version = sanitizeMeta(options.version, 128, "dev");
  const commit = sanitizeMeta(options.commit, 64, "");
  const sums = new Map<string, string>();

  const repo =
    options.githubRepo && isValidGitHubRepo(options.githubRepo)
      ? options.githubRepo
      : DEFAULT_NODE_RELEASE_REPO;
  const tag = resolveDefaultNodeReleaseTag({
    version,
    channel: options.channel,
    githubTag: options.githubTag,
  });
  const githubEnabled =
    options.enableGithub ??
    (options.fetch !== undefined ||
      (options.cacheDir !== undefined && !hasAnyLocalBinary(options.nodeDir)));
  const fetchFn: CatalogFetch =
    options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const now = options.now ?? Date.now;
  const manifestTtlMs = Math.max(
    1_000,
    options.manifestTtlMs ?? DEFAULT_MANIFEST_TTL_MS,
  );
  const minRefreshIntervalMs = Math.max(
    0,
    options.minRefreshIntervalMs ?? DEFAULT_MIN_REFRESH_INTERVAL_MS,
  );

  let cachedManifest: {
    manifest: NodeReleaseManifest | null;
    fetchedAt: number;
    ttlMs: number;
  } | null = null;
  let inflightManifest: Promise<NodeReleaseManifest | null> | null = null;
  const inflightDownloads = new Map<string, Promise<ResolvedBinary | null>>();

  const resolveBinary = (name: string): ResolvedBinary | null => {
    if (!options.nodeDir || !TARGET_NAMES.has(name)) return null;
    const rawPath = join(options.nodeDir, name);
    if (regularFile(rawPath)) {
      return { kind: "raw", path: rawPath, file: Bun.file(rawPath) };
    }
    const gzPath = `${rawPath}.gz`;
    if (regularFile(gzPath)) {
      return { kind: "gz", path: gzPath, file: Bun.file(gzPath) };
    }
    return null;
  };

  const sumOf = async (
    name: string,
    resolved: ResolvedBinary,
  ): Promise<string> => {
    const cached = sums.get(name);
    if (cached) return cached;

    if (options.nodeDir) {
      const sidecarPath = join(options.nodeDir, `${name}.sha256`);
      if (regularFile(sidecarPath)) {
        try {
          const token = readFileSync(sidecarPath, "utf8")
            .trim()
            .split(/\s+/)[0];
          if (token && SHA256_HEX.test(token)) {
            const sum = token.toLowerCase();
            sums.set(name, sum);
            return sum;
          }
        } catch {
          // Fall through to streaming the binary.
        }
      }
    }

    const sum = await streamSha256(resolved.path, resolved.kind === "gz");
    sums.set(name, sum);
    return sum;
  };

  const loadGitHubManifest = async (
    refresh = false,
    bypassCooldown = false,
  ): Promise<NodeReleaseManifest | null> => {
    if (!githubEnabled) return null;
    const age = cachedManifest ? now() - cachedManifest.fetchedAt : Infinity;
    if (cachedManifest) {
      if (!refresh && age < cachedManifest.ttlMs) {
        return cachedManifest.manifest;
      }
      // Bound unauthenticated `?refresh=1` calls so remote GitHub cannot be hammered.
      if (refresh && !bypassCooldown && age < minRefreshIntervalMs) {
        return cachedManifest.manifest;
      }
    }
    if (inflightManifest) return inflightManifest;

    const url = buildGitHubNodeAssetUrl(repo, tag, "NODE-RELEASE.json");
    if (!url) return null;

    inflightManifest = (async () => {
      try {
        const res = await fetchAllowlistedGitHub(
          fetchFn,
          url,
          repo,
          AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
          "application/json",
        );
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          // Preserve a previously valid manifest on transient 429/5xx with a short retry cooldown.
          if (res.status === 429 || res.status >= 500) {
            cachedManifest = {
              manifest: cachedManifest?.manifest ?? null,
              fetchedAt: now(),
              ttlMs: Math.min(manifestTtlMs, TRANSIENT_ERROR_COOLDOWN_MS),
            };
            return cachedManifest.manifest;
          }
          cachedManifest = {
            manifest: null,
            fetchedAt: now(),
            ttlMs: manifestTtlMs,
          };
          return null;
        }
        const text = await readBoundedText(res, MAX_MANIFEST_BYTES);
        const parsed = NodeReleaseManifest.safeParse(JSON.parse(text));
        if (
          !parsed.success ||
          parsed.data.tag !== tag ||
          parsed.data.targets.some(
            (t) => t.asset !== `${t.name}.gz` || !t.gzipSha256,
          )
        ) {
          cachedManifest = {
            manifest: null,
            fetchedAt: now(),
            ttlMs: manifestTtlMs,
          };
          return null;
        }
        cachedManifest = {
          manifest: parsed.data,
          fetchedAt: now(),
          ttlMs: manifestTtlMs,
        };
        return parsed.data;
      } catch {
        // Keep stale manifest (or negative cache briefly) so offline/air-gapped Hubs don't block 15s per request.
        cachedManifest = {
          manifest: cachedManifest?.manifest ?? null,
          fetchedAt: now(),
          ttlMs: Math.min(manifestTtlMs, TRANSIENT_ERROR_COOLDOWN_MS),
        };
        return cachedManifest.manifest;
      } finally {
        inflightManifest = null;
      }
    })();

    return inflightManifest;
  };

  const githubTargetFor = async (
    name: string,
    refresh = false,
    bypassCooldown = false,
  ): Promise<{
    manifest: NodeReleaseManifest;
    target: NodeReleaseTarget;
  } | null> => {
    const manifest = await loadGitHubManifest(refresh, bypassCooldown);
    if (!manifest) return null;
    const found = manifest.targets.find((t) => t.name === name);
    if (!found) return null;
    return { manifest, target: found };
  };

  const describe = async (
    t: NodeBinaryTarget,
    refresh = false,
  ): Promise<NodeUpdateTarget> => {
    const resolved = resolveBinary(t.name);
    if (resolved) {
      try {
        return { ...t, available: true, sha256: await sumOf(t.name, resolved) };
      } catch {
        return { ...t, available: false };
      }
    }
    const gh = await githubTargetFor(t.name, refresh);
    if (gh) {
      const downloadUrl = buildGitHubNodeAssetUrl(
        repo,
        gh.manifest.tag,
        gh.target.asset,
      );
      if (downloadUrl) {
        return {
          ...t,
          available: true,
          sha256: gh.target.sha256,
          ...(gh.target.gzipSha256 ? { gzipSha256: gh.target.gzipSha256 } : {}),
          asset: gh.target.asset,
          downloadUrl,
          ...(gh.target.size !== undefined ? { size: gh.target.size } : {}),
        };
      }
    }
    return { ...t, available: false };
  };

  const releaseMeta = async (opts?: {
    refresh?: boolean;
  }): Promise<ResolvedReleaseMeta> => {
    if (hasAnyLocalBinary(options.nodeDir)) {
      return { version, commit, tag: null, source: "local" };
    }
    const manifest = await loadGitHubManifest(opts?.refresh === true);
    if (manifest) {
      return {
        version: sanitizeMeta(manifest.version, 128, version),
        commit: sanitizeMeta(manifest.commit, 64, commit),
        tag: manifest.tag,
        source: "github",
      };
    }
    return { version, commit, tag: null, source: "local" };
  };

  const githubReleaseBase = async (opts?: {
    refresh?: boolean;
  }): Promise<string | null> => {
    if (hasAnyLocalBinary(options.nodeDir)) return null;
    const manifest = await loadGitHubManifest(opts?.refresh === true);
    if (!manifest || !isValidReleaseTag(manifest.tag)) return null;
    return `https://github.com/${repo}/releases/download/${manifest.tag}`;
  };

  const checksumFor = async (
    name: string,
    opts?: { refresh?: boolean },
  ): Promise<string | null> => {
    if (!TARGET_NAMES.has(name)) return null;
    const local = resolveBinary(name);
    if (local) return sumOf(name, local);
    const gh = await githubTargetFor(name, opts?.refresh === true);
    return gh ? gh.target.sha256 : null;
  };

  const downloadAndCacheTarget = async (
    name: string,
    gh: { manifest: NodeReleaseManifest; target: NodeReleaseTarget },
  ): Promise<{ binary: ResolvedBinary | null; checksumMismatch: boolean }> => {
    if (!options.cacheDir) return { binary: null, checksumMismatch: false };
    const downloadUrl = buildGitHubNodeAssetUrl(
      repo,
      gh.manifest.tag,
      gh.target.asset,
    );
    if (!downloadUrl) return { binary: null, checksumMismatch: false };

    const targetCacheDir = join(options.cacheDir, name);
    const cachedPath = join(targetCacheDir, gh.target.sha256);
    if (regularFile(cachedPath)) {
      return {
        binary: { kind: "raw", path: cachedPath, file: Bun.file(cachedPath) },
        checksumMismatch: false,
      };
    }

    const key = `${name}:${gh.target.sha256}`;
    const existing = inflightDownloads.get(key);
    if (existing) {
      return { binary: await existing, checksumMismatch: false };
    }

    let mismatch = false;
    let work: Promise<ResolvedBinary | null> | null = null;
    work = (async (): Promise<ResolvedBinary | null> => {
      // Yield once so `inflightDownloads.set(key, work)` always runs before `finally`.
      await Promise.resolve();
      let tmpPath: string | null = null;
      try {
        mkdirSync(targetCacheDir, { recursive: true, mode: 0o700 });
        tmpPath = join(
          targetCacheDir,
          `.tmp-${randomBytes(8).toString("hex")}`,
        );
        const res = await fetchAllowlistedGitHub(
          fetchFn,
          downloadUrl,
          repo,
          AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
          "application/octet-stream",
        );
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return null;
        }
        await streamVerifiedGzipToFile(
          res,
          tmpPath,
          gh.target.sha256,
          gh.target.gzipSha256,
          gh.target.asset.endsWith(".gz"),
        );
        renameSync(tmpPath, cachedPath);
        tmpPath = null;
        // Prune older cached revisions and stale orphaned `.tmp-*` files so `/data/node-cache` stays bounded.
        try {
          const staleCutoff = now() - DOWNLOAD_TIMEOUT_MS * 2;
          for (const entry of readdirSync(targetCacheDir)) {
            if (entry === gh.target.sha256) continue;
            const full = join(targetCacheDir, entry);
            if (entry.startsWith(".tmp-")) {
              try {
                if (lstatSync(full).mtimeMs < staleCutoff) {
                  rmSync(full, { force: true });
                }
              } catch {}
              continue;
            }
            rmSync(full, { force: true });
          }
        } catch {
          // Best-effort pruning.
        }
        return { kind: "raw", path: cachedPath, file: Bun.file(cachedPath) };
      } catch (err) {
        if (err instanceof Error && err.message.includes("SHA-256 mismatch")) {
          mismatch = true;
        }
        if (tmpPath) {
          try {
            rmSync(tmpPath, { force: true });
          } catch {}
        }
        return null;
      } finally {
        if (work && inflightDownloads.get(key) === work) {
          inflightDownloads.delete(key);
        }
      }
    })();

    inflightDownloads.set(key, work);
    const binary = await work;
    return { binary, checksumMismatch: mismatch };
  };

  const ensureCachedBinary = async (
    name: string,
  ): Promise<ResolvedBinary | null> => {
    if (!TARGET_NAMES.has(name)) return null;
    const local = resolveBinary(name);
    if (local) return local;

    const gh = await githubTargetFor(name, false);
    if (!gh || !options.cacheDir) return null;

    const first = await downloadAndCacheTarget(name, gh);
    if (first.binary) return first.binary;

    // On rolling `node-edge`, if the asset updated on GitHub while our manifest was cached,
    // refresh `NODE-RELEASE.json` once and retry against the fresh manifest digest.
    if (first.checksumMismatch && gh.manifest.channel === "edge") {
      cachedManifest = null;
      const fresh = await githubTargetFor(name, true, true);
      if (fresh && fresh.target.sha256 !== gh.target.sha256) {
        const retry = await downloadAndCacheTarget(name, fresh);
        return retry.binary;
      }
    }
    return null;
  };

  return {
    version,
    commit,
    githubRepo: repo,
    defaultTag: tag,
    resolveBinary,
    sumOf,
    checksumFor,
    ensureCachedBinary,
    releaseMeta,
    githubReleaseBase,
    targets: (opts?: { refresh?: boolean }): Promise<NodeUpdateTarget[]> =>
      Promise.all(NODE_TARGETS.map((t) => describe(t, opts?.refresh === true))),
    targetFor: async (
      os: string,
      arch: string,
      opts?: { refresh?: boolean },
    ): Promise<NodeUpdateTarget | undefined> => {
      const t = NODE_TARGETS.find((x) => x.os === os && x.arch === arch);
      return t ? describe(t, opts?.refresh === true) : undefined;
    },
  };
}

export type NodeCatalog = ReturnType<typeof createNodeCatalog>;
