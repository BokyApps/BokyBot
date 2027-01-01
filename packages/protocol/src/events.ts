import { z } from "zod";
import { BrowserHelp } from "./browser-help.ts";
import { LIMITS, modelText, Timestamp } from "./common.ts";
import { McpConnectorView } from "./connectors.ts";
import { DesktopDeviceView } from "./desktop.ts";
import { DesktopHelp } from "./desktop-help.ts";
import {
  Approval,
  ApprovalMode,
  Bot,
  Conversation,
  Device,
  DeviceStatus,
  DeviceUpdateView,
  Message,
  Run,
  TraceStep,
} from "./domain.ts";
import { BotGatewayView } from "./gateways.ts";
import { HubSettings } from "./hub-settings.ts";
import {
  ApprovalId,
  BotGatewayId,
  BotId,
  BrowserHelpId,
  ConversationId,
  DesktopHelpId,
  DeviceId,
  RoomId,
  RunId,
  SecretRequestId,
  TaskId,
  UserId,
} from "./ids.ts";
import { NotificationPreferences } from "./notifications.ts";
import { Task } from "./projects.ts";
import { RecipeView } from "./recipe.ts";
import { RoomMessage, RoomSnapshot, RoomTurn } from "./rooms.ts";
import { RuntimeLogin } from "./runtimes.ts";
import { SecretHandle, SecretQuarantine, SecretRequest } from "./secrets.ts";
import { UiPreferences } from "./ui-preferences.ts";
import { VaultItem } from "./vault.ts";
import { VersionBumpLevel } from "./version.ts";

/*
 * The client event stream (P-01). The Hub appends every event to a per-user log and
 * pushes it to that user's subscribed clients as an `event` notification.
 *
 * Resumability: `seq` strictly increases within one user's stream. It is not guaranteed
 * to be contiguous, so clients must not treat a gap as data loss. A client keeps the last
 * `seq` it applied and passes it to `client.subscribe` to resume.
 *
 * Events carry whole entities and act as upserts keyed by entity id, so applying the
 * same event twice is harmless. Clients apply events in `seq` order and skip any `seq`
 * they have already applied.
 */

const event = <T extends string, D extends z.ZodType>(type: T, data: D) =>
  z.object({
    seq: z.number().int().positive(),
    ts: Timestamp,
    type: z.literal(type),
    data,
  });

export const ConversationCreated = event(
  "conversation.created",
  z.object({ conversation: Conversation }),
);
export const ConversationUpdated = event(
  "conversation.updated",
  z.object({ conversation: Conversation }),
);
export const ConversationDeleted = event(
  "conversation.deleted",
  z.object({ conversationId: ConversationId }),
);
export const MessageCreated = event(
  "message.created",
  z.object({ message: Message }),
);
/** A streamed assistant answer growing, or its `final` flag flipping to true. */
export const MessageUpdated = event(
  "message.updated",
  z.object({ message: Message }),
);
export const RunStarted = event("run.started", z.object({ run: Run }));
/** Status changes mid-run, e.g. to `awaiting_approval` and back. */
export const RunUpdated = event("run.updated", z.object({ run: Run }));
/** Advertised in `client.hello.features` by clients that render live-only `run.text` events. */
export const CLIENT_FEATURE_RUN_TEXT = "run.text";

/**
 * Live-only incremental reply text while a run is streaming (never persisted to the event
 * log, emitted with `seq: 0`). Carries the full scrubbed partial text so far; an empty
 * string clears a draft that moved into narration before a tool call.
 */
export const RunTextEvent = z.object({
  seq: z.number().int().nonnegative(),
  ts: Timestamp,
  type: z.literal("run.text"),
  data: z.object({
    runId: RunId,
    conversationId: ConversationId,
    text: modelText(LIMITS.messageText),
  }),
});
/** Alias matching C0 schema exports. */
export const RunText = RunTextEvent;
export const RunFinished = event("run.finished", z.object({ run: Run }));
/** An upsert keyed by step id: a step is sent again when it ends. */
export const TraceStepEvent = event(
  "trace.step",
  z.object({ step: TraceStep }),
);
export const ApprovalRequested = event(
  "approval.requested",
  z.object({ approval: Approval }),
);
export const ApprovalResolved = event(
  "approval.resolved",
  z.object({ approval: Approval }),
);
/** A bot asks the user for a secret (P-08): the chat shows a masked input card. */
/**
 * RD-01: the bot's browser needs its owner's hand (a CAPTCHA, a 2FA code, a login). Sent to
 * the bot's owner only, and only while the run that asked is going. An upsert keyed by help
 * id: `waiting` shows the card, `watching` says someone is driving, and a terminal status
 * (`done`, `cancelled`, `expired`) makes the card go. Never carries what was typed.
 */
