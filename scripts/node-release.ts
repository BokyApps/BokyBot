/**
 * Generates `NODE-RELEASE.json`, per-target `.sha256` sidecars, and `SHA256SUMS`
 * for BokyBot's decoupled GitHub Releases node distribution (both stable `vx.y.z.a` / legacy
 * `vX.Y.Z` releases and rolling `node-edge` pre-releases from `main`).
 *
 * Usage:
 *   bun scripts/node-release.ts build \
 *     --dir dist/nodes \
 *     --tag node-edge \
 *     --channel edge \
 *     --version edge-abc1234 \
 *     --commit <40-hex>
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import {
  NODE_BINARY_TARGETS,
  NODE_RELEASE_FORMAT,
  type NodeBinaryName,
  NodeReleaseManifest,
  type NodeReleaseTarget,
} from "@bokybot/protocol";

export interface NodeBuildSpec {
  readonly name: NodeBinaryName;
  readonly os: "linux" | "darwin" | "windows";
  readonly arch: "x64" | "arm64";
  /** Bun `--target` used when compiling. */
  readonly bunTarget: string;
  /** Legacy `release.yml` artifact folder/name token (`RELEASE_TARGETS`). */
  readonly releaseTarget: string;
  readonly windows: boolean;
}

export const NODE_BUILD_SPECS: readonly NodeBuildSpec[] = [
  {
    name: "bokybot-node-linux-x64",
    os: "linux",
    arch: "x64",
    bunTarget: "bun-linux-x64-baseline",
    releaseTarget: "bun-linux-x64",
    windows: false,
  },
  {
    name: "bokybot-node-linux-arm64",
    os: "linux",
    arch: "arm64",
    bunTarget: "bun-linux-arm64",
    releaseTarget: "bun-linux-arm64",
    windows: false,
  },
  {
    name: "bokybot-node-windows-x64.exe",
    os: "windows",
    arch: "x64",
    bunTarget: "bun-windows-x64",
    releaseTarget: "bun-windows-x64",
    windows: true,
  },
  {
    name: "bokybot-node-windows-arm64.exe",
    os: "windows",
    arch: "arm64",
    bunTarget: "bun-windows-arm64",
    releaseTarget: "bun-windows-arm64",
    windows: true,
  },
  {
    name: "bokybot-node-darwin-arm64",
    os: "darwin",
    arch: "arm64",
    bunTarget: "bun-darwin-arm64",
    releaseTarget: "bun-darwin-arm64",
    windows: false,
  },
  {
    name: "bokybot-node-darwin-x64",
    os: "darwin",
    arch: "x64",
    bunTarget: "bun-darwin-x64",
    releaseTarget: "bun-darwin-x64",
    windows: false,
  },
] as const;

export interface HashStats {
  readonly gzipSha256: string;
  readonly gzipSize: number;
  readonly sha256: string;
  readonly size: number;
}

