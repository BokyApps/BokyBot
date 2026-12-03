/**
 * Removes the node's own secrets from tool output before it leaves the node (INV-07, INV-24).
 *
 * Policy can't see this leak: an auto-approved `files_grep` over home finds the token in
 * `~/.bash_history` when the node was started as `BOKY_NODE_TOKEN=… bokybot-node`, and an
 * approved `shell` command can find it wherever else it was written. Every tool's output
 * passes through here, whatever produced it, so one rule covers them all.
 *
 * Two ways a redaction rule can be defeated, both found by the SEC-G1 red-team pass:
 *
 * - **An encoded spelling of the secret** (RT-01): `echo -n "$TOKEN" | base64` printed the
 *   token in a form no exact match could see, into the final result and so into the trace.
 *   Every registered secret is therefore expanded into its encodings
 *   ({@link secretForms}) and each is redacted too. Because they are 1:1 encodings of the
 *   same bytes, no innocent text can match one; the hub's vault does the same for its
 *   master key (`vault/key.ts`).
 * - **A secret split across two streams** (RT-02): hold-back was per stream, so releasing
 *   one stream's tail when another wrote handed an adversary the whole secret. Redaction
 *   now runs over the *merged* release order ({@link MergedRedactor}): held-back text is
 *   released through the same redactor, so a secret straddling stdout and stderr is still
 *   caught, and the output still arrives in the order it was written.
 *
 * The secrets live only in this closure, never in a property, so they can't show up in a
 * dump of the node (the same rule `Node` keeps for its token).
 */

export const REDACTED = "[redacted]";
/** Shorter values would redact innocent text and protect nothing. */
const MIN_SECRET = 8;
/**
 * The floor for values `register()` is given (SV-06: the fields of the login the call is
 * about to fill). These are known credentials, not guesses, so a 5-character user name or a
 * 6-digit MFA code must go too; 4 is the point below which ordinary output would be
 * wrecked (`the`, `123`), and that remains a known residual for a 1–3 character credential.
 */
const MIN_REGISTERED = 4;
/**
 * The floor for a short card value (SV-07: a security code, or `12/29`). A CSC is three
 * digits, so 3 is as low as this can go; the digit-boundary rule below is what keeps a
 * value that short from wrecking ordinary output (`739` in `CVC 739`, never in `17390`).
 */
const MIN_DIGITS = 3;

/** Digits with the separators a card expiry is printed with, and nothing else. */
const DIGITS_RE = /^[0-9]+(?:[ /-]+[0-9]+)*$/;

export interface Redactor {
  readonly active: boolean;
  /** A whole string, redacted. */
  redact(text: string): string;
  /**
   * A redactor over the release order of several streams at once. Use it whenever more
   * than one stream (stdout and stderr, say) reaches the peer: hold-back across them is
   * what keeps a straddling secret from leaving.
   */
  merged(): MergedRedactor;
  /**
   * Adds values to redact from now on (SV-06: a vault login's fields, registered for the
   * call that has them). Values shorter than {@link MIN_REGISTERED} are ignored, and the
   * encoded forms are registered too.
   */
  register(secrets: readonly string[]): void;
  /**
   * Adds short card values to redact from now on (SV-07: the security code and every
   * spelling of the expiry), which {@link register} would ignore as too short. Each is
   * matched literally but only on digit boundaries: it is redacted in `CVC 739` and left
   * alone in `17390` or `$7.39`. Values under 3 characters, or carrying anything but
   * digits and ` -/`, are ignored — they would redact innocent output.
   */
  registerDigits(values: readonly string[]): void;
}

/** A value to redact, and how it matches. */
interface Form {
  text: string;
  /** Short card value: only where neither neighbour is a digit (SV-07). */
  digits: boolean;
}

export interface StreamPart {
  /** The stream this text arrived on. Comes back on the matching release. */
  stream: string;
  text: string;
}

export interface StreamRelease {
  stream: string;
  text: string;
}

export interface MergedRedactor {
  /**
   * Parts in the order they arrived. Returns what can be sent now, labeled and in the
   * same order; a short tail waits for the next push or {@link end}.
   */
  push(parts: readonly StreamPart[]): StreamRelease[];
  /** Whatever is still held back. */
  end(): StreamRelease[];
}

