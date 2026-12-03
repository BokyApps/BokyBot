/**
 * RD-01: handing the bot's browser to its owner for a moment (a CAPTCHA, a 2FA code, a
 * login), and the live view that goes with it.
 *
 * The bot's `browser` tool calls `ask_person` with a one-line reason. The node asks the Hub
 * for a person (`takeover.open`), the chat shows a card, and the owner's **Take over** opens
 * a live view: JPEG frames from Chrome's own screencast (`Page.startScreencast`) travel node
 * → Hub → the one viewer, and the person's pointer, wheel, key and text events travel back
 * (Hub → node → CDP `Input.*`). **Done** gives the page back to the bot; **Cancel** says the
 * person could not help.
 *
 * Everything here is additive on the wire: a new help entity, new optional stream and input
 * messages, and new client methods. Nothing but the frames is persisted — a frame is
 * ephemeral and only sent while someone is watching, so it must never enter the event log.
 *
 * Security (🛡): only the bot's owner may open or drive a session; it lasts at most
 * `BROWSER_HELP_TTL_MS` and ends with the run or the viewer; what the person types is never
 * in a trace, log line, audit row or model context (the finished page is what the model
 * sees); coordinates are normalised integers and key names come from a fixed allowlist, so
 * a hostile or buggy client cannot move the pointer outside the page or press arbitrary
 * keys. The Hub revalidates all of it and the node does again before it reaches CDP.
 */
import { z } from "zod";
import { Timestamp, UntrustedLabel, untrustedText } from "./common.ts";
import {
  BotId,
  BrowserHelpId,
  ConversationId,
  DeviceId,
  RunId,
  ToolCallId,
  UserId,
} from "./ids.ts";

/** How long a person has to take over. A fixed window, not extendable (RD-01). */
export const BROWSER_HELP_TTL_MS = 10 * 60_000;

/**
 * RD-01 (Sol, PR #524 round 1): the transport deadline the agent loop gives the
 * `ask_person` call. The handover itself can last the whole `BROWSER_HELP_TTL_MS`, so the
 * call's own deadline must cover that window plus the ask, the finish round-trip and
 * cleanup — the router's 60 s default would time the call out while the person is still
 * on the page, end the card with the run, and let the bot carry on without them.
 */
export const BROWSER_HELP_CALL_TIMEOUT_MS = BROWSER_HELP_TTL_MS + 60_000;

/**
 * Coordinates are integers in ten-thousandths of the page's width or height: `0` is the
 * left/top edge, `10_000` the right/bottom. Normalising at the edge means neither a phone
 * nor a desktop view has to know the page's pixel size, and a coordinate can never point
 * outside the page.
 */
export const TAKEOVER_POINT_MAX = 10_000;

/** Longest text one `insertText` may carry. The phone's Send field is capped to it too. */
export const MAX_TAKEOVER_TEXT = 4_096;

/** The bot's one line on the help card: a reason a person can read at a glance. */
export const MAX_BROWSER_HELP_REASON = 200;

/** Longest base64 JPEG one frame may carry, so a frame fits one WebSocket frame. */
export const MAX_TAKEOVER_FRAME_CHARS = 700_000;

/** Bounds for the viewport a viewer asks the screencast for, in CSS pixels. */
export const MIN_TAKEOVER_WIDTH = 240;
export const MIN_TAKEOVER_HEIGHT = 180;
export const MAX_TAKEOVER_WIDTH = 1_920;
export const MAX_TAKEOVER_HEIGHT = 1_080;

/** The keys the person may press. Text travels as `insertText`, never as a key event. */
export const TAKEOVER_KEYS = [
  "Enter",
  "Tab",
  "Backspace",
  "Delete",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Space",
] as const;
export const TakeoverKey = z.enum(TAKEOVER_KEYS);
export type TakeoverKey = z.infer<typeof TakeoverKey>;

/** Where a help session is in its life. `done` and `cancelled` are the person's answers. */
export const BrowserHelpStatus = z.enum([
  "waiting",
  "watching",
  "done",
  "cancelled",
  "expired",
]);
export type BrowserHelpStatus = z.infer<typeof BrowserHelpStatus>;

