/**
 * Fake node (P-05): a real WebSocket client that speaks the real protocol and answers
 * `tool.call` from canned fixtures. Hub work (H-*) codes against it instead of waiting for the
 * real node (N-*), and it connects to the real Hub or to the `FakeHub` (P-04) alike.
 *
 *   await using node = await FakeNode.connect({ url: hub.nodeUrl, token: hub.nodeToken });
 *   node.deviceId                                 // what the hub bound this connection to
 *   const call = await node.waitForCall("shell"); // a valid tool.call arrived (accepted or refused)
 *   const result = await node.waitForResult(call.params.callId);
 *   await node.disconnect();                      // or `await using`
 *
 * It uses ONLY the codec and method tables from `@bokybot/protocol` (`decodeFrame`,
 * `parseInbound`, `encode*`, `NodeToHub`, `HubToNode`, ...), so a fake node that works here
 * speaks the real wire format. Tool schemas come from `testing/tools.ts`.
 *
 * ## Lifecycle (docs/protocol.md)
 *
 * `node.hello` (device info and the tool names it advertises) -> `node.auth` (bootstrap token).
 * `FakeNode.connect` resolves once authenticated and rejects with the hub's `RpcError` if hello
 * or auth is refused. It answers hub `ping`s and sends its own when it has been silent for
 * `heartbeatMs`. With `reconnect` on, an unexpected close is retried with a small exponential
 * backoff, re-running hello and auth; a close with code 1008 (policy: the hub replaced this node
 * with a newer connection, or refused it) is final, so two nodes for one device don't fight.
 *
 * ## The node-side rules of a `tool.call`
 *
 * The call is refused with a JSON-RPC error (and never runs, and sends no `tool.result`) if:
 *
 * | check | error | `data.reason` |
 * |---|---|---|
 * | `deviceId` isn't the id this node authenticated as | `WrongDevice` | `wrong_device` |
 * | `now > expiresAt` + 5 min of skew (`clockSkewMs`) | `Forbidden` | `expired` |
 * | the `callId` was seen before (kept across reconnects) | `Conflict` | `replayed` |
 * | the tool wasn't advertised in `node.hello` | `UnknownTool` | `unknown_tool` |
 * | args fail the tool's schema (extra keys too) | `InvalidParams` | `invalid_args` |
 *
 * Otherwise it answers `{ accepted: true }`, runs the tool's fixture, streams `tool.progress`
 * chunks (`stdout` / `stderr` / `status`, numbered from 0 per call, each at most
 * `LIMITS.progressChunk`, at most `LIMITS.progressBytesPerCall` in total, after which it stops
 * streaming and the result says `truncated: true`) and finally sends the authoritative
 * `tool.result`. Output over `LIMITS.toolOutput` is cut and flagged `truncated: true`.
 *
 * - `tool.result` is a request. Results stay in the outbox until the hub acks them, survive a
 *   reconnect and are resent (in order) after re-authenticating. Progress is best effort: chunks
 *   produced while offline are lost (the chunk counter keeps going, so there is a gap).
 * - `tool.cancel` is idempotent: `{ running: true }` the first time it stops a running call
 *   (which then still sends a `tool.result` with status `cancelled`), `{ running: false }` for an
 *   unknown or finished call. A call that reaches its `timeoutMs` ends with status `timeout`.
 * - A call keeps running if the connection drops; its result waits in the outbox.
 *
 * ## Fixtures
 *
 * `fixtures` maps a tool name to a responder: an output (a string, or a `ToolReply` with
 * `output`, `status`, `exitCode`, `error`, `progress`, `latencyMs`), or a function
 * `(args, ctx) => output` (sync or async) that can stream with `ctx.progress()` and wait with
 * `ctx.sleep()` (aborted by cancel, timeout and disconnect). They are merged over the defaults:
 *
 * - `shell`: a tiny pretend shell (`echo`, `pwd`, `whoami`, `hostname`, `true`, `false`,
 *   `exit N`; anything else prints `fake-node: ran <command>`), streamed as one stdout chunk.
 * - `sandbox`: the same pretend shell without `hostname`/`exit N`, answering `/work` for
 *   `pwd` and `sandbox: ran <command>` otherwise (N-11).
 * - `browser`: canned answers per action (N-10).
 * - `app_open`: a pretend desktop that names what it opened, without a screen (RA-20).
 * - `gui_screenshot` / `gui_mouse` / `gui_keyboard` / `gui_windows`: canned answers in the
 *   node's words, with no image and no screen behind them (N-20).
 * - `terminal_open` / `terminal_send` / `terminal_read` / `terminal_close`: one canned screen
 *   each, with a fixed session id and no PTY behind it (RA-19).
 * - `files_write` / `files_list`: an in-memory file tree (`node.files`), so a list after a write
 *   shows the new file. It starts with `~/notes/todo.md` and `~/backup.sh`.
 * - any other advertised tool: `ok\n`.
 *
 * A tool is advertised if it's in `tools`; by default that's every targetable sample tool the
 * device's OS supports, plus every tool you give a fixture for.
 *
 * ## Latency and injected errors
 *
 * `latencyMs` (a number for every tool, or a map by tool name with `"*"` as the fallback) is the
 * minimum time a call takes: the responder runs and streams at once, then the result waits for the
 * rest. `errors` (by tool name or `"*"`) injects `error_result`, `throw`, `rpc_error`,
 * `drop_connection` and `never_answer` failures, optionally only `times` times or `when` a
 * predicate matches. `node.fixtures`, `node.errors` and `node.latencyMs` can be changed at any time.
 *
 * ## Inspecting it from a test
 *
 * `node.calls` (every valid `tool.call` received, refused ones included), `node.results` (every
 * result with how often it was sent and whether it was acked), `node.unacked`, `node.cancels`,
 * `waitForCall`, `waitForResult`, `waitForConnection`, `dropConnection()` and `sendRaw()`.
 */
import type {
  Attachment,
  BrowserHelpId,
  DecodedFrame,
  DesktopBoxView,
  DesktopHelpId,
  DesktopRuntime,
  DeviceId,
  DeviceInfo as DeviceInfoType,
  ErrorInfo,
  ParamsIn,
  RequestMethods,
  ResultOf,
  RpcId,
  SandboxMode,
  ScreenPreviewNodeFrame,
  ScreenPreviewStartParams,
  ScreenPreviewStopParams,
  ToolCallId,
  ToolCallParams,
  ToolDef,
  ToolProgressParams,
  ToolResultParams,
  ToolResultStatus,
  UserId,
} from "../src/index.ts";
import {
  DESKTOP_HELP_DONE,
  DESKTOP_HELP_TIMEOUT,
  DeviceInfo,
  decodeFrame,
  ErrorCode,
  encodeError,
  encodeNotification,
  encodeRequest,
  encodeResult,
  HubToNode,
  LIMITS,
  NodeToHub,
  PROTOCOL_VERSION,
  parseInbound,
  parseResult,
  RpcError,
  supportsPlatform,
  ToolName,
  validateArgs,
} from "../src/index.ts";
import { DEFAULT_NODE_TOKEN } from "./fake-hub.ts";
import * as sample from "./fixtures.ts";
import { all as sampleTools } from "./tools.ts";

// ── Public types ────────────────────────────────────────────────────────────────

export type ProgressStream = ToolProgressParams["stream"];

/** One streamed chunk of a `ToolReply`. */
export interface ProgressItem {
  /** Default `stdout`. */
  stream?: ProgressStream;
  data: string;
  /** Pause before streaming this chunk. */
  delayMs?: number;
}

/** What a tool answers with. Everything is optional: `{}` is an empty, successful result. */
export interface ToolReply {
  output?: string;
  /** Default `ok`. */
  status?: ToolResultStatus;
  exitCode?: number;
  error?: ErrorInfo;
  /** Force `truncated: true` (it is always set when `output` is cut to the limit). */
  truncated?: boolean;
  /** Chunks streamed (in order) before the result. */
  progress?: readonly ProgressItem[];
  /**
   * U-23: image references the result carries, as if the node had uploaded them with
   * `attachment.put`. Testing-only; the real node derives them from the tool's output files.
   */
  attachments?: readonly Attachment[];
  /** Overrides the node's latency for this reply. */
  latencyMs?: number;
}

export type ToolOutput = string | ToolReply;

/** A tool's canned behaviour: a fixed output, or a function of the call. */
export type ToolResponder =
  | ToolOutput
  | ((
      args: Record<string, unknown>,
      ctx: ToolContext,
    ) => ToolOutput | Promise<ToolOutput>);

/** What a responder function gets besides the arguments. */
export interface ToolContext {
  /** The call as the hub sent it. */
  readonly call: ToolCallParams;
  readonly node: FakeNode;
  readonly deviceId: DeviceId;
  readonly device: DeviceInfoType;
  /** Aborted by `tool.cancel`, by `timeoutMs` and by `disconnect()`. */
  readonly signal: AbortSignal;
  /**
   * Streams a progress chunk now. Long data is split to `LIMITS.progressChunk`; past
   * `LIMITS.progressBytesPerCall` it is dropped and the result is flagged `truncated`.
   */
  progress(stream: ProgressStream, data: string): void;
  /** Resolves after `ms`; rejects with an AbortError when `signal` aborts. */
  sleep(ms: number): Promise<void>;
}

interface InjectedBase {
  /** Only inject this many times (default: every matching call). */
  times?: number;
  /** Only inject for calls this returns true for. */
  when?: (call: ToolCallParams) => boolean;
}

