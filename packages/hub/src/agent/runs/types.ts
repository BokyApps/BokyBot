/**
 * RF-11: Public and shared internal types for the agent loop and its run-origin strategies.
 *
 * Re-exported verbatim by `packages/hub/src/agent/loop.ts` so every external caller keeps
 * identical imports while `runs/*`, `harness/*`, and `cost/*` share types with zero
 * circular imports.
 */

import type {
  ApprovalId,
  Attachment,
  AttachmentId,
  Bot,
  BotId,
  BrowserHelpCall,
  CardId,
  ClientToHub,
  ConversationId,
  DesktopHelpCall,
  DeviceId,
  ErrorInfo,
  MessageEmail,
  MessageId,
  ProviderId,
  ReasoningEffort,
  Risk,
  RoutineId,
  Run,
  RunId,
  SafetyPreset,
  ToolCallId,
  ToolDef,
  ToolSpec,
  TrustSource,
  Usage,
  UserId,
} from "@bokybot/protocol";
import type { AttachmentStore } from "../../attachments/store.ts";
import type { ClientConnection } from "../../connection.ts";
import type { PeerHandler } from "../../handler.ts";
import type { Logger } from "../../log.ts";
import type { DeviceDirectory } from "../../nodes/index.ts";
import type { ToolRouter } from "../../nodes/router.ts";
import type { TerminalSessions } from "../../nodes/terminal-sessions.ts";
import type { LlmMessage, LlmProvider } from "../../providers/index.ts";
import type { Quarantine } from "../../quarantine/index.ts";
import type { RuntimeRegistry } from "../../runtimes/index.ts";
import type { RuntimeLimits } from "../../runtimes/limits.ts";
import type { RunSudoStore } from "../../secrets/sudo-store.ts";
import type { Skill } from "../../skills/index.ts";
import type { Storage } from "../../storage/index.ts";
import type { EventStream } from "../../stream/index.ts";
import type { HubTool } from "../../tools/types.ts";
import type { PricedSession, SpendHandle } from "../cost/tracker.ts";
import type { PriceTable } from "../prices.ts";
import type { SandboxMode } from "../sandbox.ts";
import type { Specialist } from "../specialists.ts";
import type { ProgressJudge } from "../watchdog.ts";

export const DEFAULT_MAX_STEPS = 12;
export const DEFAULT_MAX_CALLS_PER_TURN = 8;
/** How often a growing reasoning step is re-sent while the model thinks. */
export const DEFAULT_REASONING_FLUSH_MS = 250;
/** Most history messages sent to the model. H-23 replaces this with real budgeting. */
export const DEFAULT_HISTORY_MESSAGES = 50;
export const DEFAULT_MAX_ACTIVE_PER_USER = 4;

/**
 * OB-90: Hub-internal, non-serializable marker attached solely by `projects/card-tools.ts`
 * to Hub-generated card wrappers (`card_read`, `card_write`, `card_git`). Never set on
 * `card_exec` or any external/model-authored call.
 */
export const HUB_CARD_WRAPPER: unique symbol = Symbol("bokybot.hubCardWrapper");

