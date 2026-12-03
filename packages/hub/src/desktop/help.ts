/**
 * RD-05: the Hub's half of handing a desktop box to its owner — the chat card with its
 * **Open desktop** button, and the broker behind it.
 *
 * The node's `desktop` tool calls `ask_person`, registers the call here (the agent loop
 * does that before dispatch), and sends `desktophelp.open`. From then on this service is
 * the only broker:
 *
 *   node ──desktophelp.open──► Hub ──desktop.help──► the run user's chat
 *   owner ──desktophelp.finish(done|cancel)──► Hub ──desktophelp.finish──► node
 *                                          (the tool returns its fixed sentence)
 *
 * The **Open desktop** button itself never passes through here: the card opens the box
 * with the same sign-in-backed `/desktop/session` cookie flow Settings → Devices uses,
 * so the box's own owner-only rules apply unchanged. This service only decides who may
 * *finish* a hand-off, and when one is over.
 *
 * Security (🛡), and why each rule is here rather than only in the node:
 * - **The box's owner is the only person.** The run's user must own the bot (a shared
 *   bot's run may not ask) *and* the device — the same `devices.get` check the desktop
 *   routes make — and only that user's connections may finish a hand-off. Another user's
 *   hand-off is NotFound, never an existence oracle (INV-04).
 * - **Ten minutes, then over.** A timer ends the hand-off, tells the node so its tool
 *   returns, and resolves the card. It also ends when its run's call ends (`endCall`,
 *   from the agent loop) or its node disconnects.
 * - **Nothing the person did comes back.** The card carries only the bot's one-line
 *   reason; what the person does inside the desktop goes through the box's own cookie
 *   tunnel and nowhere near an event, a trace or the model. The tool's result is one
 *   fixed sentence.
 * - A second `desktophelp.open` for the same call (a node retry) gets the same hand-off
 *   back; a stale or unknown call is refused before anything is created.
 */
