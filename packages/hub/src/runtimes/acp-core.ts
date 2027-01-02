/** Shared ACP protocol schemas, JSON-RPC connection, model extraction, and turn/prompt helpers. */
import { type Risk, sanitizeUpstreamModelId } from "@bokybot/protocol";
import { z } from "zod";
import { sanitizeUploadName } from "../attachments/store.ts";
import {
  DEFAULT_MAX_AUDIO,
  STDIO_MAX_NATIVE_AUDIO_BYTES,
} from "../providers/audio.ts";
import {
  type createEventQueue,
  createJsonRpcPeer,
  formatHandoff,
  isRecord,
} from "./stdio-rpc.ts";
import type { RuntimeEvent, RuntimeModel, TurnInput } from "./types.ts";

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_AUTH_REQUIRED = -32000;
const OUTPUT_LIMIT = 16_000;

/** One stdio child: newline-delimited JSON out, lines in. */
export interface AcpTransport {
  write(line: string): void;
  readonly lines: AsyncIterable<string>;
  close(): void | Promise<void>;
}
export type AcpSpawn = (command: {
  path: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}) => AcpTransport;

const Id = z.union([z.string().max(256), z.number()]);
const AcpErrorPayload = z.object({
  code: z.number(),
  message: z.string().max(4000).optional().catch(undefined),
  data: z.unknown().optional(),
});
export type AcpErrorPayload = z.infer<typeof AcpErrorPayload>;

export const AcpFrame = z.object({
  jsonrpc: z.literal("2.0"),
  id: Id.nullable().optional(),
  method: z.string().max(100).optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: AcpErrorPayload.optional(),
});

export const AcpInit = z.object({
  protocolVersion: z.number(),
  agentCapabilities: z
    .object({
      loadSession: z.boolean().optional(),
      promptCapabilities: z
        .object({
          image: z.boolean().optional(),
          audio: z.boolean().optional(),
        })
        .optional(),
      sessionCapabilities: z
        .object({ additionalDirectories: z.unknown().optional() })
        .optional(),
    })
    .optional(),
  authMethods: z
    .array(z.object({ id: z.string().min(1).max(128) }))
    .max(32)
    .optional(),
});

export const AcpModels = z
  .object({
    currentModelId: z.string().min(1).max(128).optional(),
    availableModels: z
      .array(
        z.object({
          modelId: z.string().min(1).max(128),
          name: z.string().max(128).optional(),
        }),
      )
      .max(256),
  })
  .nullable()
  .optional();

const Choice = z.object({
  value: z.string().min(1).max(128),
  name: z.string().max(128).optional(),
});
const ConfigOption = z.object({
  id: z.string().min(1).max(128),
  category: z.string().max(64).nullable().optional(),
  currentValue: z.unknown().optional(),
  options: z
    .array(
      z.union([
        Choice,
        z.object({ options: z.array(Choice).max(256) }).loose(),
      ]),
    )
    .max(256)
    .optional(),
});
export const AcpConfigOptions = z
  .array(ConfigOption)
  .max(64)
  .nullable()
  .optional()
  .catch(undefined);
export type AcpConfigOptions = z.infer<typeof AcpConfigOptions>;

export const AcpOpened = z
  .object({ models: AcpModels, configOptions: AcpConfigOptions })
  .nullable();
export const AcpCreated = z.object({
  sessionId: z.string().min(1).max(256),
  models: AcpModels,
  configOptions: AcpConfigOptions,
});
export const AcpConfigured = z
  .object({ configOptions: AcpConfigOptions })
  .nullable();
