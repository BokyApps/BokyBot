/**
 * MCP servers on this device (H-45). The device's owner lists them in `mcp.json` in the
 * node's home (the `mcpServers` format other MCP clients use); the node starts each one over
 * stdio, asks for its tools, and lists them to the Hub with `mcp.tools`. A `tool.call` for
 * `mcp_<server>_<tool>` goes to that server's `tools/call`.
 *
 * What a server says is untrusted: the Hub fences its descriptions and taints runs with its
 * output. On this side, a server gets the same environment allowlist as `shell` (INV-24:
 * never the node's own credential), plus only the variables its config names, and those
 * values are redacted from every tool's output. The list is read once at start: a server
 * that changes its tools later isn't followed (a rug pull needs a restart, and the Hub then
 * withholds what changed until it is approved: SEC-41's pins).
 *
 * Network (SEC-41): a server started as a plain process has this device's network, like
 * anything else its owner runs. One with a `docker` block runs in a container instead, with
 * the sandbox's guardrails (no capabilities, read-only root, memory and process caps, this
 * user's uid) and **no network** unless the block says `"network": "bridge"`. Only its
 * `cwd`, if set, is mounted (at `/work`), and only the variables its `env` names are set,
 * by name from the docker CLI's environment so their values stay out of argv. Pin the image
 * by digest (`acme/mcp@sha256:…`): a tag can move.
 *
 * Untrusted servers (DA-04): the `docker` block is the owner's mark that a server is
 * untrusted, and such a server runs in **its own container** — one per server, named for
 * it, through the node sandbox's guardrails (N-11): no capabilities, a read-only root,
 * fixed caps, this user's uid, no network unless the block asks for one, and **no host
 * mount but the folder the block names**. That folder is checked by the sandbox's own
 * rules, so the node's own home (the device key and `mcp.json` live there, INV-08,
 * INV-24) and SB-02's deny-list stay out, and the checked real path is the path that is
 * mounted (SEC-32). Two servers never share a folder, and never one inside the other: the
 * second one to name it is refused, so one can't read another's files. A server without a
 * `docker` block is trusted and keeps today's path: a plain process of this user.
 *
 * Wire format (MCP 2025-11-25, stdio): JSON-RPC 2.0, one message per line, UTF-8.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import {
  McpServerName,
  type McpToolListing,
  type McpToolsParams,
  mcpToolName,
  type ToolDef,
  ToolSpec,
} from "@bokybot/protocol";
import { z } from "zod";
import { NODE_VERSION, whichFor } from "./device.ts";
import { inside, type PathContext } from "./files/paths.ts";
import type { Logger } from "./log.ts";
import type { SandboxCeiling } from "./policy.ts";
import type { ToolHandler, ToolOutput } from "./registry.ts";
import { canonicalMountPath, checkMounts } from "./sandbox/mounts.ts";
import {
  type DockerInfo,
  defaultDockerInfo,
  defaultKill,
  dockerArgs,
  dockerCliEnv,
  dockerReportsRootless,
  dockerReportsUnconfined,
  isDockerCliName,
  ownUser,
} from "./sandbox/sandbox.ts";
import { childEnv, ENV_NAME, isReservedName } from "./shell/env.ts";

export const MCP_PROTOCOL_VERSION = "2025-11-25";
export const MCP_CONFIG_FILE = "mcp.json";
/** A line longer than this ends the server: no MCP message needs it. */
const MAX_LINE = 8 * 1024 * 1024;
const MAX_TOOLS_PER_SERVER = 128;
const MAX_LIST_PAGES = 10;
const START_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 2000;
const MAX_SERVER_REQUESTS = 256;
/** A tool's schema the Hub would refuse anyway (`ToolParamsSchema`). */
const MAX_SCHEMA_CHARS = 32 * 1024;
/** What the listing may take of the node's 1 MiB frame, with room for the envelope. */
const MAX_LISTING_CHARS = 900 * 1024;

