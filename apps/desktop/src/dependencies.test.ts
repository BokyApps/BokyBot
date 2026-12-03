import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// U-20: the `zip` crate (4.x, via tauri-plugin-updater's default `zip` feature) carries
// RUSTSEC-2026-0367/0368/0369 (Critical/High), fixed only in a major the updater can't take.
// These pin the fix so a later edit can't quietly bring it back.
const tauriDir = join(import.meta.dir, "..", "src-tauri");
const read = (name: string) => readFileSync(join(tauriDir, name), "utf8");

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
      bundle?: { createUpdaterArtifacts?: unknown };
    };
    expect(conf.bundle?.createUpdaterArtifacts).toBe(true);
  });

  test("the scanner ignores only the two accepted gtk-rs residuals, never a zip advisory", () => {
    const ids = [...read("osv-scanner.toml").matchAll(/^id = "([^"]+)"$/gm)]
      .map((m) => m[1])
      .sort();
    expect(ids).toEqual(["RUSTSEC-2024-0370", "RUSTSEC-2024-0429"]);
  });
});

describe("desktop shell lifecycle", () => {
  test("a kill signal ends the app through its normal exit, so the sidecar never outlives it", () => {
    // Without the handler SIGTERM skips `RunEvent::Exit`, the node keeps running, and the
    // next launch starts a second node with the same key (found by U-20's Linux run).
    const lib = read("src/lib.rs");
    for (const kind of ["terminate", "interrupt", "hangup"]) {
      expect(lib).toContain(`SignalKind::${kind}()`);
    }
    expect(lib).toMatch(/exit_on_signal\(app\.handle\(\)\)/);
    expect(lib).toMatch(
      /RunEvent::Exit = event \{\s*app\.state::<Sidecar>\(\)\.stop\(\)/,
    );
  });
});
