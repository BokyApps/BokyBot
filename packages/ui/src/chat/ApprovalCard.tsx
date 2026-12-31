/**
 * U-14: the approval card — Approve, Deny, and "Always for this device" (TASKS.md U-14);
 * RD-06 adds "I'll type it myself" on a payment card.
 *
 * Presentational, like the rest of the views: it takes the approval and a responder, so it
 * renders and tests without a Hub; the wiring that calls `approvalRespond` lives in
 * `ChatTab` (App.tsx).
 *
 * The Hub decides who may answer. `approval.requested` is emitted to the decider only
 * (H-13, OQ-01: for a call on a shared device that is the device's owner), so an approval
 * that reached this client is this user's to decide and every button here is safe to
 * show. The card's own job is to render one approval honestly:
 *
 * - everything the Hub wrote about the call — the summary, the tool name, the arguments,
 *   what tainted the run — is untrusted text (INV-21) and stays a text child. Nothing in
 *   this file interprets it as HTML;
 * - the decision goes back with the approval's own `argsHash` (H-13): the user approves
 *   exactly the arguments they were shown, and nothing they or a rendered string can do
 *   attaches a different hash to the call.
 */
import { needsUserConfirmation } from "@bokybot/client";
import type {
  Approval,
  ApprovalScope,
  BotRepoPermission,
  ClientToHub,
  ParamsIn,
} from "@bokybot/protocol";
import {
  type ApprovalReviewKind,
  approvalReviewKind,
  ErrorCode,
  SECRET_WRITE_FILE_TOOL,
} from "@bokybot/protocol";
import type { ReactElement } from "react";
import { visible } from "../shared/text.ts";

/** A decision the card offers, with the scope it is sent under (H-13). */
export type ApprovalDecision = "approve" | "deny" | "self_entry";

/** True when this approval is a JIT bot permission grant card (Permanent / This Task / Deny). */
export function isPermissionApproval(approval: Approval): boolean {
  return approval.permissionGrant !== undefined;
}

const REPO_PERMISSION_WORD: Readonly<Record<BotRepoPermission, string>> = {
  read: "read",
  branch_pr: "branch & PR",
  write: "full write",
};

export function repoPermissionWord(permission: BotRepoPermission): string {
  return REPO_PERMISSION_WORD[permission];
}

/**
 * Pure keyboard shortcut mapper for a focused `ApprovalCard`:
 * - For JIT permission cards:
 *   - `t` or `y` -> This Task (`approve` / `task`)
 *   - `p` or `a` -> Permanent (`approve` / `permanent`)
 *   - `d` or `n` -> Deny (`deny` / `once`)
 * - For normal tool approvals:
 *   - `y` -> Allow once (`approve` / `once`)
 *   - `a` -> Always for this device (`approve` / `always_device`) when allowed,
 *            or 10-min screen session (`approve` / `screen_session`) for GUI tools
 *   - `d` or `n` -> Deny (`deny` / `once`)
 */
export function approvalShortcutAction(
  approval: Approval,
  event: {
    key: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
  },
): { decision: ApprovalDecision; scope: ApprovalScope } | undefined {
  if (approval.status !== "pending") return undefined;
  if (event.metaKey || event.ctrlKey || event.altKey) return undefined;
  const k = event.key.toLowerCase();
  if (isPermissionApproval(approval)) {
    if (k === "t" || k === "y") return { decision: "approve", scope: "task" };
    if (k === "p" || k === "a")
      return { decision: "approve", scope: "permanent" };
    if (k === "d" || k === "n") return { decision: "deny", scope: "once" };
    return undefined;
  }
  if (k === "y") {
    return canScreenSession(approval)
      ? { decision: "approve", scope: "screen_session" }
      : { decision: "approve", scope: "once" };
  }
  if (k === "d" || k === "n") return { decision: "deny", scope: "once" };
  if (k === "a") {
    if (canAlways(approval))
      return { decision: "approve", scope: "always_device" };
    if (canScreenSession(approval))
      return { decision: "approve", scope: "screen_session" };
  }
  return undefined;
}

/**
 * The `approval.respond` params the card produces. The `argsHash` is the approval's own,
 * copied through: a decision can only ever apply to the arguments the card showed.
 */
export function approvalRespondParams(
  approval: Approval,
  decision: ApprovalDecision,
  scope: ApprovalScope,
): ParamsIn<typeof ClientToHub, "approval.respond"> {
  return {
    approvalId: approval.id,
    decision,
    argsHash: approval.argsHash,
    scope,
  };
}

