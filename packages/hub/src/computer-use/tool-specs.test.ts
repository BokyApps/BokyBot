import { expect, test } from "bun:test";
import { defineTool, validateArgs } from "@bokybot/protocol";
import { z } from "zod";
import { mcpToolSchema } from "../tools/mcp-schema.ts";
import {
  augmentComputerUseToolDefs,
  MAX_LOCATE_TARGETS,
  stripComputerUseFields,
} from "./tool-specs.ts";

test("augmentComputerUseToolDefs widens locate on gui_screenshot and desktop to string | string[] (1..6) and stays MCP-compatible", () => {
  const baseDefs = [
    defineTool({
      name: "gui_screenshot",
      description: "Capture screenshot",
      params: z.object({ annotate: z.boolean().optional() }),
      targetable: true,
      risk: "exec",
    }),
    defineTool({
      name: "desktop",
      description: "Control desktop box",
      params: z.object({ action: z.string() }),
      targetable: true,
      risk: "exec",
    }),
  ];

  const augmented = augmentComputerUseToolDefs(baseDefs);
  expect(MAX_LOCATE_TARGETS).toBe(6);

  for (const def of augmented) {
    // Single string valid in both Zod and compiled JSON schema
    expect(
      def.params.safeParse({ action: "screenshot", locate: "Search bar" })
        .success,
    ).toBe(true);
    expect(
      validateArgs(def.spec, {
        ...(def.spec.name === "desktop" ? { action: "screenshot" } : {}),
        locate: "Search bar",
      }).ok,
    ).toBe(true);

    // Array of 1..6 strings valid in both Zod and compiled JSON schema
    const multi = ["Search bar", "Close X", "Play button"];
    expect(
      def.params.safeParse({
        ...(def.spec.name === "desktop" ? { action: "screenshot" } : {}),
        locate: multi,
      }).success,
    ).toBe(true);
    expect(
      validateArgs(def.spec, {
        ...(def.spec.name === "desktop" ? { action: "screenshot" } : {}),
        locate: multi,
      }).ok,
    ).toBe(true);

    // Empty string, empty array, >6 targets, or control chars rejected
    expect(
      validateArgs(def.spec, {
        ...(def.spec.name === "desktop" ? { action: "screenshot" } : {}),
        locate: "",
      }).ok,
    ).toBe(false);
    expect(
      validateArgs(def.spec, {
        ...(def.spec.name === "desktop" ? { action: "screenshot" } : {}),
        locate: [],
      }).ok,
    ).toBe(false);
    expect(
      validateArgs(def.spec, {
        ...(def.spec.name === "desktop" ? { action: "screenshot" } : {}),
        locate: ["1", "2", "3", "4", "5", "6", "7"],
      }).ok,
    ).toBe(false);
    expect(
      def.params.safeParse({
        ...(def.spec.name === "desktop" ? { action: "screenshot" } : {}),
        locate: ["Valid", "Bad\nnewline"],
      }).success,
    ).toBe(false);

    // MCP cleanMcpSchema preserves anyOf string | string[] + bounds + items
    const cleaned = mcpToolSchema(def.spec.params);
    expect(cleaned).not.toBeNull();
    expect(cleaned?.schema.properties?.locate).toEqual({
      anyOf: [
        {
          type: "string",
          minLength: 1,
          maxLength: 400,
        },
        {
          type: "array",
          minItems: 1,
          maxItems: 6,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 400,
          },
        },
      ],
    });
  }

  expect(
    stripComputerUseFields({
      annotate: false,
      locate: ["Search", "Play"],
      verify: "Is app open?",
    }),
  ).toEqual({ annotate: false });
});