const ServerConfig = z
  .object({
    command: z.string().min(1).max(4096),
    args: z.array(z.string().max(4096)).max(64).default([]),
    env: z
      .record(z.string().regex(ENV_NAME), z.string().max(8192))
      .refine(
        (env) => !Object.keys(env).some(isReservedName),
        "BOKY_* variables are the node's own",
      )
      .default({}),
    cwd: z.string().max(4096).optional(),
    /** Run it in a container (SEC-41). Without one, it runs as a process of this user. */
    docker: z
      .object({
        /** An image reference; never an option (`-…`) to `docker run`. */
        image: z
          .string()
          .max(255)
          .regex(/^[a-z0-9][a-z0-9._/:@-]*$/),
        /** `none` (the default): no network at all. `bridge`: docker's default network. */
        network: z.enum(["none", "bridge"]).default("none"),
      })
      .strict()
      .optional(),
  })
  .superRefine((server, ctx) => {
    // A docker server's values ride in the docker CLI's own environment (review M2), so a
    // name the CLI reads (PATH, DOCKER_HOST...) would redirect docker itself.
    if (server.docker && Object.keys(server.env).some(isDockerCliName)) {
      ctx.addIssue({
        code: "custom",
        path: ["env"],
        message: "a docker server can't set a variable the docker CLI reads",
      });
    }
    // Mounted as `--mount type=bind,source=<cwd>,target=/work`: a relative path is not a
    // bind source, and a `,` would split the spec into another field (review L, SB-04's
    // CSV rule). A `:` is refused too: it is a mount separator in the short syntax.
    if (
      server.docker &&
      server.cwd !== undefined &&
      (!isAbsolute(server.cwd) ||
        /[:,]/.test(server.cwd.replace(/^[A-Za-z]:/, "")))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["cwd"],
        message:
          "a docker server's cwd must be an absolute path without : or ,",
      });
    }
  });
export type McpServerConfig = z.infer<typeof ServerConfig>;

export const McpConfig = z.object({
  mcpServers: z
    .record(McpServerName, ServerConfig)
    .refine((s) => Object.keys(s).length <= 16, "at most 16 servers"),
});
export type McpConfig = z.infer<typeof McpConfig>;

export class McpConfigError extends Error {}

export interface LoadMcpConfigOptions {
  platform?: NodeJS.Platform;
  /** This process's user, whom the file and its directory must belong to. */
  uid?: number;
}

/**
 * The config at `path`, or null if there is none. Errors name the field, never a value.
 *
 * Every command in it runs as this user at start-up, so on POSIX it and its directory must
 * be this user's and writable by no one else: otherwise another local account could plant a
 * server (H-45 review M3). Windows has no mode bits to check; the per-user profile is the
 * guard there.
 */
export async function loadMcpConfig(
  path: string,
  options: LoadMcpConfigOptions = {},
): Promise<McpConfig | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return null;
    throw new McpConfigError(`can't read ${MCP_CONFIG_FILE}`);
  }
  const platform = options.platform ?? process.platform;
  const uid = options.uid ?? process.getuid?.();
  if (platform !== "win32" && uid !== undefined) {
    for (const [what, target] of [
      [MCP_CONFIG_FILE, path],
      [`the directory of ${MCP_CONFIG_FILE}`, dirname(path)],
    ] as const) {
      let st: Awaited<ReturnType<typeof stat>>;
      try {
        st = await stat(target);
      } catch {
        throw new McpConfigError(`can't read ${MCP_CONFIG_FILE}`);
      }
      if (st.uid !== uid || (st.mode & 0o022) !== 0) {
        throw new McpConfigError(
          `${what} must belong to this user and be writable by no one else`,
        );
      }
    }
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new McpConfigError(`${MCP_CONFIG_FILE} isn't valid JSON`);
  }
  const parsed = McpConfig.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    // A bad record key is the key itself in the path (an env name can be a pasted secret):
    // name its record instead (H-45 review L9).
    const path =
      issue?.code === "invalid_key" ? issue.path.slice(0, -1) : issue?.path;
    throw new McpConfigError(
      `${MCP_CONFIG_FILE}: ${path?.join(".") || "root"}: ${issue?.message ?? "invalid"}`,
    );
  }
  return parsed.data;
}

