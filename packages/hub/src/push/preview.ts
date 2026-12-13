/**
 * The v1 preview payload inside a `content: "preview"` wake-up (AA-03,
 * `docs/design/android-app.md`, decisions 2026-11-10). Pure: it takes text and ids that
 * the caller has already resolved and returns the exact UTF-8 bytes to encrypt.
 *
 * The cleaning rules are `modelText`'s (R13): control characters, every Unicode `Cf`
 * (bidi overrides and isolates, zero-width characters, the BOM, soft hyphens), any
 * `U+FE00–FE0D`, any `U+E0100–E01EF` and a run of two or more `U+FE0E`/`U+FE0F` go. A lone
 * presentation selector stays, as it does in a model's own text. Whitespace runs collapse
 * to one space, and the whole payload is capped at 2 KiB so a push stays one small frame.
 */
import type { BotId, ConversationId, TaskId } from "@bokybot/protocol";

export type PreviewKind = "message" | "approval" | "routine" | "note";
export type SummaryKind = "message" | "approval" | "routine" | "error" | "task";
export type PushPayloadKind = PreviewKind | SummaryKind;

/** The design doc's limits: a body of 160, names of 80, and 2 KiB of JSON. */
export const PREVIEW_BODY_MAX = 160;
export const PREVIEW_NAME_MAX = 80;
export const PREVIEW_MAX_BYTES = 2048;

/**
 * The same character classes `modelText` refuses (`packages/protocol/src/common.ts`,
 * R13), here removed instead of refused: the payload is a notice, not a transcript.
 */
const INVISIBLE = /\p{Cf}|[\u{E0100}-\u{E01EF}]|[\uFE00-\uFE0D]/gu;
/**
 * Matched after `INVISIBLE` is gone (Sol, AA-03 review): `\uFE0E\u200B\uFE0F` must not
 * leave a selector pair behind once the zero-width space between them is removed.
 */
const SELECTOR_RUN = /[\uFE0E\uFE0F]{2,}/gu;

/** Control characters become spaces so "host\nname" stays two words; unpaired surrogates go. */
const CONTROLS = /[\p{Cc}\p{Cs}]/gu;

/** Strip the invisible and reordering classes, collapse whitespace, and trim. */
export function cleanPreviewText(input: string): string {
  return input
    .replace(INVISIBLE, "")
    .replace(SELECTOR_RUN, "")
    .replace(CONTROLS, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Caps `text` at `max` code points. Cutting by code point keeps a surrogate pair whole;
 * a cut string ends in `…`, so the result is still at most `max` code points.
 */
export function clipPreviewText(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max <= 0) return "";
  return `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * Caps `text` at `max` code points, trimming trailing whitespace before `…` so a cut never
 * leaves a dangling space (matching Android's `PushPayload.cut`).
 */
export function clipWithTrim(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max <= 0) return "";
  if (max === 1) return "…";
  const prefix = chars
    .slice(0, max - 1)
    .join("")
    .trimEnd();
  return prefix.length > 0
    ? `${prefix}…`
    : `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * Joins `primary` and `secondary` with `sep` inside `max` code points, keeping `primary`
 * whole and cleanly truncating `secondary` with `…` when needed.
 */
export function joinTruncated(
  primary: string,
  secondary: string,
  sep: string,
  max: number,
): string {
  const pLen = Array.from(primary).length;
  const sLen = Array.from(secondary).length;
  const sepLen = Array.from(sep).length;
  if (pLen === 0) return clipWithTrim(secondary, max);
  if (sLen === 0) return clipWithTrim(primary, max);
  if (pLen + sepLen + sLen <= max) return `${primary}${sep}${secondary}`;
  const remaining = max - pLen - sepLen;
  if (remaining >= 4) {
    return `${primary}${sep}${clipWithTrim(secondary, remaining)}`;
  }
  return clipWithTrim(primary, max);
}

/**
 * Joins leading `context` and trailing `detail` with `sep` inside `max` code points,
 * preserving `detail` (e.g. a tool/device action) while cleanly truncating `context`.
 */
export function joinWithContext(
  context: string,
  detail: string,
  sep: string,
  max: number,
): string {
  const cLen = Array.from(context).length;
  const dLen = Array.from(detail).length;
  const sepLen = Array.from(sep).length;
  if (cLen === 0) return clipWithTrim(detail, max);
  if (dLen === 0) return clipWithTrim(context, max);
  if (cLen + sepLen + dLen <= max) return `${context}${sep}${detail}`;
  const remaining = max - sepLen - dLen;
  if (remaining >= 4) {
    return `${clipWithTrim(context, remaining)}${sep}${detail}`;
  }
  return clipWithTrim(detail, max);
}

export interface PreviewInput {
  kind: PushPayloadKind;
  /** Optional notification title override; falls back to `botName` or `"BokyBot"`. */
  title?: string;
  /** The text the person sees: a summary label, answer, note, or approval's tool and device. */
  body: string;
  /** The committed event's timestamp. */
  at: number;
  conversationId?: ConversationId;
  botId?: BotId;
  botName?: string;
  taskId?: TaskId;
  /** Stable committed entity id shared with native live-event notifications. */
  notificationId?: string;
}

interface PreviewPayload {
  v: 1;
  kind: PushPayloadKind;
  conversationId?: string;
  taskId?: string;
  notificationId?: string;
  botId?: string;
  botName?: string;
  title: string;
  body: string;
  at: number;
}

/**
 * The payload for one preview/summary subscription. `scrub` is the Hub logger's secret
 * scrubber. `title` defaults to the bot's name, or "BokyBot" when the event has no bot;
 * `body` is cleaned and cut, then shortened further only if the encoded JSON would pass
 * 2 KiB (a cap the 160-character body cannot reach in practice, but one the wire contract
 * promises).
 */
export function buildPreview(
  input: PreviewInput,
  scrub: (text: string) => string,
): Uint8Array {
  // Scrub *after* cleaning and *before* cutting (Sol, AA-03 review): a registered secret
  // split by zero-width characters slips past the answer's scrubber, and removing those
  // characters here would put it back together. Required, so no caller can forget it.
  const clean = (text: string) =>
    cleanPreviewText(scrub(cleanPreviewText(text)));
  const botName = clipPreviewText(clean(input.botName ?? ""), PREVIEW_NAME_MAX);
  const customTitle =
    input.title !== undefined
      ? clipPreviewText(clean(input.title), PREVIEW_NAME_MAX)
      : "";
  const title = customTitle || botName || "BokyBot";
  const cleanedBody = clean(input.body);
  const encoder = new TextEncoder();

  const encode = (body: string): Uint8Array => {
    const payload: PreviewPayload = {
      v: 1,
      kind: input.kind,
      ...(input.notificationId === undefined
        ? {}
        : { notificationId: input.notificationId }),
      ...(input.conversationId === undefined
        ? {}
        : { conversationId: input.conversationId }),
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      ...(input.botId === undefined ? {} : { botId: input.botId }),
      ...(botName === "" ? {} : { botName }),
      title,
      body,
      at: input.at,
    };
    return encoder.encode(JSON.stringify(payload));
  };

  let max = Math.min(Array.from(cleanedBody).length, PREVIEW_BODY_MAX);
  let body = clipPreviewText(cleanedBody, max);
  let bytes = encode(body);
  while (bytes.length > PREVIEW_MAX_BYTES && max > 0) {
    max--;
    body = clipPreviewText(cleanedBody, max);
    bytes = encode(body);
  }
  return bytes;
}
