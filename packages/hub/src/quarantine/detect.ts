/**
 * The one credential detector (H-64): what a run comes across that should be held in the
 * vault instead of reaching the model.
 *
 * Three sources, in this order:
 *  - SEC-23's {@link CREDENTIAL_RULES}, the well-known key shapes the scrubber already
 *    knows, reused here so a value the scrubber would redact is also one quarantine holds;
 *  - PEM private key blocks, from BEGIN to END (or to where the output was cut off);
 *  - an assignment rule: `NAME=value`, `"name": "value"`, `'name': 'value'` or
 *    `name: value` (single- or double-quoted, as `.env`, YAML, JSON and Python write them)
 *    where the name, read as whole words, says password, secret, token, api key or private
 *    key and the value is a real-looking 8+ character value (not `changeme`, `<your-key>`,
 *    `***`, and not only digits).
 *
 * No bare entropy rule: a hash, a commit id or a UUID would all be held back and break
 * ordinary work (H-64). Detection is heuristic; it misses secrets and flags harmless values.
 */
import type { QuarantineKind } from "@bokybot/protocol";
import { CREDENTIAL_RULES } from "../log.ts";

export interface SecretHit {
  kind: QuarantineKind;
  /** A short label for the card ("OpenAI-style key"), never derived from the value. */
  label: string;
  /** The raw value, only ever handed to the vault by the caller. */
  value: string;
  start: number;
  end: number;
}

const PEM_BEGIN = /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g;
/** The base64 body after a BEGIN line, for a block whose END never came. */
const PEM_BODY = /[A-Za-z0-9+/=\s]*/y;

/**
 * Ranges of PEM private key blocks, in one linear pass (mirrors `log.ts`'s `scrubPem`,
 * which cannot hand back offsets). A lazy `BEGIN[\s\S]*?END` regex is quadratic on output
 * full of BEGIN lines; once an END search fails no later BEGIN can have one.
 */
function pemRanges(text: string): { start: number; end: number }[] {
  if (!text.includes("-----BEGIN")) return [];
  const out: { start: number; end: number }[] = [];
  let endSeen = true;
  PEM_BEGIN.lastIndex = 0;
  for (let begin = PEM_BEGIN.exec(text); begin; ) {
    let stop = -1;
    if (endSeen) {
      PEM_END.lastIndex = PEM_BEGIN.lastIndex;
      const end = PEM_END.exec(text);
      if (end) stop = PEM_END.lastIndex;
      else endSeen = false;
    }
    if (stop === -1) {
      PEM_BODY.lastIndex = PEM_BEGIN.lastIndex;
      PEM_BODY.exec(text);
      stop = PEM_BODY.lastIndex;
    }
    out.push({ start: begin.index, end: stop });
    PEM_BEGIN.lastIndex = stop;
    begin = PEM_BEGIN.exec(text);
  }
  return out;
}

/** The name part of `NAME=value` / `"name": "value"` / `name: value`, bounded. */
const ASSIGN_NAME = "[A-Za-z_][A-Za-z0-9_.-]{0,63}";
const ASSIGN_ENV = new RegExp(
  `(?:^|[\\s;,])(${ASSIGN_NAME})[ \\t]*=[ \\t]*(["']?)([^\\s"&|;<>]{8,})\\2`,
  "g",
);
const ASSIGN_JSON = /"([A-Za-z0-9_.-]{1,64})"\s*:\s*"([^"\n]{8,})"/g;
/** Python dicts use single quotes for both sides: `{'password': '…'}`. */
const ASSIGN_PY = /'([A-Za-z0-9_.-]{1,64})'\s*:\s*'([^'\n]{8,})'/g;
const ASSIGN_YAML = new RegExp(
  `(?:^|[\\s,{])(?:-\\s+)?(${ASSIGN_NAME})[ \\t]*:[ \\t]*(["']?)([^\\s"#,}<>]{8,})\\2`,
  "g",
);

