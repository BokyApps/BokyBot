/**
 * Per-gateway outbound session supervisor: manages connection lifecycle,
 * terminal error stopping, bounded exponential reconnect, and clean teardown.
 */
import type {
  BotGatewayId,
  GatewayConnectionStatus,
  UserId,
} from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import type { PinnedFetch } from "../net/egress.ts";
import type { Lookup } from "../providers/hosts.ts";
import type { Storage } from "../storage/index.ts";
import type { Vault } from "../vault/index.ts";
import { openGatewayCredentials } from "./credentials.ts";
import { applyGatewayStatusUpdate } from "./routes.ts";
import {
  cleanOneLine,
  computeReconnectDelayMs,
  sleepAbortable,
} from "./security.ts";
import {
  type GatewayRow,
  type GatewayStore,
  parseGatewayConfig,
} from "./store.ts";
import type {
  GatewayAdapterRegistry,
  GatewayEncryptedKvStore,
  GatewayInboundEvent,
  GatewaySessionHandle,
} from "./types.ts";

export interface ActiveGatewaySession {
  controller: AbortController;
  done: Promise<void>;
  handle: GatewaySessionHandle | null;
  status: GatewayConnectionStatus;
  connectedSince: number | null;
  lastError: string | null;
}

export interface GatewaySessionSupervisorDeps {
  store: GatewayStore;
  storage: Pick<Storage, "users" | "bots">;
  vault: Pick<Vault, "get">;
  adapters: GatewayAdapterRegistry;
  logger: Logger;
  now: () => number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  stableUptimeMs: number;
  fetch?: typeof globalThis.fetch;
  pinnedFetch?: PinnedFetch;
  lookup?: Lookup;
  isClosed: () => boolean;
  ownerMayUsePrivate: (userId: UserId) => boolean;
  authKvFor: (
    row: Pick<GatewayRow, "user_id" | "id">,
  ) => GatewayEncryptedKvStore;
  scrubForRow: (row: GatewayRow, text: string) => string;
  restingStatusOf: (row: GatewayRow) => GatewayConnectionStatus;
  onQr: (id: BotGatewayId, raw: string | null, ttlMs?: number) => void;
  clearQr: (id: BotGatewayId) => void;
  emitChanged: (row: GatewayRow) => void;
  onInbound: (
    gatewayId: BotGatewayId,
    event: GatewayInboundEvent,
  ) => Promise<void>;
}

