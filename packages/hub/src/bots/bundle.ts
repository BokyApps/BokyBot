/**
 * Bot YAML bundles (DA-01): versioned export/import of one bot, Docker-Agent-style.
 *
 * A bundle is a portable snapshot, never a live link: `exportBot` serializes a bot row,
 * `parseBotBundle` reads a file back, and `importBotBundle` validates it the way
 * `bot.create` does and stores it as a *new* bot owned by the importer, with a fresh id
 * and fresh timestamps. The DB stays the source of truth. OCI push/pull is out of scope.
 *
 * Secrets (INV-07): a bundle holds references only. `model` keeps the provider id; no
 * vault value, key or token is ever written. Unknown keys are stripped on parse (K-01
 * style, so a newer bundle still imports), but a secret-shaped key is refused outright:
 * the file is untrusted, and a field called `apiKey` is someone's credential, not a
 * field this or a future version means to carry.
 *
 * The parser reads a small YAML subset in the K-01 style (no anchors, aliases, tags or
 * flow collections; duplicate and `__proto__` keys refused; errors name the line and the
 * rule, never the value). Its scalar and quoted-string code mirrors `skills/frontmatter.ts`.
 * Folding the two into one module is a refactor of the M/K lane's parser (AGENTS.md §2)
 * and belongs in its own reviewed PR; until then a rule changed in one must be checked in
 * the other. The value domain differs, so the parsers do too:
 *   - block content lines are kept verbatim except for controls (instructions may hold
 *     code samples with tabs);
 *   - a bundle has lists, one-level maps and booleans, not only scalars;
 *   - every scalar is emitted through `JSON.stringify`, so `\n`, `\r`, `\t`, `\b`, `\f`,
 *     `\"`, `\\`, `\/` and `\uXXXX` all parse back;
 *   - decoded control characters are refused (they reach a prompt, a log line or a UI
 *     label): `\t`, `\n` and `\r` are the only controls a value may hold, because
 *     instructions need them. A raw NUL byte is refused outright, and an escaped
 *     `\u0000` with it.
 */
import {
  type Bot,
  BotFields,
  ErrorCode,
  hasControlChars,
  LIMITS,
  newId,
  RpcError,
  type UserId,
  untrustedText,
} from "@bokybot/protocol";
import { z } from "zod";
import { checkModel } from "../providers/manage.ts";
import type { Storage } from "../storage/index.ts";
import { MAX_BOTS, MCP_NAME } from "./manage.ts";

/** The only bundle version DA-01 reads and writes. A new version gets a new literal. */
export const BOT_BUNDLE_API_VERSION = "bokybot.dev/v1" as const;
/** Bundles hold bots only; anything else is refused. */
const BOT_BUNDLE_KIND = "Bot" as const;
/**
 * Refused before parsing: instructions cap at 32 KiB by the schema, so a bigger file is
 * not a bot bundle. Measured in UTF-8 bytes, since that is what the file and the row cost;
 * a count of UTF-16 units would let a 64K-character CJK file reach ~192 KiB.
 */
const BOT_BUNDLE_MAX_BYTES = 64 * 1024;
/** Mappings nest metadata/spec, then model: anything deeper is refused. */
const MAX_DEPTH = 2;
/**
 * A key whose name says it holds a credential (INV-07). A bundle is untrusted text and a
 * secret is never a field it is meant to carry, so such a key refuses the whole file rather
 * than being stripped: the refusal names the rule, never the value.
 */
const SECRET_FIELD =
  /token|secret|password|passphrase|api[-_]?key|private[-_]?key|credential|cookie/i;
/**
 * Fields a bundle must never carry: both are privacy settings the owner turns on in the
 * UI and that default off (decisions.md 2026-10-09 owner-read, 2026-10-10 shared memory).
 * A file that sets one is refused by name, not silently stripped, so a hostile bundle
 * can't turn sharing on at import with no step where the owner sees it.
 */
const RESERVED_FIELD = /^(?:ownerCanRead|sharedMemory)$/;

/** The portable spec: everything except the name (metadata), the two privacy flags, the
 *  named-model reference (a preset id names a row on the Hub it was made on, so it is
 *  meaningless on another: DA-02) and the sandbox (a widening the owner makes in the UI,
 *  with step-up: SB-02), so an imported bot is always `sandboxed`. */
