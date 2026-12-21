/**
 * Unified "Needs You" Inbox pure selector (`packages/ui/src/inbox/needs-you.ts`).
 *
 * Aggregates ONLY urgent, blocking actions that genuinely require human input:
 * 1. Pending approvals (`status === "pending"`) — chat, task, and shared-device asks
 * 2. Interactive handoffs — pending secret/vault/sudo requests, active browser/desktop takeovers
 * 3. Blocked / waiting background tasks (`awaiting_approval`, `failed`, `waitingForInput`, `blocked`)
 * 4. External Bot Bridge requests awaiting owner attention or failed
 * 5. Failed routines (`lastStatus === "failed"`)
 *
 * Opportunistic Held Secrets (detected credentials scrubbed into Secret Vault) are intentionally
 * EXCLUDED from urgent Needs You items and badge counts; they live in Secret Vault and may show
 * as a single compact non-urgent notice via {@link selectPendingQuarantines}.
 */
import type { ConversationMessages } from "@bokybot/client";
import type {
  Approval,
  Bot,
  BrowserHelp,
  Conversation,
  DesktopHelp,
  Device,
  Message,
  Routine,
  Run,
  SecretQuarantine,
  SecretRequest,
  Task,
  UserId,
} from "@bokybot/protocol";
import { TERMINAL_RUN_STATUSES } from "@bokybot/protocol";
import {
  approvalHeadline,
  approvalReason,
  isPermissionApproval,
} from "../chat/ApprovalCard.tsx";
import { humanizeToolSource, isPending } from "../quarantine/quarantine.ts";
import { secretUseText } from "../vault/SecretCard.tsx";
import { VAULT_TYPE_TEXT } from "../vault/vault.ts";

export type NeedsYouKind =
  | "approval"
  | "secret"
  | "browser_help"
  | "desktop_help"
  | "task"
  | "external_app"
  | "routine";

export type NeedsYouCategory =
  | "approvals"
  | "tasks"
  | "external_apps"
  | "routines";

export interface NeedsYouItem {
  readonly id: string;
  readonly kind: NeedsYouKind;
  readonly category: NeedsYouCategory;
  /** 0 = urgent interactive prompt, 1 = blocked task / external app, 2 = failed routine. */
  readonly urgency: 0 | 1 | 2;
  readonly timestamp: number;
  readonly expiresAt?: number | undefined;
  readonly title: string;
  readonly summary: string;
  /** Plain-English context of where this came from (e.g. task or topic chat title). */
  readonly contextLabel?: string | undefined;
  /** Plain-English reason why it's asking or where the input will go. */
  readonly why?: string | undefined;
  /** Highlighted caution (Boss Auto-mode flag, sudo/admin access, or tainted run). */
  readonly warning?: string | undefined;
  readonly botId?: Bot["id"] | undefined;
  readonly botName?: string | undefined;
  readonly deviceName?: string | undefined;
  readonly conversationId?: Conversation["id"] | undefined;
  readonly taskId?: Task["id"] | undefined;
  readonly routineId?: Routine["id"] | undefined;
  readonly externalAppName?: string | undefined;
  readonly approval?: Approval | undefined;
  readonly secretRequest?: SecretRequest | undefined;
  readonly browserHelp?: BrowserHelp | undefined;
  readonly desktopHelp?: DesktopHelp | undefined;
  readonly task?: Task | undefined;
  readonly routine?: Routine | undefined;
}

/** Optional runtime/fixture flags a task object may carry in tests or future extensions. */
type TaskWithOptionalFlags = Task & {
  readonly waitingForInput?: boolean | undefined;
  readonly blocked?: boolean | undefined;
};

export interface NeedsYouSelectorInput {
  readonly approvals?: Readonly<Record<string, Approval>> | readonly Approval[];
  readonly secretRequests?:
    | Readonly<Record<string, SecretRequest>>
    | readonly SecretRequest[];
  readonly browserHelps?:
    | Readonly<Record<string, BrowserHelp>>
    | readonly BrowserHelp[];
  readonly desktopHelps?:
    | Readonly<Record<string, DesktopHelp>>
    | readonly DesktopHelp[];
  /** Retained for caller compatibility; held secrets are non-urgent and excluded from Needs You. */
  readonly quarantines?:
    | Readonly<Record<string, SecretQuarantine>>
    | readonly SecretQuarantine[];
  readonly tasks?:
    | Readonly<Record<string, TaskWithOptionalFlags>>
    | readonly TaskWithOptionalFlags[];
  readonly conversations?:
    | Readonly<Record<string, Conversation>>
    | readonly Conversation[];
  readonly messages?: Readonly<
    Record<string, ConversationMessages | readonly Message[]>
  >;
  readonly runs?: Readonly<Record<string, Run>>;
  readonly runIds?: Readonly<Record<string, readonly string[]>>;
  readonly routines?: readonly Routine[];
  readonly bots?: readonly Bot[];
  readonly devices?: Readonly<Record<string, Device>> | readonly Device[];
  readonly currentUserId?: UserId | undefined;
  readonly now?: number | undefined;
}