/**
 * Every spelling of `secret` that carries the same bytes: base64 (padded and bare),
 * base64url, hex in both cases, and the string reversed. Each one is registered, so
 * encoding the secret before printing it doesn't evade the redactor (RT-01).
 *
 * Every form is fixed by `secret`'s bytes alone (a whole encoding, or the part of one its
 * neighbours can't change). For the 8+ character secrets registered at start none is shorter
 * than {@link MIN_SECRET}, so no innocent text matches one. A shorter value `register()` is
 * given (a user name, an MFA code) is a known credential and is registered whole nonetheless
 * (SV-06); the 4-character floor is {@link MIN_REGISTERED}'s.
 */
export function secretForms(
  secret: string,
  coreMin: number = MIN_SECRET,
): string[] {
  const bytes = Buffer.from(secret, "utf8");
  const forms = new Set<string>([secret]);
  for (const encoding of ["base64", "base64url", "hex"] as const) {
    const text = bytes.toString(encoding);
    forms.add(text);
    // Unpadded, so it also matches the padded spelling.
    forms.add(text.replace(/=+$/, ""));
  }
  // `toString("hex")` gives lowercase; some tools print uppercase.
  forms.add(bytes.toString("hex").toUpperCase());
  // In a longer stream (`env | base64`, or `echo` adding a newline) the secret seldom
  // starts or ends on a 3-byte boundary, and the characters at its edges then mix in its
  // neighbours' bits. The characters in between depend on the secret alone: register them
  // for each of the three alignments (SEC-13 review).
  for (const shift of [0, 1, 2]) {
    const core = base64Core(bytes, shift);
    // A registered credential's core counts down to its own floor, or `alice` inside
    // `user=alice\n | base64` would go out whole (SV-06, Sol #464).
    if (core.length >= coreMin) {
      forms.add(core);
      forms.add(core.replaceAll("+", "-").replaceAll("/", "_"));
    }
  }
  // `rev <<< "$(cat history)"` is one command; not registering it is a gap.
  forms.add([...secret].reverse().join(""));
  return [...forms];
}

/**
 * The base64 characters of `bytes` placed `shift` bytes into a stream that are fixed by
 * `bytes` alone: character `i` covers bits [6i, 6i + 6), and it is kept only when all six
 * fall inside the secret's bits [8·shift, 8·(shift + n)).
 */
function base64Core(bytes: Buffer, shift: number): string {
  const text = Buffer.concat([Buffer.alloc(shift), bytes])
    .toString("base64")
    .replace(/=+$/, "");
  const first = Math.ceil((8 * shift) / 6);
  const last = Math.floor((8 * (shift + bytes.length)) / 6);
  return text.slice(first, last);
}

/** The raw secret and every encoded spelling of it that carries the same bytes. */
function expand(
  secrets: readonly string[],
  minimum: number = MIN_SECRET,
): Form[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (secret.length < minimum) continue;
    for (const form of secretForms(secret, minimum)) forms.add(form);
  }
  // Longest first, so a secret that contains another is replaced whole.
  return [...forms]
    .map((text) => ({ text, digits: false }))
    .sort((a, b) => b.text.length - a.text.length);
}

/** A form's identity: the same text registered both ways is two distinct rules. */
function formKey(form: Form): string {
  return `${form.digits ? "d" : "s"}:${form.text}`;
}

/** A redactor's list with `added` merged in, longest first, and no duplicate rule. */
function mergeForms(list: readonly Form[], added: readonly Form[]): Form[] {
  const byKey = new Map(list.map((form) => [formKey(form), form]));
  for (const form of added) byKey.set(formKey(form), form);
  return [...byKey.values()].sort((a, b) => b.text.length - a.text.length);
}

/** The look-ahead a list needs: a form incomplete at the end of a push starts this late. */
function holdBackOf(list: readonly Form[]): number {
  return Math.max(0, ...list.map((form) => form.text.length - 1));
}

