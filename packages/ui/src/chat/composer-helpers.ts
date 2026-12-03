/**
 * The composer's pure decisions (U-03, OB-48, OB-U4), extracted from `ChatView.tsx`
 * (RF-16). The wiring that calls them stays with the Composer component; what a key
 * press or a submit *means* is what these pin down.
 */
export type KeyVerdict = "send" | "newline" | "ignore";

/**
 * What a key press in the composer means. Enter sends; Shift+Enter is a newline. Enter that
 * finishes an IME composition (the candidate of a Japanese or Chinese input method) is neither:
 * it confirms the text, and sending there would post half-typed words.
 */
export function keyVerdict(event: {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
}): KeyVerdict {
  if (event.key !== "Enter" || event.isComposing) return "ignore";
  return event.shiftKey ? "newline" : "send";
}

/**
 * The text a submit sends, with surrounding whitespace removed, or `undefined` when there is
 * nothing to send. The Hub trims too; trimming here means an empty box never makes a request.
 */
/**
 * OB-U4 (Sarel 2026-11-07: "Textbox should auto-expand while I am typing. Up to 5 lines max
 * height before locking the height."): the message box's height for its content, `maxLines`
 * lines at most, after which it scrolls. `chrome` is its vertical padding and border.
 */
export function composerHeight(
  scrollHeight: number,
  lineHeight: number,
  chrome: number,
  maxLines = 5,
): { height: number; scroll: boolean } {
  const line = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 20;
  const max = line * maxLines + chrome;
  return { height: Math.min(scrollHeight, max), scroll: scrollHeight > max };
}

export function textToSend(draft: string): string | undefined {
  const text = draft.trim();
  return text === "" ? undefined : text;
}

/** The composer's reaction to a submit: what to send, and what the box holds afterwards. */
export function composerSubmit(
  draft: string,
  enabled: boolean,
  attachmentCount = 0,
): { text: string; draftAfter: "" } | undefined {
  if (!enabled) return undefined;
  const text = textToSend(draft);
  // OB-48: a message may be only files ("send with just an image"): the Hub allows an empty
  // text when an attachment is named.
  if (text === undefined && attachmentCount === 0) return undefined;
  return { text: text ?? "", draftAfter: "" };
}

/**
 * OB-48 (Sol, #461): what is left in the box after a successful send. The box stays editable
 * while the send runs, so a person can keep typing; success clears only the text that was
 * sent. Text added after it is kept exactly. If the sent draft itself was edited, nothing is
 * assumed and the whole current draft stays (never lose a word to a tidy-up).
 */
export function draftAfterSend(current: string, sentDraft: string): string {
  if (current === sentDraft) return "";
  if (current.startsWith(sentDraft)) return current.slice(sentDraft.length);
  return current;
}
