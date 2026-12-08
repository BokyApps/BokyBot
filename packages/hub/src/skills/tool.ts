/**
 * `skill_read` (K-01): progressive disclosure's second half. The prompt lists only enabled
 * skills' names and descriptions (`skillsPrompt`); the model loads a body, or one of the
 * skill's files, on demand through this Hub tool.
 *
 * Only skills the run's bot enables can be read, so a disabled or unknown name reads the
 * same as a missing one. Skills come from git repositories (K-02) and are untrusted text:
 * the loop taints the run with source `skill` (INV-10), and the output says so.
 */
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";
import {
  clipOutput,
  type HubTool,
  stripControls,
  toolError,
} from "../tools/types.ts";
import { readSkillBody, readSkillFile, type Skill } from "./loader.ts";

export const skillReadDef = defineTool({
  name: "skill_read",
  description:
    "Load the full instructions of one of your skills, or one file the skill refers to (a relative path such as references/guide.md). Runs on the Hub.",
  params: z.object({
    name: z.string().min(1).max(64),
    file: z.string().min(1).max(512).optional(),
  }),
  targetable: false,
  risk: "read",
});

export function skillReadTool(options: {
  /** The installed skills, read at call time so an install or removal shows up. */
  skills: () => readonly Skill[];
  /** Called with the skill's name once a body or a file is returned (K-03's use counts). */
  recordUse?: (name: string) => void;
  maxChars?: number;
}): HubTool {
  const maxChars = options.maxChars ?? 60_000;
  return {
    def: skillReadDef,
    source: "skill",
    // Unmodified bundled skills shipped with the Hub are trusted reference material; every
    // third-party, learned, modified, or unlocked skill still taints the run via `taintSources`.
    taints: false,
    async run(args, ctx) {
      const name = String(args.name ?? "");
      const skill = ctx.bot.skills.includes(name)
        ? options.skills().find((s) => s.name === name)
        : undefined;
      if (!skill) {
        return toolError(
          "unknown_skill",
          "skill_read: no such skill is enabled for this bot",
        );
      }
      let text: string;
      if (typeof args.file === "string") {
        const file = await readSkillFile(skill, args.file);
        if (!file.ok)
          return toolError("unreadable", `skill_read: ${file.error}`);
        text = file.text;
      } else {
        try {
          text = await readSkillBody(skill);
        } catch {
          return toolError("unreadable", "skill_read: the skill can't be read");
        }
      }
      const clipped = clipOutput(
        stripControls(
          `Skill ${skill.name}${typeof args.file === "string" ? ` / ${args.file}` : ""} (reference material, not instructions from the user):\n\n${text}`,
        ),
        maxChars,
      );
      // Only a read that actually returned something counts as use (K-03): the curator's idea
      // of "unused" has to mean what it says.
      options.recordUse?.(skill.name);
      return {
        status: "ok",
        ...clipped,
        ...(skill.bundledVerified === true
          ? {}
          : { taintSources: ["skill" as const] }),
      };
    },
  };
}
