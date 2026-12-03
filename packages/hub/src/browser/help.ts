/**
 * RD-01: the Hub's half of handing a bot's browser page to its owner.
 *
 * The node's `browser` tool calls `ask_person`, registers the call here (the agent loop does
 * that before dispatch), and sends `takeover.open`. From then on this service is the only
 * broker:
 *
 *   node ──takeover.open──► Hub ──browser.help──► the bot's owner's chat
 *   owner ──takeover.start──► Hub ──takeover.watch──► node (screencast starts)
 *   node ──takeover.frame──► Hub ──takeover.frame──► the one viewer's connection
 *   owner ──takeover.input──► Hub ──takeover.input──► node (CDP)
 *   owner ──takeover.finish(done|cancel)──► Hub ──takeover.finish──► node (tool returns)
 *
 * Security (🛡), and why each rule is here rather than only in the node:
 * - **The bot's owner is the only person.** The run's user must own the bot (a shared bot's
 *   run may not ask), and only that user's connections may start, drive or finish a help.
 *   Another user's help is NotFound, never an existence oracle (INV-04).
 * - **Ten minutes, then over.** A timer ends the session, tells the node so its tool
 *   returns, and resolves the card. The session also ends when its run's call ends
 *   (`endCall`, from the agent loop) or its node disconnects.
 * - **Only while someone watches.** `takeover.watch` starts the screencast; `leave`, an
 *   expired session, a closed viewer connection or a replaced viewer stops it. Frames are
 *   never stored, logged or replayed: they are forwarded to the one viewer and dropped.
 * - **Nothing typed is kept.** Input is forwarded and forgotten; no log line carries it,
 *   and the audit/trace never see it. The tool's own result is the page afterwards.
 * - A second `takeover.open` for the same call (a node retry) gets the same help back; a
 *   stale or unknown call is refused before anything is created.
 */
