import type { Database } from "bun:sqlite";
import {
  Bot,
  type BotBrain,
  type BotId,
  type DeviceId,
  normalizeBrain,
  type UserId,
} from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import {
  atomically,
  type Bind,
  type Clock,
  compact,
  flagBit,
  fromFlagBit,
  type Input,
  json,
  jsonOrNull,
  type Patch,
  parseInput,
  patchEntity,
  rowMapper,
} from "./util.ts";

interface BotRow {
  id: string;
  user_id: string;
  name: string;
  avatar: string;
  instructions: string;
  personality: string | null;
  model: string | null;
  model_preset_id: string | null;
  tools: string;
  skills: string;
  allowed_devices: string;
  repos: string | null;
  visibility: string;
  shared_with: string | null;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  owner_read_since: number | null;
  shared_memory: number | null;
  safety_preset: string | null;
  sandbox: string | null;
  sandbox_migrated: number | null;
  untrusted_model_ack: string | null;
  is_primary: number | null;
  reasoning_effort: string | null;
  capabilities: string | null;
  brain: string | null;
  backup_brain: string | null;
  proactive: string | null;
  shared_devices: string | null;
  allow_subtask_models: number | null;
  allow_other_brains: number | null;
}

export type NewBot = Omit<Input<typeof Bot>, "id" | "userId"> & { id: BotId };
export type BotPatch = Patch<
  Bot,
  | "name"
  | "avatar"
  | "instructions"
  | "personality"
  | "model"
  | "modelPresetId"
  | "capabilities"
  | "reasoningEffort"
  | "tools"
  | "skills"
  | "allowedDevices"
  | "repos"
  | "visibility"
  | "sharedWith"
  | "sharedDevices"
  | "updatedAt"
  | "archivedAt"
  | "ownerReadSince"
  | "sharedMemory"
  | "safetyPreset"
  | "sandbox"
  | "sandboxMigrated"
  | "untrustedModelAck"
  | "brain"
  | "backupBrain"
  | "proactive"
  | "allowSubtaskModels"
  | "allowOtherBrains"
>;
const MUTABLE = [
  "name",
  "avatar",
  "instructions",
  "personality",
  "model",
  "modelPresetId",
  "reasoningEffort",
  "capabilities",
  "tools",
  "skills",
  "allowedDevices",
  "repos",
  "visibility",
  "sharedWith",
  "sharedDevices",
  "updatedAt",
  "archivedAt",
  "ownerReadSince",
  "sharedMemory",
  "safetyPreset",
  "sandbox",
  "sandboxMigrated",
  "untrustedModelAck",
  "brain",
  "backupBrain",
  "proactive",
  "allowSubtaskModels",
  "allowOtherBrains",
];

const legacyBrain = (stored: unknown): unknown =>
  stored &&
  typeof stored === "object" &&
  (stored as { kind?: unknown }).kind === "runtime"
    ? normalizeBrain(stored as BotBrain)
    : stored;

const brainOf = (b: Bot): BotBrain =>
  b.brain && b.brain.kind !== "api"
    ? normalizeBrain(b.brain)
    : {
        kind: "api",
        ...(b.model
          ? { providerId: b.model.providerId, model: b.model.model }
          : {}),
        ...(b.reasoningEffort ? { reasoning: b.reasoningEffort } : {}),
      };

const normalizeStoredBot = (b: Bot): Bot =>
  compact({
    ...b,
    personality: b.personality ? b.personality : undefined,
    repos: b.repos && b.repos.length > 0 ? b.repos : undefined,
    sharedMemory: b.sharedMemory ? true : undefined,
    sandboxMigrated: b.sandboxMigrated ? true : undefined,
    primary: b.primary ? true : undefined,
    sharedWith: b.sharedWith ?? [],
    sharedDevices: b.sharedDevices ? [...new Set(b.sharedDevices)] : undefined,
    allowSubtaskModels: b.allowSubtaskModels ? true : undefined,
    allowOtherBrains: b.allowOtherBrains ? true : undefined,
    brain: brainOf(b),
  }) as Bot;

