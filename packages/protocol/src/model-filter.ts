import { z } from "zod";
import { hasControlChars, LIMITS } from "./common.ts";

export const ModelFilter = z.object({
  mode: z.enum(["all_except", "only"]),
  ids: z
    .array(
      z
        .string()
        .min(1)
        .max(LIMITS.name)
        .refine((s) => !hasControlChars(s)),
    )
    .max(1024),
});
export type ModelFilter = z.infer<typeof ModelFilter>;

export function modelEnabled(model: string, filter?: ModelFilter): boolean {
  return (
    !filter ||
    (filter.mode === "only"
      ? filter.ids.includes(model)
      : !filter.ids.includes(model))
  );
}

export function enabledModels(
  models: readonly string[],
  filter?: ModelFilter,
): string[] {
  return models.filter((model) => modelEnabled(model, filter));
}

export function defaultModelFilter(
  models: readonly string[],
  inUse: readonly string[] = [],
): ModelFilter {
  return models.length <= 30
    ? { mode: "all_except", ids: [] }
    : { mode: "only", ids: [...new Set(inUse)] };
}
