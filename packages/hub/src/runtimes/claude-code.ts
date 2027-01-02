/**
 * DF-35: Claude Code brain via `@anthropic-ai/claude-agent-sdk` (lazy-imported on first
 * session/probe so Hub startup avoids ~192 ms SDK load cost).
 * Invariants: scrubbed env (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`), no `@file` mentions,
 * rules loaded from Hub's `cwd/CLAUDE.md` (OB-98), owner-only experimental gate.
 */
import { spawn as spawnChild } from "node:child_process";
import type {
  EffortLevel,
  Options,
  PermissionMode,
  Query,
  SDKMessage,
  SDKUserMessage,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type BotId,
  type Risk,
  sanitizeUpstreamModelId,
} from "@bokybot/protocol";
import { hubChildEnv } from "../child-env.ts";
import type { Logger } from "../log.ts";
import { NO_AUDIO_INPUT } from "../providers/audio.ts";
import { accountDirs, checkedAccountHome } from "./account-home.ts";
import type { AccountIsolation } from "./account-isolation.ts";
import { discoveryShapes } from "./mcp.ts";
import { ancestorRulesFiles } from "./rules.ts";
import {
  asRecord,
  createEventQueue,
  filterRasterImages,
  formatHandoff,
  guardHarnessSession,
  semverAtLeast,
} from "./stdio-rpc.ts";
import {
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeInstall,
  RuntimeRefused,
  type RuntimeUsage,
  type SessionSpec,
  type TurnInput,
} from "./types.ts";

let sdkPromise:
  | Promise<typeof import("@anthropic-ai/claude-agent-sdk")>
  | undefined;
const loadSdk = () => {
  sdkPromise ??= import("@anthropic-ai/claude-agent-sdk");
  return sdkPromise;
};

export type ClaudeQuery = AsyncIterable<SDKMessage> &
  Pick<
    Query,
    | "interrupt"
    | "setModel"
    | "applyFlagSettings"
    | "supportedModels"
    | "accountInfo"
    | "close"
  >;
export type ClaudeQueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => ClaudeQuery;

export type ClaudeAuthMode =
  | { mode: "subscription" }
  | { mode: "api-key"; apiKey?: string };

export const CLAUDE_BWRAP_MISSING_REASON =
  "Claude Code needs bubblewrap (bwrap) on Linux for subprocess env scrubbing; install with: sudo apt install bubblewrap (or sudo dnf install bubblewrap)";

export function findClaudeBwrap(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const child = hubChildEnv(env);
  const path = child.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  return Bun.which("bwrap", { PATH: path }) ?? undefined;
}

export const DEFAULT_CLAUDE_CLEANUP_PERIOD_DAYS = 180;
const MIN_CLAUDE_CLEANUP_PERIOD_DAYS = 7;
const MAX_CLAUDE_CLEANUP_PERIOD_DAYS = 3650;

export interface ClaudeCodeOptions {
  accountId?: string;
  accountExists?(id: string): boolean;
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  detect(): Promise<RuntimeInstall>;
  auth(): ClaudeAuthMode;
  enabled(): boolean;
  /** The bot's owner is the user who owns this account. */
  ownerOnly(botId: BotId, accountId?: string): boolean;
  denyAccounts?: readonly string[];
  historyRetentionDays?: number | (() => number | undefined) | undefined;
  logger: Pick<Logger, "warn" | "addSecret">;
  query?: ClaudeQueryFn;
  bwrap?: () => Promise<string | undefined>;
  platform?: NodeJS.Platform;
  isolation?: AccountIsolation;
}

const EFFORTS: readonly EffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const effort = (level: string | undefined) => {
  if (level === undefined) return undefined;
  const found = EFFORTS.find((e) => e === level);
  if (!found) throw new Error("unsupported reasoning level");
  return found;
};
const HUB_SERVER = "hub";
const START_TIMEOUT_MS = 60_000;
const MIN_VERSION = [2, 1, 299] as const;
const SESSION_LOST = /no conversation found with session id/i;

