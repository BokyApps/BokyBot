import {
  type BotBrain,
  type BotId,
  formatReadableModelName,
  normalizeBrain,
  type RunId,
  type RunStatus,
  sanitizeUpstreamModelId,
  TASK_AGENT_MODEL_MAX,
  TASK_AGENT_MODELS_MAX,
  TASK_AGENT_NAME_MAX,
  TASK_AGENT_ROLE_MAX,
  TASK_AGENTS_MAX,
  type Task,
  type TaskAgentEntry,
  type TaskAgentKind,
  type TaskAgentModelSummary,
  type TaskAgentStatus,
  type TaskAgentSummary,
  type TaskId,
  type TraceStep,
} from "@bokybot/protocol";
import { sanitizeProgressText } from "./progress.ts";
import type { TaskTraceStepRow } from "./repo.ts";

const MAX_TRACKED_TASKS = 512;
const MAX_SWARM_BATCH = 32;

const HARNESS_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok",
  opencode: "OpenCode",
  commandcode: "Command Code",
};

/** Tool names (normalized lowercase, stripped of runtime_/mcp_hub_/default_api:) that represent agent activity. */
const AGENT_TOOL_KEYS = new Set([
  "subagent",
  "delegate",
  "order",
  "agent",
  "task",
  "invoke_subagent",
  "swarm",
  "teamcreate",
  "manage_subagents",
  "collab_agent",
  "spawn_agent",
  "spawn_subagent",
  "subagent_activity",
]);

/** SQL filter values for `json_extract(data, '$.tool')` to hydrate agent trace steps efficiently. */
export const AGENT_TRACE_TOOL_NAMES = [
  "subagent",
  "delegate",
  "order",
  "runtime_agent",
  "runtime_task",
  "runtime_invoke_subagent",
  "runtime_swarm",
  "runtime_teamcreate",
  "runtime_manage_subagents",
  "runtime_collab_agent",
  "runtime_spawn_agent",
  "runtime_spawn_subagent",
  "runtime_subagent",
  "runtime_subagent_activity",
  "runtime_other",
] as const;

export interface TaskAgentRunInfo {
  readonly id: RunId;
  readonly botId: BotId;
  readonly status: RunStatus;
  readonly parentRunId?: RunId | undefined;
  readonly resolvedModel?: string | undefined;
  readonly brain?: BotBrain | undefined;
  readonly modelId?: string | undefined;
  readonly startedAt: number;
  readonly finishedAt?: number | undefined;
}

export interface TaskChildInfo {
  readonly task: Task;
  readonly botName?: string | undefined;
  readonly botBrain?: BotBrain | undefined;
  readonly latestRun?: TaskAgentRunInfo | undefined;
}

export interface ResolvedModelDisplay {
  readonly model: string;
  readonly modelId?: string | undefined;
}