export const BrowserHelpEvent = event(
  "browser.help",
  z.object({ help: BrowserHelp }),
);
/**
 * RD-05: the bot's desktop box needs its owner (a CAPTCHA, a 2FA code, a sign-in). Sent to
 * the run's user only, and only while the run that asked is going. An upsert keyed by help
 * id: `waiting` shows the card with its **Open desktop** button, and a terminal status
 * (`done`, `cancelled`, `expired`) makes the card go. Carries only the bot's one-line
 * reason; nothing the person did inside the desktop ever reaches an event.
 */
export const DesktopHelpEvent = event(
  "desktop.help",
  z.object({ help: DesktopHelp }),
);
export const SecretRequested = event(
  "secret.requested",
  z.object({ request: SecretRequest }),
);
/** Submitted, cancelled or expired. Like the request, it never carries the value. */
export const SecretResolved = event(
  "secret.resolved",
  z.object({ request: SecretRequest }),
);
/** The Hub held a secret a run found and asks its owner about it (P-09). Never the value. */
export const SecretQuarantined = event(
  "secret.quarantined",
  z.object({ quarantine: SecretQuarantine }),
);
/** Kept, discarded or expired. */
export const SecretQuarantineResolved = event(
  "secret.quarantineResolved",
  z.object({ quarantine: SecretQuarantine }),
);
/** A vault item was added or changed (SV-02), to its owner only. Never a value. */
export const VaultChanged = event(
  "vault.changed",
  z.object({ item: VaultItem }),
);
/** Vault items were deleted, expired or purged (SV-02), to their owner only. */
export const VaultRemoved = event(
  "vault.removed",
  z.object({ ids: z.array(SecretHandle).max(LIMITS.list) }),
);
export const DeviceStatusEvent = event(
  "device.status",
  z.object({
    deviceId: DeviceId,
    status: DeviceStatus,
    lastSeenAt: Timestamp.optional(),
  }),
);
export const DeviceUpdated = event(
  "device.updated",
  z.object({ device: Device }),
);
export const DeviceDeleted = event(
  "device.deleted",
  z.object({ deviceId: DeviceId }),
);
/**
 * RD-02: one device's desktop side changed (a box started, is pulling, stopped, was
 * deleted, or its node came or went). Sent only to the device's owner: a shared user may
 * see the device, never its desktops.
 */
export const DesktopUpdated = event(
  "desktop.updated",
  z.object({ desktop: DesktopDeviceView }),
);
/**
 * RA-25: a screen-control grant was made or ended. `expiresAt` is when it ends, or null
 * once it is over (stopped, expired or evicted). Sent only to the user whose bot may use
 * the screen; the UI shows the time left and a Stop button.
 */
export const ScreenSessionChanged = event(
  "screen_session.changed",
  z.object({
    deviceId: DeviceId,
    botId: BotId,
    conversationId: ConversationId,
    expiresAt: Timestamp.nullable(),
  }),
);
/** Background task created, updated, handed off, or settled. Upsert keyed by task id. */
export const TaskUpdated = event("task.updated", z.object({ task: Task }));
/** Background task deleted. */
export const TaskDeleted = event(
  "task.deleted",
  z.object({ taskId: TaskId, userId: UserId }),
);

/** DF-48: the owner's guided sign-in moved on. An upsert keyed by runtime id. */
export const RuntimeLoginEvent = event(
  "runtime.login",
  z.object({ login: RuntimeLogin }),
);

/**
 * OB-01: one of the user's bots was created or changed, by a client or by a bot's
 * `create_bot`/`update_bot`. An upsert keyed by bot id, so every open client shows it at once.
 */
export const BotChanged = event("bot.changed", z.object({ bot: Bot }));

/**
 * OB-66: a bot was deleted outright. Sent to its owner, to every user it was shared with and
 * to every user whose chat it was in, so each open client reads `bot.list` again and drops
 * it. A bot's own `userId` is not carried, which is why this is its own tombstone rather
 * than a `bot.changed` whose upsert would have to belong to the owner.
 */
export const BotDeleted = event("bot.deleted", z.object({ botId: BotId }));

/**
 * OB-78c: one of the owner's capability recipes changed: a draft was saved, a version was
 * published, or real use marked it `broken` (the owner's one notification that it stopped
 * working). An upsert keyed by recipe id; only ever sent to the recipe's owner.
 */
export const RecipeChanged = event(
  "recipe.changed",
  z.object({ recipe: RecipeView }),
);

/**
 * CN-01b: one of the owner's remote MCP servers changed, from the browser finishing a
 * sign-in on `/oauth/callback`. An upsert keyed by the connector id, so the open Settings
 * tab replaces its tile without a reload; only ever sent to the connector's owner. It
 * carries the same view `mcpServer.list` does, never a token.
 */
