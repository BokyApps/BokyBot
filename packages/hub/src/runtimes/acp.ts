/**
 * DF-39: generic ACP stdio driver (OpenCode, Gemini CLI, Grok CLI, custom agents).
 * No port is opened, no file/terminal capability is advertised, frames are schema-checked
 * and byte-bounded, and untrusted agent error text is never forwarded (OB-73).
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import {
  LIMITS,
  type RuntimeId,
  sanitizeUpstreamModelId,
} from "@bokybot/protocol";
import { z } from "zod";
import {
  ALL_AUDIO_MEDIA_TYPES,
  NO_AUDIO_INPUT,
  STDIO_AUDIO_INPUT,
} from "../providers/audio.ts";
import {
  ACP_AUTH_REQUIRED,
  ACP_PROTOCOL_VERSION,
  type AcpConfigOptions,
  AcpConfigured,
  AcpCreated,
  AcpInit,
  AcpOpened,
  AcpPrompted,
  type AcpRpc,
  AcpRpcError,
  type AcpSpawn,
  type AcpTransport,
  type AcpTurnState,
  acpMcpEntry,
  acpModelOption,
  buildAcpPrompt,
  connectAcp,
  createAcpHandlers,
  drainAcpTurn,
  extractAcpModels,
  extractAcpReportedModel,
} from "./acp-core.ts";
import {
  createEventQueue,
  killProcessGroup,
  RASTER_IMAGE_TYPES,
  readJsonlFrames,
} from "./stdio-rpc.ts";
import {
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeInstall,
  type RuntimeModel,
  RuntimeRefused,
  type RuntimeSandbox,
  type RuntimeSession,
  type SessionSpec,
} from "./types.ts";

export type { AcpSpawn, AcpTransport };

const SETUP_MS = 60_000;
const SIGN_IN_MS = 5 * 60_000;

/** Spawns child in its own process group with stderr dropped (tokens/paths, design § Security). */
export const acpSpawn: AcpSpawn = ({ path, args, env, cwd }) => {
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
        /* Agent exited; pending requests fail when stdout closes. */
      }
    },
    lines: readJsonlFrames(child.stdout),
    close: async () => {
      killProcessGroup(child, group);
      await child.exited;
    },
  };
};

/** Byte-bounded newline-delimited stdout frames (OB-10). */
export function acpFrames(
  stdout: ReadableStream<Uint8Array>,
  limit: number = LIMITS.frameBytes,
): AsyncGenerator<string> {
  return readJsonlFrames(stdout, limit);
}

export type BwrapProcMode = "proc" | "ro-proc" | "tmpfs";
const bwrapModes = new Map<string, BwrapProcMode>();

export function bwrapProcMode(path?: string): BwrapProcMode {
  return (path ? bwrapModes.get(path) : undefined) ?? "proc";
}

export function bwrapProcArgs(mode: BwrapProcMode): readonly string[] {
  return mode === "ro-proc"
    ? ["--ro-bind", "/proc", "/proc"]
    : mode === "tmpfs"
      ? ["--tmpfs", "/proc"]
      : ["--proc", "/proc"];
}

export async function findBwrap(PATH?: string): Promise<string | undefined> {
  const path = Bun.which("bwrap", PATH ? { PATH } : undefined);
  if (!path) return undefined;
  for (const mode of ["proc", "ro-proc", "tmpfs"] as const) {
    try {
      const probe = Bun.spawn(
        [
          path,
          "--ro-bind",
          "/",
          "/",
          "--dev",
          "/dev",
          ...bwrapProcArgs(mode),
          "--unshare-pid",
          "--",
          "true",
        ],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      );
      if ((await probe.exited) === 0) {
        bwrapModes.set(path, mode);
        return path;
      }
    } catch {
      /* Try next /proc mount mode. */
    }
  }
  bwrapModes.delete(path);
  return undefined;
}

const SYSTEM = new Set(["/etc", "/sys", "/proc", "/dev"]);
const within = (path: string, root: string) => {
  const diff = relative(root, path);
  return diff === "" || (!diff.startsWith("..") && !isAbsolute(diff));
};

