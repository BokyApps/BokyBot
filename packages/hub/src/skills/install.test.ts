import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUNDLED_DIR,
  installSkillFromDirectory,
  installSkillFromGit,
  listBundled,
  placeStagedSkill,
  seedBundledSkills,
  stageSkillFromGit,
} from "./install.ts";
import { readSkillBody, readSkillFile, loadSkills as scan } from "./loader.ts";
import { readLock } from "./lock.ts";
import { reviewSkillDraft } from "./review.ts";

let root: string;
let src: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "k02-root-"));
  src = mkdtempSync(join(tmpdir(), "k02-src-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(src, { recursive: true, force: true });
});

const FM = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: A test skill.${extra}\n---\nBody.\n`;

function writeSource(name: string, files: Record<string, string> = {}): string {
  const dir = join(src, `src-${name}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), FM(name));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

describe("K-02 install from a local directory", () => {
  test("a valid skill lands under its own name and loads", async () => {
    const from = writeSource("my-skill", { "references/guide.md": "guide" });
    const result = await installSkillFromDirectory(from, root);
    expect(result).toEqual({
      ok: true,
      name: "my-skill",
      dir: join(root, "my-skill"),
    });
    const { skills, errors } = await scan(root);
    expect(errors).toEqual([]);
    expect(skills.map((s) => s.name)).toEqual(["my-skill"]);
  });

  test("installing twice is refused; the first install is untouched", async () => {
    const from = writeSource("dup");
    expect((await installSkillFromDirectory(from, root)).ok).toBe(true);
    const again = await installSkillFromDirectory(from, root);
    expect(again).toEqual({
      ok: false,
      error: "a skill with this name is already installed",
    });
    const { skills } = await scan(root);
    expect(skills).toHaveLength(1);
  });

  test("a source without a valid SKILL.md is refused with the rule", async () => {
    mkdirSync(join(src, "empty"), { recursive: true });
    expect(await installSkillFromDirectory(join(src, "empty"), root)).toEqual({
      ok: false,
      error: "SKILL.md is missing or unreadable",
    });
    const bad = join(src, "bad");
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, "SKILL.md"), "---\nname: BAD NAME!\n---\n");
    const refused = await installSkillFromDirectory(bad, root);
    expect(refused.ok).toBe(false);
    expect((await scan(root)).skills).toHaveLength(0);
  });

  test("caps on files and total size fail closed", async () => {
    const from = writeSource("big", { "a.txt": "x".repeat(1000) });
    expect(
      await installSkillFromDirectory(from, root, { maxTotalBytes: 10 }),
    ).toEqual({ ok: false, error: "the skill is over the total size limit" });
    expect(
      await installSkillFromDirectory(from, root, { maxFileBytes: 100 }),
    ).toEqual({ ok: false, error: "a skill file is over the size limit" });
    expect(
      await installSkillFromDirectory(from, root, { maxFiles: 1 }),
    ).toEqual({ ok: false, error: "the skill has more files than allowed" });
    expect((await scan(root)).skills).toHaveLength(0);
  });

  test(".git is stripped on the way in", async () => {
    const from = writeSource("nogit");
    mkdirSync(join(from, ".git", "objects"), { recursive: true });
    writeFileSync(join(from, ".git", "config"), "[core]\n");
    const result = await installSkillFromDirectory(from, root);
    expect(result.ok).toBe(true);
    const { skills } = await scan(root);
    expect(skills.map((s) => s.name)).toEqual(["nogit"]);
  });
});