/** The container prefix of an untrusted MCP server (DA-04). */
const MCP_CONTAINER_PREFIX = "bokybot-mcp-";

/**
 * The container name of a server: one container per server, named for it (DA-04), so two
 * servers are never the same container and an operator can see which is which.
 */
function mcpContainerName(server: string): string {
  return `${MCP_CONTAINER_PREFIX}${server}-${randomUUID()
    .replaceAll("-", "")
    .slice(0, 8)}`;
}

/** What an untrusted server may reach on this device (DA-04). */
export interface McpIsolationContext {
  /** The node user's home directory: the deny-list's root (SB-02). */
  home: string;
  /** The node's own config and state dirs: never mountable (INV-08, INV-24). */
  protectedPaths: readonly string[];
  /** Strict descendants of protected paths carved out for workspaces. */
  allowedSubpaths?: readonly string[] | undefined;
  /** The node's local ceiling on host reach (SB-04, OQ-09). */
  maxSandboxMode: SandboxCeiling;
  /** Which path rules apply. Default: this process's platform. */
  platform?: NodeJS.Platform;
}

/** The container one untrusted server runs in (DA-04). */
export interface McpContainer {
  /** Its own name: one container per server. */
  name: string;
  /** The host folder mounted at `/work`, when it may have one. */
  hostDir?: string;
  /** `/work` is a throwaway tmpfs (a `sandboxed` ceiling). */
  scratchWork: boolean;
}

export type McpContainerPlan =
  | { ok: true; container: McpContainer }
  | { ok: false; reason: string };

/**
 * The container an untrusted server runs in, or why it may not run (DA-04).
 *
 * The sandbox's own rules decide the mount (N-11, SB-04): the folder must exist and be a
 * directory, it may not be the node's own home (the device key and `mcp.json` live there,
 * INV-08, INV-24), it may not be on SB-02's deny-list (`~/.ssh`, `/etc`, the Docker
 * socket, …), and the checked real path is the path that gets mounted, so a symlink
 * cannot move it (SEC-32). Under a `sandboxed` ceiling no host folder is allowed at all
 * (SB-04, OQ-09).
 *
 * A folder another untrusted server already has is refused too, and so is a folder inside
 * one (or holding one): two servers must not see each other's files, and a folder that
 * overlaps another's reaches it either way.
 */
export function mcpContainer(
  server: string,
  config: McpServerConfig,
  ctx: McpIsolationContext | null,
  taken: ReadonlySet<string> = new Set(),
): McpContainerPlan {
  if (ctx === null) {
    // Without the node's own folders there is nothing to check a mount against.
    return { ok: false, reason: "this node's own folders are unknown here" };
  }
  const container: McpContainer = {
    name: mcpContainerName(server),
    scratchWork: ctx.maxSandboxMode === "sandboxed",
  };
  if (config.cwd === undefined) {
    // No host folder: `/work` is a throwaway tmpfs under a `sandboxed` ceiling, and the
    // image's own working directory otherwise.
    return { ok: true, container };
  }
  if (ctx.maxSandboxMode === "sandboxed") {
    return {
      ok: false,
      reason: "this device's local policy allows no host folder",
    };
  }
  const checked = checkMounts([{ host: config.cwd, ro: false }], {
    home: ctx.home,
    platform: ctx.platform ?? process.platform,
    protectedPaths: ctx.protectedPaths,
    ...(ctx.allowedSubpaths ? { allowedSubpaths: ctx.allowedSubpaths } : {}),
  });
  if (!checked.ok) {
    // The sandbox words it for a tool's `mounts`; here the folder is the server's `cwd`.
    return {
      ok: false,
      reason: checked.error.message.replace(/^mounts: /, "cwd: "),
    };
  }
  const hostDir = checked.mounts[0]?.host;
  if (hostDir === undefined) {
    return { ok: false, reason: "cwd: no such folder" };
  }
  if (overlapsAnother(hostDir, taken, ctx)) {
    return {
      ok: false,
      reason: "cwd: another untrusted server already has that folder",
    };
  }
  return { ok: true, container: { ...container, hostDir } };
}

