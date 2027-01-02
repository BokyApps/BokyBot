import {
  type RunId,
  TASK_PROGRESS_STEPS_MAX,
  TASK_PROGRESS_TEXT_MAX,
  type Task,
  type TaskId,
  type TaskProgress,
  type TaskProgressLiveState,
  type TaskProgressStep,
  type TaskProgressStepStatus,
  type TraceStep,
} from "@bokybot/protocol";
import { isAutoRecoveryPrompt } from "../agent/error-recovery.ts";
import type { TodoItem } from "../tools/todo.ts";
import { stripInvisible } from "../tools/types.ts";
import type { TaskLiveState } from "./inspect.ts";
import type { TaskTraceStepRow } from "./repo.ts";

const MAX_TRACKED_TASKS = 512;
const MAX_CHECKLIST_CALL_IDS = 32;
const SAFE_TOOL_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SPOOFING_CHARS =
  /\p{Cf}|[\u{E0100}-\u{E01EF}]|[\uFE00-\uFE0D]|[\uFE0E\uFE0F]{2,}/gu;
const WS_RE = /\s+/g;

/** Minimum interval between persisted micro-activity `task.updated` broadcasts for the same task. */
export const TASK_PROGRESS_MICRO_THROTTLE_MS = 4000;
/** Hard floor even for checklist/hint `immediate` emits so a looping agent cannot flood SQLite `events`. */
export const TASK_PROGRESS_IMMEDIATE_FLOOR_MS = 400;

const CHECKLIST_TOOL_KEYS = new Set([
  "todo",
  "todowrite",
  "update_steps",
  "write_todos",
]);

function normalizeToolKey(rawTool: string): string {
  return rawTool
    .trim()
    .replace(/^mcp_hub_/i, "")
    .replace(/^default_api:/i, "")
    .toLowerCase();
}

export function isChecklistToolName(rawTool: string): boolean {
  return CHECKLIST_TOOL_KEYS.has(normalizeToolKey(rawTool));
}

/**
 * Sanitizes untrusted model/tool strings into a safe single line bounded by `max` chars,
 * guaranteed to satisfy `modelTextLine(max)` without bisecting UTF-16 surrogate pairs.
 */
export function sanitizeProgressText(
  raw: string,
  max = TASK_PROGRESS_TEXT_MAX,
): string {
  let cleaned = "";
  for (const ch of stripInvisible(raw)) {
    const cp = ch.codePointAt(0) ?? 0;
    cleaned +=
      cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029
        ? " "
        : ch;
  }
  const normalized = cleaned
    .replace(SPOOFING_CHARS, "")
    .replace(WS_RE, " ")
    .trim();
  if (normalized.length <= max) return normalized;
  let cut = normalized.slice(0, Math.max(0, max - 1));
  if (cut.length > 0) {
    const lastCode = cut.charCodeAt(cut.length - 1);
    // Avoid leaving a dangling UTF-16 high surrogate before "…".
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut = cut.slice(0, -1);
    }
  }
  return `${cut.trimEnd()}…`;
}

/**
 * Calm, secret-free approval waiting detail derived strictly from the tool category
 * (never copies raw shell commands, cwd paths, env vars, SSH hosts, or terminal lines).
 */
export function describeApprovalWaitingDetail(
  pendingTools: readonly string[],
): string {
  if (pendingTools.length > 1) {
    return `Needs your approval (${pendingTools.length} pending)`;
  }
  const first = pendingTools[0];
  if (!first) return "Needs your approval";
  const key = normalizeToolKey(first);
  switch (key) {
    case "shell":
    case "run_command":
    case "terminal_open":
    case "terminal_send":
      return "Needs your approval to run a command";
    case "files_edit":
    case "files_write":
    case "edit_file":
    case "write_file":
      return "Needs your approval to edit files";
    case "sandbox":
      return "Needs your approval to run in sandbox";
    case "coding_cli":
      return "Needs your approval to run a coding agent";
    case "browser":
      return "Needs your approval to use the browser";
    case "gui_screenshot":
    case "gui_mouse":
    case "gui_keyboard":
    case "gui_batch":
    case "app_open":
    case "desktop":
      return "Needs your approval for desktop control";
    case "secret_http_request":
    case "vault_run":
    case "secret_write_file":
      return "Needs your approval for an authenticated action";
    case "task_spawn":
      return "Needs your approval to start a subtask";
    default:
      return "Needs your approval to continue";
  }
}

