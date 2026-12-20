/**
 * U-34: the text and parse helpers the held-secret card, the Settings list and the message
 * chip share. The shapes are P-09's (`SecretQuarantine`, `SecretSource`, `SecretUse`).
 *
 * What never appears here, by construction: the value. A quarantine is described by its
 * kind, the detector's label, where it was found and when it expires (H-64, INV-07). The
 * card can only render what it is given, and it is never given the secret.
 */
import {
  ErrorCode,
  type QuarantineKind,
  type QuarantineStatus,
  type SecretQuarantine,
  SecretRequest,
  type SecretSource,
  SecretUse,
} from "@bokybot/protocol";
import { visible } from "../shared/text.ts";

const KIND_TEXT: Record<QuarantineKind, string> = {
  api_key: "API key",
  private_key: "Private key",
  password: "Password",
  token: "Token",
};

export function quarantineKindText(kind: QuarantineKind): string {
  return KIND_TEXT[kind];
}

const GENERIC_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  token: "Detected access token",
  secret: "Detected credential",
  password: "Detected password",
  "api key": "Detected API key",
  "private key": "Detected private key",
};

const TOOL_LABELS: Readonly<Record<string, string>> = {
  shell: "Terminal command",
  files_read: "File read",
  files_grep: "File search",
  files_glob: "File search",
  files_list: "Directory listing",
  files_stat: "File inspection",
  files_write: "File write",
  files_edit: "File edit",
  web_fetch: "Web fetch",
  web_search: "Web search",
  browser: "Browser session",
  terminal_open: "Interactive terminal",
  terminal_send: "Interactive terminal",
  terminal_read: "Interactive terminal",
  coding_cli: "Coding CLI",
  sandbox: "Sandbox command",
  runtime_bash: "Agent terminal",
  runtime_shell: "Agent terminal",
  runtime_execute: "Agent terminal",
  runtime_read: "Agent file read",
  runtime_glob: "Agent file search",
  runtime_grep: "Agent file search",
  runtime_fetch: "Agent web fetch",
  runtime_webfetch: "Agent web fetch",
  runtime_search: "Agent web search",
  runtime_other: "Agent tool output",
  redacted: "Tool output",
};

/**
 * Plain-English label for a tool name so internal identifiers like `runtime_other`,
 * `shell`, or `mcp_hub_*` never appear raw in the UI.
 */
export function humanizeToolSource(tool: string): string {
  const clean = visible(tool.trim());
  const lower = clean.toLowerCase();
  if (lower.startsWith("mcp_hub_")) {
    return humanizeToolSource(clean.slice("mcp_hub_".length));
  }
  const direct = TOOL_LABELS[lower];
  if (direct) return direct;
  if (lower.startsWith("mcp_")) {
    const rest = clean.slice(4);
    const sep = rest.indexOf("_");
    if (sep > 0 && sep < rest.length - 1) {
      const server = rest.slice(0, sep).replaceAll("_", " ");
      const action = rest.slice(sep + 1).replaceAll("_", " ");
      const capServer = server.charAt(0).toUpperCase() + server.slice(1);
      return `${capServer} tool (${action})`;
    }
    return `Connected tool (${rest.replaceAll("_", " ")})`;
  }
  if (lower.startsWith("runtime_")) {
    const rest = clean.slice("runtime_".length).replaceAll("_", " ").trim();
    if (!rest || rest.toLowerCase() === "other") return "Agent tool output";
    return `Agent ${rest}`;
  }
  const words = clean.replaceAll("_", " ").trim();
  if (!words) return "Tool output";
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Clear, plain-English title for a held secret. Generic fallback labels ("secret",
 * "API key", "token") become descriptive phrases ("Detected credential", "Detected API key")
 * instead of opaque "Held secret" / "API key: API key" text, while specific detected labels
 * ("GitHub token (ghp_••••)", "OpenAI-style key (sk-••••)", "DB password") render directly.
 */
export function quarantineDisplayTitle(
  quarantine: Pick<SecretQuarantine, "label" | "kind">,
): string {
  const trimmed = quarantine.label.trim();
  if (trimmed === "") {
    return (
      GENERIC_DISPLAY_LABELS[KIND_TEXT[quarantine.kind].toLowerCase()] ??
      "Detected credential"
    );
  }
  return GENERIC_DISPLAY_LABELS[trimmed.toLowerCase()] ?? visible(trimmed);
}

/** Backwards-compatible alias for {@link quarantineDisplayTitle}. */
export function quarantineInboxTitle(
  quarantine: Pick<SecretQuarantine, "label" | "kind">,
): string {
  return quarantineDisplayTitle(quarantine);
}

const INCLUDE_PARENT_FILENAME =
  /^(?:credentials?|config(?:\.[a-z0-9]+)?|secrets?(?:\.[a-z0-9]+)?|auth(?:\.[a-z0-9]+)?|id_[a-z0-9_]+)$/i;

function compactFilePath(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  const base = parts.at(-1);
  if (!base) return visible(path);
  const parent = parts.length >= 2 ? parts.at(-2) : undefined;
  const needsParent =
    base.startsWith(".") || INCLUDE_PARENT_FILENAME.test(base);
  if (needsParent && parent && parent !== "." && parent !== "..") {
    return visible(`${parent}/${base}`);
  }
  return visible(base);
}

function compactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const path = url.pathname === "/" ? "" : url.pathname;
    return visible(`${url.host}${path}`);
  } catch {
    return visible(raw);
  }
}

