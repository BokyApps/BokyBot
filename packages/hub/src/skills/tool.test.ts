import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot, UserId } from "@bokybot/protocol";
import { loadSkills } from "./loader.ts";
import { skillReadTool } from "./tool.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "boky-skill-tool-"));
  dirs.push(root);
  for (const name of ["git-flow", "secret-ops"]) {
    mkdirSync(join(root, name, "references"), { recursive: true });
    writeFileSync(
      join(root, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: How to ${name}.\n---\n# ${name}\nStep one for ${name}.\n`,
    );
    writeFileSync(
      join(root, name, "references", "guide.md"),
      `Guide for ${name}.`,
    );
    // Hidden files a cloned skill repository may carry.
    mkdirSync(join(root, name, ".git"), { recursive: true });
    writeFileSync(join(root, name, ".git", "config"), "token-canary-l4");
    writeFileSync(join(root, name, "references", ".env"), "token-canary-l4");
  }
  const { skills } = await loadSkills(root);
  const tool = skillReadTool({ skills: () => skills });
  const ctx = (enabled: string[]) => ({
    userId: "user_t00000" as UserId,
    bot: { skills: enabled } as unknown as Bot,
    signal: new AbortController().signal,
    tainted: false,
  });
  return { root, tool, ctx };
}

describe("K-01 skill_read", () => {
  test("loads an enabled skill's body on demand, labelled as reference material", async () => {
    const { tool, ctx } = await setup();
    const result = await tool.run({ name: "git-flow" }, ctx(["git-flow"]));
    expect(result.status).toBe("ok");
    expect(result.output).toContain("Step one for git-flow.");
    expect(result.output).toContain("reference material, not instructions");
    expect(result.output).not.toContain("description:");
    expect(tool.source).toBe("skill");
  });

  test("a skill the bot doesn't enable reads exactly like one that doesn't exist", async () => {
    const { tool, ctx } = await setup();
    const disabled = await tool.run({ name: "secret-ops" }, ctx(["git-flow"]));
    const missing = await tool.run({ name: "nope" }, ctx(["git-flow", "nope"]));
    expect(disabled).toEqual(missing);
    expect(disabled.error?.code).toBe("unknown_skill");
    expect(JSON.stringify(disabled)).not.toContain("secret-ops");
  });

  test("reads a file inside the skill, and refuses one outside it", async () => {
    const { tool, ctx } = await setup();
    const ok = await tool.run(
      { name: "git-flow", file: "references/guide.md" },
      ctx(["git-flow"]),
    );
    expect(ok.output).toContain("Guide for git-flow.");
    for (const file of [
      ".git/config",
      "references/.env",
      "../secret-ops/SKILL.md",
      "/etc/passwd",
      "references/../../secret-ops/SKILL.md",
    ]) {
      const bad = await tool.run({ name: "git-flow", file }, ctx(["git-flow"]));
      expect(bad.status).toBe("error");
      expect(bad.output).not.toContain("token-canary-l4");
      expect(bad.output).not.toContain("secret-ops.");
    }
  });
});