export const AcpPrompted = z.object({
  stopReason: z.string().max(64),
  model: z.string().max(256).optional(),
  modelId: z.string().max(256).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cachedReadTokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

/** Extracts a sanitized upstream model ID from an ACP response/update payload if present. */
export function extractAcpReportedModel(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const meta = isRecord(payload._meta) ? payload._meta : undefined;
  return (
    sanitizeUpstreamModelId(payload.model) ??
    sanitizeUpstreamModelId(payload.modelId) ??
    sanitizeUpstreamModelId(payload.currentModelId) ??
    sanitizeUpstreamModelId(meta?.model) ??
    sanitizeUpstreamModelId(meta?.modelId)
  );
}
export const AcpToolCall = z.object({
  toolCallId: z.string().min(1).max(256),
  title: z.string().max(1000).nullable().optional(),
  kind: z.string().max(32).nullable().optional(),
  status: z.string().max(32).nullable().optional(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  content: z.array(z.unknown()).max(256).nullable().optional(),
  locations: z
    .array(z.object({ path: z.string().max(4096) }))
    .max(64)
    .nullable()
    .optional(),
});
export type AcpToolCall = z.infer<typeof AcpToolCall>;

export const AcpUpdate = z.object({
  sessionId: z.string().max(256),
  update: z.looseObject({ sessionUpdate: z.string().max(64) }),
});
export const AcpChunk = z.object({
  content: z.object({ type: z.string(), text: z.string().optional() }),
});
export const AcpPermission = z.object({
  sessionId: z.string().max(256),
  toolCall: AcpToolCall,
  options: z
    .array(
      z.object({
        optionId: z.string().min(1).max(256),
        kind: z.string().max(32),
      }),
    )
    .max(16),
});
const TextPart = z.object({
  type: z.literal("content"),
  content: z.object({ type: z.literal("text"), text: z.string() }),
});
const DiffPart = z.object({
  type: z.literal("diff"),
  path: z.string().max(4096),
});

/** Unknown ACP tool kinds ask as `exec`: risk lowers only for known kinds. */
const KINDS: Record<string, { tool: string; risk: Risk }> = {
  read: { tool: "read", risk: "read" },
  search: { tool: "glob", risk: "read" },
  think: { tool: "think", risk: "read" },
  edit: { tool: "edit", risk: "write" },
  move: { tool: "move", risk: "write" },
  switch_mode: { tool: "switch_mode", risk: "write" },
  delete: { tool: "delete", risk: "destructive" },
  execute: { tool: "shell", risk: "exec" },
  fetch: { tool: "fetch", risk: "exec" },
};
export const acpToolKind = (call: AcpToolCall) =>
  KINDS[call.kind ?? ""] ?? { tool: "other", risk: "exec" as const };

const contentParts = (content: AcpToolCall["content"], diffPrefix = "") =>
  (content ?? []).flatMap((c) => {
    const t = TextPart.safeParse(c);
    if (t.success) return [t.data.content.text];
    const d = DiffPart.safeParse(c);
    return d.success ? [`${diffPrefix}${d.data.path}`] : [];
  });

export const acpToolArgs = (call: AcpToolCall): Record<string, unknown> => {
  const paths = (call.locations ?? []).map((l) => l.path);
  const where = paths.length ? { locations: paths } : {};
  const raw = call.rawInput;
  if (raw && typeof raw === "object" && Object.keys(raw).length) {
    if (Array.isArray(raw)) return { input: raw, ...where };
    const record = raw as Record<string, unknown>;
    const unknownKind = !(call.kind && call.kind in KINDS);
    const keepTitle =
      unknownKind &&
      typeof call.title === "string" &&
      call.title.trim().length > 0 &&
      !("title" in record);
    return {
      ...(keepTitle ? { title: call.title } : {}),
      ...record,
      ...where,
    };
  }
  // INV-11: Gemini CLI asks without rawInput; pass title/content so policy sees arguments.
  const details = contentParts(call.content);
  return {
    ...(call.title ? { title: call.title } : {}),
    ...(details.length ? { details } : {}),
    ...where,
  };
};

export const acpToolOutput = (call: AcpToolCall): string => {
  const parts = contentParts(call.content, "edited ");
  if (parts.length) return parts.join("\n").slice(0, OUTPUT_LIMIT);
  if (call.rawOutput === undefined) return "";
  try {
    return JSON.stringify(call.rawOutput).slice(0, OUTPUT_LIMIT);
  } catch {
    return "";
  }
};

export const flattenChoices = (
  option: z.infer<typeof ConfigOption> | undefined,
): z.infer<typeof Choice>[] =>
  (option?.options ?? []).flatMap((o) =>
    "value" in o ? [o as z.infer<typeof Choice>] : o.options,
  );

export const acpModelOption = (config: AcpConfigOptions) =>
  config?.find((o) => o.category === "model" || o.id === "model");

export const acpThoughtOption = (config: AcpConfigOptions) =>
  config?.find((o) => o.category === "thought_level");

export function extractAcpModels(
  config: AcpConfigOptions,
  offered: z.infer<typeof AcpModels>,
  knownReasoning?: Map<string, string[]>,
): RuntimeModel[] {
  const mOpt = acpModelOption(config);
  const tOpt = acpThoughtOption(config);
  const levels = flattenChoices(tOpt).map((c) => c.value);
  const current =
    typeof mOpt?.currentValue === "string" ? mOpt.currentValue : undefined;
  if (knownReasoning && current && mOpt) knownReasoning.set(current, levels);
  const choices = flattenChoices(mOpt);
  if (choices.length)
    return choices.map((c) => ({
      id: c.value,
      ...(c.name ? { label: c.name } : {}),
      reasoning: [...(knownReasoning?.get(c.value) ?? [])],
    }));
  if (offered)
    return offered.availableModels.map((m) => ({
      id: m.modelId,
      ...(m.name ? { label: m.name } : {}),
      reasoning: [...(knownReasoning?.get(m.modelId) ?? [])],
    }));
  return [];
}

/** Untrusted agent error payload; text is kept only for fixed-message classification (OB-73). */
export class AcpRpcError extends Error {
  constructor(
    readonly code: number,
    readonly detail?: AcpErrorPayload,
    message = "acp request failed",
  ) {
    super(message);
  }
}

export function connectAcp(
  transport: AcpTransport,
  serve: {
    request(method: string, params: unknown): Promise<unknown>;
    notify(method: string, params: unknown): void;
  },
  options?: {
    exitedMessage?: string;
    abortedMessage?: string;
    makeError?: (error: unknown) => Error;
  },
) {
  return createJsonRpcPeer(transport, serve, {
    jsonrpc2: true,
    exitedMessage: options?.exitedMessage ?? "acp agent exited",
    abortedMessage: options?.abortedMessage ?? "acp request aborted",
    parseFrame: (raw) => AcpFrame.parse(raw),
    makeError:
      options?.makeError ??
      ((err) => {
        const parsed = err as AcpErrorPayload;
        return new AcpRpcError(parsed.code, parsed);
      }),
  });
}
export type AcpRpc = ReturnType<typeof connectAcp>;

export interface AcpTurnState {
  push(event: RuntimeEvent): void;
  signal: AbortSignal;
  calls: Map<string, AcpToolCall>;
  reported: Set<string>;
  denied: Set<string>;
}

const TERMINAL_TOOL_STATUS = new Set([
  "completed",
  "failed",
  "cancelled",
  "canceled",
]);

export function reportAcpToolCall(
  state: AcpTurnState,
  call: AcpToolCall,
  onFirstSeen?: () => void,
): void {
  const known = state.calls.get(call.toolCallId);
  const merged = { ...known, ...call };
  state.calls.set(call.toolCallId, merged);
  if (!known) {
    onFirstSeen?.();
    const { tool, risk } = acpToolKind(merged);
    state.push({
      type: "tool_call",
      id: merged.toolCallId,
      tool,
      args: acpToolArgs(merged),
      risk,
    });
  }
  if (
    merged.status &&
    TERMINAL_TOOL_STATUS.has(merged.status) &&
    !state.reported.has(merged.toolCallId)
  ) {
    state.reported.add(merged.toolCallId);
    state.push({
      type: "tool_result",
      id: merged.toolCallId,
      status: state.denied.has(merged.toolCallId)
        ? "denied"
        : merged.status === "completed"
          ? "ok"
          : "error",
      output: acpToolOutput(merged),
    });
  }
}

export function createAcpHandlers<T extends AcpTurnState>(ctx: {
  getSessionId: () => string;
  getTurn: () => T | undefined;
  ignorePermission?: (call: AcpToolCall) => boolean;
  onConfigUpdate?: (config: AcpConfigOptions) => void;
  onModelUpdate?: (model: string) => void;
  onTextChunk?: (turn: T, kind: "text" | "reasoning", text: string) => void;
  onFirstToolCall?: (turn: T) => void;
}) {
  return {
    async request(method: string, params: unknown) {
      if (method !== "session/request_permission")
        throw new Error("unsupported");
      const cancelled = { outcome: { outcome: "cancelled" } };
      const ask = Permission_parse(params);
      const current = ctx.getTurn();
      if (!ask || ask.sessionId !== ctx.getSessionId() || !current)
        return cancelled;
      if (ctx.ignorePermission?.(ask.toolCall)) return cancelled;
      reportAcpToolCall(
        current,
        ask.toolCall,
        ctx.onFirstToolCall ? () => ctx.onFirstToolCall?.(current) : undefined,
      );
      if (current.signal.aborted) return cancelled;
      const call = current.calls.get(ask.toolCall.toolCallId) ?? ask.toolCall;
      const pick = (k: string) =>
        ask.options.find((o) => o.kind === k)?.optionId;
      const optionId = pick("allow_once") ?? pick("allow_always");
      if (!optionId) current.denied.add(call.toolCallId);
      return optionId
        ? { outcome: { outcome: "selected", optionId } }
        : cancelled;
    },
    notify(method: string, params: unknown) {
      if (method !== "session/update") return;
      const update = AcpUpdate.safeParse(params);
      if (!update.success || update.data.sessionId !== ctx.getSessionId())
        return;
      const u = update.data.update;
      if (u.sessionUpdate === "config_option_update") {
        const parsed = AcpConfigOptions.safeParse(
          isRecord(u) ? u.configOptions : undefined,
        );
        if (parsed.success && parsed.data) {
          ctx.onConfigUpdate?.(parsed.data);
          const mOpt = acpModelOption(parsed.data);
          const reported = sanitizeUpstreamModelId(mOpt?.currentValue);
          if (reported) ctx.onModelUpdate?.(reported);
        }
        return;
      }
      const reportedModel = extractAcpReportedModel(u);
      if (reportedModel) ctx.onModelUpdate?.(reportedModel);
      const current = ctx.getTurn();
      if (!current) return;
      if (
        u.sessionUpdate === "agent_message_chunk" ||
        u.sessionUpdate === "agent_thought_chunk"
      ) {
        const chunk = AcpChunk.safeParse(u);
        const text = chunk.success ? chunk.data.content.text : undefined;
        if (text) {
          const kind =
            u.sessionUpdate === "agent_message_chunk" ? "text" : "reasoning";
          if (ctx.onTextChunk) ctx.onTextChunk(current, kind, text);
          else current.push({ type: kind, text });
        }
      } else if (
        u.sessionUpdate === "tool_call" ||
        u.sessionUpdate === "tool_call_update"
      ) {
        const call = AcpToolCall.safeParse(u);
        if (call.success)
          reportAcpToolCall(
            current,
            call.data,
            ctx.onFirstToolCall
              ? () => ctx.onFirstToolCall?.(current)
              : undefined,
          );
      }
    },
  };
}

const Permission_parse = (params: unknown) => {
  const parsed = AcpPermission.safeParse(params);
  return parsed.success ? parsed.data : null;
};

export type AcpPromptItem = {
  type: string;
  text?: string;
  mimeType?: string;
  data?: string;
};

export function buildAcpPrompt(options: {
  text: string;
  images?: TurnInput["images"];
  takesImages: boolean;
  supportedTypes: ReadonlySet<string>;
  audio?: TurnInput["audio"];
  takesAudio?: boolean;
  supportedAudioTypes?: ReadonlySet<string>;
  maxAudioBytes?: number;
  maxAudioClips?: number;
  instructions?: string;
  handoff?: string;
  stripFence?: boolean;
  fenceHandoff?: boolean;
  handoffSep?: string;
  prepareImage?: (
    image: NonNullable<TurnInput["images"]>[number],
  ) => Uint8Array | null;
  unreadableNote?: (name?: string) => string;
}): AcpPromptItem[] {
  const preamble: string[] = [];
  if (options.instructions)
    preamble.push(
      `Hub instructions for this conversation (they replace any earlier ones):\n\n${options.instructions}`,
    );
  if (options.handoff)
    preamble.push(
      formatHandoff(options.handoff, {
        stripFence: options.stripFence ?? false,
        fence: options.fenceHandoff ?? true,
        ...(options.handoffSep ? { sep: options.handoffSep } : {}),
      }),
    );
  const items: AcpPromptItem[] = [
    ...preamble.map((text) => ({ type: "text", text })),
    { type: "text", text: options.text },
  ];
  for (const image of options.images ?? []) {
    if (options.takesImages && options.supportedTypes.has(image.mediaType)) {
      const bytes = options.prepareImage
        ? options.prepareImage(image)
        : image.bytes;
      if (bytes === null) {
        items.push({
          type: "text",
          text:
            options.unreadableNote?.(image.name) ??
            `[An attached image "${image.name}" but this agent cannot view images.]`,
        });
      } else {
        items.push({
          type: "image",
          mimeType: image.mediaType,
          data: Buffer.from(bytes).toString("base64"),
        });
      }
    } else {
      items.push({
        type: "text",
        text: `[An attached image "${image.name}" but this agent cannot view images.]`,
      });
    }
  }
  const maxAudioBytes = options.maxAudioBytes ?? STDIO_MAX_NATIVE_AUDIO_BYTES;
  const maxAudioClips = options.maxAudioClips ?? DEFAULT_MAX_AUDIO;
  let audioSent = 0;
  for (const clip of options.audio ?? []) {
    const safeName = sanitizeUploadName(clip.name);
    if (
      options.takesAudio &&
      options.supportedAudioTypes?.has(clip.mediaType) &&
      clip.bytes.byteLength > 0 &&
      clip.bytes.byteLength <= maxAudioBytes &&
      audioSent < maxAudioClips
    ) {
      audioSent++;
      items.push({
        type: "audio",
        mimeType: clip.mediaType,
        data: Buffer.from(
          clip.bytes.buffer,
          clip.bytes.byteOffset,
          clip.bytes.byteLength,
        ).toString("base64"),
      });
    } else {
      items.push({
        type: "text",
        text: `[An attached audio clip "${safeName}" could not be sent natively to this agent.]`,
      });
    }
  }
  return items;
}

export async function* drainAcpTurn(
  queue: ReturnType<typeof createEventQueue<RuntimeEvent>>,
  signal: AbortSignal,
  onFinally: () => void,
): AsyncGenerator<RuntimeEvent> {
  try {
    for (;;) {
      const event = queue.shift();
      if (event) {
        yield event;
        if (event.type === "done" || event.type === "error") return;
      } else if (signal.aborted) {
        return;
      } else {
        await queue.wait();
      }
    }
  } finally {
    onFinally();
  }
}

export const acpMcpEntry = (mcp: {
  command: string;
  args: string[];
  env: Record<string, string>;
}) => ({
  name: "boky",
  command: mcp.command,
  args: mcp.args,
  env: Object.entries(mcp.env).map(([name, value]) => ({ name, value })),
});