export function describePersonWaitingDetail(
  pendingKinds: readonly ("desktop_help" | "browser_help" | "secret_request")[],
): string {
  if (pendingKinds.length > 1) {
    return `Waiting on you (${pendingKinds.length} items)`;
  }
  switch (pendingKinds[0]) {
    case "browser_help":
      return "Waiting for browser handoff";
    case "desktop_help":
      return "Waiting for desktop handoff";
    case "secret_request":
      return "Waiting for secret input";
    default:
      return "Waiting on you";
  }
}

/**
 * Maps a tool name into a calm, secret-free human micro-activity label.
 * Never embeds raw shell commands, file paths, URLs, or arbitrary arguments.
 */
export function humanizeToolActivity(rawTool: string): string {
  const cleaned = sanitizeProgressText(rawTool, 80)
    .replace(/^mcp_hub_/i, "")
    .replace(/^default_api:/i, "")
    .trim();
  const key = cleaned.toLowerCase();

  switch (key) {
    case "shell":
    case "run_command":
    case "terminal_open":
    case "terminal_send":
    case "terminal_read":
      return "Running command…";
    case "sandbox":
      return "Running in sandbox…";
    case "files_read":
    case "read_file":
    case "files_stat":
      return "Reading files…";
    case "files_edit":
    case "edit_file":
    case "files_write":
    case "write_file":
      return "Editing files…";
    case "files_grep":
    case "files_glob":
    case "files_list":
      return "Searching files…";
    case "coding_cli":
      return "Running coding agent…";
    case "browser":
      return "Using browser…";
    case "web_search":
    case "search_web":
    case "web_fetch":
      return "Searching the web…";
    case "wiki_search":
    case "wiki_read":
      return "Checking wiki…";
    case "wiki_write":
    case "wiki_ingest":
    case "wiki_delete":
      return "Updating wiki…";
    case "history_search":
    case "history_list":
    case "history_read":
      return "Checking conversation history…";
    case "tool_telemetry":
      return "Auditing tool timing telemetry…";
    case "usage_summary":
      return "Checking token & cost usage…";
    case "gui_screenshot":
    case "gui_mouse":
    case "gui_keyboard":
    case "gui_batch":
    case "gui_windows":
    case "app_open":
    case "desktop":
      return "Working on desktop…";
    case "todo":
    case "todowrite":
    case "update_steps":
    case "write_todos":
      return "Updating checklist…";
    case "think":
      return "Planning next step…";
    case "skill_read":
      return "Reading guide…";
    case "subagent":
    case "invoke_subagent":
    case "delegate":
    case "order":
    case "swarm":
      return "Coordinating helper agent…";
    case "task_checkin":
      return "Scheduling check-in…";
    case "task_settle":
      return "Wrapping up task…";
    case "task_list":
    case "task_inspect":
      return "Checking task status…";
    case "send_file":
      return "Preparing file…";
    case "sandbox_copy":
      return "Copying file…";
    case "request_permission":
      return "Requesting permission…";
    case "secret_http_request":
    case "vault_run":
    case "secret_write_file":
      return "Running authenticated step…";
    default: {
      if (
        !cleaned ||
        key === "tool" ||
        key === "runtime_other" ||
        !SAFE_TOOL_ID_RE.test(cleaned)
      ) {
        return "Working…";
      }
      const readable = cleaned
        .replace(/[_.:/-]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const short = sanitizeProgressText(readable, 48);
      return short ? `Running ${short}…` : "Working…";
    }
  }
}

function normalizeStepStatus(raw: unknown): TaskProgressStepStatus | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (s === "done" || s === "completed" || s === "complete") return "done";
  if (
    s === "in_progress" ||
    s === "in-progress" ||
    s === "active" ||
    s === "running"
  ) {
    return "in_progress";
  }
  if (s === "pending" || s === "todo" || s === "queued" || s === "skipped") {
    return "pending";
  }
  return null;
}

