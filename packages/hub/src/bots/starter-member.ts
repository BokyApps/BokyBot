/**
 * Per-user starter Primary (Boss) bot provisioning and backfill for member accounts.
 *
 * New member accounts created via Settings > Users or invite acceptance receive a private,
 * sandboxed starter Boss bot marked `primary: true` so every user starts with a personal
 * primary assistant right away. Hub owner accounts are intentionally left untouched so
 * fresh Hub onboarding (`bot.starters.create`) and existing owner setups stay intact.
 */
import {
  type Bot,
  type BotId,
  enabledModels,
  newId,
  RECOMMENDED_BOT_TOOLS,
  STARTER_BOT_PRESETS,
  type UserId,
} from "@bokybot/protocol";
import { apiProviderIdOf, brainAccess } from "../providers/brain-access.ts";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/event-stream.ts";
import { startConversation } from "./manage.ts";

const MEMBER_PRIMARY_EXTRA_TOOLS = [
  "subagent",
  "delegate",
  "order",
  "handoff",
  "device_facts",
] as const;

const MEMBER_PRIMARY_TOOLS: readonly string[] = [
  ...new Set([...RECOMMENDED_BOT_TOOLS, ...MEMBER_PRIMARY_EXTRA_TOOLS]),
];

function starterBossPreset() {
  return (
    STARTER_BOT_PRESETS.find((p) => p.id === "boss") ?? STARTER_BOT_PRESETS[0]
  );
}

/**
 * Picks an already-accessible API model for a newly seeded member primary bot (their own
 * usable provider first, then a shared API brain grant with at least one enabled model).
 * Returns `undefined` when no brain is available yet so the bot starts ready for the
 * user to pick a brain in Settings.
 */
function pickInitialMemberModel(
  storage: Pick<Storage, "providers"> & Partial<Pick<Storage, "brainShares">>,
  userId: UserId,
): Bot["model"] | undefined {
  for (const provider of storage.providers.listUsable(userId)) {
    const models = enabledModels(provider.models, provider.modelFilter);
    const first = models[0];
    if (first) return { providerId: provider.id, model: first };
  }
  const grants = storage.brainShares?.received(userId) ?? [];
  for (const grant of grants) {
    const providerId = apiProviderIdOf(grant.brainId);
    if (!providerId) continue;
    const access = brainAccess(storage, userId, providerId);
    const first = access?.models[0];
    if (first) return { providerId: access.provider.id, model: first };
  }
  return undefined;
}

/**
 * Ensures an enabled member account has a private primary bot (`is_primary = 1`).
 * Idempotent: returns the existing primary bot when present, and returns `null` for
 * owner accounts, unknown users, or disabled accounts.
 */
export function ensureMemberPrimaryBot(
  storage: Pick<Storage, "bots" | "users" | "providers"> &
    Partial<Pick<Storage, "brainShares">>,
  userId: UserId,
  now: () => number = Date.now,
): { bot: Bot; created: boolean } | null {
  const user = storage.users.get(userId);
  if (!user || user.disabled || user.role !== "member") return null;

  const existing = storage.bots.getPrimary(userId);
  if (existing) return { bot: existing, created: false };

  const preset = starterBossPreset();
  const at = now();
  const initialModel = pickInitialMemberModel(storage, userId);

  const created = storage.bots.create(userId, {
    id: newId("bot") as BotId,
    primary: true,
    name: preset?.name ?? "Boss",
    avatar: preset?.avatar ?? "preset:boss",
    instructions:
      preset?.instructions ??
      "You are Boss, the user's general-purpose personal assistant.",
    ...(initialModel ? { model: initialModel } : {}),
    tools: [...MEMBER_PRIMARY_TOOLS],
    skills: [],
    allowedDevices: [],
    visibility: "personal",
    sharedWith: [],
    sandbox: { mode: "sandboxed" },
    proactive: { mode: "follow_ups" },
    createdAt: at,
    updatedAt: at,
  });

  return { bot: created, created: true };
}

/**
 * Startup backfill: ensures every existing enabled member account without a primary bot
 * receives a starter Boss primary bot and an initial conversation with it.
 * Never modifies the Hub owner's bots or fresh-setup state.
 */
export function backfillMemberPrimaryBots(
  storage: Pick<Storage, "bots" | "conversations" | "providers" | "users"> &
    Partial<Pick<Storage, "brainShares">>,
  stream: Pick<EventStream, "commit">,
  ownerUserId: UserId,
  now: () => number = Date.now,
): number {
  let provisioned = 0;
  for (const user of storage.users.list(ownerUserId)) {
    if (user.disabled || user.role !== "member") continue;
    const ensured = ensureMemberPrimaryBot(storage, user.id, now);
    if (!ensured?.created) continue;
    provisioned += 1;
    stream.commit((emit) => {
      emit(user.id, { type: "bot.changed", data: { bot: ensured.bot } });
      startConversation(storage, emit, user.id, ensured.bot, now());
    });
  }
  return provisioned;
}