function valuesOf<T>(
  collection: Readonly<Record<string, T>> | readonly T[] | undefined,
): readonly T[] {
  if (!collection) return [];
  if (Array.isArray(collection)) return collection;
  return Object.values(collection as Readonly<Record<string, T>>);
}

function finalMessagesOf(
  entry: ConversationMessages | readonly Message[] | undefined,
): readonly Message[] {
  if (!entry) return [];
  if (Array.isArray(entry)) return entry;
  return (entry as ConversationMessages).final;
}

function threadContextLabel(
  task: Task | undefined,
  conv: Conversation | undefined,
  botName: string | undefined,
): string | undefined {
  if (task?.title?.trim()) return `Task: ${task.title.trim()}`;
  const convTitle = conv?.title?.trim();
  if (!convTitle) return undefined;
  // Avoid repeating the bot's own name as a "Chat: Boss" label on the default main thread.
  if (botName && convTitle.toLowerCase() === botName.toLowerCase()) {
    return "Main chat";
  }
  return `Chat: ${convTitle}`;
}

function secretRequestDeviceId(req: SecretRequest): string | undefined {
  const use = req.use;
  if (use.kind === "sudo" || use.kind === "terminal" || use.kind === "file") {
    return use.deviceId;
  }
  return undefined;
}

function secretRequestTitle(
  req: SecretRequest,
  deviceName: string | undefined,
): string {
  if (req.use.kind === "sudo" || req.use.kind === "terminal") {
    return deviceName
      ? `Sudo password for ${deviceName}`
      : "Sudo password requested";
  }
  const label = req.label.trim();
  if (req.item) {
    const typeLabel = VAULT_TYPE_TEXT[req.item.type];
    return label ? `${typeLabel}: ${label}` : `${typeLabel} requested`;
  }
  return label ? `Secret requested: ${label}` : "Secret requested";
}

/**
 * Selects pending, unexpired Held Secrets for the non-urgent Secret Vault notice.
 * Never counted in the urgent Needs You badge.
 */
export function selectPendingQuarantines(
  quarantines:
    | Readonly<Record<string, SecretQuarantine>>
    | readonly SecretQuarantine[]
    | undefined,
  now = Date.now(),
): SecretQuarantine[] {
  return valuesOf(quarantines)
    .filter((q) => isPending(q, now))
    .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
}