export const McpServerChanged = event(
  "mcpServer.changed",
  z.object({ server: McpConnectorView }),
);

export const HubUpdateState = z.enum([
  "idle",
  "checking",
  "available",
  "applying",
  "restarting",
  "updated",
  "failed",
]);
export type HubUpdateState = z.infer<typeof HubUpdateState>;

export const HubUpdateMode = z.enum([
  "docker-compose",
  "podman-quadlet",
  "checkout",
  "unsupported",
]);
export type HubUpdateMode = z.infer<typeof HubUpdateMode>;

export const HubUpdateChannel = z.enum(["release", "branch"]);
export type HubUpdateChannel = z.infer<typeof HubUpdateChannel>;

export const HubUpdatePhase = z.enum([
  "check",
  "snapshot",
  "transfer",
  "restart",
  "verify",
]);
export type HubUpdatePhase = z.infer<typeof HubUpdatePhase>;

export const HubUpdateProgress = z.object({
  /** Monotonic completion percentage (0..100). */
  percent: z.number().int().min(0).max(100),
  /** High-level milestone phase for segmented progress markers. */
  phase: HubUpdatePhase,
  /** Short human-friendly live activity text (e.g. "Pulling image · layer 4/7 (68%)"). */
  detail: modelText(200).nullable(),
  /** Timestamp (ms) when this update attempt began. */
  startedAt: Timestamp.nullable(),
  /** Timestamp (ms) of the last updater heartbeat/output update. */
  updatedAt: Timestamp.nullable(),
  /** Optional rough remaining seconds estimate once meaningful progress is observed. */
  etaSeconds: z.number().int().min(0).max(86_400).nullable().optional(),
  /** True when no heartbeat or output change has occurred past the stall threshold. */
  stalled: z.boolean().optional(),
  /** Recent sanitized, secret-free updater activity lines for the collapsible live log drawer. */
  recentLines: z.array(modelText(200)).max(24).optional(),
});
export type HubUpdateProgress = z.infer<typeof HubUpdateProgress>;

export const HubUpdateStatus = z.object({
  state: HubUpdateState,
  mode: HubUpdateMode,
  channel: HubUpdateChannel,
  canApply: z.boolean(),
  currentVersion: modelText(128).nullable(),
  currentCommit: modelText(64).nullable(),
  latestVersion: modelText(128).nullable(),
  latestCommit: modelText(64).nullable(),
  releaseNotes: modelText(2000).nullable(),
  releaseUrl: z
    .string()
    .url()
    .max(512)
    .refine((u) => u.startsWith("https://"), "must be https://")
    .nullable(),
  publishedAt: Timestamp.nullable(),
  checkedAt: Timestamp.nullable(),
  dismissedVersion: modelText(128).nullable(),
  error: modelText(500).nullable(),
  progressMessage: modelText(200).nullable(),
  progress: HubUpdateProgress.nullable().optional(),
  requestId: modelText(64).nullable(),
  /** Semantic bump level from currentVersion to latestVersion on the release channel. */
  bumpLevel: VersionBumpLevel.nullable().optional(),
  /**
   * Whether passive in-app reminders/badges/banners should be shown for this update.
   * Suppressed (`false`) for `a`-only maintenance bumps while manual checks still reveal them.
   */
  notifyInApp: z.boolean().optional(),
});
export type HubUpdateStatus = z.infer<typeof HubUpdateStatus>;

export const HubUpdateChanged = event(
  "hub.update.changed",
  z.object({ status: HubUpdateStatus }),
);

/** Account-scoped, including users with no paired devices. */
export const ApprovalModeChanged = event(
  "user.approvalMode.changed",
  z.object({ mode: ApprovalMode }),
);

/**
 * Security and Approvals: one of the user's per-bot, per-device approval modes changed
 * (`approval.setBotDeviceMode`, from any client). `mode: null` means the override was
 * cleared and the bot follows the default again. Account-scoped: only the user's own stream.
 */
export const BotDeviceApprovalModeChanged = event(
  "approval.botDeviceMode.changed",
  z.object({
    botId: BotId,
    deviceId: DeviceId,
    mode: ApprovalMode.nullable(),
  }),
);

export const HubSettingsChanged = event(
  "hub.settings.changed",
  z.object({ settings: HubSettings }),
);

/**
 * A user's notification categories changed (`push.preferences.set`, from any device). Sent
 * only to that user's own stream, so every connected client updates the categories it
 * gates local notifications with at once. It is never news on its own: it wakes nobody.
 * Clients that predate it drop it as an unknown event type.
 */
