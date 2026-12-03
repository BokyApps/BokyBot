import { describe, expect, test } from "bun:test";
import type { Bot, UserId } from "@bokybot/protocol";
import { thinkDef, thinkTool } from "./think.ts";
import type { HubToolContext } from "./types.ts";

const ctx = (): HubToolContext => ({
  userId: "user_test00" as UserId,
  // think doesn't read the bot.
  bot: {} as unknown as Bot,
  signal: new AbortController().signal,
  tainted: false,
});

describe("DA-06 think", () => {
  test("the thought comes back unchanged, and nothing else happens", async () => {
    const result = await thinkTool.run(
      { thought: "check the disk first" },
      ctx(),
    );
    expect(result).toEqual({
      status: "ok",
      output: "check the disk first",
      truncated: false,
    });
  });

  test("it is a Hub-side, read-only tool that sends nothing anywhere", () => {
    expect(thinkTool.def.spec).toMatchObject({
      targetable: false,
      risk: "read",
      egress: false,
    });
    expect(thinkTool.source).toBe("hub");
    // A scratchpad that taints the run would turn the next write into an approval (INV-10).
    expect(thinkTool.taints).toBe(false);
    expect(thinkDef.spec.params.properties.thought).toMatchObject({
      type: "string",
    });
  });

  test("one call answers the same thing twice, with no state kept", async () => {
    await thinkTool.run({ thought: "one" }, ctx());
    const second = await thinkTool.run({ thought: "two" }, ctx());
    expect(second.output).toBe("two");
  });
});