/** What `authorize` sees: one call, fully resolved, before anything is sent. */
export interface CallToAuthorize {
  userId: UserId;
  bot: Bot;
  runId: RunId;
  tool: ToolSpec;
  args: Record<string, unknown>;
  deviceId: DeviceId | undefined;
  risk: Risk;
  /**
   * OB-90: the tool's declared/original risk before Hub-side command promotion. When set
   * and distinct from `risk`, authorization evaluates policy for both risks and enforces
   * the stricter verdict so promotion can never weaken an owner's device policy.
   */
  declaredRisk?: Risk;
  /** OB-90: Hub-internal card wrapper identity (never set for `card_exec`). */
  [HUB_CARD_WRAPPER]?: "card_read" | "card_write" | "card_git";
  /**
   * The risk of the call the node is actually told to make, when the tool is a Hub tool
   * that dispatches another one (H-67's card tools: a `card_read` is a `sandbox` exec).
   *
   * The card run's rule reads it (projects/card-run.ts): a policy that denied that risk
   * denies the call, whatever the tool's own risk says (INV-12) — the owner denied a
   * command on that device, and a command is what runs. No other path reads it, so the
   * field is absent for every other tool and nothing else changes.
   */
  dispatchedRisk?: Risk;
  /** DF-34: a native runtime call, with a Hub-validated read scope. */
  runtime?: { readInsideRoots: boolean };
  /**
   * HA-01: a harness in its own Auto mode asked for a person about this call. The Hub's
   * policy, taint and Approval brain are not consulted: a person decides (an unattended run
   * is refused, SEC-33).
   */
  harnessAsked?: true;
  /** True once the run has read untrusted content (INV-10, SEC-21). */
  tainted: boolean;
  /** Made by a subagent (H-40), not the run's own conversation. */
  delegated?: boolean;
  /**
   * The card a card run is working (H-77, H-67): its approval waits 24 hours rather than
   * chat's five minutes, is stored, and survives a Hub restart for the run to resume.
   */
  cardId?: CardId;
  /**
   * The tool-safety preset of the run that delegated down to this one (DA-08): a ceiling on
   * top of this bot's own preset, so a `cautious` parent bounds what a child with no preset
   * may run unasked (INV-16). Delegation is one level deep, so this is always the parent's.
   */
  ceiling?: SafetyPreset;
  /**
   * The run has nobody to answer an approval: a routine's (H-30). An `ask` must be refused,
   * never sent to a person or the approval model (SEC-33).
   */
  unattended?: boolean;
  /**
   * BE-01: the run was started by mail. It is not live-attended, so every write asks (even
   * in YOLO mode) and the card waits in the mail's topic for its owner; it is not
   * `unattended` in SEC-33's sense, because that person can still answer there later.
   */
  emailRun?: boolean;
  /**
   * OB-68: this call changes one of the run user's own bots' profile, made on their primary
   * bot's own chat run. The loop decides from the tool and the run, never a model argument.
   *
   * - `trusted`: every taint the run has came from reading the owner's own configuration,
   *   so the default mode runs it unasked. A policy that asks by itself still asks.
   * - `review`: outside content tainted the run, so a person decides; Smart's model is not
   *   asked, because an injected page could be steering the change.
   */
  botConfigChange?: "trusted" | "review";
  /** The id the call is sent with, so an approval names exactly this call (INV-13). */
  callId: ToolCallId;
  /** Aborts when the run ends: a call waiting for an approval stops waiting (H-13). */
  signal: AbortSignal;
  /**
   * A tool-supplied approval summary (H-63 review 4), when the tool has one; the approval
   * service falls back to its own `tool (risk) on device` when absent.
   */
  summary?: string;
}

export type Authorization =
  | {
      decision: "allow";
      /**
       * Who let a call through that the policy asked about: a person, Smart's model, or
       * RA-25's live screen-control grant (a person's earlier "allow for 10 minutes").
       */
      via?: "approval" | "model" | "grant";
      approvalId?: ApprovalId;
    }
  | { decision: "deny"; reason: string; approvalId?: ApprovalId }
  | {
      /**
       * RD-06: the person chose "I'll type it myself" on the card approval (only the vault
       * card ever offers it). The call it was raised for must not run — this is not an
       * approval — and the tool that asked answers with its own fixed sentence. Consumers
       * that cannot run the call themselves treat it exactly like a deny (fail closed).
       */
      decision: "self_entry";
      approvalId?: ApprovalId;
    };

/** The model a bot talks to, resolved per run (H-16 adds keys from the vault). */
export interface ResolvedModel {
  llm: LlmProvider;
  model: string;
  /** OB-57: the provider it is on; with `model`, what the run records as its answerer. */
  providerId?: ProviderId;
  /** A named model's sampling temperature (DA-02), passed on to the provider request. */
  temperature?: number;
  /** A named model's reasoning-token budget, where the provider supports one. */
  thinkingBudget?: number;
  providerName?: string;
  reasoningEffort?: ReasoningEffort;
  /**
   * F2: other models to retry on when this one fails before any output (a 429, a 5xx, a
   * timeout), best first. Called at most once per run, and only when needed.
   */
  fallbacks?: () => readonly ResolvedModel[];
}

