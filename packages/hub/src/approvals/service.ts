/**
 * Device policies and approvals (H-13): the agent loop's `authorize`, and the client methods
 * that answer an approval or change a policy.
 *
 * - **The policy is the target device's, set by its owner.** A user a device is shared with
 *   runs under the owner's policy and can't change it. The Hub's own tools (no device)
 *   follow the run user's mode.
 * - **An ask pauses the call, not the Hub.** The approval is stored and sent to the user's
 *   clients, the run shows `awaiting_approval`, and the call waits for a decision, the
 *   approval's expiry, or the run ending. Other calls of the run carry on.
 * - **An approval authorizes exactly one call (INV-13)**: its callId is the one the router
 *   sends, it applies only to the arguments shown (`argsHash`), it is settled once (the
 *   store's compare-and-set), and it expires to deny. Only a client session of its decider
 *   can answer it: nodes have no such method, and the model never sees an approval id.
 * - **The device's owner decides (OQ-01).** A call on a device shared with the run's user is
 *   asked of the device owner, whose policy asked: the approval's events go to them, and the
 *   run's user can neither see nor answer it (T5.08). Their run waits all the same.
 * - **"Always for this device"** only loosens a device its decider owns, never for a
 *   destructive call, and never for a card the Hub raised itself
 *   (H-62's secret write: it would widen that device far past the one secret). It needs a
 *   recent sign-in like any other policy change, and sets that risk to `auto` only: what
 *   runs unasked on a tainted run (`autoWhenTainted`) changes by `device.setPolicy` alone.
 *   It is recorded on the device policy where its owner sees it, and audited.
 * - **Approval fatigue:** once a person has denied `MAX_DENIALS_PER_RUN` asks of one run, its
 *   further asks are refused without asking anyone.
 * - **A step-up moves from the bot to the click (OB-52).** `change_power` may reach a method
 *   whose handler asks "confirm it's you"; allowing such a card needs the decider's recent
 *   sign-in, and the approved call dispatches with that session, so the handler's own check
 *   passes only because the person just proved it (T1.02). A denial is never gated.
 * - **Three modes (decisions.md 2026-12-16).** *Paranoid* asks a person directly about every
 *   write, command, destructive, tainted, secret-place, root and always-ask call. *Auto*
 *   (the default) sends what would ask to Boss first (`judge.ts`): Boss approves a reasonable
 *   step toward the user's request — destructive, tainted, secret-place and root calls
 *   included — and asks the person only with a plain-English reason (`bossReason`). When
 *   Boss can't answer, a routine call fails open and a high-impact one asks a person. Mail
 *   runs, external apps, always-ask tools and power-widening settings changes still ask a
 *   person in Auto: the request isn't the owner's, or the owner chose to be asked. *Yolo*
 *   asks nobody about any tool call. In every mode an explicit `deny` the owner set still
 *   denies. Protected RPCs still check the active session at dispatch. Boss sees the
 *   run's recent conversation (RA-23): the user's last few messages and the bot's last
 *   reply, from that user's conversation only, clipped and fenced.
 */
