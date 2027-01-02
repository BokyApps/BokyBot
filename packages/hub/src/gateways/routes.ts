/** Session-authenticated HTTP routes and ClientToHub `gateway.*` RPC handlers. */
import {
  BotGatewayId,
  type BotGatewayView,
  type BotId,
  type ClientToHub,
  type ConversationId,
  ErrorCode,
  GATEWAY_MAX_PER_BOT,
  GATEWAY_MAX_PER_USER,
  type GatewayBlockedAttemptView,
  type GatewayConnectionStatus,
  type GatewayCredentialsInput,
  type GatewayPlatformConfig,
  type GatewayQrResult,
  type GatewayTestResult,
  RpcError,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import type { Context } from "hono";
import { authenticateSession } from "../accounts/session-auth.ts";
import type { AttachmentStore } from "../attachments/store.ts";
import type { ClientConnection } from "../connection.ts";
import type { MethodHandlers } from "../handler.ts";
import type { HubApp, HubEnv } from "../http.ts";
import type { Logger } from "../log.ts";
import type { PinnedFetch } from "../net/egress.ts";
import type { Lookup } from "../providers/hosts.ts";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/index.ts";
import type { Vault } from "../vault/index.ts";
import {
  openGatewayCredentials,
  runGatewayConnectionTest,
  sealGatewayCredentials,
  shredGatewayVaultRef,
} from "./credentials.ts";
import type { GatewayManager } from "./manager.ts";
import {
  type CachedGatewayQr,
  loadGatewayOutboundAttachments,
} from "./security.ts";
import {
  applyGatewayUpdateRow,
  blockedAttemptViewOf,
  buildNewGatewayRow,
  type GatewayRow,
  type GatewayStore,
  parseGatewayConfig,
  parseGatewayGroups,
} from "./store.ts";
import type {
  GatewayAdapterRegistry,
  GatewayEncryptedKvStore,
  GatewayOutboundAttachment,
} from "./types.ts";

const NO_STORE = { "cache-control": "no-store" };

export interface GatewayRoutesOptions {
  gateways: Pick<GatewayManager, "getView" | "getQrSvg">;
  sessionUser: (token: string | undefined) => UserId | null;
  logger?: Logger;
}

function sameOriginAllowed(c: Context<HubEnv>): boolean {
  if (c.req.header("sec-fetch-site") === "cross-site") return false;
  const origin = c.req.header("origin");
  if (origin === undefined) return c.req.method === "GET";
  let host = c.req.header("host");
  if (!host) {
    try {
      host = new URL(c.req.url).host;
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      parsed.host === host
    );
  } catch {
    return false;
  }
}

export function gatewayRoutes(options: GatewayRoutesOptions) {
  const { gateways, sessionUser } = options;

  const requireUser = (
    c: Context<HubEnv>,
  ): { ok: true; userId: UserId } | { ok: false; res: Response } => {
    const auth = authenticateSession(
      c.req.header("authorization"),
      c.req.header("cookie"),
      sessionUser,
    );
    if (!auth.ok) {
      return { ok: false, res: c.json({ error: "signed_out" }, 401, NO_STORE) };
    }
    if (auth.source !== "bearer" && !sameOriginAllowed(c)) {
      return { ok: false, res: c.json({ error: "forbidden" }, 403, NO_STORE) };
    }
    return { ok: true, userId: auth.userId };
  };

  return (app: HubApp): void => {
    app.get("/api/gateways/:id/status", (c) => {
      const auth = requireUser(c);
      if (!auth.ok) return auth.res;
      const parsedId = BotGatewayId.safeParse(c.req.param("id"));
      if (!parsedId.success) {
        return c.json({ error: "not_found" }, 404, NO_STORE);
      }
      const gateway = gateways.getView(auth.userId, parsedId.data);
      if (!gateway) return c.json({ error: "not_found" }, 404, NO_STORE);
      return c.json({ gateway }, 200, NO_STORE);
    });

    app.get("/api/gateways/:id/qr.svg", (c) => {
      const auth = requireUser(c);
      if (!auth.ok) return auth.res;
      const parsedId = BotGatewayId.safeParse(c.req.param("id"));
      if (!parsedId.success) {
        return c.json({ error: "not_found" }, 404, NO_STORE);
      }
      const svg = gateways.getQrSvg(auth.userId, parsedId.data);
      if (svg === null) return c.json({ error: "not_found" }, 404, NO_STORE);
      return c.body(svg, 200, {
        ...NO_STORE,
        "content-type": "image/svg+xml; charset=utf-8",
        "content-security-policy": "sandbox; default-src 'none'",
        "x-content-type-options": "nosniff",
      });
    });
  };
}

/** Applies a session status update, resets backoff after stable uptime, persists, and emits. */
export function applyGatewayStatusUpdate(input: {
  store: GatewayStore;
  gatewayId: BotGatewayId;
  state: {
    status: GatewayConnectionStatus;
    connectedSince: number | null;
    lastError: string | null;
  };
  update: {
    status: GatewayConnectionStatus;
    accountLabel?: string | null | undefined;
    error?: string | null | undefined;
  };
  stableUptimeMs: number;
  now: () => number;
  scrubForRow: (row: GatewayRow, text: string) => string;
  clearQr: (id: BotGatewayId) => void;
  emitChanged: (row: GatewayRow) => void;
  cleanLabel: (raw: string | null | undefined, max: number) => string | null;
  onResetAttempt: () => void;
  onTerminalStop: () => void;
}): void {
  const { store, gatewayId, state, update, now } = input;
  const prevRow = store.getById(gatewayId);
  if (!prevRow) return;
  state.status = update.status;
  if (update.status === "connected") {
    state.connectedSince ??= now();
    input.clearQr(gatewayId);
  } else if (update.status === "disconnected" || update.status === "error") {
    if (
      state.connectedSince !== null &&
      now() - state.connectedSince >= input.stableUptimeMs
    ) {
      input.onResetAttempt();
    }
    state.connectedSince = null;
  }
  const cleanErr =
    update.error === undefined
      ? update.status === "connected"
        ? null
        : state.lastError
      : update.error === null
        ? null
        : input.scrubForRow(prevRow, update.error).slice(0, 500);
  state.lastError = cleanErr;
  store.saveRuntimeStatus(
    prevRow.id,
    update.accountLabel !== undefined
      ? input.cleanLabel(update.accountLabel, 160)
      : prevRow.account_label,
    update.status === "connected" ? now() : prevRow.last_connected_at,
    cleanErr,
    now(),
  );
  const updated = store.getById(gatewayId);
  if (updated) input.emitChanged(updated);
  if (update.status === "disconnected" || update.status === "error") {
    input.onTerminalStop();
  }
}

/** Delivers the final assistant message and attachments for a finished run to its gateway chat. */
export async function deliverGatewayRunFinished(input: {
  store: GatewayStore;
  messages: Pick<Storage, "messages">["messages"];
  attachments?: Pick<AttachmentStore, "read">;
  tracked?: {
    gatewayId: BotGatewayId;
    externalChatId: string;
    externalThreadId: string;
    replyToExternalMessageId?: string;
  };
  userId: UserId;
  runId: RunId;
  conversationId: ConversationId;
  status: string;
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
}): Promise<void> {
  let gatewayId: BotGatewayId;
  let externalChatId: string;
  let externalThreadId: string;
  let replyToExternalMessageId: string | undefined;

  if (input.tracked) {
    ({ gatewayId, externalChatId, externalThreadId, replyToExternalMessageId } =
      input.tracked);
  } else {
    const thread = input.store.getThreadByConversation(input.conversationId);
    if (!thread || thread.user_id !== input.userId) return;
    const row = input.store.get(input.userId, thread.gateway_id);
    if (row?.enabled !== 1 || row.forward_owner_replies !== 1) return;
    gatewayId = row.id;
    externalChatId = thread.external_chat_id;
    externalThreadId = thread.external_thread_id;
  }

  const row = input.store.get(input.userId, gatewayId);
  if (row?.enabled !== 1) return;
  const answer = input.messages.finalForRun(
    input.userId,
    input.conversationId,
    input.runId,
  );
  const outAttachments = await loadGatewayOutboundAttachments(
    input.attachments,
    input.userId,
    answer?.attachments,
  );
  const text = answer?.text.trim()
    ? answer.text
    : input.status === "failed"
      ? "Request failed. Check BokyBot for details."
      : "";
  if (!text && outAttachments.length === 0) return;
  await input.sendReply(row, externalChatId, externalThreadId, text, {
    ...(replyToExternalMessageId ? { replyToExternalMessageId } : {}),
    ...(outAttachments.length > 0 ? { attachments: outAttachments } : {}),
  });
}

export interface GatewayRpcDeps {
  store: GatewayStore;
  stream: Pick<EventStream, "commit">;
  vault: Pick<Vault, "put" | "replace" | "get" | "delete">;
  adapters: GatewayAdapterRegistry;
  logger: Logger;
  now: () => number;
  fetch?: typeof globalThis.fetch;
  pinnedFetch?: PinnedFetch;
  lookup?: Lookup;
  isStarted: () => boolean;
  ownerMayUsePrivate: (userId: UserId) => boolean;
  ownGateway: (userId: UserId, id: BotGatewayId) => GatewayRow;
  ownBot: (userId: UserId, botId: BotId) => { primary?: boolean | undefined };
  checkGatewayGroupTosRisk?: (
    userId: UserId,
    botId: BotId,
    groupCount: number,
    acknowledge: boolean | undefined,
  ) => void;
  checkPrivateHost: (userId: UserId, allow?: boolean) => void;
  authKvFor: (
    row: Pick<GatewayRow, "user_id" | "id">,
  ) => GatewayEncryptedKvStore;
  viewOf: (row: GatewayRow) => BotGatewayView;
  emitChanged: (row: GatewayRow) => void;
  getStatus: (id: BotGatewayId) => GatewayConnectionStatus;
  getLiveQr: (id: BotGatewayId) => CachedGatewayQr | null;
  clearBlockedThrottle: (id: BotGatewayId) => void;
  startSession: (id: BotGatewayId) => void;
  stopSession: (id: BotGatewayId) => Promise<void>;
  restartIfRunning: (row: GatewayRow) => Promise<void>;
  deleteGateway: (row: GatewayRow) => Promise<void>;
}

/** Builds the 12 ClientToHub `gateway.*` RPC handlers for `GatewayManager`. */
export function createGatewayRpcMethods(
  deps: GatewayRpcDeps,
): MethodHandlers<typeof ClientToHub, ClientConnection> {
  const { store, stream, vault, adapters, logger, now } = deps;

  return {
    "gateway.list": (conn, params) => ({
      gateways: store
        .listByUser(conn.identity.userId, params.botId)
        .map(deps.viewOf),
    }),

    "gateway.create": (conn, params) => {
      const userId = conn.identity.userId;
      const bot = deps.ownBot(userId, params.botId);
      if (bot.primary === true && params.chatMode === "allowed_groups") {
        throw new RpcError(
          ErrorCode.Conflict,
          "Your primary bot can't be used in multi-user group gateways. Set another bot as primary first.",
        );
      }
      deps.checkPrivateHost(userId, params.allowPrivateHost);
      if (store.countByBot(userId, params.botId) >= GATEWAY_MAX_PER_BOT) {
        throw new RpcError(
          ErrorCode.RateLimited,
          `at most ${GATEWAY_MAX_PER_BOT} gateways per bot`,
        );
      }
      if (store.countByUser(userId) >= GATEWAY_MAX_PER_USER) {
        throw new RpcError(
          ErrorCode.RateLimited,
          `at most ${GATEWAY_MAX_PER_USER} gateways per user`,
        );
      }
      if (
        params.credentials !== undefined &&
        params.credentials.platform !== params.config.platform
      ) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "credentials platform must match config platform",
        );
      }
      if (
        params.chatMode === "allowed_groups" &&
        (params.allowedGroups?.length ?? 0) > 0
      ) {
        deps.checkGatewayGroupTosRisk?.(
          userId,
          params.botId,
          params.allowedGroups?.length ?? 0,
          params.acknowledgeTosBanRisk,
        );
      }
      const sealed =
        params.credentials !== undefined
          ? sealGatewayCredentials(vault, userId, params.credentials, null)
          : { vaultRef: null, authHint: null };
      const row = buildNewGatewayRow(userId, params, sealed, now());
      try {
        stream.commit((emit) => {
          store.insert(row);
          emit(userId, {
            type: "gateway.changed",
            data: { gateway: deps.viewOf(row) },
          });
        });
      } catch (err) {
        shredGatewayVaultRef(vault, userId, sealed.vaultRef);
        throw err;
      }
      if (row.enabled === 1 && deps.isStarted()) deps.startSession(row.id);
      return { gateway: deps.viewOf(store.get(userId, row.id) ?? row) };
    },

    "gateway.update": async (conn, params) => {
      const userId = conn.identity.userId;
      const cur = deps.ownGateway(userId, params.id);
      if (
        params.config !== undefined &&
        params.config.platform !== cur.platform
      ) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "gateway platform cannot be changed",
        );
      }
      deps.checkPrivateHost(userId, params.allowPrivateHost);
      const { next, transportChanged } = applyGatewayUpdateRow(
        cur,
        params,
        now(),
      );
      if (next.chat_mode === "allowed_groups") {
        const bot = deps.ownBot(userId, cur.bot_id);
        if (bot.primary === true) {
          throw new RpcError(
            ErrorCode.Conflict,
            "Your primary bot can't be used in multi-user group gateways. Set another bot as primary first.",
          );
        }
      }
      if (next.chat_mode === "allowed_groups") {
        const beforeGroups = new Set(
          parseGatewayGroups(cur.allowed_groups_json).map((g) => g.chatId),
        );
        const afterGroups = parseGatewayGroups(next.allowed_groups_json);
        const addedGroup = afterGroups.some((g) => !beforeGroups.has(g.chatId));
        const enabledGroupsMode =
          cur.chat_mode !== "allowed_groups" && afterGroups.length > 0;
        if (enabledGroupsMode || addedGroup) {
          deps.checkGatewayGroupTosRisk?.(
            userId,
            cur.bot_id,
            afterGroups.length,
            params.acknowledgeTosBanRisk,
          );
        }
      }
      stream.commit((emit) => {
        store.update(next);
        emit(userId, {
          type: "gateway.changed",
          data: { gateway: deps.viewOf(next) },
        });
      });
      if (next.enabled !== 1) await deps.stopSession(next.id);
      else if (cur.enabled !== 1 || transportChanged) {
        await deps.restartIfRunning(next);
      }
      return { gateway: deps.viewOf(store.get(userId, next.id) ?? next) };
    },

    "gateway.rotateCredentials": async (conn, params) => {
      const userId = conn.identity.userId;
      const cur = deps.ownGateway(userId, params.id);
      if (params.credentials.platform !== cur.platform) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "credentials platform must match gateway platform",
        );
      }
      let vaultRef = cur.vault_ref;
      let authHint = cur.auth_hint;
      let latest = cur;
      if (cur.platform === "whatsapp") {
        await deps.stopSession(cur.id);
        deps.authKvFor(cur).clear();
        latest = store.get(userId, cur.id) ?? cur;
        vaultRef = null;
        authHint = null;
      } else {
        ({ vaultRef, authHint } = sealGatewayCredentials(
          vault,
          userId,
          params.credentials,
          cur.vault_ref,
        ));
      }
      const next: GatewayRow = {
        ...latest,
        vault_ref: vaultRef,
        auth_hint: authHint,
        last_error: null,
        updated_at: now(),
      };
      stream.commit((emit) => {
        store.update(next);
        emit(userId, {
          type: "gateway.changed",
          data: { gateway: deps.viewOf(next) },
        });
      });
      await deps.restartIfRunning(next);
      return { gateway: deps.viewOf(store.get(userId, next.id) ?? next) };
    },

    "gateway.clearCredentials": async (conn, params) => {
      const userId = conn.identity.userId;
      const cur = deps.ownGateway(userId, params.id);
      await deps.stopSession(cur.id);
      const latest = store.get(userId, cur.id) ?? cur;
      deps.authKvFor(latest).clear();
      shredGatewayVaultRef(vault, userId, latest.vault_ref);
      const next: GatewayRow = {
        ...latest,
        enabled: 0,
        vault_ref: null,
        auth_hint: null,
        account_label: null,
        last_error: null,
        updated_at: now(),
      };
      stream.commit((emit) => {
        store.update(next);
        emit(userId, {
          type: "gateway.changed",
          data: { gateway: deps.viewOf(next) },
        });
      });
      return { gateway: deps.viewOf(next) };
    },

    "gateway.delete": async (conn, params) => {
      await deps.deleteGateway(
        deps.ownGateway(conn.identity.userId, params.id),
      );
      return { ok: true as const };
    },

    "gateway.test": async (conn, params): Promise<GatewayTestResult> => {
      const userId = conn.identity.userId;
      let config: GatewayPlatformConfig;
      let credentials: GatewayCredentialsInput | null;
      let allowPrivateHost: boolean;
      let authKv: GatewayEncryptedKvStore | undefined;

      if ("id" in params) {
        const row = deps.ownGateway(userId, params.id);
        if (
          params.config !== undefined &&
          params.config.platform !== row.platform
        ) {
          throw new RpcError(
            ErrorCode.InvalidParams,
            "config platform must match gateway platform",
          );
        }
        deps.checkPrivateHost(userId, params.allowPrivateHost);
        config = params.config ?? parseGatewayConfig(row);
        credentials = openGatewayCredentials(
          vault,
          userId,
          row.platform,
          row.vault_ref,
        );
        allowPrivateHost =
          (params.allowPrivateHost ?? row.allow_private_host === 1) &&
          deps.ownerMayUsePrivate(userId);
        if (row.platform === "whatsapp") authKv = deps.authKvFor(row);
      } else {
        deps.ownBot(userId, params.botId);
        deps.checkPrivateHost(userId, params.allowPrivateHost);
        if (params.credentials.platform !== params.config.platform) {
          throw new RpcError(
            ErrorCode.InvalidParams,
            "credentials platform must match config platform",
          );
        }
        config = params.config;
        credentials = params.credentials;
        allowPrivateHost =
          params.allowPrivateHost === true && deps.ownerMayUsePrivate(userId);
      }

      return runGatewayConnectionTest({
        adapters,
        config,
        credentials,
        allowPrivateHost,
        ...(authKv ? { authKv } : {}),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.pinnedFetch ? { pinnedFetch: deps.pinnedFetch } : {}),
        ...(deps.lookup ? { lookup: deps.lookup } : {}),
        logger,
        now,
      });
    },

    "gateway.connect": (conn, params) => {
      const userId = conn.identity.userId;
      const cur = deps.ownGateway(userId, params.id);
      deps.ownBot(userId, cur.bot_id);
      const next: GatewayRow = {
        ...cur,
        enabled: 1,
        last_error: null,
        updated_at: now(),
      };
      stream.commit((emit) => {
        store.update(next);
        emit(userId, {
          type: "gateway.changed",
          data: { gateway: deps.viewOf(next) },
        });
      });
      deps.startSession(next.id);
      return { gateway: deps.viewOf(store.get(userId, next.id) ?? next) };
    },

    "gateway.disconnect": async (conn, params) => {
      const userId = conn.identity.userId;
      const cur = deps.ownGateway(userId, params.id);
      await deps.stopSession(cur.id);
      const latest = store.get(userId, cur.id) ?? cur;
      const next: GatewayRow = { ...latest, enabled: 0, updated_at: now() };
      stream.commit((emit) => {
        store.update(next);
        emit(userId, {
          type: "gateway.changed",
          data: { gateway: deps.viewOf(next) },
        });
      });
      return { gateway: deps.viewOf(next) };
    },

    "gateway.qr": (conn, params): GatewayQrResult => {
      const row = deps.ownGateway(conn.identity.userId, params.id);
      const qr = deps.getLiveQr(row.id);
      return {
        gatewayId: row.id,
        status: deps.getStatus(row.id),
        qrSvgDataUrl: qr?.dataUrl ?? null,
        updatedAt: qr?.updatedAt ?? null,
        expiresAt: qr?.expiresAt ?? null,
      };
    },

    "gateway.blocked.list": (
      conn,
      params,
    ): { blocked: GatewayBlockedAttemptView[] } => {
      const row = deps.ownGateway(conn.identity.userId, params.id);
      return {
        blocked: store
          .listBlocked(row.user_id, row.id)
          .map(blockedAttemptViewOf),
      };
    },

    "gateway.blocked.clear": (conn, params) => {
      const row = deps.ownGateway(conn.identity.userId, params.id);
      const cleared = store.clearBlocked(row.user_id, row.id);
      deps.clearBlockedThrottle(row.id);
      if (cleared > 0) deps.emitChanged(row);
      return { cleared };
    },
  };
}
