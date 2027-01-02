/** History loading, attachment-aware user turn rendering, and image budget trimming (H-44, OB-47, OB-62, BE-01). */

import type {
  Attachment,
  AttachmentId,
  BotId,
  ConversationExternalApp,
  ConversationId,
  Message,
  MessageId,
  Run,
  RunId,
  TraceStep,
  TrustSource,
  UserId,
} from "@bokybot/protocol";
import type { AttachmentStore } from "../../attachments/store.ts";
import { MAX_TRANSCRIBE_BYTES } from "../../capabilities/transcribe-limits.ts";
import { scrubDeep } from "../../log.ts";
import {
  DEFAULT_MAX_AUDIO,
  type LlmMessage,
  type LlmToolCall,
  supportsAudioClip,
} from "../../providers/index.ts";
import type { HoldContext } from "../../quarantine/index.ts";
import type { ConversationCompaction, Storage } from "../../storage/index.ts";
import {
  AUDIO_ATTACHMENT_TYPES,
  type AudioAttachmentRouting,
  attachmentSection,
  type LoadedAttachment,
  loadAttachments,
  resolveAudioAttachments,
} from "../attachments.ts";
import { clipForModel, DEFAULT_TOOL_OUTPUT_CHARS } from "../context.ts";
import { appendToolResults } from "../dispatch/messages.ts";
import {
  type FencedToolContent,
  hubAuthored,
  refusal,
} from "../dispatch/tainted.ts";
import {
  cleanUntrusted,
  contentFence,
  fenceUntrusted,
  safeErrorCode,
} from "../untrusted.ts";
import { systemMessageFenceSource } from "./email.ts";

/** Generous byte/char ceiling for cross-turn rehydrated tool outputs before high-water compaction. */
export const DEFAULT_MAX_TOOL_HISTORY_CHARS = 512_000;
const MAX_FAILED_RUNS_REHYDRATED = 2;
const MAX_FAILED_RUN_CHARS = 32_000;

const SAFE_CALL_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

type ToolCallTraceStep = Extract<TraceStep, { kind: "tool_call" }>;
type ToolResultTraceStep = Extract<TraceStep, { kind: "tool_result" }>;

interface RehydratedToolBatch {
  calls: LlmToolCall[];
  results: FencedToolContent[];
  chars: number;
  taintSources: TrustSource[];
}

export interface HistoryMessageAnchor {
  readonly messageId: MessageId;
  readonly rowId: number;
}

export interface HistoryLoaderDeps {
  storage: Pick<Storage, "messages" | "runs"> &
    Partial<Pick<Storage, "traceSteps" | "compactions">>;
  attachments: Pick<AttachmentStore, "read"> | undefined;
  historyLimit: number;
  toolOutputChars?: number;
  maxToolHistoryChars?: number;
  held: (text: string, found: HoldContext) => string;
  scrub?: (text: string) => string;
  waitingMessageIds?: (
    conversationId: ConversationId,
  ) => ReadonlySet<MessageId>;
}

/** B7: fence external app messages so they never read as owner input. */
export const externalAppTurn = (
  app: ConversationExternalApp,
  text: string,
): string =>
  `Sent by the external app ${JSON.stringify(cleanUntrusted(app.name))} (slug: ${app.slug}), not typed by your owner:\n${fenceUntrusted("model", cleanUntrusted(text))}`;

export interface RenderedUserTurn {
  taint: TrustSource[];
  content: string;
  images: { mediaType: string; bytes: Uint8Array; name: string }[];
  audio: { mediaType: string; bytes: Uint8Array; name: string }[];
}

export interface HistoryLoader {
  loadHistory(
    userId: UserId,
    conversationId: ConversationId,
    triggerMessageId?: MessageId,
    excludeMessageIds?: ReadonlySet<MessageId>,
    botId?: BotId,
    audioRouting?: AudioAttachmentRouting,
  ): Promise<{
    messages: LlmMessage[];
    taint: TrustSource[];
    anchors?: Array<HistoryMessageAnchor | undefined>;
    activeCompaction?: ConversationCompaction | undefined;
  }>;
  renderModelUserTurn(
    userId: UserId,
    message: Message,
    found: HoldContext,
    audioRouting?: AudioAttachmentRouting,
  ): Promise<RenderedUserTurn>;
}

