/**
 * RD-05: the node's half of a desktop hand-off — one live wait per `ask_person` call.
 *
 * A hand-off tool (the `desktop` tool's `ask_person`; RD-06 adds the `browser` tool's
 * `ask_person` inside the box) opens the hand-off (`open`, naming the box) and waits; the
 * call manager owns this object and routes the Hub's `desktophelp.finish` to it; the Hub ends
 * it at its ten-minute window, when the run ends, or when the person answers. Like
 * `person.ts`, a finish can arrive before the tool has set its handler (the person may
 * press Done the instant the card appears), so it is held and delivered as soon as both
 * the help id and the handler are known.
 *
 * The session is deliberately paranoid: a finish is accepted only for this call and this
 * help id, and nothing but the outcome ever crosses back — what the person does inside
 * the box goes nowhere near a result, a trace or a log line.
 */
import {
  DESKTOP_HELP_TTL_MS,
  type DesktopBoxId,
  type DesktopHelpId,
  type TakeoverOutcome,
  type ToolCallId,
} from "@bokybot/protocol";

/** How a hand-off wait can end, in one word each handler can map to its fixed sentence. */
export type DesktopHandoffResult =
  | TakeoverOutcome
  /** The Hub refused the ask (a shared bot's run, another user's device, an offline Hub). */
  | "refused"
  /** The run was cancelled before the person answered. */
  | "cancelled";

/** What the session needs from the live node link. */
export interface DesktopHandoffLink {
  open(params: {
    callId: ToolCallId;
    boxId: DesktopBoxId;
    reason: string;
  }): Promise<{ helpId: DesktopHelpId; expiresAt: number }>;
  closed(params: {
    callId: ToolCallId;
    helpId: DesktopHelpId;
    outcome: TakeoverOutcome;
  }): Promise<void>;
}

export interface DesktopHandoff {
  readonly callId: ToolCallId;
  /** The open hand-off, once the Hub accepted it. */
  readonly helpId: DesktopHelpId | undefined;
  /**
   * Asks the Hub for its owner, naming the box the card opens. Rejects when the Hub
   * refuses (a shared bot's or another user's device, a run that already asked, an
   * offline Hub); the tool reports that as its error.
   */
  open(
    boxId: DesktopBoxId,
    reason: string,
  ): Promise<{ helpId: DesktopHelpId; expiresAt: number }>;
  /** The Hub's `desktophelp.finish`: the person answered (or the window ended). */
  finish(helpId: DesktopHelpId, outcome: TakeoverOutcome): void;
  /** Ends the Hub's hand-off (best effort, once). */
  close(outcome: TakeoverOutcome): Promise<void>;
  /**
   * Set by the tool. Called only for this session's own help id; a finish that arrived
   * before the handler was assigned is delivered on assignment.
   */
  onFinish: ((outcome: TakeoverOutcome) => void) | undefined;
}

export interface DesktopHandoffOptions {
  callId: ToolCallId;
  /** Resolved per send, so a reconnect's link is the one used. */
  link: () => DesktopHandoffLink | undefined;
}

export function createDesktopHandoff(
  options: DesktopHandoffOptions,
): DesktopHandoff {
  let helpId: DesktopHelpId | undefined;
  let expiresAt = 0;
  let closed = false;
  /** A finish that arrived before the tool was ready to hear it. */
  let pendingFinish:
    | { helpId: DesktopHelpId; outcome: TakeoverOutcome }
    | undefined;
  let finishDelivered = false;
  let onFinish: ((outcome: TakeoverOutcome) => void) | undefined;

  const deliverFinish = (): void => {
    if (helpId === undefined || finishDelivered) return;
    const pending = pendingFinish;
    if (!pending || pending.helpId !== helpId || onFinish === undefined) return;
    finishDelivered = true;
    onFinish(pending.outcome);
  };

  const handoff: DesktopHandoff = {
    callId: options.callId,
    get helpId() {
      return helpId;
    },
    get onFinish() {
      return onFinish;
    },
    set onFinish(handler: ((outcome: TakeoverOutcome) => void) | undefined) {
      onFinish = handler;
      deliverFinish();
    },

    async open(boxId, reason) {
      if (helpId !== undefined) return { helpId, expiresAt };
      const link = options.link();
      if (!link) throw new Error("not connected to the Hub");
      const answer = await link.open({
        callId: options.callId,
        boxId,
        reason,
      });
      helpId = answer.helpId;
      expiresAt = answer.expiresAt;
      deliverFinish();
      return answer;
    },

    finish(id, outcome) {
      if (closed) return;
      pendingFinish = { helpId: id, outcome };
      if (helpId !== id) return; // held until `open` names the same help
      finishDelivered = false;
      if (onFinish !== undefined) {
        finishDelivered = true;
        onFinish(outcome);
      }
    },

    async close(outcome) {
      if (helpId === undefined || closed) return;
      closed = true;
      try {
        await options.link()?.closed({
          callId: options.callId,
          helpId,
          outcome,
        });
      } catch {
        // Best effort: the tool result is what the bot sees, and the Hub ends the card
        // itself when the call's registration goes (the loop's `endCall`).
      }
    },
  };

  return handoff;
}

