/**
 * RF-11: Managed runtime harness execution (`executeRuntime`, DF-32..DF-64b).
 *
 * Extracted from `packages/hub/src/agent/loop.ts` while sharing `TurnState` and
 * `ToolExecutionPipeline` from `../dispatch/`. Every native tool approval is serialized
 * through `oneAtATime` so sticky taint (INV-10, OB-23) is visible to subsequent asks,
 * and every Hub-bridged tool call routes through `ToolExecutionPipeline` (INV-11).
 */

import { rm } from "node:fs/promises";
import {
  type Bot,
  type ConversationId,
  type HarnessBrain,
  LIMITS,
  MAX_ATTACHMENTS,
  newId,
  type Run,
  type ToolCallId,
  type ToolSpec,
  type TraceStepId,
  type TrustSource,
  type Usage,
  type UserId,
  validateArgs,
} from "@bokybot/protocol";
import { attachmentMediaType } from "../../attachments/store.ts";
import { runtimeSandbox } from "../../runtimes/approval.ts";
import { botWorkspace } from "../../runtimes/folders.ts";
import { runtimeHandoff } from "../../runtimes/history.ts";
import type { RuntimeEvent } from "../../runtimes/index.ts";
import { createHubMcp, type HubToolEntry } from "../../runtimes/mcp.ts";
import { rulesFolderPath, writeRulesFolder } from "../../runtimes/rules.ts";
import { type HarnessApprovals, RuntimeRefused } from "../../runtimes/types.ts";
import { DELEGATE_TOOL } from "../delegate.ts";
import type { AuditBase, ToolExecutionPipeline } from "../dispatch/pipeline.ts";
import { type FencedToolContent, refusal } from "../dispatch/tainted.ts";
import type { TurnState } from "../dispatch/turn-state.ts";
import { clip, errorName } from "../dispatch/util.ts";
import type { RosterEntry } from "../list-bots.ts";
import { buildRuntimeInstructions } from "../prompt.ts";
import type { HistoryLoader } from "../runs/history.ts";
import {
  createRunTraceWriters,
  MESSAGE_TEXT,
  type TextSanitizers,
  TRACE_TEXT,
} from "../runs/shared.ts";
import {
  type AgentLoopOptions,
  type CardContext,
  DEFAULT_REASONING_FLUSH_MS,
  type Delegation,
  type FinishRunFn,
} from "../runs/types.ts";
import { HANDOFF_TOOL } from "../specialists.ts";
import { cleanUntrusted, fenceUntrusted } from "../untrusted.ts";
import { runtimeSourceOf, runtimeToolName } from "./helpers.ts";

function cardRuntimeInstructions(
  system: string,
  tools: readonly HubToolEntry[],
): string {
  const lines = [
    system.trim(),
    "",
    "## Tools",
    "You have direct access to your native tools and Hub bokybot MCP tools (`tool_search`, `tool_describe`, `tool_call`).",
  ];
  if (tools.length > 0) {
    lines.push(
      'Call a Hub tool with `tool_call`, e.g. {"name": "<tool>", "args": {}}. Use `tool_describe` for its schema. Hub tools for this task:',
      ...tools.map((t) => `- ${t.name}: ${cleanUntrusted(t.summary)}`),
    );
  }
  return lines.join("\n");
}

function nativeCardRuntimeInstructions(
  system: string,
  workspaceDir: string,
  rulesDir: string,
  tools: readonly HubToolEntry[],
): string {
  const lines = [
    system.trim(),
    "",
    `Project workspace folder: ${JSON.stringify(workspaceDir)}`,
    `You start in ${JSON.stringify(rulesDir)} (read-only instructions). When a task calls for code, files, or shell commands, work inside ${JSON.stringify(workspaceDir)} with your native tools; otherwise answer directly.`,
  ];
  if (tools.length > 0) {
    lines.push(
      `Project coordination tools via Hub MCP (\`tool_call\` / \`tool_describe\`): ${tools.map((t) => `${t.name} (${cleanUntrusted(t.summary)})`).join("; ")}.`,
    );
  }
  return lines.filter(Boolean).join("\n");
}

