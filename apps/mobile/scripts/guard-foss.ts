/**
 * `bun run apps/mobile/scripts/guard-foss.ts <manifest>` — fails when the `foss` build's
 * resolved dependencies contain a Google/FCM artifact (U-21, D-13).
 *
 * The manifest is either a JSON array of coordinates, a JSON object with a `dependencies` or
 * `artifacts` array of coordinates, or a plain newline-separated list (e.g. the output of
 * `./gradlew app:dependencies` filtered to coordinates).
 *
 * Every path here fails closed: a manifest the guard cannot read is refused, never read as an
 * empty (and therefore clean) dependency list. A dependency map such as
 * `{"dependencies": {"@capacitor/push-notifications": "6.0.0"}}` is an unsupported shape and is
 * refused for that reason, not because of its contents.
 */
import { checkFossDependencies } from "../src/guard.ts";

/** A manifest the guard cannot read. Its message names the rule, never the manifest's content. */
export class ManifestError extends Error {
  constructor(reason = "the dependency manifest is not valid JSON") {
    super(reason);
    this.name = "ManifestError";
  }
}

/** Coordinates from one JSON list. A non-string entry is refused, not silently dropped. */
function coordinates(list: unknown[]): string[] {
  return list.map((v) => {
    if (typeof v !== "string" || v.trim() === "")
      throw new ManifestError("the dependency manifest has an invalid entry");
    return v;
  });
}

export function parseDependencyFile(text: string): string[] {
  const trimmed = text.trim();
  // An empty manifest is refused too: a dependency dump that produced nothing has not shown
  // that the `foss` build is clean (the usual cause is a wrong task name upstream).
  if (trimmed === "")
    throw new ManifestError("the dependency manifest is empty");
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Reading it as an empty list would let the guard pass on a manifest it could not
      // read, so a malformed manifest is an error (fail closed).
      throw new ManifestError();
    }
    if (Array.isArray(parsed)) {
      if (parsed.length === 0)
        throw new ManifestError("the dependency manifest is empty");
      return coordinates(parsed);
    }
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      const obj = parsed as Record<string, unknown>;
      // Only the two documented keys count. Both are read when present, so a manifest cannot
      // hide a forbidden entry in whichever key the guard happened to ignore.
      const keys = ["dependencies", "artifacts"].filter((k) => k in obj);
      if (keys.length === 0)
        throw new ManifestError(
          "the dependency manifest has an unsupported JSON shape",
        );
      const out: string[] = [];
      for (const key of keys) {
        const list = obj[key];
        if (!Array.isArray(list))
          throw new ManifestError(
            `the dependency manifest field "${key}" must be an array`,
          );
        out.push(...coordinates(list));
      }
      if (out.length === 0)
        throw new ManifestError("the dependency manifest is empty");
      return out;
    }
    throw new ManifestError(
      "the dependency manifest has an unsupported JSON shape",
    );
  }
  return trimmed
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

async function main(): Promise<void> {
  const path = process.argv[2];
  if (!path) {
    console.error("usage: guard-foss <dependency-manifest>");
    process.exit(2);
  }
  const text = await Bun.file(path).text();
  let report: ReturnType<typeof checkFossDependencies>;
  try {
    report = checkFossDependencies(parseDependencyFile(text));
  } catch (err) {
    if (err instanceof ManifestError) {
      console.error(err.message);
      process.exit(2);
    }
    throw err;
  }
  if (report.ok) {
    console.log("foss build: no Google or FCM dependencies");
    return;
  }
  console.error("foss build must not include these dependencies:");
  for (const dep of report.forbidden) console.error(`  ${dep}`);
  process.exit(1);
}

if (import.meta.main) await main();