export function normalizeProgressSteps(
  items: ReadonlyArray<{
    content?: unknown;
    label?: unknown;
    title?: unknown;
    status?: unknown;
  }>,
): TaskProgressStep[] {
  const out: TaskProgressStep[] = [];
  for (const item of items) {
    if (out.length >= TASK_PROGRESS_STEPS_MAX) break;
    const rawLabel =
      typeof item.content === "string"
        ? item.content
        : typeof item.label === "string"
          ? item.label
          : typeof item.title === "string"
            ? item.title
            : "";
    const label = sanitizeProgressText(rawLabel, TASK_PROGRESS_TEXT_MAX);
    const status = normalizeStepStatus(item.status);
    if (!label || !status) continue;
    out.push({ label, status });
  }
  return out;
}

function unwrapToolCallNameAndArgs(
  rawTool: unknown,
  rawArgs: unknown,
): { tool: string; args: Record<string, unknown> } {
  const toolStr = typeof rawTool === "string" ? rawTool : "";
  const argsObj =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};
  if (
    toolStr === "runtime_other" &&
    typeof argsObj.name === "string" &&
    SAFE_TOOL_ID_RE.test(argsObj.name.trim())
  ) {
    const innerArgs =
      argsObj.args &&
      typeof argsObj.args === "object" &&
      !Array.isArray(argsObj.args)
        ? (argsObj.args as Record<string, unknown>)
        : argsObj.input &&
            typeof argsObj.input === "object" &&
            !Array.isArray(argsObj.input)
          ? (argsObj.input as Record<string, unknown>)
          : {};
    return { tool: argsObj.name, args: innerArgs };
  }
  return { tool: toolStr, args: argsObj };
}

/**
 * Extracts checklist steps from a `tool_call` trace step when the tool is `todo` / `mcp_hub_todo`
 * or a harness-native checklist tool (`TodoWrite`, `update_steps`, `write_todos`).
 */
export function extractStepsFromToolCall(
  rawTool: unknown,
  rawArgs: unknown,
): TaskProgressStep[] | null {
  const { tool, args } = unwrapToolCallNameAndArgs(rawTool, rawArgs);
  const key = tool
    .trim()
    .replace(/^mcp_hub_/i, "")
    .replace(/^default_api:/i, "")
    .toLowerCase();

  if (key === "todo") {
    if (args.action !== "write" || !Array.isArray(args.items)) return null;
    const steps = normalizeProgressSteps(
      args.items as ReadonlyArray<Record<string, unknown>>,
    );
    return steps.length > 0 ? steps : null;
  }
  if (key === "todowrite" || key === "write_todos") {
    if (!Array.isArray(args.todos)) return null;
    const steps = normalizeProgressSteps(
      args.todos as ReadonlyArray<Record<string, unknown>>,
    );
    return steps.length > 0 ? steps : null;
  }
  if (key === "update_steps") {
    if (!Array.isArray(args.steps)) return null;
    const steps = normalizeProgressSteps(
      args.steps as ReadonlyArray<Record<string, unknown>>,
    );
    return steps.length > 0 ? steps : null;
  }
  return null;
}

export function extractToolNameFromStep(step: {
  tool?: unknown;
  args?: unknown;
}): string {
  return unwrapToolCallNameAndArgs(step.tool, step.args).tool;
}

export function checklistStructureKey(
  steps: readonly TaskProgressStep[],
): string {
  return steps.map((s) => s.label).join("\n");
}

export function mapInspectLiveStateToProgress(
  task: Pick<Task, "state" | "outcome" | "lastRunStatus">,
  inspectLiveState: TaskLiveState,
): TaskProgressLiveState {
  if (task.state === "settled") {
    if (task.outcome === "not_completed") return "not_completed";
    if (task.lastRunStatus === "failed") return "failed";
    if (task.lastRunStatus === "cancelled") return "cancelled";
    return "completed";
  }
  if (inspectLiveState === "settled") {
    return "completed";
  }
  if (inspectLiveState === "failed" && task.lastRunStatus === "cancelled") {
    return "cancelled";
  }
  return inspectLiveState;
}

