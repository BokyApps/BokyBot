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
import { join } from "node:path";
import type { Context } from "hono";
import { isLoopbackHost } from "../config.ts";
import type { HubApp, HubEnv } from "../http.ts";
import powershell from "./node.ps1" with { type: "text" };
import script from "./node.sh" with { type: "text" };

/** The node builds the Hub hands to devices, by the name they are served under. */
const BINARIES = [
  "bokybot-node-linux-x64",
  "bokybot-node-linux-arm64",
  "bokybot-node-windows-x64.exe",
] as const;
/** What may stand in for the Hub address inside the script: no quotes, spaces or `$`. */
const SAFE_ORIGIN =
  /^https?:\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?$/;
const PLACEHOLDER = "__BOKY_HUB__";
/** The binaries and their checksums, and nothing else, under /install. */
const BINARY_PATTERN =
  "bokybot-node-(linux-(x64|arm64)|windows-x64\\.exe)(\\.sha256)?";

export interface InstallRoutesOptions {
  /** Where the node builds are. Unset: only the script is served, and it says so. */
  nodeDir?: string | undefined;
  /** The addresses this Hub is reached at (its allowed origins), in configured order. */
  origins: () => readonly (string | undefined)[];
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
  const sums = new Map<string, string>();
  const noStore = { "cache-control": "no-store" };

  const binary = async (name: string): Promise<Bun.BunFile | null> => {
    if (!options.nodeDir) return null;
    if (!(BINARIES as readonly string[]).includes(name)) return null;
    const file = Bun.file(join(options.nodeDir, name));
    return (await file.exists()) ? file : null;
  };

  const sumOf = async (name: string, file: Bun.BunFile): Promise<string> => {
    let sum = sums.get(name);
    if (!sum) {
      // Once per file, so reading the whole file into memory here is fine.
      sum = createHash("sha256")
        .update(new Uint8Array(await file.arrayBuffer()))
        .digest("hex");
      sums.set(name, sum);
    }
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
    app.get("/install/node.sh", (c: Context<HubEnv>) => {
      const origin = installOrigin(options.origins());
      const body = origin ? nodeInstallScript(origin) : null;
      if (!body) return noOrigin(c);
      return c.body(body, 200, {
        ...noStore,
        "content-type": "text/x-shellscript; charset=utf-8",
      });
    });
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
    app.get(`/install/:name{${BINARY_PATTERN}}`, async (c) => {
      const requested = c.req.param("name");
      const isSum = requested.endsWith(".sha256");
      const name = isSum ? requested.slice(0, -".sha256".length) : requested;
      const file = await binary(name);
      if (!file) return c.json({ error: "not_found" }, 404);
      if (isSum) {
        return c.text(
          `${await sumOf(name, file)}  bokybot-node\n`,
          200,
          noStore,
        );
      }
      return new Response(file, {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename=${name}`,
          ...noStore,
        },
      });
    });
    // Reserved: any other name here is a 404, never the web app.
    app.all("/install/*", (c) => c.json({ error: "not_found" }, 404));
  };
}
