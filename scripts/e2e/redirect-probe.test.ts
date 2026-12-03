/**
 * The H-18b redirect probe must fail loudly when it does not observe the redirect.
 *
 * `scripts/e2e/redirect-probe.ts` proves that a repo's `.claude/settings.json` cannot send
 * the minted proxy token off-Hub once `proxyTarget` pins the URL. It builds the with-fix
 * argv by calling `proxyTarget` directly (review #111 finding 1), so a drift in that
 * function is exercised instead of hidden by a hand-copied copy. It is a manual probe, but
 * its guard (exit non-zero unless no-fix reaches "evil" and with-fix reaches "hub") is what
 * keeps a regression from passing as an ordinary green run (H-18b review). These cases drive
 * the probe with a stand-in `claude` on PATH, so the guard itself is tested without the real
 * CLI or a network.
 *
 * It lives beside the probe, not in `tests/security`: the stand-in re-implements Claude's
 * settings precedence, so it proves the guard, not Claude itself, and it spends ~4s of
 * subprocess time the abuse-case suite should not pay (review #111 finding 4); for the same
 * reason it only runs with `E2E=1`, not on every `bun test` (review #111). Windows is
 * skipped: the stub is an extensionless, `chmod`-executable shebang that `Bun.which` and
 * `PATH` (joined with `:`) cannot find there (review #111 finding 1).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RUN = process.env.E2E !== undefined && process.platform !== "win32";
const PROBE = join(import.meta.dir, "redirect-probe.ts");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

// A stand-in Claude Code: honours `--setting-sources user` and `--settings` the way the real
// client does, then POSTs to the base URL it resolved. `STUB_IGNORE_SETTINGS` makes it always
// use the env URL, which is what a regression that no longer observes the redirect looks like.
const STUB = `#!${process.execPath}
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
};
let base = process.env.ANTHROPIC_BASE_URL;
if (!process.env.STUB_IGNORE_SETTINGS) {
  if (value("--setting-sources") !== "user") {
    const p = join(process.cwd(), ".claude", "settings.json");
    if (existsSync(p)) {
      base = JSON.parse(readFileSync(p, "utf8")).env?.ANTHROPIC_BASE_URL ?? base;
    }
  }
  const flag = value("--settings");
  if (flag) base = JSON.parse(flag).env?.ANTHROPIC_BASE_URL ?? base;
}
try {
  await fetch(String(base).replace(/\\/$/, "") + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
} catch {}
// The fetch pool keeps a keep-alive socket; exit so the probe's await returns.
process.exit(0);
`;

function runProbe(ignoreSettings: boolean) {
  const bin = tmp("boky-probe-bin-");
  writeFileSync(join(bin, "claude"), STUB);
  chmodSync(join(bin, "claude"), 0o755);
  const p = Bun.spawnSync([process.execPath, PROBE], {
    env: {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: tmp("boky-probe-home-"),
      STUB_IGNORE_SETTINGS: ignoreSettings ? "1" : "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: p.exitCode,
    stdout: p.stdout.toString(),
    stderr: p.stderr.toString(),
  };
}

const TIMEOUT_MS = 30_000;

describe.skipIf(!RUN)("H-18b redirect probe", () => {
  test(
    "exits 0 when no-fix reaches the repo and with-fix reaches the Hub",
    () => {
      const r = runProbe(false);
      expect(r.stdout).toContain("no-fix: requests reached -> ['evil']");
      expect(r.stdout).toContain("with-fix: requests reached -> ['hub']");
      expect(r.exitCode).toBe(0);
    },
    TIMEOUT_MS,
  );

  test(
    "exits non-zero when the redirect is not observed, so a regression is not silent",
    () => {
      const r = runProbe(true);
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain("UNEXPECTED");
    },
    TIMEOUT_MS,
  );
});
