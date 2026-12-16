/**
 * RF-10: the one round trip a tool call takes (INV-11), out of `loop.ts`:
 *
 *   validate and resolve the device → taint and provenance → policy and approval (Boss,
 *   Auto's judge, `alwaysAsk`, a card run's own rule, RA-25's screen grant, step-up, all behind
 *   `authorize`) → dispatch (`router.call`, a Hub tool's `run`, which MCP and the vault
 *   and AgentMail tools are) → taint the raw result, then clean, quarantine, scrub and
 *   clip it → audit and trace → fence it for the model.
 *
 * Every raw result is `Tainted` (`./tainted.ts`) from the moment the dispatcher hands it
 * back until the sanitizer here declassifies it, and what the model gets is
 * `FencedToolContent`, which only the fence, a refusal or the Hub's own text can make.
 * `tests/security/dispatch-boundary.test.ts` keeps every dispatch and every raw tool
 * message inside `packages/hub/src/agent/dispatch/`.
 */
import {
  type Bot,
  BROWSER_HELP_CALL_TIMEOUT_MS,
  DESKTOP_HELP_CALL_TIMEOUT_MS,
  DEVICE_ARG,
  type DeviceId,
  type ErrorInfo,
  hashArgs,
  LIMITS,
  MAX_ATTACHMENTS,
  mentionsSudo,
  newId,
  type Risk,
  type Run,
  type SafetyPreset,
  splitDeviceArg,
  type ToolCallId,
  type ToolSpec,
  type TraceStep,
  type UserId,
  validateArgs,
} from "@bokybot/protocol";
import { isExternalPrivateReadDenied } from "../../approvals/external-scopes.ts";
import { effectiveCommandRisk } from "../../approvals/shell-risk.ts";
import type { Logger } from "../../log.ts";
import type { DeviceDirectory } from "../../nodes/index.ts";
import { type ToolResult, ToolRouteError } from "../../nodes/router.ts";
import type { LlmToolCall } from "../../providers/index.ts";
import { callSources, type HoldContext } from "../../quarantine/index.ts";
import {
  MAX_SUDO_AUTO_ENTRIES_PER_RUN,
  type SudoDropReason,
  type SudoUse,
} from "../../secrets/sudo-store.ts";
import type { NewAuditEntry } from "../../storage/audit.ts";
import type { Storage } from "../../storage/index.ts";
import type { HubTool, HubToolResult } from "../../tools/types.ts";
import { clipForModel } from "../context.ts";
import { DELEGATE_TOOL } from "../delegate.ts";
import type { AgentLoopOptions, Authorization } from "../loop.ts";
import { ORDER_TOOL } from "../order.ts";
import {
  canRunConfined,
  isNoSandboxEngine,
  narrowerResolution,
  resolveSandboxMode,
  SANDBOX_UNAVAILABLE_ERROR,
  sandboxDispatch,
} from "../sandbox.ts";
import { SUBAGENT_TOOL } from "../subagent.ts";
import { cleanUntrusted, safeErrorCode } from "../untrusted.ts";
import {
  declassify,
  type FencedToolContent,
  fenceForModel,
  refusal,
  type Tainted,
  taint,
} from "./tainted.ts";
import type { CallDecision, TurnState } from "./turn-state.ts";
import { clip, errorName, sourceOf } from "./util.ts";

/** A trace step as the loop writes it: storage adds the run, conversation and user. */
export type StepInput = DistributiveOmit<
  TraceStep,
  "runId" | "conversationId" | "userId"
>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

export type AuditBase = Omit<NewAuditEntry, "ts" | "kind">;

/**
 * OB-59/H-64: the Hub-tool arguments that hold text the Hub keeps beyond the run, by tool.
 * A credential in one is held in the vault before the tool runs, so a model that copies a
 * key out of a page or a command cannot write it into the wiki. `memory_update` stays for
 * the deprecated profile path; `wiki_write` and `wiki_ingest` are where a bot writes now.
 */
const KEPT_TEXT_ARGS: Record<string, readonly string[]> = {
  memory_update: ["text"],
  wiki_write: ["title", "summary", "content", "section"],
  wiki_ingest: ["title", "content", "url"],
  task_spawn: ["title", "prompt"],
  task_checkin: ["note"],
  task_handoff: ["note"],
  remind_user: ["title", "prompt"],
  // External Bot Bridge (B8): a message a bot sends an app leaves the Hub.
  external_app_send: ["text"],
};

/** A route refusal's wording is the Hub's own, but it is bounded and cleaned all the same. */
const ROUTE_MESSAGE_MAX = 500;

/** OB-95: what the bot (and the run's notes) are told once the run's sudo password is gone. */
const SUDO_DROPPED_MESSAGES: Record<SudoDropReason, string> = {
  rejected:
    "sudo didn't accept this run's password on the device, so BokyBot forgot it; ask the user for it again with secret_request (use: { kind: \"sudo\", device }) before running sudo there",
  anomaly:
    'BokyBot saw something unexpected around a sudo prompt on the device and forgot this run\'s sudo password; ask the user for it again with secret_request (use: { kind: "sudo", device }) if sudo is still needed',
  cap: `this run's sudo password was typed ${MAX_SUDO_AUTO_ENTRIES_PER_RUN} times on the device, the most one run may, so BokyBot forgot it; ask the user for it again with secret_request (use: { kind: "sudo", device }) to go on`,
};

