/**
 * Untrusted text, made safe to *read* (INV-21).
 *
 * Everything off a socket, out of a model or off a node is untrusted text (AGENTS.md §4)
 * and is rendered as a text child, never as HTML. That stops markup, but it does not stop
 * text that reads as something it is not: JSON escapes the C0 controls and none of the
 * rest, so a path like `"~/\u202Egpj.sh"` would show as `~/hs.jpg`, and a command could
 * hide a word between zero-width characters (Trojan Source).
 */

/**
 * Characters that change how the text around them reads, or read as nothing: controls,
 * format characters (the bidi overrides and isolates, zero-width joiners, tag
 * characters), line separators, every space but U+0020, and the blank fillers and
 * variation selectors.
 */
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Variation_Selector}\u115f\u1160\u2800\u3164\uffa0]|\u034f/gu;

/** `text` with every character that could hide or reorder what it says made visible. */
export function visible(text: string): string {
  return text.replace(HIDDEN, (c) =>
    c === " "
      ? c
      : `\\u{${(c.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}}`,
  );
}
