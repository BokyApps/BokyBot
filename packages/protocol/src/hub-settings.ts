import { z } from "zod";

/**
 * DF-65 (scope cut, Sarel 2026-10-30): the owner's switches for the product areas that are
 * turned off for now. No stored value is off; `runtimeSandbox` (Codex and Claude Code in
 * their OS sandbox) has no stored value meaning on.
 */
export const HubFeature = z.enum([
  "sharing",
  "routines",
  "projects",
  "devices",
]);
export type HubFeature = z.infer<typeof HubFeature>;
export const HubSettingKey = z.enum([...HubFeature.options, "runtimeSandbox"]);
export type HubSettingKey = z.infer<typeof HubSettingKey>;
export const HubSettings = z.object({
  features: z.object({
    sharing: z.boolean(),
    routines: z.boolean(),
    projects: z.boolean(),
    devices: z.boolean(),
  }),
  runtimeSandbox: z.boolean(),
});
export type HubSettings = z.infer<typeof HubSettings>;
