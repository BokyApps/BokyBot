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
  applyPatch,
  atomically,
  type Clock,
  compact,
  type Input,
  json,
  jsonOrNull,
  type Patch,
  parseInput,
  parseStored,
  readJson,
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
];

/**
 * DF-32: the brain as stored. A `harness` brain is kept as set (DF-57: a DF-32 `runtime` one
 * becomes the `harness` brain it names; DF-60's migration gave each stored one an account);
 * anything else is the `api` brain,
 * always rebuilt from `model` and `reasoningEffort` so the two can never disagree.
 */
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

/**
 * Bots. `get`, `list`, `update` and `delete` touch only the user's own bots.
 * `getVisible` and `listVisible` are the read-only view for chatting: the user's own
 * bots plus those explicitly shared with them (D-06), never archived. Bots are `personal` unless the protocol
 * default is overridden (it's the schema that decides, not this layer).
 *
 * `delete` alone would be refused by the foreign keys while a conversation, run, memory or
 * participant row names the bot: `bot.delete` (OB-66) removes those first, and the caller
 * checks the bot is theirs. `update` stamps `updatedAt` unless the patch sets it. A user's
 * `primary` bot (Boss, D-03) is set at `create` only and can't be archived.
 */
export function botsRepo(
  db: Database,
  now: Clock,
  /** DF-65: the owner's `sharing` switch; off, a shared bot is its owner's alone. */
  sharing: () => boolean = () => true,
) {
  const fromRow = (r: BotRow): Bot =>
    parseStored(
      Bot,
      "bot",
      r.id,
      compact({
        id: r.id,
        userId: r.user_id,
        name: r.name,
        avatar: r.avatar,
        instructions: r.instructions,
        personality:
          r.personality === null || r.personality === ""
            ? undefined
            : r.personality,
        model: readJson(r.model, "bot", r.id, "model"),
        modelPresetId: r.model_preset_id,
        reasoningEffort: r.reasoning_effort,
        capabilities: readJson(r.capabilities, "bot", r.id, "capabilities"),
        tools: readJson(r.tools, "bot", r.id, "tools"),
        skills: readJson(r.skills, "bot", r.id, "skills"),
        allowedDevices: readJson(
          r.allowed_devices,
          "bot",
          r.id,
          "allowed_devices",
        ),
        repos: readJson(r.repos, "bot", r.id, "repos"),
        visibility: r.visibility,
        sharedWith: readJson(r.shared_with, "bot", r.id, "shared_with") ?? [],
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        archivedAt: r.archived_at,
        ownerReadSince: r.owner_read_since,
        sharedMemory: r.shared_memory === 1 ? true : undefined,
        safetyPreset: r.safety_preset ?? undefined,
        sandbox: readJson(r.sandbox, "bot", r.id, "sandbox"),
        sandboxMigrated: r.sandbox_migrated === 1 ? true : undefined,
        untrustedModelAck: r.untrusted_model_ack ?? undefined,
        primary: r.is_primary === 1 ? true : undefined,
        // DF-57: a row from before the migration still reads as a `harness` brain.
        brain: legacyBrain(readJson(r.brain, "bot", r.id, "brain")),
        backupBrain: readJson(r.backup_brain, "bot", r.id, "backup_brain"),
        proactive: readJson(r.proactive, "bot", r.id, "proactive"),
      }),
    );

  const get = (userId: UserId, id: BotId): Bot | null => {
    const row = db
      .query<BotRow, [string, string]>(
        `SELECT id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos,
                visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox,
                sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive
         FROM bots WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromRow(row) : null;
  };

  const update = (userId: UserId, id: BotId, patch: BotPatch): Bot | null => {
    const current = get(userId, id);
    if (!current) return null;
    // D-03: Boss is required. `primary` itself isn't in MUTABLE, so nothing unsets it.
    if (current.primary && patch.archivedAt != null) {
      throw new StorageError("invalid_input", "bot.primary can't be archived");
    }
    const merged = applyPatch("bot", current, patch, MUTABLE);
    if (!("updatedAt" in patch)) merged.updatedAt = now();
    const next = parseInput(Bot, "bot", merged);
    db.query(
      `UPDATE bots SET name = ?, avatar = ?,
         instructions = ?, personality = ?, model = ?, model_preset_id = ?,
         tools = ?, skills = ?,
         allowed_devices = ?, repos = ?, visibility = ?, shared_with = ?, updated_at = ?, archived_at = ?, owner_read_since = ?,
         shared_memory = ?, safety_preset = ?, sandbox = ?, sandbox_migrated = ?,
         untrusted_model_ack = ?, reasoning_effort = ?, capabilities = ?, brain = ?, backup_brain = ?, proactive = ?
       WHERE id = ? AND user_id = ?`,
    ).run(
      next.name,
      next.avatar,
      next.instructions,
      next.personality ?? "",
      jsonOrNull(next.model),
      next.modelPresetId ?? null,
      json(next.tools),
      json(next.skills),
      json(next.allowedDevices),
      jsonOrNull(next.repos && next.repos.length > 0 ? next.repos : undefined),
      next.visibility,
      json(next.sharedWith ?? []),
      next.updatedAt,
      next.archivedAt ?? null,
      next.ownerReadSince ?? null,
      next.sharedMemory ? 1 : null,
      next.safetyPreset ?? null,
      json(next.sandbox),
      next.sandboxMigrated ? 1 : null,
      next.untrustedModelAck ?? null,
      next.reasoningEffort ?? null,
      jsonOrNull(next.capabilities),
      json(brainOf(next)),
      jsonOrNull(next.backupBrain),
      jsonOrNull(next.proactive),
      id,
      userId,
    );
    return get(userId, id);
  };

  return {
    create(userId: UserId, input: NewBot): Bot {
      const b = parseInput(Bot, "bot", { ...input, userId });
      db.query(
        `INSERT INTO bots (id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos,
                           visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox,
                           sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        b.id,
        b.userId,
        b.name,
        b.avatar,
        b.instructions,
        b.personality ?? "",
        jsonOrNull(b.model),
        b.modelPresetId ?? null,
        json(b.tools),
        json(b.skills),
        json(b.allowedDevices),
        jsonOrNull(b.repos && b.repos.length > 0 ? b.repos : undefined),
        b.visibility,
        json(b.sharedWith ?? []),
        b.createdAt,
        b.updatedAt,
        b.archivedAt ?? null,
        b.ownerReadSince ?? null,
        b.sharedMemory ? 1 : null,
        b.safetyPreset ?? null,
        json(b.sandbox),
        b.sandboxMigrated ? 1 : null,
        b.untrustedModelAck ?? null,
        b.primary ? 1 : null,
        b.reasoningEffort ?? null,
        jsonOrNull(b.capabilities),
        json(brainOf(b)),
        jsonOrNull(b.backupBrain),
        jsonOrNull(b.proactive),
      );
      return get(userId, b.id) as Bot;
    },

    get,

    /** The user's own bots, oldest first. Archived ones only with `includeArchived`. */
    list(userId: UserId, opts: { includeArchived?: boolean } = {}): Bot[] {
      return db
        .query<BotRow, [string, number]>(
          `SELECT id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos,
                  visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox,
                  sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive
           FROM bots WHERE user_id = ? AND (? = 1 OR archived_at IS NULL)
           ORDER BY created_at, id`,
        )
        .all(userId, opts.includeArchived ? 1 : 0)
        .map(fromRow);
    },

    update,

    /**
     * Removes a deleted device id from every bot's explicit `allowedDevices` list and
     * scoped `sandbox.paths`, returning the updated bots. Never widens `"all"` or `"host"`.
     */
    removeDevice(deviceId: DeviceId): Bot[] {
      return atomically(db, () => {
        const rows = db
          .query<BotRow, [string, string]>(
            `SELECT id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos,
                    visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox,
                    sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive
             FROM bots
             WHERE instr(allowed_devices, ?) > 0 OR instr(sandbox, ?) > 0`,
          )
          .all(deviceId, deviceId);
        const updated: Bot[] = [];
        for (const row of rows) {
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
          if (changed) {
            const next = update(bot.userId, bot.id, patch);
            if (next) updated.push(next);
          }
        }
        return updated;
      });
    },

    delete(userId: UserId, id: BotId): boolean {
      return (
        db
          .query("DELETE FROM bots WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },

    /**
     * OB-86: the user's own order for their bot list, top first. Per user, not per bot: a
     * shared bot sits wherever each person put it. A deleted bot's row goes with it.
     */
    order(userId: UserId): BotId[] {
      return db
        .query<{ bot_id: string }, [string]>(
          "SELECT bot_id FROM bot_order WHERE user_id = ? ORDER BY position",
        )
        .all(userId)
        .map((r) => r.bot_id as BotId);
    },

    /** OB-86: replaces the user's order. The caller has checked every id is visible. */
    setOrder(userId: UserId, botIds: readonly BotId[]): void {
      atomically(db, () => {
        db.query("DELETE FROM bot_order WHERE user_id = ?").run(userId);
        const insert = db.query(
          "INSERT INTO bot_order (user_id, bot_id, position) VALUES (?, ?, ?)",
        );
        botIds.forEach((id, position) => {
          insert.run(userId, id, position);
        });
      });
    },

    /** A bot the user may chat with: their own or a shared one, and not archived. */
    getVisible(userId: UserId, id: BotId): Bot | null {
      const row = db
        .query<BotRow, [string, string, number, string]>(
          `SELECT id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos,
                  visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox,
                  sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive
           FROM bots
           WHERE id = ? AND archived_at IS NULL AND (user_id = ? OR (? = 1 AND visibility = 'shared'
             AND EXISTS (SELECT 1 FROM users u WHERE u.id = bots.user_id AND u.disabled = 0)
             AND EXISTS (SELECT 1 FROM json_each(bots.shared_with) WHERE value = ?)))`,
        )
        .get(id, userId, sharing() ? 1 : 0, userId);
      return row ? fromRow(row) : null;
    },

    listVisible(userId: UserId): Bot[] {
      return db
        .query<BotRow, [string, number, string]>(
          `SELECT id, user_id, name, avatar, instructions, personality, model, model_preset_id, tools, skills, allowed_devices, repos,
                  visibility, shared_with, created_at, updated_at, archived_at, owner_read_since, shared_memory, safety_preset, sandbox,
                  sandbox_migrated, untrusted_model_ack, is_primary, reasoning_effort, capabilities, brain, backup_brain, proactive
           FROM bots
           WHERE archived_at IS NULL AND (user_id = ? OR (? = 1 AND visibility = 'shared'
             AND EXISTS (SELECT 1 FROM users u WHERE u.id = bots.user_id AND u.disabled = 0)
             AND EXISTS (SELECT 1 FROM json_each(bots.shared_with) WHERE value = ?)))
           ORDER BY created_at, id`,
        )
        .all(userId, sharing() ? 1 : 0, userId)
        .map(fromRow);
    },
  };
}

export type BotsRepo = ReturnType<typeof botsRepo>;