/**
 * The words a name is made of: `DB_PASSWORD`, `api-key`, `apiKey` and `max.tokens` all
 * split. The match is a whole word, so `tokenizer` and `max_tokens_per_request` are left
 * alone (H-64: false positives break ordinary work).
 */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

/** Whether the words say the value beside them is a credential. */
function isSensitiveName(name: string): boolean {
  const words = nameWords(name);
  if (
    words.some((w) =>
      [
        "password",
        "passwd",
        "secret",
        "token",
        "apikey",
        "accesskey",
        "privatekey",
      ].includes(w),
    )
  )
    return true;
  return words.some(
    (w, i) =>
      ["api", "private", "access"].includes(w) && words[i + 1] === "key",
  );
}

/**
 * A value that is obviously a placeholder: the examples people commit, or one repeated
 * character (`********`, `00000000`) — not a real secret, so holding it back would only
 * annoy. This is deliberately shallow: a missed secret is worse than a held fixture.
 */
const PLACEHOLDER =
  /^(?:\*+|[xX]+|\.{3,}|<[^>]*>|\$\{[^}]*\}|changeme|change[-_]?me|your[-_](?:api[-_]?)?(?:key|token|secret|password)(?:[-_]here)?|example|placeholder|replace[-_]?me|redacted|some[-_]?value|todo|none|null|undefined|value|password|secret|token|api[-_]?key)$/i;
const REPEATED = /^(.)\1{7,}$/s;
/**
 * What a scan already put there: `[redacted]` for a value the vault holds, or a hold's
 * placeholder. Text is scanned more than once (a subagent's answer, then its parent's tool
 * result), and `"token": "[secret held: …]"` must not be held as a new find.
 */
