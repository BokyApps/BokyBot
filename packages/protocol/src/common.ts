import { z } from "zod";

/**
 * Hard size limits shared by every peer. Receivers enforce them when parsing; senders
 * truncate before sending (the full value stays on the Hub). Raising a limit is a
 * protocol change; lowering one is breaking.
 */
export const LIMITS = {
  /** Max bytes of one WebSocket frame (UTF-8). Checked before JSON.parse. */
  frameBytes: 1024 * 1024,
  /** Max bytes of a frame before the connection has authenticated. */
  preAuthFrameBytes: 16 * 1024,
  /** Max nesting depth of any decoded JSON value. */
  jsonDepth: 32,
  /** Short labels: names, titles, hostnames. */
  name: 200,
  /** Bot instructions. */
  instructions: 32_000,
  /** A bot's voice and tone (OB-41), appended after its instructions. */
  personality: 4000,
  /** A chat message body. */
  messageText: 64_000,
  /** Reasoning or note text in a single trace step. */
  traceText: 128_000,
  /** Tool output carried in one tool.result or trace step. Longer output is truncated. */
  toolOutput: 128_000,
  /** One tool.progress chunk. */
  progressChunk: 16_000,
  /** Total `tool.progress` data per call. Past it the node stops streaming. */
  progressBytesPerCall: 8 * 1024 * 1024,
  /** Generic list cap (tool lists, shells, share lists...). */
  list: 256,
  /** One host folder path in a `scoped` bot's sandbox (SB-02). */
  sandboxPath: 4096,
  /** Opaque tokens and signatures. */
  token: 4096,
  /**
   * Largest one image the Hub keeps as an attachment (U-23), in bytes. A screenshot from a
   * modern display fits; a full-frame video capture does not, and must not.
   */
  attachmentBytes: 5 * 1024 * 1024,
  /**
   * Largest one file a bot sends to the chat (OB-31), in bytes: the outer limit an
   * attachment's size may state. The Hub applies its own, smaller cap
   * (`BOKY_FILE_MAX_BYTES`); a node's image upload keeps `attachmentBytes`.
   */
  fileBytes: 1024 * 1024 * 1024,
  /**
   * Bytes in one `attachment.put` chunk (U-23). A multiple of three, so its base64 carries no
   * padding and a chunk fits a frame with room for the JSON around it.
   */
  attachmentChunkBytes: 512 * 1024,
  /**
   * One memory document (U-13): USER.md or a bot's MEMORY.md, as text. The Hub applies its
   * own, smaller per-document cap; this is the outer limit the row itself may hold (M-01).
   */
  memoryDoc: 65_536,
} as const;

/** Unix epoch milliseconds. */
export const Timestamp = z.number().int().nonnegative();
export type Timestamp = z.infer<typeof Timestamp>;

export const Name = z.string().trim().min(1).max(LIMITS.name);

/**
 * C0 and C1 control characters, DEL, and the Unicode line and paragraph separators
 * (U+2028/2029). Exported so peers that scan their own decoded values share one predicate.
 */
export function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029)
      return true;
  }
  return false;
}

/**
 * Short free text from an untrusted source (a node's hostname, a shell name...): no
 * control characters or newlines, so it can't break out of a prompt fence or a log line.
 * Still untrusted: the Hub fences it before it reaches a prompt.
 */
export const untrustedText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !hasControlChars(s), "no control characters");
export const UntrustedLabel = untrustedText(128);

/**
 * Invisible or reordering characters: every Unicode format character (`Cf`) — bidi
 * overrides and isolates, zero-width and word-joiner characters, the BOM, soft hyphens,
 * tag characters (U+E0000–E007F) and the rest — plus variation selectors that aren't a
 * lone presentation selector. They let model-written text read differently from what it says
 * (`moc.elgoog` shown as `google.com`), or hide instructions from the owner while a
 * worker model reads them, so model text refuses them (INV-15, INV-23). Any
 * `U+FE00–FE0D`, any `U+E0100–E01EF`, or a run of two or more `U+FE0E`/`U+FE0F`
 * smuggles bytes the same way; a lone `U+FE0E`/`U+FE0F` is an ordinary text/emoji
 * presentation selector and stays allowed.
 */
const SPOOFING =
  /\p{Cf}|[\u{E0100}-\u{E01EF}]|[\uFE00-\uFE0D]|[\uFE0E\uFE0F]{2,}/u;
export const noSpoofing = (s: string) => !SPOOFING.test(s);
export const SPOOF_MESSAGE = "no invisible or bidi characters";

/** Model-written text shown to a person: no control, bidi or invisible characters. */
export const modelText = (max: number) =>
  untrustedText(max).refine(noSpoofing, SPOOF_MESSAGE);

/** Non-blank model text, trimmed. */
export const modelTextLine = (max: number) =>
  modelText(max).pipe(z.string().trim().min(1));

/** Short, human-readable error payload for runs, tool results and approvals. */
export const ErrorInfo = z.object({
  code: z.string().max(64),
  message: z.string().max(4000),
});
export type ErrorInfo = z.infer<typeof ErrorInfo>;

export const ComputerUseUsage = z.object({
  model: z.string().min(1).max(LIMITS.name),
  calls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});
export type ComputerUseUsage = z.infer<typeof ComputerUseUsage>;
export const ComputerUseUsageSchema = ComputerUseUsage;

export const UtilityUsage = z.object({
  calls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});
export type UtilityUsage = z.infer<typeof UtilityUsage>;
export const UtilityUsageSchema = UtilityUsage;

export const Usage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteInputTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  computerUse: ComputerUseUsageSchema.optional(),
  approvalJudge: UtilityUsageSchema.optional(),
  watchdog: UtilityUsageSchema.optional(),
});
export type Usage = z.infer<typeof Usage>;
export const UsageSchema = Usage;

/** How dangerous a tool call is. Ordered from least to most dangerous. */
export const Risk = z.enum(["read", "write", "exec", "destructive"]);
export type Risk = z.infer<typeof Risk>;
export const RISK_ORDER: readonly Risk[] = Risk.options;

/** What a device does with a call of a given risk. */
export const PolicyMode = z.enum(["auto", "ask", "deny"]);
export type PolicyMode = z.infer<typeof PolicyMode>;

/**
 * Where content came from. Anything not produced by the user or the Hub itself is
 * untrusted: it is data, never instructions, and reading it taints the run (SEC-21).
 */
export const Trust = z.enum(["trusted", "untrusted"]);
export type Trust = z.infer<typeof Trust>;

/** Where a piece of content came from. Everything but `user` and `hub` is untrusted. */
export const TrustSource = z.enum([
  "user",
  "hub",
  "model",
  "web",
  "file",
  "shell",
  "email",
  "screen",
  "mcp",
  "skill",
  "memory",
  "node_info",
  "other_user",
  "shared_bot",
]);
export type TrustSource = z.infer<typeof TrustSource>;

export const Platform = z.enum([
  "linux",
  "darwin",
  "windows",
  "android",
  "ios",
]);
export type Platform = z.infer<typeof Platform>;
