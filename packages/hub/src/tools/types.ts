/**
 * Tools that run on the Hub itself (`targetable: false`): `web_fetch`, `web_search`, and
 * later memory and skills. The agent loop gates them like any other tool (H-05's
 * `authorize`), records them in the trace, and treats their output as untrusted (INV-10).
 */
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
  /** The run's user: the only identity a Hub tool acts for (INV-03). */
  userId: UserId;
  /** The run's bot, for tools scoped to what it enables (its skills). */
  bot: Bot;
  /**
   * The run's effective devices (INV-16): a delegation's or handoff's set, never wider than
   * the bot's own. A tool that reaches a device uses this, not `bot.allowedDevices`.
   */
  allowedDevices?: Bot["allowedDevices"];
  /** The run making the call. */
  runId?: RunId;
  /** This call's id, as the trace records it (H-61's card sits beside it). */
  callId?: ToolCallId;
  /** The conversation the run is in, for state that outlives one message (DA-06's `todo`). */
  conversationId?: ConversationId;
  /** The device where this run originated, for default device routing in spawned/handed-off tasks. */
  originDeviceId?: DeviceId;
  /** A run nobody is watching (a routine's, H-30): it can't change what runs unattended. */
  unattended?: boolean;
  /**
   * BE-01: the run was started by mail to one of this bot's addresses. It is unattended
   * (no one is at a screen), so a tool must not treat the mail as a live conversation.
   */
  emailRun?: boolean;
  /** External Bot Bridge: the run answers (or descends from) an external app message. */
  externalApp?: boolean;
  /** The run has read untrusted content before this call (INV-10). */
  tainted: boolean;
  /**
   * OB-68/OB-64: whether anything from outside the owner's own configuration tainted the
   * run. A run whose only taint is a config read (`node_info`) is still `tainted` — every
   * later write and command is judged — but it is not "outside content" for a tool that
   * asks the question, like OB-64's wiki staging. Absent is read as `tainted`, so a caller
   * that forgets it fails closed.
   */
  outsideTaint?: boolean;
  /** What tainted it (`web`, `files`, `other_user`, …); empty when it isn't. */
  taintSources?: readonly string[];
  /** Aborts when the run is cancelled. */
  signal: AbortSignal;
  /**
   * OB-92: the tool-safety preset of the run that delegated to this one (DA-08), for a Hub
   * tool that sends a call to a device itself and must hold it to the same policy.
   */
  ceiling?: SafetyPreset;
  /**
   * OB-92: the model that emitted this call (Sol's final review of #556), fixed when the
   * call is dispatched: not whichever model the run's shared fallback reports later.
   */
  model?: string;
  /** Fixed, bounded status messages for long-running Hub tools (DF-26). */
  progress?: (text: string) => void;
}

export interface HubToolResult {
  attachments?: Attachment[];
  status: "ok" | "error";
  output: string;
  truncated: boolean;
  error?: ErrorInfo;
  /**
   * Taint the output carries from an earlier run (INV-10): a `taints: false` tool that
   * hands back state a tainted run wrote (DA-06's `todo`) names it here, so the loop taints
   * this run with it and fences the output.
   */
  taintSources?: readonly TrustSource[];
}

