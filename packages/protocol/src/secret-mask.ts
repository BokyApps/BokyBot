/**
 * OB-95: masks a known secret (a run's sudo password) in text a device produced, the way
 * a screen or a wrapped log might show it, not only byte for byte.
 *
 * A match is **case-insensitive** and **tolerates what a terminal puts between
 * characters**: carriage returns, line feeds (a wrapped line, a `\r\n` from a PTY) and
 * cursor-movement escapes (`ESC [ … final`, `ESC 7`, `ESC 8`, `ESC M`, …). The whole span,
 * separators included, becomes one mask. Over-masking a word that happens to equal the
 * password in another case is the accepted cost.
 *
 * Used on the node (shell output, terminal renders, every result) and on the Hub (a run's
 * results and route errors).
 */

/** What a masked secret reads as. */
export const SECRET_MASK = "[REDACTED]";

/** Characters a separator may span at most, so a pathological input can't stall a scan. */
const MAX_SEPARATOR_RUN = 256;

const ESC = 0x1b;

/**
 * Length of the separator starting at `i` (0 if none), or -1 if `text` ends inside an
 * escape that could still become one.
 */
function separatorAt(text: string, i: number): number {
  const c = text.charCodeAt(i);
  if (c === 0x0d || c === 0x0a) return 1;
  if (c !== ESC) return 0;
  if (i + 1 >= text.length) return -1;
  const next = text.charCodeAt(i + 1);
  if (next === 0x5b /* [ */) {
    // CSI: parameter and intermediate bytes (0x20–0x3f), then one final byte (0x40–0x7e).
    let j = i + 2;
    while (j < text.length && j - i < MAX_SEPARATOR_RUN) {
      const b = text.charCodeAt(j);
      if (b >= 0x40 && b <= 0x7e) return j - i + 1;
      if (b < 0x20 || b > 0x3f) return 0;
      j++;
    }
    return j >= text.length ? -1 : 0;
  }
  // A two-byte escape (save/restore cursor, index, reverse index, …).
  if (next >= 0x30 && next <= 0x7e) return 2;
  return 0;
}

function sameChar(a: string, b: string): boolean {
  return a === b || a.toLowerCase() === b.toLowerCase();
}

/**
 * Tries to match `secret` at `start`. Returns the end index of a whole match, `-1` when
 * the text ran out mid-match (a prefix that more text could complete), or `-2` for no match.
 */
function matchAt(text: string, start: number, secret: string): number {
  let i = start;
  for (let k = 0; k < secret.length; k++) {
    if (k > 0) {
      let skipped = 0;
      for (;;) {
        if (i >= text.length) return -1;
        const sep = separatorAt(text, i);
        if (sep === -1) return -1;
        if (sep === 0) break;
        i += sep;
        skipped += sep;
        if (skipped > MAX_SEPARATOR_RUN) return -2;
      }
    }
    if (i >= text.length) return -1;
    if (!sameChar(text[i] as string, secret[k] as string)) return -2;
    i++;
  }
  return i;
}

/**
 * Masks every loose occurrence of `secret` in `text`. With `holdPartial`, also reports
 * where a trailing partial match begins (so a stream can hold that tail back).
 */
function scan(
  text: string,
  secret: string,
  holdPartial: boolean,
): { out: string; hold: number } {
  if (secret === "" || text === "") return { out: text, hold: text.length };
  const first = secret[0] as string;
  let out = "";
  let last = 0;
  let i = 0;
  while (i < text.length) {
    if (!sameChar(text[i] as string, first)) {
      i++;
      continue;
    }
    const end = matchAt(text, i, secret);
    if (end >= 0) {
      out += text.slice(last, i) + SECRET_MASK;
      last = end;
      i = end;
      continue;
    }
    if (end === -1 && holdPartial) {
      return { out: out + text.slice(last, i), hold: i };
    }
    i++;
  }
  return { out: out + text.slice(last), hold: text.length };
}

/** Replaces every loose occurrence of `secret` in `text` with {@link SECRET_MASK}. */
export function maskSecret(text: string, secret: string): string {
  if (secret === "" || text === "") return text;
  return scan(text, secret, false).out;
}

/** Masks every secret in `secrets`, longest first. */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    out = maskSecret(out, s);
  }
  return out;
}

/**
 * A streaming {@link maskSecret}: a chunk's tail that could be the start of the secret is
 * held back until the next chunk (or `end`) shows whether it is, so a secret split across
 * chunks, or across a line wrap, is still masked before any byte of it is emitted.
 */
export function createSecretMasker(secret: string): {
  push(chunk: string): string;
  end(): string;
} {
  if (secret === "") return { push: (chunk) => chunk, end: () => "" };
  let buf = "";
  return {
    push(chunk) {
      if (chunk === "") return "";
      buf += chunk;
      const { out, hold } = scan(buf, secret, true);
      // `out` is the masked text before `hold`; what is from `hold` on waits.
      buf = buf.slice(hold);
      return out;
    },
    end() {
      const out = maskSecret(buf, secret);
      buf = "";
      return out;
    },
  };
}

/**
 * OB-95: whether a command line names `sudo` as a word (`sudo …`, `/usr/bin/sudo`, `x &&
 * sudo y`; not `pseudo`). Only such a `shell` call is sent the run's sudo password, and
 * only it runs with a terminal; every other command takes the plain path.
 */
export function mentionsSudo(command: string): boolean {
  return /\bsudo\b/.test(command);
}
