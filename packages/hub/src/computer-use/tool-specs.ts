/**
 * Augments Hub-side `DEVICE_TOOLS` definitions for `gui_mouse`, `gui_keyboard`, `gui_screenshot`,
 * and `desktop` with optional semantic fields (`target`, `toTarget`, `locate`, `verify`) in BOTH
 * the JSON schema (`spec.params`) AND the Zod validation schema (`params`).
 *
 * All Hub-only fields are stripped inside `packages/hub/src/agent/dispatch/computer-use-dispatch.ts`
 * strictly AFTER `ctx.authorize(...)` succeeds and BEFORE `ctx.router.call(...)`, so nodes never
 * receive unknown arguments.
 */
import { ComputerUseTargetSchema, type ToolDef } from "@bokybot/protocol";
import { z } from "zod";

export const MAX_LOCATE_TARGETS = 6;

export const ComputerUseLocateSchema = z.union([
  ComputerUseTargetSchema,
  z.array(ComputerUseTargetSchema).min(1).max(MAX_LOCATE_TARGETS),
]);

const TARGET_ZOD = ComputerUseTargetSchema.optional().describe(
  "Semantic description of the UI element to target (resolved automatically by the Computer Use brain after authorization). Omit if passing ref or x/y.",
);

const TO_TARGET_ZOD = ComputerUseTargetSchema.optional().describe(
  "Semantic description of the drag destination element (resolved automatically by the Computer Use brain).",
);

const LOCATE_ZOD = ComputerUseLocateSchema.optional().describe(
  "Optional semantic description (or array of 1..6 descriptions) to locate on the captured screenshot and return coordinates/ref.",
);

const VERIFY_ZOD = ComputerUseTargetSchema.optional().describe(
  "Optional visual yes/no check to evaluate on the captured screenshot.",
);

const TARGET_PROP = {
  type: "string",
  minLength: 1,
  maxLength: 400,
  description:
    "Semantic description of the UI element to target (resolved automatically by the Computer Use brain after authorization). Omit if passing ref or x/y.",
};

const TO_TARGET_PROP = {
  type: "string",
  minLength: 1,
  maxLength: 400,
  description:
    "Semantic description of the drag destination element (resolved automatically by the Computer Use brain).",
};

const LOCATE_PROP = {
  anyOf: [
    {
      type: "string",
      minLength: 1,
      maxLength: 400,
    },
    {
      type: "array",
      minItems: 1,
      maxItems: MAX_LOCATE_TARGETS,
      items: {
        type: "string",
        minLength: 1,
        maxLength: 400,
      },
    },
  ],
  description:
    "Optional semantic description (or array of 1..6 descriptions) to locate on the captured screenshot and return coordinates/ref.",
};

const VERIFY_PROP = {
  type: "string",
  minLength: 1,
  maxLength: 400,
  description:
    "Optional visual yes/no check to evaluate on the captured screenshot.",
};

export function augmentComputerUseToolDefs(
  defs: readonly ToolDef[],
): ToolDef[] {
  return defs.map((def) => {
    const name = def.spec.name;
    if (
      name !== "gui_mouse" &&
      name !== "gui_keyboard" &&
      name !== "gui_screenshot" &&
      name !== "desktop"
    ) {
      return def;
    }
    const props = { ...def.spec.params.properties };
    let nextParams: ToolDef["params"] = def.params;
    if (name === "gui_mouse") {
      props.target = TARGET_PROP;
      props.toTarget = TO_TARGET_PROP;
      nextParams = def.params.extend({
        target: TARGET_ZOD,
        toTarget: TO_TARGET_ZOD,
      }) as unknown as ToolDef["params"];
    } else if (name === "gui_keyboard") {
      props.target = TARGET_PROP;
      nextParams = def.params.extend({
        target: TARGET_ZOD,
      }) as unknown as ToolDef["params"];
    } else if (name === "gui_screenshot") {
      props.locate = LOCATE_PROP;
      props.verify = VERIFY_PROP;
      nextParams = def.params.extend({
        locate: LOCATE_ZOD,
        verify: VERIFY_ZOD,
      }) as unknown as ToolDef["params"];
    } else if (name === "desktop") {
      props.target = TARGET_PROP;
      props.locate = LOCATE_PROP;
      props.verify = VERIFY_PROP;
      nextParams = def.params.extend({
        target: TARGET_ZOD,
        locate: LOCATE_ZOD,
        verify: VERIFY_ZOD,
      }) as unknown as ToolDef["params"];
    }
    return {
      spec: {
        ...def.spec,
        params: {
          ...def.spec.params,
          properties: props,
        },
      },
      params: nextParams,
    };
  });
}

export const HUB_ONLY_COMPUTER_USE_FIELDS = [
  "target",
  "toTarget",
  "locate",
  "verify",
] as const;

export function stripComputerUseFields(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (
      k === "target" ||
      k === "toTarget" ||
      k === "locate" ||
      k === "verify"
    ) {
      continue;
    }
    out[k] = v;
  }
  return out;
}