/**
 * How many trailing characters could be the start of a secret split across pushes.
 * Every spelling is covered, so an encoded token can be split as surely as a raw one.
 */
export function holdBackLength(secrets: readonly string[]): number {
  return holdBackOf(expand(secrets));
}

const isBreak = (c: string | undefined) => c === "\n" || c === "\r";
const isDigit = (c: string | undefined) =>
  c !== undefined && c >= "0" && c <= "9";

/**
 * Where the held-back tail starts: `keep` characters that aren't line breaks, so a form
 * folded over several lines is held as surely as one on a single line. The walk stops at
 * four times `keep`: even `fold -w1` with CRLF triples a form, and a flood of bare line
 * breaks must not be held without end.
 */
function holdCut(text: string, keep: number): number {
  let i = text.length;
  let counted = 0;
  while (i > 0 && counted < keep && text.length - i < 4 * keep) {
    i--;
    if (!isBreak(text[i])) counted++;
  }
  return i;
}

/**
 * Where a secret occurs in `text`: left to right, never overlapping, longest first at
 * each position (which is the order {@link redact} replaces them in). Returns nothing
 * when no secret is present — the common case, and the one where the merged release
 * below can label output exactly.
 */
function secretSpans(
  text: string,
  list: readonly Form[],
): { start: number; end: number }[] {
  if (!text.includes("\n") && !text.includes("\r"))
    return flatSpans(text, list);
  // `base64` wraps at 76 columns and `xxd -p` at 60, so an encoded secret often arrives
  // split by line breaks (SEC-13 review). Search the text with them removed and map each
  // span back; the breaks inside a span go with it.
  let flat = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (isBreak(c)) continue;
    flat += c;
    at.push(i);
  }
  return flatSpans(flat, list).map((span) => ({
    start: at[span.start] as number,
    end: (at[span.end - 1] as number) + 1,
  }));
}

/**
 * The next occurrence of `form` at or after `from` that its rule allows. A short card
 * value only counts when neither neighbour is a digit, so `739` is found in `CVC 739` and
 * skipped inside `17390` and `$7.39` (SV-07 review).
 */
function findForm(text: string, form: Form, from: number): number {
  let at = text.indexOf(form.text, from);
  if (!form.digits) return at;
  while (at !== -1) {
    const before = text[at - 1];
    const after = text[at + form.text.length];
    if (!isDigit(before) && !isDigit(after)) return at;
    at = text.indexOf(form.text, at + 1);
  }
  return -1;
}

function flatSpans(
  text: string,
  list: readonly Form[],
): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  // Each form's next occurrence, searched again only once the scan has passed it: a text
  // full of secrets would otherwise cost one search of the rest per match per form.
  const next = list.map(() => -2);
  let at = 0;
  while (at < text.length) {
    let start = -1;
    let end = -1;
    for (const [i, form] of list.entries()) {
      if ((next[i] as number) !== -1 && (next[i] as number) < at) {
        next[i] = findForm(text, form, at);
      }
      const found = next[i] as number;
      if (found === -1) continue;
      if (
        start === -1 ||
        found < start ||
        (found === start && form.text.length > end - start)
      ) {
        start = found;
        end = found + form.text.length;
      }
    }
    if (start === -1) break;
    spans.push({ start, end });
    at = end;
  }
  return spans;
}

/** Walks tagged input, handing out `length` characters at a time with their tags. */
class SegmentCursor {
  private index = 0;
  private offset = 0;

  constructor(private readonly segments: StreamPart[]) {}

  /** The stream the next character comes from, or `fallback` past the end. */
  streamHere(fallback: string): string {
    const segment = this.segments[this.index];
    return segment?.stream ?? fallback;
  }

  /** Emits up to `length` characters from the front, split per segment. */
  take(length: number, emit: (part: StreamPart) => void): void {
    let left = length;
    while (left > 0 && this.index < this.segments.length) {
      const segment = this.segments[this.index] as StreamPart;
      const available = segment.text.length - this.offset;
      if (available <= 0) {
        this.index++;
        this.offset = 0;
        continue;
      }
      const size = Math.min(left, available);
      emit({
        stream: segment.stream,
        text: segment.text.slice(this.offset, this.offset + size),
      });
      this.offset += size;
      left -= size;
      if (this.offset >= segment.text.length) {
        this.index++;
        this.offset = 0;
      }
    }
  }