/** How much of an argument value shows before "Show all". An argument can hold a whole file. */
const ARG_PREVIEW_CHARS = 160;

/** One argument as display text: a JSON value with hidden characters made visible. */
export interface ArgLine {
  key: string;
  /** The value as it shows up front: all of it, or its first characters. */
  preview: string;
  /** The whole value, when `preview` is only its start: the user can open it. */
  full?: string;
  /** How many characters `preview` leaves out. */
  more: number;
}

/**
 * The arguments as the card shows them, sorted. Nothing is ever dropped: a long value
 * shows its start and says how much more there is, and the rest is one click away, so
 * the user can always read every character of what they approve (H-13: `args` are the
 * values the node receives).
 */
export function argLines(args: Record<string, unknown>): ArgLine[] {
  const lines: ArgLine[] = [];
  for (const key of Object.keys(args).sort()) {
    let shown: string;
    try {
      shown = JSON.stringify(args[key]) ?? String(args[key]);
    } catch {
      // A value no JSON can hold (a BigInt from a hand-rolled fixture) still must render.
      shown = String(args[key]);
    }
    shown = visible(shown);
    lines.push(
      shown.length > ARG_PREVIEW_CHARS
        ? {
            key: visible(key),
            preview: shown.slice(0, ARG_PREVIEW_CHARS),
            full: shown,
            more: shown.length - ARG_PREVIEW_CHARS,
          }
        : { key: visible(key), preview: shown, more: 0 },
    );
  }
  return lines;
}

export type ApprovalRiskKind =
  | "read"
  | "write"
  | "exec"
  | "privileged"
  | "review"
  | "destructive"
  | "permission";

export interface ApprovalRiskBadge {
  kind: ApprovalRiskKind;
  label: string;
  toneClass: string;
  pillClass: string;
}

const VAULT_SSH_TOOL = "vault_ssh";

function isCommandTool(tool: string): boolean {
  const lower = tool.toLowerCase();
  return (
    lower === "shell" ||
    lower === VAULT_SSH_TOOL ||
    lower === "terminal_open" ||
    lower === "terminal_send" ||
    lower === "app_open" ||
    lower.endsWith("_shell") ||
    lower.includes("bash")
  );
}

function commandTextOf(approval: Approval): string | null {
  const lower = approval.tool.toLowerCase();
  if (lower === "terminal_send") {
    if (typeof approval.args.line === "string") return approval.args.line;
    return typeof approval.args.text === "string" ? approval.args.text : null;
  }
  if (lower === "app_open") {
    const argv = approval.args.command;
    return Array.isArray(argv) && argv.every((a) => typeof a === "string")
      ? argv.join(" ")
      : null;
  }
  if (isCommandTool(approval.tool)) {
    return typeof approval.args.command === "string"
      ? approval.args.command
      : null;
  }
  return null;
}

