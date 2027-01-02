import { z } from "zod";
import {
  BrainShareListParams,
  BrainShareListResult,
  BrainShareRemoveParams,
  BrainShareUpsertParams,
  BrainShareView,
  BrainSpendSummary,
  BrainSpendSummaryParams,
} from "./brain-shares.ts";
import {
  BRIDGE_MAX_APPS,
  BridgeCreateParams,
  BridgeTestWebhookResult,
  BridgeToken,
  BridgeUpdateParams,
  BridgeWebhookSecret,
  ExternalAppSummary,
} from "./bridge.ts";
import {
  BrowserHelp,
  MAX_BROWSER_HELP_REASON,
  TakeoverEndReason,
  TakeoverFrame,
  TakeoverInput,
  TakeoverOutcome,
  TakeoverViewport,
} from "./browser-help.ts";
import {
  CapabilityHint,
  CapabilityInput,
  CapabilityOffer,
  CapabilitySelection,
  CapabilitySelections,
  CapabilitySlot,
  CapabilityVaultKey,
} from "./capabilities.ts";
import {
  ErrorInfo,
  hasControlChars,
  LIMITS,
  modelTextLine,
  Name,
  noSpoofing,
  Risk,
  SPOOF_MESSAGE,
  Timestamp,
  UntrustedLabel,
  untrustedText,
} from "./common.ts";
import {
  ScreenPreviewClientFrame,
  ScreenPreviewNodeFrame,
  ScreenPreviewStartParams,
  ScreenPreviewStartResult,
  ScreenPreviewStopParams,
  ScreenPreviewStopResult,
  ScreenPreviewUnwatchParams,
  ScreenPreviewUnwatchResult,
  ScreenPreviewWatchParams,
  ScreenPreviewWatchResult,
} from "./computer-use.ts";
import {
  AgentMailStatusView,
  BotEmailPurelymailConnectParams,
  BotEmailPurelymailSyncResult,
  BotEmailPurelymailTestParams,
  BotEmailPurelymailUpdateParams,
  BotEmailView,
  ComposioApprovalPreset,
  ComposioLinkResult,
  ComposioLinkView,
  ComposioStatusView,
  ComposioToolkitView,
  ComposioToolView,
  ConnectorCatalogueEntry,
  ConnectorConnectParams,
  ConnectorView,
  GoogleOAuthClientView,
  GoogleOAuthSetParams,
  McpCatalogueEntry,
  McpConnectorAddParams,
  McpConnectorToolView,
  McpConnectorView,
  McpSignInParams,
  McpSignInResult,
  OwnerEmailAddressView,
} from "./connectors.ts";
import {
  DESKTOP_MAX_BOXES,
  DESKTOP_REQUEST_BODY_MAX,
  DesktopBoxView,
  DesktopChunk,
  DesktopDeviceView,
  DesktopHeader,
  DesktopOrigin,
  DesktopRuntime,
  DesktopTunnelEndReason,
  DesktopTunnelId,
  DesktopTunnelKind,
  DesktopTunnelPath,
} from "./desktop.ts";
import {
  DEVICE_SHARE_LIMITS,
  DeviceShareFolder,
  DeviceShareLevel,
  DeviceShareListParams,
  DeviceShareListResult,
  DeviceShareRemoveParams,
  DeviceShareScope,
  DeviceShareUpsertParams,
  DeviceShareView,
} from "./device-shares.ts";
import {
  ApprovalMode,
  ApprovalModeInput,
  ApprovalScope,
  ApprovalSettingsBot,
  ApprovalSettingsDevice,
  ApprovalStatus,
  AttachmentMediaType,
  Attachments,
  AuditEntry,
  AuditText,
  Avatar,
  Bot,
  BotBrain,
  BotDeviceApprovalOverride,
  BotSandbox,
  BrainAccountId,
  BrainRef,
  Conversation,
  Device,
  DeviceFact,
  DeviceInfo,
  DevicePolicy,
  DeviceUpdateView,
  MAX_ATTACHMENTS,
  MAX_GROUP_BOTS,
  MemoryBotDoc,
  MemoryDoc,
  MemoryRevision,
  Message,
  ModelPreset,
  ModelRef,
  NodeUpdateCatalog,
  PendingMemoryWrite,
  Provider,
  Run,
  SafetyPreset,
  SandboxMode,
  SkillCuratorConfig,
  SkillCuratorEntry,
  SkillCuratorProposal,
  SkillName,
  SkillProposal,
  SubscriptionName,
  ToolResultStatus,
  TraceStep,
  User,
  WikiFolder,
  WikiPageMetaView,
  WikiPageView,
  WikiPendingWrite,
  WikiSlug,
} from "./domain.ts";
import { SealedCredentials, X25519PublicKey } from "./enroll-seal.ts";
import { Event, HubUpdateStatus } from "./events.ts";
import {
  FolderProof,
  FolderRoots,
  FolderRootsSettings,
  ListDirsParams,
  ListDirsResult,
  MkdirParams,
  MkdirResult,
} from "./folders.ts";
import {
  BotGatewayView,
  GATEWAY_MAX_BLOCKED,
  GATEWAY_MAX_PER_USER,
  GatewayBlockedAttemptView,
  GatewayCreateParams,
  GatewayQrResult,
  GatewayRotateCredentialsParams,
  GatewayTestParams,
  GatewayTestResult,
  GatewayUpdateParams,
} from "./gateways.ts";
import {
  BotRepoAccess,
  GitAccountAddParams,
  GitAccountUpdateParams,
  GitAccountView,
  GitRepoSummary,
  GitRepoSyncEntry,
  GitWorkspaceDiffEntry,
} from "./git.ts";
import {
  ConfigSettingValue,
  HubConfigDiagnostics,
  RuntimeConfigKey,
} from "./hub-config.ts";
import { HubSettingKey, HubSettings } from "./hub-settings.ts";
import {
  ApprovalId,
  AttachmentId,
  BotGatewayId,
  BotId,
  BrowserHelpId,
  ConnectorId,
  ConversationId,
  DesktopBoxId,
  DesktopHelpId,
  DeviceId,
  EmailAddressId,
  ExternalAppId,
  FollowupId,
  GitAccountId,
  MemoryWriteId,
  MessageId,
  ModelPresetId,
  ProviderId,
  PushSubscriptionId,
  QuarantineId,
  RecipeId,
  RoomId,
  RoomTurnId,
  RoutineId,
  RunId,
  SecretRequestId,
  SecretSourceId,
  SkillCuratorProposalId,
  SkillProposalId,
  TaskId,
  ToolCallId,
  UserId,
  WikiWriteId,
} from "./ids.ts";
import {
  McpServerMode,
  McpServerName,
  McpServerView,
  McpToolsParams,
} from "./mcp.ts";
import { ModelFilter } from "./model-filter.ts";
import { NodeUpdateParams, NodeUpdateProgressParams } from "./node-update.ts";
import {
  NotificationPreferences,
  NotificationPreferencesPatch,
} from "./notifications.ts";
import { DeviceCertificate, KeyCheckCode, UserCode } from "./pairing.ts";
import { ModelPricing } from "./pricing.ts";
import {
  BotFollowup,
  BotProactive,
  FOLLOWUP_MAX_PER_USER,
} from "./proactive.ts";
import {
  TASK_NOTE_MAX,
  TASK_PROMPT_MAX,
  TASK_TITLE_MAX,
  Task,
  TaskLane,
  TaskOutcome,
  TaskState,
  taskProse,
} from "./projects.ts";
import { ModelReasoning, ReasoningEffort } from "./reasoning.ts";
import { Recipe, RecipeView } from "./recipe.ts";
import {
  ROOM_MAX_BOTS,
  ROOM_MAX_MEMBERS,
  ROOM_USER_MESSAGE_MAX,
  RoomDetail,
  RoomMaxHops,
  RoomMessage,
  RoomSnapshot,
  RoomStatus,
  RoomSummary,
  RoomTitle,
  RoomTurn,
  RoomTurnPolicy,
} from "./rooms.ts";
import { ROUTINE_MAX_PER_USER, Routine, RoutineFields } from "./routines.ts";
import { notification, request } from "./rpc.ts";
import {
  ApiBrainUsage,
  BrainView,
  HarnessView,
  ManagedRuntimeId,
  RuntimeAccountView,
  RuntimeLogin,
  RuntimeView,
  SubscriptionId,
  SubscriptionUsage,
} from "./runtimes.ts";
import {
  FileReadChunkParams,
  FileReadChunkResult,
  FileWriteChunkParams,
  FileWriteChunkResult,
  SandboxHostStatus,
  SandboxReadChunkParams,
  SandboxReadChunkResult,
  SandboxStatParams,
  SandboxStatResult,
  SandboxWriteChunkParams,
  SandboxWriteChunkResult,
  ToolCallSandbox,
} from "./sandbox-files.ts";
import {
  MAX_TERMINAL_SECRET_CHARS,
  QuarantineStatus,
  SECRET_VALUE_MAX,
  SecretDelivery,
  SecretHandle,
  SecretHost,
  SecretRequest,
  SecretRequestStatus,
  SecretSourceRecord,
  SecretUse,
  SudoProcess,
  TerminalSessionId,
  UserSecret,
} from "./secrets.ts";
import {
  Ed25519PublicKey,
  Ed25519Signature,
  KeyFingerprint,
  Nonce,
} from "./signing.ts";
import { ArgsHash, ToolName, ToolSpec } from "./tools.ts";
import { UiPreferences, UiPreferencesPatch } from "./ui-preferences.ts";
import {
  SshUsername,
  VAULT_BULK_MAX,
  VaultBots,
  VaultExpiresIn,
  VaultItem,
  VaultItemFields,
  VaultItemName,
  VaultItemType,
  VaultItemUpdateFields,
  VaultTotpCode,
  VaultValues,
} from "./vault.ts";
import { EmbedXPostResult } from "./x-embeds.ts";

/*
 * Method tables (P-01). Each table lists what one side may *receive*; anything else is
 * rejected with MethodNotFound. Tables are named by direction: `NodeToHub` is what a node
 * sends and the Hub handles.
 *
 * Connection lifecycle, both links:
 *   1. `*.hello` must be the first frame. The Hub replies with its version and a nonce.
 *   2. `*.auth` authenticates the connection. Until it succeeds, only the methods in
 *      `PRE_AUTH_METHODS` are accepted; anything else gets Unauthenticated and a close.
 *   3. Afterwards the connection is bound to one identity (a device, or a user) for its
 *      whole life. Identity is never taken from params after this point.
 */

const Ping = request(
  z.object({ t: Timestamp.optional() }),
  z.object({ t: Timestamp }),
);

const Token = z.string().min(1).max(LIMITS.token);
/** OB-96: the shape the deprecated `model.trust.*` methods kept for older clients. */
const LegacyTrustedModelId = z.string().trim().min(1).max(LIMITS.name);

const TokenAuth = z.object({ method: z.literal("token"), token: Token });

/**
 * A paired node proving it holds its device key (PR-10, H-12). `sig` is over
 * `nodeAuthSigningInput` with the hello's `nonce` as `hubNonce`. `deviceId` is a claim the
 * Hub checks against its registry (key, revocation), never an identity on its own.
 */
const DeviceSigAuth = z.object({
  method: z.literal("device-sig"),
  deviceId: DeviceId,
  nodeNonce: Nonce,
  sig: Ed25519Signature,
});

/** How a node proves who it is: the M1 bootstrap token, or its paired key (H-12). */
const NodeAuthParams = z.discriminatedUnion("method", [
  TokenAuth,
  DeviceSigAuth,
]);
/** How a client proves who it is. Passkey sessions (H-10) arrive as a new variant. */
/**
 * A signed-in user's session (H-10). In a browser the token is the `HttpOnly` session cookie
 * the WebSocket upgrade carried, so the page never holds it and `token` is absent; an app
 * without cookies sends it here. Never in a URL (PR-28).
 */
const SessionAuth = z.object({
  method: z.literal("session"),
  token: Token.optional(),
});

const ClientAuthParams = z.discriminatedUnion("method", [
  TokenAuth,
  SessionAuth,
]);

const HelloResult = z.object({
  protocolVersion: z.number().int().nonnegative(),
  hubVersion: z.string().max(64),
  /** Fresh per connection. Signature auth (H-12) signs over it to stop replays. */
  nonce: z.string().min(16).max(128),
  /** Send a ping if nothing else was sent for this long. */
  heartbeatMs: z.number().int().positive(),
  maxFrameBytes: z.number().int().positive(),
  /**
   * Fingerprint of the Hub's signing key, once it has one (H-12). A paired node compares
   * it with the key it pinned and refuses to continue on a mismatch (INV-18).
   */
  hubKeyId: KeyFingerprint.optional(),
});

// ── Hub ↔ Node ──────────────────────────────────────────────────────────────────

export { ToolCallSandbox };

export const ToolCallParams = z.object({
  callId: ToolCallId,
  /**
   * The device this call is for. A node must refuse (WrongDevice) any call whose
   * `deviceId` isn't the id it authenticated as.
   */
  deviceId: DeviceId,
  tool: ToolName,
  args: z.record(z.string(), z.unknown()),
  /** The Hub's view of the call's risk. A node may apply a stricter local floor. */
  risk: Risk,
  issuedAt: Timestamp,
  /**
   * Deadline to *start* the call (separate from `timeoutMs`). A node refuses a call that
   * arrives after it, so a delayed or replayed call doesn't run late. Allow ±5 min skew.
   */
  expiresAt: Timestamp,
  /** The node kills the call after this long and reports `timeout`. */
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60 * 1000),
  /** The call's confinement (SB-03). Absent: `host`. Signed, so a node can't miss it. */
  sandbox: ToolCallSandbox.optional(),
  /**
   * The bot the call belongs to (N-10). The Hub asserts it, never the model: a node that
   * keeps per-bot state (the browser's profiles) binds it to this id, so two bots never
   * share one. Signed, so it can't be swapped on the way. Absent: a Hub that doesn't name
   * a bot, or a call that isn't a bot's.
   */
  bot: BotId.optional(),
  /**
   * OB-95: a run-scoped sudo password for a host `shell` (or this run's `terminal_*`) call,
   * carried out of band (never in `args`) only to a node whose hello names
   * `NODE_FEATURE_SHELL_SUDO`. Signed when present so it cannot be forged or stripped in
   * transit; never stored, logged, or echoed.
   */
  sudo: z
    .object({
      secret: z.string().min(1).max(MAX_TERMINAL_SECRET_CHARS),
    })
    .optional(),
  /**
   * The Hub's signature over `toolCallSigningInput(call, sessionId)` (PR-12). Required by a
   * node that paired: it verifies with the pinned Hub key and refuses the call otherwise.
   * Absent only on a token-authenticated (M1) connection, where there's no session key.
   */
  sig: Ed25519Signature.optional(),
});
export type ToolCallParams = z.infer<typeof ToolCallParams>;

export const ToolProgressParams = z.object({
  callId: ToolCallId,
  /** Chunk counter per call, from 0. Lets the Hub drop duplicates after a reconnect. */
  chunk: z.number().int().nonnegative(),
  stream: z.enum(["stdout", "stderr", "status"]),
  data: z.string().max(LIMITS.progressChunk),
});
export type ToolProgressParams = z.infer<typeof ToolProgressParams>;

export const ToolResultParams = z.object({
  callId: ToolCallId,
  status: ToolResultStatus,
  output: z.string().max(LIMITS.toolOutput),
  truncated: z.boolean().default(false),
  exitCode: z.number().int().optional(),
  error: ErrorInfo.optional(),
  durationMs: z.number().int().nonnegative(),
  /**
   * Images the tool produced for this result (U-23), as references to bytes the node has
   * already uploaded with `attachment.put` under this `callId`. The Hub keeps only the ones
   * it holds for that call; anything else is dropped rather than invented.
   */
  attachments: Attachments.optional(),
  /**
   * OB-95: what a call that carried the run's sudo password did with it. `entered` counts
   * the automatic entries (the Hub caps them per run); `drop` asks the Hub to forget the
   * run's password: sudo rejected it (`rejected`), or something around a prompt looked
   * like tampering (`anomaly`). Absent on every other call.
   */
  sudo: z
    .object({
      entered: z.number().int().nonnegative().max(1000),
      drop: z.enum(["rejected", "anomaly"]).optional(),
    })
    .strict()
    .optional(),
});
export type ToolResultParams = z.infer<typeof ToolResultParams>;

/** Base64 characters in one full `attachment.put` chunk: `ceil(chunkBytes / 3) * 4`. */
const ATTACHMENT_CHUNK_CHARS = Math.ceil(LIMITS.attachmentChunkBytes / 3) * 4;
/** Chunk index of the last chunk of a full-size attachment. */
const ATTACHMENT_MAX_CHUNKS = Math.floor(
  LIMITS.attachmentBytes / LIMITS.attachmentChunkBytes,
);

/**
 * One chunk of an image a node wants the Hub to keep (U-23). The Hub mints the id on the
 * first chunk and returns it on every one, so the node can quote it in the `tool.result`
 * that references the image. Chunks are base64 of at most `LIMITS.attachmentChunkBytes`
 * bytes each — never padded except the last — so a frame stays under `LIMITS.frameBytes`.
 * The Hub only stores an image once its last chunk arrives and the byte count matches the
 * declared `size`, so a truncated or lying upload leaves nothing behind.
 */
export const AttachmentPutParams = z
  .object({
    /** The call the image belongs to: the Hub ties it to that run's user, never to a param. */
    callId: ToolCallId,
    /** Absent on the first chunk, which is the one that mints the id; the id after that. */
    id: AttachmentId.optional(),
    /** Chunk index from 0, in order. */
    chunk: z.number().int().nonnegative().max(ATTACHMENT_MAX_CHUNKS),
    /** Base64 of this chunk's bytes. */
    data: z
      .string()
      .regex(/^[A-Za-z0-9+/]*={0,2}$/, "expected base64")
      .max(ATTACHMENT_CHUNK_CHARS),
    /** True on the last chunk: the Hub then checks the size and holds it ready to store. */
    last: z.boolean().default(false),
    /** First chunk only: what the whole image is, and how many bytes it will be. */
    mediaType: AttachmentMediaType.optional(),
    size: z.number().int().positive().max(LIMITS.attachmentBytes).optional(),
    /** The tool's file name. The node's own text: untrusted, and only ever shown as text. */
    name: UntrustedLabel.optional(),
  })
  .refine(
    (p) =>
      p.chunk === 0
        ? p.mediaType !== undefined &&
          p.size !== undefined &&
          p.id === undefined
        : p.id !== undefined,
    {
      message: "the first chunk names the media type and the size",
      path: ["size"],
    },
  );
export type AttachmentPutParams = z.infer<typeof AttachmentPutParams>;

export const AttachmentPutResult = z.object({
  /** The Hub's id for this image, minted on the first chunk. */
  id: AttachmentId,
  /** Bytes the Hub holds for it so far. */
  received: z.number().int().nonnegative(),
});
export type AttachmentPutResult = z.infer<typeof AttachmentPutResult>;