export function createGatewaySessionSupervisor(
  deps: GatewaySessionSupervisorDeps,
) {
  const sessions = new Map<BotGatewayId, ActiveGatewaySession>();

  const stop = async (id: BotGatewayId): Promise<void> => {
    const active = sessions.get(id);
    if (!active) return;
    sessions.delete(id);
    deps.clearQr(id);
    active.controller.abort();
    const handle = active.handle;
    active.handle = null;
    if (handle) await handle.close().catch(() => {});
    await active.done.catch(() => {});
  };

  /** Detaches and aborts a session synchronously, returning async close promises for tracking. */
  const abortSync = (id: BotGatewayId): Promise<unknown>[] => {
    const active = sessions.get(id);
    if (!active) return [];
    sessions.delete(id);
    deps.clearQr(id);
    active.controller.abort();
    const handle = active.handle;
    active.handle = null;
    const out: Promise<unknown>[] = [];
    if (handle) out.push(handle.close().catch(() => {}));
    out.push(active.done.catch(() => {}));
    return out;
  };

  const start = (id: BotGatewayId): void => {
    if (deps.isClosed()) return;
    const existing = sessions.get(id);
    if (existing && !existing.controller.signal.aborted) return;

    const controller = new AbortController();
    const state: ActiveGatewaySession = {
      controller,
      done: Promise.resolve(),
      handle: null,
      status: "connecting",
      connectedSince: null,
      lastError: null,
    };
    sessions.set(id, state);

    const failTerminal = (row: GatewayRow, msg: string) => {
      state.status = "error";
      state.lastError = msg;
      deps.store.saveRuntimeStatus(
        row.id,
        row.account_label,
        row.last_connected_at,
        msg,
        deps.now(),
      );
      const fresh = deps.store.getById(row.id);
      if (fresh) deps.emitChanged(fresh);
    };

    state.done = (async () => {
      let attempt = 0;
      while (!controller.signal.aborted && !deps.isClosed()) {
        const row = deps.store.getById(id);
        if (row?.enabled !== 1) break;
        const user = deps.storage.users.get(row.user_id);
        const bot = deps.storage.bots.get(row.user_id, row.bot_id);
        if (!user || user.disabled || !bot || bot.archivedAt !== undefined) {
          break;
        }
        const adapter = deps.adapters.get(row.platform);
        if (!adapter) {
          failTerminal(
            row,
            `Adapter not available for platform ${row.platform}`,
          );
          break;
        }
        const creds = openGatewayCredentials(
          deps.vault,
          row.user_id,
          row.platform,
          row.vault_ref,
        );
        if (
          creds === null &&
          row.platform !== "whatsapp" &&
          row.platform !== "ntfy"
        ) {
          failTerminal(row, "Missing gateway credentials");
          break;
        }

        state.status = "connecting";
        state.connectedSince = null;
        deps.emitChanged(row);

        let closedResolve: (() => void) | undefined;
        const waitForExit = new Promise<void>((r) => {
          closedResolve = r;
        });
        let terminalStop = false;

        try {
          const handle = await adapter.connect({
            gatewayId: row.id,
            config: parseGatewayConfig(row),
            credentials: creds,
            allowPrivateHost:
              row.allow_private_host === 1 &&
              deps.ownerMayUsePrivate(row.user_id),
            cursor: row.cursor_text,
            authKv: deps.authKvFor(row),
            logger: deps.logger,
            ...(deps.fetch ? { fetch: deps.fetch } : {}),
            ...(deps.pinnedFetch ? { pinnedFetch: deps.pinnedFetch } : {}),
            ...(deps.lookup ? { lookup: deps.lookup } : {}),
            now: deps.now,
            signal: controller.signal,
            onInbound: (event) => deps.onInbound(row.id, event),
            onStatus: (update) =>
              applyGatewayStatusUpdate({
                store: deps.store,
                gatewayId: row.id,
                state,
                update,
                stableUptimeMs: deps.stableUptimeMs,
                now: deps.now,
                scrubForRow: deps.scrubForRow,
                clearQr: deps.clearQr,
                emitChanged: deps.emitChanged,
                cleanLabel: cleanOneLine,
                onResetAttempt: () => {
                  attempt = 0;
                },
                onTerminalStop: () => {
                  terminalStop = true;
                  closedResolve?.();
                },
              }),
            onQr: (qrRawText, ttlMs) => {
              deps.onQr(row.id, qrRawText, ttlMs);
              if (qrRawText !== null) state.status = "qr_ready";
              const updated = deps.store.getById(row.id);
              if (updated) deps.emitChanged(updated);
            },
            onSaveCursor: (cursor) =>
              deps.store.saveCursor(row.id, cursor, deps.now()),
          });

          state.handle = handle;
          await Promise.race([
            waitForExit,
            new Promise<void>((resolve) => {
              if (controller.signal.aborted) resolve();
              else
                controller.signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
            }),
          ]);
          const toClose = state.handle;
          state.handle = null;
          if (toClose) await toClose.close().catch(() => {});
          if (terminalStop || controller.signal.aborted || deps.isClosed()) {
            break;
          }
        } catch (err) {
          state.handle = null;
          const cur = deps.store.getById(id);
          const cleanErr = cur
            ? deps
                .scrubForRow(
                  cur,
                  err instanceof Error ? err.message : String(err),
                )
                .slice(0, 500)
            : "Connection error";
          state.lastError = cleanErr;
          if (cur) {
            deps.store.saveRuntimeStatus(
              cur.id,
              cur.account_label,
              cur.last_connected_at,
              cleanErr,
              deps.now(),
            );
          }
        }

        if (controller.signal.aborted || deps.isClosed()) break;
        const stillEnabled = deps.store.getById(id);
        if (stillEnabled?.enabled !== 1) break;
        if (
          state.connectedSince !== null &&
          deps.now() - state.connectedSince >= deps.stableUptimeMs
        ) {
          attempt = 0;
        }
        state.connectedSince = null;
        state.status = "reconnecting";
        deps.emitChanged(stillEnabled);
        await sleepAbortable(
          computeReconnectDelayMs(
            attempt++,
            deps.backoffBaseMs,
            deps.backoffMaxMs,
          ),
          controller.signal,
        );
      }

      if (sessions.get(id) === state) {
        const finalRow = deps.store.getById(id);
        state.status =
          state.status === "error" ||
          (finalRow !== null && deps.restingStatusOf(finalRow) === "error")
            ? "error"
            : "disconnected";
        sessions.delete(id);
        deps.clearQr(id);
        if (finalRow) deps.emitChanged(finalRow);
      }
    })();
  };

  return {
    get: (id: BotGatewayId) => sessions.get(id),
    start,
    stop,
    abortSync,
    async stopAll() {
      await Promise.allSettled([...sessions.keys()].map((id) => stop(id)));
      sessions.clear();
    },
  };
}
