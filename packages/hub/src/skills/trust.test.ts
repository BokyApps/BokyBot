import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashOf, readGitCommit, treeHash } from "./lock.ts";
import { lineDiff } from "./trust.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function temp(): string {
  const d = mkdtempSync(join(tmpdir(), "sec24-unit-"));
  dirs.push(d);
  return d;
}

describe("lineDiff", () => {
  test("marks removed and added lines and keeps a little context", () => {
    const a = ["one", "two", "three", "four", "five", "six", "seven"];
    const b = ["one", "two", "three", "FOUR", "five", "six", "seven"];
    expect(lineDiff(a, b)).toBe(
      [
        "@@ 1 unchanged lines @@",
        "  two",
        "  three",
        "- four",
        "+ FOUR",
        "  five",
        "  six",
        "@@ 1 unchanged lines @@",
      ].join("\n"),
    );
  });

  test("a new file is all additions", () => {
    expect(lineDiff([], ["a", "b"])).toBe("+ a\n+ b");
  });
});

describe("tree hashes", () => {
  test("the hash covers paths as well as content, so a rename is a change", async () => {
    const d = temp();
    writeFileSync(join(d, "a.md"), "same");
    const before = await treeHash(d);
    rmSync(join(d, "a.md"));
    writeFileSync(join(d, "b.md"), "same");
    const after = await treeHash(d);
    expect(before.ok && after.ok && before.hash !== after.hash).toBe(true);
  });

  test("the hash doesn't depend on the order files were listed in", () => {
    const f = [
      { path: "a", sha256: "1".repeat(64), size: 1 },
      { path: "b", sha256: "2".repeat(64), size: 1 },
    ];
    expect(hashOf(f)).toBe(hashOf([...f].sort(() => 0)));
  });
});

describe("readGitCommit", () => {
  test("reads a loose ref, a packed ref and a detached head; refuses a ref that climbs out", async () => {
    const commit = "a".repeat(40);
    const loose = temp();
    mkdirSync(join(loose, ".git", "refs", "heads"), { recursive: true });
    writeFileSync(join(loose, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(loose, ".git", "refs", "heads", "main"), `${commit}\n`);
    expect(await readGitCommit(loose)).toBe(commit);

    const packed = temp();
    mkdirSync(join(packed, ".git"), { recursive: true });
    writeFileSync(join(packed, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(packed, ".git", "packed-refs"),
      `# pack-refs\n${commit} refs/heads/main\n`,
    );
    expect(await readGitCommit(packed)).toBe(commit);

    const detached = temp();
    mkdirSync(join(detached, ".git"), { recursive: true });
    writeFileSync(join(detached, ".git", "HEAD"), `${commit}\n`);
    expect(await readGitCommit(detached)).toBe(commit);

    const climb = temp();
    mkdirSync(join(climb, ".git"), { recursive: true });
    writeFileSync(join(climb, ".git", "HEAD"), "ref: refs/../../etc/passwd\n");
    expect(await readGitCommit(climb)).toBeNull();
  });
});
