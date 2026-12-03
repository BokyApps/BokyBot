/**
 * SKILL.md frontmatter (K-01). A skill is a directory whose `SKILL.md` starts with a YAML
 * frontmatter block (agentskills.io format), then a markdown body.
 *
 * The file is untrusted: it comes from a git repository or a local directory the user pointed
 * at (K-02). So the parser does not try to be YAML. It accepts the subset a skill needs and
 * refuses everything else, because the YAML features it leaves out are exactly the ones that
 * make parsers disagree or blow up:
 *   - anchors, aliases and tags (`&`, `*`, `!`): a billion-laughs document is refused on sight,
 *     and no value can be a reference to another;
 *   - flow collections (`[`, `{`) and multi-line plain scalars: one reading per line;
 *   - duplicate keys: a later value cannot silently replace an earlier one.
 * Every refusal names the line number and the rule, never the content (the content may be a
 * credential someone pasted into the wrong file).
 */
import { z } from "zod";

/** The one-level map shape the subset allows: `key: value` lines under a top-level key. */
type RawValue = string | null | Record<string, string | null>;

export type ParseSkillMd =
  | { ok: true; meta: SkillMeta; body: string }
  | { ok: false; error: string };

type Step<T> = { ok: true; value: T } | { ok: false; error: string };

/** agentskills.io: lowercase letters, digits and single hyphens; no leading, trailing or `--`. */
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Field caps from the agentskills.io spec. Lengths are UTF-16 units, which only over-counts. */
export const SKILL_LIMITS = {
  name: 64,
  description: 1024,
  compatibility: 500,
  metaKey: 64,
  metaValue: 1024,
  allowedTools: 1024,
} as const;

/**
 * Only these keys are read. Unknown top-level keys are stripped (zod's default), so a skill can
 * carry fields a newer spec adds without the loader refusing it.
 */
export const SkillMetaSchema = z.object({
  name: z
    .string({ error: "name: must be a string" })
    .min(1, { error: "name: must be 1 to 64 characters" })
    .max(SKILL_LIMITS.name, { error: "name: must be 1 to 64 characters" })
    .regex(NAME_RE, {
      error:
        "name: lowercase letters, digits and single hyphens only, no leading or trailing hyphen",
    }),
  description: z
    .string({ error: "description: must be a string" })
    .min(1, { error: "description: must be 1 to 1024 characters" })
    .max(SKILL_LIMITS.description, {
      error: "description: must be 1 to 1024 characters",
    }),
  license: z.string({ error: "license: must be a string" }).optional(),
  compatibility: z
    .string({ error: "compatibility: must be a string" })
    .max(SKILL_LIMITS.compatibility, {
      error: "compatibility: must be at most 500 characters",
    })
    .optional(),
  metadata: z
    .record(
      z
        .string()
        .min(1, { error: "metadata: keys must not be empty" })
        .max(SKILL_LIMITS.metaKey, { error: "metadata: keys are too long" }),
      z
        .string({ error: "metadata: values must be strings" })
        .max(SKILL_LIMITS.metaValue, {
          error: "metadata: values are too long",
        }),
      { error: "metadata: must be a map of strings to strings" },
    )
    .nullish()
    .transform((value) => value ?? {}),
  "allowed-tools": z
    .string({ error: "allowed-tools: must be a string" })
    .max(SKILL_LIMITS.allowedTools, {
      error: "allowed-tools: is too long",
    })
    .optional(),
});

export type SkillMeta = z.infer<typeof SkillMetaSchema>;

/**
 * Parse a SKILL.md file. Never throws: a bad file is `{ ok: false }` with a message that names
 * the line or the field and the rule that failed.
 */
export function parseSkillMd(text: string): ParseSkillMd {
  // A NUL is never valid in a skill file; refusing it here keeps every later stage (prompt,
  // tool output) free of a byte that truncates C strings.
  if (text.includes("\0")) {
    return { ok: false, error: "the file contains a NUL byte" };
  }
  // BOM and CRLF are both common on Windows, and both are harmless: strip them, then split
  // on either line ending so the line numbers in errors match what an editor shows.
  const src = text.startsWith("﻿") ? text.slice(1) : text;
  const lines = src.split(/\r?\n/);

  if (lines[0]?.trimEnd() !== "---") {
    return {
      ok: false,
      error: "line 1: the file must start with a --- frontmatter line",
    };
  }
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trimEnd() === "---") {
      close = i;
      break;
    }
  }
  if (close < 0) {
    return { ok: false, error: "the frontmatter is not closed by a --- line" };
  }

  const fm = parseFrontmatter(lines, close);
  if (!fm.ok) return fm;

  const checked = SkillMetaSchema.safeParse(Object.fromEntries(fm.value));
  if (!checked.success) {
    const messages = checked.error.issues
      .slice(0, 3)
      .map((issue) => issue.message);
    return { ok: false, error: messages.join("; ") };
  }

  const body = lines
    .slice(close + 1)
    .join("\n")
    .trim();
  return { ok: true, meta: checked.data, body };
}

