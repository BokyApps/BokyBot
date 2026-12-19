import type { BotId, ConversationId, TaskId } from "@bokybot/protocol";

export type PreviewKind = "message" | "approval" | "routine" | "note";
export type SummaryKind = "message" | "approval" | "routine" | "error" | "task";
export type PushPayloadKind = PreviewKind | SummaryKind;

export const PREVIEW_BODY_MAX = 160;
export const PREVIEW_NAME_MAX = 80;
export const PREVIEW_MAX_BYTES = 2048;

const INVISIBLE = /\p{Cf}|[\u{E0100}-\u{E01EF}]|[\uFE00-\uFE0D]/gu;
const SELECTOR_RUN = /[\uFE0E\uFE0F]{2,}/gu;
const CONTROLS = /[\p{Cc}\p{Cs}]/gu;

export function cleanPreviewText(input: string): string {
  return input
    .replace(INVISIBLE, "")
    .replace(SELECTOR_RUN, "")
    .replace(CONTROLS, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function clipPreviewText(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return max <= 0 ? "" : `${chars.slice(0, max - 1).join("")}…`;
}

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
  return remaining >= 4
    ? `${primary}${sep}${clipWithTrim(secondary, remaining)}`
    : clipWithTrim(primary, max);
}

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
  return remaining >= 4
    ? `${clipWithTrim(context, remaining)}${sep}${detail}`
    : clipWithTrim(detail, max);
}

export interface PreviewInput {
  kind: PushPayloadKind;
  title?: string;
  body: string;
  at: number;
  conversationId?: ConversationId;
  botId?: BotId;
  botName?: string;
  taskId?: TaskId;
  notificationId?: string;
}

export function buildPreview(
  input: PreviewInput,
  scrub: (text: string) => string,
): Uint8Array {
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

  const encode = (body: string): Uint8Array =>
    encoder.encode(
      JSON.stringify({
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
      }),
    );

  let max = Math.min(Array.from(cleanedBody).length, PREVIEW_BODY_MAX);
  let bytes = encode(clipPreviewText(cleanedBody, max));
  while (bytes.length > PREVIEW_MAX_BYTES && max > 0) {
    max--;
    bytes = encode(clipPreviewText(cleanedBody, max));
  }
  return bytes;
}