/**
 * RD-05, shared by both hand-off callers (RD-06: the `desktop` tool's `ask_person` and the
 * `browser` tool's `ask_person` inside the box): asks the Hub for its owner, naming the box,
 * waits for the person's Done or the window, and closes the card on every way out — Done,
 * Cancel, the ten-minute window, a refused ask, a cancelled run. The caller keeps only what
 * is its own: touching the box and holding off the idle sweep around the wait.
 *
 * PR #524 round 1 (Sol): the cancel listener is on before the first await, so a run cancelled
 * while `desktophelp.open` is in flight settles at once instead of waiting for the
 * ten-minute timer; the ask races the cancel, and whatever card a late answer opened is
 * closed as soon as the answer arrives.
 */
export async function waitForDesktopHandoff(options: {
  handoff: DesktopHandoff;
  boxId: DesktopBoxId;
  reason: string;
  signal: AbortSignal;
}): Promise<DesktopHandoffResult> {
  const { handoff, boxId, reason, signal } = options;
  // Sol, #545: a cancel that landed before this point (e.g. while the bot's tab came to the
  // front) never reaches the listener below, since an abort fires its listeners only once.
  // Nothing was asked yet, so there is no card to close.
  if (signal.aborted) return "cancelled";
  // On before the first await: a cancel that lands while the ask itself is in flight must
  // end the wait, not be missed until the ten-minute timer.
  const onAbort = (): void => settle("expired");
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asked = false;
  /** What the Hub's card is closed with: the outcome the person (or the window) chose. */
  let closeOutcome: TakeoverOutcome = "expired";
  let settle!: (result: DesktopHandoffResult) => void;
  const finished = new Promise<DesktopHandoffResult>((resolve) => {
    settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (result === "done" || result === "cancel" || result === "expired") {
        closeOutcome = result;
      }
      resolve(result);
    };
  });
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    // The ask races the cancel, so the wait settles even when the Hub never answers
    // `desktophelp.open`. If the ask loses, whatever card it opens a moment later is
    // closed as soon as its answer arrives, not left to the Hub's timer.
    const ask = handoff.open(boxId, reason).then(
      (answer) => ({ kind: "open" as const, answer }),
      () => ({ kind: "refused" as const }),
    );
    const raced = await Promise.race([
      ask,
      finished.then(() => ({ kind: "cancelled" as const })),
    ]);
    if (raced.kind === "refused") return "refused";
    if (raced.kind === "cancelled") {
      void ask.then((result) => {
        // The ask's answer landed after the cancel: close the card it opened.
        if (result.kind === "open") void handoff.close("expired");
      });
      return "cancelled";
    }
    asked = true;
    handoff.onFinish = (result) => settle(result);
    // A cancel that landed while the ask was in flight.
    if (signal.aborted) settle("expired");
    // The node's half of the ten-minute window: a Hub that vanished must not leave the
    // run paused forever. The Hub's own timer ends the card at the same moment.
    const remaining = Math.max(0, raced.answer.expiresAt - Date.now());
    timer = setTimeout(
      () => settle("expired"),
      Math.min(remaining, DESKTOP_HELP_TTL_MS),
    );
    timer.unref?.();
    return await finished;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    handoff.onFinish = undefined;
    if (asked) await handoff.close(closeOutcome);
  }
}