export const NodeToHub = {
  "node.hello": request(
    z.object({
      protocolVersion: z.number().int().nonnegative(),
      device: DeviceInfo,
      /**
       * Names of the built-in tools this node supports. Names only: specs come from
       * shared code, never from the node (see tools.ts).
       */
      tools: z.array(ToolName).max(LIMITS.list).default([]),
      /**
       * The node's own `maxSandboxMode` (SB-04, OQ-09): the most a bot may reach on this
       * device. The Hub caps a run with it (SB-03b); absent, the node said nothing, so the
       * Hub caps nothing — the node still enforces its own floor.
       */
      maxSandboxMode: SandboxMode.optional(),
      /**
       * OB-92/OB-95: the Hub→node capabilities beyond the protocol version's baseline that
       * this node serves (`NODE_FEATURE_TERMINAL_SECRET`, `NODE_FEATURE_SHELL_SUDO`), so the Hub never sends one to an older
       * node (whose strict parse would answer MethodNotFound and count an invalid frame
       * against the connection). Unknown names are ignored; untrusted, it only narrows.
       */
      features: z.array(z.string().min(1).max(64)).max(32).optional(),
    }),
    HelloResult,
  ),
  "node.auth": request(
    NodeAuthParams,
    z.object({
      deviceId: DeviceId,
      userId: UserId,
      deviceName: z.string().max(LIMITS.name),
    }),
  ),
  /**
   * Joining by sign-in, step 1 (H-12, N-05; RFC 8628 style). Pre-auth. The node sends its
   * new key, the name it suggests, and `sig` over `deviceRegisterSigningInput` (proof it
   * holds the key, for this connection's `hubNonce` and the Hub key it will trust). The Hub
   * answers with a short user code and the page to approve it on, plus who it is, so the
   * node can show the Hub's name and key fingerprint next to its own (T2.02).
   * Errors: Unauthenticated for a bad signature, RateLimited (T1.03).
   */
  "device.register": request(
    z.object({
      /** The node's new device key. Raw, from `generateSigningKeyPair`. */
      publicKey: Ed25519PublicKey,
      nodeNonce: Nonce,
      /** The name it suggests (the host name, say). The approving user can change it. */
      name: UntrustedLabel,
      sig: Ed25519Signature,
    }),
    z.object({
      userCode: UserCode,
      /** The page to approve the device on; `buildVerificationLink` fills in the code. */
      verificationUri: z.url({ protocol: /^https?$/ }).max(2048),
      expiresAt: Timestamp,
      /** Poll no faster than this; a faster poll gets RateLimited ("slow down"). */
      intervalMs: z.number().int().positive().max(60_000),
      hub: z.object({
        /** Shown to a person in a terminal: untrusted text to the node. */
        name: UntrustedLabel,
        publicKey: Ed25519PublicKey,
        keyId: KeyFingerprint,
      }),
    }),
  ),
  /**
   * Joining by sign-in, step 2: has a user decided? Pre-auth. Without `proof`, it asks about
   * the request registered on this connection. A request outlives that connection (the Hub
   * closes pre-auth connections after a few seconds, PR-04), so a node that reconnects
   * proves it holds the registered key instead: `sig` over `devicePollSigningInput` for the
   * new connection's `hubNonce`. Once approved, the Hub returns the device's certificate,
   * once; the connection is still **not** authenticated: the node continues with
   * `node.auth { method: "device-sig" }`.
   * Errors: NotFound with no such request, Unauthenticated for a bad proof, RateLimited when
   * polled faster than `intervalMs`.
   */
  "device.poll": request(
    z.object({
      proof: z
        .object({
          publicKey: Ed25519PublicKey,
          nodeNonce: Nonce,
          sig: Ed25519Signature,
        })
        .optional(),
    }),
    z.discriminatedUnion("status", [
      z.object({ status: z.literal("pending"), expiresAt: Timestamp }),
      z.object({
        status: z.literal("approved"),
        deviceId: DeviceId,
        userId: UserId,
        deviceName: z.string().max(LIMITS.name),
        certificate: DeviceCertificate,
      }),
      z.object({ status: z.literal("denied") }),
      z.object({ status: z.literal("expired") }),
    ]),
  ),
  /**
   * Joining by signing in on the device itself (RA-02): the install wizard's path. Pre-auth.
   * `device.register`'s proof (under `deviceEnrollSigningInput`, which also binds
   * `loginName`) plus the account's password and, if it has one, a TOTP code. The Hub checks
   * them exactly as it checks a web sign-in (same throttle and lockout) and, when they are
   * right, adds the device to that account at once: typing the password on the device is
   * the proof the user is looking at it, which the check code gives in the browser flow.
   * Nothing is stored but the device; the connection is still **not** authenticated.
   * Errors: Unauthenticated for a bad signature or wrong credentials (one answer for both,
   * with `data: { reason: "invalid" }`), or `data: { reason: "totp_required" }` when the
   * account has TOTP and no code came; RateLimited (T1.03); Conflict if the key is already
   * a device.
   */
  /**
   * RA-02 (Sol's review of #418): before `device.enroll`, the Hub's fresh X25519 key for this
   * connection, signed with its Ed25519 Hub key over `enrollKeySigningInput` (this
   * connection's nonce, the Hub key id, the sealing key). The node checks the Hub key's
   * fingerprint and the signature, then seals its credentials to `sealKey`
   * (`sealCredentials`), so an impostor that copied the fingerprint gets nothing. Pre-auth,
   * once per connection.
   */
  "device.enrollKey": request(
    z.object({}),
    z.object({
      hubPublicKey: Ed25519PublicKey,
      sealKey: X25519PublicKey,
      sig: Ed25519Signature,
    }),
  ),
  "device.enroll": request(
    z.object({
      publicKey: Ed25519PublicKey,
      nodeNonce: Nonce,
      name: UntrustedLabel,
      loginName: z.string().min(1).max(64),
      /** The password and optional TOTP code, sealed to this connection's `device.enrollKey`. */
      sealed: SealedCredentials,
      sig: Ed25519Signature,
    }),
    z.object({
      deviceId: DeviceId,
      userId: UserId,
      deviceName: z.string().max(LIMITS.name),
      certificate: DeviceCertificate,
      hub: z.object({
        /** Shown to a person: untrusted text to the node. */
        name: UntrustedLabel,
        publicKey: Ed25519PublicKey,
        keyId: KeyFingerprint,
      }),
    }),
  ),
  /** Streamed output while a call runs. Best effort: the final `tool.result` is authoritative. */
  "tool.progress": notification(ToolProgressParams),
  /**
   * One chunk of an image the node wants the Hub to keep (U-23), for the call named. A
   * request, so the node knows the chunk landed before it quotes the id in `tool.result`.
   * Errors: InvalidParams for a chunk out of order, a size or media type off the limits, or
   * a first chunk that does not say what the image is.
   */
  "attachment.put": request(AttachmentPutParams, AttachmentPutResult),
  /**
   * The outcome of a call. A request, not a notification, so the node knows the Hub has it:
   * the node keeps unacknowledged results and resends them after reconnecting. The Hub
   * ignores duplicates by `callId` and acks them anyway.
   */
  "tool.result": request(ToolResultParams, z.object({ ok: z.literal(true) })),
  /**
   * The MCP servers running on this node and their tools (H-45). After auth only; sent again
   * replaces the last list. Untrusted: the Hub keeps what passes its checks and says how many.
   */
  "mcp.tools": request(
    McpToolsParams,
    z.object({ accepted: z.number().int() }),
  ),
  /**
   * RD-01: the `browser` tool's `ask_person` needs its owner. A request, so the node waits
   * until the Hub has a help session before it offers the page; the Hub answers only for a
   * call it registered as an `ask_person` on this device, and only when the bot is the run
   * user's own. Errors: NotFound for a call it didn't register, Forbidden for a shared
   * bot's run (only the bot's owner may be asked), Conflict when one is already open.
   */
  "takeover.open": request(
    z.object({
      callId: ToolCallId,
      /** The bot's one line, shown on the card. Model text: never interpreted. */
      reason: untrustedText(MAX_BROWSER_HELP_REASON),
      /** The page's host, for the card. Untrusted: shown as text. */
      host: UntrustedLabel,
    }),
    z.object({ helpId: BrowserHelpId, expiresAt: Timestamp }),
  ),
  /**
   * RD-01: one screencast frame. A best-effort notification: it is only useful right now,
   * so it is never queued, and a viewer that missed one gets the next. The Hub forwards it
   * only to the subscribed owner and only while the session is being watched.
   */
  "takeover.frame": notification(TakeoverFrame.extend({ callId: ToolCallId })),
  /**
   * Ephemeral live screen preview frame sent only while a Hub viewer is watching an
   * authorized screen session or active screen tool call. Never persisted.
   */
  "screen.preview.frame": notification(ScreenPreviewNodeFrame),
  /**
   * RD-01: the node's page wait ended (Done, Cancel, expiry or the run stopping). A request
   * so the node knows the Hub resolved the card before it reports the tool result.
   */
  "takeover.closed": request(
    z.object({
      callId: ToolCallId,
      helpId: BrowserHelpId,
      outcome: TakeoverOutcome,
    }),
    z.object({ ok: z.literal(true) }),
  ),
  /**
   * RD-05: the `desktop` tool's `ask_person` needs its owner. A request, so the node waits
   * until the Hub has a hand-off before the run pauses on it; the Hub answers only for a
   * call it registered as an `ask_person` on this device, only when the run's user owns
   * the bot *and* the device (the desktop routes' rule), and not for a routine. Errors as
   * `takeover.open`'s: NotFound for a call it didn't register, Forbidden for another
   * user's, Conflict when one is already open; a retry gets the same help back.
   */
  "desktophelp.open": request(
    z.object({
      callId: ToolCallId,
      /** The box the card opens, as the node picked it. */
      boxId: DesktopBoxId,
      /** The bot's one line, shown on the card. Model text: never interpreted. */
      reason: untrustedText(MAX_BROWSER_HELP_REASON),
    }),
    z.object({ helpId: DesktopHelpId, expiresAt: Timestamp }),
  ),
  /**
   * RD-05: the node's wait ended (Done, Cancel, expiry or the run stopping). A request so
   * the node knows the Hub resolved the card before it reports the tool result.
   * Idempotent, like `takeover.closed`.
   */
  "desktophelp.closed": request(
    z.object({
      callId: ToolCallId,
      helpId: DesktopHelpId,
      outcome: TakeoverOutcome,
    }),
    z.object({ ok: z.literal(true) }),
  ),
  /**
   * RD-02: the desktop boxes this node holds, after every (re)connect and after every
   * change. Sent again replaces the last list, and the Hub checks it against its own record
   * of what it asked for. A view is the node's own words: no port, path or volume name.
   */
  "desktop.boxes": request(
    z.object({
      boxes: z.array(DesktopBoxView).max(DESKTOP_MAX_BOXES),
      /** The runtime the node found, or null when it has neither podman nor Docker. */
      runtime: DesktopRuntime.nullable(),
    }),
    z.object({ accepted: z.number().int() }),
  ),
  /**
   * RD-02: one chunk of a desktop tunnel's data, node → Hub: an HTTP response body, or one
   * WebSocket frame from the box. `seq` starts at 0 per tunnel and rises by one, so the Hub
   * can refuse a duplicate or a gap. `last` marks the final HTTP body chunk.
   */
  "desktop.tunnel.data": request(
    z.object({
      tunnelId: DesktopTunnelId,
      seq: z.number().int().nonnegative(),
      data: DesktopChunk,
      /** True for a binary WebSocket frame (the Selkies video path). */
      binary: z.boolean().default(false),
      last: z.boolean().default(false),
      /**
       * RD-02 (Sol's review of #509): true when this chunk continues one WebSocket message
       * that was split to fit a frame; the message ends at the next chunk without it. The
       * Hub joins the pieces and sends the browser one message, byte for byte.
       */
      more: z.boolean().optional(),
    }),
    z.object({ ok: z.literal(true) }),
  ),
  /**
   * RD-02: the tunnel ended on the node's side (the box closed a viewer, an HTTP exchange
   * finished, or the node refused it). Idempotent: an id the Hub already forgot is fine.
   */
  "desktop.tunnel.end": request(
    z.object({
      tunnelId: DesktopTunnelId,
      reason: DesktopTunnelEndReason,
    }),
    z.object({ ok: z.literal(true) }),
  ),
  /**
   * NU-01: where a `node.update` the Hub sent is. Only the device's live connection may
   * report, and only for the update the Hub has running for it; `message` is the node's own
   * words for the Hub's log, never shown to a person.
   */
  "node.update.progress": request(
    NodeUpdateProgressParams,
    z.object({ ok: z.literal(true) }),
  ),
  ping: Ping,
} as const;

export const HubToNode = {
  "fs.listDirs": request(
    ListDirsParams.extend(FolderProof.shape),
    ListDirsResult,
  ),
  "fs.mkdir": request(MkdirParams.extend(FolderProof.shape), MkdirResult),
  /**
   * Signed Hub→Node scratch file listing for `send_file` on a Sandbox Runtime Host.
   * Strictly confined node-side to the bot's own `(userId, botId)` scratch folder.
   */
  "sandbox.stat": request(SandboxStatParams, SandboxStatResult),
  /**
   * Signed Hub→Node chunked scratch file read for `send_file` on a Sandbox Runtime Host.
   * Strictly confined node-side to the bot's own `(userId, botId)` scratch folder.
   */
  "sandbox.readChunk": request(SandboxReadChunkParams, SandboxReadChunkResult),
  /**
   * Signed Hub→Node chunked scratch file write for `sandbox_copy` on a Sandbox Runtime Host.
   * Strictly confined node-side to the bot's own `(userId, botId)` scratch folder.
   */
  "sandbox.writeChunk": request(
    SandboxWriteChunkParams,
    SandboxWriteChunkResult,
  ),
  /**
   * Signed Hub→Node binary-safe chunked file read from an allowed device for `sandbox_copy`.
   * Enforces protected paths, optional sandbox confinement, and O_NOFOLLOW descriptor checks.
   */
  "file.readChunk": request(FileReadChunkParams, FileReadChunkResult),
  /**
   * Signed Hub→Node binary-safe chunked file write to an allowed device for `sandbox_copy`.
   * Enforces protected paths, optional sandbox confinement, and O_NOFOLLOW descriptor checks.
   */
  "file.writeChunk": request(FileWriteChunkParams, FileWriteChunkResult),
  /**
   * NU-01: replace this node's binary with the Hub's build named `targetName`, whose digest is
   * `sha256`. Signed by the Hub key the node pinned, over `nodeUpdateSigningInput` with this
   * connection's session id; sent only to a node whose hello named `NODE_FEATURE_SELF_UPDATE`.
   * The node answers once every check passed, then reports with `node.update.progress`.
   * Errors: Forbidden (a check failed, or the node can't replace itself), Conflict (an update
   * is already running), PermissionDenied (its install folder isn't writable).
   */
  "node.update": request(
    NodeUpdateParams,
    z.object({ accepted: z.literal(true) }),
  ),
  /**
   * Starts a call. The response only means "accepted"; output arrives as `tool.progress`
   * and the outcome as `tool.result`. Errors: UnknownTool, WrongDevice, Conflict (callId
   * already running).
   */
  "tool.call": request(ToolCallParams, z.object({ accepted: z.literal(true) })),
  /**
   * Stop a call. Idempotent: `running` is false if the node had no such call running. A
   * cancelled call still ends with a `tool.result` of status `cancelled`.
   */
  "tool.cancel": request(
    z.object({
      callId: ToolCallId,
      reason: z
        .enum(["user", "run_cancelled", "timeout", "shutdown"])
        .optional(),
    }),
    z.object({ running: z.boolean() }),
  ),
  /**
   * RD-01: a person opened the live view. The node starts CDP `Page.startScreencast` at
   * this size and acks every frame it sends. `helpId` must be the one the call opened, so a
   * stale watch can never drive a different session.
   */
  "takeover.watch": request(
    z.object({
      callId: ToolCallId,
      helpId: BrowserHelpId,
      viewport: TakeoverViewport,
    }),
    z.object({ ok: z.literal(true) }),
  ),
  /** RD-01: the viewer left. The node stops the screencast; the help stays open. */
  "takeover.unwatch": request(
    z.object({ callId: ToolCallId, helpId: BrowserHelpId }),
    z.object({ ok: z.literal(true) }),
  ),
  /** Start demand-driven live screen preview streaming (requires `screen.preview` feature). */
  "screen.preview.start": request(
    ScreenPreviewStartParams,
    ScreenPreviewStartResult,
  ),
  /** Stop live screen preview streaming immediately. */
  "screen.preview.stop": request(
    ScreenPreviewStopParams,
    ScreenPreviewStopResult,
  ),
  /**
   * RD-01: one input event from the person. The node validates it again (normalised points,
   * a key from the allowlist, capped text) before it reaches CDP, so a hostile Hub cannot
   * aim the pointer or press an arbitrary key.
   */
  "takeover.input": request(
    z.object({
      callId: ToolCallId,
      helpId: BrowserHelpId,
      event: TakeoverInput,
    }),
    z.object({ ok: z.literal(true) }),
  ),
  /**
   * RD-01: the person is done (`done`), could not help (`cancel`), or the Hub's window ran
   * out (`expired`). The node stops the screencast, and for `done` returns the page as the
   * tool's result (a fresh screenshot and its rendered text; never what was typed).
   */
  "takeover.finish": request(
    z.object({
      callId: ToolCallId,
      helpId: BrowserHelpId,
      outcome: TakeoverOutcome,
    }),
    z.object({ ok: z.literal(true) }),
  ),
  /**
   * RD-05: the person is done with the desktop (`done`), could not help (`cancel`), or the
   * Hub's window ran out (`expired`). The node's `ask_person` wait ends and the tool
   * returns its fixed sentence; nothing the person did in the box is ever part of it.
   */
  "desktophelp.finish": request(
    z.object({
      callId: ToolCallId,
      helpId: DesktopHelpId,
      outcome: TakeoverOutcome,
    }),
    z.object({ ok: z.literal(true) }),
  ),
  /**
   * OB-92: the secure card's password for a terminal session (RA-19). Never a tool: the
   * model can't call it, and the Hub sends it only for a card the user answered.
   *
   * - `probe` reads, writes nothing: the sudo process the session's foreground is waiting
   *   in, checked as `enter` checks it, so the card can name its real command line.
   * - `enter` checks again, in the same turn as the write, that the foreground is still
   *   that sudo (same pid, start time and command line), waiting with echo off and with no
   *   other reader of the terminal, then writes `secret` and Enter. Any failed check writes
   *   nothing and answers `ok: false`.
   *
   * `bot` is the session's bot, as for `tool.call` (N-10): another bot's session reads as
   * missing. A node without this method answers MethodNotFound: nothing was typed.
   */
  "terminal.secret": request(
    z.discriminatedUnion("op", [
      z.object({
        op: z.literal("probe"),
        session: TerminalSessionId,
        bot: BotId.optional(),
      }),
      z.object({
        op: z.literal("enter"),
        session: TerminalSessionId,
        bot: BotId.optional(),
        expect: SudoProcess,
        secret: z.string().min(1).max(MAX_TERMINAL_SECRET_CHARS),
      }),
    ]),
    z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), sudo: SudoProcess }),
      z.object({
        ok: z.literal(false),
        code: z.enum([
          "no_session",
          "not_at_sudo_prompt",
          "unsupported",
          "delivery_unknown",
        ]),
        message: z.string().max(500),
      }),
    ]),
  ),
  /**
   * RD-02: this device's desktop side: the runtime it found (podman, Docker, or neither),
   * and the boxes it holds. Owner-only at the Hub; the node only ever answers for itself.
   */
  "desktop.list": request(
    z.object({}),
    z.object({
      runtime: DesktopRuntime.nullable(),
      boxes: z.array(DesktopBoxView).max(DESKTOP_MAX_BOXES),
    }),
  ),
  /**
   * RD-02: starts a box (a new one when `boxId` is absent) or returns the one named. The
   * node pulls the pinned image first, reporting `pulling` and a percentage through
   * `desktop.boxes`. One box per device unless a person asked for another.
   *
   * Errors: NotFound for an id this device doesn't hold, Conflict while another start is
   * in flight, Forbidden for a device with no container runtime.
   */
  "desktop.start": request(
    z.object({
      boxId: DesktopBoxId.optional(),
      /**
       * RD-03: the origin a browser reaches this Hub at. The node puts it in the box's
       * Selkies origin allowlist; without it, the node uses its own Hub URL's origin (the
       * loopback address), which a browser behind a proxy never matches.
       */
      publicOrigin: DesktopOrigin.optional(),
    }),
    z.object({ box: DesktopBoxView }),
  ),
  /** RD-02: stops a box; its named volume and everything logged in inside it stay. */
  "desktop.stop": request(
    z.object({ boxId: DesktopBoxId }),
    z.object({ box: DesktopBoxView }),
  ),
  /** RD-02: removes a box's container and its named volume. An unknown id is `deleted: false`. */
  "desktop.delete": request(
    z.object({ boxId: DesktopBoxId }),
    z.object({ deleted: z.boolean() }),
  ),
  /**
   * RD-02: opens one tunnel from the Hub to this box's loopback port. The node resolves the
   * port from its own record of `boxId`; nothing in the params can name a host or a port.
   * For an HTTP exchange the result carries the response head and its first body chunk (the
   * body streams on as `desktop.tunnel.data`); for a WebSocket viewer it carries `kind:"ws"`
   * once the upstream socket is open.
   *
   * Errors: NotFound for a box this device doesn't hold or that isn't running, Conflict
   * when the box's live-tunnel cap is reached.
   */
  "desktop.tunnel.open": request(
    z.object({
      tunnelId: DesktopTunnelId,
      boxId: DesktopBoxId,
      kind: DesktopTunnelKind,
      path: DesktopTunnelPath,
      method: z
        .enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
        .optional(),
      headers: z.array(DesktopHeader).max(32).optional(),
      /** Base64 request body, at most `DESKTOP_REQUEST_BODY_MAX` raw bytes. */
      body: z
        .string()
        .regex(/^[A-Za-z0-9+/]*={0,2}$/, "expected base64")
        .max(Math.ceil(DESKTOP_REQUEST_BODY_MAX / 3) * 4)
        .optional(),
    }),
    z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("http"),
        status: z.number().int().min(100).max(599),
        headers: z.array(DesktopHeader).max(64),
        /** The first body chunk (possibly empty); the rest arrive as `desktop.tunnel.data`. */
        data: DesktopChunk.default(""),
        last: z.boolean().default(false),
      }),
      z.object({ kind: z.literal("ws") }),
    ]),
  ),
  /** RD-02: one browser frame (or HTTP request body) for a live tunnel. */
  "desktop.tunnel.send": request(
    z.object({
      tunnelId: DesktopTunnelId,
      data: DesktopChunk,
      binary: z.boolean().default(false),
    }),
    z.object({ ok: z.literal(true) }),
  ),
  /** RD-02: the Hub's side is gone (tab closed, request cancelled, cookie expired). */
  "desktop.tunnel.end": request(
    z.object({
      tunnelId: DesktopTunnelId,
      reason: DesktopTunnelEndReason,
    }),
    z.object({ ok: z.literal(true) }),
  ),
  ping: Ping,
} as const;

