/**
 * RD-01: the node's half of a browser handover — one live session per `ask_person` call.
 *
 * The `browser` tool opens the session (`open`) and waits; the call manager owns the object
 * and routes the Hub's `takeover.watch` / `takeover.unwatch` / `takeover.input` /
 * `takeover.finish` messages to it; the tool sets the four callbacks below. Everything the
 * session sends goes through {@link PersonLink}, which the call manager wires to the live
 * Hub connection, so a reconnect simply means the next frame uses the new link and the
 * session survives (the Hub ends it if the viewer is gone).
 *
 * The session is deliberately paranoid: a message is accepted only for this call and this
 * help id, frames are only sent once somebody watched (the Hub's `watch`), and every input
 * passes the protocol's own schema again before the page sees it. It never logs or returns
 * what the person typed.
 *
 * A watch or a finish can arrive before `open` has resolved or before the tool has set its
 * callbacks (the owner may click Take over the instant the card appears). Those are held
 * and delivered as soon as both the help id and the handler are known, so a fast person
 * never sees a live view that never starts.
 */
import type {
  BrowserHelpId,
  TakeoverInput,
  TakeoverOutcome,
  TakeoverViewport,
  ToolCallId,
} from "@bokybot/protocol";
import { TakeoverInput as TakeoverInputSchema } from "@bokybot/protocol";

/** What the session needs from the live node link. */
export interface PersonLink {
  open(params: {
    callId: ToolCallId;
    reason: string;
    host: string;
  }): Promise<{ helpId: BrowserHelpId; expiresAt: number }>;
  frame(params: {
    callId: ToolCallId;
    helpId: BrowserHelpId;
    seq: number;
    data: string;
    width: number;
    height: number;
  }): boolean;
  closed(params: {
    callId: ToolCallId;
    helpId: BrowserHelpId;
    outcome: TakeoverOutcome;
  }): Promise<void>;
}

/** A message the session refused. The tool/handler turns it into an RpcError. */
export class PersonSessionError extends Error {
  constructor(
    readonly code: "invalid_input" | "not_watching" | "not_open" | "too_fast",
  ) {
    super(
      code === "invalid_input"
        ? "the input event is not valid"
        : code === "not_watching"
          ? "nobody is watching this page"
          : code === "too_fast"
            ? "input is arriving faster than a person types"
            : "no person session is open",
    );
    this.name = "PersonSessionError";
  }
}

export type PersonWatch = (viewport: TakeoverViewport) => void;

export interface PersonSession {
  readonly callId: ToolCallId;
  /** The open help, once the Hub accepted it. */
  readonly helpId: BrowserHelpId | undefined;
  /** True once a person has watched at least once (frames are only sent after this). */
  readonly watched: boolean;
  /**
   * Asks the Hub for its owner. Rejects when the Hub refuses (a shared bot's run, a run
   * that already asked, an offline Hub); the tool reports that as its error.
   */
  open(
    reason: string,
    host: string,
  ): Promise<{ helpId: BrowserHelpId; expiresAt: number }>;
  /** Sends one frame; false if there is no viewer or no open session. */
  frame(frame: {
    seq: number;
    data: string;
    width: number;
    height: number;
  }): boolean;
  /** Ends the Hub's help (best effort, once). */
  close(outcome: TakeoverOutcome): Promise<void>;
  /** The Hub's `takeover.watch`: a person is looking. */
  watch(helpId: BrowserHelpId, viewport: TakeoverViewport): void;
  /** The Hub's `takeover.unwatch`: the viewer left. */
  unwatch(helpId: BrowserHelpId): void;
  /** The Hub's `takeover.input`: the person's event. Throws `PersonSessionError`. */
  input(helpId: BrowserHelpId, event: unknown): void;
  /** The Hub's `takeover.finish`: the person answered. */
  finish(helpId: BrowserHelpId, outcome: TakeoverOutcome): void;
  /**
   * Set by the tool. Each is called only for this session's own help id, and an input only
   * while somebody watches. A watch or finish that arrived first is delivered on assignment.
   */
  onWatch: PersonWatch | undefined;
  onUnwatch: (() => void) | undefined;
  onInput: ((event: TakeoverInput) => void) | undefined;
  onFinish: ((outcome: TakeoverOutcome) => void) | undefined;
}

export interface PersonSessionOptions {
  callId: ToolCallId;
  /** Resolved per send, so a reconnect's link is the one used. */
  link: () => PersonLink | undefined;
  /** Default `Date.now` (the input rate limit's clock). */
  now?: () => number;
}

/**
 * RD-01 (Sol's review of #503): the node's own bound on the person's events. A person
 * clicking, dragging and typing stays well under it; a Hub flooding valid events can't
 * build a backlog that keeps driving the page. A token bucket: `INPUT_BURST` at once,
 * refilled at `INPUT_PER_SECOND`.
 */
export const INPUT_PER_SECOND = 60;
export const INPUT_BURST = 120;