export interface AgentLoopOptions {
  storage: Pick<
    Storage,
    | "db"
    | "bots"
    | "conversations"
    | "messages"
    | "runs"
    | "traceSteps"
    | "audit"
    | "runtimeSessions"
    | "devices"
    | "users"
  >;
  /**
   * The event log. `deleteConversation` is the only way a `conversation.deleted` tombstone is
   * written (OB-66's chat deletion), so the same object carries it.
   */
  stream: Pick<EventStream, "commit" | "deleteConversation">;
  router: Pick<ToolRouter, "call">;
  /** The user's devices and handles, taken once per run (H-06). */
  devices: (userId: UserId) => DeviceDirectory;
  /**
   * D-06: the stored bot's owner's model, after checking the run user's bot grant.
   * This grant never authorizes direct provider or proxy access.
   */
  provider: (bot: Bot, userId: UserId) => ResolvedModel | null;
  /** DF-65: shared bots act as private to their owners while sharing is off. */
  sharing?: () => boolean;
  /** Every tool the Hub knows. A bot can call the ones it enables, and nothing else. */
  tools: readonly ToolDef[];
  /**
   * Tools the Hub runs itself (H-22: `web_fetch`, `web_search`). Their specs join `tools`;
   * a `targetable: false` tool with no implementation here answers "not available".
   */
  hubTools?: readonly HubTool[];
  /**
   * CN-09: Hub tools whose spec depends on the run user's own configuration (Composio's
   * linked apps). Built for one run; absent from card runs, which have a fixed set.
   */
  hubToolsFor?: (userId: UserId, bot: Bot) => readonly HubTool[];
  capabilityTools?: (userId: UserId, bot: Bot) => readonly string[];
  capabilityContext?: (bot: Bot) => string;
  gitRepoContext?: (userId: UserId, bot: Bot) => string;
  prepareRepos?: (
    userId: UserId,
    bot: Bot,
    signal: AbortSignal,
  ) => Promise<void>;
  /**
   * SB-03 (INV-26): the node's own `maxSandboxMode` for a device (SB-04, OQ-09), a ceiling
   * the Hub cannot raise. Absent (the default): the node has said nothing, so the Hub caps
   * nothing.
   */
  sandboxCeiling?: (deviceId: DeviceId) => SandboxMode | undefined;
  /**
   * Credential quarantine (H-64). When set, a credential in the user's message, in device,
   * Hub-tool, MCP or subagent output, in text the Hub keeps (a wiki page) or in the answer
   * is held in the vault and replaced by a placeholder before it is stored or sent on.
   * Unset: SEC-23's scrub alone redacts what it knows.
   */
  quarantine?: Pick<Quarantine, "hold">;
  /**
   * OB-47: the attachment store user uploads live in. Read to show a message's images and
   * text to the model, written through `chat.send`'s claim, and cleaned up when OB-66
   * deletes a chat. Unset (tests without attachments): a message carrying one still taints
   * its run, but no content is read.
   */
  attachments?: Pick<AttachmentStore, "read" | "claimUploads" | "remove">;
  /**
   * The policy decision for each call. Required, on purpose: "run everything" has to be a
   * written choice (and a `decisions.md` entry), never a default (INV-09).
   */
  authorize: (call: CallToAuthorize) => Authorization | Promise<Authorization>;
  /** The system prompt. Default: `buildSystemPrompt` (H-08), the bot's instructions, devices and style rules. */
  systemPrompt?: (ctx: {
    bot: Bot;
    devices: string;
    /** What the bot may really reach, per device (SB-09). */
    access: string;
    skills: string;
    repos?: string;
    /** OB-51: the Hub tools this run has, by name. */
    tools?: readonly string[];
    /** OB-51: the user's primary bot's name, from storage. */
    primaryBotName?: string;
  }) => string;
  /** Installed skills (K-01), read per run; the bot's enabled ones are listed in the prompt. */
  skills?: () => readonly Skill[];
  /**
   * OB-51: the user's primary bot's name, from storage, for every bot's prompt ("only X
   * changes BokyBot's settings"). Never taken from a model or a request.
   */
  primaryBotName?: (userId: UserId) => string | null;
  /**
   * Called once after a run succeeded, with its final answer: where recall (M-04) retains
   * the exchange. Not awaited, and a throw is logged, never surfaced: memory must not be
   * able to fail a chat.
   */
  afterRun?: (userId: UserId, bot: Bot, run: Run, answer: string) => void;
  logger: Logger;
  maxSteps?: number;
  maxCallsPerTurn?: number;
  /**
   * OB-102: a wall-clock limit for chat runs, for tests and an operator who wants one.
   * Default none: a run takes as long as it takes, and the progress check looks in on it.
   */
  maxRunMs?: number;
  /**
   * OB-102: the Approval Brain's look at a long chat run, every `progressCheckMs` (default
   * `DEFAULT_PROGRESS_CHECK_MS`). It notes in the trace whether the run is getting
   * anywhere and nudges a stuck API run; it never stops one. Absent: no checks.
   */
  progressJudge?: ProgressJudge;
  progressCheckMs?: number;
  reasoningFlushMs?: number;
  historyMessages?: number;
  /**
   * The context budget in tokens for a model (H-23), estimated. Default 32 000: below every
   * current model's window, with headroom for the estimate and the answer.
   */
  contextTokens?: number | ((model: string) => number);
  /** The most of one tool's output the model sees (head and tail kept). Default 16 000 chars. */
  toolOutputChars?: number;
  /**
   * Summarizes history left out to fit the context (H-23). Optional: without it, the system
   * prompt just says how many messages were left out. Called with the conversation so a
   * caller can cache per conversation.
   */
  summarize?: (
    conversationId: ConversationId,
    dropped: LlmMessage[],
    signal: AbortSignal,
  ) => Promise<string | null>;
  /** Runs one user may have going at once. */
  maxActivePerUser?: number;
  /**
   * Subagents (H-40): a bot that enables the `subagent` tool may hand tasks to fresh
   * conversations, at most `perTurn` at once, each with at most `maxSteps` model turns.
   * Delegation to another bot (H-41, the `delegate` tool) comes with it and counts against
   * the same limits.
   */
  subagents?: {
    perTurn?: number;
    perRun?: number;
    maxSteps?: number;
    /**
     * Model turns all of a run's subagents may take together (H-40 review M1). Default twice
     * `maxSteps`: without it, injected text asking for subagents every turn multiplied one
     * message into dozens of model requests and hundreds of device calls.
     */
    turnsPerRun?: number;
  };
  /**
   * H-51: bots in a conversation with more than one participant may hand the turn to
   * another with the `handoff` tool. Off unless set, like subagents.
   */
  handoffs?: {
    /** The most handoffs one chain may make before it stops. Default `DEFAULT_MAX_HANDOFFS`. */
    maxPerChain?: number;
  };
  /**
   * DA-03: named specialists the `subagent` tool may name and the `handoff` tool may hand
   * the conversation to. Operator config, never wire input, and a specialist gets only
   * tools its parent bot already has. Empty (the default) leaves the generic tool as it was.
   */
  specialists?: readonly Specialist[];
  /**
   * MCP tools the run's devices listed (H-45), untrusted and already fenced. A bot gets the
   * ones it enables, by exact name or by server (`mcp_<server>`).
   */
  mcpTools?: (
    userId: UserId,
    directory: DeviceDirectory,
    bot: Bot,
  ) => readonly ToolSpec[];
  /**
   * A chat command the Hub answers itself, with no model and no tokens (H-68's
   * `/project <goal>`): the reply, or null when `text` isn't one. Only a person's own
   * message is a command; a routine's never is.
   */
  command?: (
    userId: UserId,
    conversationId: ConversationId,
    text: string,
  ) => string | null;
  /** Told when a run has ended, whatever its status (H-42's learning loop). Must not throw. */
  onRunEnd?: (userId: UserId, run: Run) => void;
  /**
   * RD-01: the browser handover service. A `browser` `ask_person` call is registered just
   * before dispatch, so the node may ask its owner, and ended when its result arrives —
   * Done, Cancel, expiry, a failed call or a cancelled run alike. Unset (a test loop): the
   * action is still offered, but the Hub refuses the node's `takeover.open`.
   */
  browserHelp?: {
    registerCall(call: BrowserHelpCall): void;
    endCall(callId: ToolCallId): void;
  };
  /**
   * RD-05: the desktop hand-off service, the same registration for a `desktop`
   * `ask_person` call. Unset: the Hub refuses the node's `desktophelp.open`.
   */
  desktopHelp?: {
    registerCall(call: DesktopHelpCall): void;
    endCall(callId: ToolCallId): void;
  };
  /**
   * OB-92: told of every dispatched `terminal_*` result, so the Hub knows which session a
   * run opened on which device, and `secret_request` can type a password only into one of
   * those. Unset (a test loop): no session is known, and a terminal card is refused.
   * `redact` masks a value typed into a session in its later results (SEC-23).
   */
  terminalSessions?: Pick<TerminalSessions, "observe" | "redact"> & {
    find?: TerminalSessions["find"];
  };
  /**
   * OB-95: run-scoped in-memory sudo credentials for host-mode `shell` and this run's
   * terminal sessions, plus run-scoped redaction at any length.
   */
  runSudo?: Pick<RunSudoStore, "use" | "report" | "ownsRun" | "redactRun">;
  /**
   * DA-06: tokens one conversation may spend across its runs before a run in it stops
   * before its next model call. Unset: no budget, which is the default — a cap nobody
   * asked for would cut useful conversations short. `config.ts` checks it is ≥ 1.
   */
  sessionTokenBudget?: number;
  /**
   * DA-07: what each model costs, in US dollars per million tokens. Operator data
   * (`BOKY_MODEL_PRICES`); absent means every model reports tokens only. A model the table
   * does not name is tokens only too, never a guessed price.
   */
  prices?: PriceTable;
  /**
   * DF-32: the CLI agent runtimes a `runtime` brain may think on, and the folder each bot's
   * runtime works in. Absent, or a runtime or folder it can't name: the run fails closed.
   */
  runtimes?: {
    registry: RuntimeRegistry;
    dataDir: string;
    /** `allowedDevices` is the run's effective set (a delegation's or handoff's, INV-16). */
    folders: (
      userId: UserId,
      bot: Bot,
      allowedDevices: Bot["allowedDevices"],
    ) => {
      deviceId?: DeviceId;
      cwd: string;
      roots: string[];
      /** PR-355: set when `cwd` is the bot's own workspace in the data dir. */
      workspace?: string;
    } | null;
    /** DF-38: a runtime's usage-limit hits; its bots' new runs wait for the reset. */
    limits?: RuntimeLimits;
    /** OB-14: keeps an image a runtime made (the attachment store's `save`). */
    saveImage?: AttachmentStore["save"];
  };
  now?: () => number;
}

