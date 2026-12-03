/**
 * RD-01: driving a page through Chrome's own DevTools protocol, for the person who took the
 * bot's browser over.
 *
 * The live view is a screencast, not a video stream: CDP sends a JPEG whenever the page has
 * visibly changed (`Page.startScreencast`), and every frame must be acked or Chrome stops
 * sending (`Page.screencastFrameAck`). The person's input goes back as CDP input events
 * (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.insertText`), which reach the
 * page exactly as a real mouse and keyboard would.
 *
 * Coordinates arrive normalised in ten-thousandths of the page (see
 * `TAKEOVER_POINT_MAX`) and are scaled here to the page's CSS pixels, so a phone and a
 * desktop can drive the same page. Nothing here trusts a coordinate, a key or a piece of
 * text: every event is schema-validated again (the Hub validated it too) and a key name
 * outside {@link TAKEOVER_KEYS} never reaches CDP.
 */
import type {
  TakeoverInput,
  TakeoverKey,
  TakeoverViewport,
} from "@bokybot/protocol";
import {
  MAX_TAKEOVER_TEXT,
  TAKEOVER_POINT_MAX,
  TakeoverInput as TakeoverInputSchema,
  TakeoverKey as TakeoverKeySchema,
} from "@bokybot/protocol";

/** The slice of a Playwright `CDPSession` this file uses. */
export interface CdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (params: unknown) => void): void;
  off(event: string, listener: (params: unknown) => void): void;
}

/** What the tool needs from a page while a person drives it. */
export interface TakeoverDriver {
  /**
   * Starts the screencast at `viewport`, calling `onFrame` with base64 JPEG frames. Each
   * frame is acked before the callback runs, so a slow viewer throttles Chrome instead of
   * piling frames up in memory.
   */
  start(
    viewport: TakeoverViewport,
    onFrame: (frame: { data: string; width: number; height: number }) => void,
  ): Promise<void>;
  /** Stops the screencast. Idempotent; later frames are not delivered. */
  stop(): Promise<void>;
  /** Dispatches one validated person event. */
  dispatch(event: TakeoverInput): Promise<void>;
  /** Detaches the CDP session. */
  close(): Promise<void>;
}

/** An input the node refused before it reached the page. Never echoes the event. */
export class TakeoverInputError extends Error {
  constructor(readonly code: "invalid_input") {
    super("the input event is not valid");
    this.name = "TakeoverInputError";
  }
}

/** A key's `code` and Windows virtual key code, for `Input.dispatchKeyEvent`. */
interface KeySpec {
  code: string;
  keyCode: number;
  /** The text a keyDown inserts, for keys that type (Enter, Space). */
  text?: string;
}

const KEY_SPECS: Record<TakeoverKey, KeySpec> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Escape: { code: "Escape", keyCode: 27 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { code: "Space", keyCode: 32, text: " " },
};

const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;

/** CDP's `buttons` bitmask: 1 left, 2 right, 4 middle. */
const BUTTON_BITS = { left: 1, right: 2, middle: 4 } as const;

function modifiersMask(
  modifiers: readonly (keyof typeof MODIFIER_BITS)[],
): number {
  let mask = 0;
  for (const m of modifiers) mask |= MODIFIER_BITS[m];
  return mask;
}

/** Normalised ten-thousandths to CSS pixels, clamped to the viewport. */
export function pagePoint(value: number, size: number): number {
  const scaled = (value / TAKEOVER_POINT_MAX) * size;
  return Math.min(Math.max(0, size - 1), Math.max(0, Math.round(scaled)));
}

interface ScreencastFrame {
  data: string;
  sessionId: number;
  metadata?: { deviceWidth?: number; deviceHeight?: number };
}

function isScreencastFrame(value: unknown): value is ScreencastFrame {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const metadata = v.metadata as Record<string, unknown> | undefined;
  const sizesOk =
    metadata === undefined ||
    (typeof metadata.deviceWidth === "number" &&
      typeof metadata.deviceHeight === "number");
  return (
    typeof v.data === "string" && typeof v.sessionId === "number" && sizesOk
  );
}

/**
 * A driver over one Playwright page's CDP session. The viewport starts as the size the
 * screencast was asked for and is refreshed from the page whenever a watch begins, since a
 * page's CSS pixel size is what `Input.dispatchMouseEvent` expects.
 */