function spawnIsolatedClaude(
  isolation: AccountIsolation,
  o: SpawnOptions,
  onStderr: (text: string) => void,
) {
  const [command = o.command, ...args] = isolation.wrap(
    [o.command, ...o.args],
    o.env,
    o.cwd,
  );
  const child = spawnChild(command, args, {
    env: o.env as NodeJS.ProcessEnv,
    signal: o.signal,
    stdio: ["pipe", "pipe", "pipe"],
    ...(o.cwd ? { cwd: o.cwd } : {}),
  });
  child.stderr.setEncoding("utf8").on("data", onStderr);
  return child;
}

export const claudeSupported = (version: string | undefined) =>
  semverAtLeast(version, MIN_VERSION);

const NATIVE_CLAUDE_TOOLS = [
  "Bash",
  "Read",
  "Edit",
  "Write",
  "MultiEdit",
  "Glob",
  "Grep",
  "LS",
  "NotebookRead",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Task",
  "TodoWrite",
  "ToolSearch",
] as const;

const READS = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "NotebookRead",
  "WebSearch",
]);
const WRITES = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const riskOf = (name: string): Risk =>
  READS.has(name) ? "read" : WRITES.has(name) ? "write" : "exec";

function inbox() {
  const q = createEventQueue<SDKUserMessage>();
  let ended = false;
  return {
    push(text: string, images?: TurnInput["images"]) {
      const usable = filterRasterImages(images);
      const content =
        usable.length === 0
          ? text
          : [
              ...(text === "" ? [] : [{ type: "text" as const, text }]),
              ...usable.map((image) => ({
                type: "image" as const,
                source: {
                  type: "base64" as const,
                  media_type: image.mediaType as
                    | "image/png"
                    | "image/jpeg"
                    | "image/webp"
                    | "image/gif",
                  data: Buffer.from(image.bytes).toString("base64"),
                },
              })),
            ];
      q.push({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
      });
    },
    end() {
      ended = true;
      q.wake();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = q.shift();
        if (next) {
          yield next;
          continue;
        }
        if (ended) return;
        await q.wait();
      }
    },
  };
}

type Block = {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  tool_use_id?: unknown;
  content?: unknown;
  is_error?: unknown;
  text?: unknown;
};
const blocks = (c: unknown): Block[] =>
  Array.isArray(c) ? (c as Block[]) : [];
const textOf = (c: unknown) =>
  typeof c === "string"
    ? c
    : blocks(c)
        .map((b) => (typeof b.text === "string" ? b.text : ""))
        .join("\n");

