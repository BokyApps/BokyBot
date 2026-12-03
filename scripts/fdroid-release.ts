/**
 * D-13: checks the F-Droid release inputs before they are submitted or built.
 *
 * Three things must agree, and a slip in any of them is a supply-chain problem
 * (threat T9.09, "mobile build tampering"): the fastlane metadata tree, the
 * fdroiddata build recipe for the `foss` flavour, and the Gradle properties
 * that make the APK byte-reproducible. F-Droid ships our developer-signed APK
 * only when its own build of the same source matches, so these inputs are what
 * F-Droid trusts.
 *
 *   bun run scripts/fdroid-release.ts --check   # validate the committed inputs (CI)
 *
 * The check is line-based on purpose: adding a YAML parser is a dependency the
 * Hub, node and app would each pay for (AGENTS.md §4), and the recipe is a file
 * we author, not untrusted input. It fails closed — an unreadable or malformed
 * input is an error.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export const APP_ID = "dev.bokybot.app";
export const FOSS_FLAVOUR = "foss";
export const VERSION_CODE = 1;
export const VERSION_NAME = "0.1.0";

/** Relative to the repository root. F-Droid reads this tree from the app repo. */
export const METADATA_REL = join(
  "apps",
  "mobile",
  "fastlane",
  "metadata",
  "android",
  "en-US",
);
export const RECIPE_REL = join("deploy", "fdroid", `${APP_ID}.yml`);
export const REPRO_PROPS_REL = join(
  "deploy",
  "fdroid",
  "reproducible.properties",
);

const TITLE_MAX = 30;
const SHORT_MAX = 80;
const FULL_MAX = 4000;
const CHANGELOG_MAX = 500;

/** Markup that would run or fetch when F-Droid renders the description. */
const FORBIDDEN_HTML = [
  "<script",
  "<iframe",
  "<img",
  "javascript:",
  "onerror=",
  "onload=",
];

/** A `foss` APK must not pull any of these in. */
const PROPRIETARY = [
  "com.google.android.gms",
  "com.google.firebase",
  "play-services",
  "firebase",
  "fcm",
  "gms",
];

/** A value that stands in for something D-12 still owes. Accepted, but flagged. */
const OWED_PREFIX = "TBD_D12_";

/** F-Droid fingerprints are lowercase hex; an uppercase key would not match. */
const SHORT_SHA256 = /^[0-9a-f]{64}$/;

export interface Finding {
  level: "error" | "warning";
  code: string;
  message: string;
}

