/** Public and shared internal types for the agent loop and run strategies. */

import type {
  ApprovalId,
  Attachment,
  AttachmentId,
  Bot,
  BotBrain,
  BotId,
  BridgeReadScope,
  BrowserHelpCall,
  ClientToHub,
  ConversationExternalApp,
  ConversationId,
  DesktopBoxId,
  DesktopHelpCall,
  DeviceId,
  ErrorInfo,
  FollowupId,
  GitAccountView,
  MessageDesktop,
  MessageEmail,
  MessageId,
  ModelPricing,
  ProviderId,
  ReasoningEffort,
  Risk,
  RoutineId,
  Run,
  RunId,
  SafetyPreset,
  Task,
  TaskId,
  ToolCallId,
  ToolDef,
  ToolSpec,
  TrustSource,
  Usage,
  UserId,
} from "@bokybot/protocol";
import type {
  PermissionRequestInput,
  PermissionRequestResult,
} from "../../approvals/service.ts";
import type { AttachmentStore } from "../../attachments/store.ts";
import type { ComputerUseResolver } from "../../computer-use/resolver.ts";
import type { ClientConnection } from "../../connection.ts";
import type { PeerHandler } from "../../handler.ts";
import type { Logger } from "../../log.ts";
import type { WikiPage } from "../../memory/wiki/store.ts";
import type { DeviceDirectory } from "../../nodes/index.ts";
import type { ToolRouter } from "../../nodes/router.ts";
import type { ScreenPreviewService } from "../../nodes/screen-preview.ts";
import type { TerminalSessions } from "../../nodes/terminal-sessions.ts";
import type {
  AudioInputCapability,
  LlmMessage,
  LlmProvider,
  LlmReasoningProtocol,
  ModelTokenLimits,
  SharedBrainUse,
} from "../../providers/index.ts";
import type { Quarantine } from "../../quarantine/index.ts";
import type { RuntimeRegistry } from "../../runtimes/index.ts";
import type { RuntimeLimits } from "../../runtimes/limits.ts";
import type { ResolvedSandboxHost } from "../../sandbox/host.ts";
import type { RunSudoStore } from "../../secrets/sudo-store.ts";
import type { Skill } from "../../skills/index.ts";
import type { Storage } from "../../storage/index.ts";
import type { RemovedRepoGrant } from "../../storage/permission-grants.ts";
import type { EventStream } from "../../stream/index.ts";
import type { HubTool } from "../../tools/types.ts";
import type {
  AudioFallbackTranscriber,
  AudioTranscribeOutcome,
} from "../attachments.ts";
import type { PricedSession, SpendHandle } from "../cost/tracker.ts";
import type { PriceTable } from "../prices.ts";
import type { QuotaNoticeKind, QuotaNoticePoster } from "../quota-notice.ts";
import type { SandboxMode } from "../sandbox.ts";
import type { Specialist } from "../specialists.ts";
import type { ProgressJudge } from "../watchdog.ts";

export const DEFAULT_MAX_STEPS = 40;
export const DEFAULT_TASK_MAX_STEPS = 120;
export const DEFAULT_MAX_CALLS_PER_TURN = 8;
export const DEFAULT_REASONING_FLUSH_MS = 250;
export const DEFAULT_HISTORY_MESSAGES = 50;
export const DEFAULT_MAX_ACTIVE_PER_USER = 4;
export const DEFAULT_MAX_ACTIVE_TASKS_PER_USER = 8;

export interface CallToAuthorize {
  userId: UserId;
  bot: Bot;
  runId: RunId;
  tool: ToolSpec;
  args: Record<string, unknown>;
  deviceId: DeviceId | undefined;
  risk: Risk;
  /** OB-90: pre-promotion declared risk; authorization enforces the stricter verdict. */
  declaredRisk?: Risk;
  dispatchedRisk?: Risk;
  runtime?: { readInsideRoots: boolean };
  /** HA-01: harness Auto mode escalated directly to a person (refused when unattended, SEC-33). */
  harnessAsked?: true;
  /** Hub tool marked `askOnWrite: true` with non-read risk, or dynamic `approvalFor`; bypasses auto. */
  alwaysAsk?: boolean;
  /** Dynamic guardrail (`HubTool.approvalFor`): prompt the human even in YOLO mode so cost/brain guardrails never silently bypass or deadlock. */
  ignoreYolo?: boolean;
  /** INV-10, SEC-21: true once untrusted content reached the run. */
  tainted: boolean;
  delegated?: boolean;
  /** DA-08/INV-16: parent safety preset ceiling inherited by delegated child. */
  ceiling?: SafetyPreset;
  externalApp?: boolean;
  externalReadScopes?: readonly BridgeReadScope[];
  /** SEC-33: no live person to answer approvals (refuse asks). */
  unattended?: boolean;
  /** BE-01: mail-origin run (writes ask on card; not `unattended` for SEC-33). */
  emailRun?: boolean;
  /** OB-68: `trusted` if only config-read taint; `review` if outside taint. */
  botConfigChange?: "trusted" | "review";
  /**
   * True when the Hub verified this call executes strictly inside the caller's own
   * isolated `(userId, botId)` sandbox (zero host mounts, no paired device host access).
   * Grants YOLO auto-approval for owner requests while keeping all non-owner clamps.
   */
  inOwnSandbox?: boolean;
  /** INV-13: binds approval to this exact call. */
  callId: ToolCallId;
  signal: AbortSignal;
  summary?: string;
}

