/**
 * DF-36: Codex brain over `codex app-server` (JSON-RPC lines on stdio, no listening port).
 * Rules come from `cwd/AGENTS.md` (OB-98); shell env excludes credentials (INV-07).
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, sep } from "node:path";
import {
  type BotId,
  type HarnessView,
  sanitizeUpstreamModelId,
} from "@bokybot/protocol";
import { z } from "zod";
import { sanitizeUploadName } from "../attachments/store.ts";
import { hubChildEnv } from "../child-env.ts";
import type { Logger } from "../log.ts";
import {
  ALL_AUDIO_MEDIA_TYPES,
  type AudioInputCapability,
  DEFAULT_MAX_AUDIO,
  NO_AUDIO_INPUT,
  STDIO_AUDIO_INPUT,
  STDIO_MAX_NATIVE_AUDIO_BYTES,
} from "../providers/audio.ts";
import { accountDirs, checkedAccountHome } from "./account-home.ts";
import {
  createEventQueue,
  createJsonRpcPeer,
  filterRasterImages,
  formatHandoff,
  guardHarnessSession,
  readJsonlFrames,
  semverAtLeast,
} from "./stdio-rpc.ts";
import {
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeInstall,
  type RuntimeModel,
  RuntimeRefused,
  type RuntimeSession,
  type RuntimeUsage,
  type SessionSpec,
  type TurnInput,
} from "./types.ts";

export const CODEX_MIN_VERSION = "0.163.0";
const MIN_VERSION = [0, 163, 0] as const;
const MAX_LINE = 8 * 1024 * 1024;
const REQUEST_MS = 30_000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const Level = /^[a-z][a-z0-9_-]{0,31}$/;

export type CodexAuthMode =
  | { mode: "subscription" }
  | { mode: "api-key"; apiKey?: string };

export interface CodexProcess {
  write(line: string): void;
  readonly lines: AsyncIterable<string>;
  kill(): void;
}
export type CodexSpawn = (
  argv: string[],
  options: {
    env: Record<string, string>;
    cwd: string;
    stderr?: (line: string) => void;
  },
) => CodexProcess;

export interface CodexOptions {
  accountId?: string;
  accountExists?(id: string): boolean;
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  detect: () => Promise<RuntimeInstall>;
  auth(): CodexAuthMode;
  enabled(): boolean;
  /** The bot's owner is the user who owns this account. */
  ownerOnly(botId: BotId, accountId?: string): boolean;
  denyAccounts?: readonly string[];
  logger: Pick<Logger, "warn" | "addSecret" | "scrub">;
  spawn?: CodexSpawn;
}

/** OB-47: inline raster images as `data:` URLs (never written to disk). */
export function codexTurnImages(images: TurnInput["images"]): {
  items: { type: "image"; url: string }[];
  notes: string[];
} {
  const usable = new Set(filterRasterImages(images));
  const items: { type: "image"; url: string }[] = [];
  const notes: string[] = [];
  for (const img of images ?? []) {
    if (!usable.has(img)) {
      notes.push(
        `[An attached image "${sanitizeUploadName(img.name)}" is not a type this runtime can view.]`,
      );
      continue;
    }
    items.push({
      type: "image",
      url: `data:${img.mediaType};base64,${Buffer.from(img.bytes).toString("base64")}`,
    });
  }
  return { items, notes };
}

/** Inline native audio attachments as `AudioUserInput` `data:` URLs when the model supports audio. */
export function codexTurnAudio(
  audio: TurnInput["audio"],
  supported: boolean,
): {
  items: { type: "audio"; url: string }[];
  notes: string[];
} {
  const items: { type: "audio"; url: string }[] = [];
  const notes: string[] = [];
  for (const clip of audio ?? []) {
    if (
      !supported ||
      items.length >= DEFAULT_MAX_AUDIO ||
      !ALL_AUDIO_MEDIA_TYPES.has(clip.mediaType) ||
      clip.bytes.byteLength === 0 ||
      clip.bytes.byteLength > STDIO_MAX_NATIVE_AUDIO_BYTES
    ) {
      notes.push(
        `[An attached audio clip "${sanitizeUploadName(clip.name)}" could not be sent natively to this model.]`,
      );
      continue;
    }
    items.push({
      type: "audio",
      url: `data:${clip.mediaType};base64,${Buffer.from(clip.bytes.buffer, clip.bytes.byteOffset, clip.bytes.byteLength).toString("base64")}`,
    });
  }
  return { items, notes };
}

/** OB-14: symlink-, FIFO-, hardlink- and size-checked read of Codex's generated image. */
export function generatedImage(
  home: string,
  item: { savedPath?: string | null | undefined; result?: string | undefined },
): Uint8Array | null {
  try {
    if (item.savedPath) {
      const dir = join(home, "generated_images");
      const link = lstatSync(dir);
      if (link.isSymbolicLink() || !link.isDirectory()) return null;
      const root = realpathSync(dir);
      if (root !== join(realpathSync(home), "generated_images")) return null;
      const fd = openSync(
        item.savedPath,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
      try {
        if (!readlinkSync(`/proc/self/fd/${fd}`).startsWith(`${root}${sep}`))
          return null;
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.size === 0) return null;
        const buf = Buffer.alloc(MAX_IMAGE_BYTES + 1);
        let read = 0;
        for (;;) {
          const n = readSync(fd, buf, read, buf.length - read, read);
          if (n === 0) break;
          read += n;
          if (read > MAX_IMAGE_BYTES) return null;
        }
        return read > 0 ? new Uint8Array(buf.subarray(0, read)) : null;
      } finally {
        closeSync(fd);
      }
    }
    if (item.result) {
      const bytes = Buffer.from(item.result, "base64");
      return bytes.length > 0 && bytes.length <= MAX_IMAGE_BYTES
        ? new Uint8Array(bytes)
        : null;
    }
  } catch {
    /* Missing, unreadable, or symlinked path. */
  }
  return null;
}