import {
  APPROVAL_NEEDS_CHECK_LEAD,
  type Approval,
  type ApprovalId,
  type ApprovalMode,
  approvalPolicy,
  type BotId,
  type ConversationId,
  DEFAULT_APPROVAL_MODE,
  type Device,
  type DeviceId,
  type DevicePolicy,
  ErrorCode,
  hashArgs,
  LIMITS,
  newId,
  RpcError,
  type Run,
  type RunId,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import { routineDescended } from "../agent/provenance.ts";
import type { ClientIdentity } from "../auth.ts";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { SECRET_WRITE_FILE_TOOL } from "../secrets/use.ts";
import type { Storage } from "../storage/index.ts";
import type { Emit, EventStream } from "../stream/index.ts";
import {
  VAULT_FILL_CARD_TOOL,
  VAULT_FILL_TOTP_TOOL,
  VAULT_PASSKEY_REGISTER_TOOL,
  VAULT_PASSKEY_SIGN_IN_TOOL,
  VAULT_RUN_TOOL,
  VAULT_SIGN_IN_TOOL,
} from "../vault-items/names.ts";
import {
  isOwnerRequest,
  resolveEffectiveApprovalMode,
} from "./effective-mode.ts";
import { isExternalPrivateReadDenied } from "./external-scopes.ts";
import {
  bossUnavailableVerdict,
  type Judge,
  type JudgeInput,
  type JudgeVerdict,
} from "./judge.ts";
import {
  isTaskPrompt,
  isUserAuthoredMessage,
  originRequest,
} from "./judge-origin.ts";
import {
  approvalTier,
  decide,
  keepDenies,
  stricterVerdict,
  type Verdict,
} from "./policy.ts";
import { isPrivilegedCall, privilegedSummary } from "./privileged.ts";
import { effectiveCommandRisk } from "./shell-risk.ts";
import { createTerminalLines } from "./terminal-lines.ts";

/** How long a person has to answer before the call is refused. */
export const APPROVAL_TTL_MS = 5 * 60_000;
/** Approvals one run may have waiting at once: an injected run can't flood its user. */
export const MAX_PENDING_PER_RUN = 8;
/**
 * Denials after which a run asks no more (H-13 review, 2026-10-10): a model steered into
 * asking again and again wears a person down until one "approve" slips through.
 */
export const MAX_DENIALS_PER_RUN = 3;
/**
 * RA-25 (Sarel 2026-11-10, "Allow for a session"): how long one GUI approval covers the
 * same bot, device and conversation. Long enough for a screenshot-click-type sequence,
 * short enough that a forgotten grant ends by itself.
 */
export const SCREEN_SESSION_MS = 10 * 60_000;
/**
 * RA-25: live screen-control grants one user may hold, so a long-lived Hub cannot
 * accumulate them without bound. The oldest goes first.
 */
export const MAX_SCREEN_SESSIONS_PER_USER = 64;
const CONTEXT_MESSAGES = 5;

function isoDate(at: number): string {
  return `${new Date(at).toISOString().slice(0, 10)} (UTC)`;
}

/**
 * H-66: the quarantine's `recordedAt`, as the approvals need it. Only identity and place:
 * the whole `CallToAuthorize` is not read, so a "always for this device" answer can re-run
 * it against the stored approval without a live run.
 */
type RecordedSourceProbe = (
  call: {
    userId: UserId;
    /** Only the name is read: a stored approval keeps the tool as a string. */
    tool: { name: string };
    args: Record<string, unknown>;
    deviceId: DeviceId | undefined;
  },
  device: Device | null,
) => number | null;

/**
 * H-62's device-file write, SV-05's `vault_run` and SV-06's login tools, the ways a vault
 * value leaves the Hub for a node (INV-07 carve-out, decisions.md 2026-10-11). Each asks a
 * person itself, on the device the handle names and of that device's owner (OQ-01) — which a
 * Hub tool's policy check cannot do, because the loop decides a Hub tool on no device at all
 * (SEC-14). Three rules follow, all about a card the Hub raised rather than the policy:
 *
 * - the policy check passes it through instead of asking a second time, so its declared
 *   risk stays the truth in the trace step and the audit row;
 * - "always on this device" on its card is refused: it would set that risk to auto on the
 *   whole device, which is the H-13 review L4 bug arriving through a Hub tool's card;
 * - there is no narrower "always" to offer: approvals can express `once`,
 *   `always_device` and a screen session, not "always for this item on this device", so
 *   every `vault_run` and every sign-in is one card (SV-05, SV-06).
 */
const ALWAYS_ASKS_ITSELF = new Set<string>([
  SECRET_WRITE_FILE_TOOL,
  VAULT_RUN_TOOL,
  VAULT_SIGN_IN_TOOL,
  VAULT_FILL_TOTP_TOOL,
  VAULT_PASSKEY_REGISTER_TOOL,
  VAULT_PASSKEY_SIGN_IN_TOOL,
  VAULT_FILL_CARD_TOOL,
]);

export interface ApprovalsOptions {
  storage: Pick<
    Storage,
    | "approvals"
    | "bots"
    | "conversations"
    | "devices"
    | "users"
    | "runs"
    | "messages"
    | "audit"
    | "botDeviceApprovalModes"
  >;
  stream: Pick<EventStream, "commit" | "publish">;
  /** Boss, the approval model for Auto. Without one, every ask goes to a person. */
  judge?: Judge;
  /**
   * A call on this device that asks a person in Paranoid and Auto (never Boss): an MCP
   * server its owner set to `ask` (SEC-41), or GUI control (N-20). Yolo asks nobody. It
   * never makes a denied call ask.
   */
  alwaysAsk?: (deviceId: DeviceId, tool: string) => boolean;
  /**
   * RA-25: the GUI control tools (N-20). A live screen-control grant covers only these
   * four names; an MCP server's always-ask tool, a privileged command or any other call
   * still asks. Injected like `alwaysAsk` so the service doesn't depend on the node's
   * tool specs.
   */
  screenTool?: (tool: string) => boolean;
  /**
   * H-66: when a secret was last found at a place this call reaches (the quarantine's
   * `recordedAt`), or null. Such a call asks a person in Paranoid, goes to Boss (told of the
   * secret) in Auto, and runs in Yolo; a card says when. An unattended run (a routine,
   * SEC-33) that Boss doesn't approve is refused with that reason. It never makes a denied
   * call ask. The device's owner decides it, like any ask (OQ-01).
   */
  recordedSource?: RecordedSourceProbe;
  /**
   * H-63: a Hub-side tool (one that runs on no device) that asks a person in Paranoid and
   * Auto (never Boss) — the external secret-store write. Yolo asks nobody. It never makes a
   * denied call ask.
   */
  alwaysAskTool?: (tool: string) => boolean;
  /**
   * OB-52: whether the stored call this approval covers needs the decider to prove a recent
   * sign-in ("confirm it's you", T1.02) before it may be allowed. A step-up method reached
   * through `change_power`, or a stored-state step-up such as a sandbox widening. It reads
   * the approval's own tool and args, never `approval.respond`'s params.
   */
  stepUpCall?: (
    userId: UserId,
    call: { tool: string; args: Record<string, unknown> },
  ) => boolean;
  /**
   * OB-52: `assertRecentAuth` for the decider's connection; throws `ReauthRequired` (the
   * UI's "Confirm it's you" modal, OB-U2, retries after it). Required when `stepUpCall` can
   * say yes: the handler fails closed without it.
   */
  stepUp?: (conn: ClientConnection) => void;
  logger: Logger;
  ttlMs?: number;
  now?: () => number;
}

interface Waiter {
  /** The run's user: the approval is stored with their run. */
  userId: UserId;
  runId: RunId;
  settle: (status: Approval["status"]) => void;
}

/**
 * RA-25: one person's consent to drive the screen for a limited time. It is keyed by the
 * run's user, device, bot and conversation, so it can only ever widen those four, and it
 * lives in memory: a Hub restart ends every grant (fail closed).
 */
interface ScreenGrant {
  key: string;
  /** The run's user, never the device owner deciding a shared device's card (OQ-01). */
  userId: UserId;
  deviceId: DeviceId;
  botId: BotId;
  conversationId: ConversationId;
  expiresAt: number;
}

export function createApprovals(options: ApprovalsOptions) {
  const { storage, stream, logger } = options;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? APPROVAL_TTL_MS;
  // More than one call can wait on the same approval: a card run that resumes re-asks for
  // its call and joins the stored approval instead of creating a duplicate (H-77, review #2).
  const waiters = new Map<ApprovalId, Set<Waiter>>();
  const pendingPerRun = new Map<RunId, number>();
  // SB-05 for a terminal's line: `sud` and `o id\r` are two calls and one command (RA-19).
  const terminalLines = createTerminalLines();
  // RA-25: in memory only, so a Hub restart ends every grant (fail closed).
  const screenGrants = new Map<string, ScreenGrant>();
  /**
   * OB-52: one click's proof that a step-up call's decider signed in recently, keyed by the
   * call the approval was raised for. Its value is the decider's session digest: the config
   * tool that dispatches the approved call hands it to the same registered handler, whose
   * own `assertRecentAuth` then sees a recent session, and nothing else satisfies it. It is
   * in memory, consumed once, expires after `STEP_UP_PROOF_MS`, and the digest's session must
   * still be active at dispatch.
   */
  const stepUpProofs = new Map<ToolCallId, { digest: string; at: number }>();
  /** A call runs the moment its approval settles; a stale proof is never handed out. */
  const STEP_UP_PROOF_MS = 60_000;

  function rememberStepUp(callId: ToolCallId, digest: string): void {
    const at = now();
    for (const [id, proof] of stepUpProofs) {
      if (at - proof.at > STEP_UP_PROOF_MS) stepUpProofs.delete(id);
    }
    stepUpProofs.set(callId, { digest, at });
  }

  const screenGrantKey = (
    userId: UserId,
    deviceId: DeviceId,
    botId: BotId,
    conversationId: ConversationId,
  ): string => `${userId}:${deviceId}:${botId}:${conversationId}`;

  /** Drops grants that have run out, so the cap counts live ones only. */
  const pruneScreenGrants = (): void => {
    const at = now();
    for (const [key, grant] of screenGrants) {
      if (grant.expiresAt <= at) screenGrants.delete(key);
    }
  };

  /** The live grant that covers this call, if any. An expired one is dropped on the way. */
  const screenGrantFor = (
    call: CallToAuthorize,
    conversationId: ConversationId,
  ): ScreenGrant | undefined => {
    if (call.deviceId === undefined) return undefined;
    const key = screenGrantKey(
      call.userId,
      call.deviceId,
      call.bot.id,
      conversationId,
    );
    const grant = screenGrants.get(key);
    if (!grant) return undefined;
    if (grant.expiresAt <= now()) {
      screenGrants.delete(key);
      return undefined;
    }
    return grant;
  };

  /**
   * RA-25: records one grant, replacing the same key and dropping this user's oldest past
   * the cap. Returns the grant and any it evicted, so the UI hears about both.
   */
  const putScreenGrant = (
    userId: UserId,
    deviceId: DeviceId,
    botId: BotId,
    conversationId: ConversationId,
  ): { grant: ScreenGrant; evicted: ScreenGrant[] } => {
    pruneScreenGrants();
    const key = screenGrantKey(userId, deviceId, botId, conversationId);
    screenGrants.delete(key);
    const grant: ScreenGrant = {
      key,
      userId,
      deviceId,
      botId,
      conversationId,
      expiresAt: now() + SCREEN_SESSION_MS,
    };
    screenGrants.set(key, grant);
    const own = [...screenGrants.values()].filter((g) => g.userId === userId);
    const evicted: ScreenGrant[] = [];
    for (const g of own.slice(
      0,
      Math.max(0, own.length - MAX_SCREEN_SESSIONS_PER_USER),
    )) {
      screenGrants.delete(g.key);
      evicted.push(g);
    }
    return { grant, evicted };
  };

  /** Whether the user may still hear about this grant (the chat and device are theirs). */
  const screenGrantVisible = (grant: ScreenGrant): boolean =>
    storage.conversations.get(grant.userId, grant.conversationId) !== null &&
    storage.devices.getAccessible(grant.userId, grant.deviceId) !== null;

  /**
   * RA-25: the grant's state to its own user. Skipped when the chat or device is gone: an
   * event for a deleted conversation is refused by the stream, and the grant is already
   * dead to the UI (it filters by `expiresAt` anyway).
   */
  const emitScreenGrant = (
    emit: Emit,
    grant: ScreenGrant,
    expiresAt: number | null,
  ): void => {
    if (!screenGrantVisible(grant)) return;
    emit(grant.userId, {
      type: "screen_session.changed",
      data: {
        deviceId: grant.deviceId,
        botId: grant.botId,
        conversationId: grant.conversationId,
        expiresAt,
      },
    });
  };

  const addWaiter = (id: ApprovalId, w: Waiter) => {
    const set = waiters.get(id) ?? new Set<Waiter>();
    set.add(w);
    waiters.set(id, set);
  };
  const dropWaiter = (id: ApprovalId, w: Waiter) => {
    const set = waiters.get(id);
    if (!set) return;
    set.delete(w);
    if (set.size === 0) waiters.delete(id);
  };

  /** Who an approval's events go to: whoever decides it (OQ-01). */
  const deciderOf = (a: Approval): UserId => a.deciderId ?? a.userId;

  /** One audit row for a change to what runs unasked or who can reach a device (INV-20). */
  const auditChange = (
    userId: UserId,
    kind:
      | "policy.changed"
      | "device.shared"
      | "device.renamed"
      | "mode.changed",
    fields: {
      deviceId?: DeviceId;
      botId?: BotId;
      approvalId?: ApprovalId;
      detail: Record<string, unknown>;
    },
  ) => {
    const ts = now();
    const id = storage.audit.open({
      userId,
      ts,
      kind,
      ...(fields.deviceId ? { deviceId: fields.deviceId } : {}),
      ...(fields.botId ? { botId: fields.botId } : {}),
      ...(fields.approvalId ? { approvalId: fields.approvalId } : {}),
      detail: fields.detail,
    });
    storage.audit.close(userId, id, { status: "done", closedAt: ts });
  };

  /**
   * SB-07: a decision about a command that asks for root, in the log of the person who
   * made it and of the run it belonged to. The command itself is never written here — the
   * card showed it, and the row says only that root was asked for.
   */
  const auditPrivileged = (
    approval: Approval,
    status: "approved" | "denied",
    deciderId: UserId,
  ): void => {
    const device =
      approval.deviceId === undefined
        ? null
        : storage.devices.getAccessible(deciderId, approval.deviceId);
    const where = device ? ` on ${device.name}` : "";
    const botId = storage.runs.get(approval.userId, approval.runId)?.botId;
    const ts = now();
    for (const userId of new Set([deciderId, approval.userId])) {
      const id = storage.audit.open({
        userId,
        ts,
        kind:
          status === "approved" ? "privileged.approved" : "privileged.denied",
        ...(botId ? { botId } : {}),
        ...(approval.deviceId ? { deviceId: approval.deviceId } : {}),
        approvalId: approval.id,
        decision: status === "approved" ? "approve" : "deny",
        approverUserId: deciderId,
        summary: `${
          status === "approved" ? "Approved" : "Denied"
        } a privileged command${where}`,
      });
      storage.audit.close(userId, id, { status: "done", closedAt: ts });
    }
  };

  /**
   * RA-25: one row when a person grants screen control, for the decider and the run's user.
   * The row says what was granted and for how long, never an argument or what was on screen.
   */
  const auditScreenGranted = (
    grant: ScreenGrant,
    approval: Approval,
    deciderId: UserId,
    device: Device | null,
  ): void => {
    const ts = now();
    const where = device ? ` on ${device.name}` : "";
    for (const userId of new Set([deciderId, grant.userId])) {
      const id = storage.audit.open({
        userId,
        ts,
        kind: "screen_session.granted",
        botId: grant.botId,
        deviceId: grant.deviceId,
        approvalId: approval.id,
        decision: "approve",
        approverUserId: deciderId,
        summary: `Allowed screen control${where} for 10 minutes`,
        detail: {
          conversationId: grant.conversationId,
          expiresAt: grant.expiresAt,
        },
      });
      storage.audit.close(userId, id, { status: "done", closedAt: ts });
    }
  };

  /** RA-25: a person pressed Stop; the row says which device's grant ended. */
  const auditScreenEnded = (grant: ScreenGrant): void => {
    const ts = now();
    const id = storage.audit.open({
      userId: grant.userId,
      ts,
      kind: "screen_session.ended",
      botId: grant.botId,
      deviceId: grant.deviceId,
      decision: "end",
      summary: "Ended screen control for this conversation",
      detail: { conversationId: grant.conversationId },
    });
    storage.audit.close(grant.userId, id, { status: "done", closedAt: ts });
  };

  const auditScreenUsed = (
    call: CallToAuthorize,
    device: Device | null,
  ): void => {
    const ts = now();
    const botId =
      storage.runs.get(call.userId, call.runId)?.botId ?? call.bot.id;
    const id = storage.audit.open({
      userId: call.userId,
      ts,
      kind: "screen_session.used",
      botId,
      runId: call.runId,
      callId: call.callId,
      ...(call.deviceId ? { deviceId: call.deviceId } : {}),
      tool: call.tool.name,
      decision: "grant",
      summary: `A screen call was allowed by a 10-minute grant${
        device ? ` on ${device.name}` : ""
      }`,
    });
    storage.audit.close(call.userId, id, { status: "done", closedAt: ts });
  };

  // Nothing waits on an approval from before this process: cancel them (review L5). Each
  // event on its own, so one that can't be sent doesn't keep the Hub from starting.
  for (const a of storage.approvals.cancelAllPending(now())) {
    try {
      stream.commit((emit) =>
        emit(deciderOf(a), {
          type: "approval.resolved",
          data: { approval: a },
        }),
      );
    } catch (e) {
      logger.warn("a cancelled approval couldn't be announced", {
        error: e instanceof Error ? e.name : "unknown",
      });
    }
  }

  const modeOf = (userId: UserId): ApprovalMode =>
    storage.users.get(userId)?.approvalMode ?? DEFAULT_APPROVAL_MODE;

  /** What a new device of this user starts with: their mode. */
  const policyForNewDevice = (userId: UserId): DevicePolicy =>
    approvalPolicy(modeOf(userId));

  const setRunStatus = (
    userId: UserId,
    runId: RunId,
    from: "running" | "awaiting_approval",
    to: "running" | "awaiting_approval",
  ) => {
    stream.commit((emit) => {
      const run = storage.runs.get(userId, runId);
      if (run?.status !== from) return;
      const updated = storage.runs.update(userId, runId, { status: to });
      if (updated)
        emit(userId, { type: "run.updated", data: { run: updated } });
    });
  };

  /** Settles a pending approval from the Hub's side (expiry, cancellation). */
  const close = (
    userId: UserId,
    id: ApprovalId,
    status: "expired" | "cancelled",
  ): boolean => {
    const transitioned = stream.commit((emit) => {
      const settled = storage.approvals.resolve(userId, id, {
        status,
        decidedAt: now(),
      });
      if (settled) {
        emit(deciderOf(settled), {
          type: "approval.resolved",
          data: { approval: settled },
        });
      }
      return settled !== null;
    });
    for (const w of [...(waiters.get(id) ?? [])]) w.settle(status);
    return transitioned;
  };

  const cancelForConversation = (
    userId: UserId,
    conversationId: ConversationId,
    opts?: { excludeRunId?: RunId },
  ): number => {
    let cancelled = 0;
    for (const approval of storage.approvals.listPendingForConversation(
      userId,
      conversationId,
    )) {
      if (approval.runId === opts?.excludeRunId) continue;
      if (close(userId, approval.id, "cancelled")) cancelled++;
    }
    return cancelled;
  };

  /** The device a call targets, if this user may reach it and this bot may use it. */
  const reachable = (call: CallToAuthorize): Device | "unreachable" | null => {
    if (call.deviceId === undefined) return null;
    const device = storage.devices.getAccessible(call.userId, call.deviceId);
    const allowed = call.bot.allowedDevices;
    if (!device || (allowed !== "all" && !allowed.includes(device.id))) {
      return "unreachable";
    }
    return device;
  };

  /**
   * A device the owner marked for bots only, and only for its owner: a user the device is
   * shared with runs under the owner's policy (OQ-01) but never gets the owner's root
   * (INV-24: a run reaches the host only when its user owns the device).
   */
  const botOnlyFor = (device: Device | null, userId: UserId): boolean =>
    device !== null && device.botOnly === true && device.userId === userId;

  const commitTerminal = (call: CallToAuthorize): void => {
    if (
      call.tool.name === "terminal_send" ||
      call.tool.name === "terminal_close"
    ) {
      terminalLines.commit(
        { tool: call.tool.name, args: call.args },
        call.deviceId,
      );
    }
  };

  /** The policy's verdict now, from the device's or the user's current policy. */
  const verdictFor = (call: CallToAuthorize, inspectTerminal = true) => {
    const device = reachable(call);
    // Whether this call asks for root on the host (SB-05), and the committed line state
    // for `terminal_send` (RA-19 / OB-90). Read-only here: state commits only on allow.
    const terminal = inspectTerminal
      ? terminalLines.inspect(
          { tool: call.tool.name, args: call.args },
          call.deviceId,
        )
      : null;
    // Native shell tools retain their distinct names on cards and in the audit log.
    const commandTool =
      call.runtime && typeof call.args.command === "string"
        ? "shell"
        : call.tool.name;
    const privileged = isPrivilegedCall(
      { tool: commandTool, args: call.args },
      terminal?.line,
    );
    const declaredRisk = call.declaredRisk ?? call.risk;
    // OB-90: the Hub classifies shell/terminal/app commands conservatively from the actual
    // command line (for `terminal_send`, at submission against the committed line state),
    // never lowering `call.risk`.
    const risk = effectiveCommandRisk(
      { tool: commandTool, args: call.args },
      call.risk,
      terminal
        ? {
            submitted: terminal.submitted,
            line: terminal.submittedLine,
            reliable: terminal.reliable,
          }
        : undefined,
      device !== "unreachable" ? device?.info?.os : undefined,
    );
    const terminalLine =
      call.tool.name === "terminal_send" && terminal !== null
        ? terminal.submitted && terminal.submittedLine !== ""
          ? terminal.submittedLine
          : terminal.line !== ""
            ? terminal.line
            : undefined
        : undefined;
    if (device === "unreachable") {
      return {
        device: null,
        verdict: { decision: "deny" as const, reason: "no such device" },
        granted: false,
        dispatched: undefined,
        sourceAt: undefined,
        privileged,
        terminalLine,
        terminal,
        risk,
        tier: "paranoid" as ApprovalMode,
      };
    }
    // The bot as it is now: its sandbox mode and preset are re-read per call, so the owner's
    // change takes effect mid-run (review #5); a bot that is gone keeps the one the run
    // started with rather than dropping it.
    const current = storage.bots.getVisible(call.userId, call.bot.id);
    if (!current && call.bot.userId !== call.userId) {
      return {
        device,
        verdict: { decision: "deny" as const, reason: "bot is not visible" },
        granted: false,
        dispatched: undefined,
        sourceAt: undefined,
        privileged,
        terminalLine,
        terminal,
        risk,
        tier: "paranoid" as ApprovalMode,
      };
    }
    const bot = current ?? call.bot;
    // Security and Approvals (decisions.md 2026-12-16, `effective-mode.ts`): the mode comes
    // from the bot's sandbox, its (bot, device) override and the user's default; a device
    // shared with the run's user runs under its owner's default (OQ-01). A device's stored
    // policy only ever adds its owner's explicit `deny` (checked below), so a leftover `ask`
    // from the old risk-by-risk grid can't override Auto or Yolo.
    const ownerRequest = isOwnerRequest({
      userId: call.userId,
      bot,
      device,
      emailRun: call.emailRun,
      externalApp: call.externalApp,
      botConfigChange: call.botConfigChange,
    });
    const crossUser = device !== null && device.userId !== call.userId;
    const mode: ApprovalMode = crossUser
      ? modeOf(device.userId)
      : resolveEffectiveApprovalMode(storage, {
          userId: call.userId,
          bot,
          deviceId: device?.id ?? null,
          ownerRequest,
          tool: call.tool.name,
        });
    const policy = device?.policy ?? approvalPolicy(mode);
    // OB-68: a bot-profile change on the owner's own primary bot chat run ignores taint
    // that came only from reading the owner's own configuration (the loop decided, never a
    // peer). A policy or mode that asks by itself still asks, and a change after outside
    // content goes to a person; Boss is never asked about one.
    const tainted = call.tainted && call.botConfigChange !== "trusted";
    // Unified Security and Approvals (decisions.md 2026-12-16): legacy per-bot `safetyPreset`
    // (`cautious` / `balanced` / `full_access`) and inherited legacy delegation ceilings do
    // not conflict with or override the resolved mode (account default + per-bot per-device
    // override for full access; always Yolo for sandboxed and scoped bots; stricter mode for
    // non-owner/email/external runs). The protocol field stays additive for compatibility.
    const yolo = mode === "yolo" && !crossUser;
    let effective = approvalPolicy(mode);
    // The mode in force for this call (decisions.md 2026-12-16): *yolo* asks nobody, *auto*
    // sends what would ask to Boss first, *paranoid* asks a person directly. An explicit
    // `deny` the owner set stops a call in every mode.
    const tier = approvalTier(effective);
    const bossDecides = tier === "auto";
    const base = {
      device,
      granted: false,
      privileged,
      terminalLine,
      terminal,
      risk,
      tier,
    };
    // Never overwrite an explicit refusal with an owner's Yolo bot or a harness ask.
    for (const action of [risk, declaredRisk, call.dispatchedRisk]) {
      if (action && policy[action] === "deny") {
        return {
          ...base,
          verdict: decide(policy, action, tainted),
          dispatched: undefined,
          sourceAt: undefined,
        };
      }
    }
    const taintSensitive =
      tainted &&
      (risk === "destructive" ||
        declaredRisk === "destructive" ||
        call.tool.egress === true);
    if (
      call.runtime &&
      !call.runtime.readInsideRoots &&
      effective.read === "auto" &&
      tier !== "yolo"
    )
      effective = { ...effective, read: "ask" };
    let verdict = decide(effective, risk, tainted);
    if (declaredRisk !== risk) {
      verdict = stricterVerdict(
        decide(effective, declaredRisk, tainted),
        verdict,
      );
    }
    // HA-01: the harness's own Auto mode decided this call needs a person (`req.ask === "person"`).
    // Not another layer: ask the person directly — except in Yolo, which asks nobody.
    // Explicit `deny` policies were already checked above.
    if (call.harnessAsked && tier !== "yolo") {
      return {
        ...base,
        verdict: {
          decision: "ask" as const,
          reason: tainted ? ("tainted" as const) : ("policy" as const),
          judge: false,
        },
        dispatched: undefined,
        sourceAt: undefined,
      };
    }
    // S8: a tainted destructive or outbound/egress call never runs unchecked in Paranoid or
    // Auto: Auto sends it to Boss, Paranoid to a person. Yolo runs it.
    if (taintSensitive && verdict.decision === "allow" && tier !== "yolo") {
      verdict = {
        decision: "ask",
        reason: "tainted",
        judge: bossDecides,
      };
    }
    // BE-01: a run started by mail has nobody live to watch it, so every write asks its
    // owner in the mail's topic, and Boss never decides it: the request is a stranger's.
    // Yolo asks nobody. A deny stays a deny: this only turns an allow into an ask.
    if (
      call.emailRun === true &&
      tier !== "yolo" &&
      (risk === "write" || declaredRisk === "write") &&
      verdict.decision !== "deny"
    ) {
      verdict = {
        decision: "ask",
        reason: tainted ? ("tainted" as const) : ("policy" as const),
        judge: false,
      };
    }
    // External Bot Bridge: an external app's message is not its owner's. Any call beyond a
    // read asks the owner on a card in Paranoid and Auto, and Boss never decides for them.
    // Yolo asks nobody. A deny stays a deny.
    if (
      call.externalApp === true &&
      tier !== "yolo" &&
      verdict.decision !== "deny"
    ) {
      if (
        risk !== "read" ||
        declaredRisk !== "read" ||
        isExternalPrivateReadDenied(
          call.tool.name,
          call.externalReadScopes,
          call.tool,
        )
      ) {
        verdict = {
          decision: "ask",
          reason: tainted ? ("tainted" as const) : ("policy" as const),
          judge: false,
        };
      } else if (verdict.decision === "ask") {
        verdict = { ...verdict, judge: false };
      }
    }
    if (call.botConfigChange === "review" && verdict.decision === "ask") {
      verdict = { ...verdict, judge: false };
    }

    // H-67: the risk of the call the node is actually told to make. A card run's
    // `card_read` is a `sandbox` exec, so a device whose owner denied exec denied that
    // call too (INV-12). Only the deny is taken from it: the card's own rule decides
    // whether an ask is asked (card-run.ts).
    const dispatched =
      call.dispatchedRisk !== undefined && call.dispatchedRisk !== risk
        ? decide(effective, call.dispatchedRisk, tainted)
        : undefined;
    // A denied call asks no one and shows no date, so skip the recorded-source lookup: it
    // loads the owner's rows, and a steered run can make many denied calls (H-66 review 7).
    // Yolo asks nobody about a secret place, an always-ask tool or a root command either,
    // so it skips them too (silent secret redaction in outputs still runs elsewhere).
    if (verdict.decision === "deny" || tier === "yolo")
      return { ...base, verdict, dispatched, sourceAt: undefined };
    const sourceAt = options.recordedSource?.(call, device) ?? undefined;
    // RD-05: the `desktop` tool's `ask_person` asks no approval of its own — RD-01's
    // exemption for the browser's, carried over. The person is already being asked on
    // the hand-off card, and the loop sends the call as a read; an approval here would
    // be a second prompt for the same act. Every other desktop action keeps the
    // screen-tool rule unchanged.
    const asksThePersonItself =
      call.tool.name === "desktop" && call.args.action === "ask_person";
    const alwaysAsks =
      !asksThePersonItself &&
      (device
        ? options.alwaysAsk?.(device.id, call.tool.name) === true &&
          // OB-96: screen control is the owner's own on a Yolo bot. An MCP server's
          // always-ask tool and a recorded secret place still ask.
          !(yolo && options.screenTool?.(call.tool.name) === true)
        : options.alwaysAskTool?.(call.tool.name) === true);
    if (sourceAt !== undefined || alwaysAsks) {
      // The owner asked to see every call of this MCP server (SEC-41), of this Hub tool
      // (H-63) or of screen control (N-20): a person decides in Paranoid and Auto. This
      // place held a secret (H-66): a person in Paranoid; in Auto, Boss — told about the
      // secret — decides like any other call it reviews.
      //
      // RA-25 is the one exception: a live screen-control grant covers a GUI tool's own
      // ask, for the same user, device, bot and conversation. It never covers a recorded
      // secret place (H-66), an MCP server's pin (SEC-41) or a Hub tool, and never an
      // unattended run (SEC-33: a routine or a card run has nobody to consent). It also
      // never covers a run that descends from a routine: an `order` child is attended, but
      // the routine behind it was not, so the child asks a person instead (RA-25 review).
      const run = storage.runs.get(call.userId, call.runId);
      const granted =
        sourceAt === undefined &&
        device !== null &&
        options.screenTool?.(call.tool.name) === true &&
        options.alwaysAsk?.(device.id, call.tool.name) === true &&
        call.unattended !== true &&
        // External Bot Bridge: an external app's turn never rides on the owner's grant.
        call.externalApp !== true &&
        run !== null &&
        run.trigger !== "routine" &&
        run.routineId === undefined &&
        current !== null &&
        !routineDescended(storage.runs, call.userId, run) &&
        screenGrantFor(call, run.conversationId) !== undefined;
      if (granted) {
        return {
          ...base,
          verdict: { decision: "allow" as const },
          granted: true,
          dispatched,
          sourceAt,
        };
      }
      return {
        ...base,
        verdict: {
          decision: "ask" as const,
          // A tainted run's card says so (PR-24), also when the tool always asks (a
          // `change_power` widening, an external secret write) and the mode alone would
          // not have.
          reason: tainted ? ("tainted" as const) : ("policy" as const),
          judge:
            bossDecides &&
            !alwaysAsks &&
            (verdict.decision !== "ask" || verdict.judge),
        },
        dispatched,
        sourceAt,
      };
    }
    // SB-05 (T4.25): a command that asks for root on the host is its own risk. On every
    // device but a bot-only one it never runs unchecked: in Paranoid a person decides it,
    // one call at a time; in Auto Boss reviews it (OB-91 widened, decisions.md 2026-12-16:
    // root work the user's request calls for runs) and asks the person only with a reason.
    // Yolo runs it (above); the node's own `sudo` password prompt still applies. On a
    // bot-only device the privileged part runs unasked: the device's own policy still
    // decides the call (so a tainted run still asks, INV-10), and it is the device's owner
    // alone who gets that (INV-24).
    if (privileged && !botOnlyFor(device, call.userId)) {
      return {
        ...base,
        verdict: {
          decision: "ask" as const,
          reason: tainted ? ("tainted" as const) : ("policy" as const),
          judge: bossDecides && (verdict.decision !== "ask" || verdict.judge),
        },
        dispatched,
        sourceAt,
      };
    }
    return { ...base, verdict, dispatched, sourceAt };
  };

  const auditPrivilegedAuto = (
    call: CallToAuthorize,
    device: Device | null,
    by?: "model",
  ): void => {
    const botId = storage.runs.get(call.userId, call.runId)?.botId;
    const ts = now();
    const id = storage.audit.open({
      userId: call.userId,
      ts,
      kind: "privileged.approved",
      ...(botId ? { botId } : {}),
      ...(call.deviceId ? { deviceId: call.deviceId } : {}),
      decision: "allow",
      detail: {
        auto: true,
        tool: call.tool.name,
        ...(by
          ? { approvedBy: by, runId: call.runId, callId: call.callId }
          : {}),
      },
      summary: `${
        by === "model"
          ? "The Approval brain approved a privileged command"
          : "A privileged command ran unasked"
      }${device ? ` on ${device.name}` : ""}`,
    });
    storage.audit.close(call.userId, id, { status: "done", closedAt: ts });
  };

  const judgeContext = (
    userId: UserId,
    run: Run,
  ): JudgeInput["context"] | undefined => {
    const trigger = run.triggerMessageId;
    if (trigger === undefined) return undefined;
    try {
      const earlier = storage.messages
        .recentBefore(userId, run.conversationId, trigger, {
          limit: CONTEXT_MESSAGES * 4,
          role: "user",
        })
        .filter(isUserAuthoredMessage)
        .slice(-CONTEXT_MESSAGES)
        .map((message) => message.text);
      const replyRow = storage.messages
        .recentBefore(userId, run.conversationId, trigger, {
          limit: 1,
          role: "assistant",
          finalOnly: true,
        })
        .at(-1);
      const reply = replyRow?.text;
      if (earlier.length === 0 && reply === undefined) return undefined;
      return {
        earlier,
        ...(reply === undefined ? {} : { lastReply: reply }),
        ...(replyRow?.requestedBy ? { lastReplyFromBot: true } : {}),
      };
    } catch (e) {
      logger.warn("the approval model's context couldn't be read", {
        runId: run.id,
        error: e instanceof Error ? e.name : "unknown",
      });
      return undefined;
    }
  };

  /**
   * Whether the policy in force still lets this call run or go to Boss, re-read after Boss
   * answered: a mode made stricter or a device becoming shared while Boss was thinking
   * sends the call to a person.
   */
  const bossStillDecides = (call: CallToAuthorize): boolean => {
    const evaluated = verdictFor(call);
    const { device, verdict, risk, privileged } = evaluated;
    if (
      device !== null &&
      device.userId !== call.userId &&
      (privileged || risk === "destructive")
    ) {
      return false;
    }
    return (
      verdict.decision === "allow" ||
      (verdict.decision === "ask" && verdict.judge)
    );
  };

  async function authorize(call: CallToAuthorize): Promise<Authorization> {
    const { userId } = call;
    if (call.signal.aborted) {
      return { decision: "deny", reason: "the run ended" };
    }
    if (
      ALWAYS_ASKS_ITSELF.has(call.tool.name) &&
      call.deviceId === undefined &&
      !call.tool.targetable
    ) {
      return { decision: "allow" };
    }
    if (call.alwaysAsk === true) {
      return alwaysAskFor(call);
    }
    const {
      device,
      verdict,
      granted,
      sourceAt,
      privileged,
      terminalLine,
      terminal,
      risk,
    } = verdictFor(call);
    if (privileged && verdict.decision === "allow") {
      auditPrivilegedAuto(call, device);
    }
    if (granted) {
      auditScreenUsed(call, device);
      commitTerminal(call);
      return { decision: "allow", via: "grant" };
    }
    if (verdict.decision !== "ask") {
      if (verdict.decision === "allow") commitTerminal(call);
      return verdict;
    }
    // Boss can't review what it can't see whole or what isn't the run user's to approve:
    // a terminal line not yet submitted reliably (it would judge keystrokes, not what Enter
    // runs; Sol, #555), and a destructive or root call on a device shared with the user (its
    // owner decides harm on their own machine, OQ-01). Those go to a person.
    const sharedDevice = device !== null && device.userId !== userId;
    const highImpactCall = risk === "destructive" || privileged;
    const bossCannotReview =
      (highImpactCall &&
        ((call.tool.name === "terminal_send" &&
          (!terminal?.submitted || !terminal.reliable)) ||
          sharedDevice)) ||
      (privileged && device === null && !call.runtime);
    const bossReviews =
      verdict.judge && options.judge !== undefined && !bossCannotReview;
    const ownDevice = device === null || device.userId === userId;
    const unattendedDenial = (bossReason?: string): Authorization => ({
      decision: "deny",
      reason:
        bossReason !== undefined
          ? `This wasn't approved automatically, and a routine runs unattended and can't ask for approval: ${bossReason}`
          : sourceAt !== undefined && ownDevice
            ? `this place held a secret on ${isoDate(sourceAt)}; a routine runs unattended and can't ask for approval`
            : "a routine runs unattended and can't ask for approval; ask for this in a conversation instead",
    });
    // A routine has nobody to ask; in Auto, Boss still reviews its call first.
    if (call.unattended && !bossReviews) return unattendedDenial();

    const run = storage.runs.get(userId, call.runId);
    if (!run) return { decision: "deny", reason: "the run ended" };
    const deviceName = device?.name ?? "the Hub";

    const triggerMessage = run.triggerMessageId
      ? storage.messages.get(userId, run.triggerMessageId)
      : null;
    const userTriggered =
      run.trigger === "user" &&
      triggerMessage !== null &&
      isUserAuthoredMessage(triggerMessage);
    const delegated = run.trigger === "delegation" || run.trigger === "order";
    const taskPrompt =
      triggerMessage &&
      triggerMessage.email === undefined &&
      (delegated || isTaskPrompt(run, triggerMessage))
        ? triggerMessage.text
        : "";

    let bossReason =
      verdict.judge && bossCannotReview
        ? sharedDevice
          ? `${APPROVAL_NEEDS_CHECK_LEAD}. The Approval brain cannot approve this high-impact action for the owner of a shared device. Check the command and its target before allowing it.`
          : `${APPROVAL_NEEDS_CHECK_LEAD}. The Approval brain cannot reliably verify the full command or its target. Check it before allowing it.`
        : undefined;
    if (bossReviews && options.judge) {
      const context = judgeContext(userId, run);
      const origin = !userTriggered && originRequest(storage, userId, run);
      const judgeInput: JudgeInput = {
        userId,
        bot: call.bot,
        request: userTriggered ? triggerMessage.text : taskPrompt,
        ...(userTriggered
          ? {}
          : {
              requestSource: delegated
                ? ("delegated" as const)
                : ("task" as const),
            }),
        ...(origin ? { originRequest: origin } : {}),
        tool: call.tool.name,
        risk,
        deviceName,
        args:
          call.tool.name === "terminal_send" &&
          terminal?.submitted &&
          terminal.submittedLine !== ""
            ? { ...call.args, line: terminal.submittedLine }
            : call.args,
        // A tainted call can precede persistence of its first source. Never fail open in that gap.
        taintSources:
          call.tainted && !run.taintSources?.length
            ? ["unknown"]
            : (run.taintSources ?? []),
        ...(privileged ? { privileged: true } : {}),
        ...(sourceAt !== undefined ? { secretPlaceAt: sourceAt } : {}),
        ...(context ? { context } : {}),
        signal: call.signal,
      };
      let judged: JudgeVerdict;
      try {
        judged = await options.judge(judgeInput);
      } catch (e) {
        // A judge that throws is a Boss that couldn't answer: routine calls fail open,
        // high-impact ones closed with a reason (judge.ts).
        judged = bossUnavailableVerdict(judgeInput);
        logger.warn("the approval model failed", {
          runId: call.runId,
          error: e instanceof Error ? e.name : "unknown",
          fallback: judged.verdict,
        });
      }
      if (call.signal.aborted) {
        return { decision: "deny", reason: "the run ended" };
      }
      if (judged.verdict === "allow" && bossStillDecides(call)) {
        if (
          terminal !== null &&
          terminalLines.versionOf(
            { tool: call.tool.name, args: call.args },
            call.deviceId,
          ) !== terminal.version
        ) {
          return {
            decision: "deny",
            reason: "the terminal line changed while waiting for approval",
          };
        }
        if (privileged) auditPrivilegedAuto(call, device, "model");
        commitTerminal(call);
        return { decision: "allow", via: "model" };
      }
      if (judged.verdict === "escalate") {
        bossReason =
          judged.reason ??
          "The Approval brain could not confirm that this action matches your request. Check it before allowing it.";
        logger.info("the approval model escalated", {
          runId: call.runId,
          tool: call.tool.name,
        });
      }
    }
    if (call.unattended) return unattendedDenial(bossReason);
    return ask(
      risk === call.risk
        ? call
        : { ...call, risk, declaredRisk: call.declaredRisk ?? call.risk },
      run.conversationId,
      device,
      verdict.reason,
      sourceAt,
      privileged,
      terminalLine,
      terminal?.version,
      bossReason,
    );
  }

  /** This path also handles direct vault and payment tool decisions. Never put a
   * vault value in card arguments. Yolo skips approval after the normal access checks. */
  async function alwaysAskFor(call: CallToAuthorize): Promise<Authorization> {
    if (call.signal.aborted) {
      return { decision: "deny", reason: "the run ended" };
    }
    // B6: the whole evaluated context, not only the verdict: the card must show the risk the
    // Hub worked out (never a lower declared one), say when a command asks for root, and stay
    // bound to the terminal line state it was inspected against.
    const evaluated = verdictFor(call);
    const { device, verdict } = evaluated;
    if (verdict.decision === "deny") return verdict;
    if (
      evaluated.tier === "yolo" &&
      verdict.decision === "allow" &&
      !(call.deviceId !== undefined && device === null)
    ) {
      if (evaluated.privileged) auditPrivilegedAuto(call, device);
      commitTerminal(call);
      return { decision: "allow" };
    }
    // A Hub tool that carries a credential to a host has no device (SV-11). Its card is
    // still a person's to answer; with a device, `verdictFor` already refused one the run
    // can't reach, so a `null` here means "no device", not "unreachable".
    if (call.deviceId !== undefined && device === null) {
      return { decision: "deny", reason: "no such device" };
    }
    if (call.unattended) {
      return {
        decision: "deny",
        reason:
          "a routine runs unattended and can't ask for approval; ask for this in a conversation instead",
      };
    }
    const run = storage.runs.get(call.userId, call.runId);
    if (!run) return { decision: "deny", reason: "the run ended" };
    // A tainted run's card says so (PR-24): the secret leaves the Hub on a run that read
    // something untrusted, and the person approving must see which.
    return ask(
      evaluated.risk === call.risk ? call : { ...call, risk: evaluated.risk },
      run.conversationId,
      device,
      call.tainted ? "tainted" : "policy",
      evaluated.sourceAt,
      evaluated.privileged,
      evaluated.terminalLine,
      evaluated.terminal?.version,
    );
  }

  async function ask(
    call: CallToAuthorize,
    conversationId: Approval["conversationId"],
    device: Device | null,
    reason: "policy" | "tainted",
    sourceAt?: number,
    privileged = false,
    /** The full reconstructed line a terminal_send submits (RA-19 / OB-90). */
    terminalLine?: string,
    /** OB-90: committed terminal state version this approval is bound to. */
    expectedTerminalVersion?: number,
    /** Auto: Boss's plain-English reason this should be denied, shown on the card. */
    bossReason?: string,
  ): Promise<Authorization> {
    const { userId, runId } = call;
    if (call.signal.aborted)
      return { decision: "deny", reason: "the run ended" };
    if ((pendingPerRun.get(runId) ?? 0) >= MAX_PENDING_PER_RUN) {
      return { decision: "deny", reason: "too many approvals are waiting" };
    }
    // Counted from the store, so it holds for every approval the run ever raised.
    const denials = storage.approvals.list(userId, {
      runId,
      status: "denied",
      limit: MAX_DENIALS_PER_RUN,
    }).length;
    if (denials >= MAX_DENIALS_PER_RUN) {
      return {
        decision: "deny",
        reason: "this run's requests were denied too often; it asks no more",
      };
    }
    // OQ-01: the device's owner set the policy that asks, so they answer it, not the user it
    // is shared with (T5.08). The Hub's own tools are the run user's.
    const decider = device && device.userId !== userId ? device.userId : userId;
    // OB-90: for `terminal_send`, include the complete reconstructed line in the shown args
    // and bind `argsHash` to it so the user sees and approves the full command, not just
    // the trailing keystroke chunk.
    const shownArgs =
      call.tool.name === "terminal_send" && terminalLine !== undefined
        ? { ...call.args, line: terminalLine }
        : call.args;
    const argsHash = await hashArgs(shownArgs);
    const at = now();
    // H-66: a card raised because the place held a secret says so, with the date.
    const held =
      sourceAt !== undefined
        ? ` — this place held a secret on ${isoDate(sourceAt)}`
        : "";
    const run = storage.runs.get(userId, runId);
    const approval = stream.commit((emit) => {
      const created = storage.approvals.create(userId, {
        id: newId("approval"),
        runId,
        conversationId,
        callId: call.callId,
        ...(decider !== userId ? { deciderId: decider } : {}),
        ...(device ? { deviceId: device.id } : {}),
        tool: call.tool.name,
        risk: call.risk,
        // SB-05: a privileged card names the exact command, where it runs and that it
        // wants root. The card's arguments show the command, the cwd and the
        // environment in full.
        summary: (() => {
          const raw = `${
            privileged
              ? privilegedSummary(
                  call.args,
                  device ? device.name : "the Hub",
                  call.tool.name,
                  terminalLine,
                )
              : (call.summary ??
                (call.tool.name === "terminal_send" &&
                terminalLine !== undefined
                  ? `${call.tool.name} (${call.risk}) on ${device ? device.name : "the Hub"}: ${terminalLine}`
                  : `${call.tool.name} (${call.risk}) on ${device ? device.name : "the Hub"}`))
          }${held}`;
          // Protocol `Approval.summary` caps at 2000 chars; `args.line` always holds the full line.
          return raw.length > 2000 ? `${raw.slice(0, 1999)}…` : raw;
        })(),
        // A privileged command is approved one at a time: the card never offers an
        // "always" for it (SB-05).
        ...(privileged ? { privileged: true as const } : {}),
        args: shownArgs,
        argsHash,
        reason,
        ...(reason === "tainted" && run?.taintSources
          ? { taintSources: run.taintSources.slice(0, 16) }
          : {}),
        ...(bossReason !== undefined ? { bossReason } : {}),
        status: "pending",
        createdAt: at,
        expiresAt: at + ttlMs,
      });
      emit(decider, {
        type: "approval.requested",
        data: { approval: created },
      });
      return created;
    });
    pendingPerRun.set(runId, (pendingPerRun.get(runId) ?? 0) + 1);
    setRunStatus(userId, runId, "running", "awaiting_approval");

    const status = await new Promise<Approval["status"]>((resolve) => {
      let done = false;
      const settle = (s: Approval["status"]) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        call.signal.removeEventListener("abort", onAbort);
        dropWaiter(approval.id, waiter);
        resolve(s);
      };
      const timer = setTimeout(
        () => close(userId, approval.id, "expired"),
        Math.max(0, approval.expiresAt - now()),
      );
      const onAbort = () => close(userId, approval.id, "cancelled");
      const waiter: Waiter = { userId, runId, settle };
      addWaiter(approval.id, waiter);
      call.signal.addEventListener("abort", onAbort, { once: true });
      if (call.signal.aborted) onAbort();
    });

    const left = (pendingPerRun.get(runId) ?? 1) - 1;
    if (left > 0) pendingPerRun.set(runId, left);
    else {
      pendingPerRun.delete(runId);
      setRunStatus(userId, runId, "awaiting_approval", "running");
    }
    return decided(call, approval.id, status, expectedTerminalVersion);
  }

  /** What a call gets from its approval's final status. */
  function decided(
    call: CallToAuthorize,
    approvalId: ApprovalId,
    status: Approval["status"],
    expectedTerminalVersion?: number,
  ): Authorization {
    if (status === "approved") {
      // OB-90: an approval for `terminal_send` is bound to the committed terminal line
      // state it was inspected against; if another send mutated the session while waiting,
      // void the approval instead of executing an unknown line.
      if (
        expectedTerminalVersion !== undefined &&
        terminalLines.versionOf(
          { tool: call.tool.name, args: call.args },
          call.deviceId,
        ) !== expectedTerminalVersion
      ) {
        return {
          decision: "deny",
          reason: "the terminal line changed while waiting for approval",
          approvalId,
        };
      }
      // The policy may have changed while the person decided (the owner set the device to
      // deny, or stopped sharing it): an approval can't outlast that (review M3).
      const current = verdictFor(call, false).verdict;
      if (current.decision === "deny") {
        return { ...current, approvalId };
      }
      commitTerminal(call);
      return { decision: "allow", via: "approval", approvalId };
    }
    // RD-06: the person chose to type the card themselves. Not an approval: the call the
    // card was raised for never runs, and the tool that asked (the vault's card fill)
    // answers with its own fixed sentence. The gate in `approval.respond` means only a
    // `vault_fill_card` approval can settle this way, so no other consumer sees it.
    if (status === "self_entry") {
      return { decision: "self_entry", approvalId };
    }
    return {
      decision: "deny",
      reason:
        status === "denied"
          ? "the user denied it"
          : status === "expired"
            ? "nobody approved it in time"
            : "the run ended",
      approvalId,
    };
  }

  const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
  const invalid = (why: string) => new RpcError(ErrorCode.InvalidParams, why);

  /**
   * Tells the owner, and everyone the device is shared with, about a changed device. A
   * revoked device is only its owner's to see (review M2).
   */
  const emitDevice = (emit: Emit, device: Device) => {
    const to =
      device.revokedAt === undefined
        ? [device.userId, ...device.sharedWith]
        : [device.userId];
    for (const u of to) {
      const view = u === device.userId ? device : { ...device, sharedWith: [] };
      emit(u, { type: "device.updated", data: { device: view } });
    }
  };

  /** Writes a device's policy and tells who may see it, inside the caller's commit. */
  const writePolicy = (
    emit: Emit,
    userId: UserId,
    deviceId: DeviceId,
    policy: DevicePolicy,
  ): Device => {
    const device = storage.devices.update(userId, deviceId, { policy });
    if (!device) throw notFound();
    emitDevice(emit, device);
    return device;
  };

  /**
   * Security and Approvals: the caller's default mode, their per-bot, per-device overrides
   * for bots and devices they still own, and the bots and devices to draw them for.
   */
  const approvalSettings = (userId: UserId) => {
    const bots = storage.bots.list(userId);
    const devices = storage.devices
      .list(userId)
      .filter((d) => d.revokedAt === undefined);
    const botIds = new Set<string>(bots.map((b) => b.id));
    const deviceIds = new Set<string>(devices.map((d) => d.id));
    return {
      defaultMode: modeOf(userId),
      overrides: storage.botDeviceApprovalModes
        .list(userId)
        .filter((o) => botIds.has(o.botId) && deviceIds.has(o.deviceId)),
      bots: bots.map((b) => ({
        id: b.id,
        name: b.name,
        avatar: b.avatar,
        sandboxMode: b.sandbox.mode,
        allowedDevices: b.allowedDevices,
        ...(b.primary ? { primary: true as const } : {}),
      })),
      devices: devices.map((d) => ({
        id: d.id,
        name: d.name,
        status: d.status,
      })),
    };
  };

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "approval.respond": (conn: ClientConnection, p) => {
          // The decider, never the run's user when someone else decides (OQ-01, T5.08).
          const userId = conn.identity.userId;
          const approval = storage.approvals.getForDecider(
            userId,
            p.approvalId,
          );
          if (!approval) throw notFound();
          // Where it is stored: with the run, under the run's user.
          const owner = approval.userId;
          if (approval.status !== "pending") return { status: approval.status };
          // A chat approval with no waiter belongs to a run that died: nothing may act on it.
          const kept = (waiters.get(approval.id)?.size ?? 0) > 0;
          if (!kept || now() >= approval.expiresAt) {
            close(owner, approval.id, kept ? "expired" : "cancelled");
            return {
              status:
                storage.approvals.get(owner, approval.id)?.status ?? "expired",
            };
          }
          if (p.argsHash !== approval.argsHash) {
            throw invalid("argsHash doesn't match the call");
          }
          // RD-06: "I'll type it myself" — the vault card's third answer. Only a
          // `vault_fill_card` approval accepts it, and only as `once`: nothing is filled,
          // nothing is approved, no policy widens, so it needs no step-up either (refusing
          // must always be possible — this is a refusal by other means).
          if (p.decision === "self_entry") {
            if (approval.tool !== VAULT_FILL_CARD_TOOL) {
              throw invalid("this approval can't be answered that way");
            }
            if (p.scope !== "once") {
              throw invalid("self-entry is approved one card at a time");
            }
            const selfEntered = stream.commit((emit) => {
              const s = storage.approvals.resolve(owner, approval.id, {
                status: "self_entry",
                decidedBy: userId,
                decidedAt: now(),
                scope: "once",
              });
              if (!s) return null;
              emit(userId, {
                type: "approval.resolved",
                data: { approval: s },
              });
              return s;
            });
            if (!selfEntered) {
              return {
                status:
                  storage.approvals.get(owner, approval.id)?.status ??
                  "expired",
              };
            }
            for (const w of [...(waiters.get(approval.id) ?? [])])
              w.settle(selfEntered.status);
            return { status: selfEntered.status };
          }
          // OB-52 (T1.02 kept): a `change_power` call may reach a method whose own handler
          // asks "confirm it's you". The bot has no session, so the click is where the
          // person proves it: an allowing decision needs a recent sign-in exactly as
          // calling that method directly would, and the same `ReauthRequired` reaches the
          // UI's modal, which then retries the decision. Deny is never gated: refusing must
          // always be possible. The stored approval's tool and args decide, never the
          // respond params, so a client cannot answer around the gate. RD-06's `self_entry`
          // fills nothing, so it is gated like a denial, not an approval.
          const stepUp =
            p.decision === "approve" &&
            options.stepUpCall?.(userId, {
              tool: approval.tool,
              args: approval.args,
            }) === true;
          if (stepUp) {
            if (!options.stepUp) {
              throw new RpcError(
                ErrorCode.Internal,
                "the step-up check is not wired",
              );
            }
            options.stepUp(conn);
          }
          const always =
            p.decision === "approve" && p.scope === "always_device";
          // RA-25: "Allow screen control for 10 minutes". Only a GUI-tool approval on a
          // device can carry it, and only as an approval: a denial never gets one.
          const screenSession =
            p.decision === "approve" && p.scope === "screen_session";
          let screenGrant:
            | {
                deviceId: DeviceId;
                botId: BotId;
                conversationId: ConversationId;
              }
            | undefined;
          if (p.scope === "screen_session") {
            if (!screenSession) {
              throw invalid("a screen session is only approved");
            }
            if (
              approval.deviceId === undefined ||
              options.screenTool?.(approval.tool) !== true
            ) {
              throw invalid("a screen session is only for GUI control");
            }
            if (approval.privileged) {
              throw invalid(
                "a screen session is never for a privileged command",
              );
            }
            // H-66: a place that held a secret asks a person on every call, so a session
            // grant there would be a promise the next call can't keep.
            if (
              options.recordedSource?.(
                {
                  userId: approval.userId,
                  tool: { name: approval.tool },
                  args: approval.args,
                  deviceId: approval.deviceId,
                },
                storage.devices.getAccessible(owner, approval.deviceId),
              ) != null
            ) {
              throw invalid(
                "this place held a secret; screen control is approved one call at a time",
              );
            }
            const run = storage.runs.get(owner, approval.runId);
            if (!run) throw invalid("the run ended");
            // RA-25 review: an `order` child of a routine is attended, but no person ever
            // watched the routine that started it; such a card can't mint a grant (it still
            // asks for that one call). Fail closed on an unreadable chain too.
            if (routineDescended(storage.runs, owner, run)) {
              throw invalid("a routine's run can't grant screen control");
            }
            screenGrant = {
              deviceId: approval.deviceId,
              botId: run.botId,
              conversationId: approval.conversationId,
            };
          }
          if (always) {
            if (approval.risk === "destructive") {
              throw invalid("a destructive action is approved one at a time");
            }
            // SB-05: a command that asks for root is approved one at a time. An "always"
            // would make every later privileged command on this device run unasked, and
            // the node user's sudoers, not a policy, is the real boundary (T4.25).
            if (approval.privileged) {
              throw invalid("a privileged command is approved one at a time");
            }
            // H-13 review L4, through a Hub tool's card: "always" would set that risk to
            // auto on every write this device ever runs, not just the secret's (H-62).
            if (ALWAYS_ASKS_ITSELF.has(approval.tool)) {
              throw invalid("a secret use is approved one at a time");
            }
            // It would widen the whole device's policy, and still not stop this tool asking.
            if (
              approval.deviceId !== undefined &&
              options.alwaysAsk?.(approval.deviceId, approval.tool)
            ) {
              throw invalid("this tool must ask every time");
            }
            const device =
              approval.deviceId === undefined
                ? null
                : storage.devices.get(userId, approval.deviceId);
            if (!device) {
              throw invalid("only the device's owner can change its policy");
            }
            // H-66: a card raised because the place held a secret buys one call, never a
            // widened device. Approving it "always" would set `exec` (or `read`) to auto for
            // every command, and still ask here next time (H-66 review 1).
            if (
              options.recordedSource?.(
                {
                  userId: approval.userId,
                  tool: { name: approval.tool },
                  args: approval.args,
                  deviceId: approval.deviceId,
                },
                device,
              ) != null
            ) {
              throw invalid(
                "this place held a secret; it is approved one at a time",
              );
            }
            // The ask may be this bot's per-device approval mode tightening a device that
            // already allows the call untainted. "Always" would then widen the device for
            // every other bot and still not stop this one asking: refuse.
            if (
              approval.reason === "policy" &&
              decide(device.policy, approval.risk, false).decision === "allow"
            ) {
              throw invalid("this bot's approval settings ask every time");
            }
          }
          // The decision and the policy it widens are written together, or not at all.
          const settled = stream.commit((emit) => {
            const s = storage.approvals.resolve(owner, approval.id, {
              status: p.decision === "approve" ? "approved" : "denied",
              decidedBy: userId,
              decidedAt: now(),
              scope: always
                ? "always_device"
                : screenSession
                  ? "screen_session"
                  : "once",
            });
            if (!s) return null;
            emit(userId, {
              type: "approval.resolved",
              data: { approval: s },
            });
            // SB-07: a decision about a command that asks for root is in the log of the
            // person who made it and of the run it belonged to.
            if (approval.privileged) {
              auditPrivileged(
                approval,
                s.status === "approved" ? "approved" : "denied",
                userId,
              );
            }
            const device =
              always && approval.deviceId !== undefined
                ? storage.devices.get(userId, approval.deviceId)
                : null;
            if (device) {
              const risk = approval.risk;
              // Only that risk to auto. Never `autoWhenTainted`: a click on a card raised by a
              // possibly steered run must not switch off the taint check (review, 2026-10-10).
              const policy: DevicePolicy = {
                ...device.policy,
                [risk]: "auto",
              };
              writePolicy(emit, userId, device.id, policy);
              auditChange(userId, "policy.changed", {
                deviceId: device.id,
                approvalId: approval.id,
                detail: { via: "approval", risk },
              });
            }
            return s;
          });
          if (!settled) {
            return {
              status:
                storage.approvals.get(owner, approval.id)?.status ?? "expired",
            };
          }
          // OB-52: the click just proved a recent sign-in, and the decision committed. Hand
          // the config tool that dispatches this call the decider's session digest, once;
          // its handler's own step-up check then sees the same recent session. Without
          // this line the approved call would fail closed after the person approved it.
          //
          // Only when the decider is the run's own user: the config tool acts as that user
          // (INV-03), and `assertRecentAuth` checks a digest's recency, not whose it is. A
          // card a device's owner decides for someone else's run must never lend its
          // session to that run (OQ-01).
          if (settled.status === "approved" && stepUp && userId === owner) {
            const session = (conn.identity as ClientIdentity).session;
            if (session !== undefined) rememberStepUp(approval.callId, session);
          }
          // RA-25: the grant exists only once the decision committed. Its event and audit
          // row go in their own commit; if that fails, drop the grant (fail closed) rather
          // than let it run unannounced.
          if (settled.status === "approved" && screenGrant) {
            const { grant, evicted } = putScreenGrant(
              owner,
              screenGrant.deviceId,
              screenGrant.botId,
              screenGrant.conversationId,
            );
            try {
              stream.commit((emit) => {
                for (const gone of evicted) emitScreenGrant(emit, gone, null);
                emitScreenGrant(emit, grant, grant.expiresAt);
                auditScreenGranted(
                  grant,
                  approval,
                  userId,
                  storage.devices.getAccessible(owner, grant.deviceId),
                );
              });
            } catch (e) {
              screenGrants.delete(grant.key);
              logger.warn("a screen-control grant couldn't be announced", {
                error: e instanceof Error ? e.name : "unknown",
              });
            }
          }
          for (const w of [...(waiters.get(approval.id) ?? [])])
            w.settle(settled.status);
          return { status: settled.status };
        },

        "approvals.screenSessionEnd": (conn: ClientConnection, p) => {
          // RA-25: only the caller's own grants. Another user's device or conversation is
          // simply not theirs, so the answer is 0, never NotFound: nothing to learn there
          // (INV-04).
          const userId = conn.identity.userId;
          const ended: ScreenGrant[] = [];
          for (const [key, grant] of [...screenGrants]) {
            if (grant.userId !== userId || grant.deviceId !== p.deviceId) {
              continue;
            }
            if (
              p.conversationId !== undefined &&
              grant.conversationId !== p.conversationId
            ) {
              continue;
            }
            screenGrants.delete(key);
            if (grant.expiresAt > now()) ended.push(grant);
          }
          if (ended.length > 0) {
            try {
              stream.commit((emit) => {
                for (const grant of ended) {
                  emitScreenGrant(emit, grant, null);
                  auditScreenEnded(grant);
                }
              });
            } catch (e) {
              // The grants are already gone (fail closed); a missing notice is not worth
              // failing the stop, which the UI can show as ended from its own clock.
              logger.warn("a screen-control stop couldn't be announced", {
                error: e instanceof Error ? e.name : "unknown",
              });
            }
          }
          return { ended: ended.length };
        },

        "device.rename": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const current = storage.devices.get(userId, p.deviceId);
          if (!current || current.revokedAt !== undefined) throw notFound();
          const updated = stream.commit((emit) => {
            let nextName: string;
            let nextDefaultName: string | null;
            if (p.name === null) {
              // Strictly idempotent: restores the original defaultName captured on first
              // rename and never substitutes a changing OS hostname that would alter handles.
              nextName = current.defaultName ?? current.name;
              nextDefaultName = null;
            } else {
              const originalDefault = current.defaultName ?? current.name;
              nextName = p.name;
              nextDefaultName =
                nextName === originalDefault ? null : originalDefault;
            }
            const d = storage.devices.update(userId, current.id, {
              name: nextName,
              defaultName: nextDefaultName,
            });
            if (!d) throw notFound();
            emitDevice(emit, d);
            auditChange(userId, "device.renamed", {
              deviceId: d.id,
              detail: { via: "device.rename", reset: p.name === null },
            });
            return d;
          });
          return { device: updated };
        },

        "device.setPolicy": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const policy = "mode" in p ? approvalPolicy(p.mode) : p.policy;
          return {
            device: stream.commit((emit) => {
              const device = writePolicy(emit, userId, p.deviceId, policy);
              auditChange(userId, "policy.changed", {
                deviceId: device.id,
                detail: { via: "setPolicy", policy },
              });
              return device;
            }),
          };
        },

        "device.setBotOnly": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          // The device's owner, and nobody else: a shared device is its owner's to mark.
          if (!storage.devices.get(userId, p.deviceId)) throw notFound();
          const updated = stream.commit((emit) => {
            const d = storage.devices.update(userId, p.deviceId, {
              botOnly: p.botOnly ? true : null,
            });
            if (!d) throw notFound();
            emitDevice(emit, d);
            // What runs unasked on a device is an audited change (INV-20).
            auditChange(userId, "policy.changed", {
              deviceId: d.id,
              detail: { via: "device.setBotOnly", botOnly: p.botOnly },
            });
            return d;
          });
          return { device: updated };
        },

        "device.share": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const device = storage.devices.get(userId, p.deviceId);
          if (!device) throw notFound();
          const target = storage.users.get(p.targetUserId);
          if (p.targetUserId === userId || !target || target.disabled) {
            throw invalid(
              "targetUserId must be another active user of this Hub",
            );
          }
          const others = device.sharedWith.filter((u) => u !== p.targetUserId);
          if (p.shared && others.length >= LIMITS.list) {
            throw invalid("this device is shared with too many users");
          }
          const updated = stream.commit((emit) => {
            const d = storage.devices.update(userId, device.id, {
              sharedWith: p.shared ? [...others, p.targetUserId] : others,
            });
            if (!d) throw notFound();
            // Someone it was just unshared from hears nothing more about it.
            emitDevice(emit, d);
            auditChange(userId, "device.shared", {
              deviceId: d.id,
              detail: { targetUserId: p.targetUserId, shared: p.shared },
            });
            return d;
          });
          return { device: updated };
        },

        "user.setAvatar": (conn: ClientConnection, p) => {
          const user = storage.users.update(conn.identity.userId, {
            avatar: p.avatar,
          });
          if (!user) throw notFound();
          return { user };
        },

        "approval.settings.get": (conn: ClientConnection) => {
          const userId = conn.identity.userId;
          return approvalSettings(userId);
        },

        "approval.setBotDeviceMode": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          // Only the caller's own bot on a device they own: an override is read only for
          // the owner's own request on their own device (`isOwnerRequest`), and a shared
          // device runs under its owner's mode (OQ-01). Anything else is NotFound alike.
          const bot = storage.bots.getVisible(userId, p.botId);
          if (!bot || bot.userId !== userId) throw notFound();
          const device = storage.devices.get(userId, p.deviceId);
          if (!device || device.revokedAt !== undefined) throw notFound();
          stream.commit((emit) => {
            if (p.mode === null) {
              storage.botDeviceApprovalModes.clear(userId, bot.id, device.id);
            } else {
              storage.botDeviceApprovalModes.set(
                userId,
                bot.id,
                device.id,
                p.mode,
              );
            }
            emit(userId, {
              type: "approval.botDeviceMode.changed",
              data: { botId: bot.id, deviceId: device.id, mode: p.mode },
            });
            auditChange(userId, "mode.changed", {
              deviceId: device.id,
              botId: bot.id,
              detail: {
                via: "approval.setBotDeviceMode",
                mode: p.mode,
              },
            });
          });
          return {
            botId: bot.id,
            deviceId: device.id,
            mode: p.mode,
            overrides: approvalSettings(userId).overrides,
          };
        },

        "user.setApprovalMode": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          // All of it or none of it: a mode half applied leaves devices looser than chosen.
          return stream.commit((emit) => {
            const user = storage.users.update(userId, { approvalMode: p.mode });
            if (!user) throw notFound();
            // Security and Approvals (decisions.md 2026-12-16): every device the user owns
            // follows the new mode exactly, so no leftover risk-by-risk `ask` from the old
            // policy grid lingers. Only an explicit `deny` its owner set is kept.
            const preset = approvalPolicy(p.mode);
            const devices = storage.devices
              .list(userId)
              .map((d) =>
                writePolicy(emit, userId, d.id, keepDenies(d.policy, preset)),
              );
            emit(userId, {
              type: "user.approvalMode.changed",
              data: { mode: p.mode },
            });
            auditChange(userId, "mode.changed", {
              detail: { mode: p.mode },
            });
            return { user, devices };
          });
        },
      },
    },
  };

  return {
    authorize,
    cancelForConversation,
    /**
     * OB-92: what the policy says about a call right now, asking no one: the same verdict
     * `authorize` starts from (the device's or user's policy, tightened by the bot's live
     * preset and the run's ceiling, the bot's devices, a bot that is gone). The secure
     * card's terminal password honours a `deny` from it; the card itself is the person's
     * answer to an `ask`. Pass no terminal text in `args`: it would be classified as typed.
     */
    policyVerdict(call: CallToAuthorize): Verdict {
      return verdictFor(call).verdict;
    },
    /**
     * OB-52: consumes the proof a step-up approval click earned for this call: the decider's
     * recently signed-in session. Undefined when no click proved one, when it was already
     * consumed, or when it has gone stale; the config tool then fails closed.
     */
    takeStepUpSession(callId: ToolCallId): string | undefined {
      const proof = stepUpProofs.get(callId);
      if (!proof) return undefined;
      stepUpProofs.delete(callId);
      return now() - proof.at <= STEP_UP_PROOF_MS ? proof.digest : undefined;
    },
    alwaysAskFor,
    handler,
    policyForNewDevice,
    modeOf,
    /** Pending approvals with a call waiting on them, for tests and shutdown. */
    get pending() {
      let n = 0;
      for (const set of waiters.values()) n += set.size;
      return n;
    },
    /** Cancels every pending approval: their calls are refused. */
    close() {
      for (const [id, set] of [...waiters]) {
        for (const w of [...set]) close(w.userId, id, "cancelled");
      }
    },
  };
}

export type Approvals = ReturnType<typeof createApprovals>;
