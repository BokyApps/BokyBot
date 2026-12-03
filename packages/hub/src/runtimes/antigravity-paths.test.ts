import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  antigravityManagedPath,
  antigravitySignedIn,
  clearAntigravityAuth,
} from "./antigravity-paths.ts";

const dirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "boky-scratch-agy-paths-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("OB-99: Antigravity sign-in files, by presence only", () => {
  test("a non-empty sign-in file in the account home counts as signed in; an empty or missing one does not", async () => {
    const home = await tempDir();
    expect(await antigravitySignedIn(home)).toBe(false);
    await mkdir(join(home, "antigravity-acp"));
    await writeFile(join(home, "antigravity-acp", "acp_token.json"), "");
    expect(await antigravitySignedIn(home)).toBe(false);
    await writeFile(join(home, "antigravity-acp", "acp_token.json"), "x");
    expect(await antigravitySignedIn(home)).toBe(true);
  });

  test("a sign-in file symlinked to somewhere else is not trusted, and sign-out never deletes the link's target", async () => {
    const home = await tempDir();
    const elsewhere = await tempDir();
    const target = join(elsewhere, "someone-elses-token");
    await writeFile(target, "keep me");
    await mkdir(join(home, "antigravity-acp"));
    const link = join(home, "antigravity-acp", "antigravity-oauth-token");
    await symlink(target, link);
    expect(await antigravitySignedIn(home)).toBe(false);
    await clearAntigravityAuth(home);
    expect(await readFile(target, "utf8")).toBe("keep me");
  });

  test("a symlinked antigravity-acp directory is refused too", async () => {
    const home = await tempDir();
    const elsewhere = await tempDir();
    await writeFile(join(elsewhere, "acp_token.json"), "x");
    await symlink(elsewhere, join(home, "antigravity-acp"));
    expect(await antigravitySignedIn(home)).toBe(false);
    await clearAntigravityAuth(home);
    expect(existsSync(join(elsewhere, "acp_token.json"))).toBe(true);
  });

  test("sign-out removes both real sign-in files", async () => {
    const home = await tempDir();
    await mkdir(join(home, "antigravity-acp"));
    for (const name of ["acp_token.json", "antigravity-oauth-token"]) {
      await writeFile(join(home, "antigravity-acp", name), "x");
    }
    await clearAntigravityAuth(home);
    expect(existsSync(join(home, "antigravity-acp", "acp_token.json"))).toBe(
      false,
    );
    expect(
      existsSync(join(home, "antigravity-acp", "antigravity-oauth-token")),
    ).toBe(false);
    expect(await antigravitySignedIn(home)).toBe(false);
  });

  test("a managed path whose type is wrong is not returned", async () => {
    const root = await tempDir();
    await mkdir(join(root, "conversations", "x.db"), { recursive: true });
    expect(
      await antigravityManagedPath(root, ["conversations", "x.db"], "file"),
    ).toBeUndefined();
    expect(
      await antigravityManagedPath(root, ["conversations"], "directory"),
    ).toBeDefined();
  });
});
