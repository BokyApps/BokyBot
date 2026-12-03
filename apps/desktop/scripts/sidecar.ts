/**
 * `bun run --cwd apps/desktop sidecar` — builds the node binary the app bundles as its
 * sidecar and puts it where Tauri looks for it (U-20).
 *
 * Tauri will not build the app without it: `bundle > externalBin` names a file that must
 * already exist under `src-tauri/binaries/`, with the target triple in its name, and the
 * release pipeline (D-12) drops the signed one there for a release. This is the same build
 * on this machine, for development: `bun build --compile` of the node CLI (S-03), with the
 * `--root` the grep worker needs.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** The repo root: this script sits in `apps/desktop/scripts`. */
const REPO = join(import.meta.dir, "..", "..", "..");
/** Where Tauri looks for the sidecar (`bundle > externalBin`). */
const BINARIES = join(REPO, "apps", "desktop", "src-tauri", "binaries");

/**
 * The file name Tauri expects for the sidecar on a target: the name from
 * `bundle > externalBin`, the target triple, and `.exe` on Windows — the same rule as
 * `tauri_utils::resources::external_binaries`, so a name that differs here fails the build
 * with "resource path doesn't exist" rather than silently shipping no sidecar.
 */
export function sidecarFileName(triple: string, platform: string): string {
  return `bokybot-node-${triple}${platform === "win32" ? ".exe" : ""}`;
}

/**
 * The Rust target triple of this machine, as `rustc -vV` names it. The Rust toolchain is
 * needed to build the app anyway, so asking it keeps the name in step with the build.
 */
export function targetTriple(): string {
  const rustc = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  const host = rustc.stdout?.match(/^host: (.+)$/m)?.[1]?.trim();
  if (!host) {
    throw new Error(
      "rustc is needed to name the sidecar binary (rustc -vV gives the target triple)",
    );
  }
  return host;
}

/** Builds the node and leaves it where Tauri expects it. */
export function buildSidecar(): string {
  const out = join(BINARIES, sidecarFileName(targetTriple(), process.platform));
  mkdirSync(BINARIES, { recursive: true });
  const build = spawnSync(
    process.execPath,
    [
      "build",
      "--compile",
      "--root",
      "packages/node/src/files",
      "--outfile",
      out,
      "packages/node/src/cli.ts",
      "packages/node/src/files/grep-worker.ts",
    ],
    { cwd: REPO, stdio: "inherit" },
  );
  if (build.status !== 0) throw new Error("the node binary didn't build");
  if (!existsSync(out)) {
    throw new Error("the node binary isn't where Tauri looks for the sidecar");
  }
  return out;
}

if (import.meta.main) {
  console.log(`sidecar: ${buildSidecar()}`);
}