const DESTRUCTIVE_COMMAND_PATTERNS: readonly RegExp[] = [
  // Direct delete / wipe / format / overwrite binaries in command position (excludes flags like `--rm`).
  /(?:^|[;&|({\n\s'"])(?:\/[\w./-]*\/)?(?:rm|rmdir|unlink|shred|srm|wipe|dd|mkfs(?:\.[\w-]+)?|mke2fs|mkswap|wipefs|blkdiscard|fdisk|sfdisk|parted|gdisk|sgdisk|truncate|trash|trash-put|remove-item|del|erase|rd|clear-content|clc|set-content|out-file|clear-item|format|diskpart|xcopy|robocopy|mv|cp|install|tee|shutdown|reboot|poweroff|halt)(?=$|[\s;&|)'"])/i,
  // Destructive git operations (hard reset, clean, force push, branch delete, checkout/restore overwrite, stash drop).
  /\bgit\b[^;&|\n]*\b(?:reset\s+(?:--hard|--merge)|clean\b|rm\b|push\b[^;&|\n]*(?:--force(?:-with-lease)?|-f\b)|branch\s+-D\b|checkout\s+(?:--|-f\b|--force\b)|restore\b(?!.*--staged)|stash\s+(?:drop|clear))\b/i,
  // In-place / deleting flags on standard utilities.
  /\bg?sed\b[^;&|\n]*(?:\s-[a-zA-Z]*i|\s--in-place)/,
  /\brsync\b[^;&|\n]*(?:--delete|--remove-source-files)/,
  /\bfind\b[^;&|\n]*\s-delete\b/,
  /\bgio\s+(?:trash|remove)\b/,
  /\bln\b[^;&|\n]*(?:\s-[a-zA-Z]*f|\s--force)/,
  /\bsystemctl\b[^;&|\n]*\b(?:poweroff|reboot|halt)\b/,
  /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i,
  // Truncating file overwrite redirects (ignores `>>`, fd dups like `2>&1`, arrows, and `/dev/null`).
  /(?<![>&=-])(?:^|[^0-9>&=-])(?:[012]?>(?!>|&|=)|[012]?>\||&>(?!>))\s*(?!\/dev\/(?:null|stdout|stderr|fd\/[12])(?=$|[\s;&|)'"]))(?!nul\b|\$null\b)\S/i,
];

/**
 * Compact inline command snippet for command-executing approval cards (shell, vault_ssh,
 * terminal_send, app_open) when the command is not already shown verbatim in `approval.summary`.
 */
export function approvalCommandPreview(approval: Approval): string | null {
  if (!isCommandTool(approval.tool)) return null;
  const cmd = commandTextOf(approval);
  if (!cmd) return null;
  const clean = visible(cmd).replace(/\s+/g, " ").trim();
  if (!clean) return null;
  if (approval.summary.includes(clean)) return null;
  return clean.length > 180 ? `${clean.slice(0, 179)}…` : clean;
}

/**
 * True when a command string visibly performs a genuinely destructive / irreversible
 * operation (deletes, wipes, overwrites, hard resets, etc.) rather than merely being
 * privileged (`su`/`sudo`) or opaque/unverifiable (`eval`, `watch`, nested scripts).
 */
export function isGenuinelyDestructiveCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed === "") return false;
  return DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Semantic display classification for an approval card and Needs You badge:
 * reserves `"destructive"` ("Permanent action") for genuinely destructive operations,
 * using `"privileged"` for elevated/admin commands and `"review"` for opaque/unverifiable ones.
 */
export function approvalRiskKind(approval: Approval): ApprovalRiskKind {
  if (isPermissionApproval(approval)) return "permission";
  const cmd = commandTextOf(approval);
  const commandTool = isCommandTool(approval.tool);
  const destructive =
    approval.risk === "destructive" &&
    (!commandTool || (cmd !== null && isGenuinelyDestructiveCommand(cmd)));
  if (destructive) return "destructive";
  if (approval.privileged === true) return "privileged";
  if (
    approval.risk === "destructive" ||
    bossWarning(approval)?.kind === "needs-check"
  ) {
    return "review";
  }
  return approval.risk;
}

/** Plain-English risk badge label and styling shared by chat cards and Needs You inbox. */
export function approvalRiskBadge(approval: Approval): ApprovalRiskBadge {
  const kind = approvalRiskKind(approval);
  switch (kind) {
    case "read":
      return {
        kind,
        label: "Read",
        toneClass: "text-muted",
        pillClass: "border-border bg-surface-2 text-muted",
      };
    case "write":
      return {
        kind,
        label: "Change",
        toneClass: "text-fg",
        pillClass: "border-border bg-surface-2 text-fg",
      };
    case "exec":
      return {
        kind,
        label: "Run",
        toneClass: "text-fg",
        pillClass: "border-border bg-surface-2 text-fg",
      };
    case "privileged":
      return {
        kind,
        label:
          approval.tool === "device_diagnostics"
            ? "Admin access"
            : "Admin command",
        toneClass: "text-warning",
        pillClass: "border-warning/40 bg-warning/12 text-warning",
      };
    case "review":
      return {
        kind,
        label: "Needs your review",
        toneClass: "text-warning",
        pillClass: "border-warning/40 bg-warning/12 text-warning",
      };
    case "destructive":
      return {
        kind,
        label: "Permanent action",
        toneClass: "text-danger",
        pillClass: "border-danger/40 bg-danger/10 text-danger",
      };
    case "permission":
      return {
        kind,
        label: "Permission",
        toneClass: "text-accent",
        pillClass: "border-accent/40 bg-accent/12 text-accent",
      };
  }
}

/**
 * Plain-English heading for an approval card so non-technical users understand what the
 * assistant is asking to do before expanding technical details.
 */
export function approvalHeadline(approval: Approval): string {
  const g = approval.permissionGrant;
  if (g) {
    if (g.kind === "device") {
      return `Allow ${visible(g.botName)} to use ${visible(g.deviceName)}?`;
    }
    if (g.kind === "tool") {
      return `Allow ${visible(g.botName)} to use ${visible(g.tool)}?`;
    }
    return `Allow ${visible(g.botName)} ${repoPermissionWord(g.permission)} access to ${visible(g.owner)}/${visible(g.name)}?`;
  }
  const tool = approval.tool.toLowerCase();
  if (tool === VAULT_FILL_CARD_TOOL) return "Fill payment card?";
  if (tool === SECRET_WRITE_FILE_TOOL) return "Save a secret to a file?";
  if (SCREEN_CONTROL_TOOLS.has(approval.tool)) return "Control your screen?";
  if (tool.includes("email_send") || tool.includes("send_email")) {
    return "Send an email?";
  }
  if (tool.includes("files_write") || tool.includes("write_file")) {
    return "Write a file?";
  }
  if (tool.includes("files_edit") || tool.includes("edit_file")) {
    return "Edit a file?";
  }
  const riskKind = approvalRiskKind(approval);
  if (tool === "device_diagnostics" && riskKind === "privileged") {
    return "Allow admin diagnostics?";
  }
  if (isCommandTool(approval.tool)) {
    if (riskKind === "destructive") return "Run a permanent command?";
    if (riskKind === "privileged") return "Allow admin command?";
    if (riskKind === "review") return "Review this command?";
    if (tool === VAULT_SSH_TOOL) return "Run an SSH command?";
    return "Run a command?";
  }
  if (riskKind === "destructive") return "Allow permanent action?";
  if (riskKind === "privileged") return "Allow admin action?";
  if (riskKind === "review") return "Review this action?";
  if (riskKind === "write") return "Allow this change?";
  if (riskKind === "exec") return "Run this action?";
  return "Allow access?";
}

/**
 * RA-25: the screen control tools (N-20 GUI tools + RD-02 `desktop`). Only these can be
 * granted for a 10-minute screen session; the Hub refuses the scope for anything else.
 * Kept here rather than imported from the node's tool specs: the UI never loads the node
 * package.
 */
export const SCREEN_CONTROL_TOOLS: ReadonlySet<string> = new Set([
  "gui_screenshot",
  "gui_mouse",
  "gui_keyboard",
  "gui_windows",
  "gui_batch",
  "desktop",
]);

/**
 * RD-06: the vault's card fill — the one approval whose card offers "I'll type it
 * myself". Kept here for the same reason as the GUI names above: the UI never loads the
 * Hub's or the node's module graph, and the Hub refuses the decision for any other tool.
 */
export const VAULT_FILL_CARD_TOOL = "vault_fill_card";

/**
 * RD-06: whether this card offers "I'll type it myself". The Hub accepts
 * `decision: self_entry` only for a `vault_fill_card` approval, so the card must not
 * offer it anywhere else (a card must never offer a button the Hub turns down).
 */
export function canSelfEnter(approval: Approval): boolean {
  return approval.tool === VAULT_FILL_CARD_TOOL;
}

/** What the "I'll type it myself" button does, said plainly before it is pressed. */
export function selfEntryHint(): string {
  return "Nothing is filled and nothing is paid. The bot opens the checkout page for you and waits while you type your card.";
}

/** Whether this card offers "Allow screen control for 10 minutes" (RA-25). */
export function canScreenSession(approval: Approval): boolean {
  return (
    !isPermissionApproval(approval) &&
    approval.deviceId !== undefined &&
    approval.privileged !== true &&
    SCREEN_CONTROL_TOOLS.has(approval.tool)
  );
}

/**
 * How long a screen session lasts, as the button says (RA-25). Keep in step with the
 * Hub's `SCREEN_SESSION_MS`.
 */
export const SCREEN_SESSION_MINUTES = 10;

/** Plain-English explanation of what the single screen-control approval grants. */
export function screenSessionHint(deviceName?: string): string {
  const where = deviceName ? visible(deviceName) : "this device";
  return `Allows screen control on ${where} for this task (${SCREEN_SESSION_MINUTES} minutes) — covers opening apps, reading the screen, clicking, and typing. Press Stop or Esc+Esc anytime to end.`;
}

/** What a source is called in prose, for "the bot read a web page" (PR-24). */
export const SOURCE_LABEL: Record<string, string> = {
  user: "you",
  hub: "the Hub",
  model: "the model",
  web: "a web page",
  file: "a file",
  shell: "a shell",
  email: "an email",
  screen: "the screen",
  mcp: "an MCP server",
  skill: "a skill",
  memory: "a memory",
  node_info: "a device",
  other_user: "another user",
  shared_bot: "a bot shared by another user",
};

function permissionGrantDescription(
  g: NonNullable<Approval["permissionGrant"]>,
): string {
  if (g.kind === "device") {
    return g.deviceOnline === false
      ? "This device is not currently assigned to this bot (currently offline)."
      : "This device is not currently assigned to this bot.";
  }
  if (g.kind === "tool") {
    return g.toolSummary
      ? visible(g.toolSummary)
      : "This tool is not currently enabled for this bot.";
  }
  if (g.previousPermission) {
    return `Upgrades access from ${repoPermissionWord(g.previousPermission)} to ${repoPermissionWord(g.permission)}.`;
  }
  return "This repository is not currently assigned to this bot.";
}

/** Why the call asks, in one line: the device's policy, or what tainted the run. */
export function approvalReason(approval: Approval): string {
  if (approval.reason === "tainted") {
    const sources = approval.taintSources ?? [];
    const named = sources.map((s) => SOURCE_LABEL[s] ?? s);
    return named.length > 0
      ? `The bot worked from untrusted content: ${named.join(", ")}.`
      : "The bot worked from untrusted content.";
  }
  const g = approval.permissionGrant;
  if (g) return permissionGrantDescription(g);
  const riskKind = approvalRiskKind(approval);
  if (approval.tool.toLowerCase() === VAULT_SSH_TOOL) {
    if (riskKind === "privileged") {
      return "SSH commands that ask for elevated access always ask first.";
    }
    if (riskKind === "destructive") {
      return "Permanent SSH commands always ask first.";
    }
    if (riskKind === "review") {
      return "This SSH command needs your review before running.";
    }
    return "Remote SSH commands ask before running.";
  }
  if (riskKind === "privileged") {
    return approval.deviceId !== undefined
      ? "This device asks before every elevated command."
      : "Commands that ask for elevated access always ask first.";
  }
  if (riskKind === "review") {
    return approval.deviceId !== undefined
      ? "This device asks you to review commands it cannot verify."
      : "Commands that cannot be fully verified ask for your review.";
  }
  return `This device asks before every ${approval.risk} call.`;
}

/**
 * Whether "Always for this device" can do what it says (H-13's `approval.respond`): the
 * Hub refuses it for a destructive call and for a Hub tool (no device), and for a call
 * that asks only because the run is tainted the risk is already `auto`, so it would
 * change nothing while the card claimed it had. Offered only where it widens exactly
 * what it names.
 *
 * SB-05: a command that asks for root is approved one at a time. An "always" would make
 * every later privileged command on that device run unasked, and the node user's
 * `sudoers`, not a policy, is the real boundary (T4.25).
 *
 * H-62: the secret write asks a person itself, and the Hub refuses an "always" for it
 * (`ALWAYS_ASKS_ITSELF`): it would set every write on that device to auto, far past the
 * one secret. The card must not offer a button the Hub turns down. The vault's card
 * fill is the same kind (`ALWAYS_ASKS_ITSELF`, SV-07: every payment asks), so its card
 * offers "I'll type it myself" (RD-06) instead of an "always".
 */
export function canAlways(approval: Approval): boolean {
  return (
    !isPermissionApproval(approval) &&
    approval.reason === "policy" &&
    approval.risk !== "destructive" &&
    approval.privileged !== true &&
    approval.deviceId !== undefined &&
    approval.tool !== SECRET_WRITE_FILE_TOOL &&
    approval.tool !== VAULT_FILL_CARD_TOOL &&
    // RA-25: GUI control always asks, so an "always" would be refused ("this tool must
    // ask every time"). The card offers the 10-minute screen session instead.
    !SCREEN_CONTROL_TOOLS.has(approval.tool)
  );
}

/** What the "Always for this device" button does, said plainly before it is pressed. */
export function alwaysHint(approval: Approval, deviceName?: string): string {
  const where = deviceName !== undefined ? visible(deviceName) : "this device";
  // It sets that risk to auto and leaves `autoWhenTainted` alone (H-13), so a run that
  // read untrusted content still asks.
  return `From now on, ${approval.risk} calls on ${where} run without asking, unless the bot has read untrusted content. This changes the device's policy, so you may be asked to confirm it's you.`;
}

/** Shown when the Hub wants a recent sign-in and this session has no way to give one. */
export const REAUTH_UNAVAILABLE =
  "Sign in again to change this device's policy. Nothing was sent.";

/**
 * What to tell the user after a failed decision. Fixed sentences on purpose: an RPC
 * error's message can embed the call's arguments (a credential), and this card has
 * already shown the user what it needed to say (AGENTS.md §4).
 */
export function decisionErrorText(error: unknown): string | undefined {
  // `?.` so a null/undefined rejection reads as no code; the caller still gets its fixed
  // sentence.
  const code = (error as { code?: unknown } | null | undefined)?.code;
  switch (code) {
    case ErrorCode.ReauthRequired:
      // The caller (ChatTab) recognizes this one and confirms identity first.
      return undefined;
    case ErrorCode.Conflict:
      return "This approval was already decided. Nothing was sent.";
    case ErrorCode.NotFound:
      return "This approval no longer exists. Nothing was sent.";
    case ErrorCode.Forbidden:
    case ErrorCode.Unauthenticated:
      return "You cannot decide this approval. Nothing was sent.";
    default:
      return "Your decision wasn't sent. Try again.";
  }
}

/** The one-line outcome of a decided approval. */
export function approvalOutcome(approval: Approval): string {
  switch (approval.status) {
    case "approved":
      if (approval.scope === "permanent") {
        return "Approved — granted permanently to this bot.";
      }
      if (approval.scope === "task") {
        return approval.permissionGrant?.taskId
          ? "Approved — granted for this task."
          : "Approved — granted for this reply.";
      }
      if (approval.scope === "always_device") {
        return "Approved — and always for this device.";
      }
      if (approval.scope === "screen_session") {
        return "Approved — screen control for 10 minutes.";
      }
      return "Approved.";
    case "denied":
      return "Denied.";
    case "self_entry":
      // RD-06: the person chose to type the card themselves; nothing was filled.
      return "Not filled — you'll type the card yourself.";
    case "expired":
      return "This approval expired. Nothing ran.";
    case "cancelled":
      return "The run ended, so this approval was cancelled.";
    default:
      return "Awaiting a decision.";
  }
}

export const APPROVAL_REVIEW_HEADINGS = {
  deny: "Why the Approval brain thinks you should deny this",
  unavailable: "The Approval brain couldn't check this one",
  "needs-check": "The Approval brain leaves this one to you",
  unclear: "The Approval brain's answer was unclear",
} satisfies Record<ApprovalReviewKind, string>;
export const BOSS_REASON_HEADING = APPROVAL_REVIEW_HEADINGS.deny;

export function bossWarning(
  approval: Approval,
): { kind: ApprovalReviewKind; text: string } | undefined {
  const reason = approval.bossReason?.trim();
  return reason
    ? { kind: approvalReviewKind(reason), text: visible(reason) }
    : undefined;
}

export interface ApprovalCardProps {
  approval: Approval;
  /**
   * The name of the device the call would run on, when the approval names one. Shown
   * because "Always for this device" changes that device's policy (H-13): the user must
   * be able to see which.
   */
  deviceName?: string | undefined;
  /** A decision of this card is in flight: every button waits. */
  busy?: boolean;
  /** Why the last decision of this card failed, already safe to show. */
  error?: string | undefined;
  /**
   * Sends the decision with its scope: `deny` is always `once` (a denial widens
   * nothing), `approve` is `once` from the Approve button, `always_device` from the
   * Always button, which is the one that changes the device's policy (H-13), and
   * `screen_session` from the GUI card's 10-minute button (RA-25). RD-06 adds
   * `self_entry` from a payment card's "I'll type it myself": always `once`, because
   * it approves nothing.
   */
  onRespond?:
    | ((
        approval: Approval,
        decision: ApprovalDecision,
        scope: ApprovalScope,
      ) => void)
    | undefined;
}

export function ApprovalCard({
  approval,
  deviceName,
  busy = false,
  error,
  onRespond,
}: ApprovalCardProps): ReactElement {
  if (approval.status !== "pending") {
    return (
      <p className="rounded-card border border-border bg-surface px-3 py-2 text-sm text-muted">
        {approvalOutcome(approval)}
      </p>
    );
  }

  const act = (decision: ApprovalDecision, scope: ApprovalScope) => {
    if (busy || !onRespond) return;
    onRespond(approval, decision, scope);
  };

  const args = argLines(approval.args);
  const headline = approvalHeadline(approval);
  const badge = approvalRiskBadge(approval);
  const commandPreview = approvalCommandPreview(approval);
  const review = bossWarning(approval);
  const deny = review?.kind === "deny";
  const permGrant = approval.permissionGrant;
  const isPerm = permGrant !== undefined;
  const showTaintWarning =
    approval.reason === "tainted" &&
    (isPerm || approval.tool === "routines" || approval.tool === "remind_user");
  const permScopeHelper = permGrant
    ? permGrant.taskId
      ? "This Task lasts until this task finishes. Permanent saves it to bot settings."
      : "This Task lasts for this reply only. Permanent saves it to bot settings."
    : undefined;

  return (
    <section
      aria-label="Approval needed"
      aria-busy={busy ? true : undefined}
      tabIndex={onRespond ? 0 : undefined}
      onKeyDown={
        onRespond
          ? (event) => {
              const shortcut = approvalShortcutAction(approval, event);
              if (!shortcut) return;
              event.preventDefault();
              act(shortcut.decision, shortcut.scope);
            }
          : undefined
      }
      className="min-w-0 wrap-anywhere rounded-card border border-accent bg-surface px-3 py-2 focus:outline-none focus:ring-2 focus:ring-accent/40"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{headline}</h2>
        <span className={`text-xs font-medium ${badge.toneClass}`}>
          {badge.label}
        </span>
      </header>

      <p
        className="mt-1 whitespace-pre-wrap wrap-anywhere text-sm text-fg"
        dir="auto"
      >
        {visible(approval.summary)}
      </p>
      {commandPreview ? (
        <pre className="mt-1.5 overflow-x-auto rounded-card border border-border bg-bg px-2 py-1 font-mono text-xs text-fg">
          <code>{commandPreview}</code>
        </pre>
      ) : null}
      {!showTaintWarning || isPerm ? (
        <p className="mt-0.5 text-xs text-muted">
          {permGrant
            ? permissionGrantDescription(permGrant)
            : approvalReason(approval)}
          {!isPerm && deviceName !== undefined
            ? ` · on ${visible(deviceName)}`
            : ""}
        </p>
      ) : null}

      {permGrant?.justification ? (
        <p
          className="mt-1.5 whitespace-pre-wrap wrap-anywhere text-xs text-fg"
          dir="auto"
        >
          <span className="font-medium text-muted">Reason: </span>
          {visible(permGrant.justification)}
        </p>
      ) : null}

      {showTaintWarning ? (
        <div
          role="note"
          aria-label="Untrusted content warning"
          className="mt-2 rounded-card border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-fg"
        >
          <p className="font-semibold text-warning">
            ⚠ Untrusted content in this run
          </p>
          <p className="mt-0.5">{approvalReason(approval)}</p>
        </div>
      ) : null}

      <details className="mt-2 rounded-card border border-border bg-bg px-2 py-1 text-xs">
        <summary className="cursor-pointer py-0.5 text-muted">
          Technical details ({visible(approval.tool)})
        </summary>
        {args.length > 0 ? (
          <dl className="mt-1.5 flex flex-col gap-1 border-t border-border pt-1.5">
            {args.map((line) => (
              <div key={line.key} className="flex gap-2">
                <dt className="shrink-0 text-muted">{line.key}:</dt>
                <dd className="min-w-0 break-words text-fg" dir="auto">
                  {line.preview}
                  {line.full !== undefined ? (
                    <>
                      {`… (${line.more} more characters)`}
                      <details className="mt-1">
                        <summary className="cursor-pointer text-muted">
                          Show all
                        </summary>
                        <div className="mt-1 max-h-64 overflow-auto break-all">
                          {line.full}
                        </div>
                      </details>
                    </>
                  ) : null}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
      </details>

      {needsUserConfirmation(approval, "approve") ? (
        // SEC-30 (T3.09): the card says it will ask, so the person knows the approval is
        // not one click. The question itself is asked by the app that shows this card.
        <p className="mt-2 text-xs text-muted">
          Approving this asks you to confirm it&apos;s you first.
        </p>
      ) : null}

      {review ? (
        <div
          role="note"
          aria-label={APPROVAL_REVIEW_HEADINGS[review.kind]}
          className={`mt-2 rounded-card border-2 px-3 py-2 ${deny ? "border-danger bg-danger/10" : "border-accent bg-accent/10"}`}
        >
          <p
            className={`text-sm font-semibold ${deny ? "text-danger" : "text-fg"}`}
          >
            {deny ? "⚠" : "ℹ"} {APPROVAL_REVIEW_HEADINGS[review.kind]}
          </p>
          <p
            className="mt-1 whitespace-pre-wrap wrap-anywhere text-sm text-fg"
            dir="auto"
          >
            {review.text}
          </p>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}

      {onRespond ? (
        isPerm ? (
          <>
            <div className="mt-2 grid grid-cols-2 gap-2 [&>button:nth-child(3)]:col-span-2 md:flex md:flex-wrap">
              <button
                type="button"
                disabled={busy}
                onClick={() => act("approve", "permanent")}
                className="min-h-11 rounded-card border border-border bg-bg px-3 text-sm font-medium text-fg disabled:opacity-50"
              >
                Permanent
                <span aria-hidden="true" className="kbd-hint">
                  {" "}
                  (P)
                </span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => act("approve", "task")}
                className="min-h-11 rounded-card bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50"
              >
                This Task
                <span aria-hidden="true" className="kbd-hint">
                  {" "}
                  (T)
                </span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => act("deny", "once")}
                className="min-h-11 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
              >
                Deny
                <span aria-hidden="true" className="kbd-hint">
                  {" "}
                  (D)
                </span>
              </button>
            </div>
            {permScopeHelper ? (
              <p className="mt-1.5 text-xs text-muted">{permScopeHelper}</p>
            ) : null}
            {busy ? (
              <p role="status" className="mt-2 text-xs text-muted">
                Sending your decision…
              </p>
            ) : (
              <p className="kbd-hint mt-2 hidden text-[11px] text-muted md:block">
                Shortcuts: <kbd className="font-mono">T</kbd> this task ·{" "}
                <kbd className="font-mono">P</kbd> permanent ·{" "}
                <kbd className="font-mono">D</kbd> deny
              </p>
            )}
          </>
        ) : (
          <>
            <div className="mt-2 grid grid-cols-2 gap-2 [&>button:nth-child(3)]:col-span-2 md:flex md:flex-wrap">
              <button
                type="button"
                disabled={busy}
                onClick={() => act("deny", "once")}
                className="min-h-11 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
              >
                Deny
              </button>
              {canScreenSession(approval) ? (
                // RA-25: primary action on screen-control cards grants one unified
                // 10-minute computer-use session so the user is asked at most once.
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => act("approve", "screen_session")}
                    title={screenSessionHint(deviceName)}
                    className="min-h-11 rounded-card bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50"
                  >
                    Allow screen control ({SCREEN_SESSION_MINUTES}m)
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => act("approve", "once")}
                    className="min-h-11 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
                  >
                    Once only
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => act("approve", "once")}
                  className="min-h-11 rounded-card bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50"
                >
                  Approve
                </button>
              )}
            </div>
            {canScreenSession(approval) ? (
              <p className="mt-1.5 text-xs text-muted">
                {screenSessionHint(deviceName)}
              </p>
            ) : null}
            {canAlways(approval) ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => act("approve", "always_device")}
                title={alwaysHint(approval, deviceName)}
                className="mt-2 min-h-11 w-full rounded-card border border-border px-3 text-left text-sm text-muted disabled:opacity-50"
              >
                Always for this device
                <span className="mt-0.5 block text-xs">
                  {alwaysHint(approval, deviceName)}
                </span>
              </button>
            ) : null}
            {canSelfEnter(approval) ? (
              // RD-06: the third choice on a payment card. It fills nothing, approves
              // nothing and widens nothing, so it says exactly that before it is pressed.
              <button
                type="button"
                disabled={busy}
                onClick={() => act("self_entry", "once")}
                title={selfEntryHint()}
                className="mt-2 min-h-11 w-full rounded-card border border-border px-3 text-left text-sm text-muted disabled:opacity-50"
              >
                I&apos;ll type it myself
                <span className="mt-0.5 block text-xs">{selfEntryHint()}</span>
              </button>
            ) : null}
            {busy ? (
              <p role="status" className="mt-2 text-xs text-muted">
                Sending your decision…
              </p>
            ) : (
              <p className="kbd-hint mt-2 hidden text-[11px] text-muted md:block">
                Shortcuts: <kbd className="font-mono">Y</kbd> approve
                {canAlways(approval) || canScreenSession(approval) ? (
                  <>
                    {" · "}
                    <kbd className="font-mono">A</kbd> always
                  </>
                ) : null}
                {" · "}
                <kbd className="font-mono">D</kbd> deny
              </p>
            )}
          </>
        )
      ) : null}
    </section>
  );
}