export interface CheckResult {
  ok: boolean;
  findings: Finding[];
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * The value of a `key:` line, inline (`key: value`) or on the next list item
 * (`key:` then `- value`). A leading `- ` is stripped. A mapping inside a list
 * (`- key: value`, as the recipe writes `- versionName: 0.1.0`) is read too: the
 * optional leading `- ` is part of the match.
 *
 * This is line-based, so the recipe must keep that simple shape: a plain
 * `key: value` on one line, or `key:` followed by a `- value` list item. The
 * list item may be indented deeper than its key (the recipe's `binaries:` and
 * `allowedapksigningkeys:` blocks are); indentation is ignored, but only the
 * first item is read. To test whether a deeper-indented block contains a
 * specific item, use `hasListItem`, which compares indent levels. A multi-line
 * or nested mapping under a key the check reads (`output`, `binaries`,
 * `allowedapksigningkeys`) is not parsed and would read as absent. The recipe
 * is a file we author (AGENTS.md §4), not untrusted input.
 */
function valueAfterLine(text: string, key: string): string | null {
  const lines = text.split("\n");
  const pattern = new RegExp(`^\\s*(?:-\\s+)?${key}:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]?.match(pattern);
    if (!match) continue;
    const inline = (match[1] ?? "").trim();
    if (inline.length > 0) {
      return inline.startsWith("- ") ? inline.slice(2).trim() : inline;
    }
    const next = lines[i + 1]?.trim() ?? "";
    return next.startsWith("- ") ? next.slice(2).trim() : next;
  }
  return null;
}

/**
 * Whether a `key:` block lists a `- <value>` item. The block runs while lines
 * are blank, comments, or indented deeper than the key; the first `- value` at
 * that depth decides. Line-based like `valueAfterLine` (see its note), so it
 * reads the recipe's simple block-list shape and nothing nested.
 */
function hasListItem(text: string, key: string, value: string): boolean {
  const lines = text.split("\n");
  const keyPattern = new RegExp(`^(\\s*)${key}:\\s*$`);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]?.match(keyPattern);
    if (!match) continue;
    const keyIndent = match[1]?.length ?? 0;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? "";
      const trimmed = line.trimStart();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      const indent = line.length - trimmed.length;
      if (indent <= keyIndent) break;
      const item = trimmed.match(/^-\s*(.*)$/);
      if (item !== null && (item[1] ?? "").trim() === value) return true;
    }
    return false;
  }
  return false;
}

function checkDescription(
  findings: Finding[],
  root: string,
  file: string,
  label: string,
  max: number,
  code: string,
): void {
  const text = readText(join(root, METADATA_REL, file));
  if (text === null) {
    findings.push({
      level: "error",
      code: `metadata.missing.${code}`,
      message: `${label} is missing (${join(METADATA_REL, file)})`,
    });
    return;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    findings.push({
      level: "error",
      code: `metadata.empty.${code}`,
      message: `${label} is empty`,
    });
    return;
  }
  if (trimmed.length > max) {
    findings.push({
      level: "error",
      code: `metadata.long.${code}`,
      message: `${label} is ${trimmed.length} characters; the cap is ${max}`,
    });
  }
  for (const needle of FORBIDDEN_HTML) {
    if (text.toLowerCase().includes(needle)) {
      findings.push({
        level: "error",
        code: `metadata.markup.${code}`,
        message: `${label} contains ${needle}, which F-Droid would render or run`,
      });
    }
  }
}

function checkMetadata(findings: Finding[], root: string): void {
  checkDescription(
    findings,
    root,
    "title.txt",
    "the title",
    TITLE_MAX,
    "title",
  );
  checkDescription(
    findings,
    root,
    "short_description.txt",
    "the short description",
    SHORT_MAX,
    "short",
  );
  checkDescription(
    findings,
    root,
    "full_description.txt",
    "the full description",
    FULL_MAX,
    "full",
  );

  const changelog = join(
    root,
    METADATA_REL,
    "changelogs",
    `${VERSION_CODE}.txt`,
  );
  const text = readText(changelog);
  if (text === null) {
    findings.push({
      level: "error",
      code: "metadata.missing.changelog",
      message: `no changelog for versionCode ${VERSION_CODE} (${join(
        METADATA_REL,
        "changelogs",
        `${VERSION_CODE}.txt`,
      )})`,
    });
  } else if (text.trim().length > CHANGELOG_MAX) {
    findings.push({
      level: "error",
      code: "metadata.long.changelog",
      message: `the changelog is over ${CHANGELOG_MAX} characters`,
    });
  }
}

function checkRecipe(findings: Finding[], root: string): void {
  const text = readText(join(root, RECIPE_REL));
  if (text === null) {
    findings.push({
      level: "error",
      code: "recipe.missing",
      message: `the build recipe is missing (${RECIPE_REL})`,
    });
    return;
  }
  const required: ReadonlyArray<[string, string]> = [
    ["Categories:", "recipe.categories"],
    ["License: AGPL-3.0-only", "recipe.license"],
    ["SourceCode: https://github.com/BokyApps/BokyBot", "recipe.sourcecode"],
    ["RepoType: git", "recipe.repotype"],
    ["Repo: https://github.com/BokyApps/BokyBot.git", "recipe.repo"],
    ["Builds:", "recipe.builds"],
  ];
  for (const [needle, code] of required) {
    if (!text.includes(needle)) {
      findings.push({
        level: "error",
        code,
        message: `the recipe is missing \`${needle.replace(/:$/, "")}\``,
      });
    }
  }

  // The build's version and the trailing `CurrentVersion`/`CurrentVersionCode`
  // must both name the version this script checks against, or the recipe F-Droid
  // reads would disagree with the metadata and the changelog. Compare the exact
  // value, not a substring: `versionCode: 1` is a prefix of `versionCode: 10`,
  // so a substring test would let a drifted value through.
  const versions: ReadonlyArray<[string, string, string, string]> = [
    [
      "versionCode",
      String(VERSION_CODE),
      "recipe.versioncode",
      `the recipe does not build versionCode ${VERSION_CODE}`,
    ],
    [
      "versionName",
      VERSION_NAME,
      "recipe.versionname",
      `the recipe does not build versionName ${VERSION_NAME}`,
    ],
    [
      "CurrentVersionCode",
      String(VERSION_CODE),
      "recipe.currentversioncode",
      `the recipe's CurrentVersionCode is not ${VERSION_CODE}`,
    ],
    [
      "CurrentVersion",
      VERSION_NAME,
      "recipe.currentversion",
      `the recipe's CurrentVersion is not ${VERSION_NAME}`,
    ],
  ];
  for (const [key, want, code, message] of versions) {
    if (valueAfterLine(text, key) !== want) {
      findings.push({ level: "error", code, message });
    }
  }

  const expectedOutput = `app/build/outputs/apk/${FOSS_FLAVOUR}/release/app-${FOSS_FLAVOUR}-release-unsigned.apk`;
  if (!hasListItem(text, "gradle", FOSS_FLAVOUR)) {
    findings.push({
      level: "error",
      code: "recipe.flavour",
      message: `the recipe's \`gradle\` list must build the \`${FOSS_FLAVOUR}\` flavour`,
    });
  }
  const output = valueAfterLine(text, "output");
  if (output !== expectedOutput) {
    findings.push({
      level: "error",
      code: "recipe.output",
      message: `the recipe's output must be \`${expectedOutput}\``,
    });
  }

  if (!/^\s*prebuild:/m.test(text)) {
    findings.push({
      level: "error",
      code: "recipe.prebuild",
      message:
        "the recipe has no prebuild step, so the web bundle and `cap sync` never run",
    });
  }

  const lower = text.toLowerCase();
  for (const needle of PROPRIETARY) {
    if (lower.includes(needle)) {
      findings.push({
        level: "error",
        code: "recipe.proprietary",
        message: `the recipe mentions ${needle}; the foss flavour must stay Google-free`,
      });
    }
  }

  for (const prop of [
    "org.gradle.parallel=false",
    "org.gradle.caching=false",
  ]) {
    if (!text.includes(prop)) {
      findings.push({
        level: "error",
        code: "recipe.reproducible",
        message: `the recipe is missing the reproducibility property ${prop}`,
      });
    }
  }

  if (valueAfterLine(text, "binaries") === null) {
    findings.push({
      level: "error",
      code: "recipe.binaries",
      message:
        "the recipe names no `binaries`; F-Droid cannot compare a reproducible build without the developer-signed APK",
    });
  }

  const key = valueAfterLine(text, "allowedapksigningkeys");
  if (key === null || key.length === 0) {
    findings.push({
      level: "error",
      code: "recipe.signingkey",
      message:
        "the recipe pins no `allowedapksigningkeys`; a swapped release binary would be accepted",
    });
  } else if (key.startsWith(OWED_PREFIX)) {
    findings.push({
      level: "warning",
      code: "recipe.signingkey.owed",
      message: `allowedapksigningkeys is a placeholder (${key}); D-12 replaces it before the fdroiddata merge request`,
    });
  } else if (!SHORT_SHA256.test(key)) {
    findings.push({
      level: "error",
      code: "recipe.signingkey.bad",
      message: "allowedapksigningkeys is not a SHA-256 hex fingerprint",
    });
  }
}