export interface CompactSourceOptions {
  botName?: string | undefined;
  deviceName?: string | undefined;
  sourceDetail?: string | undefined;
}

/**
 * Compact one-line source text: concise basename (or `parent/base` for
 * dotfiles/`credentials`/`config`), humanized tool name (never `runtime_other`),
 * `host + pathname` for URLs, or `"Chat message"`, optionally suffixed with
 * `on <device>` and `· <bot>`.
 */
export function quarantineCompactSourceText(
  source: SecretSource,
  options?: CompactSourceOptions,
): string {
  let base: string;
  switch (source.kind) {
    case "file":
      base = compactFilePath(source.path);
      break;
    case "url":
      base = compactUrl(source.url);
      break;
    case "tool": {
      const toolLabel = humanizeToolSource(source.tool);
      base = options?.sourceDetail
        ? `${toolLabel} (${visible(options.sourceDetail)})`
        : toolLabel;
      break;
    }
    case "message":
      base = "Chat message";
      break;
  }
  const withDevice =
    options?.deviceName && (source.kind === "file" || source.kind === "tool")
      ? `${base} on ${visible(options.deviceName)}`
      : base;
  return options?.botName
    ? `${withDevice} · ${visible(options.botName)}`
    : withDevice;
}

/**
 * Where the value was found, as a plain-English phrase. The path, URL and tool name are
 * untrusted text the Hub has already scrubbed (P-09); hidden characters still show as escapes.
 */
export function quarantineSourceText(
  source: SecretSource,
  deviceName?: string,
  sourceDetail?: string,
): string {
  const on = (deviceId: string) =>
    deviceName !== undefined ? visible(deviceName) : `device ${deviceId}`;
  switch (source.kind) {
    case "file":
      return `in ${visible(source.path)} on ${on(source.deviceId)}`;
    case "url":
      return `at ${visible(source.url)}`;
    case "tool": {
      const toolLabel = humanizeToolSource(source.tool);
      const detail = sourceDetail ? ` (${visible(sourceDetail)})` : "";
      return `in ${toolLabel}${detail}${source.deviceId ? ` on ${on(source.deviceId)}` : ""}`;
    }
    case "message":
      return "in a chat message";
  }
}