  /** What the cursor has not consumed, re-tagged, to carry into the next push. */
  rest(): StreamPart[] {
    const out: StreamPart[] = [];
    let offset = this.offset;
    for (let i = this.index; i < this.segments.length; i++) {
      const segment = this.segments[i] as StreamPart;
      const text = i === this.index ? segment.text.slice(offset) : segment.text;
      offset = 0;
      if (text !== "") out.push({ stream: segment.stream, text });
    }
    return out;
  }
}

export function createRedactor(secrets: readonly string[]): Redactor {
  let list = expand(secrets);
  let holdBack = holdBackOf(list);
  const redact = (text: string): string => {
    let out = "";
    let at = 0;
    for (const span of secretSpans(text, list)) {
      out += text.slice(at, span.start) + REDACTED;
      at = span.end;
    }
    return out + text.slice(at);
  };
  return {
    get active() {
      return list.length > 0;
    },
    redact,
    register(more) {
      const added = expand(more, MIN_REGISTERED);
      if (added.length === 0) return;
      list = mergeForms(list, added);
      holdBack = holdBackOf(list);
    },
    registerDigits(values) {
      const added: Form[] = [];
      for (const value of values) {
        if (value.length < MIN_DIGITS || !DIGITS_RE.test(value)) continue;
        added.push({ text: value, digits: true });
      }
      if (added.length === 0) return;
      list = mergeForms(list, added);
      holdBack = holdBackOf(list);
    },
    merged() {
      // Input not yet released, unredacted and tagged, in the order it was written.
      // Unredacted, because a secret may straddle a boundary and only the whole string
      // shows it.
      let live: StreamPart[] = [];

      /**
       * Releases what may go now. `keep` is the look-ahead to retain: on a push it is
       * `holdBack`, so a secret that straddles the end is caught on the next push; at
       * the end of the call nothing can complete it, so it is 0.
       */
      const release = (out: StreamRelease[], keep: number): void => {
        const text = live.map((part) => part.text).join("");
        if (text === "") return;
        // A secret that is incomplete at the end starts within the last `holdBack`
        // characters, so holding that much back carries every straddling start.
        let cut = holdCut(text, keep);
        // Spans are found in the whole text, not just the part before the cut: a secret
        // that starts before the cut and ends after it would otherwise go out in two raw
        // halves, neither of which matches (SEC-13 review). Such a span is held whole.
        const spans: { start: number; end: number }[] = [];
        for (const span of secretSpans(text, list)) {
          if (span.end <= cut) spans.push(span);
          else {
            cut = Math.min(cut, span.start);
            break;
          }
        }
        const cursor = new SegmentCursor(live);
        let at = 0;
        for (const span of spans) {
          cursor.take(span.start - at, (part) => push(out, part));
          // The span is a secret: none of the input it covered is emitted, so the
          // replacement is labeled with whatever stream follows it.
          let last = "stdout";
          cursor.take(span.end - span.start, (part) => {
            last = part.stream;
          });
          // At the very end there is no next stream: keep the secret's own.
          push(out, { stream: cursor.streamHere(last), text: REDACTED });
          at = span.end;
        }
        cursor.take(cut - at, (part) => push(out, part));
        live = cursor.rest();
      };

      return {
        push(parts) {
          const out: StreamRelease[] = [];
          for (const part of parts) {
            if (part.text === "") continue;
            live.push(part);
          }
          release(out, holdBack);
          return out;
        },
        end() {
          const out: StreamRelease[] = [];
          release(out, 0);
          return out;
        },
      };
    },
  };
}

/** Appends to `out`, merging runs on the same stream so frames coalesce. */
function push(out: StreamRelease[], part: StreamPart): void {
  if (part.text === "") return;
  const last = out.at(-1);
  if (last && last.stream === part.stream) last.text += part.text;
  else out.push({ stream: part.stream, text: part.text });
}