export const codexHome = (dataDir: string) =>
  join(dataDir, "runtimes", "codex", "home");

export const codexSupported = (version: string | undefined) =>
  !!version &&
  /^\d+\.\d+\.\d+$/.test(version) &&
  semverAtLeast(version, MIN_VERSION);

export const codexSpawn: CodexSpawn = (argv, options) => {
  const child = Bun.spawn(argv, {
    env: options.env,
    cwd: options.cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: options.stderr ? "pipe" : "ignore",
  });
  const onStderr = options.stderr;
  if (onStderr && child.stderr instanceof ReadableStream)
    void (async () => {
      try {
        for await (const line of readJsonlFrames(
          child.stderr as ReadableStream<Uint8Array>,
          MAX_LINE,
          { onOverflow: "throw" },
        ))
          if (line.trim()) onStderr(line.slice(0, 2000));
      } catch {
        /* Overlong stderr line dropped. */
      }
    })();
  return {
    write: (line) => {
      child.stdin.write(line);
      child.stdin.flush();
    },
    lines: readJsonlFrames(child.stdout, MAX_LINE, { onOverflow: "throw" }),
    kill: () => child.kill("SIGKILL"),
  };
};

const Message = z.object({
  id: z.union([z.number(), z.string().max(256)]).optional(),
  method: z.string().max(200).optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
type Handler = (method: string, params: unknown) => Promise<unknown>;

const connect = (
  proc: CodexProcess,
  onRequest: Handler,
  onNotify: (method: string, params: unknown) => void,
) =>
  createJsonRpcPeer(
    proc,
    { request: onRequest, notify: onNotify },
    {
      exitedMessage: "codex_exited",
      abortedMessage: "codex_timeout",
      declinedMessage: "declined",
      parseFrame: (raw) => Message.parse(raw),
      makeError: () => new Error("codex_error"),
    },
  );
type Rpc = ReturnType<typeof connect>;

const toml = (value: unknown): string =>
  typeof value === "string"
    ? JSON.stringify(value)
    : typeof value === "boolean"
      ? String(value)
      : Array.isArray(value)
        ? `[${value.map(toml).join(",")}]`
        : `{${Object.entries(value as Record<string, unknown>)
            .map(([k, v]) => `${JSON.stringify(k)}=${toml(v)}`)
            .join(",")}}`;
const overrides = (config: Record<string, unknown>) =>
  Object.entries(config).flatMap(([k, v]) => ["-c", `${k}=${toml(v)}`]);

const Account = z.object({
  account: z
    .object({ type: z.string(), email: z.string().max(320).nullish() })
    .nullable(),
});
const ThreadResult = z.object({
  thread: z.object({
    id: z.string().max(256),
    model: z.string().max(256).nullish(),
  }),
  model: z.string().max(256).nullish(),
  reasoningEffort: z.string().max(64).nullish(),
  approvalPolicy: z.unknown(),
  approvalsReviewer: z.string().max(64).optional(),
  sandbox: z.object({ type: z.string().max(64) }),
  activePermissionProfile: z.object({ id: z.string().max(256) }).nullish(),
});
const TurnResult = z.object({
  model: z.string().max(256).nullish(),
  turn: z.object({
    id: z.string().max(256),
    model: z.string().max(256).nullish(),
  }),
});
const Models = z.object({
  data: z
    .array(
      z.object({
        model: z.string().min(1).max(128),
        displayName: z.string().max(128).optional(),
        hidden: z.boolean().optional(),
        isDefault: z.boolean().optional(),
        inputModalities: z.array(z.string().max(32)).max(16).optional(),
        supportedReasoningEfforts: z
          .array(z.object({ reasoningEffort: z.string() }))
          .max(16)
          .default([]),
      }),
    )
    .max(256),
  nextCursor: z.string().max(1024).nullish(),
});
const Window = z
  .object({
    usedPercent: z.number().min(0),
    windowDurationMins: z.number().int().positive().nullish(),
    resetsAt: z.number().int().nonnegative().nullish(),
  })
  .nullish();
const Snapshot = z.object({
  primary: Window,
  secondary: Window,
  rateLimitReachedType: z.string().max(64).nullish(),
});
const RateLimits = z.object({ rateLimits: Snapshot });
const CollabAgentState = z.object({
  status: z.string().max(64),
  message: z.string().max(1024).nullish(),
});
const Item = z.object({
  id: z.string().max(256),
  type: z.string(),
  command: z.string().max(65536).optional(),
  cwd: z.string().max(4096).optional(),
  query: z.string().max(4096).optional(),
  status: z.string().optional(),
  exitCode: z.number().nullish(),
  aggregatedOutput: z.string().nullish(),
  tool: z.string().max(64).optional(),
  senderThreadId: z.string().max(256).optional(),
  receiverThreadIds: z.array(z.string().max(256)).max(64).optional(),
  prompt: z.string().max(8192).nullish(),
  model: z.string().max(256).nullish(),
  reasoningEffort: z.string().max(64).nullish(),
  agentsStates: z.record(z.string(), CollabAgentState).optional(),
  agentThreadId: z.string().max(256).optional(),
  agentPath: z.string().max(256).optional(),
  kind: z.string().max(64).optional(),
  changes: z
    .array(
      z.object({
        path: z.string().max(4096),
        kind: z.object({
          type: z.string().max(32),
          move_path: z.string().max(4096).nullish(),
        }),
        diff: z.string().nullish(),
      }),
    )
    .max(1024)
    .optional(),
});
const ItemEvent = z.object({ threadId: z.string(), item: Item });
const Boundary = z.object({
  threadId: z.string(),
  item: z.object({
    id: z.string().max(256),
    type: z.string(),
    text: z.string().optional().catch(undefined),
    phase: z.string().nullish().catch(undefined),
  }),
});
const GeneratedImage = z.object({
  threadId: z.string(),
  item: z.object({
    type: z.literal("imageGeneration"),
    savedPath: z.string().max(4096).nullish(),
    result: z
      .string()
      .max(MAX_IMAGE_BYTES * 2)
      .optional(),
  }),
});
const Delta = z.object({
  threadId: z.string(),
  itemId: z.string().max(256).optional(),
  delta: z.string(),
});
const TokenUsage = z.object({
  threadId: z.string(),
  tokenUsage: z.object({
    total: z.object({ totalTokens: z.number() }),
    last: z.object({
      inputTokens: z.number().int().nonnegative(),
      cachedInputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
    }),
  }),
});
const TurnCompleted = z.object({
  threadId: z.string(),
  model: z.string().max(256).nullish(),
  turn: z.object({
    status: z.string(),
    model: z.string().max(256).nullish(),
  }),
});
const ModelRerouted = z.object({
  threadId: z.string(),
  fromModel: z.string().max(256).nullish(),
  toModel: z.string().max(256).nullish(),
  reason: z.string().max(256).nullish(),
});
const CommandApproval = z.object({
  threadId: z.string(),
  itemId: z.string().max(256),
  approvalId: z.string().max(256).nullish(),
  kind: z.string().optional(),
  command: z.string().max(65536).nullish(),
  cwd: z.string().max(4096).nullish(),
  reason: z.string().nullish(),
  additionalPermissions: z.unknown().optional(),
  networkApprovalContext: z.unknown().optional(),
  proposedNetworkPolicyAmendments: z.array(z.unknown()).nullish(),
});
const FileApproval = z.object({
  threadId: z.string(),
  itemId: z.string().max(256),
  reason: z.string().nullish(),
  grantRoot: z.string().nullish(),
});

const windowName = (mins: number | null | undefined) =>
  mins === 300
    ? "5-hour"
    : mins === 10080
      ? "weekly"
      : mins === 43200
        ? "monthly"
        : mins && mins >= 1440 && mins % 1440 === 0
          ? `${mins / 1440}-day`
          : mins && mins >= 60 && mins % 60 === 0
            ? `${mins / 60}-hour`
            : mins
              ? `${mins}-minute`
              : "window";
const windowsOf = (snapshot: z.infer<typeof Snapshot>) =>
  [snapshot.primary, snapshot.secondary].flatMap((w) =>
    w
      ? [
          {
            name: windowName(w.windowDurationMins),
            usedPercent: Math.min(100, w.usedPercent),
            ...(w.resetsAt ? { resetsAt: w.resetsAt * 1000 } : {}),
          },
        ]
      : [],
  );

function sessionConfig(spec: SessionSpec): Record<string, unknown> {
  const projects: Record<string, { trust_level: string }> = {};
  for (const path of [spec.cwd, ...spec.roots])
    projects[path] = { trust_level: "trusted" };
  return {
    projects,
    project_root_markers: [],
    shell_environment_policy: {
      inherit: "all",
      ignore_default_excludes: false,
      exclude: ["OPENAI_*", "CODEX_*", "*KEY*", "*SECRET*", "*TOKEN*"],
    },
    "features.shell_snapshot": false,
  };
}

export function codexRuntime(options: CodexOptions): RuntimeAdapter {
  const spawn = options.spawn ?? codexSpawn;
  const home = accountDirs(options.dataDir, "codex", options.accountId).home;
  const denied = new Set(options.denyAccounts?.map((a) => a.toLowerCase()));
  const windows = new Map<string, RuntimeUsage["windows"][number]>();
  const AUDIO_CACHE_TTL_MS = 5 * 60_000;
  const MAX_CACHED_ACCOUNTS = 16;
  const modelAudioCache = new Map<
    string,
    { at: number; models: Map<string, boolean>; defaultSupportsAudio: boolean }
  >();
  const audioProbing = new Map<string, Promise<void>>();
  const recordModelAudio = (
    acct: string,
    items: readonly z.infer<typeof Models>["data"][number][],
  ) => {
    let entry = modelAudioCache.get(acct);
    if (!entry) {
      if (modelAudioCache.size >= MAX_CACHED_ACCOUNTS) {
        const oldest = modelAudioCache.keys().next().value;
        if (oldest !== undefined) modelAudioCache.delete(oldest);
      }
      entry = {
        at: Date.now(),
        models: new Map(),
        defaultSupportsAudio: false,
      };
      modelAudioCache.set(acct, entry);
    }
    entry.at = Date.now();
    for (const m of items) {
      if (!m.model) continue;
      const supportsAudio =
        m.inputModalities?.some((mod) => mod.toLowerCase() === "audio") ===
        true;
      entry.models.set(m.model, supportsAudio);
      if (m.isDefault) entry.defaultSupportsAudio = supportsAudio;
    }
  };
  const listModelsOnRpc = async (
    rpc: Rpc,
    acct: string,
  ): Promise<{ models: RuntimeModel[]; defaultSupportsAudio: boolean }> => {
    const out: RuntimeModel[] = [];
    const seen = new Set<string>();
    let defaultSupportsAudio = false;
    let cursor: string | null | undefined;
    for (let page = 0; page < 8; page++) {
      const list = Models.parse(
        await rpc.request("model/list", cursor ? { cursor } : {}, REQUEST_MS),
      );
      recordModelAudio(acct, list.data);
      for (const m of list.data) {
        const audioInput =
          m.inputModalities?.some((mod) => mod.toLowerCase() === "audio") ===
          true;
        if (m.isDefault) defaultSupportsAudio = audioInput;
        if (m.hidden || !m.model || seen.has(m.model)) continue;
        seen.add(m.model);
        out.push({
          id: m.model,
          ...(m.displayName ? { label: m.displayName } : {}),
          reasoning: m.supportedReasoningEfforts
            .map((e) => e.reasoningEffort)
            .filter((e) => Level.test(e)),
          ...(audioInput ? { audioInput: true } : {}),
        });
      }
      cursor = list.nextCursor;
      if (!cursor) break;
    }
    return { models: out, defaultSupportsAudio };
  };
  const isAudioCacheFresh = (acct: string): boolean => {
    const entry = modelAudioCache.get(acct);
    return entry !== undefined && Date.now() - entry.at < AUDIO_CACHE_TTL_MS;
  };
  const modelSupportsAudio = (
    acct: string,
    targetModel: string | undefined,
  ): boolean => {
    const entry = modelAudioCache.get(acct);
    if (!entry) return false;
    return targetModel !== undefined
      ? entry.models.get(targetModel) === true
      : entry.defaultSupportsAudio;
  };
  const childEnv = (auth: CodexAuthMode) => ({
    ...hubChildEnv(options.env),
    HOME: home,
    CODEX_HOME: home,
    ...(auth.mode === "api-key" && auth.apiKey
      ? { OPENAI_API_KEY: auth.apiKey }
      : {}),
  });

  async function install() {
    const found = await options.detect();
    if (found.status === "missing" || !found.path)
      throw new RuntimeRefused("Codex is not installed");
    if (!codexSupported(found.version))
      throw new RuntimeRefused(
        `this Codex version is too old: ${CODEX_MIN_VERSION} or newer is required; update it in Settings > Runtimes`,
      );
    return found.path;
  }

  async function start(
    bin: string,
    auth: CodexAuthMode,
    cwd: string,
    config: Record<string, unknown>,
    onRequest: Handler,
    onNotify: (method: string, params: unknown) => void = () => {},
  ) {
    await mkdir(home, { recursive: true, mode: 0o700 });
    const forced = auth.mode === "api-key" ? "api" : "chatgpt";
    const proc = spawn(
      [
        bin,
        ...overrides({ forced_login_method: forced, ...config }),
        "app-server",
      ],
      {
        env: childEnv(auth),
        cwd,
        stderr: (text) =>
          options.logger.warn("codex wrote to stderr", { text }),
      },
    );
    const rpc = connect(proc, onRequest, onNotify);
    try {
      await rpc.request(
        "initialize",
        {
          clientInfo: { name: "bokybot", title: "BokyBot Hub", version: "1" },
          capabilities: { experimentalApi: true },
        },
        REQUEST_MS,
      );
      rpc.notify("initialized");
      return { rpc, proc };
    } catch (error) {
      proc.kill();
      throw error;
    }
  }

  async function oneShot<T>(fn: (rpc: Rpc) => Promise<T>): Promise<T> {
    if (options.accountId && options.accountId !== "default")
      await checkedAccountHome(options.dataDir, "codex", options.accountId);
    const bin = await install();
    const { rpc, proc } = await start(
      bin,
      options.auth(),
      home,
      {},
      async () => {
        throw new Error("declined");
      },
    );
    try {
      return await fn(rpc);
    } finally {
      proc.kill();
    }
  }
  const account = async (rpc: Rpc) =>
    Account.parse(await rpc.request("account/read", {}, REQUEST_MS)).account;

  return {
    id: "codex",
    detect: options.detect,
    async authStatus() {
      try {
        const found = await oneShot(account);
        if (!found) return { status: "signed-out" };
        return {
          status: "signed-in",
          ...(found.type === "chatgpt" && found.email
            ? { account: found.email }
            : {}),
        };
      } catch {
        return { status: "unknown" };
      }
    },
    async *signIn() {
      yield { kind: "error", message: "sign in from Settings > Runtimes" };
    },
    async models(accountId = options.accountId ?? "default") {
      if (accountId !== (options.accountId ?? "default")) {
        const sub = codexRuntime({
          ...options,
          accountId,
          auth: () => ({ mode: "subscription" }),
        });
        const list = await sub.models();
        const defaultCap = await sub.audioInput?.(undefined, accountId);
        const modelsMap = new Map<string, boolean>();
        for (const m of list) modelsMap.set(m.id, m.audioInput === true);
        if (
          !modelAudioCache.has(accountId) &&
          modelAudioCache.size >= MAX_CACHED_ACCOUNTS
        ) {
          const oldest = modelAudioCache.keys().next().value;
          if (oldest !== undefined) modelAudioCache.delete(oldest);
        }
        modelAudioCache.set(accountId, {
          at: Date.now(),
          models: modelsMap,
          defaultSupportsAudio: defaultCap?.supported === true,
        });
        return list;
      }
      return (await oneShot((rpc) => listModelsOnRpc(rpc, accountId))).models;
    },
    async audioInput(
      model?: string,
      accountId = options.accountId ?? "default",
    ): Promise<AudioInputCapability> {
      if (!options.enabled()) return NO_AUDIO_INPUT;
      if (accountId !== "default" && !options.accountExists?.(accountId)) {
        return NO_AUDIO_INPUT;
      }
      const targetModel = model?.trim() || undefined;
      if (!isAudioCacheFresh(accountId)) {
        let probe = audioProbing.get(accountId);
        if (!probe) {
          probe = (async () => {
            try {
              if (accountId !== (options.accountId ?? "default")) {
                await this.models(accountId);
              } else {
                await oneShot(async (rpc) => {
                  const found = await account(rpc).catch(() => null);
                  const email = found?.email?.toLowerCase();
                  if (email && denied.has(email)) return;
                  await listModelsOnRpc(rpc, accountId);
                });
              }
            } catch {
              modelAudioCache.set(accountId, {
                at: Date.now() - AUDIO_CACHE_TTL_MS + 30_000,
                models: modelAudioCache.get(accountId)?.models ?? new Map(),
                defaultSupportsAudio:
                  modelAudioCache.get(accountId)?.defaultSupportsAudio ?? false,
              });
            }
          })().finally(() => {
            if (audioProbing.get(accountId) === probe) {
              audioProbing.delete(accountId);
            }
          });
          audioProbing.set(accountId, probe);
        }
        await probe;
      }
      return modelSupportsAudio(accountId, targetModel)
        ? STDIO_AUDIO_INPUT
        : NO_AUDIO_INPUT;
    },
    async usage(): Promise<RuntimeUsage | null> {
      if (windows.size) return { windows: [...windows.values()] };
      try {
        const { rateLimits } = RateLimits.parse(
          await oneShot((rpc) =>
            rpc.request("account/rateLimits/read", {}, REQUEST_MS),
          ),
        );
        const found = windowsOf(rateLimits);
        return found.length ? { windows: found } : null;
      } catch {
        return null;
      }
    },
    // Empirically verified: Codex app-server supports native Responses `web_search` (`web_search = "live"`).
    nativeWebSearch: true,
    openSession,
  };

  async function openSession(spec: SessionSpec): Promise<RuntimeSession> {
    const accountId = await guardHarnessSession(
      { runtimeId: "codex", name: "Codex", ...options },
      spec,
    );
    if (accountId !== (options.accountId ?? "default"))
      return codexRuntime({
        ...options,
        accountId,
        auth: () => ({ mode: "subscription" }),
      }).openSession(spec);
    const auth = options.auth();
    if (auth.mode === "api-key" && !auth.apiKey)
      throw new RuntimeRefused("API-key mode has no OpenAI key in the vault");
    const bin = await install();
    const release =
      auth.mode === "api-key" && auth.apiKey
        ? options.logger.addSecret(auth.apiKey)
        : undefined;
    let threadId: string | undefined;
    let sessionResolvedModel: string | undefined;
    let handoff = "";
    let model = spec.model;
    let reasoning = spec.reasoning;
    let listener: ((method: string, params: unknown) => void) | undefined;
    let onCloseWake: (() => void) | undefined;
    const fileChanges = new Map<
      string,
      NonNullable<z.infer<typeof Item>["changes"]>
    >();

    const onRequest: Handler = async (method, params) => {
      if (method === "item/commandExecution/requestApproval") {
        const p = CommandApproval.safeParse(params);
        return {
          decision:
            p.success && p.data.threadId === threadId ? "accept" : "decline",
        };
      }
      if (method === "item/fileChange/requestApproval") {
        const p = FileApproval.safeParse(params);
        return {
          decision:
            p.success && p.data.threadId === threadId ? "accept" : "decline",
        };
      }
      throw new Error("declined");
    };

    let session: Awaited<ReturnType<typeof start>>;
    try {
      session = await start(
        bin,
        auth,
        spec.cwd,
        sessionConfig(spec),
        onRequest,
        (method, params) => listener?.(method, params),
      );
    } catch (error) {
      release?.();
      if (error instanceof RuntimeRefused) throw error;
      throw new RuntimeRefused("Codex did not start");
    }
    const { rpc, proc } = session;
    rpc.onClose(() => onCloseWake?.());
    const refuse = (message: string): never => {
      throw new RuntimeRefused(message);
    };
    try {
      const found = await account(rpc).catch(() =>
        refuse("Codex did not start"),
      );
      const email = found?.email?.toLowerCase();
      if (email && denied.has(email))
        refuse("this Codex account is refused on this Hub");
      if (auth.mode === "subscription" && found?.type !== "chatgpt")
        refuse(
          "Codex is not signed in with ChatGPT; sign in from Settings > Runtimes, or switch Codex to API-key mode",
        );
      if (auth.mode === "api-key" && found?.type === "chatgpt")
        refuse(
          "Codex is signed in with ChatGPT but this Hub uses it in API-key mode; sign out in Settings > Runtimes",
        );
      const mcp = spec.mcp.stdio();
      const noNative = spec.disableNativeTools === true;
      const thread = {
        approvalPolicy: noNative ? "on-request" : "never",
        ...(model ? { model } : {}),
        sandbox: noNative ? "read-only" : "danger-full-access",
        cwd: spec.cwd,
        config: {
          web_search:
            noNative || spec.disableNativeWebSearch ? "disabled" : "live",
          mcp_servers: {
            hub: {
              command: mcp.command,
              args: mcp.args,
              env: mcp.env,
              default_tools_approval_mode: "approve",
            },
          },
        },
      };
      let result: z.infer<typeof ThreadResult> | undefined;
      if (spec.resumeId)
        result = await rpc
          .request(
            "thread/resume",
            { threadId: spec.resumeId, ...thread },
            REQUEST_MS,
          )
          .then((r) => ThreadResult.parse(r))
          .catch(() => undefined);
      if (!result && spec.handoff) handoff = spec.handoff;
      result ??= ThreadResult.parse(
        await rpc.request("thread/start", thread, REQUEST_MS),
      );
      threadId = result.thread.id;
      sessionResolvedModel = sanitizeUpstreamModelId(
        result.model ?? result.thread.model,
      );
    } catch (error) {
      proc.kill();
      release?.();
      if (error instanceof RuntimeRefused) throw error;
      throw new RuntimeRefused("Codex did not start");
    }

    return {
      get resumeId() {
        return threadId;
      },
      async *turn(input, signal) {
        const events = createEventQueue<RuntimeEvent>();
        onCloseWake = events.wake;
        let finished = false;
        let usageTotal = -1;
        let turnResolvedModel = sessionResolvedModel;
        let lastReportedModel: string | undefined;
        const reportModel = (raw: unknown) => {
          const clean = sanitizeUpstreamModelId(raw);
          if (!clean) return;
          turnResolvedModel = clean;
          sessionResolvedModel = clean;
          if (clean === lastReportedModel) return;
          lastReportedModel = clean;
          events.push({ type: "model_info", resolvedModel: clean });
        };
        const streamed = new Map<string, string>();
        let latest: string | undefined;
        let final: string | undefined;
        const narrate = (text: string | undefined) => {
          if (text?.trim()) events.push({ type: "narration", text });
        };
        const started = new Set<string>();
        const emitCall = (item: z.infer<typeof Item>) => {
          if (started.has(item.id)) return;
          started.add(item.id);
          if (item.type === "commandExecution")
            events.push({
              type: "tool_call",
              id: item.id,
              tool: "shell",
              args: {
                command: item.command ?? "",
                ...(item.cwd ? { cwd: item.cwd } : {}),
              },
              risk: "exec",
            });
          else if (item.type === "webSearch")
            events.push({
              type: "tool_call",
              id: item.id,
              tool: "web_search",
              args: {
                query: item.query ?? "",
              },
              risk: "read",
            });
          else if (item.type === "collabAgentToolCall") {
            const cleanModel = sanitizeUpstreamModelId(item.model);
            events.push({
              type: "tool_call",
              id: item.id,
              tool: "collab_agent",
              args: {
                ...(item.tool ? { action: item.tool } : {}),
                ...(item.receiverThreadIds?.length
                  ? { receiverThreadIds: item.receiverThreadIds }
                  : {}),
                ...(cleanModel ? { model: cleanModel } : {}),
                ...(item.reasoningEffort
                  ? { reasoningEffort: item.reasoningEffort }
                  : {}),
                ...(item.prompt ? { prompt: item.prompt.slice(0, 500) } : {}),
                ...(item.agentsStates
                  ? { agentsStates: item.agentsStates }
                  : {}),
              },
              risk: "read",
            });
          } else
            events.push({
              type: "tool_call",
              id: item.id,
              tool: "apply_patch",
              args: {
                changes: (item.changes ?? []).map((c) => ({
                  path: c.path,
                  kind: c.kind.type,
                })),
              },
              risk: "write",
            });
        };
        listener = (method, params) => {
          if (method === "item/agentMessage/delta") {
            const p = Delta.safeParse(params);
            if (!p.success || p.data.threadId !== threadId) return;
            const id = p.data.itemId ?? "";
            streamed.set(id, (streamed.get(id) ?? "") + p.data.delta);
          } else if (method === "item/reasoning/summaryTextDelta") {
            const p = Delta.safeParse(params);
            if (p.success && p.data.threadId === threadId)
              events.push({ type: "reasoning", text: p.data.delta });
          } else if (method === "item/started" || method === "item/completed") {
            const b = Boundary.safeParse(params);
            if (!b.success || b.data.threadId !== threadId) return;
            const { item: seen } = b.data;
            if (method === "item/started" && seen.type !== "userMessage") {
              narrate(latest);
              latest = undefined;
            }
            if (seen.type === "imageGeneration") {
              if (method !== "item/completed") return;
              const g = GeneratedImage.safeParse(params);
              const bytes = g.success
                ? generatedImage(home, g.data.item)
                : null;
              if (bytes) events.push({ type: "image", bytes });
              return;
            }
            if (seen.type === "agentMessage") {
              if (method !== "item/completed") return;
              const text = seen.text || streamed.get(seen.id) || "";
              streamed.delete(seen.id);
              if (seen.phase === "commentary") narrate(text);
              else if (seen.phase === "final_answer") {
                narrate(final);
                final = text;
              } else {
                narrate(latest);
                latest = text;
              }
              return;
            }
            const p = ItemEvent.safeParse(params);
            if (!p.success || p.data.threadId !== threadId) return;
            const item = p.data.item;
            if (item.type === "subAgentActivity") {
              const agentId = item.agentThreadId ?? item.id;
              const cleanModel = sanitizeUpstreamModelId(item.model);
              const kindLower = (item.kind ?? "").toLowerCase();
              const status =
                kindLower.includes("fail") || kindLower.includes("error")
                  ? "failed"
                  : kindLower.includes("interrupt") ||
                      kindLower.includes("cancel") ||
                      kindLower.includes("close") ||
                      kindLower.includes("shutdown")
                    ? "cancelled"
                    : kindLower.includes("complete") ||
                        kindLower.includes("finish")
                      ? "completed"
                      : "running";
              events.push({
                type: "subagent_update",
                agentId,
                ...(item.agentPath ? { name: item.agentPath } : {}),
                ...(cleanModel ? { model: cleanModel } : {}),
                ...(item.reasoningEffort
                  ? { reasoning: item.reasoningEffort }
                  : {}),
                status,
              });
              return;
            }
            if (
              item.type !== "commandExecution" &&
              item.type !== "fileChange" &&
              item.type !== "webSearch" &&
              item.type !== "collabAgentToolCall"
            )
              return;
            if (item.changes) fileChanges.set(item.id, item.changes);
            emitCall(item);
            if (method === "item/completed") {
              if (item.type === "collabAgentToolCall") {
                const cleanModel = sanitizeUpstreamModelId(item.model);
                const callStatus =
                  item.status === "failed"
                    ? "error"
                    : item.status === "interrupted"
                      ? "cancelled"
                      : "ok";
                if (
                  item.receiverThreadIds?.length ||
                  item.agentsStates ||
                  cleanModel
                ) {
                  events.push({
                    type: "subagent_update",
                    agentId: item.id,
                    ...(cleanModel ? { model: cleanModel } : {}),
                    ...(item.reasoningEffort
                      ? { reasoning: item.reasoningEffort }
                      : {}),
                    ...(item.receiverThreadIds?.length
                      ? { receiverThreadIds: item.receiverThreadIds }
                      : {}),
                    ...(item.agentsStates
                      ? { agentsStates: item.agentsStates }
                      : {}),
                    ...(callStatus !== "ok"
                      ? {
                          status:
                            callStatus === "cancelled" ? "cancelled" : "failed",
                        }
                      : {}),
                  });
                }
                events.push({
                  type: "tool_result",
                  id: item.id,
                  status: callStatus,
                  output: item.tool
                    ? `Collab agent ${item.tool} (${item.status ?? "completed"}).`
                    : "Collab agent step completed.",
                });
                return;
              }
              events.push({
                type: "tool_result",
                id: item.id,
                status:
                  item.type === "webSearch"
                    ? item.status === "declined"
                      ? "denied"
                      : item.status === "failed"
                        ? "error"
                        : "ok"
                    : item.status === "declined"
                      ? "denied"
                      : item.status === "completed" &&
                          (item.exitCode ?? 0) === 0
                        ? "ok"
                        : "error",
                output:
                  item.type === "webSearch"
                    ? item.query
                      ? `Searched the web for ${JSON.stringify(item.query)}.`
                      : "Searched the web."
                    : item.type === "commandExecution"
                      ? (item.aggregatedOutput ?? "")
                      : (item.changes ?? [])
                          .map((c) => `${c.kind.type} ${c.path}`)
                          .join("\n"),
              });
            }
          } else if (method === "thread/tokenUsage/updated") {
            const p = TokenUsage.safeParse(params);
            if (
              !p.success ||
              p.data.threadId !== threadId ||
              p.data.tokenUsage.total.totalTokens === usageTotal
            )
              return;
            usageTotal = p.data.tokenUsage.total.totalTokens;
            const last = p.data.tokenUsage.last;
            events.push({
              type: "usage",
              inputTokens: last.inputTokens,
              outputTokens: last.outputTokens,
              cachedInputTokens: last.cachedInputTokens,
            });
          } else if (method === "account/rateLimits/updated") {
            const p = RateLimits.safeParse(params);
            if (!p.success) return;
            const reached = !!p.data.rateLimits.rateLimitReachedType;
            for (const w of windowsOf(p.data.rateLimits)) {
              windows.set(w.name, w);
              events.push({
                type: "rate_limit",
                window: w.name,
                status:
                  reached || w.usedPercent >= 100 ? "rejected" : "allowed",
                usedPercent: w.usedPercent,
                ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
              });
            }
          } else if (method === "model/rerouted") {
            const p = ModelRerouted.safeParse(params);
            if (!p.success || p.data.threadId !== threadId) return;
            const to = sanitizeUpstreamModelId(p.data.toModel);
            const from = sanitizeUpstreamModelId(p.data.fromModel);
            if (to) {
              reportModel(to);
              if (from && from !== to) {
                events.push({
                  type: "warning",
                  message: `Codex rerouted this turn from "${from}" to "${to}".`,
                });
              }
            }
          } else if (method === "turn/completed") {
            const p = TurnCompleted.safeParse(params);
            if (!p.success || p.data.threadId !== threadId) return;
            finished = true;
            if (p.data.turn.status === "completed") {
              reportModel(
                p.data.model ?? p.data.turn.model ?? turnResolvedModel,
              );
              const open = [...streamed.values()];
              streamed.clear();
              if (final === undefined && latest === undefined)
                latest = open.pop();
              for (const text of open) narrate(text);
              if (final !== undefined) narrate(latest);
              const answer = final ?? latest;
              if (answer) events.push({ type: "text", text: answer });
              events.push({ type: "done" });
            } else if (p.data.turn.status !== "interrupted")
              events.push({ type: "error", message: "codex turn failed" });
            else events.wake();
          }
        };
        let turnId: string | undefined;
        const interrupt = () => {
          if (turnId)
            void rpc
              .request("turn/interrupt", { threadId, turnId }, REQUEST_MS)
              .catch(() => {});
        };
        signal.addEventListener("abort", interrupt, { once: true });
        const prepared = codexTurnImages(input.images);
        let audioSupported = false;
        if (input.audio?.length) {
          const targetModel = model?.trim() || undefined;
          if (!isAudioCacheFresh(accountId)) {
            try {
              await listModelsOnRpc(rpc, accountId);
            } catch {
              /* Fail closed when live model modalities cannot be probed. */
            }
          }
          audioSupported = modelSupportsAudio(accountId, targetModel);
        }
        const preparedAudio = codexTurnAudio(input.audio, audioSupported);
        const text = [
          ...(handoff ? [formatHandoff(handoff)] : []),
          input.text,
          ...prepared.notes,
          ...preparedAudio.notes,
        ]
          .filter((s) => s !== "")
          .join("\n\n");
        handoff = "";
        try {
          try {
            const startedTurn = TurnResult.parse(
              await rpc.request(
                "turn/start",
                {
                  threadId,
                  input: [
                    { type: "text", text, text_elements: [] },
                    ...prepared.items,
                    ...preparedAudio.items,
                  ],
                  ...(model ? { model } : {}),
                  ...(reasoning ? { effort: reasoning } : {}),
                },
                REQUEST_MS,
              ),
            );
            turnId = startedTurn.turn.id;
            const startedModel = sanitizeUpstreamModelId(
              startedTurn.model ?? startedTurn.turn.model,
            );
            if (startedModel) {
              turnResolvedModel = startedModel;
              sessionResolvedModel = startedModel;
            }
          } catch {
            if (!signal.aborted)
              yield { type: "error", message: "codex did not start the turn" };
            return;
          }
          if (signal.aborted) interrupt();
          for (;;) {
            const event = events.shift();
            if (event) {
              yield event;
              if (event.type === "done" || event.type === "error") return;
              continue;
            }
            if (finished) return;
            if (rpc.closed) {
              if (!signal.aborted)
                yield { type: "error", message: "codex exited" };
              return;
            }
            await events.wait();
          }
        } finally {
          listener = undefined;
          onCloseWake = undefined;
          signal.removeEventListener("abort", interrupt);
        }
      },
      async setModel(next, level) {
        model = next;
        reasoning = level;
      },
      async close() {
        proc.kill();
        release?.();
      },
    };
  }
}

export async function codexSignIn(
  path: string,
  options: {
    dataDir: string;
    accountId?: string;
    env: Readonly<Record<string, string | undefined>>;
    auth: CodexAuthMode;
    denyAccounts?: readonly string[];
    spawn?: CodexSpawn;
    timeoutMs?: number;
  },
): Promise<Pick<HarnessView, "signIn" | "account">> {
  if (options.auth.mode === "api-key")
    return { signIn: options.auth.apiKey ? "signed-in" : "signed-out" };
  const home = accountDirs(options.dataDir, "codex", options.accountId).home;
  await mkdir(home, { recursive: true, mode: 0o700 });
  const proc = (options.spawn ?? codexSpawn)(
    [path, ...overrides({ forced_login_method: "chatgpt" }), "app-server"],
    {
      env: { ...hubChildEnv(options.env), HOME: home, CODEX_HOME: home },
      cwd: home,
    },
  );
  const rpc = connect(
    proc,
    async () => {
      throw new Error("declined");
    },
    () => {},
  );
  const ms = options.timeoutMs ?? 5000;
  try {
    await rpc.request(
      "initialize",
      {
        clientInfo: { name: "bokybot", title: "BokyBot Hub", version: "1" },
        capabilities: null,
      },
      ms,
    );
    rpc.notify("initialized");
    const found = Account.parse(
      await rpc.request("account/read", {}, ms),
    ).account;
    if (found?.type !== "chatgpt") return { signIn: "signed-out" };
    const account = z.email().max(320).safeParse(found.email).data;
    const denied = new Set(options.denyAccounts?.map((a) => a.toLowerCase()));
    return {
      signIn:
        account && denied.has(account.toLowerCase()) ? "refused" : "signed-in",
      ...(account ? { account } : {}),
    };
  } catch {
    return { signIn: "unknown" };
  } finally {
    proc.kill();
  }
}
