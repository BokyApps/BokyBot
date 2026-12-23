import type { Context } from "hono";
import { isLoopbackHost } from "../config.ts";
import type { HubApp, HubEnv } from "../http.ts";
import {
  type CatalogFetch,
  createNodeCatalog,
  type NodeCatalog,
} from "./catalog.ts";
import powershell from "./node.ps1" with { type: "text" };
import script from "./node.sh" with { type: "text" };

export { NODE_TARGETS, type NodeBinaryTarget } from "./catalog.ts";

const SAFE_ORIGIN =
  /^https?:\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?$/;
const SAFE_GITHUB_RELEASE_BASE =
  /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/releases\/download\/[A-Za-z0-9._-]+$/;
const PLACEHOLDER = "__BOKY_HUB__";
const GITHUB_BASE_PLACEHOLDER = "__BOKY_GITHUB_RELEASE_BASE__";
const BINARY_PATTERN =
  "bokybot-node-(linux-(x64|arm64)|windows-(x64|arm64)\\.exe|darwin-(arm64|x64))(\\.sha256)?";

export interface InstallRoutesOptions {
  nodeDir?: string | undefined;
  cacheDir?: string | undefined;
  origins: () => readonly (string | undefined)[];
  version?: string | undefined;
  commit?: string | undefined;
  channel?: "release" | "branch" | undefined;
  githubRepo?: string | undefined;
  githubTag?: string | undefined;
  enableGithub?: boolean | undefined;
  fetch?: CatalogFetch | undefined;
  catalog?: NodeCatalog;
}

function safeOrigin(origin: string): boolean {
  if (!SAFE_ORIGIN.test(origin)) return false;
  const url = new URL(origin);
  return url.protocol === "https:" || isLoopbackHost(url.hostname);
}

function safeGithubReleaseBase(base: string | null | undefined): string {
  if (!base) return "";
  if (base.includes("..")) return "";
  return SAFE_GITHUB_RELEASE_BASE.test(base) ? base : "";
}

export function installOrigin(
  origins: readonly (string | undefined)[],
): string | undefined {
  const usable = origins.filter(
    (o): o is string => o !== undefined && safeOrigin(o),
  );
  return usable.find((o) => o.startsWith("https:")) ?? usable[0];
}

export function nodeInstallScript(
  origin: string,
  githubReleaseBase?: string | null,
): string | null {
  if (!safeOrigin(origin)) return null;
  return script
    .replace(PLACEHOLDER, origin)
    .replace(GITHUB_BASE_PLACEHOLDER, safeGithubReleaseBase(githubReleaseBase));
}

export function nodeInstallPowerShell(
  origin: string,
  githubReleaseBase?: string | null,
): string | null {
  if (!safeOrigin(origin)) return null;
  return powershell
    .replace(PLACEHOLDER, origin)
    .replace(GITHUB_BASE_PLACEHOLDER, safeGithubReleaseBase(githubReleaseBase));
}

export function installRoutes(options: InstallRoutesOptions) {
  const catalog =
    options.catalog ??
    createNodeCatalog({
      nodeDir: options.nodeDir,
      cacheDir: options.cacheDir,
      version: options.version,
      commit: options.commit,
      channel: options.channel,
      githubRepo: options.githubRepo,
      githubTag: options.githubTag,
      enableGithub: options.enableGithub,
      fetch: options.fetch,
    });
  const noStore = { "cache-control": "no-store" };

  return (app: HubApp) => {
    const serveShell = async (c: Context<HubEnv>) => {
      const origin = installOrigin(options.origins());
      const ghBase = origin ? await catalog.githubReleaseBase() : null;
      const body = origin ? nodeInstallScript(origin, ghBase) : null;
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
    app.get("/install/node.ps1", async (c: Context<HubEnv>) => {
      const origin = installOrigin(options.origins());
      const ghBase = origin ? await catalog.githubReleaseBase() : null;
      const body = origin ? nodeInstallPowerShell(origin, ghBase) : null;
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
      const refresh = c.req.query("refresh") === "1";
      const [meta, targets, ghBase] = await Promise.all([
        catalog.releaseMeta({ refresh }),
        catalog.targets({ refresh }),
        catalog.githubReleaseBase({ refresh }),
      ]);
      return c.json(
        {
          version: meta.version,
          commit: meta.commit,
          hubVersion: catalog.version,
          hubCommit: catalog.commit,
          tag: meta.tag,
          source: meta.source,
          ...(ghBase ? { githubReleaseBase: ghBase } : {}),
          targets,
        },
        200,
        noStore,
      );
    });
    app.get(`/install/:name{${BINARY_PATTERN}}`, async (c) => {
      const requested = c.req.param("name");
      const isSum = requested.endsWith(".sha256");
      const name = isSum ? requested.slice(0, -".sha256".length) : requested;
      if (isSum) {
        const sum = await catalog.checksumFor(name);
        if (!sum) return c.json({ error: "not_found" }, 404);
        return c.text(`${sum}  bokybot-node\n`, 200, noStore);
      }
      const resolved = await catalog.ensureCachedBinary(name);
      if (!resolved) return c.json({ error: "not_found" }, 404);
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