export function claudeCodeRuntime(options: ClaudeCodeOptions): RuntimeAdapter {
  const { home, shellHome } = accountDirs(
    options.dataDir,
    "claude-code",
    options.accountId,
  );
  const denied = new Set(options.denyAccounts?.map((a) => a.toLowerCase()));
  const windows = new Map<string, RuntimeUsage["windows"][number]>();
  const isLinux = (options.platform ?? process.platform) === "linux";
  const resolveCleanupPeriodDays = (): number => {
    const raw =
      typeof options.historyRetentionDays === "function"
        ? options.historyRetentionDays()
        : options.historyRetentionDays;
    if (
      typeof raw === "number" &&
      Number.isInteger(raw) &&
      raw >= MIN_CLAUDE_CLEANUP_PERIOD_DAYS &&
      raw <= MAX_CLAUDE_CLEANUP_PERIOD_DAYS
    ) {
      return raw;
    }
    return DEFAULT_CLAUDE_CLEANUP_PERIOD_DAYS;
  };
  const checkBwrap =
    options.bwrap ?? (async () => findClaudeBwrap(options.env));
  const getQuery = async (): Promise<ClaudeQueryFn> =>
    options.query ?? (await loadSdk()).query;

  async function base(
    auth: ClaudeAuthMode,
    onStderr?: (text: string) => void,
  ): Promise<{ options: Options }> {
    const install = await options.detect();
    if (install.status === "missing" || !install.path)
      throw new RuntimeRefused("Claude Code is not installed");
    if (!claudeSupported(install.version))
      throw new RuntimeRefused(
        `this Claude Code version is too old: ${MIN_VERSION.join(".")} or newer is required; update it in Settings > Runtimes`,
      );
    if (auth.mode === "api-key" && !auth.apiKey)
      throw new RuntimeRefused(
        "API-key mode has no Anthropic key in the vault",
      );
    if (isLinux && !(await checkBwrap())) {
      throw new RuntimeRefused(CLAUDE_BWRAP_MISSING_REASON);
    }
    const env = {
      ...hubChildEnv(options.env),
      HOME: shellHome,
      CLAUDE_CONFIG_DIR: home,
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
      ...(auth.mode === "api-key" && auth.apiKey
        ? { ANTHROPIC_API_KEY: auth.apiKey }
        : {}),
    };
    const isolation = options.isolation;
    const stderr = (text: string) => {
      onStderr?.(text);
      options.logger.warn("claude code wrote to stderr", {
        text: text.slice(0, 2000),
      });
    };
    return {
      options: {
        pathToClaudeCodeExecutable: install.path,
        env,
        ...(isolation?.restricts(env)
          ? {
              spawnClaudeCodeProcess: (o: SpawnOptions) =>
                spawnIsolatedClaude(isolation, o, stderr),
            }
          : {}),
        verbatimPrompts: true,
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: "default" as PermissionMode,
        stderr,
      },
    };
  }

  async function probe<T>(read: (q: ClaudeQuery) => Promise<T>) {
    if (options.accountId && options.accountId !== "default")
      await checkedAccountHome(
        options.dataDir,
        "claude-code",
        options.accountId,
      );
    const prompt = inbox();
    const [{ options: shared }, query] = await Promise.all([
      base(options.auth()),
      getQuery(),
    ]);
    const q = query({ prompt, options: { ...shared, cwd: home } });
    try {
      return await read(q);
    } finally {
      prompt.end();
      q.close();
    }
  }

  return {
    id: "claude-code",
    detect: () => options.detect(),
    async authStatus() {
      try {
        const account = await probe((q) => q.accountInfo());
        return account.email
          ? { status: "signed-in", account: account.email }
          : { status: "unknown" };
      } catch {
        return { status: "unknown" };
      }
    },
    async *signIn() {
      yield { kind: "error", message: "sign in from Settings > Runtimes" };
    },
    models: (accountId = options.accountId ?? "default") =>
      accountId !== (options.accountId ?? "default")
        ? claudeCodeRuntime({
            ...options,
            accountId,
            auth: () => ({ mode: "subscription" }),
          }).models()
        : probe(async (q) => {
            const seen = new Set<string>();
            return (await q.supportedModels()).flatMap((m) => {
              if (!m.value || seen.has(m.value)) return [];
              seen.add(m.value);
              return [
                {
                  id: m.value,
                  label: m.displayName,
                  reasoning: m.supportedEffortLevels ?? [],
                },
              ];
            });
          }),
    usage: async () =>
      windows.size ? { windows: [...windows.values()] } : null,
    // Empirically verified: Anthropic Messages API & Claude Agent SDK have no native audio block.
    audioInput: () => NO_AUDIO_INPUT,
    // Empirically verified: Claude Code ships built-in `WebSearch` and `WebFetch` tools.
    nativeWebSearch: true,

    async openSession(spec: SessionSpec) {
      const accountId = await guardHarnessSession(
        {
          runtimeId: "claude-code",
          name: "Claude Code",
          requireSpecOwnerOnly: false,
          ...options,
        },
        spec,
      );
      if (accountId !== (options.accountId ?? "default"))
        return claudeCodeRuntime({
          ...options,
          accountId,
          auth: () => ({ mode: "subscription" }),
        }).openSession(spec);

      const auth = options.auth();
      const level = effort(spec.reasoning);
      const release =
        auth.mode === "api-key" && auth.apiKey
          ? options.logger.addSecret(auth.apiKey)
          : undefined;
      const refused = new Set<string>();
      let lost = false;

      const start = async (resume: string | undefined) => {
        const prompt = inbox();
        let q: ClaudeQuery;
        try {
          const sdk = await loadSdk();
          const query = options.query ?? sdk.query;
          const tools = spec.mcp.listTools().flatMap((t) => {
            const name = t.name as keyof typeof discoveryShapes;
            const shape = discoveryShapes[name];
            return shape
              ? [
                  sdk.tool(name, t.description, shape, async (args) => ({
                    ...(await spec.mcp.callTool(name, args)),
                  })),
                ]
              : [];
          });
          const { options: shared } = await base(auth, (text) => {
            if (resume && SESSION_LOST.test(text)) lost = true;
          });
          const noNative = spec.disableNativeTools === true;
          const mcpAllowedTools = tools.map(
            (t) => `mcp__${HUB_SERVER}__${t.name}`,
          );
          // Claude Code >= 2.1.356 forces permissionMode=default whenever
          // CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 is set unless allowedTools is declared
          // explicitly. Declare the allowed native tools alongside Hub MCP tools while
          // keeping CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 and honoring disableNative*.
          const nativeAllowedTools = noNative
            ? []
            : NATIVE_CLAUDE_TOOLS.filter(
                (t) => !(spec.disableNativeWebSearch && t === "WebSearch"),
              );
          q = query({
            prompt,
            options: {
              ...shared,
              cwd: spec.cwd,
              ...(noNative
                ? {
                    permissionMode: "dontAsk" as PermissionMode,
                    tools: [],
                    disallowedTools: [
                      "Bash",
                      "Read",
                      "Edit",
                      "Write",
                      "MultiEdit",
                      "Glob",
                      "Grep",
                      "WebFetch",
                      "WebSearch",
                      "NotebookEdit",
                      "Agent",
                      "Task",
                      "TodoWrite",
                    ],
                    settingSources: [],
                  }
                : {
                    permissionMode: "bypassPermissions",
                    allowDangerouslySkipPermissions: true,
                    additionalDirectories: spec.sandbox.writableRoots,
                    settingSources: ["project"],
                    ...(spec.disableNativeWebSearch
                      ? { disallowedTools: ["WebSearch"] }
                      : {}),
                  }),
              systemPrompt: { type: "preset", preset: "claude_code" },
              settings: {
                claudeMdExcludes: ancestorRulesFiles(spec.cwd),
                cleanupPeriodDays: resolveCleanupPeriodDays(),
              },
              mcpServers: {
                [HUB_SERVER]: sdk.createSdkMcpServer({
                  name: HUB_SERVER,
                  tools,
                }),
              },
              allowedTools: [...nativeAllowedTools, ...mcpAllowedTools],
              includePartialMessages: true,
              ...(resume ? { resume } : {}),
              ...(spec.model ? { model: spec.model } : {}),
              ...(level ? { effort: level } : {}),
            },
          });
        } catch (e) {
          release?.();
          throw e;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const account = await Promise.race([
          q.accountInfo().catch((e: unknown) => {
            if (resume && SESSION_LOST.test(String(e))) lost = true;
            return null;
          }),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), START_TIMEOUT_MS);
          }),
        ]).finally(() => clearTimeout(timer));
        return { q, prompt, account };
      };

      let opened = await start(spec.resumeId);
      const resumed = !!spec.resumeId && !(!opened.account && lost);
      if (!opened.account && lost) {
        opened.prompt.end();
        opened.q.close();
        options.logger.warn(
          "a claude code session could not be resumed; starting a new one",
          { runtimeId: "claude-code", botId: spec.botId },
        );
        opened = await start(undefined);
      }
      const { q, prompt, account } = opened;
      const email = account?.email?.toLowerCase();
      if (!account || (email && denied.has(email))) {
        prompt.end();
        q.close();
        release?.();
        throw new RuntimeRefused(
          account
            ? "this Claude account is refused on this Hub"
            : "Claude Code did not start",
        );
      }

      const messages = q[Symbol.asyncIterator]();
      let resumeId = resumed ? spec.resumeId : undefined;
      let handoff = !resumed && spec.handoff ? spec.handoff : "";
      let initModel: string | undefined;
      const pickModelUsage = (raw: unknown): string | undefined => {
        const map = asRecord(raw);
        let bestModel: string | undefined;
        let bestOut = -1;
        let bestIn = -1;
        for (const [key, entry] of Object.entries(map)) {
          const clean = sanitizeUpstreamModelId(key);
          if (!clean) continue;
          const rec = asRecord(entry);
          const out =
            typeof rec.outputTokens === "number" &&
            Number.isFinite(rec.outputTokens)
              ? rec.outputTokens
              : 0;
          const inp =
            typeof rec.inputTokens === "number" &&
            Number.isFinite(rec.inputTokens)
              ? rec.inputTokens
              : 0;
          if (
            bestModel === undefined ||
            out > bestOut ||
            (out === bestOut && inp > bestIn)
          ) {
            bestModel = clean;
            bestOut = out;
            bestIn = inp;
          }
        }
        return bestModel;
      };
      return {
        get resumeId() {
          return resumeId;
        },
        async *turn(input, signal): AsyncGenerator<RuntimeEvent> {
          const interrupt = () => void q.interrupt().catch(() => {});
          signal.addEventListener("abort", interrupt, { once: true });
          prompt.push(
            handoff ? `${formatHandoff(handoff)}\n\n${input.text}` : input.text,
            input.images,
          );
          handoff = "";
          let turnModel: string | undefined;
          let emittedModel: string | undefined;
          const agentCallIds = new Set<string>();
          const subagentModels = new Map<string, string>();
          const taskIdToAgentId = new Map<string, string>();
          const mapClaudeTaskStatus = (
            raw: unknown,
          ): "running" | "completed" | "failed" | "cancelled" | undefined => {
            if (typeof raw !== "string") return undefined;
            switch (raw) {
              case "pending":
              case "running":
                return "running";
              case "completed":
                return "completed";
              case "failed":
                return "failed";
              case "stopped":
              case "killed":
                return "cancelled";
              default:
                return undefined;
            }
          };
          try {
            for (;;) {
              if (signal.aborted) return;
              const next = await messages.next();
              if (next.done) {
                yield { type: "error", message: "Claude Code exited" };
                return;
              }
              const m = next.value;
              if ("session_id" in m && typeof m.session_id === "string")
                resumeId = m.session_id;
              if (m.type === "system") {
                if ("model" in m) {
                  const candidate = sanitizeUpstreamModelId(
                    (m as { model?: unknown }).model,
                  );
                  if (candidate) initModel = candidate;
                }
                const rec = asRecord(m);
                const subtype =
                  typeof rec.subtype === "string" ? rec.subtype : undefined;
                if (subtype === "task_started") {
                  const taskId =
                    typeof rec.task_id === "string" ? rec.task_id : undefined;
                  const toolUseId =
                    typeof rec.tool_use_id === "string"
                      ? rec.tool_use_id
                      : undefined;
                  const subagentType =
                    typeof rec.subagent_type === "string"
                      ? rec.subagent_type
                      : undefined;
                  const taskType =
                    typeof rec.task_type === "string"
                      ? rec.task_type
                      : undefined;
                  const isSubagentTask =
                    subagentType !== undefined ||
                    taskType === "local_agent" ||
                    (toolUseId !== undefined && agentCallIds.has(toolUseId));
                  if (isSubagentTask && (toolUseId || taskId)) {
                    const agentId = toolUseId ?? (taskId as string);
                    if (taskId) taskIdToAgentId.set(taskId, agentId);
                    yield {
                      type: "subagent_update",
                      agentId,
                      ...(taskId ? { externalTaskId: taskId } : {}),
                      ...(typeof rec.description === "string" &&
                      rec.description.trim()
                        ? { name: rec.description.trim().slice(0, 120) }
                        : {}),
                      ...(subagentType ? { role: subagentType } : {}),
                      status: "running",
                      ...(rec.is_backgrounded === true
                        ? { background: true }
                        : {}),
                    };
                  }
                } else if (subtype === "task_updated") {
                  const taskId =
                    typeof rec.task_id === "string" ? rec.task_id : undefined;
                  const agentId = taskId
                    ? taskIdToAgentId.get(taskId)
                    : undefined;
                  const patch = asRecord(rec.patch);
                  const status = mapClaudeTaskStatus(patch.status);
                  if (agentId && (status || patch.is_backgrounded === true)) {
                    yield {
                      type: "subagent_update",
                      agentId,
                      ...(taskId ? { externalTaskId: taskId } : {}),
                      ...(status ? { status } : {}),
                      ...(patch.is_backgrounded === true
                        ? { background: true }
                        : {}),
                    };
                  }
                } else if (subtype === "task_notification") {
                  const taskId =
                    typeof rec.task_id === "string" ? rec.task_id : undefined;
                  const toolUseId =
                    typeof rec.tool_use_id === "string"
                      ? rec.tool_use_id
                      : undefined;
                  const taskType =
                    typeof rec.task_type === "string"
                      ? rec.task_type
                      : undefined;
                  const mappedAgentId = taskId
                    ? taskIdToAgentId.get(taskId)
                    : undefined;
                  const agentId =
                    mappedAgentId ??
                    (toolUseId && agentCallIds.has(toolUseId)
                      ? toolUseId
                      : taskType === "local_agent"
                        ? (toolUseId ?? taskId)
                        : undefined);
                  const status = mapClaudeTaskStatus(rec.status);
                  if (agentId && status) {
                    yield {
                      type: "subagent_update",
                      agentId,
                      ...(taskId ? { externalTaskId: taskId } : {}),
                      status,
                    };
                  }
                }
              } else if (m.type === "stream_event") {
                if (m.parent_tool_use_id !== null) continue;
                const event = m.event;
                if (event.type === "message_start") {
                  const candidate = sanitizeUpstreamModelId(
                    asRecord(asRecord(event).message).model,
                  );
                  if (candidate) {
                    turnModel = candidate;
                    if (candidate !== emittedModel) {
                      emittedModel = candidate;
                      yield { type: "model_info", resolvedModel: candidate };
                    }
                  }
                  continue;
                }
                if (event.type !== "content_block_delta") continue;
                if (event.delta.type === "text_delta")
                  yield { type: "text", text: event.delta.text };
                else if (event.delta.type === "thinking_delta")
                  yield { type: "reasoning", text: event.delta.thinking };
              } else if (m.type === "assistant") {
                const candidate = sanitizeUpstreamModelId(
                  asRecord(m.message).model,
                );
                if (m.parent_tool_use_id === null) {
                  if (candidate) {
                    turnModel = candidate;
                    if (candidate !== emittedModel) {
                      emittedModel = candidate;
                      yield { type: "model_info", resolvedModel: candidate };
                    }
                  }
                } else if (
                  typeof m.parent_tool_use_id === "string" &&
                  m.parent_tool_use_id.length > 0 &&
                  candidate &&
                  subagentModels.get(m.parent_tool_use_id) !== candidate
                ) {
                  subagentModels.set(m.parent_tool_use_id, candidate);
                  yield {
                    type: "subagent_update",
                    agentId: m.parent_tool_use_id,
                    model: candidate,
                  };
                }
                for (const b of blocks(m.message.content))
                  if (
                    b.type === "tool_use" &&
                    typeof b.id === "string" &&
                    typeof b.name === "string"
                  ) {
                    if (b.name === "Agent" || b.name === "Task") {
                      agentCallIds.add(b.id);
                    }
                    yield {
                      type: "tool_call",
                      id: b.id,
                      tool: b.name,
                      args: asRecord(b.input),
                      risk: riskOf(b.name),
                    };
                  }
              } else if (m.type === "user") {
                for (const b of blocks(m.message.content))
                  if (
                    b.type === "tool_result" &&
                    typeof b.tool_use_id === "string"
                  )
                    yield {
                      type: "tool_result",
                      id: b.tool_use_id,
                      status: refused.has(b.tool_use_id)
                        ? "denied"
                        : b.is_error === true
                          ? "error"
                          : "ok",
                      output: textOf(b.content),
                    };
              } else if (m.type === "rate_limit_event") {
                const info = m.rate_limit_info;
                const window = info.rateLimitType ?? "unknown";
                const usedPercent =
                  info.utilization === undefined
                    ? undefined
                    : Math.round(info.utilization * 100);
                const resetsAt =
                  info.resetsAt === undefined
                    ? undefined
                    : info.resetsAt * 1000;
                const status =
                  info.status === "allowed_warning" ? "warning" : info.status;
                windows.set(window, {
                  name: window,
                  usedPercent: usedPercent ?? (status === "rejected" ? 100 : 0),
                  ...(resetsAt === undefined ? {} : { resetsAt }),
                });
                yield {
                  type: "rate_limit",
                  window,
                  status,
                  ...(usedPercent === undefined ? {} : { usedPercent }),
                  ...(resetsAt === undefined ? {} : { resetsAt }),
                };
              } else if (m.type === "result") {
                const resolvedModel =
                  turnModel ??
                  pickModelUsage(asRecord(m).modelUsage) ??
                  initModel;
                if (resolvedModel && resolvedModel !== emittedModel) {
                  emittedModel = resolvedModel;
                  yield { type: "model_info", resolvedModel };
                }
                const uncached = m.usage.input_tokens ?? 0;
                const cacheRead = m.usage.cache_read_input_tokens ?? 0;
                const cacheWrite = m.usage.cache_creation_input_tokens ?? 0;
                // Anthropic's `input_tokens` excludes cache reads and writes; report total input
                // tokens (uncached + cacheRead + cacheWrite) consistent with OpenAI/OpenRouter/
                // Anthropic provider semantics so downstream pricing never double-subtracts.
                yield {
                  type: "usage",
                  inputTokens: uncached + cacheRead + cacheWrite,
                  outputTokens: m.usage.output_tokens,
                  ...(cacheRead > 0 ? { cachedInputTokens: cacheRead } : {}),
                  ...(cacheWrite > 0
                    ? { cacheWriteInputTokens: cacheWrite }
                    : {}),
                };
                const failure =
                  m.subtype === "success"
                    ? m.result
                    : m.errors.join("; ") || m.subtype;
                const failed = !(m.subtype === "success" && !m.is_error);
                if (failed && SESSION_LOST.test(failure)) resumeId = undefined;
                yield failed
                  ? { type: "error", message: failure }
                  : { type: "done" };
                return;
              }
            }
          } finally {
            signal.removeEventListener("abort", interrupt);
          }
        },
        async setModel(model, reasoning) {
          const level = effort(reasoning);
          await q.setModel(model);
          if (level) await q.applyFlagSettings({ effortLevel: level });
        },
        async close() {
          prompt.end();
          q.close();
          release?.();
        },
      };
    },
  };
}
