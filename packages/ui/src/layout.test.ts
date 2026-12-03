import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * RF-15: `packages/ui/src/` is the app's source root, not a feature folder.
 *
 * Two lists guard it, and only one of them may ever shrink:
 *
 * - `PERMANENT_ROOT_FILES` are the entrypoints the Vite build and the app shell
 *   genuinely need at the root (`index.html` loads `src/main.tsx`, which loads
 *   `./boot`; `boot.tsx` imports `./styles.css` and `./theme.ts`; `App.tsx` is
 *   the root component).
 * - `LEGACY_ROOT_FILES` is a frozen snapshot of everything else that was still
 *   at the root when this guard landed. It exists only so the guard can be
 *   introduced without a 200-file move in the same PR.
 *
 * DO NOT add entries to `LEGACY_ROOT_FILES`. New UI files live in a feature
 * folder (`packages/ui/src/<feature>/...`). When a legacy file moves into one
 * (RF-16..RF-18), delete its line here in the same PR: the stale-entry check
 * below fails if the allowlist keeps a name that no longer exists, so the list
 * can only shrink, never rot.
 */

export const PERMANENT_ROOT_FILES: readonly string[] = [
  "App.tsx",
  "boot.tsx",
  "layout.test.ts",
  "main.tsx",
  "styles.css",
  "theme.ts",
];

export const LEGACY_ROOT_FILES: readonly string[] = [];

const MOVE_HINT =
  "Move it under a feature folder (packages/ui/src/<feature>/...) instead of " +
  "the source root; adding it to LEGACY_ROOT_FILES is not allowed (RF-15).";

/** Deterministic code-point comparison, so a locale can never reorder the list. */
function compareNames(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function duplicateNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return [...duplicates].sort(compareNames);
}

/**
 * Allowlist hygiene: duplicates, permanent/legacy overlap and sort order are
 * bugs in the guard itself, not in the directory, so they are checked
 * separately and reused by the hygiene test.
 */
export function allowlistProblems(
  permanent: readonly string[] = PERMANENT_ROOT_FILES,
  legacy: readonly string[] = LEGACY_ROOT_FILES,
): string[] {
  const problems: string[] = [];

  const permanentDuplicates = duplicateNames(permanent);
  if (permanentDuplicates.length > 0) {
    problems.push(
      `PERMANENT_ROOT_FILES lists duplicate entries: ${permanentDuplicates.join(", ")}.`,
    );
  }

  const legacyDuplicates = duplicateNames(legacy);
  if (legacyDuplicates.length > 0) {
    problems.push(
      `LEGACY_ROOT_FILES lists duplicate entries: ${legacyDuplicates.join(", ")}.`,
    );
  }

  const permanentSet = new Set(permanent);
  const overlap = [...new Set(legacy.filter((name) => permanentSet.has(name)))];
  if (overlap.length > 0) {
    problems.push(
      `A file cannot be both permanent and legacy (RF-15): ${overlap.sort(compareNames).join(", ")}.`,
    );
  }

  for (let index = 1; index < legacy.length; index += 1) {
    const previous = legacy.at(index - 1);
    const current = legacy.at(index);
    if (previous === undefined || current === undefined) continue;
    if (compareNames(previous, current) >= 0) {
      problems.push(
        `LEGACY_ROOT_FILES must be strictly sorted (ASCII, no locale): "${previous}" comes before "${current}".`,
      );
      break;
    }
  }

  return problems;
}

/**
 * Inspect one UI source root and return every layout problem, or `[]` when it
 * is clean. Subdirectories are free-form feature folders and are skipped; every
 * other direct entry (regular file, symlink, anything `!isDirectory()`) must be
 * allowlisted.
 */