const BundleSpecSchema = BotFields.omit({
  name: true,
  ownerCanRead: true,
  sharedMemory: true,
  modelPresetId: true,
  sandbox: true,
  // OB-41: a backup brain is not portable while `brain` itself is not (the runtime and
  // account it names are local), so a bundle never carries one.
  backupBrain: true,
});

const BotBundleSchema = z.object({
  apiVersion: z.literal(BOT_BUNDLE_API_VERSION, {
    error: `apiVersion: must be "${BOT_BUNDLE_API_VERSION}"`,
  }),
  kind: z.literal(BOT_BUNDLE_KIND, {
    error: `kind: must be "${BOT_BUNDLE_KIND}"`,
  }),
  // A bot name reaches `Chat with ${bot.name}`, the UI and the recall path, so it must
  // carry no control characters; `Name` alone allows them (DA-01 review). Later fields
  // (avatar, tools, ids) are already anchored by their own schemas.
  metadata: z.object({
    name: untrustedText(LIMITS.name).pipe(z.string().trim().min(1)),
  }),
  spec: BundleSpecSchema,
});
type BotBundle = z.infer<typeof BotBundleSchema>;

type ParseBotBundle =
  | { ok: true; value: BotBundle }
  | { ok: false; error: string };

export interface BotBundleImportEnv {
  storage: Pick<Storage, "bots" | "devices" | "providers">;
  /** The caller. Identity comes from the connection, never from the file (INV-03). */
  userId: UserId;
  /** H-20 one-admin rule: only the Hub owner manages bots. */
  isOwner: boolean;
  /** Every tool name a bot may enable: built-ins, Hub tools and `subagent`. */
  toolNames: ReadonlySet<string>;
  /** The skills loaded now (K-01). */
  skillNames: ReadonlySet<string>;
  now?: () => number;
}

const invalid = (message: string) =>
  new RpcError(ErrorCode.InvalidParams, message);

// ── Export ────────────────────────────────────────────────────────────────────

const q = (s: string): string => JSON.stringify(s);

/**
 * Serialize a bot to its canonical bundle. References stay references and empty lists
 * stay absent (import defaults them back), so the file holds only what the row holds.
 * Line endings normalize to LF, the YAML rule; everything else is byte-faithful. A name or
 * instructions holding a control character the parser refuses throws InvalidParams rather
 * than writing a file that can't be read back (DA-01 review).
 */
export function exportBot(bot: Bot): string {
  if (hasControlChars(bot.name)) {
    throw invalid("metadata.name: no control characters");
  }
  if (hasControlChars(bot.instructions.replace(/[\t\n\r]/g, ""))) {
    throw invalid("instructions: no control characters but tab and newline");
  }
  if (
    bot.personality !== undefined &&
    hasControlChars(bot.personality.replace(/[\t\n\r]/g, ""))
  ) {
    throw invalid("personality: no control characters but tab and newline");
  }
  const out: string[] = [
    `apiVersion: ${q(BOT_BUNDLE_API_VERSION)}`,
    `kind: ${q(BOT_BUNDLE_KIND)}`,
    `metadata:`,
    `  name: ${q(bot.name)}`,
    `spec:`,
    `  avatar: ${q(bot.avatar)}`,
  ];
  if (bot.instructions !== "") {
    // One JSON-quoted line, never a block scalar: a block scalar's indent is the emitter's
    // choice, and a leading-indented line or a trailing blank does not survive it (DA-01
    // review). JSON quoting always round-trips; LF normalization is the one YAML rule kept.
    out.push(
      `  instructions: ${q(bot.instructions.replace(/\r\n|\r/g, "\n"))}`,
    );
  }
  if (bot.personality !== undefined && bot.personality !== "") {
    out.push(`  personality: ${q(bot.personality.replace(/\r\n|\r/g, "\n"))}`);
  }
  if (bot.model !== undefined) {
    out.push(
      `  model:`,
      `    providerId: ${q(bot.model.providerId)}`,
      `    model: ${q(bot.model.model)}`,
    );
  }
  pushList(out, "tools", bot.tools);
  pushList(out, "skills", bot.skills);
  if (bot.allowedDevices === "all") {
    out.push(`  allowedDevices: ${q("all")}`);
  } else {
    pushList(out, "allowedDevices", bot.allowedDevices);
  }
  // visibility travels (import refuses "shared", see importBotBundle); ownerCanRead and
  // sharedMemory are not part of a bundle (see RESERVED_FIELD), so they never export.
  if (bot.visibility === "shared") {
    out.push(`  visibility: ${q("shared")}`);
  }
  return `${out.join("\n")}\n`;
}

