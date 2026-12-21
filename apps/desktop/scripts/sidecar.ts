/**
 * `bun run --cwd apps/desktop sidecar` — compiles the unified multi-mode `bokybot-runtime`
 * sidecar binary and stages read-only Hub assets into `apps/desktop/src-tauri/resources/hub/`.
 *
 * Accepts optional CLI flags:
 *   --target <rust_triple>      Rust target triple for externalBin naming (default: host rustc)
 *   --bun-target <bun_target>   Optional Bun cross-compile target (e.g. bun-darwin-x64)
 *   --skip-ui-build             Skip building `@bokybot/ui` (reuse existing `packages/ui/dist`)
 *   --skip-smoke                Skip running host binary smoke probes
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

/** The repo root: this script sits in `apps/desktop/scripts`. */
export const REPO = join(import.meta.dir, "..", "..", "..");
/** Where Tauri looks for the sidecar (`bundle > externalBin`). */
export const BINARIES = join(REPO, "apps", "desktop", "src-tauri", "binaries");
/** Where Tauri stages bundled read-only Hub static assets (`bundle > resources`). */
export const RESOURCES_HUB = join(
  REPO,
  "apps",
  "desktop",
  "src-tauri",
  "resources",
  "hub",
);

export const EXTERNAL_PACKAGES = [
  "playwright",
  "playwright-core",
  "better-sqlite3",
  "sharp",
  "jimp",
  "audio-decode",
  "link-preview-js",
] as const;

export interface SidecarBuildOptions {
  target?: string;
  bunTarget?: string;
  skipUiBuild?: boolean;
  skipSmoke?: boolean;
}

