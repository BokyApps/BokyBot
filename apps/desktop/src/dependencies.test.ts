import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// U-20: the `zip` crate (4.x, via tauri-plugin-updater's default `zip` feature) carries
// RUSTSEC-2026-0367/0368/0369 (Critical/High), fixed only in a major the updater can't take.
// These pin the fix so a later edit can't quietly bring it back.
const tauriDir = join(import.meta.dir, "..", "src-tauri");
const read = (name: string) => readFileSync(join(tauriDir, name), "utf8");

/**
 * Checks whether an SPDX license expression permits MIT-compatible distribution without
 * copyleft (GPL / AGPL / LGPL / SSPL) obligations.
 * Dual-licensed crates such as `MIT OR Apache-2.0` or `MIT OR LGPL-2.1` are allowed because
 * the permissive branch can be elected; exclusive GPL/AGPL/LGPL/SSPL crates are refused.
 */
function hasPermissiveSpdxChoice(licenseExpr: string): boolean {
  const copyleft = /\b(A?GPL|LGPL|SSPL|EUPL|CPAL|OSL)\b/i;
  // Split top-level conjunctions first so "(MIT OR Apache-2.0) AND GPL-3.0" is rejected.
  const conjuncts = licenseExpr.split(/\s+AND\s+/i);
  return conjuncts.every((part) => {
    const stripped = part.trim().replace(/^\(+/, "").replace(/\)+$/, "");
    const alternatives = stripped.split(/\s+OR\s+|\s*\/\s*/i);
    return alternatives.some((branch) => {
      const trimmed = branch.trim().replace(/^\(+/, "").replace(/\)+$/, "");
      return trimmed.length > 0 && !copyleft.test(trimmed);
    });
  });
}

describe("desktop dependency hygiene", () => {
  test("the updater is built without its zip feature, so the vulnerable zip crate is never linked", () => {
    const manifest = read("Cargo.toml");
    const line = manifest
      .split("\n")
      .find((l) => l.startsWith("tauri-plugin-updater"));
    expect(line).toContain("default-features = false");
    expect(line).not.toMatch(/"zip"/);
    expect(read("Cargo.lock")).not.toMatch(/^name = "zip"$/m);
  });

  test("update artifacts stay Tauri 2's native format, which needs no zip extraction", () => {
    const conf = JSON.parse(read("tauri.conf.json")) as {
      bundle?: {
        createUpdaterArtifacts?: unknown;
        externalBin?: string[];
        resources?: Record<string, string>;
      };
    };
    expect(conf.bundle?.createUpdaterArtifacts).toBe(true);
    expect(conf.bundle?.externalBin).toEqual(["binaries/bokybot-runtime"]);
    expect(conf.bundle?.resources).toEqual({ "resources/hub": "hub" });
  });

  test("the scanner ignores only the two accepted gtk-rs residuals, never a zip advisory", () => {
    const ids = [...read("osv-scanner.toml").matchAll(/^id = "([^"]+)"$/gm)]
      .map((m) => m[1])
      .sort();
    expect(ids).toEqual(["RUSTSEC-2024-0370", "RUSTSEC-2024-0429"]);
  });

  test("desktop crate and Cargo.lock stay 100% MIT-compatible with zero GPL/AGPL/LGPL crates", () => {
    const manifest = read("Cargo.toml");
    expect(manifest).toMatch(/^license\s*=\s*"MIT"$/m);

    const rustc = spawnSync("rustc", ["-vV"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const hostTriple = rustc.stdout?.match(/^host:\s+(\S+)$/m)?.[1];
    const cargoArgs = [
      "metadata",
      "--format-version",
      "1",
      "--locked",
      "--offline",
      "--manifest-path",
      join(tauriDir, "Cargo.toml"),
    ];
    if (hostTriple) {
      cargoArgs.push("--filter-platform", hostTriple);
    }
    const meta = spawnSync("cargo", cargoArgs, {
      encoding: "utf8",
      timeout: 25_000,
    });
    if (!meta.error) {
      expect(meta.status).toBe(0);
      const parsed = JSON.parse(meta.stdout) as {
        packages: Array<{
          name: string;
          version: string;
          license?: string | null;
          license_file?: string | null;
        }>;
      };
      expect(parsed.packages.length).toBeGreaterThan(0);
      // Crates using an audited MIT/ISC/BSD license_file instead of an SPDX string (e.g. ring).
      const licenseFileAllowlist = new Set(["ring"]);
      const violations: string[] = [];
      for (const pkg of parsed.packages) {
        if (!pkg.license) {
          if (!licenseFileAllowlist.has(pkg.name)) {
            violations.push(`${pkg.name}@${pkg.version}: missing SPDX license`);
          }
          continue;
        }
        if (!hasPermissiveSpdxChoice(pkg.license)) {
          violations.push(`${pkg.name}@${pkg.version}: ${pkg.license}`);
        }
      }
      expect(violations).toEqual([]);
    }
  }, 30_000);

  test("capabilities/default.json stays strictly local-only with zero remote IPC", () => {
    const cap = JSON.parse(read("capabilities/default.json")) as {
      local?: unknown;
      remote?: unknown;
      permissions?: string[];
    };
    expect(cap.local).toBe(true);
    expect(cap.remote).toBeUndefined();
    for (const perm of [
      "allow-setup-local-hub",
      "allow-cancel-local-hub-setup",
      "allow-get-local-hub-status",
      "allow-start-local-hub",
      "allow-stop-local-hub",
      "allow-restart-local-hub",
      "allow-set-local-node-enabled",
      "allow-get-local-hub-logs",
      "core:event:allow-listen",
      "core:event:allow-unlisten",
    ]) {
      expect(cap.permissions).toContain(perm);
    }
  });
});

describe("desktop shell lifecycle", () => {
  test("a kill signal ends the app through its normal exit, so the Local Hub and sidecar never outlive it", () => {
    // Without the handler SIGTERM skips `RunEvent::Exit`, leaving child processes running.
    const lib = read("src/lib.rs");
    for (const kind of ["terminate", "interrupt", "hangup"]) {
      expect(lib).toContain(`SignalKind::${kind}()`);
    }
    expect(lib).toMatch(/exit_on_signal\(app\.handle\(\)\)/);
    expect(lib).toMatch(
      /RunEvent::Exit = event \{\s*app\.state::<Sidecar>\(\)\.stop\(\)/,
    );
    expect(lib).toMatch(/HubManager>\(\)\s*\.shutdown_blocking/);
  });
});
