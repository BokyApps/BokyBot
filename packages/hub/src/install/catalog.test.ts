import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  buildGitHubNodeAssetUrl,
  isAllowedGitHubNodeUrl,
  NODE_BINARY_TARGETS,
  NODE_RELEASE_FORMAT,
  resolveGitHubTagForNodeVersion,
} from "@bokybot/protocol";
import { startTestHub } from "../../testing/testing.ts";
import { createNodeCatalog, resolveDefaultNodeReleaseTag } from "./catalog.ts";
import { installRoutes } from "./routes.ts";

const dirs: string[] = [];
const hubs: { stop(): Promise<void> }[] = [];

afterEach(async () => {
  while (hubs.length > 0) {
    await hubs.pop()?.stop();
  }
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

const sha = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");

function makeManifest(opts: {
  tag: string;
  channel: "stable" | "edge";
  version: string;
  commit: string;
  payloads: Map<string, { raw: Buffer; gz: Buffer }>;
}) {
  return {
    format: NODE_RELEASE_FORMAT,
    tag: opts.tag,
    channel: opts.channel,
    version: opts.version,
    commit: opts.commit,
    publishedAt: "2026-12-23T00:00:00.000Z",
    targets: NODE_BINARY_TARGETS.map((t) => {
      const p = opts.payloads.get(t.name);
      if (!p) throw new Error(`missing payload for ${t.name}`);
      return {
        name: t.name,
        os: t.os,
        arch: t.arch,
        asset: `${t.name}.gz`,
        sha256: sha(p.raw),
        gzipSha256: sha(p.gz),
        size: p.raw.length,
        gzipSize: p.gz.length,
      };
    }),
  };
}

describe("GitHub Releases node URL allowlisting", () => {
  test("pins URLs to the configured GitHub repository and official CDN redirect hosts", () => {
    expect(
      buildGitHubNodeAssetUrl(
        "BokyApps/BokyBot",
        "node-edge",
        "bokybot-node-linux-x64.gz",
      ),
    ).toBe(
      "https://github.com/BokyApps/BokyBot/releases/download/node-edge/bokybot-node-linux-x64.gz",
    );
    expect(
      isAllowedGitHubNodeUrl(
        "https://github.com/BokyApps/BokyBot/releases/download/v0.9.0/NODE-RELEASE.json",
      ),
    ).toBe(true);
    expect(
      isAllowedGitHubNodeUrl(
        "https://objects.githubusercontent.com/github-production-release-asset-123/asset",
        "BokyApps/BokyBot",
        true,
      ),
    ).toBe(true);
    expect(
      isAllowedGitHubNodeUrl(
        "https://release-assets.githubusercontent.com/github-production-release-asset-123/asset",
        "BokyApps/BokyBot",
        true,
      ),
    ).toBe(true);
    // Reject non-CDN hosts, wrong repo, plain HTTP, credentials, and path traversal.
    expect(
      isAllowedGitHubNodeUrl(
        "https://github.com/evil/BokyBot/releases/download/node-edge/bokybot-node-linux-x64.gz",
      ),
    ).toBe(false);
    expect(
      isAllowedGitHubNodeUrl(
        "http://github.com/BokyApps/BokyBot/releases/download/node-edge/bokybot-node-linux-x64.gz",
      ),
    ).toBe(false);
    expect(
      isAllowedGitHubNodeUrl(
        "https://user:pass@github.com/BokyApps/BokyBot/releases/download/node-edge/bokybot-node-linux-x64.gz",
      ),
    ).toBe(false);
    expect(
      isAllowedGitHubNodeUrl(
        "https://evil.example/asset",
        "BokyApps/BokyBot",
        true,
      ),
    ).toBe(false);
    expect(
      isAllowedGitHubNodeUrl(
        "https://github.com:8443/BokyApps/BokyBot/releases/download/node-edge/bokybot-node-linux-x64.gz",
      ),
    ).toBe(false);
    expect(
      isAllowedGitHubNodeUrl(
        "https://objects.githubusercontent.com:8443/asset",
        "BokyApps/BokyBot",
        true,
      ),
    ).toBe(false);
    expect(
      isAllowedGitHubNodeUrl(
        "https://objects.githubusercontent.com/%2e%2e/secret",
        "BokyApps/BokyBot",
        true,
      ),
    ).toBe(false);
    expect(
      buildGitHubNodeAssetUrl("BokyApps/BokyBot", "../evil", "foo.gz"),
    ).toBeNull();
  });

  test("resolves release tags for 3-part and 4-part releases vs branch/dev builds", () => {
    expect(resolveDefaultNodeReleaseTag({ version: "v0.9.0" })).toBe("v0.9.0");
    expect(resolveDefaultNodeReleaseTag({ version: "0.9.0" })).toBe("v0.9.0");
    expect(resolveDefaultNodeReleaseTag({ version: "v0.9.0.1" })).toBe(
      "v0.9.0.1",
    );
    expect(resolveDefaultNodeReleaseTag({ version: "0.9.0.1" })).toBe(
      "v0.9.0.1",
    );
    expect(resolveDefaultNodeReleaseTag({ version: "v0.9.0.1.2" })).toBe(
      "node-edge",
    );
    expect(
      resolveDefaultNodeReleaseTag({ version: "v0.9.0", channel: "branch" }),
    ).toBe("node-edge");
    expect(
      resolveDefaultNodeReleaseTag({ version: "v0.9.0.1", channel: "branch" }),
    ).toBe("node-edge");
    expect(resolveDefaultNodeReleaseTag({ version: "dev-abc1234" })).toBe(
      "node-edge",
    );
    expect(resolveGitHubTagForNodeVersion("v1.2.3")).toBe("v1.2.3");
    expect(resolveGitHubTagForNodeVersion("v0.9.0.1")).toBe("v0.9.0.1");
    expect(resolveGitHubTagForNodeVersion("v0.9.0.1.2")).toBeNull();
    expect(resolveGitHubTagForNodeVersion("edge-abc1234")).toBe("node-edge");
    expect(resolveGitHubTagForNodeVersion("dev")).toBeNull();
  });
});

describe("GitHub Releases NodeCatalog + on-demand /data/node-cache proxy", () => {
  test("resolves manifest, proxies & caches verified binary, prunes old revisions, and supports independent node updates", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "boky-node-cache-"));
    dirs.push(cacheDir);

    const makePayloads = (tag: string) => {
      const m = new Map<string, { raw: Buffer; gz: Buffer }>();
      for (const t of NODE_BINARY_TARGETS) {
        const raw = Buffer.from(`node-binary-${tag}-${t.name}`, "utf8");
        m.set(t.name, { raw, gz: gzipSync(raw) });
      }
      return m;
    };

    let currentPayloads = makePayloads("rev1");
    let currentManifest = makeManifest({
      tag: "node-edge",
      channel: "edge",
      version: "edge-1111111",
      commit: "1111111111111111111111111111111111111111",
      payloads: currentPayloads,
    });

    let assetDownloads = 0;
    const mockFetch = async (url: string): Promise<Response> => {
      if (
        url ===
        "https://github.com/BokyApps/BokyBot/releases/download/node-edge/NODE-RELEASE.json"
      ) {
        return new Response(JSON.stringify(currentManifest), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (
        url ===
        "https://github.com/BokyApps/BokyBot/releases/download/node-edge/bokybot-node-linux-x64.gz"
      ) {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              "https://objects.githubusercontent.com/release-assets/linux-x64.gz",
          },
        });
      }
      if (
        url ===
        "https://objects.githubusercontent.com/release-assets/linux-x64.gz"
      ) {
        assetDownloads += 1;
        const p = currentPayloads.get("bokybot-node-linux-x64");
        if (!p) return new Response("missing", { status: 500 });
        return new Response(new Uint8Array(p.gz), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    let clock = 1_000_000;
    const catalog = createNodeCatalog({
      cacheDir,
      version: "dev-aaaaaaa",
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      enableGithub: true,
      fetch: mockFetch,
      now: () => clock,
    });

    let url = "";
    const hub = await startTestHub(
      {},
      {
        routes: installRoutes({
          catalog,
          origins: () => [url],
        }),
      },
    );
    url = hub.url;
    hubs.push(hub);

    // 1. node-version.json advertises GitHub node release independently of Hub version.
    const vRes = await fetch(`${url}/install/node-version.json`);
    expect(vRes.status).toBe(200);
    const vJson = (await vRes.json()) as {
      version: string;
      commit: string;
      hubVersion: string;
      tag: string;
      source: string;
      githubReleaseBase: string;
      targets: {
        name: string;
        available: boolean;
        sha256?: string;
        downloadUrl?: string;
      }[];
    };
    expect(vJson.version).toBe("edge-1111111");
    expect(vJson.hubVersion).toBe("dev-aaaaaaa");
    expect(vJson.tag).toBe("node-edge");
    expect(vJson.source).toBe("github");
    expect(vJson.githubReleaseBase).toBe(
      "https://github.com/BokyApps/BokyBot/releases/download/node-edge",
    );
    expect(vJson.targets).toHaveLength(6);
    expect(vJson.targets.every((t) => t.available && t.downloadUrl)).toBe(true);

    // 2. Installer scripts embed the pinned GitHub Releases base URL.
    const sh = await (await fetch(`${url}/install/node.sh`)).text();
    expect(sh).toContain(
      "GITHUB_RELEASE_BASE='https://github.com/BokyApps/BokyBot/releases/download/node-edge'",
    );
    const ps1 = await (await fetch(`${url}/install/node.ps1`)).text();
    expect(ps1).toContain(
      "$GitHubReleaseBase = 'https://github.com/BokyApps/BokyBot/releases/download/node-edge'",
    );

    // 3. Checksum endpoint serves manifest SHA-256 without downloading the binary.
    const rev1Entry = currentPayloads.get("bokybot-node-linux-x64");
    expect(rev1Entry).toBeDefined();
    const rev1Raw = rev1Entry?.raw ?? Buffer.alloc(0);
    const rev1Sha = sha(rev1Raw);
    expect(
      await (
        await fetch(`${url}/install/bokybot-node-linux-x64.sha256`)
      ).text(),
    ).toBe(`${rev1Sha}  bokybot-node\n`);
    expect(assetDownloads).toBe(0);

    // 4. First binary request downloads, verifies, and caches in cacheDir; second serves from cache!
    const binRes1 = await fetch(`${url}/install/bokybot-node-linux-x64`);
    expect(binRes1.status).toBe(200);
    expect(new Uint8Array(await binRes1.arrayBuffer())).toEqual(
      new Uint8Array(rev1Raw),
    );
    expect(assetDownloads).toBe(1);

    const binRes2 = await fetch(`${url}/install/bokybot-node-linux-x64`);
    expect(binRes2.status).toBe(200);
    expect(new Uint8Array(await binRes2.arrayBuffer())).toEqual(
      new Uint8Array(rev1Raw),
    );
    expect(assetDownloads).toBe(1);
    expect(existsSync(join(cacheDir, "bokybot-node-linux-x64", rev1Sha))).toBe(
      true,
    );

    // 5. Independent node-only release update: Hub does NOT restart, `?refresh=1` respects cooldown
    //    then picks up rev2, and downloading rev2 prunes rev1 from `/data/node-cache`.
    currentPayloads = makePayloads("rev2");
    currentManifest = makeManifest({
      tag: "node-edge",
      channel: "edge",
      version: "edge-2222222",
      commit: "2222222222222222222222222222222222222222",
      payloads: currentPayloads,
    });
    // Within 10s cooldown, ?refresh=1 returns cached manifest without hammering GitHub.
    const throttled = (await (
      await fetch(`${url}/install/node-version.json?refresh=1`)
    ).json()) as { version: string };
    expect(throttled.version).toBe("edge-1111111");

    clock += 15_000;
    const refreshed = (await (
      await fetch(`${url}/install/node-version.json?refresh=1`)
    ).json()) as { version: string };
    expect(refreshed.version).toBe("edge-2222222");

    const rev2Entry = currentPayloads.get("bokybot-node-linux-x64");
    expect(rev2Entry).toBeDefined();
    const rev2Raw = rev2Entry?.raw ?? Buffer.alloc(0);
    const rev2Sha = sha(rev2Raw);
    const binRes3 = await fetch(`${url}/install/bokybot-node-linux-x64`);
    expect(binRes3.status).toBe(200);
    expect(new Uint8Array(await binRes3.arrayBuffer())).toEqual(
      new Uint8Array(rev2Raw),
    );
    expect(assetDownloads).toBe(2);
    expect(readdirSync(join(cacheDir, "bokybot-node-linux-x64"))).toEqual([
      rev2Sha,
    ]);
    expect(
      new Uint8Array(
        readFileSync(join(cacheDir, "bokybot-node-linux-x64", rev2Sha)),
      ),
    ).toEqual(new Uint8Array(rev2Raw));
  });

  test("refuses tampered GitHub binary bytes and leaves cache clean", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "boky-node-tamper-"));
    dirs.push(cacheDir);
    const payloads = new Map<string, { raw: Buffer; gz: Buffer }>();
    for (const t of NODE_BINARY_TARGETS) {
      const raw = Buffer.from(`expected-${t.name}`, "utf8");
      payloads.set(t.name, { raw, gz: gzipSync(raw) });
    }
    const manifest = makeManifest({
      tag: "v1.0.0",
      channel: "stable",
      version: "v1.0.0",
      commit: "abcdef1234567890abcdef1234567890abcdef12",
      payloads,
    });

    const catalog = createNodeCatalog({
      cacheDir,
      version: "v1.0.0",
      enableGithub: true,
      fetch: async (url) => {
        if (url.endsWith("/NODE-RELEASE.json")) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        // Serve tampered gzip payload!
        return new Response(new Uint8Array(gzipSync(Buffer.from("TAMPERED"))), {
          status: 200,
        });
      },
    });

    expect(
      await catalog.ensureCachedBinary("bokybot-node-linux-x64"),
    ).toBeNull();
    const targetDir = join(cacheDir, "bokybot-node-linux-x64");
    if (existsSync(targetDir)) {
      expect(readdirSync(targetDir)).toEqual([]);
    }
  });

  test("refuses redirect from GitHub to a non-allowlisted host", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "boky-node-redir-"));
    dirs.push(cacheDir);
    const payloads = new Map<string, { raw: Buffer; gz: Buffer }>();
    for (const t of NODE_BINARY_TARGETS) {
      const raw = Buffer.from(`ok-${t.name}`, "utf8");
      payloads.set(t.name, { raw, gz: gzipSync(raw) });
    }
    const manifest = makeManifest({
      tag: "v1.0.0",
      channel: "stable",
      version: "v1.0.0",
      commit: "abcdef1234567890abcdef1234567890abcdef12",
      payloads,
    });

    const seen: string[] = [];
    const catalog = createNodeCatalog({
      cacheDir,
      version: "v1.0.0",
      enableGithub: true,
      fetch: async (url) => {
        seen.push(url);
        if (url.endsWith("/NODE-RELEASE.json")) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/malicious.gz" },
        });
      },
    });

    expect(
      await catalog.ensureCachedBinary("bokybot-node-linux-x64"),
    ).toBeNull();
    expect(seen.some((u) => u.includes("evil.example"))).toBe(false);
  });

  test("auto-refreshes stale node-edge manifest on checksum mismatch instead of 404 blackout", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "boky-node-edge-roll-"));
    dirs.push(cacheDir);
    const makePayloads = (tag: string) => {
      const m = new Map<string, { raw: Buffer; gz: Buffer }>();
      for (const t of NODE_BINARY_TARGETS) {
        const raw = Buffer.from(`edge-${tag}-${t.name}`, "utf8");
        m.set(t.name, { raw, gz: gzipSync(raw) });
      }
      return m;
    };
    const p1 = makePayloads("r1");
    const p2 = makePayloads("r2");
    let currentManifest = makeManifest({
      tag: "node-edge",
      channel: "edge",
      version: "edge-1111111",
      commit: "1111111111111111111111111111111111111111",
      payloads: p1,
    });
    let currentPayloads = p1;

    const catalog = createNodeCatalog({
      cacheDir,
      version: "dev-aaaaaaa",
      enableGithub: true,
      fetch: async (url) => {
        if (url.endsWith("/NODE-RELEASE.json")) {
          return new Response(JSON.stringify(currentManifest), { status: 200 });
        }
        const entry = currentPayloads.get("bokybot-node-linux-x64");
        if (!entry) return new Response("missing", { status: 500 });
        return new Response(new Uint8Array(entry.gz), { status: 200 });
      },
    });

    // Warm manifest cache with r1.
    expect((await catalog.releaseMeta()).version).toBe("edge-1111111");

    // Upstream rolls node-edge to r2 while Hub still holds r1 manifest.
    currentPayloads = p2;
    currentManifest = makeManifest({
      tag: "node-edge",
      channel: "edge",
      version: "edge-2222222",
      commit: "2222222222222222222222222222222222222222",
      payloads: p2,
    });

    // ensureCachedBinary detects stale-edge mismatch, refreshes manifest, and serves r2 cleanly!
    const resolved = await catalog.ensureCachedBinary("bokybot-node-linux-x64");
    expect(resolved).not.toBeNull();
    const gotBytes = resolved
      ? new Uint8Array(await resolved.file.arrayBuffer())
      : new Uint8Array();
    expect(gotBytes).toEqual(
      new Uint8Array(p2.get("bokybot-node-linux-x64")?.raw ?? Buffer.alloc(0)),
    );
  });
});
