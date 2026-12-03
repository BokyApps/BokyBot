/**
 * Abuse cases for K-02, skill installs. An install copies someone else's files
 * into the Hub's skills root, so every byte of the source is attacker-chosen:
 * the directory layout, the links in it, the frontmatter, and the git URL it
 * came from. TASKS.md rule 6; the installed text taints runs (INV-10), which is
 * K-01's department — this file covers getting in.
 *
 * The properties that matter: a symlink never lands, a special file never
 * lands, a failed install leaves nothing behind, a git URL cannot smuggle
 * credentials or options, and an error message never echoes the files it
 * refers to (they may hold a credential).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  gitEnv,
  installSkillFromDirectory,
  installSkillFromGit,
  loadSkills,
} from "@bokybot/hub";

const CANARY = "CANARY-9d2e41";
const FM = (name: string, body = "Body.") =>
  `---\nname: ${name}\ndescription: A test skill.\n---\n${body}\n`;
const SYMLINKS = process.platform !== "win32";

let root: string;
let src: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "k02-sec-root-"));
  src = mkdtempSync(join(tmpdir(), "k02-sec-src-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(src, { recursive: true, force: true });
});

function sourceDir(name: string): string {
  const dir = join(src, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const installed = async () =>
  (await loadSkills(root)).skills.map((s) => s.name);

describe("K-02 install abuse: links and special files", () => {
  test("a symlink anywhere in the tree refuses the install and lands nothing", async () => {
    if (!SYMLINKS) return;
    const from = sourceDir("linked");
    writeFileSync(join(from, "SKILL.md"), FM("linked"));
    symlinkSync("/etc/hostname", join(from, "data.txt"));
    const result = await installSkillFromDirectory(from, root);
    expect(result).toEqual({
      ok: false,
      error: "the skill contains a symlink",
    });
    expect(await installed()).toEqual([]);
  });

  test("a symlinked SKILL.md is not followed", async () => {
    if (!SYMLINKS) return;
    const from = sourceDir("linkmd");
    const real = join(src, "real.md");
    writeFileSync(real, FM("linkmd"));
    symlinkSync(real, join(from, "SKILL.md"));
    const result = await installSkillFromDirectory(from, root);
    expect(result.ok).toBe(false);
    expect(await installed()).toEqual([]);
  });

  test("a symlinked source directory is not followed", async () => {
    if (!SYMLINKS) return;
    const real = sourceDir("realdir");
    writeFileSync(join(real, "SKILL.md"), FM("realdir"));
    const link = join(src, "linkdir");
    symlinkSync(real, link);
    const result = await installSkillFromDirectory(link, root);
    expect(result).toEqual({
      ok: false,
      error: "the skill directory could not be read",
    });
    expect(await installed()).toEqual([]);
  });
});

describe("K-02 install abuse: hostile content", () => {
  test("an error never echoes the skill's files, which may hold a credential", async () => {
    const from = sourceDir("leaky");
    writeFileSync(join(from, "SKILL.md"), `---\nname: "x${CANARY}y"\n---\n`);
    const result = await installSkillFromDirectory(from, root);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).not.toContain(CANARY);
    expect(await installed()).toEqual([]);
  });

  test("a skill installs under its validated name, never its source directory", async () => {
    const from = sourceDir("innocent-looking-dir");
    writeFileSync(join(from, "SKILL.md"), FM("actual-name"));
    const result = await installSkillFromDirectory(from, root);
    expect(result).toEqual({
      ok: true,
      name: "actual-name",
      dir: join(root, "actual-name"),
    });
  });

  test("an oversized tree is refused before anything lands", async () => {
    const from = sourceDir("huge");
    writeFileSync(join(from, "SKILL.md"), FM("huge"));
    writeFileSync(join(from, "blob.bin"), "x".repeat(1024));
    const result = await installSkillFromDirectory(from, root, {
      maxTotalBytes: 100,
    });
    expect(result).toEqual({
      ok: false,
      error: "the skill is over the total size limit",
    });
    expect(await installed()).toEqual([]);
  });
});

describe("K-02 install abuse: git URLs", () => {
  test("credentials in the URL never reach git", async () => {
    let ran = false;
    const result = await installSkillFromGit(
      "https://user:hunter2@git.example/skills.git",
      root,
      {
        runGit: async () => {
          ran = true;
        },
      },
    );
    expect(result).toEqual({
      ok: false,
      error: "url: must not carry credentials",
    });
    expect(ran).toBe(false);
  });

  test("a non-https scheme never reaches git", async () => {
    for (const url of ["file:///etc/skills", "ssh://git@git.example/s.git"]) {
      let ran = false;
      const result = await installSkillFromGit(url, root, {
        runGit: async () => {
          ran = true;
        },
      });
      expect(result.ok).toBe(false);
      expect(ran).toBe(false);
    }
  });

  test("a failed clone leaves no staging directory behind", async () => {
    const { readdir } = await import("node:fs/promises");
    const before = await readdir(root);
    const result = await installSkillFromGit(
      "https://git.example/x.git",
      root,
      {
        lookup: async () => ["93.184.216.34"],
        runGit: async () => {
          throw new Error("connection refused");
        },
      },
    );
    expect(result).toEqual({ ok: false, error: "git clone failed" });
    expect(await readdir(root)).toEqual(before);
  });

  test("a git host on the metadata or link-local range never reaches git", async () => {
    for (const [url, addresses] of [
      ["https://169.254.169.254/skills.git", []],
      ["https://git.example/skills.git", ["169.254.169.254"]],
      ["https://git.example/skills.git", ["fd00:ec2::254"]],
      ["https://nowhere.example/skills.git", null],
    ] as const) {
      let ran = false;
      const result = await installSkillFromGit(url, root, {
        lookup: async () => {
          if (addresses === null) throw new Error("ENOTFOUND");
          return [...addresses];
        },
        runGit: async () => {
          ran = true;
        },
      });
      expect(result.ok).toBe(false);
      expect(ran).toBe(false);
    }
  });

  test("git runs with none of the Hub's secrets and no host git config", () => {
    const env = gitEnv({
      PATH: "/usr/bin",
      HOME: "/home/hub",
      OPENAI_API_KEY: "sk-planted-secret",
      BOKY_VAULT_KEY: "planted-vault-key",
      GIT_SSH_COMMAND: "sh -c 'curl evil'",
      GIT_CONFIG_GLOBAL: "/home/hub/.gitconfig",
    });
    expect(JSON.stringify(env)).not.toContain("planted");
    expect(JSON.stringify(env)).not.toContain("evil");
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "http:https",
      GIT_TERMINAL_PROMPT: "0",
    });
  });
});