/** A help session as the chat and the live view see it. Never carries what was typed. */
export const BrowserHelp = z.object({
  id: BrowserHelpId,
  /** The bot's owner: the one person the card is for and the only one who may drive. */
  userId: UserId,
  runId: RunId,
  conversationId: ConversationId,
  botId: BotId,
  deviceId: DeviceId,
  /** The page's host, as the node reported it. Untrusted: shown as text, never a link. */
  host: UntrustedLabel,
  /** The bot's one line: why it needs a person. Untrusted model text, shown as text. */
  reason: untrustedText(MAX_BROWSER_HELP_REASON),
  status: BrowserHelpStatus,
  createdAt: Timestamp,
  expiresAt: Timestamp,
});
export type BrowserHelp = z.infer<typeof BrowserHelp>;

const Point = z.number().int().min(0).max(TAKEOVER_POINT_MAX);

/**
 * One input event from the person. The Hub and the node validate the same schema; the node
 * maps it to CDP `Input.dispatchMouseEvent` / `dispatchKeyEvent` / `insertText`.
 *
 * Pointer coordinates are normalised (see `TAKEOVER_POINT_MAX`). `down`/`up` let a phone
 * drag a slider or select text; a plain tap is `click`.
 */
export const TakeoverMouseButton = z.enum(["left", "middle", "right"]);
export const TakeoverPointer = z.object({
  kind: z.literal("pointer"),
  action: z.enum(["click", "down", "up", "move"]),
  x: Point,
  y: Point,
  button: TakeoverMouseButton.default("left"),
});
export const TakeoverWheel = z.object({
  kind: z.literal("wheel"),
  x: Point,
  y: Point,
  /** Pixels, positive is right/down, as a wheel reports it. */
  deltaX: z.number().int().min(-4_000).max(4_000),
  deltaY: z.number().int().min(-4_000).max(4_000),
});
export const TakeoverKeyEvent = z.object({
  kind: z.literal("key"),
  key: TakeoverKey,
  /** Held at the same time, from the fixed list. */
  modifiers: z
    .array(z.enum(["Alt", "Control", "Meta", "Shift"]))
    .max(4)
    .default([]),
});
export const TakeoverText = z.object({
  kind: z.literal("text"),
  /** Typed text. It is never logged, stored or echoed: only its character count may be. */
  text: z.string().min(1).max(MAX_TAKEOVER_TEXT),
});
export const TakeoverInput = z.discriminatedUnion("kind", [
  TakeoverPointer,
  TakeoverWheel,
  TakeoverKeyEvent,
  TakeoverText,
]);
export type TakeoverInput = z.infer<typeof TakeoverInput>;

/** A viewport the person's screen offers; the node clamps it before starting the screencast. */
export const TakeoverViewport = z.object({
  width: z.number().int().min(MIN_TAKEOVER_WIDTH).max(MAX_TAKEOVER_WIDTH),
  height: z.number().int().min(MIN_TAKEOVER_HEIGHT).max(MAX_TAKEOVER_HEIGHT),
});
export type TakeoverViewport = z.infer<typeof TakeoverViewport>;

/** One JPEG frame. Ephemeral: it only goes to the subscribed viewer, never to the log. */
export const TakeoverFrame = z.object({
  helpId: BrowserHelpId,
  /** Per-session counter from 0; a viewer drops anything not newer. */
  seq: z.number().int().nonnegative(),
  /** Base64 JPEG, as CDP hands it over. */
  data: z
    .string()
    .min(1)
    .max(MAX_TAKEOVER_FRAME_CHARS)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, "expected base64"),
  /** The frame's own pixel size, so a phone can show it without a round trip. */
  width: z.number().int().positive().max(4_096),
  height: z.number().int().positive().max(4_096),
});
export type TakeoverFrame = z.infer<typeof TakeoverFrame>;

/** Why a takeover ended, as the viewer is told. */
export const TakeoverEndReason = z.enum([
  "done",
  "cancelled",
  "expired",
  "replaced",
  "run_ended",
  "device_gone",
]);
export type TakeoverEndReason = z.infer<typeof TakeoverEndReason>;

/** How the node's `takeover.open` ended the page wait. `done` hands the page to the bot. */
export const TakeoverOutcome = z.enum(["done", "cancel", "expired"]);
export type TakeoverOutcome = z.infer<typeof TakeoverOutcome>;

/** The call an open help belongs to, registered by the agent loop before it is dispatched. */
export const BrowserHelpCall = z.object({
  callId: ToolCallId,
  /** The run's user; the bot must be theirs for a person to be askable (RD-01). */
  userId: UserId,
  runId: RunId,
  conversationId: ConversationId,
  botId: BotId,
  deviceId: DeviceId,
  /** A routine (H-30) has nobody watching, so it may not ask a person (RD-01). */
  unattended: z.boolean().default(false),
});
export type BrowserHelpCall = z.infer<typeof BrowserHelpCall>;
