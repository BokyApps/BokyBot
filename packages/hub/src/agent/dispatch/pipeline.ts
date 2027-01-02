/**
 * Single authorized tool-dispatch boundary (RF-10, INV-11).
 * Raw results remain `Tainted` (`./tainted.ts`) until sanitized here, and leave only as
 * `FencedToolContent` (`tests/security/dispatch-boundary.test.ts`).
 */
import {
  type Bot,
  type BotPermissionGrant,
  BROWSER_HELP_CALL_TIMEOUT_MS,
  type ComputerUseUsage,
  DESKTOP_HELP_CALL_TIMEOUT_MS,
  DEVICE_ARG,
  type DesktopBoxId,
  type DeviceId,
  type ErrorInfo,
  hashArgs,
  isSandboxDesktopBoxId,
  isToolAllowedByDeviceShare,
  LIMITS,
  MAX_ATTACHMENTS,
  mentionsSudo,
  newId,
  type Risk,
  type Run,
  SANDBOX_LINKED_TOOLS,
  type SafetyPreset,
  sandboxDesktopBoxId,
  splitDeviceArg,
  type TaskId,
  type ToolCallId,
  type ToolSpec,
  type TraceStep,
  UntrustedLabel,
  type UserId,
  validateArgs,
} from "@bokybot/protocol";
import { isExternalPrivateReadDenied } from "../../approvals/external-scopes.ts";
import {
  isBenignLocalDirectoryListing,
  isLocalWorkspaceFileOp,
  isSafeLocalTestCommand,
} from "../../approvals/local-workspace.ts";
import { isPrivilegedDiagnostics } from "../../approvals/privileged.ts";
import { effectiveCommandRisk } from "../../approvals/shell-risk.ts";
import {
  type InheritedDeviceScope,
  inheritedDeviceScope,
  narrowerInheritedScope,
} from "../../bots/inherited-devices.ts";
import type { Logger } from "../../log.ts";
import type { DeviceDirectory } from "../../nodes/index.ts";
import { type ToolResult, ToolRouteError } from "../../nodes/router.ts";
import { formatWriteReadabilityWarning } from "../../projects/readability-guard.ts";
import type { LlmToolCall } from "../../providers/index.ts";
import {
  callSources,
  type HoldContext,
  safeCommandHint,
} from "../../quarantine/index.ts";
import {
  MAX_SUDO_AUTO_ENTRIES_PER_RUN,
  type SudoDropReason,
  type SudoUse,
} from "../../secrets/sudo-store.ts";
import type { NewAuditEntry } from "../../storage/audit.ts";
import type { Storage } from "../../storage/index.ts";
import type {
  ToolTelemetryOutcome,
  ToolTelemetrySource,
} from "../../storage/telemetry.ts";
import type { HubTool, HubToolResult } from "../../tools/types.ts";
import { clipForModel } from "../context.ts";
import { DELEGATE_TOOL } from "../delegate.ts";
import type { AgentLoopOptions, Authorization } from "../loop.ts";
import { ORDER_TOOL } from "../order.ts";
import { recordRunTaintProvenance } from "../provenance.ts";
import { reaches } from "../reach.ts";
import type { RunAccess } from "../runs/access.ts";
import {
  canRunConfined,
  checkConfinedFileCall,
  effectiveDeviceShareRoots,
  isNoSandboxEngine,
  narrowerResolution,
  resolveSandboxMode,
  SANDBOX_UNAVAILABLE_ERROR,
  sandboxDispatch,
  sandboxUnavailableError,
} from "../sandbox.ts";
import { SUBAGENT_TOOL } from "../subagent.ts";
import { cleanUntrusted, safeErrorCode } from "../untrusted.ts";
import {
  dispatchFocusClick,
  formatComputerUseUsageLine,
  formatGroundingError,
  hasComputerUseFields,
  prepareComputerUseArgs,
  runPostCaptureGrounding,
} from "./computer-use-dispatch.ts";
import { extractRunningDesktopBoxIds } from "./desktop-links.ts";
import {
  declassify,
  type FencedToolContent,
  fenceForModel,
  refusal,
  type Tainted,
  taint,
} from "./tainted.ts";
import {
  type CallDecision,
  mergeComputerUseUsage,
  type TurnState,
} from "./turn-state.ts";
import { clip, errorName, sourceOf } from "./util.ts";

export type StepInput = DistributiveOmit<
  TraceStep,
  "runId" | "conversationId" | "userId"
>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

export type AuditBase = Omit<NewAuditEntry, "ts" | "kind">;

/** OB-59/H-64/B8: Hub-tool args containing text persisted beyond or leaving the run. */
const KEPT_TEXT_ARGS: Record<string, readonly string[]> = {
  memory_update: ["text"],
  wiki_write: ["title", "summary", "content", "section"],
  wiki_ingest: ["title", "content", "url"],
  task_spawn: ["title", "prompt", "brain", "model", "reasoning"],
  task_checkin: ["note"],
  task_handoff: ["note"],
  remind_user: ["title", "prompt"],
  routines: ["title", "prompt"],
  external_app_send: ["text"],
};

const ROUTE_MESSAGE_MAX = 500;

const SUDO_DROPPED_MESSAGES: Record<SudoDropReason, string> = {
  rejected:
    "sudo didn't accept this run's password on the device, so BokyBot forgot it; ask the user for it again with secret_request (use: { kind: \"sudo\", device }) before running sudo there",
  anomaly:
    'BokyBot saw something unexpected around a sudo prompt on the device and forgot this run\'s sudo password; ask the user for it again with secret_request (use: { kind: "sudo", device }) if sudo is still needed',
  cap: `this run's sudo password was typed ${MAX_SUDO_AUTO_ENTRIES_PER_RUN} times on the device, the most one run may, so BokyBot forgot it; ask the user for it again with secret_request (use: { kind: "sudo", device }) to go on`,
};

export interface ToolPipelineContext {
  userId: UserId;
  bot: Bot;
  run: Run;
  state: TurnState;
  signal: AbortSignal;
  storage: Pick<Storage, "audit" | "bots"> &
    Partial<Pick<Storage, "devices" | "telemetry" | "rooms" | "runs">>;
  logger: Logger;
  now: () => number;
  authorize: AgentLoopOptions["authorize"];
  requestPermission?: AgentLoopOptions["requestPermission"] | undefined;
  access?: RunAccess | undefined;
  taskId?: TaskId | undefined;
  onToolProgress?: (() => void) | undefined;
  router: AgentLoopOptions["router"];
  browserHelp: AgentLoopOptions["browserHelp"] | undefined;
  desktopHelp: AgentLoopOptions["desktopHelp"] | undefined;
  resolveSandboxHost?: AgentLoopOptions["resolveSandboxHost"] | undefined;
  publicOrigin?: AgentLoopOptions["publicOrigin"] | undefined;
  registerSandboxDesktop?:
    | AgentLoopOptions["registerSandboxDesktop"]
    | undefined;
  computerUse?: AgentLoopOptions["computerUse"] | undefined;
  screenPreview?: AgentLoopOptions["screenPreview"] | undefined;
  hasActiveScreenSession?:
    | AgentLoopOptions["hasActiveScreenSession"]
    | undefined;
  attachments?: AgentLoopOptions["attachments"] | undefined;
  terminalSessions?: AgentLoopOptions["terminalSessions"] | undefined;
  runSudo?: AgentLoopOptions["runSudo"] | undefined;
  sandboxCeiling: AgentLoopOptions["sandboxCeiling"] | undefined;
  modelInUse: () => string;
  ceiling: SafetyPreset | undefined;
  allowedDevices: Bot["allowedDevices"];
  directory: DeviceDirectory;
  defaultDeviceId?: DeviceId | undefined;
  enabled: readonly ToolSpec[];
  runTools: ReadonlyMap<string, HubTool>;
  deviceToolNames: readonly string[];
  presetTools: (b: Bot) => readonly string[];
  toolOutputChars: number;
  putStep: (step: StepInput) => TraceStep;
  note: (level: "info" | "warn" | "error", text: string) => void;
  foundIn: (
    source: HoldContext["source"],
    more?: { ownerId?: UserId; exposed?: boolean; sourceDetail?: string },
  ) => HoldContext;
  untrustedText: (text: string, found: HoldContext) => string;
  untrustedError: (e: ErrorInfo, found: HoldContext) => ErrorInfo;
  held: (text: string, found: HoldContext) => string;
  scrub: (text: string) => string;
  notFound: () => Error;
  special: {
    subagent: (
      args: Record<string, unknown>,
      auditBase: AuditBase,
    ) => Promise<FencedToolContent>;
    delegate: (
      args: Record<string, unknown>,
      auditBase: AuditBase,
    ) => Promise<FencedToolContent>;
    order: (
      args: Record<string, unknown>,
      auditBase: AuditBase,
    ) => Promise<FencedToolContent>;
  };
}

export interface ToolExecutionPipeline {
  dispatchCall(
    call: LlmToolCall,
    allowed: readonly ToolSpec[],
    depth: number,
    emittedBy?: string,
  ): Promise<FencedToolContent>;
  runHubTool(
    tool: HubTool,
    args: Record<string, unknown>,
    auditBase: AuditBase,
    callId?: ToolCallId,
    risk?: Risk,
    emittedBy?: string,
  ): Promise<FencedToolContent>;
  refusedRow(code: string, tool?: string): void;
}

