/**
 * DF-39: a generic ACP (Agent Client Protocol) brain for OpenCode, Gemini CLI, Grok CLI and
 * custom agents, driven as a stdio child speaking JSON-RPC lines. No agent gets a port
 * (`opencode serve` is never used). The Hub advertises no file or terminal capability, so
 * every tool runs in the agent and asks through `session/request_permission`, which the Hub
 * answers via `SessionSpec.approve` (`docs/design/runtime-brains.md`). Each session runs in
 * bubblewrap holding it to `SessionSpec.sandbox`, and an agent that can't be gated that way
 * is refused unless the operator opted in as unsafe.
 *
 * Everything the agent sends is untrusted: frames are schema-checked, bounded by
 * `LIMITS.frameBytes`, and its error text is never forwarded.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { LIMITS, type Risk, type RuntimeId } from "@bokybot/protocol";
import { z } from "zod";
import { HANDOFF_LEAD } from "./history.ts";
import {
  type RuntimeAdapter,
  type RuntimeApproval,
  type RuntimeEvent,
  type RuntimeInstall,
  type RuntimeModel,
  RuntimeRefused,
  type RuntimeSandbox,
  type RuntimeSession,
  type SessionSpec,
} from "./types.ts";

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

const PROTOCOL_VERSION = 1;
const SETUP_MS = 60_000;
const SIGN_IN_MS = 5 * 60_000;
/** ACP's `auth_required` error code. */
const AUTH_REQUIRED = -32000;
const OUTPUT = 16_000;