function parseFrontmatter(
  lines: readonly string[],
  close: number,
): Step<Map<string, RawValue>> {
  // Refused up front so that every later line is known to be well formed for the scan.
  for (let i = 1; i < close; i++) {
    const raw = lines[i] ?? "";
    if (raw.trim() === "") continue;
    if (/^ *\t/.test(raw)) {
      return {
        ok: false,
        error: `line ${i + 1}: tabs are not allowed as indentation`,
      };
    }
    if (hasControl(raw)) {
      return {
        ok: false,
        error: `line ${i + 1}: control characters are not allowed`,
      };
    }
  }

  const out = new Map<string, RawValue>();
  let i = 1;
  while (i < close) {
    const raw = lines[i] ?? "";
    const lineNo = i + 1;
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) {
      i++;
      continue;
    }
    if (raw.startsWith(" ")) {
      return { ok: false, error: `line ${lineNo}: unexpected indentation` };
    }
    const m = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/.exec(raw);
    if (!m) {
      return {
        ok: false,
        error: `line ${lineNo}: expected a "key: value" line`,
      };
    }
    const key = m[1] ?? "";
    if (out.has(key)) {
      return { ok: false, error: `line ${lineNo}: duplicate key` };
    }
    const rest = (m[2] ?? "").trim();

    const value = parseTopValue(rest, lines, i, close, lineNo);
    if (!value.ok) return value;
    out.set(key, value.value.value);
    i = value.value.next;
  }
  return { ok: true, value: out };
}

/** A top-level value: a scalar, a `|`/`>` block, or a one-level map of scalars. */
function parseTopValue(
  rest: string,
  lines: readonly string[],
  i: number,
  close: number,
  lineNo: number,
): Step<{ value: RawValue; next: number }> {
  if (rest === "" || rest.startsWith("#")) {
    return parseNestedMap(lines, i, close);
  }
  if (rest.startsWith("|") || rest.startsWith(">")) {
    return parseBlockScalar(rest, lines, i, close, lineNo);
  }
  const scalar = parseScalar(rest, lineNo);
  if (!scalar.ok) return scalar;
  return { ok: true, value: { value: scalar.value, next: i + 1 } };
}

/**
 * A key with no inline value. Indented lines after it form a one-level map (`metadata:`).
 * No indented lines at all means YAML null, which the schema then refuses where a string is
 * required.
 */
function parseNestedMap(
  lines: readonly string[],
  i: number,
  close: number,
): Step<{ value: RawValue; next: number }> {
  let j = i + 1;
  const children: number[] = [];
  while (j < close) {
    const raw = lines[j] ?? "";
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) {
      j++;
      continue;
    }
    if (!raw.startsWith(" ")) break;
    children.push(j);
    j++;
  }
  if (children.length === 0) {
    return { ok: true, value: { value: null, next: i + 1 } };
  }

  const map = new Map<string, string | null>();
  let base = -1;
  for (const idx of children) {
    const raw = lines[idx] ?? "";
    const lineNo = idx + 1;
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    if (base < 0) base = indent;
    if (indent > base) {
      return {
        ok: false,
        error: `line ${lineNo}: nesting deeper than one level is not supported`,
      };
    }
    if (indent < base) {
      return { ok: false, error: `line ${lineNo}: inconsistent indentation` };
    }
    const m = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/.exec(raw.slice(base));
    if (!m) {
      return {
        ok: false,
        error: `line ${lineNo}: expected a "key: value" line`,
      };
    }
    const key = m[1] ?? "";
    if (map.has(key)) {
      return { ok: false, error: `line ${lineNo}: duplicate key` };
    }
    const rest = (m[2] ?? "").trim();
    if (rest.startsWith("|") || rest.startsWith(">")) {
      return {
        ok: false,
        error: `line ${lineNo}: block scalars are not supported under a nested key`,
      };
    }
    if (rest === "" || rest.startsWith("#")) {
      map.set(key, null);
      continue;
    }
    const scalar = parseScalar(rest, lineNo);
    if (!scalar.ok) return scalar;
    map.set(key, scalar.value);
  }
  return {
    ok: true,
    value: { value: Object.fromEntries(map), next: j },
  };
}

/**
 * `|` keeps line breaks, `>` folds single breaks into spaces and keeps blank lines as breaks.
 * Only the strip (`-`) and clip (default) chomping forms are accepted; keep (`+`) and
 * indentation indicators are refused, since neither changes what a description means.
 */