export function createCdpTakeover(
  cdp: CdpSession,
  measure: () => Promise<{ width: number; height: number }>,
): TakeoverDriver {
  let listening = false;
  let started = false;
  let viewport: TakeoverViewport = { width: 1_280, height: 800 };
  const pressed = new Set<keyof typeof BUTTON_BITS>();
  let frameSink:
    | ((frame: { data: string; width: number; height: number }) => void)
    | undefined;

  const onFrame = (raw: unknown): void => {
    if (!started || !isScreencastFrame(raw)) return;
    // Ack first: Chrome sends the next frame only after this one is acknowledged, so a
    // viewer that cannot keep up slows the stream rather than growing a backlog.
    void cdp
      .send("Page.screencastFrameAck", { sessionId: raw.sessionId })
      .catch(() => {});
    frameSink?.({
      data: raw.data,
      width: raw.metadata?.deviceWidth ?? viewport.width,
      height: raw.metadata?.deviceHeight ?? viewport.height,
    });
  };

  const stop = async (): Promise<void> => {
    started = false;
    if (!listening) return;
    try {
      await cdp.send("Page.stopScreencast");
    } catch {
      // The page may be gone; detaching below is the real cleanup.
    }
  };

  return {
    async start(next, onFrameData) {
      viewport = next;
      frameSink = onFrameData;
      try {
        const measured = await measure();
        if (
          Number.isFinite(measured.width) &&
          Number.isFinite(measured.height) &&
          measured.width > 0 &&
          measured.height > 0
        ) {
          viewport = {
            width: Math.round(measured.width),
            height: Math.round(measured.height),
          };
        }
      } catch {
        // The requested size is a fine fallback; a page that cannot be measured still shows.
      }
      if (!listening) {
        cdp.on("Page.screencastFrame", onFrame);
        listening = true;
      }
      await cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: 60,
        maxWidth: next.width,
        maxHeight: next.height,
        everyNthFrame: 1,
      });
      started = true;
    },

    stop,

    async dispatch(event) {
      // The Hub's schema and the node's handler already checked it; a repeat parse here is
      // the node's own half of the rule (INV-01: never trust a peer's validation).
      const parsed = TakeoverInputSchema.safeParse(event);
      if (!parsed.success) throw new TakeoverInputError("invalid_input");
      const input = parsed.data;
      switch (input.kind) {
        case "pointer": {
          const x = pagePoint(input.x, viewport.width);
          const y = pagePoint(input.y, viewport.height);
          const button = input.button;
          if (input.action === "move") {
            let buttons = 0;
            for (const held of pressed) buttons |= BUTTON_BITS[held];
            await cdp.send("Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x,
              y,
              buttons,
            });
            return;
          }
          if (input.action === "down" || input.action === "click") {
            pressed.add(button);
            await cdp.send("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x,
              y,
              button,
              buttons: BUTTON_BITS[button],
              clickCount: 1,
            });
          }
          if (input.action === "up" || input.action === "click") {
            pressed.delete(button);
            await cdp.send("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x,
              y,
              button,
              buttons: 0,
              clickCount: 1,
            });
          }
          return;
        }
        case "wheel": {
          const x = pagePoint(input.x, viewport.width);
          const y = pagePoint(input.y, viewport.height);
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x,
            y,
            deltaX: input.deltaX,
            deltaY: input.deltaY,
          });
          return;
        }
        case "key": {
          if (!TakeoverKeySchema.safeParse(input.key).success) {
            throw new TakeoverInputError("invalid_input");
          }
          const spec = KEY_SPECS[input.key];
          const modifiers = modifiersMask(input.modifiers);
          await cdp.send("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: input.key,
            code: spec.code,
            windowsVirtualKeyCode: spec.keyCode,
            nativeVirtualKeyCode: spec.keyCode,
            modifiers,
            ...(spec.text === undefined ? {} : { text: spec.text }),
          });
          await cdp.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: input.key,
            code: spec.code,
            windowsVirtualKeyCode: spec.keyCode,
            nativeVirtualKeyCode: spec.keyCode,
            modifiers,
          });
          return;
        }
        case "text": {
          if (input.text.length > MAX_TAKEOVER_TEXT) {
            throw new TakeoverInputError("invalid_input");
          }
          await cdp.send("Input.insertText", { text: input.text });
          return;
        }
      }
    },

    async close() {
      await stop();
      if (listening) {
        cdp.off("Page.screencastFrame", onFrame);
        listening = false;
      }
      pressed.clear();
      frameSink = undefined;
    },
  };
}
