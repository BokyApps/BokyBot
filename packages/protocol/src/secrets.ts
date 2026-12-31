import { z } from "zod";
import {
  modelText,
  modelTextLine,
  Name,
  noSpoofing,
  SPOOF_MESSAGE,
  Timestamp,
  TrustSource,
} from "./common.ts";
import {
  BotId,
  ConversationId,
  DeviceId,
  QuarantineId,
  RunId,
  SecretRequestId,
  SecretSourceId,
  ToolCallId,
  UserId,
} from "./ids.ts";
import { PROVIDER_PRESETS } from "./provider-catalog.ts";
import { SecretHandle, SecretHost } from "./secret-primitives.ts";
import { ToolName } from "./tools.ts";
import { VaultRequestForm } from "./vault.ts";

export {
  type ApiKeyHostErrorCode,
  type ApiKeyHostResult,
  MAX_TERMINAL_SECRET_CHARS,
  parseApiKeyHost,
  SECRET_VALUE_MAX,
  SecretHandle,
  SecretHost,
  VaultHostInput,
} from "./secret-primitives.ts";

/*
 * Secret entry in chat (P-08, PLAN.md §3 "Secret entry in chat"). A bot that needs an API key
 * or a password asks for it; the chat shows a masked input card; what the user types goes
 * to the Hub in `secret.submit` and straight into the vault. The model only ever gets a
 * handle.
 *
 * The value is in exactly one place on the wire: `secret.submit`'s params. It is never a
 * field of a `SecretRequest`, an event, a message or a trace step, so the replayed event log
 * can't hold it (PR-34; `no-secrets.test.ts` allows this one field by name).
 */

/**
 * The Hub tool that writes a stored secret into a file on a device (H-62). It asks a
 * person itself, whatever the mode, and it is approved one at a time: the Hub refuses
 * `scope: always_device` for it, so a card must not offer an "always" (U-14).
 */
export const SECRET_WRITE_FILE_TOOL = "secret_write_file";

/**
 * A path on a device, as a tool call named it. The model's choice: untrusted. `modelText`
 * refuses control and format (`Cf`) characters, so a path can't read as another one.
 */
const DevicePath = modelText(4096).pipe(z.string().min(1));

/**
 * A terminal session id as a node's `terminal_open` names it (RA-19): `term_` and a
 * lowercase base32 or alphanumeric tail, within the 64 characters `terminal_send` takes.
 */
export const TerminalSessionId = z.string().regex(/^term_[a-z0-9]{1,59}$/);

/** OB-92: the sudo process a node found waiting for its password, as `/proc` names it. */
export const SudoProcess = z.object({
  pid: z.number().int().positive(),
  /** `/proc/<pid>/stat`'s start time (clock ticks since boot): a reused pid differs. */
  startTime: z.string().regex(/^\d{1,20}$/),
  /** `/proc/<pid>/cmdline`, split on NUL. What the process was started with, not the model's text. */
  cmdline: z.array(z.string().max(4096)).min(1).max(256),
});
export type SudoProcess = z.infer<typeof SudoProcess>;

/**
 * OB-92: what the client may answer about a terminal password, by what the node said.
 * `submitting` while the Hub waits on the node; `entered` when the node typed it into the
 * sudo it checked; `not_entered` when it refused (nothing was typed); `unknown` when the
 * answer was lost after the value left the Hub, so it may or may not have been typed.
 */
export const SecretDelivery = z.enum([
  "submitting",
  "entered",
  "not_entered",
  "unknown",
]);
export type SecretDelivery = z.infer<typeof SecretDelivery>;

/**
 * OB-92: the `client.hello` feature a client names when it can show a `terminal` secret
 * request. A connection without it is never sent one (an older client's strict parse would
 * drop the frame and count it against the connection).
 */
export const CLIENT_FEATURE_SECRET_TERMINAL = "secret.terminal";

/**
 * OB-95: the `client.hello` feature a client names when it can show a `sudo` secret
 * request (run-scoped sudo password). A connection without it is never sent one, and
 * `secret_request` refuses a `sudo` use unless a connected client advertises it.
 */
export const CLIENT_FEATURE_SECRET_SUDO = "secret.sudo";

/**
 * OB-92: the `node.hello` feature a node names when it serves `terminal.secret`. A node
 * without it is never sent one: the Hub answers `unsupported` itself.
 */
