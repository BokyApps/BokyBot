/**
 * Per-Bot Messaging Gateways runtime manager:
 * supervised outbound sessions, fail-closed allowlists, tainted multimodal runs,
 * and live event sync (`run.finished`, `approval.requested`, `approval.resolved`).
 */
import { randomBytes as cryptoRandomBytes } from "node:crypto";
import {
  type AttachmentId,
  type Bot,
  type BotGatewayId,
  type BotGatewayView,
  type BotId,
  classifyBotTosSharingRisk,
  ErrorCode,
  type Event,
  formatTosBanRiskMessage,
  type GatewayBlockedReason,
  type GatewayConnectionStatus,
  RpcError,
  TOS_BAN_RISK_ERROR_CODE,
  type TosBanRiskErrorData,
  type UserId,
} from "@bokybot/protocol";
import type { AgentLoop } from "../agent/runs/types.ts";
import type { AttachmentStore } from "../attachments/store.ts";
import type { createCapabilities } from "../capabilities/service.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { PinnedFetch } from "../net/egress.ts";
import type { AudioInputCapability } from "../providers/audio.ts";
import type { Lookup } from "../providers/hosts.ts";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/index.ts";
import type { Vault } from "../vault/index.ts";
import {
  createGatewayApprovalBridge,
  parseApprovalCommandText,
} from "./approvals-bridge.ts";
import {
  createWhatsAppAuthKv,
  extractGatewaySecrets,
  openGatewayCredentials,
  shredGatewayVaultRef,
} from "./credentials.ts";
import { createGatewayRpcMethods } from "./routes.ts";
import {
  cleanOneLine,
  createGatewayEventGuard,
  createGatewayQrCache,
  createGatewayRateLimiter,
  deliverSafeGatewayMessage,
  evaluateInboundAccess,
  isAuthorizedApprover,
  isProactiveTargetAllowed,
  normalizeGatewaySenderId,
  scrubGatewayOutbound,
} from "./security.ts";
import { createGatewaySessionSupervisor } from "./session-supervisor.ts";
import {
  type GatewayRow,
  type GatewayStore,
  gatewayStore,
  gatewayViewOf,
  parseGatewayGroups,
  parseGatewayStringList,
  resolveOrCreateGatewayConversation,
} from "./store.ts";
import { createGatewayTurnRunner } from "./turn-runner.ts";
import type {
  GatewayAdapterRegistry,
  GatewayInboundEvent,
  GatewayInboundMessage,
  GatewayOutboundAttachment,
} from "./types.ts";

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const STABLE_UPTIME_MS = 60_000;
const OUTBOUND_SEND_TIMEOUT_MS = 30_000;
const DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const DEDUPE_PRUNE_EVERY = 100;

export type GatewayDispatch = (
  userId: UserId,
  method: string,
  params: Record<string, unknown>,
  session?: string,
) => Promise<unknown>;

export type GatewayCapabilities = Pick<
  ReturnType<typeof createCapabilities>,
  "resolve" | "run"
>;

export interface GatewayAudioRouting {
  resolveCapability: (
    userId: UserId,
    bot: Bot,
  ) => Promise<AudioInputCapability> | AudioInputCapability;
  cacheTranscript?: (
    userId: UserId,
    attachmentId: AttachmentId,
    text: string,
  ) => void;
}

export interface GatewayManagerOptions {
  storage: Pick<
    Storage,
    | "db"
    | "bots"
    | "conversations"
    | "messages"
    | "runs"
    | "users"
    | "approvals"
  > &
    Partial<Pick<Storage, "providers" | "modelPresets">>;
  runtimeAuthMode?: (
    runtimeId: string,
  ) => "subscription" | "api-key" | undefined;
  stream: Pick<EventStream, "commit">;
  vault: Pick<Vault, "put" | "replace" | "get" | "delete" | "has">;
  attachments?: Pick<AttachmentStore, "saveUpload" | "read">;
  capabilities?: GatewayCapabilities;
  adapters?: GatewayAdapterRegistry;
  renderQrSvg?: (rawQrText: string) => string;
  fetch?: typeof globalThis.fetch;
  pinnedFetch?: PinnedFetch;
  lookup?: Lookup;
  logger: Logger;
  now?: () => number;
  randomBytes?: (n: number) => Uint8Array;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  stableUptimeMs?: number;
}

