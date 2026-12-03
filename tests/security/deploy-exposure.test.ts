/**
 * D-02 abuse cases (TASKS.md rule 6: a 🛡 task ships abuse cases in `tests/security/`, not just
 * happy paths).
 *
 * The container's *shape* is asserted in `tests/deploy/docker.test.ts`. This suite attacks the
 * decision behind it instead: the deployment deliberately sets `BOKY_HOST=0.0.0.0` and
 * acknowledges `BOKY_TLS_TERMINATED_UPSTREAM=1`, which is the one thing that turns off the Hub's
 * own bind interlock. These tests hold the guards that remain, using the real config module
 * rather than the deploy files' text — so they fail if the guards weaken, not merely if the
 * files are reworded.
 *
 * The attacker here is mostly the operator: a self-hosted Hub is one bad edit away from being
 * public, and the failure mode is silent.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ConfigError,
  effectiveAllowedOrigins,
  loadConfig,
  validateConfig,
} from "@bokybot/hub";

const root = join(import.meta.dir, "..", "..");
const deployDir = join(root, "deploy");

/** An environment that gets as far as the bind check. */
const base = { BOKY_TOKEN: "a-test-token-0123456789abcdef" } as const;

describe("the bind interlock the deployment switches off", () => {
  test("a non-loopback bind is refused unless it is acknowledged, and the acknowledgement is not implied", () => {
    // This is what makes `BOKY_HOST: 0.0.0.0` in the compose file a *decision* rather than an
    // accident: the Hub refuses to load such a configuration at all.
    expect(() => loadConfig({ ...base, BOKY_HOST: "0.0.0.0" })).toThrow(
      ConfigError,
    );
    const acknowledged = loadConfig({
      ...base,
      BOKY_HOST: "0.0.0.0",
      BOKY_TLS_TERMINATED_UPSTREAM: "1",
    });
    expect(acknowledged.tlsTerminatedUpstream).toBe(true);
    expect(() => validateConfig(acknowledged)).not.toThrow();
  });

  test("off loopback, the browser origin set is empty unless it is named explicitly", () => {
    // The second lock: even with the port published, an unnamed origin cannot open a WebSocket.
    const exposed = validateConfig(
      loadConfig({
        ...base,
        BOKY_HOST: "0.0.0.0",
        BOKY_TLS_TERMINATED_UPSTREAM: "1",
      }),
    );
    expect(exposed.allowedOrigins).toBeUndefined();
    expect(effectiveAllowedOrigins(exposed, 8080).size).toBe(0);
  });

  test("a wildcard origin cannot open the Hub to another site", () => {
    // `*` and `null` are refused outright: an operator "fixing" a blocked WebSocket with `*`
    // gets a refused start, not an open door.
    for (const origins of ["*", "null"]) {
      expect({ origins, throws: throwsOn(origins) }).toEqual({
        origins,
        throws: true,
      });
    }
    // A wildcard *hostname* is different: `new URL("https://*")` parses happily, so the parser
    // accepts it as a literal. That is harmless, because the allowlist is an exact string match
    // (http.ts: `origins.has(origin)`), so such an entry never matches a real browser origin.
    // Assert the property that matters rather than the parsing. (The config's error message
    // claims wildcards are not allowed; that holds for `*`, not for `https://*`.)
    const wildcard = loadConfig({
      ...base,
      BOKY_ALLOWED_ORIGINS: "https://*",
    });
    const allowed = effectiveAllowedOrigins(wildcard, 8080);
    expect([...allowed]).toEqual(["https://*"]);
    for (const realOrigin of [
      "https://evil.example",
      "http://localhost:8080",
      "https://hub.example.com",
    ]) {
      expect({ realOrigin, allowed: allowed.has(realOrigin) }).toEqual({
        realOrigin,
        allowed: false,
      });
    }
    // And a real origin still works, so the guard is not simply refusing everything.
    expect(throwsOn("https://hub.example.com")).toBe(false);
  });

  test("a loopback bind still gets loopback origins without being asked", () => {
    const local = loadConfig({ ...base });
    const origins = [...effectiveAllowedOrigins(local, 8080)];
    expect(origins.length).toBeGreaterThan(0);
    for (const origin of origins) {
      expect(origin).toMatch(
        /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):8080$/,
      );
    }
  });
});

function throwsOn(origins: string): boolean {
  try {
    loadConfig({ ...base, BOKY_ALLOWED_ORIGINS: origins });
    return false;
  } catch (err) {
    if (err instanceof ConfigError) return true;
    throw err;
  }
}

describe("the deployment files carry no credential", () => {
  test("nothing in deploy/ looks like a token", () => {
    // The Hub generates its own token at first start. A hard-coded one here would be shipped to
    // every deployment, and would be in this repository forever.
    // Every file, in sub-directories too (D-10's caddy/ and tailscale/).
    const files = readdirSync(deployDir, {
      recursive: true,
      withFileTypes: true,
    })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name));
    for (const file of files) {
      const name = file.slice(deployDir.length + 1);
      const text = readFileSync(file, "utf8");
      for (const line of text.split("\n")) {
        const assignment =
          /^\s*([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY))\s*[:=]\s*(.*)$/.exec(
            line,
          );
        if (!assignment) continue;
        const value = (assignment[2] ?? "").trim().replace(/^["']|["']$/g, "");
        // A value must be a reference to the environment, not a literal.
        if (value === "" || value.startsWith("${") || value.startsWith("#"))
          continue;
        throw new Error(
          `${name} looks like it carries a literal credential: ${line.trim()}`,
        );
      }
    }
    expect(true).toBe(true);
  });

  test("the compose file takes its token from the environment", () => {
    const compose = readFileSync(join(deployDir, "docker-compose.yml"), "utf8");
    expect(compose).toMatch(/BOKY_TOKEN:\s*\$\{BOKY_TOKEN/);
  });
});
