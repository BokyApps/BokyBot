/**
 * Bot management (H-20): `bot.list`, `bot.create`, `bot.update` and `bot.delete`.
 *
 * Only the Hub owner manages bots (Sarel, 2026-10-10): one admin creates, edits and deletes
 * them, and shares some with the household. Members only use the bots shared with them, so a
 * member's bot can never end up holding the owner's devices, and nobody else's bot steers runs
 * on them. Members creating their own bots is a v2 question. The owner of a bot is still the
 * connection's user (INV-03), and `update` and `delete` reach only the caller's own bots.
 * Every name a bot carries is checked against what exists and what the caller may reach:
 * a tool in the catalogue (or an MCP server's `mcp_` name, whose tools are only known at
 * run time), a loaded skill, a device the caller can access, a provider they may use. A
 * bot holding a name it can't use would fail at run time instead of here, and a device
 * id that names someone else's machine is no grant at all: the router re-checks access on
 * every call either way.
 *
 * A shared bot's instructions steer the runs of everyone it is shared with; their runs on it
 * are tainted (`other_user`). The UI can only send into an existing conversation, so sharing
 * a bot gives each member a conversation with it.
 *
 * Its sandbox (SB-02, INV-26) is checked here too: a `host` bot is never shared, a `scoped`
 * folder is on the caller's own device and passes `sandboxPathRefusal`, and a widening
 * needs a recent sign-in and clears the "always" approvals given on the bot's runs. Any
 * model the owner added may drive any bot (OB-96: SB-06/SB-11's model trust is gone). These
 * are client methods only, so no tool, and no model, can reach them (INV-08).
 *
 * OB-01 (Sarel 2026-10-31, INV-08's one exception): `BotAuthoring` lets a bot's
 * `create_bot`/`update_bot` set another bot's profile (name, instructions, avatar, brain,
 * model, reasoning) for the run's own user, through the same checks. It never sets a bot's
 * power: a bot it creates is personal and sandboxed, reaches at most its creator's devices,
 * and gets only tools and skills its creator has (never these tools themselves); an update
 * can't touch any of that.
 */
import {
  type Bot,
  type BotBrain,
  type BotFields,
  type BotId,
  type BotProactive,
  type BotRepoAccess,
  type BotSandbox,
  ClientToHub,
  type Conversation,
  type ConversationId,
  capabilitySelectionSource,
  type DeviceId,
  ErrorCode,
  type GitAccountId,
  type GitProviderKind,
  hasControlChars,
  ManagedRuntimeId,
  type ModelPresetId,
  type ModelRef,
  newId,
  normalizeBrain,
  type ReasoningEffort,
  RpcError,
  type RunId,
  type SandboxPath,
  STARTER_BOT_PRESETS,
  type UserId,
} from "@bokybot/protocol";
import type { z } from "zod";
import { brainFieldsChanged, storeBrainBoundaries } from "../agent/boundary.ts";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import { checkModel, checkModelPreset } from "../providers/manage.ts";
import { isTimeZone } from "../routines/cron.ts";
import type { Storage } from "../storage/index.ts";
import type { Emit, EventStream } from "../stream/event-stream.ts";
import { effectiveBrainId } from "./brain.ts";
import { BOT_AUTHORING_TOOLS } from "./tools.ts";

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
    ...(p.guidance !== undefined && p.guidance.length > 0
      ? { guidance: p.guidance }
      : {}),
  };
}

/** Bots one user may own, archived ones excluded. */
export const MAX_BOTS = 64;

/** `mcp_<server>` or `mcp_<server>_<tool>`: the forms `mcpEnabled` understands (H-45). */
export const MCP_NAME = /^mcp_[a-z][a-z0-9]{0,15}(?:_[a-z0-9_]{1,46})?$/;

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
    | "runtimeSessions"
    | "runtimeSettings"
    | "users"
  >;
  stream: Pick<EventStream, "commit" | "deleteConversation">;
  /**
   * Every tool name a bot may enable: built-ins, Hub tools, `subagent` and `delegate`.
   * User-scoped because a connector's tools (CN-09's Composio) exist only for the person
   * who linked the app.
   */
  toolNames: (userId: UserId) => ReadonlySet<string>;
  /**
   * OB-41: the same tools with a one-line summary from their catalogue description, for
   * `tool.catalog`. Absent: the catalogue lists names with an empty summary.
   */
  toolCatalog?: (
    userId: UserId,
  ) => readonly { name: string; summary?: string }[];
  /** The skills loaded now (K-01). */
  skillNames: () => ReadonlySet<string>;
  isOwner: (userId: UserId) => boolean;
  /**
   * Throws unless the caller signed in recently (`assertRecentAuth`). Kept for
   * option compatibility.
   */
  stepUp?: (conn: ClientConnection) => void;
  /** The Hub's data dir. */
  hubDataDir?: string;
  /**
   * OB-66: stops what a bot deletion must stop before its rows go — its own runs wherever
   * they are, every turn in the chats that go with it, its routines. The caller has already
   * checked the bot is the owner's. Optional so a unit test can delete rows without one.
   */
  beforeBotDelete?: (bot: Bot, chats: readonly Conversation[]) => void;
  accountReady?(
    runtimeId: ManagedRuntimeId,
    accountId: string,
  ): Promise<boolean>;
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
  now?: () => number;
}

type Fields = {
  [K in keyof z.infer<typeof BotFields>]?:
    | z.infer<typeof BotFields>[K]
    | undefined;
};

const SANDBOX_RANK = { sandboxed: 0, scoped: 1, host: 2 } as const;
const HOST_SANDBOX: BotSandbox = { mode: "host" };

/** The three access levels in the owner's words (SB-08's labels, SB-07's audit rows). */
const ACCESS_LABEL: Record<BotSandbox["mode"], string> = {
  sandboxed: "Sandboxed",
  scoped: "Folders",
  host: "Full access",
};