export const PushPreferencesChanged = event(
  "push.preferences.changed",
  z.object({ preferences: NotificationPreferences }),
);

/**
 * One or more notifications for a user were cleared (the user opened/read a conversation,
 * replied to it, or resolved an approval/secret/help request from any device). Sent only
 * to that user's own stream so every connected browser, PWA, Desktop, and Android device
 * clears matching notifications immediately. Never triggers push notifications.
 */
export const NotificationsCleared = event(
  "notifications.cleared",
  z
    .object({
      conversationId: ConversationId.optional(),
      taskId: TaskId.optional(),
      approvalId: ApprovalId.optional(),
      secretRequestId: SecretRequestId.optional(),
      browserHelpId: BrowserHelpId.optional(),
      desktopHelpId: DesktopHelpId.optional(),
      scope: z.enum(["conversation", "approval"]).optional(),
    })
    .strict()
    .refine(
      (d) =>
        d.conversationId !== undefined ||
        d.taskId !== undefined ||
        d.approvalId !== undefined ||
        d.secretRequestId !== undefined ||
        d.browserHelpId !== undefined ||
        d.desktopHelpId !== undefined,
      { message: "notifications.cleared requires at least one target" },
    ),
);

/**
 * A user's UI appearance preferences (color scheme / light-dark-system mode) changed
 * (`user.preferences.set`, from any device). Sent only to that user's own stream so every
 * connected browser and Android WebView updates live. Never triggers push notifications.
 */
export const UserPreferencesChanged = event(
  "user.preferences.changed",
  z.object({ preferences: UiPreferences }),
);

/**
 * NU-01: one of the user's own devices' remote update moved (queued, a stage the node
 * reported, the outcome). Sent only to the device's owner; carries no node text.
 */
export const DeviceUpdateEvent = event(
  "device.update",
  z.object({ device: DeviceUpdateView }),
);

/** Per-Bot Messaging Gateways: one of the owner's gateway bindings changed. Never carries credentials. */
export const BotGatewayChanged = event(
  "gateway.changed",
  z.object({ gateway: BotGatewayView }),
);

/** Per-Bot Messaging Gateways: one of the owner's gateway bindings was deleted. */
export const BotGatewayDeleted = event(
  "gateway.deleted",
  z.object({ gatewayId: BotGatewayId, botId: BotId }),
);

/**
 * Multi-user rooms: a room, its members, bots or ToS governance changed. Sent to EVERY
 * active member. `snapshot: null` tells a user who just lost access (removed / left) to drop
 * the room; it never carries room content.
 */
export const RoomUpdated = event(
  "room.updated",
  z.object({ roomId: RoomId, snapshot: RoomSnapshot.nullable() }),
);

/** Multi-user rooms: a message was posted (person, bot reply or system notice). Active members only. */
export const RoomMessageCreated = event(
  "room.message.created",
  z.object({ roomId: RoomId, message: RoomMessage }),
);

/** Multi-user rooms: a bot turn was requested / approved / declined / ran / ended. Active members only. */
export const RoomTurnUpdated = event(
  "room.turn.updated",
  z.object({ roomId: RoomId, turn: RoomTurn }),
);

export const Event = z.discriminatedUnion("type", [
  ConversationCreated,
  ConversationUpdated,
  ConversationDeleted,
  MessageCreated,
  MessageUpdated,
  RunStarted,
  RunUpdated,
  RunTextEvent,
  RunFinished,
  TraceStepEvent,
  ApprovalRequested,
  ApprovalResolved,
  BrowserHelpEvent,
  DesktopHelpEvent,
  SecretRequested,
  SecretResolved,
  SecretQuarantined,
  SecretQuarantineResolved,
  VaultChanged,
  VaultRemoved,
  DeviceStatusEvent,
  DeviceUpdated,
  DeviceDeleted,
  DeviceUpdateEvent,
  DesktopUpdated,
  ScreenSessionChanged,
  TaskUpdated,
  TaskDeleted,
  RuntimeLoginEvent,
  RecipeChanged,
  McpServerChanged,
  HubSettingsChanged,
  HubUpdateChanged,
  ApprovalModeChanged,
  BotDeviceApprovalModeChanged,
  PushPreferencesChanged,
  NotificationsCleared,
  UserPreferencesChanged,
  BotChanged,
  BotDeleted,
  BotGatewayChanged,
  BotGatewayDeleted,
  RoomUpdated,
  RoomMessageCreated,
  RoomTurnUpdated,
]);
export type Event = z.infer<typeof Event>;
export type EventType = Event["type"];
export type EventOf<T extends EventType> = Extract<Event, { type: T }>;
export const EVENT_TYPES = Event.options.map(
  (o) => o.shape.type.value,
) as EventType[];
