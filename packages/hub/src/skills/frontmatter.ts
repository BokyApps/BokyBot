/**
 * SKILL.md frontmatter parser (K-01): strict YAML subset rejecting anchors, aliases,
 * tags, flow collections, duplicate keys, and control characters.
 */
import { z } from "zod";
import { SKILL_NAME_RE } from "./shared.ts";

type RawValue = string | null | Record<string, string | null>;
export type ParseSkillMd =
  | { ok: true; meta: SkillMeta; body: string }
  | { ok: false; error: string };
type Step<T> = { ok: true; value: T } | { ok: false; error: string };

export const SKILL_LIMITS = {
  name: 64,
  description: 1024,
  compatibility: 500,
  metaKey: 64,
  metaValue: 1024,
  allowedTools: 1024,
} as const;

export const SkillMetaSchema = z.object({
  name: z
    .string({ error: "name: must be a string" })
    .min(1, { error: "name: must be 1 to 64 characters" })
    .max(SKILL_LIMITS.name, { error: "name: must be 1 to 64 characters" })
    .regex(SKILL_NAME_RE, {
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
    .max(SKILL_LIMITS.allowedTools, { error: "allowed-tools: is too long" })
    .optional(),
});

export type SkillMeta = z.infer<typeof SkillMetaSchema>;

const err = (error: string): { ok: false; error: string } => ({
  ok: false,
  error,
});
const isIgnorable = (line: string) =>
  line.trim() === "" || line.trimStart().startsWith("#");
const isControlCode = (code: number) =>
  (code < 0x20 && code !== 0x09) || (code >= 0x7f && code <= 0x9f);

export function parseSkillMd(text: string): ParseSkillMd {
  if (text.includes("\0")) return err("the file contains a NUL byte");
  const lines = (text.startsWith("\ufeff") ? text.slice(1) : text).split(
    /\r?\n/,
  );
  if (lines[0]?.trimEnd() !== "---")
    return err("line 1: the file must start with a --- frontmatter line");
  const close = lines.findIndex((l, idx) => idx > 0 && l.trimEnd() === "---");
  if (close < 0) return err("the frontmatter is not closed by a --- line");

  const fm = parseFrontmatter(lines, close);
  if (!fm.ok) return fm;
  const checked = SkillMetaSchema.safeParse(Object.fromEntries(fm.value));
  if (!checked.success) {
    return err(
      checked.error.issues
        .slice(0, 3)
        .map((i) => i.message)
        .join("; "),
    );
  }
  return {
    ok: true,
    meta: checked.data,
    body: lines
      .slice(close + 1)
      .join("\n")
      .trim(),
  };
}

function parseFrontmatter(
  lines: readonly string[],
  close: number,
): Step<Map<string, RawValue>> {
  for (let i = 1; i < close; i++) {
    const raw = lines[i] ?? "";
    if (!raw.trim()) continue;
    if (/^ *\t/.test(raw))
      return err(`line ${i + 1}: tabs are not allowed as indentation`);
    for (let k = 0; k < raw.length; k++) {
      if (isControlCode(raw.charCodeAt(k))) {
        return err(`line ${i + 1}: control characters are not allowed`);
      }
    }
  }
  const out = new Map<string, RawValue>();
  for (let i = 1; i < close; ) {
    const raw = lines[i] ?? "";
    const lineNo = i + 1;
    if (isIgnorable(raw)) {
      i++;
      continue;
    }
    if (raw.startsWith(" "))
      return err(`line ${lineNo}: unexpected indentation`);
    const m = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/.exec(raw);
    if (!m) return err(`line ${lineNo}: expected a "key: value" line`);
    const key = m[1] ?? "";
    if (out.has(key)) return err(`line ${lineNo}: duplicate key`);
    const rest = (m[2] ?? "").trim();
    const step =
      rest === "" || rest.startsWith("#")
        ? parseNestedMap(lines, i, close)
        : rest.startsWith("|") || rest.startsWith(">")
          ? parseBlockScalar(rest, lines, i, close, lineNo)
          : (() => {
              const s = parseScalar(rest, lineNo);
              return s.ok
                ? { ok: true as const, value: { value: s.value, next: i + 1 } }
                : s;
            })();
    if (!step.ok) return step;
    out.set(key, step.value.value);
    i = step.value.next;
  }
  return { ok: true, value: out };
}

function parseNestedMap(
  lines: readonly string[],
  i: number,
  close: number,
): Step<{ value: RawValue; next: number }> {
  let j = i + 1;
  const children: number[] = [];
  while (j < close) {
    const raw = lines[j] ?? "";
    if (isIgnorable(raw)) j++;
    else if (!raw.startsWith(" ")) break;
    else children.push(j++);
  }
  if (!children.length)
    return { ok: true, value: { value: null, next: i + 1 } };
  const map = new Map<string, string | null>();
  let base = -1;
  for (const idx of children) {
    const raw = lines[idx] ?? "";
    const lineNo = idx + 1;
    const indent = raw.length - raw.trimStart().length;
    if (base < 0) base = indent;
    if (indent > base)
      return err(
        `line ${lineNo}: nesting deeper than one level is not supported`,
      );
    if (indent < base) return err(`line ${lineNo}: inconsistent indentation`);
    const m = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/.exec(raw.slice(base));
    if (!m) return err(`line ${lineNo}: expected a "key: value" line`);
    const key = m[1] ?? "";
    if (map.has(key)) return err(`line ${lineNo}: duplicate key`);
    const rest = (m[2] ?? "").trim();
    if (rest.startsWith("|") || rest.startsWith(">"))
      return err(
        `line ${lineNo}: block scalars are not supported under a nested key`,
      );
    if (rest === "" || rest.startsWith("#")) {
      map.set(key, null);
      continue;
    }
    const scalar = parseScalar(rest, lineNo);
    if (!scalar.ok) return scalar;
    map.set(key, scalar.value);
  }
  return { ok: true, value: { value: Object.fromEntries(map), next: j } };
}

function parseBlockScalar(
  header: string,
  lines: readonly string[],
  i: number,
  close: number,
  lineNo: number,
): Step<{ value: RawValue; next: number }> {
  const hdr = /^([|>])(-?)(?:[ \t]+#.*)?$/.exec(header);
  if (!hdr)
    return err(`line ${lineNo}: this block scalar header is not supported`);
  let j = i + 1;
  while (
    j < close &&
    ((lines[j] ?? "").trim() === "" || (lines[j] ?? "").startsWith(" "))
  ) {
    j++;
  }
  const block = lines.slice(i + 1, j);
  let indent = -1;
  for (const raw of block) {
    if (!raw.trim()) continue;
    const width = raw.length - raw.trimStart().length;
    if (indent < 0) indent = width;
    if (width < indent)
      return err(`line ${lineNo}: inconsistent indentation in block scalar`);
  }
  const content = block.map((raw) => (raw.trim() ? raw.slice(indent) : ""));
  let text: string;
  if (hdr[1] === ">") {
    let out = "";
    let prev = false;
    let blanks = 0;
    for (const line of content) {
      if (line === "") {
        blanks++;
        continue;
      }
      out +=
        (prev
          ? blanks === 0
            ? " "
            : "\n".repeat(blanks)
          : "\n".repeat(blanks)) + line;
      prev = true;
      blanks = 0;
    }
    text = out;
  } else {
    text = content.join("\n");
  }
  return { ok: true, value: { value: text.trim(), next: j } };
}

const DOUBLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  n: "\n",
  t: "\t",
  r: "\r",
  " ": " ",
};

function parseScalar(s: string, lineNo: number): Step<string> {
  const first = s.charAt(0);
  if ("&*!".includes(first))
    return err(`line ${lineNo}: anchors, aliases and tags are not supported`);
  if (first === "[" || first === "{")
    return err(`line ${lineNo}: flow collections are not supported`);
  if (first === '"' || first === "'") return parseQuoted(s, first, lineNo);
  if (
    "%@`?|>".includes(first) ||
    s === "-" ||
    s.startsWith("- ") ||
    s === ":" ||
    s.startsWith(": ")
  ) {
    return err(`line ${lineNo}: this YAML syntax is not supported`);
  }
  const comment = s.search(/[ \t]#/);
  const plain = (comment >= 0 ? s.slice(0, comment) : s).trim();
  if (/:[ \t]|:$/.test(plain))
    return err(
      `line ${lineNo}: mapping values are not supported in this position`,
    );
  return { ok: true, value: plain };
}

function parseQuoted(
  s: string,
  quote: '"' | "'",
  lineNo: number,
): Step<string> {
  let out = "";
  for (let k = 1; k < s.length; ) {
    const c = s.charAt(k);
    if (c === quote) {
      if (quote === "'" && s.charAt(k + 1) === "'") {
        out += "'";
        k += 2;
        continue;
      }
      const tail = s.slice(k + 1).trim();
      return tail === "" || tail.startsWith("#")
        ? { ok: true, value: out }
        : err(`line ${lineNo}: unexpected content after a quoted value`);
    }
    if (quote === '"' && c === "\\") {
      const e = s.charAt(k + 1);
      if (e === "u") {
        const hex = s.slice(k + 2, k + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex))
          return err(`line ${lineNo}: malformed unicode escape`);
        const code = Number.parseInt(hex, 16);
        if (isControlCode(code))
          return err(
            `line ${lineNo}: control character escapes are not allowed`,
          );
        out += String.fromCharCode(code);
        k += 6;
        continue;
      }
      const mapped = DOUBLE_ESCAPES[e];
      if (mapped === undefined)
        return err(`line ${lineNo}: unsupported escape`);
      out += mapped;
      k += 2;
      continue;
    }
    out += c;
    k++;
  }
  return err(`line ${lineNo}: unterminated quoted string`);
}
