/**
 * U-20 abuse case: the desktop window's Content-Security-Policy must not let a script on a
 * page reach arbitrary hosts (review #137 item 1). The earlier draft served a copy of the UI
 * from the app bundle with `connect-src … wss: https:`, so any XSS in rendered content became
 * an SSRF primitive. The window now loads the Hub's own page (the Hub delivers its own CSP),
 * and the only local page is the first-run address form, whose only network is Tauri's IPC.
 *
 * This fails if a bare `wss:`/`https:`/`http:`/`ws:` source comes back into `connect-src`, or
 * if `default-src`/`script-src` is widened — the same regression the two prior reviews blocked
 * on. It reads the shipped config, so it guards the artifact, not a copy of it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");

interface DesktopConfig {
  app?: { security?: { csp?: string } };
}

const config = JSON.parse(
  readFileSync(join(ROOT, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"),
) as DesktopConfig;

/** The sources of one CSP directive, or `[]` when the directive is absent. */
function sources(csp: string, name: string): string[] {
  const found = csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part === name || part.startsWith(`${name} `));
  return found ? found.split(/\s+/).slice(1) : [];
}

describe("the desktop window's CSP", () => {
  const csp = config.app?.security?.csp ?? "";

  test("connect-src reaches only Tauri's IPC, never an arbitrary host", () => {
    const connect = sources(csp, "connect-src");
    // A missing `connect-src` falls back to `default-src`, so require it explicitly.
    expect(connect.length).toBeGreaterThan(0);
    // A bare scheme source (`wss:`, `https:`) allows *every* host of that scheme. The local
    // page needs only Tauri's IPC; anything else is a regression.
    for (const source of connect) {
      expect(["'self'", "ipc:", "http://ipc.localhost"]).toContain(source);
    }
  });

  test("default-src and script-src do not widen the policy or allow inline script", () => {
    expect(sources(csp, "default-src")).toEqual(["'self'"]);
    expect(sources(csp, "script-src")).toEqual(["'self'"]);
  });
});