function pushList(out: string[], key: string, items: readonly string[]): void {
  if (items.length === 0) return;
  out.push(`  ${key}:`);
  for (const item of items) out.push(`    - ${q(item)}`);
}

// ── Import ────────────────────────────────────────────────────────────────────

/**
 * Parse a bundle file and store it as a new bot owned by `env.userId`. Throws like
 * `bot.create`: Forbidden for a non-owner (checked first, so a member learns nothing),
 * InvalidParams naming the field for anything the importer can't use, Conflict past the
 * per-user cap. The result is always a personal bot, so there are no members to
 * introduce it to.
 */
export function importBotBundle(text: string, env: BotBundleImportEnv): Bot {
  if (!env.isOwner) {
    throw new RpcError(ErrorCode.Forbidden, "only the Hub owner manages bots");
  }
  const parsed = parseBotBundle(text);
  if (!parsed.ok) throw invalid(parsed.error);
  const { metadata, spec } = parsed.value;
  // Sharing a bot and reaching every device are both widenings the owner makes in the UI,
  // never a file: refused by field name like RESERVED_FIELD, not stripped (DA-01 review,
  // pending Sarel's sign-off). A listed device is still allowed: each is checked below.
  if (spec.visibility === "shared") {
    throw invalid(
      "visibility: a bundle imports as personal; share it in the UI",
    );
  }
  if (spec.allowedDevices === "all") {
    throw invalid(`allowedDevices: "all" is not importable; list the devices`);
  }
  // Everything in the bundle is new to this Hub, so every name is checked (H-20
  // create-semantics). Messages name the field, never the value.
  if (spec.tools?.some((t) => !env.toolNames.has(t) && !MCP_NAME.test(t))) {
    throw invalid("tools: not a tool this Hub has");
  }
  if (spec.skills?.some((s) => !env.skillNames.has(s))) {
    throw invalid("skills: not a skill this Hub has");
  }
  if (
    Array.isArray(spec.allowedDevices) &&
    spec.allowedDevices.some(
      (d) => env.storage.devices.getAccessible(env.userId, d) === null,
    )
  ) {
    throw invalid("allowedDevices: not a device you can reach");
  }
  if (spec.model !== undefined) {
    checkModel(env.storage, env.userId, spec.model);
  }
  if (env.storage.bots.list(env.userId).length >= MAX_BOTS) {
    throw new RpcError(ErrorCode.Conflict, `at most ${MAX_BOTS} bots`);
  }
  const at = (env.now ?? Date.now)();
  return env.storage.bots.create(env.userId, {
    id: newId("bot"),
    name: metadata.name,
    avatar: spec.avatar ?? "preset:default",
    instructions: spec.instructions ?? "",
    ...(spec.personality !== undefined
      ? { personality: spec.personality }
      : {}),
    ...(spec.model ? { model: spec.model } : {}),
    tools: spec.tools ?? [],
    skills: spec.skills ?? [],
    // Nothing until the importer picks: an absent list reaches no device.
    allowedDevices: spec.allowedDevices ?? [],
    visibility: "personal",
    createdAt: at,
    updatedAt: at,
  });
}

// ── Parse ─────────────────────────────────────────────────────────────────────

type Scalar = string | boolean;
/** The subset's value shapes: scalars, lists of values, one-level maps, or absent. */
type Raw = Scalar | null | Raw[] | { [key: string]: Raw };

interface Entry {
  key: string;
  value: Raw;
}

type Step<T> = { ok: true; value: T } | { ok: false; error: string };

/** Parse a bundle file. Never throws and never echoes the file: errors name the line
 *  or the field and the rule that failed. */