export function checkUiSrcRootLayout(
  dir: string,
  permanent: readonly string[] = PERMANENT_ROOT_FILES,
  legacy: readonly string[] = LEGACY_ROOT_FILES,
): string[] {
  const problems = allowlistProblems(permanent, legacy);

  const present = readdirSync(dir, { withFileTypes: true })
    // A symlink to a directory still reports `isDirectory() === false`, so it
    // is checked as a root entry rather than silently accepted as a folder.
    .filter((entry) => !entry.isDirectory())
    .map((entry) => entry.name);
  const presentSet = new Set(present);

  const allowed = new Set([...permanent, ...legacy]);
  const unexpected = present
    .filter((name) => !allowed.has(name))
    .sort(compareNames);
  if (unexpected.length > 0) {
    problems.push(
      `Unexpected file(s) directly in packages/ui/src: ${unexpected.join(", ")}. ${MOVE_HINT}`,
    );
  }

  const missingLegacy = legacy
    .filter((name) => !presentSet.has(name))
    .sort(compareNames);
  if (missingLegacy.length > 0) {
    problems.push(
      `LEGACY_ROOT_FILES is stale: ${missingLegacy.join(", ")} no longer exists in packages/ui/src. Remove the migrated file from LEGACY_ROOT_FILES (the allowlist only shrinks, RF-15).`,
    );
  }

  const missingPermanent = permanent
    .filter((name) => !presentSet.has(name))
    .sort(compareNames);
  if (missingPermanent.length > 0) {
    problems.push(
      `A permanent UI entrypoint is missing from packages/ui/src: ${missingPermanent.join(", ")}. The build needs it, so restore it (or update PERMANENT_ROOT_FILES in the same PR as the build change).`,
    );
  }

  return problems;
}

function withTempRoot(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "boky-ui-layout-"));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("packages/ui/src root layout guard (RF-15)", () => {
  test("the real source root only holds allowlisted entrypoints", () => {
    expect(checkUiSrcRootLayout(join(import.meta.dir))).toEqual([]);
  });

  test("a new file in the source root fails and is named", () => {
    withTempRoot((root) => {
      writeFileSync(join(root, "NewWidget.tsx"), "export {};\n");
      const problems = checkUiSrcRootLayout(root, [], []);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("NewWidget.tsx");
      expect(problems[0]).toContain("packages/ui/src/<feature>/");
    });
  });

  test("a new file inside a feature folder is accepted", () => {
    withTempRoot((root) => {
      mkdirSync(join(root, "chat"));
      writeFileSync(join(root, "chat", "NewWidget.tsx"), "export {};\n");
      expect(checkUiSrcRootLayout(root, [], [])).toEqual([]);
    });
  });

  test("a migrated file left in LEGACY_ROOT_FILES fails as stale", () => {
    withTempRoot((root) => {
      writeFileSync(join(root, "Moved.tsx"), "export {};\n");
      expect(checkUiSrcRootLayout(root, [], ["Moved.tsx"])).toEqual([]);

      rmSync(join(root, "Moved.tsx"));
      const problems = checkUiSrcRootLayout(root, [], ["Moved.tsx"]);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("Moved.tsx");
      expect(problems[0]).toContain("stale");
    });
  });

  test("a symlink directly in the root is not mistaken for a folder", () => {
    withTempRoot((root) => {
      mkdirSync(join(root, "wiki"));
      symlinkSync(join(root, "wiki"), join(root, "Linked.tsx"));
      const problems = checkUiSrcRootLayout(root, [], []);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("Linked.tsx");
    });
  });

  test("the allowlists have no duplicates, no overlap and are sorted", () => {
    expect(allowlistProblems()).toEqual([]);
    expect(new Set(PERMANENT_ROOT_FILES).size).toBe(
      PERMANENT_ROOT_FILES.length,
    );
    expect(
      LEGACY_ROOT_FILES.some((name) => PERMANENT_ROOT_FILES.includes(name)),
    ).toBe(false);
    expect(LEGACY_ROOT_FILES).toEqual(
      [...LEGACY_ROOT_FILES].sort(compareNames),
    );
  });
});