export type Authorization =
  | {
      decision: "allow";
      via?: "approval" | "model" | "grant";
      approvalId?: ApprovalId;
    }
  | { decision: "deny"; reason: string; approvalId?: ApprovalId }
  /** RD-06: user opted to enter secret manually; never authorizes dispatch (fail closed). */
  | { decision: "self_entry"; approvalId?: ApprovalId };

export interface ResolvedModel {
  llm: LlmProvider;
  model: string;
  providerId?: ProviderId;
  temperature?: number;
  thinkingBudget?: number;
  providerName?: string;
  reasoningEffort?: ReasoningEffort;
  audioInput?: AudioInputCapability;
  /** Per-model context window & output limits for dynamic budget sizing. */
  limits?: ModelTokenLimits;
  /** Wire protocol dialect for provider-native reasoning replay. */
  protocol?: LlmReasoningProtocol;
  /** Set when someone else shares this brain with the user. */
  sharedBrain?: SharedBrainUse;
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
    | "botDeviceApprovalModes"
  > &
    Partial<
      Pick<
        Storage,
        | "modelPresets"
        | "runtimeSettings"
        | "runtimeAccounts"
        | "permissionGrants"
        | "telemetry"
        | "providers"
        | "brainShares"
        | "rooms"
        | "compactions"
      >
    >;
  stream: Pick<EventStream, "commit" | "deleteConversation" | "emitLive">;
  router: Pick<ToolRouter, "call">;
  /**
   * The devices a run for `userId` can target. With `bot` (multi-user S3), a recipient's run
   * on someone else's shared bot also sees the devices it inherits through that bot only.
   */
  devices: (userId: UserId, bot?: Bot) => DeviceDirectory;
  provider: (bot: Bot, userId: UserId) => ResolvedModel | null;
  /** Resolve an explicit API backup brain for `bot` without mutating stored bot fields. */
  providerForBrain?: (
    bot: Bot,
    userId: UserId,
    brain: Extract<BotBrain, { kind: "api" }>,
  ) => ResolvedModel | null;
  /** Resolve a bot's model preset into its canonical API BotBrain when `bot.modelPresetId` is set. */
  resolvePresetBrain?: ((bot: Bot) => BotBrain | undefined) | undefined;
  /** Resolve an eligible Backup Brain (per-bot or Hub default) for automatic failover. */
  resolveBackupBrain?: (
    userId: UserId,
    bot: Bot,
    currentBrain: BotBrain | undefined,
    triedBrains?: readonly BotBrain[],
  ) => BotBrain | null;
  /** Shared user-facing quota & failover chat notice poster (deduplicated per conversation + cooldown). */
  quotaNotice?: QuotaNoticePoster | undefined;
  /** Optional hook to mirror a background task's quota notice into its parent chat when distinct. */
  onTaskQuotaNotice?:
    | ((input: {
        userId: UserId;
        taskId: TaskId;
        bot: Bot;
        kind: QuotaNoticeKind;
        primaryBrain?: BotBrain | undefined;
        backupBrain?: BotBrain | undefined;
        resetsAt?: number | undefined;
        errorMessage?: string | undefined;
      }) => void)
    | undefined;
  /** Resolve native audio input capability for a bot's active brain/model (or override). */
  resolveAudioCapability?: (
    userId: UserId,
    bot: Bot,
    brainOverride?: BotBrain,
  ) => Promise<AudioInputCapability> | AudioInputCapability;
  /** Fallback STT transcriber called ONLY when the target brain cannot accept audio natively. */
  transcribeAudio?: (
    bot: Bot,
    input: Parameters<AudioFallbackTranscriber>[0],
  ) => Promise<AudioTranscribeOutcome>;
  /** Read a previously cached STT transcript for an audio attachment (for history replays). */
  cachedAudioTranscript?: (
    userId: UserId,
    attachmentId: AttachmentId,
  ) => string | undefined;
  /** Server-side check whether an attachment's transcript was already inlined into gateway message text. */
  isInlinedAudioTranscript?: (
    userId: UserId,
    attachmentId: AttachmentId,
  ) => boolean;
  /** Override brief delay (ms) before an in-run interactive self-healing retry (defaults to 2s). */
  inRunRecoveryDelayMs?: number | undefined;
  sharing?: () => boolean;
  tools: readonly ToolDef[];
  hubTools?: readonly HubTool[];
  hubToolsFor?: (userId: UserId, bot: Bot) => readonly HubTool[];
  capabilityTools?: (userId: UserId, bot: Bot) => readonly string[];
  capabilityContext?: (bot: Bot) => string;
  gitRepoContext?: (userId: UserId, bot: Bot) => string;
  externalAppContext?: (
    userId: UserId,
    bot: Bot,
    conversationId: ConversationId,
    externalTurn?: boolean,
  ) => string;
  prepareRepos?: (
    userId: UserId,
    bot: Bot,
    signal: AbortSignal,
  ) => Promise<void>;
  sandboxCeiling?: (deviceId: DeviceId) => SandboxMode | undefined;
  quarantine?: Pick<Quarantine, "hold">;
  attachments?: Pick<AttachmentStore, "read" | "claimUploads" | "remove">;
  /** Required policy decision per call (INV-09). */
  authorize: (call: CallToAuthorize) => Authorization | Promise<Authorization>;
  requestPermission?: (
    req: PermissionRequestInput,
  ) => Promise<PermissionRequestResult>;
  isOwner?: (userId: UserId) => boolean;
  toolCatalog?: (
    userId: UserId,
  ) => readonly { name: string; summary?: string }[];
  isToolValid?: (userId: UserId, tool: string) => boolean;
  listGitAccounts?: (userId: UserId) => readonly GitAccountView[];
  onRemovedRepoGrants?: (removed: readonly RemovedRepoGrant[]) => void;
  systemPrompt?: (ctx: {
    bot: Bot;
    devices: string;
    access: string;
    skills: string;
    repos?: string;
    externalApps?: string;
    pinnedWiki?: string;
    tools?: readonly string[];
    primaryBotName?: string;
    isPrimaryForUser?: boolean;
    isOwner?: boolean;
    taskContext?: TaskExecutionContext;
    taskBrains?: string;
  }) => string;
  pinnedWiki?: (userId: UserId) => Promise<readonly WikiPage[]>;
  /** Compact, zero-secret summary of configured ready brains/models for `task_spawn` discovery. */
  taskBrainsPrompt?: (userId: UserId, bot: Bot) => string;
  /** Validates a persisted per-task `brainOverride` before applying it on direct task-thread turns. */
  validateTaskBrainOverride?: (
    userId: UserId,
    bot: Bot,
    brain: BotBrain,
  ) => { ok: true; brain: BotBrain } | { ok: false; error: string };
  skills?: () => readonly Skill[];
  primaryBotName?: (userId: UserId) => string | null;
  logger: Logger;
  maxSteps?: number;
  maxCallsPerTurn?: number;
  maxRunMs?: number;
  progressJudge?: ProgressJudge;
  progressCheckMs?: number;
  progressStallMs?: number;
  progressNudgeCooldownMs?: number;
  progressMaxStaticNudges?: number;
  taskSilentStallMs?: number;
  onTaskRuntimeTimer?: (
    userId: UserId,
    taskId: TaskId,
    timer: { delaySeconds: number; note?: string },
  ) => void;
  hasPendingTaskCheckin?: (userId: UserId, taskId: TaskId) => boolean;
  reasoningFlushMs?: number;
  historyMessages?: number;
  contextTokens?: number | ((model: string) => number);
  toolOutputChars?: number;
  summarize?: (
    conversationId: ConversationId,
    dropped: LlmMessage[],
    signal: AbortSignal,
  ) => Promise<string | null>;
  /** Override timeout (ms) for built-in LLM compaction summarization (defaults to 25s). */
  summaryTimeoutMs?: number;
  /** Override max LLM summarizations per run before falling back to deterministic trim (default 3). */
  maxCompactionsPerRun?: number;
  maxActivePerUser?: number;
  maxActiveTasksPerUser?: number;
  taskForConversation?: (
    userId: UserId,
    conversationId: ConversationId,
  ) =>
    | (Pick<Task, "id"> &
        Partial<
          Pick<
            Task,
            "state" | "brainOverride" | "activeBackupBrain" | "queuedAt"
          >
        >)
    | null;
  subagents?: {
    perTurn?: number;
    perRun?: number;
    maxSteps?: number;
    turnsPerRun?: number;
  };
  handoffs?: { maxPerChain?: number };
  specialists?: readonly Specialist[];
  mcpTools?: (
    userId: UserId,
    directory: DeviceDirectory,
    bot: Bot,
  ) => readonly ToolSpec[];
  command?: (
    userId: UserId,
    conversationId: ConversationId,
    text: string,
  ) => string | null;
  onRunEnd?: (userId: UserId, run: Run) => void;
  browserHelp?: {
    registerCall(call: BrowserHelpCall): void;
    endCall(callId: ToolCallId): void;
  };
  desktopHelp?: {
    registerCall(
      call: DesktopHelpCall & { expectedBoxId?: DesktopBoxId | undefined },
    ): void;
    endCall(callId: ToolCallId): void;
  };
  /** Resolves the Hub Sandbox Runtime Host powering isolated containers for Sandboxed bots. */
  resolveSandboxHost?: (callerUserId?: UserId) => ResolvedSandboxHost;
  /** Hub's public page origin for sandbox desktop box Selkies viewer origins. */
  publicOrigin?: () => string | undefined;
  /** Registers an isolated per-(userId, botId) sandbox desktop box for `/desktop/session` auth. */
  registerSandboxDesktop?: (entry: {
    boxId: DesktopBoxId;
    userId: UserId;
    botId: BotId;
    deviceId: DeviceId;
  }) => void;
  computerUse?: ComputerUseResolver | undefined;
  screenPreview?: Pick<ScreenPreviewService, "beginScreenCall"> | undefined;
  hasActiveScreenSession?:
    | ((
        userId: UserId,
        deviceId: DeviceId,
        conversationId: ConversationId,
      ) => boolean)
    | undefined;
  terminalSessions?: Pick<TerminalSessions, "observe" | "redact"> & {
    find?: TerminalSessions["find"];
  };
  runSudo?: Pick<RunSudoStore, "use" | "report" | "ownsRun" | "redactRun">;
  sessionTokenBudget?: number;
  prices?: PriceTable;
  pricingOf?: (
    userId: UserId,
    providerId: ProviderId,
    model: string,
  ) => ModelPricing | undefined;
  runtimes?: {
    registry: RuntimeRegistry;
    dataDir: string;
    folders: (
      userId: UserId,
      bot: Bot,
      allowedDevices: Bot["allowedDevices"],
    ) => {
      deviceId?: DeviceId;
      cwd: string;
      roots: string[];
      workspace?: string;
    } | null;
    limits?: RuntimeLimits;
    saveImage?: AttachmentStore["save"];
  };
  now?: () => number;
}