export function parseBotBundle(text: string): ParseBotBundle {
  // A NUL is never valid in a bundle; refusing it here keeps every later stage free of
  // a byte that truncates C strings.
  if (text.includes("\0")) {
    return { ok: false, error: "the bundle contains a NUL byte" };
  }
  if (new TextEncoder().encode(text).length > BOT_BUNDLE_MAX_BYTES) {
    return { ok: false, error: "the bundle is larger than 64 KiB" };
  }
  // BOM and CRLF are both common on Windows, and both are harmless: strip them, then
  // split on either line ending so the line numbers in errors match what an editor shows.
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = src.split(/\r?\n/);

  const top = parseMapping(lines, 0, 0, 0);
  if (!top.ok) return top;
  // Absent (`key:` with nothing under it) means the field stays at its default; only
  // present values reach the schema. Unknown keys are stripped, so a newer bundle with
  // extra fields still imports. A secret-shaped key never reaches here: `parseMapping`
  // refuses it, so a file can't smuggle one into the row.
  const doc: { [key: string]: Raw } = {};
  for (const entry of top.value.entries) {
    if (entry.value !== null) doc[entry.key] = entry.value;
  }
  const checked = BotBundleSchema.safeParse(doc);
  if (!checked.success) {
    const messages = checked.error.issues.slice(0, 3).map((issue) => {
      const path = issue.path.map(String).join(".") || "(document)";
      return `${path}: ${issue.message}`;
    });
    return { ok: false, error: messages.join("; ") };
  }
  return { ok: true, value: checked.data };
}

function fail(lineNo: number, rule: string): Step<never> {
  return { ok: false, error: `line ${lineNo}: ${rule}` };
}

function isBlank(line: string): boolean {
  return line.trim() === "";
}

function isComment(line: string): boolean {
  return line.trimStart().startsWith("#");
}

function indentOf(line: string): number {
  let n = 0;
  while (line.charCodeAt(n) === 0x20) n++;
  return n;
}

const KEY_RE = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/;

/** Structural lines only: block content passes through verbatim (see `parseBlock`). */
function checkStructural(raw: string, lineNo: number): Step<null> {
  if (/^[ \t]*\t/.test(raw)) {
    return fail(lineNo, "tabs are not allowed as indentation");
  }
  const trimmed = raw.trim();
  if (trimmed === "---" || trimmed === "..." || trimmed.startsWith("%")) {
    return fail(lineNo, "document markers and directives are not supported");
  }
  if (hasControlChars(raw)) {
    return fail(lineNo, "control characters are not allowed");
  }
  return { ok: true, value: null };
}

function parseMapping(
  lines: readonly string[],
  i: number,
  indent: number,
  depth: number,
): Step<{ entries: Entry[]; next: number }> {
  if (depth > MAX_DEPTH) {
    return fail(i + 1, "nesting deeper than two levels is not supported");
  }
  const entries: Entry[] = [];
  const seen = new Set<string>();
  let j = i;
  while (j < lines.length) {
    const raw = lines[j] ?? "";
    if (isBlank(raw) || isComment(raw)) {
      j++;
      continue;
    }
    const lineNo = j + 1;
    const structural = checkStructural(raw, lineNo);
    if (!structural.ok) return structural;
    const width = indentOf(raw);
    if (width < indent) break;
    if (width > indent) {
      return fail(lineNo, "unexpected indentation");
    }
    const body = raw.slice(width);
    if (body.startsWith("- ")) {
      return fail(lineNo, "unexpected list item");
    }
    const m = KEY_RE.exec(body);
    if (!m) {
      return fail(lineNo, `expected a "key: value" line`);
    }
    const key = m[1] ?? "";
    if (key === "__proto__") {
      return fail(lineNo, "this key is not allowed");
    }
    if (SECRET_FIELD.test(key)) {
      return fail(lineNo, "a secret-shaped field is not allowed");
    }
    if (RESERVED_FIELD.test(key)) {
      // Refused by field name, never stripped: the owner must set a privacy flag,
      // not a file (DA-01 review, decisions.md 2026-10-09 / 2026-10-10).
      return fail(lineNo, `${key}: not part of a bot bundle`);
    }
    if (seen.has(key)) {
      return fail(lineNo, "duplicate key");
    }
    seen.add(key);
    const rest = (m[2] ?? "").trim();
    const value = parseValue(lines, j, lineNo, indent, rest, depth);
    if (!value.ok) return value;
    entries.push({ key, value: value.value.value });
    j = value.value.next;
  }
  return { ok: true, value: { entries, next: j } };
}