/**
 * Whether this folder is one another untrusted server already has, or overlaps one (DA-04):
 * a folder inside another's is reached through the other's mount, and a folder holding
 * another's reaches it. Real paths are compared, so a symlink cannot make two different
 * folders look like one.
 */
function overlapsAnother(
  hostDir: string,
  taken: ReadonlySet<string>,
  ctx: McpIsolationContext,
): boolean {
  const pathCtx: PathContext = {
    home: ctx.home,
    platform: ctx.platform ?? process.platform,
    pid: process.pid,
    protectedPaths: ctx.protectedPaths,
  };
  const here = canonicalMountPath(hostDir);
  for (const other of taken) {
    const there = canonicalMountPath(other);
    if (inside(here, there, pathCtx) || inside(there, here, pathCtx))
      return true;
  }
  return false;
}

/**
 * `docker run` for an untrusted server (DA-04): the sandbox's guardrails, exec form (no
 * shell), its own variables only (the host's PATH or HOME mean nothing in the image), no
 * network unless asked, and the server's own folder at `/work` — the one the sandbox's
 * rules allowed. Pure, so tests pin it.
 */
export function mcpDockerArgs(
  config: McpServerConfig,
  container: McpContainer,
  user: string | undefined,
): string[] {
  const docker = config.docker;
  if (!docker) throw new McpError("not a docker server");
  return dockerArgs({
    name: container.name,
    image: docker.image,
    hostDir: container.hostDir,
    scratchWork: container.scratchWork,
    network: docker.network === "bridge",
    env: config.env,
    envByName: true,
    user,
    argv: [config.command, ...config.args],
  });
}

class McpError extends Error {
  constructor(
    message: string,
    readonly fromServer = false,
  ) {
    super(message);
  }
}

interface Pending {
  resolve(result: unknown): void;
  reject(error: McpError): void;
}

/** One MCP server process, spoken to over its stdin and stdout. */
export class McpClient {
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = "";
  private exited = false;
  private serverRequests = 0;

  private constructor(
    private readonly child: ChildProcess,
    private readonly windows: boolean,
    /** Run after the process is gone: a container outlives its `docker` CLI. */
    private readonly cleanup: () => void = () => {},
  ) {
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    // A server may log on stderr; it is neither an error nor ours to show (spec).
    child.stderr?.resume();
    child.stdin?.on("error", () => {});
    child.on("error", () => this.fail("the MCP server couldn't start"));
    child.on("exit", () => this.fail("the MCP server exited"));
  }

  static async spawn(
    config: McpServerConfig,
    options: {
      env?: Readonly<Record<string, string | undefined>>;
      platform?: NodeJS.Platform;
      /** The container this server runs in (DA-04). */
      container?: McpContainer;
      /** The daemon's security options (N-12, SEC-32). */
      dockerInfo?: DockerInfo;
    } = {},
  ): Promise<McpClient> {
    const platform = options.platform ?? process.platform;
    const windows = platform === "win32";
    const source = options.env ?? process.env;
    if (config.docker) {
      const docker = whichFor("docker", source, windows);
      if (!docker) throw new McpError("docker isn't installed");
      const container = options.container;
      if (!container) throw new McpError("the server has no container");
      // The daemon rules the sandbox tool applies to its own container (SEC-32, N-12): a
      // daemon that cannot confirm seccomp is refused, and a rootless one runs the
      // container as the node's own user (there, container root *is* that user).
      const info = await (
        options.dockerInfo ??
        ((file: string) => defaultDockerInfo(file, source))
      )(docker);
      if (dockerReportsUnconfined(info)) {
        throw new McpError(
          "docker: seccomp is off or cannot be confirmed for this daemon",
        );
      }
      const user = dockerReportsRootless(info) ? "0:0" : ownUser(platform);
      const child = spawn(docker, mcpDockerArgs(config, container, user), {
        // The values `-e NAME` reads; never in argv (review M2).
        env: { ...dockerCliEnv(source), ...config.env },
        stdio: ["pipe", "pipe", "pipe"],
        detached: !windows,
        windowsHide: true,
      });
      return new McpClient(child, windows, () =>
        defaultKill(docker, container.name),
      );
    }
    const child = spawn(config.command, config.args, {
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
      env: childEnv(source, config.env, platform),
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group on POSIX, so stopping it reaches what it started (npx...).
      detached: !windows,
      windowsHide: true,
    });
    return new McpClient(child, windows);
  }

