import type {
  ApprovalId,
  BotGatewayId,
  GatewayConnectionStatus,
  GatewayCredentialsInput,
  GatewayPlatform,
  GatewayPlatformConfig,
} from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import type { PinnedFetch } from "../net/egress.ts";
import type { Lookup } from "../providers/hosts.ts";

export const MAX_GATEWAY_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_GATEWAY_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_GATEWAY_TEXT_CHARS = 16_000;

export interface GatewayInboundAttachment {
  name: string;
  declaredMimeType?: string | undefined;
  isVoiceNote?: boolean | undefined;
  sizeHint?: number | undefined;
  download: (signal: AbortSignal) => Promise<Uint8Array>;
}

export interface GatewayInboundContextMessage {
  /** Immutable platform sender ID when known; omit for anonymous/channel/unknown authors. */
  senderId?: string | undefined;
  senderLabel?: string | undefined;
  /** True when the context message was authored by this bot itself. */
  isBot?: boolean | undefined;
  text: string;
}

export interface GatewayInboundMessage {
  kind: "message";
  externalEventId: string;
  externalMessageId: string;
  externalChatId: string;
  /** Empty string `""` for main chat/DM; forum `message_thread_id`, Slack `thread_ts`, Discord thread ID, or Matrix root event ID when threaded. */
  externalThreadId: string;
  chatKind: "dm" | "group";
  chatTitle?: string | undefined;
  senderId: string;
  senderLabel?: string | undefined;
  text: string;
  mentionedBot: boolean;
  repliedToBot: boolean;
  replyToExternalMessageId?: string | undefined;
  /** Optional prior/quoted context messages included alongside a group turn (used for prompt context and third-party taint checks). */
  contextMessages?: readonly GatewayInboundContextMessage[] | undefined;
  attachments?: readonly GatewayInboundAttachment[] | undefined;
  timestampMs: number;
}

export interface GatewayInboundApprovalAction {
  kind: "approval_action";
  externalEventId: string;
  externalChatId: string;
  externalThreadId: string;
  senderId: string;
  senderLabel?: string | undefined;
  decision: "approve" | "deny";
  /** Present on interactive button callbacks (Telegram/Discord/Slack): `<approvalId>:<callbackMac>`. */
  approvalId?: ApprovalId | string | undefined;
  callbackMac?: string | undefined;
  /** Present on text-command replies (`approve 7H4K2P` on WhatsApp/Matrix/ntfy). */
  shortCode?: string | undefined;
  /** Adapter-specific handle to acknowledge/toast the click immediately. */
  ack?: ((toastText: string) => Promise<void>) | undefined;
}

export type GatewayInboundEvent =
  | GatewayInboundMessage
  | GatewayInboundApprovalAction;

export interface GatewayOutboundAttachment {
  name: string;
  mediaType: string;
  bytes: Uint8Array;
}

export interface GatewayOutboundMessage {
  externalChatId: string;
  externalThreadId: string;
  replyToExternalMessageId?: string | undefined;
  text: string;
  attachments?: readonly GatewayOutboundAttachment[] | undefined;
}

export interface GatewayOutboundApprovalPrompt {
  approvalId: ApprovalId | string;
  shortCode: string;
  callbackMac: string;
  externalChatId: string;
  externalThreadId: string;
  text: string;
  expiresAt: number;
}

export interface GatewayApprovalCardUpdate {
  approvalId: ApprovalId | string;
  externalChatId: string;
  externalThreadId: string;
  externalMessageId: string;
  text: string;
  finalStatus: "approved" | "denied" | "expired" | "cancelled";
}

/** Vault-rooted AES-256-GCM encrypted key-value store passed to stateful adapters (WhatsApp). */
export interface GatewayEncryptedKvStore {
  get(category: string, ids: readonly string[]): Record<string, string>;
  set(
    entries: ReadonlyArray<{
      category: string;
      id: string;
      value: string | null;
    }>,
  ): void;
  listIds(category: string): string[];
  clear(): void;
}

export interface GatewayRuntimeContext {
  gatewayId: BotGatewayId | string;
  config: GatewayPlatformConfig;
  credentials: GatewayCredentialsInput | null;
  allowPrivateHost: boolean;
  cursor: string | null;
  authKv: GatewayEncryptedKvStore;
  logger: Logger;
  fetch?: typeof globalThis.fetch | undefined;
  pinnedFetch?: PinnedFetch | undefined;
  lookup?: Lookup | undefined;
  now: () => number;
  signal: AbortSignal;
  onInbound: (event: GatewayInboundEvent) => Promise<void>;
  onStatus: (update: {
    status: GatewayConnectionStatus;
    accountLabel?: string | null | undefined;
    error?: string | null | undefined;
  }) => void;
  onQr: (qrRawText: string | null, ttlMs?: number) => void;
  onSaveCursor: (cursor: string) => void;
}

export interface GatewaySessionHandle {
  sendMessage(
    msg: GatewayOutboundMessage,
    signal: AbortSignal,
  ): Promise<{ externalMessageId?: string | undefined }>;
  sendTyping?(
    chatId: string,
    threadId: string,
    signal: AbortSignal,
  ): Promise<void>;
  sendApprovalPrompt(
    prompt: GatewayOutboundApprovalPrompt,
    signal: AbortSignal,
  ): Promise<{ externalMessageId?: string | undefined }>;
  updateApprovalPrompt?(
    update: GatewayApprovalCardUpdate,
    signal: AbortSignal,
  ): Promise<void>;
  close(): Promise<void>;
}

export interface GatewayAdapter {
  readonly platform: GatewayPlatform;
  testConnection(input: {
    config: GatewayPlatformConfig;
    credentials: GatewayCredentialsInput | null;
    allowPrivateHost: boolean;
    authKv?: GatewayEncryptedKvStore | undefined;
    fetch?: typeof globalThis.fetch | undefined;
    pinnedFetch?: PinnedFetch | undefined;
    lookup?: Lookup | undefined;
    signal: AbortSignal;
  }): Promise<{ accountLabel: string | null }>;
  connect(ctx: GatewayRuntimeContext): Promise<GatewaySessionHandle>;
}

export type GatewayAdapterRegistry = ReadonlyMap<
  GatewayPlatform,
  GatewayAdapter
>;
