import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const RELEASE_YML_PATH = join(ROOT, ".github", "workflows", "release.yml");
const RELEASE_YML = readFileSync(RELEASE_YML_PATH, "utf8");

interface WorkflowStep {
  name?: string;
  uses?: string;
  env?: Record<string, string>;
  run?: string;
}

interface DesktopMatrixEntry {
  label: string;
  os: string;
  rust_target: string;
  bun_target: string;
  ext: string;
  bundles: string;
}

interface ParsedWorkflow {
  jobs: Record<
    string,
    {
      strategy?: { matrix?: { include?: DesktopMatrixEntry[] } };
      steps?: WorkflowStep[];
    }
  >;
}

const workflow = Bun.YAML.parse(RELEASE_YML) as ParsedWorkflow;

describe("desktop release workflow contract", () => {
  test("parses cleanly as YAML and defines the desktop job", () => {
    expect(workflow.jobs.desktop).toBeDefined();
    expect(Array.isArray(workflow.jobs.desktop?.steps)).toBe(true);
  });

  test("desktop matrix covers Linux (.deb, .AppImage), Windows (.exe, .msi), and macOS ARM64 + Intel (.dmg)", () => {
    const matrix = workflow.jobs.desktop?.strategy?.matrix?.include ?? [];
    const byLabel = new Map(matrix.map((entry) => [entry.label, entry]));

    expect(byLabel.get("linux-x64")).toMatchObject({
      os: "ubuntu-22.04",
      rust_target: "x86_64-unknown-linux-gnu",
      bundles: "deb,appimage",
      ext: "",
    });
    expect(byLabel.get("windows-x64")).toMatchObject({
      os: "windows-latest",
      rust_target: "x86_64-pc-windows-msvc",
      bundles: "nsis,msi",
      ext: ".exe",
    });
    expect(byLabel.get("macos-arm64")).toMatchObject({
      os: "macos-latest",
      rust_target: "aarch64-apple-darwin",
      bundles: "dmg",
      ext: "",
    });
    expect(byLabel.get("macos-x64")).toMatchObject({
      os: "macos-latest",
      rust_target: "x86_64-apple-darwin",
      bundles: "dmg",
      ext: "",
    });
    expect(matrix.length).toBe(4);
  });

  test("builds bokybot-runtime via apps/desktop sidecar and verifies staged Hub resources before tauri build", () => {
    const steps = workflow.jobs.desktop?.steps ?? [];
    const sidecarIdx = steps.findIndex((s) =>
      s.run?.includes("bun run --cwd apps/desktop sidecar"),
    );
    const buildIdx = steps.findIndex((s) =>
      s.run?.includes("@tauri-apps/cli@2 build"),
    );

    expect(sidecarIdx).toBeGreaterThanOrEqual(0);
    expect(buildIdx).toBeGreaterThan(sidecarIdx);

    const sidecarStep = steps[sidecarIdx];
    expect(sidecarStep).toBeDefined();
    if (!sidecarStep) {
      throw new Error("expected sidecar step in desktop job");
    }
    const expr = (name: string) => ["$", "{{ ", name, " }}"].join("");
    expect(sidecarStep.env?.BOKY_VERSION).toBe(expr("github.ref_name"));
    expect(sidecarStep.env?.BOKY_COMMIT).toBe(expr("github.sha"));
    expect(sidecarStep.run).toContain(
      `--target "${expr("matrix.rust_target")}"`,
    );
    expect(sidecarStep.run).toContain(
      `--bun-target "${expr("matrix.bun_target")}"`,
    );
    expect(sidecarStep.run).toContain(
      `bokybot-runtime-${expr("matrix.rust_target")}${expr("matrix.ext")}`,
    );
    expect(sidecarStep.run).toContain(
      "apps/desktop/src-tauri/resources/hub/ui/index.html",
    );
    expect(sidecarStep.run).toContain(
      "apps/desktop/src-tauri/resources/hub/skills",
    );
    expect(sidecarStep.run).toContain(
      "apps/desktop/src-tauri/resources/hub/registry/index.json",
    );

    // The legacy standalone bokybot-node inline compile step must not remain in the desktop job.
    expect(
      steps.some((s) =>
        s.run?.includes(`binaries/bokybot-node-${expr("matrix.rust_target")}`),
      ),
    ).toBe(false);
  });

  test("supports 4-part vx.y.z.a tags for GHCR major.minor tags and Tauri release config", () => {
    const imageSteps = workflow.jobs.image?.steps ?? [];
    const imageBuildStep = imageSteps.find((s) =>
      s.run?.includes("docker buildx build"),
    );
    expect(imageBuildStep?.run).toContain(
      'if [[ "$plain" =~ ^([0-9]+\\.[0-9]+)\\.[0-9]+(\\.[0-9]+)?$ ]]; then',
    );
    const bashRematch = ["$", "{BASH_REMATCH[1]}"].join("");
    expect(imageBuildStep?.run).toContain(
      `tags+=(--tag "$image:${bashRematch}")`,
    );

    const desktopSteps = workflow.jobs.desktop?.steps ?? [];
    const tauriStep = desktopSteps.find((s) =>
      s.run?.includes("@tauri-apps/cli@2 build"),
    );
    expect(tauriStep?.run).toContain("bun scripts/release.ts tauri-config");
    expect(tauriStep?.run).toContain(
      "--out apps/desktop/src-tauri/tauri.release.conf.json",
    );
  });

  test("keeps every GitHub Action pinned to a 40-hex commit SHA (SEC-02)", () => {
    const usesMatches = [...RELEASE_YML.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)];
    expect(usesMatches.length).toBeGreaterThanOrEqual(10);
    for (const match of usesMatches) {
      expect(match[1]).toMatch(/^[^@]+@[0-9a-f]{40}$/);
    }
  });
});