export interface AgentLoop {
  /** Plug into `startHub({ handler })` next to the event stream's and the node service's. */
  readonly handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
  /**
   * Starts a run for a message the user already sent. Returns when the run has started;
   * `done` settles when it ends. `origin` is the Hub's own (a routine, H-30), never the wire's.
   */
  send(
    userId: UserId,
    params: SendParams,
    origin?: RunOrigin,
  ): Promise<{
    conversationId: ConversationId;
    messageId: MessageId;
    runId: RunId;
    /**
     * OB-63: `steer` when a run was already going in the conversation, so this message
     * waits for it (and `runId` is that run). Absent: this message started a new run.
     */
    delivery?: "run" | "steer";
    done: Promise<Run>;
  }>;
  /**
   * H-67: starts a card run. The Hub's own call, never the wire's: the projects service
   * decides the card, the model, the tools and the policy.
   */
  runCard(userId: UserId, spec: CardRunSpec): CardRunStarted;
  /** Cancels a running run of this user. False if there is none (finished, unknown, or not theirs). */
  cancel(userId: UserId, runId: RunId): boolean;
  /** Cancels every run of a user, e.g. one just disabled (H-11). Returns how many. */
  cancelAllFor(userId: UserId): number;
  /**
   * OB-66: stops every run going in one of the user's conversations, the way
   * `conversation.restart` does. Returns how many it stopped. Used by `conversation.delete`
   * (the chat goes next) and by a bot deletion for the chats that go with it.
   */
  stopConversation(userId: UserId, conversationId: ConversationId): number;
  /**
   * OB-66: stops every run `botId` is making, wherever it runs. Used when its owner deletes
   * it, so a member's group chat can't keep a deleted bot's turn going. The caller has
   * already checked the bot is the owner's (owner-only `bot.delete`).
   */
  stopBot(botId: BotId): number;
  /** Runs still going, for shutdown and tests. */
  readonly active: number;
  /** Cancels every run, parks every card run (H-67), and waits for them to end. */
  close(): Promise<void>;
}

