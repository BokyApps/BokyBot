/** `skill_read` (K-01): progressive disclosure tool for enabled skills. */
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
  skills: () => readonly Skill[];
  recordUse?: (name: string) => void;
  maxChars?: number;
}): HubTool {
  const maxChars = options.maxChars ?? 60_000;
  return {
    def: skillReadDef,
    source: "skill",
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