const addRunTaint = (
  taint: Set<TrustSource>,
  source: Run | null,
  failClosedMissing: boolean,
): void => {
  if (!source) {
    if (failClosedMissing) taint.add("model");
    return;
  }
  if (!source.tainted) return;
  for (const t of source.taintSources) taint.add(t);
  if (source.taintSources.length === 0) taint.add("model");
};

const imagePartsOf = (loaded: readonly LoadedAttachment[]) =>
  loaded.flatMap((one) =>
    one.kind === "image" && one.bytes
      ? [{ mediaType: one.meta.mediaType, data: one.bytes }]
      : [],
  );

const audioPartsOf = (loaded: readonly LoadedAttachment[]) =>
  loaded.flatMap((one) =>
    one.kind === "audio" && one.bytes
      ? [{ mediaType: one.meta.mediaType, data: one.bytes }]
      : [],
  );

const rehydratedCallId = (
  rawCallId: string,
  runId: RunId,
  stepIdx: number,
  seen: Set<string>,
): string => {
  const base = SAFE_CALL_ID_RE.test(rawCallId)
    ? rawCallId
    : `hist_${contentFence(`${runId}:${stepIdx}:${rawCallId}`)}_${stepIdx}`;
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  const stem = `hist_${contentFence(`${runId}:${stepIdx}:${rawCallId}`)}_${stepIdx}`;
  let candidate = stem;
  let suffix = 1;
  while (seen.has(candidate)) {
    candidate = `${stem}_${suffix++}`;
  }
  seen.add(candidate);
  return candidate;
};

