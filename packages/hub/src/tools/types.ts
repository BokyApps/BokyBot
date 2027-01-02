/** Hub-side tool interfaces (`targetable: false`), gated and tainted like node tools (INV-10). */
import type {
  Attachment,
  Bot,
  ConversationId,
  DeviceId,
  ErrorInfo,
  RunId,
  SafetyPreset,
  ToolCallId,
  ToolDef,
  TrustSource,
  UserId,
} from "@bokybot/protocol";

export interface HubToolContext {
  userId: UserId;
  bot: Bot;
  /** INV-16: effective device set (never wider than the bot's own). */
  allowedDevices?: Bot["allowedDevices"];
  runId?: RunId;
  callId?: ToolCallId;
  conversationId?: ConversationId;
  originDeviceId?: DeviceId;
  unattended?: boolean;
  fromRoutine?: boolean;
  emailRun?: boolean;
  externalApp?: boolean;
  roomRun?: boolean;
  tainted: boolean;
  /** OB-68: absent reads as `tainted` (fail closed). */
  outsideTaint?: boolean;
  taintSources?: readonly string[];
  /** True when the user explicitly clicked Approve on this specific tool call. */
  approvedByUser?: boolean;
  signal: AbortSignal;
  ceiling?: SafetyPreset;
  /** OB-92: emitting model fixed at dispatch time. */
  model?: string;
  progress?: (text: string) => void;
}

export interface HubToolResult {
  attachments?: Attachment[];
  status: "ok" | "error";
  output: string;
  truncated: boolean;
  error?: ErrorInfo;
  taintSources?: readonly TrustSource[];
}

export interface HubToolApprovalRequirement {
  alwaysAsk?: true;
  summary?: string;
  deny?: string;
  code?: string;
}

export interface HubTool {
  def: ToolDef;
  source: TrustSource;
  /** Defaults to true; set false only for run-internal echoes like `think`/`todo`. */
  taints?: boolean;
  summarize?(args: Record<string, unknown>, userId: UserId): string;
  /**
   * Optional per-call policy check that forces a human Approval Card (`alwaysAsk: true`)
   * even when the tool would otherwise bypass approval (e.g. `ownProjects` or Auto/YOLO mode).
   */
  approvalFor?(
    args: Record<string, unknown>,
    ctx: {
      userId: UserId;
      bot: Bot;
      unattended?: boolean;
      fromRoutine?: boolean;
      emailRun?: boolean;
      externalApp?: boolean;
      roomRun?: boolean;
      tainted?: boolean;
      outsideTaint?: boolean;
      taintSources?: readonly string[];
    },
  ):
    | Promise<HubToolApprovalRequirement | null>
    | HubToolApprovalRequirement
    | null;
  offeredTo?: (userId: UserId, bot?: Bot) => boolean;
  ownWiki?: true;
  ownProjects?: true;
  config?: {
    read?: true;
    change?: (
      args: Record<string, unknown>,
      ctx: { userId: UserId; bot: Bot },
    ) => boolean;
  };
  riskFor?(
    args: Record<string, unknown>,
    ctx: { userId: UserId; bot: Bot },
  ): "read" | "write";
  /**
   * Optional device handle targeted for approval policy / JIT permission when a Hub tool
   * writes to a paired device (e.g. `sandbox_copy` copying out to a real device).
   */
  approvalDevice?(
    args: Record<string, unknown>,
    ctx: { userId: UserId; bot: Bot },
  ): string | undefined;
  askOnWrite?: true;
  run(
    args: Record<string, unknown>,
    ctx: HubToolContext,
  ): Promise<HubToolResult>;
}

/** True when a run has outside taint beyond Hub-internal-only sources (fail-closed if `outsideTaint` omitted). */
export function hasOutsideTaint(ctx: {
  tainted?: boolean;
  outsideTaint?: boolean;
  taintSources?: readonly string[];
}): boolean {
  const outside = ctx.outsideTaint ?? ctx.tainted === true;
  if (!outside) return false;
  const sources = ctx.taintSources ?? [];
  return sources.length === 0 || sources.some((s) => s !== "hub");
}

export function stripControls(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x09 || c === 0x0a) out += ch;
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) continue;
    else if (c === 0x2028 || c === 0x2029) out += "\n";
    else out += ch;
  }
  return out;
}

/** Strips controls (except tab/newline) and invisible/bidi/tag/variation characters. */
export function stripInvisible(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    const hidden =
      (c < 0x20 && c !== 0x0a && c !== 0x09) ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x00ad ||
      c === 0x061c ||
      (c >= 0x200b && c <= 0x200f) ||
      (c >= 0x2028 && c <= 0x202e) ||
      (c >= 0x2060 && c <= 0x2069) ||
      (c >= 0xfe00 && c <= 0xfe0f) ||
      c === 0xfeff ||
      (c >= 0xe0000 && c <= 0xe007f) ||
      (c >= 0xe0100 && c <= 0xe01ef);
    if (!hidden) out += ch;
  }
  return out;
}

const CLIP_NOTE = "\n\n[cut: the rest is longer than this tool returns]";

export function clipOutput(
  text: string,
  max: number,
): { output: string; truncated: boolean } {
  if (text.length <= max) return { output: text, truncated: false };
  return {
    output: text.slice(0, max - CLIP_NOTE.length) + CLIP_NOTE,
    truncated: true,
  };
}

export function toolError(code: string, message: string): HubToolResult {
  return {
    status: "error",
    output: message,
    truncated: false,
    error: { code, message },
  };
}

/** Taint a shared bot's one memory is for: other users and runs on the shared bot (S3). */
const SHARED_MEMORY_TAINT: ReadonlySet<string> = new Set([
  "other_user",
  "shared_bot",
]);

/**
 * INV-14: persistent memory writes block on taint. A sharedMemory bot exempts only the
 * taint that comes from the people it is shared with (`other_user`, `shared_bot`).
 */
export function memoryWriteBlocked(ctx: HubToolContext): boolean {
  if (!ctx.tainted) return false;
  if (ctx.bot.sharedMemory !== true) return true;
  const sources = ctx.taintSources ?? [];
  return (
    sources.length === 0 || sources.some((s) => !SHARED_MEMORY_TAINT.has(s))
  );
}
