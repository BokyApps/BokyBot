/**
 * RD-05: handing a desktop box to its owner for a moment (a CAPTCHA, a 2FA code, a
 * sign-in only a person can finish), from the chat.
 *
 * The bot's `desktop` tool calls `ask_person` with a one-line reason. The node asks the
 * Hub for its owner (`desktophelp.open`, naming the box), the chat shows a card with an
 * **Open desktop** button, and the person works the box in its own tab — the same
 * sign-in-backed, path-scoped cookie flow Settings → Devices uses. **Done** on the card,
 * or closing the tab the card opened, hands control back; the tool's result is one fixed
 * sentence, so the bot carries on from a screenshot or a page read, never from anything
 * the person typed.
 *
 * Everything here is additive on the wire: a new hand-off entity, two node→Hub methods,
 * one Hub→node method, one client method and one event. Nothing is persisted — the hand-off
 * is brokered in memory and ends with its run, its call or its ten-minute window, exactly
 * like RD-01's browser handover, whose `BROWSER_HELP_TTL_MS` this reuses.
 *
 * Security (🛡), and why each rule is here rather than only in the node:
 * - **The box's owner is the only person.** The run's user must own the bot *and* the
 *   device (the same `devices.get` check the desktop routes make), and only that user's
 *   connections may finish a hand-off. Another user's hand-off is NotFound, never an
 *   existence oracle (INV-03, INV-04).
 * - **Ten minutes, then over** (`BROWSER_HELP_TTL_MS`), and it ends with the run or the
 *   call whatever the clock says.
 * - **Nothing the person does reaches the bot.** They work the box in their own tab over
 *   the existing cookie tunnel; the only thing that comes back is the fixed sentence. The
 *   reason on the card is untrusted model text: capped by the same
 *   `MAX_BROWSER_HELP_REASON` the browser's card uses, control characters refused.
 */
import { z } from "zod";
import {
  BROWSER_HELP_TTL_MS,
  MAX_BROWSER_HELP_REASON,
} from "./browser-help.ts";
import { Timestamp, untrustedText } from "./common.ts";
import {
  BotId,
  ConversationId,
  DesktopBoxId,
  DesktopHelpId,
  DeviceId,
  RunId,
  ToolCallId,
  UserId,
} from "./ids.ts";

/**
 * How long the person has. The same fixed, non-extendable window as RD-01's browser
 * handover, whose constant this reuses rather than re-stating.
 */
export const DESKTOP_HELP_TTL_MS = BROWSER_HELP_TTL_MS;

/**
 * RD-05 (Sol, PR #524 round 1): the transport deadline the agent loop gives the
 * `ask_person` call — the ten-minute window plus the ask, the finish round-trip and
 * cleanup, so the router's 60 s default cannot time the call out while the person is
 * still in the box.
 */
export const DESKTOP_HELP_CALL_TIMEOUT_MS = DESKTOP_HELP_TTL_MS + 60_000;

/** Where a hand-off is in its life. `done`/`cancelled` are the person's answers. */
export const DesktopHelpStatus = z.enum([
  "waiting",
  "done",
  "cancelled",
  "expired",
]);
export type DesktopHelpStatus = z.infer<typeof DesktopHelpStatus>;

/**
 * A hand-off as the chat sees it. Names the box the card opens; carries only the bot's
 * one-line reason, never anything the person did inside the desktop.
 */
export const DesktopHelp = z.object({
  id: DesktopHelpId,
  /** The run's user: the one person the card is for and the only one who may finish. */
  userId: UserId,
  runId: RunId,
  conversationId: ConversationId,
  botId: BotId,
  /** Host device id; omitted for sandbox-linked hand-offs so host device ids never leak. */
  deviceId: DeviceId.optional(),
  /** True when this hand-off targets the bot's own isolated sandbox desktop box. */
  sandbox: z.boolean().optional(),
  /** The box the card opens, as the node picked it. */
  boxId: DesktopBoxId,
  /** The bot's one line: why it needs a person. Untrusted model text, shown as text. */
  reason: untrustedText(MAX_BROWSER_HELP_REASON),
  status: DesktopHelpStatus,
  createdAt: Timestamp,
  expiresAt: Timestamp,
});
export type DesktopHelp = z.infer<typeof DesktopHelp>;

/**
 * The call a hand-off belongs to, registered by the agent loop before it is dispatched
 * (as RD-01's `BrowserHelpCall` is), so a node can only ask for a live `ask_person` call
 * on its own device.
 */
export const DesktopHelpCall = z.object({
  callId: ToolCallId,
  /** The run's user; the bot and the device must be theirs for a person to be askable. */
  userId: UserId,
  runId: RunId,
  conversationId: ConversationId,
  botId: BotId,
  deviceId: DeviceId,
  /** True when this hand-off is for an isolated per-(userId, botId) sandbox desktop box. */
  sandbox: z.boolean().optional(),
  /** A routine (H-30) has nobody watching, so it may not ask a person (as RD-01). */
  unattended: z.boolean().default(false),
});
export type DesktopHelpCall = z.infer<typeof DesktopHelpCall>;

/** The fixed sentence the bot's `ask_person` returns when the person finished. */
export const DESKTOP_HELP_DONE =
  "The person is done with the desktop. Take a screenshot or read the page before you continue.";

/** The fixed sentence the bot's `ask_person` returns when the window ran out. */
export const DESKTOP_HELP_TIMEOUT = "The person did not finish in time.";