/** What one run hands its pipeline: who, what it may reach, and how to record. */
export interface ToolPipelineContext {
  userId: UserId;
  bot: Bot;
  run: Run;
  state: TurnState;
  signal: AbortSignal;
  storage: Pick<Storage, "audit" | "bots">;
  logger: Logger;
  now: () => number;
  authorize: AgentLoopOptions["authorize"];
  router: AgentLoopOptions["router"];
  browserHelp: AgentLoopOptions["browserHelp"] | undefined;
  desktopHelp: AgentLoopOptions["desktopHelp"] | undefined;
  /** OB-92: told of each `terminal_*` result, so the Hub knows whose session is where. */
  terminalSessions?: AgentLoopOptions["terminalSessions"] | undefined;
  /** OB-95: run-scoped in-memory sudo password access and redaction. */
  runSudo?: AgentLoopOptions["runSudo"] | undefined;
  sandboxCeiling: AgentLoopOptions["sandboxCeiling"] | undefined;
  /** The model actually in use: a fallback (F2) may have changed it mid-run. */
  modelInUse: () => string;
  /** DA-08: the preset inherited from the run that delegated down to this one. */
  ceiling: SafetyPreset | undefined;
  /** INV-16: a handoff's or delegation's devices, never the bot's wider own. */
  allowedDevices: Bot["allowedDevices"];
  directory: DeviceDirectory;
  /** The run's offered tools, for naming a refused one in its audit row. */
  enabled: readonly ToolSpec[];
  runTools: ReadonlyMap<string, HubTool>;
  deviceToolNames: readonly string[];
  presetTools: (b: Bot) => readonly string[];
  toolOutputChars: number;
  putStep: (step: StepInput) => TraceStep;
  note: (level: "info" | "warn" | "error", text: string) => void;
  foundIn: (
    source: HoldContext["source"],
    more?: { ownerId?: UserId; exposed?: boolean },
  ) => HoldContext;
  /** SEC-21 then H-64 then SEC-23: cleaned, quarantined, scrubbed. */
  untrustedText: (text: string, found: HoldContext) => string;
  untrustedError: (e: ErrorInfo, found: HoldContext) => ErrorInfo;
  /** H-64 then SEC-23, for model text the Hub keeps. */
  held: (text: string, found: HoldContext) => string;
  scrub: (text: string) => string;
  notFound: () => Error;
  /** The calls that start a child conversation or run: the loop owns those. */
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
  /** Validates, authorizes, dispatches and records one call; returns what the model sees. */
  dispatchCall(
    call: LlmToolCall,
    allowed: readonly ToolSpec[],
    depth: number,
    /**
     * OB-92: the model that emitted the call (`withFallback`'s `modelOf`). Absent: the
     * model in use when the call is dispatched (a harness's or a card's fixed one).
     */
    emittedBy?: string,
  ): Promise<FencedToolContent>;
  /** A Hub tool, recorded like a node call (H-22). */
  runHubTool(
    tool: HubTool,
    args: Record<string, unknown>,
    auditBase: AuditBase,
    callId?: ToolCallId,
    risk?: Risk,
    emittedBy?: string,
  ): Promise<FencedToolContent>;
  /**
   * A closed audit row for a call refused before it reached the policy (INV-20, H-40
   * review L2). Names the tool only when the bot has it: never the model's raw text.
   */
  refusedRow(code: string, tool?: string): void;
}