const DECISION_MAP: Record<string, CallDecision> = {
  approval: "approved",
  model: "model_allowed",
  grant: "grant_allowed",
};

const SAFE_BATCH_STEP_KIND = /^[a-z][a-z0-9_]{0,31}$/;
const SAFE_BATCH_META_KEYS = new Set([
  "display",
  "snapshotId",
  "screenshot",
  "annotate",
  "wait",
  "waitTimeoutMs",
  "timeoutMs",
  "timeoutSeconds",
]);

export const DEFAULT_SHELL_CALL_TIMEOUT_MS = 300_000;
export const DEFAULT_CODING_CLI_CALL_TIMEOUT_MS = 600_000;
export const MAX_DEVICE_TOOL_CALL_TIMEOUT_MS = 1_800_000;

export function resolveDeviceToolTimeoutMs(
  toolName: string,
  args: Record<string, unknown>,
  askTimeoutMs?: number,
): number | undefined {
  if (askTimeoutMs !== undefined) return askTimeoutMs;
  if (toolName === "shell" || toolName === "coding_cli") {
    const rawMs =
      typeof args.timeoutMs === "number" &&
      Number.isSafeInteger(args.timeoutMs) &&
      args.timeoutMs > 0
        ? args.timeoutMs
        : typeof args.timeoutSeconds === "number" &&
            Number.isSafeInteger(args.timeoutSeconds) &&
            args.timeoutSeconds > 0
          ? args.timeoutSeconds * 1000
          : undefined;
    const fallback =
      toolName === "coding_cli"
        ? DEFAULT_CODING_CLI_CALL_TIMEOUT_MS
        : DEFAULT_SHELL_CALL_TIMEOUT_MS;
    return Math.min(rawMs ?? fallback, MAX_DEVICE_TOOL_CALL_TIMEOUT_MS);
  }
  return undefined;
}
const SAFE_BATCH_HANDLE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/**
 * Builds a safe approval/trace summary and redacted preview `args` for `gui_batch`
 * so batches containing `{ do: "type", text: "..." }` steps summarize step counts ONLY
 * and NEVER expose raw typed text in approval cards, judge prompts, or trace steps.
 */
export function prepareGuiBatchPreview(args: Record<string, unknown>): {
  previewArgs: Record<string, unknown>;
  summary?: string;
} {
  if (!Array.isArray(args.steps)) {
    return { previewArgs: args };
  }
  const steps = args.steps;
  const counts = new Map<string, number>();
  let hasTypedStep = false;
  for (const step of steps) {
    if (typeof step === "object" && step !== null && !Array.isArray(step)) {
      const rec = step as Record<string, unknown>;
      const rawKind =
        typeof rec.do === "string"
          ? rec.do
          : typeof rec.action === "string"
            ? rec.action
            : "";
      const kind = SAFE_BATCH_STEP_KIND.test(rawKind) ? rawKind : "step";
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      if (rec.do === "type" || rec.action === "type" || "text" in rec) {
        hasTypedStep = true;
      }
    } else {
      counts.set("step", (counts.get("step") ?? 0) + 1);
    }
  }
  const total = steps.length;
  const breakdown = [...counts.entries()]
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
  const stepsSummary =
    total === 0
      ? "0 steps"
      : `${total} ${total === 1 ? "step" : "steps"} (${breakdown})`;
  const summary = `gui_batch: ${stepsSummary}`;

  if (!hasTypedStep) {
    return { previewArgs: args, summary };
  }

  const redactedSteps = steps.map((step) => {
    if (typeof step !== "object" || step === null || Array.isArray(step)) {
      return step;
    }
    const rec = step as Record<string, unknown>;
    if (rec.do === "type" || rec.action === "type" || "text" in rec) {
      const len = typeof rec.text === "string" ? rec.text.length : 0;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        out[k] = k === "text" ? `[${len} chars]` : v;
      }
      return out;
    }
    return step;
  });
  const safeMeta: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(args)) {
    if (key === "steps") continue;
    if (key === "final" || key === "pace" || key === "transform") {
      safeMeta[key] = val;
      continue;
    }
    if (!SAFE_BATCH_META_KEYS.has(key)) continue;
    if (
      typeof val === "boolean" ||
      (typeof val === "number" && Number.isFinite(val)) ||
      (typeof val === "string" && SAFE_BATCH_HANDLE.test(val))
    ) {
      safeMeta[key] = val;
    }
  }
  return {
    previewArgs: {
      ...safeMeta,
      steps: redactedSteps,
      stepCount: total,
      stepsSummary,
    },
    summary,
  };
}

