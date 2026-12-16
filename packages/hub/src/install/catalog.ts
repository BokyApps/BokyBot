/**
 * The node binaries this Hub hands out (D-11, NU-01): one place that knows where they are,
 * what they are called and what their SHA-256 is. `/install/…` serves them from here, and
 * remote node updates sign the same digests, so the two can never disagree.
 *
 * Binaries are found by a fixed name per platform, never by a path from a request. A build
 * may ship the raw file or a gzipped one with a `.sha256` sidecar; the digest is always of
 * the raw bytes, worked out once and cached.
 */
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import {
  NODE_BINARY_TARGETS,
  type NodeBinaryName,
  type NodeUpdateTarget,
} from "@bokybot/protocol";

export interface NodeBinaryTarget {
  readonly name: NodeBinaryName;
  readonly os: "linux" | "windows" | "darwin";
  readonly arch: "x64" | "arm64";
}

/** The node builds the Hub hands to devices, by the name they are served under. */
export const NODE_TARGETS: readonly NodeBinaryTarget[] = NODE_BINARY_TARGETS;

const TARGET_NAMES: ReadonlySet<string> = new Set(
  NODE_TARGETS.map((t) => t.name),
);
const SHA256_HEX = /^[0-9a-f]{64}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of version/commit metadata
const ASCII_CONTROL_RE = /[\u0000-\u001F\u007F]/g;

export type ResolvedBinary =
  | { kind: "raw"; path: string; file: Bun.BunFile }
  | { kind: "gz"; path: string; file: Bun.BunFile };

export interface NodeCatalogOptions {
  /** Where the node builds are. Unset: the Hub has none to hand out. */
  nodeDir?: string | undefined;
  /** The Hub's version label (`BOKY_VERSION`). */
  version?: string | undefined;
  /** The Hub's commit (`BOKY_COMMIT`). */
  commit?: string | undefined;
}

function regularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** One clean line of version metadata, or `fallback`. */
export function sanitizeMeta(
  raw: string | undefined,
  max: number,
  fallback: string,
): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(ASCII_CONTROL_RE, "").trim().slice(0, max).trim();
  return cleaned || fallback;
}

function gunzipSha256(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const src = createReadStream(path);
    const gunzip = createGunzip();
    const fail = (err: Error) => {
      src.destroy();
      gunzip.destroy();
      reject(err);
    };
    src.on("error", fail);
    gunzip.on("error", fail);
    gunzip.on("data", (chunk: Buffer) => {
      hash.update(chunk);
    });
    gunzip.on("end", () => {
      resolve(hash.digest("hex"));
    });
    src.pipe(gunzip);
  });
}

export function createNodeCatalog(options: NodeCatalogOptions) {
  /** `dev` when the Hub was built without a version, as `/install/node-version.json` says. */
  const version = sanitizeMeta(options.version, 128, "dev");
  /** `""` when the Hub was built without a commit. */
  const commit = sanitizeMeta(options.commit, 64, "");
  const sums = new Map<string, string>();

  const resolveBinary = (name: string): ResolvedBinary | null => {
    if (!options.nodeDir) return null;
    if (!TARGET_NAMES.has(name)) return null;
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
          // Fall through to hashing the binary bytes if the sidecar cannot be read.
        }
      }
    }

    const sum =
      resolved.kind === "raw"
        ? createHash("sha256")
            .update(new Uint8Array(await resolved.file.arrayBuffer()))
            .digest("hex")
        : await gunzipSha256(resolved.path);
    sums.set(name, sum);
    return sum;
  };

  /** One target with its availability and digest. Never throws: an unreadable build is unavailable. */
  const describe = async (t: NodeBinaryTarget): Promise<NodeUpdateTarget> => {
    const resolved = resolveBinary(t.name);
    if (!resolved) return { ...t, available: false };
    try {
      return { ...t, available: true, sha256: await sumOf(t.name, resolved) };
    } catch {
      return { ...t, available: false };
    }
  };

  return {
    version,
    commit,
    resolveBinary,
    sumOf,
    /** Every target, in `NODE_TARGETS` order. */
    targets: (): Promise<NodeUpdateTarget[]> =>
      Promise.all(NODE_TARGETS.map(describe)),
    /** The target a host with this OS and CPU gets, or undefined when the Hub builds none. */
    targetFor: async (
      os: string,
      arch: string,
    ): Promise<NodeUpdateTarget | undefined> => {
      const t = NODE_TARGETS.find((x) => x.os === os && x.arch === arch);
      return t ? describe(t) : undefined;
    },
  };
}

export type NodeCatalog = ReturnType<typeof createNodeCatalog>;