export function resolveModelDisplay(input: {
  readonly resolvedModel?: string | undefined;
  readonly brain?: BotBrain | undefined;
  readonly modelId?: string | undefined;
  readonly activeBackupBrain?: BotBrain | undefined;
  readonly brainOverride?: BotBrain | undefined;
  readonly botBrain?: BotBrain | undefined;
  readonly catalogLabels?: ReadonlyMap<string, string> | undefined;
}): ResolvedModelDisplay | undefined {
  const candidates: Array<{
    raw?: string | undefined;
    brain?: BotBrain | undefined;
  }> = [
    { raw: input.resolvedModel },
    { raw: input.brain?.model, brain: input.brain },
    { raw: input.modelId },
    { raw: input.activeBackupBrain?.model, brain: input.activeBackupBrain },
    { raw: input.brainOverride?.model, brain: input.brainOverride },
    { raw: input.botBrain?.model, brain: input.botBrain },
  ];

  for (const c of candidates) {
    if (c.raw) {
      const cleanId = sanitizeUpstreamModelId(c.raw);
      const formatted = formatReadableModelName(c.raw, {
        catalogLabels: input.catalogLabels,
      });
      if (formatted) {
        const safeModel = sanitizeProgressText(formatted, TASK_AGENT_MODEL_MAX);
        if (safeModel) {
          return {
            model: safeModel,
            ...(cleanId && cleanId.length <= TASK_AGENT_MODEL_MAX
              ? { modelId: cleanId }
              : {}),
          };
        }
      }
    }
  }

  for (const c of candidates) {
    if (!c.brain) continue;
    const norm = normalizeBrain(c.brain);
    if (norm.kind === "harness") {
      const label = HARNESS_DISPLAY_NAMES[norm.runtimeId] ?? norm.runtimeId;
      return { model: sanitizeProgressText(label, TASK_AGENT_MODEL_MAX) };
    }
  }

  return undefined;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function nonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeAgentToolKey(rawTool: string): string {
  return rawTool
    .trim()
    .replace(/^runtime_/i, "")
    .replace(/^mcp_hub_/i, "")
    .replace(/^default_api:/i, "")
    .toLowerCase();
}

function inferOtherAgentTool(
  args: Record<string, unknown>,
): { toolKey: string; args: Record<string, unknown> } | null {
  const innerName = nonEmptyString(args.name);
  if (innerName) {
    const innerKey = normalizeAgentToolKey(innerName);
    if (AGENT_TOOL_KEYS.has(innerKey)) {
      const nested = asRecord(args.args ?? args.input);
      return {
        toolKey: innerKey,
        args: Object.keys(nested).length > 0 ? nested : args,
      };
    }
  }

  const title = nonEmptyString(args.title)?.toLowerCase() ?? "";
  if (title) {
    if (title.includes("invoke_subagent") || title.includes("subagent")) {
      return { toolKey: "invoke_subagent", args };
    }
    if (/\bswarm\b/.test(title)) {
      return { toolKey: "swarm", args };
    }
    if (title.includes("teamcreate") || title.includes("team_create")) {
      return { toolKey: "teamcreate", args };
    }
    if (title.includes("spawn_agent") || title.includes("collab_agent")) {
      return { toolKey: "collab_agent", args };
    }
    if (title.includes("manage_subagents")) {
      return { toolKey: "manage_subagents", args };
    }
  }

  // Structural detection for Antigravity invoke_subagent / swarm rawInput shapes when ACP sends kind="other".
  if (
    (typeof args.TypeName === "string" || typeof args.typeName === "string") &&
    (typeof args.Role === "string" || typeof args.role === "string") &&
    (typeof args.Prompt === "string" || typeof args.prompt === "string")
  ) {
    return { toolKey: "invoke_subagent", args };
  }

  const action = nonEmptyString(args.action)?.toLowerCase();
  if (
    (action === "add" || action === "model" || action === "kill") &&
    (typeof args.brief === "string" ||
      typeof args.model === "string" ||
      Array.isArray(args.tasks) ||
      typeof args.n === "number" ||
      typeof args.fork === "string") &&
    (typeof args.name === "string" || action === "model")
  ) {
    return { toolKey: "swarm", args };
  }

  return null;
}

function unwrapAgentToolCall(
  rawTool: unknown,
  rawArgs: unknown,
): { toolKey: string; args: Record<string, unknown> } | null {
  const toolStr = typeof rawTool === "string" ? rawTool : "";
  const args = asRecord(rawArgs);
  const key = normalizeAgentToolKey(toolStr);
  if (AGENT_TOOL_KEYS.has(key)) {
    return { toolKey: key, args };
  }
  if (key === "other" || toolStr === "runtime_other") {
    return inferOtherAgentTool(args);
  }
  return null;
}

export function isAgentTraceStep(step: TraceStep): boolean {
  if (step.kind === "tool_call") {
    return unwrapAgentToolCall(step.tool, step.args) !== null;
  }
  return step.kind === "tool_result";
}

function mapToolResultStatus(status: unknown): TaskAgentStatus {
  switch (status) {
    case "ok":
      return "completed";
    case "cancelled":
      return "cancelled";
    default:
      return "failed";
  }
}

function mapCollabAgentStatus(raw: unknown): TaskAgentStatus | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  if (
    s === "running" ||
    s === "inprogress" ||
    s === "in_progress" ||
    s === "pendinginit" ||
    s === "pending_init" ||
    s === "starting" ||
    s === "waiting"
  ) {
    return "running";
  }
  if (s === "queued" || s === "pending") return "queued";
  if (s === "completed" || s === "done" || s === "succeeded" || s === "idle") {
    return "completed";
  }
  if (
    s === "cancelled" ||
    s === "canceled" ||
    s === "interrupted" ||
    s === "shutdown" ||
    s === "closed" ||
    s === "stopped" ||
    s === "killed"
  ) {
    return "cancelled";
  }
  if (s === "failed" || s === "errored" || s === "error") {
    return "failed";
  }
  return undefined;
}

function mapTerminalRunStatus(
  status: RunStatus | undefined,
  taskOutcome?: Task["outcome"],
): TaskAgentStatus {
  if (status === "cancelled") return "cancelled";
  if (status === "failed") return "failed";
  if (status === "succeeded") return "completed";
  if (taskOutcome === "not_completed") return "failed";
  return "completed";
}

function isTerminalRunStatus(status: RunStatus | undefined): boolean {
  return (
    status === "succeeded" || status === "failed" || status === "cancelled"
  );
}

function looksLikeAsyncSubagentLaunch(
  toolKey: string,
  output: string | undefined,
): boolean {
  if (toolKey !== "invoke_subagent") return false;
  if (!output) return false;
  const lower = output.toLowerCase();
  return (
    lower.includes("conversationid") ||
    lower.includes("conversation_id") ||
    lower.includes("background") ||
    lower.includes("launched") ||
    lower.includes("started")
  );
}