const ALREADY_SCRUBBED = /\[redacted\]|\[secret held: /;

function isPlaceholder(value: string): boolean {
  return (
    PLACEHOLDER.test(value) ||
    REPEATED.test(value) ||
    ALREADY_SCRUBBED.test(value)
  );
}

/**
 * Unquoted source-code expressions and type annotations that appear next to a sensitive
 * identifier in diffs, greps, or logs (`token: SecretQuarantine;`,
 * `envSecret: Buffer.alloc(32).toString(`, `secret = options.secret`). Only applied to
 * unquoted ENV/YAML values — quoted strings and well-known credential shapes are untouched.
 */
const CODE_METHOD_CALL =
  /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+\(/;
const CODE_FUNC_CALL =
  /^[A-Za-z_$][A-Za-z0-9_$]*\([A-Za-z0-9_$,\s"'.]*\)[;,]?$/;
const CODE_MEMBER =
  /^(?:process\.env|import\.meta|this|rawPatch|options|params|props|deps|storage)\.[A-Za-z_$][A-Za-z0-9_$.?()[\]]*[;,]?$/;
const CODE_OPT_CHAIN =
  /^[A-Za-z_$][A-Za-z0-9_$]*\?\.[A-Za-z_$][A-Za-z0-9_$.?()[\]]*[;,]?$/;
const CODE_TYPE_SYNTAX =
  /^(?:string|number|boolean|unknown|undefined|never|readonly|typeof|keyof|infer|function|interface|ReturnType|Promise|Record|Array|Partial|Pick|Omit|Readonly|Required|NonNullable)(?:[;<,[\]|?]|$)/;
const CODE_PASCAL_TYPE_SEMI = /^[A-Z][a-z]+[A-Z][A-Za-z_]*(?:\[\])?;$/;
const CODE_JSX_EXPR = /^\{[A-Za-z_$][A-Za-z0-9_$.?()[\]]*\}$/;
const CODE_INDEXED_TYPE = /^[A-Z][A-Za-z0-9_]*\[$/;

function isUnquotedCodeValue(value: string): boolean {
  return (
    CODE_METHOD_CALL.test(value) ||
    CODE_FUNC_CALL.test(value) ||
    CODE_MEMBER.test(value) ||
    CODE_OPT_CHAIN.test(value) ||
    CODE_TYPE_SYNTAX.test(value) ||
    CODE_PASCAL_TYPE_SEMI.test(value) ||
    CODE_JSX_EXPR.test(value) ||
    CODE_INDEXED_TYPE.test(value)
  );
}

/** The kind and label an assignment's name implies. */
function assignmentKind(name: string): { kind: QuarantineKind; label: string } {
  if (/private[-_]?key/i.test(name))
    return { kind: "private_key", label: "private key" };
  if (/pass(?:word|wd)/i.test(name))
    return { kind: "password", label: "password" };
  if (/api[-_]?key/i.test(name)) return { kind: "api_key", label: "API key" };
  if (/secret/i.test(name)) return { kind: "token", label: "secret" };
  return { kind: "token", label: "token" };
}

/** Every credential span in `text`, non-overlapping and in order. */
export function detectSecrets(text: string): SecretHit[] {
  const hits: SecretHit[] = [];

  for (const range of pemRanges(text)) {
    hits.push({
      kind: "private_key",
      label: "PEM private key",
      value: text.slice(range.start, range.end),
      start: range.start,
      end: range.end,
    });
  }

  for (const rule of CREDENTIAL_RULES) {
    rule.pattern.lastIndex = 0;
    for (let m = rule.pattern.exec(text); m; m = rule.pattern.exec(text)) {
      if (m[0] === "") {
        rule.pattern.lastIndex++;
        continue;
      }
      // A rule's one capture group is context to keep (`Bearer `), as in `scrubCredentials`.
      const keep = m[1]?.length ?? 0;
      hits.push({
        kind: rule.kind,
        label: rule.label,
        value: m[0].slice(keep),
        start: m.index + keep,
        end: m.index + m[0].length,
      });
    }
  }

  // ENV (`NAME=value`) and YAML (`name: value`): name in group 1, the optional quote in 2,
  // the value in 3.
  for (const pattern of [ASSIGN_ENV, ASSIGN_YAML]) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      const name = m[1] ?? "";
      const quote = m[2] ?? "";
      const value = m[3] ?? "";
      if (
        !isSensitiveName(name) ||
        isPlaceholder(value) ||
        /^\d+$/.test(value) ||
        (quote === "" && isUnquotedCodeValue(value))
      )
        continue;
      pushAssignment(hits, m, name, value);
    }
  }
  // JSON (`"name": "value"`) and Python (`'name': 'value'`): name in group 1, value in 2.
  for (const pattern of [ASSIGN_JSON, ASSIGN_PY]) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      const name = m[1] ?? "";
      const value = m[2] ?? "";
      if (!isSensitiveName(name) || isPlaceholder(value) || /^\d+$/.test(value))
        continue;
      pushAssignment(hits, m, name, value);
    }
  }

  return dedupe(hits);
}

/** Records one assignment hit, at the value's own offset inside the full match. */
function pushAssignment(
  hits: SecretHit[],
  m: RegExpExecArray,
  name: string,
  value: string,
): void {
  const within = m[0].indexOf(value);
  if (within < 0) return;
  const at = m.index + within;
  const { kind, label } = assignmentKind(name);
  hits.push({ kind, label, value, start: at, end: at + value.length });
}

/** Sorts by position and drops overlaps, keeping the longer of two at the same start. */
function dedupe(hits: SecretHit[]): SecretHit[] {
  hits.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const out: SecretHit[] = [];
  let lastEnd = -1;
  for (const hit of hits) {
    if (hit.start < lastEnd) continue;
    out.push(hit);
    lastEnd = hit.end;
  }
  return out;
}

/**
 * Replace every detected value in `text` with its placeholder, keeping the rest. `holder` is
 * given a hit and returns what to put in its place (a vault placeholder or `[redacted]`).
 */
export function replaceHits(
  text: string,
  hits: readonly SecretHit[],
  holder: (hit: SecretHit) => string,
): string {
  let out = "";
  let at = 0;
  for (const hit of hits) {
    out += text.slice(at, hit.start) + holder(hit);
    at = hit.end;
  }
  return out + text.slice(at);
}
