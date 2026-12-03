import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkFdroidRelease,
  METADATA_REL,
  RECIPE_REL,
  REPRO_PROPS_REL,
} from "./fdroid-release.ts";

/**
 * D-13: the F-Droid release inputs are the thing F-Droid trusts, so the check
 * that guards them is tested against the real tree and against a mutation for
 * every guard. A guard that passes on a doctored input is worse than none.
 */
const REPO = join(import.meta.dir, "..");
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function fixture(mutate?: (root: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), "bokybot-fdroid-"));
  temps.push(root);
  cpSync(join(REPO, "apps"), join(root, "apps"), { recursive: true });
  cpSync(join(REPO, "deploy"), join(root, "deploy"), { recursive: true });
  mutate?.(root);
  return root;
}

function replaceIn(path: string, from: string, to: string): void {
  const text = readFileSync(path, "utf8");
  if (!text.includes(from))
    throw new Error(`fixture: ${from} not found in ${path}`);
  writeFileSync(path, text.replace(from, to));
}

function codes(root: string): string[] {
  return checkFdroidRelease(root).findings.map((f) => f.code);
}

describe("the committed F-Droid release inputs pass", () => {
  test("metadata, recipe and reproducibility properties check out", () => {
    const result = checkFdroidRelease(fixture());
    expect(result.findings.filter((f) => f.level === "error")).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("the check refuses a doctored input", () => {
  test("markup in the full description is refused, so F-Droid cannot render script", () => {
    const root = fixture((r) => {
      const path = join(r, METADATA_REL, "full_description.txt");
      writeFileSync(
        path,
        `${readFileSync(path, "utf8")}\n<script>alert(1)</script>\n`,
      );
    });
    expect(codes(root)).toContain("metadata.markup.full");
  });

  test("an over-long short description is refused", () => {
    const root = fixture((r) => {
      writeFileSync(
        join(r, METADATA_REL, "short_description.txt"),
        `${"x".repeat(81)}\n`,
      );
    });
    expect(codes(root)).toContain("metadata.long.short");
  });

  test("a version with no changelog is refused", () => {
    const root = fixture((r) => {
      rmSync(join(r, METADATA_REL, "changelogs", "1.txt"));
    });
    expect(codes(root)).toContain("metadata.missing.changelog");
  });

  test("a missing title is refused, so the listing cannot render empty", () => {
    const root = fixture((r) => {
      rmSync(join(r, METADATA_REL, "title.txt"));
    });
    expect(codes(root)).toContain("metadata.missing.title");
  });

  test("a missing recipe is refused rather than read as valid", () => {
    const root = fixture((r) => {
      rmSync(join(r, RECIPE_REL));
    });
    expect(codes(root)).toContain("recipe.missing");
  });

  test("a recipe with no RepoType is refused", () => {
    const root = fixture((r) => {
      replaceIn(join(r, RECIPE_REL), "RepoType: git\n", "");
    });
    expect(codes(root)).toContain("recipe.repotype");
  });

  test("a recipe that mentions a proprietary dependency is refused", () => {
    const root = fixture((r) => {
      const path = join(r, RECIPE_REL);
      writeFileSync(
        path,
        `${readFileSync(path, "utf8")}\n# com.google.firebase:firebase-messaging\n`,
      );
    });
    expect(codes(root)).toContain("recipe.proprietary");
  });

  test("a recipe whose signing-key pin is malformed is refused", () => {
    const root = fixture((r) => {
      replaceIn(join(r, RECIPE_REL), "TBD_D12_SIGNING_KEY_SHA256", "deadbeef");
    });
    expect(codes(root)).toContain("recipe.signingkey.bad");
  });

  test("an uppercase signing-key fingerprint is refused: F-Droid expects lowercase hex", () => {
    const root = fixture((r) => {
      replaceIn(
        join(r, RECIPE_REL),
        "TBD_D12_SIGNING_KEY_SHA256",
        "AB".repeat(32),
      );
    });
    expect(codes(root)).toContain("recipe.signingkey.bad");
  });

  test("a recipe that does not build the foss flavour is refused", () => {
    const root = fixture((r) => {
      replaceIn(join(r, RECIPE_REL), "    gradle:\n      - foss\n", "");
    });
    expect(codes(root)).toContain("recipe.flavour");
  });

  test("a recipe whose output path is not the foss APK is refused", () => {
    const root = fixture((r) => {
      replaceIn(
        join(r, RECIPE_REL),
        "app/build/outputs/apk/foss/release/app-foss-release-unsigned.apk",
        "somewhere/foss/app.apk",
      );
    });
    expect(codes(root)).toContain("recipe.output");
  });

  test("a recipe whose build versionCode drifts from the check is refused", () => {
    const root = fixture((r) => {
      replaceIn(join(r, RECIPE_REL), "versionCode: 1", "versionCode: 2");
    });
    expect(codes(root)).toContain("recipe.versioncode");
  });

  test("a versionCode that only shares a prefix with the check is refused", () => {
    const root = fixture((r) => {
      replaceIn(join(r, RECIPE_REL), "versionCode: 1", "versionCode: 10");
    });
    expect(codes(root)).toContain("recipe.versioncode");
  });

  test("a versionName that only shares a prefix with the check is refused", () => {
    const root = fixture((r) => {
      replaceIn(
        join(r, RECIPE_REL),
        "versionName: 0.1.0",
        "versionName: 0.1.0-rc",
      );
    });
    expect(codes(root)).toContain("recipe.versionname");
  });

  test("a recipe whose CurrentVersionCode drifts from the check is refused", () => {
    const root = fixture((r) => {
      replaceIn(
        join(r, RECIPE_REL),
        "CurrentVersionCode: 1",
        "CurrentVersionCode: 2",
      );
    });
    expect(codes(root)).toContain("recipe.currentversioncode");
  });

  test("a recipe whose CurrentVersion drifts from the check is refused", () => {
    const root = fixture((r) => {
      replaceIn(
        join(r, RECIPE_REL),
        "CurrentVersion: 0.1.0",
        "CurrentVersion: 0.2.0",
      );
    });
    expect(codes(root)).toContain("recipe.currentversion");
  });

  test("a recipe with no prebuild step is refused: the web bundle would be stale", () => {
    const root = fixture((r) => {
      replaceIn(join(r, RECIPE_REL), "    prebuild:\n", "");
    });
    expect(codes(root)).toContain("recipe.prebuild");
  });

  test("a recipe that names no binaries is refused: F-Droid cannot compare a build", () => {
    const root = fixture((r) => {
      replaceIn(
        join(r, RECIPE_REL),
        "    binaries:\n      - https://github.com/BokyApps/BokyBot/releases/download/v0.1.0/bokybot-0.1.0-foss.apk\n",
        "",
      );
    });
    expect(codes(root)).toContain("recipe.binaries");
  });

  test("a recipe with no signing-key pin is refused: a swapped binary would pass", () => {
    const root = fixture((r) => {
      replaceIn(
        join(r, RECIPE_REL),
        "    allowedapksigningkeys:\n      - TBD_D12_SIGNING_KEY_SHA256\n",
        "",
      );
    });
    expect(codes(root)).toContain("recipe.signingkey");
  });

  test("dropping a reproducibility flag is refused", () => {
    const root = fixture((r) => {
      replaceIn(join(r, REPRO_PROPS_REL), "org.gradle.caching=false\n", "");
    });
    expect(codes(root)).toContain("repro.flag");
  });

  test("a missing reproducibility-properties file is refused, not read as valid", () => {
    const root = fixture((r) => {
      rmSync(join(r, REPRO_PROPS_REL));
    });
    expect(codes(root)).toContain("repro.missing");
  });

  test("dropping a reproducibility flag from the recipe itself is refused", () => {
    const root = fixture((r) => {
      replaceIn(join(r, RECIPE_REL), "      - org.gradle.parallel=false\n", "");
    });
    expect(codes(root)).toContain("recipe.reproducible");
  });

  test("a recipe with no license is refused", () => {
    const root = fixture((r) => {
      replaceIn(join(r, RECIPE_REL), "License: AGPL-3.0-only\n", "");
    });
    expect(codes(root)).toContain("recipe.license");
  });

  test("a recipe with no source-code URL is refused", () => {
    const root = fixture((r) => {
      replaceIn(
        join(r, RECIPE_REL),
        "SourceCode: https://github.com/BokyApps/BokyBot\n",
        "",
      );
    });
    expect(codes(root)).toContain("recipe.sourcecode");
  });

  test("a recipe with no repository URL is refused", () => {
    const root = fixture((r) => {
      replaceIn(
        join(r, RECIPE_REL),
        "Repo: https://github.com/BokyApps/BokyBot.git\n",
        "",
      );
    });
    expect(codes(root)).toContain("recipe.repo");
  });

  test("a recipe with no categories is refused", () => {
    const root = fixture((r) => {
      replaceIn(
        join(r, RECIPE_REL),
        "Categories:\n  - Internet\n  - Security\n",
        "",
      );
    });
    expect(codes(root)).toContain("recipe.categories");
  });

  test("a recipe with no Builds section is refused", () => {
    const root = fixture((r) => {
      replaceIn(join(r, RECIPE_REL), "Builds:\n", "");
    });
    expect(codes(root)).toContain("recipe.builds");
  });

  test("a missing short description is refused, so the listing cannot render empty", () => {
    const root = fixture((r) => {
      rmSync(join(r, METADATA_REL, "short_description.txt"));
    });
    expect(codes(root)).toContain("metadata.missing.short");
  });

  test("a missing full description is refused, so the listing cannot render empty", () => {
    const root = fixture((r) => {
      rmSync(join(r, METADATA_REL, "full_description.txt"));
    });
    expect(codes(root)).toContain("metadata.missing.full");
  });

  test("an empty title is refused rather than shipped as a blank name", () => {
    const root = fixture((r) => {
      writeFileSync(join(r, METADATA_REL, "title.txt"), "\n");
    });
    expect(codes(root)).toContain("metadata.empty.title");
  });

  test("an empty short description is refused rather than shipped blank", () => {
    const root = fixture((r) => {
      writeFileSync(join(r, METADATA_REL, "short_description.txt"), "\n");
    });
    expect(codes(root)).toContain("metadata.empty.short");
  });

  test("an empty full description is refused rather than shipped blank", () => {
    const root = fixture((r) => {
      writeFileSync(join(r, METADATA_REL, "full_description.txt"), "\n");
    });
    expect(codes(root)).toContain("metadata.empty.full");
  });

  test("an over-long title is refused", () => {
    const root = fixture((r) => {
      writeFileSync(join(r, METADATA_REL, "title.txt"), `${"x".repeat(31)}\n`);
    });
    expect(codes(root)).toContain("metadata.long.title");
  });

  test("an over-long full description is refused", () => {
    const root = fixture((r) => {
      writeFileSync(
        join(r, METADATA_REL, "full_description.txt"),
        `${"x".repeat(4001)}\n`,
      );
    });
    expect(codes(root)).toContain("metadata.long.full");
  });

  test("an over-long changelog is refused", () => {
    const root = fixture((r) => {
      writeFileSync(
        join(r, METADATA_REL, "changelogs", "1.txt"),
        `${"x".repeat(501)}\n`,
      );
    });
    expect(codes(root)).toContain("metadata.long.changelog");
  });

  test("markup in the title is refused, so F-Droid cannot render script", () => {
    const root = fixture((r) => {
      const path = join(r, METADATA_REL, "title.txt");
      writeFileSync(
        path,
        `${readFileSync(path, "utf8")}<script>alert(1)</script>\n`,
      );
    });
    expect(codes(root)).toContain("metadata.markup.title");
  });

  test("markup in the short description is refused, so F-Droid cannot render script", () => {
    const root = fixture((r) => {
      const path = join(r, METADATA_REL, "short_description.txt");
      writeFileSync(path, "<script>alert(1)</script>\n");
    });
    expect(codes(root)).toContain("metadata.markup.short");
  });
});