export interface ComputeTaskProgressInput {
  task: Pick<
    Task,
    | "state"
    | "outcome"
    | "queuePosition"
    | "checkinAt"
    | "checkinPrompt"
    | "createdAt"
    | "updatedAt"
  >;
  liveState: TaskProgressLiveState;
  steps: readonly TaskProgressStep[];
  /** Substantive tool/turn activity events observed inside the current in-progress step. */
  stepActivityCount: number;
  /** Total substantive activity events observed across this task run. */
  activityCount: number;
  /** Live sanitized tool/blocker micro-activity detail. */
  activeDetail?: string | undefined;
  /** Previous monotonic state for smooth non-regressing determinate progress. */
  previous?:
    | {
        percent?: number | undefined;
        structureKey?: string | undefined;
        completedSteps?: number | undefined;
      }
    | undefined;
  startedAt: number;
  updatedAt: number;
  nextCheckinAt?: number | undefined;
  stalled?: boolean | undefined;
}

export interface ComputeTaskProgressResult {
  progress: TaskProgress;
  structureKey: string;
}

function defaultDetailForState(
  task: ComputeTaskProgressInput["task"],
  liveState: TaskProgressLiveState,
): string {
  switch (liveState) {
    case "running":
      return "Working…";
    case "queued":
      return task.queuePosition !== undefined
        ? `Queued (#${task.queuePosition})…`
        : "Queued…";
    case "waiting_approval":
      return "Needs your approval";
    case "waiting_person":
      return "Waiting on you";
    case "waiting_checkin": {
      if (isAutoRecoveryPrompt(task.checkinPrompt)) {
        return "Retrying automatically…";
      }
      return "Waiting for next check-in";
    }
    case "scheduled":
      return "Scheduled to start";
    case "stalled":
      return "No recent activity";
    case "completed":
      return "Completed";
    case "not_completed":
      return "Could not be completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "idle":
      return "Idle";
  }
}

/**
 * Pure, truthful task progress calculator.
 *
 * Rules:
 * - Determinate (`0–100%`) ONLY when structured steps exist, or on terminal `completed` (`100%`).
 * - Indeterminate (`percent: undefined`) when no checklist exists yet — never fabricates fake percentages.
 * - Completed steps count full weight; an `in_progress` step contributes smooth asymptotic sub-progress
 *   based on real live activity inside that step, bounded strictly below the next step milestone and `<= 99%`
 *   while working.
 * - Clamped monotonically while the checklist structure stays intact and completed count does not drop;
 *   cleanly recalculated whenever steps are added, removed, re-planned, or reopened.
 */
