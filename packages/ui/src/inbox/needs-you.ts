/**
 * Unified "Needs You" Inbox pure selector (`packages/ui/src/inbox/needs-you.ts`).
 *
 * Aggregates actionable items that genuinely require human input across:
 * 1. Pending approvals (`status === "pending"`) — chat, task, and shared-device waiting asks
 * 2. Interactive handoffs — pending secret requests, active browser/desktop takeovers, held secrets
 * 3. Blocked / waiting background tasks (`awaiting_approval`, `failed`, `waitingForInput`, `blocked`)
 * 4. External Bot Bridge requests awaiting owner attention or failed
 * 5. Failed routines (`lastStatus === "failed"`)
 *
 * Deliberately excludes normal status echoes (succeeded routines, running tasks, normal replies)
 * so the inbox stays zero-noise and high-signal.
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
import { quarantineSourceText } from "../quarantine/quarantine.ts";

export type NeedsYouKind =
  | "approval"
  | "secret"
  | "browser_help"
  | "desktop_help"
  | "quarantine"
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
  readonly quarantine?: SecretQuarantine | undefined;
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
    const conv = convById.get(approval.conversationId);
    const task = taskByConvId.get(approval.conversationId);
    const botId = conv?.botId ?? task?.botId;
    const bot = botId ? botById.get(botId) : undefined;
    const device = approval.deviceId
      ? deviceById.get(approval.deviceId)
      : undefined;
    conversationsWithInteractivePrompt.add(approval.conversationId);

    items.push({
      id: `approval:${approval.id}`,
      kind: "approval",
      category: "approvals",
      urgency: 0,
      timestamp: approval.createdAt,
      expiresAt: approval.expiresAt,
      title: `${approval.tool}${bot ? ` · ${bot.name}` : ""}`,
      summary: approval.summary,
      botId,
      botName: bot?.name,
      deviceName: device?.name,
      conversationId: approval.conversationId,
      ...(task ? { taskId: task.id, task } : {}),
      ...(conv?.externalApp ? { externalAppName: conv.externalApp.name } : {}),
      approval,
    });
  }

  // 2. Pending secret requests
  for (const req of valuesOf(input.secretRequests)) {
    if (req.status !== "pending") continue;
    if (now !== undefined && req.expiresAt <= now) continue;
    const conv = convById.get(req.conversationId);
    const task = taskByConvId.get(req.conversationId);
    const botId = conv?.botId ?? task?.botId;
    const bot = botId ? botById.get(botId) : undefined;
    conversationsWithInteractivePrompt.add(req.conversationId);

    items.push({
      id: `secret:${req.id}`,
      kind: "secret",
      category: "approvals",
      urgency: 0,
      timestamp: req.createdAt,
      expiresAt: req.expiresAt,
      title: `${req.label}${bot ? ` · ${bot.name}` : ""}`,
      summary: req.purpose,
      botId,
      botName: bot?.name,
      conversationId: req.conversationId,
      ...(task ? { taskId: task.id, task } : {}),
      secretRequest: req,
    });
  }

  // 3. Active browser & desktop help handoffs
  for (const help of valuesOf(input.browserHelps)) {
    if (help.status !== "waiting" && help.status !== "watching") continue;
    if (now !== undefined && help.expiresAt <= now) continue;
    const bot = botById.get(help.botId);
    const task = taskByConvId.get(help.conversationId);
    conversationsWithInteractivePrompt.add(help.conversationId);

    items.push({
      id: `browser:${help.id}`,
      kind: "browser_help",
      category: "approvals",
      urgency: 0,
      timestamp: help.createdAt,
      expiresAt: help.expiresAt,
      title: `Browser takeover (${help.host})${bot ? ` · ${bot.name}` : ""}`,
      summary: help.reason,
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
    const bot = botById.get(help.botId);
    const task = taskByConvId.get(help.conversationId);
    conversationsWithInteractivePrompt.add(help.conversationId);

    items.push({
      id: `desktop:${help.id}`,
      kind: "desktop_help",
      category: "approvals",
      urgency: 0,
      timestamp: help.createdAt,
      expiresAt: help.expiresAt,
      title: `Desktop assistance needed${bot ? ` · ${bot.name}` : ""}`,
      summary: help.reason,
      botId: help.botId,
      botName: bot?.name,
      conversationId: help.conversationId,
      ...(task ? { taskId: task.id, task } : {}),
      desktopHelp: help,
    });
  }

  // 4. Held / quarantined secrets
  for (const q of valuesOf(input.quarantines)) {
    if (q.status !== "pending") continue;
    if (now !== undefined && q.expiresAt <= now) continue;
    const run = q.runId ? runs[q.runId] : undefined;
    const convId = run?.conversationId;
    const task = convId ? taskByConvId.get(convId) : undefined;
    const botId = run?.botId ?? q.botId;
    const bot = botId ? botById.get(botId) : undefined;
    const device =
      (q.source.kind === "file" || q.source.kind === "tool") &&
      q.source.deviceId
        ? deviceById.get(q.source.deviceId)
        : undefined;
    const sourceText = quarantineSourceText(q.source, device?.name);

    items.push({
      id: `quarantine:${q.id}`,
      kind: "quarantine",
      category: "approvals",
      urgency: 0,
      timestamp: q.createdAt,
      expiresAt: q.expiresAt,
      title: `Held secret (${q.label})${bot ? ` · ${bot.name}` : ""}`,
      summary: `Found ${sourceText} — save to Secret Vault or dismiss.`,
      botId,
      botName: bot?.name,
      ...(device?.name ? { deviceName: device.name } : {}),
      conversationId: convId,
      ...(task ? { taskId: task.id, task } : {}),
      quarantine: q,
    });
  }

  // 5. Blocked / waiting background tasks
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

  // 6. External Bot Bridge requests awaiting owner attention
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

  // 7. Failed routines (strictly failures — zero status-echo spam!)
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