export function parseSidecarArgs(argv: readonly string[]): SidecarBuildOptions {
  const opts: SidecarBuildOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--target requires a Rust target triple");
      }
      opts.target = value;
      i += 1;
    } else if (arg?.startsWith("--target=")) {
      const value = arg.slice("--target=".length);
      if (!value) throw new Error("--target requires a Rust target triple");
      opts.target = value;
    } else if (arg === "--bun-target") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--bun-target requires a Bun target name");
      }
      opts.bunTarget = value;
      i += 1;
    } else if (arg?.startsWith("--bun-target=")) {
      const value = arg.slice("--bun-target=".length);
      if (!value) throw new Error("--bun-target requires a Bun target name");
      opts.bunTarget = value;
    } else if (arg === "--skip-ui-build") {
      opts.skipUiBuild = true;
    } else if (arg === "--skip-smoke") {
      opts.skipSmoke = true;
    } else if (arg) {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

/**
 * The file name Tauri expects for the sidecar on a target: the name from
 * `bundle > externalBin` (`bokybot-runtime`), the target triple, and `.exe` on Windows.
 */
export function sidecarFileName(triple: string, platform?: string): string {
  const isWindows = platform === "win32" || triple.includes("windows");
  return `bokybot-runtime-${triple}${isWindows ? ".exe" : ""}`;
}

/**
 * The Rust target triple of this machine, as `rustc -vV` names it.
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

function tryHostTriple(): string | undefined {
  try {
    return targetTriple();
  } catch {
    return undefined;
  }
}

export function resolveBaileysCoreDir(repoRoot: string = REPO): string {
  const baileysPkg = Bun.resolveSync(
    "baileys/package.json",
    join(repoRoot, "packages", "hub"),
  );
  const corePkg = Bun.resolveSync(
    "baileys-core/package.json",
    dirname(baileysPkg),
  );
  return dirname(corePkg);
}

/**
 * Builds the `bun build --compile` argument vector for `bokybot-runtime`.
 */
export function compileArgs(params: {
  outFile: string;
  bunTarget?: string;
  wasmFiles?: readonly string[];
}): string[] {
  const args = [
    "build",
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--root",
    "packages/node/src/files",
  ];
  if (params.bunTarget) {
    args.push("--target", params.bunTarget);
  }
  for (const pkg of EXTERNAL_PACKAGES) {
    args.push("--external", pkg);
  }
  const nodeVer = JSON.stringify(process.env.BOKY_VERSION ?? "dev");
  const nodeCommit = JSON.stringify(process.env.BOKY_COMMIT ?? "");
  args.push(
    "--define",
    `__BOKY_NODE_VERSION__=${nodeVer}`,
    "--define",
    `__BOKY_NODE_COMMIT__=${nodeCommit}`,
    "--outfile",
    params.outFile,
    "packages/hub/src/runtime-cli.ts",
    "packages/node/src/files/grep-worker.ts",
    ...(params.wasmFiles ?? []),
  );
  return args;
}

/**
 * Stages every read-only static asset `packages/hub` reads from disk into `resourcesDir`.
 */
export function stageHubResources(
  repoRoot: string = REPO,
  resourcesDir: string = RESOURCES_HUB,
): void {
  const uiDist = join(repoRoot, "packages", "ui", "dist");
  if (!existsSync(join(uiDist, "index.html"))) {
    throw new Error(
      `UI build output missing at ${uiDist}; run \`bun run --filter @bokybot/ui build\` first`,
    );
  }

  rmSync(resourcesDir, { recursive: true, force: true });
  mkdirSync(resourcesDir, { recursive: true });

  // 1. Built @bokybot/ui SPA
  cpSync(uiDist, join(resourcesDir, "ui"), { recursive: true });

  // 2. Bundled starter skills
  cpSync(
    join(repoRoot, "packages", "hub", "skills"),
    join(resourcesDir, "skills"),
    { recursive: true },
  );

  // 3. Read-only platform wiki pages
  const platformSrc = join(
    repoRoot,
    "packages",
    "hub",
    "src",
    "memory",
    "wiki",
    "platform",
  );
  const platformDst = join(resourcesDir, "platform");
  mkdirSync(platformDst, { recursive: true });
  for (const name of readdirSync(platformSrc).sort()) {
    if (name.endsWith(".md")) {
      cpSync(join(platformSrc, name), join(platformDst, name));
    }
  }

  // 4. Signed registry index
  const registryDst = join(resourcesDir, "registry");
  mkdirSync(registryDst, { recursive: true });
  cpSync(
    join(repoRoot, "packages", "hub", "registry", "index.json"),
    join(registryDst, "index.json"),
  );

  // 5. Built-in capability recipes
  const recipesSrc = join(
    repoRoot,
    "packages",
    "hub",
    "src",
    "capabilities",
    "recipes",
    "builtin",
  );
  const recipesDst = join(resourcesDir, "recipes");
  mkdirSync(recipesDst, { recursive: true });
  for (const name of readdirSync(recipesSrc).sort()) {
    if (name.endsWith(".json")) {
      cpSync(join(recipesSrc, name), join(recipesDst, name));
    }
  }

  // 6. Mnemosyne requirements lock
  cpSync(
    join(
      repoRoot,
      "packages",
      "hub",
      "src",
      "memory",
      "recall",
      "mnemosyne.requirements.txt",
    ),
    join(resourcesDir, "mnemosyne.requirements.txt"),
  );

  // 7. baileys-core third-party license notice
  const baileysCoreDir = resolveBaileysCoreDir(repoRoot);
  const wasmNoticeDst = join(resourcesDir, "wasm");
  mkdirSync(wasmNoticeDst, { recursive: true });
  cpSync(
    join(baileysCoreDir, "THIRD_PARTY_LICENSES.md"),
    join(wasmNoticeDst, "THIRD_PARTY_LICENSES.md"),
  );
}

function runSmokeProbe(binPath: string): void {
  const checks: { label: string; args: string[] }[] = [
    { label: "node --self-check", args: ["--boky-mode=node", "--self-check"] },
    {
      label: "hub --check-migrations",
      args: ["--boky-mode=hub", "--check-migrations", "--data-dir", ":memory:"],
    },
  ];
  for (const check of checks) {
    const res = spawnSync(binPath, check.args, {
      cwd: REPO,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        USERPROFILE: process.env.USERPROFILE ?? "",
        TMPDIR: process.env.TMPDIR ?? "",
        TEMP: process.env.TEMP ?? "",
        TMP: process.env.TMP ?? "",
        SystemRoot: process.env.SystemRoot ?? "",
      },
      timeout: 30_000,
    });
    if (res.status !== 0) {
      throw new Error(
        `smoke probe "${check.label}" failed (exit ${res.status}): ${res.stderr || res.stdout}`,
      );
    }
    const lastLine = res.stdout
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .at(-1);
    let parsed: { ok?: unknown } | undefined;
    try {
      parsed = lastLine
        ? (JSON.parse(lastLine) as { ok?: unknown })
        : undefined;
    } catch {
      parsed = undefined;
    }
    if (parsed?.ok !== true) {
      throw new Error(
        `smoke probe "${check.label}" did not report {"ok":true}: ${res.stdout}`,
      );
    }
  }
}