/** DF-57: the sent fields with the brain's model and effort in place of their own. */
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

/**
 * DF-57: a `brain` sent on `bot.create`/`bot.update`, as the columns it replaces. An API brain
 * is the bot's `model` and `reasoningEffort` (its `brain` column is rebuilt from them); a
 * harness brain clears both; null leaves the bot nothing of its own (OB-89: no Hub default).
 */
interface BrainChoice {
  brain: BotBrain;
  model?: ModelRef;
  reasoningEffort?: ReasoningEffort;
  /** A harness that is off: choosing it for a bot turns it on (`brains.md` (e)). */
  enable?: ManagedRuntimeId;
}

/**
 * OB-41: the brain a run will really use, as storage builds it (an API brain mirrors the
 * bot's model and effort), so a backup equal to the main brain can be refused.
 */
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

/**
 * OB-99: Antigravity runs only on the Hub owner's own unshared bots through the Hub's
 * one Antigravity account. The run layer refuses everything else too
 * (`antigravityRunRefusal`); this says so up front.
 */
function antigravityBrainRefusal(
  main: BotBrain,
  sharedAfter: boolean,
): string | null {
  const n = normalizeBrain(main);
  if (n.kind !== "harness" || n.runtimeId !== "antigravity") return null;
  if (n.accountId !== "default")
    return "brain: Antigravity has one account per Hub";
  if (sharedAfter)
    return "brain: an Antigravity bot can't be shared; it runs only for the Hub owner";
  return null;
}

/** OB-41: two brains are the same when every field a run reads is the same. */
function sameBrain(a: BotBrain, b: BotBrain): boolean {
  const key = (brain: BotBrain): string => {
    const n = normalizeBrain(brain);
    return n.kind === "api"
      ? `api\u0000${n.providerId ?? ""}\u0000${n.model ?? ""}\u0000${n.reasoning ?? ""}`
      : `harness\u0000${n.runtimeId}\u0000${n.accountId}\u0000${n.model ?? ""}\u0000${n.reasoning ?? ""}`;
  };
  return key(a) === key(b);
}

const pathsOf = (s: BotSandbox): SandboxPath[] =>
  s.mode === "scoped" ? s.paths : [];

/** The folders `to` lists that `from` didn't, on the same device. */
const newFolders = (from: BotSandbox, to: BotSandbox): SandboxPath[] =>
  pathsOf(to).filter(
    (p) =>
      !pathsOf(from).some((q) => q.device === p.device && q.path === p.path),
  );

/**
 * Whether two sandboxes grant the same access (SB-07): the same mode and the same
 * folders, each read-only or not. Saving the same access again is no change.
 */
function sameSandbox(a: BotSandbox, b: BotSandbox): boolean {
  if (a.mode !== b.mode) return false;
  const pa = pathsOf(a);
  const pb = pathsOf(b);
  if (pa.length !== pb.length) return false;
  return pa.every((p) =>
    pb.some((q) => q.device === p.device && q.path === p.path && q.ro === p.ro),
  );
}

/**
 * Whether `to` reaches anything `from` couldn't (SB-02): a wider mode, a new folder, or
 * a folder turned from `ro` to `rw`. A narrower or equal sandbox is not. Exported so the
 * config tools judge a `bot.update` sandbox with the same rule (OB-52).
 */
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

const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
const invalid = (message: string) =>
  new RpcError(ErrorCode.InvalidParams, message);

/** OB-41: a tool summary as one clean line of at most 200 characters. */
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

/**
 * Opens a conversation with `bot` for `userId` and tells their stream. The UI can only send
 * into an existing conversation, so a user who has none (new, or who just deleted the bot
 * they were chatting with) is given one with their oldest live bot.
 */