import {
  type ClientToHub,
  DESKTOP_HELP_TTL_MS,
  type DesktopBoxId,
  type DesktopHelp,
  type DesktopHelpCall,
  type DesktopHelpId,
  type DesktopHelpStatus,
  type DeviceId,
  ErrorCode,
  type NodeToHub,
  newId,
  RpcError,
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
/** How long the Hub waits for the node to take the person's answer. */
const NODE_FINISH_TIMEOUT_MS = 5_000;

export interface DesktopHelpOptions {
  storage: Pick<Storage, "bots" | "devices">;
  stream: Pick<EventStream, "publish">;
  router: Pick<ToolRouter, "isPendingCall">;
  registry: Pick<NodeRegistry, "get">;
  logger: Logger;
  now?: () => number;
  ttlMs?: number;
}

interface Session {
  help: DesktopHelp;
  call: DesktopHelpCall;
  timer: ReturnType<typeof setTimeout> | undefined;
  ended: boolean;
}

export interface DesktopHelpService {
  /** Plug into `composeHandlers`: the node's and the client's `desktophelp.*`. */
  readonly handler: {
    node: PeerHandler<typeof NodeToHub, NodeConnection>;
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
  /** The agent loop: this call is a `desktop` `ask_person` about to be dispatched. */
  registerCall(call: DesktopHelpCall): void;
  /** The call ended (whatever its result): its card may not stay open under it. */
  endCall(callId: ToolCallId): void;
  /** A node went away: end its hand-offs rather than wait for their timers. */
  deviceGone(deviceId: DeviceId): void;
  /** For tests and health checks. */
  get(helpId: DesktopHelpId): DesktopHelp | undefined;
  /** Stops the timers (Hub shutdown). */
  close(): void;
}

function statusFor(outcome: TakeoverOutcome): DesktopHelpStatus {
  return outcome === "done"
    ? "done"
    : outcome === "cancel"
      ? "cancelled"
      : "expired";
}

export function createDesktopHelp(
  options: DesktopHelpOptions,
): DesktopHelpService {
  const log = options.logger;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DESKTOP_HELP_TTL_MS;
  /** Calls the agent loop registered, until their result arrives. */
  const registered = new Map<ToolCallId, DesktopHelpCall>();
  const sessions = new Map<DesktopHelpId, Session>();
  const byCall = new Map<ToolCallId, DesktopHelpId>();

  const publish = (help: DesktopHelp): void => {
    try {
      options.stream.publish(help.userId, {
        type: "desktop.help",
        data: { help },
      });
    } catch (error) {
      // A deleted conversation (G7) or a storage hiccup must not crash a call: the card
      // is best effort, and the run still gets its result.
      log.debug("could not publish a desktop hand-off", {
        helpId: help.id,
        error: error instanceof Error ? error.name : typeof error,
      });
    }
  };

  const live = (deviceId: DeviceId) => options.registry.get(deviceId);

  /**
   * The run's user must own the device as well as the bot — the desktop routes' own rule
   * (`devices.get` is the owner's row only; a shared user and an unknown id are the same
   * answer). Checked before anything is created, so no card exists to leak.
   */
  const ownsDevice = (call: DesktopHelpCall): boolean => {
    const device = options.storage.devices.get(call.userId, call.deviceId);
    return device !== null && device.revokedAt === undefined;
  };

  const end = (
    session: Session,
    status: DesktopHelpStatus,
    tellNode: boolean,
  ): void => {
    if (session.ended) return;
    session.ended = true;
    if (session.timer !== undefined) clearTimeout(session.timer);
    session.help = { ...session.help, status };
    sessions.delete(session.help.id);
    byCall.delete(session.call.callId);
    publish(session.help);
    if (tellNode) {
      const node = live(session.help.deviceId);
      node?.conn
        .request(
          "desktophelp.finish",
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
        .catch(() => {
          // The node is gone or slow: the Hub's side is over anyway. The node's own
          // window ends its call, and the card must not outlive it.
        });
    }
  };

  const expire = (session: Session): void => {
    end(session, "expired", true);
  };

  const schedule = (session: Session): void => {
    const remaining = Math.max(0, session.help.expiresAt - now());
    session.timer = setTimeout(() => expire(session), remaining);
    session.timer.unref?.();
  };

  const nodeHandler: PeerHandler<typeof NodeToHub, NodeConnection> = {
    onClose: (conn) => {
      // A node that went away cannot hold a box for anyone: end its hand-offs now.
      for (const session of [...sessions.values()]) {
        if (session.help.deviceId === conn.identity.deviceId) {
          end(session, "expired", false);
        }
      }
    },
    methods: {
      "desktophelp.open": (conn, params) => {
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
          // A shared bot's run: only the bot's own owner may be asked (RD-01's rule).
          throw new RpcError(
            ErrorCode.Forbidden,
            "only the bot's owner can be asked",
          );
        }
        if (!ownsDevice(call)) {
          // The box is the device's, so the run's user must own that device too (RD-05).
          throw new RpcError(
            ErrorCode.Forbidden,
            "only the device's owner can be asked",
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
        const help: DesktopHelp = {
          id: newId("desktopHelp"),
          userId: call.userId,
          runId: call.runId,
          conversationId: call.conversationId,
          botId: call.botId,
          deviceId,
          boxId: params.boxId,
          reason: params.reason,
          status: "waiting",
          createdAt: at,
          expiresAt: at + ttlMs,
        };
        const session: Session = {
          help,
          call,
          timer: undefined,
          ended: false,
        };
        sessions.set(help.id, session);
        byCall.set(call.callId, help.id);
        schedule(session);
        publish(help);
        log.info("a bot asked its owner to take the desktop over", {
          helpId: help.id,
          deviceId,
          botId: call.botId,
        });
        return { helpId: help.id, expiresAt: help.expiresAt };
      },

      "desktophelp.closed": (conn, params) => {
        const session = sessions.get(params.helpId);
        if (
          !session ||
          session.help.deviceId !== conn.identity.deviceId ||
          session.call.callId !== params.callId
        ) {
          // Already ended, or never ours: idempotent, so a resent close is no error.
          return { ok: true as const };
        }
        end(session, statusFor(params.outcome), false);
        return { ok: true as const };
      },
    },
  };

  const clientHandler: PeerHandler<typeof ClientToHub, ClientConnection> = {
    methods: {
      "desktophelp.finish": async (conn, params) => {
        // Only the hand-off's own user, straight from the authenticated connection
        // (INV-03, INV-04). Another user's is NotFound, so it is not an oracle.
        const session = sessions.get(params.helpId);
        if (!session || session.help.userId !== conn.identity.userId) {
          throw new RpcError(ErrorCode.NotFound, "not found");
        }
        if (session.ended || now() > session.help.expiresAt) {
          expire(session);
          throw new RpcError(ErrorCode.Conflict, "this hand-off has ended");
        }
        const node = live(session.help.deviceId);
        if (node) {
          try {
            await node.conn.request(
              "desktophelp.finish",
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
            log.debug("the node did not take a desktop hand-off's answer", {
              helpId: session.help.id,
            });
          }
        }
        end(
          session,
          statusFor(params.outcome === "done" ? "done" : "cancel"),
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
      if (session) end(session, "cancelled", false);
    },

    deviceGone(deviceId) {
      for (const session of [...sessions.values()]) {
        if (session.help.deviceId === deviceId) {
          end(session, "expired", false);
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