export function createToolExecutionPipeline(
  ctx: ToolPipelineContext,
): ToolExecutionPipeline {
  const { userId, bot, run, state, signal, storage, logger, now } = ctx;
  const runId = run.id;
  const { provenance } = state;

  function refusedRow(code: string, tool?: string): void {
    const at = now();
    const known =
      tool !== undefined && ctx.enabled.some((s) => s.name === tool)
        ? tool
        : undefined;
    state.recordDecision("refused");
    try {
      const id = storage.audit.open({
        userId,
        botId: bot.id,
        runId,
        ...(known ? { tool: known } : {}),
        ts: at,
        kind: "tool.refused",
      });
      storage.audit.close(userId, id, { status: code, closedAt: at });
    } catch (e) {
      logger.error("audit write failed", { runId, error: errorName(e) });
    }
  }

  function hubCallStep(
    tool: HubTool,
    args: Record<string, unknown>,
    risk: Risk = tool.def.spec.risk,
  ) {
    return {
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_call" as const,
      callId: newId("toolCall"),
      tool: tool.def.spec.name,
      args,
      risk,
      startedAt: now(),
    };
  }

  /**
   * Runs a Hub-side tool (H-22) with the same record a node call gets: an audit row opened
   * before it runs and closed after, a trace step pair, and taint from its source — except
   * for a tool that says it adds nothing from outside the run (`taints: false`, DA-06's
   * `think` and `todo`), whose output is the run's own text.
   */
  async function runHubTool(
    tool: HubTool,
    args: Record<string, unknown>,
    auditBase: AuditBase,
    callId: ToolCallId = newId("toolCall"),
    risk: Risk = tool.def.spec.risk,
    emittedBy?: string,
  ): Promise<FencedToolContent> {
    // OB-92 (Sol's final review of #556): the trust a Hub tool reads is the emitting
    // model's, fixed now. The run's shared fallback may report another model later (a
    // parallel subagent's switch), while a secure card waits for its answer.
    const model = emittedBy ?? ctx.modelInUse();
    const auditId = storage.audit.open({
      ...auditBase,
      ts: now(),
      kind: "tool.call",
      callId,
    });
    const step = ctx.putStep({ ...hubCallStep(tool, args, risk), callId });
    let dispatched: Tainted<HubToolResult>;
    try {
      dispatched = taint(
        await tool.run(args, {
          userId,
          bot,
          // INV-16: a handoff's or delegation's devices, never the bot's wider own (Sol, #422).
          allowedDevices: ctx.allowedDevices,
          runId,
          callId,
          conversationId: run.conversationId,
          ...(run.originDeviceId ? { originDeviceId: run.originDeviceId } : {}),
          progress: (text) => {
            if (!signal.aborted)
              ctx.note(
                "info",
                ctx.untrustedText(
                  text,
                  ctx.foundIn({ kind: "tool", tool: tool.def.spec.name }),
                ),
              );
          },
          ...(provenance.unattended ? { unattended: true } : {}),
          ...(provenance.emailRun ? { emailRun: true } : {}),
          ...(provenance.externalApp ? { externalApp: true } : {}),
          // OB-92: what a device call of this run would be held to (DA-08, SB-11).
          ...(ctx.ceiling ? { ceiling: ctx.ceiling } : {}),
          model,
          signal,
          tainted: state.tainted,
          outsideTaint: state.outsideTaint,
          taintSources: state.taintSources,
        }),
        tool.source,
      );
    } catch (e) {
      logger.warn("a hub tool failed", {
        runId,
        tool: tool.def.spec.name,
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
    // The raw result's shape, never its text: what the audit, the taint and the answer's
    // images need before the text is sanitized (in the order the loop always used).
    const out = declassify(dispatched, (raw) => ({
      status: raw.status,
      truncated: raw.truncated,
      attachments: raw.attachments,
      taintSources: raw.taintSources,
    }));
    if (!signal.aborted && out.status === "ok" && out.attachments) {
      state.attachments.push(...out.attachments.slice(0, MAX_ATTACHMENTS));
    }
    const status = signal.aborted ? "cancelled" : out.status;
    storage.audit.close(userId, auditId, { status, closedAt: now() });
    // A `taints: false` tool still passes on the taint of a run whose state it hands back
    // (DA-06 review 1: a tainted run's `todo` list), and then its output is fenced too.
    const carried = out.taintSources ?? [];
    const taints = tool.taints !== false || carried.length > 0;
    // OB-68: a `config.read` tool's own source is the owner's configuration; anything it
    // carries on the result (another person's name) is outside, as is every other tool.
    if (tool.taints !== false)
      state.markTainted([tool.source], {
        fromConfig: tool.config?.read === true,
      });
    state.markTainted(carried);
    ctx.putStep({ ...step, endedAt: now() });
    const found = ctx.foundIn(
      tool.def.spec.name === "web_fetch" && typeof args.url === "string"
        ? { kind: "url", url: args.url }
        : { kind: "tool", tool: tool.def.spec.name },
    );
    // The one place a Hub tool's text is read: cleaned, quarantined and scrubbed.
    const { cleaned, error } = declassify(dispatched, (raw) => {
      const text = ctx.untrustedText(raw.output, found);
      return {
        cleaned: text,
        error: raw.error ? ctx.untrustedError(raw.error, found) : undefined,
      };
    });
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
    // The trace keeps the output whole; the model gets what fits (H-23).
    const forModel = clipForModel(output, ctx.toolOutputChars);
    return fenceForModel({
      source: tool.source,
      status,
      ...(error ? { error } : {}),
      truncated: truncated || forModel.length < output.length,
      output: forModel,
      trust: taints ? "untrusted" : "trusted",
    });
  }

  async function dispatchCall(
    call: LlmToolCall,
    allowed: readonly ToolSpec[],
    depth: number,
    emittedBy?: string,
  ): Promise<FencedToolContent> {
    const spec = allowed.find((s) => s.name === call.name);
    // The trace records what was authorized and sent, not the model's raw text (L4).
    const callStep = (
      args: Record<string, unknown>,
      deviceId?: DeviceId,
      risk: Risk = spec?.risk ?? "read",
    ) => ({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_call" as const,
      callId: newId("toolCall"),
      tool: spec?.name ?? "unknown",
      args,
      ...(deviceId ? { deviceId } : {}),
      risk,
      startedAt: now(),
    });
    /**
     * Refuses the call, with a closed audit row (INV-20, review L-2): a call refused before
     * the policy ran is still a call the model tried. The row names the tool only when it
     * is one the Hub knows, and never carries the model's raw text.
     */
    const deny = (
      code: string,
      why: string,
      row: Partial<Omit<NewAuditEntry, "userId" | "ts" | "kind">> & {
        kind?: string;
      } = {},
    ): FencedToolContent => {
      const at = now();
      const { kind = "tool.refused", ...fields } = row;
      state.recordDecision(kind === "tool.denied" ? "denied" : "refused");
      try {
        const id = storage.audit.open({
          userId,
          botId: bot.id,
          runId,
          ...(spec ? { tool: spec.name } : {}),
          ...fields,
          ts: at,
          kind,
        });
        storage.audit.close(userId, id, { status: code, closedAt: at });
      } catch (e) {
        logger.error("audit write failed", { runId, error: errorName(e) });
      }
      ctx.note("warn", `${spec?.name ?? "a tool"} was not run: ${why}`);
      return refusal(code, why);
    };

    if (!storage.bots.getVisible(userId, bot.id)) {
      return deny("not_found", "bot is not visible");
    }
    if (!spec)
      return deny("unknown_tool", "that tool is not enabled for this bot");
    // RA-24 review: the union is a fact about the run's start, but the preset it came
    // from is the owner's to change mid-run. A device tool the bot does not store is
    // offered only while it is still full access (and the run is not a routine's child),
    // re-read here per call the way the approvals service re-reads the preset.
    if (
      ctx.deviceToolNames.includes(spec.name) &&
      !bot.tools.includes(spec.name)
    ) {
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
    // A `device` that isn't a string must not quietly become "no device", which would
    // fall back to the default device (L3).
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
    // BE-02: a Hub tool whose risk depends on its own validated arguments (mailing one
    // of the owner's verified addresses is a read; a stranger is a write). OB-90: the node
    // registers `shell` as `exec`, so the Hub also classifies shell/terminal/app commands
    // conservatively from the validated arguments before authorization and tracing.
    let declaredRisk: Risk = spec.risk;
    if (!spec.targetable) {
      try {
        declaredRisk =
          ctx.runTools.get(spec.name)?.riskFor?.(valid.args, { userId, bot }) ??
          spec.risk;
      } catch {
        // A tool's own classifier failing is no reason to run its call as a read.
        declaredRisk = spec.risk;
      }
    }
    // A `terminal_send` is classified by the approvals service, at submission, against the
    // session's reconstructed line: a fragment alone (`cp` after `echo `) is not the command
    // that runs, and promoting it here would ask about a harmless line (Sol's re-check of #558).
    const risk =
      spec.name === "terminal_send"
        ? declaredRisk
        : effectiveCommandRisk(
            { tool: spec.name, args: valid.args },
            declaredRisk,
          );
    // SV-08: a passkey is made and used only by the vault tools. The browser's
    // `passkey_register` returns a new credential's private key, so a model that called
    // it directly would put a credential in its own context (INV-07); the vault tool
    // dispatches the same action, outside this model-facing path.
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
    if (spec.targetable && device !== undefined) {
      const id = ctx.directory.resolve(device);
      if (!id) return deny("unknown_device", "no device by that name");
      deviceId = id;
    }

    // INV-20 (H-14): every call leaves an audit row with the arguments' hash, never the
    // arguments, and the policy's decision.
    const argsHash = await hashArgs(valid.args);
    // The policy sees the device the router will use, not "none": when the model omits
    // `device`, the router falls back to the origin device, so authorize must decide on
    // exactly that (SEC-14/RT-03) — otherwise a per-device policy ("exec auto on the VM,
    // ask on the PC") cannot apply in the default-device case prompt injection favors.
    // The router call below is unchanged: it still distinguishes an explicitly named
    // device from the fallback.
    // A Hub tool never reaches the router, so it runs on no device and the policy is
    // told none: it follows the user's mode, never the origin device's policy (SEC-14
    // review), so "always for this device" on it can't loosen that device (H-13 review L4).
    const policyDeviceId = spec.targetable
      ? (deviceId ?? run.originDeviceId)
      : undefined;
    // H-63 review 4: a Hub tool may describe a call for its approval card better than
    // `tool (risk) on the Hub`. It sees only the validated arguments, never a value; a
    // failing summarizer must not block the call (fail closed is about access, not text).
    let summary: string | undefined;
    if (!spec.targetable) {
      try {
        summary = ctx.runTools.get(spec.name)?.summarize?.(valid.args, userId);
      } catch {
        summary = undefined;
      }
    }
    const callId = newId("toolCall");
    /**
     * RD-01/RD-05: `ask_person` is the one browser and desktop action that asks no
     * approval of its own. The person is already being asked on the hand-over card, and
     * an approval for "ask me" would be a second prompt for the same act. It still opens
     * or hands over the box as any such call does, and the person sees it before they
     * act; decisions.md records the exemption (RD-01's row, extended by RD-05). RD-06
     * keeps the exemption exactly "ask_person on browser or desktop": it covers a
     * browser `ask_person` inside the box too, now that it runs RD-05's hand-off.
     */
    const askPerson =
      (spec.name === "browser" || spec.name === "desktop") &&
      valid.args.action === "ask_person";
    /**
     * RD-01/RD-05 (PR #524 round 1): a hand-over call waits out its broker's ten-minute
     * window, so its transport deadline must cover that window plus the ask and the
     * cleanup. The router's 60 s default would time the call out while the person is
     * still in the page or the box, end the card with the run, and let the bot carry on
     * without them. Every other call keeps the router's default; a cancelled run still
     * aborts the call through `signal`, deadline or not.
     *
     * RD-06: a `browser` `ask_person` with `desktop: true` hands over the desktop box
     * (RD-05's card), so it waits out the *desktop* window and takes the desktop's
     * deadline. Without `desktop` it is RD-01's page hand-over, unchanged.
     */
    const askTimeoutMs =
      askPerson && spec.name === "browser"
        ? valid.args.desktop === true
          ? DESKTOP_HELP_CALL_TIMEOUT_MS
          : BROWSER_HELP_CALL_TIMEOUT_MS
        : askPerson && spec.name === "desktop"
          ? DESKTOP_HELP_CALL_TIMEOUT_MS
          : undefined;
    // OB-68: a bot-profile change is exempt from taint only when the owner asked for it
    // directly, in their own primary bot's chat run, and every read before it was the
    // owner's own configuration. A routine, a delegated child, a subagent, a
    // handoff or an ordered run never gets this, and the tool decides whether the
    // arguments really change one of the owner's own bots (never a model's claim).
    let botConfigChange: "trusted" | "review" | undefined;
    const configTool = ctx.runTools.get(spec.name);
    if (
      configTool?.config?.change &&
      !provenance.unattended &&
      !provenance.delegated &&
      !provenance.fromHandoff &&
      // External Bot Bridge: an external app's request is never the owner's own say-so.
      !provenance.externalApp &&
      depth === 0 &&
      run.trigger === "user" &&
      bot.primary === true &&
      bot.userId === userId
    ) {
      try {
        if (configTool.config.change(valid.args, { userId, bot })) {
          botConfigChange = state.outsideTaint ? "review" : "trusted";
        }
      } catch {
        // Fail closed: a predicate that can't answer leaves the normal policy in charge.
        botConfigChange = undefined;
      }
    }
    // OB-97: a bot keeps its user's wiki and agent project todo lists without asking.
    // Only a Hub tool can say so; a node tool of the same name never reaches `runTools`.
    // External Bot Bridge: not on a run an external app started; its writes ask the owner.
    const ownHubStore =
      !spec.targetable &&
      !provenance.externalApp &&
      (ctx.runTools.get(spec.name)?.ownWiki === true ||
        (ctx.runTools.get(spec.name)?.ownProjects === true && !state.tainted));
    // External Bot Bridge: on a run an external app started, every call beyond a read
    // (device tools included) AND every ungranted private-data read goes to the owner on a
    // card, whatever the mode, never to the approval model.
    const externalPrivateReadBlocked =
      provenance.externalApp === true &&
      isExternalPrivateReadDenied(
        spec.name,
        provenance.externalReadScopes,
        spec,
      );
    const toolRequiresApproval =
      !askPerson &&
      (externalPrivateReadBlocked ||
        ((risk !== "read" || declaredRisk !== "read") &&
          (provenance.externalApp === true ||
            (!spec.targetable &&
              !ownHubStore &&
              ctx.runTools.get(spec.name)?.askOnWrite === true))));
    let decision: Authorization;
    if (ownHubStore) {
      decision = { decision: "allow" };
    } else {
      try {
        decision = await ctx.authorize({
          userId,
          bot,
          runId,
          tool: spec,
          args: valid.args,
          deviceId: policyDeviceId,
          // RD-01: the handover itself is a read of the page the person will see;
          // BE-02: otherwise the tool's own argument-based risk; OB-90: keep declaredRisk
          // alongside promoted risk so authorization enforces the stricter verdict.
          risk: askPerson ? "read" : risk,
          ...(!askPerson && declaredRisk !== risk ? { declaredRisk } : {}),
          tainted: state.tainted,
          ...(botConfigChange ? { botConfigChange } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(toolRequiresApproval ? { alwaysAsk: true } : {}),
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
      } catch (e) {
        // A policy that fails must not let the call through (fail closed).
        logger.error("authorize failed", { runId, error: errorName(e) });
        return deny("policy_error", "the policy check failed", {
          kind: "tool.denied",
          decision: "deny",
          argsHash,
          ...(policyDeviceId ? { deviceId: policyDeviceId } : {}),
        });
      }
    }
    if (decision.decision === "deny") {
      // INV-20: the row names the device the policy decided on, the fallback included.
      return deny("denied", clip(decision.reason, 200), {
        kind: "tool.denied",
        decision: "deny",
        argsHash,
        ...(policyDeviceId ? { deviceId: policyDeviceId } : {}),
        ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
      });
    }
    if (decision.decision === "self_entry") {
      // RD-06's fail-closed half: "I'll type it myself" is not an approval, so no call may
      // run under it. Only the vault's card fill can be answered this way, and it runs no
      // dispatched call of its own, so this is the backstop that keeps the union honest —
      // a `self_entry` reaching a dispatched path is a refusal, never a silent allow.
      return deny(
        "self_entry",
        'the approval was answered "I\'ll type it myself"; nothing was approved',
        {
          kind: "tool.denied",
          decision: "self_entry",
          argsHash,
          ...(policyDeviceId ? { deviceId: policyDeviceId } : {}),
          ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
        },
      );
    }
    if (decision.via === "model") {
      ctx.note("info", `the approval model let ${spec.name} run`);
    }
    if (decision.via === "grant") {
      ctx.note(
        "info",
        `${spec.name} ran under a 10-minute screen-control grant`,
      );
    }
    const allowedAs: CallDecision =
      decision.via === "approval"
        ? "approved"
        : decision.via === "model"
          ? "model_allowed"
          : decision.via === "grant"
            ? "grant_allowed"
            : "allowed";
    state.recordDecision(allowedAs);
    const auditBase = {
      userId,
      botId: bot.id,
      runId,
      tool: spec.name,
      argsHash,
      // INV-20: who let it through, when the policy asked.
      decision: allowedAs === "allowed" ? "allow" : allowedAs,
      // The device the policy allowed: a route refusal before dispatch (offline, no
      // access) is then audited with it, fallback included (INV-20); a dispatched call's
      // row takes the router's device in `beforeDispatch`.
      ...(policyDeviceId ? { deviceId: policyDeviceId } : {}),
      ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
    };
    if (spec.name === SUBAGENT_TOOL && depth === 0) {
      return ctx.special.subagent(valid.args, auditBase);
    }
    if (spec.name === DELEGATE_TOOL && depth === 0) {
      return ctx.special.delegate(valid.args, auditBase);
    }
    if (spec.name === ORDER_TOOL) {
      return ctx.special.order(valid.args, auditBase);
    }
    if (!spec.targetable) {
      const tool = ctx.runTools.get(spec.name);
      // Skill tools arrive with K-01; `memory_update` is gone with OB-59.
      if (!tool) return deny("not_available", "this tool is not available yet");
      // H-64/OB-59: model text about to be kept is held first, and logged as already
      // exposed: a credential in a wiki page would otherwise persist in every later read.
      // Known residual (#93 review 6): the hold opens before `runHubTool` runs the policy
      // and the tool's own checks, so text later refused or denied leaves a pending hold;
      // see logs/fix-93-notes.md.
      const keep = KEPT_TEXT_ARGS[spec.name];
      const scrubNestedStrings = (val: unknown): unknown => {
        if (typeof val === "string") {
          return logger.scrub(
            ctx.held(
              val,
              ctx.foundIn({ kind: "tool", tool: spec.name }, { exposed: true }),
            ),
          );
        }
        if (Array.isArray(val)) return val.map(scrubNestedStrings);
        if (val && typeof val === "object") {
          return Object.fromEntries(
            Object.entries(val as Record<string, unknown>).map(([k, v]) => [
              k,
              scrubNestedStrings(v),
            ]),
          );
        }
        return val;
      };
      const args =
        keep === undefined
          ? valid.args
          : Object.fromEntries(
              Object.entries(valid.args).map(([key, value]) =>
                keep.includes(key) && typeof value === "string"
                  ? [
                      key,
                      spec.name === "external_app_send"
                        ? logger.scrub(
                            ctx.held(
                              value,
                              ctx.foundIn(
                                { kind: "tool", tool: spec.name },
                                { exposed: true },
                              ),
                            ),
                          )
                        : ctx.held(
                            value,
                            ctx.foundIn(
                              { kind: "tool", tool: spec.name },
                              { exposed: true },
                            ),
                          ),
                    ]
                  : spec.name === "external_app_send" &&
                      key === "metadata" &&
                      value !== undefined
                    ? [key, scrubNestedStrings(value)]
                    : [key, value],
              ),
            );
      return runHubTool(tool, args, auditBase, callId, risk, emittedBy);
    }

    let step: TraceStep | undefined;
    let auditId: number | undefined;
    let dispatched: Tainted<ToolResult>;
    let deviceOwner: UserId | undefined;
    // RD-01: the call whose help session is open, ended when the result arrives.
    let browserHelpCallId: ToolCallId | undefined;
    // RD-05: the same for a desktop hand-off.
    let desktopHelpCallId: ToolCallId | undefined;
    /**
     * RD-01/RD-05: registered only once the call is really going to be sent (the sandbox
     * check may refuse a browser action), so the node's `takeover.open` /
     * `desktophelp.open` can only find a live `ask_person` call on its own device.
     *
     * RD-06: a `browser` `ask_person` with `desktop: true` hands over the *box* (RD-05's
     * card), so it registers with the desktop broker — the node's `desktophelp.open` looks
     * there — and the browser broker never hears of it. Without `desktop` it is RD-01's
     * page hand-over, registered with the browser broker as before.
     */
    const registerHelp = (info: {
      callId: ToolCallId;
      deviceId: DeviceId;
    }): void => {
      if (!askPerson) return;
      if (
        spec.name === "browser" &&
        valid.args.desktop === true &&
        ctx.desktopHelp !== undefined
      ) {
        ctx.desktopHelp.registerCall({
          callId: info.callId,
          userId,
          runId,
          conversationId: run.conversationId,
          botId: bot.id,
          deviceId: info.deviceId,
          unattended: provenance.unattended,
        });
        desktopHelpCallId = info.callId;
        return;
      }
      if (spec.name === "browser" && ctx.browserHelp !== undefined) {
        ctx.browserHelp.registerCall({
          callId: info.callId,
          userId,
          runId,
          conversationId: run.conversationId,
          botId: bot.id,
          deviceId: info.deviceId,
          unattended: provenance.unattended,
        });
        browserHelpCallId = info.callId;
        return;
      }
      if (spec.name === "desktop" && ctx.desktopHelp !== undefined) {
        ctx.desktopHelp.registerCall({
          callId: info.callId,
          userId,
          runId,
          conversationId: run.conversationId,
          botId: bot.id,
          deviceId: info.deviceId,
          unattended: provenance.unattended,
        });
        desktopHelpCallId = info.callId;
      }
    };
    // SB-03: the effective mode, once the router has resolved the device.
    let confined = false;
    // OB-95: the device this call was sent the run's sudo password for, if any.
    let sudoSentTo: DeviceId | undefined;
    /**
     * OB-95: the run's sudo password this call would carry (or why it is gone): a `shell`
     * command that names sudo, or a terminal session this run (or its same-bot parent)
     * opened on that device. Only on a device the run's user owns.
     */
    const runSudoFor = (
      deviceId: DeviceId,
      ownerId: UserId | null,
    ): SudoUse | null => {
      const runSudo = ctx.runSudo;
      if (!runSudo || ownerId !== userId) return null;
      if (spec.name === "shell") {
        const command = valid.args.command;
        return typeof command === "string" && mentionsSudo(command)
          ? runSudo.use(userId, runId, bot.id, deviceId)
          : null;
      }
      if (spec.name === "terminal_open") {
        return runSudo.use(userId, runId, bot.id, deviceId);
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
          rec.deviceId === deviceId &&
          runSudo.ownsRun(userId, runId, bot.id, rec.runId)
        ) {
          return runSudo.use(userId, runId, bot.id, deviceId);
        }
      }
      return null;
    };
    try {
      try {
        dispatched = taint(
          await ctx.router.call({
            userId,
            ...(deviceId ? { deviceId } : {}),
            ...(run.originDeviceId
              ? { defaultDeviceId: run.originDeviceId }
              : {}),
            allowedDevices: ctx.allowedDevices,
            tool: spec.name,
            args: valid.args,
            risk: spec.risk,
            ...(askTimeoutMs !== undefined ? { timeoutMs: askTimeoutMs } : {}),
            // N-10: the call belongs to this bot, so a node keeps per-bot state (the
            // browser's profiles) apart. The Hub says who, never the model.
            botId: bot.id,
            signal,
            callId,
            beforeDispatch: (info) => {
              const liveBot = storage.bots.getVisible(userId, bot.id);
              if (!liveBot) throw ctx.notFound();
              deviceOwner = info.ownerId;
              // SB-03 (INV-26): the effective mode, resolved right beside the router's own
              // access read (INV-12), which resolved this device and its owner for `userId`.
              // OB-96: against the bot as it is now too, so taking a bot off Full access
              // confines its next call (and withholds the run's sudo password) mid-run; the
              // run's own snapshot, which a delegation may have narrowed, still caps it.
              const resolveFor = (b: Bot) =>
                resolveSandboxMode({
                  bot: b,
                  userId,
                  deviceOwnerId: info.ownerId,
                  ceiling: ctx.sandboxCeiling?.(info.deviceId),
                });
              const fromSnapshot = resolveFor(bot);
              const fromLive = resolveFor(liveBot);
              const sandbox = narrowerResolution(fromSnapshot, fromLive);
              const dispatchBot = sandbox === fromSnapshot ? bot : liveBot;
              confined = sandbox.mode !== "host";
              // SB-07: a call that reaches the host gets its own kind, so the owner can
              // filter the log for what ran outside a container. The readable line names
              // the device and the mode, never the arguments: the row is a record of what
              // happened, not of what the model said.
              const deviceName =
                ctx.directory.handles.find((h) => h.device.id === info.deviceId)
                  ?.device.name ?? info.deviceId;
              const onHost = sandbox.mode === "host";
              // Written before the node is told anything: a crash mid-call leaves an open
              // row. It names the mode the call runs in, and why `host` was taken away (SB-07).
              auditId = storage.audit.open({
                ...auditBase,
                ts: now(),
                kind: onHost ? "tool.dispatched" : "tool.call",
                callId: info.callId,
                deviceId: info.deviceId,
                summary: `Ran ${spec.name} on ${deviceName} ${
                  onHost ? "as the host user" : "in a sandbox"
                }`,
                detail: {
                  sandboxMode: sandbox.mode,
                  ...(sandbox.demoted ? { sandboxReason: sandbox.reason } : {}),
                },
              });
              step = ctx.putStep({
                ...callStep(
                  valid.args,
                  info.deviceId,
                  askPerson ? "read" : risk,
                ),
                callId: info.callId,
              });
              // OB-95: the run's sudo password goes with this call when it runs on the
              // host. A `shell` command that names sudo is refused outright when the
              // password is held but can't be used, so the bot learns why instead of
              // watching sudo fail.
              const sudoUse = runSudoFor(info.deviceId, info.ownerId);
              if (sudoUse !== null && "dropped" in sudoUse) {
                if (spec.name === "shell") {
                  throw new ToolRouteError(
                    "sudo_password_dropped",
                    undefined,
                    SUDO_DROPPED_MESSAGES[sudoUse.dropped],
                  );
                }
              } else if (sudoUse !== null && sandbox.mode === "host") {
                sudoSentTo = info.deviceId;
                registerHelp(info);
                return {
                  tool: spec.name,
                  args: valid.args,
                  sudo: { secret: sudoUse.secret },
                };
              }
              // Never above the effective mode: a confined call is sent confined, or not
              // at all, and the router re-checks the device offers what it is sent as.
              if (sandbox.mode === "host") {
                registerHelp(info);
                return undefined;
              }
              // SB-03b: a tool that cannot run inside the confinement is refused here, not
              // sent to the host. The node refuses it too (its own half of the rule).
              if (!canRunConfined(spec.name)) {
                throw new ToolRouteError(
                  "sandbox_confined",
                  undefined,
                  `${spec.name} cannot run in this bot's sandbox; give the bot full access (its Access setting) to use it`,
                );
              }
              registerHelp(info);
              return sandboxDispatch({
                tool: spec.name,
                args: valid.args,
                bot: dispatchBot,
                mode: sandbox.mode,
                deviceId: info.deviceId,
              });
            },
          }),
          sourceOf(spec.name),
        );
      } finally {
        // RD-01/RD-05: whatever ended the call (its result, a refusal, a cancel, a
        // timeout), no handover may stay open under it.
        if (browserHelpCallId !== undefined) {
          ctx.browserHelp?.endCall(browserHelpCallId);
        }
        if (desktopHelpCallId !== undefined) {
          ctx.desktopHelp?.endCall(desktopHelpCallId);
        }
      }
    } catch (e) {
      // A device whose node has no `sandbox` tool can't run a confined `shell`: no host
      // fallback (INV-26), and the chat says where to change it.
      const noEngine =
        confined &&
        spec.name === "shell" &&
        e instanceof ToolRouteError &&
        e.code === "unknown_tool";
      // RF-10: a route refusal is the Hub's own wording (`ROUTE_MESSAGES` or a Hub
      // caller's), but it reaches the model unfenced, so it is held to a code's shape and
      // cleaned, scrubbed and bounded before it goes anywhere.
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
      if (auditId !== undefined) {
        storage.audit.close(userId, auditId, { status, closedAt: now() });
      } else if (!route) {
        // Refused before dispatch for an unexpected reason: still a row. A route refusal
        // (no such device, offline, no access) gets its row from `deny` below.
        deny(status, "the call failed before it was sent", fields);
      }
      // A call refused after its step was written still gets an end (L5).
      if (step?.kind === "tool_call") ctx.putStep({ ...step, endedAt: now() });
      if (noEngine) {
        const { code, message } = SANDBOX_UNAVAILABLE_ERROR;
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
    // The raw result's shape, never its text: what the audit, the trace and the answer's
    // images need before the text is sanitized (in the order the loop always used).
    const result = declassify(dispatched, (r) => ({
      callId: r.callId,
      deviceId: r.deviceId,
      status: r.status,
      truncated: r.truncated,
      exitCode: r.exitCode,
      attachments: r.attachments,
      sudo: r.sudo,
      // The node had no container engine for a confined call (N-11's
      // `docker_unavailable`, SEC-32's `sandbox_unconfined`): the Hub's named error,
      // never the host (INV-26).
      noEngine: confined && isNoSandboxEngine(r.error?.code),
    }));
    if (result.noEngine) {
      ctx.note(
        "warn",
        `${spec.name} did not run: ${SANDBOX_UNAVAILABLE_ERROR.message}`,
      );
    }

    if (auditId !== undefined) {
      storage.audit.close(userId, auditId, {
        status: result.status,
        closedAt: now(),
      });
    }
    // OB-95: count what the node typed toward the run's cap, and forget the password when
    // it says to. A result the Hub made itself (a timeout, a disconnect) carries no report:
    // the node may have typed, so it counts as one.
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
    // Tool output is untrusted from here on (INV-10): the run is tainted for good.
    state.markTainted([sourceOf(spec.name)]);
    if (step?.kind === "tool_call") {
      ctx.putStep({ ...step, endedAt: now() });
    }
    // H-64: what a device read is its owner's, so on a shared device the owner is asked
    // and the member's run gets only the placeholder.
    // H-66: the place it read (a file, the browser's page, an MCP tool) is recorded so
    // reaching it again asks; a `shell` command line is never kept, only the tool's name.
    // A browser call names its page only when it carries a `url`; each call opens a fresh
    // page, so an action with no `url` reads nothing and records nothing.
    const [place] =
      spec.name === "shell"
        ? []
        : callSources(spec.name, valid.args, result.deviceId);
    const found = ctx.foundIn(
      place ?? { kind: "tool", tool: spec.name, deviceId: result.deviceId },
      deviceOwner ? { ownerId: deviceOwner } : {},
    );
    // The one place a node's text is read. Cleaned and scrubbed before the trace as well
    // as the model: clients show the trace (SEC-21), and an LLM proxy token a device
    // printed is a bearer credential (H-18 review M2, SEC-23). `[redacted]` can lengthen
    // it, so it is clipped back to the cap below.
    // OB-92: a password typed from the secure card into this terminal session is masked
    // before anything reads the result, at any length (the session's own mask), raw and
    // again once cleaned: an echo split by escapes is whole only after cleaning.
    const masked = (text: string): string => {
      let out = text;
      if (spec.name.startsWith("terminal_") && ctx.terminalSessions) {
        out = ctx.terminalSessions.redact(
          result.deviceId,
          valid.args.session,
          out,
        );
      }
      if (ctx.runSudo) {
        out = ctx.runSudo.redactRun(userId, runId, bot.id, out);
      }
      return out;
    };
    const { cleaned, error } = declassify(dispatched, (r) => {
      const text = masked(ctx.untrustedText(masked(r.output), found));
      const raw = result.noEngine ? { ...SANDBOX_UNAVAILABLE_ERROR } : r.error;
      return {
        cleaned: text,
        // The error's message is masked raw only: it has its own cap once cleaned.
        error: raw
          ? ctx.untrustedError({ ...raw, message: masked(raw.message) }, found)
          : undefined,
      };
    });
    const output = clip(cleaned, LIMITS.toolOutput);
    // OB-92: the Hub's own record of a run's terminal sessions — the device is the one the
    // router sent to, and the screen is the cleaned, scrubbed text the trace keeps.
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
    // The Hub already decided these images belong to this run's user (U-23); they are
    // references, so nothing is scraped out of the (still untrusted) output text.
    if (result.attachments) state.attachments.push(...result.attachments);
    ctx.putStep({
      id: newId("traceStep"),
      index: state.nextStepIndex(),
      kind: "tool_result",
      callId: result.callId,
      deviceId: result.deviceId,
      status: result.status,
      output,
      truncated: result.truncated || output.length < cleaned.length,
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(error ? { error } : {}),
      ...(result.attachments ? { attachments: result.attachments } : {}),
      trust: "untrusted",
      source: sourceOf(spec.name),
      startedAt: now(),
      endedAt: now(),
    });
    // The trace keeps the output whole; the model gets what fits (H-23).
    const forModel = clipForModel(output, ctx.toolOutputChars);
    return fenceForModel({
      source: sourceOf(spec.name),
      status: result.status,
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(error ? { error } : {}),
      truncated:
        result.truncated ||
        output.length < cleaned.length ||
        forModel.length < output.length,
      output: forModel,
    });
  }

  return { dispatchCall, runHubTool, refusedRow };
}