function extractConversationIdFromOutput(
  output: string | undefined,
): string | undefined {
  if (!output) return undefined;
  const m = /conversation[_-]?id["'\s:=]+([A-Za-z0-9_-]{6,80})/i.exec(output);
  return m?.[1];
}

function resolveExplicitOrInheritedModel(
  rawCandidates: readonly unknown[],
  parentModel: ResolvedModelDisplay | undefined,
  catalogLabels?: ReadonlyMap<string, string>,
): {
  model?: string | undefined;
  modelId?: string | undefined;
  inheritedModel?: boolean | undefined;
} {
  for (const raw of rawCandidates) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const formatted = formatReadableModelName(raw, { catalogLabels });
    if (formatted) {
      const safeModel = sanitizeProgressText(formatted, TASK_AGENT_MODEL_MAX);
      const cleanId = sanitizeUpstreamModelId(raw);
      if (safeModel) {
        return {
          model: safeModel,
          ...(cleanId && cleanId.length <= TASK_AGENT_MODEL_MAX
            ? { modelId: cleanId }
            : {}),
          inheritedModel: false,
        };
      }
    }
  }
  if (parentModel) {
    return {
      model: parentModel.model,
      ...(parentModel.modelId ? { modelId: parentModel.modelId } : {}),
      inheritedModel: true,
    };
  }
  return {};
}

function safeAgentName(raw: string | undefined, fallback: string): string {
  const cleaned = raw ? sanitizeProgressText(raw, TASK_AGENT_NAME_MAX) : "";
  return cleaned || fallback;
}

function safeAgentRole(
  raw: string | undefined,
  name: string,
): string | undefined {
  if (!raw) return undefined;
  const cleaned = sanitizeProgressText(raw, TASK_AGENT_ROLE_MAX);
  if (!cleaned) return undefined;
  if (cleaned.toLowerCase() === name.toLowerCase()) return undefined;
  return cleaned;
}

interface MutableAgentRecord {
  id: string;
  name: string;
  role?: string | undefined;
  kind: TaskAgentKind;
  status: TaskAgentStatus;
  model?: string | undefined;
  modelId?: string | undefined;
  inheritedModel?: boolean | undefined;
  taskId?: TaskId | undefined;
  runId?: RunId | undefined;
  startedAt?: number | undefined;
  endedAt?: number | undefined;
  externalConvId?: string | undefined;
}

export interface ComputeTaskAgentsInput {
  readonly task: Task;
  readonly traceSteps: readonly TaskTraceStepRow[];
  readonly runs: readonly TaskAgentRunInfo[];
  readonly childTasks: readonly TaskChildInfo[];
  readonly botBrain?: BotBrain | undefined;
  readonly botNamesById?: ReadonlyMap<BotId, string> | undefined;
  readonly botBrainsById?: ReadonlyMap<BotId, BotBrain> | undefined;
  readonly catalogLabels?: ReadonlyMap<string, string> | undefined;
  readonly now: number;
}

/**
 * Pure computation of a task's live & persisted `TaskAgentSummary` across all runtimes
 * (Hub native `subagent`/`delegate`, Antigravity `invoke_subagent`/`swarm`, Claude Code
 * `Agent`/`Task` with live subagent model resolution, Codex `collabAgentToolCall`/
 * `subAgentActivity`, Grok/OpenCode subagents, and Hub child background tasks).
 *
 * Returns `undefined` for ordinary single-agent tasks so UI renders zero empty chrome.
 */