const notFound = () => new RpcError(ErrorCode.NotFound, "not found");

export function createGatewayManager(options: GatewayManagerOptions) {
  const { storage, stream, vault, attachments, logger } = options;
  const adapters: GatewayAdapterRegistry = options.adapters ?? new Map();
  const now = options.now ?? Date.now;
  const random = options.randomBytes ?? ((n: number) => cryptoRandomBytes(n));
  const backoffBaseMs = options.backoffBaseMs ?? BACKOFF_BASE_MS;
  const backoffMaxMs = options.backoffMaxMs ?? BACKOFF_MAX_MS;
  const stableUptimeMs = options.stableUptimeMs ?? STABLE_UPTIME_MS;

  const store: GatewayStore = gatewayStore(storage.db);
  const rateLimiter = createGatewayRateLimiter({ now });
  const guard = createGatewayEventGuard({ now });
  const qrCache = createGatewayQrCache({
    now,
    ...(options.renderQrSvg ? { renderQrSvg: options.renderQrSvg } : {}),
  });
  const hmacKey = new Uint8Array(random(32));

  let agent: Pick<AgentLoop, "send"> | undefined;
  let capabilities: GatewayCapabilities | undefined = options.capabilities;
  let audioRouting: GatewayAudioRouting | undefined;
  let dispatch: GatewayDispatch | undefined;
  let started = false;
  let closed = false;
  let dedupeClaimsSincePrune = 0;

  const pendingAsync = new Set<Promise<unknown>>();
  let supervisor!: ReturnType<typeof createGatewaySessionSupervisor>;

  const track = <T>(p: Promise<T>): Promise<T> => {
    pendingAsync.add(p);
    void p.finally(() => pendingAsync.delete(p)).catch(() => {});
    return p;
  };

  const claimDedupeWithPrune = (
    row: GatewayRow,
    externalEventId: string,
  ): boolean => {
    const claimed = guard.claimDedupe(row.id, externalEventId, () =>
      store.claimEvent(row.user_id, row.id, externalEventId, now()),
    );
    if (claimed) {
      dedupeClaimsSincePrune += 1;
      if (dedupeClaimsSincePrune >= DEDUPE_PRUNE_EVERY) {
        dedupeClaimsSincePrune = 0;
        store.pruneDedupe(row.id, now() - DEDUPE_TTL_MS);
      }
    }
    return claimed;
  };

  const ownerMayUsePrivate = (userId: UserId): boolean => {
    const u = storage.users.get(userId);
    return u?.role === "owner" && !u.disabled;
  };

  const authKvFor = (row: Pick<GatewayRow, "user_id" | "id">) =>
    createWhatsAppAuthKv({
      store,
      vault,
      userId: row.user_id,
      gatewayId: row.id,
      getVaultRef: () => store.get(row.user_id, row.id)?.vault_ref ?? null,
      setVaultRef: (ref) => {
        store.setVaultRef(row.user_id, row.id, ref, null, now());
      },
      now,
      randomBytes: random,
    });

  const scrubForRow = (row: GatewayRow, text: string): string => {
    let secrets: string[] = [];
    try {
      secrets = extractGatewaySecrets(
        openGatewayCredentials(vault, row.user_id, row.platform, row.vault_ref),
      );
    } catch {
      secrets = [];
    }
    return scrubGatewayOutbound(logger, text, secrets);
  };

  const restingStatusOf = (row: GatewayRow): GatewayConnectionStatus =>
    row.enabled === 1 && row.last_error ? "error" : "disconnected";

  const viewOf = (row: GatewayRow): BotGatewayView => {
    const active = supervisor.get(row.id);
    const qr = qrCache.get(row.id);
    return gatewayViewOf(store, row, {
      status: active?.status ?? restingStatusOf(row),
      lastError: active ? active.lastError : row.last_error,
      qrAvailable: qr !== null && qr.dataUrl !== null,
      qrUpdatedAt: qr?.updatedAt ?? null,
      qrExpiresAt: qr?.expiresAt ?? null,
    });
  };

  const emitChanged = (row: GatewayRow): void => {
    const gateway = viewOf(row);
    stream.commit((emit) => {
      emit(row.user_id, { type: "gateway.changed", data: { gateway } });
    });
  };

  const ownGateway = (userId: UserId, id: BotGatewayId): GatewayRow => {
    const row = store.get(userId, id);
    if (!row) throw notFound();
    return row;
  };

  const ownBot = (userId: UserId, botId: BotId): Bot => {
    const bot = storage.bots.get(userId, botId);
    if (!bot || bot.userId !== userId || bot.archivedAt !== undefined) {
      throw notFound();
    }
    return bot;
  };

  const checkPrivateHost = (userId: UserId, allow?: boolean): void => {
    if (allow === true && !ownerMayUsePrivate(userId)) {
      throw new RpcError(
        ErrorCode.Forbidden,
        "only the owner may allow private gateway hosts",
      );
    }
  };

  const recordBlocked = (
    row: GatewayRow,
    input: {
      senderId: string;
      senderLabel?: string;
      externalChatId: string;
      chatLabel?: string;
      chatKind: "dm" | "group";
      reason: GatewayBlockedReason;
    },
  ): void => {
    if (
      !guard.allowBlockedWrite(
        row.id,
        input.senderId,
        input.externalChatId,
        input.reason,
      )
    ) {
      return;
    }
    store.recordBlocked({
      id: `blk_${Buffer.from(random(10)).toString("hex")}`,
      user_id: row.user_id,
      gateway_id: row.id,
      sender_id: input.senderId.slice(0, 256),
      sender_label: cleanOneLine(input.senderLabel, 80),
      external_chat_id: input.externalChatId.slice(0, 256),
      chat_label: cleanOneLine(input.chatLabel, 80),
      chat_kind: input.chatKind,
      reason: input.reason,
      last_seen_at: now(),
    });
    const fresh = store.getById(row.id);
    if (fresh) emitChanged(fresh);
  };

  const getSessionHandle = (id: BotGatewayId) => {
    const a = supervisor.get(id);
    return a ? { handle: a.handle, signal: a.controller.signal } : undefined;
  };

  const sendReply = (
    row: GatewayRow,
    externalChatId: string,
    externalThreadId: string,
    text: string,
    opts?: {
      replyToExternalMessageId?: string;
      attachments?: readonly GatewayOutboundAttachment[];
      rethrow?: boolean;
    },
  ): Promise<void> => {
    const active = supervisor.get(row.id);
    if (!active) return Promise.resolve();
    return deliverSafeGatewayMessage({
      gatewayId: row.id,
      platform: row.platform,
      handle: active.handle,
      signal: active.controller.signal,
      externalChatId,
      externalThreadId,
      ...(opts?.replyToExternalMessageId
        ? { replyToExternalMessageId: opts.replyToExternalMessageId }
        : {}),
      text,
      ...(opts?.attachments ? { attachments: opts.attachments } : {}),
      ...(opts?.rethrow ? { rethrow: true } : {}),
      scrub: (s) => scrubForRow(row, s),
      logger,
      timeoutMs: OUTBOUND_SEND_TIMEOUT_MS,
    });
  };

  const turnRunner = createGatewayTurnRunner({
    store,
    storage,
    ...(attachments ? { attachments } : {}),
    logger,
    now,
    isClosed: () => closed,
    getAgent: () => agent,
    getCapabilities: () => capabilities,
    getAudioRouting: () => audioRouting,
    getSession: getSessionHandle,
    scrubForRow,
    sendReply,
    track,
  });

  const approvalsBridge = createGatewayApprovalBridge({
    store,
    getLiveApproval: (uid, id) => storage.approvals.get(uid, id),
    isGatewayRun: (runId, convId) => turnRunner.isGatewayRun(runId, convId),
    getSession: getSessionHandle,
    getDispatch: () => dispatch,
    scrubForRow,
    recordBlocked,
    hmacKey,
    logger,
    now,
    random,
    sendTimeoutMs: OUTBOUND_SEND_TIMEOUT_MS,
  });

  const handleInboundMessage = async (
    row: GatewayRow,
    event: GatewayInboundMessage,
  ): Promise<void> => {
    const allowedSenders = parseGatewayStringList(row.allowed_senders_json);
    const approverSenders = parseGatewayStringList(row.approver_senders_json);
    const parsedCmd = parseApprovalCommandText(event.text);
    if (
      parsedCmd &&
      store.getPendingApprovalByCode(row.id, parsedCmd.shortCode)
    ) {
      if (!claimDedupeWithPrune(row, event.externalEventId)) return;
      const normSender = normalizeGatewaySenderId(event.senderId, row.platform);
      const senderKnown =
        isAuthorizedApprover(approverSenders, event.senderId, row.platform) ||
        allowedSenders.some(
          (id) =>
            id !== "*" &&
            normalizeGatewaySenderId(id, row.platform) === normSender,
        );
      await approvalsBridge.handleAction(
        row,
        {
          kind: "approval_action",
          externalEventId: event.externalEventId,
          externalChatId: event.externalChatId,
          externalThreadId: event.externalThreadId,
          senderId: event.senderId,
          ...(event.senderLabel ? { senderLabel: event.senderLabel } : {}),
          decision: parsedCmd.decision,
          shortCode: parsedCmd.shortCode,
          ack: async (toast) => {
            if (senderKnown) {
              await sendReply(
                row,
                event.externalChatId,
                event.externalThreadId,
                toast,
                { replyToExternalMessageId: event.externalMessageId },
              );
            }
          },
        },
        event.chatKind,
      );
      return;
    }

    // Run cheap access check BEFORE claiming dedupe so strangers cannot bloat SQLite.
    const decision = evaluateInboundAccess(
      {
        platform: row.platform,
        chatMode: row.chat_mode,
        groupTriggerMode: row.group_trigger_mode,
        allowedSenders,
        approverSenders,
        allowedGroups: parseGatewayGroups(row.allowed_groups_json),
      },
      event,
    );
    if (!decision.allow) {
      if (!decision.silentDrop) {
        recordBlocked(row, {
          senderId: event.senderId,
          ...(event.senderLabel ? { senderLabel: event.senderLabel } : {}),
          externalChatId: event.externalChatId,
          ...(event.chatTitle ? { chatLabel: event.chatTitle } : {}),
          chatKind: event.chatKind,
          reason: decision.reason,
        });
      }
      return;
    }
    if (!claimDedupeWithPrune(row, event.externalEventId)) return;
    if (!rateLimiter.consume(row.id, event.senderId)) return;

    const conversationId = resolveOrCreateGatewayConversation({
      store,
      conversations: storage.conversations,
      stream,
      row,
      externalChatId: event.externalChatId,
      externalThreadId: event.externalThreadId,
      chatKind: event.chatKind,
      title: cleanOneLine(event.chatTitle ?? event.senderLabel, 80),
      now: now(),
    });
    await turnRunner.submit(row, conversationId, event);
  };

  const handleInbound = async (
    gatewayId: BotGatewayId,
    event: GatewayInboundEvent,
  ): Promise<void> => {
    const row = store.getById(gatewayId);
    if (row?.enabled !== 1) return;
    const user = storage.users.get(row.user_id);
    if (!user || user.disabled) return;
    const bot = storage.bots.get(row.user_id, row.bot_id);
    if (!bot || bot.archivedAt !== undefined) return;

    if (event.kind === "approval_action") {
      if (!claimDedupeWithPrune(row, event.externalEventId)) return;
      const thread = store.getThread(
        row.user_id,
        row.id,
        event.externalChatId,
        event.externalThreadId,
      );
      const chatKind =
        thread?.chat_kind ??
        (event.externalChatId === event.senderId ? "dm" : undefined);
      await approvalsBridge.handleAction(row, event, chatKind);
      return;
    }
    await handleInboundMessage(row, event);
  };

  supervisor = createGatewaySessionSupervisor({
    store,
    storage,
    vault,
    adapters,
    logger,
    now,
    backoffBaseMs,
    backoffMaxMs,
    stableUptimeMs,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.pinnedFetch ? { pinnedFetch: options.pinnedFetch } : {}),
    ...(options.lookup ? { lookup: options.lookup } : {}),
    isClosed: () => closed,
    ownerMayUsePrivate,
    authKvFor,
    scrubForRow,
    restingStatusOf,
    onQr: (gid, raw, ttlMs) => qrCache.set(gid, raw, ttlMs),
    clearQr: (gid) => qrCache.delete(gid),
    emitChanged,
    onInbound: (gid, event) => track(handleInbound(gid, event)),
  });

  const stopSession = (id: BotGatewayId): Promise<void> => supervisor.stop(id);
  const startSession = (id: BotGatewayId): void => supervisor.start(id);

  const restartIfRunning = async (row: GatewayRow): Promise<void> => {
    await stopSession(row.id);
    if (row.enabled === 1 && started && !closed) startSession(row.id);
  };

  const deleteGatewayInternal = async (cur: GatewayRow): Promise<void> => {
    await stopSession(cur.id);
    authKvFor(cur).clear();
    shredGatewayVaultRef(vault, cur.user_id, cur.vault_ref);
    rateLimiter.clearGateway(cur.id);
    guard.clearGateway(cur.id);
    qrCache.delete(cur.id);
    stream.commit((emit) => {
      store.delete(cur.user_id, cur.id);
      emit(cur.user_id, {
        type: "gateway.deleted",
        data: { gatewayId: cur.id, botId: cur.bot_id },
      });
    });
  };

  const methods = createGatewayRpcMethods({
    store,
    stream,
    vault,
    adapters,
    logger,
    now,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.pinnedFetch ? { pinnedFetch: options.pinnedFetch } : {}),
    ...(options.lookup ? { lookup: options.lookup } : {}),
    isStarted: () => started,
    ownerMayUsePrivate,
    ownGateway,
    ownBot,
    checkGatewayGroupTosRisk: (
      userId: UserId,
      botId: BotId,
      groupCount: number,
      acknowledge: boolean | undefined,
    ) => {
      if (acknowledge === true || groupCount <= 0) return;
      const bot = storage.bots.get(userId, botId);
      if (!bot) return;
      const risky = classifyBotTosSharingRisk(bot, {
        providers: storage.providers?.listUsable(userId),
        modelPresets: storage.modelPresets?.listUsable(userId, 256),
        runtimeAuthMode: options.runtimeAuthMode,
      });
      if (risky.length === 0) return;
      const data: TosBanRiskErrorData = {
        code: TOS_BAN_RISK_ERROR_CODE,
        trigger: "gateway_group",
        botName: bot.name,
        sharedUserCount: groupCount,
        riskyBrains: risky,
      };
      throw new RpcError(
        ErrorCode.Conflict,
        formatTosBanRiskMessage(data),
        data,
      );
    },
    checkPrivateHost,
    authKvFor,
    viewOf,
    emitChanged,
    getStatus: (id) => {
      const active = supervisor.get(id);
      if (active) return active.status;
      const row = store.getById(id);
      return row ? restingStatusOf(row) : "disconnected";
    },
    getLiveQr: (id) => qrCache.get(id),
    clearBlockedThrottle: (id) => guard.clearBlockedThrottle(id),
    startSession,
    stopSession,
    restartIfRunning,
    deleteGateway: deleteGatewayInternal,
  });

  return {
    handler: { client: { methods } } as ConnectionHandler,
    bindAgent(bound: Pick<AgentLoop, "send">) {
      agent = bound;
    },
    bindCapabilities(bound: GatewayCapabilities) {
      capabilities = bound;
    },
    bindAudioRouting(bound: GatewayAudioRouting) {
      audioRouting = bound;
    },
    bindDispatch(bound: GatewayDispatch) {
      dispatch = bound;
    },
    start() {
      if (closed || started) return;
      started = true;
      const cutoff = now() - DEDUPE_TTL_MS;
      for (const row of store.listEnabled()) {
        store.pruneDedupe(row.id, cutoff);
        startSession(row.id);
      }
    },
    onEvents(userId: UserId, events: readonly Event[]) {
      if (closed) return;
      for (const e of events) {
        if (e.type === "run.finished") {
          void track(
            turnRunner.onRunFinished(
              userId,
              e.data.run.id,
              e.data.run.conversationId,
              e.data.run.status,
            ),
          );
        } else if (
          e.type === "message.created" &&
          e.data.message.boundary?.tone === "warn" &&
          e.data.message.boundary.label
        ) {
          const msg = e.data.message;
          const noticeText = msg.boundary?.label;
          if (noticeText) {
            const thread = store.getThreadByConversation(msg.conversationId);
            if (thread && thread.user_id === userId) {
              const row = store.get(userId, thread.gateway_id);
              // Only deliver quota/failover notices to owner-only DM gateways so private
              // brain/account labels never leak into multi-user gateway groups.
              if (
                row?.enabled === 1 &&
                row.chat_mode === "dm_only" &&
                (turnRunner.hasActiveConversation(msg.conversationId) ||
                  row.forward_owner_replies === 1)
              ) {
                void track(
                  sendReply(
                    row,
                    thread.external_chat_id,
                    thread.external_thread_id,
                    noticeText,
                  ),
                );
              }
            }
          }
        } else if (e.type === "approval.requested") {
          void track(approvalsBridge.onRequested(userId, e.data.approval));
        } else if (e.type === "approval.resolved") {
          void track(approvalsBridge.onResolved(userId, e.data.approval));
        }
      }
    },
    getView(userId: UserId, id: BotGatewayId): BotGatewayView | null {
      const row = store.get(userId, id);
      return row ? viewOf(row) : null;
    },
    getQrSvg(userId: UserId, id: BotGatewayId): string | null {
      const row = store.get(userId, id);
      return row ? (qrCache.get(row.id)?.svg ?? null) : null;
    },
    listForBot(userId: UserId, botId: BotId): BotGatewayView[] {
      return store.listByUser(userId, botId).map(viewOf);
    },
    hasGroupGateway(userId: UserId, botId: BotId): boolean {
      return store
        .listByUser(userId, botId)
        .some((row) => row.chat_mode === "allowed_groups");
    },
    promptContext(userId: UserId, bot: Bot): string {
      if (bot.userId !== userId) return "";
      const active = store
        .listByUser(userId, bot.id)
        .filter((r) => r.enabled === 1);
      if (active.length === 0) return "";
      return [
        "You have messaging gateways configured (use `bot_gateways_list` to inspect allowed chats and `bot_gateway_send` only when your owner asks you to message an allowlisted chat):",
        ...active.map(
          (r) =>
            `- ${cleanOneLine(r.label, 80) ?? r.id} (${r.platform}, id=${r.id}, chatMode=${r.chat_mode})`,
        ),
      ].join("\n");
    },
    async sendProactive(input: {
      userId: UserId;
      bot: Bot;
      gatewayId: BotGatewayId;
      chatId: string;
      threadId?: string;
      text: string;
    }): Promise<{ ok: true; gatewayId: BotGatewayId; chatId: string }> {
      if (input.bot.userId !== input.userId) {
        throw new RpcError(ErrorCode.Forbidden, "bot belongs to another user");
      }
      const row = store.get(input.userId, input.gatewayId);
      if (!row || row.bot_id !== input.bot.id) throw notFound();
      if (row.enabled !== 1) {
        throw new RpcError(ErrorCode.InvalidParams, "gateway is disabled");
      }
      const active = supervisor.get(row.id);
      if (!active?.handle) {
        throw new RpcError(ErrorCode.Conflict, "gateway is not connected");
      }
      if (
        !isProactiveTargetAllowed({
          platform: row.platform,
          chatMode: row.chat_mode,
          allowedSenders: parseGatewayStringList(row.allowed_senders_json),
          allowedGroups: parseGatewayGroups(row.allowed_groups_json),
          chatId: input.chatId,
        })
      ) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "target chat is not in this gateway's allowlist",
        );
      }
      await sendReply(row, input.chatId, input.threadId ?? "", input.text, {
        rethrow: true,
      });
      store.touchLastMessage(row.id, now());
      return { ok: true, gatewayId: row.id, chatId: input.chatId };
    },
    deleteForBot(botId: BotId): Promise<void> {
      const rows = store.listByBot(botId);
      const closePromises: Promise<unknown>[] = [];
      for (const row of rows) {
        closePromises.push(...supervisor.abortSync(row.id));
        authKvFor(row).clear();
        shredGatewayVaultRef(vault, row.user_id, row.vault_ref);
        rateLimiter.clearGateway(row.id);
        guard.clearGateway(row.id);
        qrCache.delete(row.id);
      }
      if (rows.length > 0) {
        stream.commit((emit) => {
          for (const row of rows) {
            store.delete(row.user_id, row.id);
            emit(row.user_id, {
              type: "gateway.deleted",
              data: { gatewayId: row.id, botId: row.bot_id },
            });
          }
        });
      }
      return track(Promise.allSettled(closePromises).then(() => undefined));
    },
    async revokeUser(userId: UserId): Promise<void> {
      for (const row of store.listByUser(userId)) await stopSession(row.id);
    },
    async idle(): Promise<void> {
      while (pendingAsync.size > 0) await Promise.allSettled([...pendingAsync]);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      started = false;
      await supervisor.stopAll();
      await Promise.allSettled([...pendingAsync]);
      qrCache.clear();
      turnRunner.clear();
    },
  };
}

export type GatewayManager = ReturnType<typeof createGatewayManager>;
