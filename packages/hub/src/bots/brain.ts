/** OB-50/OB-89: concrete primary brain & native session keying helpers. */
import {
  type BotBrain,
  brainId,
  type ModelPresetId,
  type ModelRef,
  normalizeBrain,
  type ReasoningEffort,
  type UserId,
} from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";

export interface BrainIdentityStorage {
  modelPresets?: Pick<Storage["modelPresets"], "getUsable">;
}

export interface BrainFields {
  brain?: BotBrain | undefined;
  model?: ModelRef | undefined;
  modelPresetId?: ModelPresetId | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
}

/**
 * Canonical primary-brain resolution shared across session keying, guardrails,
 * and backup failover.
 *
 * Precedence:
 * 1. Explicit harness brain (`brain.kind === "harness"`).
 * 2. Model preset (`modelPresetId`), when resolved via `resolvePreset`, taking
 *    precedence over legacy `model` and API `brain` fields (inheriting reasoning
 *    if the preset does not declare one).
 * 3. Explicit API brain (`brain.kind === "api"`), merging legacy `model` /
 *    `reasoningEffort` only when the provider matches or is unset.
 * 4. Legacy `model` + `reasoningEffort`.
 */
export function resolvePrimaryBrain(
  fields: BrainFields,
  resolvePreset?: () => BotBrain | undefined,
): BotBrain | undefined {
  const brain = fields.brain ? normalizeBrain(fields.brain) : undefined;
  if (brain?.kind === "harness") return brain;

  const inheritedReasoning =
    (brain?.kind === "api" ? brain.reasoning : undefined) ??
    fields.reasoningEffort;

  if (fields.modelPresetId && resolvePreset) {
    const rawPreset = resolvePreset();
    if (rawPreset) {
      const preset = normalizeBrain(rawPreset);
      if (
        preset.kind === "api" &&
        preset.reasoning === undefined &&
        inheritedReasoning
      ) {
        return { ...preset, reasoning: inheritedReasoning };
      }
      return preset;
    }
  }

  if (brain?.kind === "api") {
    const sameProvider =
      !brain.providerId || brain.providerId === fields.model?.providerId;
    const providerId = brain.providerId ?? fields.model?.providerId;
    const model =
      brain.model ?? (sameProvider ? fields.model?.model : undefined);
    const reasoning =
      brain.reasoning ?? (sameProvider ? fields.reasoningEffort : undefined);
    return {
      kind: "api",
      ...(providerId ? { providerId } : {}),
      ...(model ? { model } : {}),
      ...(reasoning ? { reasoning } : {}),
    };
  }

  if (fields.model) {
    return {
      kind: "api",
      providerId: fields.model.providerId,
      model: fields.model.model,
      ...(fields.reasoningEffort ? { reasoning: fields.reasoningEffort } : {}),
    };
  }

  return undefined;
}

export function effectiveBrainId(
  storage: BrainIdentityStorage,
  userId: UserId,
  fields: BrainFields,
): string | undefined {
  let presetUnresolved = false;
  const primary = resolvePrimaryBrain(fields, () => {
    if (!fields.modelPresetId) return undefined;
    const preset = storage.modelPresets?.getUsable(
      userId,
      fields.modelPresetId,
    );
    if (!preset) {
      presetUnresolved = true;
      return undefined;
    }
    return {
      kind: "api",
      providerId: preset.providerId,
      model: preset.model,
    };
  });
  if (primary?.kind === "harness") return brainId(primary);
  if (presetUnresolved && fields.modelPresetId) {
    return `preset:${fields.modelPresetId}`;
  }
  if (primary?.kind === "api" && primary.providerId) {
    return `api:${primary.providerId}`;
  }
  return undefined;
}
