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
import type { Context } from "hono";
import { isLoopbackHost } from "../config.ts";
import type { HubApp, HubEnv } from "../http.ts";
import { createNodeCatalog, type NodeCatalog } from "./catalog.ts";
import powershell from "./node.ps1" with { type: "text" };
import script from "./node.sh" with { type: "text" };

export { NODE_TARGETS, type NodeBinaryTarget } from "./catalog.ts";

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
  /**
   * NU-01: the shared binary catalog, so remote updates sign the digests this serves. Built
   * from `nodeDir`, `version` and `commit` when not given.
   */
  catalog?: NodeCatalog;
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
  const catalog =
    options.catalog ??
    createNodeCatalog({
      nodeDir: options.nodeDir,
      version: options.version,
      commit: options.commit,
    });
  const { resolveBinary, sumOf } = catalog;
  const noStore = { "cache-control": "no-store" };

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
          version: catalog.version,
          commit: catalog.commit,
          targets: await catalog.targets(),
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