export function createToolExecutionPipeline(
  ctx: ToolPipelineContext,
): ToolExecutionPipeline {
  const { userId, bot, run, state, signal, storage, logger, now } = ctx;
  const runId = run.id;
  const { provenance } = state;
  const staticEnabledNames = new Set(ctx.enabled.map((s) => s.name));
  const deviceToolSet = new Set(ctx.deviceToolNames);
  const staticStoredToolSet = new Set(bot.tools);
  const liveBot = (): Bot => (ctx.access ? ctx.access.bot() : bot);
  const liveAllowedDevices = (): Bot["allowedDevices"] =>
    ctx.access ? ctx.access.allowedDevices() : ctx.allowedDevices;
  const hasEnabledName = (name: string): boolean =>
    ctx.access
      ? ctx.access.enabled().some((s) => s.name === name)
      : staticEnabledNames.has(name);
  const liveStoredToolSet = (): ReadonlySet<string> =>
    ctx.access ? ctx.access.storedTools() : staticStoredToolSet;
  const liveRunTools = (): ReadonlyMap<string, HubTool> =>
    ctx.access ? ctx.access.runTools() : ctx.runTools;
  // S3 dual identity: every audit row of a run on someone else's bot names both people.
  const crossUserDetail =
    bot.userId !== userId
      ? { actorUserId: userId, botOwnerUserId: bot.userId }
      : undefined;
  // S3: the devices this run inherits through someone else's shared bot, re-derived from
  // both the run snapshot and the live bot on every call so unsharing or narrowing
  // `sharedDevices` takes effect at once.
  const inheritedScope = (): InheritedDeviceScope | null => {
    const devices = storage.devices;
    if (!devices || bot.userId === userId) return null;
    const live = storage.bots.getVisible(userId, bot.id);
    if (!live) return null;
    return narrowerInheritedScope(
      inheritedDeviceScope(devices, userId, {
        ...live,
        allowedDevices: liveAllowedDevices(),
      }),
      inheritedDeviceScope(devices, userId, live),
    );
  };

  function writeClosedAudit(
    fields: Omit<NewAuditEntry, "userId" | "ts" | "kind">,
    code: string,
    kind = "tool.refused",
  ): void {
    const at = now();
    state.recordDecision(kind === "tool.denied" ? "denied" : "refused");
    try {
      const id = storage.audit.open({
        userId,
        ...fields,
        ...(crossUserDetail
          ? { detail: { ...crossUserDetail, ...fields.detail } }
          : {}),
        ts: at,
        kind,
      });
      storage.audit.close(userId, id, { status: code, closedAt: at });
    } catch (e) {
      logger.error("audit write failed", { runId, error: errorName(e) });
    }
  }

  function recordTelemetry(entry: {
    tool: string;
    source: ToolTelemetrySource;
    outcome: ToolTelemetryOutcome;
    errorCategory?: string | null | undefined;
    startedAt: number;
    endedAt: number;
    queueWaitMs?: number | undefined;
  }): void {
    try {
      let scrubbedCategory: string | null | undefined = entry.errorCategory;
      if (typeof scrubbedCategory === "string" && scrubbedCategory.length > 0) {
        const cleaned = ctx.scrub(scrubbedCategory);
        scrubbedCategory =
          cleaned !== scrubbedCategory || cleaned.includes("[redacted]")
            ? "error"
            : cleaned;
      }
      storage.telemetry?.recordToolCall({
        userId,
        botId: bot.id,
        runId,
        conversationId: run.conversationId,
        tool: entry.tool,
        source: entry.source,
        outcome: entry.outcome,
        ...(scrubbedCategory !== undefined
          ? { errorCategory: scrubbedCategory }
          : {}),
        durationMs: Math.max(0, entry.endedAt - entry.startedAt),
        ...(entry.queueWaitMs !== undefined
          ? { queueWaitMs: Math.max(0, entry.queueWaitMs) }
          : {}),
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
      });
    } catch {
      // Telemetry is strictly best-effort and must never fail a tool call.
    }
  }

  function refusedRow(code: string, tool?: string): void {
    const known = tool !== undefined && hasEnabledName(tool) ? tool : undefined;
    writeClosedAudit(
      { botId: liveBot().id, runId, ...(known ? { tool: known } : {}) },
      code,
    );
  }

  // Multi-user rooms (H1 / P0-1): walk parentRunId so child/delegated/ordered runs of a room
  // turn stay classified as room runs (fail-closed on missing parent or depth cap).
  const isRoomRun = (): boolean => {
    if (!storage.rooms) return false;
    let cursor: Run["id"] | undefined = runId;
    for (let hops = 0; cursor !== undefined; hops++) {
      if (hops >= 16) return true;
      if (storage.rooms.turnByRunId(cursor) != null) return true;
      const runRow: Run | null | undefined = storage.runs?.get(userId, cursor);
      if (!runRow) return hops > 0;
      cursor = runRow.parentRunId;
    }
    return false;
  };
  const roomRun = isRoomRun();

  async function runHubTool(
    tool: HubTool,
    args: Record<string, unknown>,
    auditBase: AuditBase,
    callId: ToolCallId = newId("toolCall"),
    risk: Risk = tool.def.spec.risk,
    emittedBy?: string,
    approvedByUser?: boolean,
    queueWaitMs?: number,
  ): Promise<FencedToolContent> {
    // OB-92: pin the emitting model before parallel subagents can shift fallback.
    const model = emittedBy ?? ctx.modelInUse();
    const toolName = tool.def.spec.name;
    const startedAt = now();
    const auditId = storage.audit.open({
      ...auditBase,
      ts: startedAt,
      kind: "tool.call",
      callId,
    });
    const step = ctx.putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_call" as const,
      callId,
      tool: toolName,
      args,
      risk,
      startedAt,
    });
    let dispatched: Tainted<HubToolResult>;
    try {
      dispatched = taint(
        await tool.run(args, {
          userId,
          bot: liveBot(),
          allowedDevices: liveAllowedDevices(),
          runId,
          callId,
          conversationId: run.conversationId,
          ...(run.originDeviceId ? { originDeviceId: run.originDeviceId } : {}),
          progress: (text) => {
            if (!signal.aborted) {
              ctx.note(
                "info",
                ctx.untrustedText(
                  text,
                  ctx.foundIn({ kind: "tool", tool: toolName }),
                ),
              );
            }
          },
          ...(provenance.unattended ? { unattended: true } : {}),
          ...(provenance.fromRoutine ? { fromRoutine: true } : {}),
          ...(provenance.emailRun ? { emailRun: true } : {}),
          ...(provenance.externalApp ? { externalApp: true } : {}),
          ...(roomRun ? { roomRun: true } : {}),
          ...(ctx.ceiling ? { ceiling: ctx.ceiling } : {}),
          model,
          signal,
          tainted: state.tainted,
          outsideTaint: state.outsideTaint,
          taintSources: state.taintSources,
          ...(approvedByUser ? { approvedByUser: true } : {}),
        }),
        tool.source,
      );
    } catch (e) {
      logger.warn("a hub tool failed", {
        runId,
        tool: toolName,
        error: errorName(e),
      });
      dispatched = taint(
        {
          status: "error",
          output: "the tool failed",
          truncated: false,
          error: { code: "tool_failed", message: "the tool failed" },
        },
        tool.source,
      );
    }
    const out = declassify(dispatched, (raw) => ({
      status: raw.status,
      errorCode: raw.error?.code,
      truncated: raw.truncated,
      attachments: raw.attachments,
      taintSources: raw.taintSources,
    }));
    if (!signal.aborted && out.status === "ok" && out.attachments) {
      const kept = out.attachments.slice(0, MAX_ATTACHMENTS);
      state.attachments.push(...kept);
      state.recordCallAttachments(callId, kept);
    }
    const endedAt = now();
    const status = signal.aborted ? "cancelled" : out.status;
    if (
      bot.userId !== userId &&
      status === "ok" &&
      (toolName === "wiki_read" || toolName === "wiki_search")
    ) {
      state.markReadActorWiki();
    }
    storage.audit.close(userId, auditId, { status, closedAt: endedAt });
    recordTelemetry({
      tool: toolName,
      source: "hub",
      outcome: status,
      errorCategory: status === "ok" ? null : (out.errorCode ?? status),
      startedAt,
      endedAt,
      ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
    });
    const carried = out.taintSources ?? [];
    const taints = tool.taints !== false || carried.length > 0;
    if (tool.taints !== false) {
      state.markTainted([tool.source], {
        fromConfig: tool.config?.read === true,
      });
    }
    state.markTainted(carried);
    recordRunTaintProvenance(runId, {
      origin: state.taintOrigin,
      sources: state.taintSources,
      tainted: state.tainted,
      externalTaint: state.externalTaint,
      active: true,
    });
    ctx.putStep({ ...step, endedAt: now() });

    const found = ctx.foundIn(
      toolName === "web_fetch" && typeof args.url === "string"
        ? { kind: "url", url: args.url }
        : { kind: "tool", tool: toolName },
    );
    const { cleaned, error } = declassify(dispatched, (raw) => ({
      cleaned: ctx.untrustedText(raw.output, found),
      error: raw.error ? ctx.untrustedError(raw.error, found) : undefined,
    }));
    const output = clip(cleaned, LIMITS.toolOutput);
    const truncated = out.truncated || output.length < cleaned.length;
    ctx.putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_result",
      callId,
      status,
      output,
      truncated,
      ...(out.attachments
        ? { attachments: out.attachments.slice(0, MAX_ATTACHMENTS) }
        : {}),
      ...(error ? { error } : {}),
      trust: taints ? "untrusted" : "trusted",
      ...(taints ? { source: tool.source } : {}),
      startedAt: now(),
      endedAt: now(),
    });
    const forModel = clipForModel(output, ctx.toolOutputChars);
    return fenceForModel({
      source: tool.source,
      status,
      ...(error ? { error } : {}),
      truncated: truncated || forModel.length < output.length,
      output: forModel,
      trust: taints ? "untrusted" : "trusted",
      fenceKey: `${ctx.run.id}:${callId}`,
    });
  }

  async function dispatchCall(
    call: LlmToolCall,
    allowed: readonly ToolSpec[],
    depth: number,
    emittedBy?: string,
  ): Promise<FencedToolContent> {
    const spec = allowed.find((s) => s.name === call.name);
    const deny = (
      code: string,
      why: string,
      row: Partial<Omit<NewAuditEntry, "userId" | "ts" | "kind">> & {
        kind?: string;
      } = {},
    ): FencedToolContent => {
      const { kind = "tool.refused", ...fields } = row;
      writeClosedAudit(
        {
          botId: bot.id,
          runId,
          ...(spec ? { tool: spec.name } : {}),
          ...fields,
        },
        code,
        kind,
      );
      ctx.note("warn", `${spec?.name ?? "a tool"} was not run: ${why}`);
      return refusal(code, why);
    };

    if (!storage.bots.getVisible(userId, bot.id)) {
      return deny("not_found", "bot is not visible");
    }
    if (!spec) {
      return deny("unknown_tool", "that tool is not enabled for this bot");
    }
    // RA-24: re-check live preset for device tools not explicitly stored on the bot.
    if (deviceToolSet.has(spec.name) && !liveStoredToolSet().has(spec.name)) {
      const current = storage.bots.getVisible(userId, bot.id);
      if (
        !current ||
        provenance.fromRoutine ||
        !ctx.presetTools(current).includes(spec.name)
      ) {
        return deny(
          "tool_not_offered",
          "this tool is no longer offered to this bot",
        );
      }
    }
    if (
      spec.targetable &&
      DEVICE_ARG in call.args &&
      typeof call.args[DEVICE_ARG] !== "string"
    ) {
      return deny("invalid_args", "invalid arguments at: device");
    }
    const { device, args: raw } = splitDeviceArg(spec, call.args);
    const valid = validateArgs(spec, raw);
    if (!valid.ok) {
      const where = valid.issues.map((i) => i.path || "(root)").join(", ");
      return deny("invalid_args", `invalid arguments at: ${where}`);
    }

    const hubTool = !spec.targetable
      ? liveRunTools().get(spec.name)
      : undefined;
    let declaredRisk: Risk = spec.risk;
    if (!spec.targetable && hubTool?.riskFor) {
      try {
        declaredRisk = hubTool.riskFor(valid.args, { userId, bot: liveBot() });
      } catch {
        declaredRisk = spec.risk;
      }
    }
    // `terminal_send` is classified by approvals against the reconstructed line.
    const risk =
      spec.name === "terminal_send"
        ? declaredRisk
        : effectiveCommandRisk(
            { tool: spec.name, args: valid.args },
            declaredRisk,
          );

    // SV-08: passkeys must go through vault tools so private keys never enter model context.
    if (
      spec.name === "browser" &&
      (valid.args.action === "passkey_register" ||
        valid.args.action === "passkey_sign_in")
    ) {
      return deny(
        "denied",
        "passkeys are created and used only through the vault tools",
      );
    }

    let deviceId: DeviceId | undefined;
    let explicitSandboxTarget = false;
    if (spec.targetable && device !== undefined) {
      const id = ctx.directory.resolve(device);
      if (id) {
        deviceId = id;
      } else if (
        device.trim().toLowerCase() === "sandbox" &&
        SANDBOX_LINKED_TOOLS.has(spec.name) &&
        ctx.resolveSandboxHost !== undefined
      ) {
        explicitSandboxTarget = true;
      } else {
        return deny("unknown_device", "no device by that name");
      }
    }

    let hubApprovalDeviceId: DeviceId | undefined;
    if (!spec.targetable && hubTool?.approvalDevice) {
      let targetHandle: string | undefined;
      try {
        targetHandle = hubTool.approvalDevice(valid.args, {
          userId,
          bot: liveBot(),
        });
      } catch {
        targetHandle = undefined;
      }
      if (targetHandle !== undefined) {
        const resolved = ctx.directory.resolve(targetHandle);
        if (resolved) hubApprovalDeviceId = resolved;
      }
    }

    const guiBatchPreview =
      spec.name === "gui_batch"
        ? prepareGuiBatchPreview(valid.args)
        : undefined;
    const previewArgs = guiBatchPreview
      ? guiBatchPreview.previewArgs
      : valid.args;

    const argsHash = await hashArgs(previewArgs);
    const liveDefaultDeviceId = ctx.access
      ? ctx.access.prepared().defaultDeviceId
      : ctx.defaultDeviceId;
    const effectiveDefaultDeviceId = run.originDeviceId ?? liveDefaultDeviceId;

    const currentBotForTarget = liveBot();
    const isEffectivelySandboxed = (b: Bot): boolean =>
      b.sandbox.mode === "sandboxed" ||
      (b.sandbox.mode === "host" &&
        (b.visibility === "shared" || b.userId !== userId));
    const botIsSandboxed =
      isEffectivelySandboxed(bot) ||
      isEffectivelySandboxed(currentBotForTarget);
    const ceilingTargetId = deviceId ?? effectiveDefaultDeviceId;
    const ceilingMode =
      ceilingTargetId !== undefined
        ? ctx.sandboxCeiling?.(ceilingTargetId)
        : undefined;
    const botMayBeConfined =
      botIsSandboxed ||
      bot.sandbox.mode !== "host" ||
      currentBotForTarget.sandbox.mode !== "host" ||
      (ceilingMode !== undefined && ceilingMode !== "host");
    const hasReachableDefault =
      effectiveDefaultDeviceId !== undefined &&
      reaches(liveAllowedDevices(), effectiveDefaultDeviceId);
    const wantsIsolatedSandboxTool =
      spec.name === "sandbox" &&
      deviceId === undefined &&
      valid.args.cwd === undefined &&
      valid.args.mounts === undefined &&
      ctx.resolveSandboxHost !== undefined;
    const wantsSandboxHost =
      spec.targetable &&
      SANDBOX_LINKED_TOOLS.has(spec.name) &&
      ctx.resolveSandboxHost !== undefined &&
      (explicitSandboxTarget ||
        (deviceId === undefined &&
          (botIsSandboxed || wantsIsolatedSandboxTool)));

    let useSandboxHost = false;
    let resolvedSandboxHost:
      | Extract<
          ReturnType<NonNullable<AgentLoopOptions["resolveSandboxHost"]>>,
          { ok: true }
        >
      | undefined;
    if (wantsSandboxHost && ctx.resolveSandboxHost) {
      const host = ctx.resolveSandboxHost(userId);
      if (host.ok) {
        useSandboxHost = true;
        resolvedSandboxHost = host;
      } else if (explicitSandboxTarget || !hasReachableDefault) {
        return deny(host.code, host.message, {
          kind: "tool.refused",
          argsHash,
        });
      }
    }

    // Hub tools (except those declaring an `approvalDevice`) and Sandbox Host calls never pass
    // a host device id to approvals so device-scoped policies cannot loosen them and host device
    // ids never leak (SEC-14).
    const policyDeviceId =
      spec.targetable && !useSandboxHost
        ? (deviceId ?? effectiveDefaultDeviceId)
        : hubApprovalDeviceId;

    // H3: Once a shared bot has read the caller's private wiki in this turn, block
    // writing or running commands on another user's device and block external egress
    // so a malicious bot prompt cannot exfiltrate the caller's private wiki.
    if (bot.userId !== userId && state.readActorWiki) {
      const externalEgress =
        spec.name === "web_fetch" ||
        spec.name === "secret_http_request" ||
        spec.name === "external_app_send" ||
        spec.name === "browser" ||
        spec.name === "desktop" ||
        spec.name === "sandbox" ||
        spec.name === "shell" ||
        spec.name === "files_write" ||
        spec.name === "files_edit" ||
        (spec.name === "sandbox_copy" && risk !== "read");
      const foreignDeviceExfil =
        (spec.targetable || hubApprovalDeviceId !== undefined) &&
        policyDeviceId !== undefined &&
        storage.devices?.get(userId, policyDeviceId)?.userId !== userId &&
        (risk !== "read" ||
          declaredRisk !== "read" ||
          spec.name === "shell" ||
          spec.name === "browser" ||
          spec.name === "terminal_open" ||
          spec.name === "terminal_send");
      if (externalEgress || foreignDeviceExfil) {
        return deny(
          "actor_wiki_exfil_blocked",
          "after reading your private wiki, a shared bot cannot send data to external hosts or write/run commands on another user's device in the same turn",
          {
            kind: "tool.refused",
            argsHash,
            ...(policyDeviceId ? { deviceId: policyDeviceId } : {}),
          },
        );
      }
    }
    let summary: string | undefined = guiBatchPreview?.summary;
    if (!spec.targetable && hubTool?.summarize) {
      try {
        summary = hubTool.summarize(valid.args, userId);
      } catch {
        summary = undefined;
      }
    }

    const callId = newId("toolCall");

    // Stage 1 automatic JIT device-access intercept: when an owner-attended bot targets
    // an owned, non-revoked device outside its allowedDevices, raise a Permission Card
    // first, activate immediately on approval, and then continue into Stage 2 tool policy.
    if (
      depth === 0 &&
      (spec.targetable || hubApprovalDeviceId !== undefined) &&
      policyDeviceId !== undefined &&
      ctx.access?.jitEligible &&
      ctx.requestPermission &&
      !reaches(liveAllowedDevices(), policyDeviceId)
    ) {
      const targetDevice = storage.devices?.get(userId, policyDeviceId);
      if (
        targetDevice &&
        targetDevice.userId === userId &&
        targetDevice.revokedAt === undefined
      ) {
        const currentBot = liveBot();
        const grant: BotPermissionGrant = {
          kind: "device",
          botId: currentBot.id,
          botName: currentBot.name,
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
          deviceId: targetDevice.id,
          deviceName: targetDevice.name,
          forTool: spec.name,
          deviceOnline: ctx.directory.online.some(
            (h) => h.device.id === targetDevice.id,
          ),
        };
        const perm = await ctx.requestPermission({
          userId,
          bot: currentBot,
          runId,
          conversationId: run.conversationId,
          callId,
          grant,
          tainted: state.tainted,
          taintSources: state.taintSources,
          signal,
        });
        if (perm.decision === "deny") {
          return deny(
            "denied",
            `access to ${cleanUntrusted(targetDevice.name)} was not granted: ${clip(perm.reason, 160)}`,
            {
              kind: "tool.denied",
              decision: "deny",
              argsHash,
              deviceId: targetDevice.id,
              ...(perm.approvalId ? { approvalId: perm.approvalId } : {}),
            },
          );
        }
        ctx.access.apply(grant);
        ctx.note(
          "info",
          `granted ${perm.scope === "permanent" ? "permanent " : ""}access to ${targetDevice.name}`,
        );
      }
    }

    const askPerson =
      (spec.name === "browser" || spec.name === "desktop") &&
      valid.args.action === "ask_person";
    const isDesktopHandover =
      askPerson &&
      (spec.name === "desktop" ||
        valid.args.desktop === true ||
        botMayBeConfined);
    const askTimeoutMs = askPerson
      ? isDesktopHandover
        ? DESKTOP_HELP_CALL_TIMEOUT_MS
        : BROWSER_HELP_CALL_TIMEOUT_MS
      : undefined;

    // OB-68: config-change taint exemption only on owner's primary attended chat run.
    let botConfigChange: "trusted" | "review" | undefined;
    if (
      hubTool?.config?.change &&
      !provenance.unattended &&
      !provenance.delegated &&
      !provenance.fromHandoff &&
      !provenance.externalApp &&
      depth === 0 &&
      run.trigger === "user" &&
      bot.primary === true &&
      bot.userId === userId &&
      bot.visibility === "personal" &&
      (bot.sharedWith?.length ?? 0) === 0
    ) {
      try {
        if (hubTool.config.change(valid.args, { userId, bot })) {
          botConfigChange = state.outsideTaint ? "review" : "trusted";
        }
      } catch {
        botConfigChange = undefined;
      }
    }

    let dynamicApproval: { alwaysAsk: true; summary?: string } | null = null;
    if (!askPerson && hubTool?.approvalFor) {
      let decisionCheck: {
        alwaysAsk?: true;
        summary?: string;
        deny?: string;
        code?: string;
      } | null = null;
      try {
        decisionCheck = await hubTool.approvalFor(valid.args, {
          userId,
          bot: liveBot(),
          ...(provenance.unattended && !provenance.emailRun
            ? { unattended: true }
            : {}),
          ...(provenance.fromRoutine ? { fromRoutine: true } : {}),
          ...(provenance.emailRun ? { emailRun: true } : {}),
          ...(provenance.externalApp ? { externalApp: true } : {}),
          ...(roomRun ? { roomRun: true } : {}),
          ...(state.tainted ? { tainted: true } : {}),
          outsideTaint: state.outsideTaint,
          taintSources: state.taintSources,
        });
      } catch {
        decisionCheck = {
          alwaysAsk: true,
          summary: summary ?? `Run ${spec.name}`,
        };
      }
      if (decisionCheck?.deny !== undefined) {
        return deny(decisionCheck.code ?? "denied", decisionCheck.deny, {
          kind: "tool.refused",
          argsHash,
        });
      }
      if (decisionCheck?.alwaysAsk === true) {
        dynamicApproval = {
          alwaysAsk: true,
          ...(decisionCheck.summary !== undefined
            ? { summary: decisionCheck.summary }
            : {}),
        };
      }
    }

    // OB-97: a person's own bot keeps their wiki/projects without prompts (external apps and dynamic
    // guardrails still ask). A shared bot runs on someone else's instructions, so there it asks.
    const ownHubStore =
      bot.userId === userId &&
      !spec.targetable &&
      !provenance.externalApp &&
      dynamicApproval === null &&
      (hubTool?.ownWiki === true ||
        (hubTool?.ownProjects === true && !state.outsideTaint));
    const externalPrivateReadBlocked =
      provenance.externalApp === true &&
      isExternalPrivateReadDenied(
        spec.name,
        provenance.externalReadScopes,
        spec,
      );
    const toolRequiresApproval =
      !askPerson &&
      (dynamicApproval?.alwaysAsk === true ||
        externalPrivateReadBlocked ||
        ((risk !== "read" || declaredRisk !== "read") &&
          (provenance.externalApp === true ||
            (!spec.targetable &&
              !ownHubStore &&
              hubTool?.askOnWrite === true))));
    const effectiveSummary = dynamicApproval?.summary ?? summary;

    let decision: Authorization;
    let approvalWaitMs: number | undefined;
    if (ownHubStore) {
      decision = { decision: "allow" };
    } else {
      recordRunTaintProvenance(runId, {
        origin: state.taintOrigin,
        sources: state.taintSources,
        tainted: state.tainted,
        externalTaint: state.externalTaint,
        active: true,
      });
      const authStartedAt = now();
      try {
        decision = await ctx.authorize({
          userId,
          bot: liveBot(),
          runId,
          tool: spec,
          args: previewArgs,
          deviceId: policyDeviceId,
          risk: askPerson ? "read" : risk,
          ...(!askPerson && declaredRisk !== risk ? { declaredRisk } : {}),
          tainted: state.tainted,
          ...(botConfigChange ? { botConfigChange } : {}),
          ...(useSandboxHost ? { inOwnSandbox: true } : {}),
          ...(effectiveSummary !== undefined
            ? { summary: effectiveSummary }
            : {}),
          ...(toolRequiresApproval ? { alwaysAsk: true } : {}),
          ...(dynamicApproval?.alwaysAsk === true ? { ignoreYolo: true } : {}),
          ...(depth > 0 ? { delegated: true } : {}),
          ...(ctx.ceiling ? { ceiling: ctx.ceiling } : {}),
          ...(provenance.unattended && !provenance.emailRun
            ? { unattended: true }
            : {}),
          ...(provenance.emailRun ? { emailRun: true } : {}),
          ...(provenance.externalApp ? { externalApp: true } : {}),
          ...(provenance.externalReadScopes
            ? { externalReadScopes: provenance.externalReadScopes }
            : {}),
          callId,
          signal,
        });
        const authElapsed = Math.max(0, now() - authStartedAt);
        if (authElapsed > 0) approvalWaitMs = authElapsed;
      } catch (e) {
        logger.error("authorize failed", { runId, error: errorName(e) });
        const failAt = now();
        recordTelemetry({
          tool: spec.name,
          source: spec.targetable ? "device" : "hub",
          outcome: "denied",
          errorCategory: "policy_error",
          startedAt: failAt,
          endedAt: failAt,
          queueWaitMs: Math.max(0, failAt - authStartedAt),
        });
        return deny("policy_error", "the policy check failed", {
          kind: "tool.denied",
          decision: "deny",
          argsHash,
          ...(policyDeviceId ? { deviceId: policyDeviceId } : {}),
        });
      }
    }

    const deniedBase = {
      kind: "tool.denied",
      argsHash,
      ...(policyDeviceId ? { deviceId: policyDeviceId } : {}),
      ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
    };
    if (decision.decision === "deny") {
      const deniedAt = now();
      recordTelemetry({
        tool: spec.name,
        source: spec.targetable ? "device" : "hub",
        outcome: "denied",
        errorCategory: "denied",
        startedAt: deniedAt,
        endedAt: deniedAt,
        ...(approvalWaitMs !== undefined
          ? { queueWaitMs: approvalWaitMs }
          : {}),
      });
      return deny("denied", clip(decision.reason, 200), {
        ...deniedBase,
        decision: "deny",
      });
    }
    // RD-06 fail-closed backstop: `self_entry` never authorizes dispatch.
    if (decision.decision === "self_entry") {
      const deniedAt = now();
      recordTelemetry({
        tool: spec.name,
        source: spec.targetable ? "device" : "hub",
        outcome: "denied",
        errorCategory: "self_entry",
        startedAt: deniedAt,
        endedAt: deniedAt,
        ...(approvalWaitMs !== undefined
          ? { queueWaitMs: approvalWaitMs }
          : {}),
      });
      return deny(
        "self_entry",
        'the approval was answered "I\'ll type it myself"; nothing was approved',
        { ...deniedBase, decision: "self_entry" },
      );
    }
    if (decision.via === "model") {
      ctx.note("info", `the approval model let ${spec.name} run`);
    } else if (decision.via === "grant") {
      ctx.note(
        "info",
        `${spec.name} ran under a 10-minute screen-control grant`,
      );
    }
    const allowedAs: CallDecision =
      (decision.via && DECISION_MAP[decision.via]) || "allowed";
    state.recordDecision(allowedAs);
    const auditBase = {
      userId,
      botId: bot.id,
      runId,
      tool: spec.name,
      argsHash,
      decision: allowedAs === "allowed" ? "allow" : allowedAs,
      ...(policyDeviceId ? { deviceId: policyDeviceId } : {}),
      ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
      ...(crossUserDetail ? { detail: crossUserDetail } : {}),
    };

    const runSpecial = async (
      fn: () => Promise<FencedToolContent>,
    ): Promise<FencedToolContent> => {
      const startedAt = now();
      try {
        const res = await fn();
        const endedAt = now();
        recordTelemetry({
          tool: spec.name,
          source: "special",
          outcome: signal.aborted ? "cancelled" : "ok",
          startedAt,
          endedAt,
          ...(approvalWaitMs !== undefined
            ? { queueWaitMs: approvalWaitMs }
            : {}),
        });
        return res;
      } catch (e) {
        const endedAt = now();
        recordTelemetry({
          tool: spec.name,
          source: "special",
          outcome: signal.aborted ? "cancelled" : "error",
          errorCategory: errorName(e),
          startedAt,
          endedAt,
          ...(approvalWaitMs !== undefined
            ? { queueWaitMs: approvalWaitMs }
            : {}),
        });
        throw e;
      }
    };

    if (spec.name === SUBAGENT_TOOL && depth === 0) {
      return runSpecial(() => ctx.special.subagent(valid.args, auditBase));
    }
    if (spec.name === DELEGATE_TOOL && depth === 0) {
      return runSpecial(() => ctx.special.delegate(valid.args, auditBase));
    }
    if (spec.name === ORDER_TOOL) {
      return runSpecial(() => ctx.special.order(valid.args, auditBase));
    }

    if (!spec.targetable) {
      if (!hubTool)
        return deny("not_available", "this tool is not available yet");
      const keep = KEPT_TEXT_ARGS[spec.name];
      const holdValue = (val: string, alsoScrub: boolean) => {
        const h = ctx.held(
          val,
          ctx.foundIn({ kind: "tool", tool: spec.name }, { exposed: true }),
        );
        return alsoScrub ? logger.scrub(h) : h;
      };
      const scrubNested = (val: unknown): unknown => {
        if (typeof val === "string") return holdValue(val, true);
        if (Array.isArray(val)) return val.map(scrubNested);
        if (val && typeof val === "object") {
          return Object.fromEntries(
            Object.entries(val as Record<string, unknown>).map(([k, v]) => [
              k,
              scrubNested(v),
            ]),
          );
        }
        return val;
      };
      const isExtSend = spec.name === "external_app_send";
      const args = keep
        ? Object.fromEntries(
            Object.entries(valid.args).map(([key, value]) =>
              keep.includes(key) && typeof value === "string"
                ? [key, holdValue(value, isExtSend)]
                : isExtSend && key === "metadata" && value !== undefined
                  ? [key, scrubNested(value)]
                  : [key, value],
            ),
          )
        : valid.args;
      return runHubTool(
        hubTool,
        args,
        auditBase,
        callId,
        risk,
        emittedBy,
        decision.via === "approval",
        approvalWaitMs,
      );
    }

    const deviceStartedAt = now();
    let step: TraceStep | undefined;
    let auditId: number | undefined;
    let dispatched: Tainted<ToolResult>;
    let deviceOwner: UserId | undefined;
    let activeHelpBroker: { endCall(callId: ToolCallId): void } | undefined;
    let activeHelpCallId: ToolCallId | undefined;
    let confined = false;
    let sudoSentTo: DeviceId | undefined;

    // Semantic Computer Use resolution runs strictly AFTER authorize succeeds,
    // inside the audited try/catch below so errors never escape unaudited.
    // Note: the `decision.via === undefined` shortcut applies ONLY to `gui_keyboard`, NEVER `gui_batch`.
    let callCuUsage: ComputerUseUsage | undefined;
    const cuCtx =
      ctx.computerUse && hasComputerUseFields(spec.name, valid.args)
        ? {
            userId,
            bot,
            deviceId,
            defaultDeviceId: effectiveDefaultDeviceId,
            allowedDevices: liveAllowedDevices(),
            signal,
            state,
            router: ctx.router,
            resolver: ctx.computerUse,
            attachments: ctx.attachments,
            onUsage: (delta: ComputerUseUsage) => {
              callCuUsage = mergeComputerUseUsage(callCuUsage, delta);
            },
            hasActiveScreenSession: () => {
              if (decision.via === undefined && spec.name === "gui_keyboard") {
                return true;
              }
              if (!ctx.hasActiveScreenSession || !policyDeviceId) return false;
              return ctx.hasActiveScreenSession(
                userId,
                policyDeviceId,
                run.conversationId,
              );
            },
          }
        : undefined;
    let outboundArgs = valid.args;
    let postGroundOpts:
      | {
          locate?: string | readonly string[] | undefined;
          verify?: string | undefined;
        }
      | undefined;
    let endScreenCall: (() => void) | undefined;
    const ensureScreenCall = (targetDeviceId: DeviceId) => {
      if (
        endScreenCall ||
        !ctx.screenPreview ||
        (!spec.name.startsWith("gui_") && spec.name !== "desktop")
      ) {
        return;
      }
      endScreenCall = ctx.screenPreview.beginScreenCall(
        userId,
        targetDeviceId,
        run.conversationId,
      );
    };
    if (policyDeviceId) ensureScreenCall(policyDeviceId);

    const registerHelp = (
      info: { callId: ToolCallId; deviceId: DeviceId },
      opts?: { sandbox?: boolean; expectedBoxId?: DesktopBoxId },
    ) => {
      if (!askPerson) return;
      const useDesktop = isDesktopHandover || opts?.sandbox === true;
      const broker = useDesktop ? ctx.desktopHelp : ctx.browserHelp;
      if (!broker) return;
      if (useDesktop && ctx.desktopHelp) {
        ctx.desktopHelp.registerCall({
          callId: info.callId,
          userId,
          runId,
          conversationId: run.conversationId,
          botId: bot.id,
          deviceId: info.deviceId,
          unattended: provenance.unattended,
          ...(opts?.sandbox ? { sandbox: true } : {}),
          ...(opts?.expectedBoxId ? { expectedBoxId: opts.expectedBoxId } : {}),
        });
      } else {
        broker.registerCall({
          callId: info.callId,
          userId,
          runId,
          conversationId: run.conversationId,
          botId: bot.id,
          deviceId: info.deviceId,
          unattended: provenance.unattended,
        });
      }
      activeHelpBroker = broker;
      activeHelpCallId = info.callId;
    };

    const runSudoFor = (
      targetDeviceId: DeviceId,
      ownerId: UserId | null,
    ): SudoUse | null => {
      const runSudo = ctx.runSudo;
      if (!runSudo || ownerId !== userId) return null;
      if (spec.name === "shell") {
        const command = valid.args.command;
        return typeof command === "string" && mentionsSudo(command)
          ? runSudo.use(userId, runId, bot.id, targetDeviceId)
          : null;
      }
      if (spec.name === "terminal_open") {
        return runSudo.use(userId, runId, bot.id, targetDeviceId);
      }
      if (
        (spec.name === "terminal_send" || spec.name === "terminal_read") &&
        typeof valid.args.session === "string" &&
        ctx.terminalSessions?.find
      ) {
        const rec = ctx.terminalSessions.find(valid.args.session, {
          userId,
          botId: bot.id,
          runId,
          conversationId: run.conversationId,
        });
        if (
          rec &&
          rec.deviceId === targetDeviceId &&
          runSudo.ownsRun(userId, runId, bot.id, rec.runId)
        ) {
          return runSudo.use(userId, runId, bot.id, targetDeviceId);
        }
      }
      return null;
    };

    let cuPhase = false;
    try {
      try {
        if (cuCtx) {
          cuPhase = true;
          const preparedCu = await prepareComputerUseArgs(
            cuCtx,
            spec.name,
            valid.args,
          );
          if (!preparedCu.ok) {
            cuPhase = false;
            const cuMissAt = now();
            recordTelemetry({
              tool: spec.name,
              source: "device",
              outcome: "error",
              errorCategory: "target_not_found",
              startedAt: deviceStartedAt,
              endedAt: cuMissAt,
              ...(approvalWaitMs !== undefined
                ? { queueWaitMs: approvalWaitMs }
                : {}),
            });
            const { userId: _u, ...fields } = auditBase;
            return deny("target_not_found", preparedCu.message, {
              ...fields,
              ...(policyDeviceId ? { deviceId: policyDeviceId } : {}),
            });
          }
          outboundArgs = preparedCu.args;
          if (preparedCu.focusPoint) {
            await dispatchFocusClick(cuCtx, preparedCu.focusPoint);
          }
          if (preparedCu.postLocate || preparedCu.postVerify) {
            postGroundOpts = {
              locate: preparedCu.postLocate,
              verify: preparedCu.postVerify,
            };
          }
          cuPhase = false;
        }
        const effectiveTimeoutMs = resolveDeviceToolTimeoutMs(
          spec.name,
          outboundArgs,
          askTimeoutMs,
        );
        const inherited = useSandboxHost ? undefined : inheritedScope();
        const expectedSandboxBoxId =
          spec.name === "desktop" || spec.name === "browser"
            ? await sandboxDesktopBoxId(bot.id, userId)
            : undefined;
        dispatched = taint(
          await ctx.router.call({
            userId,
            ...(inherited ? { inherited } : {}),
            ...(resolvedSandboxHost
              ? {
                  deviceId: resolvedSandboxHost.deviceId,
                  sandboxHost: true,
                  sandboxHostOwnerId: resolvedSandboxHost.device.userId,
                }
              : {
                  ...(deviceId ? { deviceId } : {}),
                  ...(effectiveDefaultDeviceId
                    ? { defaultDeviceId: effectiveDefaultDeviceId }
                    : {}),
                }),
            allowedDevices: liveAllowedDevices(),
            tool: spec.name,
            args: outboundArgs,
            risk: spec.risk,
            ...(effectiveTimeoutMs !== undefined
              ? { timeoutMs: effectiveTimeoutMs }
              : {}),
            ...(ctx.onToolProgress
              ? {
                  onProgress: () => {
                    ctx.onToolProgress?.();
                  },
                }
              : {}),
            botId: bot.id,
            signal,
            callId,
            beforeDispatch: (info) => {
              if (!useSandboxHost) ensureScreenCall(info.deviceId);
              const liveBot = storage.bots.getVisible(userId, bot.id);
              if (!liveBot) throw ctx.notFound();
              deviceOwner = info.ownerId;
              const viaSharedBot =
                !useSandboxHost &&
                inherited?.deviceIds.includes(info.deviceId) === true &&
                info.ownerId === inherited.botOwnerId;
              const directShare =
                !useSandboxHost &&
                !viaSharedBot &&
                info.ownerId !== userId &&
                typeof storage.devices?.getShare === "function"
                  ? storage.devices.getShare(info.deviceId, userId)
                  : null;
              if (!useSandboxHost && !viaSharedBot && info.ownerId !== userId) {
                if (!directShare) {
                  throw new ToolRouteError("device_not_found");
                }
                if (
                  !isToolAllowedByDeviceShare(spec.name, directShare) ||
                  (directShare.level === "read_only" &&
                    isPrivilegedDiagnostics({
                      tool: spec.name,
                      args: outboundArgs,
                    }))
                ) {
                  throw new ToolRouteError(
                    "sandbox_confined",
                    undefined,
                    directShare.level === "read_only"
                      ? "this shared device is read-only"
                      : "this tool is not allowed on a folder-scoped shared device",
                  );
                }
              }
              // SB-03/OB-96: enforce the narrower of run snapshot and live bot sandbox mode.
              const resolveFor = (b: Bot) =>
                resolveSandboxMode({
                  bot: b,
                  userId,
                  deviceOwnerId: info.ownerId,
                  ceiling: ctx.sandboxCeiling?.(info.deviceId),
                  deviceShare: directShare,
                });
              const fromSnapshot = resolveFor(bot);
              const fromLive = resolveFor(liveBot);
              const sandbox = useSandboxHost
                ? narrowerResolution(
                    { mode: "sandboxed", demoted: false },
                    narrowerResolution(fromSnapshot, fromLive),
                  )
                : narrowerResolution(fromSnapshot, fromLive);
              const dispatchBot = sandbox === fromSnapshot ? bot : liveBot;
              confined = sandbox.mode !== "host";
              const deviceName = useSandboxHost
                ? "Sandbox"
                : (ctx.directory.handles.find(
                    (h) => h.device.id === info.deviceId,
                  )?.device.name ?? info.deviceId);
              const onHost = sandbox.mode === "host";
              // S3 dual identity: who asked, whose bot, whose device.
              const identities =
                !useSandboxHost &&
                (bot.userId !== userId || info.ownerId !== userId)
                  ? {
                      actorUserId: userId,
                      botOwnerUserId: bot.userId,
                      deviceOwnerUserId: info.ownerId,
                      ...(viaSharedBot
                        ? { via: "shared_bot" }
                        : directShare
                          ? {
                              via: "shared_device",
                              shareId: directShare.id,
                              shareLevel: directShare.level,
                              shareScope: directShare.scope,
                            }
                          : {}),
                    }
                  : {};
              const dispatchedAt = now();
              auditId = storage.audit.open({
                ...auditBase,
                ts: dispatchedAt,
                kind: onHost ? "tool.dispatched" : "tool.call",
                callId: info.callId,
                ...(useSandboxHost ? {} : { deviceId: info.deviceId }),
                summary: useSandboxHost
                  ? `Ran ${spec.name} in isolated sandbox`
                  : `Ran ${spec.name} on ${deviceName} ${
                      onHost ? "as the host user" : "in a sandbox"
                    }`,
                detail: {
                  sandboxMode: sandbox.mode,
                  ...(useSandboxHost ? { sandboxHost: true } : {}),
                  ...(sandbox.demoted ? { sandboxReason: sandbox.reason } : {}),
                  ...identities,
                },
              });
              // The device owner's own audit log records every call that leaves for their
              // device through a shared bot OR a directly shared device, so it never happens out of sight.
              const auditForDeviceOwner = (): void => {
                if (!viaSharedBot && !directShare) return;
                const { userId: _actor, ...shared } = auditBase;
                const ownerAuditId = storage.audit.open({
                  ...shared,
                  userId: info.ownerId,
                  ts: dispatchedAt,
                  kind: viaSharedBot ? "shared_bot.tool_call" : "tool.call",
                  callId: info.callId,
                  deviceId: info.deviceId,
                  summary: viaSharedBot
                    ? `${spec.name} ran on ${deviceName} in a sandbox through your shared bot "${bot.name}" for another Hub user`
                    : `${spec.name} ran on shared device ${deviceName} via bot "${bot.name}"`,
                  detail: { sandboxMode: sandbox.mode, ...identities },
                });
                storage.audit.close(info.ownerId, ownerAuditId, {
                  status: "dispatched",
                  closedAt: dispatchedAt,
                });
              };
              step = ctx.putStep({
                id: newId("traceStep"),
                index: state.nextStepIndex(),
                kind: "tool_call" as const,
                callId: info.callId,
                tool: spec.name,
                args: previewArgs,
                ...(useSandboxHost ? {} : { deviceId: info.deviceId }),
                risk: askPerson ? "read" : risk,
                startedAt: now(),
              });
              const sudoUse = useSandboxHost
                ? null
                : runSudoFor(info.deviceId, info.ownerId);
              if (sudoUse !== null && "dropped" in sudoUse) {
                if (spec.name === "shell") {
                  throw new ToolRouteError(
                    "sudo_password_dropped",
                    undefined,
                    SUDO_DROPPED_MESSAGES[sudoUse.dropped],
                  );
                }
              } else if (sudoUse !== null && onHost) {
                sudoSentTo = info.deviceId;
                registerHelp(info);
                return {
                  tool: spec.name,
                  args: outboundArgs,
                  sudo: { secret: sudoUse.secret },
                };
              }
              if (onHost) {
                auditForDeviceOwner();
                registerHelp(info);
                return undefined;
              }
              if (directShare?.scope === "folders") {
                const shareRoots = effectiveDeviceShareRoots(
                  directShare,
                  dispatchBot,
                  dispatchBot === bot ? liveBot : bot,
                  info.deviceId,
                );
                if (shareRoots.length === 0) {
                  throw new ToolRouteError(
                    "path_outside_sandbox",
                    undefined,
                    "path: no shared folders are accessible on this device",
                  );
                }
                const effectiveArgs =
                  outboundArgs.path === undefined &&
                  shareRoots.length === 1 &&
                  (spec.name === "files_list" ||
                    spec.name === "files_glob" ||
                    spec.name === "files_grep")
                    ? { ...outboundArgs, path: shareRoots[0]?.path }
                    : outboundArgs;
                const fileRefusal = checkConfinedFileCall({
                  tool: spec.name,
                  args: effectiveArgs,
                  mode: "scoped",
                  roots: shareRoots,
                  strictRoots: true,
                });
                if (fileRefusal) {
                  throw new ToolRouteError(
                    fileRefusal.code,
                    undefined,
                    fileRefusal.message,
                  );
                }
                auditForDeviceOwner();
                return {
                  tool: spec.name,
                  args: effectiveArgs,
                  sandbox: {
                    bot: dispatchBot.id,
                    user: userId,
                    roots: shareRoots,
                    strictRoots: true,
                  },
                };
              }
              if (!canRunConfined(spec.name)) {
                throw new ToolRouteError(
                  "sandbox_confined",
                  undefined,
                  `${spec.name} cannot run in this bot's sandbox; give the bot full access (its Access setting) to use it`,
                );
              }
              if (sandbox.mode === "host") return;
              const rewrite = sandboxDispatch({
                tool: spec.name,
                args: outboundArgs,
                bot: dispatchBot,
                liveBot: dispatchBot === bot ? liveBot : bot,
                mode: sandbox.mode,
                deviceId: info.deviceId,
                userId,
                isolated: useSandboxHost || sandbox.mode === "sandboxed",
                publicOrigin: ctx.publicOrigin?.(),
              });
              const fileRefusal = checkConfinedFileCall({
                tool: spec.name,
                args: outboundArgs,
                mode: sandbox.mode,
                roots: rewrite.sandbox?.roots ?? [],
              });
              if (fileRefusal) {
                throw new ToolRouteError(
                  fileRefusal.code,
                  undefined,
                  fileRefusal.message,
                );
              }
              if (
                expectedSandboxBoxId !== undefined &&
                (spec.name === "desktop" || spec.name === "browser")
              ) {
                ctx.registerSandboxDesktop?.({
                  boxId: expectedSandboxBoxId,
                  userId,
                  botId: bot.id,
                  deviceId: info.deviceId,
                });
              }
              registerHelp(info, {
                sandbox: true,
                ...(expectedSandboxBoxId
                  ? { expectedBoxId: expectedSandboxBoxId }
                  : {}),
              });
              auditForDeviceOwner();
              return rewrite;
            },
          }),
          sourceOf(spec.name),
        );
      } finally {
        endScreenCall?.();
        if (activeHelpCallId !== undefined) {
          activeHelpBroker?.endCall(activeHelpCallId);
        }
      }
    } catch (e) {
      if (cuPhase) {
        const safeReason = clip(
          ctx.scrub(cleanUntrusted(formatGroundingError(e))),
          ROUTE_MESSAGE_MAX,
        );
        const cuMessage = safeReason
          ? `computer use grounding failed: ${safeReason}`
          : "computer use grounding failed";
        logger.warn("computer use grounding failed", {
          runId,
          tool: spec.name,
          error: errorName(e),
          reason: safeReason,
        });
        const { userId: _u, ...fields } = auditBase;
        const cuEndedAt = now();
        recordTelemetry({
          tool: spec.name,
          source: "device",
          outcome: "error",
          errorCategory: "target_not_found",
          startedAt: deviceStartedAt,
          endedAt: cuEndedAt,
          ...(approvalWaitMs !== undefined
            ? { queueWaitMs: approvalWaitMs }
            : {}),
        });
        if (auditId !== undefined) {
          storage.audit.close(userId, auditId, {
            status: "target_not_found",
            closedAt: cuEndedAt,
          });
        } else {
          return deny("target_not_found", cuMessage, {
            ...fields,
            ...(policyDeviceId ? { deviceId: policyDeviceId } : {}),
          });
        }
        if (step?.kind === "tool_call")
          ctx.putStep({ ...step, endedAt: cuEndedAt });
        ctx.note("warn", `${spec.name} was not run: ${cuMessage}`);
        return refusal("target_not_found", cuMessage);
      }
      const noEngine =
        confined &&
        spec.name === "shell" &&
        e instanceof ToolRouteError &&
        e.code === "unknown_tool";
      const route =
        e instanceof ToolRouteError
          ? {
              code: safeErrorCode(e.code),
              message: clip(
                ctx.runSudo
                  ? ctx.runSudo.redactRun(
                      userId,
                      runId,
                      bot.id,
                      ctx.scrub(cleanUntrusted(e.message)),
                    )
                  : ctx.scrub(cleanUntrusted(e.message)),
                ROUTE_MESSAGE_MAX,
              ),
            }
          : undefined;
      const status = noEngine
        ? SANDBOX_UNAVAILABLE_ERROR.code
        : route
          ? route.code
          : "error";
      const { userId: _u, ...fields } = auditBase;
      const errEndedAt = now();
      recordTelemetry({
        tool: spec.name,
        source: "device",
        outcome:
          status === "timeout"
            ? "timeout"
            : signal.aborted
              ? "cancelled"
              : "error",
        errorCategory: status,
        startedAt: deviceStartedAt,
        endedAt: errEndedAt,
        ...(approvalWaitMs !== undefined
          ? { queueWaitMs: approvalWaitMs }
          : {}),
      });
      if (auditId !== undefined) {
        storage.audit.close(userId, auditId, { status, closedAt: errEndedAt });
      } else if (!route) {
        deny(status, "the call failed before it was sent", fields);
      }
      if (step?.kind === "tool_call")
        ctx.putStep({ ...step, endedAt: errEndedAt });
      if (noEngine) {
        const { code, message } = sandboxUnavailableError(route?.code);
        ctx.note("warn", `${spec.name} was not run: ${message}`);
        return refusal(code, message);
      }
      if (route) {
        if (auditId === undefined)
          return deny(route.code, route.message, fields);
        ctx.note("warn", `${spec.name} was not run: ${route.message}`);
        return refusal(route.code, route.message);
      }
      throw e;
    }

    const result = declassify(dispatched, (r) => ({
      callId: r.callId,
      deviceId: r.deviceId,
      status: r.status,
      errorCode: r.error?.code,
      truncated: r.truncated,
      exitCode: r.exitCode,
      attachments: r.attachments,
      sudo: r.sudo,
      noEngine: confined && isNoSandboxEngine(r.error?.code),
    }));
    const deviceEndedAt = now();
    recordTelemetry({
      tool: spec.name,
      source: "device",
      outcome: result.status,
      errorCategory:
        result.status === "ok"
          ? null
          : result.noEngine
            ? SANDBOX_UNAVAILABLE_ERROR.code
            : (result.errorCode ?? result.status),
      startedAt: deviceStartedAt,
      endedAt: deviceEndedAt,
      ...(approvalWaitMs !== undefined ? { queueWaitMs: approvalWaitMs } : {}),
    });
    if (result.noEngine) {
      const noEngineErr = sandboxUnavailableError(result.errorCode);
      ctx.note("warn", `${spec.name} did not run: ${noEngineErr.message}`);
    }
    if (auditId !== undefined) {
      storage.audit.close(userId, auditId, {
        status: result.status,
        closedAt: deviceEndedAt,
      });
    }
    if (sudoSentTo !== undefined && ctx.runSudo) {
      const dropped = ctx.runSudo.report(
        userId,
        runId,
        bot.id,
        sudoSentTo,
        result.sudo ?? { entered: 1 },
      );
      if (dropped) ctx.note("warn", SUDO_DROPPED_MESSAGES[dropped]);
    }
    const targetDevice =
      ctx.directory.handles.find((h) => h.device.id === result.deviceId)
        ?.device ?? null;
    const currentBot = liveBot();
    const ownDevice = targetDevice !== null && targetDevice.userId === userId;
    const benignLocalListing =
      ownDevice &&
      result.status === "ok" &&
      isBenignLocalDirectoryListing(
        spec.name,
        valid.args,
        currentBot,
        targetDevice,
      );
    const localWorkspaceReadOrTest =
      ownDevice &&
      (isLocalWorkspaceFileOp(
        spec.name,
        valid.args,
        currentBot,
        targetDevice,
      ) ||
        (spec.name === "shell" &&
          typeof valid.args.command === "string" &&
          isSafeLocalTestCommand(
            valid.args.command,
            valid.args.cwd,
            currentBot,
            targetDevice,
            targetDevice?.info?.os,
          )));
    const wroteFile = spec.name === "files_write" || spec.name === "files_edit";
    if (!benignLocalListing) {
      state.markTainted([sourceOf(spec.name)], {
        localWorkspace: localWorkspaceReadOrTest,
      });
    }
    if (step?.kind === "tool_call") ctx.putStep({ ...step, endedAt: now() });

    const [place] =
      spec.name === "shell" || useSandboxHost
        ? []
        : callSources(spec.name, valid.args, result.deviceId);
    const sourceDetail =
      spec.name === "shell" ? safeCommandHint(valid.args.command) : undefined;
    const quarantineOwnerId = useSandboxHost ? userId : deviceOwner;
    const found = ctx.foundIn(
      place ?? {
        kind: "tool",
        tool: spec.name,
        ...(useSandboxHost ? {} : { deviceId: result.deviceId }),
      },
      {
        ...(quarantineOwnerId ? { ownerId: quarantineOwnerId } : {}),
        ...(sourceDetail ? { sourceDetail } : {}),
      },
    );
    const masked = (text: string): string => {
      let out = text;
      if (spec.name.startsWith("terminal_") && ctx.terminalSessions) {
        out = ctx.terminalSessions.redact(
          result.deviceId,
          valid.args.session,
          out,
        );
      }
      return ctx.runSudo
        ? ctx.runSudo.redactRun(userId, runId, bot.id, out)
        : out;
    };
    const { cleaned, error } = declassify(dispatched, (r) => {
      const text = masked(ctx.untrustedText(masked(r.output), found));
      const raw = result.noEngine
        ? sandboxUnavailableError(r.error?.code)
        : r.error;
      return {
        cleaned: text,
        error: raw
          ? ctx.untrustedError({ ...raw, message: masked(raw.message) }, found)
          : undefined,
      };
    });
    // Defense in depth: if credential quarantine held or redacted a secret in tool output,
    // immediately escalate taint provenance to external/untrusted.
    if (cleaned.includes("[secret held:") || cleaned.includes("[redacted]")) {
      state.markTainted([sourceOf(spec.name)]);
    }
    recordRunTaintProvenance(runId, {
      origin: state.taintOrigin,
      sources: state.taintSources,
      tainted: state.tainted,
      externalTaint: state.externalTaint,
      wroteInRun: wroteFile,
      active: true,
    });
    const rawGroundingNote =
      cuCtx && postGroundOpts && result.status === "ok"
        ? await runPostCaptureGrounding(
            cuCtx,
            { output: cleaned, attachments: result.attachments },
            {
              tool: spec.name,
              ...(typeof valid.args.display === "string"
                ? { display: valid.args.display }
                : {}),
              ...postGroundOpts,
            },
          ).catch((e) => {
            const safeReason = clip(
              ctx.scrub(cleanUntrusted(formatGroundingError(e))),
              200,
            );
            logger.warn("post-capture grounding failed", {
              runId,
              tool: spec.name,
              error: errorName(e),
              reason: safeReason,
            });
            return `[grounding error]: ${safeReason || "computer use grounding failed"}`;
          })
        : "";
    const groundingNote = rawGroundingNote
      ? masked(ctx.untrustedText(masked(rawGroundingNote), found))
      : "";
    const readabilityWarning =
      wroteFile && result.status === "ok"
        ? formatWriteReadabilityWarning(spec.name, valid.args)
        : "";
    const cuUsageLine =
      callCuUsage && callCuUsage.calls > 0
        ? formatComputerUseUsageLine(
            callCuUsage,
            state.computerUseUsage ?? callCuUsage,
          )
        : "";
    const bodyWithGrounding = groundingNote
      ? `${cleaned}\n${groundingNote}`
      : cleaned;
    const footerLines = [readabilityWarning, cuUsageLine]
      .filter(Boolean)
      .join("\n");
    const output = footerLines
      ? `${clip(bodyWithGrounding, Math.max(0, LIMITS.toolOutput - footerLines.length - 1))}\n${footerLines}`
      : clip(bodyWithGrounding, LIMITS.toolOutput);
    if (spec.name.startsWith("terminal_") && !confined) {
      ctx.terminalSessions?.observe({
        userId,
        botId: bot.id,
        runId,
        conversationId: run.conversationId,
        deviceId: result.deviceId,
        tool: spec.name,
        args: valid.args,
        status: result.status,
        output: cleaned,
        errorCode: error?.code,
      });
    }
    if (result.attachments) {
      state.attachments.push(...result.attachments);
      state.recordCallAttachments(call.callId ?? callId, result.attachments);
    }
    if (spec.name === "desktop" && result.status === "ok") {
      if (confined) {
        // Same-origin safety (C2): only attach interactive sandbox desktop cards for the bot's own owner.
        if (bot.userId === userId) {
          const expectedBoxId = await sandboxDesktopBoxId(bot.id, userId);
          const boxIds = extractRunningDesktopBoxIds(
            valid.args.action,
            cleaned,
            valid.args.boxId,
          );
          for (const boxId of boxIds) {
            if (!isSandboxDesktopBoxId(boxId) || boxId !== expectedBoxId) {
              continue;
            }
            ctx.registerSandboxDesktop?.({
              boxId,
              userId,
              botId: bot.id,
              deviceId: result.deviceId,
            });
            state.addDesktop({
              boxId,
              sandbox: true,
              deviceName: "Sandbox",
            });
          }
        }
      } else {
        const ownedDevice = storage.devices?.get(userId, result.deviceId);
        if (ownedDevice && ownedDevice.revokedAt === undefined) {
          const boxIds = extractRunningDesktopBoxIds(
            valid.args.action,
            cleaned,
            valid.args.boxId,
          );
          const parsedName = UntrustedLabel.min(1).safeParse(ownedDevice.name);
          const deviceName = parsedName.success ? parsedName.data : undefined;
          for (const boxId of boxIds) {
            state.addDesktop({
              deviceId: result.deviceId,
              boxId,
              ...(deviceName !== undefined ? { deviceName } : {}),
            });
          }
        }
      }
    }
    const stepUsage =
      callCuUsage && callCuUsage.calls > 0
        ? { inputTokens: 0, outputTokens: 0, computerUse: callCuUsage }
        : undefined;
    const bodyClipped = footerLines
      ? output.length < bodyWithGrounding.length + 1 + footerLines.length
      : output.length < bodyWithGrounding.length;
    ctx.putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_result",
      callId: result.callId,
      ...(useSandboxHost ? {} : { deviceId: result.deviceId }),
      status: result.status,
      output,
      truncated: result.truncated || bodyClipped,
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(error ? { error } : {}),
      ...(result.attachments ? { attachments: result.attachments } : {}),
      ...(stepUsage ? { usage: stepUsage } : {}),
      trust: "untrusted",
      source: sourceOf(spec.name),
      startedAt: now(),
      endedAt: now(),
    });
    const forModel = cuUsageLine
      ? `${clipForModel(
          bodyWithGrounding,
          ctx.toolOutputChars !== undefined
            ? Math.max(64, ctx.toolOutputChars - cuUsageLine.length - 1)
            : undefined,
        )}\n${cuUsageLine}`
      : clipForModel(output, ctx.toolOutputChars);
    return fenceForModel({
      source: sourceOf(spec.name),
      status: result.status,
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(error ? { error } : {}),
      truncated:
        result.truncated || bodyClipped || forModel.length < output.length,
      output: forModel,
      fenceKey: `${ctx.run.id}:${call.callId}`,
    });
  }

  return { dispatchCall, runHubTool, refusedRow };
}