describe("K-02 install from a git URL", () => {
  test("an https URL clones, validates and lands without its .git", async () => {
    const seen: string[] = [];
    const result = await installSkillFromGit(
      "https://git.example/skills/team.git",
      root,
      {
        lookup: async () => ["93.184.216.34"],
        runGit: async (url, dir) => {
          seen.push(`${url} -> ${dir}`);
          mkdirSync(dir, { recursive: true });
          mkdirSync(join(dir, ".git"), { recursive: true });
          writeFileSync(join(dir, "SKILL.md"), FM("team-skill"));
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect((await scan(root)).skills.map((s) => s.name)).toEqual([
      "team-skill",
    ]);
  });

  test.each([
    ["not a URL", "nope", "url: not a URL"],
    ["a file URL", "file:///etc/skills", "url: must be http or https"],
    [
      "credentials in the URL",
      "https://user:pw@git.example/skills.git",
      "url: must not carry credentials",
    ],
    [
      "a query string",
      "https://git.example/skills?token=x",
      "url: must not have a query or fragment",
    ],
    [
      "plain http to a remote host",
      "http://git.example/skills.git",
      "url: plain http only to loopback",
    ],
  ])("a %s is refused before git runs", async (_, url, error) => {
    let ran = false;
    const result = await installSkillFromGit(url, root, {
      runGit: async () => {
        ran = true;
      },
    });
    expect(result).toEqual({ ok: false, error });
    expect(ran).toBe(false);
  });

  test("plain http to loopback is allowed, and a failed clone leaves nothing", async () => {
    const result = await installSkillFromGit(
      "http://127.0.0.1:3000/skills.git",
      root,
      {
        runGit: async () => {
          throw new Error("connection refused");
        },
      },
    );
    expect(result).toEqual({ ok: false, error: "git clone failed" });
    expect((await scan(root)).skills).toHaveLength(0);
  });

  test("a clone whose SKILL.md does not validate leaves nothing behind", async () => {
    const result = await installSkillFromGit(
      "https://git.example/evil.git",
      root,
      {
        lookup: async () => ["93.184.216.34"],
        runGit: async (_url, dir) => {
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "SKILL.md"), "---\nname: wrong\n---\n");
        },
      },
    );
    expect(result.ok).toBe(false);
    expect((await scan(root)).skills).toHaveLength(0);
  });
});

describe("K-02 bundled starter skills", () => {
  test("all bundled skills exist, validate, seed into an empty root with bundledVerified, and pass SEC-42 review", async () => {
    const { skills, errors } = await listBundled();
    expect(errors).toEqual([]);
    expect(skills).toEqual([
      "better-interface",
      "create-verification-skill",
      "deslop",
      "disk-backup-checks",
      "docker-compose-ops",
      "emil-design-eng",
      "fast-computer-use",
      "git-workflows",
      "grill-me",
      "impeccable",
      "improve-codebase-architecture",
      "linux-app-install",
      "linux-game-troubleshooting",
      "migrate-oxlint-config",
      "research-report-writing",
      "systemd-service-debugging",
      "t3code-orchestrator",
      "thermo-nuclear-code-quality-review",
    ]);
    const seeded = await seedBundledSkills(root);
    expect(seeded.errors).toEqual([]);
    expect(seeded.installed).toEqual(skills);
    const scanned = await scan(root);
    expect(scanned.errors).toEqual([]);
    expect(scanned.skills.map((s) => s.name)).toEqual(skills);
    for (const skill of scanned.skills) {
      expect(skill.bundledVerified).toBe(true);
      const body = await readSkillBody(skill);
      expect(body.length).toBeLessThan(15_000);
      expect(
        reviewSkillDraft(readFileSync(join(skill.dir, "SKILL.md"), "utf8")),
      ).toEqual([]);
      const refsDir = join(skill.dir, "references");
      let refs: string[] = [];
      try {
        refs = readdirSync(refsDir);
      } catch {
        refs = [];
      }
      for (const ref of refs) {
        const fileRes = await readSkillFile(skill, `references/${ref}`);
        expect(fileRes.ok).toBe(true);
        if (fileRes.ok) {
          expect(fileRes.text.length).toBeLessThan(15_000);
          expect(reviewSkillDraft(fileRes.text)).toEqual([]);
        }
      }
    }
    const t3 = scanned.skills.find((s) => s.name === "t3code-orchestrator");
    expect(t3?.bundledVerified).toBe(true);
    if (!t3) throw new Error("expected t3code-orchestrator to load");
    for (const ref of [
      "references/t3code-cli.md",
      "references/orchestration-patterns.md",
      "references/bokybot-integration.md",
    ]) {
      const fileRes = await readSkillFile(t3, ref);
      expect(fileRes.ok).toBe(true);
    }
    const fcu = scanned.skills.find((s) => s.name === "fast-computer-use");
    expect(fcu?.bundledVerified).toBe(true);
    if (!fcu) throw new Error("expected fast-computer-use to load");
    const fcuBody = await readSkillBody(fcu);
    expect(fcuBody).toContain("app-ui-<os>-<app>");
    expect(fcuBody).toContain("gui_batch");
    expect(fcuBody).toContain("task_spawn");
  });

  test("seeding never overwrites an operator's edits", async () => {
    const mine = join(root, "git-workflows");
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, "SKILL.md"), `${FM("git-workflows")}Mine.\n`);
    const seeded = await seedBundledSkills(root);
    expect(seeded.installed).not.toContain("git-workflows");
    expect(seeded.errors).toEqual([]);
  });

  test("the bundled directory is the one shipped with the Hub", () => {
    // Separators differ per platform; the shape is what matters.
    expect(
      BUNDLED_DIR.replaceAll("\\", "/").endsWith("packages/hub/skills"),
    ).toBe(true);
  });
});

describe("stageSkillFromGit / placeStagedSkill (H-52 verified installs)", () => {
  const URL = "https://git.example/team-skill.git";
  const stageOpts = {
    runGit: async (_url: string, target: string) => {
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "SKILL.md"), FM("team-skill"));
    },
    lookup: async () => ["93.184.216.34"] as string[],
  };

  test("staging clones without placing or pinning anything", async () => {
    const staged = await stageSkillFromGit(URL, root, stageOpts);
    if (!staged.ok) throw new Error("the clone was refused");
    try {
      expect(staged.name).toBe("team-skill");
      // The live root is untouched: nothing placed, nothing pinned.
      expect((await scan(root)).skills).toEqual([]);
      const lock = await readLock(root);
      if (!lock.ok) throw new Error("the lock could not be read");
      expect(lock.lock.skills).toEqual({});
    } finally {
      rmSync(staged.dir, { recursive: true, force: true });
    }
  });

  test("placing a staged tree installs and pins it", async () => {
    const staged = await stageSkillFromGit(URL, root, stageOpts);
    if (!staged.ok) throw new Error("the clone was refused");
    try {
      const placed = await placeStagedSkill(
        staged.dir,
        "team-skill",
        root,
        { kind: "git", url: URL, commit: staged.commit },
        stageOpts,
      );
      expect(placed).toEqual({
        ok: true,
        name: "team-skill",
        dir: join(root, "team-skill"),
      });
      expect((await scan(root)).skills.map((s) => s.name)).toEqual([
        "team-skill",
      ]);
      const lock = await readLock(root);
      if (!lock.ok) throw new Error("the lock was not written");
      expect(lock.lock.skills["team-skill"]?.source).toEqual({
        kind: "git",
        url: URL,
        commit: null,
      });
    } finally {
      rmSync(staged.dir, { recursive: true, force: true });
    }
  });
});