export function createPersonSession(
  options: PersonSessionOptions,
): PersonSession {
  let helpId: BrowserHelpId | undefined;
  let expiresAt = 0;
  let watched = false;
  let closed = false;
  const now = options.now ?? Date.now;
  let tokens = INPUT_BURST;
  let refilledAt = now();
  /** A watch the person made before the tool was ready. */
  let pendingWatch:
    | { helpId: BrowserHelpId; viewport: TakeoverViewport }
    | undefined;
  /** A finish that arrived before the tool was ready. */
  let pendingFinish:
    | { helpId: BrowserHelpId; outcome: TakeoverOutcome }
    | undefined;
  let watchDelivered = false;
  let finishDelivered = false;
  let onWatch: PersonWatch | undefined;
  let onUnwatch: (() => void) | undefined;
  let onInput: ((event: TakeoverInput) => void) | undefined;
  let onFinish: ((outcome: TakeoverOutcome) => void) | undefined;

  const requireLink = (): PersonLink => {
    const link = options.link();
    if (!link) throw new PersonSessionError("not_open");
    return link;
  };

  const deliverWatch = (): void => {
    if (helpId === undefined || watchDelivered) return;
    const pending = pendingWatch;
    if (!pending || pending.helpId !== helpId || onWatch === undefined) return;
    watchDelivered = true;
    onWatch(pending.viewport);
  };
  const deliverFinish = (): void => {
    if (helpId === undefined || finishDelivered) return;
    const pending = pendingFinish;
    if (!pending || pending.helpId !== helpId || onFinish === undefined) return;
    finishDelivered = true;
    onFinish(pending.outcome);
  };

  const session: PersonSession = {
    callId: options.callId,
    get helpId() {
      return helpId;
    },
    get watched() {
      return watched;
    },
    get onWatch() {
      return onWatch;
    },
    set onWatch(handler: PersonWatch | undefined) {
      onWatch = handler;
      deliverWatch();
    },
    get onUnwatch() {
      return onUnwatch;
    },
    set onUnwatch(handler: (() => void) | undefined) {
      onUnwatch = handler;
    },
    get onInput() {
      return onInput;
    },
    set onInput(handler: ((event: TakeoverInput) => void) | undefined) {
      onInput = handler;
    },
    get onFinish() {
      return onFinish;
    },
    set onFinish(handler: ((outcome: TakeoverOutcome) => void) | undefined) {
      onFinish = handler;
      deliverFinish();
    },

    async open(reason, host) {
      if (helpId !== undefined) return { helpId, expiresAt };
      const answer = await requireLink().open({
        callId: options.callId,
        reason,
        host,
      });
      helpId = answer.helpId;
      expiresAt = answer.expiresAt;
      deliverWatch();
      deliverFinish();
      return answer;
    },

    frame(frame) {
      if (helpId === undefined || !watched || closed) return false;
      return (
        options.link()?.frame({
          callId: options.callId,
          helpId,
          seq: frame.seq,
          data: frame.data,
          width: frame.width,
          height: frame.height,
        }) ?? false
      );
    },

    async close(outcome) {
      if (helpId === undefined || closed) return;
      closed = true;
      watched = false;
      try {
        await options.link()?.closed({
          callId: options.callId,
          helpId,
          outcome,
        });
      } catch {
        // Best effort: the tool result is what the bot sees, and the Hub ends the card
        // itself when the call's registration goes (RD-01's `endCall`).
      }
    },

    watch(id, viewport) {
      if (closed) return;
      pendingWatch = { helpId: id, viewport };
      if (helpId !== id) return; // held until `open` names the same help
      watched = true;
      watchDelivered = false;
      if (onWatch !== undefined) {
        watchDelivered = true;
        onWatch(viewport);
      }
    },

    unwatch(id) {
      // A leave can arrive in the same breath as a watch, before `open` resolved.
      if (pendingWatch?.helpId === id) {
        pendingWatch = undefined;
        watched = false;
        watchDelivered = false;
      }
      if (id !== helpId) return;
      watched = false;
      watchDelivered = false;
      onUnwatch?.();
    },

    input(id, event) {
      if (id !== helpId || closed) throw new PersonSessionError("not_open");
      if (!watched) throw new PersonSessionError("not_watching");
      const parsed = TakeoverInputSchema.safeParse(event);
      if (!parsed.success) throw new PersonSessionError("invalid_input");
      const at = now();
      tokens = Math.min(
        INPUT_BURST,
        tokens + ((at - refilledAt) / 1000) * INPUT_PER_SECOND,
      );
      refilledAt = at;
      if (tokens < 1) throw new PersonSessionError("too_fast");
      tokens -= 1;
      onInput?.(parsed.data);
    },

    finish(id, outcome) {
      if (closed) return;
      pendingFinish = { helpId: id, outcome };
      if (helpId !== id) return;
      watched = false;
      finishDelivered = false;
      if (onFinish !== undefined) {
        finishDelivered = true;
        onFinish(outcome);
      }
    },
  };

  return session;
}