export function botsRepo(
  db: Database,
  now: Clock,
  sharing: () => boolean = () => true,
) {
  const fromRow = rowMapper<BotRow, Bot>(
    Bot,
    "bot",
    (r) => r.id,
    (r, j) => ({
      id: r.id,
      userId: r.user_id,
      name: r.name,
      avatar: r.avatar,
      instructions: r.instructions,
      personality:
        r.personality === null || r.personality === ""
          ? undefined
          : r.personality,
      model: j("model", r.model),
      modelPresetId: r.model_preset_id,
      reasoningEffort: r.reasoning_effort,
      capabilities: j("capabilities", r.capabilities),
      tools: j("tools", r.tools),
      skills: j("skills", r.skills),
      allowedDevices: j("allowed_devices", r.allowed_devices),
      repos: j("repos", r.repos),
      visibility: r.visibility,
      sharedWith: j("shared_with", r.shared_with) ?? [],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      archivedAt: r.archived_at,
      ownerReadSince: r.owner_read_since,
      sharedMemory: fromFlagBit(r.shared_memory),
      safetyPreset: r.safety_preset ?? undefined,
      sandbox: j("sandbox", r.sandbox),
      sandboxMigrated: fromFlagBit(r.sandbox_migrated),
      untrustedModelAck: r.untrusted_model_ack ?? undefined,
      primary: fromFlagBit(r.is_primary),
      brain: legacyBrain(j("brain", r.brain)),
      backupBrain: j("backup_brain", r.backup_brain),
      proactive: j("proactive", r.proactive),
      sharedDevices: j("shared_devices", r.shared_devices) ?? undefined,
      allowSubtaskModels: fromFlagBit(r.allow_subtask_models),
      allowOtherBrains: fromFlagBit(r.allow_other_brains),
    }),
  );

  const qGet = db.query<BotRow, [string, string]>(
    `SELECT id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos, visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox, sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive, shared_devices, allow_subtask_models, allow_other_brains FROM bots WHERE id = ? AND user_id = ?`,
  );
  const qOwnerOf = db.query<{ user_id: string }, [string]>(
    "SELECT user_id FROM bots WHERE id = ?",
  );
  const qUpdate = db.query<void, Bind[]>(
    `UPDATE bots SET name = ?, avatar = ?, instructions = ?, personality = ?, model = ?,
       model_preset_id = ?, tools = ?, skills = ?, allowed_devices = ?, repos = ?,
       visibility = ?, shared_with = ?, updated_at = ?, archived_at = ?, owner_read_since = ?,
       shared_memory = ?, safety_preset = ?, sandbox = ?, sandbox_migrated = ?,
       untrusted_model_ack = ?, reasoning_effort = ?, capabilities = ?, brain = ?,
       backup_brain = ?, proactive = ?, shared_devices = ?, allow_subtask_models = ?, allow_other_brains = ?
     WHERE id = ? AND user_id = ?`,
  );
  const qInsert = db.query<void, Bind[]>(
    `INSERT INTO bots (id, user_id, created_at, is_primary, name, avatar, instructions, personality, model, model_preset_id,
       tools, skills, allowed_devices, repos, visibility, shared_with, updated_at, archived_at, owner_read_since,
       shared_memory, safety_preset, sandbox, sandbox_migrated, untrusted_model_ack, reasoning_effort, capabilities,
       brain, backup_brain, proactive, shared_devices, allow_subtask_models, allow_other_brains)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qList = db.query<BotRow, [string, number]>(
    `SELECT id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos, visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox, sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive, shared_devices, allow_subtask_models, allow_other_brains FROM bots WHERE user_id = ? AND (? = 1 OR archived_at IS NULL) ORDER BY created_at, id`,
  );
  const qWithDevice = db.query<BotRow, [string, string, string]>(
    `SELECT id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos, visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox, sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive, shared_devices, allow_subtask_models, allow_other_brains FROM bots
     WHERE instr(allowed_devices, ?) > 0 OR instr(sandbox, ?) > 0
       OR instr(COALESCE(shared_devices, ''), ?) > 0`,
  );
  const qDelete = db.query<void, [string, string]>(
    "DELETE FROM bots WHERE id = ? AND user_id = ?",
  );
  const qPrimary = db.query<BotRow, [string]>(
    `SELECT id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos, visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox, sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive, shared_devices, allow_subtask_models, allow_other_brains FROM bots WHERE user_id = ? AND is_primary = 1 AND archived_at IS NULL LIMIT 1`,
  );
  const qClearPrimary = db.query<void, [number, string]>(
    "UPDATE bots SET is_primary = NULL, updated_at = ? WHERE user_id = ? AND is_primary = 1",
  );
  const qMarkPrimary = db.query<void, [number, string, string]>(
    "UPDATE bots SET is_primary = 1, updated_at = ? WHERE id = ? AND user_id = ? AND archived_at IS NULL",
  );
  const qOrder = db.query<{ bot_id: string }, [string]>(
    "SELECT bot_id FROM bot_order WHERE user_id = ? ORDER BY position",
  );
  const qClearOrder = db.query<void, [string]>(
    "DELETE FROM bot_order WHERE user_id = ?",
  );
  const qInsertOrder = db.query<void, [string, string, number]>(
    "INSERT INTO bot_order (user_id, bot_id, position) VALUES (?, ?, ?)",
  );
  const qGetVisible = db.query<BotRow, [string, string, number, string]>(
    `SELECT id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos, visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox, sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive, shared_devices, allow_subtask_models, allow_other_brains FROM bots
     WHERE id = ? AND archived_at IS NULL AND (user_id = ? OR (? = 1 AND visibility = 'shared'
       AND EXISTS (SELECT 1 FROM users u WHERE u.id = bots.user_id AND u.disabled = 0)
       AND EXISTS (SELECT 1 FROM json_each(bots.shared_with) WHERE value = ?)))`,
  );
  const qListVisible = db.query<BotRow, [string, number, string]>(
    `SELECT id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos, visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox, sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive, shared_devices, allow_subtask_models, allow_other_brains FROM bots
     WHERE archived_at IS NULL AND (user_id = ? OR (? = 1 AND visibility = 'shared'
       AND EXISTS (SELECT 1 FROM users u WHERE u.id = bots.user_id AND u.disabled = 0)
       AND EXISTS (SELECT 1 FROM json_each(bots.shared_with) WHERE value = ?)))
     ORDER BY created_at, id`,
  );

  const botArgs = (b: Bot): Bind[] => [
    b.name,
    b.avatar,
    b.instructions,
    b.personality ?? "",
    jsonOrNull(b.model),
    b.modelPresetId ?? null,
    json(b.tools),
    json(b.skills),
    json(b.allowedDevices),
    jsonOrNull(b.repos),
    b.visibility,
    json(b.sharedWith ?? []),
    b.updatedAt,
    b.archivedAt ?? null,
    b.ownerReadSince ?? null,
    flagBit(b.sharedMemory),
    b.safetyPreset ?? null,
    json(b.sandbox),
    flagBit(b.sandboxMigrated),
    b.untrustedModelAck ?? null,
    b.reasoningEffort ?? null,
    jsonOrNull(b.capabilities),
    json(b.brain),
    jsonOrNull(b.backupBrain),
    jsonOrNull(b.proactive),
    jsonOrNull(b.sharedDevices),
    flagBit(b.allowSubtaskModels),
    flagBit(b.allowOtherBrains),
  ];

  const get = (userId: UserId, id: BotId): Bot | null => {
    const row = qGet.get(id, userId);
    return row ? fromRow(row) : null;
  };

  const update = (userId: UserId, id: BotId, patch: BotPatch): Bot | null => {
    const current = get(userId, id);
    if (!current) return null;
    if (current.primary && patch.archivedAt != null) {
      throw new StorageError("invalid_input", "bot.primary can't be archived");
    }
    const next = patchEntity("bot", Bot, current, patch, MUTABLE, (merged) => {
      if (!("updatedAt" in patch)) merged.updatedAt = now();
    });
    if (!next) return null;
    const norm = normalizeStoredBot(next);
    qUpdate.run(...botArgs(norm), id, userId);
    return norm;
  };

  return {
    create(userId: UserId, input: NewBot): Bot {
      const b = normalizeStoredBot(
        parseInput(Bot, "bot", { ...input, userId }),
      );
      qInsert.run(
        b.id,
        b.userId,
        b.createdAt,
        flagBit(b.primary),
        ...botArgs(b),
      );
      return b;
    },

    get,

    /** Whose bot this is. Hub-internal: it says nothing about who may see the bot. */
    ownerOf: (id: BotId): UserId | null =>
      (qOwnerOf.get(id)?.user_id as UserId | undefined) ?? null,

    list(userId: UserId, opts: { includeArchived?: boolean } = {}): Bot[] {
      return qList.all(userId, opts.includeArchived ? 1 : 0).map(fromRow);
    },

    update,

    removeDevice(deviceId: DeviceId): Bot[] {
      return atomically(db, () => {
        const updated: Bot[] = [];
        for (const row of qWithDevice.all(deviceId, deviceId, deviceId)) {
          const bot = fromRow(row);
          const patch: BotPatch = {};
          let changed = false;
          if (
            Array.isArray(bot.allowedDevices) &&
            bot.allowedDevices.includes(deviceId)
          ) {
            patch.allowedDevices = bot.allowedDevices.filter(
              (d) => d !== deviceId,
            );
            changed = true;
          }
          if (
            bot.sandbox.mode === "scoped" &&
            bot.sandbox.paths.some((p) => p.device === deviceId)
          ) {
            patch.sandbox = {
              ...bot.sandbox,
              paths: bot.sandbox.paths.filter((p) => p.device !== deviceId),
            };
            changed = true;
          }
          if (bot.sharedDevices?.includes(deviceId)) {
            patch.sharedDevices = bot.sharedDevices.filter(
              (d) => d !== deviceId,
            );
            changed = true;
          }
          if (changed) {
            const next = update(bot.userId, bot.id, patch);
            if (next) updated.push(next);
          }
        }
        return updated;
      });
    },

    delete(userId: UserId, id: BotId): boolean {
      return qDelete.run(id, userId).changes > 0;
    },

    getPrimary(userId: UserId): Bot | null {
      const row = qPrimary.get(userId);
      return row ? fromRow(row) : null;
    },

    /**
     * Atomically transfers the per-user primary designation (`is_primary = 1`) to `id`.
     * Clears the previous primary row first so the unique partial index `idx_bots_primary`
     * is never violated. Returns `null` if `id` does not exist, belongs to another user,
     * or is archived.
     */
    setPrimary(
      userId: UserId,
      id: BotId,
    ): { previous: Bot | null; current: Bot } | null {
      return atomically(db, () => {
        const target = get(userId, id);
        if (!target || target.archivedAt !== undefined) return null;
        const prevRow = qPrimary.get(userId);
        const prevId = prevRow ? (prevRow.id as BotId) : null;
        if (prevId === id) {
          return { previous: null, current: target };
        }
        const at = now();
        qClearPrimary.run(at, userId);
        qMarkPrimary.run(at, id, userId);
        const previous = prevId ? get(userId, prevId) : null;
        const current = get(userId, id);
        if (!current) return null;
        return { previous, current };
      });
    },

    order(userId: UserId): BotId[] {
      return qOrder.all(userId).map((r) => r.bot_id as BotId);
    },

    setOrder(userId: UserId, botIds: readonly BotId[]): void {
      atomically(db, () => {
        qClearOrder.run(userId);
        botIds.forEach((id, position) => {
          qInsertOrder.run(userId, id, position);
        });
      });
    },

    getVisible(userId: UserId, id: BotId): Bot | null {
      const row = qGetVisible.get(id, userId, sharing() ? 1 : 0, userId);
      return row ? fromRow(row) : null;
    },

    listVisible(userId: UserId): Bot[] {
      return qListVisible.all(userId, sharing() ? 1 : 0, userId).map(fromRow);
    },
  };
}

export type BotsRepo = ReturnType<typeof botsRepo>;
