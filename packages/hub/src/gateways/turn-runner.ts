/**
 * Per-conversation serial turn runner for inbound gateway messages.
 * Reserves the conversation synchronously before async attachment ingest or
 * `agent.send`, queues concurrent bursts, eliminates the fast `run.finished`
 * microtask race, and drains queued turns even on failure or conflict.
 */
import {
  type AttachmentId,
  type Bot,
  type BotGatewayId,
  type ConversationId,
  ErrorCode,
  RpcError,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import type { AgentLoop } from "../agent/runs/types.ts";
import type { AttachmentStore } from "../attachments/store.ts";
import type { Logger } from "../log.ts";
import {
  type AudioInputCapability,
  supportsAudioClip,
} from "../providers/audio.ts";
import type { Storage } from "../storage/index.ts";
import type { GatewayCapabilities } from "./manager.ts";
import { deliverGatewayRunFinished } from "./routes.ts";
import {
  evaluateInboundAccess,
  evaluateInboundTrust,
  formatInboundGatewayText,
  ingestGatewayAttachments,
} from "./security.ts";
import {
  type GatewayRow,
  type GatewayStore,
  parseGatewayGroups,
  parseGatewayReadScopes,
  parseGatewayStringList,
} from "./store.ts";
import type {
  GatewayInboundMessage,
  GatewayOutboundAttachment,
  GatewaySessionHandle,
} from "./types.ts";

const MAX_QUEUED_PER_CONVERSATION = 2;
const MAX_TRACKED_RUNS = 1_024;

export interface PendingGatewayRun {
  gatewayId: BotGatewayId;
  externalChatId: string;
  externalThreadId: string;
  replyToExternalMessageId?: string;
}

interface QueuedInboundTurn {
  gatewayId: BotGatewayId;
  userId: UserId;
  conversationId: ConversationId;
  event: GatewayInboundMessage;
  recheckAccess: boolean;
}

function boundedMapSet<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  if (map.size >= max && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function boundedSetAdd<T>(set: Set<T>, value: T, max: number) {
  if (set.size >= max && !set.has(value)) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

export interface GatewayTurnRunnerDeps {
  store: GatewayStore;
  storage: Pick<Storage, "bots" | "messages">;
  attachments?: Pick<AttachmentStore, "saveUpload" | "read">;
  logger: Logger;
  now: () => number;
  isClosed: () => boolean;
  getAgent: () => Pick<AgentLoop, "send"> | undefined;
  getCapabilities: () => GatewayCapabilities | undefined;
  getAudioRouting?: () =>
    | {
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
    | undefined;
  getSession: (
    id: BotGatewayId,
  ) => { handle: GatewaySessionHandle | null; signal: AbortSignal } | undefined;
  scrubForRow: (row: GatewayRow, text: string) => string;
  sendReply: (
    row: GatewayRow,
    externalChatId: string,
    externalThreadId: string,
    text: string,
    opts?: {
      replyToExternalMessageId?: string;
      attachments?: readonly GatewayOutboundAttachment[];
    },
  ) => Promise<void>;
  track: <T>(p: Promise<T>) => Promise<T>;
}

export function createGatewayTurnRunner(deps: GatewayTurnRunnerDeps) {
  const gatewayRuns = new Map<RunId, PendingGatewayRun>();
  const pendingConversationMeta = new Map<ConversationId, PendingGatewayRun>();
  const earlyFinishedRuns = new Set<RunId>();
  const busyConversations = new Set<ConversationId>();
  const conversationQueues = new Map<ConversationId, QueuedInboundTurn[]>();

  const enqueueTurn = (turn: QueuedInboundTurn, front = false): boolean => {
    const q = conversationQueues.get(turn.conversationId) ?? [];
    if (q.length >= MAX_QUEUED_PER_CONVERSATION) return false;
    if (front) q.unshift(turn);
    else q.push(turn);
    conversationQueues.set(turn.conversationId, q);
    return true;
  };

  const drainNext = (conversationId: ConversationId): void => {
    if (deps.isClosed()) {
      busyConversations.delete(conversationId);
      return;
    }
    const q = conversationQueues.get(conversationId);
    if (!q || q.length === 0) {
      conversationQueues.delete(conversationId);
      busyConversations.delete(conversationId);
      return;
    }
    const next = q.shift();
    if (q.length === 0) conversationQueues.delete(conversationId);
    if (!next) {
      busyConversations.delete(conversationId);
      return;
    }
    busyConversations.add(conversationId);
    void deps.track(runTurn(next));
  };

  const runTurn = async (turn: QueuedInboundTurn): Promise<void> => {
    const convId = turn.conversationId;
    const agent = deps.getAgent();
    if (!agent || deps.isClosed()) {
      busyConversations.delete(convId);
      return;
    }
    const row = deps.store.getById(turn.gatewayId);
    if (row?.enabled !== 1) {
      drainNext(convId);
      return;
    }
    const bot = deps.storage.bots.get(row.user_id, row.bot_id);
    if (!bot || bot.archivedAt !== undefined) {
      drainNext(convId);
      return;
    }
    const allowedSenders = parseGatewayStringList(row.allowed_senders_json);
    if (turn.recheckAccess) {
      const access = evaluateInboundAccess(
        {
          platform: row.platform,
          chatMode: row.chat_mode,
          groupTriggerMode: row.group_trigger_mode,
          allowedSenders,
          approverSenders: parseGatewayStringList(row.approver_senders_json),
          allowedGroups: parseGatewayGroups(row.allowed_groups_json),
        },
        turn.event,
      );
      if (!access.allow) {
        drainNext(convId);
        return;
      }
    }
    const trust = evaluateInboundTrust(
      { platform: row.platform, allowedSenders },
      turn.event,
    );

    const active = deps.getSession(row.id);
    if (active?.handle?.sendTyping) {
      void active.handle
        .sendTyping(
          turn.event.externalChatId,
          turn.event.externalThreadId,
          AbortSignal.any([active.signal, AbortSignal.timeout(5_000)]),
        )
        .catch(() => {});
    }

    const meta: PendingGatewayRun = {
      gatewayId: row.id,
      externalChatId: turn.event.externalChatId,
      externalThreadId: turn.event.externalThreadId,
      replyToExternalMessageId: turn.event.externalMessageId,
    };

    try {
      const capabilities = deps.getCapabilities();
      const audioRouting = deps.getAudioRouting?.();
      let audioCapPromise: Promise<AudioInputCapability> | undefined;
      const { ids: attachmentIds, transcripts } =
        await ingestGatewayAttachments({
          gatewayId: row.id,
          userId: row.user_id,
          bot,
          items: turn.event.attachments,
          ...(deps.attachments ? { attachments: deps.attachments } : {}),
          ...(capabilities ? { capabilities } : {}),
          ...(audioRouting
            ? {
                supportsNativeAudio: async (mediaType, sizeBytes) => {
                  audioCapPromise ??= Promise.resolve(
                    audioRouting.resolveCapability(row.user_id, bot),
                  );
                  return supportsAudioClip(
                    await audioCapPromise,
                    mediaType,
                    sizeBytes,
                  );
                },
              }
            : {}),
          ...(audioRouting?.cacheTranscript
            ? {
                onTranscript: (attId, text) =>
                  audioRouting.cacheTranscript?.(row.user_id, attId, text),
              }
            : {}),
          logger: deps.logger,
          scrubError: (msg) => deps.scrubForRow(row, msg),
          tainted: !trust.trustedDirectHub,
        });
      const formattedText = formatInboundGatewayText({
        platform: row.platform,
        chatKind: turn.event.chatKind,
        externalChatId: turn.event.externalChatId,
        ...(turn.event.chatTitle ? { chatTitle: turn.event.chatTitle } : {}),
        senderId: turn.event.senderId,
        ...(turn.event.senderLabel
          ? { senderLabel: turn.event.senderLabel }
          : {}),
        text: turn.event.text,
        ...(transcripts.length > 0
          ? { voiceTranscript: transcripts.join("\n") }
          : {}),
        ...(turn.event.contextMessages
          ? { contextMessages: turn.event.contextMessages }
          : {}),
        trustedDirectHub: trust.trustedDirectHub,
      });

      pendingConversationMeta.set(convId, meta);
      const sent = await agent.send(turn.userId, {
        conversationId: convId,
        text: formattedText,
        ...(attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
        ...(trust.trustedDirectHub
          ? {}
          : {
              external: true as const,
              externalReadScopes: parseGatewayReadScopes(row.read_scopes_json),
            }),
      });
      pendingConversationMeta.delete(convId);
      if (!earlyFinishedRuns.delete(sent.runId)) {
        boundedMapSet(gatewayRuns, sent.runId, meta, MAX_TRACKED_RUNS);
      }
      deps.store.touchLastMessage(row.id, deps.now());
      void sent.done
        .catch(() => {})
        .finally(() => {
          drainNext(convId);
        });
    } catch (err) {
      pendingConversationMeta.delete(convId);
      const code = err instanceof RpcError ? err.code : undefined;
      if (code === ErrorCode.Conflict) {
        // An owner in-app run is active on this conversation: wait for run.finished to drain.
        const queued = enqueueTurn({ ...turn, recheckAccess: true }, true);
        busyConversations.delete(convId);
        if (!queued) {
          await deps.sendReply(
            row,
            turn.event.externalChatId,
            turn.event.externalThreadId,
            "Still working on the previous request…",
            { replyToExternalMessageId: turn.event.externalMessageId },
          );
        }
        return;
      }
      if (code === ErrorCode.RateLimited) {
        await deps.sendReply(
          row,
          turn.event.externalChatId,
          turn.event.externalThreadId,
          "Still working on the previous request…",
          { replyToExternalMessageId: turn.event.externalMessageId },
        );
      } else {
        deps.logger.warn("gateway: agent.send failed", {
          gatewayId: row.id,
          error: deps.scrubForRow(
            row,
            err instanceof Error ? err.message : String(err),
          ),
        });
      }
      drainNext(convId);
    }
  };

  return {
    isGatewayRun: (runId: RunId, convId?: ConversationId): boolean =>
      gatewayRuns.has(runId) ||
      (convId !== undefined && pendingConversationMeta.has(convId)),

    hasActiveConversation: (convId: ConversationId): boolean =>
      busyConversations.has(convId) || pendingConversationMeta.has(convId),

    async submit(
      row: GatewayRow,
      conversationId: ConversationId,
      event: GatewayInboundMessage,
    ): Promise<void> {
      const turn: QueuedInboundTurn = {
        gatewayId: row.id,
        userId: row.user_id,
        conversationId,
        event,
        recheckAccess: false,
      };
      if (busyConversations.has(conversationId)) {
        if (!enqueueTurn({ ...turn, recheckAccess: true })) {
          await deps.sendReply(
            row,
            event.externalChatId,
            event.externalThreadId,
            "Still working on the previous request…",
            { replyToExternalMessageId: event.externalMessageId },
          );
        }
        return;
      }
      // Reserve synchronously before any async attachment ingest or agent.send.
      busyConversations.add(conversationId);
      await runTurn(turn);
    },

    async onRunFinished(
      userId: UserId,
      runId: RunId,
      conversationId: ConversationId,
      status: string,
    ): Promise<void> {
      let tracked = gatewayRuns.get(runId);
      if (tracked) {
        gatewayRuns.delete(runId);
      } else {
        const early = pendingConversationMeta.get(conversationId);
        if (early) {
          tracked = early;
          boundedSetAdd(earlyFinishedRuns, runId, MAX_TRACKED_RUNS);
        }
      }
      await deliverGatewayRunFinished({
        store: deps.store,
        messages: deps.storage.messages,
        ...(deps.attachments ? { attachments: deps.attachments } : {}),
        ...(tracked ? { tracked } : {}),
        userId,
        runId,
        conversationId,
        status,
        sendReply: deps.sendReply,
      });
      if (
        !busyConversations.has(conversationId) &&
        conversationQueues.has(conversationId)
      ) {
        drainNext(conversationId);
      }
    },

    clear(): void {
      gatewayRuns.clear();
      pendingConversationMeta.clear();
      earlyFinishedRuns.clear();
      busyConversations.clear();
      conversationQueues.clear();
    },
  };
}