export interface AgentLoop {
  readonly handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
  send(
    userId: UserId,
    params: SendParams,
    origin?: RunOrigin,
  ): Promise<{
    conversationId: ConversationId;
    messageId: MessageId;
    runId: RunId;
    delivery?: "run" | "steer";
    done: Promise<Run>;
  }>;
  cancel(userId: UserId, runId: RunId): boolean;
  cancelAllFor(userId: UserId): number;
  stopConversation(
    userId: UserId,
    conversationId: ConversationId,
    opts?: { dropWaiting?: boolean; excludeRunId?: RunId },
  ): number;
  stopBot(botId: BotId): number;
  readonly active: number;
  hasActiveRun(conversationId: ConversationId): boolean;
  /** Hub-wide set of conversation IDs with an active background task run. */
  activeTaskConversations(): ReadonlySet<ConversationId>;
  close(): Promise<void>;
}

export interface SendParams {
  clientMessageId?: string | undefined;
  replyToMessageId?: MessageId | undefined;
  conversationId?: ConversationId | undefined;
  botId?: BotId | undefined;
  // Explicit `| undefined` required by `exactOptionalPropertyTypes` for zod-inferred params.
  botIds?: BotId[] | undefined;
  attachments?: AttachmentId[] | undefined;
  text: string;
  originDeviceId?: DeviceId | undefined;
  /** Hub-internal (stripped on wire): programmatic/proxy turn (OB-99). */
  automated?: true | undefined;
  /** Hub-internal (stripped on wire): external bridge app turn. */
  external?: true | undefined;
  externalApp?: ConversationExternalApp | undefined;
  externalReadScopes?: readonly BridgeReadScope[] | undefined;
}