export const NODE_FEATURE_TERMINAL_SECRET = "terminal.secret";

/**
 * OB-95: the `node.hello` feature a node names when it honours `tool.call`'s out-of-band
 * `sudo` credential (running host `shell` under a PTY and auto-typing into `sudo` only
 * after `checkSudoPrompt` passes). Never sent to a node without this feature.
 */
export const NODE_FEATURE_SHELL_SUDO = "shell.sudo";

/**
 * OB-92: the longest command line a terminal card shows, each argument shell-quoted. Sudo
 * started with a longer one gets no card: it is never shown clipped.
 */
export const MAX_TERMINAL_COMMAND_CHARS = 4096;

/**
 * The host a catalog preset always sends its key to, or null when the preset doesn't fix
 * one: an unknown id, a preset whose address the user can edit (Custom, Ollama), or one
 * without a key. Anthropic's preset has no `baseUrl` because its adapter's default is
 * fixed.
 */
export function presetHost(preset: string): string | null {
  const p = PROVIDER_PRESETS.find((x) => x.id === preset);
  if (p?.auth !== "api_key" || p.baseUrlEditable) return null;
  if (p.baseUrl) return new URL(p.baseUrl).host;
  return p.kind === "anthropic" ? "api.anthropic.com" : null;
}

/**
 * Where the value will be used. The Hub writes this from the tool call that asked, and
 * the tool that later uses the handle is held to it (H-61–H-63): a key shown as being for
 * `openrouter.ai` is only ever sent there. The card leads with it, not with the
 * model's `label` and `purpose`.
 */
export const SecretUse = z.discriminatedUnion("kind", [
  /**
   * Added as an LLM provider for the user (H-16), from a catalog preset if one fits. The
   * key goes only to `host`, which is required unless `preset` fixes it (`presetHost`), and
   * must then match it: an injected run can't route a key to its own endpoint (P-08
   * review M1). H-62 refuses a provider whose base URL has another host.
   */
  z
    .object({
      kind: z.literal("provider"),
      preset: z
        .string()
        .regex(/^[a-z0-9-]{1,32}$/)
        .optional(),
      host: SecretHost.optional(),
      name: Name.refine(noSpoofing, SPOOF_MESSAGE).optional(),
    })
    .refine((use) => {
      const fixed = use.preset ? presetHost(use.preset) : null;
      return fixed ? (use.host ?? fixed) === fixed : use.host !== undefined;
    }, "a host, unless the preset fixes it, and then the same one"),
  /**
   * Put into requests to one host by the Hub itself (H-62): https only, port 443 unless
   * `host` names one. `SecretHost` takes loopback, private and numeric hosts and punycode
   * as written, so H-62 sends through `net/egress.ts` (INV-19): a loopback, private,
   * link-local or metadata address is refused unless the operator allow-listed its range.
   * A card naming a host never widens that.
   */
  z.object({ kind: z.literal("http"), host: SecretHost }),
  /** Saved to an external secret store with the Hub's machine credentials (H-63). */
  z.object({
    kind: z.literal("store"),
    backend: z.enum(["bitwarden", "openbao"]),
    /** The name or path it is saved under. The model's choice: untrusted. */
    name: modelText(256).pipe(z.string().min(1)),
  }),
  /**
   * Saved as a Secret Vault item (SV-04): the request's `item` says which type and where it
   * may be used, and that item's own hosts or sites bind it from then on.
   */
  z.object({ kind: z.literal("vault") }),
  /** Written into a file on one of the user's devices, after an approval (H-62). */
  z.object({
    kind: z.literal("file"),
    deviceId: DeviceId,
    path: DevicePath,
  }),
  /**
   * OB-92: typed once, followed by Enter, into a terminal session the run opened (RA-19)
   * whose foreground program is `sudo` waiting for its password. The Hub writes the session
   * and its device from its own record of the session, never from the model; the node
   * checks the reader itself right before it writes (`terminal.secret`). The value is never
   * stored, never becomes a handle, and the model gets only "entered".
   */
  z.object({
    kind: z.literal("terminal"),
    sessionId: TerminalSessionId,
    deviceId: DeviceId,
    /**
     * The waiting sudo's command line, as the node read it from `/proc/<pid>/cmdline` when
     * the card was raised: what the password lets run as root. Whole, never clipped, each
     * argument shell-quoted so their boundaries show, with controls and invisible
     * characters written as `$'…'` escapes. A program's own arguments, so render as text.
     */
    command: modelText(MAX_TERMINAL_COMMAND_CHARS).optional(),
  }),
  /**
   * OB-95: a sudo password held in Hub memory for the rest of this run on `deviceId` (never
   * in the DB, logs, audit text, or model context) and forgotten when the run ends or the
   * Hub restarts. Passed out-of-band on host `shell` (and this run's `terminal_*`) calls
   * only to a node that advertises `shell.sudo`, which types it only when `checkSudoPrompt`
   * passes.
   */
  z.object({
    kind: z.literal("sudo"),
    deviceId: DeviceId,
  }),
]);
export type SecretUse = z.infer<typeof SecretUse>;

