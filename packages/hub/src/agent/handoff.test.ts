import { describe, expect, test } from "bun:test";
import { LIMITS } from "@bokybot/protocol";
import { groupHandoffDef } from "./handoff.ts";

describe("H-51 group handoff tool", () => {
  const params = groupHandoffDef([]).params;

  test("the target may be a display name as long as a bot's name limit, not clipped at 64", () => {
    // The description promises a display name or a bot id, and names use LIMITS.name. A
    // 64-char cap made every longer-named bot un-targetable by name (review 90 #3).
    expect(
      params.safeParse({ bot: "N".repeat(LIMITS.name), task: "do it" }).success,
    ).toBe(true);
  });

  test("the target still refuses an empty name and one past the name limit", () => {
    expect(params.safeParse({ bot: "", task: "do it" }).success).toBe(false);
    expect(
      params.safeParse({ bot: "N".repeat(LIMITS.name + 1), task: "do it" })
        .success,
    ).toBe(false);
  });

  test("D-03: peers that share a name are listed with their ids, so the model can name the one it means", () => {
    const { description } = groupHandoffDef([
      { id: "bot_a", name: "Helper" },
      { id: "bot_b", name: "Helper" },
    ]).spec;
    expect(description).toContain("Helper (bot_a), Helper (bot_b)");
  });
});