// ── Hub ↔ Client ────────────────────────────────────────────────────────────────

/** A client-chosen idempotency key, so a resend after a reconnect doesn't post twice. */
export const ClientMessageId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

/**
 * OB-63: how many of a conversation's messages may wait for its running bot. The list is in
 * memory; a message past this is refused `RateLimited` rather than stored, so a client that
 * keeps typing during a long run can't build an unbounded backlog.
 */
export const MAX_WAITING_MESSAGES = 5;

export const ChatSendParams = z
  .object({
    clientMessageId: ClientMessageId,
    replyToMessageId: MessageId.optional(),
    /**
     * Absent goes to the bot's main chat (OB-61), which then needs `botId`: it is created
     * on first use. A group (`botIds`) starts a new topical chat instead.
     */
    conversationId: ConversationId.optional(),
    botId: BotId.optional(),
    /**
     * H-51: extra bots to include in a **new** conversation, so a group starts in one
     * call. `botId` stays the lead; each extra must be a bot the caller can see, and the
     * total is capped at `MAX_GROUP_BOTS`. Refused (`InvalidParams`) when `conversationId`
     * is given (use `conversation.setBots` to change an existing conversation).
     */
    botIds: z
      .array(BotId)
      .max(MAX_GROUP_BOTS - 1)
      .optional(),
    /**
     * OB-47: upload ids from `POST /api/uploads`, in the order the user attached them. The
     * message may then have no text at all ("send with just an image"). Every id must be
     * the caller's own unclaimed upload; anything else fails the whole send with the same
     * NotFound (an id is never an oracle), and nothing is claimed.
     */
    attachments: z.array(AttachmentId).max(MAX_ATTACHMENTS).optional(),
    text: z.string().trim().max(LIMITS.messageText),
    // No deviceId: the device the user chats from comes from the authenticated
    // connection (a device-bound client session, H-12), never from params.
  })
  .refine((p) => p.conversationId !== undefined || p.botId !== undefined, {
    message: "a new conversation needs botId",
    path: ["botId"],
  })
  .refine((p) => p.text !== "" || (p.attachments?.length ?? 0) > 0, {
    message: "text or at least one attachment is required",
    path: ["text"],
  });
export type ChatSendParams = z.infer<typeof ChatSendParams>;

// ── Provider management (H-16) ──────────────────────────────────────────────────

/**
 * A provider as a client sees it. Never the key and never its vault ref; not the owner's
 * user id either, only whether the caller owns it (only the owner may change, share or
 * remove it). Only the caller's own providers are listed (D-06).
 */
/**
 * DF-21: the effort levels of a provider's models that take one, keyed by model id: from the
 * provider's live model list where it publishes them, else the Hub's vendored table. A model
 * that is not a key has no effort knob.
 */
export const ProviderReasoning = z
  .record(z.string().max(LIMITS.name), ModelReasoning)
  .refine((r) => Object.keys(r).length <= 1024, "at most 1024 models");

/**
 * Per-model token pricing (USD per 1M tokens) keyed by model id, populated from the
 * provider's live catalog (or operator price table) when genuinely known.
 */
export const ProviderPricing = z
  .record(z.string().max(LIMITS.name), ModelPricing)
  .refine((r) => Object.keys(r).length <= 1024, "at most 1024 models");
export type ProviderPricing = z.infer<typeof ProviderPricing>;

export const ProviderView = Provider.omit({
  secretRef: true,
  userId: true,
}).extend({
  mine: z.boolean(),
  /** A key is stored for it. The key itself never leaves the Hub. */
  hasKey: z.boolean(),
  reasoning: ProviderReasoning.optional(),
  pricing: ProviderPricing.optional(),
  /** Whether background tasks on this brain may spawn a swarm of workers. */
  allowSwarm: z.boolean().optional(),
});
export type ProviderView = z.infer<typeof ProviderView>;

/**
 * A named model as a client sees it (DA-02). It never carries a secret: the key lives
 * behind the provider it points at. `mine` is whether the caller owns it (only the owner
 * may change, share or remove it).
 */
export const ModelPresetView = ModelPreset.omit({ userId: true }).extend({
  mine: z.boolean(),
});
export type ModelPresetView = z.infer<typeof ModelPresetView>;

/** What a client may set on a named model; the Hub fills in id, owner and timestamp. */
export const ModelPresetFields = z.object({
  name: Name,
  providerId: ProviderId,
  model: z.string().min(1).max(LIMITS.name),
  temperature: z.number().min(0).max(2).optional(),
  thinkingBudget: z.number().int().positive().max(100_000).optional(),
  /** Share it with every user of this Hub. Owner only, as for a provider. */
  shared: z.boolean().default(false),
  /** Explicit confirmation that the owner accepts provider ToS account-ban risk for a shared named model. */
  acknowledgeTosBanRisk: z.boolean().optional(),
});
export type ModelPresetFields = z.infer<typeof ModelPresetFields>;

/** A provider key as the user pastes it. Inbound only: no result ever carries one (PR-34). */
const ApiKey = z.string().trim().min(1).max(4096);

export const ProviderAddParams = z.object({
  name: Name,
  /** The OpenAI-compatible family (H-04), or Anthropic's native Messages API (H-24). */
  kind: z.enum(["openai-compatible", "anthropic"]),
  /**
   * Required for `openai-compatible`. Optional for `anthropic`, where it defaults to
   * `https://api.anthropic.com/v1` (set it for a proxy in front of the API).
   */
  baseUrl: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional(),
  apiKey: ApiKey.optional(),
  /**
   * Instead of `apiKey`, where the key lives outside the Hub (H-19): `env:NAME` (the
   * operator's secrets file, or a `BOKY_SECRET_*` variable, e.g. from `bws run`) or
   * `bao:path#field` (OpenBao KV v2). Owner only. Never the key itself.
   */
  apiKeyRef: z
    .string()
    .regex(
      /^(env:[A-Za-z_][A-Za-z0-9_]{0,127}|bao:[A-Za-z0-9_.\-/]{1,256}#[A-Za-z0-9_.-]{1,128})$/,
    )
    .optional(),
  /**
   * The user confirms the base URL may be on their own network (a local Ollama). Without
   * it, a private or loopback address is refused (INV-19, decisions.md 2026-10-08).
   */
  allowPrivateHost: z.boolean().default(false),
  /**
   * Optional Vercel AI Gateway Token Pass subscription mode (`true` to enable immediately,
   * `false` to stay on pay-as-you-go API mode, omitted to auto-detect on `provider.test`).
   */
  tokenPass: z.boolean().optional(),
});

/** A pending subscription sign-in's id: unguessable, and only its starter may poll it. */
export const SignInId = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

/** What the user must do to finish a subscription sign-in (RFC 8628 device grant). */
export const SignInStarted = z.object({
  signInId: SignInId,
  /** Typed by the user on the provider's own page. */
  userCode: z.string().regex(/^[A-Za-z0-9-]{4,32}$/),
  /** The provider's page (https, on a host the Hub's preset names). */
  verificationUri: z.url({ protocol: /^https$/ }).max(2048),
  /** The same page with the code filled in, when the provider offers one. */
  verificationUriComplete: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .optional(),
  expiresAt: Timestamp,
  /** Poll no more often than this. */
  intervalMs: z.number().int().positive(),
});

export const SignInPollResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  /** The user said no on the provider's page. */
  z.object({ status: z.literal("denied") }),
  z.object({ status: z.literal("expired") }),
  z.object({ status: z.literal("failed"), error: ErrorInfo }),
  /** Signed in: the new provider, owned by the caller and private to them. */
  z.object({ status: z.literal("ok"), provider: ProviderView }),
]);

/**
 * What a client may set on a bot (H-20). The Hub fills in the id, owner and timestamps, and
 * checks each name against what exists and what the caller may reach.
 */
export const BotFields = z.object({
  name: Name,
  /**
   * A preset avatar key: `preset:` and a slug of lowercase letters, digits and hyphens, at
   * most 32 characters (`preset:boss`). The pixel builder emits `preset:px1-<base36>`
   * (e.g. `preset:px1-1u7k87w75`), also accepted by the slug regex. The UI offers the default
   * bots' presets, `preset:default`, and the pixel-builder presets `preset:px1-<code>`;
   * unlisted presets remain valid so editing a bot never silently swaps its avatar. V1 has no
   * uploads, and never a remote URL.
   */
  avatar: Avatar.optional(),
  instructions: z.string().max(LIMITS.instructions).optional(),
  /**
   * OB-41: the bot's voice and tone, appended after its instructions. It changes how the
   * bot speaks, never what it may do; the harness's own system prompt is never replaced.
   */
  personality: z.string().max(LIMITS.personality).optional(),
  model: ModelRef.optional(),
  /** A named model (DA-02) to run on instead of `model`; resolved for the bot owner. */
  modelPresetId: ModelPresetId.optional(),
  /** null on update restores the Hub default. */
  reasoningEffort: ReasoningEffort.nullable().optional(),
  /**
   * DF-57: the bot's brain, model and reasoning, chosen together on Edit bot. It replaces
   * `model`, `modelPresetId` and `reasoningEffort` when sent; null puts the bot on the Hub
   * default brain.
   */
  brain: BotBrain.nullable().optional(),
  /**
   * OB-41: the brain a run moves to when the main brain is unavailable (failover itself is
   * OB-43). Validated like `brain`; null on update clears it, and a value equal to the main
   * brain is refused as pointless.
   */
  backupBrain: BotBrain.nullable().optional(),
  /** Whether subtasks for this bot may pick bigger/unknown models on its brain without asking approval. Defaults off. */
  allowSubtaskModels: z.boolean().optional(),
  /** Whether subtasks for this bot may route to other accessible brains without asking approval. Defaults off. */
  allowOtherBrains: z.boolean().optional(),
  capabilities: CapabilitySelections.optional(),
  tools: z.array(ToolName).max(LIMITS.list).optional(),
  skills: z.array(SkillName).max(LIMITS.list).optional(),
  allowedDevices: z
    .union([z.literal("all"), z.array(DeviceId).max(LIMITS.list)])
    .optional(),
  repos: z.array(BotRepoAccess).max(LIMITS.list).optional(),
  visibility: z.enum(["personal", "shared"]).optional(),
  /** Replace the chosen Hub users; empty revokes every grant (D-06). */
  sharedWith: z.array(UserId).max(LIMITS.list).optional(),
  /**
   * Which of the owner's own devices recipients inherit through the shared bot, inside its
   * sandbox. `null` (or never set) inherits every owner-owned device in `allowedDevices`;
   * `[]` inherits none; otherwise a subset of `allowedDevices` the owner owns.
   */
  sharedDevices: z.array(DeviceId).max(LIMITS.list).nullable().optional(),
  /**
   * A shared bot's owner may read the conversations other users hold with it, from the
   * moment this turns on (decisions.md 2026-10-09). Off by default; turning it off, or
   * unsharing the bot, ends it, and turning it on again starts a new window.
   */
  ownerCanRead: z.boolean().optional(),
  /**
   * A shared bot keeps one memory for everyone who uses it: what each user tells it, the
   * others can ask about (decisions.md 2026-10-10). Off by default; only on a shared bot;
   * unsharing turns it off and keeps the memory with the bot.
   */
  sharedMemory: z.boolean().optional(),
  /**
   * The tool-safety preset this bot runs under (DA-08): a named set of device-policy modes.
   * It only tightens what a device's owner set by hand, never loosens it (`tighten`, H-13).
   * `null` on an update clears it, leaving the device's own policy alone.
   */
  safetyPreset: SafetyPreset.nullable().optional(),
  /**
   * Where the bot's tools run (SB-02, INV-26). A widening (`sandboxed` < `scoped` <
   * `host`, a new folder, `ro` to `rw`) needs a recent sign-in and clears the "always"
   * approvals given on the bot's runs; `host` is refused on a shared bot, and a folder
   * that is a system or home root or holds credentials is refused (`sandboxPathRefusal`).
   */
  sandbox: BotSandbox.optional(),
  /**
   * Deprecated (OB-96, 2026-11-27): model trust is gone, so this tick is accepted for older
   * clients and ignored.
   */
  acceptUntrustedModel: z.boolean().optional(),
  /** Explicit confirmation that the owner accepts provider ToS account-ban risk for multi-user sharing. */
  acknowledgeTosBanRisk: z.boolean().optional(),
  /** Per-bot proactive follow-up & autonomous check-in policy; null clears to off. */
  proactive: BotProactive.nullable().optional(),
});

export const ProviderTestResult = z.object({
  modelFilter: ModelFilter.optional(),
  /** The key works: the model list came back. */
  ok: z.boolean(),
  models: z.array(z.string().max(LIMITS.name)).max(1024),
  /** DF-21: the listed models' effort levels, as `ProviderView.reasoning`. */
  reasoning: ProviderReasoning.optional(),
  /** Per-model token pricing (USD per 1M tokens), as `ProviderView.pricing`. */
  pricing: ProviderPricing.optional(),
  /** Effective Vercel Token Pass subscription state after testing (including auto-detection). */
  tokenPass: z.boolean().optional(),
  error: ErrorInfo.optional(),
  /** Only when a chat test was asked for. */
  chat: z
    .object({
      ok: z.boolean(),
      latencyMs: z.number().int().nonnegative(),
      error: ErrorInfo.optional(),
    })
    .optional(),
});

/**
 * Where a registry entry installs from, as the owner sees it before installing (H-52).
 * `bundled` ships with the Hub and is already on disk; `git` is cloned on install and
 * pinned by URL and commit in the skills lock (SEC-24). A git URL never carries
 * credentials, a query or a fragment.
 */
export const RegistryEntrySource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bundled") }),
  z.object({
    kind: z.literal("git"),
    url: z.url({ protocol: /^https?$/ }).max(2048),
  }),
]);
export type RegistryEntrySource = z.infer<typeof RegistryEntrySource>;

/** A skill or plugin the registry offers, with whether this Hub already has it (H-52). */
export const RegistryEntryView = z.object({
  name: SkillName,
  /** From the index, so it is project text, not model output — still rendered as text. */
  description: z.string().max(1024),
  /**
   * `plugin` entries are listed for what is coming (new plugin kinds land later):
   * nothing installs one yet, and the page says so.
   */
  kind: z.enum(["skill", "plugin"]),
  /** Informational only; the pin that matters is `hash`. */
  version: z.string().max(32).optional(),
  source: RegistryEntrySource,
  /** `sha256:` of the exact tree that must land. Absent for bundled entries. */
  hash: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .optional(),
  installed: z.boolean(),
  /** Installed, but the tree on disk no longer matches the index pin. */
  updateAvailable: z.boolean(),
});
export type RegistryEntryView = z.infer<typeof RegistryEntryView>;

// ── Push notifications (H-31) ───────────────────────────────────────────────────

/**
 * The keys a browser or UnifiedPush distributor hands over with its endpoint (RFC 8291).
 * They encrypt a wake-up to that one subscription (content-free by default, a preview when
 * it opted in — AA-03). Not Hub credentials: the
 * client gives them to the Hub, and only the public point (`p256dh`, 65 bytes) and the
 * 16-byte `auth` secret, both base64url, are accepted.
 */
export const PushSubscriptionKeys = z.object({
  p256dh: z.string().regex(/^B[A-Za-z0-9_-]{86}$/),
  auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
});
export type PushSubscriptionKeys = z.infer<typeof PushSubscriptionKeys>;

/**
 * Where to wake one session, and how much the wake-up may say (AA-03). `content` is
 * `"none"` (the default: today's content-free `{"v":0,"t":"wake"}`), `"summary"`
 * (privacy-safe structured metadata: event type, bot name, chat/task title, and safe
 * tool/device names — never raw message/error/arg bodies), or `"preview"` (the v1 JSON
 * in `docs/design/android-app.md`: the bot's name and a cleaned 160-character preview). A
 * push service still sees only an RFC 8291 ciphertext either way.
 */
export const PushSubscribeParams = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(1024),
  keys: PushSubscriptionKeys,
  content: z.enum(["none", "summary", "preview"]).optional(),
});
export type PushSubscribeParams = z.infer<typeof PushSubscribeParams>;

/**
 * A saved bot, and anything the owner should know about it. Absent when there is nothing
 * to say (OB-96 retired SB-06's untrusted-model warning, the field's first use).
 */
const SavedBot = z.object({
  bot: Bot,
  warnings: z.array(z.string().max(LIMITS.name)).max(8).optional(),
});