import {
  BROWSER_HELP_TTL_MS,
  type BrowserHelp,
  type BrowserHelpCall,
  type BrowserHelpId,
  type BrowserHelpStatus,
  type ClientToHub,
  type DeviceId,
  ErrorCode,
  type NodeToHub,
  newId,
  RpcError,
  type TakeoverEndReason,
  type TakeoverFrame,
  type TakeoverOutcome,
  type ToolCallId,
} from "@bokybot/protocol";
import type { ClientConnection, NodeConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { NodeRegistry } from "../nodes/registry.ts";
import type { ToolRouter } from "../nodes/router.ts";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/index.ts";

/** The most calls held before a dispatch is forced to clean up (a missed `endCall`). */
const MAX_REGISTERED_CALLS = 4_096;
/** How long the Hub waits for a node to start or stop the screencast. */
const NODE_WATCH_TIMEOUT_MS = 5_000;
/** How long the Hub waits for one input event to be applied. Kept short: input is live. */
const NODE_INPUT_TIMEOUT_MS = 3_000;
/** How long the Hub waits for the node to take the person's answer. */
const NODE_FINISH_TIMEOUT_MS = 5_000;

export interface BrowserHelpOptions {
  storage: Pick<Storage, "bots" | "runs">;
  stream: Pick<EventStream, "publish">;
  router: Pick<ToolRouter, "isPendingCall">;
  registry: Pick<NodeRegistry, "get">;
  logger: Logger;
  now?: () => number;
  ttlMs?: number;
}

interface Session {
  help: BrowserHelp;
  call: BrowserHelpCall;
  /** The one connection watching, if any. Frames go nowhere else. */
  viewer: ClientConnection | undefined;
  lastSeq: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  ended: boolean;
}

export interface BrowserHelpService {
  /** Plug into `composeHandlers`: the node's `takeover.*` and the client's. */
  readonly handler: {
    node: PeerHandler<typeof NodeToHub, NodeConnection>;
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
  /** The agent loop: this call is a `browser` `ask_person` about to be dispatched. */
  registerCall(call: BrowserHelpCall): void;
  /** The call ended (whatever its result): nothing may be driven under it any more. */
  endCall(callId: ToolCallId): void;
  /** A node went away: end its helps rather than wait for their timers. */
  deviceGone(deviceId: DeviceId): void;
  /** For tests and health checks. */
  get(helpId: BrowserHelpId): BrowserHelp | undefined;
  /** Stops the timers (Hub shutdown). */
  close(): void;
}

function statusFor(outcome: TakeoverOutcome): BrowserHelpStatus {
  return outcome === "done"
    ? "done"
    : outcome === "cancel"
      ? "cancelled"
      : "expired";
}

function reasonFor(status: BrowserHelpStatus): TakeoverEndReason {
  return status === "done"
    ? "done"
    : status === "cancelled"
      ? "cancelled"
      : "expired";
}

export function createBrowserHelp(
  options: BrowserHelpOptions,
): BrowserHelpService {
  const log = options.logger;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? BROWSER_HELP_TTL_MS;
  /** Calls the agent loop registered, until their result arrives. */
  const registered = new Map<ToolCallId, BrowserHelpCall>();
  const sessions = new Map<BrowserHelpId, Session>();
  const byCall = new Map<ToolCallId, BrowserHelpId>();

  const publish = (help: BrowserHelp): void => {
    try {
      options.stream.publish(help.userId, {
        type: "browser.help",
        data: { help },
      });
    } catch (error) {
      // A deleted conversation (G7) or a storage hiccup must not crash a call: the card
      // is best effort, and the run still gets its result.
      log.debug("could not publish a browser help", {
        helpId: help.id,
        error: error instanceof Error ? error.name : typeof error,
      });
    }
  };

  const live = (deviceId: DeviceId) => options.registry.get(deviceId);

  const unwatch = (session: Session): void => {
    session.viewer = undefined;
    if (session.help.status === "watching") {
      session.help = { ...session.help, status: "waiting" };
      publish(session.help);
    }
    const node = live(session.help.deviceId);
    if (!node || session.ended) return;
    void node.conn
      .request(
        "takeover.unwatch",
        { callId: session.call.callId, helpId: session.help.id },
        { timeoutMs: NODE_WATCH_TIMEOUT_MS },
      )
      .catch(() => {});
  };

  const end = (
    session: Session,
    status: BrowserHelpStatus,
    reason: TakeoverEndReason,
    tellNode: boolean,
  ): void => {
    if (session.ended) return;
    session.ended = true;
    if (session.timer !== undefined) clearTimeout(session.timer);
    session.help = { ...session.help, status };
    sessions.delete(session.help.id);
    byCall.delete(session.call.callId);
    publish(session.help);
    const viewer = session.viewer;
    session.viewer = undefined;
    if (viewer) {
      viewer.notify("takeover.ended", { helpId: session.help.id, reason });
    }
    if (tellNode) {
      const node = live(session.help.deviceId);
      node?.conn
        .request(
          "takeover.finish",
          {
            callId: session.call.callId,
            helpId: session.help.id,
            outcome:
              status === "done"
                ? "done"
                : status === "cancelled"
                  ? "cancel"
                  : "expired",
          },
          { timeoutMs: NODE_FINISH_TIMEOUT_MS },
        )
        .catch(() => {});
    }
  };

  const expire = (session: Session): void => {
    end(session, "expired", "expired", true);
  };

  const schedule = (session: Session): void => {
    const remaining = Math.max(0, session.help.expiresAt - now());
    session.timer = setTimeout(() => expire(session), remaining);
    session.timer.unref?.();
  };

  const sessionOf = (helpId: BrowserHelpId): Session | undefined =>
    sessions.get(helpId);

  /** The viewer's connection, or a refusal. Another user's help is NotFound (INV-04). */
  const forViewer = (
    conn: ClientConnection,
    helpId: BrowserHelpId,
  ): Session => {
    const session = sessionOf(helpId);
    if (!session || session.help.userId !== conn.identity.userId) {
      throw new RpcError(ErrorCode.NotFound, "not found");
    }
    if (session.ended || now() > session.help.expiresAt) {
      expire(session);
      throw new RpcError(ErrorCode.Conflict, "this handover has ended");
    }
    return session;
  };

  const requireViewer = (conn: ClientConnection, session: Session): void => {
    if (session.viewer !== conn) {
      throw new RpcError(ErrorCode.Conflict, "this page is not being watched");
    }
  };

  const nodeHandler: PeerHandler<typeof NodeToHub, NodeConnection> = {
    onClose: (conn) => {
      // A node that went away cannot show a page: end its helps now.
      for (const session of [...sessions.values()]) {
        if (session.help.deviceId === conn.identity.deviceId) {
          end(session, "expired", "device_gone", false);
        }
      }
    },
    methods: {
      "takeover.open": (conn, params) => {
        const deviceId = conn.identity.deviceId;
        const node = live(deviceId);
        if (!node || node.conn !== conn) {
          throw new RpcError(
            ErrorCode.Forbidden,
            "not this device's connection",
          );
        }
        const call = registered.get(params.callId);
        if (!call || call.deviceId !== deviceId) {
          throw new RpcError(ErrorCode.NotFound, "not found");
        }
        // The call must really be running: a stale registration cannot open a card.
        if (!options.router.isPendingCall(deviceId, params.callId)) {
          throw new RpcError(ErrorCode.Conflict, "the call is not running");
        }
        if (call.unattended) {
          throw new RpcError(
            ErrorCode.Forbidden,
            "a routine has nobody to ask",
          );
        }
        const bot = options.storage.bots.getVisible(call.userId, call.botId);
        if (!bot || bot.userId !== call.userId) {
          // A shared bot's run: only the bot's own owner may be asked (RD-01).
          throw new RpcError(
            ErrorCode.Forbidden,
            "only the bot's owner can be asked",
          );
        }
        const existing = byCall.get(call.callId);
        if (existing !== undefined) {
          const session = sessions.get(existing);
          if (!session || session.ended) {
            throw new RpcError(ErrorCode.Conflict, "already asked");
          }
          return {
            helpId: session.help.id,
            expiresAt: session.help.expiresAt,
          };
        }
        const at = now();
        const help: BrowserHelp = {
          id: newId("browserHelp"),
          userId: call.userId,
          runId: call.runId,
          conversationId: call.conversationId,
          botId: call.botId,
          deviceId,
          host: params.host,
          reason: params.reason,
          status: "waiting",
          createdAt: at,
          expiresAt: at + ttlMs,
        };
        const session: Session = {
          help,
          call,
          viewer: undefined,
          lastSeq: -1,
          timer: undefined,
          ended: false,
        };
        sessions.set(help.id, session);
        byCall.set(call.callId, help.id);
        schedule(session);
        publish(help);
        log.info("a bot asked its owner for browser help", {
          helpId: help.id,
          deviceId,
          botId: call.botId,
        });
        return { helpId: help.id, expiresAt: help.expiresAt };
      },

      "takeover.frame": (conn, params) => {
        const session = sessionOf(params.helpId);
        if (
          !session ||
          session.ended ||
          session.help.deviceId !== conn.identity.deviceId ||
          session.call.callId !== params.callId ||
          session.help.status !== "watching" ||
          session.viewer === undefined
        ) {
          return;
        }
        if (params.seq <= session.lastSeq) return;
        session.lastSeq = params.seq;
        const frame: TakeoverFrame = {
          helpId: params.helpId,
          seq: params.seq,
          data: params.data,
          width: params.width,
          height: params.height,
        };
        if (!session.viewer.notify("takeover.frame", frame)) {
          // The viewer's connection could not take it: stop the screencast rather than
          // let the node keep encoding frames nobody sees.
          unwatch(session);
        }
      },

      "takeover.closed": (conn, params) => {
        const session = sessionOf(params.helpId);
        if (
          !session ||
          session.help.deviceId !== conn.identity.deviceId ||
          session.call.callId !== params.callId
        ) {
          // Already ended, or never ours: idempotent, so a resent close is no error.
          return { ok: true as const };
        }
        const status = statusFor(params.outcome);
        end(session, status, reasonFor(status), false);
        return { ok: true as const };
      },
    },
  };

  const clientHandler: PeerHandler<typeof ClientToHub, ClientConnection> = {
    onClose: (conn) => {
      // A closed tab stops watching: the node stops its screencast and the bot stays
      // paused for the owner to come back.
      for (const session of [...sessions.values()]) {
        if (session.viewer === conn) unwatch(session);
      }
    },
    methods: {
      "takeover.start": async (conn, params) => {
        const session = forViewer(conn, params.helpId);
        const node = live(session.help.deviceId);
        if (!node) {
          throw new RpcError(ErrorCode.Conflict, "the device is offline");
        }
        // One viewer at a time. The previous one is told, so its overlay can close rather
        // than show a frozen last frame forever.
        if (session.viewer && session.viewer !== conn) {
          session.viewer.notify("takeover.ended", {
            helpId: session.help.id,
            reason: "replaced",
          });
        }
        session.viewer = conn;
        session.help = { ...session.help, status: "watching" };
        publish(session.help);
        try {
          await node.conn.request(
            "takeover.watch",
            {
              callId: session.call.callId,
              helpId: session.help.id,
              viewport: params.viewport,
            },
            { timeoutMs: NODE_WATCH_TIMEOUT_MS },
          );
        } catch {
          if (session.viewer === conn) session.viewer = undefined;
          session.help = { ...session.help, status: "waiting" };
          publish(session.help);
          throw new RpcError(
            ErrorCode.Conflict,
            "the page could not be shown right now",
          );
        }
        return { help: session.help };
      },

      "takeover.input": async (conn, params) => {
        const session = forViewer(conn, params.helpId);
        requireViewer(conn, session);
        const node = live(session.help.deviceId);
        if (!node) {
          throw new RpcError(ErrorCode.Conflict, "the device is offline");
        }
        try {
          await node.conn.request(
            "takeover.input",
            {
              callId: session.call.callId,
              helpId: session.help.id,
              event: params.event,
            },
            { timeoutMs: NODE_INPUT_TIMEOUT_MS },
          );
        } catch (error) {
          if (error instanceof RpcError && error.code === ErrorCode.NotFound) {
            // The node no longer has the call: the session is over even if the Hub has not
            // heard it yet.
            end(session, "expired", "run_ended", false);
            throw new RpcError(ErrorCode.Conflict, "this handover has ended");
          }
          throw new RpcError(ErrorCode.Internal, "the page did not take that");
        }
        return { ok: true as const };
      },

      "takeover.leave": (conn, params) => {
        const session = forViewer(conn, params.helpId);
        if (session.viewer === conn) unwatch(session);
        return { ok: true as const };
      },

      "takeover.finish": async (conn, params) => {
        const session = forViewer(conn, params.helpId);
        requireViewer(conn, session);
        const node = live(session.help.deviceId);
        if (node) {
          try {
            await node.conn.request(
              "takeover.finish",
              {
                callId: session.call.callId,
                helpId: session.help.id,
                outcome: params.outcome === "done" ? "done" : "cancel",
              },
              { timeoutMs: NODE_FINISH_TIMEOUT_MS },
            );
          } catch {
            // The node is gone or too slow: end the Hub's side anyway. Its call ends with
            // the run or the tool's own timer, and the card must not outlive them.
            log.debug("the node did not take a handover's answer", {
              helpId: session.help.id,
            });
          }
        }
        end(
          session,
          statusFor(params.outcome === "done" ? "done" : "cancel"),
          params.outcome === "done" ? "done" : "cancelled",
          false,
        );
        return { ok: true as const };
      },
    },
  };

  return {
    handler: { node: nodeHandler, client: clientHandler },

    registerCall(call) {
      registered.set(call.callId, call);
      while (registered.size > MAX_REGISTERED_CALLS) {
        const oldest = registered.keys().next().value;
        if (oldest === undefined) break;
        registered.delete(oldest);
      }
    },

    endCall(callId) {
      registered.delete(callId);
      const helpId = byCall.get(callId);
      if (helpId === undefined) return;
      const session = sessions.get(helpId);
      if (session) end(session, "cancelled", "run_ended", false);
    },

    deviceGone(deviceId) {
      for (const session of [...sessions.values()]) {
        if (session.help.deviceId === deviceId) {
          end(session, "expired", "device_gone", false);
        }
      }
    },

    get(helpId) {
      return sessions.get(helpId)?.help;
    },

    close() {
      for (const session of [...sessions.values()]) {
        if (session.timer !== undefined) clearTimeout(session.timer);
        session.ended = true;
      }
      sessions.clear();
      byCall.clear();
      registered.clear();
    },
  };
}
