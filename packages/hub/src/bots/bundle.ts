/**
 * Bot YAML bundles (DA-01): versioned export/import using Bun.YAML.parse + Zod.
 * Bundles hold references only (INV-07), force `sandboxed` + `personal` on import,
 * and reject secret-shaped or privacy-reserved keys outright.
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

export const BOT_BUNDLE_API_VERSION = "bokybot.dev/v1" as const;
const BOT_BUNDLE_KIND = "Bot" as const;
const BOT_BUNDLE_MAX_BYTES = 64 * 1024;
const MAX_DEPTH = 2;
const SECRET_FIELD =
  /token|secret|password|passphrase|api[-_]?key|private[-_]?key|credential|cookie/i;
const RESERVED_FIELD =
  /^(?:ownerCanRead|sharedMemory|allowSubtaskModels|allowOtherBrains)$/;
const KEY_RE = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/;
const ALLOWED_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "t", "r"]);

const BundleSpecSchema = BotFields.omit({
  name: true,
  ownerCanRead: true,
  sharedMemory: true,
  modelPresetId: true,
  sandbox: true,
  backupBrain: true,
  allowSubtaskModels: true,
  allowOtherBrains: true,
});

const BotBundleSchema = z.object({
  apiVersion: z.literal(BOT_BUNDLE_API_VERSION, {
    error: `apiVersion: must be "${BOT_BUNDLE_API_VERSION}"`,
  }),
  kind: z.literal(BOT_BUNDLE_KIND, {
    error: `kind: must be "${BOT_BUNDLE_KIND}"`,
  }),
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
  userId: UserId;
  isOwner: boolean;
  toolNames: ReadonlySet<string>;
  skillNames: ReadonlySet<string>;
  now?: () => number;
}

const invalid = (m: string) => new RpcError(ErrorCode.InvalidParams, m);
const q = (s: string): string => JSON.stringify(s);
const isForbiddenControl = (s: string): boolean =>
  hasControlChars(s.replace(/[\t\n\r]/g, ""));

function pushList(out: string[], key: string, items: readonly string[]): void {
  if (items.length === 0) return;
  out.push(`  ${key}:`, ...items.map((item) => `    - ${q(item)}`));
}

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
  const out = [
    `apiVersion: ${q(BOT_BUNDLE_API_VERSION)}`,
    `kind: ${q(BOT_BUNDLE_KIND)}`,
    "metadata:",
    `  name: ${q(bot.name)}`,
    "spec:",
    `  avatar: ${q(bot.avatar)}`,
  ];
  if (bot.instructions !== "") {
    out.push(
      `  instructions: ${q(bot.instructions.replace(/\r\n|\r/g, "\n"))}`,
    );
  }
  if (bot.personality !== undefined && bot.personality !== "") {
    out.push(`  personality: ${q(bot.personality.replace(/\r\n|\r/g, "\n"))}`);
  }
  if (bot.model !== undefined) {
    out.push(
      "  model:",
      `    providerId: ${q(bot.model.providerId)}`,
      `    model: ${q(bot.model.model)}`,
    );
  }
  pushList(out, "tools", bot.tools);
  pushList(out, "skills", bot.skills);
  if (bot.allowedDevices === "all") out.push(`  allowedDevices: ${q("all")}`);
  else pushList(out, "allowedDevices", bot.allowedDevices);
  if (bot.visibility === "shared") out.push(`  visibility: ${q("shared")}`);
  return `${out.join("\n")}\n`;
}

export function importBotBundle(text: string, env: BotBundleImportEnv): Bot {
  if (!env.isOwner) {
    throw new RpcError(ErrorCode.Forbidden, "only the Hub owner manages bots");
  }
  const parsed = parseBotBundle(text);
  if (!parsed.ok) throw invalid(parsed.error);
  const { metadata, spec } = parsed.value;
  if (spec.visibility === "shared") {
    throw invalid(
      "visibility: a bundle imports as personal; share it in the UI",
    );
  }
  if (spec.allowedDevices === "all") {
    throw invalid(`allowedDevices: "all" is not importable; list the devices`);
  }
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
  if (spec.model !== undefined) checkModel(env.storage, env.userId, spec.model);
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
    allowedDevices: spec.allowedDevices ?? [],
    visibility: "personal",
    createdAt: at,
    updatedAt: at,
  });
}

function checkDoubleQuoted(rest: string, lineNo: number): string | null {
  for (let k = 1; k < rest.length; k++) {
    const c = rest.charAt(k);
    if (c === '"') return null;
    if (c !== "\\") continue;
    const e = rest.charAt(k + 1);
    if (e === "u") {
      const hex = rest.slice(k + 2, k + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        return `line ${lineNo}: malformed unicode escape`;
      }
      if (isForbiddenControl(String.fromCharCode(Number.parseInt(hex, 16)))) {
        return `line ${lineNo}: control character escapes are not allowed`;
      }
      k += 5;
      continue;
    }
    if (!ALLOWED_ESCAPES.has(e)) return `line ${lineNo}: unsupported escape`;
    k += 1;
  }
  return `line ${lineNo}: unterminated quoted string`;
}

function prescanBundle(src: string): string | null {
  const lines = src.split(/\r?\n/);
  const stack: { indent: number; keys: Set<string> }[] = [
    { indent: 0, keys: new Set() },
  ];
  let blockIndent: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const lineNo = i + 1;
    const trimmed = raw.trim();
    if (blockIndent !== null) {
      if (trimmed === "") continue;
      let w = 0;
      while (raw.charCodeAt(w) === 0x20) w++;
      if (w > blockIndent) {
        if (hasControlChars(raw.slice(w).replaceAll("\t", ""))) {
          return `line ${lineNo}: control characters are not allowed`;
        }
        continue;
      }
      blockIndent = null;
    }
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (/^[ \t]*\t/.test(raw)) {
      return `line ${lineNo}: tabs are not allowed as indentation`;
    }
    if (trimmed === "---" || trimmed === "..." || trimmed.startsWith("%")) {
      return `line ${lineNo}: document markers and directives are not supported`;
    }
    if (hasControlChars(raw)) {
      return `line ${lineNo}: control characters are not allowed`;
    }
    let indent = 0;
    while (raw.charCodeAt(indent) === 0x20) indent++;
    const body = raw.slice(indent);
    while (
      stack.length > 1 &&
      indent < (stack[stack.length - 1]?.indent ?? 0)
    ) {
      stack.pop();
    }
    if (body.startsWith("- ") || body === "-") {
      const rest = body === "-" ? "" : body.slice(2).trim();
      if (rest.startsWith('"')) {
        const err = checkDoubleQuoted(rest, lineNo);
        if (err) return err;
      } else if (/^[&*![{]/.test(rest)) {
        return `line ${lineNo}: unsupported YAML syntax`;
      }
      continue;
    }
    const m = KEY_RE.exec(body);
    if (!m) return `line ${lineNo}: expected a "key: value" line`;
    const key = m[1] ?? "";
    if (key === "__proto__") return `line ${lineNo}: this key is not allowed`;
    if (SECRET_FIELD.test(key)) {
      return `line ${lineNo}: a secret-shaped field is not allowed`;
    }
    if (RESERVED_FIELD.test(key)) {
      return `line ${lineNo}: ${key}: not part of a bot bundle`;
    }
    let frame = stack[stack.length - 1];
    if (!frame || indent > frame.indent) {
      if (stack.length > MAX_DEPTH) {
        return `line ${lineNo}: nesting deeper than two levels is not supported`;
      }
      frame = { indent, keys: new Set() };
      stack.push(frame);
    }
    if (frame.keys.has(key)) return `line ${lineNo}: duplicate key`;
    frame.keys.add(key);
    const rest = (m[2] ?? "").trim();
    if (rest.startsWith("|")) {
      if (!/^\|(-?)(?:[ \t]+#.*)?$/.test(rest)) {
        return `line ${lineNo}: this block scalar header is not supported`;
      }
      blockIndent = indent;
    } else if (rest.startsWith(">")) {
      return `line ${lineNo}: folded block scalars are not supported, use "|-"`;
    } else if (
      (rest.startsWith("[") && rest !== "[]") ||
      rest.startsWith("{")
    ) {
      return `line ${lineNo}: flow collections are not supported`;
    } else if (/^[&*!]/.test(rest)) {
      return `line ${lineNo}: anchors, aliases and tags are not supported`;
    } else if (rest.startsWith('"')) {
      const err = checkDoubleQuoted(rest, lineNo);
      if (err) return err;
    }
  }
  return null;
}

function sanitizeParsed(value: unknown, depth: number): string | null {
  if (value === null || value === undefined || typeof value === "boolean") {
    return null;
  }
  if (typeof value === "string") {
    return isForbiddenControl(value)
      ? "control characters are not allowed"
      : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "object" && item !== null) {
        return "nesting inside a list is not supported";
      }
      const err = sanitizeParsed(item, depth + 1);
      if (err) return err;
    }
    return null;
  }
  if (typeof value === "object") {
    if (depth > MAX_DEPTH) {
      return "nesting deeper than two levels is not supported";
    }
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (key === "__proto__") return "this key is not allowed";
      if (SECRET_FIELD.test(key)) return "a secret-shaped field is not allowed";
      if (RESERVED_FIELD.test(key)) return `${key}: not part of a bot bundle`;
      const v = obj[key];
      if (v === null) {
        delete obj[key];
        continue;
      }
      const err = sanitizeParsed(v, depth + 1);
      if (err) return err;
    }
    return null;
  }
  return null;
}

export function parseBotBundle(text: string): ParseBotBundle {
  if (text.includes("\0")) {
    return { ok: false, error: "the bundle contains a NUL byte" };
  }
  if (new TextEncoder().encode(text).length > BOT_BUNDLE_MAX_BYTES) {
    return { ok: false, error: "the bundle is larger than 64 KiB" };
  }
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const preErr = prescanBundle(src);
  if (preErr) return { ok: false, error: preErr };

  let raw: unknown;
  try {
    raw = Bun.YAML.parse(src);
  } catch {
    return { ok: false, error: "invalid YAML syntax" };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "(document): expected a YAML mapping" };
  }
  const walkErr = sanitizeParsed(raw, 0);
  if (walkErr) return { ok: false, error: walkErr };
  const checked = BotBundleSchema.safeParse(raw);
  if (!checked.success) {
    const messages = checked.error.issues.slice(0, 3).map((issue) => {
      const path = issue.path.map(String).join(".") || "(document)";
      return `${path}: ${issue.message}`;
    });
    return { ok: false, error: messages.join("; ") };
  }
  return { ok: true, value: checked.data };
}
