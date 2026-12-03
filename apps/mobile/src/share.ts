/**
 * "Share into chat" intake for the mobile app (U-21).
 *
 * Text that arrives from another app's share sheet is as untrusted as a web page: it can carry
 * control characters, bidi overrides that hide what a message really says, or 10 MB of junk
 * (INV-15, INV-23). This module cleans and caps it and hands the UI plain text; rendering is
 * the UI's job and never treats it as markup. The URL is kept as text too, shown, never opened
 * or fetched here.
 */
import { LIMITS } from "@bokybot/protocol";
import type { SharedPayload } from "./bridge.ts";

/** Bidi overrides and zero-width characters: they can reorder or hide visible text. */
const HIDDEN =
  /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\u061c]/g;

/** Removes hidden characters and controls so the shared text is what it appears to be. */
export function sanitizeSharedText(input: string): string {
  let out = "";
  for (const ch of input) {
    const c = ch.codePointAt(0) ?? 0;
    // Keep TAB, LF and printable text; drop C0/C1 controls and DEL (INV-15).
    const printable = (c >= 0x20 && c <= 0x7e) || c >= 0xa0;
    if (c === 0x09 || c === 0x0a || printable) out += ch;
  }
  return out.replace(HIDDEN, "");
}

/**
 * Turns a share-sheet payload into one chat draft. Each field is cleaned separately, then the
 * whole draft is capped at the message limit so an oversized share is cut, never sent huge.
 */
export function buildShareDraft(
  payload: SharedPayload,
  cap: number = LIMITS.messageText,
): string {
  const parts = [payload.title, payload.text, payload.url]
    .filter((p): p is string => typeof p === "string" && p.length > 0)
    .map(sanitizeSharedText);
  const text = parts.join("\n").trim();
  return text.length > cap ? text.slice(0, cap) : text;
}

export interface ShareConversation {
  /** The protocol's conversation id. */
  id: string;
}

/**
 * Picks the conversation a share opens: the one the user was in when they shared, else the
 * newest. Returns `undefined` when there is nowhere to put it.
 */
export function resolveShareTarget(
  requested: string | undefined,
  conversations: readonly ShareConversation[],
): string | undefined {
  if (requested !== undefined) {
    const match = conversations.find((c) => c.id === requested);
    if (match) return match.id;
  }
  return conversations[0]?.id;
}
