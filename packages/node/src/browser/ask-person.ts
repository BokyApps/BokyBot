/**
 * RD-01: the `browser` tool's `ask_person` — open the page, hand it to the owner for a few
 * minutes, and return what the page became afterwards.
 *
 * The tool only orchestrates: the Hub decides whether a person may be asked, the person's
 * events arrive through the call's {@link PersonSession}, and the page is driven through
 * {@link TakeoverDriver} (CDP). Three rules shape this file:
 *
 * - **frames only while someone watches.** The screencast starts on the first `watch` and
 *   stops on `unwatch`, on Done, on Cancel and on expiry; a frame that cannot be sent is
 *   dropped, not queued.
 * - **what the person types never comes back.** It goes to CDP and nowhere else: not to the
 *   result, the trace or the page snapshot's redaction map, except that each text event is
 *   registered with the node's redactor so a page that later echoes it cannot leak it.
 * - **Done returns the page, not the typing.** The result is a fresh screenshot, the URL,
 *   the title and the rendered text — exactly an ordinary page read (N-10), so the model
 *   continues from where the person left it.
 */

import type { TakeoverViewport } from "@bokybot/protocol";
import type { PersonSession } from "../person.ts";
import type { TakeoverDriver } from "./takeover.ts";

/** The page slice this flow needs; `BrowserPage` provides all of it. */
export interface AskPersonPage {
  url(): string;
  title(): Promise<string>;
  innerText(selector: string, options: { timeout: number }): Promise<string>;
  screenshot(options: { path: string; timeout: number }): Promise<void>;
  /** Opens the CDP driver. Absent on a fake page: the flow answers `unsupported`. */
  takeover?(): Promise<TakeoverDriver>;
}

export type AskPersonOutcome = "done" | "cancel" | "expired";

/** Events waiting for CDP at once; more are dropped (Sol's review of #503). */
export const MAX_QUEUED_INPUT = 32;

export interface AskPersonOptions {
  page: AskPersonPage;
  person: PersonSession;
  signal: AbortSignal;
  /** Absolute path the Done screenshot is written to. */
  screenshotPath: string;
  /** When the Hub's help window closes (epoch ms). */
  expiresAt: number;
  /** Default `Date.now`. */
  now?: () => number;
  /** Per-action timeout for the page reads and the screenshot. */
  timeoutMs: number;
  /** Called for each text the person types, so the node redacts a page that echoes it. */
  onTyped?: (text: string) => void;
  /** Called once the person's outcome is known, before the page is read (tests). */
  onOutcome?: (outcome: AskPersonOutcome) => void;
}

export interface AskPersonPageResult {
  url: string;
  title: string;
  text: string;
}

export type AskPersonResult =
  | { ok: true; page: AskPersonPageResult }
  | { ok: false; reason: "unsupported" | "cancelled" | "expired" | "failed" };

/**
 * Runs the handover and resolves with the outcome. Never throws: a broken page or a
 * vanished CDP session ends the session and answers `failed`, so the run always resumes.
 */