function parseBlockScalar(
  header: string,
  lines: readonly string[],
  i: number,
  close: number,
  lineNo: number,
): Step<{ value: RawValue; next: number }> {
  const hdr = /^([|>])(-?)(?:[ \t]+#.*)?$/.exec(header);
  if (!hdr) {
    return {
      ok: false,
      error: `line ${lineNo}: this block scalar header is not supported`,
    };
  }
  const folded = hdr[1] === ">";

  let j = i + 1;
  while (j < close) {
    const raw = lines[j] ?? "";
    if (raw.trim() !== "" && !raw.startsWith(" ")) break;
    j++;
  }
  const block = lines.slice(i + 1, j);

  let indent = -1;
  for (const raw of block) {
    if (raw.trim() === "") continue;
    const width = raw.length - raw.trimStart().length;
    if (indent < 0) indent = width;
    if (width < indent) {
      return {
        ok: false,
        error: `line ${lineNo}: inconsistent indentation in block scalar`,
      };
    }
  }
  const content = block.map((raw) =>
    raw.trim() === "" ? "" : raw.slice(indent),
  );

  const text = folded ? foldLines(content) : content.join("\n");
  return { ok: true, value: { value: text.trim(), next: j } };
}

function foldLines(content: readonly string[]): string {
  let out = "";
  let previousWasText = false;
  let blanks = 0;
  for (const line of content) {
    if (line === "") {
      blanks++;
      continue;
    }
    if (previousWasText) {
      out += blanks === 0 ? " " : "\n".repeat(blanks);
    } else {
      out += "\n".repeat(blanks);
    }
    out += line;
    previousWasText = true;
    blanks = 0;
  }
  return out;
}

/** A single-line scalar: double-quoted, single-quoted or plain. */
function parseScalar(s: string, lineNo: number): Step<string> {
  const first = s.charAt(0);
  if (first === "&" || first === "*" || first === "!") {
    return {
      ok: false,
      error: `line ${lineNo}: anchors, aliases and tags are not supported`,
    };
  }
  if (first === "[" || first === "{") {
    return {
      ok: false,
      error: `line ${lineNo}: flow collections are not supported`,
    };
  }
  if (first === '"') return parseDoubleQuoted(s, lineNo);
  if (first === "'") return parseSingleQuoted(s, lineNo);

  const reserved =
    first === "%" ||
    first === "@" ||
    first === "`" ||
    first === "?" ||
    first === "|" ||
    first === ">" ||
    s === "-" ||
    s.startsWith("- ") ||
    s === ":" ||
    s.startsWith(": ");
  if (reserved) {
    return {
      ok: false,
      error: `line ${lineNo}: this YAML syntax is not supported`,
    };
  }

  const comment = s.search(/[ \t]#/);
  const plain = (comment >= 0 ? s.slice(0, comment) : s).trim();
  // `a: b` inside a plain value is a mapping in YAML, and other parsers reject it. Refusing
  // it keeps this parser in agreement with them.
  if (/:[ \t]|:$/.test(plain)) {
    return {
      ok: false,
      error: `line ${lineNo}: mapping values are not supported in this position`,
    };
  }
  return { ok: true, value: plain };
}

function parseDoubleQuoted(s: string, lineNo: number): Step<string> {
  const escapes: Record<string, string> = {
    '"': '"',
    "\\": "\\",
    "/": "/",
    n: "\n",
    t: "\t",
    r: "\r",
    " ": " ",
  };
  let out = "";
  let k = 1;
  while (k < s.length) {
    const c = s.charAt(k);
    if (c === '"') {
      return closingOk(s, k, out, lineNo);
    }
    if (c === "\\") {
      const e = s.charAt(k + 1);
      if (e === "u") {
        const hex = s.slice(k + 2, k + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          return {
            ok: false,
            error: `line ${lineNo}: malformed unicode escape`,
          };
        }
        const code = Number.parseInt(hex, 16);
        // An escape must not smuggle a control character past the check on the raw line.
        if (isControlCode(code)) {
          return {
            ok: false,
            error: `line ${lineNo}: control character escapes are not allowed`,
          };
        }
        out += String.fromCharCode(code);
        k += 6;
        continue;
      }
      const mapped = escapes[e];
      if (mapped === undefined) {
        return { ok: false, error: `line ${lineNo}: unsupported escape` };
      }
      out += mapped;
      k += 2;
      continue;
    }
    out += c;
    k++;
  }
  return { ok: false, error: `line ${lineNo}: unterminated quoted string` };
}

function parseSingleQuoted(s: string, lineNo: number): Step<string> {
  let out = "";
  let k = 1;
  while (k < s.length) {
    const c = s.charAt(k);
    if (c === "'") {
      if (s.charAt(k + 1) === "'") {
        out += "'";
        k += 2;
        continue;
      }
      return closingOk(s, k, out, lineNo);
    }
    out += c;
    k++;
  }
  return { ok: false, error: `line ${lineNo}: unterminated quoted string` };
}

/** Nothing but whitespace or a comment may follow a closing quote. */
function closingOk(
  s: string,
  k: number,
  out: string,
  lineNo: number,
): Step<string> {
  const tail = s.slice(k + 1).trim();
  if (tail === "" || tail.startsWith("#")) return { ok: true, value: out };
  return {
    ok: false,
    error: `line ${lineNo}: unexpected content after a quoted value`,
  };
}

/** C0 controls other than tab, DEL, and C1 controls. */
function isControlCode(code: number): boolean {
  return (code < 0x20 && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
}

/** Written as a charCode scan, not a regex, so the source has no control bytes in it. */
function hasControl(s: string): boolean {
  for (let k = 0; k < s.length; k++) {
    if (isControlCode(s.charCodeAt(k))) return true;
  }
  return false;
}
