/**
 * D-13: build-reproducible.sh must prove two independent builds, not one build
 * reported twice. The script runs in a temporary tree whose `bun`, `npx` and
 * `gradlew` are shell stubs, so no real Gradle, Bun or network is involved. The
 * stubs are the only inputs that decide the outcome, so a test can fail.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";

const REPO = join(import.meta.dir, "..", "..");
const SCRIPT_REL = "deploy/fdroid/build-reproducible.sh";
const RECIPE_REL = "deploy/fdroid/dev.bokybot.app.yml";
const APP_SUBDIR = "apps/mobile/android";
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

// Each stub appends one line per call to STUB_LOG, so a test can count how
// often every build step really ran.
const BUN_STUB = `#!/bin/sh
echo "bun $* in $(pwd)" >> "$STUB_LOG"
if [ "$*" = 'run --filter @bokybot/mobile build' ]; then
  mkdir -p apps/mobile/dist
  echo '<html>mobile</html>' > apps/mobile/dist/index.html
fi
`;
const NPX_STUB = `#!/bin/sh
echo "npx $*" >> "$STUB_LOG"
# Capacitor refuses a fresh checkout without its own webDir, even if UI was built.
test -f dist/index.html || { echo 'missing mobile web assets' >&2; exit 1; }
`;
// "same" writes identical bytes every run. "drift" writes different bytes each
// run. "reuse" writes only on its first run and then does nothing, as an
// UP-TO-DATE Gradle task does.
const GRADLE_STUB = `#!/bin/sh
echo "gradle $*" >> "$STUB_LOG"
n=$(cat "$STUB_COUNT" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "$STUB_COUNT"
if [ "$STUB_MODE" = reuse ] && [ "$n" -gt 1 ]; then exit 0; fi
out="app/build/outputs/apk/foss/release"
mkdir -p "$out"
if [ "$STUB_MODE" = drift ]; then
  printf 'apk-%s' "$n" > "$out/app-foss-release-unsigned.apk"
else
  printf 'apk-bytes' > "$out/app-foss-release-unsigned.apk"
fi
`;

type Mode = "same" | "reuse" | "drift";

function stub(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function runScript(mode: Mode) {
  const base = mkdtempSync(join(tmpdir(), "fdroid-repro-"));
  temps.push(base);
  const root = join(base, "repo");
  const bin = join(base, "bin");
  const log = join(base, "stub.log");
  mkdirSync(join(root, "deploy/fdroid"), { recursive: true });
  mkdirSync(join(root, APP_SUBDIR), { recursive: true });
  mkdirSync(bin);
  cpSync(join(REPO, SCRIPT_REL), join(root, SCRIPT_REL));
  stub(join(bin, "bun"), BUN_STUB);
  stub(join(bin, "npx"), NPX_STUB);
  stub(join(root, APP_SUBDIR, "gradlew"), GRADLE_STUB);

  const proc = Bun.spawnSync(["/bin/sh", join(root, SCRIPT_REL)], {
    cwd: root,
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      STUB_LOG: log,
      STUB_COUNT: join(base, "gradle.count"),
      STUB_MODE: mode,
    },
    timeout: 30_000,
  });
  const lines = existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n")
    : [];
  return {
    root,
    code: proc.exitCode,
    output: `${proc.stdout.toString()}${proc.stderr.toString()}`,
    lines,
    count: (needle: string) => lines.filter((l) => l.includes(needle)).length,
  };
}

describe("build-reproducible.sh runs two independent builds", () => {
  test("two identical builds are reported identical, and both steps really run twice", () => {
    const run = runScript("same");
    expect(run.output).toContain("identical");
    expect(run.code).toBe(0);
    expect(run.count("gradle --offline")).toBe(2);
    expect(run.count("clean assembleFossRelease")).toBe(2);
    expect(run.count("bun install --frozen-lockfile")).toBe(2);
    expect(run.count("bun run --filter @bokybot/mobile build")).toBe(2);
    expect(run.count("npx cap sync android")).toBe(2);
  });

  test("the dependency steps run from the repository root, where bun.lock is", () => {
    const run = runScript("same");
    const install = run.lines.filter((l) =>
      l.startsWith("bun install --frozen-lockfile"),
    );
    expect(install.length).toBe(2);
    for (const line of install)
      expect(line.endsWith(` in ${run.root}`)).toBe(true);
  });

  test("a second build that reuses the first APK fails instead of reporting a match", () => {
    const run = runScript("reuse");
    expect(run.code).not.toBe(0);
    expect(run.output).toContain("refusing to reuse");
    expect(run.output).not.toContain("identical");
    // The second build really was attempted; it is the missing output that stops
    // the script, not a skipped step.
    expect(run.count("gradle --offline")).toBe(2);
  });

  test("two builds whose bytes differ fail the comparison", () => {
    const run = runScript("drift");
    expect(run.code).not.toBe(0);
    expect(run.output).toContain("differ");
    expect(run.output).not.toContain("identical");
  });
});

describe("the recipe's prebuild steps land in the repository root", () => {
  test("the cd steps from the app's subdir reach the root, then apps/mobile", () => {
    const recipe = readFileSync(join(REPO, RECIPE_REL), "utf8");
    const block = recipe.match(/prebuild:\n((?:\s+- .+\n)+)/)?.[1] ?? "";
    const commands = block
      .split("\n")
      .map((l) => l.replace(/^\s*-\s*/, "").trim())
      .filter((l) => l.length > 0);
    expect(commands.length).toBeGreaterThan(0);

    // The recipe starts in `subdir`, so the first `cd` is relative to it.
    const cds = commands
      .filter((c) => c.startsWith("cd "))
      .map((c) => c.slice(3));
    let cwd = APP_SUBDIR;
    cwd = posix.normalize(posix.join(cwd, cds[0] ?? "."));
    // `bun install` runs here, so this must be the root that owns bun.lock.
    expect(resolve(REPO, cwd)).toBe(REPO);
    expect(existsSync(join(REPO, cwd, "bun.lock"))).toBe(true);
    expect(existsSync(join(REPO, cwd, "packages/ui/package.json"))).toBe(true);

    cwd = posix.normalize(posix.join(cwd, cds[1] ?? "."));
    expect(cwd).toBe("apps/mobile");
    expect(existsSync(join(REPO, cwd))).toBe(true);
  });
});