export interface HandoffContext {
  parentRunId: RunId;
  botId: BotId;
  depth: number;
  tainted: boolean;
  taintSources: TrustSource[];
  allowedDevices: Bot["allowedDevices"];
  unattended: boolean;
  emailRun?: boolean;
  remainingTurns: number;
}

export interface OrderContext {
  parentRunId: RunId;
  requester: { botId: BotId; name: string };
  tainted: boolean;
  taintSources: TrustSource[];
  originDeviceId?: DeviceId;
}

export interface EmailRunContext {
  inboxId: string;
  messageId: string;
  from: string;
  verified: boolean;
  tainted: boolean;
  taintSources: TrustSource[];
  emailView?: MessageEmail;
  attachments?: Attachment[];
}

export interface TaskExecutionContext {
  taskId: TaskId;
  allowSwarm: boolean;
  isCoordinator?: boolean | undefined;
}

export interface ProactiveRunContext {
  kind: "followup" | "checkin";
  prompt: string;
  followupId?: FollowupId;
  tools?: readonly string[];
  tainted?: boolean;
  taintSources?: TrustSource[];
}

export interface TaskRunContext {
  taskId: TaskId;
  sourceRunId?: RunId;
  tainted?: boolean;
  taintSources?: TrustSource[];
  originDeviceId?: DeviceId;
  /** Owner-only `task_steer`: allow steering an already-active task run. */
  allowSteer?: true;
  /** Hub-internal: run this task turn on a resolved Backup Brain without relaxing permissions. */
  brainOverride?: BotBrain;
  /** Hub-internal: force a fresh runtime session (drop stored resumeId) before opening the harness. */
  resetRuntimeSession?: true;
  /** Hub-internal: true when supervising/coordinating child subtasks (reserves coordinator lane). */
  isCoordinator?: true;
  /** Hub-internal: timestamp when the task entered the queue (for zero-token queue wait telemetry). */
  queuedAt?: number;
}

