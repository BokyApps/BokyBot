/**
 * OB-50: a bot's brain as the thing its native sessions are keyed to. A session survives a
 * new model or reasoning level on the same brain, but not a different harness account or API
 * provider: the CLI session (or the API conversation) never saw the turns made on the other.
 *
 * OB-89: there is no Hub default brain; a bot with nothing of its own has no brain. Both
 * the Settings save and the bot-authored `update_bot` compare this,
 * one implementation so they can never disagree (`bots/manage.ts`, `providers/manage.ts`).
 */
import {
  type BotBrain,
  brainId,
  type ModelPresetId,
  type ModelRef,
  normalizeBrain,
  type UserId,
} from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";

/** What this helper reads: for a preset bot, which provider it names. */
export interface BrainIdentityStorage {
  modelPresets?: Pick<Storage["modelPresets"], "getUsable">;
}

/** The fields that decide a bot's brain. A bot and a proposed patch both fit. */
export interface BrainFields {
  brain?: BotBrain | undefined;
  model?: ModelRef | undefined;
  modelPresetId?: ModelPresetId | undefined;
}

/**
 * The brain a run really uses, as its concrete identity: `harness:<runtime>:<account>`,
 * `api:<provider>`, or undefined when there is nothing to think with.
 *
 * A named model is resolved to its provider (DA-02: it wins over an inline model at run
 * time). A preset whose provider row is gone keeps an identity of its own, so a switch away
 * from it still drops its sessions.
 */
export function effectiveBrainId(
  storage: BrainIdentityStorage,
  userId: UserId,
  fields: BrainFields,
): string | undefined {
  const brain = fields.brain ? normalizeBrain(fields.brain) : undefined;
  // A harness brain wins over the model columns, as `harnessOf` in the run loop does.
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