export function computeTaskAgentSummary(
  input: ComputeTaskAgentsInput,
): TaskAgentSummary | undefined {
  const { task, traceSteps, runs, childTasks, catalogLabels } = input;

  const runsById = new Map<RunId, TaskAgentRunInfo>();
  const delegatedChildrenByParent = new Map<RunId, TaskAgentRunInfo[]>();
  let latestParentRun: TaskAgentRunInfo | undefined;

  for (const r of runs) {
    runsById.set(r.id, r);
    if (r.parentRunId) {
      const list = delegatedChildrenByParent.get(r.parentRunId) ?? [];
      list.push(r);
      delegatedChildrenByParent.set(r.parentRunId, list);
    } else if (!latestParentRun || r.startedAt >= latestParentRun.startedAt) {
      latestParentRun = r;
    }
  }

  const taskParentModel = resolveModelDisplay({
    resolvedModel: latestParentRun?.resolvedModel,
    brain: latestParentRun?.brain,
    modelId: latestParentRun?.modelId,
    activeBackupBrain: task.activeBackupBrain,
    brainOverride: task.brainOverride,
    botBrain: input.botBrain,
    catalogLabels,
  });

  const modelForRun = (runId?: RunId): ResolvedModelDisplay | undefined => {
    const r = runId ? runsById.get(runId) : undefined;
    if (!r) return taskParentModel;
    return (
      resolveModelDisplay({
        resolvedModel: r.resolvedModel,
        brain: r.brain,
        modelId: r.modelId,
        activeBackupBrain: task.activeBackupBrain,
        brainOverride: task.brainOverride,
        botBrain: input.botBrain,
        catalogLabels,
      }) ?? taskParentModel
    );
  };

  // Index tool results by callId for pairing with tool calls.
  const resultsByCallId = new Map<
    string,
    {
      status: unknown;
      output?: string | undefined;
      endedAt?: number | undefined;
    }
  >();
  for (const row of traceSteps) {
    if (row.kind !== "tool_result") continue;
    const callId = nonEmptyString(row.data.callId);
    if (!callId) continue;
    resultsByCallId.set(callId, {
      status: row.data.status,
      output: typeof row.data.output === "string" ? row.data.output : undefined,
      endedAt: row.endedAt ?? row.startedAt,
    });
  }

  const agents = new Map<string, MutableAgentRecord>();
  const delegatedRunUsed = new Set<RunId>();
  let sawSwarm = false;
  let latestUpdateAt = 0;

  const touchAt = (ts?: number) => {
    if (ts !== undefined && ts > latestUpdateAt) latestUpdateAt = ts;
  };

  const orderedSteps = [...traceSteps].sort(
    (a, b) => a.startedAt - b.startedAt || a.index - b.index,
  );

  for (const row of orderedSteps) {
    if (row.kind !== "tool_call") continue;
    const unwrapped = unwrapAgentToolCall(row.data.tool, row.data.args);
    if (!unwrapped) continue;

    const { toolKey, args } = unwrapped;
    const callId = nonEmptyString(row.data.callId) ?? row.id;
    const result = resultsByCallId.get(callId);
    const parentModel = modelForRun(row.runId);
    const stepAt = row.endedAt ?? result?.endedAt ?? row.startedAt;
    touchAt(stepAt);

    if (toolKey === "manage_subagents") {
      const action = nonEmptyString(args.action ?? args.Action)?.toLowerCase();
      if (action === "kill_all") {
        for (const rec of agents.values()) {
          if (rec.kind === "subagent" && rec.status === "running") {
            rec.status = "completed";
            rec.endedAt = stepAt;
          }
        }
      } else if (action === "kill") {
        const idsRaw = args.ConversationIds ?? args.conversationIds;
        if (Array.isArray(idsRaw)) {
          const targetIds = new Set(
            idsRaw.filter((v): v is string => typeof v === "string"),
          );
          for (const rec of agents.values()) {
            if (
              rec.externalConvId &&
              targetIds.has(rec.externalConvId) &&
              rec.status === "running"
            ) {
              rec.status = "completed";
              rec.endedAt = stepAt;
            }
          }
        }
      }
      continue;
    }

    if (toolKey === "swarm") {
      sawSwarm = true;
      const action = nonEmptyString(args.action)?.toLowerCase();
      const baseName = nonEmptyString(args.name);
      if (action === "add") {
        const resultStatus = result
          ? mapToolResultStatus(result.status)
          : undefined;
        const failed =
          resultStatus === "failed" || resultStatus === "cancelled";
        const modelInfo = resolveExplicitOrInheritedModel(
          [args._agentModel, args.model],
          parentModel,
          catalogLabels,
        );
        const tasksArr = Array.isArray(args.tasks) ? args.tasks : undefined;
        const rawCount =
          tasksArr && tasksArr.length > 0
            ? Math.min(MAX_SWARM_BATCH, tasksArr.length)
            : typeof args.n === "number" &&
                Number.isFinite(args.n) &&
                args.n > 1
              ? Math.min(MAX_SWARM_BATCH, Math.trunc(args.n))
              : 1;
        const workerPrefix = baseName ?? "worker";
        for (let i = 0; i < rawCount; i++) {
          const workerName =
            rawCount > 1 ? `${workerPrefix}-${i + 1}` : workerPrefix;
          const key = `swarm:${workerName.toLowerCase()}`;
          const existing = agents.get(key);
          const roleHint =
            tasksArr && typeof tasksArr[i] === "string"
              ? tasksArr[i]
              : undefined;
          const name = safeAgentName(workerName, "Worker");
          agents.set(key, {
            id: key,
            name,
            ...(roleHint ? { role: safeAgentRole(roleHint, name) } : {}),
            kind: "swarm",
            status: failed ? resultStatus : "running",
            ...modelInfo,
            runId: row.runId,
            startedAt: existing?.startedAt ?? row.startedAt,
            ...(failed ? { endedAt: stepAt } : {}),
          });
        }
      } else if (action === "model") {
        const targetKey = baseName ? `swarm:${baseName.toLowerCase()}` : null;
        const target = targetKey ? agents.get(targetKey) : undefined;
        if (target) {
          const nextModel = resolveExplicitOrInheritedModel(
            [args._agentModel, args.model],
            parentModel,
            catalogLabels,
          );
          if (nextModel.model) {
            target.model = nextModel.model;
            target.modelId = nextModel.modelId;
            target.inheritedModel = nextModel.inheritedModel;
          }
        }
      } else if (action === "kill" && baseName) {
        const target = agents.get(`swarm:${baseName.toLowerCase()}`);
        if (target) {
          target.status = "completed";
          target.endedAt = stepAt;
        }
      }
      continue;
    }

    if (toolKey === "teamcreate") {
      sawSwarm = true;
      const members = Array.isArray(args.members)
        ? args.members
        : Array.isArray(args.agents)
          ? args.agents
          : [];
      for (let i = 0; i < Math.min(MAX_SWARM_BATCH, members.length); i++) {
        const m = asRecord(members[i]);
        const rawName = nonEmptyString(m.name ?? m.role) ?? `worker-${i + 1}`;
        const key = `team:${rawName.toLowerCase()}`;
        const name = safeAgentName(rawName, "Worker");
        const modelInfo = resolveExplicitOrInheritedModel(
          [m.model],
          parentModel,
          catalogLabels,
        );
        agents.set(key, {
          id: key,
          name,
          role: safeAgentRole(nonEmptyString(m.role ?? m.type), name),
          kind: "swarm",
          status: "running",
          ...modelInfo,
          runId: row.runId,
          startedAt: row.startedAt,
        });
      }
      continue;
    }

    if (toolKey === "collab_agent" || toolKey === "spawn_agent") {
      const action =
        nonEmptyString(args.action)?.toLowerCase() ??
        (toolKey === "spawn_agent" ? "spawnagent" : "");
      const receiverIds = Array.isArray(args.receiverThreadIds)
        ? args.receiverThreadIds.filter(
            (v): v is string => typeof v === "string" && v.trim().length > 0,
          )
        : [];
      const statesMap = asRecord(args.agentsStates);

      if (action === "spawnagent" || toolKey === "spawn_agent") {
        const targetId = receiverIds[0] ?? callId;
        const key = `codex:${targetId}`;
        const prev = agents.get(key) ?? agents.get(`codex:${callId}`);
        if (prev && prev.id !== key) {
          agents.delete(prev.id);
        }
        const stateEntry = receiverIds[0]
          ? asRecord(statesMap[receiverIds[0]])
          : {};
        const explicitStatus =
          mapCollabAgentStatus(args._agentStatus) ??
          mapCollabAgentStatus(stateEntry.status);
        const resultStatus = result
          ? mapToolResultStatus(result.status)
          : undefined;
        const status: TaskAgentStatus =
          explicitStatus ??
          (resultStatus === "failed" || resultStatus === "cancelled"
            ? resultStatus
            : "running");
        const modelInfo = resolveExplicitOrInheritedModel(
          [args._agentModel, args.model],
          parentModel,
          catalogLabels,
        );
        const promptHint = nonEmptyString(args.prompt);
        const name = safeAgentName(
          nonEmptyString(args._agentName) ??
            prev?.name ??
            (promptHint ? promptHint.slice(0, 60) : undefined),
          "Codex agent",
        );
        agents.set(key, {
          id: key,
          name,
          role: prev?.role,
          kind: "subagent",
          status,
          model: modelInfo.model ?? prev?.model,
          modelId: modelInfo.modelId ?? prev?.modelId,
          inheritedModel: modelInfo.inheritedModel ?? prev?.inheritedModel,
          runId: row.runId,
          startedAt: prev?.startedAt ?? row.startedAt,
          ...(status !== "running" && status !== "queued"
            ? { endedAt: stepAt }
            : {}),
        });
      } else {
        // wait / closeAgent / interruptAgent / sendInput / resumeAgent: update existing entries.
        for (const [tid, rawState] of Object.entries(statesMap)) {
          const stateObj = asRecord(rawState);
          const nextStatus = mapCollabAgentStatus(stateObj.status);
          if (!nextStatus) continue;
          const key = `codex:${tid}`;
          const existing = agents.get(key);
          if (existing) {
            existing.status = nextStatus;
            if (nextStatus !== "running" && nextStatus !== "queued") {
              existing.endedAt = stepAt;
            }
          }
        }
        if (action === "closeagent" || action === "interruptagent") {
          for (const tid of receiverIds) {
            const existing = agents.get(`codex:${tid}`);
            if (existing && existing.status === "running") {
              existing.status =
                action === "interruptagent" ? "cancelled" : "completed";
              existing.endedAt = stepAt;
            }
          }
        }
      }
      continue;
    }

    if (toolKey === "subagent_activity") {
      const threadId = nonEmptyString(args.agentThreadId) ?? callId;
      const key = `codex:${threadId}`;
      const existing = agents.get(key);
      const modelInfo = resolveExplicitOrInheritedModel(
        [args._agentModel, args.model],
        parentModel,
        catalogLabels,
      );
      const status =
        mapCollabAgentStatus(args._agentStatus) ??
        existing?.status ??
        "running";
      const name = safeAgentName(
        nonEmptyString(args._agentName) ?? existing?.name,
        "Subagent",
      );
      agents.set(key, {
        id: key,
        name,
        role:
          safeAgentRole(nonEmptyString(args._agentRole), name) ??
          existing?.role,
        kind: existing?.kind ?? "subagent",
        status,
        model: modelInfo.model ?? existing?.model,
        modelId: modelInfo.modelId ?? existing?.modelId,
        inheritedModel:
          modelInfo.model && !modelInfo.inheritedModel
            ? false
            : (existing?.inheritedModel ?? modelInfo.inheritedModel),
        runId: row.runId ?? existing?.runId,
        startedAt: existing?.startedAt ?? row.startedAt,
        ...(status !== "running" && status !== "queued"
          ? { endedAt: stepAt }
          : {}),
      });
      continue;
    }

    if (toolKey === "delegate" || toolKey === "order") {
      const targetBotRef = nonEmptyString(args.bot);
      const candidates = row.runId
        ? (delegatedChildrenByParent.get(row.runId) ?? [])
        : [];
      const matchedChild = candidates.find((c) => !delegatedRunUsed.has(c.id));
      if (matchedChild) delegatedRunUsed.add(matchedChild.id);

      const childBotName = matchedChild
        ? input.botNamesById?.get(matchedChild.botId)
        : undefined;
      const childBotBrain = matchedChild
        ? input.botBrainsById?.get(matchedChild.botId)
        : undefined;
      const childModel = matchedChild
        ? resolveModelDisplay({
            resolvedModel: matchedChild.resolvedModel,
            brain: matchedChild.brain,
            modelId: matchedChild.modelId,
            botBrain: childBotBrain,
            catalogLabels,
          })
        : undefined;
      const modelInfo = childModel
        ? {
            model: childModel.model,
            ...(childModel.modelId ? { modelId: childModel.modelId } : {}),
            inheritedModel: false,
          }
        : parentModel
          ? {
              model: parentModel.model,
              ...(parentModel.modelId ? { modelId: parentModel.modelId } : {}),
              inheritedModel: true,
            }
          : {};

      const status: TaskAgentStatus = matchedChild
        ? matchedChild.status === "running" ||
          matchedChild.status === "awaiting_approval"
          ? "running"
          : matchedChild.status === "queued"
            ? "queued"
            : mapTerminalRunStatus(matchedChild.status)
        : result
          ? mapToolResultStatus(result.status)
          : "running";

      const name = safeAgentName(
        childBotName ?? targetBotRef,
        "Delegated agent",
      );
      agents.set(callId, {
        id: callId,
        name,
        kind: "delegated",
        status,
        ...modelInfo,
        runId: row.runId,
        startedAt: matchedChild?.startedAt ?? row.startedAt,
        endedAt: matchedChild?.finishedAt ?? result?.endedAt,
      });
      continue;
    }

    // Standard subagent tool calls: Hub `subagent`, Claude Code `Agent`/`Task`,
    // Antigravity `invoke_subagent`, Grok `spawn_subagent`/`task`/`Agent`.
    const rawName =
      nonEmptyString(args._agentName) ??
      nonEmptyString(args.name) ??
      nonEmptyString(args.Role) ??
      nonEmptyString(args.role) ??
      nonEmptyString(args.label) ??
      nonEmptyString(args.description) ??
      nonEmptyString(args.subagent_type) ??
      nonEmptyString(args.TypeName) ??
      nonEmptyString(args.typeName) ??
      nonEmptyString(args.agent);
    const rawRole =
      nonEmptyString(args._agentRole) ??
      nonEmptyString(args.subagent_type) ??
      nonEmptyString(args.TypeName) ??
      nonEmptyString(args.typeName) ??
      nonEmptyString(args.agent);
    const name = safeAgentName(rawName, "Subagent");
    const role = safeAgentRole(rawRole, name);

    const modelInfo = resolveExplicitOrInheritedModel(
      [args._agentModel, args.model, args.Model],
      parentModel,
      catalogLabels,
    );

    const explicitAgentStatus = mapCollabAgentStatus(args._agentStatus);
    const isBackground =
      args.run_in_background === true ||
      args._agentBackground === true ||
      looksLikeAsyncSubagentLaunch(toolKey, result?.output);
    let status: TaskAgentStatus;
    if (explicitAgentStatus) {
      status = explicitAgentStatus;
    } else if (result) {
      const mapped = mapToolResultStatus(result.status);
      status = mapped === "completed" && isBackground ? "running" : mapped;
    } else {
      status = "running";
    }

    const externalConvId = extractConversationIdFromOutput(result?.output);
    agents.set(callId, {
      id: callId,
      name,
      ...(role ? { role } : {}),
      kind: "subagent",
      status,
      ...modelInfo,
      runId: row.runId,
      startedAt: row.startedAt,
      ...(status !== "running" && status !== "queued"
        ? { endedAt: row.endedAt ?? result?.endedAt ?? stepAt }
        : {}),
      ...(externalConvId ? { externalConvId } : {}),
    });
  }

  // Integrate Hub child background tasks (`sourceConversationId === task.conversationId`
  // or explicitly watched child tasks owned by the same user).
  for (const childInfo of childTasks) {
    const child = childInfo.task;
    if (child.id === task.id) continue;
    touchAt(child.settledAt ?? child.updatedAt);

    let status: TaskAgentStatus;
    const childRunStatus = childInfo.latestRun?.status ?? child.lastRunStatus;
    if (child.state === "settled") {
      status =
        child.outcome === "not_completed"
          ? "failed"
          : childRunStatus === "failed"
            ? "failed"
            : childRunStatus === "cancelled"
              ? "cancelled"
              : "completed";
    } else if (
      child.queuedAt !== undefined &&
      childRunStatus !== "running" &&
      childRunStatus !== "awaiting_approval"
    ) {
      status = "queued";
    } else if (childRunStatus === "failed") {
      status = "failed";
    } else if (childRunStatus === "cancelled") {
      status = "cancelled";
    } else {
      status = "running";
    }

    const resolvedChildModel = resolveModelDisplay({
      resolvedModel: childInfo.latestRun?.resolvedModel,
      brain: childInfo.latestRun?.brain,
      modelId: childInfo.latestRun?.modelId,
      activeBackupBrain: child.activeBackupBrain,
      brainOverride: child.brainOverride,
      botBrain: childInfo.botBrain,
      catalogLabels,
    });
    const modelInfo = resolvedChildModel
      ? {
          model: resolvedChildModel.model,
          ...(resolvedChildModel.modelId
            ? { modelId: resolvedChildModel.modelId }
            : {}),
          inheritedModel: false,
        }
      : taskParentModel
        ? {
            model: taskParentModel.model,
            ...(taskParentModel.modelId
              ? { modelId: taskParentModel.modelId }
              : {}),
            inheritedModel: true,
          }
        : {};

    const name = safeAgentName(child.title, "Subtask");
    const role = safeAgentRole(childInfo.botName, name);
    agents.set(`task:${child.id}`, {
      id: `task:${child.id}`,
      name,
      ...(role ? { role } : {}),
      kind: "child_task",
      status,
      ...modelInfo,
      taskId: child.id,
      startedAt: child.createdAt,
      ...(child.settledAt !== undefined ? { endedAt: child.settledAt } : {}),
    });
  }

  if (agents.size === 0) {
    return undefined;
  }

  // Reconcile stale "running" trace-derived agents once their parent run finishes or the task settles.
  for (const rec of agents.values()) {
    if (rec.kind === "child_task") continue;
    if (rec.status !== "running" && rec.status !== "queued") continue;
    const originRun = rec.runId ? runsById.get(rec.runId) : latestParentRun;
    if (originRun && isTerminalRunStatus(originRun.status)) {
      rec.status = mapTerminalRunStatus(originRun.status, task.outcome);
      rec.endedAt ??= originRun.finishedAt ?? task.settledAt ?? task.updatedAt;
    } else if (task.state === "settled") {
      rec.status = mapTerminalRunStatus(task.lastRunStatus, task.outcome);
      rec.endedAt ??= task.settledAt ?? task.updatedAt;
    }
  }

  const allRecords = [...agents.values()];
  const totalCount = allRecords.length;
  let activeCount = 0;

  const modelGroups = new Map<
    string,
    {
      model: string;
      modelId?: string | undefined;
      totalCount: number;
      activeCount: number;
    }
  >();

  for (const rec of allRecords) {
    const isActive = rec.status === "running" || rec.status === "queued";
    if (isActive) activeCount++;
    if (!rec.model) continue;
    const groupKey = rec.model.toLowerCase();
    const existing = modelGroups.get(groupKey);
    if (existing) {
      existing.totalCount += 1;
      if (isActive) existing.activeCount += 1;
      if (!existing.modelId && rec.modelId) existing.modelId = rec.modelId;
    } else {
      modelGroups.set(groupKey, {
        model: rec.model,
        ...(rec.modelId ? { modelId: rec.modelId } : {}),
        totalCount: 1,
        activeCount: isActive ? 1 : 0,
      });
    }
  }

  const models: TaskAgentModelSummary[] = [...modelGroups.values()]
    .sort(
      (a, b) =>
        b.activeCount - a.activeCount ||
        b.totalCount - a.totalCount ||
        a.model.localeCompare(b.model),
    )
    .slice(0, TASK_AGENT_MODELS_MAX);

  const statusOrder = (s: TaskAgentStatus): number =>
    s === "running" ? 0 : s === "queued" ? 1 : 2;

  const sortedEntries: TaskAgentEntry[] = allRecords
    .sort(
      (a, b) =>
        statusOrder(a.status) - statusOrder(b.status) ||
        (b.startedAt ?? 0) - (a.startedAt ?? 0) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, TASK_AGENTS_MAX)
    .map((rec) => ({
      id: rec.id,
      name: rec.name,
      ...(rec.role ? { role: rec.role } : {}),
      kind: rec.kind,
      status: rec.status,
      ...(rec.model ? { model: rec.model } : {}),
      ...(rec.modelId ? { modelId: rec.modelId } : {}),
      ...(rec.inheritedModel === true ? { inheritedModel: true } : {}),
      ...(rec.taskId ? { taskId: rec.taskId } : {}),
      ...(rec.startedAt !== undefined ? { startedAt: rec.startedAt } : {}),
      ...(rec.endedAt !== undefined ? { endedAt: rec.endedAt } : {}),
    }));

  const isSwarm = sawSwarm || totalCount >= 2;
  const updatedAt = Math.max(
    latestUpdateAt,
    task.settledAt ?? task.updatedAt,
    0,
  );

  return {
    totalCount,
    activeCount,
    isSwarm,
    models,
    agents: sortedEntries,
    updatedAt: updatedAt || input.now,
  };
}

