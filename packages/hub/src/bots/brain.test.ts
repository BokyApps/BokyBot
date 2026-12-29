import { describe, expect, test } from "bun:test";
import type {
  Bot,
  BotBrain,
  BotId,
  ModelPresetId,
  ProviderId,
  UserId,
} from "@bokybot/protocol";
import {
  effectivePrimaryBrain,
  resolveBackupBrainCandidate,
} from "../agent/error-recovery.ts";
import { resolvePrimaryBrainForGuardrail } from "../projects/brain-override.ts";
import { effectiveBrainId, resolvePrimaryBrain } from "./brain.ts";

const OWNER = "usr_owner000000000000000001" as UserId;
const LEGACY_PROVIDER = "prv_legacy0000000000000001" as ProviderId;
const PRESET_PROVIDER = "prv_preset0000000000000001" as ProviderId;
const BACKUP_PROVIDER = "prv_backup0000000000000001" as ProviderId;
const PRESET_ID = "prs_canonical0000000000001" as ModelPresetId;

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot_primary000000000000001" as BotId,
    userId: OWNER,
    name: "Primary Test Bot",
    avatar: "preset:assistant",
    instructions: "Help the user.",
    tools: [],
    skills: [],
    allowedDevices: "all",
    sandbox: { mode: "sandboxed" },
    visibility: "personal",
    sharedWith: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("canonical primary brain resolution across session keying, guardrails, and failover", () => {
  test("session keying, guardrails, and failover all agree on preset when both modelPresetId and legacy model are set", () => {
    const presetBrain: BotBrain = {
      kind: "api",
      providerId: PRESET_PROVIDER,
      model: "preset/model-v2",
    };
    const backupBrain: BotBrain = {
      kind: "api",
      providerId: BACKUP_PROVIDER,
      model: "backup/model-v1",
    };
    const bot = makeBot({
      brain: {
        kind: "api",
        providerId: LEGACY_PROVIDER,
        model: "legacy/model-v1",
      },
      model: {
        providerId: LEGACY_PROVIDER,
        model: "legacy/model-v1",
      },
      modelPresetId: PRESET_ID,
      reasoningEffort: "low",
      backupBrain: presetBrain,
    });

    const resolvePreset = (b: Bot) =>
      b.modelPresetId === PRESET_ID ? presetBrain : undefined;

    const storage = {
      modelPresets: {
        getUsable: (_u: UserId, id: ModelPresetId) =>
          id === PRESET_ID
            ? ({
                id: PRESET_ID,
                userId: OWNER,
                name: "Preset",
                providerId: PRESET_PROVIDER,
                model: "preset/model-v2",
                scope: "user",
                createdAt: 1_000,
              } as const)
            : null,
      },
    };

    const expectedPrimary: BotBrain = {
      kind: "api",
      providerId: PRESET_PROVIDER,
      model: "preset/model-v2",
      reasoning: "low",
    };

    // 1. Canonical helper & backward-compatible effectivePrimaryBrain agree.
    expect(resolvePrimaryBrain(bot, () => resolvePreset(bot))).toEqual(
      expectedPrimary,
    );
    expect(effectivePrimaryBrain(bot, resolvePreset)).toEqual(expectedPrimary);

    // 2. Session keying agrees on the preset provider (not legacy model provider).
    expect(effectiveBrainId(storage, OWNER, bot)).toBe(
      `api:${PRESET_PROVIDER}`,
    );

    // 3. Guardrail resolution agrees on the preset brain (including inherited reasoning).
    expect(resolvePrimaryBrainForGuardrail(bot, resolvePreset)).toEqual(
      expectedPrimary,
    );

    // 4. Backup failover recognizes the preset brain as primary/current and skips it,
    //    falling through to Hub default backup instead of selecting the preset brain again.
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => backupBrain,
          resolvePresetBrain: resolvePreset,
          canUseApiBrain: () => true,
        },
        OWNER,
        bot,
        undefined,
      ),
    ).toEqual(backupBrain);
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => backupBrain,
          resolvePresetBrain: resolvePreset,
          canUseApiBrain: () => true,
        },
        OWNER,
        bot,
        effectivePrimaryBrain(bot),
      ),
    ).toEqual(backupBrain);
  });
});