/** Builds `bokybot-runtime` and stages `resources/hub/` where Tauri expects them. */
export function buildSidecar(options: SidecarBuildOptions = {}): string {
  const hostTriple = tryHostTriple();
  const triple = options.target ?? hostTriple ?? targetTriple();
  const out = join(
    BINARIES,
    sidecarFileName(triple, options.target ? undefined : process.platform),
  );
  mkdirSync(BINARIES, { recursive: true });

  if (!options.skipUiBuild) {
    const uiBuild = spawnSync(
      process.execPath,
      ["run", "--filter", "@bokybot/ui", "build"],
      { cwd: REPO, stdio: "inherit" },
    );
    if (uiBuild.status !== 0) {
      throw new Error("@bokybot/ui build failed");
    }
  }

  const baileysCoreDir = resolveBaileysCoreDir(REPO);
  const wasmSrcDir = join(baileysCoreDir, "dist", "wasm");
  const stagedWasmDir = join(REPO, "packages", "node", "src", "files", "wasm");
  const wasmFiles = [
    "packages/node/src/files/wasm/simd.wasm",
    "packages/node/src/files/wasm/nosimd.wasm",
  ];

  rmSync(stagedWasmDir, { recursive: true, force: true });
  mkdirSync(stagedWasmDir, { recursive: true });
  try {
    cpSync(join(wasmSrcDir, "simd.wasm"), join(stagedWasmDir, "simd.wasm"));
    cpSync(join(wasmSrcDir, "nosimd.wasm"), join(stagedWasmDir, "nosimd.wasm"));

    const build = spawnSync(
      process.execPath,
      compileArgs({
        outFile: out,
        ...(options.bunTarget ? { bunTarget: options.bunTarget } : {}),
        wasmFiles,
      }),
      { cwd: REPO, stdio: "inherit" },
    );
    if (build.status !== 0) {
      throw new Error("bokybot-runtime binary failed to compile");
    }
    if (!existsSync(out)) {
      throw new Error(
        "bokybot-runtime binary isn't where Tauri looks for the sidecar",
      );
    }
  } finally {
    rmSync(stagedWasmDir, { recursive: true, force: true });
  }

  const bunTargetMatchesHost =
    !options.bunTarget ||
    (options.bunTarget.includes(
      process.platform === "win32" ? "windows" : process.platform,
    ) &&
      options.bunTarget.includes(process.arch === "arm64" ? "arm64" : "x64"));
  if (
    !options.skipSmoke &&
    hostTriple &&
    triple === hostTriple &&
    bunTargetMatchesHost
  ) {
    runSmokeProbe(out);
  }

  stageHubResources(REPO, RESOURCES_HUB);
  return out;
}

if (import.meta.main) {
  const opts = parseSidecarArgs(process.argv.slice(2));
  console.log(`sidecar: ${buildSidecar(opts)}`);
}