export function computeTaskProgress(
  input: ComputeTaskProgressInput,
): ComputeTaskProgressResult {
  const {
    task,
    liveState,
    steps,
    stepActivityCount,
    activityCount,
    previous,
    startedAt,
    updatedAt,
    nextCheckinAt,
    stalled,
  } = input;

  const safeSteps = normalizeProgressSteps(steps);
  const totalSteps = safeSteps.length;
  const completedSteps = safeSteps.filter((s) => s.status === "done").length;
  const inProgressStep = safeSteps.find((s) => s.status === "in_progress");
  const nextPendingStep = safeSteps.find((s) => s.status === "pending");
  const currentStepLabel =
    liveState === "completed"
      ? undefined
      : (inProgressStep?.label ??
        (completedSteps < totalSteps ? nextPendingStep?.label : undefined));
  const structureKey = checklistStructureKey(safeSteps);

  const rawDetail = input.activeDetail
    ? sanitizeProgressText(input.activeDetail, TASK_PROGRESS_TEXT_MAX)
    : "";
  const activeDetail = rawDetail || defaultDetailForState(task, liveState);

  const safeStartedAt = Math.floor(
    Number.isFinite(startedAt) && startedAt > 0 ? startedAt : task.createdAt,
  );
  const safeUpdatedAt = Math.floor(
    Math.max(
      safeStartedAt,
      Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : task.updatedAt,
    ),
  );
  const safeNextCheckinAt =
    nextCheckinAt !== undefined &&
    Number.isFinite(nextCheckinAt) &&
    nextCheckinAt > 0
      ? Math.floor(nextCheckinAt)
      : undefined;
  const safeActivityCount = Math.max(0, Math.floor(activityCount));

  let mode: TaskProgress["mode"];
  let percent: number | undefined;

  if (liveState === "completed") {
    mode = "determinate";
    percent = 100;
  } else if (
    liveState === "not_completed" ||
    liveState === "failed" ||
    liveState === "cancelled"
  ) {
    if (totalSteps > 0) {
      mode = "determinate";
      const base = Math.round((completedSteps / totalSteps) * 100);
      const samePlan =
        previous?.structureKey === structureKey &&
        completedSteps >= (previous.completedSteps ?? 0);
      const candidate = samePlan
        ? Math.max(previous?.percent ?? 0, base)
        : base;
      // Never falsely claim 100% on a failed/not_completed/cancelled task.
      percent = Math.max(0, Math.min(99, candidate));
    } else {
      mode = "indeterminate";
      percent = undefined;
    }
  } else if (totalSteps > 0) {
    mode = "determinate";
    const stepWidth = 100 / totalSteps;
    const base = completedSteps * stepWidth;
    let raw: number;
    if (inProgressStep && completedSteps < totalSteps) {
      // Smooth asymptotic sub-progress inside the current step:
      // Starts at 12% of the step width so entering a step visibly advances the bar,
      // then climbs smoothly with each real tool/turn event up to <85% of the step width
      // so it never reaches the next step milestone prematurely.
      const subFraction =
        0.12 + 0.73 * (1 - Math.exp(-Math.max(0, stepActivityCount) / 4));
      raw = Math.round(base + subFraction * stepWidth);
      const nextMilestoneCap =
        completedSteps + 1 < totalSteps
          ? Math.max(
              Math.floor(base),
              Math.ceil(((completedSteps + 1) / totalSteps) * 100) - 1,
            )
          : 99;
      raw = Math.min(raw, nextMilestoneCap, 99);
    } else {
      raw = Math.min(99, Math.round(base));
    }

    const samePlan =
      previous?.structureKey === structureKey &&
      completedSteps >= (previous.completedSteps ?? 0);
    percent = samePlan
      ? Math.max(previous?.percent ?? 0, Math.max(0, Math.min(99, raw)))
      : Math.max(0, Math.min(99, raw));
  } else {
    mode = "indeterminate";
    percent = undefined;
  }

  const progress: TaskProgress = {
    mode,
    ...(percent !== undefined ? { percent } : {}),
    completedSteps,
    totalSteps,
    ...(currentStepLabel ? { currentStepLabel } : {}),
    ...(activeDetail ? { activeDetail } : {}),
    ...(safeActivityCount > 0 ? { activityCount: safeActivityCount } : {}),
    liveState,
    startedAt: safeStartedAt,
    updatedAt: safeUpdatedAt,
    ...(safeNextCheckinAt !== undefined && liveState === "waiting_checkin"
      ? { nextCheckinAt: safeNextCheckinAt }
      : {}),
    ...(stalled === true || liveState === "stalled" ? { stalled: true } : {}),
    ...(totalSteps > 0 ? { steps: safeSteps } : {}),
  };

  return { progress, structureKey };
}

export interface TaskProgressTrackerEntry {
  steps: TaskProgressStep[];
  structureKey: string;
  activeStepIdentity: string;
  stepActivityCount: number;
  activityCount: number;
  activeDetail?: string | undefined;
  inFlightTool?: string | undefined;
  startedAt?: number | undefined;
  updatedAt?: number | undefined;
  lastPercent?: number | undefined;
  lastCompletedSteps?: number | undefined;
  lastEmittedAt: number;
  lastEmittedSignature: string;
  lastEmittedStalled: boolean;
  checklistCallIds: Set<string>;
  hydrated: boolean;
}

function activeStepIdentityOf(steps: readonly TaskProgressStep[]): string {
  const completed = steps.filter((s) => s.status === "done").length;
  const active = steps.find((s) => s.status === "in_progress")?.label ?? "";
  return `${completed}:${active}`;
}

export function progressSignature(p: TaskProgress): string {
  return JSON.stringify({
    mode: p.mode,
    percent: p.percent ?? null,
    completedSteps: p.completedSteps,
    totalSteps: p.totalSteps,
    currentStepLabel: p.currentStepLabel ?? null,
    activeDetail: p.activeDetail ?? null,
    activityCount: p.activityCount ?? 0,
    liveState: p.liveState,
    nextCheckinAt: p.nextCheckinAt ?? null,
    stalled: p.stalled === true,
    steps: p.steps ?? null,
  });
}