/**
 * `pending` until the user submits or cancels it, or it expires. `submitted` means the
 * value is in the vault; it says nothing about whether the later use worked.
 */
export const SecretRequestStatus = z.enum([
  "pending",
  "submitted",
  "cancelled",
  "expired",
]);
export type SecretRequestStatus = z.infer<typeof SecretRequestStatus>;

/** One request for a secret, as the input card shows it. Never holds the value. */
export const SecretRequest = z.object({
  id: SecretRequestId,
  /** The user whose run asks: the only one who may answer, and who gets the events. */
  userId: UserId,
  botId: BotId,
  runId: RunId,
  conversationId: ConversationId,
  /** The tool call that asked, so the card sits beside it in the trace. */
  callId: ToolCallId,
  /** What the bot calls it ("OpenRouter API key"). Model-written: render as text. */
  label: modelTextLine(128),
  /** Why the bot wants it. Model-written: render as text, never as instructions. */
  purpose: modelText(500),
  use: SecretUse,
  /**
   * SV-04: the vault item the card asks for, with `use.kind` `vault`. The card shows that
   * type's fields and the values go in `secret.submit`'s `values`.
   */
  item: VaultRequestForm.optional(),
  /**
   * True if the run had read untrusted content when it asked: the request may come from
   * a web page or a file rather than from the user's own wish, and the card says so.
   */
  tainted: z.boolean(),
  /** What tainted it, so the card can say "the bot read a web page" (as on an approval). */
  taintSources: z.array(TrustSource).max(16).optional(),
  status: SecretRequestStatus,
  /** OB-92: for a `terminal` use, where typing the value stands (see `SecretDelivery`). */
  delivery: SecretDelivery.optional(),
  createdAt: Timestamp,
  expiresAt: Timestamp,
  resolvedAt: Timestamp.optional(),
});
export type SecretRequest = z.infer<typeof SecretRequest>;

/** One of the user's secrets, as `secret.list` shows it (H-61). Never holds the value. */
export const UserSecret = z.object({
  handle: SecretHandle,
  /** The request's label. Model-written: render as text. */
  label: SecretRequest.shape.label,
  /** The one use the handle is bound to. */
  use: SecretUse,
  /** The bot that asked for it. */
  botId: BotId,
  createdAt: Timestamp,
});
export type UserSecret = z.infer<typeof UserSecret>;

/*
 * Quarantine for secrets a run finds (P-09, PLAN.md §3 "Found secrets are quarantined",
 * decisions.md 2026-10-11). The Hub holds a detected value in a temporary vault slot and
 * puts a placeholder where it would have gone (H-64); its owner keeps or discards it. The
 * value, a prefix of it and its hash are in no message: the event and the card say what
 * kind of secret it is and where it was found, nothing derived from the value itself.
 */

export const QuarantineKind = z.enum([
  "api_key",
  "private_key",
  "password",
  "token",
]);
export type QuarantineKind = z.infer<typeof QuarantineKind>;

/**
 * A page a run read: scheme, host and path only, written as a URL parser writes it. A
 * query, a fragment or userinfo may itself hold a credential, so a source never has one.
 * The path can too (`/bot<token>/`, a webhook secret), and so can a file `path` or a
 * `tool` name, which no schema can tell apart: they are untrusted, and the Hub runs
 * H-64's detector and `logger.scrub` over every source string before it builds a
 * `SecretQuarantine` or `SecretSourceRecord`, replacing a hit with the placeholder or
 * cutting a URL down to its origin (INV-07).
 */
