import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { checkFdroidRelease } from "../../scripts/fdroid-release.ts";

/**
 * D-13's supply-chain guard (threat T9.09, "mobile build tampering"). F-Droid
 * ships an app only after rebuilding it from source and comparing the bytes, so
 * what the project trusts is exactly the metadata, the recipe and its signing
 * pin. These tests fail if those inputs stop being checked, if the signing pin
 * disappears, or if the CI job that runs the check is weakened.
 */
const REPO = join(import.meta.dir, "..", "..");
const WORKFLOW = "../../.github/workflows/fdroid.yml";

async function workflow(): Promise<string> {
  return Bun.file(new URL(WORKFLOW, import.meta.url)).text();
}

describe("the F-Droid release inputs are checked", () => {
  test("the committed inputs have no error, only what D-12 still owes", () => {
    const result = checkFdroidRelease(REPO);
    expect(result.findings.filter((f) => f.level === "error")).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test("the owed signing-key pin is surfaced as a warning, never dropped silently", () => {
    const result = checkFdroidRelease(REPO);
    expect(result.findings.map((f) => f.code)).toContain(
      "recipe.signingkey.owed",
    );
  });
});

describe("the F-Droid workflow cannot be silently weakened", () => {
  test("every action is pinned by commit SHA, never a moving tag", async () => {
    const text = await workflow();
    const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map(
      (m) => m[1] as string,
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) {
      expect(ref).toMatch(/^[^@]+@[0-9a-f]{40}$/);
    }
  });

  test("it is read-only and touches no secret", async () => {
    const text = await workflow();
    expect(text).toContain("permissions:\n  contents: read");
    expect(text).not.toContain("secrets.");
  });

  test("it runs the release check and the reproducible build when the app exists", async () => {
    const text = await workflow();
    expect(text).toContain("bun run scripts/fdroid-release.ts --check");
    expect(text).toContain("apps/mobile/android");
    expect(text).toContain("deploy/fdroid/build-reproducible.sh");
  });
});