export interface SendParams {
  /** The client's id for this message; a repeat of a recent one returns the first send. */
  clientMessageId?: string | undefined;
  conversationId?: ConversationId | undefined;
  botId?: BotId | undefined;
  /**
   * H-51: extra bots to include when starting a new conversation, `botId` staying the lead.
   * Only meaningful with `botId` and no `conversationId`.
   */
  // Not redundant with `exactOptionalPropertyTypes`: `chat.send`'s zod-inferred params
  // carry `botIds: BotId[] | undefined` (zod's `.optional()` admits an explicit undefined),
  // and `send` takes this type. Removing `| undefined` here fails tsc (review 90 #3).
  botIds?: BotId[] | undefined;
  /** OB-47: upload ids this message carries, in the order they were attached. */
  attachments?: AttachmentId[] | undefined;
  text: string;
  /**
   * The device the user chats from, for the run's default tool target (SEC-14). From the
   * connection once device-bound client sessions exist (H-12); until then only tests set
   * it. Never from the wire: `chat.send` carries no device.
   */
  originDeviceId?: DeviceId | undefined;
  /**
   * OB-99: a program sent this, not a person typing (DA-05's bot served over the LLM proxy),
   * so the run is not `personTyped` and an Antigravity brain refuses it. Hub-internal: the
   * `chat.send` handler drops it, so the wire can never claim or clear it.
   */
  automated?: true | undefined;
}