function checkReproProps(findings: Finding[], root: string): void {
  const text = readText(join(root, REPRO_PROPS_REL));
  if (text === null) {
    findings.push({
      level: "error",
      code: "repro.missing",
      message: `the reproducibility properties are missing (${REPRO_PROPS_REL})`,
    });
    return;
  }
  for (const prop of [
    "org.gradle.parallel=false",
    "org.gradle.caching=false",
  ]) {
    if (!text.includes(prop)) {
      findings.push({
        level: "error",
        code: "repro.flag",
        message: `${REPRO_PROPS_REL} is missing ${prop}`,
      });
    }
  }
}

export function checkFdroidRelease(root: string): CheckResult {
  const findings: Finding[] = [];
  checkMetadata(findings, root);
  checkRecipe(findings, root);
  checkReproProps(findings, root);
  return {
    ok: !findings.some((f) => f.level === "error"),
    findings,
  };
}

if (import.meta.main) {
  if (!process.argv.includes("--check")) {
    process.stderr.write("fdroid-release: usage: ... --check\n");
    process.exit(2);
  }
  const root = join(import.meta.dir, "..");
  const result = checkFdroidRelease(root);
  for (const finding of result.findings) {
    process.stdout.write(
      `${finding.level}: ${finding.code}: ${finding.message}\n`,
    );
  }
  if (!result.ok) {
    process.stderr.write(
      "fdroid-release: the F-Droid release inputs are not valid\n",
    );
    process.exit(1);
  }
  const warnings = result.findings.length;
  process.stdout.write(
    warnings === 0
      ? "fdroid-release: metadata, recipe and reproducibility inputs check out\n"
      : `fdroid-release: inputs check out with ${warnings} warning(s) owed by D-12\n`,
  );
}