export type RunOrigin =
  | { routineId: RoutineId; tools?: readonly string[] }
  | { handoff: HandoffContext }
  | { order: OrderContext }
  | {
      queued: {
        messageId: MessageId;
        runId?: RunId;
        isTask?: boolean;
        taintSources?: readonly TrustSource[];
      };
    }
  | { email: EmailRunContext }
  | { task: TaskRunContext }
  | { proactive: ProactiveRunContext };

export interface ActiveRun {
  userId: UserId;
  conversationId: ConversationId;
  botId: BotId;
  controller: AbortController;
  done: Promise<Run>;
  isTask?: boolean;
}

export interface WaitingMessage {
  messageId: MessageId;
  userId: UserId;
  runId?: RunId;
  originDeviceId?: DeviceId;
  automated?: true;
  isTask?: true;
  taintSources?: readonly TrustSource[];
}

export type Outcome =
  | { kind: "answer"; text: string }
  | { kind: "stopped" }
  | { kind: "failed"; error: ErrorInfo };

export interface Delegation {
  task: string;
  allowedDevices: Bot["allowedDevices"];
  ceiling?: SafetyPreset;
  taint: readonly TrustSource[];
  unattended: boolean;
  servedProxy?: boolean;
  emailRun?: boolean;
  externalApp?: boolean;
  externalReadScopes?: readonly BridgeReadScope[];
  turns: { used: number };
  spend: SpendHandle;
  report?: string;
}

export interface QueuedHandoff {
  botId: BotId;
  task: string;
  depth: number;
  allowedDevices: Bot["allowedDevices"];
  unattended: boolean;
  servedProxy?: boolean;
  emailRun?: boolean;
  externalApp?: boolean;
  remainingTurns: number;
}

/** Thrown on group handoff to terminate the current turn immediately (H-51). */
export class HandoffInitiated extends Error {}

export type FinishRunFn = (
  userId: UserId,
  runId: RunId,
  status: Run["status"],
  error?: ErrorInfo,
  usage?: Usage,
  answer?: {
    text: string;
    conversationId: ConversationId;
    attachments?: Attachment[];
    desktops?: MessageDesktop[];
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
  fromTask?: TaskRunContext,
  fromProactive?: ProactiveRunContext,
) => Promise<Run>;

export interface LoopLimits {
  maxSteps: number;
  maxCallsPerTurn: number;
  maxSubagentsPerTurn: number;
  subagentSteps: number;
  maxSubagentsPerRun: number;
  subagentTurnsPerRun: number;
  maxHandoffs: number;
  maxRunMs: number | undefined;
  flushMs: number;
  historyLimit: number;
  toolOutputChars: number;
  maxActivePerUser: number;
  maxActiveTasksPerUser: number;
  sessionBudget: number;
}
