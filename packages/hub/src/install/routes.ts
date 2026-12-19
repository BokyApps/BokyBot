import type { Context } from "hono";
import { isLoopbackHost } from "../config.ts";
import type { HubApp, HubEnv } from "../http.ts";
import { createNodeCatalog, type NodeCatalog } from "./catalog.ts";
import powershell from "./node.ps1" with { type: "text" };
import script from "./node.sh" with { type: "text" };

export { NODE_TARGETS, type NodeBinaryTarget } from "./catalog.ts";

const SAFE_ORIGIN =
  /^https?:\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?$/;
const PLACEHOLDER = "__BOKY_HUB__";
const BINARY_PATTERN =
  "bokybot-node-(linux-(x64|arm64)|windows-(x64|arm64)\\.exe|darwin-(arm64|x64))(\\.sha256)?";

export interface InstallRoutesOptions {
  nodeDir?: string | undefined;
  origins: () => readonly (string | undefined)[];
  version?: string | undefined;
  commit?: string | undefined;
  catalog?: NodeCatalog;
}

function safeOrigin(origin: string): boolean {
  if (!SAFE_ORIGIN.test(origin)) return false;
  const url = new URL(origin);
  return url.protocol === "https:" || isLoopbackHost(url.hostname);
}

export function installOrigin(
  origins: readonly (string | undefined)[],
): string | undefined {
  const usable = origins.filter(
    (o): o is string => o !== undefined && safeOrigin(o),
  );
  return usable.find((o) => o.startsWith("https:")) ?? usable[0];
}

export function nodeInstallScript(origin: string): string | null {
  return safeOrigin(origin) ? script.replace(PLACEHOLDER, origin) : null;
}

export function nodeInstallPowerShell(origin: string): string | null {
  return safeOrigin(origin) ? powershell.replace(PLACEHOLDER, origin) : null;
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
    const serveShell = (c: Context<HubEnv>) => {
      const origin = installOrigin(options.origins());
      const body = origin ? nodeInstallScript(origin) : null;
      if (!body) {
        return c.text(
          "echo 'bokybot: this Hub has no https address: set BOKY_ALLOWED_ORIGINS' >&2; exit 1\n",
          503,
          {
            ...noStore,
            "content-type": "text/x-shellscript; charset=utf-8",
            "x-bokybot-error": "no_https_origin",
          },
        );
      }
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
    app.get("/install/node-version.json", async (c: Context<HubEnv>) =>
      c.json(
        {
          version: catalog.version,
          commit: catalog.commit,
          targets: await catalog.targets(),
        },
        200,
        noStore,
      ),
    );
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
      return new Response(
        resolved.kind === "raw"
          ? resolved.file
          : resolved.file.stream().pipeThrough(new DecompressionStream("gzip")),
        { headers },
      );
    });
    app.all("/install/*", (c) => c.json({ error: "not_found" }, 404));
  };
}