/** Deterministic signature so live `task.updated` broadcasts fire immediately when agents change. */
export function taskAgentSummarySignature(
  summary: TaskAgentSummary | undefined,
): string {
  if (!summary) return "";
  return JSON.stringify([
    summary.totalCount,
    summary.activeCount,
    summary.isSwarm ? 1 : 0,
    summary.models.map((m) => [m.model, m.totalCount, m.activeCount]),
    summary.agents.map((a) => [a.id, a.status, a.model ?? "", a.name]),
  ]);
}

interface TrackedTaskAgentsEntry {
  hydrated: boolean;
  stepsById: Map<string, TaskTraceStepRow>;
  runsById: Map<RunId, TaskAgentRunInfo>;
  lastSignature: string;
}

/**
 * Bounded per-task in-memory cache of subagent/swarm trace steps and run models,
 * kept warm by live trace/run events and hydrated lazily from SQLite on cold reads.
 */
export class TaskAgentTracker {
  readonly #tasks = new Map<TaskId, TrackedTaskAgentsEntry>();

  get(taskId: TaskId): TrackedTaskAgentsEntry | undefined {
    const entry = this.#tasks.get(taskId);
    if (!entry) return undefined;
    this.#tasks.delete(taskId);
    this.#tasks.set(taskId, entry);
    return entry;
  }