export function createHistoryLoader(deps: HistoryLoaderDeps): HistoryLoader {
  const {
    storage,
    attachments,
    historyLimit,
    toolOutputChars = DEFAULT_TOOL_OUTPUT_CHARS,
    maxToolHistoryChars = DEFAULT_MAX_TOOL_HISTORY_CHARS,
    held,
    scrub = (text: string) => text,
    waitingMessageIds,
  } = deps;

  function formatRehydratedResult(
    userId: UserId,
    conversationId: ConversationId,
    run: Run,
    callStep: ToolCallTraceStep,
    resStep: ToolResultTraceStep,
    callId: string,
  ): { content: FencedToolContent; taintSource?: TrustSource } {
    const trusted = resStep.trust === "trusted";
    const source: TrustSource = resStep.source ?? "model";
    const found: HoldContext = {
      ownerId: userId,
      runId: run.id,
      botId: run.botId,
      conversationId,
      source: {
        kind: "tool",
        tool: callStep.tool,
        ...(resStep.deviceId ? { deviceId: resStep.deviceId } : {}),
      },
    };
    const cleanedOutput = held(cleanUntrusted(resStep.output), found);
    const cleanedErrorMsg =
      resStep.error?.message !== undefined
        ? held(cleanUntrusted(resStep.error.message), found)
        : undefined;
    const forModel = clipForModel(cleanedOutput, toolOutputChars);
    const truncated =
      resStep.truncated || forModel.length < cleanedOutput.length;
    const body =
      !trusted && cleanedErrorMsg
        ? `error: ${cleanUntrusted(cleanedErrorMsg)}\n${forModel}`
        : forModel;
    const fence = contentFence(`${run.id}:${callId}:${source}:${body}`);
    const payload = JSON.stringify({
      status: resStep.status,
      ...(resStep.exitCode !== undefined ? { exitCode: resStep.exitCode } : {}),
      ...(resStep.error
        ? {
            error: {
              code: trusted
                ? resStep.error.code
                : safeErrorCode(resStep.error.code),
            },
          }
        : {}),
      truncated,
      trust: trusted ? "trusted" : "untrusted",
      source,
      output: trusted ? body : fenceUntrusted(source, body, fence),
    });
    return {
      content: hubAuthored(payload),
      ...(trusted ? {} : { taintSource: source }),
    };
  }

  function buildRunToolBatches(
    userId: UserId,
    conversationId: ConversationId,
    run: Run,
    steps: readonly TraceStep[],
    seenCallIds: Set<string>,
    includeUnfinished = false,
  ): RehydratedToolBatch[] {
    const resultsByCallId = new Map<string, ToolResultTraceStep>();
    for (const step of steps) {
      if (step.kind === "tool_result") {
        resultsByCallId.set(step.callId, step);
      }
    }
    const batches: RehydratedToolBatch[] = [];
    let pendingCalls: ToolCallTraceStep[] = [];

    const flush = () => {
      if (pendingCalls.length === 0) return;
      const calls: LlmToolCall[] = [];
      const results: FencedToolContent[] = [];
      const taintSources: TrustSource[] = [];
      let chars = 0;
      for (const callStep of pendingCalls) {
        const resStep = resultsByCallId.get(callStep.callId);
        if (!resStep && !includeUnfinished) continue;
        const callId = rehydratedCallId(
          callStep.callId,
          run.id,
          callStep.index,
          seenCallIds,
        );
        const args = scrubDeep(callStep.args, scrub) as Record<string, unknown>;
        calls.push({ callId, name: callStep.tool, args });
        if (resStep) {
          const formatted = formatRehydratedResult(
            userId,
            conversationId,
            run,
            callStep,
            resStep,
            callId,
          );
          results.push(formatted.content);
          chars +=
            callStep.tool.length +
            JSON.stringify(args).length +
            formatted.content.length;
          if (formatted.taintSource) taintSources.push(formatted.taintSource);
        } else {
          const unknownPayload = hubAuthored(
            JSON.stringify({
              status: "error",
              error: { code: "unknown_outcome" },
              truncated: false,
              trust: "trusted",
              source: "hub",
              output:
                "Outcome unknown: the previous run stopped before this tool call returned. Check current state before retrying.",
            }),
          );
          results.push(unknownPayload);
          chars +=
            callStep.tool.length +
            JSON.stringify(args).length +
            unknownPayload.length;
        }
      }
      pendingCalls = [];
      if (calls.length > 0) {
        batches.push({ calls, results, chars, taintSources });
      }
    };

    // Exclude internal child steps executed inside a parent subagent/handoff call span.
    const nestedRanges: [number, number][] = [];
    for (const step of steps) {
      if (
        step.kind === "tool_call" &&
        (step.tool === "subagent" || step.tool === "handoff")
      ) {
        const res = resultsByCallId.get(step.callId);
        if (res && res.index > step.index) {
          nestedRanges.push([step.index, res.index]);
        }
      }
    }
    const isNestedChild = (idx: number) =>
      nestedRanges.some(([start, end]) => idx > start && idx < end);

    for (const step of steps) {
      if (isNestedChild(step.index)) continue;
      if (step.kind === "tool_call") {
        // Skip native harness runtime calls; include unfinished calls only when requested for failed runs.
        if (
          step.runtime !== undefined ||
          (!includeUnfinished && !resultsByCallId.has(step.callId))
        ) {
          continue;
        }
        pendingCalls.push(step);
      } else if (step.kind === "tool_result" && pendingCalls.length > 0) {
        flush();
      }
    }
    flush();
    return batches;
  }

  function userText(
    userId: UserId,
    message: Message,
    taint: Set<TrustSource>,
    found?: HoldContext,
  ): string {
    const quote = message.replyTo;
    if (!quote) return message.text;
    const original = storage.messages.get(userId, quote.messageId);
    const target =
      original?.conversationId === message.conversationId ? original : null;
    const app =
      target?.role === "user"
        ? storage.messages.externalAppsFor(userId, [target.id]).get(target.id)
        : undefined;
    const source = target?.runId
      ? storage.runs.get(userId, target.runId)
      : null;
    const mail = target?.email?.verified === false || quote.role === "system";
    const unknown = !target || (quote.role === "assistant" && !source);
    if (mail) taint.add("email");
    if (app || unknown) taint.add("model");
    addRunTaint(taint, source, false);
    if (quote.hasAttachments) taint.add("file");

    const safeQuote = held(
      quote.text,
      found ?? { ownerId: userId, source: { kind: "message" }, exposed: true },
    );
    const text = cleanUntrusted(safeQuote);
    const excerpt = app
      ? externalAppTurn(app, text)
      : mail || unknown || source?.tainted
        ? fenceUntrusted(mail ? "email" : "model", text)
        : JSON.stringify(text);
    const label = `[Replying to ${quote.role} message ${quote.messageId}${quote.hasAttachments ? " with attachments" : ""}]`;
    return `${label}\n${excerpt}\n\n${message.text}`;
  }

  const loadImages = async (
    userId: UserId,
    items: readonly Attachment[] | undefined,
  ) => imagePartsOf(await loadAttachments(attachments, userId, items));

  async function loadHistory(
    userId: UserId,
    conversationId: ConversationId,
    triggerMessageId?: MessageId,
    excludeMessageIds?: ReadonlySet<MessageId>,
    botId?: BotId,
    audioRouting?: AudioAttachmentRouting,
  ): Promise<{
    messages: LlmMessage[];
    taint: TrustSource[];
    anchors?: Array<HistoryMessageAnchor | undefined>;
    activeCompaction?: ConversationCompaction | undefined;
  }> {
    const storedCompaction =
      storage.compactions?.get(userId, conversationId) ?? null;
    const restartRowId =
      storage.messages.restartAnchorRowId?.(userId, conversationId) ?? 0;
    const activeCompaction =
      storedCompaction && storedCompaction.upToRowId > restartRowId
        ? storedCompaction
        : undefined;
    const all = storage.messages.historySince(userId, conversationId, {
      limit: historyLimit,
      ...(activeCompaction ? { afterRowId: activeCompaction.upToRowId } : {}),
    });
    // OB-63: omit only user messages still queued in `waiting` to avoid duplicating fast steers.
    const excluded = excludeMessageIds ?? waitingMessageIds?.(conversationId);
    const taint = new Set<TrustSource>();
    if (
      activeCompaction &&
      (activeCompaction.tainted || activeCompaction.taintSources.length > 0)
    ) {
      for (const src of activeCompaction.taintSources) taint.add(src);
      if (activeCompaction.taintSources.length === 0) taint.add("model");
    }
    const messages: LlmMessage[] = [];
    const anchors: Array<HistoryMessageAnchor | undefined> = [];
    const rowIds =
      storage.messages.rowIdsFor?.(
        userId,
        conversationId,
        all.map((m) => m.id),
      ) ?? new Map<MessageId, number>();
    const anchorOf = (m: Message): HistoryMessageAnchor | undefined => {
      const rowId = rowIds.get(m.id);
      return rowId !== undefined ? { messageId: m.id, rowId } : undefined;
    };
    const pushMessage = (
      msg: LlmMessage,
      anchor?: HistoryMessageAnchor,
    ): void => {
      messages.push(msg);
      anchors.push(anchor);
    };
    const padAnchors = (anchor?: HistoryMessageAnchor): void => {
      while (anchors.length < messages.length) anchors.push(anchor);
    };
    const userIds: MessageId[] = [];
    for (const m of all) if (m.role === "user") userIds.push(m.id);
    const fromApps = storage.messages.externalAppsFor(userId, userIds);

    // Preload completed runs and their tool trace steps for cross-turn rehydration.
    const runsByMessage = new Map<MessageId, Run | null>();
    const eligibleRunIds: RunId[] = [];
    const seenEligibleRuns = new Set<RunId>();
    let sawPriorUser = false;
    for (const m of all) {
      if (m.boundary) continue;
      if (m.role === "user" && excluded?.has(m.id)) continue;
      if (m.role === "user" || m.role === "system") {
        sawPriorUser = true;
        continue;
      }
      if (m.role === "assistant" && m.final) {
        const source = m.runId ? storage.runs.get(userId, m.runId) : null;
        runsByMessage.set(m.id, source);
        if (
          sawPriorUser &&
          storage.traceSteps &&
          source &&
          source.conversationId === conversationId &&
          (botId === undefined || source.botId === botId) &&
          !seenEligibleRuns.has(source.id)
        ) {
          seenEligibleRuns.add(source.id);
          eligibleRunIds.push(source.id);
        }
      }
    }

    // Identify up to 2 recent failed/cancelled runs (without a final assistant reply)
    // triggered by user messages in this history slice so the model remembers what it tried
    // AND inherits all taint from those runs BEFORE any content is emitted.
    const answeredRunIds = new Set<RunId>();
    for (const m of all) {
      if (m.role === "assistant" && m.final && m.runId) {
        answeredRunIds.add(m.runId);
      }
    }
    const userMsgIds = new Set<MessageId>();
    for (const m of all) {
      if (
        !m.boundary &&
        m.role === "user" &&
        !excluded?.has(m.id) &&
        m.id !== triggerMessageId
      ) {
        userMsgIds.add(m.id);
      }
    }
    const failedRunsByTrigger = new Map<MessageId, Run[]>();
    const failedRunIds: RunId[] = [];
    if (
      storage.traceSteps &&
      userMsgIds.size > 0 &&
      typeof storage.runs.list === "function"
    ) {
      const convRuns = storage.runs.list(userId, {
        conversationId,
        limit: 20,
      });
      // Walk newest-first; stop at the first succeeded run with a final reply, or after cap.
      const sortedDesc = [...convRuns].sort(
        (a, b) => b.startedAt - a.startedAt,
      );
      const picked: Run[] = [];
      for (const r of sortedDesc) {
        if (r.conversationId !== conversationId) continue;
        if (botId !== undefined && r.botId !== botId) continue;
        if (r.status === "succeeded" && answeredRunIds.has(r.id)) break;
        if (
          (r.status === "failed" || r.status === "cancelled") &&
          !answeredRunIds.has(r.id) &&
          r.triggerMessageId &&
          userMsgIds.has(r.triggerMessageId)
        ) {
          picked.push(r);
          if (picked.length >= MAX_FAILED_RUNS_REHYDRATED) break;
        }
      }
      for (const r of picked.reverse()) {
        const trig = r.triggerMessageId;
        if (!trig) continue;
        const list = failedRunsByTrigger.get(trig) ?? [];
        list.push(r);
        failedRunsByTrigger.set(trig, list);
        failedRunIds.push(r.id);
        if (!seenEligibleRuns.has(r.id)) {
          seenEligibleRuns.add(r.id);
          eligibleRunIds.push(r.id);
        }
      }
    }

    const toolStepsByRun = new Map<RunId, TraceStep[]>();
    if (storage.traceSteps && eligibleRunIds.length > 0) {
      if (typeof storage.traceSteps.listToolStepsForRuns === "function") {
        for (const [rid, list] of storage.traceSteps.listToolStepsForRuns(
          userId,
          eligibleRunIds,
        )) {
          toolStepsByRun.set(rid, list);
        }
      } else {
        for (const rid of eligibleRunIds) {
          toolStepsByRun.set(rid, storage.traceSteps.listForRun(userId, rid));
        }
      }
    }

    // Build deterministic tool batches per run and enforce total char ceiling (newest runs kept).
    const seenCallIds = new Set<string>();
    const batchesByRun = new Map<
      RunId,
      { batches: RehydratedToolBatch[]; totalChars: number }
    >();
    const failedRunIdSet = new Set(failedRunIds);
    for (const m of all) {
      if (m.boundary || m.role !== "assistant" || !m.final || !m.runId)
        continue;
      const source = runsByMessage.get(m.id);
      if (!source || batchesByRun.has(source.id)) continue;
      const steps = toolStepsByRun.get(source.id);
      if (!steps?.length) continue;
      const batches = buildRunToolBatches(
        userId,
        conversationId,
        source,
        steps,
        seenCallIds,
      );
      if (batches.length === 0) continue;
      let totalChars = 0;
      for (const b of batches) totalChars += b.chars;
      batchesByRun.set(source.id, { batches, totalChars });
    }
    for (const runList of failedRunsByTrigger.values()) {
      for (const failedRun of runList) {
        if (batchesByRun.has(failedRun.id)) continue;
        // STRICT TAINT-FIRST INVARIANT: merge failed-run taint BEFORE building/rendering batches.
        addRunTaint(taint, failedRun, true);
        const steps = toolStepsByRun.get(failedRun.id);
        if (!steps?.length) continue;
        const rawBatches = buildRunToolBatches(
          userId,
          conversationId,
          failedRun,
          steps,
          seenCallIds,
          true,
        );
        if (rawBatches.length === 0) continue;
        // Merge all batch-level taint before applying any per-run character cap.
        for (const b of rawBatches) {
          for (const t of b.taintSources) taint.add(t);
        }
        // Keep newest batches within MAX_FAILED_RUN_CHARS so long failed runs stay bounded.
        const keptBatches: RehydratedToolBatch[] = [];
        let keptChars = 0;
        for (let i = rawBatches.length - 1; i >= 0; i--) {
          const b = rawBatches[i];
          if (!b) continue;
          if (
            keptBatches.length > 0 &&
            keptChars + b.chars > MAX_FAILED_RUN_CHARS
          ) {
            break;
          }
          keptBatches.unshift(b);
          keptChars += b.chars;
        }
        batchesByRun.set(failedRun.id, {
          batches: keptBatches,
          totalChars: keptChars,
        });
      }
    }

    const includedToolRuns = new Set<RunId>();
    let budgetLeft = maxToolHistoryChars;
    for (let i = eligibleRunIds.length - 1; i >= 0; i--) {
      const rid = eligibleRunIds[i];
      if (!rid) continue;
      const entry = batchesByRun.get(rid);
      if (!entry) continue;
      if (entry.totalChars > budgetLeft && !failedRunIdSet.has(rid)) break;
      if (entry.totalChars <= budgetLeft) {
        includedToolRuns.add(rid);
        budgetLeft -= entry.totalChars;
      }
    }

    // Precompute newest-first native audio load budget so old history audio files are never read from disk.
    const eligibleHistoryAudioIds = new Set<AttachmentId>();
    if (audioRouting?.capability.supported) {
      let room = DEFAULT_MAX_AUDIO;
      for (let i = all.length - 1; i >= 0 && room > 0; i--) {
        const m = all[i];
        if (!m || m.boundary || m.role !== "user" || excluded?.has(m.id))
          continue;
        if (m.id === triggerMessageId) {
          // Reserve slots for the trigger message's own audio attachments first.
          for (const a of m.attachments ?? []) {
            if (
              room > 0 &&
              AUDIO_ATTACHMENT_TYPES.has(a.mediaType) &&
              supportsAudioClip(audioRouting.capability, a.mediaType, a.size)
            ) {
              room--;
            }
          }
          continue;
        }
        for (const a of [...(m.attachments ?? [])].reverse()) {
          if (room <= 0) break;
          if (
            AUDIO_ATTACHMENT_TYPES.has(a.mediaType) &&
            supportsAudioClip(audioRouting.capability, a.mediaType, a.size)
          ) {
            eligibleHistoryAudioIds.add(a.id);
            room--;
          }
        }
      }
    }

    const emittedToolRuns = new Set<RunId>();

    for (const m of all) {
      if (m.boundary) continue;
      if (m.role === "user" && excluded?.has(m.id)) continue;
      const anchor = anchorOf(m);
      if (m.role === "system") {
        // Unlabelled/missing source run fails closed as `model` taint (INV-15).
        const source = m.runId ? storage.runs.get(userId, m.runId) : null;
        addRunTaint(taint, source, true);
        pushMessage(
          {
            role: "user",
            content: fenceUntrusted(
              systemMessageFenceSource(m),
              cleanUntrusted(m.text),
            ),
          },
          anchor,
        );
        continue;
      }
      const carriesFiles = (m.attachments?.length ?? 0) > 0;
      if (m.role === "user") {
        if (carriesFiles) taint.add("file");
        const fromApp = fromApps.get(m.id);
        if (fromApp) {
          taint.add("model");
          pushMessage(
            {
              role: "user",
              content: externalAppTurn(fromApp, m.text),
            },
            anchor,
          );
          continue;
        }
        const text = userText(userId, m, taint);
        if (m.id === triggerMessageId) {
          pushMessage({ role: "user", content: text }, anchor);
          continue;
        }
        const loaded = carriesFiles
          ? await loadAttachments(attachments, userId, m.attachments, {
              shouldLoadAudio: (meta) => eligibleHistoryAudioIds.has(meta.id),
            })
          : [];
        if (carriesFiles) {
          await resolveAudioAttachments(loaded, userId, audioRouting, {
            full: false,
            hold: (raw) =>
              held(raw, {
                ownerId: userId,
                source: { kind: "message" },
                exposed: true,
              }),
          });
        }
        const section = carriesFiles
          ? attachmentSection(loaded, { full: false })
          : "";
        const images = carriesFiles ? imagePartsOf(loaded) : [];
        const audio = carriesFiles ? audioPartsOf(loaded) : [];
        pushMessage(
          {
            role: "user",
            content: section ? `${text}\n\n${section}` : text,
            ...(images.length > 0 ? { images } : {}),
            ...(audio.length > 0 ? { audio } : {}),
          },
          anchor,
        );
        const failedForMsg = failedRunsByTrigger.get(m.id);
        if (failedForMsg) {
          for (const failedRun of failedForMsg) {
            if (emittedToolRuns.has(failedRun.id)) continue;
            const runBatches = batchesByRun.get(failedRun.id);
            if (!runBatches || !includedToolRuns.has(failedRun.id)) continue;
            emittedToolRuns.add(failedRun.id);
            for (const batch of runBatches.batches) {
              pushMessage(
                {
                  role: "assistant",
                  content: "",
                  toolCalls: batch.calls,
                },
                anchor,
              );
              appendToolResults(messages, batch.calls, batch.results, {
                scrub,
                missing: () =>
                  refusal("missing_result", "tool result unavailable"),
              });
              padAnchors(anchor);
            }
            const safeReason = safeErrorCode(
              failedRun.error?.code ?? failedRun.status,
            );
            pushMessage(
              {
                role: "assistant",
                content: `[Previous attempt stopped (${safeReason}) after executing the tool calls above; no final answer was sent to the user.]`,
              },
              anchor,
            );
          }
        }
        continue;
      }
      if (m.role === "assistant" && m.final) {
        const source = runsByMessage.has(m.id)
          ? (runsByMessage.get(m.id) ?? null)
          : m.runId
            ? storage.runs.get(userId, m.runId)
            : null;
        addRunTaint(taint, source, false);
        const runBatches = source ? batchesByRun.get(source.id) : undefined;
        if (source && runBatches) {
          for (const batch of runBatches.batches) {
            for (const t of batch.taintSources) taint.add(t);
          }
          if (
            includedToolRuns.has(source.id) &&
            !emittedToolRuns.has(source.id)
          ) {
            emittedToolRuns.add(source.id);
            for (const batch of runBatches.batches) {
              pushMessage(
                {
                  role: "assistant",
                  content: "",
                  toolCalls: batch.calls,
                },
                anchor,
              );
              appendToolResults(messages, batch.calls, batch.results, {
                scrub,
                missing: () =>
                  refusal("missing_result", "tool result unavailable"),
              });
              padAnchors(anchor);
            }
          }
        }
        const images = carriesFiles
          ? await loadImages(userId, m.attachments)
          : [];
        pushMessage(
          {
            role: "assistant",
            content: m.text,
            ...(images.length > 0 ? { images } : {}),
          },
          anchor,
        );
      }
    }
    return {
      messages,
      taint: [...taint],
      anchors,
      ...(activeCompaction ? { activeCompaction } : {}),
    };
  }

  async function renderModelUserTurn(
    userId: UserId,
    message: Message,
    found: HoldContext,
    audioRouting?: AudioAttachmentRouting,
  ): Promise<RenderedUserTurn> {
    const fromApp = storage.messages
      .externalAppsFor(userId, [message.id])
      .get(message.id);
    if (fromApp) {
      return {
        content: externalAppTurn(fromApp, message.text),
        images: [],
        audio: [],
        taint: ["model"],
      };
    }
    const taint = new Set<TrustSource>();
    const text = userText(userId, message, taint, found);
    if (!message.attachments?.length) {
      return { content: text, images: [], audio: [], taint: [...taint] };
    }
    taint.add("file");
    const cap = audioRouting?.capability;
    let nativeBudget = cap?.supported ? DEFAULT_MAX_AUDIO : 0;
    const eligibleNativeIds = new Set<AttachmentId>();
    for (const a of message.attachments) {
      if (
        nativeBudget > 0 &&
        AUDIO_ATTACHMENT_TYPES.has(a.mediaType) &&
        supportsAudioClip(cap, a.mediaType, a.size)
      ) {
        eligibleNativeIds.add(a.id);
        nativeBudget--;
      }
    }
    const loaded = await loadAttachments(
      attachments,
      userId,
      message.attachments,
      {
        shouldLoadAudio: (meta) => {
          if (eligibleNativeIds.has(meta.id)) return true;
          if (
            audioRouting?.alreadyTranscribed ||
            audioRouting?.isInlinedTranscript?.(userId, meta.id)
          ) {
            return false;
          }
          if (audioRouting?.cachedTranscript?.(userId, meta.id)) return false;
          return (
            audioRouting?.transcribe !== undefined &&
            meta.size <= MAX_TRANSCRIBE_BYTES
          );
        },
      },
    );
    // H-64/SEC-23: hold & scrub uploaded text before fencing.
    for (const one of loaded) {
      if (one.kind === "text" && one.text !== undefined) {
        one.text = held(one.text, found);
      }
    }
    await resolveAudioAttachments(loaded, userId, audioRouting, {
      full: true,
      hold: (raw) => held(raw, found),
    });
    const section = attachmentSection(loaded, { full: true });
    const images = loaded.flatMap((one) =>
      one.kind === "image" && one.bytes
        ? [
            {
              mediaType: one.meta.mediaType,
              bytes: one.bytes,
              name: one.meta.name ?? "image",
            },
          ]
        : [],
    );
    const audio = loaded.flatMap((one) =>
      one.kind === "audio" && one.bytes
        ? [
            {
              mediaType: one.meta.mediaType,
              bytes: one.bytes,
              name: one.meta.name ?? "audio",
            },
          ]
        : [],
    );
    return {
      taint: [...taint],
      content: section ? `${text}\n\n${section}` : text,
      images,
      audio,
    };
  }

  return { loadHistory, renderModelUserTurn };
}

/** H-44/OB-47: keep at most `max` images, dropping oldest first. */
export function trimImages(messages: LlmMessage[], max: number): void {
  let kept = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || (m.role !== "user" && m.role !== "assistant") || !m.images)
      continue;
    if (kept >= max) {
      messages[i] = { ...m, images: [] };
      continue;
    }
    const room = Math.max(0, max - kept);
    kept += Math.min(m.images.length, room);
    if (m.images.length > room)
      messages[i] = { ...m, images: m.images.slice(-room) };
  }
}

/** Keep at most `max` inline audio clips across conversation history, dropping oldest first. */
export function trimAudio(messages: LlmMessage[], max: number): void {
  let kept = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user" || !m.audio) continue;
    if (kept >= max) {
      messages[i] = { ...m, audio: [] };
      continue;
    }
    const room = Math.max(0, max - kept);
    kept += Math.min(m.audio.length, room);
    if (m.audio.length > room)
      messages[i] = { ...m, audio: m.audio.slice(-room) };
  }
}