export function selectNeedsYouItems(
  input: NeedsYouSelectorInput,
): NeedsYouItem[] {
  const now = input.now;
  const botById = new Map<string, Bot>(
    (input.bots ?? []).map((b) => [b.id, b]),
  );
  const deviceById = new Map<string, Device>(
    valuesOf(input.devices).map((d) => [d.id, d]),
  );
  const convList = valuesOf(input.conversations);
  const convById = new Map<string, Conversation>(
    convList.map((c) => [c.id, c]),
  );
  const taskList = valuesOf(input.tasks);
  const taskByConvId = new Map<string, TaskWithOptionalFlags>(
    taskList.map((t) => [t.conversationId, t]),
  );
  const runs = input.runs ?? {};
  const runIdsByConv = input.runIds ?? {};

  const items: NeedsYouItem[] = [];
  const conversationsWithInteractivePrompt = new Set<string>();

  // 1. Pending approvals
  for (const approval of valuesOf(input.approvals)) {
    if (approval.status !== "pending") continue;
    if (now !== undefined && approval.expiresAt <= now) continue;
    if (
      input.currentUserId !== undefined &&
      approval.deciderId !== undefined &&
      approval.deciderId !== input.currentUserId
    ) {
      continue;
    }
    const permGrant = approval.permissionGrant;
    const conv = convById.get(approval.conversationId);
    const task = taskByConvId.get(approval.conversationId);
    const botId = conv?.botId ?? task?.botId ?? permGrant?.botId;
    const bot = botId ? botById.get(botId) : undefined;
    const device = approval.deviceId
      ? deviceById.get(approval.deviceId)
      : permGrant?.kind === "device"
        ? deviceById.get(permGrant.deviceId)
        : undefined;
    conversationsWithInteractivePrompt.add(approval.conversationId);

    const headline = approvalHeadline(approval);
    const toolLabel = humanizeToolSource(approval.tool);
    const summary =
      (permGrant?.justification ? `Reason: ${permGrant.justification}` : "") ||
      approval.summary.trim() ||
      toolLabel;
    const contextLabel = threadContextLabel(
      task,
      conv,
      bot?.name ?? permGrant?.botName,
    );
    const bossFlag = approval.bossReason?.trim();
    const why = approvalReason(approval);
    const warning = bossFlag
      ? `Boss flagged: ${bossFlag}`
      : isPermissionApproval(approval) && approval.reason === "tainted"
        ? `Caution: ${why}`
        : approval.privileged
          ? "Needs administrator (sudo) access — approved one at a time."
          : undefined;

    items.push({
      id: `approval:${approval.id}`,
      kind: "approval",
      category: "approvals",
      urgency: 0,
      timestamp: approval.createdAt,
      expiresAt: approval.expiresAt,
      title: headline,
      summary,
      ...(contextLabel ? { contextLabel } : {}),
      why,
      ...(warning ? { warning } : {}),
      botId,
      botName: bot?.name ?? permGrant?.botName,
      deviceName:
        device?.name ??
        (permGrant?.kind === "device" ? permGrant.deviceName : undefined),
      conversationId: approval.conversationId,
      ...(task ? { taskId: task.id, task } : {}),
      ...(conv?.externalApp ? { externalAppName: conv.externalApp.name } : {}),
      approval,
    });
  }

  // 2. Pending secret / vault / sudo requests
  for (const req of valuesOf(input.secretRequests)) {
    if (req.status !== "pending") continue;
    if (now !== undefined && req.expiresAt <= now) continue;
    const conv = convById.get(req.conversationId);
    const task = taskByConvId.get(req.conversationId);
    const botId = conv?.botId ?? task?.botId;
    const bot = botId ? botById.get(botId) : undefined;
    const devId = secretRequestDeviceId(req);
    const device = devId ? deviceById.get(devId) : undefined;
    conversationsWithInteractivePrompt.add(req.conversationId);

    const contextLabel = threadContextLabel(task, conv, bot?.name);
    const destination = secretUseText(req, device?.name);
    const warning = req.tainted
      ? "Caution: this run read external content before asking for this secret."
      : undefined;

    items.push({
      id: `secret:${req.id}`,
      kind: "secret",
      category: "approvals",
      urgency: 0,
      timestamp: req.createdAt,
      expiresAt: req.expiresAt,
      title: secretRequestTitle(req, device?.name),
      summary: req.purpose,
      ...(contextLabel ? { contextLabel } : {}),
      why: destination,
      ...(warning ? { warning } : {}),
      botId,
      botName: bot?.name,
      ...(device?.name ? { deviceName: device.name } : {}),
      conversationId: req.conversationId,
      ...(task ? { taskId: task.id, task } : {}),
      secretRequest: req,
    });
  }

  // 3. Active browser & desktop help handoffs
  for (const help of valuesOf(input.browserHelps)) {
    if (help.status !== "waiting" && help.status !== "watching") continue;
    if (now !== undefined && help.expiresAt <= now) continue;
    const conv = convById.get(help.conversationId);
    const bot = botById.get(help.botId);
    const task = taskByConvId.get(help.conversationId);
    conversationsWithInteractivePrompt.add(help.conversationId);
    const contextLabel = threadContextLabel(task, conv, bot?.name);

    items.push({
      id: `browser:${help.id}`,
      kind: "browser_help",
      category: "approvals",
      urgency: 0,
      timestamp: help.createdAt,
      expiresAt: help.expiresAt,
      title: `Browser help needed on ${help.host}`,
      summary: help.reason,
      ...(contextLabel ? { contextLabel } : {}),
      why: "Paused waiting for you to complete this step in the browser.",
      botId: help.botId,
      botName: bot?.name,
      conversationId: help.conversationId,
      ...(task ? { taskId: task.id, task } : {}),
      browserHelp: help,
    });
  }

  for (const help of valuesOf(input.desktopHelps)) {
    if (help.status !== "waiting") continue;
    if (now !== undefined && help.expiresAt <= now) continue;
    const conv = convById.get(help.conversationId);
    const bot = botById.get(help.botId);
    const task = taskByConvId.get(help.conversationId);
    conversationsWithInteractivePrompt.add(help.conversationId);
    const contextLabel = threadContextLabel(task, conv, bot?.name);

    items.push({
      id: `desktop:${help.id}`,
      kind: "desktop_help",
      category: "approvals",
      urgency: 0,
      timestamp: help.createdAt,
      expiresAt: help.expiresAt,
      title: "Desktop help needed",
      summary: help.reason,
      ...(contextLabel ? { contextLabel } : {}),
      why: "Paused waiting for you to take over in the desktop box.",
      botId: help.botId,
      botName: bot?.name,
      conversationId: help.conversationId,
      ...(task ? { taskId: task.id, task } : {}),
      desktopHelp: help,
    });
  }

  // 4. Blocked / waiting background tasks
  for (const task of taskList) {
    if (task.state !== "working") continue;
    if (conversationsWithInteractivePrompt.has(task.conversationId)) continue;

    const convRunIds = runIdsByConv[task.conversationId];
    const latestRunId = convRunIds?.at(-1) ?? task.lastRunId;
    const latestRun = latestRunId ? runs[latestRunId] : undefined;
    const effectiveStatus = latestRun?.status ?? task.lastRunStatus;

    const explicitlyBlocked =
      task.waitingForInput === true ||
      task.blocked === true ||
      effectiveStatus === "awaiting_approval" ||
      effectiveStatus === "failed";

    if (!explicitlyBlocked) continue;

    const bot = botById.get(task.botId);
    const reason =
      effectiveStatus === "failed"
        ? latestRun?.error?.message || "Last task run failed — needs review."
        : effectiveStatus === "awaiting_approval"
          ? "Task is waiting on an approval decision."
          : "Task is blocked waiting for your input.";

    items.push({
      id: `task:${task.id}`,
      kind: "task",
      category: "tasks",
      urgency: 1,
      timestamp: task.updatedAt,
      title: task.title,
      summary: reason,
      botId: task.botId,
      botName: bot?.name,
      conversationId: task.conversationId,
      taskId: task.id,
      task,
    });
  }

  // 5. External Bot Bridge requests awaiting owner attention
  for (const conv of convList) {
    if (!conv.externalApp || conv.archivedAt !== undefined) continue;
    if (conversationsWithInteractivePrompt.has(conv.id)) continue;

    const convRunIds = runIdsByConv[conv.id] ?? [];
    const latestRunId = convRunIds.at(-1);
    const latestRun = latestRunId ? runs[latestRunId] : undefined;
    const isActivelyRunning =
      latestRun !== undefined &&
      !TERMINAL_RUN_STATUSES.includes(latestRun.status) &&
      latestRun.status !== "awaiting_approval";
    if (isActivelyRunning) continue;

    const msgs = finalMessagesOf(input.messages?.[conv.id]);
    const lastMsg = msgs.at(-1);
    const runBlocked =
      latestRun?.status === "awaiting_approval" ||
      latestRun?.status === "failed";
    const unansweredAppTurn = lastMsg?.role === "user";

    if (!runBlocked && !unansweredAppTurn) continue;

    const bot = botById.get(conv.botId);
    const preview =
      latestRun?.status === "failed"
        ? latestRun.error?.message || "External app turn failed."
        : lastMsg?.text?.trim().slice(0, 140) ||
          `Request from ${conv.externalApp.name} needs review.`;

    items.push({
      id: `ext:${conv.id}`,
      kind: "external_app",
      category: "external_apps",
      urgency: 1,
      timestamp: lastMsg?.createdAt ?? latestRun?.startedAt ?? conv.updatedAt,
      title: `${conv.externalApp.name}${bot ? ` → ${bot.name}` : ""}`,
      summary: preview,
      botId: conv.botId,
      botName: bot?.name,
      conversationId: conv.id,
      externalAppName: conv.externalApp.name,
    });
  }

  // 6. Failed routines (strictly failures — zero status-echo spam!)
  for (const routine of input.routines ?? []) {
    if (routine.lastStatus !== "failed") continue;
    const bot = botById.get(routine.botId);
    items.push({
      id: `routine:${routine.id}`,
      kind: "routine",
      category: "routines",
      urgency: 2,
      timestamp: routine.lastRunAt ?? routine.updatedAt,
      title: routine.title,
      summary: `Scheduled routine failed${bot ? ` (${bot.name})` : ""}.`,
      botId: routine.botId,
      botName: bot?.name,
      conversationId: routine.conversationId,
      routineId: routine.id,
      routine,
    });
  }

  // Sort by urgency tier ascending, then soonest-expiring urgent prompts, then recency descending.
  items.sort((a, b) => {
    if (a.urgency !== b.urgency) return a.urgency - b.urgency;
    if (
      a.urgency === 0 &&
      a.expiresAt !== undefined &&
      b.expiresAt !== undefined &&
      a.expiresAt !== b.expiresAt
    ) {
      return a.expiresAt - b.expiresAt;
    }
    return b.timestamp - a.timestamp;
  });

  return items;
}