/**
 * H-51: what a handoff passes to the peer's run so the whole chain keeps INV-16 and T4.09.
 * `botId` is the participant to run this turn, and `depth` how many handoffs the chain has
 * already made (bounded by `maxHandoffs`). Both live here, never on `SendParams`: the wire
 * must not be able to pick the bot or reset the depth cap (review 90 #4).
 * `allowedDevices` and `unattended` are the handing run's own (never widened), and
 * `remainingTurns` is the chain's model-turn budget left when it handed over.
 */
export interface HandoffContext {
  parentRunId: RunId;
  botId: BotId;
  depth: number;
  tainted: boolean;
  taintSources: TrustSource[];
  allowedDevices: Bot["allowedDevices"];
  unattended: boolean;
  remainingTurns: number;
}

/**
 * DF-15: what an order passes to the target's own run. The request is another bot's text,
 * so it reaches the target fenced and with the requester's taint (INV-10), and the target
 * answers with the requester's name on the message.
 */
export interface OrderContext {
  parentRunId: RunId;
  requester: { botId: BotId; name: string };
  tainted: boolean;
  taintSources: TrustSource[];
  originDeviceId?: DeviceId;
}

/**
 * BE-01: what an incoming mail passes to the run it wakes. The Hub builds this; the wire
 * never does. `verified` is the Hub's own decision (a verified owner address, DMARC pass and
 * an aligned SPF or DKIM pass); anything else is a stranger's mail and taints the run.
 */
export interface EmailRunContext {
  inboxId: string;
  messageId: string;
  from: string;
  verified: boolean;
  tainted: boolean;
  taintSources: TrustSource[];
  /** The mail's chip data, stored with the message the run is triggered by. */
  emailView?: MessageEmail;
  /** Attachments the Hub already saved for this mail. */
  attachments?: Attachment[];
}

/** What started a run when it wasn't the user typing (H-30, H-51, DF-15). */
export type RunOrigin =
  | {
      routineId: RoutineId;
      /**
       * The tools the bot had when the routine was created (SEC-33). The run offers at most
       * the intersection of these with the bot's current tools: a tool added later is never
       * gained, a tool since removed is gone. Absent: the bot's current tools.
       */
      tools?: readonly string[];
    }
  | {
      /** H-51: a bot handed the turn to another; the new run is `delegation`. */
      handoff: HandoffContext;
    }
  | {
      /** DF-15: another bot asked this bot to act in its own chat with the user. */
      order: OrderContext;
    }
  | {
      /**
       * OB-63: the Hub starts the run a conversation's waiting messages waited for. The
       * message is already stored and is the run's trigger; no new message is written and
       * no wire client chooses this (the Hub mints it when a run ends).
       */
      queued: { messageId: MessageId };
    }
  | {
      /** BE-01: mail to a bot's own address woke it in that mail thread's topic. */
      email: EmailRunContext;
    };

/**
 * H-67: a card run's conversation with its model, as it stood after a model turn or after
 * that turn's tool results. Saved after each, so a Hub restart resumes the run from it.
 */
export interface CardRunCheckpoint {
  /** Everything after the system prompt, exactly as the model was sent it. */
  messages: LlmMessage[];
  /** The model turns the run had taken. */
  turns: number;
}