const SourceUrl = z
  .string()
  .max(2048)
  .refine(isBareUrl, "an http(s) URL with no userinfo, query or fragment");

function isBareUrl(u: string): boolean {
  try {
    const url = new URL(u);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.href === u &&
      // An empty query or fragment (`…/x?`) survives in `href`: a second spelling of the
      // same source, which H-66's literal match would miss. Elsewhere `URL` escapes both.
      !u.includes("?") &&
      !u.includes("#")
    );
  } catch {
    return false;
  }
}

/** Where a secret was found: the card's "where", and the place H-66 asks about next time. */
export const SecretSource = z.discriminatedUnion("kind", [
  /** A file on a device, read by `files_*`. */
  z.object({ kind: z.literal("file"), deviceId: DeviceId, path: DevicePath }),
  /** A page `web_fetch` or the browser read. */
  z.object({ kind: z.literal("url"), url: SourceUrl }),
  /** Another tool's output (`shell`, an MCP tool `mcp_<server>_<tool>`, a subagent, a memory write). */
  z.object({
    kind: z.literal("tool"),
    tool: ToolName,
    deviceId: DeviceId.optional(),
  }),
  /** A chat message: the user's own, or the bot's answer. */
  z.object({ kind: z.literal("message") }),
]);
export type SecretSource = z.infer<typeof SecretSource>;

/**
 * `pending` until the owner keeps or discards it, or it expires. `kept` means it is one of
 * the owner's secrets now (H-61); `discarded` and `expired` mean the value is deleted.
 */
export const QuarantineStatus = z.enum([
  "pending",
  "kept",
  "discarded",
  "expired",
]);
export type QuarantineStatus = z.infer<typeof QuarantineStatus>;

/**
 * The text that stands in for a held value in the chat, the trace, memory and what the
 * model reads: the label and the id, nothing from the value.
 */
export function quarantinePlaceholder(label: string, id: string): string {
  return `[secret held: ${label}, ${id}]`;
}

/** One held value, as the card shows it. Never the value, a prefix of it, or its hash. */
export const SecretQuarantine = z
  .object({
    id: QuarantineId,
    /**
     * Who is asked, and the only one who may keep or discard it: the source's owner (the
     * device's owner for a device read, the run's user otherwise; H-64).
     */
    userId: UserId,
    /** The run that found it; absent when a sweep of stored history did (H-65). */
    runId: RunId.optional(),
    /**
     * The bot a kept value is bound to (H-61's `user_secret.bot_id`): the run's bot, or for
     * a sweep the stored conversation's or memory note's. Absent when the hold has no bot
     * (a user-wide memory note, an audit summary): then it can only be discarded.
     */
    botId: BotId.optional(),
    kind: QuarantineKind,
    /** What the detector calls it ("OpenAI-style key"), from the rule that matched. */
    label: modelTextLine(64),
    source: SecretSource,
    /**
     * Conversation or background task thread where it was found. Populated ONLY when the
     * hold's owner is the run's own user (never leaked across shared-device tenants, INV-04).
     */
    conversationId: ConversationId.optional(),
    /**
     * Plain-English title of the chat or background task where it was found (scrubbed, INV-07).
     */
    contextTitle: modelTextLine(120).optional(),
    /**
     * Safe, scrubbed summary of what was running when it was found (e.g. a command head like
     * `cat .env` or MCP tool name; never raw secret values, INV-07).
     */
    sourceDetail: modelTextLine(120).optional(),
    /** Always `quarantinePlaceholder(label, id)`, so it can't carry anything else. */
    placeholder: z.string(),
    status: QuarantineStatus,
    createdAt: Timestamp,
    expiresAt: Timestamp,
    resolvedAt: Timestamp.optional(),
  })
  .refine(
    (q) => q.placeholder === quarantinePlaceholder(q.label, q.id),
    "the placeholder names only the label and the id",
  );
export type SecretQuarantine = z.infer<typeof SecretQuarantine>;

/** A place a secret was found, as `secret.sources` lists it (H-66). */
export const SecretSourceRecord = z.object({
  id: SecretSourceId,
  source: SecretSource,
  /** When a secret was last found there: "this place held a secret on <date>". */
  foundAt: Timestamp,
});
export type SecretSourceRecord = z.infer<typeof SecretSourceRecord>;