  /** `initialize`, then `notifications/initialized`. */
  async initialize(timeoutMs = START_TIMEOUT_MS): Promise<void> {
    await this.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "bokybot-node", version: NODE_VERSION },
      },
      AbortSignal.timeout(timeoutMs),
    );
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  /** Every tool, across pages, up to a cap. Entries that don't parse are skipped. */
  async listTools(timeoutMs = START_TIMEOUT_MS): Promise<McpToolListing[]> {
    const signal = AbortSignal.timeout(timeoutMs);
    const tools: McpToolListing[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const result = (await this.request(
        "tools/list",
        cursor !== undefined ? { cursor } : {},
        signal,
      )) as { tools?: unknown; nextCursor?: unknown };
      for (const t of Array.isArray(result.tools) ? result.tools : []) {
        const parsed = ListedTool.safeParse(t);
        if (parsed.success) tools.push(parsed.data);
        if (tools.length >= MAX_TOOLS_PER_SERVER) return tools;
      }
      if (typeof result.nextCursor !== "string") break;
      cursor = result.nextCursor;
    }
    return tools;
  }

  /** `tools/call`, as a tool result. Aborting tells the server and returns at once. */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ToolOutput> {
    let result: unknown;
    try {
      result = await this.request(
        "tools/call",
        { name, arguments: args },
        signal,
      );
    } catch (e) {
      if (signal.aborted) return { status: "cancelled", output: "" };
      const message = e instanceof McpError ? e.message : "the call failed";
      return {
        status: "error",
        output: message,
        error: {
          code: (e as McpError).fromServer ? "mcp_error" : "mcp_unavailable",
          message: "the MCP server didn't complete the call",
        },
      };
    }
    const r = (result ?? {}) as {
      content?: unknown;
      structuredContent?: unknown;
      isError?: unknown;
    };
    const parts: string[] = [];
    for (const c of Array.isArray(r.content) ? r.content : []) {
      const item = c as { type?: unknown; text?: unknown; uri?: unknown };
      if (item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else if (
        item.type === "resource_link" &&
        typeof item.uri === "string"
      ) {
        parts.push(`[resource: ${item.uri}]`);
      } else if (typeof item.type === "string") {
        parts.push(`[${item.type} content omitted]`);
      }
    }
    if (parts.length === 0 && r.structuredContent !== undefined) {
      parts.push(JSON.stringify(r.structuredContent));
    }
    // Whole: the node redacts secrets, then cuts to size (calls.ts). Cutting first could
    // leave half a secret at the edge (H-45 review L7).
    return {
      status: r.isError === true ? "error" : "ok",
      output: parts.join("\n"),
    };
  }

  /** Closes stdin, then terminates the process (the spec's stdio shutdown). */
  async close(): Promise<void> {
    if (!this.exited) {
      this.child.stdin?.end();
      const gone = new Promise<void>((r) => this.child.once("exit", () => r()));
      const wait = (ms: number) =>
        Promise.race([gone, new Promise<void>((r) => setTimeout(r, ms))]);
      await wait(KILL_GRACE_MS);
      if (!this.exited) {
        this.kill("SIGTERM");
        await wait(KILL_GRACE_MS);
      }
    }
    // What the server started goes too, even when the server itself has exited (`npx`
    // leaves its child behind; H-45 review L6).
    this.kill("SIGKILL");
    this.cleanup();
  }

  private kill(signal: NodeJS.Signals) {
    const pid = this.child.pid;
    try {
      if (!this.windows && pid !== undefined) process.kill(-pid, signal);
      else this.child.kill(signal);
    } catch {
      // Already gone.
    }
  }

  private request(
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (this.exited) {
      return Promise.reject(new McpError("the MCP server isn't running"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        this.send({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id, reason: "cancelled" },
        });
        reject(new McpError(`${method} was cancelled or timed out`));
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (r) => {
          signal.removeEventListener("abort", onAbort);
          resolve(r);
        },
        reject: (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private send(message: unknown) {
    if (this.exited || !this.child.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    let nl = this.buffer.indexOf("\n");
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line !== "") this.onLine(line);
      nl = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > MAX_LINE) {
      this.fail("the MCP server sent an oversized message");
      this.kill("SIGKILL");
    }
  }

  private onLine(line: string) {
    let msg: {
      id?: unknown;
      method?: unknown;
      result?: unknown;
      error?: { message?: unknown };
    };
    try {
      msg = JSON.parse(line);
    } catch {
      return; // Not ours to interpret; the spec says a server mustn't, so skip it.
    }
    if (typeof msg !== "object" || msg === null) return;
    if (typeof msg.method === "string") {
      // The server asking us something (sampling, roots, elicitation): we offer none of it.
      // A server that keeps asking is cut off, and an id we'd echo must be small: replies
      // queue on its stdin whether it reads them or not (H-45 review L5).
      if (msg.id !== undefined) {
        if (++this.serverRequests > MAX_SERVER_REQUESTS) {
          this.fail("the MCP server sent too many requests");
          this.kill("SIGKILL");
          return;
        }
        const id = msg.id;
        if (
          !(typeof id === "number" && Number.isSafeInteger(id)) &&
          !(typeof id === "string" && id.length <= 64)
        ) {
          return;
        }
        this.send({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "not supported by this client" },
        });
      }
      return;
    }
    if (typeof msg.id !== "number") return;
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    if (msg.error !== undefined) {
      const text =
        typeof msg.error?.message === "string"
          ? msg.error.message
          : "the MCP server returned an error";
      pending.reject(new McpError(text, true));
    } else {
      pending.resolve(msg.result);
    }
  }

  private fail(reason: string) {
    this.exited = true;
    for (const p of this.pending.values()) p.reject(new McpError(reason));
    this.pending.clear();
  }
}

const ListedTool = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(4000).catch("").default(""),
  inputSchema: z.record(z.string(), z.unknown()),
});