/**
 * H-67: one card run, as the projects service builds it (`projects/card-session.ts`). Not a
 * bot's run: the model is the card's tier's, the tools are the fixed card set and nothing
 * else (no bot tool, no MCP tool, no `web_*`, no browser, no memory, no `subagent` or
 * `delegate` — decisions.md, 2026-10-13), the run starts tainted (INV-10), and every call
 * is decided by the card's own rule, which the card's tools apply themselves: only they
 * see the *dispatched* call.
 */
export interface CardRunSpec {
  allowSubagent?: boolean;
  /** Minted by the caller: the run's workspace folder is named after it (H-72). */
  runId: RunId;
  /** The card this run works: its calls and its approvals are bound to it (H-77). */
  cardId: CardId;
  /** The bot the run wears: the owner's Project Mode bot, archived and never listed. */
  bot: Bot;
  /**
   * The actual worker or lead bot driving this card/lead run, when running in bot mode.
   * When its brain is a managed harness (`harnessOf(workerBot)`), the loop executes the run
   * through that runtime harness using strictly the Hub MCP tools in `tools`.
   */
  workerBot?: Bot;
  /**
   * Optional workspace directory for native harness execution (HA-01 extended to Project Mode):
   * grants harness read/write access inside this project workspace while protecting Hub internals.
   */
  nativeWorkspace?: {
    cwd: string;
    roots: string[];
    workspace?: string;
  };
  /**
   * The card's tier's model, resolved for the owner (P-12). Null when the tier has no
   * model: the run fails with `no_model` rather than talking to the placeholder bot's.
   */
  model: ResolvedModel | null;
  /** The fixed set, and nothing else. */
  tools: readonly HubTool[];
  /** The Hub's own system prompt for a card run. */
  system: string;
  /** The card's text: a model wrote it, so it reaches the model fenced (INV-15). */
  task: string;
  /** The conversation's title: the card's title. */
  title: string;
  /** How many model turns the run may take. */
  maxTurns?: number;
  /** The run's wall-clock limit; none when unset (OB-103), like a chat run's. */
  maxRunMs?: number;
  /** Called with the run's conversation after every model turn and its tool results. */
  checkpoint?: (state: CardRunCheckpoint) => void;
  /**
   * A parked run's last checkpoint: the run keeps its run row, its conversation and its
   * call ids, so an approval it raised is met rather than asked again (H-77).
   */
  resume?: CardRunCheckpoint;
}

/** A card run that has started. */
export interface CardRunStarted {
  runId: RunId;
  conversationId: ConversationId;
  /** Ends the run (the owner's stop, H-76): it finishes `cancelled`. */
  cancel(): void;
  /**
   * Settles when the run ends; never rejects. `turns` counts the model turns it took in this
   * process. A run a shutdown parked settles still `running`. `answer` is the run's final
   * text (H-80): the card run's outcome is read out of it.
   */
  done: Promise<{
    run: Run;
    turns: number;
    answer?: string;
    /** H-79: the model calls the run made, and how many of them errored. */
    modelCalls?: number;
    modelErrors?: number;
  }>;
}

/** A run that never finished: what a parked or crashed card run is left as (H-67). */
export const UNFINISHED: readonly Run["status"][] = [
  "running",
  "awaiting_approval",
];

// ── Internal shared types across loop.ts, runs/*, harness/* ──

export interface ActiveRun {
  userId: UserId;
  conversationId: ConversationId;
  /** OB-66: the bot whose turn it is, so deleting the bot stops it wherever it runs. */
  botId: BotId;
  controller: AbortController;
  done: Promise<Run>;
  /**
   * A card run (H-67). It is bounded by its project's own cap (H-76), not the chat cap, so
   * it doesn't count against the per-user limit on chat runs.
   */
  card?: true;
  /** H-67: ends a card run without finishing it, so a restart resumes it (`close`). */
  park?: () => void;
}

/**
 * OB-63: one message a user sent while a run was going in its conversation. It is stored as
 * an ordinary user message at once; this list only decides which run takes it. In memory
 * only: after a Hub restart those messages are stored user turns with no answer (the design
 * accepts that — nothing a client sends can be lost, only the follow-up that reads it).
 */