/**
 * A failure to inject. It applies once the call has passed the node's own checks (device,
 * expiry, replay, tool, args), so those can still be tested with errors configured.
 */
export type InjectedError = InjectedBase &
  (
    | {
        /** The tool fails: accepted, then a `tool.result` with status `error`. */
        kind: "error_result";
        code?: string;
        message?: string;
        exitCode?: number;
        output?: string;
      }
    | {
        /** The node itself blows up while running the tool: status `error`, code `internal`. */
        kind: "throw";
        message?: string;
      }
    | {
        /** `tool.call` itself is answered with a JSON-RPC error (default `Internal`). */
        kind: "rpc_error";
        code?: number;
        message?: string;
      }
    | {
        /**
         * The socket dies mid-call (abruptly, no close handshake). `at`: right after the call is
         * accepted (default), just before the result is sent (the result waits in the outbox), or
         * right after it was sent (the ack is lost, so it is resent after reconnecting).
         */
        kind: "drop_connection";
        at?: "accepted" | "before_result" | "after_result";
      }
    | {
        /**
         * A wedged node. `at: "result"` (default): accepts the call, then never streams or sends
         * a result, and ignores `timeoutMs` (a cancel is acked but changes nothing). `at:
         * "accept"`: never answers `tool.call` at all.
         */
        kind: "never_answer";
        at?: "accept" | "result";
      }
  );

export interface ReconnectOptions {
  /** First delay (default 20). */
  initialMs?: number;
  /** Delay cap (default 200). */
  maxMs?: number;
  /** Delay multiplier per failed attempt (default 2). */
  factor?: number;
  /** Give up (state `closed`) after this many failed attempts in a row (default: never). */
  maxAttempts?: number;
}

export interface FakeNodeOptions {
  /** The hub's node endpoint, e.g. `hub.nodeUrl` (`ws://127.0.0.1:PORT/ws/node`). */
  url: string;
  /** Default: the fake hub's bootstrap node token. */
  token?: string;
  /** Reported in `node.hello`. Default: the fixtures' VM (`fixtures.vmInfo`). */
  device?: DeviceInfoType;
  /** Tool names to advertise. See the file header for the default. */
  tools?: readonly string[];
  /** Tool definitions the node validates arguments with. Default: `testing/tools.ts`. */
  toolDefs?: readonly ToolDef[];
  /** Responders by tool name, merged over the defaults. */
  fixtures?: Record<string, ToolResponder>;
  /** Minimum call duration: one number for every tool, or a map by tool name (`"*"` = rest). */
  latencyMs?: number | Record<string, number>;
  /** Failures to inject, by tool name (`"*"` = every tool). */
  errors?: Record<string, InjectedError>;
  /** Reconnect after an unexpected close. `true` = defaults. Default: off. */
  reconnect?: boolean | ReconnectOptions;
  /** Initial contents of the in-memory file tree (`~` is the home directory). */
  files?: Record<string, string>;
  /** The node's clock for the expiry check (default `Date.now`). */
  now?: () => number;
  /** Tolerated clock skew when checking `expiresAt` (default 5 minutes). */
  clockSkewMs?: number;
  /** Sent in `node.hello` (default `PROTOCOL_VERSION`). Set it to test a version mismatch. */
  protocolVersion?: number;
  /** The node's own sandbox ceiling, sent in `node.hello` (SB-03b). Default: not sent. */
  maxSandboxMode?: SandboxMode;
  /** Optional feature flags sent in `node.hello.features` (e.g. `screen.preview`). */
  features?: string[];
  /** Give up connecting after this long (default 5000). */
  connectTimeoutMs?: number;
}

export type NodeState = "connecting" | "connected" | "reconnecting" | "closed";

/** RD-01: what the Hub may send a node about a browser handover. */
export type TakeoverInbound =
  | { kind: "watch"; viewport: { width: number; height: number } }
  | { kind: "unwatch" }
  | { kind: "input"; event: unknown }
  | { kind: "finish"; outcome: "done" | "cancel" | "expired" };

/** RD-05: what the Hub may send a node about a desktop hand-off. */
export type DesktopHandoffInbound = {
  kind: "finish";
  outcome: "done" | "cancel" | "expired";
};

/** A `tool.call` the node received. */
export interface CallRecord {
  /** 1-based arrival order. Survives `clearCalls()`. */
  n: number;
  /** When it arrived (`Date.now()`). */
  at: number;
  /** Which connection (1 = the first) it arrived on. */
  connection: number;
  params: ToolCallParams;
  /** True if the node answered `{ accepted: true }`. */
  accepted: boolean;
  /** Why it was refused. Neither `accepted` nor `refusal`: the node never answered (injected). */
  refusal?: { code: number; reason: string; message: string };
  /** The result the node produced for it (sent, or waiting in the outbox). */
  result?: ToolResultParams;
}

/** A `tool.result` the node produced and how it is going. */
export interface ResultRecord {
  result: ToolResultParams;
  /** How many times it was put on the wire (more than 1 after a resend). */
  sends: number;
  acked: boolean;
  /** Set if the hub answered with an error: the node stops resending it. */
  rejected?: { code: number; message: string };
  /** A request is in flight on the current connection. */
  inflight: boolean;
}

/** A `tool.cancel` the node received. */
export interface CancelRecord {
  callId: ToolCallId;
  reason?: string;
  /** The `running` it answered. */
  running: boolean;
}

// ── Internals ───────────────────────────────────────────────────────────────────

const WS_OPEN = 1;
const WS_CLOSED = 3;
const CLOSE_NORMAL = 1000;
const CLOSE_POLICY = 1008;
const REQUEST_TIMEOUT_MS = 5000;
const DEFAULT_SKEW_MS = 5 * 60_000;
const ABORTED = Symbol("aborted");

/** The connection went away while a request was in flight. */
class ConnectionClosed extends Error {
  constructor() {
    super("connection closed");
    this.name = "ConnectionClosed";
  }
}

/** The hub didn't answer a request in time. */
class RequestTimeout extends Error {
  constructor(method: string) {
    super(`${method} timed out`);
    this.name = "RequestTimeout";
  }
}

type StopReason = "cancelled" | "timeout" | "shutdown";

interface ActiveCall {
  params: ToolCallParams;
  record: CallRecord;
  controller: AbortController;
  ctx: ToolContext;
  inject: InjectedError | undefined;
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  nextChunk: number;
  progressBytes: number;
  progressCapped: boolean;
  wedged: boolean;
  done: boolean;
  stop: StopReason | undefined;
}

type InboundFrame = Extract<DecodedFrame, { kind: "request" | "notification" }>;

interface Refusal {
  code: number;
  reason: string;
  message: string;
  data?: Record<string, unknown>;
}

interface PendingRequest {
  method: RequestMethods<typeof NodeToHub>;
  timer: ReturnType<typeof setTimeout>;
  resolve(result: unknown): void;
  reject(error: Error): void;
}

function messageOf(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 1000);
}