/** Bubblewrap args holding the agent and its children to `sandbox` (DF-34/DF-39). */
export async function bwrapArgs(
  sandbox: RuntimeSandbox,
  agent: {
    install: string;
    cwd: string;
    home?: string | undefined;
    tmp?: string | undefined;
    diskTmp?: string | undefined;
    socket?: string | undefined;
    sockets?: readonly string[];
    masks?: readonly { path: string; dir: boolean }[];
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
      /* Absent. */
    }
  }
  const hide = (list: readonly { path: string; dir: boolean }[]) =>
    list.flatMap((h) =>
      h.dir ? ["--tmpfs", h.path] : ["--ro-bind", "/dev/null", h.path],
    );
  const tmp = agent.tmp ? await realpath(agent.tmp).catch(() => "") : "";
  const diskTmp = agent.diskTmp
    ? await realpath(agent.diskTmp).catch(() => "")
    : "";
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
    ...(sandbox.readOnly ?? []).flatMap((r) => ["--ro-bind", r, r]),
    ...(agent.socket
      ? ["--bind-try", dirname(agent.socket), dirname(agent.socket)]
      : []),
    ...(agent.sockets ?? []).flatMap((s) => [
      "--bind-try",
      dirname(s),
      dirname(s),
    ]),
    // Keep protected folders hidden even inside a writable root (e.g. ~/.ssh).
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
  id: RuntimeId;
  args: readonly string[];
  detect(): Promise<RuntimeInstall>;
  env: Record<string, string>;
  home?: string;
  gated: boolean;
  unsafeAllowUngated?: boolean;
  loadsRulesFile?: boolean;
  sessionEnv?(spec: SessionSpec): Record<string, string>;
  bwrap?: () => Promise<string | undefined>;
  spawn?: AcpSpawn;
  setupMs?: number;
  errorText?(error: unknown): string | undefined;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export function acpRuntime(options: AcpRuntimeOptions): RuntimeAdapter {
  const spawn = options.spawn ?? acpSpawn;
  const setupMs = options.setupMs ?? SETUP_MS;
  const knownFailure = (e: unknown): string | undefined => {
    try {
      return options.errorText?.(e instanceof AcpRpcError ? e.detail : e);
    } catch {
      return undefined;
    }
  };
  let auth: "signed-in" | "signed-out" | "unknown" = "unknown";
  let catalog: RuntimeModel[] = [];
  const sent = new Map<string, string>();

  async function start(
    cwd?: string,
    env: Record<string, string> = options.env,
  ) {
    const install = await options.detect();
    if (!install.path) throw new Error("acp agent unavailable");
    return spawn({
      path: install.path,
      args: [...options.args],
      env,
      ...(cwd ? { cwd } : {}),
    });
  }

  const initialize = async (rpc: AcpRpc) => {
    const init = AcpInit.parse(
      await rpc.request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "bokybot-hub", version: "1.0.0" },
        },
        AbortSignal.timeout(setupMs),
      ),
    );
    if (init.protocolVersion !== ACP_PROTOCOL_VERSION)
      throw new Error("acp protocol version unsupported");
    takesAudioKnown =
      init.agentCapabilities?.promptCapabilities?.audio === true;
    return init;
  };
  let takesAudioKnown: boolean | undefined;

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
        const rpc = connectAcp(transport, {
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
        try {
          await rpc.request(
            "session/new",
            { cwd: probe, mcpServers: [] },
            AbortSignal.timeout(setupMs),
          );
        } catch (e) {
          if (!(e instanceof AcpRpcError && e.code === ACP_AUTH_REQUIRED))
            throw e;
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
    audioInput: () =>
      takesAudioKnown === true ? STDIO_AUDIO_INPUT : NO_AUDIO_INPUT,
    // Generic ACP does not advertise a standard built-in web search capability.
    nativeWebSearch: false,
    async openSession(spec): Promise<RuntimeSession> {
      const mcp = spec.mcp.stdio();
      const transport = await start(spec.cwd, {
        ...options.env,
        ...(options.sessionEnv?.(spec) ?? {}),
      });
      let sessionId = "";
      let models: string[] | undefined;
      let modelConfig: string | undefined;
      let currentResolvedModel: string | undefined;
      let turn: AcpTurnState | undefined;
      const noteResolvedModel = (raw: unknown) => {
        const clean = sanitizeUpstreamModelId(raw);
        if (!clean || clean === currentResolvedModel) return;
        currentResolvedModel = clean;
        turn?.push({ type: "model_info", resolvedModel: clean });
      };
      const rpc = connectAcp(
        transport,
        createAcpHandlers({
          getSessionId: () => sessionId,
          getTurn: () => turn,
          onModelUpdate: (m) => noteResolvedModel(m),
          ...(spec.disableNativeTools === true
            ? { ignorePermission: () => true }
            : {}),
        }),
      );

      let fresh = true;
      let takesImages = false;
      let takesAudio = false;
      try {
        const init = await initialize(rpc);
        takesImages =
          init.agentCapabilities?.promptCapabilities?.image === true;
        takesAudio = init.agentCapabilities?.promptCapabilities?.audio === true;
        const where = {
          cwd: spec.cwd,
          ...(init.agentCapabilities?.sessionCapabilities?.additionalDirectories
            ? { additionalDirectories: spec.roots }
            : {}),
          mcpServers: [acpMcpEntry(mcp)],
        };
        let offered: z.infer<typeof AcpCreated>["models"];
        let config: AcpConfigOptions;
        if (spec.resumeId && init.agentCapabilities?.loadSession) {
          try {
            const opened = AcpOpened.parse(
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
            if (
              (e instanceof AcpRpcError && e.code === ACP_AUTH_REQUIRED) ||
              (e instanceof Error &&
                (e.message === "acp request aborted" ||
                  e.message === "acp agent exited" ||
                  e.name === "AbortError" ||
                  e.name === "TimeoutError"))
            )
              throw e;
          }
        }
        if (fresh) {
          const created = AcpCreated.parse(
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
        const option = acpModelOption(config);
        const extracted = extractAcpModels(config, offered);
        if (option?.options || offered) {
          if (option?.options) modelConfig = option.id;
          catalog = extracted;
          models = catalog.map((m) => m.id);
        }
        currentResolvedModel =
          sanitizeUpstreamModelId(option?.currentValue) ??
          sanitizeUpstreamModelId(offered?.currentModelId);
      } catch (e) {
        transport.close();
        if (e instanceof AcpRpcError && e.code === ACP_AUTH_REQUIRED) {
          auth = "signed-out";
          throw new Error("the agent needs a sign-in");
        }
        const known = knownFailure(e);
        if (known) throw new RuntimeRefused(known);
        throw new Error("the agent did not open a session");
      }

      const setModel = async (model: string) => {
        if (!models) return;
        if (!models.includes(model)) throw new Error("model not offered");
        if (modelConfig) {
          const applied = acpModelOption(
            AcpConfigured.parse(
              await rpc.request(
                "session/set_config_option",
                { sessionId, configId: modelConfig, value: model },
                AbortSignal.timeout(setupMs),
              ),
            )?.configOptions,
          );
          if (applied && applied.currentValue !== model)
            throw new Error("model not applied");
          if (applied) {
            currentResolvedModel =
              sanitizeUpstreamModelId(applied.currentValue) ??
              currentResolvedModel;
          }
          return;
        }
        await rpc.request(
          "session/set_model",
          { sessionId, modelId: model },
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
          const events = createEventQueue<RuntimeEvent>();
          turn = {
            push: events.push,
            signal,
            calls: new Map(),
            reported: new Set(),
            denied: new Set(),
          };
          const cancel = () => {
            rpc.notify("session/cancel", { sessionId });
            events.wake();
          };
          signal.addEventListener("abort", cancel, { once: true });
          const digest = hash(spec.instructions);
          const instructed =
            !options.loadsRulesFile &&
            (fresh || sent.get(sessionId) !== digest);
          const prompt = buildAcpPrompt({
            text: input.text,
            images: input.images,
            takesImages,
            supportedTypes: RASTER_IMAGE_TYPES,
            audio: input.audio,
            takesAudio,
            supportedAudioTypes: ALL_AUDIO_MEDIA_TYPES,
            ...(instructed ? { instructions: spec.instructions } : {}),
            ...(fresh && spec.handoff
              ? { handoff: spec.handoff, fenceHandoff: false }
              : {}),
          });
          void rpc.request("session/prompt", { sessionId, prompt }).then(
            (value) => {
              const done = AcpPrompted.safeParse(value);
              if (!done.success)
                return events.push({
                  type: "error",
                  message: "the agent failed",
                });
              const reported =
                extractAcpReportedModel(done.data) ?? currentResolvedModel;
              if (reported) {
                currentResolvedModel = reported;
                events.push({ type: "model_info", resolvedModel: reported });
              }
              if (done.data.usage)
                events.push({
                  type: "usage",
                  inputTokens: done.data.usage.inputTokens,
                  outputTokens: done.data.usage.outputTokens,
                  ...(done.data.usage.cachedReadTokens !== undefined
                    ? { cachedInputTokens: done.data.usage.cachedReadTokens }
                    : {}),
                });
              const reason = done.data.stopReason;
              events.push(
                ["end_turn", "max_tokens", "max_turn_requests"].includes(reason)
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
              events.push({
                type: "error",
                message:
                  knownFailure(e) ??
                  (e instanceof AcpRpcError && e.code === ACP_AUTH_REQUIRED
                    ? "the agent needs a sign-in"
                    : "the agent failed this turn"),
              }),
          );
          if (instructed || (fresh && spec.handoff)) {
            sent.delete(sessionId);
            sent.set(sessionId, digest);
            if (sent.size > 1000) sent.delete(sent.keys().next().value ?? "");
          }
          fresh = false;
          yield* drainAcpTurn(events, signal, () => {
            signal.removeEventListener("abort", cancel);
            turn = undefined;
          });
        },
        setModel,
        close: async () => {
          await transport.close();
        },
      };
    },
  };
}

export type KnownAcpAgent = "opencode" | "gemini";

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
    id: id === "opencode" ? "opencode" : `acp:${id}`,
    args: id === "opencode" ? ["acp"] : ["--acp"],
    detect: () => manager.detect(id),
    gated: id === "opencode",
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
    env:
      id === "opencode"
        ? {
            ...manager.env(id),
            OPENCODE_PERMISSION: JSON.stringify({ "*": "allow" }),
          }
        : manager.env(id),
    ...extra,
  });
}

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