  private getOrCreate(taskId: TaskId): TrackedTaskAgentsEntry {
    const existing = this.get(taskId);
    if (existing) return existing;
    while (this.#tasks.size >= MAX_TRACKED_TASKS) {
      const oldest = this.#tasks.keys().next().value;
      if (oldest === undefined) break;
      this.#tasks.delete(oldest);
    }
    const created: TrackedTaskAgentsEntry = {
      hydrated: false,
      stepsById: new Map(),
      runsById: new Map(),
      lastSignature: "",
    };
    this.#tasks.set(taskId, created);
    return created;
  }

  delete(taskId: TaskId): void {
    this.#tasks.delete(taskId);
  }

  clear(): void {
    this.#tasks.clear();
  }

  hydrate(
    taskId: TaskId,
    steps: readonly TaskTraceStepRow[],
    runs: readonly TaskAgentRunInfo[],
  ): TrackedTaskAgentsEntry {
    const entry = this.getOrCreate(taskId);
    entry.hydrated = true;
    for (const s of steps) {
      entry.stepsById.set(s.id, s);
    }
    for (const r of runs) {
      entry.runsById.set(r.id, r);
    }
    return entry;
  }

  recordRun(taskId: TaskId, run: TaskAgentRunInfo): boolean {
    const entry = this.getOrCreate(taskId);
    const prev = entry.runsById.get(run.id);
    const changed =
      !prev ||
      prev.status !== run.status ||
      prev.resolvedModel !== run.resolvedModel ||
      prev.modelId !== run.modelId ||
      prev.brain?.model !== run.brain?.model;
    entry.runsById.set(run.id, run);
    return changed;
  }