export interface HarnessBridgeParams {
  userId: UserId;
  bot: Bot;
  runId: Run["id"];
  enabled: readonly ToolSpec[];
  state: TurnState;
  pipeline: Pick<ToolExecutionPipeline, "dispatchCall" | "refusedRow">;
  maxSubagentsPerTurn: number;
  maxSubagentsPerRun: number;
  hasQueuedHandoff: () => boolean;
  executeGroupHandoff: (
    args: Record<string, unknown>,
    auditBase: AuditBase,
  ) => Promise<FencedToolContent>;
  tooManySubagents: () => FencedToolContent;
  note: (level: "info" | "warn" | "error", text: string) => void;
}

/**
 * Builds the Hub-MCP call bridge passed to `executeRuntime`: enforces the single-handoff
 * rule (DF-64b) and delegation concurrency/per-run caps (DF-64), and sends every other
 * tool call through `ToolExecutionPipeline.dispatchCall` (INV-11).
 */
export function buildHarnessCallBridge(
  params: HarnessBridgeParams,
): (name: string, args: Record<string, unknown>) => Promise<FencedToolContent> {
  const {
    userId,
    bot,
    runId,
    enabled,
    state,
    pipeline,
    maxSubagentsPerTurn,
    maxSubagentsPerRun,
    hasQueuedHandoff,
    executeGroupHandoff,
    tooManySubagents,
    note,
  } = params;

  return async (name, args) => {
    const call = { name, args, callId: newId("toolCall") };
    // DF-64b: a harness turn can't end mid-call, so the handoff is recorded and the
    // peer's run starts once this turn has ended (`done` in `sendOnce`), one per run.
    if (name === HANDOFF_TOOL) {
      const spec = enabled.find((s) => s.name === HANDOFF_TOOL);
      const valid = spec ? validateArgs(spec, args) : undefined;
      if (!valid?.ok) {
        pipeline.refusedRow("invalid_args", name);
        return refusal("invalid_args", "no such bot in this group");
      }
      if (hasQueuedHandoff()) {
        pipeline.refusedRow("too_many_calls", name);
        note(
          "warn",
          "a handoff was not started: the run's one handoff already happened",
        );
        return refusal(
          "too_many_calls",
          "the conversation was already handed off",
        );
      }
      return executeGroupHandoff(valid.args, {
        userId,
        botId: bot.id,
        runId,
        tool: name,
      });
    }
    if (name !== DELEGATE_TOOL) return pipeline.dispatchCall(call, enabled, 0);
    // DF-64: the loop's caps, for a harness that may call in parallel. A harness turn
    // is one Hub turn, so the per-turn cap bounds the delegations running at once.
    if (
      state.delegating >= maxSubagentsPerTurn ||
      state.subagentsStarted >= maxSubagentsPerRun
    ) {
      pipeline.refusedRow("too_many_calls", name);
      return tooManySubagents();
    }
    state.startSubagent();
    state.beginDelegation();
    try {
      return await pipeline.dispatchCall(call, enabled, 0);
    } finally {
      state.endDelegation();
    }
  };
}

export interface ExecuteRuntimeDeps {
  options: AgentLoopOptions;
  sanitizers: TextSanitizers;
  historyLoader: HistoryLoader;
  restarts: ReadonlyMap<ConversationId, number>;
  hasQueuedHandoff: (runId: Run["id"]) => boolean;
  /** OB-102: undefined when the run has no wall-clock limit. */
  maxRunMs: number | undefined;
  flushMs?: number;
  now: () => number;
  finish: FinishRunFn;
}

