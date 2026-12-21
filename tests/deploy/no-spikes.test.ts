/**
 * RF-01: the production Docker build must not reach into `spikes/`.
 *
 * `deploy/Dockerfile` used to `COPY` the grep probe out of `spikes/S-03/`, and `.dockerignore`
 * re-included exactly that one file. A spike is scratch space (AGENTS.md §1), so a production
 * build must not depend on it: deleting a spike would break the image. This scans every file
 * under `deploy/` rather than naming the two lines that were wrong, so the next `COPY`, script or
 * comment that points back at `spikes/` fails here.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..", "..");
const deployDir = join(root, "deploy");

/** Every regular file under a directory, at any depth. */
function filesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

describe("the deploy tree", () => {
  const files = filesUnder(deployDir);

  test("is actually scanned, so the assertions below cannot pass vacuously", () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files).toContain(join(deployDir, "Dockerfile"));
  });

  test("never references spikes/, on any line of any file", () => {
    const offenders = files.filter((path) => {
      const text = readFileSync(path, "utf8").toLowerCase();
      return text.includes("spikes/") || text.includes("spikes\\");
    });
    expect(offenders.map((path) => relative(root, path))).toEqual([]);
  });
});

describe(".dockerignore", () => {
  const lines = readFileSync(join(root, ".dockerignore"), "utf8").split(
    /\r?\n/,
  );

  test("re-includes nothing under spikes/", () => {
    // A `!spikes/...` line is how the old Dockerfile got its probe into the build context. The
    // Dockerfile no longer copies from there, and such a line would silently re-admit scratch
    // code to the image.
    const reincludes = lines.filter((line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("!")) return false;
      const parts = trimmed.slice(1).replaceAll("\\", "/").split("/");
      return parts.some((part) => part.toLowerCase() === "spikes");
    });
    expect(reincludes).toEqual([]);
  });

  test("excludes desktop Rust/Tauri shell without excluding apps/desktop/src", () => {
    const trimmed = lines.map((line) => line.trim());
    expect(trimmed).toContain("apps/desktop/src-tauri");
    expect(trimmed).not.toContain("apps/desktop");
    expect(trimmed).not.toContain("apps/desktop/src");
  });
});
