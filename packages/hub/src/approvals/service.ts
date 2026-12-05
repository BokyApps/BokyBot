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
 * - **Smart's approval brain** judges tainted write/exec calls and destructive calls in Smart
 *   mode; it may let a call run (when safe or clearly pre-approved by the user's request) or
 *   escalate it to the human, never deny. Privileged calls (`sudo`), `alwaysAsk` cards,
 *   Manual mode, and Cautious bots still go directly to a person. It sees the run's recent
 *   conversation (RA-23): the user's last few messages and the bot's last reply, from that
 *   user's conversation only, clipped and fenced.
 */
import {
  type Approval,
  type ApprovalId,
  type ApprovalMode,
  approvalPolicy,
  type Bot,
  type BotId,
  type ConversationId,
  DEFAULT_APPROVAL_MODE,
  type Device,
  type DeviceId,
  type DevicePolicy,
  ErrorCode,
  hashArgs,
  LIMITS,
  type Message,
  type MessageId,
  newId,
  policyMode,
  RpcError,
  type Run,
  type RunId,
  type SafetyPreset,
  safetyPresetPolicy,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import { routineDescended } from "../agent/provenance.ts";
import { HUB_CARD_WRAPPER } from "../agent/runs/types.ts";
import type { ClientIdentity } from "../auth.ts";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { type CardRunRef, decideCardRunCall } from "../projects/card-run.ts";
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
import type { Judge, JudgeInput } from "./judge.ts";
import { decide, stricterVerdict, tighten, type Verdict } from "./policy.ts";
import { isPrivilegedCall, privilegedSummary } from "./privileged.ts";
import { effectiveCommandRisk } from "./shell-risk.ts";
import { createTerminalLines } from "./terminal-lines.ts";

/** How long a person has to answer before the call is refused. */
export const APPROVAL_TTL_MS = 5 * 60_000;
/**
 * How long a *card run's* approval waits (H-77, Sarel 2026-10-13): a card run may pause for
 * hours, and the owner may be away; still, it expires to deny. Chat's stays five minutes.
 */
export const CARD_APPROVAL_TTL_MS = 24 * 60 * 60_000;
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
/**
 * RA-23: how many of the run user's earlier messages the approval model is shown. The judge
 * clips each one; the count keeps a long chat from burying the request it judges.
 */
const CONTEXT_MESSAGES = 5;

/**
 * A YYYY-MM-DD date for a card, from the moment a secret was found. UTC, and said so: a
 * find late in the evening east of UTC would otherwise read as the next day (H-66 review 5),
 * and the Hub doesn't know the reader's timezone.
 */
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
  >;
  stream: Pick<EventStream, "commit" | "publish">;
  /** The approval model for Smart. Without one, every ask goes to a person. */
  judge?: Judge;
  /**
   * A call on this device that asks a person whatever the policy says, Yolo included: an MCP
   * server its owner set to `ask` (SEC-41), or GUI control (N-20). It never makes a denied
   * call ask.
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
   * `recordedAt`), or null. Such a call asks a person in every mode, YOLO included, and the
   * card says when; an unattended run (a routine, SEC-33) is refused with that reason. It
   * never makes a denied call ask. The device's owner decides it, like any ask (OQ-01).
   */
  recordedSource?: RecordedSourceProbe;
  /**
   * H-63: a Hub-side tool (one that runs on no device) that asks a person whatever the
   * policy says, Yolo included — the external secret-store write. It never makes a denied
   * call ask.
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
   * in memory, consumed once, and does not outlive `REAUTH_MS` because the digest's own
   * recency is checked again at dispatch.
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
    kind: "policy.changed" | "device.shared" | "mode.changed",
    fields: {
      deviceId?: DeviceId;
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

  /**
   * RA-25: one row per call a grant let through, so the log shows that a grant, not a
   * person, approved this click. The loop's dispatched-call row carries `grant_allowed`
   * as well (agent/loop.ts).
   */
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
    shutdown = false,
  ) => {
    stream.commit((emit) => {
      // H-77: a card run's approval outlives its process. A shutdown only releases the
      // waiting call; the row stays pending for the resumed run to rejoin. A run aborted
      // for any other reason (cancel, stop, deadline) and expiry still write through.
      if (shutdown && storage.approvals.get(userId, id)?.cardId !== undefined) {
        return;
      }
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
    });
    for (const w of [...(waiters.get(id) ?? [])]) w.settle(status);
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

  /**
   * OB-96: the bot is on Yolo (and so is every ceiling it runs under), it is the run's
   * user's own bot and not shared, and the call stays on that user's own device or is a
   * Hub tool. Then the bot acts as the user: the device's own policy no longer adds asks.
   * A card run keeps its card's rule, and a change to the bot's own power still goes to a
   * person (OB-52, `botConfigChange`).
   */
  const ownerYolo = (
    call: CallToAuthorize,
    device: Device | null,
    current: Bot | null,
  ): boolean => {
    const bot = current ?? call.bot;
    return (
      bot.safetyPreset === "full_access" &&
      (call.ceiling === undefined || call.ceiling === "full_access") &&
      bot.userId === call.userId &&
      bot.visibility !== "shared" &&
      (device === null || device.userId === call.userId) &&
      call.cardId === undefined &&
      call.botConfigChange !== "review"
    );
  };

  /**
   * OB-91: whether a Full access bot's root command may go to the Approval brain. Every
   * preset in force is `full_access`, and the device's (or the user's) policy is exactly
   * Smart or YOLO: a custom policy, changed risk by risk, keeps root a person's (Sol, #555).
   * A `terminal_send` never qualifies: its command is the session's whole typed line, and
   * the model would see only this call's keystrokes, not what Enter runs (Sol, #555).
   * Pure (no terminal-line tracking), so `authorize` re-checks it after the model answers.
   */
  const rootJudgeFor = (
    call: CallToAuthorize,
    policy: DevicePolicy,
    ownPreset: SafetyPreset | undefined,
  ): boolean => {
    const presets = [
      ...(ownPreset ? [ownPreset] : []),
      ...(call.ceiling ? [call.ceiling] : []),
    ];
    const mode = policyMode(policy);
    return (
      call.tool.name !== "terminal_send" &&
      presets.length > 0 &&
      presets.every((preset) => preset === "full_access") &&
      (mode === "smart" || mode === "yolo") &&
      call.botConfigChange !== "review"
    );
  };

  /** OB-91: the same check from storage as it is now, for the re-check after the model. */
  const rootJudgeNow = (call: CallToAuthorize): boolean => {
    const device = reachable(call);
    if (device === "unreachable") return false;
    const current = storage.bots.getVisible(call.userId, call.bot.id);
    if (!current && call.bot.userId !== call.userId) return false;
    const policy = device?.policy ?? approvalPolicy(modeOf(call.userId));
    return rootJudgeFor(
      call,
      policy,
      (current ? current.safetyPreset : call.bot.safetyPreset) ?? undefined,
    );
  };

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
  const verdictFor = (
    call: CallToAuthorize,
    inspectTerminal = true,
    classifyCommand = true,
  ) => {
    const device = reachable(call);
    // Whether this call asks for root on the host (SB-05), and the committed line state
    // for `terminal_send` (RA-19 / OB-90). Read-only here: state commits only on allow.
    const terminal = inspectTerminal
      ? terminalLines.inspect(
          { tool: call.tool.name, args: call.args },
          call.deviceId,
        )
      : null;
    const privileged = isPrivilegedCall(
      { tool: call.tool.name, args: call.args },
      terminal?.line,
    );
    const declaredRisk = call.declaredRisk ?? call.risk;
    // OB-90: the Hub classifies shell/terminal/app commands conservatively from the actual
    // command line (for `terminal_send`, at submission against the committed line state),
    // never lowering `call.risk`. Only `cardRun` may opt out for Hub-generated wrappers
    // carrying the unforgeable `HUB_CARD_WRAPPER` marker; `authorize()` always classifies.
    const risk = classifyCommand
      ? effectiveCommandRisk(
          { tool: call.tool.name, args: call.args },
          call.risk,
          terminal
            ? {
                submitted: terminal.submitted,
                line: terminal.submittedLine,
                reliable: terminal.reliable,
              }
            : undefined,
        )
      : call.risk;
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
      };
    }
    const policy = device?.policy ?? approvalPolicy(modeOf(call.userId));
    // DA-08: a bot's tool-safety preset is a ceiling, not a grant. Tighten it onto the
    // current policy so it can make a call ask where the device would have run it, and
    // can never loosen what the device's owner set by hand (H-13).
    // The preset is re-read per call, so the owner's change takes effect mid-run (review
    // #5); a bot that is gone keeps the preset the run started with rather than dropping it.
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
      };
    }
    // HA-01: the harness's own Auto mode decided this call needs a person. Not another
    // layer: no device policy, no taint rule and no Approval brain, only the person.
    if (call.harnessAsked) {
      return {
        device,
        verdict: {
          decision: "ask" as const,
          reason: call.tainted ? ("tainted" as const) : ("policy" as const),
          judge: false,
        },
        granted: false,
        dispatched: undefined,
        sourceAt: undefined,
        privileged,
        terminalLine,
        terminal,
        risk,
      };
    }
    const ownPreset = current ? current.safetyPreset : call.bot.safetyPreset;
    const presets = [
      ...(ownPreset ? [ownPreset] : []),
      ...(call.ceiling ? [call.ceiling] : []),
    ];
    // OB-96 (Sarel 2026-11-27: "If I give bots full system access, they should have the
    // same permissions as me … without begging for approvals"): Yolo on the user's own bot,
    // on the user's own device (or a Hub tool), is the user's own say-so, not a ceiling.
    const yolo = ownerYolo(call, device, current);
    let effective = yolo ? approvalPolicy("yolo") : policy;
    if (!yolo) {
      for (const preset of presets) {
        effective = tighten(effective, safetyPresetPolicy(preset));
      }
    }
    // OB-23 (Sarel 2026-11-05): a runtime's native write and exec follow the approval mode,
    // like any other call; the run's taint (loop.ts) still sends a tainted one to Smart's
    // judge or a person (INV-10). A native read outside the bot's roots still asks in every
    // mode (DF-34): the runtime's own Read runs outside its OS sandbox, so this is the only
    // thing holding it to the bot's folders.
    // OB-96: a Full access bot on Yolo reads the whole host anyway, so its runtime's
    // native read is no different.
    if (
      call.runtime &&
      !call.runtime.readInsideRoots &&
      effective.read === "auto" &&
      !(yolo && (current ?? call.bot).sandbox.mode === "host")
    )
      effective = { ...effective, read: "ask" };
    // OB-68: a bot-profile change on the owner's own primary bot chat run ignores taint
    // that came only from reading the owner's own configuration (the loop decided, never a
    // peer). A policy or mode that asks by itself still asks, and a change after outside
    // content goes to a person; Smart's model is never asked about one.
    const tainted = call.tainted && call.botConfigChange !== "trusted";
    let verdict = decide(effective, risk, tainted);
    // OB-90: when command classification promotes a call's risk (e.g. `exec` -> `destructive`),
    // evaluate policy for both the declared risk and the promoted risk and enforce the stricter
    // verdict so promotion can never weaken an owner's device policy (`exec: deny` +
    // `destructive: auto`, or a human-only `exec: ask`).
    if (declaredRisk !== risk) {
      verdict = stricterVerdict(
        decide(effective, declaredRisk, tainted),
        verdict,
      );
    }
    // BE-01: a run started by mail has nobody live to watch it, so every write asks its
    // owner in the mail's topic — even in YOLO, and without the approval model deciding.
    // A deny stays a deny: this only turns an allow into an ask, never opens a door.
    if (
      call.emailRun === true &&
      (risk === "write" || declaredRisk === "write") &&
      verdict.decision !== "deny"
    ) {
      verdict = {
        decision: "ask",
        reason: tainted ? ("tainted" as const) : ("policy" as const),
        judge: false,
      };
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
    if (verdict.decision === "deny")
      return {
        device,
        verdict,
        granted: false,
        dispatched,
        sourceAt: undefined,
        privileged,
        terminalLine,
        terminal,
        risk,
      };
    const sourceAt = options.recordedSource?.(call, device) ?? undefined;
    // RD-05: the `desktop` tool's `ask_person` asks no approval of its own — RD-01's
    // exemption for the browser's, carried over. The person is already being asked on
    // the hand-off card, and the loop sends the call as a read; an approval here would
    // be a second prompt for the same act. Every other desktop action keeps the
    // screen-tool rule unchanged.
    const asksThePersonItself =
      call.tool.name === "desktop" && call.args.action === "ask_person";
    const forced =
      sourceAt !== undefined ||
      (!asksThePersonItself &&
        (device
          ? options.alwaysAsk?.(device.id, call.tool.name) &&
            // OB-96: screen control is the owner's own on a Yolo bot. An MCP server's
            // always-ask tool and a recorded secret place still ask.
            !(yolo && options.screenTool?.(call.tool.name) === true)
          : options.alwaysAskTool?.(call.tool.name)));
    if (forced) {
      // A person, not the approval model, in every mode: the owner asked to see every call
      // of this MCP server (SEC-41) or of this Hub tool (H-63), or this place held a
      // secret (H-66).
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
        run !== null &&
        run.trigger !== "routine" &&
        run.routineId === undefined &&
        current !== null &&
        !routineDescended(storage.runs, call.userId, run) &&
        screenGrantFor(call, run.conversationId) !== undefined;
      if (granted) {
        return {
          device,
          verdict: { decision: "allow" as const },
          granted: true,
          dispatched,
          sourceAt,
          privileged,
          terminalLine,
          terminal,
          risk,
        };
      }
      return {
        device,
        verdict: {
          decision: "ask" as const,
          // A tainted run's card says so (PR-24), also when the tool always asks (a
          // `change_power` widening, an external secret write) and the mode alone would
          // not have.
          reason: tainted ? ("tainted" as const) : ("policy" as const),
          judge: false,
        },
        granted: false,
        dispatched,
        sourceAt,
        privileged,
        terminalLine,
        terminal,
        risk,
      };
    }
    // SB-05 (T4.25): a command that asks for root on the host is its own risk. It asks a
    // person every time on every device but a bot-only one — also in YOLO — and the
    // approval model never decides it. On a bot-only device the privileged part runs
    // unasked: the device's own policy still decides the call (so a tainted run still asks,
    // INV-10), and it is the device's owner alone who gets that (INV-24).
    //
    // OB-91 (Sarel 2026-11-25: "If a bot has full system permissions (like SysAdmin does),
    // it needs to run sudo stuff if it aligns with my request"): the one exception is a bot
    // on the Full access preset — its own and any ceiling it runs under — on a device in
    // Smart or YOLO. There the Approval brain may approve the root command, one call at a
    // time, and only for the user's own request on their own device (`authorize`).
    // Anything it doubts, and every other bot, still asks a person.
    const rootJudge = rootJudgeFor(call, policy, ownPreset ?? undefined);
    if (privileged) {
      // OB-96: a Yolo bot of the device's own owner runs root as that owner would, like a
      // bot-only device: sudo still wants its password (the secure card, OB-92).
      if (!yolo && !botOnlyFor(device, call.userId)) {
        return {
          device,
          verdict: {
            decision: "ask" as const,
            // A tainted run's card says what tainted it (PR-24), also where the policy
            // alone (YOLO) would not have asked.
            reason: tainted ? ("tainted" as const) : ("policy" as const),
            judge: rootJudge && (verdict.decision !== "ask" || verdict.judge),
          },
          granted: false,
          dispatched,
          sourceAt,
          privileged,
          terminalLine,
          terminal,
          risk,
        };
      }
      if (verdict.decision === "ask" && verdict.judge && !rootJudge) {
        // The approval model never decides a privileged call but a Full access bot's
        // (OB-91): a person does.
        return {
          device,
          verdict: { ...verdict, judge: false },
          granted: false,
          dispatched,
          sourceAt,
          privileged,
          terminalLine,
          terminal,
          risk,
        };
      }
    }
    return {
      device,
      verdict,
      granted: false,
      dispatched,
      sourceAt,
      privileged,
      terminalLine,
      terminal,
      risk,
    };
  };

  /**
   * SB-07: a privileged command that ran unasked, on a bot-only device (SB-05), or that the
   * Approval brain approved for a Full access bot (OB-91, `by: "model"`). The row
   * says that root was asked for and where it ran; the command itself is not written.
   */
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

  /**
   * RA-23: the run's recent conversation, for the approval model's context. Only the run
   * user's own messages in the run's own conversation, before the trigger message: a
   * device shared with them or a forwarded order never widens what a member can see
   * (INV-04). Anything that fails means the judge runs without context, never that the
   * call fails.
   */
  /**
   * OB-88: only a message authored directly by the user in chat counts as a user request
   * (never a hand-off/order `system` task, an assistant reply, a divider, an email, or a
   * bot-requested message).
   */
  const isUserAuthoredMessage = (m: Message): boolean =>
    m.role === "user" &&
    m.requestedBy === undefined &&
    m.email === undefined &&
    m.boundary === undefined &&
    m.runId === undefined;

  /**
   * OB-91: whether a user message landed in the conversation after the run's trigger (a
   * steer, or one queued for the next turn). Reading fails closed: true.
   */
  const userWroteSince = (
    userId: UserId,
    conversationId: ConversationId,
    triggerId: MessageId,
  ): boolean => {
    try {
      const messages = storage.messages.listByConversation(
        userId,
        conversationId,
        { limit: 200 },
      );
      const at = messages.findIndex((m) => m.id === triggerId);
      if (at === -1) return true;
      return messages.slice(at + 1).some((m) => m.role === "user");
    } catch {
      return true;
    }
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

  async function authorize(call: CallToAuthorize): Promise<Authorization> {
    const { userId } = call;
    // A tool that asks a person itself is never asked about twice (H-62): `alwaysAskFor`
    // re-checks this device's policy and asks its owner before the value moves. It is
    // passed through only as the Hub tool it is — no device and not targetable — so a
    // caller can't borrow the name to skip the policy on a device (H-62 review).
    if (
      ALWAYS_ASKS_ITSELF.has(call.tool.name) &&
      call.deviceId === undefined &&
      !call.tool.targetable
    ) {
      return { decision: "allow" };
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
    // SB-05 + SB-07: on a device the owner marked bot-only, a command that asks for root
    // runs unasked. Nobody answered anything, but the owner still reads in their log that
    // it ran, and where.
    if (privileged && verdict.decision === "allow") {
      auditPrivilegedAuto(call, device);
    }
    // RA-25: a live grant let this GUI call through, not a person. The log says so, and the
    // loop's own tool.call row carries `grant_allowed` too.
    if (granted) {
      auditScreenUsed(call, device);
      commitTerminal(call);
      return { decision: "allow", via: "grant" };
    }
    if (verdict.decision !== "ask") {
      if (verdict.decision === "allow") commitTerminal(call);
      return verdict;
    }
    // SEC-33: a scheduled run never auto-approves an ask, neither by a person who isn't
    // watching nor by Smart's model. It is refused, and the run's answer says what it couldn't do.
    if (call.unattended) {
      // H-66 review 7: on a device someone else owns, the date is the owner's to see. The
      // member's run gets the same generic reason a run with no recorded place gets, so it
      // learns neither that a secret was found there nor when (INV-04).
      const ownDevice = device === null || device.userId === userId;
      return {
        decision: "deny",
        reason:
          sourceAt !== undefined && ownDevice
            ? `this place held a secret on ${isoDate(sourceAt)}; a routine runs unattended and can't ask for approval`
            : "a routine runs unattended and can't ask for approval; ask for this in a conversation instead",
      };
    }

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
    // OB-88: only the user's own interactive request can pre-approve a destructive call,
    // and a destructive call on another user's shared device stays human-only so the
    // device owner decides (T5.08). OB-90: a destructive non-root `terminal_send` goes to
    // the Smart judge only when submitted with a reliable reconstructed line; ambiguous
    // submissions (cursor/edit/history sequences, continuations, truncation) stay human-only.
    const skipJudgeForDestructive =
      risk === "destructive" &&
      ((call.tool.name === "terminal_send" &&
        (!terminal?.submitted || !terminal.reliable)) ||
        !userTriggered ||
        (device !== null && device.userId !== userId));
    // OB-91: a root command is the model's to approve only for the user's own request in
    // chat, on a device the user owns (INV-24: root is the device owner's alone).
    // A message the user sent after the request (a steer: "leave it running") may take the
    // consent back, and the judge reads only the request and what came before it, so a root
    // command then goes to a person (Sol, #555).
    const skipJudgeForPrivileged =
      privileged &&
      (!userTriggered ||
        device === null ||
        device.userId !== userId ||
        userWroteSince(userId, run.conversationId, triggerMessage.id));

    if (
      verdict.judge &&
      options.judge &&
      !skipJudgeForDestructive &&
      !skipJudgeForPrivileged
    ) {
      const request = userTriggered ? triggerMessage.text : "";
      const context = judgeContext(userId, run);
      let judged: "allow" | "escalate" | null = null;
      try {
        judged = await options.judge({
          userId,
          bot: call.bot,
          request,
          tool: call.tool.name,
          risk,
          deviceName,
          args:
            call.tool.name === "terminal_send" &&
            terminal?.submitted &&
            terminal.submittedLine !== ""
              ? { ...call.args, line: terminal.submittedLine }
              : call.args,
          taintSources: run.taintSources ?? [],
          ...(privileged ? { privileged: true } : {}),
          ...(context ? { context } : {}),
          signal: call.signal,
        });
      } catch (e) {
        logger.warn("the approval model failed", {
          runId: call.runId,
          error: e instanceof Error ? e.name : "unknown",
        });
      }
      if (call.signal.aborted) {
        return { decision: "deny", reason: "the run ended" };
      }
      // OB-91: the owner may have switched the device to Manual, or the bot off Full
      // access, while the model was thinking; root then goes to a person (Sol, #555).
      // A steer the user sent while it was thinking may take the consent back, too.
      if (
        judged === "allow" &&
        privileged &&
        (!rootJudgeNow(call) ||
          (triggerMessage !== null &&
            userWroteSince(userId, run.conversationId, triggerMessage.id)))
      ) {
        judged = null;
      }
      if (
        judged === "allow" &&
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
      if (judged === "allow") {
        // SB-07: a root command the model approved is in the owner's log, as one a
        // person approved is.
        if (privileged) auditPrivilegedAuto(call, device, "model");
        commitTerminal(call);
        return { decision: "allow", via: "model" };
      }
      if (judged === "escalate") {
        // RA-23: a card every time is what the person complained about; the log says which
        // call the model doubted, never its arguments or the request (they may hold secrets).
        logger.info("the approval model escalated", {
          runId: call.runId,
          tool: call.tool.name,
        });
      }
    }
    return ask(
      // The pending call keeps the risk it was declared with, so the recheck when the
      // person answers still applies, say, a new `exec: deny` (Sol's re-check of #558).
      risk === call.risk
        ? call
        : { ...call, risk, declaredRisk: call.declaredRisk ?? call.risk },
      run.conversationId,
      device,
      verdict.reason,
      sourceAt,
      privileged,
      terminalLine,
      undefined,
      terminal?.version,
    );
  }

  /**
   * H-67: a card run's call. The card run's rule (projects/card-run.ts) decides, and the
   * approvals service carries it out:
   *
   * - The card's own pinned call runs without asking — a write, an exec, or a read the
   *   device allows — in Manual, in Smart and in YOLO alike, although the run is tainted
   *   (INV-10; Sarel 2026-10-13, `decisions.md`).
   * - Anything else asks the owner: a call with another `cwd`, `network: true` or another
   *   image, and every destructive call. Never Smart's model, never YOLO.
   * - A device folder (H-73) never gets that grant: the sandbox's auto-approve is for the
   *   sandbox (Sarel 2026-10-13), so a card run whose folder is on the owner's device
   *   follows that device's own policy instead (device-folder.ts).
   * - The approval is bound to the card run's own card, so it waits 24 hours rather than
   *   chat's five minutes, survives a Hub restart, and a resumed run claims it once
   *   (H-77).
   *
   * The card run is tainted from its first call (INV-10): the caller can't say otherwise,
   * so the policy is read as if it were.
   */
  async function cardRun(
    call: CallToAuthorize,
    ref: CardRunRef,
    onAsk?: (approvalId: ApprovalId) => void,
  ): Promise<Authorization> {
    // The card run's own card and its own taint, whatever the caller passed: the approval
    // waits 24 hours rather than chat's five minutes and is bound to that card (H-77),
    // and the run is tainted from its first call (INV-10). OB-68's exemption is never a
    // card run's, so the caller's flag does not travel.
    const { botConfigChange: _notACardRun, ...caller } = call;
    const cardCall: CallToAuthorize = {
      ...caller,
      cardId: ref.cardId,
      tainted: true,
    };
    // OB-90: only Hub-generated card wrappers (`card_read`, `card_write`, `card_git`, marked
    // with the unforgeable `HUB_CARD_WRAPPER` symbol in `projects/card-tools.ts`) skip
    // re-classifying the generated shell command. `card_exec` and any unmarked call are
    // always classified.
    const hubWrapper = cardCall[HUB_CARD_WRAPPER];
    const classifyCardCommand =
      hubWrapper !== "card_read" &&
      hubWrapper !== "card_write" &&
      hubWrapper !== "card_git";
    const {
      device,
      verdict,
      dispatched,
      sourceAt,
      privileged,
      terminalLine,
      terminal,
      risk,
    } = verdictFor(cardCall, true, classifyCardCommand);
    // The card run's rule, in one place (card-run.ts): the card's own pinned call runs
    // unasked in the sandbox, a device folder follows its device's own policy, a call that
    // is not the card's own asks the owner, and a risk the owner denied — of the kind of
    // call the model made or of the risk the node is told to carry — stays denied (INV-12).
    let decided = decideCardRunCall({
      verdict,
      ...(dispatched ? { dispatchedVerdict: dispatched } : {}),
      risk,
      args: cardCall.args,
      ref,
    });
    // H-66: a place that held a secret asks a person in every mode, YOLO included, so
    // even the card's own pinned call asks when it reaches one.
    if (decided.decision === "allow" && sourceAt !== undefined) {
      decided = { decision: "needs-you", reason: "policy" };
    }
    if (decided.decision === "allow") {
      commitTerminal(cardCall);
      return { decision: "allow" };
    }
    if (decided.decision === "deny") {
      return { decision: "deny", reason: decided.reason };
    }
    const run = storage.runs.get(cardCall.userId, cardCall.runId);
    if (!run) return { decision: "deny", reason: "the run ended" };
    // `ask`, never the judge: a card run's ask goes to the owner.
    return ask(
      risk === cardCall.risk ? cardCall : { ...cardCall, risk },
      run.conversationId,
      device,
      decided.reason,
      undefined,
      privileged,
      terminalLine,
      onAsk,
      terminal?.version,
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
    /** H-67: told the approval's id once the call waits on it (the card goes Blocked). */
    onAsk?: (approvalId: ApprovalId) => void,
    /** OB-90: committed terminal state version this approval is bound to. */
    expectedTerminalVersion?: number,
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
    // H-77: a card run that resumes after a restart re-asks for the call it was waiting on,
    // under the same run and call id. It meets the approval it raised, which stays bound to
    // what it showed (INV-13): other arguments or another device are refused, not re-asked.
    const prior = call.cardId
      ? storage.approvals.forCall(userId, runId, call.callId)
      : null;
    if (prior) {
      if (
        prior.cardId !== call.cardId ||
        prior.argsHash !== argsHash ||
        prior.deviceId !== device?.id
      ) {
        return {
          decision: "deny",
          reason: "the call changed since it was asked about",
          approvalId: prior.id,
        };
      }
      if (prior.status !== "pending") {
        return decided(call, prior.id, prior.status);
      }
      if (at >= prior.expiresAt) {
        close(userId, prior.id, "expired");
        return decided(call, prior.id, "expired");
      }
    }
    const approval =
      prior ??
      stream.commit((emit) => {
        const created = storage.approvals.create(userId, {
          id: newId("approval"),
          runId,
          conversationId,
          callId: call.callId,
          ...(decider !== userId ? { deciderId: decider } : {}),
          ...(device ? { deviceId: device.id } : {}),
          ...(call.cardId ? { cardId: call.cardId } : {}),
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
          status: "pending",
          createdAt: at,
          // A card run's wait is 24 hours, not chat's five minutes (H-77).
          expiresAt: at + (call.cardId ? CARD_APPROVAL_TTL_MS : ttlMs),
        });
        emit(decider, {
          type: "approval.requested",
          data: { approval: created },
        });
        return created;
      });
    pendingPerRun.set(runId, (pendingPerRun.get(runId) ?? 0) + 1);
    setRunStatus(userId, runId, "running", "awaiting_approval");
    onAsk?.(approval.id);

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
      // A card run's approval outlives its process, so it is claimed: one call, once, even
      // when a resumed run asks again (H-77, INV-13).
      const at = now();
      if (
        call.cardId &&
        !storage.approvals.claim(call.userId, approvalId, at)
      ) {
        // claim also refuses once expires_at passes: say which (review #125).
        const expiresAt = storage.approvals.get(
          call.userId,
          approvalId,
        )?.expiresAt;
        return {
          decision: "deny",
          reason:
            expiresAt === undefined || at >= expiresAt
              ? "nobody approved it in time"
              : "that approval was already used",
          approvalId,
        };
      }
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
      const hubWrapper = call[HUB_CARD_WRAPPER];
      const recheckClassify =
        call.cardId === undefined ||
        (hubWrapper !== "card_read" &&
          hubWrapper !== "card_write" &&
          hubWrapper !== "card_git");
      const current = verdictFor(call, false, recheckClassify).verdict;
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
      emit(u, { type: "device.updated", data: { device } });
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
          // A card run's approval survives a restart (H-77): the resumed run claims the
          // decision recorded here, so it may have no waiter yet. A chat approval with no
          // waiter belongs to a run that died: nothing may act on it.
          const kept =
            (waiters.get(approval.id)?.size ?? 0) > 0 ||
            approval.cardId !== undefined;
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
          // device can carry it, and only as an approval: a denial or a card run's
          // unattended approval never gets one.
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
            if (approval.cardId !== undefined) {
              throw invalid(
                "a card run's screen approval is approved one at a time",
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
            // DA-08 (review #2): the ask may be this bot's own safety preset tightening a
            // device that already allows the call untainted. "Always" would then widen the
            // device for every other bot and still not stop this one asking: refuse, as for
            // an always-ask server above.
            if (
              approval.reason === "policy" &&
              decide(device.policy, approval.risk, false).decision === "allow"
            ) {
              throw invalid("this bot's safety preset asks every time");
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

        "user.setApprovalMode": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          // All of it or none of it: a mode half applied leaves devices looser than chosen.
          return stream.commit((emit) => {
            const user = storage.users.update(userId, { approvalMode: p.mode });
            if (!user) throw notFound();
            const preset = approvalPolicy(p.mode);
            // A device still on a mode follows the new one; one its owner set risk by risk
            // (to deny, say) is only ever tightened by it (review, 2026-10-10).
            const devices = storage.devices
              .list(userId)
              .map((d) =>
                writePolicy(
                  emit,
                  userId,
                  d.id,
                  policyMode(d.policy) === "custom"
                    ? tighten(d.policy, preset)
                    : preset,
                ),
              );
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
     * H-67: the card run's `authorize` hook. The card run's own rule decides what runs
     * without asking; everything else asks the owner (never Smart's model).
     */
    cardRun,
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
    /**
     * Asks a person about a call whatever the mode says, YOLO included, and never Smart's
     * model (H-62's device-file write: a vault value leaving the Hub for a node,
     * decisions.md 2026-10-11; SV-11's first use of a key on a site, which has no device).
     * It never makes a denied call ask: the device's policy and the bot's devices still
     * refuse first. The card shows `call.args`, so they must never hold the value.
     */
    async alwaysAskFor(call: CallToAuthorize): Promise<Authorization> {
      const { device, verdict } = verdictFor(call);
      if (verdict.decision === "deny") return verdict;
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
        call,
        run.conversationId,
        device,
        call.tainted ? "tainted" : "policy",
      );
    },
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
        for (const w of [...set]) close(w.userId, id, "cancelled", true);
      }
    },
  };
}

export type Approvals = ReturnType<typeof createApprovals>;