const Id = z.union([z.string().max(256), z.number()]);
const Frame = z.object({
  jsonrpc: z.literal("2.0"),
  id: Id.nullable().optional(),
  method: z.string().max(100).optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  // OB-73: the message and data are read only to recognise a known failure; they are never
  // forwarded (the Hub writes every sentence a user sees). A malformed message still rejects
  // the request, as before: the frame itself is what matters.
  error: z
    .object({
      code: z.number(),
      message: z.string().max(4000).optional().catch(undefined),
      data: z.unknown().optional(),
    })
    .optional(),
});
const Init = z.object({
  protocolVersion: z.number(),
  agentCapabilities: z
    .object({
      loadSession: z.boolean().optional(),
      // OB-47: an ACP agent says whether it takes image content blocks.
      promptCapabilities: z
        .object({ image: z.boolean().optional() })
        .optional(),
      // OB-98: an agent that takes folders beside its cwd says so (OpenCode 2.4).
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
const Models = z
  .object({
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
/** ACP session config options; OpenCode offers its models only this way. */
const ConfigOptions = z
  .array(
    z.object({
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
    }),
  )
  .max(64)
  .nullable()
  .optional()
  // Options the Hub can't read must not cost the session; it falls back to `models`.
  .catch(undefined);
type ConfigOptions = z.infer<typeof ConfigOptions>;
const modelOption = (config: ConfigOptions) =>
  config?.find((o) => o.category === "model" || o.id === "model");
const Opened = z
  .object({ models: Models, configOptions: ConfigOptions })
  .nullable();
const Created = z.object({
  sessionId: z.string().min(1).max(256),
  models: Models,
  configOptions: ConfigOptions,
});
const Configured = z.object({ configOptions: ConfigOptions }).nullable();
const Prompted = z.object({
  stopReason: z.string().max(64),
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cachedReadTokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
const ToolCall = z.object({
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
type ToolCall = z.infer<typeof ToolCall>;
const Update = z.object({
  sessionId: z.string().max(256),
  update: z.looseObject({ sessionUpdate: z.string().max(64) }),
});
const Chunk = z.object({
  content: z.object({ type: z.string(), text: z.string().optional() }),
});
const Permission = z.object({
  sessionId: z.string().max(256),
  toolCall: ToolCall,
  options: z
    .array(
      z.object({
        optionId: z.string().min(1).max(256),
        kind: z.string().max(32),
      }),
    )
    .max(16),
});
const Text = z.object({
  type: z.literal("content"),
  content: z.object({ type: z.literal("text"), text: z.string() }),
});
const Diff = z.object({ type: z.literal("diff"), path: z.string().max(4096) });

/**
 * ACP tool kinds, as the names `runtimeApprovalPolicy` knows and the risk they carry. An
 * unknown kind asks as `exec`: a kind can only lower the risk when the Hub knows it.
 */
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
const kind = (call: ToolCall) =>
  KINDS[call.kind ?? ""] ?? { tool: "other", risk: "exec" as const };

const HUB_MCP_TITLE =
  /^(?:mcp__boky__|mcp_boky_|boky[:/])(?:tool_search|tool_describe|tool_call)\b|^(?:tool_search|tool_describe|tool_call)$/i;
const HUB_MCP_KEYS = new Set([
  "name",
  "args",
  "query",
  "toolSummary",
  "toolAction",
]);

/**
 * True only for calls routed to BokyBot's own `boky` Hub MCP server (`tool_search`,
 * `tool_describe`, `tool_call`). Those execute inside the Hub's own tool pipeline (with its
 * own policy, audit, and approval cards), so asking `spec.approve` beforehand is a double
 * approval layer (HA-01).
 */
export function isHubMcpToolCall(
  call: Pick<ToolCall, "title" | "rawInput">,
  tool: string,
): boolean {
  if (tool !== "other") return false;
  if (HUB_MCP_TITLE.test(call.title?.trim() ?? "")) return true;
  const raw = call.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 0 || !keys.every((k) => HUB_MCP_KEYS.has(k)))
    return false;
  if (typeof rec.name === "string" && rec.name.startsWith("mcp_hub_"))
    return true;
  return typeof rec.query === "string";
}
const argsOf = (call: ToolCall): Record<string, unknown> => {
  const paths = (call.locations ?? []).map((l) => l.path);
  const where = paths.length ? { locations: paths } : {};
  const raw = call.rawInput;
  if (raw && typeof raw === "object" && Object.keys(raw).length)
    return Array.isArray(raw)
      ? { input: raw, ...where }
      : { ...(raw as Record<string, unknown>), ...where };
  // INV-11: Gemini CLI 0.66 asks without `rawInput`; its command is only in the title and
  // content, so those reach the policy as arguments instead of being dropped.
  const details = (call.content ?? []).flatMap((c) => {
    const text = Text.safeParse(c);
    if (text.success) return [text.data.content.text];
    const diff = Diff.safeParse(c);
    return diff.success ? [diff.data.path] : [];
  });
  return {
    ...(call.title ? { title: call.title } : {}),
    ...(details.length ? { details } : {}),
    ...where,
  };
};
const outputOf = (call: ToolCall) => {
  const parts = (call.content ?? []).flatMap((c) => {
    const text = Text.safeParse(c);
    if (text.success) return [text.data.content.text];
    const diff = Diff.safeParse(c);
    return diff.success ? [`edited ${diff.data.path}`] : [];
  });
  if (parts.length) return parts.join("\n").slice(0, OUTPUT);
  if (call.rawOutput === undefined) return "";
  try {
    return JSON.stringify(call.rawOutput).slice(0, OUTPUT);
  } catch {
    return "";
  }
};

class AcpError extends Error {
  /**
   * OB-73: the agent's own error payload, kept only so an adapter can recognise a known
   * failure (out of credits). Its text is untrusted and is never shown as an error message.
   */
  constructor(
    readonly code: number,
    readonly detail?: {
      code?: number;
      message?: string | undefined;
      data?: unknown;
    },
  ) {
    super("acp request failed");
  }
}

/** JSON-RPC over one transport. Requests the agent sends go to `serve`. */
function connect(
  transport: AcpTransport,
  serve: {
    request(method: string, params: unknown): Promise<unknown>;
    notify(method: string, params: unknown): void;
  },
) {
  let next = 0;
  let ended = false;
  const pending = new Map<
    number,
    { resolve(v: unknown): void; reject(e: Error): void }
  >();
  const send = (frame: object) => {
    if (!ended) transport.write(`${JSON.stringify(frame)}\n`);
  };
  void (async () => {
    try {
      for await (const line of transport.lines) {
        let frame: z.infer<typeof Frame>;
        try {
          frame = Frame.parse(JSON.parse(line));
        } catch {
          continue;
        }
        const { id, method } = frame;
        if (method === undefined) {
          const waiter = typeof id === "number" ? pending.get(id) : undefined;
          if (!waiter || typeof id !== "number") continue;
          pending.delete(id);
          if (frame.error)
            waiter.reject(new AcpError(frame.error.code, frame.error));
          else waiter.resolve(frame.result ?? null);
        } else if (id !== undefined && id !== null) {
          serve.request(method, frame.params).then(
            (result) => send({ jsonrpc: "2.0", id, result }),
            () =>
              send({
                jsonrpc: "2.0",
                id,
                error: { code: -32601, message: "method not supported" },
              }),
          );
        } else serve.notify(method, frame.params);
      }
    } catch {
      /* A broken stream ends the connection like an exit. */
    }
    ended = true;
    for (const waiter of pending.values())
      waiter.reject(new Error("acp agent exited"));
    pending.clear();
  })();
  return {
    request(method: string, params: unknown, signal?: AbortSignal) {
      if (ended) return Promise.reject(new Error("acp agent exited"));
      const id = ++next;
      return new Promise<unknown>((resolve, reject) => {
        const abort = () => {
          pending.delete(id);
          reject(new Error("acp request aborted"));
        };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) return abort();
        pending.set(id, {
          resolve: (v) => {
            signal?.removeEventListener("abort", abort);
            resolve(v);
          },
          reject: (e) => {
            signal?.removeEventListener("abort", abort);
            reject(e);
          },
        });
        send({ jsonrpc: "2.0", id, method, params });
      });
    },
    notify(method: string, params: unknown) {
      send({ jsonrpc: "2.0", method, params });
    },
  };
}

/** Runs the agent with stderr dropped: it may print tokens or paths (design § Security). */
export const acpSpawn: AcpSpawn = ({ path, args, env, cwd }) => {
  // Its own process group, so closing it also stops the tool processes it started.
  const group = process.platform !== "win32";
  const child = Bun.spawn([path, ...args], {
    env,
    ...(cwd ? { cwd } : {}),
    detached: group,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  return {
    write: (line) => {
      try {
        child.stdin.write(line);
        child.stdin.flush();
      } catch {
        /* The agent has exited; its pending requests fail on stdout's end. */
      }
    },
    lines: acpFrames(child.stdout),
    close: async () => {
      try {
        if (group) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* The group is already gone. */
      }
      child.kill("SIGKILL");
      await child.exited;
    },
  };
};

/**
 * The agent's stdout as newline-delimited frames, bounded in bytes (Sol, OB-10): a frame, or
 * the unfinished one still buffered, longer than `LIMITS.frameBytes` ends the stream, so a
 * multibyte line can't slip past a limit counted in characters.
 */
export async function* acpFrames(
  stdout: ReadableStream<Uint8Array>,
  limit: number = LIMITS.frameBytes,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const reader = stdout.getReader();
  let parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      let start = 0;
      for (;;) {
        const newline = value.indexOf(0x0a, start);
        const end = newline < 0 ? value.length : newline;
        size += end - start;
        if (size > limit) return;
        parts.push(value.subarray(start, end));
        if (newline < 0) break;
        const frame = new Uint8Array(size);
        let at = 0;
        for (const part of parts) {
          frame.set(part, at);
          at += part.length;
        }
        yield decoder.decode(frame);
        parts = [];
        size = 0;
        start = newline + 1;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export type BwrapProcMode = "proc" | "ro-proc" | "tmpfs";

const bwrapModes = new Map<string, BwrapProcMode>();

/** How bubblewrap mounts /proc for this binary (`proc` normally, `ro-proc` or `tmpfs` inside hardened containers). */
export function bwrapProcMode(path?: string): BwrapProcMode {
  return (path ? bwrapModes.get(path) : undefined) ?? "proc";
}

/** Bubblewrap arguments that mount `/proc` for the resolved mode. */
export function bwrapProcArgs(mode: BwrapProcMode): readonly string[] {
  if (mode === "ro-proc") return ["--ro-bind", "/proc", "/proc"];
  if (mode === "tmpfs") return ["--tmpfs", "/proc"];
  return ["--proc", "/proc"];
}

/** DF-39: bubblewrap, when it can build a sandbox on this host (user namespaces or proc mounts may be restricted). */
export async function findBwrap(PATH?: string): Promise<string | undefined> {
  const path = Bun.which("bwrap", PATH ? { PATH } : undefined);
  if (!path) return undefined;
  for (const mode of ["proc", "ro-proc", "tmpfs"] as const) {
    try {
      const probe = Bun.spawn(
        [
          path,
          ...["--ro-bind", "/", "/", "--dev", "/dev"],
          ...bwrapProcArgs(mode),
          ...["--unshare-pid", "--", "true"],
        ],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      );
      if ((await probe.exited) === 0) {
        bwrapModes.set(path, mode);
        return path;
      }
    } catch {
      // Fall through to try next /proc mount mode.
    }
  }
  bwrapModes.delete(path);
  return undefined;
}

/** Kept readable (DNS, TLS, users) or replaced by the sandbox's own, never hidden. */
const SYSTEM = new Set(["/etc", "/sys", "/proc", "/dev"]);
const within = (path: string, root: string) => {
  const diff = relative(root, path);
  return diff === "" || (!diff.startsWith("..") && !isAbsolute(diff));
};

/**
 * DF-34/DF-39: bubblewrap arguments that hold the agent, and every tool it starts, to
 * `sandbox`, so an approved `sh script.sh` can do no more than the policy saw: the filesystem
 * is read-only, the deny list (the Hub's data dir, keys, sockets) is hidden, and only the
 * bot's roots, the agent's own HOME and a private /tmp are writable.
 */
export async function bwrapArgs(
  sandbox: RuntimeSandbox,
  agent: {
    install: string;
    cwd: string;
    home?: string | undefined;
    tmp?: string | undefined;
    /** Disk-backed per-session temp folder bound read-write (for runtimes like Antigravity that unpack ~1 GB). */
    diskTmp?: string | undefined;
    socket?: string | undefined;
    /** OB-29: more private socket folders the agent's children reach the Hub through. */
    sockets?: readonly string[];
    /**
     * OB-29: paths hidden even inside a writable root (an agent's project config, which
     * could start programs): a folder becomes an empty tmpfs, a file reads as empty.
     */
    masks?: readonly { path: string; dir: boolean }[];
    /** How bubblewrap mounts /proc (`proc` by default, `ro-proc` or `tmpfs` inside hardened containers). */
    proc?: BwrapProcMode | undefined;
  },
): Promise<string[]> {
  const hidden: { path: string; dir: boolean }[] = [];
  for (const path of sandbox.deny) {
    try {
      const real = await realpath(path);
      if (!SYSTEM.has(path) && !SYSTEM.has(real))
        hidden.push({ path: real, dir: (await stat(real)).isDirectory() });
    } catch {
      /* Nothing there to read. */
    }
  }
  const hide = (list: readonly (typeof hidden)[number][]) =>
    list.flatMap((h) =>
      h.dir ? ["--tmpfs", h.path] : ["--ro-bind", "/dev/null", h.path],
    );
  const tmp = agent.tmp ? await realpath(agent.tmp).catch(() => "") : "";
  const diskTmp = agent.diskTmp
    ? await realpath(agent.diskTmp).catch(() => "")
    : "";
  // The agent's own install may sit in the hidden data dir (DF-33 managed runtimes).
  const nested = agent.install.indexOf("/node_modules/");
  const install =
    nested > 0 ? agent.install.slice(0, nested) : dirname(agent.install);
  const resolv = await realpath("/etc/resolv.conf").catch(() => "");
  return [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    ...bwrapProcArgs(agent.proc ?? "proc"),
    "--unshare-pid",
    "--die-with-parent",
    "--tmpfs",
    "/tmp",
    ...(tmp && tmp !== "/tmp" && tmp !== diskTmp ? ["--tmpfs", tmp] : []),
    ...hide(hidden),
    "--ro-bind-try",
    install,
    install,
    ...(agent.home ? ["--bind-try", agent.home, agent.home] : []),
    ...(diskTmp ? ["--bind", diskTmp, diskTmp] : []),
    ...sandbox.writableRoots.flatMap((r) => ["--bind", r, r]),
    // OB-98: the rules folder (the cwd) is shown inside the hidden data dir, read-only.
    ...(sandbox.readOnly ?? []).flatMap((r) => ["--ro-bind", r, r]),
    ...(agent.socket
      ? ["--bind-try", dirname(agent.socket), dirname(agent.socket)]
      : []),
    ...(agent.sockets ?? []).flatMap((s) => [
      "--bind-try",
      dirname(s),
      dirname(s),
    ]),
    // A protected folder inside a writable root (`~/.ssh` under a home root) stays hidden.
    ...hide(
      hidden.filter((h) =>
        sandbox.writableRoots.some((r) => within(h.path, r)),
      ),
    ),
    ...hide(agent.masks ?? []),
    ...(hidden.some((h) => within(resolv, h.path))
      ? ["--ro-bind", resolv, resolv]
      : []),
    "--chdir",
    agent.cwd,
  ];
}

export interface AcpRuntimeOptions {
  /** `acp:<agent>`. */
  id: RuntimeId;
  /** The arguments that start the agent's ACP mode (`acp`, `--acp`). */
  args: readonly string[];
  /** Where the agent is, checked before every session (DF-33 verification for managed ones). */
  detect(): Promise<RuntimeInstall>;
  /** An allow-listed env with the agent's own HOME, never the Hub's (`child-env.ts`). */
  env: Record<string, string>;
  /** The agent's own state folder (a managed HOME): writable inside its sandbox. */
  home?: string;
  /**
   * INV-11: whether every tool the agent runs asks first, with its arguments. OpenCode does
   * once forced to (`OPENCODE_PERMISSION`); Gemini CLI runs reads unasked and asks without
   * arguments, and a custom agent is unknown, so those refuse to start.
   */
  gated: boolean;
  /** UNSAFE, off by default: run an agent that can't be gated anyway (still sandboxed). */
  unsafeAllowUngated?: boolean;
  /**
   * OB-98: the agent loads the rules file the Hub wrote in its session cwd itself
   * (verified for Grok and OpenCode, `docs/design/harness-rules-file.md`), so no
   * instructions go with the first turn. Absent (a custom agent): they still do.
   */
  loadsRulesFile?: boolean;
  /** OB-98: variables only one session's agent gets (OpenCode's rules-file path). */
  sessionEnv?(spec: SessionSpec): Record<string, string>;
  /** Where a working bubblewrap is; tests inject it. */
  bwrap?: () => Promise<string | undefined>;
  spawn?: AcpSpawn;
  setupMs?: number;
  /**
   * OB-73: recognises a known failure in the agent's own error payload and returns the Hub's
   * fixed sentence for it; undefined keeps the generic one. It gets the error's `message`
   * and `data` only to match, and its text is never forwarded (INV-01).
   */
  errorText?(error: unknown): string | undefined;
  /**
   * OB-69d: the model id the agent is actually asked for, when it differs from the one the
   * Hub validated against the agent's own catalog. A pooled Grok account sends
   * `<prefix>/<model>` so the proxy picks that one credential; the catalog still lists the
   * plain id, which is what the brain picker shows and what `setModel` checks first.
   */
  modelFor?(model: string): string;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export function acpRuntime(options: AcpRuntimeOptions): RuntimeAdapter {
  const spawn = options.spawn ?? acpSpawn;
  const setupMs = options.setupMs ?? SETUP_MS;
  /**
   * OB-73: the Hub's own sentence for an agent failure it recognises, or undefined for the
   * generic one. The agent's text goes in and nothing comes back out except a constant.
   */
  const knownFailure = (e: unknown): string | undefined => {
    try {
      return options.errorText?.(e instanceof AcpError ? e.detail : e);
    } catch {
      return undefined;
    }
  };
  let auth: "signed-in" | "signed-out" | "unknown" = "unknown";
  let catalog: RuntimeModel[] = [];
  /** The instructions each session last saw, so a resumed one only gets changes. */
  const sent = new Map<string, string>();
  async function start(
    cwd?: string,
    confine?: { sandbox: RuntimeSandbox; socket?: string | undefined },
    env: Record<string, string> = options.env,
  ) {
    const install = await options.detect();
    if (!install.path) throw new Error("acp agent unavailable");
    if (!confine)
      return spawn({
        path: install.path,
        args: [...options.args],
        env,
        ...(cwd ? { cwd } : {}),
      });
    // DF-34: a session never runs unconfined; without bubblewrap it does not run at all.
    const bwrap = await (
      options.bwrap ?? (() => findBwrap(options.env.PATH))
    )();
    if (!bwrap)
      throw new RuntimeRefused(
        "the agent can't be sandboxed on this Hub: install bubblewrap (bwrap) with user namespaces enabled",
      );
    return spawn({
      path: bwrap,
      args: [
        ...(await bwrapArgs(confine.sandbox, {
          install: install.path,
          cwd: cwd ?? "/",
          home: options.home,
          tmp: options.env.TMPDIR,
          socket: confine.socket,
          proc: bwrapProcMode(bwrap),
        })),
        "--",
        install.path,
        ...options.args,
      ],
      env,
      ...(cwd ? { cwd } : {}),
    });
  }
  const initialize = async (rpc: ReturnType<typeof connect>) => {
    const init = Init.parse(
      await rpc.request(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "bokybot-hub", version: "1.0.0" },
        },
        AbortSignal.timeout(setupMs),
      ),
    );
    if (init.protocolVersion !== PROTOCOL_VERSION)
      throw new Error("acp protocol version unsupported");
    return init;
  };
  return {
    id: options.id,
    detect: () => options.detect(),
    authStatus: async () => ({ status: auth }),
    async *signIn() {
      let transport: AcpTransport | undefined;
      let probe: string | undefined;
      try {
        probe = await mkdtemp(join(tmpdir(), "boky-acp-"));
        transport = await start(probe);
        const rpc = connect(transport, {
          request: () => Promise.reject(new Error("unsupported")),
          notify: () => {},
        });
        const method = (await initialize(rpc)).authMethods?.[0];
        if (method)
          await rpc.request(
            "authenticate",
            { methodId: method.id },
            AbortSignal.timeout(SIGN_IN_MS),
          );
        // An `authenticate` answer proves nothing (OpenCode 1.19 returns `{}` and logs in only
        // from its terminal), so a session must open before the Hub calls it signed in.
        try {
          await rpc.request(
            "session/new",
            { cwd: probe, mcpServers: [] },
            AbortSignal.timeout(setupMs),
          );
        } catch (e) {
          if (!(e instanceof AcpError && e.code === AUTH_REQUIRED)) throw e;
          auth = "signed-out";
          yield {
            kind: "error",
            message:
              "the agent needs its own login: run its login command on the Hub, then try again",
          };
          return;
        }
        auth = "signed-in";
        yield { kind: "done" };
      } catch {
        yield { kind: "error", message: "the agent did not sign in" };
      } finally {
        transport?.close();
        if (probe) await rm(probe, { recursive: true, force: true });
      }
    },
    models: async () => catalog.map((m) => ({ ...m, reasoning: [] })),
    usage: async () => null,
    async openSession(spec): Promise<RuntimeSession> {
      if (!options.gated && !options.unsafeAllowUngated)
        throw new Error(
          `${options.id} is disabled: its tool calls can't all be checked by the Hub. An admin can enable it only with the unsafe opt-in`,
        );
      const mcp = spec.mcp.stdio();
      const sandboxed = spec.hostAccess !== true;
      const transport = await start(
        spec.cwd,
        sandboxed
          ? {
              sandbox: spec.sandbox,
              socket: mcp.env.BOKY_MCP_SOCKET,
            }
          : undefined,
        { ...options.env, ...(options.sessionEnv?.(spec) ?? {}) },
      );
      let sessionId = "";
      let models: string[] | undefined;
      let modelConfig: string | undefined;
      let turn:
        | {
            push(event: RuntimeEvent): void;
            signal: AbortSignal;
            calls: Map<string, ToolCall>;
            reported: Set<string>;
            denied: Set<string>;
          }
        | undefined;
      const report = (call: ToolCall) => {
        if (!turn) return;
        const known = turn.calls.get(call.toolCallId);
        const merged = { ...known, ...call };
        turn.calls.set(call.toolCallId, merged);
        if (!known) {
          const { tool, risk } = kind(merged);
          turn.push({
            type: "tool_call",
            id: merged.toolCallId,
            tool,
            args: argsOf(merged),
            risk,
          });
        }
        if (
          (merged.status === "completed" || merged.status === "failed") &&
          !turn.reported.has(merged.toolCallId)
        ) {
          turn.reported.add(merged.toolCallId);
          turn.push({
            type: "tool_result",
            id: merged.toolCallId,
            status: turn.denied.has(merged.toolCallId)
              ? "denied"
              : merged.status === "completed"
                ? "ok"
                : "error",
            output: outputOf(merged),
          });
        }
      };
      const rpc = connect(transport, {
        async request(method, params) {
          if (method !== "session/request_permission")
            throw new Error("unsupported");
          const cancelled = { outcome: { outcome: "cancelled" } };
          const ask = Permission.safeParse(params);
          const current = turn;
          if (!ask.success || ask.data.sessionId !== sessionId || !current)
            return cancelled;
          // The step shows before its approval, with what the agent asked to run.
          report(ask.data.toolCall);
          const call =
            current.calls.get(ask.data.toolCall.toolCallId) ??
            ask.data.toolCall;
          const { tool, risk } = kind(call);
          const pick = (k: string) =>
            ask.data.options.find((o) => o.kind === k)?.optionId;
          // Hub MCP calls (`tool_search`, `tool_describe`, `tool_call`) run through the Hub's own
          // policy & approval cards; approving the native wrapper here adds a double layer.
          if (isHubMcpToolCall(call, tool)) {
            const allowOnce = pick("allow_once");
            if (!allowOnce) current.denied.add(call.toolCallId);
            return allowOnce
              ? { outcome: { outcome: "selected", optionId: allowOnce } }
              : cancelled;
          }
          const approval: RuntimeApproval = {
            tool,
            args: argsOf(call),
            risk,
            ...(call.title ? { summary: call.title } : {}),
          };
          // INV-11: a request that says nothing about what it would do can't be checked.
          const decision = Object.keys(approval.args).length
            ? await spec.approve(approval)
            : "deny";
          if (current.signal.aborted) return cancelled;
          // Never `allow_always`: the Hub decides every call, not the agent's memory of one.
          const allow = decision === "allow" ? pick("allow_once") : undefined;
          if (!allow) current.denied.add(call.toolCallId);
          const optionId = allow ?? pick("reject_once");
          return optionId
            ? { outcome: { outcome: "selected", optionId } }
            : cancelled;
        },
        notify(method, params) {
          if (method !== "session/update" || !turn) return;
          const update = Update.safeParse(params);
          if (!update.success || update.data.sessionId !== sessionId) return;
          const u = update.data.update;
          if (
            u.sessionUpdate === "agent_message_chunk" ||
            u.sessionUpdate === "agent_thought_chunk"
          ) {
            const chunk = Chunk.safeParse(u);
            if (chunk.success && chunk.data.content.text)
              turn.push({
                type:
                  u.sessionUpdate === "agent_message_chunk"
                    ? "text"
                    : "reasoning",
                text: chunk.data.content.text,
              });
          } else if (
            u.sessionUpdate === "tool_call" ||
            u.sessionUpdate === "tool_call_update"
          ) {
            const call = ToolCall.safeParse(u);
            if (call.success) report(call.data);
          }
        },
      });

      let fresh = true;
      let takesImages = false;
      try {
        const init = await initialize(rpc);
        takesImages =
          init.agentCapabilities?.promptCapabilities?.image === true;
        const where = {
          cwd: spec.cwd,
          // OB-98: the cwd is the rules folder; the bot's own folders go beside it.
          ...(init.agentCapabilities?.sessionCapabilities?.additionalDirectories
            ? { additionalDirectories: spec.roots }
            : {}),
          mcpServers: [
            {
              name: "boky",
              command: mcp.command,
              args: mcp.args,
              env: Object.entries(mcp.env).map(([name, value]) => ({
                name,
                value,
              })),
            },
          ],
        };
        let offered: z.infer<typeof Models>;
        let config: ConfigOptions;
        if (spec.resumeId && init.agentCapabilities?.loadSession) {
          try {
            const opened = Opened.parse(
              await rpc.request(
                "session/load",
                { sessionId: spec.resumeId, ...where },
                AbortSignal.timeout(setupMs),
              ),
            );
            offered = opened?.models;
            config = opened?.configOptions;
            sessionId = spec.resumeId;
            fresh = false;
          } catch (e) {
            // A lost session starts over with a handoff; a sign-in problem does not.
            if (e instanceof AcpError && e.code === AUTH_REQUIRED) throw e;
          }
        }
        if (fresh) {
          const created = Created.parse(
            await rpc.request(
              "session/new",
              where,
              AbortSignal.timeout(setupMs),
            ),
          );
          sessionId = created.sessionId;
          offered = created.models;
          config = created.configOptions;
        }
        auth = "signed-in";
        const option = modelOption(config);
        if (option?.options) {
          modelConfig = option.id;
          catalog = option.options
            .flatMap((o) =>
              "value" in o ? [o as z.infer<typeof Choice>] : o.options,
            )
            .map((m) => ({
              id: m.value,
              ...(m.name ? { label: m.name } : {}),
              reasoning: [],
            }));
          models = catalog.map((m) => m.id);
        } else if (offered) {
          catalog = offered.availableModels.map((m) => ({
            id: m.modelId,
            ...(m.name ? { label: m.name } : {}),
            reasoning: [],
          }));
          models = catalog.map((m) => m.id);
        }
      } catch (e) {
        transport.close();
        if (e instanceof AcpError && e.code === AUTH_REQUIRED) {
          auth = "signed-out";
          throw new Error("the agent needs a sign-in");
        }
        // OB-73: a recognised account failure (Grok out of credits) is the user's sentence;
        // the loop shows a RuntimeRefused's text as written.
        const known = knownFailure(e);
        if (known) throw new RuntimeRefused(known);
        throw new Error("the agent did not open a session");
      }

      const setModel = async (model: string) => {
        // An agent that offers no catalog runs its default; one that does must offer it.
        if (!models) return;
        if (!models.includes(model)) throw new Error("model not offered");
        // OB-69d: what the agent is asked for may carry a pool prefix; the catalog and the
        // brain picker keep the plain id.
        const requested = options.modelFor?.(model) ?? model;
        if (modelConfig) {
          const applied = modelOption(
            Configured.parse(
              await rpc.request(
                "session/set_config_option",
                { sessionId, configId: modelConfig, value: requested },
                AbortSignal.timeout(setupMs),
              ),
            )?.configOptions,
          );
          if (applied && applied.currentValue !== requested)
            throw new Error("model not applied");
          return;
        }
        await rpc.request(
          "session/set_model",
          { sessionId, modelId: requested },
          AbortSignal.timeout(setupMs),
        );
      };
      try {
        if (spec.model) await setModel(spec.model);
      } catch {
        transport.close();
        throw new Error("the agent did not take the model");
      }

      return {
        resumeId: sessionId,
        async *turn(input, signal) {
          if (turn) throw new Error("a turn is already running");
          const queue: RuntimeEvent[] = [];
          let wake: (() => void) | undefined;
          const push = (event: RuntimeEvent) => {
            queue.push(event);
            wake?.();
          };
          turn = {
            push,
            signal,
            calls: new Map(),
            reported: new Set(),
            denied: new Set(),
          };
          const cancel = () => {
            rpc.notify("session/cancel", { sessionId });
            wake?.();
          };
          signal.addEventListener("abort", cancel, { once: true });
          const digest = hash(spec.instructions);
          // OB-98: an agent that loads the rules file gets no instructions here; one that
          // doesn't (a custom agent) still gets them first, again whenever they change.
          const instructed =
            !options.loadsRulesFile &&
            (fresh || sent.get(sessionId) !== digest);
          const preamble = [
            ...(instructed
              ? [
                  `Hub instructions for this conversation (they replace any earlier ones):\n\n${spec.instructions}`,
                ]
              : []),
            ...(fresh && spec.handoff
              ? [`${HANDOFF_LEAD}\n\n${spec.handoff}`]
              : []),
          ];
          // OB-47: images go as ACP image blocks when the agent said it takes them; otherwise
          // a note names each file, because an empty "Attached image" line would leave the
          // model guessing whether the picture is missing or just not described.
          const prompt: {
            type: string;
            text?: string;
            mimeType?: string;
            data?: string;
          }[] = [
            ...preamble.map((text) => ({ type: "text", text })),
            { type: "text", text: input.text },
          ];
          for (const image of input.images ?? []) {
            if (
              takesImages &&
              ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
                image.mediaType,
              )
            ) {
              prompt.push({
                type: "image",
                mimeType: image.mediaType,
                data: Buffer.from(image.bytes).toString("base64"),
              });
            } else {
              prompt.push({
                type: "text",
                text: `[An attached image "${image.name}" but this agent cannot view images.]`,
              });
            }
          }
          rpc
            .request("session/prompt", {
              sessionId,
              prompt,
            })
            .then(
              (value) => {
                const done = Prompted.safeParse(value);
                if (!done.success)
                  return push({ type: "error", message: "the agent failed" });
                if (done.data.usage)
                  push({
                    type: "usage",
                    inputTokens: done.data.usage.inputTokens,
                    outputTokens: done.data.usage.outputTokens,
                    ...(done.data.usage.cachedReadTokens !== undefined
                      ? { cachedInputTokens: done.data.usage.cachedReadTokens }
                      : {}),
                  });
                const reason = done.data.stopReason;
                push(
                  ["end_turn", "max_tokens", "max_turn_requests"].includes(
                    reason,
                  )
                    ? { type: "done" }
                    : {
                        type: "error",
                        message:
                          reason === "refusal"
                            ? "the agent refused this turn"
                            : "the agent stopped this turn",
                      },
                );
              },
              (e: unknown) =>
                push({
                  type: "error",
                  // OB-73: a known account failure carries the Hub's fixed sentence; the
                  // agent's own error text never reaches the run or the chat.
                  message:
                    knownFailure(e) ??
                    (e instanceof AcpError && e.code === AUTH_REQUIRED
                      ? "the agent needs a sign-in"
                      : "the agent failed this turn"),
                }),
            );
          if (preamble.length) {
            sent.delete(sessionId);
            sent.set(sessionId, digest);
            if (sent.size > 1000) sent.delete(sent.keys().next().value ?? "");
          }
          fresh = false;
          try {
            for (;;) {
              const event = queue.shift();
              if (event) {
                yield event;
                if (event.type === "done" || event.type === "error") return;
              } else if (signal.aborted) return;
              else
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
            }
          } finally {
            signal.removeEventListener("abort", cancel);
            turn = undefined;
          }
        },
        setModel,
        close: async () => {
          await transport.close();
        },
      };
    },
  };
}

/** The ACP agents the Hub knows how to start (OB-10; Grok joins in OB-11). */
export type KnownAcpAgent = "opencode" | "gemini";

/** DF-39: OpenCode and Gemini CLI, from wherever their card locates them (OB-11, OB-12). */
export function managedAcpRuntime(
  manager: {
    detect(id: KnownAcpAgent): Promise<RuntimeInstall>;
    env(id: KnownAcpAgent): Record<string, string>;
  },
  id: KnownAcpAgent,
  extra: Pick<AcpRuntimeOptions, "spawn" | "bwrap" | "unsafeAllowUngated"> = {},
): RuntimeAdapter {
  const home = manager.env(id).HOME;
  return acpRuntime({
    // OB-12: OpenCode is a managed harness, so its runtime id is its plain name.
    id: id === "opencode" ? "opencode" : `acp:${id}`,
    args: id === "opencode" ? ["acp"] : ["--acp"],
    detect: () => manager.detect(id),
    // Gemini CLI 0.66 runs reads without asking and asks without the command's arguments.
    gated: id === "opencode",
    // OB-98: OpenCode loads the rules file, though not as project config (that stays off,
    // below): its `instructions` names the file (checked on 2.4.0). Gemini CLI is unverified.
    ...(id === "opencode"
      ? {
          loadsRulesFile: true,
          sessionEnv: (spec: SessionSpec) => ({
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              instructions: [join(spec.cwd, "AGENTS.md")],
            }),
          }),
        }
      : {}),
    ...(home ? { home } : {}),
    // INV-11/INV-20: OpenCode allows most tools by default, which would run them without
    // `session/request_permission`. Every tool asks, so every call reaches `spec.approve`
    // (policy, protected paths, audit); a bot folder's own opencode.json can't loosen it.
    env:
      id === "opencode"
        ? {
            ...manager.env(id),
            OPENCODE_PERMISSION: JSON.stringify({ "*": "ask" }),
            OPENCODE_DISABLE_PROJECT_CONFIG: "1",
          }
        : manager.env(id),
    ...extra,
  });
}

/**
 * DF-39: an owner's own ACP agent. Only the Hub's operator sets this (it is configuration,
 * never an RPC field): an absolute, normalized path, re-checked as an executable regular
 * file before every session, with bounded arguments and no shell.
 */
export const AcpCommand = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "agent name"),
    command: z
      .string()
      .max(4096)
      .refine(
        (p) => isAbsolute(p) && normalize(p) === p && !p.includes("\0"),
        "command must be an absolute normalized path",
      ),
    args: z
      .array(
        z
          .string()
          .max(256)
          .refine((a) => !a.includes("\0"), "argument"),
      )
      .max(32)
      .default([]),
  })
  .strict();
export type AcpCommand = z.input<typeof AcpCommand>;

export function customAcpRuntime(
  value: AcpCommand,
  env: Record<string, string>,
  extra: Pick<AcpRuntimeOptions, "spawn" | "bwrap" | "unsafeAllowUngated"> = {},
): RuntimeAdapter {
  const command = AcpCommand.parse(value);
  return acpRuntime({
    id: `acp:${command.name}`,
    args: command.args,
    // Nothing is known about how an owner's own agent asks.
    gated: false,
    async detect() {
      try {
        const path = await realpath(command.command);
        if (!(await stat(path)).isFile()) throw new Error("not a file");
        await access(path, constants.X_OK);
        return { status: "system", path };
      } catch {
        return { status: "missing" };
      }
    },
    env,
    ...extra,
  });
}