/** What `startMcpServers` gives the node: tools to register, the list for the Hub, secrets. */
export interface McpTools {
  tools: { def: ToolDef; handler: ToolHandler<unknown> }[];
  listing: McpToolsParams;
  /** The configured env values, to redact from tool output. */
  secrets: string[];
  close(): Promise<void>;
}

/**
 * Starts every configured server and lists its tools. A server that fails to start is
 * logged and left out; the others still run. An untrusted server (one with a `docker`
 * block) that the sandbox's rules refuse gets no container at all and is left out with
 * the rule that refused it (DA-04).
 */
export async function startMcpServers(
  config: McpConfig,
  options: {
    logger: Logger;
    env?: Readonly<Record<string, string | undefined>>;
    platform?: NodeJS.Platform;
    spawnClient?: (config: McpServerConfig) => McpClient;
    /** What an untrusted server may reach on this device (DA-04). */
    isolation?: McpIsolationContext;
    /** The daemon's security options (N-12, SEC-32). */
    dockerInfo?: DockerInfo;
  },
): Promise<McpTools> {
  const clients: McpClient[] = [];
  const tools: McpTools["tools"] = [];
  const listing: McpToolsParams = { servers: [] };
  const secrets: string[] = [];
  const names = new Set<string>();
  const entries = Object.entries(config.mcpServers);
  for (const [, cfg] of entries) {
    for (const v of Object.values(cfg.env)) if (v.length >= 8) secrets.push(v);
  }
  // The containers are planned before anything starts, in the order the servers are
  // configured: a folder one untrusted server holds is refused to the next (DA-04), and
  // the plan depends on nothing having started.
  const containers = new Map<string, McpContainer>();
  const taken = new Set<string>();
  for (const [server, cfg] of entries) {
    if (!cfg.docker) continue;
    const plan = mcpContainer(server, cfg, options.isolation ?? null, taken);
    if (!plan.ok) {
      options.logger.warn("an MCP server was refused; leaving it out", {
        server,
        reason: plan.reason,
      });
      continue;
    }
    containers.set(server, plan.container);
    if (plan.container.hostDir !== undefined) taken.add(plan.container.hostDir);
  }
  // One `docker info` for the whole start: every server is judged by the same daemon
  // answer, and a node's start is no place for sixteen of them. The promise is the
  // memo, so servers that start in parallel share one ask (N-12b).
  const source = options.env ?? process.env;
  let daemon: Promise<string | null> | undefined;
  const dockerInfo =
    options.dockerInfo ??
    ((file: string) => {
      daemon ??= defaultDockerInfo(file, source);
      return daemon;
    });
  // In parallel: sixteen slow servers mustn't hold the node's start for minutes (L8).
  const started = await Promise.all(
    entries.map(async ([server, cfg]) => {
      let client: McpClient | undefined;
      try {
        const container = containers.get(server);
        if (cfg.docker && !container) {
          // Refused above: it never gets a container (DA-04).
          return null;
        }
        client = await (options.spawnClient?.(cfg) ??
          McpClient.spawn(cfg, {
            ...(options.env ? { env: options.env } : {}),
            ...(options.platform ? { platform: options.platform } : {}),
            ...(container ? { container } : {}),
            dockerInfo,
          }));
        await client.initialize();
        return { server, client, listed: await client.listTools() };
      } catch (e) {
        // Not left running in the background (L6).
        await client?.close();
        options.logger.warn("an MCP server didn't start; leaving it out", {
          server,
          // Our own reason (no docker, a daemon without a confirmed seccomp profile): the
          // server's own error text is untrusted and stays out of the log.
          ...(e instanceof McpError && !e.fromServer
            ? { reason: e.message }
            : {}),
        });
        return null;
      }
    }),
  );
  let size = 0;
  for (const s of started) {
    if (!s) continue;
    const { server, client, listed } = s;
    clients.push(client);
    const kept: McpToolListing[] = [];
    for (const t of listed) {
      const name = mcpToolName(server, t.name);
      if (name === null || names.has(name)) continue;
      // Over the Hub's limits it would be refused anyway; past the frame, nothing would
      // be listed at all (L8).
      const chars = JSON.stringify(t).length;
      if (JSON.stringify(t.inputSchema).length > MAX_SCHEMA_CHARS) continue;
      if (size + chars > MAX_LISTING_CHARS) continue;
      size += chars;
      names.add(name);
      kept.push(t);
      const mcpName = t.name;
      tools.push({
        def: {
          spec: ToolSpec.parse({
            name,
            description: "An MCP tool (described to the model by the Hub).",
            params: { type: "object", properties: {} },
            targetable: true,
            risk: "exec",
            egress: true,
          }),
          // The Hub checked the arguments against the server's schema; the server checks
          // them again. Here they pass through as the object they are.
          params: z.looseObject({}),
        },
        handler: (args, ctx) =>
          client.callTool(mcpName, args as Record<string, unknown>, ctx.signal),
      });
    }
    listing.servers.push({ name: server, tools: kept });
    options.logger.info("MCP server ready", { server, tools: kept.length });
  }
  return {
    tools,
    listing,
    secrets,
    close: async () => {
      await Promise.all(clients.map((c) => c.close()));
    },
  };
}