/**
 * Bounded per-task live progress tracker (LRU capped at `MAX_TRACKED_TASKS`).
 * Tracks checklists, intra-step tool activity, micro-activity labels, and monotonic percent state,
 * and supports cold hydration from persisted SQLite `trace_steps` across Hub restarts.
 */
export class TaskProgressTracker {
  readonly #entries = new Map<TaskId, TaskProgressTrackerEntry>();
  readonly #maxTasks: number;

  constructor(maxTasks = MAX_TRACKED_TASKS) {
    this.#maxTasks = Math.max(16, maxTasks);
  }

  get(taskId: TaskId): TaskProgressTrackerEntry | undefined {
    const found = this.#entries.get(taskId);
    if (!found) return undefined;
    // Touch LRU order
    this.#entries.delete(taskId);
    this.#entries.set(taskId, found);
    return found;
  }

  getOrCreate(taskId: TaskId): TaskProgressTrackerEntry {
    const existing = this.get(taskId);
    if (existing) return existing;
    const fresh: TaskProgressTrackerEntry = {
      steps: [],
      structureKey: "",
      activeStepIdentity: "",
      stepActivityCount: 0,
      activityCount: 0,
      lastEmittedAt: 0,
      lastEmittedSignature: "",
      lastEmittedStalled: false,
      checklistCallIds: new Set<string>(),
      hydrated: false,
    };
    this.#entries.set(taskId, fresh);
    while (this.#entries.size > this.#maxTasks) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    return fresh;
  }

  delete(taskId: TaskId): void {
    this.#entries.delete(taskId);
  }

  clear(): void {
    this.#entries.clear();
  }

  /**
   * Hydrates a cold entry from historical `trace_steps` rows (in chronological order)
   * so checklists and progress survive Hub restarts seamlessly.
   */
  hydrateFromTraceSteps(
    taskId: TaskId,
    rows: readonly TaskTraceStepRow[],
    fallbackStartedAt: number,
    latestRunId?: RunId | undefined,
  ): TaskProgressTrackerEntry {
    const entry = this.getOrCreate(taskId);
    if (entry.hydrated) return entry;
    entry.hydrated = true;

    let steps: TaskProgressStep[] = [];
    let stepIdentity = "";
    let stepActivityCount = 0;
    let activityCount = 0;
    let lastDetail: string | undefined;
    let lastInFlightTool: string | undefined;
    let lastUpdatedAt = fallbackStartedAt;
    const completedCallIds = new Set<string>();
    const checklistCallIds = new Set<string>();
    for (const row of rows) {
      if (row.kind === "tool_result" && typeof row.data.callId === "string") {
        completedCallIds.add(row.data.callId);
      }
    }

    for (const row of rows) {
      const ts = row.endedAt ?? row.startedAt;
      if (ts > lastUpdatedAt) lastUpdatedAt = ts;
      if (row.kind === "tool_call") {
        const callId =
          typeof row.data.callId === "string" ? row.data.callId : "";
        const toolName = extractToolNameFromStep({
          tool: row.data.tool,
          args: row.data.args,
        });
        const extracted = extractStepsFromToolCall(
          row.data.tool,
          row.data.args,
        );
        if (extracted) {
          if (callId) checklistCallIds.add(callId);
          steps = extracted;
          const nextIdentity = activeStepIdentityOf(steps);
          if (nextIdentity !== stepIdentity) {
            stepIdentity = nextIdentity;
            stepActivityCount = 0;
          }
          continue;
        }
        // Ignore checklist meta-calls (e.g. todo list) from inflating activity counters.
        if (isChecklistToolName(toolName)) {
          if (callId) checklistCallIds.add(callId);
          continue;
        }
        activityCount += 1;
        stepActivityCount += 1;
        const inLatestRun =
          latestRunId === undefined ||
          row.runId === undefined ||
          row.runId === latestRunId;
        const inFlight =
          inLatestRun &&
          callId !== "" &&
          !completedCallIds.has(callId) &&
          row.endedAt === undefined;
        if (inFlight) {
          lastInFlightTool = toolName;
          lastDetail = humanizeToolActivity(toolName);
        } else {
          lastInFlightTool = undefined;
          lastDetail = humanizeToolActivity(toolName);
        }
      } else if (row.kind === "tool_result") {
        const callId =
          typeof row.data.callId === "string" ? row.data.callId : "";
        if (callId && checklistCallIds.has(callId)) continue;
        const status =
          typeof row.data.status === "string" ? row.data.status : "";
        if (status !== "cancelled" && status !== "denied") {
          stepActivityCount += 1;
          lastInFlightTool = undefined;
          lastDetail = "Analyzing results…";
        }
      }
    }

    if (steps.length > 0 && entry.steps.length === 0) {
      entry.steps = steps;
      entry.structureKey = checklistStructureKey(steps);
      entry.activeStepIdentity = stepIdentity;
    }
    entry.stepActivityCount += stepActivityCount;
    entry.activityCount += activityCount;
    entry.inFlightTool = lastInFlightTool;
    if (lastDetail && !entry.activeDetail) entry.activeDetail = lastDetail;
    if (entry.startedAt === undefined) entry.startedAt = fallbackStartedAt;
    entry.updatedAt = Math.max(entry.updatedAt ?? 0, lastUpdatedAt);
    return entry;
  }

  recordChecklist(
    taskId: TaskId,
    items: readonly (TodoItem | TaskProgressStep)[],
    at: number,
  ): { changed: boolean; steps: TaskProgressStep[] } {
    const normalized = normalizeProgressSteps(items);
    if (normalized.length === 0) return { changed: false, steps: [] };
    const entry = this.getOrCreate(taskId);
    entry.hydrated = true;

    const prevJson = JSON.stringify(entry.steps);
    const nextJson = JSON.stringify(normalized);
    const nextStructure = checklistStructureKey(normalized);
    const nextIdentity = activeStepIdentityOf(normalized);

    if (nextStructure !== entry.structureKey) {
      // Re-planned checklist: reset monotonic clamp & intra-step counter cleanly
      entry.lastPercent = undefined;
      entry.lastCompletedSteps = undefined;
      entry.stepActivityCount = 0;
    } else if (nextIdentity !== entry.activeStepIdentity) {
      // Advanced to a different active step within the same plan
      entry.stepActivityCount = 0;
    }

    entry.steps = normalized;
    entry.structureKey = nextStructure;
    entry.activeStepIdentity = nextIdentity;
    entry.updatedAt = Math.max(entry.updatedAt ?? 0, at);
    if (entry.startedAt === undefined) entry.startedAt = at;

    return { changed: prevJson !== nextJson, steps: normalized };
  }

  resetForReopen(taskId: TaskId, startedAt: number): void {
    const entry = this.getOrCreate(taskId);
    entry.hydrated = true;
    entry.steps = [];
    entry.structureKey = "";
    entry.activeStepIdentity = "";
    entry.stepActivityCount = 0;
    entry.activityCount = 0;
    entry.lastPercent = undefined;
    entry.lastCompletedSteps = undefined;
    entry.inFlightTool = undefined;
    entry.activeDetail = "Starting…";
    entry.startedAt = startedAt;
    entry.updatedAt = startedAt;
    entry.checklistCallIds.clear();
  }

  recordRunStarted(taskId: TaskId, startedAt: number): void {
    const entry = this.getOrCreate(taskId);
    if (entry.startedAt === undefined) {
      entry.startedAt = startedAt;
    }
    entry.updatedAt = Math.max(entry.updatedAt ?? 0, startedAt);
    entry.inFlightTool = undefined;
    entry.activeDetail = "Starting…";
  }

  recordTraceStep(
    taskId: TaskId,
    step: TraceStep,
    at: number,
  ): { checklistChanged: boolean; activityChanged: boolean } {
    const entry = this.getOrCreate(taskId);
    entry.updatedAt = Math.max(
      entry.updatedAt ?? 0,
      step.endedAt ?? step.startedAt ?? at,
    );

    if (step.kind === "tool_call") {
      const toolName = extractToolNameFromStep(step);
      const extracted = extractStepsFromToolCall(step.tool, step.args);
      if (extracted) {
        entry.checklistCallIds.add(step.callId);
        while (entry.checklistCallIds.size > MAX_CHECKLIST_CALL_IDS) {
          const oldest = entry.checklistCallIds.values().next().value;
          if (oldest === undefined) break;
          entry.checklistCallIds.delete(oldest);
        }
        const res = this.recordChecklist(taskId, extracted, at);
        return { checklistChanged: res.changed, activityChanged: res.changed };
      }
      if (isChecklistToolName(toolName)) {
        entry.checklistCallIds.add(step.callId);
        return { checklistChanged: false, activityChanged: false };
      }
      entry.inFlightTool = toolName;
      entry.activityCount += 1;
      entry.stepActivityCount += 1;
      entry.activeDetail = humanizeToolActivity(toolName);
      return { checklistChanged: false, activityChanged: true };
    }

    if (step.kind === "tool_result") {
      if (entry.checklistCallIds.has(step.callId)) {
        entry.checklistCallIds.delete(step.callId);
        return { checklistChanged: false, activityChanged: false };
      }
      if (step.status === "cancelled" || step.status === "denied") {
        entry.inFlightTool = undefined;
        return { checklistChanged: false, activityChanged: false };
      }
      entry.inFlightTool = undefined;
      entry.stepActivityCount += 1;
      entry.activeDetail = "Analyzing results…";
      return { checklistChanged: false, activityChanged: true };
    }

    return { checklistChanged: false, activityChanged: false };
  }

  /**
   * Records a computed progress snapshot's monotonic high-water mark so future calculations
   * stay monotonic on the same checklist. Never overwrites `lastEmittedStalled`.
   */
  rememberComputed(taskId: TaskId, result: ComputeTaskProgressResult): void {
    const entry = this.getOrCreate(taskId);
    entry.structureKey = result.structureKey;
    if (
      result.progress.mode === "determinate" &&
      result.progress.percent !== undefined
    ) {
      entry.lastPercent = result.progress.percent;
      entry.lastCompletedSteps = result.progress.completedSteps;
    }
  }

  shouldEmitLive(
    taskId: TaskId,
    progress: TaskProgress,
    at: number,
    options: {
      immediate?: boolean;
      force?: boolean;
      throttleMs?: number;
      extraSignature?: string | undefined;
    } = {},
  ): boolean {
    const entry = this.getOrCreate(taskId);
    const sig = options.extraSignature
      ? `${progressSignature(progress)}|${options.extraSignature}`
      : progressSignature(progress);
    if (sig === entry.lastEmittedSignature) return false;
    const elapsed =
      entry.lastEmittedAt > 0
        ? at - entry.lastEmittedAt
        : Number.POSITIVE_INFINITY;
    if (!options.force) {
      if (options.immediate) {
        if (elapsed < TASK_PROGRESS_IMMEDIATE_FLOOR_MS) return false;
      } else {
        const throttleMs =
          options.throttleMs ?? TASK_PROGRESS_MICRO_THROTTLE_MS;
        if (elapsed < throttleMs) return false;
      }
    }
    entry.lastEmittedSignature = sig;
    entry.lastEmittedAt = at;
    entry.lastEmittedStalled = progress.stalled === true;
    return true;
  }

  markEmitted(
    taskId: TaskId,
    progress: TaskProgress,
    at: number,
    extraSignature?: string,
  ): void {
    const entry = this.getOrCreate(taskId);
    entry.lastEmittedSignature = extraSignature
      ? `${progressSignature(progress)}|${extraSignature}`
      : progressSignature(progress);
    entry.lastEmittedAt = at;
    entry.lastEmittedStalled = progress.stalled === true;
  }
}

/** Short plain-English progress tag for `task_list` summaries. */
export function formatTaskProgressTag(
  progress: TaskProgress | undefined,
): string | undefined {
  if (!progress) return undefined;
  if (progress.mode === "determinate" && progress.percent !== undefined) {
    if (
      progress.totalSteps > 0 &&
      (progress.liveState !== "completed" ||
        progress.completedSteps === progress.totalSteps)
    ) {
      return `${progress.percent}% (${progress.completedSteps}/${progress.totalSteps})`;
    }
    return `${progress.percent}%`;
  }
  if (progress.activityCount && progress.activityCount > 0) {
    return `${progress.activityCount} ${progress.activityCount === 1 ? "action" : "actions"}`;
  }
  return undefined;
}
