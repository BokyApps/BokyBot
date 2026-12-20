/** OB-50/OB-89: concrete identity for a bot's native session keying. */
import {
  type BotBrain,
  brainId,
  type ModelPresetId,
  type ModelRef,
  normalizeBrain,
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
}

export function effectiveBrainId(
  storage: BrainIdentityStorage,
  userId: UserId,
  fields: BrainFields,
): string | undefined {
  const brain = fields.brain ? normalizeBrain(fields.brain) : undefined;
  if (brain?.kind === "harness") return brainId(brain);
  if (fields.modelPresetId) {
    const preset = storage.modelPresets?.getUsable(
      userId,
      fields.modelPresetId,
    );
    return preset
      ? `api:${preset.providerId}`
      : `preset:${fields.modelPresetId}`;
  }
  if (fields.model) return `api:${fields.model.providerId}`;
  if (brain?.kind === "api" && brain.providerId)
    return `api:${brain.providerId}`;
  return undefined;
}