function abortError(): Error {
  return new DOMException("aborted", "AbortError");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    if (ms <= 0) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;

/** Cuts `text` to at most `max` UTF-16 units without splitting a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = isHighSurrogate(text.charCodeAt(max - 1)) ? max - 1 : max;
  return text.slice(0, end);
}

/** Splits `text` into pieces of at most `max` UTF-16 units, never inside a surrogate pair. */
function* pieces(text: string, max: number): Generator<string> {
  for (let i = 0; i < text.length; ) {
    const piece = cut(text.slice(i, i + max), max);
    yield piece;
    i += piece.length;
  }
}

function fitError(error: ErrorInfo): ErrorInfo {
  return {
    code: error.code.slice(0, 64),
    message: error.message.slice(0, 4000),
  };
}

// ── Default fixtures ────────────────────────────────────────────────────────────

const str = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : fallback;

const SEED_FILES: Record<string, string> = {
  "~/notes/todo.md": "- buy milk\n",
  "~/backup.sh": "#!/bin/sh\nrsync -a ~/notes /backup\n",
};

/** A tiny pretend shell. The point is a plausible, deterministic answer, not a shell. */
function fakeShell(args: Record<string, unknown>, ctx: ToolContext): ToolReply {
  const command = str(args.command).trim();
  const { device } = ctx;
  const echo = /^echo(?:\s+([\s\S]*))?$/.exec(command);
  const exit = /^exit(?:\s+(\d{1,3}))?$/.exec(command);
  let output = "";
  let exitCode = 0;
  if (echo) {
    const text = (echo[1] ?? "").trim();
    output = `${text.replace(/^(["'])([\s\S]*)\1$/, "$2")}\n`;
  } else if (command === "pwd") {
    output = `${str(args.cwd, device.homeDir)}\n`;
  } else if (command === "whoami") {
    output = `${device.username}\n`;
  } else if (command === "hostname") {
    output = `${device.hostname}\n`;
  } else if (command === "false") {
    exitCode = 1;
  } else if (exit) {
    exitCode = Number(exit[1] ?? 0);
  } else if (command !== "true") {
    output = `fake-node: ran ${command}\n`;
  }
  const reply: ToolReply = { output, exitCode };
  if (output) reply.progress = [{ stream: "stdout", data: output }];
  if (exitCode !== 0) {
    reply.status = "error";
    reply.error = { code: "nonzero_exit", message: `exit code ${exitCode}` };
  }
  return reply;
}

/** `~/x` for `/home/me/x`, forward slashes, no trailing slash. */
function fileKey(path: string, homeDir: string): string {
  const home = homeDir.replaceAll("\\", "/");
  let p = path.replaceAll("\\", "/");
  if (p === home || p.startsWith(`${home}/`)) p = `~${p.slice(home.length)}`;
  p = p.replace(/\/{2,}/g, "/");
  return p.length > 1 ? p.replace(/\/$/, "") : p;
}

function filesList(args: Record<string, unknown>, ctx: ToolContext): ToolReply {
  const dir = fileKey(str(args.path), ctx.device.homeDir);
  const prefix = dir === "/" ? "/" : `${dir}/`;
  const dirs = new Set<string>();
  const files = new Set<string>();
  for (const key of ctx.node.files.keys()) {
    if (!key.startsWith(prefix)) continue;
    const [first, ...rest] = key.slice(prefix.length).split("/");
    if (!first) continue;
    (rest.length > 0 ? dirs : files).add(first);
  }
  if (dirs.size + files.size === 0 && dir !== "~" && dir !== "/") {
    return {
      status: "error",
      error: { code: "ENOENT", message: "no such directory" },
    };
  }
  const lines = [...[...dirs].sort().map((d) => `${d}/`), ...[...files].sort()];
  return { output: lines.map((l) => `${l}\n`).join("") };
}

function filesWrite(
  args: Record<string, unknown>,
  ctx: ToolContext,
): ToolReply {
  const content = str(args.content);
  ctx.node.files.set(fileKey(str(args.path), ctx.device.homeDir), content);
  return {
    output: `wrote ${Buffer.byteLength(content)} bytes to ${str(args.path)}\n`,
  };
}

/** A tiny pretend sandbox. The point is a plausible, deterministic answer, not Docker. */
function fakeSandbox(
  args: Record<string, unknown>,
  ctx: ToolContext,
): ToolReply {
  const command = str(args.command).trim();
  const { device } = ctx;
  const echo = /^echo(?:\s+([\s\S]*))?$/.exec(command);
  let output = "";
  let exitCode = 0;
  if (echo) {
    const text = (echo[1] ?? "").trim();
    output = `${text.replace(/^(["'])([\s\S]*)\1$/, "$2")}\n`;
  } else if (command === "pwd") {
    output = "/work\n";
  } else if (command === "whoami") {
    output = `${device.username}\n`;
  } else if (command === "false") {
    exitCode = 1;
  } else if (command !== "true") {
    output = `sandbox: ran ${command}\n`;
  }
  const reply: ToolReply = { output, exitCode };
  if (output) reply.progress = [{ stream: "stdout", data: output }];
  if (exitCode !== 0) {
    reply.status = "error";
    reply.error = { code: "nonzero_exit", message: `exit code ${exitCode}` };
  }
  return reply;
}

/**
 * RD-01: the handover a real `browser` `ask_person` performs, condensed. It asks the Hub for
 * the bot's owner (a hub that refuses answers the tool's error), waits for the person's
 * `takeover.finish`, and returns the page (or the person's no). Frames and input are left to
 * the test: it drives them with `node.sendTakeoverFrame` and the Hub's `takeover.input`.
 */
async function fakeAskPerson(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolReply> {
  const url = str(args.url);
  const host = (() => {
    try {
      const parsed = new URL(url);
      return parsed.protocol === "http:" || parsed.protocol === "https:"
        ? parsed.host
        : "this page";
    } catch {
      return "this page";
    }
  })();
  let help: { helpId: BrowserHelpId; expiresAt: number };
  try {
    help = await ctx.node.openTakeover(ctx.call.callId, {
      reason: str(args.reason) || "it needs a person",
      host,
    });
  } catch {
    return {
      status: "error",
      error: {
        code: "help_unavailable",
        message: "nobody could be asked to help with this page",
      },
    };
  }
  // Wait for the person. `ctx.sleep` rejects when the call is cancelled or times out, so a
  // test that never finishes it still ends the call like a real node would.
  const deadline = Date.now() + 120_000;
  let outcome: "done" | "cancel" | "expired" = "expired";
  while (Date.now() < deadline) {
    const finish = ctx.node.takeovers
      .get(ctx.call.callId)
      ?.find((e) => e.kind === "finish");
    if (finish?.kind === "finish") {
      outcome = finish.outcome;
      break;
    }
    await ctx.sleep(10);
  }
  await ctx.node.closeTakeover(ctx.call.callId, help.helpId, outcome);
  if (outcome === "done") {
    return {
      output: `The person finished; here is the page now: ${
        url || "https://example.com/"
      } — Fake Page\nFake page text.\n`,
    };
  }
  return outcome === "cancel"
    ? {
        status: "error",
        error: {
          code: "person_couldnt_help",
          message: "browser: the person couldn't help",
        },
      }
    : {
        status: "error",
        error: {
          code: "help_expired",
          message: "browser: the person did not finish in time",
        },
      };
}

/** A tiny pretend browser. Answers per action; never touches the network. */
async function fakeBrowser(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolReply> {
  const action = str(args.action);
  const url = str(args.url);
  const selector = str(args.selector);
  const origin = (() => {
    try {
      const parsed = new URL(url);
      return parsed.protocol === "http:" || parsed.protocol === "https:"
        ? parsed.origin
        : "https://example.com";
    } catch {
      return "https://example.com";
    }
  })();
  switch (action) {
    case "ask_person":
      // RD-06: in the box, the hand-off is the desktop's (the Open desktop card), exactly
      // as the real node routes it; without `desktop` it is RD-01's page takeover.
      if (args.desktop === true) return fakeDesktopAskPerson(args, ctx);
      return fakeAskPerson(args, ctx);
    case "navigate":
      return { output: `opened ${url || "about:blank"} — Fake Page\n` };
    case "click":
      return { output: `clicked ${selector || "(no selector)"}\n` };
    case "type":
      return { output: `typed into ${selector || "(no selector)"}\n` };
    case "extract":
      return { output: "Fake page text.\n" };
    case "screenshot":
      return {
        output: "screenshot saved to /tmp/fake-shot.png (1234 bytes)\n",
      };
    case "fill_login": {
      // SV-06: the tool's real answer, never a value, so a Hub test can read it.
      const filled = [
        ...(args.username === undefined ? [] : ["username"]),
        ...(args.password === undefined ? [] : ["password"]),
      ];
      return { output: `${JSON.stringify({ filled, origin })}\n` };
    }
    case "fill_totp":
      return { output: `${JSON.stringify({ filled: ["totp"], origin })}\n` };
    case "passkey_register": {
      // SV-08: a valid credential, in the node's answer shape. No real key is made.
      const rpId = str(args.rpId) || origin.replace(/^https?:\/\//, "");
      return {
        output: `${JSON.stringify({
          credentialId: "ZmFrZS1jcmVkZW50aWFsLWlk",
          keyValue: "ZmFrZS1wa2NzOC1rZXk",
          rpId,
          userHandle: "ZmFrZS11c2VyLWhhbmRsZQ",
          userName: "alice@example.test",
          counter: 0,
          discoverable: true,
        })}\n`,
      };
    }
    case "passkey_sign_in": {
      // SV-08: never a key; the Hub rebuilds the origin from the item's rpId.
      const credential = args.credential as { counter?: number } | undefined;
      const counter =
        typeof credential?.counter === "number" ? credential.counter : 0;
      return {
        output: `${JSON.stringify({
          signedIn: true,
          origin,
          signCount: counter + 1,
        })}\n`,
      };
    }
    case "fill_card": {
      // SV-07: the tool's real answer, never a value. The origin is the approved one the
      // Hub sent, so a Hub test sees exactly what a real node would report.
      const filled = [
        ...(args.cardholderName === undefined ? [] : ["cardholderName"]),
        ...(args.number === undefined ? [] : ["number"]),
        ...(args.expMonth === undefined ? [] : ["expMonth"]),
        ...(args.expYear === undefined ? [] : ["expYear"]),
        ...(args.securityCode === undefined ? [] : ["code"]),
      ];
      return { output: `${JSON.stringify({ filled, origin })}\n` };
    }
    default:
      return {
        status: "error",
        error: { code: "unknown_action", message: `unknown action ${action}` },
      };
  }
}

/** A tiny pretend terminal (RA-19). One canned screen per call; never touches a PTY. */
const FAKE_TERMINAL_ID = "term_aaaaaaaaaaaaaaaaaaaaaaaaaa";

function fakeTerminalOpen(args: Record<string, unknown>): ToolReply {
  const cols = Number(args.cols) || 120;
  const rows = Number(args.rows) || 40;
  const command = str(args.command) || "bash";
  return {
    output: `[terminal ${FAKE_TERMINAL_ID} · running · ${cols}x${rows} · cursor row 1 col 0]\n$ ${command}\n`,
  };
}

function fakeTerminalSend(args: Record<string, unknown>): ToolReply {
  const session = str(args.session, FAKE_TERMINAL_ID);
  const text = str(args.text).replaceAll("\r", "").replaceAll("\n", " ");
  const keys = Array.isArray(args.keys)
    ? args.keys.map((key) => str(key)).join("+")
    : "";
  const typed = `${text}${keys ? `[${keys}]` : ""}`;
  return {
    output: `[terminal ${session} · running · 120x40 · cursor row 2 col ${typed.length}]\n$ ${typed}\n`,
  };
}

function fakeTerminalRead(args: Record<string, unknown>): ToolReply {
  const session = str(args.session, FAKE_TERMINAL_ID);
  return {
    output: `[terminal ${session} · running · 120x40 · cursor row 1 col 0]\n$ `,
  };
}

function fakeTerminalClose(args: Record<string, unknown>): ToolReply {
  const session = str(args.session, FAKE_TERMINAL_ID);
  return {
    output: `[terminal ${session} · exited (code 0) · 120x40 · cursor row 1 col 0]\n$ `,
  };
}

/** A pretend desktop: names what it would have opened, with no screen behind it (RA-20). */
function fakeAppOpen(args: Record<string, unknown>): ToolReply {
  const app = str(args.app);
  const url = str(args.url);
  const command = Array.isArray(args.command)
    ? args.command.map((arg) => str(arg))
    : [];
  const what = app || url || command[0] || "something";
  const inTerminal = args.terminal === true ? " in a terminal window" : "";
  return {
    output: `Opened ${what}${inTerminal} on the desktop (GNOME on Wayland).\n`,
  };
}

/**
 * RD-05: the hand-off a real `desktop` `ask_person` performs, condensed. It asks the Hub
 * for the run's owner (a Hub that refuses answers the tool's error), waits for the
 * person's `desktophelp.finish`, and returns the fixed sentence — never anything the
 * person did inside the box.
 */
async function fakeDesktopAskPerson(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolReply> {
  const box =
    ctx.node.desktopBoxes.find((b) => b.state === "running") ??
    ctx.node.desktopBoxes[0];
  const boxId = box?.id ?? "dsb_fakebox0001";
  let help: { helpId: DesktopHelpId; expiresAt: number };
  try {
    help = await ctx.node.openDesktopHelp(ctx.call.callId, {
      boxId,
      reason: str(args.reason) || "it needs a person",
    });
  } catch {
    return {
      status: "error",
      error: {
        code: "help_unavailable",
        message: "nobody could be asked to take the desktop over.",
      },
    };
  }
  // Wait for the person. `ctx.sleep` rejects when the call is cancelled or times out, so
  // a test that never finishes it still ends the call like a real node would.
  const deadline = Date.now() + 120_000;
  let outcome: "done" | "cancel" | "expired" = "expired";
  while (Date.now() < deadline) {
    const finish = ctx.node.desktopHelps
      .get(ctx.call.callId)
      ?.find((e) => e.kind === "finish");
    if (finish?.kind === "finish") {
      outcome = finish.outcome;
      break;
    }
    await ctx.sleep(10);
  }
  await ctx.node.closeDesktopHelp(ctx.call.callId, help.helpId, outcome);
  if (outcome === "done") return { output: DESKTOP_HELP_DONE };
  return outcome === "cancel"
    ? {
        status: "error",
        error: {
          code: "person_couldnt_help",
          message: "The person could not finish on the desktop.",
        },
      }
    : {
        status: "error",
        error: { code: "help_expired", message: DESKTOP_HELP_TIMEOUT },
      };
}

/** A pretend desktop box (RD-02/RD-05): answers per action from the node's own box list. */
async function fakeDesktop(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolReply> {
  const boxes = ctx.node.desktopBoxes;
  switch (str(args.action)) {
    case "status":
      return {
        output:
          boxes.length === 0
            ? "No desktop has been started on this device.\n"
            : `Desktops on this device:\n${boxes
                .map((b) => `- ${b.id}: ${b.state}`)
                .join("\n")}\n`,
      };
    case "start": {
      const named =
        args.boxId === undefined
          ? undefined
          : boxes.find((b) => b.id === args.boxId);
      if (named === undefined && args.boxId !== undefined) {
        return {
          status: "error",
          error: {
            code: "not_found",
            message: "No desktop is running on this device.",
          },
        };
      }
      const box: DesktopBoxView =
        named === undefined
          ? {
              id: `dsb_fakebox${String(boxes.length + 1).padStart(4, "0")}` as DesktopBoxView["id"],
              deviceId: ctx.deviceId,
              name: "Desktop",
              state: "running",
              createdAt: Date.now(),
            }
          : { ...named, state: "running" };
      ctx.node.desktopBoxes = named
        ? boxes.map((b) => (b.id === box.id ? box : b))
        : [...boxes, box];
      return {
        output: `The desktop box is running (${box.id}). An Open desktop button is shown to the user right in chat, or you can work it with screenshot, click, type, key and scroll.\n`,
      };
    }
    case "open": {
      const running = ctx.node.desktopBoxes.find(
        (b) =>
          b.state === "running" &&
          (args.boxId === undefined || b.id === args.boxId),
      );
      const idText = running ? ` (${running.id})` : "";
      return {
        output: `The desktop is running${idText}. An Open desktop button is shown to the user right in chat. To pause and wait while the person finishes something themselves (a CAPTCHA, a 2FA code, a sign-in), call ask_person with a one-line reason.\n`,
      };
    }
    case "ask_person":
      return fakeDesktopAskPerson(args, ctx);
    case "screenshot":
      return {
        output:
          "screenshot of the desktop (1920×1080), saved to /tmp/fake-desktop.png\n",
      };
    case "click":
      return {
        output: `clicked at (${Number(args.x) || 0}, ${Number(args.y) || 0})\n`,
      };
    case "type":
      return { output: `typed ${[...str(args.text)].length} characters\n` };
    case "key":
      return { output: `pressed ${str(args.key) || "a key"}\n` };
    case "scroll":
      return {
        output: `scrolled ${str(args.direction) || "down"} ${Number(args.amount) || 3} notches\n`,
      };
    default:
      return {
        status: "error",
        error: {
          code: "unknown_action",
          message: `unknown action ${str(args.action)}`,
        },
      };
  }
}

const DEFAULT_FIXTURES: Record<string, ToolResponder> = {
  shell: fakeShell,
  sandbox: fakeSandbox,
  browser: fakeBrowser,
  desktop: fakeDesktop,
  terminal_open: fakeTerminalOpen,
  terminal_send: fakeTerminalSend,
  terminal_read: fakeTerminalRead,
  terminal_close: fakeTerminalClose,
  app_open: fakeAppOpen,
  gui_screenshot: "screenshot of the primary display (1920×1080)\n",
  gui_mouse: (args) =>
    `${str(args.action) || "moved"} at (${Number(args.x) || 0}, ${Number(args.y) || 0}); pointer now at (${Number(args.x) || 0}, ${Number(args.y) || 0})\n`,
  gui_keyboard: (args) =>
    str(args.action) === "type"
      ? `typed ${[...str(args.text)].length} characters\n`
      : str(args.action) === "hotkey" && Array.isArray(args.keys)
        ? `pressed ${args.keys.map((k) => str(k)).join("+")}\n`
        : `pressed ${str(args.key) || "a key"}\n`,
  gui_windows:
    "Displays:\n- 0: Fake Display (primary) 1920×1080\nWindows:\n- Files — Home at (0, 0), 800×600\n",
  files_list: filesList,
  files_write: filesWrite,
  device_diagnostics: JSON.stringify({ sections: {} }),
};

const GENERIC_FIXTURE: ToolOutput = "ok\n";

// ── The node ────────────────────────────────────────────────────────────────────

export class FakeNode {
  /**
   * Connects, says hello and authenticates. Rejects (and closes the socket) if the hub can't be
   * reached or refuses the node; the error is the hub's `RpcError` when it answered.
   */
  static async connect(options: FakeNodeOptions): Promise<FakeNode> {
    const node = new FakeNode(options);
    try {
      await node.open();
    } catch (e) {
      await node.disconnect();
      throw e;
    }
    return node;
  }

  readonly url: string;
  readonly device: DeviceInfoType;
  /** The tool names advertised in `node.hello`. */
  readonly tools: readonly string[];
  /** Mutable: change responders between calls. Looked up by own key only. */
  readonly fixtures: Record<string, ToolResponder>;
  /** Mutable: inject (or clear) failures between calls. */
  readonly errors: Record<string, InjectedError>;
  /** Mutable: minimum call duration. */
  latencyMs: number | Record<string, number>;
  /** The in-memory file tree `files_write` and `files_list` use, by `~/path`. */
  readonly files: Map<string, string>;
  /** Every valid `tool.call` received (refused ones included), oldest first. */
  readonly calls: CallRecord[] = [];
  /** Every `tool.result` produced, oldest first. */
  readonly results: ResultRecord[] = [];
  /** Every `tool.cancel` received. */
  readonly cancels: CancelRecord[] = [];
  /**
   * RD-01: the `takeover.*` messages the Hub sent, by call id, in arrival order. A test
   * drives a fake `browser` `ask_person` by watching this and sending frames back.
   */
  readonly takeovers = new Map<ToolCallId, TakeoverInbound[]>();
  /**
   * RD-05: the `desktophelp.finish` messages the Hub sent, by call id, in arrival order.
   * A test drives a fake `desktop` `ask_person` by watching this.
   */
  readonly desktopHelps = new Map<ToolCallId, DesktopHandoffInbound[]>();
  /** Frames the node couldn't decode or whose params were invalid. */
  readonly protocolErrors: RpcError[] = [];
  /** The last time the socket closed unexpectedly or was closed by the hub. */
  lastClose: { code: number; reason: string } | undefined;
  /**
   * RD-02: the desktop side this fake node reports. Tests change these to drive Devices
   * and the Hub's tunnel; `desktopHttp` stands in for the box's HTTP server.
   */
  desktopRuntime: DesktopRuntime | null = "podman";
  desktopBoxes: DesktopBoxView[] = [];
  desktopTunnelOpens: Array<{
    tunnelId: string;
    boxId: string;
    kind: "http" | "ws";
    path: string;
  }> = [];
  desktopTunnelFrames: Array<{
    tunnelId: string;
    data: string;
    binary: boolean;
  }> = [];
  desktopTunnelEnds: Array<{ tunnelId: string; reason: string }> = [];
  desktopHttp:
    | ((request: {
        method: string;
        path: string;
        headers: Array<[string, string]>;
      }) => {
        status: number;
        headers: Array<[string, string]>;
        /** The response body's raw bytes, already base64: a gzip body stays gzip. */
        bodyBase64: string;
      })
    | undefined;
  /** Why connecting or reconnecting gave up. */
  lastError: unknown;

  private readonly token: string;
  private readonly protocolVersion: number;
  private readonly connectTimeoutMs: number;
  private readonly clock: () => number;
  private readonly skewMs: number;
  private readonly reconnectOptions: Required<ReconnectOptions> | undefined;
  private readonly defs = new Map<string, ToolDef>();
  private readonly advertised: ReadonlySet<string>;
  private readonly seen = new Set<string>();
  private readonly active = new Map<ToolCallId, ActiveCall>();
  private readonly pending = new Map<RpcId, PendingRequest>();
  private readonly injectedUses = new WeakMap<InjectedError, number>();
  private readonly waiters = new Set<() => boolean>();
  private readonly lifecycle = new AbortController();

  private socket: WebSocket | undefined;
  private authed = false;
  /** Between the socket opening and `node.auth` succeeding: hub requests wait their turn. */
  private handshaking = false;
  private readonly deferred: InboundFrame[] = [];
  private currentState: NodeState = "connecting";
  private connectionCount = 0;
  private callCount = 0;
  private nextRequestId = 1;
  private lastSentAt = Date.now();
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private reconnecting: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  private id:
    | { deviceId: DeviceId; userId: UserId; deviceName: string }
    | undefined;
  private helloResult: ResultOf<typeof NodeToHub, "node.hello"> | undefined;
  private readonly maxSandboxMode: SandboxMode | undefined;
  private readonly features: string[] | undefined;
  readonly screenPreviewStarts: ScreenPreviewStartParams[] = [];
  readonly screenPreviewStops: ScreenPreviewStopParams[] = [];
  screenPreviewStartOk = true;

  private constructor(options: FakeNodeOptions) {
    this.maxSandboxMode = options.maxSandboxMode;
    this.features = options.features;
    this.url = options.url;
    this.token = options.token ?? DEFAULT_NODE_TOKEN;
    this.device = DeviceInfo.parse(options.device ?? sample.vmInfo);
    this.protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    this.clock = options.now ?? Date.now;
    this.skewMs = options.clockSkewMs ?? DEFAULT_SKEW_MS;
    this.fixtures = { ...options.fixtures };
    this.errors = { ...options.errors };
    this.latencyMs =
      typeof options.latencyMs === "number"
        ? options.latencyMs
        : { ...options.latencyMs };
    this.files = new Map(Object.entries(options.files ?? SEED_FILES));

    const r = options.reconnect;
    this.reconnectOptions = r
      ? {
          initialMs: 20,
          maxMs: 200,
          factor: 2,
          maxAttempts: Number.POSITIVE_INFINITY,
          ...(r === true ? {} : r),
        }
      : undefined;

    for (const def of options.toolDefs ?? sampleTools) {
      this.defs.set(def.spec.name, def);
    }
    const names = options.tools
      ? options.tools.map((n) => ToolName.parse(n))
      : [
          ...[...this.defs.values()]
            .filter(
              (d) =>
                d.spec.targetable && supportsPlatform(d.spec, this.device.os),
            )
            .map((d) => d.spec.name),
          ...Object.keys(this.fixtures).map((n) => ToolName.parse(n)),
        ];
    this.advertised = new Set(names);
    this.tools = [...this.advertised];
  }

  // ── State ─────────────────────────────────────────────────────────────────────

  get state(): NodeState {
    return this.currentState;
  }

  /** True while authenticated on an open socket. */
  get connected(): boolean {
    return this.authed && this.socket?.readyState === WS_OPEN;
  }

  /** The device id the hub bound this node to (set by the first `node.auth`). */
  get deviceId(): DeviceId {
    if (!this.id) throw new Error("FakeNode: not authenticated yet");
    return this.id.deviceId;
  }

  get userId(): UserId {
    if (!this.id) throw new Error("FakeNode: not authenticated yet");
    return this.id.userId;
  }

  get deviceName(): string {
    if (!this.id) throw new Error("FakeNode: not authenticated yet");
    return this.id.deviceName;
  }

  /** What the hub said in `node.hello` on the current (or last) connection. */
  get hello(): ResultOf<typeof NodeToHub, "node.hello"> | undefined {
    return this.helloResult;
  }

  /** How many times the node has authenticated (1 after `connect`, +1 per reconnect). */
  get connections(): number {
    return this.connectionCount;
  }

  /** Results the hub hasn't acknowledged (and hasn't rejected), oldest first. */
  get unacked(): ToolResultParams[] {
    return this.results
      .filter((r) => !r.acked && !r.rejected)
      .map((r) => r.result);
  }

  /** Calls accepted and not finished yet. */
  get running(): ToolCallId[] {
    return [...this.active.keys()];
  }

  private setState(state: NodeState): void {
    this.currentState = state;
    this.notify();
  }

  // ── Test helpers ──────────────────────────────────────────────────────────────

  /** Forgets `calls` (so `waitForCall` waits for a new one). Results and counters are kept. */
  clearCalls(): void {
    this.calls.length = 0;
  }

  /**
   * Resolves with the first call received (already, or later) that matches: any call, a tool
   * name, or a predicate. Refused calls match too: check `accepted`.
   */
  waitForCall(
    match?: string | ((call: CallRecord) => boolean),
    options: { timeoutMs?: number } = {},
  ): Promise<CallRecord> {
    const test =
      typeof match === "string"
        ? (c: CallRecord) => c.params.tool === match
        : (match ?? (() => true));
    return this.until(
      "a tool.call",
      () => this.calls.find(test),
      options.timeoutMs ?? 5000,
    );
  }

  /**
   * Resolves with the first result produced (even if it is still in the outbox) that matches: a
   * `callId` or a predicate. With `acked: true`, waits until the hub acknowledged it.
   */
  waitForResult(
    match?: string | ((result: ToolResultParams) => boolean),
    options: { acked?: boolean; timeoutMs?: number } = {},
  ): Promise<ToolResultParams> {
    const test =
      typeof match === "string"
        ? (r: ToolResultParams) => r.callId === match
        : (match ?? (() => true));
    return this.until(
      "a tool.result",
      () =>
        this.results.find((r) => test(r.result) && (!options.acked || r.acked))
          ?.result,
      options.timeoutMs ?? 5000,
    );
  }

  /** Resolves once connected on at least the `count`th connection (default: the next one). */
  waitForConnection(
    count: number = this.connectionCount + 1,
    options: { timeoutMs?: number } = {},
  ): Promise<void> {
    return this.until(
      `connection ${count}`,
      () =>
        this.connectionCount >= count && this.connected ? true : undefined,
      options.timeoutMs ?? 5000,
    ).then(() => undefined);
  }

  /** Resolves once the state is `state`. */
  waitForState(
    state: NodeState,
    options: { timeoutMs?: number } = {},
  ): Promise<void> {
    return this.until(
      `state ${state}`,
      () => (this.currentState === state ? true : undefined),
      options.timeoutMs ?? 5000,
    ).then(() => undefined);
  }

  /**
   * Kills the socket without a close handshake, as a network failure would. The node reconnects
   * if `reconnect` is on. Calls keep running; their results wait for the next connection.
   */
  dropConnection(): void {
    const ws = this.socket;
    if (!ws) return;
    const terminate = (ws as { terminate?: () => void }).terminate;
    if (typeof terminate === "function") terminate.call(ws);
    else ws.close(4000, "dropped");
  }

  /** Sends a raw text frame, for tests that need to put garbage on the wire. */
  sendRaw(text: string): void {
    this.send(text);
  }

  // ── RD-01: a fake browser handover ────────────────────────────────────────────

  /** Asks the Hub for the bot's owner, as the real `ask_person` does. */
  openTakeover(
    callId: ToolCallId,
    input: { reason: string; host: string },
  ): Promise<ResultOf<typeof NodeToHub, "takeover.open">> {
    return this.request("takeover.open", { callId, ...input });
  }

  /**
   * RD-05: asks the Hub for the bot's owner to take the desktop over, as the real
   * `desktop` `ask_person` does, naming a box from `desktopBoxes` (or a made-up id).
   */
  openDesktopHelp(
    callId: ToolCallId,
    input: { boxId: string; reason: string },
  ): Promise<ResultOf<typeof NodeToHub, "desktophelp.open">> {
    return this.request("desktophelp.open", { callId, ...input });
  }

  /** Tells the Hub the desktop wait ended (best effort, once per help). */
  async closeDesktopHelp(
    callId: ToolCallId,
    helpId: DesktopHelpId,
    outcome: "done" | "cancel" | "expired",
  ): Promise<void> {
    await this.request("desktophelp.closed", { callId, helpId, outcome });
  }

  /** The `desktophelp.finish` messages one call received, oldest first. */
  desktopHandoffFor(callId: ToolCallId): readonly DesktopHandoffInbound[] {
    return this.desktopHelps.get(callId) ?? [];
  }

  /** One screencast frame for a help, as CDP would send it. */
  sendTakeoverFrame(
    callId: ToolCallId,
    helpId: BrowserHelpId,
    seq: number,
    data = "aGVsbG8=",
  ): void {
    this.send(
      encodeNotification(NodeToHub, "takeover.frame", {
        callId,
        helpId,
        seq,
        data,
        width: 390,
        height: 844,
      }),
    );
    this.notify();
  }

  /** One live screen preview frame or status notification from the node. */
  sendScreenPreviewFrame(frame: ScreenPreviewNodeFrame): void {
    this.send(encodeNotification(NodeToHub, "screen.preview.frame", frame));
    this.notify();
  }

  /** Tells the Hub the page wait ended (best effort, once per help). */
  async closeTakeover(
    callId: ToolCallId,
    helpId: BrowserHelpId,
    outcome: "done" | "cancel" | "expired",
  ): Promise<void> {
    await this.request("takeover.closed", { callId, helpId, outcome });
  }

  /** The `takeover.*` messages one call received, oldest first. */
  takeoverFor(callId: ToolCallId): readonly TakeoverInbound[] {
    return this.takeovers.get(callId) ?? [];
  }

  /** Disconnects for good: stops reconnecting and aborts running calls without reporting them. */
  disconnect(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.disconnect();
  }

  private async shutdown(): Promise<void> {
    this.lifecycle.abort();
    this.stopHeartbeat();
    for (const call of this.active.values()) {
      call.stop = "shutdown";
      clearTimeout(call.timer);
      call.controller.abort();
    }
    this.active.clear();
    const ws = this.socket;
    if (ws && ws.readyState !== WS_CLOSED) {
      const closed = new Promise<void>((resolve) => {
        ws.addEventListener("close", () => resolve(), { once: true });
      });
      try {
        ws.close(CLOSE_NORMAL, "node shutdown");
      } catch {
        // already gone
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gaveUp = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1000);
      });
      await Promise.race([closed, gaveUp]);
      clearTimeout(timer);
    }
    this.socket = undefined;
    this.authed = false;
    this.failPending(new ConnectionClosed());
    await this.reconnecting;
    this.setState("closed");
  }

  // ── Connecting ────────────────────────────────────────────────────────────────

  /** Opens the socket, then `node.hello` and `node.auth`. Throws if any step fails. */
  private async open(): Promise<void> {
    this.setState(this.connectionCount === 0 ? "connecting" : "reconnecting");
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    this.socket = ws;
    ws.addEventListener("message", (e) => {
      if (ws === this.socket) this.onMessage(e.data as string | ArrayBuffer);
    });
    ws.addEventListener("close", (e) => this.onClose(ws, e.code, e.reason));

    this.handshaking = true;
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (message: string) => {
          clearTimeout(timer);
          reject(new Error(message));
        };
        const timer = setTimeout(
          () => fail(`timed out connecting to ${this.url}`),
          this.connectTimeoutMs,
        );
        ws.addEventListener(
          "open",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
        ws.addEventListener(
          "error",
          () => fail(`could not connect to ${this.url}`),
          {
            once: true,
          },
        );
        ws.addEventListener("close", () => fail("closed before it opened"), {
          once: true,
        });
      });

      const hello = await this.request("node.hello", {
        protocolVersion: this.protocolVersion,
        device: this.device,
        tools: this.tools as string[],
        ...(this.maxSandboxMode === undefined
          ? {}
          : { maxSandboxMode: this.maxSandboxMode }),
        ...(this.features === undefined ? {} : { features: this.features }),
      });
      if (hello.protocolVersion !== PROTOCOL_VERSION) {
        throw new RpcError(
          ErrorCode.UnsupportedVersion,
          `hub speaks protocol ${hello.protocolVersion}`,
        );
      }
      const id = await this.request("node.auth", {
        method: "token",
        token: this.token,
      });
      this.helloResult = hello;
      this.id = id;
      this.authed = true;
      this.connectionCount++;
      this.startHeartbeat(hello.heartbeatMs);
      this.handshaking = false;
      this.setState("connected");
      // Whatever the hub sent right behind the auth reply, in order.
      for (const frame of this.deferred.splice(0)) this.onInbound(frame);
      this.flushOutbox();
    } catch (e) {
      this.discard(ws);
      throw e;
    }
  }

  /** Throws away a socket that failed to come up. */
  private discard(ws: WebSocket): void {
    if (this.socket === ws) this.socket = undefined;
    this.authed = false;
    this.handshaking = false;
    this.deferred.length = 0;
    this.failPending(new ConnectionClosed());
    if (ws.readyState !== WS_CLOSED) {
      try {
        ws.close();
      } catch {
        // already gone
      }
    }
  }

  private onClose(ws: WebSocket, code: number, reason: string): void {
    if (ws !== this.socket) return;
    const wasUp = this.authed;
    this.socket = undefined;
    this.authed = false;
    this.stopHeartbeat();
    this.failPending(new ConnectionClosed());
    for (const r of this.results) r.inflight = false;
    this.lastClose = { code, reason };
    if (this.closing) return;
    // A close during the handshake is reported by `open()` (or the reconnect loop).
    if (!wasUp) return;
    if (this.reconnectOptions && code !== CLOSE_POLICY) this.startReconnect();
    else this.setState("closed");
  }

  private startReconnect(): void {
    this.reconnecting ??= this.reconnectLoop().finally(() => {
      this.reconnecting = undefined;
    });
  }

  private async reconnectLoop(): Promise<void> {
    const options = this.reconnectOptions;
    if (!options) return;
    let delay = options.initialMs;
    for (let attempt = 1; !this.closing; attempt++) {
      this.setState("reconnecting");
      try {
        await sleep(delay, this.lifecycle.signal);
      } catch {
        return;
      }
      try {
        await this.open();
        return;
      } catch (e) {
        this.lastError = e;
        const fatal =
          e instanceof RpcError &&
          (e.code === ErrorCode.Unauthenticated ||
            e.code === ErrorCode.UnsupportedVersion);
        if (this.closing) return;
        if (fatal || attempt >= options.maxAttempts) {
          this.setState("closed");
          return;
        }
        delay = Math.min(options.maxMs, Math.round(delay * options.factor));
      }
    }
  }

  private startHeartbeat(heartbeatMs: number): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(
      () => {
        if (!this.connected || Date.now() - this.lastSentAt < heartbeatMs)
          return;
        this.request("ping", { t: Date.now() }).catch(() => {});
      },
      Math.max(5, Math.floor(heartbeatMs / 2)),
    );
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  // ── Wire ──────────────────────────────────────────────────────────────────────

  private send(text: string): boolean {
    const ws = this.socket;
    if (!ws || ws.readyState !== WS_OPEN) return false;
    this.lastSentAt = Date.now();
    ws.send(text);
    return true;
  }

  /** A request to the hub. Resolves with the validated result. */
  private request<M extends RequestMethods<typeof NodeToHub>>(
    method: M,
    params: ParamsIn<typeof NodeToHub, M>,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<ResultOf<typeof NodeToHub, M>> {
    return new Promise((resolve, reject) => {
      const id = this.nextRequestId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RequestTimeout(method));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        timer,
        resolve: (result) => resolve(result as ResultOf<typeof NodeToHub, M>),
        reject,
      });
      try {
        if (!this.send(encodeRequest(NodeToHub, method, id, params))) {
          throw new ConnectionClosed();
        }
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  private failPending(error: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }

  private onMessage(data: string | ArrayBuffer): void {
    const frame = decodeFrame(
      data,
      this.authed ? LIMITS.frameBytes : LIMITS.preAuthFrameBytes,
    );
    switch (frame.kind) {
      case "invalid":
        this.protocolErrors.push(frame.error);
        // Never answer a notification; a null id is all we know about one.
        if (frame.id !== null) this.send(encodeError(frame.id, frame.error));
        return;
      case "result":
      case "error":
        this.onResponse(frame);
        return;
      default:
        if (this.handshaking) this.deferred.push(frame);
        else this.onInbound(frame);
    }
  }

  private onResponse(
    frame: Extract<DecodedFrame, { kind: "result" | "error" }>,
  ): void {
    if (frame.id === null) return;
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.kind === "error") {
      pending.reject(
        new RpcError(frame.error.code, frame.error.message, frame.error.data),
      );
      return;
    }
    const result = parseResult(NodeToHub, pending.method, frame.result);
    if (result.ok) pending.resolve(result.result);
    else pending.reject(result.error);
  }

  private onInbound(frame: InboundFrame): void {
    const parsed = parseInbound(HubToNode, frame);
    if (!parsed.ok) {
      this.protocolErrors.push(parsed.error);
      // Never reply to a notification, not even with an error.
      if (frame.kind === "request")
        this.send(encodeError(parsed.id, parsed.error));
      return;
    }
    const msg = parsed.msg;
    if (msg.kind !== "request") return;
    switch (msg.method) {
      case "ping":
        this.send(
          encodeResult(HubToNode, "ping", msg.id, {
            t: msg.params.t ?? Date.now(),
          }),
        );
        return;
      case "tool.call":
        this.onToolCall(msg.id, msg.params);
        return;
      case "tool.cancel":
        this.onToolCancel(msg.id, msg.params);
        return;
      // RD-02: the desktop box a real node would run. The fake keeps its boxes in memory
      // and answers the tunnel itself, so Hub tests never need podman.
      case "desktop.list":
        this.send(
          encodeResult(HubToNode, "desktop.list", msg.id, {
            runtime: this.desktopRuntime,
            boxes: this.desktopBoxes,
          }),
        );
        return;
      case "desktop.start": {
        const existing =
          msg.params.boxId === undefined
            ? undefined
            : this.desktopBoxes.find((b) => b.id === msg.params.boxId);
        const box: DesktopBoxView =
          existing === undefined
            ? {
                id: `dsb_fakebox${String(this.desktopBoxes.length + 1).padStart(4, "0")}` as DesktopBoxView["id"],
                deviceId: this.deviceId,
                name: "Desktop",
                state: "running",
                createdAt: this.clock(),
              }
            : { ...existing, state: "running" };
        this.desktopBoxes = existing
          ? this.desktopBoxes.map((b) => (b.id === box.id ? box : b))
          : [...this.desktopBoxes, box];
        this.send(encodeResult(HubToNode, "desktop.start", msg.id, { box }));
        return;
      }
      case "desktop.stop": {
        const box = this.desktopBoxes.find((b) => b.id === msg.params.boxId);
        const stopped: DesktopBoxView = box
          ? { ...box, state: "stopped" }
          : {
              id: msg.params.boxId,
              deviceId: this.deviceId,
              name: "Desktop",
              state: "stopped",
              createdAt: this.clock(),
            };
        this.desktopBoxes = this.desktopBoxes.map((b) =>
          b.id === stopped.id ? stopped : b,
        );
        this.send(
          encodeResult(HubToNode, "desktop.stop", msg.id, { box: stopped }),
        );
        return;
      }
      case "desktop.delete": {
        const existed = this.desktopBoxes.some(
          (b) => b.id === msg.params.boxId,
        );
        this.desktopBoxes = this.desktopBoxes.filter(
          (b) => b.id !== msg.params.boxId,
        );
        this.send(
          encodeResult(HubToNode, "desktop.delete", msg.id, {
            deleted: existed,
          }),
        );
        return;
      }
      case "desktop.tunnel.open": {
        this.desktopTunnelOpens.push({
          tunnelId: msg.params.tunnelId,
          boxId: msg.params.boxId,
          kind: msg.params.kind,
          path: msg.params.path,
        });
        if (msg.params.kind === "ws") {
          this.send(
            encodeResult(HubToNode, "desktop.tunnel.open", msg.id, {
              kind: "ws",
            }),
          );
          return;
        }
        const answer = this.desktopHttp?.({
          method: msg.params.method ?? "GET",
          path: msg.params.path,
          headers: msg.params.headers ?? [],
        }) ?? {
          status: 200,
          headers: [["content-type", "text/html"]],
          bodyBase64: Buffer.from(
            "<!doctype html><title>desktop</title>",
            "utf8",
          ).toString("base64"),
        };
        this.send(
          encodeResult(HubToNode, "desktop.tunnel.open", msg.id, {
            kind: "http",
            status: answer.status,
            headers: answer.headers,
            data: answer.bodyBase64,
            last: true,
          }),
        );
        return;
      }
      case "desktop.tunnel.send":
        this.desktopTunnelFrames.push({
          tunnelId: msg.params.tunnelId,
          data: msg.params.data,
          binary: msg.params.binary === true,
        });
        this.send(
          encodeResult(HubToNode, "desktop.tunnel.send", msg.id, { ok: true }),
        );
        return;
      case "desktop.tunnel.end":
        this.desktopTunnelEnds.push({
          tunnelId: msg.params.tunnelId,
          reason: msg.params.reason,
        });
        this.send(
          encodeResult(HubToNode, "desktop.tunnel.end", msg.id, { ok: true }),
        );
        return;
      // RD-01: the Hub's side of a handover. Recorded for the test, and acked like a node
      // that is showing (or no longer showing) the page.
      case "takeover.watch":
        this.recordTakeover(msg.params.callId, {
          kind: "watch",
          viewport: msg.params.viewport,
        });
        this.send(
          encodeResult(HubToNode, "takeover.watch", msg.id, { ok: true }),
        );
        return;
      case "takeover.unwatch":
        this.recordTakeover(msg.params.callId, { kind: "unwatch" });
        this.send(
          encodeResult(HubToNode, "takeover.unwatch", msg.id, { ok: true }),
        );
        return;
      case "screen.preview.start":
        this.screenPreviewStarts.push(msg.params);
        this.send(
          encodeResult(HubToNode, "screen.preview.start", msg.id, {
            ok: this.screenPreviewStartOk,
          }),
        );
        return;
      case "screen.preview.stop":
        this.screenPreviewStops.push(msg.params);
        this.send(
          encodeResult(HubToNode, "screen.preview.stop", msg.id, { ok: true }),
        );
        return;
      case "takeover.input":
        this.recordTakeover(msg.params.callId, {
          kind: "input",
          event: msg.params.event,
        });
        this.send(
          encodeResult(HubToNode, "takeover.input", msg.id, { ok: true }),
        );
        return;
      case "takeover.finish":
        this.recordTakeover(msg.params.callId, {
          kind: "finish",
          outcome: msg.params.outcome,
        });
        this.send(
          encodeResult(HubToNode, "takeover.finish", msg.id, { ok: true }),
        );
        return;
      // RD-05: the Hub's answer for a desktop hand-off. Recorded like the browser's, so
      // a test drives a fake `desktop` `ask_person` by watching this map.
      case "desktophelp.finish":
        this.recordDesktopHelp(msg.params.callId, {
          kind: "finish",
          outcome: msg.params.outcome,
        });
        this.send(
          encodeResult(HubToNode, "desktophelp.finish", msg.id, { ok: true }),
        );
        return;
    }
  }

  /**
   * RD-02: pushes one downstream frame for a tunnel, as a box's WebSocket would. The Hub
   * only accepts a tunnel it opened, so this waits for that open.
   */
  async pushDesktopFrame(
    tunnelId: string,
    data: string,
    binary = false,
    last = false,
  ): Promise<void> {
    const seq = this.desktopDownSeq.get(tunnelId) ?? 0;
    this.desktopDownSeq.set(tunnelId, seq + 1);
    await this.request("desktop.tunnel.data", {
      tunnelId: tunnelId as never,
      seq,
      data,
      binary,
      last,
    });
  }

  /** RD-02: closes a tunnel from the box's side. */
  async endDesktopTunnel(
    tunnelId: string,
    reason: "done" | "box_closed" | "error" = "done",
  ): Promise<void> {
    await this.request("desktop.tunnel.end", {
      tunnelId: tunnelId as never,
      reason,
    });
  }

  private readonly desktopDownSeq = new Map<string, number>();

  private recordTakeover(callId: ToolCallId, event: TakeoverInbound): void {
    const list = this.takeovers.get(callId);
    if (list) list.push(event);
    else this.takeovers.set(callId, [event]);
    this.notify();
  }

  private recordDesktopHelp(
    callId: ToolCallId,
    event: DesktopHandoffInbound,
  ): void {
    const list = this.desktopHelps.get(callId);
    if (list) list.push(event);
    else this.desktopHelps.set(callId, [event]);
    this.notify();
  }

  // ── tool.call ─────────────────────────────────────────────────────────────────

  /** The node-side rules for a call, in order (see the file header). */
  private screen(
    params: ToolCallParams,
  ):
    | { ok: true; args: Record<string, unknown> }
    | { ok: false; refusal: Refusal } {
    const no = (
      code: number,
      reason: string,
      message: string,
      data?: Record<string, unknown>,
    ) => ({
      ok: false as const,
      refusal: { code, reason, message, ...(data ? { data } : {}) },
    });
    if (!this.id) {
      return no(
        ErrorCode.Unauthenticated,
        "unauthenticated",
        "not authenticated",
      );
    }
    if (params.deviceId !== this.id.deviceId) {
      return no(
        ErrorCode.WrongDevice,
        "wrong_device",
        "call is addressed to another device",
      );
    }
    if (this.clock() > params.expiresAt + this.skewMs) {
      return no(
        ErrorCode.Forbidden,
        "expired",
        "call expired before it started",
      );
    }
    if (this.seen.has(params.callId)) {
      return no(ErrorCode.Conflict, "replayed", "callId was already used");
    }
    if (!this.advertised.has(params.tool)) {
      return no(ErrorCode.UnknownTool, "unknown_tool", "unknown tool");
    }
    const def = this.defs.get(params.tool);
    if (!def) return { ok: true, args: params.args };
    const checked = validateArgs(def.spec, params.args);
    if (!checked.ok) {
      return no(ErrorCode.InvalidParams, "invalid_args", "invalid arguments", {
        issues: checked.issues,
      });
    }
    return { ok: true, args: checked.args };
  }

  private refuse(id: RpcId, record: CallRecord, refusal: Refusal): void {
    const { code, reason, message, data } = refusal;
    record.refusal = { code, reason, message };
    this.send(
      encodeError(id, new RpcError(code, message, { reason, ...data })),
    );
    this.notify();
  }

  private onToolCall(id: RpcId, params: ToolCallParams): void {
    const record: CallRecord = {
      n: ++this.callCount,
      at: Date.now(),
      connection: this.connectionCount,
      params,
      accepted: false,
    };
    this.calls.push(record);
    this.notify();

    const screened = this.screen(params);
    if (!screened.ok) {
      this.refuse(id, record, screened.refusal);
      return;
    }
    const { args } = screened;
    const inject = this.takeInjected(params);
    if (inject?.kind === "rpc_error") {
      this.refuse(id, record, {
        code: inject.code ?? ErrorCode.Internal,
        reason: "injected",
        message: (inject.message ?? "injected error").slice(0, 1000),
      });
      return;
    }
    if (inject?.kind === "never_answer" && inject.at === "accept") return;
    if (!this.id) return;

    this.seen.add(params.callId);
    record.accepted = true;
    const controller = new AbortController();
    const call: ActiveCall = {
      params,
      record,
      controller,
      inject,
      startedAt: Date.now(),
      timer: undefined,
      nextChunk: 0,
      progressBytes: 0,
      progressCapped: false,
      wedged: inject?.kind === "never_answer",
      done: false,
      stop: undefined,
      ctx: {
        call: params,
        node: this,
        deviceId: this.id.deviceId,
        device: this.device,
        signal: controller.signal,
        progress: (stream, data) => this.progress(call, stream, data),
        sleep: (ms) => sleep(ms, controller.signal),
      },
    };
    this.active.set(params.callId, call);
    this.send(encodeResult(HubToNode, "tool.call", id, { accepted: true }));
    if (
      inject?.kind === "drop_connection" &&
      (inject.at ?? "accepted") === "accepted"
    ) {
      this.dropConnection();
    }
    this.notify();
    void this.execute(call, args);
  }

  private takeInjected(params: ToolCallParams): InjectedError | undefined {
    for (const key of [params.tool, "*"]) {
      if (!Object.hasOwn(this.errors, key)) continue;
      const spec = this.errors[key];
      if (!spec || (spec.when && !spec.when(params))) continue;
      const used = this.injectedUses.get(spec) ?? 0;
      if (spec.times !== undefined && used >= spec.times) continue;
      this.injectedUses.set(spec, used + 1);
      return spec;
    }
    return undefined;
  }

  private latencyFor(tool: string): number {
    const l = this.latencyMs;
    if (typeof l === "number") return l;
    if (Object.hasOwn(l, tool)) return l[tool] ?? 0;
    return Object.hasOwn(l, "*") ? (l["*"] ?? 0) : 0;
  }

  private stop(call: ActiveCall, reason: StopReason): void {
    if (call.done || call.stop) return;
    call.stop = reason;
    clearTimeout(call.timer);
    call.controller.abort();
  }

  /** Runs the call and sends its result, whatever happens. */
  private async execute(
    call: ActiveCall,
    args: Record<string, unknown>,
  ): Promise<void> {
    if (call.wedged) return; // never answers: no timeout, no result, cancel is a no-op
    call.timer = setTimeout(
      () => this.stop(call, "timeout"),
      call.params.timeoutMs,
    );
    const aborted = new Promise<typeof ABORTED>((resolve) => {
      call.controller.signal.addEventListener("abort", () => resolve(ABORTED), {
        once: true,
      });
    });
    const work = this.work(call, args);
    work.catch(() => {}); // a failure after a cancel or timeout has nobody to tell

    let reply: ToolReply | undefined;
    let failure: unknown;
    try {
      const first = await Promise.race([work, aborted]);
      if (first !== ABORTED) reply = first;
    } catch (e) {
      failure = e;
    }
    if (call.done || call.stop === "shutdown") return;
    if (call.stop === "cancelled") {
      return this.finish(call, { status: "cancelled", output: "" });
    }
    if (call.stop === "timeout") {
      return this.finish(call, {
        status: "timeout",
        output: "",
        error: {
          code: "timeout",
          message: `call exceeded ${call.params.timeoutMs}ms`,
        },
      });
    }
    if (reply) return this.finish(call, reply);
    this.finish(call, {
      status: "error",
      output: "",
      error: { code: "internal", message: messageOf(failure) },
    });
  }

  /** The tool itself: injected failure or responder, then streaming, then the latency. */
  private async work(
    call: ActiveCall,
    args: Record<string, unknown>,
  ): Promise<ToolReply> {
    const { params, ctx, inject } = call;
    const started = Date.now();
    let reply: ToolReply;
    if (inject?.kind === "throw") {
      throw new Error(inject.message ?? "injected exception");
    }
    if (inject?.kind === "error_result") {
      reply = {
        status: "error",
        output: inject.output ?? "",
        error: {
          code: inject.code ?? "injected_error",
          message: inject.message ?? "injected error",
        },
        ...(inject.exitCode !== undefined ? { exitCode: inject.exitCode } : {}),
      };
    } else {
      const responder = Object.hasOwn(this.fixtures, params.tool)
        ? this.fixtures[params.tool]
        : Object.hasOwn(DEFAULT_FIXTURES, params.tool)
          ? DEFAULT_FIXTURES[params.tool]
          : GENERIC_FIXTURE;
      const out =
        typeof responder === "function"
          ? await responder(args, ctx)
          : (responder ?? GENERIC_FIXTURE);
      reply = typeof out === "string" ? { output: out } : (out ?? {});
    }
    for (const item of reply.progress ?? []) {
      if (item.delayMs) await ctx.sleep(item.delayMs);
      ctx.progress(item.stream ?? "stdout", item.data);
    }
    const latency = reply.latencyMs ?? this.latencyFor(params.tool);
    await ctx.sleep(latency - (Date.now() - started));
    return reply;
  }

  private progress(
    call: ActiveCall,
    stream: ProgressStream,
    data: string,
  ): void {
    if (call.done || call.stop) return;
    for (const piece of pieces(data, LIMITS.progressChunk)) {
      if (call.progressCapped) return;
      const bytes = Buffer.byteLength(piece);
      if (call.progressBytes + bytes > LIMITS.progressBytesPerCall) {
        call.progressCapped = true;
        return;
      }
      call.progressBytes += bytes;
      // Best effort: a chunk produced while offline is lost, and the counter keeps going.
      this.send(
        encodeNotification(NodeToHub, "tool.progress", {
          callId: call.params.callId,
          chunk: call.nextChunk++,
          stream,
          data: piece,
        }),
      );
    }
  }

  // ── Results ───────────────────────────────────────────────────────────────────

  /** Builds the result, puts it in the outbox and sends it if we're connected. */
  private finish(call: ActiveCall, reply: ToolReply): void {
    if (call.done) return;
    call.done = true;
    clearTimeout(call.timer);
    this.active.delete(call.params.callId);

    const output = cut(reply.output ?? "", LIMITS.toolOutput);
    const result: ToolResultParams = {
      callId: call.params.callId,
      status: reply.status ?? "ok",
      output,
      truncated:
        reply.truncated === true ||
        call.progressCapped ||
        output.length < (reply.output ?? "").length,
      ...(reply.exitCode !== undefined ? { exitCode: reply.exitCode } : {}),
      ...(reply.error ? { error: fitError(reply.error) } : {}),
      ...(reply.attachments && reply.attachments.length > 0
        ? { attachments: [...reply.attachments] }
        : {}),
      durationMs: Math.max(0, Math.round(Date.now() - call.startedAt)),
    };
    const entry: ResultRecord = {
      result,
      sends: 0,
      acked: false,
      inflight: false,
    };
    this.results.push(entry);
    call.record.result = result;

    const drop =
      call.inject?.kind === "drop_connection" ? call.inject.at : undefined;
    if (drop === "before_result") this.dropConnection();
    this.flushOutbox();
    if (drop === "after_result") this.dropConnection();
    this.notify();
  }

  /** Sends every result the hub hasn't acked and that isn't already on the wire. */
  private flushOutbox(): void {
    if (!this.connected) return;
    for (const entry of this.results) {
      if (entry.acked || entry.rejected || entry.inflight) continue;
      entry.inflight = true;
      entry.sends++;
      this.request("tool.result", entry.result).then(
        () => {
          entry.inflight = false;
          entry.acked = true;
          this.notify();
        },
        (e: unknown) => {
          entry.inflight = false;
          // Lost the connection or got no answer: it stays for the next connection. Anything
          // else (the hub answered with an error, or the result can't be encoded at all) means
          // sending the same result again won't change a thing.
          if (!(e instanceof ConnectionClosed || e instanceof RequestTimeout)) {
            entry.rejected = {
              code: e instanceof RpcError ? e.code : ErrorCode.InvalidParams,
              message: messageOf(e),
            };
          }
          this.notify();
        },
      );
    }
  }

  // ── tool.cancel ───────────────────────────────────────────────────────────────

  private onToolCancel(
    id: RpcId,
    params: { callId: ToolCallId; reason?: string | undefined },
  ): void {
    const call = this.active.get(params.callId);
    const running = call !== undefined && !call.done;
    if (call && running && !call.wedged) this.stop(call, "cancelled");
    this.cancels.push({
      callId: params.callId,
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
      running,
    });
    this.send(encodeResult(HubToNode, "tool.cancel", id, { running }));
    this.notify();
  }

  // ── Waiting ───────────────────────────────────────────────────────────────────

  private notify(): void {
    for (const attempt of [...this.waiters]) attempt();
  }

  private until<T>(
    what: string,
    check: () => T | undefined,
    timeoutMs: number,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const attempt = (): boolean => {
        const value = check();
        if (value === undefined) return false;
        clearTimeout(timer);
        this.waiters.delete(attempt);
        resolve(value);
        return true;
      };
      const timer = setTimeout(() => {
        this.waiters.delete(attempt);
        reject(
          new Error(
            `FakeNode: timed out after ${timeoutMs}ms waiting for ${what}`,
          ),
        );
      }, timeoutMs);
      if (!attempt()) this.waiters.add(attempt);
    });
  }
}
