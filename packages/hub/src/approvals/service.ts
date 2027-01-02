/**
 * Device policies and approvals (H-13): `authorize` gate for agent tool calls,
 * plus client RPC handlers for `approval.*`, `device.*`, and `user.setApprovalMode`.
 */
import {
  APPROVAL_NEEDS_CHECK_LEAD,
  type Approval,
  type ApprovalId,
  type ApprovalMode,
  type ApprovalScope,
  approvalPolicy,
  type Bot,
  type BotId,
  type BotPermissionGrant,
  type ConversationId,
  DEFAULT_APPROVAL_MODE,
  DEVICE_SHARE_LIMITS,
  type Device,
  type DeviceId,
  type DevicePolicy,
  type DeviceShare,
  type DeviceShareView,
  deviceShareFolderRefusal,
  ErrorCode,
  type GitAccountId,
  hashArgs,
  isToolAllowedByDeviceShare,
  newId,
  normalizeDeviceShareFolder,
  RpcError,
  type Run,
  type RunId,
  type TaskId,
  type TaskState,
  type ToolCallId,
  type ToolName,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import {
  clearRunTaintProvenance,
  hasRunWrittenFiles,
  isRoutineOriginatedRun,
  isRunExternallyTainted,
} from "../agent/provenance.ts";
import type { ClientIdentity } from "../auth.ts";
import {
  inheritedDevice,
  inheritedDeviceScope,
  narrowerInheritedScope,
} from "../bots/inherited-devices.ts";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { SECRET_WRITE_FILE_TOOL } from "../secrets/use.ts";
import type { Storage } from "../storage/index.ts";
import {
  permissionGrantTargetKey,
  type RemovedRepoGrant,
  repoTargetKey,
  widerRepoPermission,
} from "../storage/permission-grants.ts";
import type { Emit, EventStream } from "../stream/index.ts";
import {
  VAULT_FILL_CARD_TOOL,
  VAULT_FILL_TOTP_TOOL,
  VAULT_PASSKEY_REGISTER_TOOL,
  VAULT_PASSKEY_SIGN_IN_TOOL,
  VAULT_RUN_TOOL,
  VAULT_SIGN_IN_TOOL,
  VAULT_SSH_TOOL,
} from "../vault-items/names.ts";
import {
  isOwnerRequest,
  NON_OWNER_MODE_CEILING,
  resolveEffectiveApprovalMode,
  stricterMode,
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
import { isFastLocalWorkspaceAllowed } from "./local-workspace.ts";
import {
  cleanJustification,
  isForbiddenJitTool,
  permissionGrantArgs,
  permissionGrantSummary,
  REQUEST_PERMISSION_TOOL,
} from "./permission-policy.ts";
import {
  approvalTier,
  decide,
  keepDenies,
  stricterVerdict,
  type Verdict,
} from "./policy.ts";
import {
  formatVaultSshTarget,
  isPrivilegedCall,
  privilegedSummary,
  vaultSshSummary,
} from "./privileged.ts";
import { effectiveCommandRisk } from "./shell-risk.ts";
import { createTerminalLines } from "./terminal-lines.ts";
import {
  createJudgeVerdictCache,
  type JudgeCacheKeyInput,
} from "./verdict-cache.ts";

export const APPROVAL_TTL_MS = 5 * 60_000;
export const MAX_PENDING_PER_RUN = 8;
export const MAX_DENIALS_PER_RUN = 3;
export const SCREEN_SESSION_MS = 10 * 60_000;
export const MAX_SCREEN_SESSIONS_PER_USER = 64;

const CONTEXT_MESSAGES = 5;
const STEP_UP_PROOF_MS = 60_000;

const isoDate = (at: number): string =>
  `${new Date(at).toISOString().slice(0, 10)} (UTC)`;

type RecordedSourceProbe = (
  call: {
    userId: UserId;
    tool: { name: string };
    args: Record<string, unknown>;
    deviceId: DeviceId | undefined;
  },
  device: Device | null,
) => number | null;

/** Tools that ask a person directly per-device via their own Hub handler (H-62, SV-05/06). */
const ALWAYS_ASKS_ITSELF = new Set<string>([
  REQUEST_PERMISSION_TOOL,
  SECRET_WRITE_FILE_TOOL,
  VAULT_RUN_TOOL,
  VAULT_SIGN_IN_TOOL,
  VAULT_FILL_TOTP_TOOL,
  VAULT_PASSKEY_REGISTER_TOOL,
  VAULT_PASSKEY_SIGN_IN_TOOL,
  VAULT_FILL_CARD_TOOL,
]);

export interface PermissionRequestInput {
  userId: UserId;
  bot: Bot;
  runId: RunId;
  conversationId: ConversationId;
  callId: ToolCallId;
  grant: BotPermissionGrant;
  tainted: boolean;
  taintSources?: readonly TrustSource[] | undefined;
  signal: AbortSignal;
}

export type PermissionRequestResult =
  | {
      decision: "allow";
      scope: "already" | "permanent" | "task";
      approvalId?: ApprovalId;
    }
  | { decision: "deny"; reason: string; approvalId?: ApprovalId };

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
  > &
    Partial<Pick<Storage, "permissionGrants" | "runtimeSettings" | "rooms">>;
  stream: Pick<EventStream, "commit" | "publish">;
  judge?: Judge;
  judgeModelId?: (input: {
    userId: UserId;
    bot: Bot;
  }) => string | null | undefined;
  isOwner?: (userId: UserId) => boolean;
  grantPermission?: (
    emit: Emit,
    userId: UserId,
    botId: BotId,
    grant: BotPermissionGrant,
  ) => Bot | null;
  isToolValid?: (userId: UserId, tool: string) => boolean;
  hasGitAccount?: (userId: UserId, accountId: GitAccountId) => boolean;
  getTask?: (userId: UserId, taskId: TaskId) => { state: TaskState } | null;
  taskForConversation?: (
    userId: UserId,
    conversationId: ConversationId,
  ) => {
    id: TaskId;
    state?: TaskState | undefined;
    prompt?: string | undefined;
    sourceConversationId?: ConversationId | undefined;
  } | null;
  onRemovedRepoGrants?: (removed: readonly RemovedRepoGrant[]) => void;
  /** Invoked whenever an active screen_session grant is ended or evicted so live preview stops immediately. */
  onScreenSessionEnded?: (grant: {
    userId: UserId;
    deviceId: DeviceId;
    conversationId: ConversationId;
  }) => void;
  alwaysAsk?: (deviceId: DeviceId, tool: string) => boolean;
  screenTool?: (tool: string) => boolean;
  /**
   * Tools covered by an active 10-minute computer-use `screen_session` grant
   * (e.g. `gui_*`, `desktop`, and `app_open`). Defaults to `screenTool`.
   */
  screenSessionTool?: (tool: string) => boolean;
  recordedSource?: RecordedSourceProbe;
  alwaysAskTool?: (tool: string) => boolean;
  stepUpCall?: (
    userId: UserId,
    call: { tool: string; args: Record<string, unknown> },
  ) => boolean;
  stepUp?: (conn: ClientConnection) => void;
  logger: Logger;
  ttlMs?: number;
  now?: () => number;
}

interface Waiter {
  userId: UserId;
  runId: RunId;
  settle: (status: Approval["status"], scope?: ApprovalScope) => void;
}

interface ScreenGrant {
  key: string;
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
  const waiters = new Map<ApprovalId, Set<Waiter>>();
  const pendingPerRun = new Map<RunId, number>();
  const inFlightPermissionAsks = new Map<
    string,
    Promise<PermissionRequestResult>
  >();
  const deniedPermissionKeys = new Set<string>();
  const terminalLines = createTerminalLines();
  const screenGrants = new Map<string, ScreenGrant>();
  const stepUpProofs = new Map<ToolCallId, { digest: string; at: number }>();
  const judgeCache = createJudgeVerdictCache({ now });

  const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
  const invalid = (why: string) => new RpcError(ErrorCode.InvalidParams, why);
  const isOwnerUser = (userId: UserId): boolean =>
    options.isOwner
      ? options.isOwner(userId)
      : storage.users.get(userId)?.role === "owner";
  const deciderOf = (a: Approval): UserId => a.deciderId ?? a.userId;
  const modeOf = (userId: UserId): ApprovalMode =>
    storage.users.get(userId)?.approvalMode ?? DEFAULT_APPROVAL_MODE;
  const policyForNewDevice = (userId: UserId): DevicePolicy =>
    approvalPolicy(modeOf(userId));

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

  const isScreenSessionTool = (tool: string): boolean =>
    options.screenSessionTool?.(tool) === true ||
    options.screenTool?.(tool) === true;

  const linkedConversationIds = (
    userId: UserId,
    conversationId: ConversationId,
  ): ConversationId[] => {
    const ids: ConversationId[] = [conversationId];
    const task = options.taskForConversation?.(userId, conversationId);
    if (
      task?.sourceConversationId !== undefined &&
      task.sourceConversationId !== conversationId
    ) {
      ids.push(task.sourceConversationId);
    }
    return ids;
  };

  const onScreenSessionEndedListeners = new Set<
    (grant: {
      userId: UserId;
      deviceId: DeviceId;
      conversationId: ConversationId;
    }) => void
  >();
  if (options.onScreenSessionEnded) {
    onScreenSessionEndedListeners.add(options.onScreenSessionEnded);
  }
  const notifyScreenSessionEnded = (grant: ScreenGrant): void => {
    for (const cb of onScreenSessionEndedListeners) {
      try {
        cb({
          userId: grant.userId,
          deviceId: grant.deviceId,
          conversationId: grant.conversationId,
        });
      } catch {
        // Listener errors must never block approval settlement or teardown.
      }
    }
  };

  const screenGrantFor = (
    call: CallToAuthorize,
    conversationId: ConversationId,
  ): ScreenGrant | undefined => {
    if (call.deviceId === undefined) return undefined;
    for (const cid of linkedConversationIds(call.userId, conversationId)) {
      const key = screenGrantKey(call.userId, call.deviceId, call.bot.id, cid);
      const grant = screenGrants.get(key);
      if (!grant) continue;
      if (grant.expiresAt <= now()) {
        screenGrants.delete(key);
        notifyScreenSessionEnded(grant);
        continue;
      }
      return grant;
    }
    return undefined;
  };

  const putScreenGrant = (
    userId: UserId,
    deviceId: DeviceId,
    botId: BotId,
    conversationId: ConversationId,
  ): { grant: ScreenGrant; evicted: ScreenGrant[] } => {
    const at = now();
    for (const [k, g] of [...screenGrants]) {
      if (g.expiresAt <= at) {
        screenGrants.delete(k);
        notifyScreenSessionEnded(g);
      }
    }
    const key = screenGrantKey(userId, deviceId, botId, conversationId);
    screenGrants.delete(key);
    const grant: ScreenGrant = {
      key,
      userId,
      deviceId,
      botId,
      conversationId,
      expiresAt: at + SCREEN_SESSION_MS,
    };
    screenGrants.set(key, grant);
    const own = [...screenGrants.values()].filter((g) => g.userId === userId);
    const evicted = own.slice(
      0,
      Math.max(0, own.length - MAX_SCREEN_SESSIONS_PER_USER),
    );
    for (const g of evicted) {
      screenGrants.delete(g.key);
      notifyScreenSessionEnded(g);
    }
    return { grant, evicted };
  };

  const emitScreenGrant = (
    emit: Emit,
    grant: ScreenGrant,
    expiresAt: number | null,
  ): void => {
    if (
      storage.conversations.get(grant.userId, grant.conversationId) === null ||
      storage.devices.getAccessible(grant.userId, grant.deviceId) === null
    ) {
      return;
    }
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

  const writeAudit = (
    userId: UserId,
    entry: Omit<Parameters<typeof storage.audit.open>[0], "userId" | "ts">,
  ): void => {
    const ts = now();
    const id = storage.audit.open({ userId, ts, ...entry });
    storage.audit.close(userId, id, { status: "done", closedAt: ts });
  };

  const auditPrivileged = (
    approval: Approval,
    status: "approved" | "denied",
    deciderId: UserId,
  ): void => {
    const device =
      approval.deviceId === undefined
        ? null
        : storage.devices.getAccessible(deciderId, approval.deviceId);
    const where = device
      ? ` on ${device.name}`
      : approval.tool === VAULT_SSH_TOOL
        ? ` over SSH on ${formatVaultSshTarget(approval.args)}`
        : "";
    const botId = storage.runs.get(approval.userId, approval.runId)?.botId;
    for (const userId of new Set([deciderId, approval.userId])) {
      writeAudit(userId, {
        kind:
          status === "approved" ? "privileged.approved" : "privileged.denied",
        ...(botId ? { botId } : {}),
        ...(approval.deviceId ? { deviceId: approval.deviceId } : {}),
        approvalId: approval.id,
        decision: status === "approved" ? "approve" : "deny",
        approverUserId: deciderId,
        summary: `${status === "approved" ? "Approved" : "Denied"} a privileged command${where}`,
      });
    }
  };

  const auditPrivilegedAuto = (
    call: CallToAuthorize,
    device: Device | null,
    by?: "model",
  ): void => {
    const botId = storage.runs.get(call.userId, call.runId)?.botId;
    writeAudit(call.userId, {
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
      }${
        device
          ? ` on ${device.name}`
          : call.tool.name === VAULT_SSH_TOOL
            ? ` over SSH on ${formatVaultSshTarget(call.args)}`
            : ""
      }`,
    });
  };

  // Cancel any approvals left pending from an earlier Hub process.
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
  // Clean up orphaned run-scoped and non-working task permission grants on boot.
  if (storage.permissionGrants) {
    try {
      const removedRepos = storage.permissionGrants.deleteOrphanedOnBoot();
      if (removedRepos.length > 0) {
        options.onRemovedRepoGrants?.(removedRepos);
      }
    } catch (e) {
      logger.warn("orphaned permission grants couldn't be swept on boot", {
        error: e instanceof Error ? e.name : "unknown",
      });
    }
  }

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
      if (updated) {
        emit(userId, { type: "run.updated", data: { run: updated } });
      }
    });
  };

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

  // S3: a device the caller reaches only because the bot is someone else's shared bot that
  // inherits it, re-derived from the live bot so unsharing takes effect immediately.
  const inheritedFor = (
    call: CallToAuthorize,
    deviceId: DeviceId,
  ): Device | null => {
    if (call.bot.userId === call.userId) return null;
    const live = storage.bots.getVisible(call.userId, call.bot.id);
    if (!live) return null;
    const scope = narrowerInheritedScope(
      inheritedDeviceScope(storage.devices, call.userId, {
        ...live,
        allowedDevices: call.bot.allowedDevices,
      }),
      inheritedDeviceScope(storage.devices, call.userId, live),
    );
    return inheritedDevice(storage.devices, call.userId, scope, deviceId);
  };

  const reachable = (call: CallToAuthorize): Device | "unreachable" | null => {
    if (call.deviceId === undefined) return null;
    const device =
      storage.devices.getAccessible(call.userId, call.deviceId) ??
      inheritedFor(call, call.deviceId);
    if (!device) return "unreachable";
    const allowed = call.bot.allowedDevices;
    if (allowed === "all" || allowed.includes(device.id)) {
      return device;
    }
    // Check active JIT task/run device grant for non-delegated, owner-attended runs (INV-16).
    if (
      storage.permissionGrants &&
      !call.delegated &&
      !call.unattended &&
      !call.emailRun &&
      !call.externalApp &&
      device.userId === call.userId &&
      device.revokedAt === undefined &&
      call.bot.userId === call.userId
    ) {
      const run = storage.runs.get(call.userId, call.runId);
      if (run) {
        const taskId = options.taskForConversation?.(
          call.userId,
          run.conversationId,
        )?.id;
        if (
          storage.permissionGrants.hasDevice(
            call.userId,
            call.bot.id,
            {
              conversationId: run.conversationId,
              ...(taskId ? { taskId } : {}),
              runId: call.runId,
            },
            device.id,
          )
        ) {
          return device;
        }
      }
    }
    return "unreachable";
  };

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

  const verdictFor = (call: CallToAuthorize, inspectTerminal = true) => {
    const device = reachable(call);
    const terminal = inspectTerminal
      ? terminalLines.inspect(
          { tool: call.tool.name, args: call.args },
          call.deviceId,
        )
      : null;
    const commandTool =
      call.runtime && typeof call.args.command === "string"
        ? "shell"
        : call.tool.name;
    const privileged = isPrivilegedCall(
      { tool: commandTool, args: call.args },
      terminal?.line,
    );
    const declaredRisk = call.declaredRisk ?? call.risk;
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
        directShare: null,
        recipientManagedShare: false,
        verdict: { decision: "deny" as const, reason: "no such device" },
        granted: false,
        dispatched: undefined,
        sourceAt: undefined,
        privileged,
        terminalLine,
        terminal,
        risk,
        tier: "paranoid" as ApprovalMode,
        roomRun: false,
      };
    }

    const current = storage.bots.getVisible(call.userId, call.bot.id);
    if (!current && call.bot.userId !== call.userId) {
      return {
        device,
        directShare: null,
        recipientManagedShare: false,
        verdict: { decision: "deny" as const, reason: "bot is not visible" },
        granted: false,
        dispatched: undefined,
        sourceAt: undefined,
        privileged,
        terminalLine,
        terminal,
        risk,
        tier: "paranoid" as ApprovalMode,
        roomRun: false,
      };
    }

    const bot = current ?? call.bot;
    // Multi-user rooms (H1 / P0-1): walk `parentRunId` so delegated/ordered/child runs of a room
    // turn never escape the room safety clamp (fail-closed on missing parent or depth limit).
    const roomRun = ((): boolean => {
      if (!storage.rooms) return false;
      let cursor: RunId | undefined = call.runId;
      for (let hops = 0; cursor !== undefined; hops++) {
        if (hops >= 16) return true;
        if (storage.rooms.turnByRunId(cursor) != null) return true;
        const runRow = storage.runs.get(call.userId, cursor);
        if (!runRow) return hops > 0;
        cursor = runRow.parentRunId;
      }
      return false;
    })();
    const crossUser = device !== null && device.userId !== call.userId;
    const directShare: DeviceShare | null =
      crossUser &&
      device !== null &&
      typeof storage.devices.getShare === "function"
        ? storage.devices.getShare(device.id, call.userId)
        : null;
    const recipientManagedShare =
      directShare !== null && bot.userId === call.userId;
    // Direct device share ceiling ALWAYS wins (even over YOLO or Full access).
    if (crossUser && directShare !== null) {
      const shareTool = call.tool.name;
      const shareDeniedReason = ((): string | null => {
        if (shareTool === "sandbox_copy") {
          if (directShare.level === "read_only" && risk !== "read") {
            return "this shared device is read-only";
          }
          return null;
        }
        if (
          (shareTool === VAULT_RUN_TOOL ||
            shareTool === SECRET_WRITE_FILE_TOOL) &&
          (directShare.level === "read_only" || directShare.scope === "folders")
        ) {
          return directShare.level === "read_only"
            ? "this shared device is read-only"
            : "this tool is not allowed on a folder-scoped shared device";
        }
        if (
          !isToolAllowedByDeviceShare(shareTool, directShare) ||
          (commandTool !== shareTool &&
            !isToolAllowedByDeviceShare(commandTool, directShare))
        ) {
          return directShare.level === "read_only"
            ? "this shared device is read-only"
            : "this tool is not allowed on a folder-scoped shared device";
        }
        if (
          directShare.level === "read_only" &&
          (risk !== "read" || declaredRisk !== "read" || privileged)
        ) {
          return "this shared device is read-only";
        }
        return null;
      })();
      if (shareDeniedReason !== null) {
        return {
          device,
          directShare,
          recipientManagedShare,
          verdict: { decision: "deny" as const, reason: shareDeniedReason },
          granted: false,
          dispatched: undefined,
          sourceAt: undefined,
          privileged,
          terminalLine,
          terminal,
          risk,
          tier: "paranoid" as ApprovalMode,
          roomRun,
        };
      }
    }
    const ownerRequest =
      !roomRun &&
      isOwnerRequest({
        userId: call.userId,
        bot,
        device,
        directDeviceShare: recipientManagedShare,
        emailRun: call.emailRun,
        externalApp: call.externalApp,
        botConfigChange: call.botConfigChange,
      });
    // S3 + S4: caller, bot owner and device owner each get a say on inherited/shared-bot runs;
    // direct device shares use the recipient's own approval mode (no cross-user forwarding).
    const rawMode: ApprovalMode = resolveEffectiveApprovalMode(storage, {
      userId: call.userId,
      bot,
      deviceId: device?.id ?? null,
      devicePolicy: device?.policy,
      ...(device && !recipientManagedShare
        ? { deviceOwnerId: device.userId }
        : {}),
      ownerRequest,
      tool: call.tool.name,
      ...(call.inOwnSandbox === true ? { inOwnSandbox: true } : {}),
    });
    const mode: ApprovalMode =
      (crossUser && !recipientManagedShare) ||
      bot.userId !== call.userId ||
      roomRun
        ? stricterMode(rawMode, NON_OWNER_MODE_CEILING)
        : rawMode;
    const policy = device?.policy ?? approvalPolicy(mode);
    const tainted = call.tainted && call.botConfigChange !== "trusted";
    let effective = approvalPolicy(mode);
    const tier = approvalTier(effective);
    const bossDecides = tier === "auto";
    const base = {
      device,
      directShare,
      recipientManagedShare,
      granted: false,
      privileged,
      terminalLine,
      terminal,
      risk,
      tier,
      roomRun,
    };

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
    ) {
      effective = { ...effective, read: "ask" };
    }

    let verdict = decide(effective, risk, tainted);
    if (declaredRisk !== risk) {
      verdict = stricterVerdict(
        decide(effective, declaredRisk, tainted),
        verdict,
      );
    }

    const askDirect = (): Verdict => ({
      decision: "ask",
      reason: tainted ? "tainted" : "policy",
      judge: false,
    });

    if (call.harnessAsked && tier !== "yolo") {
      return {
        ...base,
        verdict: askDirect(),
        dispatched: undefined,
        sourceAt: undefined,
      };
    }
    if (taintSensitive && verdict.decision === "allow" && tier !== "yolo") {
      verdict = { decision: "ask", reason: "tainted", judge: bossDecides };
    }
    if (
      call.emailRun === true &&
      tier !== "yolo" &&
      (risk === "write" || declaredRisk === "write") &&
      verdict.decision !== "deny"
    ) {
      verdict = askDirect();
    }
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
        verdict = askDirect();
      } else if (verdict.decision === "ask") {
        verdict = { ...verdict, judge: false };
      }
    }
    if (call.botConfigChange === "review" && verdict.decision === "ask") {
      verdict = { ...verdict, judge: false };
    }

    const dispatched =
      call.dispatchedRisk !== undefined && call.dispatchedRisk !== risk
        ? decide(effective, call.dispatchedRisk, tainted)
        : undefined;

    if (verdict.decision === "deny" || tier === "yolo") {
      return { ...base, verdict, dispatched, sourceAt: undefined };
    }

    const sourceAt = options.recordedSource?.(call, device) ?? undefined;
    const asksThePersonItself =
      call.tool.name === "desktop" && call.args.action === "ask_person";
    const alwaysAsks =
      !asksThePersonItself &&
      (device
        ? options.alwaysAsk?.(device.id, call.tool.name) === true
        : options.alwaysAskTool?.(call.tool.name) === true);

    const screenSessionEligible =
      sourceAt === undefined &&
      !privileged &&
      risk !== "destructive" &&
      declaredRisk !== "destructive" &&
      device !== null &&
      isScreenSessionTool(call.tool.name) &&
      call.unattended !== true &&
      call.externalApp !== true &&
      call.emailRun !== true &&
      current !== null;

    if (screenSessionEligible) {
      const run = storage.runs.get(call.userId, call.runId);
      const granted =
        run !== null &&
        run.trigger !== "routine" &&
        run.routineId === undefined &&
        !isRoutineOriginatedRun(storage.runs, call.userId, run) &&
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
    }

    if (sourceAt !== undefined || alwaysAsks) {
      return {
        ...base,
        verdict: {
          decision: "ask" as const,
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
    // Deterministic fast local workspace allow-rules (<1ms, 0 LLM calls, 0 popups) in Auto mode:
    // never fires in Paranoid mode, never on external untrusted taint, never on privileged,
    // destructive, egress, secret-place, email, external-app, or shared-device calls.
    if (
      tier === "auto" &&
      verdict.decision === "ask" &&
      verdict.reason === "tainted" &&
      verdict.judge === true &&
      !privileged &&
      sourceAt === undefined &&
      !alwaysAsks &&
      risk !== "destructive" &&
      declaredRisk !== "destructive" &&
      call.tool.egress !== true &&
      call.emailRun !== true &&
      call.externalApp !== true &&
      call.harnessAsked !== true &&
      call.delegated !== true &&
      call.unattended !== true &&
      !crossUser &&
      device !== null &&
      device.userId === call.userId
    ) {
      const run = storage.runs.get(call.userId, call.runId);
      const blockedPostWriteShell =
        call.tool.name === "shell" && hasRunWrittenFiles(call.runId);
      if (
        run?.trigger === "user" &&
        !blockedPostWriteShell &&
        !isRunExternallyTainted(call.runId, run, tainted) &&
        isFastLocalWorkspaceAllowed({
          tool: call.tool.name,
          args: call.args,
          risk,
          bot,
          device,
        })
      ) {
        return {
          ...base,
          verdict: { decision: "allow" as const },
          dispatched,
          sourceAt,
        };
      }
    }
    const isSelfSafeCheckinWatch =
      call.args.watch === undefined ||
      (typeof call.args.watch === "object" &&
        call.args.watch !== null &&
        !Array.isArray(call.args.watch) &&
        (call.args.watch as { kind?: unknown }).kind === "tasks");
    if (
      call.tool.name === "task_checkin" &&
      isSelfSafeCheckinWatch &&
      call.deviceId === undefined &&
      !call.tool.targetable &&
      risk === "write" &&
      declaredRisk === "write" &&
      tier === "auto" &&
      call.unattended !== true &&
      call.emailRun !== true &&
      call.externalApp !== true &&
      verdict.decision === "ask" &&
      verdict.reason === "tainted" &&
      verdict.judge === true
    ) {
      const run = storage.runs.get(call.userId, call.runId);
      const convTask =
        run && run.trigger !== "routine" && run.routineId === undefined
          ? options.taskForConversation?.(call.userId, run.conversationId)
          : null;
      const hasExplicitTaskId = call.args.taskId !== undefined;
      const selfTaskTarget =
        !hasExplicitTaskId ||
        (typeof call.args.taskId === "string" &&
          call.args.taskId === convTask?.id);
      if (
        convTask &&
        (convTask.state === undefined || convTask.state === "working") &&
        selfTaskTarget
      ) {
        return {
          ...base,
          verdict: { decision: "allow" as const },
          dispatched,
          sourceAt,
        };
      }
    }
    return { ...base, verdict, dispatched, sourceAt };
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
        .map((m) => m.text);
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

  const bossStillDecides = (call: CallToAuthorize): boolean => {
    const { device, recipientManagedShare, verdict, risk, roomRun } =
      verdictFor(call);
    if (roomRun) return false;
    if (
      device !== null &&
      device.userId !== call.userId &&
      !recipientManagedShare &&
      risk !== "read"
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
      recipientManagedShare,
      verdict,
      granted,
      sourceAt,
      privileged,
      terminalLine,
      terminal,
      risk,
      roomRun,
    } = verdictFor(call);

    if (privileged && verdict.decision === "allow") {
      auditPrivilegedAuto(call, device);
    }
    if (granted) {
      const botId =
        storage.runs.get(call.userId, call.runId)?.botId ?? call.bot.id;
      writeAudit(call.userId, {
        kind: "screen_session.used",
        botId,
        runId: call.runId,
        callId: call.callId,
        ...(call.deviceId ? { deviceId: call.deviceId } : {}),
        tool: call.tool.name,
        decision: "grant",
        summary: `A screen call was allowed by a 10-minute grant${device ? ` on ${device.name}` : ""}`,
      });
      commitTerminal(call);
      return { decision: "allow", via: "grant" };
    }
    if (verdict.decision !== "ask") {
      if (verdict.decision === "allow") commitTerminal(call);
      return verdict;
    }

    const sharedDevice =
      device !== null && device.userId !== userId && !recipientManagedShare;
    const highImpactCall = risk === "destructive" || privileged;
    // M1 + M7: the device owner (never the LLM judge) decides every non-read call on an
    // inherited shared-bot device, and room runs never feed attacker room text into the judge.
    // Direct device shares use the recipient's own approval mode & Approval brain.
    const bossCannotReview =
      roomRun ||
      (sharedDevice && risk !== "read") ||
      (highImpactCall &&
        call.tool.name === "terminal_send" &&
        (!terminal?.submitted || !terminal.reliable)) ||
      (privileged && device === null && !call.runtime);
    const bossReviews =
      verdict.judge && options.judge !== undefined && !bossCannotReview;
    const ownDevice =
      device === null || device.userId === userId || recipientManagedShare;

    const unattendedDenial = (bossReason?: string): Authorization => ({
      decision: "deny",
      reason:
        bossReason !== undefined
          ? `This wasn't approved automatically, and a routine runs unattended and can't ask for approval: ${bossReason}`
          : sourceAt !== undefined && ownDevice
            ? `this place held a secret on ${isoDate(sourceAt)}; a routine runs unattended and can't ask for approval`
            : "a routine runs unattended and can't ask for approval; ask for this in a conversation instead",
    });

    if (call.unattended && !bossReviews) return unattendedDenial();

    const run = storage.runs.get(userId, call.runId);
    if (!run) return { decision: "deny", reason: "the run ended" };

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
      const convTask =
        !userTriggered && run.trigger === "task"
          ? options.taskForConversation?.(userId, run.conversationId)
          : null;
      const ancestorOrigin = !userTriggered
        ? originRequest(storage, userId, run)
        : undefined;
      const origin =
        ancestorOrigin ??
        (convTask?.prompt && convTask.prompt.trim() !== taskPrompt.trim()
          ? { source: "task" as const, text: convTask.prompt }
          : undefined);
      const judgeInput: JudgeInput = {
        userId,
        bot: call.bot,
        runId: call.runId,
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
        deviceName:
          device?.name ??
          (call.tool.name === VAULT_SSH_TOOL
            ? `SSH (${formatVaultSshTarget(call.args)})`
            : "the Hub"),
        args:
          call.tool.name === "terminal_send" &&
          terminal?.submitted &&
          terminal.submittedLine !== ""
            ? { ...call.args, line: terminal.submittedLine }
            : call.args,
        taintSources:
          call.tainted && !run.taintSources?.length
            ? ["unknown"]
            : (run.taintSources ?? []),
        ...(privileged ? { privileged: true } : {}),
        ...(sourceAt !== undefined ? { secretPlaceAt: sourceAt } : {}),
        ...(context ? { context } : {}),
        signal: call.signal,
      };
      const shownArgs =
        call.tool.name === "terminal_send" && terminalLine !== undefined
          ? { ...call.args, line: terminalLine }
          : call.args;
      const activeJudgeModel = (): string => {
        const explicit = options.judgeModelId?.({ userId, bot: call.bot });
        if (explicit !== undefined && explicit !== null && explicit !== "") {
          return explicit;
        }
        const ref = storage.runtimeSettings?.approvalBrainRef();
        if (!ref) return "default";
        if (ref.kind === "api") {
          return `api:${ref.providerId ?? ""}:${ref.model ?? ""}:${ref.reasoning ?? ""}`;
        }
        return `harness:${ref.runtimeId}:${ref.accountId ?? ""}:${ref.model ?? ""}:${ref.reasoning ?? ""}`;
      };
      const cacheKeyInput: JudgeCacheKeyInput = {
        userId,
        botId: call.bot.id,
        runId: call.runId,
        tool: judgeInput.tool,
        risk: judgeInput.risk,
        ...(call.deviceId ? { deviceId: call.deviceId } : {}),
        deviceName: judgeInput.deviceName,
        declaredRisk: call.declaredRisk ?? call.risk,
        judgeModel: activeJudgeModel(),
        args: judgeInput.args,
        shownArgs,
        taintSources: judgeInput.taintSources,
        ...(judgeInput.privileged ? { privileged: true } : {}),
        ...(judgeInput.secretPlaceAt !== undefined
          ? { secretPlaceAt: judgeInput.secretPlaceAt }
          : {}),
        request: judgeInput.request,
        ...(judgeInput.requestSource !== undefined
          ? { requestSource: judgeInput.requestSource }
          : {}),
        ...(judgeInput.originRequest !== undefined
          ? { originRequest: judgeInput.originRequest }
          : {}),
        ...(judgeInput.context !== undefined
          ? { context: judgeInput.context }
          : {}),
      };
      const cachedAllow = judgeCache.hasAllow(cacheKeyInput);
      let judged: JudgeVerdict;
      if (cachedAllow) {
        judged = { verdict: "allow" };
      } else {
        try {
          judged = await options.judge(judgeInput);
        } catch (e) {
          judged = bossUnavailableVerdict(judgeInput);
          logger.warn("the approval model failed", {
            runId: call.runId,
            error: e instanceof Error ? e.name : "unknown",
            fallback: judged.verdict,
          });
        }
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
        if (!cachedAllow) judgeCache.recordAllow(cacheKeyInput);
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

  async function alwaysAskFor(call: CallToAuthorize): Promise<Authorization> {
    if (call.signal.aborted) {
      return { decision: "deny", reason: "the run ended" };
    }
    const evaluated = verdictFor(call);
    const { device, verdict } = evaluated;
    if (verdict.decision === "deny") return verdict;
    if (
      !call.ignoreYolo &&
      evaluated.tier === "yolo" &&
      verdict.decision === "allow" &&
      !(call.deviceId !== undefined && device === null)
    ) {
      if (evaluated.privileged) auditPrivilegedAuto(call, device);
      commitTerminal(call);
      return { decision: "allow" };
    }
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
    terminalLine?: string,
    expectedTerminalVersion?: number,
    bossReason?: string,
  ): Promise<Authorization> {
    const { userId, runId } = call;
    if (call.signal.aborted) {
      return { decision: "deny", reason: "the run ended" };
    }
    if ((pendingPerRun.get(runId) ?? 0) >= MAX_PENDING_PER_RUN) {
      return { decision: "deny", reason: "too many approvals are waiting" };
    }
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

    const recipientManagedApproval =
      device !== null &&
      device.userId !== userId &&
      call.bot.userId === userId &&
      typeof storage.devices.getShare === "function" &&
      storage.devices.getShare(device.id, userId) !== null;
    const decider =
      device && device.userId !== userId && !recipientManagedApproval
        ? device.userId
        : userId;
    const shownArgs =
      call.tool.name === "terminal_send" && terminalLine !== undefined
        ? { ...call.args, line: terminalLine }
        : call.args;
    const argsHash = await hashArgs(shownArgs);
    const at = now();
    const held =
      sourceAt !== undefined
        ? ` — this place held a secret on ${isoDate(sourceAt)}`
        : "";
    const where = device ? device.name : "the Hub";
    const baseSummary =
      call.tool.name === VAULT_SSH_TOOL
        ? (call.summary ?? vaultSshSummary(call.args, undefined, privileged))
        : privileged
          ? privilegedSummary(call.args, where, call.tool.name, terminalLine)
          : (call.summary ??
            (call.tool.name === "terminal_send" && terminalLine !== undefined
              ? `${call.tool.name} (${call.risk}) on ${where}: ${terminalLine}`
              : `${call.tool.name} (${call.risk}) on ${where}`));
    // S3: the device owner deciding someone else's call sees who asked and through which bot.
    const requesterName = (
      storage.users.get(userId)?.displayName ?? "another Hub user"
    ).slice(0, 64);
    const requester =
      decider !== userId
        ? `From ${requesterName} via ${
            call.bot.userId === userId ? "their bot" : "the shared bot"
          } "${call.bot.name}": `
        : "";
    const rawSummary = `${requester}${baseSummary}${held}`;
    const summary =
      rawSummary.length > 2000 ? `${rawSummary.slice(0, 1999)}…` : rawSummary;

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
        summary,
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
        const set = waiters.get(approval.id);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) waiters.delete(approval.id);
        }
        resolve(s);
      };
      const timer = setTimeout(
        () => close(userId, approval.id, "expired"),
        Math.max(0, approval.expiresAt - now()),
      );
      const onAbort = () => close(userId, approval.id, "cancelled");
      const waiter: Waiter = { userId, runId, settle };
      const set = waiters.get(approval.id) ?? new Set<Waiter>();
      set.add(waiter);
      waiters.set(approval.id, set);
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

  const alreadyGranted = (
    userId: UserId,
    liveBot: Bot,
    conversationId: ConversationId,
    runId: RunId,
    grant: BotPermissionGrant,
  ): boolean => {
    const targetKey = permissionGrantTargetKey(grant);
    if (grant.kind === "device") {
      if (
        liveBot.allowedDevices === "all" ||
        liveBot.allowedDevices.includes(grant.deviceId)
      ) {
        return true;
      }
    } else if (grant.kind === "tool") {
      if (liveBot.tools.includes(grant.tool)) return true;
    } else {
      const existing = (liveBot.repos ?? []).find(
        (r) => repoTargetKey(r) === targetKey,
      );
      if (
        existing &&
        widerRepoPermission(existing.permission, grant.permission) ===
          existing.permission
      ) {
        return true;
      }
    }
    if (!storage.permissionGrants) return false;
    const active = storage.permissionGrants.listActive(userId, liveBot.id, {
      conversationId,
      ...(grant.taskId ? { taskId: grant.taskId } : {}),
      runId,
    });
    for (const row of active) {
      if (row.kind !== grant.kind || row.targetKey !== targetKey) continue;
      if (grant.kind !== "repo") return true;
      if (
        row.payload.kind === "repo" &&
        widerRepoPermission(row.payload.repo.permission, grant.permission) ===
          row.payload.repo.permission
      ) {
        return true;
      }
    }
    return false;
  };

  /**
   * Just-In-Time (JIT) permission request for missing device, tool, or repository access.
   * Always human-only: never invokes `options.judge` and never bypassed by Auto/Yolo modes.
   */
  async function requestPermission(
    req: PermissionRequestInput,
  ): Promise<PermissionRequestResult> {
    const { userId, runId, conversationId, grant } = req;
    if (req.signal.aborted) {
      return { decision: "deny", reason: "the run ended" };
    }
    if (req.bot.userId !== userId || !isOwnerUser(userId)) {
      return {
        decision: "deny",
        reason: "only the bot owner can grant permissions",
      };
    }
    const liveBot = storage.bots.get(userId, req.bot.id);
    if (!liveBot || liveBot.archivedAt !== undefined) {
      return { decision: "deny", reason: "bot is not available" };
    }

    if (grant.kind === "device") {
      const device = storage.devices.get(userId, grant.deviceId);
      if (!device || device.revokedAt !== undefined) {
        return { decision: "deny", reason: "that device is not available" };
      }
    } else if (grant.kind === "tool") {
      if (isForbiddenJitTool(grant.tool)) {
        return {
          decision: "deny",
          reason: "that tool cannot be requested this way",
        };
      }
      if (options.isToolValid && !options.isToolValid(userId, grant.tool)) {
        return { decision: "deny", reason: "unknown tool" };
      }
    } else {
      if (
        options.hasGitAccount &&
        !options.hasGitAccount(userId, grant.accountId)
      ) {
        return {
          decision: "deny",
          reason: "that Git account is not connected",
        };
      }
    }

    if (alreadyGranted(userId, liveBot, conversationId, runId, grant)) {
      return { decision: "allow", scope: "already" };
    }

    const targetKey = permissionGrantTargetKey(grant);
    const deniedKey = `${runId}:${grant.kind}:${targetKey}`;
    if (deniedPermissionKeys.has(deniedKey)) {
      return {
        decision: "deny",
        reason: "this permission was already denied in this run",
      };
    }

    const coalesceTarget =
      grant.kind === "repo" ? `${targetKey}:${grant.permission}` : targetKey;
    const coalesceKey = `${userId}:${liveBot.id}:${conversationId}:${grant.kind}:${coalesceTarget}`;
    const existingFlight = inFlightPermissionAsks.get(coalesceKey);
    if (existingFlight) {
      if (req.signal.aborted) {
        return { decision: "deny", reason: "the run ended" };
      }
      return await new Promise<PermissionRequestResult>((resolve) => {
        const onAbort = () =>
          resolve({ decision: "deny", reason: "the run ended" });
        req.signal.addEventListener("abort", onAbort, { once: true });
        void existingFlight.then((res) => {
          req.signal.removeEventListener("abort", onAbort);
          resolve(res);
        });
      });
    }

    const flight = (async (): Promise<PermissionRequestResult> => {
      if ((pendingPerRun.get(runId) ?? 0) >= MAX_PENDING_PER_RUN) {
        return { decision: "deny", reason: "too many approvals are waiting" };
      }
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

      const cleanedJustification = cleanJustification(
        grant.justification,
        logger,
      );
      const { justification: _oldJust, ...grantWithoutJust } = grant;
      const cleanGrant: BotPermissionGrant = {
        ...grantWithoutJust,
        botId: liveBot.id,
        botName: liveBot.name,
        ...(cleanedJustification !== undefined
          ? { justification: cleanedJustification }
          : {}),
      };
      const shownArgs = permissionGrantArgs(cleanGrant);
      const argsHash = await hashArgs(shownArgs);
      const summary = permissionGrantSummary(cleanGrant);
      const run = storage.runs.get(userId, runId);
      const reason = req.tainted ? ("tainted" as const) : ("policy" as const);
      const sources = req.tainted
        ? (req.taintSources ?? run?.taintSources ?? []).slice(0, 16)
        : undefined;
      const at = now();

      // Backward-compat invariant: NEVER set `deviceId` on JIT permission approvals.
      const approval = stream.commit((emit) => {
        const created = storage.approvals.create(userId, {
          id: newId("approval"),
          runId,
          conversationId,
          callId: req.callId,
          tool: REQUEST_PERMISSION_TOOL,
          risk: "write",
          summary,
          args: shownArgs,
          argsHash,
          reason,
          ...(sources && sources.length > 0 ? { taintSources: sources } : {}),
          permissionGrant: cleanGrant,
          status: "pending",
          createdAt: at,
          expiresAt: at + ttlMs,
        });
        emit(userId, {
          type: "approval.requested",
          data: { approval: created },
        });
        writeAudit(userId, {
          kind: "permission.requested",
          botId: liveBot.id,
          runId,
          callId: req.callId,
          tool: REQUEST_PERMISSION_TOOL,
          argsHash,
          approvalId: created.id,
          summary,
          detail: { kind: cleanGrant.kind },
        });
        return created;
      });

      pendingPerRun.set(runId, (pendingPerRun.get(runId) ?? 0) + 1);
      setRunStatus(userId, runId, "running", "awaiting_approval");

      const settled = await new Promise<{
        status: Approval["status"];
        scope?: ApprovalScope;
      }>((resolve) => {
        let done = false;
        const settle = (status: Approval["status"], scope?: ApprovalScope) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          req.signal.removeEventListener("abort", onAbort);
          const set = waiters.get(approval.id);
          if (set) {
            set.delete(waiter);
            if (set.size === 0) waiters.delete(approval.id);
          }
          resolve({ status, ...(scope !== undefined ? { scope } : {}) });
        };
        const timer = setTimeout(
          () => close(userId, approval.id, "expired"),
          Math.max(0, approval.expiresAt - now()),
        );
        const onAbort = () => close(userId, approval.id, "cancelled");
        const waiter: Waiter = { userId, runId, settle };
        const set = waiters.get(approval.id) ?? new Set<Waiter>();
        set.add(waiter);
        waiters.set(approval.id, set);
        req.signal.addEventListener("abort", onAbort, { once: true });
        if (req.signal.aborted) onAbort();
      });

      const left = (pendingPerRun.get(runId) ?? 1) - 1;
      if (left > 0) pendingPerRun.set(runId, left);
      else {
        pendingPerRun.delete(runId);
        setRunStatus(userId, runId, "awaiting_approval", "running");
      }

      if (settled.status === "approved") {
        return {
          decision: "allow",
          scope: settled.scope === "permanent" ? "permanent" : "task",
          approvalId: approval.id,
        };
      }
      if (settled.status === "denied") {
        deniedPermissionKeys.add(deniedKey);
        return {
          decision: "deny",
          reason: "the user denied it",
          approvalId: approval.id,
        };
      }
      return {
        decision: "deny",
        reason:
          settled.status === "expired"
            ? "nobody approved it in time"
            : "the run ended",
        approvalId: approval.id,
      };
    })();

    inFlightPermissionAsks.set(coalesceKey, flight);
    try {
      return await flight;
    } finally {
      if (inFlightPermissionAsks.get(coalesceKey) === flight) {
        inFlightPermissionAsks.delete(coalesceKey);
      }
    }
  }

  async function requestElicitation(req: {
    userId: UserId;
    bot: Bot;
    runId: RunId;
    conversationId: ConversationId;
    callId: ToolCallId;
    toolName: ToolName;
    serverName: string;
    message: string;
    args: Record<string, unknown>;
    tainted: boolean;
    taintSources?: readonly TrustSource[];
    signal: AbortSignal;
  }): Promise<{
    decision: "approve" | "deny" | "cancel";
    approvalId?: ApprovalId;
  }> {
    const { userId, runId, conversationId } = req;
    if (req.signal.aborted) {
      return { decision: "cancel" };
    }
    if ((pendingPerRun.get(runId) ?? 0) >= MAX_PENDING_PER_RUN) {
      return { decision: "deny" };
    }
    const denials = storage.approvals.list(userId, {
      runId,
      status: "denied",
      limit: MAX_DENIALS_PER_RUN,
    }).length;
    if (denials >= MAX_DENIALS_PER_RUN) {
      return { decision: "deny" };
    }

    const cleanServer = req.serverName.trim() || "MCP server";
    const cleanMessage = req.message.trim();
    const rawSummary = cleanMessage
      ? `${cleanServer} asks to confirm: ${cleanMessage}`
      : `${cleanServer} asks to confirm ${req.toolName}`;
    const summary =
      rawSummary.length > 2000 ? `${rawSummary.slice(0, 1999)}…` : rawSummary;
    const argsHash = await hashArgs(req.args);
    const run = storage.runs.get(userId, runId);
    const reason = req.tainted ? ("tainted" as const) : ("policy" as const);
    const sources = req.tainted
      ? (req.taintSources ?? run?.taintSources ?? []).slice(0, 16)
      : undefined;
    const at = now();

    const approval = stream.commit((emit) => {
      const created = storage.approvals.create(userId, {
        id: newId("approval"),
        runId,
        conversationId,
        callId: req.callId,
        tool: req.toolName,
        risk: "write",
        summary,
        args: req.args,
        argsHash,
        reason,
        ...(sources && sources.length > 0 ? { taintSources: sources } : {}),
        status: "pending",
        createdAt: at,
        expiresAt: at + ttlMs,
      });
      emit(userId, {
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
        req.signal.removeEventListener("abort", onAbort);
        const set = waiters.get(approval.id);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) waiters.delete(approval.id);
        }
        resolve(s);
      };
      const timer = setTimeout(
        () => close(userId, approval.id, "expired"),
        Math.max(0, approval.expiresAt - now()),
      );
      const onAbort = () => close(userId, approval.id, "cancelled");
      const waiter: Waiter = { userId, runId, settle };
      const set = waiters.get(approval.id) ?? new Set<Waiter>();
      set.add(waiter);
      waiters.set(approval.id, set);
      req.signal.addEventListener("abort", onAbort, { once: true });
      if (req.signal.aborted) onAbort();
    });

    const left = (pendingPerRun.get(runId) ?? 1) - 1;
    if (left > 0) pendingPerRun.set(runId, left);
    else {
      pendingPerRun.delete(runId);
      setRunStatus(userId, runId, "awaiting_approval", "running");
    }

    if (status === "approved") {
      return { decision: "approve", approvalId: approval.id };
    }
    if (status === "denied") {
      return { decision: "deny", approvalId: approval.id };
    }
    return { decision: "cancel", approvalId: approval.id };
  }

  function decided(
    call: CallToAuthorize,
    approvalId: ApprovalId,
    status: Approval["status"],
    expectedTerminalVersion?: number,
  ): Authorization {
    if (status === "approved") {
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
      const current = verdictFor(call, false).verdict;
      if (current.decision === "deny") return { ...current, approvalId };
      commitTerminal(call);
      return { decision: "allow", via: "approval", approvalId };
    }
    if (status === "self_entry") return { decision: "self_entry", approvalId };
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

  const emitDevice = (emit: Emit, device: Device) => {
    const to =
      device.revokedAt === undefined
        ? [device.userId, ...device.sharedWith]
        : [device.userId];
    for (const u of to) {
      const shaped =
        typeof storage.devices.viewFor === "function"
          ? storage.devices.viewFor(u, device)
          : u === device.userId
            ? device
            : { ...device, sharedWith: [] };
      emit(u, {
        type: "device.updated",
        data: { device: shaped },
      });
    }
  };

  const updateOwnedDevice = (
    userId: UserId,
    deviceId: DeviceId,
    patch: Parameters<typeof storage.devices.update>[2],
    kind: "policy.changed" | "device.shared" | "device.renamed",
    detail: Record<string, unknown>,
  ): Device =>
    stream.commit((emit) => {
      const d = storage.devices.update(userId, deviceId, patch);
      if (!d) throw notFound();
      emitDevice(emit, d);
      writeAudit(userId, { kind, deviceId: d.id, detail });
      return d;
    });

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

  const approvalSettings = (userId: UserId) => {
    const bots = storage.bots.list(userId);
    const devices = storage.devices
      .listAccessible(userId)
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
        ...(d.sharedAccess ? { sharedAccess: d.sharedAccess } : {}),
      })),
    };
  };

  const hasRecordedSecret = (approval: Approval, device: Device | null) =>
    options.recordedSource?.(
      {
        userId: approval.userId,
        tool: { name: approval.tool },
        args: approval.args,
        deviceId: approval.deviceId,
      },
      device,
    ) != null;

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "approval.respond": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const approval = storage.approvals.getForDecider(
            userId,
            p.approvalId,
          );
          if (!approval) throw notFound();
          const owner = approval.userId;
          if (approval.status !== "pending") return { status: approval.status };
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

          // Strict validation split between JIT permission approvals and normal tool approvals.
          if (approval.permissionGrant !== undefined) {
            const grant = approval.permissionGrant;
            if (p.decision === "self_entry") {
              throw invalid("this approval can't be answered that way");
            }
            if (p.decision === "approve") {
              if (p.scope !== "permanent" && p.scope !== "task") {
                throw invalid(
                  "permission requests accept only 'permanent' or 'task' scope",
                );
              }
            } else if (p.scope !== "once") {
              throw invalid("denials must use scope 'once'");
            }
            if (owner !== userId || !isOwnerUser(userId)) {
              throw new RpcError(
                ErrorCode.Forbidden,
                "only the bot owner can decide permission requests",
              );
            }

            const settled = stream.commit((emit) => {
              if (p.decision === "approve") {
                const liveBot = storage.bots.get(owner, grant.botId);
                if (
                  !liveBot ||
                  liveBot.userId !== owner ||
                  liveBot.archivedAt !== undefined
                ) {
                  throw invalid("that bot is no longer available");
                }
                if (grant.kind === "device") {
                  const device = storage.devices.get(owner, grant.deviceId);
                  if (!device || device.revokedAt !== undefined) {
                    throw invalid("that device is no longer available");
                  }
                } else if (grant.kind === "tool") {
                  if (
                    isForbiddenJitTool(grant.tool) ||
                    (options.isToolValid &&
                      !options.isToolValid(owner, grant.tool))
                  ) {
                    throw invalid("that tool cannot be granted");
                  }
                } else {
                  if (
                    options.hasGitAccount &&
                    !options.hasGitAccount(owner, grant.accountId)
                  ) {
                    throw invalid("that Git account is no longer connected");
                  }
                }
                if (p.scope === "task" && grant.taskId !== undefined) {
                  const task = options.getTask?.(owner, grant.taskId);
                  if (
                    task !== undefined &&
                    (!task || task.state === "settled")
                  ) {
                    throw invalid("that task has already settled");
                  }
                }
              }

              const resolvedScope: ApprovalScope =
                p.decision === "approve" ? p.scope : "once";
              const s = storage.approvals.resolve(owner, approval.id, {
                status: p.decision === "approve" ? "approved" : "denied",
                decidedBy: userId,
                decidedAt: now(),
                scope: resolvedScope,
              });
              if (!s) return null;

              if (s.status === "approved") {
                if (resolvedScope === "permanent") {
                  if (!options.grantPermission) {
                    throw new RpcError(
                      ErrorCode.Internal,
                      "permanent permission grants are not wired",
                    );
                  }
                  const updated = options.grantPermission(
                    emit,
                    owner,
                    grant.botId,
                    grant,
                  );
                  if (!updated) {
                    throw invalid("permission could not be saved to this bot");
                  }
                } else {
                  if (!storage.permissionGrants) {
                    throw new RpcError(
                      ErrorCode.Internal,
                      "task permission grants are not wired",
                    );
                  }
                  storage.permissionGrants.upsert({
                    userId: owner,
                    botId: grant.botId,
                    conversationId: approval.conversationId,
                    taskId: grant.taskId ?? null,
                    runId: grant.taskId ? null : approval.runId,
                    grant,
                    approvalId: approval.id,
                    createdAt: now(),
                  });
                }
              }

              emit(userId, {
                type: "approval.resolved",
                data: { approval: s },
              });
              writeAudit(owner, {
                kind:
                  s.status === "approved"
                    ? "permission.granted"
                    : "permission.denied",
                botId: grant.botId,
                runId: approval.runId,
                callId: approval.callId,
                tool: REQUEST_PERMISSION_TOOL,
                argsHash: approval.argsHash,
                approvalId: approval.id,
                decision: s.status === "approved" ? resolvedScope : "deny",
                approverUserId: userId,
                summary: permissionGrantSummary(grant),
                detail: {
                  kind: grant.kind,
                  ...(s.status === "approved" ? { scope: resolvedScope } : {}),
                },
              });
              return s;
            });

            if (!settled) {
              return {
                status:
                  storage.approvals.get(owner, approval.id)?.status ??
                  "expired",
              };
            }
            for (const w of [...(waiters.get(approval.id) ?? [])]) {
              w.settle(settled.status, settled.scope);
            }
            return { status: settled.status };
          }

          if (p.scope === "permanent" || p.scope === "task") {
            throw invalid("that scope is only for permission requests");
          }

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
            for (const w of [...(waiters.get(approval.id) ?? [])]) {
              w.settle(selfEntered.status);
            }
            return { status: selfEntered.status };
          }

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
              !isScreenSessionTool(approval.tool)
            ) {
              throw invalid("a screen session is only for GUI control");
            }
            if (approval.privileged) {
              throw invalid(
                "a screen session is never for a privileged command",
              );
            }
            if (
              hasRecordedSecret(
                approval,
                storage.devices.getAccessible(owner, approval.deviceId),
              )
            ) {
              throw invalid(
                "this place held a secret; screen control is approved one call at a time",
              );
            }
            const run = storage.runs.get(owner, approval.runId);
            if (!run) throw invalid("the run ended");
            if (isRoutineOriginatedRun(storage.runs, owner, run)) {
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
            if (approval.privileged) {
              throw invalid("a privileged command is approved one at a time");
            }
            if (ALWAYS_ASKS_ITSELF.has(approval.tool)) {
              throw invalid("a secret use is approved one at a time");
            }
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
            if (hasRecordedSecret(approval, device)) {
              throw invalid(
                "this place held a secret; it is approved one at a time",
              );
            }
            if (
              approval.reason === "policy" &&
              decide(device.policy, approval.risk, false).decision === "allow"
            ) {
              throw invalid("this bot's approval settings ask every time");
            }
          }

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
              writePolicy(emit, userId, device.id, {
                ...device.policy,
                [risk]: "auto",
              });
              writeAudit(userId, {
                kind: "policy.changed",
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

          if (settled.status === "approved" && stepUp && userId === owner) {
            const session = (conn.identity as ClientIdentity).session;
            if (session !== undefined) rememberStepUp(approval.callId, session);
          }

          if (settled.status === "approved" && screenGrant) {
            const { grant, evicted } = putScreenGrant(
              owner,
              screenGrant.deviceId,
              screenGrant.botId,
              screenGrant.conversationId,
            );
            const siblingSettled: Approval[] = [];
            try {
              stream.commit((emit) => {
                for (const gone of evicted) emitScreenGrant(emit, gone, null);
                emitScreenGrant(emit, grant, grant.expiresAt);
                const device = storage.devices.getAccessible(
                  owner,
                  grant.deviceId,
                );
                const where = device ? ` on ${device.name}` : "";
                for (const uid of new Set([userId, grant.userId])) {
                  writeAudit(uid, {
                    kind: "screen_session.granted",
                    botId: grant.botId,
                    deviceId: grant.deviceId,
                    approvalId: approval.id,
                    decision: "approve",
                    approverUserId: userId,
                    summary: `Allowed screen control${where} for 10 minutes`,
                    detail: {
                      conversationId: grant.conversationId,
                      expiresAt: grant.expiresAt,
                    },
                  });
                }
                // Auto-approve any sibling pending screen-session approvals from the same
                // bot/device/conversation (or linked task) so parallel tool calls never
                // force a second approval click.
                const grantedScopeCids = new Set(
                  linkedConversationIds(owner, grant.conversationId),
                );
                const pending = storage.approvals.list(owner, {
                  status: "pending",
                });
                for (const other of pending) {
                  if (other.id === approval.id) continue;
                  if (other.permissionGrant !== undefined) continue;
                  if (other.deviceId !== grant.deviceId) continue;
                  if (other.privileged || other.risk === "destructive")
                    continue;
                  if (!isScreenSessionTool(other.tool)) continue;
                  if ((waiters.get(other.id)?.size ?? 0) === 0) continue;
                  if (now() >= other.expiresAt) continue;
                  if (hasRecordedSecret(other, device)) continue;
                  const otherRun = storage.runs.get(owner, other.runId);
                  if (!otherRun || otherRun.botId !== grant.botId) continue;
                  if (
                    otherRun.trigger === "routine" ||
                    otherRun.routineId !== undefined ||
                    isRoutineOriginatedRun(storage.runs, owner, otherRun)
                  ) {
                    continue;
                  }
                  const otherCids = linkedConversationIds(
                    owner,
                    other.conversationId,
                  );
                  if (!otherCids.some((c) => grantedScopeCids.has(c))) continue;
                  const resolvedOther = storage.approvals.resolve(
                    owner,
                    other.id,
                    {
                      status: "approved",
                      decidedBy: userId,
                      decidedAt: now(),
                      scope: "screen_session",
                    },
                  );
                  if (resolvedOther) {
                    emit(userId, {
                      type: "approval.resolved",
                      data: { approval: resolvedOther },
                    });
                    siblingSettled.push(resolvedOther);
                  }
                }
              });
            } catch (e) {
              screenGrants.delete(grant.key);
              notifyScreenSessionEnded(grant);
              logger.warn("a screen-control grant couldn't be announced", {
                error: e instanceof Error ? e.name : "unknown",
              });
            }
            for (const other of siblingSettled) {
              for (const w of [...(waiters.get(other.id) ?? [])]) {
                w.settle(other.status, other.scope);
              }
            }
          }

          for (const w of [...(waiters.get(approval.id) ?? [])]) {
            w.settle(settled.status, settled.scope);
          }
          return { status: settled.status };
        },

        "approvals.screenSessionEnd": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const targetCids =
            p.conversationId !== undefined
              ? new Set(linkedConversationIds(userId, p.conversationId))
              : undefined;
          const ended: ScreenGrant[] = [];
          for (const [key, grant] of [...screenGrants]) {
            if (grant.userId !== userId || grant.deviceId !== p.deviceId) {
              continue;
            }
            if (targetCids !== undefined) {
              const grantCids = linkedConversationIds(
                userId,
                grant.conversationId,
              );
              if (!grantCids.some((c) => targetCids.has(c))) {
                continue;
              }
            }
            screenGrants.delete(key);
            if (grant.expiresAt > now()) ended.push(grant);
            else notifyScreenSessionEnded(grant);
          }
          if (ended.length > 0) {
            for (const grant of ended) notifyScreenSessionEnded(grant);
            try {
              stream.commit((emit) => {
                for (const grant of ended) {
                  emitScreenGrant(emit, grant, null);
                  writeAudit(grant.userId, {
                    kind: "screen_session.ended",
                    botId: grant.botId,
                    deviceId: grant.deviceId,
                    decision: "end",
                    summary: "Ended screen control for this conversation",
                    detail: { conversationId: grant.conversationId },
                  });
                }
              });
            } catch (e) {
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
          const originalDefault = current.defaultName ?? current.name;
          const nextName = p.name === null ? originalDefault : p.name;
          const nextDefaultName =
            p.name === null || nextName === originalDefault
              ? null
              : originalDefault;
          return {
            device: updateOwnedDevice(
              userId,
              current.id,
              { name: nextName, defaultName: nextDefaultName },
              "device.renamed",
              { via: "device.rename", reset: p.name === null },
            ),
          };
        },

        "device.setPolicy": (conn: ClientConnection, p) => {
          const policy = "mode" in p ? approvalPolicy(p.mode) : p.policy;
          const updated = updateOwnedDevice(
            conn.identity.userId,
            p.deviceId,
            { policy },
            "policy.changed",
            { via: "setPolicy", policy },
          );
          judgeCache.clear();
          return { device: updated };
        },

        "device.setBotOnly": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          if (!storage.devices.get(userId, p.deviceId)) throw notFound();
          const updated = updateOwnedDevice(
            userId,
            p.deviceId,
            { botOnly: p.botOnly ? true : null },
            "policy.changed",
            { via: "device.setBotOnly", botOnly: p.botOnly },
          );
          judgeCache.clear();
          return { device: updated };
        },

        "device.share": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const device = storage.devices.get(userId, p.deviceId);
          if (!device || device.revokedAt !== undefined) throw notFound();
          const target = storage.users.get(p.targetUserId);
          if (p.targetUserId === userId || !target || target.disabled) {
            throw invalid(
              "targetUserId must be another active user of this Hub",
            );
          }
          if (!p.shared) {
            const updated = stream.commit((emit) => {
              const removed = storage.devices.removeShareForRecipient(
                userId,
                device.id,
                p.targetUserId,
              );
              const fresh = storage.devices.get(userId, device.id);
              if (!fresh) throw notFound();
              if (removed) {
                emit(p.targetUserId, {
                  type: "device.deleted",
                  data: { deviceId: device.id },
                });
              }
              emitDevice(emit, fresh);
              writeAudit(userId, {
                kind: "device.shared",
                deviceId: fresh.id,
                detail: { targetUserId: p.targetUserId, shared: false },
              });
              return fresh;
            });
            judgeCache.clear();
            return { device: updated };
          }
          const existingShares = storage.devices.listShares(userId, device.id);
          const alreadyShared = existingShares.some(
            (s) => s.recipientUserId === p.targetUserId,
          );
          if (
            !alreadyShared &&
            existingShares.length >= DEVICE_SHARE_LIMITS.sharesPerDevice
          ) {
            throw invalid("this device is shared with too many users");
          }
          const level = p.level ?? "read_only";
          const scope = p.scope ?? "whole";
          let allowedFolders: string[] | null = null;
          if (scope === "folders") {
            const rawFolders = p.allowedFolders ?? [];
            if (rawFolders.length === 0) {
              throw invalid("choose at least one folder to share");
            }
            const normalized: string[] = [];
            const seen = new Set<string>();
            for (const folder of rawFolders) {
              const reason = deviceShareFolderRefusal(folder, {
                home: device.info?.homeDir,
              });
              if (reason) throw invalid(reason);
              const clean = normalizeDeviceShareFolder(folder);
              if (!seen.has(clean)) {
                seen.add(clean);
                normalized.push(clean);
              }
            }
            allowedFolders = normalized;
          }
          const updated = stream.commit((emit) => {
            storage.devices.upsertShare(userId, {
              deviceId: device.id,
              recipientUserId: p.targetUserId,
              level,
              scope,
              allowedFolders,
              at: now(),
            });
            const fresh = storage.devices.get(userId, device.id);
            if (!fresh) throw notFound();
            emitDevice(emit, fresh);
            writeAudit(userId, {
              kind: "device.shared",
              deviceId: fresh.id,
              detail: {
                targetUserId: p.targetUserId,
                shared: true,
                level,
                scope,
                ...(allowedFolders ? { allowedFolders } : {}),
              },
            });
            return fresh;
          });
          judgeCache.clear();
          return { device: updated };
        },

        "device.share.list": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          if (p.deviceId !== undefined) {
            const owned = storage.devices.get(userId, p.deviceId);
            if (!owned || owned.revokedAt !== undefined) throw notFound();
          }
          const ownedDevices = storage.devices
            .list(userId)
            .filter((d) => d.revokedAt === undefined);
          const shares: DeviceShareView[] = storage.devices
            .listShares(userId, p.deviceId)
            .map(({ ownerUserId: _o, ...share }) => ({
              ...share,
              recipientName:
                storage.users.get(share.recipientUserId)?.displayName ??
                "Removed member",
            }));
          const recipients =
            ownedDevices.length > 0 ? storage.users.shareTargets(userId) : [];
          return { shares, recipients };
        },

        "device.share.upsert": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const device = storage.devices.get(userId, p.deviceId);
          if (!device || device.revokedAt !== undefined) throw notFound();
          const target = storage.users.get(p.recipientUserId);
          if (p.recipientUserId === userId || !target || target.disabled) {
            throw invalid(
              "recipientUserId must be another active user of this Hub",
            );
          }
          const existingShares = storage.devices.listShares(userId, device.id);
          const alreadyShared = existingShares.some(
            (s) => s.recipientUserId === p.recipientUserId,
          );
          if (
            !alreadyShared &&
            existingShares.length >= DEVICE_SHARE_LIMITS.sharesPerDevice
          ) {
            throw new RpcError(
              ErrorCode.Conflict,
              "this device is shared with too many users",
            );
          }
          let allowedFolders: string[] | null = null;
          if (p.scope === "folders") {
            const rawFolders = p.allowedFolders ?? [];
            if (rawFolders.length === 0) {
              throw invalid("choose at least one folder to share");
            }
            const normalized: string[] = [];
            const seen = new Set<string>();
            for (const folder of rawFolders) {
              const reason = deviceShareFolderRefusal(folder, {
                home: device.info?.homeDir,
              });
              if (reason) throw invalid(reason);
              const clean = normalizeDeviceShareFolder(folder);
              if (!seen.has(clean)) {
                seen.add(clean);
                normalized.push(clean);
              }
            }
            allowedFolders = normalized;
          }
          const result = stream.commit((emit) => {
            const saved = storage.devices.upsertShare(userId, {
              deviceId: device.id,
              recipientUserId: p.recipientUserId,
              level: p.level,
              scope: p.scope,
              allowedFolders,
              at: now(),
            });
            const fresh = storage.devices.get(userId, device.id);
            if (!fresh) throw notFound();
            emitDevice(emit, fresh);
            writeAudit(userId, {
              kind: "device.shared",
              deviceId: fresh.id,
              detail: {
                shareId: saved.id,
                targetUserId: saved.recipientUserId,
                shared: true,
                level: saved.level,
                scope: saved.scope,
                ...(saved.allowedFolders
                  ? { allowedFolders: saved.allowedFolders }
                  : {}),
              },
            });
            const { ownerUserId: _o, ...rest } = saved;
            const shareView: DeviceShareView = {
              ...rest,
              recipientName: target.displayName,
            };
            return { share: shareView, device: fresh };
          });
          judgeCache.clear();
          return result;
        },

        "device.share.remove": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const existing = storage.devices.getShareById(userId, p.shareId);
          if (!existing) return { removed: false };
          const result = stream.commit((emit) => {
            const removed = storage.devices.removeShare(userId, p.shareId);
            if (!removed) return { removed: false as const };
            emit(removed.recipientUserId, {
              type: "device.deleted",
              data: { deviceId: removed.deviceId },
            });
            const fresh = storage.devices.get(userId, removed.deviceId);
            if (fresh) emitDevice(emit, fresh);
            writeAudit(userId, {
              kind: "device.shared",
              deviceId: removed.deviceId,
              detail: {
                shareId: removed.id,
                targetUserId: removed.recipientUserId,
                shared: false,
              },
            });
            return {
              removed: true as const,
              ...(fresh ? { device: fresh } : {}),
            };
          });
          judgeCache.clear();
          return result;
        },

        "user.setAvatar": (conn: ClientConnection, p) => {
          const user = storage.users.update(conn.identity.userId, {
            avatar: p.avatar,
          });
          if (!user) throw notFound();
          return { user };
        },

        "approval.settings.get": (conn: ClientConnection) =>
          approvalSettings(conn.identity.userId),

        "approval.setBotDeviceMode": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const bot = storage.bots.getVisible(userId, p.botId);
          if (!bot || bot.userId !== userId) throw notFound();
          const device = storage.devices.getAccessible(userId, p.deviceId);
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
            writeAudit(userId, {
              kind: "mode.changed",
              deviceId: device.id,
              botId: bot.id,
              detail: { via: "approval.setBotDeviceMode", mode: p.mode },
            });
          });
          judgeCache.clear();
          return {
            botId: bot.id,
            deviceId: device.id,
            mode: p.mode,
            overrides: approvalSettings(userId).overrides,
          };
        },

        "user.setApprovalMode": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          const result = stream.commit((emit) => {
            const user = storage.users.update(userId, { approvalMode: p.mode });
            if (!user) throw notFound();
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
            writeAudit(userId, {
              kind: "mode.changed",
              detail: { mode: p.mode },
            });
            return { user, devices };
          });
          judgeCache.clear();
          return result;
        },
      },
    },
  };

  return {
    authorize,
    requestPermission,
    requestElicitation,
    clearRun(runId: RunId) {
      const prefix = `${runId}:`;
      for (const k of [...deniedPermissionKeys]) {
        if (k.startsWith(prefix)) deniedPermissionKeys.delete(k);
      }
      judgeCache.clearRun(runId);
      clearRunTaintProvenance(runId);
    },
    clearJudgeCache() {
      judgeCache.clear();
    },
    clearJudgeCacheForUser(userId: UserId) {
      judgeCache.clearUser(userId);
    },
    cancelForConversation,
    policyVerdict: (call: CallToAuthorize): Verdict => verdictFor(call).verdict,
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
    hasActiveScreenSession(
      userId: UserId,
      deviceId: DeviceId,
      conversationId: ConversationId,
    ): number | null {
      const at = now();
      const targetCids = new Set(linkedConversationIds(userId, conversationId));
      let best: number | null = null;
      for (const [key, grant] of screenGrants) {
        if (grant.expiresAt <= at) {
          screenGrants.delete(key);
          notifyScreenSessionEnded(grant);
          continue;
        }
        if (grant.userId !== userId || grant.deviceId !== deviceId) continue;
        const grantCids = linkedConversationIds(userId, grant.conversationId);
        if (!grantCids.some((c) => targetCids.has(c))) continue;
        if (best === null || grant.expiresAt > best) best = grant.expiresAt;
      }
      return best;
    },
    onScreenSessionEnded(
      listener: (grant: {
        userId: UserId;
        deviceId: DeviceId;
        conversationId: ConversationId;
      }) => void,
    ): () => void {
      onScreenSessionEndedListeners.add(listener);
      return () => {
        onScreenSessionEndedListeners.delete(listener);
      };
    },
    get pending() {
      let n = 0;
      for (const set of waiters.values()) n += set.size;
      return n;
    },
    close() {
      judgeCache.clear();
      for (const [id, set] of [...waiters]) {
        for (const w of [...set]) close(w.userId, id, "cancelled");
      }
    },
  };
}

export type Approvals = ReturnType<typeof createApprovals>;