/** Streams a `.gz` file once and computes both compressed and uncompressed SHA-256 + sizes. */
export function hashGzipBinary(gzPath: string): Promise<HashStats> {
  return new Promise((resolve, reject) => {
    const gzHash = createHash("sha256");
    const rawHash = createHash("sha256");
    let gzipSize = 0;
    let size = 0;
    let done = false;

    const src = createReadStream(gzPath);
    const gunzip = createGunzip();

    const fail = (err: Error) => {
      if (done) return;
      done = true;
      src.destroy();
      gunzip.destroy();
      reject(err);
    };

    src.on("error", fail);
    gunzip.on("error", fail);

    src.on("data", (chunk: Buffer) => {
      gzipSize += chunk.length;
      gzHash.update(chunk);
    });
    gunzip.on("data", (chunk: Buffer) => {
      size += chunk.length;
      rawHash.update(chunk);
    });
    gunzip.on("end", () => {
      if (done) return;
      done = true;
      resolve({
        gzipSha256: gzHash.digest("hex"),
        gzipSize,
        sha256: rawHash.digest("hex"),
        size,
      });
    });

    src.pipe(gunzip);
  });
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

export interface BuildNodeReleaseOptions {
  /** Directory containing compiled `.gz` binaries (either flat `<name>.gz` or nested `<releaseTarget>/bokybot-node-<releaseTarget>.gz`). */
  dir: string;
  /** Output directory where canonical `<name>.gz`, `<name>.sha256`, `NODE-RELEASE.json`, and `SHA256SUMS` are written. Defaults to `dir`. */
  outDir?: string;
  tag: string;
  channel: "stable" | "edge";
  version: string;
  commit: string;
  publishedAt?: string;
}

export async function buildNodeReleaseArtifacts(
  options: BuildNodeReleaseOptions,
): Promise<{
  manifest: NodeReleaseManifest;
  checksums: string;
}> {
  const outDir = options.outDir ?? options.dir;
  mkdirSync(outDir, { recursive: true });

  const targets: NodeReleaseTarget[] = [];
  const checksumLines: { filename: string; sha256: string }[] = [];

  for (const spec of NODE_BUILD_SPECS) {
    const asset = `${spec.name}.gz`;
    const candidates = [
      join(options.dir, asset),
      join(options.dir, spec.name, asset),
      join(
        options.dir,
        spec.releaseTarget,
        `bokybot-node-${spec.releaseTarget}.gz`,
      ),
      join(options.dir, `bokybot-node-${spec.releaseTarget}.gz`),
    ];
    const sourceGz = candidates.find((p) => isRegularFile(p));
    if (!sourceGz) {
      throw new Error(
        `node-release: missing compiled archive for ${spec.name} in ${options.dir}`,
      );
    }

    const destGz = join(outDir, asset);
    if (sourceGz !== destGz) {
      copyFileSync(sourceGz, destGz);
    }

    const stats = await hashGzipBinary(destGz);
    writeFileSync(
      join(outDir, `${spec.name}.sha256`),
      `${stats.sha256}  bokybot-node\n`,
      "utf8",
    );

    targets.push({
      name: spec.name,
      os: spec.os,
      arch: spec.arch,
      asset,
      sha256: stats.sha256,
      gzipSha256: stats.gzipSha256,
      size: stats.size,
      gzipSize: stats.gzipSize,
    });
    checksumLines.push({ filename: asset, sha256: stats.gzipSha256 });
  }

  // Ensure exact parity with protocol's NODE_BINARY_TARGETS.
  if (targets.length !== NODE_BINARY_TARGETS.length) {
    throw new Error("node-release: target count mismatch with protocol");
  }

  const manifest = NodeReleaseManifest.parse({
    format: NODE_RELEASE_FORMAT,
    tag: options.tag,
    channel: options.channel,
    version: options.version,
    commit: options.commit,
    publishedAt: options.publishedAt ?? new Date().toISOString(),
    targets,
  });

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(join(outDir, "NODE-RELEASE.json"), manifestJson, "utf8");

  const manifestSha = createHash("sha256")
    .update(manifestJson, "utf8")
    .digest("hex");
  checksumLines.push({ filename: "NODE-RELEASE.json", sha256: manifestSha });

  const checksums = checksumLines
    .sort((a, b) =>
      a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0,
    )
    .map((entry) => `${entry.sha256}  ${entry.filename}\n`)
    .join("");
  writeFileSync(join(outDir, "SHA256SUMS"), checksums, "utf8");

  return { manifest, checksums };
}

function parseCliArgs(argv: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!flag?.startsWith("--")) continue;
    const val = argv[i + 1];
    if (val === undefined) {
      throw new Error(`node-release: missing value for ${flag}`);
    }
    out[flag.slice(2)] = val;
    i += 1;
  }
  return out;
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== "build") {
    console.error(
      "Usage: bun scripts/node-release.ts build --dir <dir> [--out-dir <dir>] --tag <tag> --channel <stable|edge> --version <ver> --commit <sha>",
    );
    process.exit(2);
  }
  const args = parseCliArgs(rest);
  const dir = args.dir;
  const tag = args.tag;
  const channel = args.channel;
  const version = args.version;
  const commit = args.commit ?? "";
  if (
    !dir ||
    !existsSync(dir) ||
    !tag ||
    (channel !== "stable" && channel !== "edge") ||
    !version
  ) {
    console.error("node-release: missing or invalid required arguments");
    process.exit(2);
  }
  const { manifest } = await buildNodeReleaseArtifacts({
    dir,
    ...(args["out-dir"] ? { outDir: args["out-dir"] } : {}),
    tag,
    channel,
    version,
    commit,
    ...(args["published-at"] ? { publishedAt: args["published-at"] } : {}),
  });
  console.log(
    `node-release: wrote NODE-RELEASE.json (${manifest.tag}, ${manifest.version}, ${manifest.targets.length} targets)`,
  );
}