function parseValue(
  lines: readonly string[],
  idx: number,
  lineNo: number,
  keyIndent: number,
  rest: string,
  depth: number,
): Step<{ value: Raw; next: number }> {
  if (rest.startsWith("|") || rest.startsWith(">")) {
    return parseBlock(lines, idx, lineNo, keyIndent, rest);
  }
  if (rest === "" || rest.startsWith("#")) {
    return parseNested(lines, idx, keyIndent, depth);
  }
  if (rest === "[]") {
    return { ok: true, value: { value: [], next: idx + 1 } };
  }
  if (rest.startsWith("[") || rest.startsWith("{")) {
    return fail(lineNo, "flow collections are not supported");
  }
  const scalar = parseScalar(rest, lineNo);
  if (!scalar.ok) return scalar;
  return { ok: true, value: { value: scalar.value, next: idx + 1 } };
}

/**
 * A key with no inline value. Indented lines after it form a list (`- item`) or a
 * one-level map; no indented lines at all means the field stays absent.
 */
function parseNested(
  lines: readonly string[],
  idx: number,
  keyIndent: number,
  depth: number,
): Step<{ value: Raw; next: number }> {
  let j = idx + 1;
  for (;;) {
    if (j >= lines.length) return { ok: true, value: { value: null, next: j } };
    const raw = lines[j] ?? "";
    if (isBlank(raw) || isComment(raw)) {
      j++;
      continue;
    }
    break;
  }
  const raw = lines[j] ?? "";
  const lineNo = j + 1;
  const structural = checkStructural(raw, lineNo);
  if (!structural.ok) return structural;
  const width = indentOf(raw);
  if (width <= keyIndent) {
    return { ok: true, value: { value: null, next: j } };
  }
  if (raw.slice(width).startsWith("- ")) {
    return parseList(lines, j, width);
  }
  const nested = parseMapping(lines, j, width, depth + 1);
  if (!nested.ok) return nested;
  const map: { [key: string]: Raw } = {};
  for (const entry of nested.value.entries) {
    if (entry.value !== null) map[entry.key] = entry.value;
  }
  return { ok: true, value: { value: map, next: nested.value.next } };
}

function parseList(
  lines: readonly string[],
  i: number,
  indent: number,
): Step<{ value: Raw; next: number }> {
  const items: Raw[] = [];
  let j = i;
  while (j < lines.length) {
    const raw = lines[j] ?? "";
    if (isBlank(raw) || isComment(raw)) {
      j++;
      continue;
    }
    const lineNo = j + 1;
    const structural = checkStructural(raw, lineNo);
    if (!structural.ok) return structural;
    const width = indentOf(raw);
    if (width < indent) break;
    if (width > indent) {
      return fail(lineNo, "nesting inside a list is not supported");
    }
    const body = raw.slice(width);
    if (!body.startsWith("-")) {
      break;
    }
    if (body !== "-" && !body.startsWith("- ")) {
      return fail(lineNo, "list items look like `- value`");
    }
    const rest = body === "-" ? "" : body.slice(2).trim();
    if (rest === "") {
      return fail(lineNo, "list items must have a value");
    }
    const scalar = parseScalar(rest, lineNo);
    if (!scalar.ok) return scalar;
    items.push(scalar.value);
    j++;
  }
  return { ok: true, value: { value: items, next: j } };
}

/**
 * `|-` strips the trailing line break; `|` clips to a single one, YAML's default, so the
 * parser agrees with other readers. Folded (`>`) scalars are refused: instructions mean
 * line breaks. Content lines are kept verbatim — including tabs — and only trailing
 * blank lines go, so what the emitter writes parses back.
 */
