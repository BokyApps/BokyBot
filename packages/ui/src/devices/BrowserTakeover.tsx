/**
 * RD-01: the live view a person drives the bot's browser page from.
 *
 * Frames are JPEGs from the node's CDP screencast, forwarded by the Hub only while this
 * overlay is open. They are drawn in an `<img>` (a `data:` URI of a schema-validated
 * base64 blob, never HTML). The person's pointer, wheel, key and text events go back
 * normalised to the image's own rectangle, so the same overlay works on a phone and a
 * desktop: {@link containedRect} and {@link normalizedPoint} are pure and tested.
 *
 * On a phone the on-screen keyboard does not map to key events, so there is always a
 * visible "Type into the page" field with Send; typing there sends one `insertText`.
 * On a desktop, printable keys typed over the page go as text and the special keys the
 * protocol allows (Enter, Tab, Backspace, arrows, Escape, Home/End/PageUp/PageDown, Space)
 * go as key events, so a form can be submitted and a field cleared.
 *
 * **Done** hands the page back to the bot; **Cancel** says the person could not help;
 * **×** just stops watching (the bot stays paused for them to come back). What is typed is
 * never shown again, stored or logged: the overlay keeps no history and the page is the
 * only thing that sees it.
 */
// biome-ignore-all lint/a11y/noNoninteractiveTabindex: RD-01's page surface must take
// keyboard focus so a person can type into it without clicking the page first.
import type {
  BrowserHelp,
  TakeoverFrame,
  TakeoverInput,
  TakeoverViewport,
} from "@bokybot/protocol";
import {
  MAX_TAKEOVER_HEIGHT,
  MAX_TAKEOVER_WIDTH,
  MIN_TAKEOVER_HEIGHT,
  MIN_TAKEOVER_WIDTH,
  TAKEOVER_KEYS,
} from "@bokybot/protocol";
import {
  type ReactElement,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { visible } from "../shared/text.ts";

/** A box on screen, in CSS pixels. */
export interface ViewRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** At most ~30 drag moves a second reach the node (RD-01). */
const MOVE_EVERY_MS = 33;

/**
 * Where an `object-contain` image actually sits inside its box: the largest frame with the
 * image's aspect ratio, centred. Pointer coordinates must map to the picture, not to the
 * letterboxing around it, or a click near the edge lands somewhere else on the page.
 */
export function containedRect(
  box: ViewRect,
  frameWidth: number,
  frameHeight: number,
): ViewRect {
  if (
    box.width <= 0 ||
    box.height <= 0 ||
    frameWidth <= 0 ||
    frameHeight <= 0
  ) {
    return box;
  }
  const scale = Math.min(box.width / frameWidth, box.height / frameHeight);
  const width = frameWidth * scale;
  const height = frameHeight * scale;
  return {
    left: box.left + (box.width - width) / 2,
    top: box.top + (box.height - height) / 2,
    width,
    height,
  };
}

/** A client point as the protocol's ten-thousandths, clamped inside the picture. */
export function normalizedPoint(
  rect: ViewRect,
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  const fraction = (value: number, start: number, size: number): number => {
    if (size <= 0) return 0;
    return Math.min(
      10_000,
      Math.max(0, Math.round(((value - start) / size) * 10_000)),
    );
  };
  return {
    x: fraction(clientX, rect.left, rect.width),
    y: fraction(clientY, rect.top, rect.height),
  };
}

export interface KeyModifiers {
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

/**
 * What a key press sends: an allowlisted special key as a key event, a plain printable
 * character as one `insertText`, and anything else (a shortcut, a dead key, an emoji
 * composition) nothing at all. The node validates it again either way.
 */
export function keyInputFor(
  key: string,
  modifiers: KeyModifiers = {},
): TakeoverInput | undefined {
  const held: ("Alt" | "Control" | "Meta" | "Shift")[] = [];
  if (modifiers.altKey) held.push("Alt");
  if (modifiers.ctrlKey) held.push("Control");
  if (modifiers.metaKey) held.push("Meta");
  if (modifiers.shiftKey) held.push("Shift");
  const special = TAKEOVER_KEYS.find((allowed) => allowed === key);
  if (special !== undefined) {
    return { kind: "key", key: special, modifiers: held };
  }
  if (
    [...key].length === 1 &&
    key >= " " &&
    key !== "\u007f" &&
    !modifiers.ctrlKey &&
    !modifiers.metaKey &&
    !modifiers.altKey
  ) {
    return { kind: "text", text: key };
  }
  return undefined;
}

/** The viewport an overlay asks for, clamped to what the protocol allows. */
export function takeoverViewport(
  width: number,
  height: number,
): TakeoverViewport {
  const clamp = (value: number, min: number, max: number): number =>
    Math.min(max, Math.max(min, Math.round(value)));
  return {
    width: clamp(width, MIN_TAKEOVER_WIDTH, MAX_TAKEOVER_WIDTH),
    height: clamp(height, MIN_TAKEOVER_HEIGHT, MAX_TAKEOVER_HEIGHT),
  };
}

export interface BrowserTakeoverProps {
  help: BrowserHelp;
  /** The newest frame; undefined until the node sends one. */
  frame?: TakeoverFrame | undefined;
  /** The newer of the page's frames, so a late delivery cannot go backwards. */
  botName?: string | undefined;
  /** The clock, for the minutes left. */
  now: number;
  busy?: boolean;
  error?: string | undefined;
  onInput?: ((event: TakeoverInput) => void) | undefined;
  onDone?: (() => void) | undefined;
  onCancel?: (() => void) | undefined;
  onLeave?: (() => void) | undefined;
}

export function BrowserTakeover({
  help,
  frame,
  botName,
  now,
  busy = false,
  error,
  onInput,
  onDone,
  onCancel,
  onLeave,
}: BrowserTakeoverProps): ReactElement {
  const [text, setText] = useState("");
  const pressed = useRef(false);
  const last = useRef<{ x: number; y: number } | undefined>(undefined);
  const minutes = Math.max(0, Math.ceil((help.expiresAt - now) / 60_000));

  const pointFor = useCallback(
    (element: HTMLElement, clientX: number, clientY: number) => {
      const rect = element.getBoundingClientRect();
      const picture = containedRect(
        {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        },
        frame?.width ?? 1,
        frame?.height ?? 1,
      );
      return normalizedPoint(picture, clientX, clientY);
    },
    [frame?.width, frame?.height],
  );

  const movedAt = useRef(Number.NEGATIVE_INFINITY);
  const pointerDown = (event: ReactPointerEvent<HTMLImageElement>): void => {
    if (onInput === undefined) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pressed.current = true;
    const point = pointFor(event.currentTarget, event.clientX, event.clientY);
    last.current = point;
    onInput({ kind: "pointer", action: "down", ...point, button: "left" });
  };
  const pointerMove = (event: ReactPointerEvent<HTMLImageElement>): void => {
    if (!pressed.current || onInput === undefined) return;
    event.preventDefault();
    const point = pointFor(event.currentTarget, event.clientX, event.clientY);
    last.current = point;
    // The node refuses input faster than a person's pace (RD-01, Sol's review of #503), and
    // a 120 Hz screen drags faster than that: send at most one move per MOVE_EVERY_MS. The
    // release always carries the last position, so a slider still ends where the finger did.
    if (event.timeStamp - movedAt.current < MOVE_EVERY_MS) return;
    movedAt.current = event.timeStamp;
    onInput({ kind: "pointer", action: "move", ...point, button: "left" });
  };
  const pointerUp = (event: ReactPointerEvent<HTMLImageElement>): void => {
    if (!pressed.current || onInput === undefined) return;
    pressed.current = false;
    const point =
      last.current ??
      pointFor(event.currentTarget, event.clientX, event.clientY);
    onInput({ kind: "pointer", action: "up", ...point, button: "left" });
  };
  const wheel = (event: ReactWheelEvent<HTMLImageElement>): void => {
    if (onInput === undefined) return;
    event.preventDefault();
    const point = pointFor(event.currentTarget, event.clientX, event.clientY);
    onInput({
      kind: "wheel",
      ...point,
      deltaX: Math.max(-4_000, Math.min(4_000, Math.round(event.deltaX))),
      deltaY: Math.max(-4_000, Math.min(4_000, Math.round(event.deltaY))),
    });
  };
  const keyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (onInput === undefined) return;
    const mapped = keyInputFor(event.key, event);
    if (mapped === undefined) return;
    event.preventDefault();
    onInput(mapped);
  };
  const sendText = (): void => {
    if (onInput === undefined || text.length === 0) return;
    onInput({ kind: "text", text });
    setText("");
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black/70 p-2 md:p-6">
      <section
        aria-label="Live view"
        className="mx-auto flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-card border border-border bg-surface"
      >
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
          <p className="min-w-0 text-sm text-fg" dir="auto">
            <strong>
              {botName !== undefined ? visible(botName) : "The bot"}
            </strong>{" "}
            · {visible(help.host)}
          </p>
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted">{minutes} min left</span>
            {onLeave ? (
              <button
                type="button"
                aria-label="Stop watching"
                onClick={onLeave}
                className="min-h-11 min-w-11 rounded-card border border-border text-lg text-fg"
              >
                ×
              </button>
            ) : null}
          </div>
        </header>
        <p
          className="truncate border-b border-border bg-surface-2 px-3 py-1 text-xs text-muted"
          dir="ltr"
        >
          Address: {visible(help.host)} · read only
        </p>
        {/* The page surface takes focus so a person can type into it without first
            clicking the page (RD-01). */}
        <div
          className="relative min-h-0 flex-1 touch-none overflow-hidden bg-black outline-none"
          tabIndex={0}
          role="application"
          aria-label="The page — click or tap to drive it"
          onKeyDown={keyDown}
        >
          {frame ? (
            <img
              alt=""
              draggable={false}
              className="absolute inset-0 size-full select-none object-contain"
              src={`data:image/jpeg;base64,${frame.data}`}
              width={frame.width}
              height={frame.height}
              onPointerDown={pointerDown}
              onPointerMove={pointerMove}
              onPointerUp={pointerUp}
              onPointerCancel={() => {
                pressed.current = false;
              }}
              onWheel={wheel}
            />
          ) : (
            <p
              role="status"
              className="absolute inset-0 flex items-center justify-center text-sm text-muted"
            >
              Waiting for the page…
            </p>
          )}
        </div>
        <form
          className="flex items-center gap-2 border-t border-border px-3 py-2"
          onSubmit={(event) => {
            event.preventDefault();
            sendText();
          }}
        >
          <input
            aria-label="Type into the page"
            value={text}
            onChange={(event) => setText(event.target.value)}
            maxLength={4_096}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="send"
            placeholder="Type here on a phone"
            dir="auto"
            className="min-w-0 flex-1 rounded-card border border-border bg-surface px-3 py-2 text-sm text-fg"
          />
          <button
            type="submit"
            disabled={text.length === 0}
            className="min-h-11 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
          >
            Send
          </button>
        </form>
        {error ? (
          <p role="alert" className="px-3 pb-1 text-xs text-danger">
            {error}
          </p>
        ) : null}
        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-3 py-2">
          <p className="mr-auto text-xs text-muted">
            What you type goes to the page only.
          </p>
          {onCancel ? (
            <button
              type="button"
              disabled={busy}
              onClick={onCancel}
              className="min-h-11 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
            >
              Cancel
            </button>
          ) : null}
          {onDone ? (
            <button
              type="button"
              disabled={busy}
              onClick={onDone}
              className="min-h-11 rounded-card bg-accent px-4 text-sm font-medium text-accent-fg disabled:opacity-50"
            >
              Done
            </button>
          ) : null}
        </footer>
      </section>
    </div>
  );
}

/** The client slice the overlay container uses. */
export interface TakeoverClient {
  takeoverStart(input: {
    helpId: BrowserHelp["id"];
    viewport: TakeoverViewport;
  }): Promise<unknown>;
  takeoverInput(input: {
    helpId: BrowserHelp["id"];
    event: TakeoverInput;
  }): Promise<unknown>;
  takeoverLeave(helpId: BrowserHelp["id"]): Promise<unknown>;
  takeoverFinish(
    helpId: BrowserHelp["id"],
    outcome: "done" | "cancel",
  ): Promise<unknown>;
  onTakeoverFrame(listener: (frame: TakeoverFrame) => void): () => void;
  onTakeoverEnded(
    listener: (ended: { helpId: BrowserHelp["id"]; reason: string }) => void,
  ): () => void;
}

const INPUT_FAILED = "The page didn't take that. Try again.";
const OPEN_FAILED =
  "The page could not be shown. Try closing and opening it again.";

/**
 * The overlay wired to the Hub: it opens the view, follows the newest frame, sends the
 * person's events and hands the page back. Frames are never stored: only the newest one is
 * kept, and the overlay drops everything on close.
 */
export function TakeoverOverlay({
  client,
  help,
  botName,
  onClose,
}: {
  client: TakeoverClient;
  help: BrowserHelp;
  botName?: string | undefined;
  onClose: () => void;
}): ReactElement {
  const [frame, setFrame] = useState<TakeoverFrame>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const ended = useRef(false);
  const now = Date.now();

  useEffect(() => {
    const offFrame = client.onTakeoverFrame((next) => {
      if (next.helpId !== help.id) return;
      setFrame((previous) =>
        previous === undefined || next.seq > previous.seq ? next : previous,
      );
    });
    const offEnded = client.onTakeoverEnded((endedEvent) => {
      if (endedEvent.helpId !== help.id) return;
      ended.current = true;
      onClose();
    });
    const viewport = takeoverViewport(
      typeof window === "undefined" ? 1_280 : window.innerWidth,
      typeof window === "undefined" ? 800 : window.innerHeight,
    );
    client.takeoverStart({ helpId: help.id, viewport }).catch(() => {
      setError(OPEN_FAILED);
    });
    return () => {
      offFrame();
      offEnded();
      if (!ended.current) void client.takeoverLeave(help.id).catch(() => {});
    };
  }, [client, help.id, onClose]);

  const input = (event: TakeoverInput): void => {
    setError(undefined);
    client.takeoverInput({ helpId: help.id, event }).catch(() => {
      setError(INPUT_FAILED);
    });
  };
  const finish = (outcome: "done" | "cancel"): void => {
    setBusy(true);
    client
      .takeoverFinish(help.id, outcome)
      .then(() => {
        ended.current = true;
        onClose();
      })
      .catch(() => {
        setBusy(false);
        setError(INPUT_FAILED);
      });
  };
  return (
    <BrowserTakeover
      help={help}
      {...(frame ? { frame } : {})}
      {...(botName === undefined ? {} : { botName })}
      now={now}
      busy={busy}
      {...(error === undefined ? {} : { error })}
      onInput={input}
      onDone={() => finish("done")}
      onCancel={() => finish("cancel")}
      onLeave={onClose}
    />
  );
}