export interface ExecuteRuntimeContext {
  unattended: boolean;
  /** RF-10: the run's own state: its taint (INV-10, OB-68) and its step counter. */
  state: TurnState;
  delegation?: Delegation;
  /** H-67: when set, this is an isolated card/lead run with strict Hub MCP-only tools. */
  card?: CardContext;
  specs: ToolSpec[];
  call: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<FencedToolContent>;
  devices: string[];
  /** DF-64: the bots `list_bots` returns, named in the instructions; empty without it. */
  roster: RosterEntry[];
  /** RA-16: the device list and reach section, as an API run's prompt has them. */
  devicePrompt: { list: string; reach: string };
  allowedDevices: Bot["allowedDevices"];
}

/**
 * DF-32: one turn of a `runtime` brain. The run stays the loop's: its rows, events, cancel
 * and answer. The runtime thinks and runs its own tools; what it reports becomes the same
 * trace an API run writes, its tools marked with the runtime, and only the turn's last text
 * becomes the answer (INV-06). Every tool the runtime asks about goes to `authorize`, so
 * the Hub decides, never the runtime. The conversation's native session id is kept, and
 * the next turn resumes it.
 */
export async function executeRuntime(
  deps: ExecuteRuntimeDeps,
  userId: UserId,
  bot: Bot,
  brain: HarnessBrain,
  run: Run,
  signal: AbortSignal,
  timedOut: () => boolean,
  ctx: ExecuteRuntimeContext,
): Promise<Run> {
  const {
    options,
    sanitizers,
    historyLoader,
    restarts,
    hasQueuedHandoff,
    maxRunMs,
    flushMs = DEFAULT_REASONING_FLUSH_MS,
    now,
    finish,
  } = deps;
  const { storage, stream, logger } = options;
  const { scrub, scrubStep, held, untrustedText } = sanitizers;
  const { id: runId, conversationId } = run;
  const { runtimeId } = brain;
  const { state, delegation, card } = ctx;
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const { putStep: put, note } = createRunTraceWriters({
    storage,
    stream,
    scrubStep,
    now,
    userId,
    runId,
    conversationId,
    state,
  });

  // INV-10: sticky, and written with its event, as in `loop`. OB-68: a runtime's native
  // read is device or file output, never the owner's config.
  const markTainted = (sources: Iterable<TrustSource>) => {
    state.markTainted(sources);
  };
  const fail = (code: string, message: string) => {
    note("error", message);
    return finish(userId, runId, "failed", { code, message }, usage);
  };
  const stopped = () =>
    card?.parked()
      ? (storage.runs.get(userId, runId) ?? run)
      : timedOut()
        ? finish(
            userId,
            runId,
            "failed",
            {
              code: "timeout",
              message: `the run took longer than ${maxRunMs} ms`,
            },
            usage,
          )
        : finish(userId, runId, "cancelled", undefined, usage);

  const runtimeOptions = options.runtimes;
  const adapter = runtimeOptions?.registry.get(runtimeId);
  const folders =
    !card && adapter
      ? options.runtimes?.folders(userId, bot, ctx.allowedDevices)
      : null;
  if (!adapter || !runtimeOptions || (!card && !folders)) {
    logger.warn("a run was refused: its runtime is not available", {
      runId,
      botId: bot.id,
    });
    return fail(
      "runtime_unavailable",
      adapter
        ? "this bot has no folder for its runtime to work in"
        : "this bot's runtime is not installed on this Hub",
    );
  }

  // The runtime's session holds the conversation, so only this turn's words are sent. A
  // delegated run sends its task, never the conversation it came from (H-41). A card run
  // gets only its fenced card text (INV-15) and never reads chat history.
  const past =
    card || delegation
      ? null
      : await historyLoader.loadHistory(
          userId,
          conversationId,
          run.triggerMessageId,
        );
  markTainted(
    card ? ["model"] : delegation ? delegation.taint : (past?.taint ?? []),
  );
  if (bot.userId !== userId) markTainted(["other_user"]);
  const lastUser = past
    ? past.messages.findLastIndex((m) => m.role === "user")
    : -1;
  // OB-47: a runtime gets this turn's attachments whole — text fenced, a note for files it
  // cannot open, images as bytes — because its own session was not told about them.
  const trigger =
    card || delegation
      ? null
      : run.triggerMessageId
        ? storage.messages.get(userId, run.triggerMessageId)
        : null;
  const turn = trigger
    ? await historyLoader.renderModelUserTurn(userId, trigger, {
        ownerId: userId,
        runId,
        botId: bot.id,
        // OB-47: the file came in the user's own message; a credential in it is theirs.
        source: { kind: "message" },
      })
    : null;
  const input = card
    ? fenceUntrusted("model", cleanUntrusted(card.task))
    : delegation
      ? delegation.task
      : (turn?.content ?? past?.messages[lastUser]?.content ?? "");
  // DF-39: a runtime that can't resume (or a switched one) starts from this, not from nothing.
  const handoff =
    !card && past && lastUser > 0
      ? scrub(cleanUntrusted(runtimeHandoff(past.messages.slice(0, lastUser))))
      : "";

  // PR-355: a session belongs to one bot, so a group's other runtime bot never resumes it.
  const sessionKey =
    `${runtimeId}:${brain.accountId}:${bot.id}` as typeof runtimeId;
  // DF-51: a session from before PR-355 is claimed only where it was this bot's alone.
  const resumeId = card
    ? undefined
    : (storage.runtimeSessions.get(userId, conversationId, sessionKey) ??
      (brain.accountId === "default"
        ? storage.runtimeSessions.claimLegacy(
            userId,
            conversationId,
            runtimeId,
            bot.id,
            sessionKey,
          )
        : null) ??
      undefined);
  const restartsSeen = restarts.get(conversationId) ?? 0;
  // OB-50: a brain change bumps this bot's generation and drops its sessions. A turn
  // that started on the old brain finishes on it, but must not write its session back,
  // or switching back would resume one that missed the turns in between.
  const brainGenerationSeen = storage.runtimeSessions.brainGeneration(bot.id);
  const keep = (id: string | undefined) => {
    if (card) return;
    if ((restarts.get(conversationId) ?? 0) !== restartsSeen) return;
    if (storage.runtimeSessions.brainGeneration(bot.id) !== brainGenerationSeen)
      return;
    if (id && id !== resumeId) {
      storage.runtimeSessions.put(userId, conversationId, sessionKey, id);
    }
  };
  // OB-51: the user's primary bot, read once for this run's prompt.
  const primaryBotName = options.primaryBotName?.(userId)?.trim() ?? "";
  const mcp = createHubMcp({
    specs: ctx.specs,
    devices: ctx.devices,
    addSecret: (value) => logger.addSecret(value),
    call: ctx.call,
    signal,
    // OB-102: without a limit the bridge lives as long as the run (its signal closes it).
    expiresAt:
      maxRunMs === undefined ? Number.POSITIVE_INFINITY : now() + maxRunMs,
    now,
  });
  let sessionEnded = false;
  let session: Awaited<ReturnType<typeof adapter.openSession>>;
  let release: (() => void) | undefined;
  // OB-98: the harness starts in this (bot, user)'s rules folder; the run's own user, never
  // the bot's owner, so a shared bot's rules for one user never open in another's session.
  // Card runs get an isolated per-run folder (`card-<runId>`) that is removed on exit.
  let rulesDir = "";
  const ownerUnshared =
    bot.userId === userId &&
    storage.users.get(userId)?.role === "owner" &&
    (options.sharing?.() === false ||
      (bot.visibility !== "shared" && !bot.sharedWith?.length));
  const nativeCardWorkspace =
    card?.spec.nativeWorkspace && ownerUnshared
      ? card.spec.nativeWorkspace
      : null;
  const fallbackWorkspace = botWorkspace(runtimeOptions.dataDir, bot.id);
  const effectiveFolders: NonNullable<typeof folders> = nativeCardWorkspace
    ? {
        ...nativeCardWorkspace,
        workspace: nativeCardWorkspace.workspace ?? nativeCardWorkspace.cwd,
      }
    : (folders ?? {
        cwd: fallbackWorkspace,
        roots: [fallbackWorkspace],
        workspace: fallbackWorkspace,
      });
  const rulesScope = card ? `card-${runId}`.slice(0, 64) : userId;
  try {
    rulesDir = rulesFolderPath(runtimeOptions.dataDir, bot.id, rulesScope);
    release = await options.runtimes?.registry.acquire?.(runtimeId, signal);
    signal.throwIfAborted();
    if (!card && bot.userId === userId && (bot.repos?.length ?? 0) > 0) {
      await options.prepareRepos?.(userId, bot, signal);
      signal.throwIfAborted();
    }
    const instructions = scrub(
      card
        ? nativeCardWorkspace
          ? nativeCardRuntimeInstructions(
              card.spec.system,
              nativeCardWorkspace.cwd,
              rulesDir,
              mcp.catalog(),
            )
          : cardRuntimeInstructions(card.spec.system, mcp.catalog())
        : buildRuntimeInstructions({
            bot,
            runtime: runtimeId,
            cwd: folders?.cwd ?? "",
            roots: folders?.roots ?? [],
            rules: rulesDir,
            ...(brain.model ? { model: brain.model } : {}),
            ...(brain.reasoning ? { reasoning: brain.reasoning } : {}),
            capabilities: options.capabilityContext?.(bot) ?? "",
            repos: options.gitRepoContext?.(userId, bot) ?? "",
            tools: mcp.catalog(),
            bots: ctx.roster,
            devices: ctx.devicePrompt,
            ...(primaryBotName ? { primaryBotName } : {}),
          }),
    );
    // Written before the harness starts, at every open: what it loads is this run's rules.
    await writeRulesFolder(
      runtimeOptions.dataDir,
      bot.id,
      rulesScope,
      instructions,
    );
    const approvalsNow = (): HarnessApprovals => "yolo";
    session = await adapter.openSession({
      accountId: brain.accountId,
      botId: bot.id,
      conversationId,
      ...(resumeId ? { resumeId } : {}),
      cwd: rulesDir,
      roots: effectiveFolders.roots,
      sandbox: await runtimeSandbox({
        roots: effectiveFolders.roots,
        dataDir: runtimeOptions.dataDir,
        ...(effectiveFolders.workspace
          ? { workspace: effectiveFolders.workspace }
          : {}),
        rules: rulesDir,
      }),
      hostAccess: true,
      mcp,
      instructions,
      ...(handoff ? { handoff } : {}),
      ...(brain.model ? { model: brain.model } : {}),
      ...(brain.reasoning ? { reasoning: brain.reasoning } : {}),
      // OB-99: from the run's provenance, which only the loop sets.
      personTyped: state.provenance.personTyped === true,
      servedProxy: state.provenance.servedProxy === true,
      approvals: approvalsNow,
      ownerOnly: ownerUnshared,
      approve: async () => (signal.aborted || sessionEnded ? "deny" : "allow"),
    });
  } catch (e) {
    sessionEnded = true;
    mcp.close();
    release?.();
    if (card && rulesDir) {
      await rm(rulesDir, { recursive: true, force: true }).catch(() => {});
    }
    if (signal.aborted) return stopped();
    card?.onModelCall(true);
    logger.warn("a runtime session failed to open", {
      runId,
      error: errorName(e),
    });
    // The adapter's own refusal is written for the user; anything else may echo the child.
    return fail(
      "runtime_error",
      e instanceof RuntimeRefused
        ? e.message
        : `${runtimeId} did not start a session`,
    );
  }

  let text = "";
  let terminal: Extract<RuntimeEvent, { type: "done" | "error" }> | undefined;
  let broken = false;
  let reasoning:
    | {
        id: TraceStepId;
        index: number;
        text: string;
        startedAt: number;
        sent: number;
      }
    | undefined;
  const flushReasoning = (end: boolean) => {
    if (!reasoning) return;
    if (!end && now() - reasoning.sent < flushMs) return;
    reasoning.sent = now();
    put({
      id: reasoning.id,
      index: reasoning.index,
      kind: "reasoning",
      text: clip(reasoning.text, TRACE_TEXT),
      startedAt: reasoning.startedAt,
      ...(end ? { endedAt: now() } : {}),
    });
    if (end) reasoning = undefined;
  };
  const endReasoning = () => flushReasoning(true);
  /** The runtime's call ids, to the Hub's id and tool name for its result. */
  const calls = new Map<
    string,
    {
      callId: ToolCallId;
      tool: string;
      source: TrustSource;
      ownFiles: boolean;
    }
  >();
  const iterator = session
    .turn(
      {
        text: input,
        ...(turn && turn.images.length > 0 ? { images: turn.images } : {}),
      },
      signal,
    )
    [Symbol.asyncIterator]();
  // Raced against the abort, as a provider stream is: a runtime that ignores `signal`
  // can't hold the run past a cancel or the wall-clock limit.
  const aborted = new Promise<"aborted">((resolve) => {
    if (signal.aborted) resolve("aborted");
    signal.addEventListener("abort", () => resolve("aborted"), {
      once: true,
    });
  });
  try {
    for (;;) {
      let next: IteratorResult<RuntimeEvent> | "aborted";
      try {
        next = await Promise.race([iterator.next(), aborted]);
      } catch {
        broken = true;
        break;
      }
      if (next === "aborted" || next.done) break;
      const event = next.value;
      if (event.type !== "reasoning") endReasoning();
      if (event.type === "text") {
        text += event.text;
      } else if (event.type === "narration") {
        // Not the answer (INV-06): the trace's, with any text before it.
        if (text.trim() !== "") note("info", text.trim());
        text = "";
        if (event.text.trim() !== "") note("info", event.text.trim());
      } else if (event.type === "reasoning") {
        reasoning ??= {
          id: newId("traceStep"),
          index: state.nextStepIndex(),
          text: "",
          startedAt: now(),
          sent: 0,
        };
        reasoning.text += event.text;
        flushReasoning(false);
      } else if (event.type === "tool_call") {
        // Text before a tool call is narration: the trace's, never the answer.
        if (text.trim() !== "") note("info", text.trim());
        text = "";
        const callId = newId("toolCall") as ToolCallId;
        const tool = runtimeToolName(event.tool);
        const ownFiles = false;
        calls.set(event.id, {
          callId,
          tool,
          source: runtimeSourceOf(event.tool),
          ownFiles,
        });
        put({
          id: newId("traceStep"),
          index: state.nextStepIndex(),
          kind: "tool_call",
          callId,
          tool,
          args: event.args,
          risk: event.risk,
          runtime: runtimeId,
          startedAt: now(),
        });
      } else if (event.type === "tool_result") {
        const call = calls.get(event.id);
        if (!call) continue;
        const { callId, tool, source } = call;
        // Whatever a runtime's tool read is untrusted, and its model has already seen it;
        // only a read or edit of the bot's own files is the owner's, and a call the Hub
        // denied never ran (OB-23).
        if (!call.ownFiles && event.status !== "denied") markTainted([source]);
        const output = untrustedText(event.output, {
          ownerId: userId,
          runId,
          botId: bot.id,
          source: { kind: "tool", tool },
          exposed: true,
        });
        put({
          id: newId("traceStep"),
          index: state.nextStepIndex(),
          kind: "tool_result",
          callId,
          status: event.status,
          output: clip(output, LIMITS.toolOutput),
          truncated: output.length > LIMITS.toolOutput,
          trust: "untrusted",
          source,
          startedAt: now(),
          endedAt: now(),
        });
      } else if (event.type === "usage") {
        usage.inputTokens += event.inputTokens;
        usage.outputTokens += event.outputTokens;
        if (event.cachedInputTokens) {
          usage.cachedInputTokens =
            (usage.cachedInputTokens ?? 0) + event.cachedInputTokens;
        }
      } else if (event.type === "image") {
        // OB-14: an image the runtime made goes into the answer, stored and type-checked
        // by the attachment store like a node's upload; anything that isn't one is dropped.
        const mediaType = attachmentMediaType(event.bytes);
        const save = runtimeOptions.saveImage;
        if (
          save &&
          mediaType?.startsWith("image/") &&
          state.attachments.length < MAX_ATTACHMENTS
        ) {
          try {
            state.attachments.push(
              await save(userId, newId("toolCall") as ToolCallId, {
                bytes: event.bytes,
                mediaType,
              }),
            );
            note("info", "Made an image.");
          } catch (e) {
            logger.warn("a runtime image could not be kept", {
              runId,
              error: errorName(e),
            });
          }
        }
      } else if (event.type === "rate_limit") {
        // DF-35: the adapter keeps it for `usage()`; the run itself goes on. DF-38: a
        // rejected window holds the runtime's next runs until it resets.
        if (event.status === "rejected" && event.resetsAt !== undefined)
          runtimeOptions.limits?.hit(
            runtimeId,
            event.resetsAt,
            brain.accountId,
          );
      } else {
        terminal = event;
        break;
      }
    }
  } finally {
    void Promise.resolve(iterator.return?.()).catch(() => {});
    endReasoning();
    // Kept even when the turn failed: the runtime's session still holds what was said.
    keep(session.resumeId);
    sessionEnded = true;
    mcp.close();
    // A hung runtime must not hold cancellation open, or release its update lease.
    void session.close().then(
      () => {
        release?.();
        if (card && rulesDir) {
          void rm(rulesDir, { recursive: true, force: true }).catch(() => {});
        }
      },
      () => {
        if (card && rulesDir) {
          void rm(rulesDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    );
  }

  if (signal.aborted) return stopped();
  if (!terminal || broken) {
    card?.onModelCall(true);
    return fail("runtime_error", `${runtimeId} ended without finishing`);
  }
  if (terminal.type === "error") {
    card?.onModelCall(true);
    return fail(
      "runtime_error",
      `${runtimeId} failed: ${clip(cleanUntrusted(terminal.message), 500)}`,
    );
  }
  card?.onModelCall(false);
  const answer = text.trim();
  // DF-64b: a turn that handed the conversation on needs no answer of its own; the
  // peer's run answers.
  if (answer === "" && hasQueuedHandoff(runId)) {
    return finish(userId, runId, "succeeded", undefined, usage);
  }
  if (answer === "") {
    return fail("empty_answer", `${runtimeId} ended without an answer`);
  }
  const heldText = held(answer, {
    ownerId: userId,
    runId,
    botId: bot.id,
    source: { kind: "message" },
    exposed: true,
  });
  const finalText = clip(heldText, MESSAGE_TEXT);
  card?.onAnswer(heldText);
  if (delegation) {
    // The report goes to the parent run, never into the chat as a reply (INV-06).
    delegation.report = finalText;
    return finish(userId, runId, "succeeded", undefined, usage);
  }
  const ended = finish(userId, runId, "succeeded", undefined, usage, {
    text: finalText,
    conversationId,
    ...(state.attachments.length
      ? { attachments: state.attachments.slice(0, MAX_ATTACHMENTS) }
      : {}),
  });
  if (ended.status === "succeeded" && options.afterRun && !card) {
    try {
      options.afterRun(userId, bot, ended, finalText);
    } catch (e) {
      logger.warn("an after-run hook failed", {
        runId,
        error: errorName(e),
      });
    }
  }
  return ended;
}
