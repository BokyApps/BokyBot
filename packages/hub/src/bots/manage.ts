/**
 * H-20/OB-01/SB-02: bot management RPCs (`bot.list`, `bot.create`, `bot.update`,
 * `bot.delete`, `bot.starters.create`, `bot.reorder`, `tool.catalog`) and `BotAuthoring`.
 * Every enabled user manages their own bots; starter bots and bot authoring stay with the Hub owner.
 */
import {
  type Bot,
  type BotBrain,
  type BotFields,
  type BotId,
  type BotPermissionGrant,
  type BotProactive,
  type BotRepoAccess,
  type BotSandbox,
  ClientToHub,
  type Conversation,
  type ConversationId,
  capabilitySelectionSource,
  type DeviceId,
  ErrorCode,
  evaluateBotTosSharingTransition,
  formatTosBanRiskMessage,
  type GitAccountId,
  type GitProviderKind,
  hasControlChars,
  isDecisionModel,
  isOpenRouterDecisionModel,
  LIMITS,
  ManagedRuntimeId,
  type ModelPresetId,
  type ModelRef,
  newId,
  normalizeBrain,
  type ProviderId,
  type ReasoningEffort,
  RpcError,
  type RunId,
  resolveRecommendedBotTools,
  type SandboxPath,
  STARTER_BOT_PRESETS,
  sandboxPathRefusal,
  TOS_BAN_RISK_ERROR_CODE,
  type TosBanRiskErrorData,
  type UserId,
} from "@bokybot/protocol";
import type { z } from "zod";
import { brainFieldsChanged, storeBrainBoundaries } from "../agent/boundary.ts";
import {
  HUB_OWNER_TOOLS,
  isForbiddenJitTool,
} from "../approvals/permission-policy.ts";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import { isSharedWithUser } from "../providers/brain-access.ts";
import {
  checkBotModel,
  checkModelPreset,
  sharedBrainOnSharedBot,
} from "../providers/manage.ts";
import { isTimeZone } from "../routines/cron.ts";
import { assertEnabledUser, ownsAccount } from "../runtimes/account-access.ts";
import type { Storage } from "../storage/index.ts";
import { widerRepoPermission } from "../storage/permission-grants.ts";
import type { Emit, EventStream } from "../stream/event-stream.ts";
import { effectiveBrainId } from "./brain.ts";
import { recipientBotView } from "./inherited-devices.ts";
import { BOT_AUTHORING_TOOLS } from "./tools.ts";

export const MAX_BOTS = 64;
export const MCP_NAME = /^mcp_[a-z][a-z0-9]{0,15}(?:_[a-z0-9_]{1,46})?$/;

const SANDBOX_RANK = { sandboxed: 0, scoped: 1, host: 2 } as const;
const SANDBOXED: BotSandbox = { mode: "sandboxed" };
const ACCESS_LABEL: Record<BotSandbox["mode"], string> = {
  sandboxed: "Sandboxed",
  scoped: "Folders",
  host: "Full access",
};

const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
const invalid = (m: string) => new RpcError(ErrorCode.InvalidParams, m);

/** The audit form of a bot's inherited-device scope (bounded to fit an audit row). */
const shareScopeDetail = (bot: Pick<Bot, "sharedDevices">) =>
  bot.sharedDevices
    ? {
        sharedDevices: bot.sharedDevices.slice(0, 32),
        sharedDeviceCount: bot.sharedDevices.length,
      }
    : { sharedDevices: "inherit" as const };
const pathsOf = (s: BotSandbox): SandboxPath[] =>
  s.mode === "scoped" ? s.paths : [];

function normalizeProactive(
  p: BotProactive | null | undefined,
): BotProactive | null | undefined {
  if (p === undefined) return undefined;
  if (p === null || p.mode === "off") return null;
  return {
    mode: p.mode,
    ...(p.checkInIntervalMinutes !== undefined
      ? { checkInIntervalMinutes: p.checkInIntervalMinutes }
      : {}),
    ...(p.maxPerDay !== undefined ? { maxPerDay: p.maxPerDay } : {}),
    ...(p.quietHoursStart !== undefined && p.quietHoursEnd !== undefined
      ? { quietHoursStart: p.quietHoursStart, quietHoursEnd: p.quietHoursEnd }
      : {}),
    ...(p.timezone ? { timezone: p.timezone } : {}),
    ...(p.guidance && p.guidance.length > 0 ? { guidance: p.guidance } : {}),
  };
}

function validateProactive(p: BotProactive | null | undefined): void {
  if (!p) return;
  if ((p.quietHoursStart !== undefined) !== (p.quietHoursEnd !== undefined)) {
    throw invalid(
      "proactive: quietHoursStart and quietHoursEnd must be set together",
    );
  }
  if (p.timezone && !isTimeZone(p.timezone)) {
    throw invalid("proactive: not a known IANA timezone");
  }
  if (
    p.guidance !== undefined &&
    hasControlChars(p.guidance.replace(/[\t\n\r]/g, ""))
  ) {
    throw invalid("proactive: guidance may not contain control characters");
  }
}

export interface BotManagerOptions {
  storage: Pick<
    Storage,
    | "db"
    | "approvals"
    | "audit"
    | "bots"
    | "conversations"
    | "devices"
    | "memories"
    | "messages"
    | "modelPresets"
    | "providers"
    | "runs"
    | "runtimeAccounts"
    | "runtimeSessions"
    | "runtimeSettings"
    | "users"
  > &
    Partial<Pick<Storage, "permissionGrants">>;
  stream: Pick<EventStream, "commit" | "deleteConversation">;
  toolNames: (userId: UserId) => ReadonlySet<string>;
  toolCatalog?: (
    userId: UserId,
  ) => readonly { name: string; summary?: string }[];
  skillNames: () => ReadonlySet<string>;
  isOwner: (userId: UserId) => boolean;
  stepUp?: (conn: ClientConnection) => void;
  hubDataDir?: string;
  beforeBotDelete?: (bot: Bot, chats: readonly Conversation[]) => void;
  accountReady?(
    runtimeId: ManagedRuntimeId,
    accountId: string,
  ): Promise<boolean>;
  /** Optional auth-mode lookup per harness runtimeId (`"api-key"` is metered and safe to share). */
  runtimeAuthMode?: (
    runtimeId: string,
  ) => "subscription" | "api-key" | undefined;
  gitAccounts?: {
    get(
      userId: UserId,
      id: GitAccountId,
    ): { provider: GitProviderKind; baseUrl: string } | null;
  };
  onBotReposChange?: (
    userId: UserId,
    botId: BotId,
    current: readonly BotRepoAccess[],
    removed: readonly BotRepoAccess[],
  ) => void;
  /** True when the bot has any messaging gateway configured for multi-user group chats. */
  hasGroupGateway?: (userId: UserId, botId: BotId) => boolean;
  now?: () => number;
}

type Fields = {
  [K in keyof z.infer<typeof BotFields>]?:
    | z.infer<typeof BotFields>[K]
    | undefined;
};

interface BrainChoice {
  brain: BotBrain;
  model?: ModelRef;
  reasoningEffort?: ReasoningEffort;
  enable?: ManagedRuntimeId;
}

function brainFields<
  F extends {
    model?: ModelRef | undefined;
    modelPresetId?: unknown;
    reasoningEffort?: ReasoningEffort | null | undefined;
  },
>(fields: F, choice: BrainChoice): F {
  const { model: _m, modelPresetId: _p, reasoningEffort: _r, ...rest } = fields;
  return {
    ...rest,
    ...(choice.model ? { model: choice.model } : {}),
    ...(choice.reasoningEffort
      ? { reasoningEffort: choice.reasoningEffort }
      : {}),
  } as F;
}

function effectiveMainBrain(b: {
  brain?: BotBrain | undefined;
  model?: ModelRef | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
}): BotBrain {
  if (b.brain && b.brain.kind !== "api") return normalizeBrain(b.brain);
  return {
    kind: "api",
    ...(b.model
      ? { providerId: b.model.providerId, model: b.model.model }
      : {}),
    ...(b.reasoningEffort ? { reasoning: b.reasoningEffort } : {}),
  };
}

function sameBrainModel(a: BotBrain, b: BotBrain): boolean {
  const key = (brain: BotBrain): string => {
    const n = normalizeBrain(brain);
    return n.kind === "api"
      ? `api\0${n.providerId ?? ""}\0${n.model ?? ""}`
      : `harness\0${n.runtimeId}\0${n.accountId}\0${n.model ?? ""}`;
  };
  return key(a) === key(b);
}

const newFolders = (from: BotSandbox, to: BotSandbox): SandboxPath[] =>
  pathsOf(to).filter(
    (p) =>
      !pathsOf(from).some((q) => q.device === p.device && q.path === p.path),
  );

