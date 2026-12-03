/**
 * D-10/D-11: what can be checked about the installers without a Docker daemon or systemd.
 * The node script runs end to end in packages/hub/src/install/routes.test.ts; the Hub
 * installer was run for real (local network) when it was written, see the PR.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const deploy = (f: string) => readFileSync(join(ROOT, "deploy", f), "utf8");
const install = deploy("install.sh");

describe("the installers", () => {
  test("both scripts are valid POSIX shell", () => {
    for (const file of [
      "deploy/install.sh",
      "packages/hub/src/install/node.sh",
    ]) {
      const r = Bun.spawnSync(["sh", "-n", join(ROOT, file)]);
      expect({ file, code: r.exitCode }).toEqual({ file, code: 0 });
    }
  });

  test("the installer is fetched from GitHub, never the dropped get.bokybot.dev domain", () => {
    const docs = ["README.md", "deploy/README.md"].map((f) =>
      readFileSync(join(ROOT, f), "utf8"),
    );
    for (const text of docs) expect(text).not.toContain("get.bokybot.dev");
    const joined = docs.join("\n");
    expect(joined).toContain("github.com/BokyApps/BokyBot");
    expect(joined).toContain("sudo sh BokyBot/deploy/install.sh");
  });

  test("the settings file with the token and network keys is written private", () => {
    const write = install.indexOf("} >.env");
    expect(write).toBeGreaterThan(0);
    expect(install.lastIndexOf("umask 077", write)).toBeGreaterThan(0);
    // Secrets are read without echo, never taken from the command line.
    expect(install).not.toMatch(/--(auth-?key|token)\b/);
    expect(install).toContain("ask_secret");
  });

  test("every network add-on takes its secrets from deploy/.env and closes privilege escalation", () => {
    const overlays = readdirSync(join(ROOT, "deploy")).filter((f) =>
      /^compose\.[a-z]+\.yml$/.test(f),
    );
    expect(overlays.sort()).toEqual([
      "compose.caddy.yml",
      "compose.cloudflare.yml",
      "compose.tailscale.yml",
    ]);
    for (const f of overlays) {
      const text = deploy(f);
      expect(text).toContain("no-new-privileges:true");
      // A missing secret stops compose instead of starting with an empty one.
      for (const m of text.matchAll(
        /\$\{(TS_AUTHKEY|TUNNEL_TOKEN|BOKY_DOMAIN)([^}]*)\}/g,
      )) {
        expect(m[2]?.startsWith(":?")).toBe(true);
      }
    }
    // Only Caddy listens beyond loopback, and only for HTTP(S) it terminates itself.
    expect(deploy("compose.caddy.yml")).toContain('"443:443"');
    expect(deploy("compose.tailscale.yml")).not.toContain("ports:");
    expect(deploy("compose.cloudflare.yml")).not.toContain("ports:");
  });
});