export function startConversation(
  storage: Pick<Storage, "conversations">,
  emit: Emit,
  userId: UserId,
  bot: Bot,
  at: number,
): void {
  // OB-61: a conversation the Hub opens for a user with none is that bot's main chat: it
  // is the one continuous chat they will keep, not a one-off. `getOrCreateMain` keeps the
  // one-per-user-and-bot rule even when this runs twice.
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

/** OB-01: what a bot may set on a bot: its profile, never its power. */
export interface AuthoredProfile {
  name?: string | undefined;
  instructions?: string | undefined;
  personality?: string | undefined;
  avatar?: string | undefined;
  /**
   * A harness must already be turned on. On `create`, absent: the creator's own brain
   * (OB-89: there is no Hub default to fall back on).
   */
  brain?: BotBrain | undefined;
}

/** Which bot and run made a change, for the audit row. */
export interface AuthoredBy {
  botId: BotId;
  runId?: RunId | undefined;
}

/**
 * OB-01: bot management for a bot's tools. Every method acts for `userId`, the run's user
 * (INV-03), on that user's own bots only, and throws an `RpcError` naming the field.
 */
export interface BotAuthoring {
  /** The user's own live bot, or undefined. */
  get(userId: UserId, botId: BotId): Bot | undefined;
  /** The user's own live bots. */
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
  /**
   * OB-01b: deletes one of the user's own personal bots as the Settings button does (it and
   * its chats are deleted, OB-66). Never Boss, never the bot asking, never a shared bot:
   * that also deletes other people's chats, so it stays a Settings action.
   */
  delete(userId: UserId, botId: BotId, by: AuthoredBy): Bot;
}

export function botManager(options: BotManagerOptions): ConnectionHandler {
  return createBotManager(options).handler;
}

export function createBotManager(options: BotManagerOptions): {
  handler: ConnectionHandler;
  authoring: BotAuthoring;
} {
  const { storage, stream } = options;
  const now = options.now ?? Date.now;

  /**
   * SB-07: the bot's access changed, and the owner reads that in the audit log. The row
   * names the level it went from and the one it is at, in the words of the bot editor
   * (SB-08): Sandboxed, Folders, Full access.
   */
  const auditSandbox = (
    userId: UserId,
    botId: BotId,
    from: BotSandbox,
    to: BotSandbox,
    at: number,
  ): void => {
    const row = storage.audit.open({
      userId,
      ts: at,
      kind: "bot.sandbox_changed",
      botId,
      detail: {
        from: { mode: from.mode },
        to: { mode: to.mode, paths: pathsOf(to).length },
      },
      summary: `Access changed: ${ACCESS_LABEL[from.mode]} → ${ACCESS_LABEL[to.mode]}`,
    });
    storage.audit.close(userId, row, { status: "done", closedAt: at });
  };

  /**
   * Throws on the first field the caller can't set; messages name the field, never a value.
   * On an update only what the change adds is checked: a bot keeps a tool that isn't
   * configured now, a skill since removed or a device since revoked, so re-saving it as it
   * is never fails (they do nothing at run time, where access is checked again).
   */
  const check = (userId: UserId, f: Fields, current?: Bot): void => {
    // OB-41: personality reaches a prompt next to instructions, so it may hold tab and
    // newlines only; the message names the field and never echoes the value.
    if (
      f.personality !== undefined &&
      hasControlChars(f.personality.replace(/[\t\n\r]/g, ""))
    ) {
      throw invalid("personality: no control characters but tab and newline");
    }
    // "all" grants no particular id, so moving from it to a list checks the whole list.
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
      const source = capabilitySelectionSource(selection);
      if (
        source?.kind === "provider" &&
        !storage.providers.getUsable(userId, source.providerId)
      )
        throw notFound();
    }
    if (f.tools) {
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
    if (Array.isArray(f.allowedDevices)) {
      if (
        added(f.allowedDevices, current?.allowedDevices).some(
          (d) => !storage.devices.getAccessible(userId, d as DeviceId),
        )
      ) {
        throw invalid("allowedDevices: not a device you can reach");
      }
    }
    if (f.repos !== undefined) {
      normalizeRepos(userId, f.repos);
    }
    const sameModel =
      f.model !== undefined &&
      current?.model?.providerId === f.model.providerId &&
      current.model.model === f.model.model;
    if (f.model && !sameModel) checkModel(storage, userId, f.model as ModelRef);
    if (f.modelPresetId !== undefined) {
      checkModelPreset(storage, userId, f.modelPresetId as ModelPresetId);
    }
    const willShare =
      f.sharedWith !== undefined
        ? f.sharedWith.length > 0
        : (f.visibility ?? current?.visibility ?? "personal") === "shared";
    if (
      f.sharedWith?.some((id) => {
        const user = storage.users.get(id);
        return id === userId || !user || user.disabled;
      })
    )
      throw invalid("sharedWith: choose enabled Hub users other than yourself");
    if (f.visibility === "personal" && f.sharedWith?.length) {
      throw invalid("sharedWith: a personal bot cannot have recipients");
    }
    if (willShare && !(f.sharedWith ?? current?.sharedWith)?.length) {
      throw invalid("sharedWith: choose who can use this bot");
    }
    if (f.sandbox) {
      for (const p of newFolders(current?.sandbox ?? HOST_SANDBOX, f.sandbox)) {
        // Mounting a folder is the device owner's call, so only the caller's own devices.
        const device = storage.devices.get(userId, p.device as DeviceId);
        if (!device || device.revokedAt !== undefined) {
          throw invalid("sandbox: not a device of yours");
        }
      }
    }
    if (f.ownerCanRead === true && !willShare) {
      throw invalid("ownerCanRead: only on a shared bot");
    }
    if (f.sharedMemory === true && !willShare) {
      throw invalid("sharedMemory: only on a shared bot");
    }
    if (f.proactive !== undefined && f.proactive !== null) {
      if (
        (f.proactive.quietHoursStart !== undefined) !==
        (f.proactive.quietHoursEnd !== undefined)
      ) {
        throw invalid(
          "proactive: quietHoursStart and quietHoursEnd must be set together",
        );
      }
      if (f.proactive.timezone && !isTimeZone(f.proactive.timezone)) {
        throw invalid("proactive: not a known IANA timezone");
      }
      if (
        f.proactive.guidance !== undefined &&
        hasControlChars(f.proactive.guidance.replace(/[\t\n\r]/g, ""))
      ) {
        throw invalid("proactive: guidance may not contain control characters");
      }
    }
  };

  const repoKey = (r: Pick<BotRepoAccess, "accountId" | "owner" | "name">) =>
    `${r.accountId}:${r.owner.toLowerCase()}/${r.name.toLowerCase()}`;

  const normalizeRepos = (
    userId: UserId,
    repos: readonly BotRepoAccess[],
  ): BotRepoAccess[] => {
    const out: BotRepoAccess[] = [];
    const seen = new Set<string>();
    for (const r of repos) {
      const key = repoKey(r);
      if (seen.has(key)) continue;
      seen.add(key);
      const account = options.gitAccounts?.get(userId, r.accountId);
      if (options.gitAccounts && !account) {
        throw invalid("repos: unknown or unavailable Git account");
      }
      out.push({
        accountId: r.accountId,
        provider: account?.provider ?? r.provider,
        baseUrl: account?.baseUrl ?? r.baseUrl,
        owner: r.owner,
        name: r.name,
        ...(r.defaultBranch ? { defaultBranch: r.defaultBranch } : {}),
        permission: r.permission,
      });
    }
    return out;
  };

  /** DF-57: checks a sent `brain` and returns what it sets. Never trusts its ids. */
  const brainChoice = async (sent: BotBrain | null): Promise<BrainChoice> => {
    if (sent === null) return { brain: { kind: "api" } };
    const brain = normalizeBrain(sent);
    if (brain.kind === "api") {
      if (!brain.providerId) return { brain: { kind: "api" } };
      if (!brain.model) throw invalid("brain: choose one of its models");
      return {
        brain: { kind: "api" },
        model: { providerId: brain.providerId, model: brain.model },
        ...(brain.reasoning ? { reasoningEffort: brain.reasoning } : {}),
      };
    }
    if (brain.kind !== "harness") throw invalid("brain: not a brain");
    const id = ManagedRuntimeId.safeParse(brain.runtimeId);
    if (!id.success) throw invalid("brain: not a brain this Hub has");
    if (
      options.accountReady
        ? !(await options.accountReady(id.data, brain.accountId))
        : brain.accountId !== "default"
    )
      throw invalid("brain: not an account this Hub has");
    return {
      brain,
      ...(storage.runtimeSettings.enabled(id.data) ? {} : { enable: id.data }),
    };
  };

  /**
   * OB-41: checks a sent `backupBrain` and returns the brain to store, or null to clear it.
   * It is validated exactly like `brain` (its API provider and model, a harness account),
   * but it never touches the bot's `model` or `reasoningEffort` columns.
   */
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
      checkModel(storage, userId, {
        providerId: brain.providerId,
        model: brain.model,
      });
      return { brain };
    }
    // OB-99: a backup runs when the main brain can't, unattended by definition.
    if (brain.kind === "harness" && brain.runtimeId === "antigravity")
      throw invalid(
        "backupBrain: Antigravity can't be a backup brain; it runs only as a primary brain for the Hub owner",
      );
    const choice = await brainChoice(brain);
    return {
      brain: choice.brain,
      ...(choice.enable ? { enable: choice.enable } : {}),
    };
  };

  /** The bot as a brain change leaves it before the rest is applied: no model of its own. */
  const withoutModel = (bot: Bot | undefined): Bot | undefined => {
    if (!bot) return bot;
    const { model: _m, modelPresetId: _p, ...rest } = bot;
    return rest as Bot;
  };

  /**
   * OB-50: the brain-carrying fields a `bot.update` leaves, for the identity a session may
   * not outlive. A sent brain replaces the model, named model and effort; otherwise a named
   * model wins over an inline one and setting either clears the other (DA-02), exactly as
   * the patch below does.
   */
  const brainAfterUpdate = (
    current: Bot,
    fields: Fields,
    choice: BrainChoice | undefined,
  ): {
    brain?: BotBrain | undefined;
    model?: ModelRef | undefined;
    modelPresetId?: ModelPresetId | undefined;
  } => {
    if (choice)
      return {
        brain: choice.brain,
        ...(choice.model ? { model: choice.model } : {}),
      };
    if (fields.modelPresetId !== undefined)
      return {
        brain: current.brain,
        modelPresetId: fields.modelPresetId as ModelPresetId,
      };
    if (fields.model !== undefined)
      return { brain: current.brain, model: fields.model as ModelRef };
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

  /**
   * SB-02: an "always" given while the bot was boxed in must not carry over to what it can
   * reach now. Each risk an "always" on the bot's runs set to auto asks again, as it did
   * before that click: tightening only, and only on the caller's own devices.
   */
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
      const to =
        updated.revokedAt === undefined
          ? [updated.userId, ...updated.sharedWith]
          : [updated.userId];
      for (const u of to) {
        emit(u, { type: "device.updated", data: { device: updated } });
      }
      const ts = now();
      const row = storage.audit.open({
        userId,
        ts,
        kind: "policy.changed",
        deviceId,
        botId,
        detail: { via: "bot.sandbox", risk },
      });
      storage.audit.close(userId, row, { status: "done", closedAt: ts });
    }
  };

  /** Checked before anything else, so a member learns nothing about which bots exist. */
  const ownerOnly = (userId: UserId): void => {
    if (!options.isOwner(userId)) {
      throw new RpcError(
        ErrorCode.Forbidden,
        "only the Hub owner manages bots",
      );
    }
  };

  /**
   * The caller's own shared bot with owner reading on, and since when; NotFound for
   * anything else, alike, so the answer doesn't say which part failed.
   */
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

  /** Each chosen member who has no live conversation with a newly shared bot gets one. */
  const introduce = (bot: Bot): void => {
    stream.commit((emit) => {
      const at = now();
      for (const user of storage.users.list(bot.userId)) {
        if (!bot.sharedWith?.includes(user.id) || user.disabled) continue;
        const chats = storage.conversations.list(user.id, { limit: 1000 });
        if (chats.some((c) => c.botId === bot.id)) continue;
        startConversation(storage, emit, user.id, bot, at);
      }
    });
  };

  const auditShares = (
    userId: UserId,
    bot: Bot,
    before: readonly UserId[],
    at: number,
  ): void => {
    const after = bot.sharedWith ?? [];
    for (const target of new Set([...before, ...after])) {
      if (before.includes(target) === after.includes(target)) continue;
      const shared = after.includes(target);
      const id = storage.audit.open({
        userId,
        ts: at,
        botId: bot.id,
        kind: shared ? "bot.shared" : "bot.unshared",
        detail: { targetUserId: target },
      });
      storage.audit.close(userId, id, { status: "done", closedAt: at });
    }
  };

  /** OB-01: every open client of the owner shows the change at once. */
  const changed = (emit: Emit, bot: Bot): void => {
    emit(bot.userId, { type: "bot.changed", data: { bot } });
  };

  /** OB-01: one audit row per change a bot made, naming that bot and its run. */
  const auditAuthored = (
    userId: UserId,
    kind: "bot.created" | "bot.updated" | "bot.deleted",
    bot: Bot,
    by: AuthoredBy,
    fields: string[],
  ): void => {
    const row = storage.audit.open({
      userId,
      ts: bot.updatedAt,
      kind,
      botId: bot.id,
      ...(by.runId ? { runId: by.runId } : {}),
      detail: { via: "tool", byBotId: by.botId, fields },
      summary: `${kind === "bot.created" ? "Created" : kind === "bot.deleted" ? "Deleted" : "Changed"} ${bot.name} (by a bot)`,
    });
    storage.audit.close(userId, row, {
      status: "done",
      closedAt: bot.updatedAt,
    });
  };

  /** A harness that is off is the owner's to turn on (DF-49's step-up), never a bot's. */
  const authoredChoice = async (
    sent: BotBrain | undefined,
  ): Promise<BrainChoice | undefined> => {
    if (sent === undefined) return undefined;
    const choice = await brainChoice(sent);
    if (choice.enable) {
      throw invalid(
        "brain: that harness is turned off; the owner turns it on in Settings > Brains",
      );
    }
    return choice;
  };

  /**
   * OB-66: deletes a bot outright, with every chat led by it, for every user (Sarel: "I
   * don't want to see archived bots or chats … just delete outright"). Each chat gets its
   * `conversation.deleted` tombstone on its own owner's stream, so open clients drop it and
   * its events; a group where the bot was only a participant keeps its chat and loses the
   * bot from its participants. Its runs in those groups and its memory rows go too (they
   * name a bot that no longer exists); its routines and pending memory writes cascade with
   * the bot row. Audit rows are never touched (INV-20). Every user whose list held the bot
   * hears `bot.deleted`, so the switcher re-reads `bot.list`.
   */
  const deleteBot = (userId: UserId, current: Bot): Bot => {
    const at = now();
    // A card run's record (OB-66) is not a chat: it stays, and so does the bot it names. Only
    // a bot made before `projectBot` stopped reusing live bots can hold one (Sol, #483).
    const all = storage.conversations.listAllWithBot(current.id);
    const records = all.filter((c) =>
      storage.conversations.isRunRecord(c.userId, c.id),
    );
    const chats = all.filter((c) => !records.includes(c));
    // Stop what is running first: its own turns wherever they are, and every turn in the
    // chats that go. A refused event can't crash a run, but a stopped one doesn't keep
    // calling tools for a bot the owner just deleted.
    options.beforeBotDelete?.(current, chats);
    const touched = new Set<UserId>([userId, ...(current.sharedWith ?? [])]);
    for (const conversation of chats) {
      touched.add(conversation.userId);
      stream.deleteConversation(conversation.userId, conversation.id);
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
    // Runs by the bot in a chat that stays (a member's group) name it: they go with it, its
    // messages in that chat stay. Then its own rows, then the bot itself.
    storage.memories.deleteForBot(current.id);
    if (records.length > 0) {
      // Its card runs keep their records: the bot becomes a hidden carrier, never listed or
      // chatted with again, instead of a deleted row their runs would point at.
      storage.bots.update(userId, current.id, { archivedAt: at });
    } else {
      storage.runs.deleteForBot(current.id);
      storage.bots.delete(userId, current.id);
    }
    stream.commit((emit) => {
      for (const u of touched) {
        emit(u, { type: "bot.deleted", data: { botId: current.id } });
      }
      // OB-61: a user left with nothing to chat in gets one with the oldest bot they can
      // still see, as deleting a bot always did.
      for (const u of touched) {
        if (storage.conversations.list(u).length > 0) continue;
        const next = storage.bots.listVisible(u)[0];
        if (next) startConversation(storage, emit, u, next, at);
      }
    });
    if (current.repos?.length) {
      options.onBotReposChange?.(userId, current.id, [], current.repos);
    }
    return current;
  };

  const authoring: BotAuthoring = {
    get: (userId, botId) => {
      const bot = storage.bots.get(userId, botId);
      return bot && bot.archivedAt === undefined ? bot : undefined;
    },
    list: (userId) => storage.bots.list(userId),

    create: async (userId, creator, profile, by) => {
      ownerOnly(userId);
      if (creator.userId !== userId || creator.archivedAt !== undefined) {
        throw notFound();
      }
      // A new bot gets its creator's limits or narrower, never the power to make more.
      const inheritable = creator.tools.filter(
        (t) => !BOT_AUTHORING_TOOLS.has(t),
      );
      const tools = [...new Set(profile.tools ?? inheritable)];
      if (tools.some((t) => !inheritable.includes(t))) {
        throw invalid("tools: only tools you have yourself");
      }
      const skills = [...new Set(profile.skills ?? [])];
      if (skills.some((s) => !creator.skills.includes(s))) {
        throw invalid("skills: only skills you have yourself");
      }
      // OB-89: no brain named takes the creator's own (Boss's), checked again as if sent:
      // a harness account still ready and on, a provider the user may still use.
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
      const choice = await authoredChoice(inherited);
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
      check(userId, p);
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
          tools,
          skills,
          // Its creator's devices, never more (OB-01 review: a harness bot needs the Hub's
          // own device for its workspace, so "none" left it unable to answer at all).
          allowedDevices: (creator.allowedDevices === "all"
            ? "all"
            : [...creator.allowedDevices]) as Bot["allowedDevices"],
          visibility: "personal",
          sharedWith: [],
          // Inherit confinement from the creator: a sandboxed or scoped bot can never create
          // a bot with full host access (Codex review HIGH #2).
          sandbox:
            creator.sandbox?.mode === "host"
              ? HOST_SANDBOX
              : { mode: "sandboxed" },
          createdAt: at,
          updatedAt: at,
        });
        auditAuthored(userId, "bot.created", created, by, [
          "name",
          ...(profile.instructions !== undefined ? ["instructions"] : []),
          ...(profile.personality !== undefined ? ["personality"] : []),
          ...(profile.avatar !== undefined ? ["avatar"] : []),
          ...(profile.brain !== undefined ? ["brain"] : []),
        ]);
        changed(emit, created);
        return created;
      });
      return { bot };
    },

    update: async (userId, botId, profile, by) => {
      ownerOnly(userId);
      const current = storage.bots.get(userId, botId);
      if (!current || current.archivedAt !== undefined) throw notFound();
      // A shared bot's instructions steer other people's runs: that stays the owner's call.
      if (current.visibility === "shared") {
        throw invalid("bot: a shared bot is changed in Settings, not by a bot");
      }
      // A bot with more than a sandbox is the owner's to move to another brain: a bot may
      // reshape a sandboxed bot, never one that reaches the owner's own machine.
      if (profile.brain !== undefined && current.sandbox.mode !== "sandboxed") {
        throw invalid(
          "brain: this bot has more than a sandbox; the owner changes its brain in Settings",
        );
      }
      const choice = await authoredChoice(profile.brain);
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
      const before = choice ? withoutModel(current) : current;
      check(userId, fields, before);
      const patch: Record<string, unknown> = { ...given };
      if (choice) {
        patch.model = choice.model ?? null;
        patch.modelPresetId = null;
        patch.reasoningEffort = choice.reasoningEffort ?? null;
        patch.brain = choice.brain;
      }
      // OB-96: a stale model tick from an older Hub is cleared with the save.
      patch.untrustedModelAck = null;
      const names = Object.keys(given).concat(choice ? ["brain"] : []);
      if (names.length === 0) throw invalid("nothing to change");
      const bot = stream.commit((emit) => {
        // OB-01 review: the checks above awaited, and a person may have shared, archived or
        // widened the bot meanwhile. Any change since it was read refuses the whole update.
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
        // OB-50/DF-58: a brain change (runtime, account or API provider, not a model)
        // drops the bot's sessions, so switching away and back never revives a stale one.
        // An API choice names its provider in `choice.model`; `choice.brain` alone omits it.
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
          // OB-62: a brain change leaves its lighter divider in this user's chats with the
          // bot, in the same commit as the bot row and its event.
          if (brainFieldsChanged(current, b)) {
            storeBrainBoundaries({
              storage,
              emit,
              userId,
              bot: b,
              at: now(),
            });
          }
        }
        return b;
      });
      if (!bot) throw notFound();
      return { bot };
    },
    delete(userId, botId, by) {
      ownerOnly(userId);
      const current = storage.bots.get(userId, botId);
      if (!current || current.archivedAt !== undefined) throw notFound();
      if (current.primary) throw invalid("bot: Boss can't be deleted");
      if (current.id === by.botId)
        throw invalid("bot: a bot can't delete itself");
      if (current.visibility === "shared")
        throw invalid(
          "bot: it is shared with others, so deleting it is the owner's to do in Settings",
        );
      const fresh = storage.bots.get(userId, botId);
      if (
        !fresh ||
        fresh.archivedAt !== undefined ||
        fresh.visibility === "shared" ||
        fresh.primary
      )
        throw new RpcError(
          ErrorCode.Conflict,
          "bot: it changed meanwhile; read it again",
        );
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
          // D-03: Boss is the bot flagged primary, so a rename, a new avatar or a namesake
          // never changes which bot it is.
          const primary = own.find((b) => b.primary);
          // The caller's own bots first, then the ones others share with them; OB-86: then
          // the caller's own order, if they set one. A bot it doesn't name keeps that place
          // after the named ones (a stable sort), so a new bot shows up at the bottom.
          const listed = [
            ...own,
            ...visible
              .filter((b) => b.userId !== userId)
              .map((b) => ({ ...b, sharedWith: [] })),
          ];
          const position = new Map(
            storage.bots.order(userId).map((id, i) => [id as string, i]),
          );
          const at = (b: Bot) => position.get(b.id) ?? Number.MAX_SAFE_INTEGER;
          return {
            bots: listed.sort((a, b) => at(a) - at(b)),
            ...(primary ? { primaryBotId: primary.id } : {}),
          };
        },

        /**
         * OB-86: the caller's own bot order. Any signed-in user (a member orders the bots
         * shared with them too); only ids `bot.list` shows them are kept, once each, so an
         * id from another user's list is never stored and never confirmed.
         */
        "bot.reorder": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const visible = new Set<string>(
            storage.bots.listVisible(userId).map((b) => b.id),
          );
          const botIds = [...new Set(p.botIds)].filter((id) => visible.has(id));
          storage.bots.setOrder(userId, botIds);
          return { botIds };
        },

        /**
         * OB-41: the Tools checklist's catalogue. Owner only, before any lookup, like every
         * bot method; the names are the same set a bot may enable, each with its own
         * one-line summary, sorted by name.
         */
        "tool.catalog": (conn: ClientConnection) => {
          const userId = conn.identity.userId;
          ownerOnly(userId);
          const summaries = new Map(
            (options.toolCatalog?.(userId) ?? []).map((t) => [
              t.name,
              t.summary ?? "",
            ]),
          );
          return {
            tools: [...options.toolNames(userId)].sort().map((name) => ({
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
          // OB-89: each starter carries the brain setup picked, checked exactly as a bot's
          // own (`brainChoice`: a ready harness account; `check`: a provider the owner may
          // use). There is no Hub default to fall back on. A retry with a receipt skips it.
          const choices = receiptOf()
            ? []
            : await Promise.all(
                p.bots.map((pick) =>
                  pick.brain === undefined
                    ? undefined
                    : brainChoice(pick.brain),
                ),
              );
          const hasReceipt = Boolean(receiptOf());
          if (!hasReceipt && choices.some((c) => c?.enable)) stepUp(conn);
          return stream.commit((emit) => {
            const receipt = receiptOf();
            if (receipt) {
              return ClientToHub["bot.starters.create"].result.parse(
                // DF-60: receipts retain their original JSON, including DF-32 brains.
                // Normalize only this stored result; RPC inputs still require an account.
                JSON.parse(receipt.result, (key, value: unknown) => {
                  if (
                    key === "brain" &&
                    value !== null &&
                    typeof value === "object" &&
                    "kind" in value &&
                    value.kind === "runtime"
                  ) {
                    return {
                      ...value,
                      kind: "harness",
                      accountId:
                        "accountId" in value ? value.accountId : "default",
                    };
                  }
                  return value;
                }),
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
                if (proactive) {
                  if (
                    (proactive.quietHoursStart !== undefined) !==
                    (proactive.quietHoursEnd !== undefined)
                  ) {
                    throw invalid(
                      "proactive: quietHoursStart and quietHoursEnd must be set together",
                    );
                  }
                  if (proactive.timezone && !isTimeZone(proactive.timezone)) {
                    throw invalid("proactive: not a known IANA timezone");
                  }
                  if (
                    proactive.guidance !== undefined &&
                    hasControlChars(proactive.guidance.replace(/[\t\n\r]/g, ""))
                  ) {
                    throw invalid(
                      "proactive: guidance may not contain control characters",
                    );
                  }
                }
                if (choice?.brain.kind === "harness")
                  return {
                    preset,
                    brain: choice.brain,
                    avatar,
                    ...(proactive ? { proactive } : {}),
                  };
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
            for (const c of choices)
              if (c?.enable) storage.runtimeSettings.setEnabled(c.enable, true);
            const at = now();
            const tools = options.toolNames(userId);
            const knownSkills = options.skillNames();
            const bots = selected.map((pick, i) => {
              const sandbox: BotSandbox =
                "sandbox" in pick.preset ? pick.preset.sandbox : HOST_SANDBOX;
              const safetyPreset =
                "safetyPreset" in pick.preset
                  ? pick.preset.safetyPreset
                  : undefined;
              const created = storage.bots.create(userId, {
                id: newId("bot"),
                // Boss sorts first: it is the required preset, and the primary bot (D-03).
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
                sandbox,
                ...(safetyPreset ? { safetyPreset } : {}),
                ...(pick.proactive ? { proactive: pick.proactive } : {}),
                createdAt: at + i,
                updatedAt: at + i,
              });
              // SB-07: a starter born with restricted sandbox records it in the audit log.
              if (created.sandbox.mode !== "host") {
                auditSandbox(
                  userId,
                  created.id,
                  HOST_SANDBOX,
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
          ownerOnly(userId);
          const { brain: sent, backupBrain: backupSent, ...fields } = given;
          const choice =
            sent === undefined ? undefined : await brainChoice(sent);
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
          if (backup?.brain && sameBrain(backup.brain, main)) {
            throw invalid("backupBrain: same as the main brain");
          }
          const agy = antigravityBrainRefusal(
            main,
            (p.sharedWith?.length ?? 0) > 0,
          );
          if (agy) throw invalid(agy);
          // Turning a harness on is `runtime.enable`'s step-up (DF-49), here too.
          if (choice?.enable || backup?.enable) stepUp(conn);
          check(userId, withBackup);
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
              tools: p.tools ?? [],
              skills: p.skills ?? [],
              // Nothing until the user picks: a new bot reaches no device by default.
              allowedDevices: (p.allowedDevices ?? []) as Bot["allowedDevices"],
              ...(repos?.length ? { repos } : {}),
              visibility: p.sharedWith?.length ? "shared" : "personal",
              sharedWith: [...new Set(p.sharedWith ?? [])],
              ...(p.ownerCanRead ? { ownerReadSince: at } : {}),
              ...(p.sharedMemory ? { sharedMemory: true as const } : {}),
              ...(p.safetyPreset ? { safetyPreset: p.safetyPreset } : {}),
              ...(proactive ? { proactive } : {}),
              sandbox: p.sandbox ?? HOST_SANDBOX,
              ...(choice?.brain.kind === "harness"
                ? { brain: choice.brain }
                : {}),
              ...(backup?.brain ? { backupBrain: backup.brain } : {}),
              createdAt: at,
              updatedAt: at,
            });
            if (choice?.enable)
              storage.runtimeSettings.setEnabled(choice.enable, true);
            if (backup?.enable)
              storage.runtimeSettings.setEnabled(backup.enable, true);
            auditShares(userId, created, [], at);
            changed(emit, created);
            return created;
          });
          if (bot.repos?.length) {
            options.onBotReposChange?.(userId, bot.id, bot.repos, []);
          }
          if (bot.visibility === "shared") introduce(bot);
          if (bot.sandbox.mode !== "host") {
            auditSandbox(userId, bot.id, HOST_SANDBOX, bot.sandbox, at);
          }
          return { bot };
        },

        "bot.update": async (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          ownerOnly(userId);
          const { botId, brain: sent, backupBrain: backupSent, ...given } = p;
          // OB-41 (Sol, #438): the async brain checks come first, and the bot is read after
          // them. From that read to the commit nothing yields, so every gate below judges the
          // bot this write lands on; read before them, a concurrent widening to host could
          // slip past the access checks while these awaited.
          const choice =
            sent === undefined ? undefined : await brainChoice(sent);
          const backup =
            backupSent === undefined
              ? undefined
              : await backupChoice(userId, backupSent);
          const current = storage.bots.get(userId, botId as BotId);
          if (!current || current.archivedAt !== undefined) throw notFound();
          // DF-57: a brain replaces the bot's model, named model and effort, so they are
          // checked as if the bot had none of its own before.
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
          // The backup this save leaves: the one sent, else the stored one, so moving the
          // main brain onto the backup is refused as well.
          const backupAfter =
            backup !== undefined ? backup?.brain : current.backupBrain;
          if (backupAfter && sameBrain(backupAfter, main)) {
            throw invalid("backupBrain: same as the main brain");
          }
          // OB-99: the bot as this save leaves it — its brain and whether it is shared.
          const agy = antigravityBrainRefusal(
            main,
            given.visibility === "personal"
              ? false
              : given.sharedWith !== undefined
                ? given.sharedWith.length > 0
                : current.visibility === "shared" ||
                  (current.sharedWith?.length ?? 0) > 0,
          );
          if (agy) throw invalid(agy);
          const before = choice ? withoutModel(current) : current;
          if (choice?.enable || backup?.enable) stepUp(conn);
          check(userId, withBackup, before);
          const widening =
            fields.sandbox !== undefined &&
            widensSandbox(current.sandbox, fields.sandbox);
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
          // A named model and an inline one are exclusive; the named one wins at run time
          // (DA-02), so setting one clears the other rather than leaving stale dead data.
          if (rest.modelPresetId !== undefined) patch.model = null;
          else if (rest.model !== undefined) patch.modelPresetId = null;
          if (choice) {
            patch.model = choice.model ?? null;
            patch.modelPresetId = null;
            patch.reasoningEffort = choice.reasoningEffort ?? null;
            patch.brain = choice.brain;
          }
          // OB-41: a sent backup brain is stored normalized; null clears it.
          if (backup !== undefined) patch.backupBrain = backup?.brain ?? null;
          // The reading window: it opens when the setting turns on (and stays put while it
          // stays on), and closes when it turns off or the bot stops being shared, so
          // turning it on again never reaches back past that moment.
          const shared = (patch.visibility ?? current.visibility) === "shared";
          if (ownerCanRead === false || !shared) patch.ownerReadSince = null;
          else if (
            ownerCanRead === true &&
            current.ownerReadSince === undefined
          ) {
            patch.ownerReadSince = now();
          }
          // Shared memory ends with sharing; its notes stay with the bot (decisions.md
          // 2026-10-10), so turning it on again brings them back.
          if (sharedMemory === false || !shared) patch.sharedMemory = null;
          else if (sharedMemory === true) patch.sharedMemory = true;
          // The owner picked a mode: the migration's "pick one" flag has done its job (SB-08).
          if (rest.sandbox !== undefined) patch.sandboxMigrated = null;
          // OB-96: model trust is gone, and a stale tick from an older Hub goes with it.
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
          // OB-50/DF-58: a brain change (runtime, account or API provider, not a model or
          // a level) drops the bot's sessions, so its next turn starts from the hand-over
          // of the whole chat on the new brain.
          const brainBefore = effectiveBrainId(storage, userId, current);
          const brainAfter = effectiveBrainId(
            storage,
            userId,
            brainAfterUpdate(current, fields, choice),
          );
          const sessionResetNeeded =
            brainAfter !== brainBefore ||
            patch.tools !== undefined ||
            patch.skills !== undefined ||
            patch.instructions !== undefined ||
            patch.personality !== undefined ||
            patch.allowedDevices !== undefined ||
            patch.repos !== undefined ||
            patch.sandbox !== undefined ||
            patch.safetyPreset !== undefined ||
            patch.proactive !== undefined;
          // The widened bot and its cleared "always" approvals land together, or not at all.
          const bot = stream.commit((emit) => {
            if (sessionResetNeeded) {
              storage.runtimeSessions.dropForBot(botId as BotId);
            }
            const b = storage.bots.update(userId, botId as BotId, patch);
            if (b && choice?.enable)
              storage.runtimeSettings.setEnabled(choice.enable, true);
            if (b && backup?.enable)
              storage.runtimeSettings.setEnabled(backup.enable, true);
            if (b)
              auditShares(userId, b, current.sharedWith ?? [], b.updatedAt);
            if (b && widening) clearAlways(emit, userId, b.id);
            if (b) changed(emit, b);
            // OB-62: a user's brain change marks their chats with the bot as the bot's new
            // brain, informational only (the hand-over still carries the conversation).
            if (b && brainFieldsChanged(current, b)) {
              storeBrainBoundaries({
                storage,
                emit,
                userId,
                bot: b,
                at: now(),
              });
            }
            // SB-07: the access changed, and the owner reads that in the audit log. Only
            // a real change: saving the same mode again says nothing new.
            if (
              b &&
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
            return b;
          });
          if (!bot) throw notFound();
          if (patch.repos !== undefined) {
            const nextKeys = new Set((bot.repos ?? []).map(repoKey));
            const removed = (current.repos ?? []).filter(
              (r) => !nextKeys.has(repoKey(r)),
            );
            options.onBotReposChange?.(
              userId,
              bot.id,
              bot.repos ?? [],
              removed,
            );
          }
          if (bot.sharedWith?.some((id) => !current.sharedWith?.includes(id))) {
            introduce(bot);
          }
          return { bot };
        },

        "bot.delete": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          ownerOnly(userId);
          const current = storage.bots.get(userId, p.botId as BotId);
          if (!current || current.archivedAt !== undefined) {
            return { deleted: false };
          }
          if (current.primary) {
            throw new RpcError(ErrorCode.Conflict, "Boss can't be deleted");
          }
          // OB-66: the bot, its chats for every user, its routines and its memory rows go,
          // in one operation; each affected user hears the chat tombstones and `bot.deleted`.
          deleteBot(userId, current);
          return { deleted: true };
        },

        "bot.memberConversations": (conn: ClientConnection, p) => {
          const { bot, since } = readable(conn.identity.userId, p.botId);
          const conversations = storage.conversations.listOthersWithBot(
            bot.id,
            bot.userId,
            since,
          );
          // A title is its conversation's first message: listing is reading too, so each
          // member whose conversations were listed sees it in their audit log (#36 F2).
          const at = now();
          for (const member of new Set(conversations.map((c) => c.userId))) {
            const row = storage.audit.open({
              userId: member,
              ts: at,
              kind: "conversations.listed_by_owner",
              botId: bot.id,
              decision: "allow",
            });
            storage.audit.close(member, row, { status: "ok", closedAt: at });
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
          const at = now();
          // The member sees every read in their own audit log (decisions.md 2026-10-09).
          const row = storage.audit.open({
            userId: conversation.userId,
            ts: at,
            kind: "conversation.read_by_owner",
            botId: bot.id,
            decision: "allow",
            detail: { conversationId: conversation.id },
          });
          storage.audit.close(conversation.userId, row, {
            status: "ok",
            closedAt: at,
          });
          const messages = storage.messages
            .listByConversation(conversation.userId, conversation.id)
            .filter((m) => m.createdAt >= since);
          return { conversation, messages };
        },
      },
    },
  };
  return { handler, authoring };
}