function parseBlock(
  lines: readonly string[],
  idx: number,
  lineNo: number,
  keyIndent: number,
  header: string,
): Step<{ value: Raw; next: number }> {
  if (header.startsWith(">")) {
    return fail(lineNo, `folded block scalars are not supported, use "|-"`);
  }
  if (!/^\|(-?)(?:[ \t]+#.*)?$/.exec(header)) {
    return fail(lineNo, "this block scalar header is not supported");
  }
  let j = idx + 1;
  while (j < lines.length) {
    const raw = lines[j] ?? "";
    if (isBlank(raw) || indentOf(raw) > keyIndent) j++;
    else break;
  }
  const block = lines.slice(idx + 1, j);
  let base = -1;
  for (const raw of block) {
    if (isBlank(raw)) continue;
    const width = indentOf(raw);
    if (base < 0) base = width;
    if (width < base) {
      return fail(lineNo, "inconsistent indentation in block scalar");
    }
  }
  const content = block.map((raw) => (isBlank(raw) ? "" : raw.slice(base)));
  // Content skips checkStructural, so its controls are checked here: tab is the one a
  // line may hold (DA-01 review; raw ESC or U+2028 would otherwise reach the prompt).
  for (const [n, line] of content.entries()) {
    if (hasControlChars(line.replaceAll("\t", ""))) {
      return fail(lineNo + 1 + n, "control characters are not allowed");
    }
  }
  while (content.length > 0 && content[content.length - 1] === "") {
    content.pop();
  }
  const text = content.join("\n");
  // `|` (clip) keeps exactly one trailing break; `|-` (strip) keeps none. An empty block
  // is empty under either, so no lone newline is invented.
  const value = header.startsWith("|-") || text === "" ? text : `${text}\n`;
  return { ok: true, value: { value, next: j } };
}

/** A single-line scalar: double-quoted, single-quoted, boolean, null, or plain. */
function parseScalar(s: string, lineNo: number): Step<Scalar | null> {
  const first = s.charAt(0);
  if (first === "&" || first === "*" || first === "!") {
    return fail(lineNo, "anchors, aliases and tags are not supported");
  }
  if (first === "[" || first === "{") {
    return fail(lineNo, "flow collections are not supported");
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
    return fail(lineNo, "this YAML syntax is not supported");
  }

  const comment = s.search(/[ \t]#/);
  const plain = (comment >= 0 ? s.slice(0, comment) : s).trim();
  if (plain === "true") return { ok: true, value: true };
  if (plain === "false") return { ok: true, value: false };
  if (plain === "null" || plain === "~") return { ok: true, value: null };
  // `a: b` inside a plain value is a mapping in YAML, and other parsers reject it.
  // Refusing it keeps this parser in agreement with them.
  if (/:[ \t]|:$/.test(plain)) {
    return fail(lineNo, "mapping values are not supported in this position");
  }
  return { ok: true, value: plain };
}

function parseDoubleQuoted(s: string, lineNo: number): Step<Scalar | null> {
  // The JSON string escapes, so `JSON.stringify` output parses back. A decoded value may
  // hold tab, LF or CR — instructions need them — but no other control character.
  const escapes: Record<string, string> = {
    '"': '"',
    "\\": "\\",
    "/": "/",
    b: "\b",
    f: "\f",
    n: "\n",
    t: "\t",
    r: "\r",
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
          return fail(lineNo, "malformed unicode escape");
        }
        const decoded = String.fromCharCode(Number.parseInt(hex, 16));
        // A raw control byte never reaches here (checkStructural refuses it); an escaped
        // one is how the emitter carries DEL and C1 controls, and an escaped NUL would
        // smuggle a C-string terminator, so all but tab/LF/CR are refused.
        if (isForbiddenControl(decoded)) {
          return fail(lineNo, "control character escapes are not allowed");
        }
        out += decoded;
        k += 6;
        continue;
      }
      const mapped = escapes[e];
      if (mapped === undefined) {
        return fail(lineNo, "unsupported escape");
      }
      if (isForbiddenControl(mapped)) {
        return fail(lineNo, "control character escapes are not allowed");
      }
      out += mapped;
      k += 2;
      continue;
    }
    out += c;
    k++;
  }
  return fail(lineNo, "unterminated quoted string");
}

function parseSingleQuoted(s: string, lineNo: number): Step<Scalar | null> {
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
  return fail(lineNo, "unterminated quoted string");
}

/** Nothing but whitespace or a comment may follow a closing quote. */
function closingOk(
  s: string,
  k: number,
  out: string,
  lineNo: number,
): Step<Scalar | null> {
  const tail = s.slice(k + 1).trim();
  if (tail === "" || tail.startsWith("#")) return { ok: true, value: out };
  return fail(lineNo, "unexpected content after a quoted value");
}

/** A decoded value may hold tab, LF or CR; any other control character is refused. */
function isForbiddenControl(s: string): boolean {
  return hasControlChars(s) && s !== "\t" && s !== "\n" && s !== "\r";
}