export interface WaitingMessage {
  messageId: MessageId;
  /** Who sent it: the run that takes it and the follow-up are theirs. */
  userId: UserId;
  /**
   * The run that may take it as a steer. Cleared by `conversation.restart`, so the stopped
   * run can't take it and the fresh run after the stop answers it.
   */
  runId?: RunId;
  /**
   * The device it was sent from (SEC-14's default tool target), so the follow-up that
   * answers it targets the same device a run started by it would have (Sol, #471).
   */
  originDeviceId?: DeviceId;
  /** OB-99: sent by a program (DA-05's served bot), so its follow-up is not person-typed. */
  automated?: true;
}

/** What `loop` needs of a card run beyond its spec. */
export interface CardContext {
  spec: CardRunSpec;
  /** The card's text after H-64's hold: what the model reads. */
  task: string;
  /** Told how many model turns the run has taken, so the scheduler can count them. */
  onTurn: (turns: number) => void;
  /** True once a shutdown parked the run: it ends unfinished, for a restart to resume. */
  parked: () => boolean;
  /**
   * H-80: the run's final text, once it has one. The outcome contract reads the outcome
   * out of it (the run itself never parses anything).
   */
  onAnswer: (text: string) => void;
  /** H-79: one finished model call, and whether it errored, for zero-result detection. */
  onModelCall: (errored: boolean) => void;
}

export type Outcome =
  | { kind: "answer"; text: string }
  | { kind: "stopped" }
  | { kind: "failed"; error: ErrorInfo };

/** What a delegated run (H-41) takes from the run that started it. */
export interface Delegation {
  task: string;
  /** The parent's devices intersected with the delegated bot's (INV-16). */
  allowedDevices: Bot["allowedDevices"];
  /**
   * The tool-safety preset of the run that started this one (DA-08), inherited as a ceiling
   * so delegation can't get around a parent's preset (INV-16).
   */
  ceiling?: SafetyPreset;
  /** The parent's taint when it wrote the task (INV-10). */
  taint: readonly TrustSource[];
  unattended: boolean;
  /** True when descended from a served proxy (automated) run. */
  servedProxy?: boolean;
  /** Model turns all of the parent's helpers share (H-40 review M1). */
  turns: { used: number };
  /** The parent run's session spend and its children's, so all share one budget (H-41 review 1). */
  spend: SpendHandle;
  /** The delegated bot's answer, once it succeeded. */
  report?: string;
}

/** H-51: a run's queued handoff, consumed when the run ends to start the next bot. */
export interface QueuedHandoff {
  botId: BotId;
  task: string;
  depth: number;
  allowedDevices: Bot["allowedDevices"];
  unattended: boolean;
  servedProxy?: boolean;
  remainingTurns: number;
}

/**
 * Thrown by `executeGroupHandoff` the moment the conversation is handed to a peer, so the
 * run ends at once (H-51 review 1). Caught by the conversation driver: the current run is
 * finished `succeeded` with the handoff queued, and the model is never asked to keep acting.
 */
export class HandoffInitiated extends Error {}

export type FinishRunFn = (
  userId: UserId,
  runId: RunId,
  status: "succeeded" | "failed" | "cancelled",
  error?: ErrorInfo,
  usage?: Usage,
  answer?: {
    text: string;
    conversationId: ConversationId;
    /** Images this run's tools produced, for the answer to show inline (U-23). */
    attachments?: Attachment[];
  },
  sessionTotal?: number,
  priced?: PricedSession,
) => Run;

export type RunLoopFn = (
  userId: UserId,
  bot: Bot,
  run: Run,
  signal: AbortSignal,
  timedOut: () => boolean,
  delegation?: Delegation,
  handoffDepth?: number,
  fromHandoff?: HandoffContext,
  card?: CardContext,
) => Promise<Run>;

/** Resolved numeric limits and operator configuration shared across run strategies. */
export interface LoopLimits {
  maxSteps: number;
  maxCallsPerTurn: number;
  maxSubagentsPerTurn: number;
  subagentSteps: number;
  maxSubagentsPerRun: number;
  subagentTurnsPerRun: number;
  maxHandoffs: number;
  /** OB-102/OB-103: undefined for no wall-clock limit (the default for chat and card runs). */
  maxRunMs: number | undefined;
  flushMs: number;
  historyLimit: number;
  toolOutputChars: number;
  maxActivePerUser: number;
  sessionBudget: number;
}