/** A coarse, timezone-free duration: enough for "3 h", never a clock. */
function humanize(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.round(hours / 24)} days`;
}

/** When it was found, relative to `now`. `now` is injected so the test is deterministic. */
export function quarantineAgeText(createdAt: number, now: number): string {
  return now - createdAt < 60_000
    ? "Found just now"
    : `Found ${humanize(now - createdAt)} ago`;
}

/** When the held value is deleted unless kept, relative to `now`. */
export function quarantineExpiryText(expiresAt: number, now: number): string {
  return expiresAt - now < 60_000
    ? "Deleted within a minute unless you keep it"
    : `Deleted in ${humanize(expiresAt - now)} unless you keep it`;
}

/** The one-line outcome of a quarantine that is no longer waiting. */
export function quarantineOutcome(
  status: Exclude<QuarantineStatus, "pending">,
): string {
  switch (status) {
    case "kept":
      return "Kept. It is now one of your secrets.";
    case "discarded":
      return "Discarded. The value was deleted; the placeholder stays.";
    case "expired":
      return "This expired and the value was deleted; the placeholder stays.";
  }
}

/**
 * The status to show: a `pending` hold whose `expiresAt` has passed reads as `expired`
 * even before the Hub's resolve event arrives, so the card stops promising a value it has
 * deleted and offers no Keep that could only spend a step-up to get `QUARANTINE_NOT_TAKEN`
 * (U-34 review #2).
 */
export function quarantineShownStatus(
  quarantine: SecretQuarantine,
  now: number,
): QuarantineStatus {
  return quarantine.status === "pending" && quarantine.expiresAt <= now
    ? "expired"
    : quarantine.status;
}

/** Whether a hold is still the user's to decide: shown `pending`, i.e. no expiry passed. */
export function isPending(quarantine: SecretQuarantine, now: number): boolean {
  return quarantineShownStatus(quarantine, now) === "pending";
}

/** A hold with no bot (a user-wide memory note, an audit summary) can only be discarded (P-09). */
export function canKeep(quarantine: SecretQuarantine): boolean {
  return quarantine.botId !== undefined;
}

/** What to tell the user after a failed Keep or Discard. Fixed sentences (AGENTS.md §4). */
export function quarantineErrorText(error: unknown): string {
  switch ((error as { code?: unknown }).code) {
    case ErrorCode.NotFound:
      return "This held secret no longer exists.";
    case ErrorCode.Conflict:
      return "No bot found this one, so it can only be discarded.";
    case ErrorCode.InvalidParams:
      return "The Hub refused that name or place. Check them and try again.";
    case ErrorCode.ReauthRequired:
      return "Sign in with your account to keep a held secret.";
    default:
      return "That didn't go through. Try again.";
  }
}

/** A Keep or Discard the Hub didn't take: already kept, discarded or expired. */
export const QUARANTINE_NOT_TAKEN =
  "This was already kept, discarded or has expired. Nothing you pressed was applied.";

/** Where a kept value may go, as the Keep form collects it before it is a `SecretUse`. */
export interface UseDraft {
  /**
   * SV-01: a vault item is kept through the Vault itself, not as a one-use binding.
   * OB-92: a terminal password is typed once and never kept.
   */
  kind: "" | Exclude<SecretUse["kind"], "vault" | "terminal" | "sudo">;
  host: string;
  backend: "bitwarden" | "openbao";
  storeName: string;
  deviceId: string;
  path: string;
}

export const EMPTY_USE: UseDraft = {
  kind: "",
  host: "",
  backend: "bitwarden",
  storeName: "",
  deviceId: "",
  path: "",
};

/** What Keep sends, or why it can't yet: a fixed sentence naming the field (AGENTS.md §4). */
export type KeepInput =
  | { ok: true; label: string; use: SecretUse }
  | { ok: false; error: string };

/**
 * Builds `secret.keep`'s `label` and `use` from the form, checked against the protocol's
 * own schemas so a Keep the Hub would refuse is caught before a step-up is spent on it.
 * The owner picks the use: a detector can't know where a key belongs (P-09).
 */
export function keepInput(
  quarantine: SecretQuarantine,
  name: string,
  draft: UseDraft,
): KeepInput {
  const label = SecretRequest.shape.label.safeParse(
    name.trim() === "" ? quarantine.label : name,
  );
  if (!label.success) {
    return {
      ok: false,
      error:
        "That name can't be used: keep it under 128 characters, with no hidden characters.",
    };
  }
  const host = draft.host.trim().toLowerCase();
  let raw: unknown;
  let error: string;
  switch (draft.kind) {
    case "":
      return { ok: false, error: "Choose where it may be sent." };
    case "provider":
    case "http":
      raw = { kind: draft.kind, host };
      error = "Enter a host only, like api.example.com.";
      break;
    case "store":
      raw = {
        kind: "store",
        backend: draft.backend,
        name: draft.storeName.trim(),
      };
      error = "Enter the name to save it under in the store.";
      break;
    case "file":
      raw = { kind: "file", deviceId: draft.deviceId, path: draft.path.trim() };
      error = "Choose a device and enter the file's path.";
      break;
  }
  const use = SecretUse.safeParse(raw);
  return use.success
    ? { ok: true, label: label.data, use: use.data }
    : { ok: false, error };
}

/**
 * The placeholder H-64 leaves in place of a value (`quarantinePlaceholder`: `[secret held:
 * <label>, q_…]`), and the one shape the chat turns into a chip. The label is ≤64
 * characters (P-09) and the id is a `QuarantineId`; sticky and bounded, so a hostile
 * message can't make rendering scan a long string. Anything else stays literal text.
 */
const PLACEHOLDER_AT =
  /\[secret held: ([^\n]{1,64}?), (q_[A-Za-z0-9]{6,64})\]/y;

/** One placeholder in message text: its label, its id, and how many characters it spans. */
export interface PlaceholderMatch {
  label: string;
  id: string;
  length: number;
}

/** The placeholder starting exactly at `at`, or undefined. */
export function matchPlaceholder(
  text: string,
  at: number,
): PlaceholderMatch | undefined {
  PLACEHOLDER_AT.lastIndex = at;
  const m = PLACEHOLDER_AT.exec(text);
  if (!m) return undefined;
  return { label: m[1] ?? "", id: m[2] ?? "", length: m[0].length };
}