function sameSandbox(a: BotSandbox, b: BotSandbox): boolean {
  if (a.mode !== b.mode) return false;
  const [pa, pb] = [pathsOf(a), pathsOf(b)];
  return (
    pa.length === pb.length &&
    pa.every((p) =>
      pb.some(
        (q) => q.device === p.device && q.path === p.path && q.ro === p.ro,
      ),
    )
  );
}

export function widensSandbox(from: BotSandbox, to: BotSandbox): boolean {
  const [a, b] = [SANDBOX_RANK[from.mode], SANDBOX_RANK[to.mode]];
  if (a !== b) return b > a;
  return pathsOf(to).some(
    (p) =>
      !pathsOf(from).some(
        (q) => q.device === p.device && q.path === p.path && (p.ro || !q.ro),
      ),
  );
}

function catalogueSummary(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    out +=
      c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029
        ? " "
        : ch;
  }
  return out.replace(/\s+/g, " ").trim().slice(0, 200);
}

export function startConversation(
  storage: Pick<Storage, "conversations">,
  emit: Emit,
  userId: UserId,
  bot: Bot,
  at: number,
): void {
  const existing = storage.conversations.main(userId, bot.id);
  const conversation =
    existing ??
    storage.conversations.getOrCreateMain(userId, {
      id: newId("conversation"),
      botId: bot.id,
      title: bot.name,
      at,
    });
  if (!existing) {
    emit(userId, { type: "conversation.created", data: { conversation } });
  }
}

export interface AuthoredProfile {
  name?: string | undefined;
  instructions?: string | undefined;
  personality?: string | undefined;
  avatar?: string | undefined;
  brain?: BotBrain | undefined;
  backupBrain?: BotBrain | null | undefined;
}

export interface AuthoredBy {
  botId: BotId;
  runId?: RunId | undefined;
}

export interface BotAuthoring {
  get(userId: UserId, botId: BotId): Bot | undefined;
  list(userId: UserId): Bot[];
  create(
    userId: UserId,
    creator: Bot,
    profile: AuthoredProfile & {
      name: string;
      tools?: string[] | undefined;
      skills?: string[] | undefined;
    },
    by: AuthoredBy,
  ): Promise<{ bot: Bot }>;
  update(
    userId: UserId,
    botId: BotId,
    profile: AuthoredProfile,
    by: AuthoredBy,
  ): Promise<{ bot: Bot }>;
  delete(userId: UserId, botId: BotId, by: AuthoredBy): Bot;
}

export function botManager(options: BotManagerOptions): ConnectionHandler {
  return createBotManager(options).handler;
}