export interface HubTool {
  def: ToolDef;
  /** Where the output came from, for taint (INV-10). */
  source: TrustSource;
  /**
   * Whether a call taints the run with `source`. The default is yes, so a tool that
   * forgets this can only be over-cautious. Set it false only for a tool whose output
   * cannot carry content from outside the run — `think` and `todo` (DA-06) echo the
   * model's own words, and a plan must not turn a later write or command into an approval.
   */
  taints?: boolean;
  /**
   * A human-readable summary for the approval card, from the validated arguments and the
   * caller (H-63 review 4): the default names the tool and device, which for `secret_save`
   * would hide what is being saved where. The caller's id scopes any lookup, never a
   * configured owner (H-63 review 2, INV-03). Must never include a secret value.
   */
  summarize?(args: Record<string, unknown>, userId: UserId): string;
  /**
   * Whether a run of `userId`'s is offered this tool at all, even on a bot that enables it.
   * Absent: everyone's. A run that isn't offered it gets "unknown tool" for a call (e.g.
   * project/task tools are restricted to the Hub owner).
   */
  offeredTo?: (userId: UserId, bot?: Bot) => boolean;
  /**
   * OB-97 (Sarel 2026-11-27): the call changes only the run user's own wiki, which their
   * bots keep on their own initiative, so the approval policy is not asked: no card, no
   * judge, tainted or not. It is still audited and traced, its text is still scanned and
   * its credentials held, and the tool itself still refuses anyone else's bot.
   */
  ownWiki?: true;
  /**
   * Agent project/task tracking writes only affect the owner's own project todo list
   * (offered only to the owner's own bots), so bots can create, assign, and comment on
   * tasks autonomously without approval cards, while still audited and credential-quarantined.
   */
  ownProjects?: true;
  /**
   * OB-68 (Sarel 2026-11-13): the tool is part of the owner's own BokyBot configuration.
   * Its taint still fences the output and still stops every other write (INV-10); this only
   * lets a bot-profile change tell the policy where that taint came from.
   */
  config?: {
    /** The output is the owner's own configuration, read through the Hub's own views. */
    read?: true;
    /**
     * This particular call changes one of the run user's own bots' profile, and nothing
     * else. Read by the loop with the run's identity, never from a model's argument.
     */
    change?: (
      args: Record<string, unknown>,
      ctx: { userId: UserId; bot: Bot },
    ) => boolean;
  };
  /**
   * BE-01/BE-02: the risk of this particular call, for a Hub tool whose policy depends on
   * its arguments (a mail to one of the owner's verified addresses is not a write; one to a
   * stranger is). Only Hub tools may use it: a device tool's risk is fixed by its spec, and
   * the loop refuses a value that is not `read` or `write`. Absent, the spec's risk stands.
   */
  riskFor?(
    args: Record<string, unknown>,
    ctx: { userId: UserId; bot: Bot },
  ): "read" | "write";
  /**
   * When true on a Hub tool (`!spec.targetable`), any call whose resolved risk is not
   * `"read"` must ask a person directly via `alwaysAskFor` — never bypassed by raw
   * auto-allow, Auto auto-write/Boss, or `full_access`/YOLO.
   */
  askOnWrite?: true;
  /** Called with arguments the loop already validated against `def.spec.params`. */
  run(
    args: Record<string, unknown>,
    ctx: HubToolContext,
  ): Promise<HubToolResult>;
}

/** C0 and C1 controls, except tab and newline, and the Unicode line separators. */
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

/**
 * Removes controls (but newline and tab), and characters that hide, reorder or smuggle text:
 * soft hyphen, zero-width and word-joiner characters, bidi controls, line and paragraph
 * separators, variation selectors, the BOM and Unicode tag characters (H-45 review M1).
 */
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

/** Cuts `text` to `max` characters, saying so. */
export function clipOutput(
  text: string,
  max: number,
): { output: string; truncated: boolean } {
  if (text.length <= max) return { output: text, truncated: false };
  const note = "\n\n[cut: the rest is longer than this tool returns]";
  return { output: text.slice(0, max - note.length) + note, truncated: true };
}

export function toolError(code: string, message: string): HubToolResult {
  return {
    status: "error",
    output: message,
    truncated: false,
    error: { code, message },
  };
}

/**
 * Whether a run may change memory that outlives it (INV-14): not once it has read untrusted
 * content. One exception, by Sarel's decision (decisions.md 2026-10-10): on a bot with
 * shared memory, everyone who uses it may write its memory, so using someone else's bot
 * (`other_user`) doesn't count. Anything else that tainted the run still does.
 */
export function memoryWriteBlocked(ctx: HubToolContext): boolean {
  if (!ctx.tainted) return false;
  if (ctx.bot.sharedMemory !== true) return true;
  const sources = ctx.taintSources ?? [];
  return sources.length === 0 || sources.some((s) => s !== "other_user");
}
