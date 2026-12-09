/**
 * The node installer, served by the Hub itself (D-11): any device that can reach the Hub
 * installs the node with
 *
 *   curl -fsSL https://your-hub/install/node.sh | sh
 *
 * or, on Windows,
 *
 *   irm https://your-hub/install/node.ps1 | iex
 *
 * so nothing has to be published anywhere else, and the binary comes over the same TLS
 * front door (Tailscale, Caddy or a tunnel) the device will use afterwards. Nothing here is
 * secret, so the routes need no sign-in: the script and binaries give access to nothing
 * until the device is approved in a signed-in browser (H-12).
 *
 * - The Hub address in the script is this Hub's first `https` origin, checked to be a plain
 *   `https://host[:port]`, so it can't break out of the script's quoting or the unit file.
 *   Plain `http` is used only for a loopback Hub (INV-18): over a LAN the binary, its
 *   checksum and the script itself would all be open to whoever sits on the path.
 * - Binaries are looked up by a fixed name per platform, never by a path from the request.
 *   Their SHA-256 is computed once and served beside them, so the script can catch a
 *   damaged download.
 */
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import type { Context } from "hono";
import { isLoopbackHost } from "../config.ts";
import type { HubApp, HubEnv } from "../http.ts";
import powershell from "./node.ps1" with { type: "text" };
import script from "./node.sh" with { type: "text" };

export interface NodeBinaryTarget {
  readonly name: string;
  readonly os: "linux" | "windows" | "darwin";
  readonly arch: "x64" | "arm64";
}

/** The node builds the Hub hands to devices, by the name they are served under. */
export const NODE_TARGETS: readonly NodeBinaryTarget[] = [
  { name: "bokybot-node-linux-x64", os: "linux", arch: "x64" },
  { name: "bokybot-node-linux-arm64", os: "linux", arch: "arm64" },
  { name: "bokybot-node-windows-x64.exe", os: "windows", arch: "x64" },
  { name: "bokybot-node-windows-arm64.exe", os: "windows", arch: "arm64" },
  { name: "bokybot-node-darwin-arm64", os: "darwin", arch: "arm64" },
  { name: "bokybot-node-darwin-x64", os: "darwin", arch: "x64" },
] as const;

const TARGET_NAMES = new Set(NODE_TARGETS.map((t) => t.name));
const SHA256_HEX = /^[0-9a-f]{64}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of version/commit metadata
const ASCII_CONTROL_RE = /[\u0000-\u001F\u007F]/g;

/** What may stand in for the Hub address inside the script: no quotes, spaces or `$`. */
const SAFE_ORIGIN =
  /^https?:\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?$/;
const PLACEHOLDER = "__BOKY_HUB__";
/** The binaries and their checksums, and nothing else, under /install. */
const BINARY_PATTERN =
  "bokybot-node-(linux-(x64|arm64)|windows-(x64|arm64)\\.exe|darwin-(arm64|x64))(\\.sha256)?";

export interface InstallRoutesOptions {
  /** Where the node builds are. Unset: only the script is served, and it says so. */
  nodeDir?: string | undefined;
  /** The addresses this Hub is reached at (its allowed origins), in configured order. */
  origins: () => readonly (string | undefined)[];
  /** Hub version metadata reported by `/install/node-version.json`. */
  version?: string | undefined;
  /** Hub commit metadata reported by `/install/node-version.json`. */
  commit?: string | undefined;
}

type ResolvedBinary =
  | { kind: "raw"; path: string; file: Bun.BunFile }
  | { kind: "gz"; path: string; file: Bun.BunFile };

function regularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function sanitizeMeta(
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

/** INV-18: `https` anywhere, plain `http` only on this machine. */
function safeOrigin(origin: string): boolean {
  if (!SAFE_ORIGIN.test(origin)) return false;
  const url = new URL(origin);
  return url.protocol === "https:" || isLoopbackHost(url.hostname);
}

/**
 * Where devices should download from: the first `https` origin, else a loopback one (a Hub
 * only this machine can reach). Never a LAN `http` one, and never a later `http` origin ahead
 * of an `https` one, which would send remote devices to their own localhost.
 */
export function installOrigin(
  origins: readonly (string | undefined)[],
): string | undefined {
  const usable = origins.filter(
    (o): o is string => o !== undefined && safeOrigin(o),
  );
  return usable.find((o) => o.startsWith("https:")) ?? usable[0];
}

/** The installer script for this Hub, or null if its address can't be put in a script. */
export function nodeInstallScript(origin: string): string | null {
  if (!safeOrigin(origin)) return null;
  return script.replace(PLACEHOLDER, origin);
}

/** The Windows installer script for this Hub, or null if its address can't be put in it. */
export function nodeInstallPowerShell(origin: string): string | null {
  if (!safeOrigin(origin)) return null;
  return powershell.replace(PLACEHOLDER, origin);
}

export function installRoutes(options: InstallRoutesOptions) {
  const version = sanitizeMeta(options.version, 128, "dev");
  const commit = sanitizeMeta(options.commit, 64, "");
  const sums = new Map<string, string>();
  const noStore = { "cache-control": "no-store" };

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

  return (app: HubApp) => {
    const noOrigin = (c: Context<HubEnv>) => {
      // 503 for anything that checks, but `curl -f` hides a 503's body and `sh` then runs
      // nothing and exits 0. The script tells the user why only if it is delivered, so the
      // reason is also in a header for `curl -i`.
      return c.text(
        "echo 'bokybot: this Hub has no https address: set BOKY_ALLOWED_ORIGINS' >&2; exit 1\n",
        503,
        {
          ...noStore,
          "content-type": "text/x-shellscript; charset=utf-8",
          "x-bokybot-error": "no_https_origin",
        },
      );
    };
    const serveShell = (c: Context<HubEnv>) => {
      const origin = installOrigin(options.origins());
      const body = origin ? nodeInstallScript(origin) : null;
      if (!body) return noOrigin(c);
      return c.body(body, 200, {
        ...noStore,
        "content-type": "text/x-shellscript; charset=utf-8",
      });
    };
    app.get("/install/node.sh", serveShell);
    app.get("/install/node-macos.sh", serveShell);
    app.get("/install/node.ps1", (c: Context<HubEnv>) => {
      const origin = installOrigin(options.origins());
      const body = origin ? nodeInstallPowerShell(origin) : null;
      if (!body) {
        return c.text(
          "Write-Host 'bokybot: this Hub has no https address: set BOKY_ALLOWED_ORIGINS'\n",
          503,
          {
            ...noStore,
            "content-type": "text/plain; charset=utf-8",
            "x-bokybot-error": "no_https_origin",
          },
        );
      }
      return c.body(body, 200, {
        ...noStore,
        "content-type": "text/plain; charset=utf-8",
      });
    });
    app.get("/install/node-version.json", async (c: Context<HubEnv>) => {
      return c.json(
        {
          version,
          commit,
          targets: await Promise.all(
            NODE_TARGETS.map(async (t) => {
              const resolved = resolveBinary(t.name);
              if (!resolved) return { ...t, available: false };
              return {
                ...t,
                available: true,
                sha256: await sumOf(t.name, resolved),
              };
            }),
          ),
        },
        200,
        noStore,
      );
    });
    app.get(`/install/:name{${BINARY_PATTERN}}`, async (c) => {
      const requested = c.req.param("name");
      const isSum = requested.endsWith(".sha256");
      const name = isSum ? requested.slice(0, -".sha256".length) : requested;
      const resolved = resolveBinary(name);
      if (!resolved) return c.json({ error: "not_found" }, 404);
      if (isSum) {
        return c.text(
          `${await sumOf(name, resolved)}  bokybot-node\n`,
          200,
          noStore,
        );
      }
      const headers = {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename=${name}`,
        ...noStore,
      };
      if (resolved.kind === "raw") {
        return new Response(resolved.file, { headers });
      }
      return new Response(
        resolved.file.stream().pipeThrough(new DecompressionStream("gzip")),
        { headers },
      );
    });
    // Reserved: any other name here is a 404, never the web app.
    app.all("/install/*", (c) => c.json({ error: "not_found" }, 404));
  };
}
