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
  nodeDir?: string | undefined;
  version?: string | undefined;
  commit?: string | undefined;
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

export function createNodeCatalog(options: NodeCatalogOptions) {
  const version = sanitizeMeta(options.version, 128, "dev");
  const commit = sanitizeMeta(options.commit, 64, "");
  const sums = new Map<string, string>();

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
    targets: (): Promise<NodeUpdateTarget[]> =>
      Promise.all(NODE_TARGETS.map(describe)),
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