export const ClientToHub = {
  "runtime.list": request(
    // DF-38: usage is cached for 5 minutes; `refreshUsage` asks the runtimes again now.
    z.object({ refreshUsage: z.boolean().optional() }),
    z.object({
      runtimes: z.array(RuntimeView).max(ManagedRuntimeId.options.length),
    }),
  ),
  /**
   * OB-28: usage left on each subscription the owner has turned on, for the sidebar bars.
   * Owner only. Cached for 5 minutes; `refresh` asks again now (at most every 30 s).
   */
  "usage.subscriptions": request(
    z.object({ refresh: z.boolean().optional() }).strict(),
    z.object({
      subscriptions: z
        .array(SubscriptionUsage)
        .max(SubscriptionId.options.length),
    }),
  ),
  /**
   * Rolling 24h / 7d / 30d / 365d cost, token, and weighted cache-hit totals for the
   * signed-in user's own and shared API brains. Brain owners see combined totals across
   * everyone using brains they pay for; recipients see strictly their own runs.
   */
  "usage.apiBrains": request(
    z.object({ refresh: z.boolean().optional() }).strict(),
    z.object({
      apiBrains: z.array(ApiBrainUsage).max(128),
      checkedAt: Timestamp,
    }),
  ),
  "runtime.scan": request(
    z.object({ fresh: z.boolean().optional() }),
    z.object({
      harnesses: z.array(HarnessView).max(8),
      /** The owner's sign-in still running (another tab or device, or before a reload). */
      activeLogin: RuntimeLogin.optional(),
    }),
  ),
  "runtime.check": request(z.object({}), z.object({ ok: z.boolean() })),
  /**
   * DF-57: every brain the caller could give a bot: for the Hub owner each ready harness account
   * from the scan, then the caller's enabled API providers and the brains shared with them, each
   * with its status, models and levels.
   * (OB-89: there is no Hub default brain; every bot carries its own.)
   */
  "brain.list": request(
    z.object({}),
    z.object({ brains: z.array(BrainView).max(64) }),
  ),
  /** OB-88: the Hub-wide Approval brain that judges Auto-mode calls; null means Automatic. */
  "brain.approval.get": request(
    z.object({}),
    z.object({ brain: BotBrain.nullable() }),
  ),
  /**
   * OB-88: set or clear the Approval brain. Owner only, needs a recent sign-in. Accepts a
   * ready Claude Code, Codex or Grok account, or a tested API provider, each with an optional
   * specific chat model (omitting `model` uses Auto/recommended); other harnesses and
   * non-chat/decision/retired models are refused. null resets to Automatic.
   */
  "brain.approval.set": request(
    z.object({ brain: BotBrain.nullable() }),
    z.object({ brain: BotBrain.nullable() }),
  ),
  /** Hub-wide Computer Use brain slot for fast screen grounding and visual checks; null means each bot uses its own brain. */
  "brain.computerUse.get": request(
    z.object({}),
    z.object({ brain: BotBrain.nullable() }),
  ),
  /** Set or clear the Computer Use brain. Owner only, accepts any ready API or harness brain (no gatekeeping). */
  "brain.computerUse.set": request(
    z.object({ brain: BotBrain.nullable() }),
    z.object({ brain: BotBrain.nullable() }),
  ),
  /** Hub-wide default Backup brain used when a bot has no per-bot backupBrain configured; null disables Hub-level fallback. */
  "brain.backup.get": request(
    z.object({}),
    z.object({ brain: BotBrain.nullable() }),
  ),
  /** Set or clear the Hub-wide default Backup brain. Owner only. */
  "brain.backup.set": request(
    z.object({ brain: BotBrain.nullable() }),
    z.object({ brain: BotBrain.nullable() }),
  ),
  /** Toggle whether background tasks on a brain may spawn a swarm of workers. */
  "brain.swarm.set": request(
    z.object({ brain: BrainRef, allowSwarm: z.boolean() }),
    z.object({ brain: BrainRef, allowSwarm: z.boolean() }),
  ),
  /** The grants on the caller's own brains, and the people they can share with. */
  "brain.share.list": request(BrainShareListParams, BrainShareListResult),
  /**
   * Share one of the caller's own brains, or change that share. Never exposes the key.
   * A personal subscription needs `confirmTosRisk`, or it fails with `TosBanRiskErrorData`.
   */
  "brain.share.upsert": request(
    BrainShareUpsertParams,
    z.object({ share: BrainShareView }),
  ),
  /** Stop sharing. Takes effect on the recipient's next model call. */
  "brain.share.remove": request(
    BrainShareRemoveParams,
    z.object({ removed: z.boolean() }),
  ),
  /** Spend per recipient on the caller's brains, and the caller's own budget on shared ones. */
  "brain.spend.summary": request(BrainSpendSummaryParams, BrainSpendSummary),
  "runtime.install": request(
    z.object({ runtimeId: ManagedRuntimeId }),
    z.object({ ok: z.boolean() }),
  ),
  "runtime.cancel": request(
    z.object({ runtimeId: ManagedRuntimeId }),
    z.object({ ok: z.boolean() }),
  ),
  // DF-49: the owner's switch for an experimental runtime brain (off by default). DF-36
  // widened it from Claude Code alone to Codex too.
  "runtime.enable": request(
    z.object({ runtimeId: ManagedRuntimeId, enabled: z.boolean() }),
    z.object({ ok: z.boolean() }),
  ),
  "runtime.account.list": request(
    z.object({ runtimeId: ManagedRuntimeId }),
    z.object({ accounts: z.array(RuntimeAccountView).max(5) }),
  ),
  "runtime.account.add": request(
    z.object({ runtimeId: ManagedRuntimeId }).strict(),
    z.object({ accountId: BrainAccountId }),
  ),
  "runtime.account.rename": request(
    z.object({
      runtimeId: ManagedRuntimeId,
      accountId: BrainAccountId,
      label: z.string().trim().max(128),
    }),
    z.object({ ok: z.boolean() }),
  ),
  "runtime.account.remove": request(
    z.object({
      runtimeId: ManagedRuntimeId,
      accountId: BrainAccountId,
      confirm: z.boolean().optional(),
    }),
    z.object({
      bots: z
        .array(z.object({ id: BotId, name: z.string().max(128) }))
        .max(256),
      removed: z.boolean(),
    }),
  ),
  // DF-48: the CLI's own sign-in, relayed; progress arrives as `runtime.login` events.
  "runtime.login.start": request(
    z.object({
      runtimeId: ManagedRuntimeId,
      accountId: BrainAccountId.optional(),
      /** Stop the owner's sign-in already running (another tab, device or reload) first. */
      replace: z.boolean().optional(),
    }),
    z.object({
      ok: z.boolean(),
      attemptId: RuntimeLogin.shape.attemptId,
    }),
  ),
  /** The code the sign-in page shows, written to the CLI's stdin. Never a password. */
  "runtime.login.submit": request(
    z.object({
      runtimeId: ManagedRuntimeId,
      accountId: BrainAccountId.optional(),
      code: z
        .string()
        .min(1)
        .max(1024)
        .regex(/^[\x21-\x7e]+$/),
    }),
    z.object({ ok: z.boolean() }),
  ),
  "runtime.login.cancel": request(
    z.object({
      runtimeId: ManagedRuntimeId,
      accountId: BrainAccountId.optional(),
    }),
    z.object({ ok: z.boolean() }),
  ),
  /** DF-50: signs the CLI out of the Hub's own config dir (the refused card's button). */
  "runtime.login.signOut": request(
    z.object({
      runtimeId: ManagedRuntimeId,
      accountId: BrainAccountId.optional(),
    }),
    z.object({ ok: z.boolean() }),
  ),
  "folder.roots.get": request(z.object({}), FolderRootsSettings),
  "folder.roots.set": request(
    z.object({ roots: FolderRoots }),
    FolderRootsSettings,
  ),
  "fs.listDirs": request(ListDirsParams, ListDirsResult),
  "fs.mkdir": request(MkdirParams, MkdirResult),
  "client.hello": request(
    z.object({
      protocolVersion: z.number().int().nonnegative(),
      client: z.object({
        name: z.string().min(1).max(64),
        version: z.string().max(64),
      }),
      /**
       * OB-92: what this client can show beyond the protocol version's baseline, so the
       * Hub sends a newer kind of event only to a client that parses it (an older one's
       * strict parse drops an unknown kind and counts it as an invalid frame). Unknown
       * names are ignored. `secret.terminal`: a `terminal` secret request.
       * `secret.sudo`: a `sudo` run-scoped secret request (OB-95).
       */
      features: z.array(z.string().min(1).max(64)).max(32).optional(),
    }),
    HelloResult,
  ),
  "client.auth": request(ClientAuthParams, z.object({ user: User })),
  /**
   * Start (or resume) the event stream. The Hub replies with the current head, then sends
   * every event with `seq > cursor` in order, then live events. The client is caught up
   * once it has applied `headSeq`. Error: CursorExpired if the log no longer reaches back
   * that far (the client must then refetch from 0).
   */
  "client.subscribe": request(
    z.object({
      cursor: z.number().int().nonnegative(),
      /**
       * Optional trace-step filter for lightweight clients (e.g. mobile):
       * - `"all"` (default): replay and stream all events including `trace.step`.
       * - `"live"`: skip historical `trace.step` events during replay, while still
       *   streaming live `trace.step` events for active runs.
       * - `"none"`: skip `trace.step` events in both replay and live delivery.
       */
      includeTraces: z.enum(["all", "live", "none"]).optional(),
    }),
    z.object({
      headSeq: z.number().int().nonnegative(),
      deviceIds: z.array(DeviceId).max(LIMITS.list).optional(),
    }),
  ),
  "chat.send": request(
    ChatSendParams,
    z.object({
      conversationId: ConversationId,
      messageId: MessageId,
      runId: RunId,
      /**
       * OB-63: `steer` when a run was already going in the conversation: the message is
       * stored and waits for it (and `runId` is that run). Absent means a new run started.
       */
      delivery: z.enum(["run", "steer"]).optional(),
    }),
  ),
  /** `cancelled` is false if the run had already finished. */
  "run.cancel": request(
    z.object({ runId: RunId }),
    z.object({ cancelled: z.boolean() }),
  ),
  /**
   * On-demand trace step loader for clients that skip historical `trace.step` events during
   * bootstrap/sync. Scoped to the caller's own runs (`NotFound` for unknown or other users).
   */
  "run.traceSteps": request(
    z.object({ runId: RunId }),
    z.object({ steps: z.array(TraceStep) }),
  ),
  /**
   * Paginated message history for one conversation (oldest first). When `before` is omitted,
   * returns the most recent `limit` messages; when provided, returns up to `limit` messages
   * strictly before that message. `NotFound` for a conversation that isn't the caller's.
   */
  "conversation.messages": request(
    z.object({
      conversationId: ConversationId,
      before: MessageId.optional(),
      limit: z.number().int().positive().max(200).optional(),
    }),
    z.object({
      messages: z.array(Message).max(200),
      hasMore: z.boolean(),
    }),
  ),
  /**
   * H-51: replaces a conversation's participants with `botIds` (the lead always stays,
   * first). `botIds` may be empty: the lead is implicit, so `[]` means "lead only". Every
   * bot must be one the caller can see; at most `MAX_GROUP_BOTS` in total. Owner or member,
   * whoever the conversation belongs to; returns the updated conversation, so the client
   * can apply it. NotFound for a conversation that isn't the caller's.
   */
  "conversation.setBots": request(
    z.object({
      conversationId: ConversationId,
      botIds: z.array(BotId).max(MAX_GROUP_BOTS - 1),
    }),
    z.object({ conversation: Conversation }),
  ),
  /**
   * OB-32: restarts the conversation's bots. Any turn still running in it stops, and each
   * runtime bot's saved session is dropped, so the next message starts a fresh one that reads
   * the bot's current tools, skills and instructions. The messages stay. `stopped` counts the
   * turns stopped, `cleared` the sessions dropped. NotFound for another user's conversation.
   */
  "conversation.restart": request(
    z.object({ conversationId: ConversationId }),
    z.object({
      stopped: z.number().int().min(0),
      cleared: z.number().int().min(0),
    }),
  ),
  /**
   * Manually compacts earlier API-brain conversation history into a persisted rolling summary
   * checkpoint so subsequent turns stay within budget with a cache-stable prefix.
   * Refused with Conflict if a turn is currently running. Harness-backed bots return
   * `compacted: false, reason: "harness_managed"`.
   */
  "conversation.compact": request(
    z.object({ conversationId: ConversationId }),
    z.object({
      compacted: z.boolean(),
      reason: z
        .enum([
          "compacted",
          "nothing_to_compact",
          "harness_managed",
          "no_model",
          "failed",
        ])
        .optional(),
      compactedMessages: z.number().int().min(0).optional(),
      message: z.string().optional(),
    }),
  ),
  /**
   * OB-61: a one-off chat with a bot, with fresh context. `title` defaults to "New topic"
   * when empty; `expiryDays` defaults to `DEFAULT_TOPIC_EXPIRY_DAYS` (7), and `null` means
   * it never expires. NotFound for a bot the caller can't see.
   */
  "conversation.createTopic": request(
    z.object({
      botId: BotId,
      title: z.string().max(LIMITS.name).optional(),
      expiryDays: z.number().int().positive().max(3650).nullable().optional(),
    }),
    z.object({ conversation: Conversation }),
  ),
  /**
   * OB-61: renames a topical chat or changes when it expires. A main chat's title is its
   * bot's name and it never expires, so it is refused (InvalidParams). NotFound for a
   * conversation that isn't the caller's.
   */
  "conversation.update": request(
    z.object({
      conversationId: ConversationId,
      title: z.string().max(LIMITS.name).optional(),
      expiryDays: z.number().int().positive().max(3650).nullable().optional(),
    }),
    z.object({ conversation: Conversation }),
  ),
  /**
   * OB-66: deletes a topical or group chat outright — the conversation, its messages, its
   * runs and traces, its runtime sessions and its participants. Its uploads go too; its audit
   * rows stay (INV-20). A turn going in it stops first, and the waiting messages that were
   * steering it are dropped. A main chat is InvalidParams (restart it instead), and a card
   * run's own conversation is refused too. NotFound for another user's conversation.
   */
  "conversation.delete": request(
    z.object({ conversationId: ConversationId }),
    z.object({ deleted: z.literal(true) }),
  ),
  "approval.respond": request(
    z.object({
      approvalId: ApprovalId,
      /**
       * RD-06: `self_entry` is the vault card's "I'll type it myself" — accepted only for a
       * `vault_fill_card` approval, and only as `scope: "once"`: it approves nothing and
       * widens no policy.
       */
      decision: z.enum(["approve", "deny", "self_entry"]),
      /** Echo of `approval.argsHash`: the decision only applies to the args that were shown. */
      argsHash: ArgsHash,
      scope: ApprovalScope.default("once"),
    }),
    z.object({ status: ApprovalStatus }),
  ),
  /**
   * RA-25: ends the caller's own screen-control grants on a device, or only the one for
   * `conversationId`. The bot's GUI calls ask again from the next one on. Returns how many
   * grants ended; another user's grants are never touched (INV-04).
   */
  "approvals.screenSessionEnd": request(
    z.object({
      deviceId: DeviceId,
      conversationId: ConversationId.optional(),
    }),
    z.object({ ended: z.number().int().min(0) }),
  ),
  /**
   * RD-01: the bot's owner opens the live view of the page it asked about. The Hub starts
   * the node's screencast and streams `takeover.frame` notifications on this connection.
   * Only the bot's owner: another user's help is NotFound, never an existence oracle.
   * Errors: NotFound, Forbidden (a shared bot's run), Conflict (ended or already over).
   */
  "takeover.start": request(
    z.object({
      helpId: BrowserHelpId,
      /** The person's screen, so the node can size the screencast to it. */
      viewport: TakeoverViewport,
    }),
    z.object({ help: BrowserHelp }),
  ),
  /** RD-01: one of the person's pointer, wheel, key or text events. */
  "takeover.input": request(
    z.object({ helpId: BrowserHelpId, event: TakeoverInput }),
    z.object({ ok: z.literal(true) }),
  ),
  /** RD-01: the viewer closed the overlay. Frames stop; the bot stays paused. */
  "takeover.leave": request(
    z.object({ helpId: BrowserHelpId }),
    z.object({ ok: z.literal(true) }),
  ),
  /** Watch ephemeral live screen preview frames for an owned device with an active screen session or screen call. */
  "screen.preview.watch": request(
    ScreenPreviewWatchParams,
    ScreenPreviewWatchResult,
  ),
  /** Stop watching live screen preview frames for a device/conversation. */
  "screen.preview.unwatch": request(
    ScreenPreviewUnwatchParams,
    ScreenPreviewUnwatchResult,
  ),
  /**
   * RD-01: the person hands the page back (`done`) or says they could not help (`cancel`).
   * For `done` the run resumes with the page as the tool's result, never with the input.
   */
  "takeover.finish": request(
    z.object({
      helpId: BrowserHelpId,
      outcome: z.enum(["done", "cancel"]),
    }),
    z.object({ ok: z.literal(true) }),
  ),
  /**
   * RD-05: the person hands the desktop back (`done`) or says they could not finish
   * (`cancel`). Only the hand-off's own user: another user's is NotFound, never an
   * existence oracle (INV-04); an expired or ended one is Conflict. For `done` the run
   * resumes with the tool's fixed sentence, never with anything the person did.
   */
  "desktophelp.finish": request(
    z.object({
      helpId: DesktopHelpId,
      outcome: z.enum(["done", "cancel"]),
    }),
    z.object({ ok: z.literal(true) }),
  ),
  /**
   * Answers a `secret.requested` card with the value (P-08). The only message that carries
   * it: the Hub puts it in the vault and never echoes, logs or replays it. `status` is the
   * request's status after the call: `submitted`, or what it already was (an answered,
   * cancelled or expired request takes no value). NotFound for an unknown request or
   * someone else's (alike).
   */
  "secret.submit": request(
    z
      .object({
        requestId: SecretRequestId,
        /** Taken as typed: no trimming, since a password may end in a space. */
        secret: z.string().min(1).max(SECRET_VALUE_MAX).optional(),
        /**
         * SV-04: the values for a request with an `item`, of that item's type. Exactly one
         * of `secret` and `values`; the Hub refuses the other kind of request's answer.
         */
        values: VaultValues.optional(),
        /** SV-11: the name the person typed on the card, when it is a vault item. */
        name: VaultItemName.optional(),
        /** SV-04: the expiry picked on the card; absent keeps it until deleted. */
        expiresIn: VaultExpiresIn.optional(),
      })
      .refine(
        (p) => (p.secret === undefined) !== (p.values === undefined),
        "a secret or values, not both",
      ),
    z.object({
      status: SecretRequestStatus,
      /** OB-92: for a terminal password, whether the node typed it (`SecretDelivery`). */
      delivery: SecretDelivery.optional(),
    }),
  ),
  /** Declines a request; the bot is told the user said no. NotFound as for `secret.submit`. */
  "secret.cancel": request(
    z.object({ requestId: SecretRequestId }),
    z.object({
      status: SecretRequestStatus,
      /** OB-92: a terminal password being typed can't be cancelled; this says where it is. */
      delivery: SecretDelivery.optional(),
    }),
  ),
  /**
   * The caller's Secret Vault, newest first (SV-02): metadata only, never a value. Includes
   * revoked items and the H-61 secrets (`source: "legacy"`); expired items are gone.
   */
  "vault.list": request(
    z.object({}),
    z.object({ items: z.array(VaultItem).max(LIMITS.list) }),
  ),
  /**
   * Adds an item (SV-02). `values.type` must be `type` (InvalidParams otherwise, naming the
   * field). SV-11: an `api_key` may be only a name and a key; the Hub detects the service
   * and derives the hosts, env name and powers, and an unknown key has no hosts. An
   * explicit `service`, `hosts` or `envName` is accepted but never required. A `login` needs
   * `sites`; a `passkey`'s site is its `rpId`. The values go straight into the vault and are
   * never echoed, logged or replayed.
   */
  "vault.add": request(
    z.object({
      type: VaultItemType,
      fields: VaultItemFields,
      values: VaultValues,
      expiresIn: VaultExpiresIn.optional(),
    }),
    z.object({ item: VaultItem }),
  ),
  /**
   * Changes an item (SV-02). Needs step-up (ReauthRequired), whatever changes: editing is
   * as sensitive as reading. `values`, when present, replaces them all and must be the
   * item's type. `expiresIn: null` keeps it until deleted. NotFound for an unknown item or
   * someone else's (alike); a `legacy` item's binding can't change (Conflict).
   */
  "vault.update": request(
    z.object({
      id: SecretHandle,
      fields: VaultItemUpdateFields.optional(),
      values: VaultValues.optional(),
      expiresIn: VaultExpiresIn.nullable().optional(),
    }),
    z.object({ item: VaultItem }),
  ),
  /**
   * An item's values, for showing to its owner (SV-02). Needs step-up (ReauthRequired) and
   * is audited. A `login` with a TOTP seed also gets the code that works now. NotFound for
   * an unknown, expired or someone else's item (alike).
   */
  "vault.reveal": request(
    z.object({ id: SecretHandle }),
    z.object({ values: VaultValues, totp: VaultTotpCode.optional() }),
  ),
  /**
   * Deletes items now (SV-02), values and all. No step-up: deleting can't leak anything,
   * and the UI confirms first. Unknown ids and other people's are skipped; `deleted` counts
   * the rest.
   */
  "vault.delete": request(
    z.object({ ids: z.array(SecretHandle).min(1).max(VAULT_BULK_MAX) }),
    z.object({ deleted: z.number().int().nonnegative() }),
  ),
  /**
   * Revokes items (`revoked: true`): kept, but no bot may list or use them, until restored
   * (`revoked: false`). No step-up. Skips as for `vault.delete`.
   */
  "vault.revoke": request(
    z.object({
      ids: z.array(SecretHandle).min(1).max(VAULT_BULK_MAX),
      revoked: z.boolean(),
    }),
    z.object({ changed: z.number().int().nonnegative() }),
  ),
  /**
   * Emergency Purge (SV-02): deletes every vault item, every H-61 secret and every held
   * quarantine of the caller. Brains' keys and sign-ins are untouched. `confirm` is the
   * word the person typed.
   */
  "vault.purge": request(
    z.object({ confirm: z.literal("PURGE") }),
    z.object({ deleted: z.number().int().nonnegative() }),
  ),
  /**
   * Generates a new Ed25519 SSH keypair on the Hub and stores it in the Secret Vault.
   * Only the non-secret item metadata (including `publicKey` and `fingerprint`) is
   * returned; the private key never leaves the Hub unless revealed after step-up.
   */
  "vault.ssh.generate": request(
    z.object({
      name: VaultItemName,
      sshUsername: SshUsername.optional(),
      hosts: z.array(SecretHost).min(1).max(16).optional(),
      bots: VaultBots.optional(),
      expiresIn: VaultExpiresIn.optional(),
      sudoPassword: z
        .string()
        .min(1)
        .max(MAX_TERMINAL_SECRET_CHARS)
        .refine((p) => !/[\r\n]/.test(p), "must be a single-line password")
        .optional(),
      note: z.string().min(1).max(SECRET_VALUE_MAX).optional(),
    }),
    z.object({ item: VaultItem }),
  ),
  /**
   * CN-04a: the caller's connectors, and the catalogue the Settings tiles are built from.
   * A connector's view names its account and where it goes, never its app password or a
   * calendar feed's secret path.
   */
  "connector.list": request(
    z.object({}),
    z.object({
      connectors: z.array(ConnectorView).max(LIMITS.list),
      catalogue: z.array(ConnectorCatalogueEntry).max(64),
    }),
  ),
  /**
   * CN-04a: connects a mailbox or a calendar feed. Email takes the address and an app
   * password; the Hub infers the servers (presets, then Mozilla's ISPDB, then the domain's
   * MX) and tests IMAP and SMTP before saving. `advanced` overrides inference and is for
   * the disclosure the UI shows only when inference failed; it never relaxes TLS. Calendar
   * takes the feed's secret address, which the Hub fetches once to validate and keeps in
   * the vault. One connection per kind per user: connecting again replaces the old one.
   *
   * The password and feed URL are raw credentials in params, like `provider.add`'s key:
   * they go straight into the vault and are never in a result, event or error.
   */
  "connector.connect": request(
    ConnectorConnectParams,
    z.object({ connector: ConnectorView }),
  ),
  /** CN-04a: forgets a connector and deletes its vault item. False when it wasn't the caller's. */
  "connector.disconnect": request(
    z.object({ id: ConnectorId }),
    z.object({ removed: z.boolean() }),
  ),
  /**
   * CN-04a: checks a saved connector again (an IMAP and SMTP login, or one calendar fetch),
   * updates its status and returns it. The error, when it fails, is plain words and never
   * the password or feed URL.
   */
  "connector.test": request(
    z.object({ id: ConnectorId }),
    z.object({ connector: ConnectorView }),
  ),
  /** List connected GitHub & Forgejo accounts (metadata only, tokens stay in Vault). */
  "git.account.list": request(
    z.object({}),
    z.object({ accounts: z.array(GitAccountView).max(LIMITS.list) }),
  ),
  /** Verify a GitHub or Forgejo PAT, save it in the Secret Vault, and return the account. */
  "git.account.add": request(
    GitAccountAddParams,
    z.object({ account: GitAccountView }),
  ),
  /** Update a connected GitHub/Forgejo account's label, token, or commit email. */
  "git.account.update": request(
    GitAccountUpdateParams,
    z.object({ account: GitAccountView }),
  ),
  /** Remove a GitHub/Forgejo account, its Vault secret, and any bot repo references. */
  "git.account.remove": request(
    z.object({ id: GitAccountId }),
    z.object({ removed: z.boolean() }),
  ),
  /** Re-verify a connected GitHub/Forgejo account against `/user` and update its status. */
  "git.account.test": request(
    z.object({ id: GitAccountId }),
    z.object({ account: GitAccountView }),
  ),
  /** Browse/search repositories accessible to a connected GitHub/Forgejo account. */
  "git.repos": request(
    z.object({
      accountId: GitAccountId,
      query: z.string().max(200).optional(),
      page: z.number().int().min(1).max(100).optional(),
    }),
    z.object({
      repos: z.array(GitRepoSummary).max(LIMITS.list),
      hasMore: z.boolean(),
    }),
  ),
  /**
   * External Bot Bridge: the caller's own external apps (never a token or a secret). Every
   * `bridge.*` method is scoped to the authenticated user; another user's app id answers
   * NotFound exactly like an unknown one.
   */
  "bridge.list": request(
    z.object({}),
    z.object({ apps: z.array(ExternalAppSummary).max(BRIDGE_MAX_APPS) }),
  ),
  /**
   * Links a new external app to some of the caller's own bots. The raw bearer token, and the
   * webhook secret when one was asked for, are returned here once and never again.
   */
  "bridge.create": request(
    BridgeCreateParams,
    z.object({
      app: ExternalAppSummary,
      token: BridgeToken,
      webhookSecret: BridgeWebhookSecret.optional(),
    }),
  ),
  /** Renames, re-links, enables/disables or re-points the webhook of one app. */
  "bridge.update": request(
    BridgeUpdateParams,
    z.object({ app: ExternalAppSummary }),
  ),
  /** A new bearer token; the old one stops working at once. */
  "bridge.rotateToken": request(
    z.object({ id: ExternalAppId }),
    z.object({ app: ExternalAppSummary, token: BridgeToken }),
  ),
  /** A new webhook signing secret (made if there was none); the old one stops signing. */
  "bridge.rotateWebhookSecret": request(
    z.object({ id: ExternalAppId }),
    z.object({ app: ExternalAppSummary, webhookSecret: BridgeWebhookSecret }),
  ),
  /** Deletes the app, its token, its webhook secret and its outbox. Threads stay as chats. */
  "bridge.delete": request(
    z.object({ id: ExternalAppId }),
    z.object({ ok: z.literal(true) }),
  ),
  /** Sends a signed `ping` to the app's webhook under the same SSRF rules as a real one. */
  "bridge.testWebhook": request(
    z.object({ id: ExternalAppId }),
    BridgeTestWebhookResult,
  ),
  /**
   * Per-Bot Messaging Gateways: lists the caller's own bot gateway bindings (optionally
   * filtered to one bot). Never returns credentials.
   */
  "gateway.list": request(
    z.object({ botId: BotId.optional() }),
    z.object({
      gateways: z.array(BotGatewayView).max(GATEWAY_MAX_PER_USER),
    }),
  ),
  /** Creates a new fail-closed messaging gateway binding for one of the caller's own bots. */
  "gateway.create": request(
    GatewayCreateParams,
    z.object({ gateway: BotGatewayView }),
  ),
  /** Updates a gateway binding's label, config, allowlists, read scopes, or enabled flag. */
  "gateway.update": request(
    GatewayUpdateParams,
    z.object({ gateway: BotGatewayView }),
  ),
  /** Replaces a gateway binding's Vault-sealed credentials and reconnects if enabled. */
  "gateway.rotateCredentials": request(
    GatewayRotateCredentialsParams,
    z.object({ gateway: BotGatewayView }),
  ),
  /** Shreds a gateway binding's credentials and WhatsApp Signal auth state, and disconnects. */
  "gateway.clearCredentials": request(
    z.object({ id: BotGatewayId }),
    z.object({ gateway: BotGatewayView }),
  ),
  /** Deletes a gateway binding, cryptographically shredding its Vault credentials/DEK. */
  "gateway.delete": request(
    z.object({ id: BotGatewayId }),
    z.object({ ok: z.literal(true) }),
  ),
  /** Tests connectivity for a saved gateway binding or candidate config + credentials. */
  "gateway.test": request(GatewayTestParams, GatewayTestResult),
  /** Enables/connects a gateway binding immediately. */
  "gateway.connect": request(
    z.object({ id: BotGatewayId }),
    z.object({ gateway: BotGatewayView }),
  ),
  /** Disconnects a gateway binding without deleting its credentials. */
  "gateway.disconnect": request(
    z.object({ id: BotGatewayId }),
    z.object({ gateway: BotGatewayView }),
  ),
  /** Returns the current live WhatsApp pairing QR SVG data URL, if available. */
  "gateway.qr": request(z.object({ id: BotGatewayId }), GatewayQrResult),
  /** Lists recent blocked sender/group discovery entries (metadata only, zero message bodies). */
  "gateway.blocked.list": request(
    z.object({ id: BotGatewayId }),
    z.object({
      blocked: z.array(GatewayBlockedAttemptView).max(GATEWAY_MAX_BLOCKED),
    }),
  ),
  /** Clears recorded blocked attempts for one gateway binding. */
  "gateway.blocked.clear": request(
    z.object({ id: BotGatewayId }),
    z.object({ cleared: z.number().int().nonnegative() }),
  ),
  /** Clone or pull/sync the Git repositories attached to a bot into its workspace. */
  "git.bot.sync": request(
    z.object({
      botId: BotId,
      accountId: GitAccountId.optional(),
      owner: z.string().max(128).optional(),
      name: z.string().max(128).optional(),
    }),
    z.object({
      results: z.array(GitRepoSyncEntry).max(LIMITS.list),
    }),
  ),
  /** Read-only unified git diff across a bot's workspace and cloned repositories. */
  "git.workspace.diff": request(
    z.object({
      botId: BotId,
      owner: z.string().max(128).optional(),
      name: z.string().max(128).optional(),
    }),
    z.object({
      entries: z.array(GitWorkspaceDiffEntry).max(LIMITS.list),
    }),
  ),
  /**
   * CN-09: the caller's optional Composio account and the apps linked through it.
   * `refresh` asks the Hub to check pending or revoked links with Composio first; it is
   * what the Connectors tile polls while a sign-in is open. Never an API key, token, or
   * `router_session`.
   */
  "composio.status": request(
    z.object({ refresh: z.boolean().optional() }),
    z.object({ status: ComposioStatusView }),
  ),
  /**
   * CN-09: saves a Composio API key after one cheap authenticated call proves it works.
   * The key goes straight into the vault, bound to Composio's API host, and is replaced
   * (with its old links) when one is already saved.
   */
  "composio.connect": request(
    z.object({ apiKey: z.string().trim().min(8).max(4096) }),
    z.object({ status: ComposioStatusView }),
  ),
  /** CN-09: forgets the Composio account, its session, its links and its vault item. */
  "composio.disconnect": request(
    z.object({}),
    z.object({ removed: z.boolean() }),
  ),
  /** CN-09: search Composio's toolkit catalogue, for the Link an app box. */
  "composio.toolkits": request(
    z.object({ query: z.string().trim().max(80) }),
    z.object({ toolkits: z.array(ComposioToolkitView).max(100) }),
  ),
  /**
   * CN-09: starts a Composio connect link for an app (or an additional account on an
   * already-connected app) and returns the hosted URL to open in a new tab.
   */
  "composio.link": request(
    z.object({
      toolkit: z.string().regex(/^[a-z0-9_][a-z0-9_-]{0,63}$/),
      alias: z.string().trim().min(1).max(100).optional(),
    }),
    z.object({
      url: ComposioLinkResult.shape.url,
      link: ComposioLinkResult.shape.link,
      accountId: ComposioLinkResult.shape.accountId,
    }),
  ),
  /**
   * CN-09: removes one linked app (or one specific `accountId` when provided) at
   * Composio and forgets it here.
   */
  "composio.unlink": request(
    z.object({
      toolkit: z.string().regex(/^[a-z0-9_][a-z0-9_-]{0,63}$/),
      accountId: z.string().trim().min(1).max(200).optional(),
    }),
    z.object({ removed: z.boolean() }),
  ),
  /**
   * CN-09: sets or updates a user-defined alias on one of the caller's linked Composio
   * accounts (e.g., "Personal" vs "School").
   */
  "composio.renameAccount": request(
    z.object({
      toolkit: z.string().regex(/^[a-z0-9_][a-z0-9_-]{0,63}$/),
      accountId: z.string().trim().min(1).max(200),
      alias: z.string().trim().min(1).max(100),
    }),
    z.object({ link: ComposioLinkView }),
  ),
  /**
   * CN-09: the owner's classification of one tool. `read` is a deliberate loosening (it
   * skips the ask); anything Composio itself labels is ignored.
   */
  "composio.risk": request(
    z.object({
      tool: z.string().regex(/^[A-Z0-9_]{1,120}$/),
      risk: z.enum(["read", "write"]),
    }),
    z.object({ tool: ComposioToolView }),
  ),
  /**
   * CN-09: switches the caller's Composio approval preset (`reads_auto` or `ask_all`).
   */
  "composio.preset": request(
    z.object({ preset: ComposioApprovalPreset }).strict(),
    z.object({ status: ComposioStatusView }),
  ),
  /**
   * CN-01a: the caller's remote MCP servers (BokyDo and anything added by address) and
   * the tiles the Connectors screen builds. A view names the endpoint and the tools, never
   * the token, which lives in the vault.
   */
  "mcpServer.list": request(
    z.object({}),
    z.object({
      servers: z.array(McpConnectorView).max(32),
      catalogue: z.array(McpCatalogueEntry).max(24),
      /** Hub's OAuth callback URL (`<publicOrigin>/oauth/callback`), when configured. */
      redirectUri: z.string().max(2048).optional(),
      /** Caller's saved reusable Google OAuth client metadata (never its secret). */
      googleOAuth: GoogleOAuthClientView.optional(),
    }),
  ),
  /**
   * CN-01a/CN-01b: adds a remote MCP server after `initialize` and `tools/list` both
   * succeed, so a wrong address or token saves nothing. The token, when one is given, goes
   * straight into the vault bound to exactly that server's host. A tokenless server that
   * answers 401 with sign-in metadata instead starts the OAuth flow and answers
   * `{ authorizeUrl }`; the server is saved only when the browser comes back to
   * `/oauth/callback`.
   */
  "mcpServer.add": request(
    McpConnectorAddParams,
    z.object({
      server: McpConnectorView.optional(),
      authorizeUrl: z.string().max(4096).optional(),
    }),
  ),
  /**
   * CN-01b: start signing in to a remote MCP server (OAuth 2.1 + PKCE, the MCP
   * authorization spec). Discovers the server's protected-resource and authorization-server
   * metadata through the pinned egress, registers BokyBot when the server allows it, and
   * answers the URL to open in a new tab. Nothing is saved until `/oauth/callback`.
   */
  "mcpServer.signIn": request(McpSignInParams, McpSignInResult),
  /**
   * CN-01a: checks a saved server again (initialize and tools/list), updates its tool set
   * and status, and returns it. This is the tile's "Refresh tools" and its test; a
   * failure is in `lastError`, in plain words, never a token.
   */
  "mcpServer.refresh": request(
    z.object({ id: ConnectorId }),
    z.object({ server: McpConnectorView }),
  ),
  /** CN-01a: forgets a remote server and deletes its vault token if it had one. */
  "mcpServer.remove": request(
    z.object({ id: ConnectorId }),
    z.object({ removed: z.boolean() }),
  ),
  /**
   * CN-01a: the owner's classification of one of a server's tools. `read` is a deliberate
   * loosening (it skips the ask); the server's own annotations are never enough.
   */
  "mcpServer.risk": request(
    z.object({
      id: ConnectorId,
      tool: ToolName,
      risk: z.enum(["read", "write"]),
    }),
    z.object({ tool: McpConnectorToolView }),
  ),
  /**
   * Saves the caller's reusable Google OAuth Client ID and Client Secret (encrypted in the
   * Secret Vault, strictly per user) so connecting any official Google Workspace or Colab MCP
   * preset becomes 1-click without re-pasting credentials.
   */
  "mcpServer.googleOAuthSet": request(
    GoogleOAuthSetParams,
    z.object({ googleOAuth: GoogleOAuthClientView }),
  ),
  /**
   * Clears the caller's saved reusable Google OAuth credentials and deletes the sealed vault
   * secret. Existing connected Google MCP servers keep their own sealed copies until removed.
   */
  "mcpServer.googleOAuthClear": request(
    z.object({}),
    z.object({
      cleared: z.boolean(),
      googleOAuth: GoogleOAuthClientView,
    }),
  ),
  /**
   * BE-01: the caller's AgentMail state: whether a key is saved, every bot of theirs with an
   * address, and their own verified (or pending) addresses. Never the key or an AgentMail
   * inbox id.
   */
  "agentmail.status": request(
    z.object({}),
    z.object({ status: AgentMailStatusView }),
  ),
  /**
   * BE-01: saves an AgentMail API key after one cheap authenticated call proves it works.
   * The key goes straight into the vault, bound to `api.agentmail.to` and
   * `ws.agentmail.to`, and replaces the old one when an account is already saved.
   */
  "agentmail.connect": request(
    z.object({ apiKey: z.string().min(8).max(4096) }),
    z.object({ status: AgentMailStatusView }),
  ),
  /**
   * BE-01: forgets the AgentMail key and this Hub's inbox rows. The inboxes themselves stay
   * at AgentMail (delete an address first to free it there).
   */
  "agentmail.disconnect": request(
    z.object({}),
    z.object({ removed: z.boolean() }),
  ),
  /**
   * BE-01: creates the caller's bot an inbox at AgentMail. `name` is the address's name
   * part; absent, the Hub slugifies the bot's name. A taken name answers InvalidParams with
   * a plain sentence suggesting a suffix.
   */
  "agentmail.inbox.create": request(
    z.object({
      botId: BotId,
      name: z
        .string()
        .trim()
        .regex(/^[a-z0-9][a-z0-9._-]{0,31}$/)
        .optional(),
    }),
    z.object({ inbox: BotEmailView }),
  ),
  /** BE-01: deletes the bot's inbox at AgentMail and forgets it here. */
  "agentmail.inbox.remove": request(
    z.object({ botId: BotId }),
    z.object({ removed: z.boolean() }),
  ),
  /** BE-01: one bot's address, for the Bot settings section. */
  "agentmail.inbox.get": request(
    z.object({ botId: BotId }),
    z.object({ inbox: BotEmailView.nullable() }),
  ),
  /**
   * BE-05: gives a bot an inbox that already exists at AgentMail. An inbox-scoped key's
   * own inbox is used when `address` is absent; an organization or pod key names one from
   * its list. An inbox can belong to exactly one bot here.
   */
  "agentmail.inbox.attach": request(
    z.object({
      botId: BotId,
      address: z.string().trim().min(3).max(320).optional(),
    }),
    z.object({ inbox: BotEmailView }),
  ),
  /**
   * BE-05: the addresses AgentMail already has that no bot here uses, so Bot → Email can
   * offer "Use an inbox you already made". Addresses only, never AgentMail ids.
   */
  "agentmail.inbox.available": request(
    z.object({}),
    z.object({ addresses: z.array(z.string().min(3).max(320)).max(100) }),
  ),
  /**
   * BE-01: adds one of the owner's own addresses and sends it a 6-digit code from the
   * first bot inbox. Only a verified address counts as an instruction by mail.
   */
  "agentmail.address.add": request(
    z.object({ address: z.string().trim().min(3).max(320) }),
    z.object({ address: OwnerEmailAddressView }),
  ),
  /** BE-01: verifies a pending address with the code its mail carried. */
  "agentmail.address.verify": request(
    z.object({
      id: EmailAddressId,
      code: z
        .string()
        .trim()
        .regex(/^[0-9]{6}$/),
    }),
    z.object({ address: OwnerEmailAddressView }),
  ),
  /** BE-01: forgets one of the owner's addresses; a verified one stops instructing bots. */
  "agentmail.address.remove": request(
    z.object({ id: EmailAddressId }),
    z.object({ removed: z.boolean() }),
  ),
  /** Tests Purelymail SMTP + POP3/IMAP credentials before saving (or reuses saved password). */
  "botEmail.purelymail.test": request(
    BotEmailPurelymailTestParams,
    z.object({
      ok: z.literal(true),
      messageCount: z.number().int().min(0).optional(),
    }),
  ),
  /** Verifies Purelymail login, stores the app password in Vault, and starts polling. */
  "botEmail.purelymail.connect": request(
    BotEmailPurelymailConnectParams,
    z.object({ inbox: BotEmailView }),
  ),
  /** Updates a bot's Purelymail settings after re-verifying inbound + outbound login. */
  "botEmail.purelymail.update": request(
    BotEmailPurelymailUpdateParams,
    z.object({ inbox: BotEmailView }),
  ),
  /** Stops Purelymail polling and deletes credentials; existing chat topics remain. */
  "botEmail.purelymail.remove": request(
    z.object({ botId: BotId }),
    z.object({ removed: z.boolean() }),
  ),
  /** Triggers an immediate poll for one Purelymail bot inbox. */
  "botEmail.purelymail.sync": request(
    z.object({ botId: BotId }),
    BotEmailPurelymailSyncResult,
  ),
  /**
   * OB-80: one X post, fetched once by the Hub and served as text and attachment ids, so a
   * chat message can show a card without the browser ever reaching X. Only an X/Twitter
   * status URL is accepted (any x.com or twitter.com host, normalised); anything else is
   * InvalidParams. A deleted, private or unreachable post answers `unavailable`, so the UI
   * keeps the plain link. RateLimited past 60 calls a minute for one user.
   */
  "embed.xPost": request(
    z.object({ url: z.string().trim().min(1).max(2048) }),
    EmbedXPostResult,
  ),
  /** The caller's own secrets, newest first (H-61): handles, labels and uses, never values. */
  "secret.list": request(
    z.object({}),
    z.object({ secrets: z.array(UserSecret).max(LIMITS.list) }),
  ),
  /**
   * Deletes one of the caller's secrets from the vault (H-61). `deleted` is false for an
   * unknown handle and for someone else's (alike).
   */
  "secret.delete": request(
    z.object({ handle: SecretHandle }),
    z.object({ deleted: z.boolean() }),
  ),
  /**
   * Keeps a held value as one of the caller's secrets (P-09, H-61), under `label` or the
   * detector's. `use` is the one place the kept value may go, picked by the owner on the
   * card: a detector can't know it, and H-61 binds every handle to one. The bot is the
   * quarantine's `botId`; a hold without one is discard-only (Conflict). Needs step-up
   * (ReauthRequired). `status` is the quarantine's status after the call: `kept`, or what
   * it already was. NotFound for an unknown quarantine or someone else's (alike).
   */
  "secret.keep": request(
    z.object({
      quarantineId: QuarantineId,
      use: SecretUse,
      label: SecretRequest.shape.label.optional(),
    }),
    z.object({ status: QuarantineStatus }),
  ),
  /** Deletes a held value now; the placeholder stays. Status and NotFound as for `secret.keep`. */
  "secret.discard": request(
    z.object({ quarantineId: QuarantineId }),
    z.object({ status: QuarantineStatus }),
  ),
  /**
   * Deletes every pending held value belonging to the caller now; placeholders stay. Emits
   * `secret.quarantineResolved` for each discarded hold so live clients update immediately.
   */
  "secret.discardAll": request(
    z.object({}),
    z.object({ discarded: z.number().int().min(0) }),
  ),
  /**
   * Moves a pending held value into the caller's Secret Vault (`vault_items`, source
   * `"quarantine"`) in one step. Auto-detects known services/hosts when possible; unknown
   * keys save as custom items whose host binds safely on first use (SV-11). Works even for
   * holds with no `botId`. Needs an active signed-in session.
   */
  "secret.saveToVault": request(
    z.object({
      quarantineId: QuarantineId,
      name: VaultItemName.optional(),
    }),
    z.object({
      status: QuarantineStatus,
      item: VaultItem.optional(),
    }),
  ),
  /** The caller's recorded places where a secret was found, newest first (H-66). */
  "secret.sources": request(
    z.object({}),
    z.object({ sources: z.array(SecretSourceRecord).max(LIMITS.list) }),
  ),
  /**
   * Allows a recorded place again: reading there stops asking (H-66). `forgotten` is false
   * for an unknown source and for someone else's (alike).
   */
  "secret.forgetSource": request(
    z.object({ sourceId: SecretSourceId }),
    z.object({ forgotten: z.boolean() }),
  ),
  /**
   * Sweeps the credentials already stored (H-65): messages, trace steps, memory notes,
   * staged memory writes (`memory_pending`), audit details and the event log that replays
   * them. Each found value is held like any run's find (already exposed) and replaced by its
   * placeholder. Hub owner only (Forbidden for a member). The sweep runs in the background
   * and resumes after a restart, so the call starts it (`restart`: from the first row again)
   * and answers where it stands. Counts only: never a value, a prefix of one or a hash of
   * one.
   */
  "secret.scan": request(
    z.object({ restart: z.boolean().default(false) }),
    z.object({
      stores: z
        .array(
          z.object({
            store: z.enum([
              "messages",
              "trace_steps",
              "memories",
              "memory_pending",
              "audit",
              "events",
            ]),
            scanned: z.number().int().nonnegative(),
            /** Rows rewritten. */
            redacted: z.number().int().nonnegative(),
            /** Rows that could not be rewritten; a "scan again" retries them. */
            failed: z.number().int().nonnegative(),
            done: z.boolean(),
          }),
        )
        .max(8),
      done: z.boolean(),
    }),
  ),
  /** The caller's own providers only (D-06). */
  "provider.list": request(
    z.object({}),
    z.object({ providers: z.array(ProviderView).max(256) }),
  ),
  /** DF-25: owner-only slot selections and matching adapter catalogues. */
  "capability.list": request(
    z.object({}),
    z.object({
      selections: CapabilitySelections,
      /** Provider offers, unchanged for old clients (`providerId` is always present). */
      offers: z.array(CapabilityOffer).max(1536),
      /**
       * OB-69: every selection, including brains and vault keys. `selections` keeps the
       * pre-OB-69 provider-only shape, so an old client never parses a source it can't
       * name and simply shows that slot as unconfigured.
       */
      allSelections: CapabilitySelections.optional(),
      /**
       * OB-69: brain and vault offers. A separate array so a pre-OB-69 client, which
       * requires `providerId` on every offer, keeps parsing `offers`.
       */
      sourceOffers: z.array(CapabilityOffer).max(1536).optional(),
      /**
       * OB-78d: the owner's active API keys, so the screen groups offers under each key's
       * name and offers to ask Boss for a recipe for a slot the key has none for.
       */
      vaultKeys: z.array(CapabilityVaultKey).max(64).optional(),
      /** OB-69: what would enable a slot with no offer, in plain words. */
      hints: z.array(CapabilityHint).max(8).optional(),
      /**
       * When true, even brains/harnesses with native web search (Antigravity, Claude Code,
       * Codex, Grok) receive the Hub `web_search` tool instead of relying solely on their
       * built-in search. Defaults to false (native-first).
       */
      webSearchOverrideNative: z.boolean().optional(),
    }),
  ),
  /**
   * OB-41: every tool a bot may enable, with a one-line summary from its own catalogue
   * description, sorted by name. Owner only (Forbidden for a member): the Tools checklist
   * in Settings > Bots reads it.
   */
  "tool.catalog": request(
    z.object({}),
    z.object({
      tools: z
        .array(
          z.object({
            name: ToolName,
            summary: z.string().max(200),
          }),
        )
        .max(LIMITS.list),
    }),
  ),
  "capability.set": request(
    z.object({
      slot: CapabilitySlot,
      selection: CapabilitySelection.nullable(),
    }),
    z.object({
      /** Provider-only, for a pre-OB-69 client. */
      selections: CapabilitySelections,
      /** OB-69: the whole set, including brains and vault keys. */
      allSelections: CapabilitySelections.optional(),
    }),
  ),
  /**
   * Owner-only toggle controlling whether Hub web search overrides built-in web search on
   * native-capable harnesses (Antigravity, Claude Code, Codex, Grok). Defaults to false.
   */
  "capability.webSearchOverride.set": request(
    z.object({
      overrideNative: z.boolean(),
    }),
    z.object({
      webSearchOverrideNative: z.boolean(),
    }),
  ),
  "capability.test": request(
    z.object({
      slot: CapabilitySlot,
      selection: CapabilitySelection,
      input: CapabilityInput,
    }),
    z.object({
      ok: z.boolean(),
      /**
       * OB-75: what the Test shows under its row. A media result says it was generated; a
       * search test returns the hit list, and a transcription returns its text, as plain
       * text (INV-21: the UI renders it as text, never markup).
       */
      output: z.string().max(LIMITS.toolOutput),
      /**
       * OB-75: media the test produced, fetched by id through `GET /api/attachments/<id>`
       * (U-23/INV-06): bytes never travel base64 inside this JSON.
       */
      attachments: Attachments.optional(),
    }),
  ),
  /**
   * OB-78c: the recipes Boss built for the caller, newest first. Owner only, like every
   * capability method. A draft is listed with its status; a `broken` recipe is still
   * listed (so a screen can offer "ask Boss to fix it") but is never offered as a source.
   */
  "recipe.list": request(
    z.object({}).strict(),
    z.object({ recipes: z.array(RecipeView).max(LIMITS.list) }),
  ),
  /**
   * OB-78c: one recipe's screens: its view, the published document (absent until the
   * first save) and any unpublished draft. NotFound for an unknown or someone else's id.
   */
  "recipe.get": request(
    z.object({ id: RecipeId }).strict(),
    z.object({
      recipe: RecipeView,
      published: Recipe.optional(),
      draft: Recipe.optional(),
    }),
  ),
  /**
   * OB-78c: delete one of the caller's recipes and its version history. `deleted` is false
   * for an unknown or someone else's id, which also never names a built-in (those are
   * files and are not deletable). Owner only.
   */
  "recipe.delete": request(
    z.object({ id: RecipeId }).strict(),
    z.object({ deleted: z.boolean() }),
  ),
  /**
   * OB-78c: publishes a draft an unattended run saved for review (OB-64's rule). Refused
   * unless the draft's last test passed, exactly as `recipe_save` is. Owner only.
   */
  "recipe.approve": request(
    z.object({ id: RecipeId }).strict(),
    z.object({ recipe: RecipeView }),
  ),
  /** D-09: null preserves the provider default; bot overrides take precedence. */
  "reasoning.default.get": request(
    z.object({}),
    z.object({ effort: ReasoningEffort.nullable() }),
  ),
  /** Owner only; no model or credential is changed. */
  "reasoning.default.set": request(
    z.object({ effort: ReasoningEffort.nullable() }),
    z.object({ effort: ReasoningEffort.nullable() }),
  ),
  "provider.add": request(
    ProviderAddParams,
    z.object({ provider: ProviderView }),
  ),
  /** Owner only. `apiKey` replaces the stored key; omitted fields stay as they are. */
  "provider.update": request(
    z.object({
      providerId: ProviderId,
      modelFilter: ModelFilter.optional(),
      name: Name.optional(),
      enabled: z.boolean().optional(),
      apiKey: ApiKey.optional(),
      tokenPass: z.boolean().optional(),
    }),
    z.object({ provider: ProviderView }),
  ),
  /** Owner only. Also deletes its key from the vault. */
  "provider.remove": request(
    z.object({ providerId: ProviderId }),
    z.object({ removed: z.boolean() }),
  ),
  /**
   * Lists the provider's models (which proves the key), and stores the list. With
   * `chatModel`, also sends one tiny message to that model.
   */
  "provider.test": request(
    z.object({
      providerId: ProviderId,
      chatModel: z.string().min(1).max(LIMITS.name).optional(),
    }),
    ProviderTestResult,
  ),
  /**
   * The subscriptions this Hub offers (H-17). `disabled`: turned off by the owner (the kill
   * switch). `not_configured` is no longer returned: each subscription signs in with the
   * provider's own CLI client (Sarel, 2026-10-10), so there is no client id to register.
   */
  "provider.subscriptions": request(
    z.object({}),
    z.object({
      subscriptions: z
        .array(
          z.object({
            subscription: SubscriptionName,
            label: Name,
            availability: z.enum(["available", "disabled", "not_configured"]),
          }),
        )
        .max(16),
    }),
  ),
  /**
   * Starts signing in with a subscription. Show `userCode` and `verificationUri`, then poll
   * `provider.signInPoll`. Errors: Forbidden (disabled or not configured), RateLimited (too
   * many sign-ins waiting), Internal (the provider's sign-in server failed; no detail).
   */
  "provider.signIn": request(
    z.object({ subscription: SubscriptionName, name: Name }),
    SignInStarted,
  ),
  /** One poll. Error: NotFound for an unknown, finished, expired or someone else's id (alike). */
  "provider.signInPoll": request(
    z.object({ signInId: SignInId }),
    SignInPollResult,
  ),
  /** The named models the caller may use: their own, then any shared with the whole Hub. */
  "modelPreset.list": request(
    z.object({}),
    z.object({ modelPresets: z.array(ModelPresetView).max(256) }),
  ),
  /** Adds a named model (DA-02). `shared` needs the Hub owner, as for a provider. */
  "modelPreset.add": request(
    ModelPresetFields,
    z.object({ modelPreset: ModelPresetView }),
  ),
  /** Changes the caller's own named model; omitted fields stay. */
  "modelPreset.update": request(
    z.object({
      modelPresetId: ModelPresetId,
      name: Name.optional(),
      providerId: ProviderId.optional(),
      model: z.string().min(1).max(LIMITS.name).optional(),
      temperature: z.number().min(0).max(2).optional(),
      thinkingBudget: z.number().int().positive().max(100_000).optional(),
      shared: z.boolean().optional(),
      acknowledgeTosBanRisk: z.boolean().optional(),
    }),
    z.object({ modelPreset: ModelPresetView }),
  ),
  /** Removes the caller's own named model. False for an unknown or someone else's (alike). */
  "modelPreset.remove": request(
    z.object({ modelPresetId: ModelPresetId }),
    z.object({ removed: z.boolean() }),
  ),
  /**
   * Deprecated (OB-96, 2026-11-27): model trust is gone; any brain or model the owner adds
   * is trusted. Kept for older clients: the list is always empty.
   */
  "model.trust.list": request(
    z.object({}),
    z.object({ trusted: z.array(LegacyTrustedModelId).max(LIMITS.list) }),
  ),
  /** Deprecated (OB-96): changes nothing and answers an empty list. */
  "model.trust.set": request(
    z.object({ trusted: z.array(LegacyTrustedModelId).max(LIMITS.list) }),
    z.object({ trusted: z.array(LegacyTrustedModelId).max(LIMITS.list) }),
  ),
  /** The bot's model: a provider the caller may use, and one of its models. Bot owner only. */
  "bot.setModel": request(
    z.object({
      botId: BotId,
      model: ModelRef,
      /** Deprecated (OB-96): accepted for older clients and ignored. */
      acceptUntrustedModel: z.boolean().optional(),
      /** Explicit confirmation that the owner accepts provider ToS account-ban risk for a shared bot. */
      acknowledgeTosBanRisk: z.boolean().optional(),
    }),
    SavedBot,
  ),
  /**
   * The bots the caller can chat with (H-20): their own, then shared ones from other users,
   * never archived. A shared bot's `userId` is its owner, not the caller. `primaryBotId` is the
   * caller's own primary bot, flagged `primary` (D-03); setup and UI find the primary bot by it,
   * never by name or avatar.
   */
  "bot.list": request(
    z.object({}),
    z.object({
      bots: z.array(Bot).max(LIMITS.list * 2),
      primaryBotId: BotId.optional(),
    }),
  ),
  /**
   * A new personal bot (H-20). Omitted fields start empty: no tools, no skills, no devices.
   * `shared` needs the Hub owner. Errors: InvalidParams names the field (an unknown tool or
   * skill, a device the caller can't reach); Forbidden for a member sharing; Conflict past
   * the per-user cap.
   */
  "bot.create": request(BotFields, SavedBot),
  /** W-03: one atomic setup, owner only; retries return the original selection. */
  "bot.starters.create": request(
    z.object({
      bots: z
        .array(
          z.object({
            preset: z.string().min(1).max(32),
            model: ModelRef.optional(),
            /**
             * OB-89: the brain setup picked for this starter, checked like a bot's own
             * (a ready harness account, a tested provider). `model` names an API one too.
             */
            brain: BotBrain.optional(),
            /** D-05: the look picked in setup; the preset's own when absent. */
            avatar: BotFields.shape.avatar,
            /** Optional proactive follow-up settings (e.g. follow-ups ON in user's local timezone). */
            proactive: BotProactive.optional(),
          }),
        )
        .min(1)
        .max(16),
    }),
    z.object({ bots: z.array(Bot).max(16), primaryBotId: BotId }),
  ),
  /** Changes the caller's own bot; omitted fields stay. Errors as `bot.create`, plus NotFound. */
  "bot.update": request(BotFields.partial().extend({ botId: BotId }), SavedBot),
  /**
   * Archives or deletes the caller's own bot and every conversation with it, its members' included
   * (H-20). False for an unknown, archived or someone else's bot (alike).
   * Conflict for the caller's `primary` bot: set another bot as primary first (D-03).
   */
  "bot.delete": request(
    z.object({ botId: BotId }),
    z.object({ deleted: z.boolean() }),
  ),
  /**
   * Transfers the caller's primary-bot designation atomically to another private, non-archived bot
   * they own. Refuses shared bots, bots with multi-user group gateways, or foreign bots.
   * Requires a live signed-in session (never callable by bots via config tools).
   */
  "bot.setPrimary": request(
    z.object({ botId: BotId }),
    z.object({
      bot: Bot,
      primaryBotId: BotId,
      previousPrimaryBotId: BotId.optional(),
    }),
  ),
  /**
   * OB-86: the caller's own order for their bot list, top to bottom. Any signed-in user, for
   * the bots `bot.list` shows them; an id they can't see, or a repeat, is dropped rather than
   * refused, so a list that changed meanwhile still saves. Bots it leaves out keep their
   * place after the ones it names. The result is the order as stored. `bot.list` reads it.
   */
  "bot.reorder": request(
    z.object({ botIds: z.array(BotId).max(LIMITS.list * 2) }),
    z.object({ botIds: z.array(BotId).max(LIMITS.list * 2) }),
  ),
  /**
   * The conversations other users hold with the caller's shared bot, when its
   * `ownerReadSince` is set: those active since then, newest first. NotFound for a bot that
   * isn't the caller's, isn't shared or hasn't the setting on (alike).
   */
  /**
   * Multi-user S3: the people the caller may share a bot they own with — every other enabled
   * Hub user, by display name only (no roles, sign-in names or account state).
   */
  "bot.shareTargets": request(
    z.object({}),
    z.object({
      people: z
        .array(z.object({ userId: UserId, displayName: Name }))
        .max(LIMITS.list),
    }),
  ),
  "bot.memberConversations": request(
    z.object({ botId: BotId }),
    z.object({ conversations: z.array(Conversation).max(200) }),
  ),
  /**
   * One of those conversations: only the messages sent since `ownerReadSince`. Every call
   * leaves a `conversation.read_by_owner` row in the member's own audit log, which they see
   * in `audit.list`. NotFound as above, or for a conversation with another bot.
   */
  "bot.readConversation": request(
    z.object({ botId: BotId, conversationId: ConversationId }),
    z.object({
      conversation: Conversation,
      messages: z.array(Message).max(1000),
    }),
  ),
  /**
   * A device asking to join (H-12): what its screen should be showing. Never its check code:
   * the user reads that off the device and types it into `device.approve`.
   * Error: NotFound for an unknown, decided or expired code (all alike).
   */
  "device.lookup": request(
    z.object({ userCode: UserCode }),
    z.object({
      request: z.object({
        /** The name the device suggested: untrusted text. */
        name: UntrustedLabel,
        keyFingerprint: KeyFingerprint,
        requestedAt: Timestamp,
        expiresAt: Timestamp,
      }),
    }),
  ),
  /**
   * Approve a joining device into the caller's account. `checkCode` is what the device
   * itself shows (`deviceCheckCode` of its key), typed in by the user; nothing the Hub sends
   * contains it, so a page can't fill it in, and a proxy's key can't be approved in place of
   * the device's (T2.01, P-07 review M3). Whether the Hub owner must also approve new devices
   * is a server setting.
   * Errors: NotFound (as for lookup), InvalidParams for a check-code mismatch.
   */
  "device.approve": request(
    z.object({
      userCode: UserCode,
      checkCode: KeyCheckCode,
      name: Name.optional(),
    }),
    z.object({ deviceId: DeviceId }),
  ),
  /** Refuse a joining device. `denied` is false if there was no such pending request. */
  "device.deny": request(
    z.object({ userCode: UserCode }),
    z.object({ denied: z.boolean() }),
  ),
  /**
   * Renames one of the caller's own active devices, or resets it to its default name when
   * `name` is `null`. Keeps the device's original default name so its stable prompt handle
   * and existing approvals/folders/configs never break. Does not require recent sign-in.
   * Errors: NotFound for an unknown, revoked, or foreign device; InvalidParams for an empty,
   * overlong, or control-character name.
   */
  "device.rename": request(
    z.strictObject({
      deviceId: DeviceId,
      name: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .refine((s) => !hasControlChars(s), "no control characters")
        .refine(noSpoofing, SPOOF_MESSAGE)
        .nullable(),
    }),
    z.object({ device: Device }),
  ),
  /**
   * Revoke one of the caller's own devices (H-12): its key stops working at once and its
   * live connection is closed (INV-17). Kept in the list, marked revoked; the node must join
   * again to come back. `revoked` is false for an unknown, foreign or already revoked id.
   */
  "device.revoke": request(
    z.object({ deviceId: DeviceId }),
    z.object({ revoked: z.boolean() }),
  ),
  /**
   * Permanently delete one of the caller's own devices (whether active or already revoked):
   * disconnects any live connection, stops its key and proxy tokens from working (INV-17),
   * removes its shares, MCP pins and device facts, prunes it from bots' device lists and
   * scoped sandbox paths, and emits `device.deleted` to the owner and any sharees. Audit and
   * chat history stay. `deleted` is false for an unknown or foreign id.
   */
  "device.delete": request(
    z.object({ deviceId: DeviceId }),
    z.object({ deleted: z.boolean() }),
  ),
  /**
   * What the Hub knows about one of the caller's own devices (M-03): what it reported, and
   * facts learned about it. Error: NotFound for an unknown device or one the caller doesn't own
   * (alike; a device shared with the caller is someone else's).
   */
  "device.facts": request(
    z.object({ deviceId: DeviceId }),
    z.object({ facts: z.array(DeviceFact).max(200) }),
  ),
  /**
   * Adds a learned fact to one of the caller's own devices, e.g. "repos live in D:\Code".
   * Control characters are removed and whitespace collapsed; the same text again is the same
   * fact. Errors: NotFound (as above), InvalidParams for empty text or a device that already
   * has 50 learned facts.
   */
  "device.addFact": request(
    z.object({ deviceId: DeviceId, text: z.string().min(1).max(512) }),
    z.object({ fact: DeviceFact }),
  ),
  /**
   * Removes a learned fact. A reported (`auto:`) fact can't be removed: the device's next
   * report would write it back. `removed` is false for an unknown key or device, or one the
   * caller doesn't own.
   */
  "device.removeFact": request(
    z.object({ deviceId: DeviceId, key: z.string().max(80) }),
    z.object({ removed: z.boolean() }),
  ),
  /**
   * NU-01: the version of every device the caller owns, against the node binaries this Hub
   * serves. Shared devices are their owner's to update and are not listed.
   */
  "device.update.status": request(
    z.object({}),
    NodeUpdateCatalog.extend({
      devices: z.array(DeviceUpdateView).max(LIMITS.list),
    }),
  ),
  /**
   * NU-01: sends the Hub's node binary to one of the caller's own devices now, or queues it
   * for when the device is back (`queueIfOffline`). A device that is already up to date is
   * answered with its view and nothing is sent. Errors: NotFound (not the caller's own
   * device), Conflict (the device can't take a remote update, one is running, or it is
   * offline and `queueIfOffline` is not set).
   */
  "device.update.push": request(
    z.object({ deviceId: DeviceId, queueIfOffline: z.boolean().optional() }),
    z.object({ device: DeviceUpdateView }),
  ),
  /** NU-01: `device.update.push` for every outdated device the caller owns that can take one. */
  "device.update.pushAll": request(
    z.object({ queueIfOffline: z.boolean().optional() }),
    z.object({
      pushed: z.array(DeviceId).max(LIMITS.list),
      queued: z.array(DeviceId).max(LIMITS.list),
      skipped: z
        .array(z.object({ deviceId: DeviceId, reason: z.string().max(64) }))
        .max(LIMITS.list),
      devices: z.array(DeviceUpdateView).max(LIMITS.list),
    }),
  ),
  /**
   * NU-01: drops a queued update. An update already sent to the node can't be called back:
   * `cancelled` is false then.
   */
  "device.update.cancel": request(
    z.object({ deviceId: DeviceId }),
    z.object({
      cancelled: z.boolean(),
      device: DeviceUpdateView.optional(),
    }),
  ),
  /**
   * The caller's profile memory (M-01/M-02, U-13): their `USER.md`, and one `MEMORY.md` per
   * bot they can see. Notes are one per line; a document with no notes yet is `""`. A shared
   * bot's document is the one everyone who uses it reads (H-20's shared-memory setting).
   * `base` is the revision the text was read at: it goes back with `memory.set`.
   */
  "memory.list": request(
    z.object({}),
    z.object({
      user: MemoryDoc,
      bots: z.array(MemoryBotDoc).max(LIMITS.list),
    }),
  ),
  /**
   * Replaces the caller's `USER.md` (`target: "user"`) or one bot's `MEMORY.md` with a whole
   * document, one note per line (U-13). Each line is cleaned of controls and bidi overrides
   * and blank lines are dropped, as `memory_update` does; a note longer than a note's cap, a
   * document over its cap, or one with too many notes is refused (InvalidParams) rather than
   * cut. `base` is the revision `memory.list` reported
   * for the document being edited; when the document is no longer that text, the Hub answers
   * Conflict and stores nothing, so a note saved in between is not lost. Writes as the user
   * (source `user`), never as the model. NotFound for a bot the caller can't see (anyone
   * else's private bot); Forbidden for a bot whose memory is shared, because each note there
   * carries its author's name and a whole document could strip another member's. Returns the
   * stored text and its new revision.
   */
  "memory.set": request(
    z.union([
      z.object({
        target: z.literal("user"),
        base: MemoryRevision,
        content: z.string().max(LIMITS.memoryDoc),
      }),
      z.object({
        target: z.literal("bot"),
        botId: BotId,
        base: MemoryRevision,
        content: z.string().max(LIMITS.memoryDoc),
      }),
    ]),
    MemoryDoc,
  ),
  /**
   * OB-30: the caller's own knowledge wiki (OB-21), for the Memory screen. Pages only: the
   * Hub keeps `index`, `log` and `schema` itself. `revision` is the page as read; a write
   * with a stale `base` is Conflict and stores nothing, and a write with no `base` may only
   * create a page that doesn't exist yet.
   */
  "wiki.list": request(
    z.object({}).strict(),
    z.object({ pages: z.array(WikiPageMetaView).max(2000) }),
  ),
  "wiki.read": request(
    z.object({ slug: WikiSlug }).strict(),
    z.object({ page: WikiPageView, revision: MemoryRevision }),
  ),
  "wiki.write": request(
    z
      .object({
        slug: WikiSlug,
        title: z.string().min(1).max(120),
        summary: z.string().max(200),
        body: z.string().max(32_000),
        base: MemoryRevision.optional(),
        /**
         * OB-54: file the page here; `""` is the top level. Omitted keeps an existing page
         * where it is (a new one goes to the top level), so an older client never moves one.
         */
        folder: WikiFolder.optional(),
        /** Pin or unpin the page; omitted keeps an existing page's pin state (false on create). */
        pinned: z.boolean().optional(),
      })
      .strict(),
    z.object({
      slug: WikiSlug,
      revision: MemoryRevision,
      created: z.boolean(),
    }),
  ),
  /**
   * Pin or unpin one of the caller's user pages. Refuses platform/reserved pages with
   * InvalidParams; optional `base` enforces optimistic concurrency.
   */
  "wiki.pin": request(
    z
      .object({
        slug: WikiSlug,
        pinned: z.boolean(),
        base: MemoryRevision.optional(),
      })
      .strict(),
    z.object({
      slug: WikiSlug,
      pinned: z.boolean(),
      revision: MemoryRevision,
    }),
  ),
  /**
   * OB-54: delete one of the caller's pages. `base` is required: a page changed since it was
   * read is Conflict and stays. A platform page is InvalidParams; a missing one NotFound.
   */
  "wiki.delete": request(
    z.object({ slug: WikiSlug, base: MemoryRevision }).strict(),
    z.object({ ok: z.literal(true) }),
  ),
  /**
   * OB-54: rename or move a folder: every page in `from` or below it is refiled under `to`,
   * all or none. `from` must not be the top level; a result deeper than the limit, and the
   * `BokyBot` folder on either side, are InvalidParams. `moved` counts the refiled pages.
   */
  "wiki.folder.rename": request(
    z.object({ from: WikiFolder, to: WikiFolder }).strict(),
    z.object({ moved: z.number().int().min(0).max(2000) }),
  ),
  /**
   * OB-64: the caller's wiki changes waiting for a decision, oldest first. Only their own:
   * the user comes from the connection (INV-03). Each is a `wiki_write` or `wiki_ingest`
   * from a run that read outside content or ran unattended. `preview` is the start of the
   * proposed text; `wiki.pendingText` has the rest.
   */
  "wiki.pending": request(
    z.object({}).strict(),
    z.object({ writes: z.array(WikiPendingWrite).max(20) }),
  ),
  /**
   * OB-64: the whole proposed text of one pending change, up to the wiki's source cap.
   * NotFound for an unknown or someone else's id.
   */
  "wiki.pendingText": request(
    z.object({ id: WikiWriteId }).strict(),
    z.object({ text: z.string().max(200_000) }),
  ),
  /**
   * OB-64: apply a pending change as its run would have. The user comes from the
   * connection. Errors: NotFound (unknown or someone else's id), Conflict (a write whose
   * page changed or appeared since it was saved; it stays pending), InvalidParams (the
   * wiki refuses it, or its text now fails the injection scan).
   */
  "wiki.approve": request(
    z.object({ id: WikiWriteId }).strict(),
    z.object({ approved: z.literal(true) }),
  ),
  /** OB-64: drop a pending change. `discarded` is false for an unknown or someone else's id. */
  "wiki.discard": request(
    z.object({ id: WikiWriteId }).strict(),
    z.object({ discarded: z.boolean() }),
  ),
  /**
   * Sets how calls on one of the caller's own devices are decided (H-13): a mode preset, or
   * a policy risk by risk. Needs a recent sign-in. Error: NotFound for an unknown device or
   * one the caller doesn't own (a device shared with the caller is its owner's to set).
   */
  "device.setPolicy": request(
    z.union([
      z.object({ deviceId: DeviceId, mode: ApprovalModeInput }),
      z.object({ deviceId: DeviceId, policy: DevicePolicy }),
    ]),
    z.object({ device: Device }),
  ),
  /**
   * Marks one of the caller's own devices as for bots only (SB-05, T4.25): the owner
   * works on it through bots, so a command that asks for root on the host (`sudo`, `doas`,
   * `pkexec`, `su`) runs there without asking. On every other device such a command asks a
   * person, every time. Needs a recent sign-in. Error: NotFound for an unknown device or
   * one the caller doesn't own (a shared one is its owner's to set).
   */
  "device.setBotOnly": request(
    z.object({ deviceId: DeviceId, botOnly: z.boolean() }),
    z.object({ device: Device }),
  ),
  /**
   * Shares one of the caller's own devices with another user of this Hub, or stops sharing
   * it (H-13). A user it is shared with can target it from their runs, under its owner's
   * policy, and can't change it. Needs a recent sign-in. Errors: NotFound (as above),
   * InvalidParams for the caller themself or an unknown or disabled user (alike).
   */
  "device.share": request(
    z.object({
      deviceId: DeviceId,
      targetUserId: UserId,
      shared: z.boolean(),
      level: DeviceShareLevel.optional(),
      scope: DeviceShareScope.optional(),
      allowedFolders: z
        .array(DeviceShareFolder)
        .max(DEVICE_SHARE_LIMITS.maxFolders)
        .nullable()
        .optional(),
    }),
    z.object({ device: Device }),
  ),
  /** Lists active shares on the caller's owned device(s) and enabled Hub recipients. */
  "device.share.list": request(DeviceShareListParams, DeviceShareListResult),
  /** Creates or updates a device share (Read-only or Trusted, whole device or specific folders). */
  "device.share.upsert": request(
    DeviceShareUpsertParams,
    z.object({ share: DeviceShareView, device: Device }),
  ),
  /** Revokes one device share immediately by id. Owner only. */
  "device.share.remove": request(
    DeviceShareRemoveParams,
    z.object({ removed: z.boolean(), device: Device.optional() }),
  ),
  /** DF-24: only the authenticated caller's avatar can change (INV-04). */
  "user.setAvatar": request(
    z.strictObject({ avatar: Avatar }),
    z.object({ user: User }),
  ),
  /**
   * The caller's approval mode (H-13). It is applied to every device the caller owns, then
   * each can be set on its own with `device.setPolicy`; new devices and the Hub's own tools
   * follow it. Requires an active session.
   */
  "user.setApprovalMode": request(
    z.object({ mode: ApprovalModeInput }),
    z.object({ user: User, devices: z.array(Device).max(LIMITS.list) }),
  ),
  /**
   * Security and Approvals (decisions.md 2026-12-16): the caller's canonical approval
   * settings. `defaultMode` is their account-wide mode (absent: Auto); `overrides` are the
   * per-bot, per-device modes they chose for bots with full system access; `bots` are their
   * own non-archived bots and `devices` the non-revoked devices they can reach, so a client
   * can draw the matrix without other calls. Requires an active session.
   */
  "approval.settings.get": request(
    z.object({}).strict(),
    z.object({
      defaultMode: ApprovalMode,
      overrides: z.array(BotDeviceApprovalOverride).max(LIMITS.list * 64),
      bots: z.array(ApprovalSettingsBot).max(LIMITS.list * 4),
      devices: z.array(ApprovalSettingsDevice).max(LIMITS.list * 4),
    }),
  ),
  /**
   * Security and Approvals: sets (or with `mode: null` clears, back to the default) the
   * approval mode of one of the caller's own bots on one device they can reach. It applies
   * while the bot has full system access; scoped-folder and sandboxed bots always run in
   * Yolo. Emits `approval.botDeviceMode.changed` to the caller's clients and is audited.
   * Requires an active session. Error: NotFound for a bot or device the caller can't use.
   */
  "approval.setBotDeviceMode": request(
    z
      .object({
        botId: BotId,
        deviceId: DeviceId,
        mode: ApprovalModeInput.nullable(),
      })
      .strict(),
    z.object({
      botId: BotId,
      deviceId: DeviceId,
      mode: ApprovalMode.nullable(),
      overrides: z.array(BotDeviceApprovalOverride).max(LIMITS.list * 64),
    }),
  ),
  /**
   * Ends every LLM proxy token one of the caller's own devices issued so far (H-18), without
   * unpairing it: for a token that leaked. The device can mint new ones. `revoked` is false
   * for an unknown device or one the caller doesn't own.
   */
  "device.revokeProxyTokens": request(
    z.object({ deviceId: DeviceId }),
    z.object({ revoked: z.boolean() }),
  ),
  /**
   * RD-02: this device's desktop side: whether its node found podman or Docker, and the
   * boxes it holds (state, pull progress, last use). Owner-only; a device shared with the
   * caller is its owner's, so it answers NotFound exactly like an unknown id (INV-04).
   */
  "desktop.list": request(
    z.object({ deviceId: DeviceId }),
    z.object({ desktop: DesktopDeviceView }),
  ),
  /**
   * RD-02: starts a desktop box on the caller's own device, or returns the one already
   * running. The node pulls the pinned image first (3.75 GB the first time); progress
   * arrives as `desktop.updated` events. Owner-only; `Confirm` guards nothing here because
   * starting is not destructive — a pulled image is reused.
   */
  "desktop.start": request(
    z.object({ deviceId: DeviceId }),
    z.object({ desktop: DesktopDeviceView }),
  ),
  /** RD-02: stops a box. Its named volume stays, so a login inside it survives. */
  "desktop.stop": request(
    z.object({ deviceId: DeviceId, boxId: DesktopBoxId }),
    z.object({ desktop: DesktopDeviceView }),
  ),
  /**
   * RD-02: removes a box's container **and its named volume**: anything logged in inside
   * it is gone. `confirm: true` is the caller's deliberate second step.
   */
  "desktop.delete": request(
    z.object({
      deviceId: DeviceId,
      boxId: DesktopBoxId,
      confirm: z.literal(true),
    }),
    z.object({ desktop: DesktopDeviceView }),
  ),
  /**
   * What the caller's devices spent through the LLM proxy (H-18), per UTC day with any use,
   * newest first, and their daily token budget (null: none). The owner may ask about another
   * user; for anyone else another user is NotFound.
   */
  "usage.get": request(
    z.object({
      targetUserId: UserId.optional(),
      days: z.number().int().min(1).max(31).default(7),
    }),
    z.object({
      days: z
        .array(
          z.object({
            day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            requests: z.number().int().nonnegative(),
            inputTokens: z.number().int().nonnegative(),
            outputTokens: z.number().int().nonnegative(),
          }),
        )
        .max(31),
      dailyTokens: z.number().int().nonnegative().nullable(),
    }),
  ),
  /**
   * A user's daily LLM proxy token budget; null removes it. Owner only (Forbidden for anyone
   * else), and needs a recent sign-in.
   */
  "usage.setBudget": request(
    z.object({
      targetUserId: UserId,
      dailyTokens: z.number().int().min(0).max(1e12).nullable(),
    }),
    z.object({ dailyTokens: z.number().int().nonnegative().nullable() }),
  ),
  /**
   * The caller's own audit log, newest first (H-14). Never another user's rows, and never
   * the arguments or `detail`: the user comes from the connection, not from a parameter.
   * `since` and `until` are inclusive, in epoch ms. `beforeId` pages: pass the last id seen.
   * `botId` and `kind` narrow it to one bot's activity (SB-07).
   */
  "audit.list": request(
    z.object({
      botId: BotId.optional(),
      kind: AuditText.optional(),
      runId: RunId.optional(),
      deviceId: DeviceId.optional(),
      tool: ToolName.optional(),
      since: Timestamp.optional(),
      until: Timestamp.optional(),
      beforeId: z.number().int().positive().optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    z.object({ entries: z.array(AuditEntry).max(500) }),
  ),
  /**
   * The caller's memory writes waiting for a decision (SEC-25), oldest first. Only their own:
   * the user comes from the connection.
   */
  "memory.pending": request(
    z.object({}),
    z.object({ writes: z.array(PendingMemoryWrite).max(LIMITS.list) }),
  ),
  /**
   * Save a pending memory write, as the run would have. Errors: NotFound (unknown or someone
   * else's id, or a bot the caller can no longer use), Conflict (a replace or remove whose
   * note changed or went since it was staged; the write stays pending until rejected),
   * InvalidParams (the memory is full, or the text fails the injection scan).
   */
  "memory.approve": request(
    z.object({ id: MemoryWriteId }),
    z.object({ approved: z.literal(true) }),
  ),
  /** Drop a pending memory write. `rejected` is false for an unknown or someone else's id. */
  "memory.reject": request(
    z.object({ id: MemoryWriteId }),
    z.object({ rejected: z.boolean() }),
  ),
  /** The caller's skill proposals waiting for a decision (H-42), newest first. */
  "skill.proposals": request(
    z.object({}),
    z.object({ proposals: z.array(SkillProposal).max(LIMITS.list) }),
  ),
  /**
   * Install a proposal (H-42): a new skill, enabled on the bot whose run proposed it, or a
   * refinement replacing the learned skill's SKILL.md. `hash` must be the proposal's, so what
   * was reviewed is exactly what lands. Hub owner only; needs a recent sign-in (H-10).
   * Errors: NotFound (unknown or someone else's id), InvalidParams (hash), Conflict (the
   * name is taken, or the skill changed since the refinement was proposed).
   */
  "skill.approveProposal": request(
    z.object({
      proposalId: SkillProposalId,
      hash: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    z.object({ name: SkillName }),
  ),
  /** Drop a proposal. `rejected` is false for an unknown or someone else's id. */
  "skill.rejectProposal": request(
    z.object({ proposalId: SkillProposalId }),
    z.object({ rejected: z.boolean() }),
  ),
  /**
   * The curator's proposals waiting for a decision (K-03): merges that would fold duplicate or
   * overlapping skills into one, and removals of redundant ones. Nothing is merged or deleted
   * until the owner approves the exact text.
   */
  "skill.curatorProposals": request(
    z.object({}),
    z.object({ proposals: z.array(SkillCuratorProposal).max(LIMITS.list) }),
  ),
  /**
   * Apply a curator proposal (K-03): a merge writes the proposed SKILL.md as one skill and
   * takes the folded ones away; a removal deletes one skill. Both are hash-bound, so what was
   * reviewed is exactly what lands. Hub owner only; needs a recent sign-in (H-10).
   * Errors: NotFound (unknown or someone else's id), Forbidden (not the owner), InvalidParams
   * (hash), Conflict (a skill changed or is gone since the proposal was made, or one it would
   * take away is now pinned, disabled or outside the owner's opt-ins).
   */
  "skill.approveCuratorProposal": request(
    z.object({
      proposalId: SkillCuratorProposalId,
      hash: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    z.object({ applied: z.array(SkillName).max(LIMITS.list) }),
  ),
  /** Drop a curator proposal. `rejected` is false for an unknown or someone else's id. */
  "skill.rejectCuratorProposal": request(
    z.object({ proposalId: SkillCuratorProposalId }),
    z.object({ rejected: z.boolean() }),
  ),
  /**
   * What the curator sees: every installed skill with its use, and the settings in force
   * (K-03). Hub owner only.
   */
  "skill.curatorStatus": request(
    z.object({}),
    z.object({
      skills: z.array(SkillCuratorEntry).max(LIMITS.list),
      config: SkillCuratorConfig,
    }),
  ),
  /**
   * Pin or unpin a skill (K-03). A pinned skill is never disabled, merged or removed.
   * Hub owner only; needs a recent sign-in (H-10).
   */
  "skill.setSkillPinned": request(
    z.object({
      name: SkillName,
      pinned: z.boolean(),
    }),
    z.object({ entry: SkillCuratorEntry }),
  ),
  /**
   * Bring a skill the curator disabled back (K-03): it is re-enabled on the bots it was taken
   * from. Its files were never touched. Hub owner only.
   */
  "skill.restoreSkill": request(
    z.object({
      name: SkillName,
    }),
    z.object({ entry: SkillCuratorEntry }),
  ),
  /**
   * Change the curator's settings (K-03). Hub owner only; needs a recent sign-in (H-10).
   */
  "skill.setCuratorConfig": request(
    z.object({
      config: SkillCuratorConfig,
    }),
    z.object({ config: SkillCuratorConfig }),
  ),
  /**
   * The caller's routines (H-30), soonest next run first; paused ones last. Each run of one
   * is an ordinary run in its conversation (`trigger: "routine"`, `routineId`), so its
   * messages, trace and status arrive as the usual events.
   */
  "routine.list": request(
    z.object({}),
    z.object({ routines: z.array(Routine).max(ROUTINE_MAX_PER_USER) }),
  ),
  /**
   * A routine on a bot the caller can use. InvalidParams names the field: a cron the Hub
   * can't read or that runs more often than every 5 minutes, an unknown timezone, a
   * conversation that isn't with that bot. NotFound for a bot or conversation the caller
   * can't see; Conflict past the per-user cap.
   */
  "routine.create": request(RoutineFields, z.object({ routine: Routine })),
  /** Edit, pause (`enabled: false`) or resume the caller's routine; omitted fields stay. */
  "routine.update": request(
    z.object({
      routineId: RoutineId,
      title: RoutineFields.shape.title.optional(),
      prompt: RoutineFields.shape.prompt.optional(),
      cron: RoutineFields.shape.cron.optional(),
      timezone: RoutineFields.shape.timezone.optional(),
      enabled: z.boolean().optional(),
    }),
    z.object({ routine: Routine }),
  ),
  /** `deleted` is false for an unknown or someone else's id. Its past runs stay. */
  "routine.delete": request(
    z.object({ routineId: RoutineId }),
    z.object({ deleted: z.boolean() }),
  ),
  /** Start one run without advancing its cron schedule. */
  "routine.runNow": request(
    z.object({ routineId: RoutineId }),
    z.object({ runId: RunId, conversationId: ConversationId }),
  ),
  /** A routine's history: its latest runs, newest first. NotFound for someone else's. */
  "routine.runs": request(
    z.object({
      routineId: RoutineId,
      limit: z.number().int().min(1).max(100).optional(),
    }),
    z.object({ runs: z.array(Run).max(100) }),
  ),
  /**
   * Multi-user rooms the caller is an active member of, most recently active first.
   * Each row carries the ToS governance (effective turn mode) and how many bot turns wait
   * for the caller's approval.
   */
  "room.list": request(
    z.object({}),
    z.object({ rooms: z.array(RoomSummary).max(200) }),
  ),
  /** One room with members, bots, governance and recent transcript. NotFound unless the caller is an active member. */
  "room.get": request(
    z.object({
      roomId: RoomId,
      messageLimit: z.number().int().min(1).max(500).optional(),
    }),
    z.object({ detail: RoomDetail }),
  ),
  /**
   * Create a room (the caller becomes its owner). Optionally invite Hub users and attach
   * the caller's OWN bots. `autonomous_api` is refused (Conflict) while any attached bot
   * runs on a personal subscription brain.
   */
  "room.create": request(
    z.object({
      title: RoomTitle,
      turnPolicy: RoomTurnPolicy.optional(),
      maxAutonomousHops: RoomMaxHops.optional(),
      memberUserIds: z.array(UserId).max(ROOM_MAX_MEMBERS).optional(),
      botIds: z.array(BotId).max(ROOM_MAX_BOTS).optional(),
    }),
    z.object({ detail: RoomDetail }),
  ),
  /** Room owner only: change title, turn policy, hop cap or archive. */
  "room.update": request(
    z.object({
      roomId: RoomId,
      title: RoomTitle.optional(),
      turnPolicy: RoomTurnPolicy.optional(),
      maxAutonomousHops: RoomMaxHops.optional(),
      status: RoomStatus.optional(),
    }),
    z.object({ snapshot: RoomSnapshot }),
  ),
  /** Room owner only: add a Hub user to the room. */
  "room.member.add": request(
    z.object({ roomId: RoomId, userId: UserId }),
    z.object({ snapshot: RoomSnapshot }),
  ),
  /** Room owner removes anyone; a member may remove only themselves. Their bots leave too. */
  "room.member.remove": request(
    z.object({ roomId: RoomId, userId: UserId }),
    z.object({ ok: z.literal(true) }),
  ),
  /** Attach one of the CALLER'S OWN bots. A bot owned by someone else is refused (Forbidden). */
  "room.bot.add": request(
    z.object({ roomId: RoomId, botId: BotId }),
    z.object({ snapshot: RoomSnapshot }),
  ),
  /** The bot's owner or the room owner detaches a bot and cancels its open turns. */
  "room.bot.remove": request(
    z.object({ roomId: RoomId, botId: BotId }),
    z.object({ snapshot: RoomSnapshot }),
  ),
  /**
   * Post a message. With `targetBotId` it also asks that bot to take a turn (same rules as
   * `room.turn.request`). A message from a person resets the autonomous hop counter.
   */
  "room.message.send": request(
    z.object({
      roomId: RoomId,
      text: z.string().trim().min(1).max(ROOM_USER_MESSAGE_MAX),
      targetBotId: BotId.optional(),
    }),
    z.object({
      message: RoomMessage,
      turn: RoomTurn.optional(),
    }),
  ),
  /**
   * Ask one room bot to respond. Another user's bot (or any bot in a room with a personal
   * subscription brain) gets a `pending_owner` turn only ITS owner can approve.
   */
  "room.turn.request": request(
    z.object({
      roomId: RoomId,
      botId: BotId,
      note: z.string().trim().max(500).optional(),
    }),
    z.object({ turn: RoomTurn }),
  ),
  /** Only the target bot's OWNER: run that bot's pending turn on the owner's own brain. */
  "room.turn.approve": request(
    z.object({ turnId: RoomTurnId }),
    z.object({ turn: RoomTurn }),
  ),
  /** Only the target bot's OWNER: decline a pending turn. */
  "room.turn.decline": request(
    z.object({ turnId: RoomTurnId }),
    z.object({ turn: RoomTurn }),
  ),
  /** The room owner or the target bot's owner stops a turn (and halts an autonomous chain). */
  "room.turn.cancel": request(
    z.object({ turnId: RoomTurnId }),
    z.object({ turn: RoomTurn }),
  ),
  /**
   * Lists the caller's scheduled one-shot bot follow-ups, soonest `runAt` first.
   */
  "followup.list": request(
    z.object({ botId: BotId.optional() }),
    z.object({ followups: z.array(BotFollowup).max(FOLLOWUP_MAX_PER_USER) }),
  ),
  /**
   * Cancels a pending follow-up owned by the caller.
   */
  "followup.cancel": request(
    z.object({ followupId: FollowupId }),
    z.object({ cancelled: z.boolean() }),
  ),
  "registry.list": request(
    z.object({}),
    z.object({ entries: z.array(RegistryEntryView).max(LIMITS.list) }),
  ),
  /**
   * Install a registry entry (H-52): a bundled skill is already on disk, so this only
   * confirms it; a git skill is cloned, checked against the index pin, and pinned in the
   * skills lock like any other install (SEC-24). Hub owner only; needs a recent sign-in.
   * Errors: NotFound (unknown name), Forbidden (not the owner), Conflict (what was
   * fetched does not match the index entry), Internal (the fetch failed).
   */
  "registry.install": request(
    z.object({ name: SkillName }),
    z.object({ name: SkillName }),
  ),
  /**
   * The MCP servers seen on one of the caller's own devices (SEC-41), with each tool's pin.
   * Descriptions are the servers' text: render them as text. Error: NotFound for a device the
   * caller doesn't own (a device shared with them is its owner's to review).
   */
  "mcp.list": request(
    z.object({ deviceId: DeviceId }),
    z.object({ servers: z.array(McpServerView).max(64) }),
  ),
  /**
   * One MCP tool's whole definition on one of the caller's own devices (SEC-41): the
   * approved spec and the pending one, as a model would be shown them, so the owner can
   * compare all of what the hash covers before `mcp.approve` (`mcp.list` cuts descriptions).
   * Either is null when there is none. The server's text: render it as text. Error:
   * NotFound for an unknown tool or a device the caller doesn't own (alike).
   */
  "mcp.tool": request(
    z.object({ deviceId: DeviceId, tool: ToolName }),
    z.object({
      approved: ToolSpec.nullable(),
      pending: ToolSpec.nullable(),
    }),
  ),
  /**
   * Approves a new or changed MCP tool on one of the caller's own devices, if `hash` is the
   * pending one shown. Needs a recent sign-in. `approved` is false for an unknown tool or
   * device, one the caller doesn't own, or a hash that is no longer the pending one (alike).
   */
  "mcp.approve": request(
    z.object({ deviceId: DeviceId, tool: ToolName, hash: ArgsHash }),
    z.object({ approved: z.boolean() }),
  ),
  /**
   * Sets how one MCP server on one of the caller's own devices is handled. Needs a recent
   * sign-in. Error: NotFound for a server the Hub hasn't seen on that device, or a device the
   * caller doesn't own (alike).
   */
  "mcp.setServer": request(
    z.object({
      deviceId: DeviceId,
      server: McpServerName,
      mode: McpServerMode,
    }),
    z.object({ server: McpServerView }),
  ),
  /**
   * The Hub's VAPID public key (H-31), base64url of its 65-byte point: the
   * `applicationServerKey` a client passes to `pushManager.subscribe`. The Hub speaks only
   * standard Web Push (RFC 8030/8291/8292, S-07), the same for browsers, PWAs and
   * UnifiedPush distributors.
   */
  "push.config": request(
    z.object({}),
    z.object({ publicKey: z.string().regex(/^[A-Za-z0-9_-]{87}$/) }),
  ),
  /**
   * Registers this browser or distributor for wake-ups (H-31). Content-free by default;
   * `content: "summary"` asks for privacy-safe structured metadata; `content: "preview"`
   * asks for the bot's name and a cleaned preview (AA-03). Bound to the authenticated
   * user and session; a revoked session stops being woken. The same endpoint again (a
   * re-subscribe) replaces its keys and content mode.
   */
  "push.subscribe": request(
    PushSubscribeParams,
    z.object({ subscriptionId: PushSubscriptionId }),
  ),
  /** Stops waking this endpoint. `removed` is false if the caller had none. */
  "push.unsubscribe": request(
    z.object({ endpoint: PushSubscribeParams.shape.endpoint }),
    z.object({ removed: z.boolean() }),
  ),
  /** Reads the signed-in user's per-category push notification preferences. */
  "push.preferences.get": request(
    z.object({}),
    z.object({ preferences: NotificationPreferences }),
  ),
  /** Updates one or more of the signed-in user's push notification categories. */
  "push.preferences.set": request(
    NotificationPreferencesPatch,
    z.object({ preferences: NotificationPreferences }),
  ),
  /**
   * Marks a conversation as read / viewed in the foreground and broadcasts a targeted
   * `notifications.cleared` event to all of the caller's connected sessions (including
   * background Android clients) so matching notifications clear automatically across devices.
   * Idempotent: repeated calls with no new conversation activity are a quiet no-op.
   */
  "conversation.read": request(
    z.object({ conversationId: ConversationId }),
    z.object({ ok: z.literal(true), cleared: z.boolean() }),
  ),
  /** Reads the signed-in user's UI appearance preferences (color scheme & mode). */
  "user.preferences.get": request(
    z.object({}),
    z.object({ preferences: UiPreferences }),
  ),
  /** Updates one or more of the signed-in user's UI appearance preferences. */
  "user.preferences.set": request(
    UiPreferencesPatch,
    z.object({ preferences: UiPreferences }),
  ),
  // Tasks: background task threads run asynchronously by bots using their
  // configured brain. Owner-only (INV-03/H-60); a member gets Forbidden before
  // any lookup.
  /** Lists the owner's background tasks, working tasks first then newest updated. */
  "task.list": request(
    z.object({
      state: TaskState.optional(),
      botId: BotId.optional(),
    }),
    z.object({ tasks: z.array(Task) }),
  ),
  /** Reads one background task. NotFound for an unknown or other user's task. */
  "task.get": request(z.object({ taskId: TaskId }), z.object({ task: Task })),
  /** Creates a background task and runs it now (or schedules it for `scheduledAt`). */
  "task.create": request(
    z.object({
      title: modelTextLine(TASK_TITLE_MAX).optional(),
      prompt: taskProse(TASK_PROMPT_MAX),
      botId: BotId,
      sourceConversationId: ConversationId.optional(),
      scheduledAt: Timestamp.optional(),
      lane: TaskLane.optional(),
      brainOverride: BotBrain.optional(),
    }),
    z.object({ task: Task }),
  ),
  /** Renames a task, marks it working/settled, sets a settled outcome, changes its lane, or updates a pending scheduled timestamp. */
  "task.update": request(
    z.object({
      taskId: TaskId,
      title: modelTextLine(TASK_TITLE_MAX).optional(),
      state: TaskState.optional(),
      outcome: TaskOutcome.optional(),
      scheduledAt: Timestamp.nullable().optional(),
      lane: TaskLane.optional(),
    }),
    z.object({ task: Task }),
  ),
  /** Hands a task thread off to another bot (reassigns lead bot and runs if active/noted). */
  "task.handoff": request(
    z.object({
      taskId: TaskId,
      botId: BotId,
      note: taskProse(TASK_NOTE_MAX).optional(),
    }),
    z.object({ task: Task }),
  ),
  /** Starts or triggers a task immediately (clearing any pending future schedule). */
  "task.run": request(
    z.object({
      taskId: TaskId,
      prompt: taskProse(TASK_PROMPT_MAX).optional(),
    }),
    z.object({ task: Task }),
  ),
  /** Deletes a task and its dedicated task conversation thread. */
  "task.delete": request(
    z.object({ taskId: TaskId }),
    z.object({ ok: z.literal(true), taskId: TaskId }),
  ),
  /**
   * H-85: the Hub's own liveness. `lastBeatAt` moves every minute while the Hub runs;
   * `downtime` is the gap before this boot's first beat (null when there was none, or it
   * was shorter than twice the interval). The screen shows the gap, never a guess.
   */
  "hub.status": request(
    z.object({}),
    z.object({
      startedAt: Timestamp,
      lastBeatAt: Timestamp,
      intervalMs: z.number().int().positive(),
      downtime: z
        .object({
          from: Timestamp,
          to: Timestamp,
          ms: z.number().int().positive(),
        })
        .nullable(),
    }),
  ),
  /** DF-65: the feature switches and `runtimeSandbox`. Any signed-in user may read them. */
  "hub.settings.get": request(z.object({}), HubSettings),
  /**
   * DF-65: sets one of them. Owner only (Forbidden otherwise), and a recent sign-in (step-up).
   * Returns every value after the change.
   */
  "hub.settings.set": request(
    z.object({ key: HubSettingKey, value: z.boolean() }),
    HubSettings,
  ),
  /**
   * RF-14: redacted resolved configuration with provenance (`env | settings | default`)
   * and layer (`bootstrap | runtime`). Owner only (Forbidden otherwise). Never returns
   * secret values.
   */
  "hub.config.get": request(z.object({}), HubConfigDiagnostics),
  /**
   * RF-14: sets or resets (`value: null`) one Layer 2 runtime policy setting in SQLite.
   * Layer 1 bootstrap / secret keys are rejected by schema and handler. Owner only
   * (Forbidden otherwise) and requires recent sign-in (step-up). Returns fresh redacted
   * diagnostics.
   */
  "hub.config.set": request(
    z.object({ key: RuntimeConfigKey, value: ConfigSettingValue }),
    HubConfigDiagnostics,
  ),
  /** Live Hub Sandbox Runtime Host status and container-capable candidate devices (owner only). */
  "sandbox.host.status": request(z.object({}), SandboxHostStatus),
  /** Current Hub software update state (owner only). */
  "hub.update.status": request(z.object({}), HubUpdateStatus),
  /** Starts an immediate Hub software update scan (owner only). */
  "hub.update.check": request(z.object({}), HubUpdateStatus),
  /** Requests the host updater to apply the available Hub update (owner only, step-up). */
  "hub.update.apply": request(
    z.object({ version: modelTextLine(128).optional() }),
    HubUpdateStatus,
  ),
  /** Dismisses the prompt for the currently available Hub update (owner only). */
  "hub.update.dismiss": request(
    z.object({ version: modelTextLine(128).optional() }),
    HubUpdateStatus,
  ),
  ping: Ping,
} as const;

export const HubToClient = {
  event: notification(Event),
  /**
   * RD-01: one live-view frame, only to the connection that opened the session. Ephemeral:
   * a late frame is worthless, so it is never retried or logged.
   */
  "takeover.frame": notification(TakeoverFrame),
  /** Ephemeral live screen preview frame forwarded only to authorized owner watchers. */
  "screen.preview.frame": notification(ScreenPreviewClientFrame),
  /** RD-01: the session this connection was watching is over (or another took over). */
  "takeover.ended": notification(
    z.object({ helpId: BrowserHelpId, reason: TakeoverEndReason }),
  ),
  ping: Ping,
} as const;

/**
 * Methods a connection may send before `*.auth` succeeds. `device.register`, `device.poll` and `device.enroll` are *only* valid then:
 * an authenticated device has nothing to pair, and the Hub refuses them after auth.
 */
export const PRE_AUTH_METHODS = {
  node: [
    "node.hello",
    "node.auth",
    "device.register",
    "device.poll",
    "device.enrollKey",
    "device.enroll",
    "ping",
  ] as readonly (keyof typeof NodeToHub)[],
  client: [
    "client.hello",
    "client.auth",
    "ping",
  ] as readonly (keyof typeof ClientToHub)[],
};