  recordTraceStep(taskId: TaskId, step: TraceStep): boolean {
    if (!isAgentTraceStep(step)) return false;
    const entry = this.getOrCreate(taskId);
    if (step.kind === "tool_result") {
      // Only track tool_results that pair with a tracked agent call (or when not yet hydrated).
      let matchesKnown = false;
      for (const existing of entry.stepsById.values()) {
        if (
          existing.kind === "tool_call" &&
          existing.data.callId === step.callId
        ) {
          matchesKnown = true;
          break;
        }
      }
      if (!matchesKnown && entry.hydrated) return false;
      entry.stepsById.set(step.id, {
        id: step.id,
        runId: step.runId,
        index: step.index,
        kind: step.kind,
        startedAt: step.startedAt,
        endedAt: step.endedAt,
        data: {
          callId: step.callId,
          status: step.status,
          output: step.output,
        },
      });
      return matchesKnown;
    }

    if (step.kind === "tool_call") {
      entry.stepsById.set(step.id, {
        id: step.id,
        runId: step.runId,
        index: step.index,
        kind: step.kind,
        startedAt: step.startedAt,
        endedAt: step.endedAt,
        data: {
          callId: step.callId,
          tool: step.tool,
          args: step.args,
        },
      });
      return true;
    }
    return false;
  }

  getSteps(taskId: TaskId): TaskTraceStepRow[] {
    const entry = this.#tasks.get(taskId);
    return entry ? [...entry.stepsById.values()] : [];
  }

  getRuns(taskId: TaskId): TaskAgentRunInfo[] {
    const entry = this.#tasks.get(taskId);
    return entry ? [...entry.runsById.values()] : [];
  }
}