export async function askPerson(
  options: AskPersonOptions,
): Promise<AskPersonResult> {
  const { page, person, signal } = options;
  const now = options.now ?? Date.now;
  if (page.takeover === undefined) return { ok: false, reason: "unsupported" };
  // Kept as a property call, not an extracted function: a page adapter is allowed to be an
  // object whose method needs its `this`.
  const takeoverPage = page as AskPersonPage & {
    takeover(): Promise<TakeoverDriver>;
  };
  if (person.helpId === undefined) return { ok: false, reason: "failed" };

  // The CDP driver is opened once and kept until the end, even while it is still opening,
  // so the end can always close it (Sol's review of #503: a driver that resolved after a
  // leave used to start a screencast nobody would stop).
  let driverPromise: Promise<TakeoverDriver> | undefined;
  let seq = 0;
  let failed = false;
  /** Bumped by every leave and by the end: a watch that resolves later sees it moved. */
  let generation = 0;
  let ended = false;

  const ensureDriver = (): Promise<TakeoverDriver> => {
    driverPromise ??= takeoverPage.takeover();
    return driverPromise;
  };

  const stopScreencast = async (): Promise<void> => {
    generation += 1;
    const pending = driverPromise;
    if (pending === undefined) return;
    await pending.then((d) => d.stop()).catch(() => {});
  };

  /**
   * The person's events go to CDP one at a time, at most `MAX_QUEUED_INPUT` waiting. More
   * than that is dropped (the person sees nothing happen and tries again), and whatever is
   * still queued when the session ends is discarded, never dispatched after Done.
   */
  let inputQueue: Promise<void> = Promise.resolve();
  let queued = 0;

  let settle!: (outcome: AskPersonOutcome) => void;
  const finished = new Promise<AskPersonOutcome>((resolve) => {
    settle = resolve;
  });

  person.onWatch = (viewport: TakeoverViewport) => {
    const mine = generation;
    void ensureDriver()
      .then(async (d) => {
        // A leave or the end came while CDP was opening: this watch is stale.
        if (ended || generation !== mine) return;
        await d.start(viewport, (frame) => {
          // A frame is only useful now: if the Hub cannot take it, drop it and let the
          // next one carry the change.
          if (person.frame({ seq: seq++, ...frame })) return;
        });
        // A leave that landed during `start` stopped nothing yet; stop it now.
        if (ended || generation !== mine) await d.stop().catch(() => {});
      })
      .catch(() => {
        failed = true;
        settle("expired");
      });
  };
  person.onUnwatch = () => {
    void stopScreencast();
  };
  person.onInput = (event) => {
    if (ended || queued >= MAX_QUEUED_INPUT) return;
    if (event.kind === "text") options.onTyped?.(event.text);
    queued += 1;
    inputQueue = inputQueue.then(async () => {
      try {
        if (ended) return;
        const d = await ensureDriver();
        if (!ended) await d.dispatch(event);
      } catch {
        // A page that went away mid-typing must not crash the session; the next Done
        // reports whatever page is left.
      } finally {
        queued -= 1;
      }
    });
  };
  person.onFinish = (outcome) => {
    settle(
      outcome === "done" ? "done" : outcome === "cancel" ? "cancel" : "expired",
    );
  };

  const onAbort = () => settle("expired");
  signal.addEventListener("abort", onAbort, { once: true });
  const remaining = Math.max(0, options.expiresAt - now());
  // The Hub's own timer ends the session at the same moment; this one is the node's half
  // of the rule (a Hub that vanished must not leave the page driven forever).
  const timer = setTimeout(
    () => settle("expired"),
    Math.min(remaining, 10 * 60_000),
  );

  let outcome: AskPersonOutcome;
  try {
    outcome = await finished;
  } finally {
    signal.removeEventListener("abort", onAbort);
    clearTimeout(timer);
    person.onWatch = undefined;
    person.onUnwatch = undefined;
    person.onInput = undefined;
    person.onFinish = undefined;
    ended = true;
    generation += 1;
    if (driverPromise !== undefined) {
      // Stops any screencast and detaches CDP, even when the driver is still opening: the
      // tool returns only once nothing is left encoding frames for nobody.
      // A driver that never finishes opening must not hold the run: wait one action
      // timeout, and the close still happens whenever it does open.
      const closing = driverPromise.then((d) => d.close()).catch(() => {});
      driverPromise = undefined;
      let waited: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        closing,
        new Promise<void>((resolve) => {
          waited = setTimeout(resolve, options.timeoutMs);
        }),
      ]);
      clearTimeout(waited);
    }
  }

  // Tell the Hub how it ended before the result follows. `close` is idempotent, so the
  // call manager's own close at the end of the call is a no-op after this.
  await person.close(
    outcome === "done" ? "done" : outcome === "cancel" ? "cancel" : "expired",
  );
  options.onOutcome?.(outcome);

  if (outcome !== "done") {
    return {
      ok: false,
      reason: failed
        ? "failed"
        : outcome === "cancel"
          ? "cancelled"
          : "expired",
    };
  }
  if (failed) return { ok: false, reason: "failed" };

  try {
    await page.screenshot({
      path: options.screenshotPath,
      timeout: options.timeoutMs,
    });
    const title = await page.title();
    const text = await page.innerText("body", {
      timeout: options.timeoutMs,
    });
    return { ok: true, page: { url: page.url(), title, text } };
  } catch {
    return { ok: false, reason: "failed" };
  }
}