export function createBotManager(options: BotManagerOptions): {
  handler: ConnectionHandler;
  authoring: BotAuthoring;
  grantPermission: (
    emit: Emit,
    userId: UserId,
    botId: BotId,
    grant: BotPermissionGrant,
  ) => Bot | null;
} {
  const { storage, stream } = options;
  const now = options.now ?? Date.now;

  const auditDone = (
    userId: UserId,
    ts: number,
    entry: Omit<Parameters<Storage["audit"]["open"]>[0], "userId" | "ts">,
    status: "done" | "ok" = "done",
  ): void => {
    const id = storage.audit.open({ userId, ts, ...entry });
    storage.audit.close(userId, id, { status, closedAt: ts });
  };

  const auditSubtaskGuardrails = (
    userId: UserId,
    botId: BotId,
    allowSubtaskModels: boolean,
    allowOtherBrains: boolean,
    at: number,
  ) =>
    auditDone(userId, at, {
      kind: "bot.subtask_guardrails",
      botId,
      detail: { allowSubtaskModels, allowOtherBrains },
      summary: `Updated subtask routing guardrails (models: ${allowSubtaskModels ? "on" : "off"}, other brains: ${allowOtherBrains ? "on" : "off"})`,
    });

  const auditSandbox = (
    userId: UserId,
    botId: BotId,
    from: BotSandbox,
    to: BotSandbox,
    at: number,
  ) =>
    auditDone(userId, at, {
      kind: "bot.sandbox_changed",
      botId,
      detail: {
        from: { mode: from.mode },
        to: { mode: to.mode, paths: pathsOf(to).length },
      },
      summary: `Access changed: ${ACCESS_LABEL[from.mode]} → ${ACCESS_LABEL[to.mode]}`,
    });

  const repoKey = (r: Pick<BotRepoAccess, "accountId" | "owner" | "name">) =>
    `${r.accountId}:${r.owner.toLowerCase()}/${r.name.toLowerCase()}`;

  const normalizeRepos = (
    userId: UserId,
    repos: readonly BotRepoAccess[],
  ): BotRepoAccess[] => {
    const out: BotRepoAccess[] = [];
    const seen = new Set<string>();
    for (const r of repos) {
      const k = repoKey(r);
      if (seen.has(k)) continue;
      seen.add(k);
      const acct = options.gitAccounts?.get(userId, r.accountId);
      if (options.gitAccounts && !acct) {
        throw invalid("repos: unknown or unavailable Git account");
      }
      out.push({
        accountId: r.accountId,
        provider: acct?.provider ?? r.provider,
        baseUrl: acct?.baseUrl ?? r.baseUrl,
        owner: r.owner,
        name: r.name,
        ...(r.defaultBranch ? { defaultBranch: r.defaultBranch } : {}),
        permission: r.permission,
      });
    }
    return out;
  };

  /** True when the bot would think with a brain someone else shares with its owner. */
  const usesLentBrain = (
    userId: UserId,
    f: Fields,
    current: Bot | undefined,
  ): boolean => {
    const model =
      f.model ?? (f.modelPresetId === undefined ? current?.model : undefined);
    const backup =
      f.backupBrain === undefined ? current?.backupBrain : f.backupBrain;
    const backupProvider =
      backup?.kind === "api" ? backup.providerId : undefined;
    return [model?.providerId, backupProvider].some(
      (id) =>
        id !== undefined && isSharedWithUser(storage, userId, id as ProviderId),
    );
  };

  const check = (userId: UserId, f: Fields, current?: Bot): void => {
    if (
      f.personality !== undefined &&
      hasControlChars(f.personality.replace(/[\t\n\r]/g, ""))
    ) {
      throw invalid("personality: no control characters but tab and newline");
    }
    const added = <T>(next: readonly T[], had: readonly T[] | "all" = []) =>
      had === "all" ? next : next.filter((x) => !had.includes(x));
    for (const [slot, selection] of Object.entries(f.capabilities ?? {})) {
      if (!selection) continue;
      if (
        JSON.stringify(selection) ===
        JSON.stringify(
          current?.capabilities?.[
            slot as keyof NonNullable<Bot["capabilities"]>
          ],
        )
      )
        continue;
      const src = capabilitySelectionSource(selection);
      if (
        !options.isOwner(userId) &&
        src?.kind !== "provider" &&
        src?.kind !== "builtin"
      )
        throw invalid(
          "capabilities: choose one of your own providers or a built-in source",
        );
      if (
        src?.kind === "provider" &&
        !storage.providers.getUsable(userId, src.providerId)
      )
        throw notFound();
    }
    if (f.tools) {
      if (
        !options.isOwner(userId) &&
        f.tools.some((t) => HUB_OWNER_TOOLS.has(t))
      )
        throw invalid("tools: not a tool this Hub has");
      const known = options.toolNames(userId);
      if (
        added(f.tools, current?.tools).some(
          (t) => !known.has(t) && !MCP_NAME.test(t),
        )
      ) {
        throw invalid("tools: not a tool this Hub has");
      }
    }
    if (f.skills) {
      const known = options.skillNames();
      if (added(f.skills, current?.skills).some((s) => !known.has(s))) {
        throw invalid("skills: not a skill this Hub has");
      }
    }
    if (
      Array.isArray(f.allowedDevices) &&
      added(f.allowedDevices, current?.allowedDevices).some(
        (d) => !storage.devices.getAccessible(userId, d as DeviceId),
      )
    ) {
      throw invalid("allowedDevices: not a device you can reach");
    }
    if (f.sharedDevices) {
      // S3: only devices the bot's owner owns and the bot may already use can be shared.
      const allowed = f.allowedDevices ?? current?.allowedDevices ?? [];
      const refused = added(f.sharedDevices, current?.sharedDevices ?? []).some(
        (id) => {
          const d = storage.devices.get(userId, id as DeviceId);
          return (
            !d ||
            d.userId !== userId ||
            d.revokedAt !== undefined ||
            (allowed !== "all" && !allowed.includes(id))
          );
        },
      );
      if (refused) {
        throw invalid(
          "sharedDevices: choose devices you own that this bot already uses",
        );
      }
    }
    if (f.repos !== undefined) normalizeRepos(userId, f.repos);
    const sameModel =
      f.model !== undefined &&
      current?.model?.providerId === f.model.providerId &&
      current.model.model === f.model.model;
    if (f.model && !sameModel) {
      checkBotModel(storage, userId, f.model as ModelRef);
    }
    if (f.modelPresetId !== undefined) {
      checkModelPreset(storage, userId, f.modelPresetId as ModelPresetId);
    }
    const willShare =
      f.sharedWith !== undefined
        ? f.sharedWith.length > 0
        : (f.visibility ?? current?.visibility ?? "personal") === "shared";
    if (
      f.sharedWith?.some((id) => {
        const u = storage.users.get(id);
        return id === userId || !u || u.disabled;
      })
    ) {
      throw invalid("sharedWith: choose enabled Hub users other than yourself");
    }
    if (f.visibility === "personal" && f.sharedWith?.length) {
      throw invalid("sharedWith: a personal bot cannot have recipients");
    }
    if (willShare && !(f.sharedWith ?? current?.sharedWith)?.length) {
      throw invalid("sharedWith: choose who can use this bot");
    }
    if (willShare && current?.primary === true) {
      throw invalid(
        "sharedWith: your primary bot can't be shared; set another bot as primary first",
      );
    }
    if (willShare && usesLentBrain(userId, f, current)) {
      throw sharedBrainOnSharedBot();
    }
    // T4.24: a host bot would run as the node's user for everyone it is shared with.
    if ((f.sandbox ?? current?.sandbox)?.mode === "host" && willShare) {
      throw invalid("sandbox: a host bot can't be shared");
    }
    if (f.sandbox) {
      for (const p of newFolders(current?.sandbox ?? SANDBOXED, f.sandbox)) {
        const d = storage.devices.get(userId, p.device as DeviceId);
        if (!d || d.revokedAt !== undefined) {
          throw invalid("sandbox: not a device of yours");
        }
        const refused = sandboxPathRefusal(p.path, {
          home: d.info?.homeDir,
          hubDataDir: options.hubDataDir,
        });
        if (refused) throw invalid(`sandbox: ${refused}`);
      }
      // SB-02 / multi-user: a member's bot is always sandboxed; only the Hub owner may
      // widen a bot to scoped folders or host access.
      if (!options.isOwner(userId) && f.sandbox.mode !== "sandboxed") {
        throw new RpcError(
          ErrorCode.Forbidden,
          "sandbox: only the Hub owner can give a bot more access",
        );
      }
    }
    if (f.ownerCanRead === true && !willShare) {
      throw invalid("ownerCanRead: only on a shared bot");
    }
    if (f.sharedMemory === true && !willShare) {
      throw invalid("sharedMemory: only on a shared bot");
    }
    validateProactive(f.proactive);
  };

  const brainChoice = async (
    userId: UserId,
    sent: BotBrain | null,
  ): Promise<BrainChoice> => {
    if (sent === null) return { brain: { kind: "api" } };
    const brain = normalizeBrain(sent);
    if (brain.kind === "api") {
      if (!brain.providerId) return { brain: { kind: "api" } };
      if (!brain.model) throw invalid("brain: choose one of its models");
      if (isOpenRouterDecisionModel(brain.model)) {
        throw invalid(
          "brain: OpenRouter Decision models use /api/v1/decisions and belong in the Computer Use brain slot",
        );
      }
      return {
        brain: { kind: "api" },
        model: { providerId: brain.providerId, model: brain.model },
        ...(brain.reasoning ? { reasoningEffort: brain.reasoning } : {}),
      };
    }
    if (brain.kind !== "harness") throw invalid("brain: not a brain");
    const id = ManagedRuntimeId.safeParse(brain.runtimeId);
    if (!id.success) throw invalid("brain: not a brain this Hub has");
    // Another person's account answers exactly like one that doesn't exist.
    const ready =
      ownsAccount(storage, userId, id.data, brain.accountId) &&
      (options.accountReady
        ? await options.accountReady(id.data, brain.accountId)
        : brain.accountId === "default");
    if (!ready) throw invalid("brain: not an account this Hub has");
    if (storage.runtimeSettings.enabled(id.data)) return { brain };
    if (!options.isOwner(userId)) {
      throw invalid(
        "brain: that harness is turned off; the Hub owner turns it on in Settings > Brains",
      );
    }
    return { brain, enable: id.data };
  };

  const backupChoice = async (
    userId: UserId,
    sent: BotBrain | null,
  ): Promise<BrainChoice | null> => {
    if (sent === null) return null;
    const brain = normalizeBrain(sent);
    if (brain.kind === "api") {
      if (!brain.providerId) {
        throw invalid(
          "backupBrain: choose an API provider and one of its models",
        );
      }
      if (!brain.model) throw invalid("backupBrain: choose one of its models");
      if (isDecisionModel(brain.model)) {
        throw invalid(
          "backupBrain: decision-only models cannot be used as a backup chat brain",
        );
      }
      checkBotModel(storage, userId, {
        providerId: brain.providerId,
        model: brain.model,
      });
      return { brain };
    }
    const c = await brainChoice(userId, brain);
    return { brain: c.brain, ...(c.enable ? { enable: c.enable } : {}) };
  };

  const withoutModel = (bot: Bot | undefined): Bot | undefined => {
    if (!bot) return bot;
    const { model: _m, modelPresetId: _p, ...rest } = bot;
    return rest as Bot;
  };

  const brainAfterUpdate = (
    current: Bot,
    fields: Fields,
    choice: BrainChoice | undefined,
  ) => {
    if (choice) {
      return {
        brain: choice.brain,
        ...(choice.model ? { model: choice.model } : {}),
      };
    }
    if (fields.modelPresetId !== undefined) {
      return {
        brain: current.brain,
        modelPresetId: fields.modelPresetId as ModelPresetId,
      };
    }
    if (fields.model !== undefined) {
      return { brain: current.brain, model: fields.model as ModelRef };
    }
    return {
      brain: current.brain,
      ...(current.model ? { model: current.model } : {}),
      ...(current.modelPresetId
        ? { modelPresetId: current.modelPresetId }
        : {}),
    };
  };

  const stepUp = (conn: ClientConnection): void => {
    if (!options.stepUp) {
      throw new RpcError(
        ErrorCode.ReauthRequired,
        "confirm it's you: sign in again first",
      );
    }
    options.stepUp(conn);
  };

  const clearAlways = (emit: Emit, userId: UserId, botId: BotId): void => {
    for (const { deviceId, risk } of storage.approvals.alwaysGrantsForBot(
      botId,
    )) {
      const device = storage.devices.get(userId, deviceId);
      if (device?.policy[risk] !== "auto") continue;
      const updated = storage.devices.update(userId, deviceId, {
        policy: { ...device.policy, [risk]: "ask" },
      });
      if (!updated) continue;
      const recipients =
        updated.revokedAt === undefined
          ? [updated.userId, ...updated.sharedWith]
          : [updated.userId];
      for (const u of recipients) {
        emit(u, { type: "device.updated", data: { device: updated } });
      }
      auditDone(userId, now(), {
        kind: "policy.changed",
        deviceId,
        botId,
        detail: { via: "bot.sandbox", risk },
      });
    }
  };

  const ownerOnly = (userId: UserId): void => {
    if (!options.isOwner(userId)) {
      throw new RpcError(
        ErrorCode.Forbidden,
        "only the Hub owner manages bots",
      );
    }
  };

  /** Every other lookup below is keyed by `userId`, so this never reaches someone else's bot. */
  const ownBots = (userId: UserId): void => assertEnabledUser(storage, userId);

  const readable = (userId: UserId, botId: string) => {
    const bot = storage.bots.get(userId, botId as BotId);
    if (
      !bot ||
      bot.archivedAt !== undefined ||
      bot.visibility !== "shared" ||
      bot.ownerReadSince === undefined
    ) {
      throw notFound();
    }
    return { bot, since: bot.ownerReadSince };
  };

  const introduce = (bot: Bot): void => {
    stream.commit((emit) => {
      const at = now();
      // S3: a member's bot is introduced to its recipients too, not only the Hub owner's.
      for (const id of new Set(bot.sharedWith ?? [])) {
        const user = storage.users.get(id);
        if (!user || user.disabled) continue;
        if (
          storage.conversations
            .list(user.id, { limit: 1000 })
            .some((c) => c.botId === bot.id)
        ) {
          continue;
        }
        startConversation(storage, emit, user.id, bot, at);
      }
    });
  };

  const auditShares = (
    userId: UserId,
    bot: Bot,
    before: readonly UserId[],
    at: number,
    previous?: Pick<Bot, "sharedDevices">,
  ): void => {
    const after = bot.sharedWith ?? [];
    const scope = shareScopeDetail(bot);
    for (const target of new Set([...before, ...after])) {
      if (before.includes(target) === after.includes(target)) continue;
      auditDone(userId, at, {
        botId: bot.id,
        kind: after.includes(target) ? "bot.shared" : "bot.unshared",
        detail: { targetUserId: target, ...scope },
      });
    }
    if (
      previous !== undefined &&
      after.length > 0 &&
      JSON.stringify(previous.sharedDevices ?? null) !==
        JSON.stringify(bot.sharedDevices ?? null)
    ) {
      auditDone(userId, at, {
        botId: bot.id,
        kind: "bot.share_scope_changed",
        detail: { recipientCount: after.length, ...scope },
      });
    }
  };

  const checkTosSharingRisk = (
    userId: UserId,
    before: Bot | null,
    after: {
      brain?: BotBrain | undefined;
      backupBrain?: BotBrain | undefined;
      model?: ModelRef | undefined;
      modelPresetId?: ModelPresetId | undefined;
      visibility: "personal" | "shared";
      sharedWith: readonly UserId[];
    },
    acknowledge: boolean | undefined,
    botName: string,
  ): TosBanRiskErrorData | null => {
    const transition = evaluateBotTosSharingTransition(before, after, {
      providers: storage.providers.listUsable(userId),
      modelPresets: storage.modelPresets.listUsable(userId, 256),
      runtimeAuthMode: options.runtimeAuthMode,
    });
    if (!transition) return null;
    const data: TosBanRiskErrorData = {
      code: TOS_BAN_RISK_ERROR_CODE,
      trigger: transition.trigger,
      botName,
      sharedUserCount: transition.sharedUserCount,
      riskyBrains: transition.riskyBrains,
    };
    if (acknowledge !== true) {
      throw new RpcError(
        ErrorCode.Conflict,
        formatTosBanRiskMessage(data),
        data,
      );
    }
    return data;
  };

  const changed = (emit: Emit, bot: Bot) =>
    emit(bot.userId, { type: "bot.changed", data: { bot } });

  const auditAuthored = (
    userId: UserId,
    kind: "bot.created" | "bot.updated" | "bot.deleted",
    bot: Bot,
    by: AuthoredBy,
    fields: string[],
  ) =>
    auditDone(userId, bot.updatedAt, {
      kind,
      botId: bot.id,
      ...(by.runId ? { runId: by.runId } : {}),
      detail: { via: "tool", byBotId: by.botId, fields },
      summary: `${kind === "bot.created" ? "Created" : kind === "bot.deleted" ? "Deleted" : "Changed"} ${bot.name} (by a bot)`,
    });

  const authoredChoice = async (
    userId: UserId,
    sent: BotBrain | undefined,
  ): Promise<BrainChoice | undefined> => {
    if (sent === undefined) return undefined;
    const c = await brainChoice(userId, sent);
    if (c.enable) {
      throw invalid(
        "brain: that harness is turned off; the owner turns it on in Settings > Brains",
      );
    }
    return c;
  };

  const deleteBot = (userId: UserId, current: Bot): Bot => {
    const at = now();
    const all = storage.conversations.listAllWithBot(current.id);
    const records = all.filter((c) =>
      storage.conversations.isRunRecord(c.userId, c.id),
    );
    const chats = all.filter((c) => !records.includes(c));
    options.beforeBotDelete?.(current, chats);
    const touched = new Set<UserId>([userId, ...(current.sharedWith ?? [])]);
    for (const c of chats) {
      touched.add(c.userId);
      stream.deleteConversation(c.userId, c.id);
    }
    for (const left of storage.conversations.dropBotFromParticipants(
      current.id,
    )) {
      touched.add(left.userId);
      const next = storage.conversations.get(left.userId, left.conversationId);
      if (!next) continue;
      stream.commit((emit) =>
        emit(left.userId, {
          type: "conversation.updated",
          data: { conversation: next },
        }),
      );
    }
    storage.memories.deleteForBot(current.id);
    const removedGrantRepos =
      storage.permissionGrants
        ?.deleteForBot(userId, current.id)
        .map((r) => r.repo) ?? [];
    if (records.length > 0) {
      storage.bots.update(userId, current.id, { archivedAt: at });
    } else {
      storage.runs.deleteForBot(current.id);
      storage.bots.delete(userId, current.id);
    }
    stream.commit((emit) => {
      for (const u of touched) {
        emit(u, { type: "bot.deleted", data: { botId: current.id } });
      }
      for (const u of touched) {
        if (storage.conversations.list(u).length > 0) continue;
        const next = storage.bots.listVisible(u)[0];
        if (next) startConversation(storage, emit, u, next, at);
      }
    });
    const allRemovedRepos = [...(current.repos ?? []), ...removedGrantRepos];
    if (allRemovedRepos.length) {
      options.onBotReposChange?.(userId, current.id, [], allRemovedRepos);
    }
    return current;
  };

  /**
   * Permanently merges a JIT permission grant into a bot's saved config without
   * dropping its live runtime session (unlike `bot.update` RPC).
   */
  const grantPermission = (
    emit: Emit,
    userId: UserId,
    botId: BotId,
    grant: BotPermissionGrant,
  ): Bot | null => {
    if (!options.isOwner(userId)) return null;
    const current = storage.bots.get(userId, botId);
    if (
      !current ||
      current.userId !== userId ||
      current.archivedAt !== undefined
    ) {
      return null;
    }
    const patch: Record<string, unknown> = {};
    if (grant.kind === "device") {
      const device = storage.devices.get(userId, grant.deviceId);
      if (!device || device.revokedAt !== undefined) return null;
      if (current.allowedDevices !== "all") {
        if (!current.allowedDevices.includes(grant.deviceId)) {
          if (current.allowedDevices.length >= LIMITS.list) return null;
          patch.allowedDevices = [...current.allowedDevices, grant.deviceId];
        }
      }
    } else if (grant.kind === "tool") {
      if (isForbiddenJitTool(grant.tool)) return null;
      const known = options.toolNames(userId);
      if (
        !known.has(grant.tool) &&
        (!MCP_NAME.test(grant.tool) || grant.tool.startsWith("mcp_hub_"))
      ) {
        return null;
      }
      if (!current.tools.includes(grant.tool)) {
        if (current.tools.length >= LIMITS.list) return null;
        patch.tools = [...current.tools, grant.tool];
      }
    } else {
      let normalized: BotRepoAccess[];
      try {
        normalized = normalizeRepos(userId, [
          {
            accountId: grant.accountId,
            provider: grant.provider,
            baseUrl: grant.baseUrl,
            owner: grant.owner,
            name: grant.name,
            ...(grant.defaultBranch
              ? { defaultBranch: grant.defaultBranch }
              : {}),
            permission: grant.permission,
          },
        ]);
      } catch {
        return null;
      }
      const incoming = normalized[0];
      if (!incoming) return null;
      const incomingKey = repoKey(incoming);
      const existing = current.repos ?? [];
      const idx = existing.findIndex((r) => repoKey(r) === incomingKey);
      if (idx >= 0) {
        const prev = existing[idx] as BotRepoAccess;
        const merged: BotRepoAccess = {
          ...prev,
          ...incoming,
          permission: widerRepoPermission(prev.permission, incoming.permission),
        };
        const nextRepos = existing.slice();
        nextRepos[idx] = merged;
        patch.repos = nextRepos;
      } else {
        if (existing.length >= LIMITS.list) return null;
        patch.repos = [...existing, incoming];
      }
    }
    if (Object.keys(patch).length === 0) return current;
    const updated = storage.bots.update(userId, botId, patch);
    if (!updated) return null;
    changed(emit, updated);
    if (grant.kind === "repo") {
      options.onBotReposChange?.(userId, updated.id, updated.repos ?? [], []);
    }
    return updated;
  };

  const authoring: BotAuthoring = {
    get: (userId, botId) => {
      const bot = storage.bots.get(userId, botId);
      return bot && bot.archivedAt === undefined ? bot : undefined;
    },
    list: (userId) => storage.bots.list(userId),

    create: async (userId, creator, profile, by) => {
      ownBots(userId);
      if (creator.userId !== userId || creator.archivedAt !== undefined) {
        throw notFound();
      }
      const known = options.toolNames(userId);
      const inheritable = creator.tools.filter(
        (t) =>
          !BOT_AUTHORING_TOOLS.has(t) && (known.has(t) || MCP_NAME.test(t)),
      );
      const tools = [...new Set(profile.tools ?? inheritable)];
      if (tools.some((t) => !inheritable.includes(t))) {
        throw invalid("tools: only tools you have yourself");
      }
      const skills = [...new Set(profile.skills ?? [])];
      if (skills.some((s) => !creator.skills.includes(s))) {
        throw invalid("skills: only skills you have yourself");
      }
      const own = creator.brain ? normalizeBrain(creator.brain) : undefined;
      const inherited: BotBrain | undefined =
        profile.brain ??
        (own?.kind === "harness"
          ? own
          : !creator.modelPresetId && creator.model
            ? {
                kind: "api",
                providerId: creator.model.providerId,
                model: creator.model.model,
                ...(creator.reasoningEffort
                  ? { reasoning: creator.reasoningEffort }
                  : {}),
              }
            : undefined);
      const choice = await authoredChoice(userId, inherited);
      const backup =
        profile.backupBrain !== undefined
          ? await backupChoice(userId, profile.backupBrain)
          : undefined;
      if (backup?.enable) {
        throw invalid(
          "backupBrain: that runtime is turned off; ask the owner to enable it in Settings",
        );
      }
      const presetId =
        profile.brain === undefined && !inherited
          ? creator.modelPresetId
          : undefined;
      const base: Fields = {
        name: profile.name,
        tools,
        skills,
        ...(presetId ? { modelPresetId: presetId } : {}),
        ...(presetId && creator.reasoningEffort
          ? { reasoningEffort: creator.reasoningEffort }
          : {}),
        ...(profile.instructions !== undefined
          ? { instructions: profile.instructions }
          : {}),
        ...(profile.personality !== undefined
          ? { personality: profile.personality }
          : {}),
        ...(profile.avatar !== undefined ? { avatar: profile.avatar } : {}),
      };
      const p = choice ? brainFields(base, choice) : base;
      const withBackup =
        backup !== undefined ? { ...p, backupBrain: backup?.brain ?? null } : p;
      check(userId, withBackup);
      const mainBrain = choice
        ? choice.brain
        : presetId
          ? undefined
          : inherited;
      if (
        backup?.brain &&
        mainBrain &&
        sameBrainModel(backup.brain, mainBrain)
      ) {
        throw invalid(
          "backupBrain: same brain and model as the main brain; pick a different model or another brain",
        );
      }
      if (storage.bots.list(userId).length >= MAX_BOTS) {
        throw new RpcError(ErrorCode.Conflict, `at most ${MAX_BOTS} bots`);
      }
      const at = now();
      const bot = stream.commit((emit) => {
        const created = storage.bots.create(userId, {
          id: newId("bot") as BotId,
          name: profile.name,
          avatar: profile.avatar ?? "preset:default",
          instructions: profile.instructions ?? "",
          ...(profile.personality !== undefined
            ? { personality: profile.personality }
            : {}),
          ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
          ...(p.model ? { model: p.model as ModelRef } : {}),
          ...(presetId ? { modelPresetId: presetId } : {}),
          ...(choice?.brain.kind === "harness" ? { brain: choice.brain } : {}),
          ...(backup?.brain ? { backupBrain: backup.brain } : {}),
          tools,
          skills,
          allowedDevices: (creator.allowedDevices === "all"
            ? "all"
            : [...creator.allowedDevices]) as Bot["allowedDevices"],
          visibility: "personal",
          sharedWith: [],
          sandbox: SANDBOXED,
          createdAt: at,
          updatedAt: at,
        });
        auditAuthored(userId, "bot.created", created, by, [
          "name",
          ...(
            [
              "instructions",
              "personality",
              "avatar",
              "brain",
              "backupBrain",
            ] as const
          ).filter((k) => profile[k] !== undefined),
        ]);
        changed(emit, created);
        return created;
      });
      return { bot };
    },

    update: async (userId, botId, profile, by) => {
      ownBots(userId);
      const current = storage.bots.get(userId, botId);
      if (!current || current.archivedAt !== undefined) throw notFound();
      if (current.visibility === "shared") {
        throw invalid("bot: a shared bot is changed in Settings, not by a bot");
      }
      if (
        (profile.brain !== undefined || profile.backupBrain !== undefined) &&
        current.sandbox.mode !== "sandboxed"
      ) {
        throw invalid(
          "brain: this bot has more than a sandbox; the owner changes its brain in Settings",
        );
      }
      const choice = await authoredChoice(userId, profile.brain);
      const backup =
        profile.backupBrain !== undefined
          ? await backupChoice(userId, profile.backupBrain)
          : undefined;
      if (backup?.enable) {
        throw invalid(
          "backupBrain: that runtime is turned off; ask the owner to enable it in Settings",
        );
      }
      const given: Fields = {
        ...(profile.name !== undefined ? { name: profile.name } : {}),
        ...(profile.instructions !== undefined
          ? { instructions: profile.instructions }
          : {}),
        ...(profile.personality !== undefined
          ? { personality: profile.personality }
          : {}),
        ...(profile.avatar !== undefined ? { avatar: profile.avatar } : {}),
      };
      const fields = choice ? brainFields(given, choice) : given;
      const withBackup =
        backup !== undefined
          ? { ...fields, backupBrain: backup?.brain ?? null }
          : fields;
      check(userId, withBackup, choice ? withoutModel(current) : current);
      const nextMain = choice?.brain ?? current.brain;
      const nextBackup =
        backup !== undefined ? backup?.brain : current.backupBrain;
      if (nextMain && nextBackup && sameBrainModel(nextMain, nextBackup)) {
        throw invalid(
          "backupBrain: same brain and model as the main brain; pick a different model or another brain",
        );
      }
      const patch: Record<string, unknown> = { ...given };
      if (choice) {
        patch.model = choice.model ?? null;
        patch.modelPresetId = null;
        patch.reasoningEffort = choice.reasoningEffort ?? null;
        patch.brain = choice.brain;
      }
      if (backup !== undefined) {
        patch.backupBrain = backup?.brain ?? null;
      }
      patch.untrustedModelAck = null;
      const names = Object.keys(given)
        .concat(choice ? ["brain"] : [])
        .concat(backup !== undefined ? ["backupBrain"] : []);
      if (names.length === 0) throw invalid("nothing to change");
      const bot = stream.commit((emit) => {
        const fresh = storage.bots.get(userId, botId);
        if (
          !fresh ||
          fresh.archivedAt !== undefined ||
          fresh.visibility === "shared" ||
          fresh.updatedAt !== current.updatedAt
        ) {
          throw new RpcError(
            ErrorCode.Conflict,
            "bot: it changed meanwhile; read it again",
          );
        }
        if (
          choice &&
          effectiveBrainId(storage, userId, {
            brain: choice.brain,
            ...(choice.model ? { model: choice.model } : {}),
          }) !== effectiveBrainId(storage, userId, current)
        ) {
          storage.runtimeSessions.dropForBot(botId);
        }
        const b = storage.bots.update(userId, botId, patch);
        if (b) {
          auditAuthored(userId, "bot.updated", b, by, names);
          changed(emit, b);
          if (brainFieldsChanged(current, b)) {
            storeBrainBoundaries({ storage, emit, userId, bot: b, at: now() });
          }
        }
        return b;
      });
      if (!bot) throw notFound();
      return { bot };
    },

    delete(userId, botId, by) {
      ownBots(userId);
      const current = storage.bots.get(userId, botId);
      if (!current || current.archivedAt !== undefined) throw notFound();
      if (current.primary) {
        throw invalid(
          "bot: your primary bot can't be deleted; set another bot as primary first",
        );
      }
      if (current.id === by.botId)
        throw invalid("bot: a bot can't delete itself");
      if (current.visibility === "shared") {
        throw invalid(
          "bot: it is shared with others, so deleting it is the owner's to do in Settings",
        );
      }
      const fresh = storage.bots.get(userId, botId);
      if (
        !fresh ||
        fresh.archivedAt !== undefined ||
        fresh.visibility === "shared" ||
        fresh.primary
      ) {
        throw new RpcError(
          ErrorCode.Conflict,
          "bot: it changed meanwhile; read it again",
        );
      }
      const deleted = deleteBot(userId, fresh);
      auditAuthored(userId, "bot.deleted", deleted, by, []);
      return deleted;
    },
  };

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "bot.list": (conn: ClientConnection) => {
          const userId = conn.identity.userId;
          const visible = storage.bots.listVisible(userId);
          const own = visible.filter((b) => b.userId === userId);
          const primary = own.find((b) => b.primary);
          const listed = [
            ...own,
            ...visible
              .filter((b) => b.userId !== userId)
              .map((b) => recipientBotView(storage.devices, userId, b)),
          ];
          const pos = new Map(
            storage.bots.order(userId).map((id, i) => [id as string, i]),
          );
          const at = (b: Bot) => pos.get(b.id) ?? Number.MAX_SAFE_INTEGER;
          return {
            bots: listed.sort((a, b) => at(a) - at(b)),
            ...(primary ? { primaryBotId: primary.id } : {}),
          };
        },

        "bot.shareTargets": (conn: ClientConnection) => {
          const userId = conn.identity.userId;
          return {
            people: storage.users.shareTargets(userId).slice(0, LIMITS.list),
          };
        },

        "bot.reorder": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const visible = new Set<string>(
            storage.bots.listVisible(userId).map((b) => b.id),
          );
          const botIds = [...new Set(p.botIds)].filter((id) => visible.has(id));
          storage.bots.setOrder(userId, botIds);
          return { botIds };
        },

        "tool.catalog": (conn: ClientConnection) => {
          const userId = conn.identity.userId;
          ownBots(userId);
          const hubOwner = options.isOwner(userId);
          const summaries = new Map(
            (options.toolCatalog?.(userId) ?? []).map((t) => [
              t.name,
              t.summary ?? "",
            ]),
          );
          return {
            tools: [...options.toolNames(userId)]
              .filter((name) => hubOwner || !HUB_OWNER_TOOLS.has(name))
              .sort()
              .map((name) => ({
                name,
                summary: catalogueSummary(summaries.get(name) ?? ""),
              })),
          };
        },

        "bot.starters.create": async (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          ownerOnly(userId);
          const receiptOf = () =>
            storage.db
              .query<{ result: string }, [string]>(
                "SELECT result FROM starter_bots WHERE user_id = ?",
              )
              .get(userId);
          const choices = receiptOf()
            ? []
            : await Promise.all(
                p.bots.map((pick) =>
                  pick.brain === undefined
                    ? undefined
                    : brainChoice(userId, pick.brain),
                ),
              );
          const starterWidensSandbox = p.bots.some((pick) => {
            const preset = STARTER_BOT_PRESETS.find(
              (b) => b.id === pick.preset,
            );
            return (
              preset !== undefined &&
              "sandbox" in preset &&
              widensSandbox(SANDBOXED, preset.sandbox)
            );
          });
          if (
            !receiptOf() &&
            (choices.some((c) => c?.enable) || starterWidensSandbox)
          ) {
            stepUp(conn);
          }
          return stream.commit((emit) => {
            const receipt = receiptOf();
            if (receipt) {
              return ClientToHub["bot.starters.create"].result.parse(
                JSON.parse(receipt.result, (key, value: unknown) =>
                  key === "brain" &&
                  value &&
                  typeof value === "object" &&
                  "kind" in value &&
                  value.kind === "runtime"
                    ? {
                        ...value,
                        kind: "harness",
                        accountId:
                          "accountId" in value ? value.accountId : "default",
                      }
                    : value,
                ),
              );
            }
            if (
              storage.bots.list(userId, { includeArchived: true }).length > 0
            ) {
              throw new RpcError(
                ErrorCode.Conflict,
                "starter bots already configured",
              );
            }
            if (
              !p.bots.some((b) => b.preset === "boss") ||
              new Set(p.bots.map((b) => b.preset)).size !== p.bots.length
            ) {
              throw invalid(
                "bots: Boss is required and presets must be unique",
              );
            }
            const selected = p.bots
              .map((pick, i) => {
                const preset = STARTER_BOT_PRESETS.find(
                  (b) => b.id === pick.preset,
                );
                if (!preset) throw invalid("bots: unknown preset");
                const choice = choices[i];
                const avatar = pick.avatar ?? preset.avatar;
                const proactive: BotProactive | undefined =
                  pick.proactive ??
                  ("proactive" in preset ? preset.proactive : undefined);
                validateProactive(proactive);
                if (choice?.brain.kind === "harness") {
                  return {
                    preset,
                    brain: choice.brain,
                    avatar,
                    ...(proactive ? { proactive } : {}),
                  };
                }
                const model = choice?.model ?? pick.model;
                if (!model) throw invalid("brain: choose a brain for each bot");
                check(userId, { model });
                return {
                  preset,
                  model,
                  ...(choice?.reasoningEffort
                    ? { reasoningEffort: choice.reasoningEffort }
                    : {}),
                  avatar,
                  ...(proactive ? { proactive } : {}),
                };
              })
              .sort(
                (a, b) => Number(b.preset.required) - Number(a.preset.required),
              );
            for (const c of choices) {
              if (c?.enable) storage.runtimeSettings.setEnabled(c.enable, true);
            }
            const at = now();
            const tools = options.toolNames(userId);
            const knownSkills = options.skillNames();
            const bots = selected.map((pick, i) => {
              const created = storage.bots.create(userId, {
                id: newId("bot"),
                ...(i === 0 ? { primary: true as const } : {}),
                name: pick.preset.name,
                avatar: pick.avatar,
                instructions: pick.preset.instructions,
                ...("brain" in pick
                  ? { brain: pick.brain }
                  : {
                      model: pick.model,
                      ...("reasoningEffort" in pick
                        ? { reasoningEffort: pick.reasoningEffort }
                        : {}),
                    }),
                tools: pick.preset.tools.filter((t) => tools.has(t)),
                skills: pick.preset.defaultSkills.filter((s) =>
                  knownSkills.has(s),
                ),
                allowedDevices: "all",
                sandbox:
                  "sandbox" in pick.preset ? pick.preset.sandbox : SANDBOXED,
                ...("safetyPreset" in pick.preset
                  ? { safetyPreset: pick.preset.safetyPreset }
                  : {}),
                ...(pick.proactive ? { proactive: pick.proactive } : {}),
                createdAt: at + i,
                updatedAt: at + i,
              });
              if (created.sandbox.mode !== "sandboxed") {
                auditSandbox(
                  userId,
                  created.id,
                  SANDBOXED,
                  created.sandbox,
                  at,
                );
              }
              return created;
            });
            const boss = bots[0];
            if (!boss) throw invalid("bots: Boss is required");
            const result = { bots, primaryBotId: boss.id };
            storage.db
              .query("INSERT INTO starter_bots (user_id, result) VALUES (?, ?)")
              .run(userId, JSON.stringify(result));
            startConversation(storage, emit, userId, boss, at);
            return result;
          });
        },

        "bot.create": async (conn: ClientConnection, given) => {
          const userId = conn.identity.userId;
          ownBots(userId);
          const {
            brain: sent,
            backupBrain: backupSent,
            acknowledgeTosBanRisk,
            ...fields
          } = given;
          const choice =
            sent === undefined ? undefined : await brainChoice(userId, sent);
          const p = choice ? brainFields(fields, choice) : fields;
          const backup =
            backupSent === undefined
              ? undefined
              : await backupChoice(userId, backupSent);
          const withBackup =
            backup !== undefined
              ? { ...p, backupBrain: backup?.brain ?? null }
              : p;
          const main = effectiveMainBrain({
            ...(choice?.brain.kind === "harness"
              ? { brain: choice.brain }
              : {}),
            ...(p.modelPresetId
              ? {}
              : { model: (choice?.model ?? p.model) as ModelRef | undefined }),
            reasoningEffort: (choice?.reasoningEffort ??
              p.reasoningEffort ??
              undefined) as ReasoningEffort | undefined,
          });
          if (backup?.brain && sameBrainModel(backup.brain, main)) {
            throw invalid(
              "backupBrain: same brain and model as the main brain; pick a different model or another brain",
            );
          }
          check(userId, withBackup);
          const createdGrants = [...new Set(p.sharedWith ?? [])];
          const tosRiskAck = checkTosSharingRisk(
            userId,
            null,
            {
              ...(choice?.brain.kind === "harness"
                ? { brain: choice.brain }
                : {}),
              ...(backup?.brain ? { backupBrain: backup.brain } : {}),
              ...(p.model && !p.modelPresetId
                ? { model: p.model as ModelRef }
                : {}),
              ...(p.modelPresetId
                ? { modelPresetId: p.modelPresetId as ModelPresetId }
                : {}),
              visibility: createdGrants.length ? "shared" : "personal",
              sharedWith: createdGrants,
            },
            acknowledgeTosBanRisk,
            p.name,
          );
          if (
            choice?.enable ||
            backup?.enable ||
            p.allowSubtaskModels === true ||
            p.allowOtherBrains === true ||
            (p.sandbox !== undefined && widensSandbox(SANDBOXED, p.sandbox))
          ) {
            stepUp(conn);
          }
          if (storage.bots.list(userId).length >= MAX_BOTS) {
            throw new RpcError(ErrorCode.Conflict, `at most ${MAX_BOTS} bots`);
          }
          const repos =
            p.repos !== undefined ? normalizeRepos(userId, p.repos) : undefined;
          const proactive = normalizeProactive(p.proactive);
          const at = now();
          const bot = stream.commit((emit) => {
            const created = storage.bots.create(userId, {
              id: newId("bot") as BotId,
              name: p.name,
              avatar: p.avatar ?? "preset:default",
              instructions: p.instructions ?? "",
              ...(p.personality !== undefined
                ? { personality: p.personality }
                : {}),
              ...(p.capabilities ? { capabilities: p.capabilities } : {}),
              ...(p.reasoningEffort
                ? { reasoningEffort: p.reasoningEffort }
                : {}),
              ...(p.model && !p.modelPresetId
                ? { model: p.model as ModelRef }
                : {}),
              ...(p.modelPresetId
                ? { modelPresetId: p.modelPresetId as ModelPresetId }
                : {}),
              tools:
                p.tools ??
                resolveRecommendedBotTools(options.toolNames(userId)),
              skills: p.skills ?? [],
              allowedDevices: (p.allowedDevices ?? []) as Bot["allowedDevices"],
              ...(repos?.length ? { repos } : {}),
              visibility: p.sharedWith?.length ? "shared" : "personal",
              sharedWith: [...new Set(p.sharedWith ?? [])],
              ...(p.sharedDevices
                ? { sharedDevices: [...new Set(p.sharedDevices)] }
                : {}),
              ...(p.ownerCanRead ? { ownerReadSince: at } : {}),
              ...(p.sharedMemory ? { sharedMemory: true as const } : {}),
              ...(p.safetyPreset ? { safetyPreset: p.safetyPreset } : {}),
              ...(proactive ? { proactive } : {}),
              sandbox: p.sandbox ?? SANDBOXED,
              ...(choice?.brain.kind === "harness"
                ? { brain: choice.brain }
                : {}),
              ...(backup?.brain ? { backupBrain: backup.brain } : {}),
              ...(p.allowSubtaskModels === true
                ? { allowSubtaskModels: true }
                : {}),
              ...(p.allowOtherBrains === true
                ? { allowOtherBrains: true }
                : {}),
              createdAt: at,
              updatedAt: at,
            });
            if (choice?.enable)
              storage.runtimeSettings.setEnabled(choice.enable, true);
            if (backup?.enable)
              storage.runtimeSettings.setEnabled(backup.enable, true);
            auditShares(userId, created, [], at);
            if (tosRiskAck) {
              auditDone(userId, at, {
                botId: created.id,
                kind: "bot.tos_risk_acknowledged",
                detail: {
                  trigger: tosRiskAck.trigger,
                  sharedUserCount: tosRiskAck.sharedUserCount,
                  riskyBrains: tosRiskAck.riskyBrains.map((r) => ({
                    slot: r.slot,
                    brainId: r.brainId,
                    label: r.label,
                  })),
                },
                summary: `Confirmed ToS account-ban risk for shared bot "${created.name}"`,
              });
            }
            changed(emit, created);
            return created;
          });
          if (bot.repos?.length) {
            options.onBotReposChange?.(userId, bot.id, bot.repos, []);
          }
          if (bot.visibility === "shared") introduce(bot);
          if (bot.sandbox.mode !== "sandboxed") {
            auditSandbox(userId, bot.id, SANDBOXED, bot.sandbox, at);
          }
          if (
            bot.allowSubtaskModels === true ||
            bot.allowOtherBrains === true
          ) {
            auditSubtaskGuardrails(
              userId,
              bot.id,
              bot.allowSubtaskModels === true,
              bot.allowOtherBrains === true,
              at,
            );
          }
          return { bot };
        },

        "bot.update": async (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          ownBots(userId);
          const {
            botId,
            brain: sent,
            backupBrain: backupSent,
            acknowledgeTosBanRisk,
            ...given
          } = p;
          const choice =
            sent === undefined ? undefined : await brainChoice(userId, sent);
          const backup =
            backupSent === undefined
              ? undefined
              : await backupChoice(userId, backupSent);
          const current = storage.bots.get(userId, botId as BotId);
          if (!current || current.archivedAt !== undefined) throw notFound();
          const fields = choice ? brainFields(given, choice) : given;
          const withBackup =
            backup !== undefined
              ? { ...fields, backupBrain: backup?.brain ?? null }
              : fields;
          const main = choice
            ? effectiveMainBrain({
                ...(choice.brain.kind === "harness"
                  ? { brain: choice.brain }
                  : {}),
                ...(choice.model ? { model: choice.model } : {}),
                ...(choice.reasoningEffort
                  ? { reasoningEffort: choice.reasoningEffort }
                  : {}),
              })
            : effectiveMainBrain({
                brain: current.brain,
                ...(fields.modelPresetId === undefined
                  ? {
                      model:
                        (fields.model as ModelRef | undefined) ?? current.model,
                    }
                  : {}),
                reasoningEffort:
                  fields.reasoningEffort === null
                    ? undefined
                    : (fields.reasoningEffort ?? current.reasoningEffort),
              });
          const backupAfter =
            backup !== undefined ? backup?.brain : current.backupBrain;
          if (backupAfter && sameBrainModel(backupAfter, main)) {
            throw invalid(
              "backupBrain: same brain and model as the main brain; pick a different model or another brain",
            );
          }
          check(userId, withBackup, choice ? withoutModel(current) : current);
          const nextSharedWith =
            fields.visibility === "personal"
              ? []
              : fields.sharedWith !== undefined
                ? [...new Set(fields.sharedWith)]
                : [...(current.sharedWith ?? [])];
          const nextVisibility: "personal" | "shared" =
            fields.sharedWith !== undefined || fields.visibility === "personal"
              ? nextSharedWith.length > 0
                ? "shared"
                : "personal"
              : fields.visibility === "shared"
                ? "shared"
                : current.visibility;
          const nextBrainForRisk = choice ? choice.brain : current.brain;
          const nextModelForRisk = choice
            ? choice.model
            : fields.modelPresetId !== undefined
              ? undefined
              : ((fields.model as ModelRef | undefined) ?? current.model);
          const nextPresetForRisk = choice
            ? undefined
            : fields.model !== undefined
              ? undefined
              : ((fields.modelPresetId as ModelPresetId | undefined) ??
                current.modelPresetId);
          const tosRiskAck = checkTosSharingRisk(
            userId,
            current,
            {
              ...(nextBrainForRisk ? { brain: nextBrainForRisk } : {}),
              ...(backupAfter ? { backupBrain: backupAfter } : {}),
              ...(nextModelForRisk ? { model: nextModelForRisk } : {}),
              ...(nextPresetForRisk
                ? { modelPresetId: nextPresetForRisk }
                : {}),
              visibility: nextVisibility,
              sharedWith: nextSharedWith,
            },
            acknowledgeTosBanRisk,
            fields.name ?? current.name,
          );
          const widening =
            fields.sandbox !== undefined &&
            widensSandbox(current.sandbox, fields.sandbox);
          const widensGuardrails =
            (fields.allowSubtaskModels === true &&
              current.allowSubtaskModels !== true) ||
            (fields.allowOtherBrains === true &&
              current.allowOtherBrains !== true);
          if (choice?.enable || backup?.enable || widening || widensGuardrails)
            stepUp(conn);
          const {
            ownerCanRead,
            sharedMemory,
            acceptUntrustedModel: _tick,
            ...rest
          } = fields;
          const patch: Record<string, unknown> = Object.fromEntries(
            Object.entries(rest).filter(([, v]) => v !== undefined),
          );
          if (rest.sharedWith !== undefined || rest.visibility === "personal") {
            const grants =
              rest.visibility === "personal"
                ? []
                : [...new Set(rest.sharedWith ?? [])];
            patch.sharedWith = grants;
            patch.visibility = grants.length ? "shared" : "personal";
          } else if (
            rest.visibility === "shared" &&
            !current.sharedWith?.length
          ) {
            throw invalid("sharedWith: choose who can use this bot");
          }
          if (rest.sharedDevices !== undefined) {
            patch.sharedDevices =
              rest.sharedDevices === null
                ? null
                : [...new Set(rest.sharedDevices)];
          }
          if (rest.modelPresetId !== undefined) patch.model = null;
          else if (rest.model !== undefined) patch.modelPresetId = null;
          if (choice) {
            patch.model = choice.model ?? null;
            patch.modelPresetId = null;
            patch.reasoningEffort = choice.reasoningEffort ?? null;
            patch.brain = choice.brain;
          }
          if (backup !== undefined) patch.backupBrain = backup?.brain ?? null;
          const shared = (patch.visibility ?? current.visibility) === "shared";
          if (ownerCanRead === false || !shared) patch.ownerReadSince = null;
          else if (
            ownerCanRead === true &&
            current.ownerReadSince === undefined
          ) {
            patch.ownerReadSince = now();
          }
          if (sharedMemory === false || !shared) patch.sharedMemory = null;
          else if (sharedMemory === true) patch.sharedMemory = true;
          if (rest.sandbox !== undefined) patch.sandboxMigrated = null;
          patch.untrustedModelAck = null;
          if (patch.repos !== undefined) {
            patch.repos = normalizeRepos(
              userId,
              patch.repos as BotRepoAccess[],
            );
          }
          if (rest.proactive !== undefined) {
            patch.proactive = normalizeProactive(rest.proactive);
          }
          const brainChanged =
            effectiveBrainId(
              storage,
              userId,
              brainAfterUpdate(current, fields, choice),
            ) !== effectiveBrainId(storage, userId, current);
          const sessionResetNeeded =
            brainChanged ||
            [
              "tools",
              "skills",
              "instructions",
              "personality",
              "allowedDevices",
              "repos",
              "sandbox",
              "safetyPreset",
              "proactive",
              "sharedDevices",
            ].some((k) => patch[k] !== undefined);
          const removedGrantRepos: BotRepoAccess[] = [];
          const bot = stream.commit((emit) => {
            if (sessionResetNeeded) {
              storage.runtimeSessions.dropForBot(botId as BotId);
            }
            const b = storage.bots.update(userId, botId as BotId, patch);
            if (!b) return null;
            if (choice?.enable)
              storage.runtimeSettings.setEnabled(choice.enable, true);
            if (backup?.enable)
              storage.runtimeSettings.setEnabled(backup.enable, true);
            auditShares(
              userId,
              b,
              current.sharedWith ?? [],
              b.updatedAt,
              current,
            );
            if (tosRiskAck) {
              auditDone(userId, b.updatedAt, {
                botId: b.id,
                kind: "bot.tos_risk_acknowledged",
                detail: {
                  trigger: tosRiskAck.trigger,
                  sharedUserCount: tosRiskAck.sharedUserCount,
                  riskyBrains: tosRiskAck.riskyBrains.map((r) => ({
                    slot: r.slot,
                    brainId: r.brainId,
                    label: r.label,
                  })),
                },
                summary: `Confirmed ToS account-ban risk for shared bot "${b.name}"`,
              });
            }
            if (widening) {
              clearAlways(emit, userId, b.id);
              for (const r of storage.permissionGrants?.deleteForBot(
                userId,
                b.id,
              ) ?? []) {
                removedGrantRepos.push(r.repo);
              }
            } else if (storage.permissionGrants) {
              const activeGrants = storage.permissionGrants.listForBot(
                userId,
                b.id,
              );
              if (
                patch.allowedDevices !== undefined &&
                b.allowedDevices !== "all"
              ) {
                const kept = new Set<string>(b.allowedDevices);
                for (const g of activeGrants) {
                  if (g.kind === "device" && !kept.has(g.targetKey)) {
                    storage.permissionGrants.deleteMatchingTarget(
                      userId,
                      b.id,
                      "device",
                      g.targetKey,
                    );
                  }
                }
              }
              if (patch.tools !== undefined) {
                const kept = new Set<string>(b.tools);
                for (const g of activeGrants) {
                  if (g.kind === "tool" && !kept.has(g.targetKey)) {
                    storage.permissionGrants.deleteMatchingTarget(
                      userId,
                      b.id,
                      "tool",
                      g.targetKey,
                    );
                  }
                }
              }
              if (patch.repos !== undefined) {
                const kept = new Set<string>((b.repos ?? []).map(repoKey));
                for (const g of activeGrants) {
                  if (g.kind === "repo" && !kept.has(g.targetKey)) {
                    for (const r of storage.permissionGrants.deleteMatchingTarget(
                      userId,
                      b.id,
                      "repo",
                      g.targetKey,
                    )) {
                      removedGrantRepos.push(r.repo);
                    }
                  }
                }
              }
            }
            changed(emit, b);
            if (brainFieldsChanged(current, b)) {
              storeBrainBoundaries({
                storage,
                emit,
                userId,
                bot: b,
                at: now(),
              });
            }
            if (
              rest.sandbox !== undefined &&
              !sameSandbox(current.sandbox, b.sandbox)
            ) {
              auditSandbox(
                userId,
                b.id,
                current.sandbox,
                b.sandbox,
                b.updatedAt,
              );
            }
            if (
              (current.allowSubtaskModels === true) !==
                (b.allowSubtaskModels === true) ||
              (current.allowOtherBrains === true) !==
                (b.allowOtherBrains === true)
            ) {
              auditSubtaskGuardrails(
                userId,
                b.id,
                b.allowSubtaskModels === true,
                b.allowOtherBrains === true,
                b.updatedAt,
              );
            }
            return b;
          });
          if (!bot) throw notFound();
          if (patch.repos !== undefined || removedGrantRepos.length > 0) {
            const nextKeys = new Set((bot.repos ?? []).map(repoKey));
            const removed = [
              ...(patch.repos !== undefined
                ? (current.repos ?? []).filter((r) => !nextKeys.has(repoKey(r)))
                : []),
              ...removedGrantRepos.filter((r) => !nextKeys.has(repoKey(r))),
            ];
            if (patch.repos !== undefined || removed.length > 0) {
              options.onBotReposChange?.(
                userId,
                bot.id,
                bot.repos ?? [],
                removed,
              );
            }
          }
          if (bot.sharedWith?.some((id) => !current.sharedWith?.includes(id))) {
            introduce(bot);
          }
          return { bot };
        },

        "bot.delete": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          ownBots(userId);
          const current = storage.bots.get(userId, p.botId as BotId);
          if (!current || current.archivedAt !== undefined) {
            return { deleted: false };
          }
          if (current.primary) {
            throw new RpcError(
              ErrorCode.Conflict,
              "Your primary bot can't be deleted. Set another bot as primary first.",
            );
          }
          deleteBot(userId, current);
          return { deleted: true };
        },

        "bot.setPrimary": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          ownBots(userId);
          stepUp(conn);
          const botId = p.botId as BotId;
          const target = storage.bots.get(userId, botId);
          if (!target || target.archivedAt !== undefined) throw notFound();
          if (
            target.visibility === "shared" ||
            (target.sharedWith?.length ?? 0) > 0
          ) {
            throw new RpcError(
              ErrorCode.Conflict,
              "Unshare this bot before setting it as your primary bot.",
            );
          }
          if (options.hasGroupGateway?.(userId, target.id)) {
            throw new RpcError(
              ErrorCode.Conflict,
              "Disable multi-user group gateways on this bot before setting it as your primary bot.",
            );
          }
          const result = stream.commit((emit) => {
            const swapped = storage.bots.setPrimary(userId, target.id);
            if (!swapped) throw notFound();
            const changedPrimary =
              swapped.previous !== null || target.primary !== true;
            if (changedPrimary) {
              for (const b of storage.bots.list(userId)) {
                storage.runtimeSessions.dropForBot(b.id);
              }
              if (swapped.previous) changed(emit, swapped.previous);
              changed(emit, swapped.current);
              auditDone(userId, swapped.current.updatedAt, {
                kind: "bot.primary_changed",
                botId: swapped.current.id,
                detail: {
                  ...(swapped.previous
                    ? { fromBotId: swapped.previous.id }
                    : {}),
                  toBotId: swapped.current.id,
                },
                summary: swapped.previous
                  ? `Changed primary bot from "${swapped.previous.name}" to "${swapped.current.name}"`
                  : `Set "${swapped.current.name}" as primary bot`,
              });
            }
            return {
              bot: swapped.current,
              primaryBotId: swapped.current.id,
              ...(swapped.previous
                ? { previousPrimaryBotId: swapped.previous.id }
                : {}),
            };
          });
          return result;
        },

        "bot.memberConversations": (conn: ClientConnection, p) => {
          const { bot, since } = readable(conn.identity.userId, p.botId);
          const conversations = storage.conversations.listOthersWithBot(
            bot.id,
            bot.userId,
            since,
          );
          const at = now();
          for (const member of new Set(conversations.map((c) => c.userId))) {
            auditDone(
              member,
              at,
              {
                kind: "conversations.listed_by_owner",
                botId: bot.id,
                decision: "allow",
              },
              "ok",
            );
          }
          return { conversations };
        },

        "bot.readConversation": (conn: ClientConnection, p) => {
          const { bot, since } = readable(conn.identity.userId, p.botId);
          const conversation = storage.conversations.getOtherWithBot(
            bot.id,
            bot.userId,
            p.conversationId as ConversationId,
            since,
          );
          if (!conversation) throw notFound();
          auditDone(
            conversation.userId,
            now(),
            {
              kind: "conversation.read_by_owner",
              botId: bot.id,
              decision: "allow",
              detail: { conversationId: conversation.id },
            },
            "ok",
          );
          const messages = storage.messages
            .listByConversation(conversation.userId, conversation.id)
            .filter((m) => m.createdAt >= since);
          return { conversation, messages };
        },
      },
    },
  };
  return { handler, authoring, grantPermission };
}
