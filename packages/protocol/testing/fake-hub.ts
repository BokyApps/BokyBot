/**
 * Fake hub (P-04): a real WebSocket server that speaks the real protocol, with a scripted
 * "brain". UI work (U-*) and node work (N-*) code against it instead of waiting for the Hub.
 *
 *   const hub = await FakeHub.start();            // 127.0.0.1, random port
 *   hub.clientUrl                                 // ws://127.0.0.1:PORT/ws/client
 *   hub.nodeUrl                                   // ws://127.0.0.1:PORT/ws/node
 *   hub.clientToken / hub.nodeToken               // the fixed bootstrap tokens
 *   await hub.stop();                             // or: await using hub = await FakeHub.start();
 *
 * It uses ONLY the codec and method tables from the protocol package (`decodeFrame`,
 * `parseInbound`, `encode*`, `ClientToHub`, `NodeToHub`, ...), so a fake peer that works
 * here speaks the real wire format.
 *
 * ## What it implements
 *
 * - **Lifecycle** (docs/protocol.md): `*.hello` first, then `*.auth` with the role's bootstrap token
 *   (a single fixed token per role; real auth lands with H-12). Before auth only
 *   `PRE_AUTH_METHODS` are accepted, frames are capped at `LIMITS.preAuthFrameBytes`, and
 *   anything else gets `Unauthenticated` plus a close. A failed auth, a version mismatch and
 *   an auth timeout also close. Invalid frames get an error reply (never for notifications);
 *   after `maxInvalidFrames` of them on one connection it is closed. Protocol closes are 1008;
 *   `disconnectClients()` / `disconnectNodes()` close with 1001 (or drop the socket, 1006).
 * - **Clients** (`/ws/client`): `client.subscribe(cursor)` replays the in-memory event log
 *   (`seq > cursor`, in order), answering `{ headSeq }` first, then pushes live events.
 *   `CursorExpired` if the cursor is older than the retained log, and also if it is *ahead*
 *   of `headSeq` (the hub lost its log, so the client must restart from 0). `chat.send`
 *   (idempotent by `clientMessageId`), `run.cancel`, `approval.respond`, `secret.submit` and
 *   `secret.cancel` (P-08: for a request a script emitted; the value lands in
 *   `secretValues`, redacted from `received`) and `ping`.
 * - **Routines** (P-10, H-30): `routine.list` (soonest next run first, paused last),
 *   `routine.runs` (that routine's latest runs, newest first, capped by `limit`) and
 *   `routine.update` (edit, pause or resume) answer from the `routines` / `routineRuns`
 *   fixtures — copied at start, so an update is visible to the next list. `routine.runs`
 *   and `routine.update` return `NotFound` for an id that is not one of them, as the Hub
 *   does for another user's (INV-04).
 * - **Tasks**: `task.*` mutate in-memory copies of the `tasks` fixture and emit the
 *   corresponding events (`task.updated`, `task.deleted`).
 * - **Nodes** (`/ws/node`): `node.hello` -> `node.auth` binds the connection to a device from
 *   `devices` (default: the fixtures' vm, pc and phone): the one whose `info.hostname` matches
 *   the hello, else the first device with no node connected.
 * - **Joining by sign-in** (P-07, H-12's flow): the hub has its own Ed25519 key (`hubKeyId`).
 *   `device.register` checks the node's proof of key possession and answers with a user code;
 *   a signed-in client approves it with `device.lookup` / `device.approve` (which must name
 *   the key's fingerprint) or `device.deny`, or a test does with `approveDevice(code)`.
 *   `device.poll` then returns the signed certificate. `node.auth { method: "device-sig" }`
 *   authenticates the device, and every `tool.call` to that connection carries the hub's `sig`
 *   over the session.
 *   `revokeDevice(id)` drops the device's connection and refuses it from then on. A newer connection for the
 *   same device replaces the older one. The hub emits `device.status` online/offline as nodes
 *   come and go. `tool.progress` is recorded, `tool.result` is acked, `ping` answered.
 *
 * ## Scripted runs
 *
 * `chat.send` creates the conversation (if new) and the user message, answers
 * `{ conversationId, messageId, runId }`, appends `conversation.created` and `message.created`,
 * and then plays a **script** for the run. The script owns every other event, including
 * `run.started` and `run.finished`. A script is an array of items, or a function of the
 * `RunContext` returning an iterable or async iterable (an `async function*`) of items. An item
 * is an event without `seq` (the hub assigns `seq` and `ts`) or `{ delayMs }`.
 *
 * The default script (`defaultRunScript`) emits: `run.started`, a reasoning step, then 3 tool
 * calls across 2 devices (files_list on the VM, files_write on the PC, files_list on the PC; all
 * from the fixtures), then the final answer, then `run.finished`. Trace conventions:
 *
 * - `reasoning` and `tool_call` steps are sent twice (open, then again with `endedAt`);
 * - each `tool_call` is followed by its `tool_result` step, sent once, already ended;
 * - only the final answer is a `message`: `message.created(final: false)`, then
 *   `message.updated(final: true)`. Reasoning, tool calls and results are trace steps.
 * - U-23: a node's `tool.result` may carry `attachments` (typed references, never bytes in
 *   the text). The fake keeps them: the `tool_result` step carries them and the answer
 *   carries the run's newest images, as the real Hub does.
 *
 * ## Routing tool calls (`ctx.callTool`)
 *
 * One rule: **if a node is connected as the call's `deviceId` (and `routeToNodes` isn't
 * `false`), the call is sent to it as `tool.call` and the run waits for its `tool.result`;
 * otherwise the call is simulated** with canned output from the fixtures. The decision is
 * made per call, so a test can connect a node for the VM only: the VM calls go over the wire
 * and the PC calls are simulated. A `run.cancel` sends `tool.cancel` to a node mid-call.
 *
 * ## Inspecting and driving it from a test
 *
 * `hub.emit(event)`, `hub.play(script)`, `hub.received` (every valid call a peer sent, tokens
 * redacted), `hub.waitForCall(...)`, `hub.waitForNode(...)`, `hub.whenIdle()`,
 * `hub.disconnectClients()` / `hub.disconnectNodes()`, `hub.truncateLog(n)`, `hub.log`, `hub.headSeq`.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import type {
  Approval,
  ApprovalId,
  ApprovalMode,
  Attachment,
  Bot,
  BotId,
  BrowserHelpId,
  Conversation,
  ConversationId,
  DesktopHelpId,
  Device,
  DeviceCertificate,
  DeviceId,
  DeviceInfo,
  Ed25519PublicKey,
  ErrorInfo,
  GitAccountId,
  GitAccountView,
  GitRepoSummary,
  HubSettings,
  HubUpdateStatus,
  Inbound,
  KeyFingerprint,
  Message,
  MethodTable,
  NotificationPreferences,
  ParamsIn,
  ParamsOf,
  RegistryEntryView,
  RequestMethods,
  ResultIn,
  ResultOf,
  Risk,
  Routine,
  RoutineId,
  RpcId,
  Run,
  RunId,
  SecretRequest,
  SecretRequestId,
  SessionId,
  TakeoverInput,
  TakeoverViewport,
  Task,
  TaskId,
  ToolCallId,
  ToolCallParams,
  ToolCallSandbox,
  ToolResultStatus,
  TraceStep,
  UiPreferences,
  User,
  UserId,
} from "../src/index.ts";
import {
  brainId,
  ClientToHub,
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_TOPIC_EXPIRY_DAYS,
  DEFAULT_UI_PREFERENCES,
  decodeFrame,
  defaultDevicePolicy,
  deriveSessionId,
  deviceCertificateSigningInput,
  deviceCheckCode,
  devicePollSigningInput,
  deviceRegisterSigningInput,
  ErrorCode,
  Event,
  encodeError,
  encodeNotification,
  encodeRequest,
  encodeResult,
  exportPublicKey,
  generateSigningKeyPair,
  HubToClient,
  HubToNode,
  keyFingerprint,
  LIMITS,
  MAX_ATTACHMENTS,
  mergeUiPreferences,
  NodeToHub,
  newId,
  nodeAuthSigningInput,
  PRE_AUTH_METHODS,
  PROTOCOL_VERSION,
  parseApiKeyHost,
  parseInbound,
  parseResult,
  publicKeyBytes,
  RpcError,
  SecretHandle,
  sameUiPreferences,
  sign,
  toolCallSigningInput,
  USER_CODE_ALPHABET,
  type UserCode,
  VaultItem,
  VaultItemFields,
  type VaultRequestForm,
  VaultValues,
  vaultService,
  verify,
} from "../src/index.ts";
import * as fixtures from "./fixtures.ts";

export const DEFAULT_CLIENT_TOKEN = "fake-client-token";
export const DEFAULT_NODE_TOKEN = "fake-node-token";
interface JoinRequest {
  userCode: UserCode;
  publicKey: string;
  fingerprint: string;
  /** What the device shows and the approving user must type (P-07 review M3). */
  checkCode: string;
  /** When it was last polled, from any connection, for the poll interval. */
  lastPollAt: number | undefined;
  name: string;
  deviceInfo: DeviceInfo | undefined;
  requestedAt: number;
  expiresAt: number;
  status: "pending" | "approved" | "denied";
  approved:
    | {
        deviceId: DeviceId;
        userId: UserId;
        deviceName: string;
        certificate: DeviceCertificate;
      }
    | undefined;
}

/** How long a joining device's user code stays valid (RFC 8628 suggests minutes). */
const JOIN_TTL_MS = 10 * 60_000;
/** A routine the fake resumes gets this as its next run; the fake never reads cron (H-30). */
const ROUTINE_NEXT_RUN_MS = 86_400_000;
/** Unauthenticated join requests held at once; past it, `device.register` is RateLimited. */
const DEFAULT_MAX_PENDING_JOINS = 1000;
const HUB_VERSION = "fake-hub/0.0.0";
const CLOSE_POLICY = 1008;

// ── Public types ────────────────────────────────────────────────────────────────

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/**
 * An event as a test or script writes it. The hub assigns `seq` (the next one) and `ts`
 * (now). Pass `seq` explicitly to create a gap (it must be greater than `headSeq`).
 */
export type NewEvent = DistributiveOmit<Event, "seq" | "ts"> & {
  seq?: number;
  ts?: number;
};

export type PeerRole = "client" | "node";

/** One step of a script: an event to emit, or a pause. */
export type ScriptItem = NewEvent | { delayMs: number };

export type ScriptSpec<C extends ScriptContext = RunContext> =
  | readonly ScriptItem[]
  | ((ctx: C) => Iterable<ScriptItem> | AsyncIterable<ScriptItem>);

/** A script for a chat run. */
export type RunScriptSpec = ScriptSpec<RunContext>;

/** What a scripted tool call asks for. `callId` defaults to a fresh id. */
export interface ScriptedToolCall {
  tool: string;
  args: Record<string, unknown>;
  deviceId: DeviceId;
  risk: Risk;
  callId?: ToolCallId;
  /** Defaults to the hub's `toolTimeoutMs`. */
  timeoutMs?: number;
  /** A confined call's confinement (SB-03). */
  sandbox?: ToolCallSandbox;
  /** The bot the call belongs to (N-10): a node binds its per-bot state to it. */
  bot?: BotId;
}

export interface ToolOutcome {
  callId: ToolCallId;
  status: ToolResultStatus;
  output: string;
  truncated: boolean;
  exitCode?: number;
  error?: ErrorInfo;
  durationMs: number;
  /** `node` if it went over the wire to a connected node, `simulated` otherwise. */
  via: "node" | "simulated";
  /**
   * U-23: the images the tool produced, as typed references. The node's `tool.result`
   * carries them and the fake keeps them, so a client sees the same shape the real Hub
   * sends: an id, never bytes in the text.
   */
  attachments?: readonly Attachment[];
}

export interface ScriptContext {
  hub: FakeHub;
  /** Aborted by `run.cancel` and by `hub.stop()`. */
  signal: AbortSignal;
  now(): number;
  /** Rejects with an AbortError when `signal` aborts. */
  sleep(ms: number): Promise<void>;
  /** Routes to a connected node for `deviceId`, else simulates. See the file header. */
  callTool(call: ScriptedToolCall): Promise<ToolOutcome>;
}

/** What a chat run's script gets: the entities `chat.send` created. */
export interface RunContext extends ScriptContext {
  text: string;
  user: User;
  bot: Bot;
  conversation: Conversation;
  userMessage: Message;
  /** The run as created: status `running`. Build `run.started` and `run.finished` from it. */
  run: Run;
}

export interface ScriptRule {
  /** A substring of the sent text, or a RegExp tested against it. */
  match: string | RegExp;
  script: RunScriptSpec;
}

export interface ScriptsConfig {
  /** Used when no rule matches. Defaults to `defaultRunScript()`. */
  default?: RunScriptSpec;
  /** The first matching rule wins. */
  rules?: ScriptRule[];
}

export interface FakeHubOptions {
  /** DF-65: defaults match a fresh Hub; feature suites opt in explicitly. */
  hubSettings?: HubSettings;
  /** Initial per-user notification preferences for the fake Hub's user. */
  notificationPreferences?: Partial<NotificationPreferences>;
  /** Initial per-user UI preferences for the fake Hub's user. */
  uiPreferences?: Partial<UiPreferences>;
  /** Optional initial update status for Hub software update tests. */
  hubUpdate?: HubUpdateStatus;
  /** 0 (the default) picks a random free port. Always binds 127.0.0.1. */
  port?: number;
  clientToken?: string;
  nodeToken?: string;
  scripts?: ScriptsConfig;
  /** The user every client authenticates as. Default: the fixtures' owner. */
  user?: User;
  /** Bots `chat.send` may start a conversation with. Default: the fixtures' Boss. */
  bots?: Bot[];
  /** Devices a node can authenticate as. Default: the fixtures' vm, pc and phone. */
  devices?: Device[];
  /** Override the authoritative `deviceIds` returned by `client.subscribe`. */
  subscribeDeviceIds?: readonly DeviceId[];
  /** Seeded GitHub/Forgejo accounts for `git.*` methods. */
  gitAccounts?: GitAccountView[];
  /** Seeded Git repositories for `git.repos`. */
  gitRepos?: GitRepoSummary[];
  /** Events appended to the log at start (their `seq`, if any, must be increasing). */
  initialEvents?: NewEvent[];
  /** Send scripted tool calls to a connected node (default true). False simulates them all. */
  routeToNodes?: boolean;
  /** Pause between the default script's steps, in ms (default 0). */
  stepDelayMs?: number;
  /** Default timeout of a routed tool call, in ms (default 10 000). */
  toolTimeoutMs?: number;
  /** Advertised in `*.hello`; the hub pings a connection idle this long (default 30 000). */
  heartbeatMs?: number;
  /** Close a connection that hasn't authenticated after this long (default 10 000). */
  authTimeoutMs?: number;
  /** Close a connection after this many invalid frames (default 3, counted per connection). */
  maxInvalidFrames?: number;
  /** Oldest events are dropped past this many (default 100 000). Older cursors then expire. */
  maxLogEvents?: number;
  /** Clock for `ts`, `startedAt`, ... (default `Date.now`). */
  now?: () => number;
  /** How often a joining node may poll (default 1000 ms; tests may lower it). */
  devicePollIntervalMs?: number;
  /** Join requests waiting at once, from anyone (default 1000). */
  maxPendingJoins?: number;
  /** Shown to a joining node (default "Fake Hub"). */
  hubName?: string;
  /**
   * Entries `registry.list` returns (H-52). Copied, so `registry.install` marking one
   * installed never leaks between tests sharing an array. Default: none.
   */
  registry?: RegistryEntryView[];
  /**
   * Routines `routine.list` returns and `routine.update` edits (H-30). Copied, so a test
   * that pauses one never leaks into another test sharing an array. Default: the fixture.
   */
  routines?: Routine[];
  /**
   * What `routine.runs` returns for each routine, newest first is the fake's job. Default:
   * the fixture routine's one run.
   */
  routineRuns?: Map<RoutineId, Run[]>;
  /** Tasks served by `task.*`. Default: `[fixtures.taskWorking, fixtures.task]`. */
  tasks?: Task[];
  /**
   * SV-03: vault items the hub starts with, each with the values a real Hub would seal.
   * Copied, so a test that adds or deletes one never leaks into another test sharing the
   * array. Default: none.
   */
  vaultItems?: { item: VaultItem; values: VaultValues }[];
}

/** A valid call a peer sent (hello/auth included, with the token redacted). */
export interface ReceivedCall {
  /** 1-based arrival order across all connections. Survives `clearReceived()`. */
  n: number;
  at: number;
  role: PeerRole;
  connectionId: number;
  /** For nodes, once authenticated. */
  deviceId?: DeviceId;
  kind: "request" | "notification";
  method: string;
  params: unknown;
}

// ── Internals ───────────────────────────────────────────────────────────────────

type WsData = { role: PeerRole; conn?: Conn };

interface Pending {
  method: RequestMethods<typeof HubToNode>;
  timer: ReturnType<typeof setTimeout>;
  resolve(result: unknown): void;
  reject(error: RpcError): void;
}

interface Conn {
  id: number;
  role: PeerRole;
  ws: ServerWebSocket<WsData>;
  /** `authing` while a device signature is being checked, so a second auth can't race it. */
  stage: "new" | "hello" | "authing" | "authed";
  nonce: string | undefined;
  invalid: number;
  lastSentAt: number;
  subscribed: boolean;
  closed: boolean;
  cleaned: boolean;
  deviceId: DeviceId | undefined;
  /** What a node said in `node.hello`. */
  deviceInfo: DeviceInfo | undefined;
  /** The join request this connection registered, by user code. */
  joining: string | undefined;
  /** Set when the node authenticated by device signature: `tool.call`s are then signed. */
  sessionId: SessionId | undefined;
  nextRequestId: number;
  pending: Map<RpcId, Pending>;
  authTimer: ReturnType<typeof setTimeout> | undefined;
  heartbeatTimer: ReturnType<typeof setInterval> | undefined;
}

interface RunEntry {
  controller: AbortController;
  started: boolean;
  finished: boolean;
  settled: boolean;
}

interface ActiveCall {
  conn: Conn;
  settle(
    result: Pick<ToolOutcome, "status" | "output"> & Partial<ToolOutcome>,
  ): void;
}

const ABORTED = Symbol("aborted");

function abortError(): Error {
  return new DOMException("aborted", "AbortError");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    if (ms <= 0) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function tokenMatches(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function internal(e: unknown): RpcError {
  return e instanceof RpcError
    ? e
    : new RpcError(ErrorCode.Internal, "internal error");
}

/** What `received` keeps of a call: credentials replaced, everything else as sent. */
function redact(
  msg: Inbound<typeof ClientToHub> | Inbound<typeof NodeToHub>,
): unknown {
  switch (msg.method) {
    case "client.auth":
    case "node.auth":
      return msg.params.method === "token"
        ? { method: "token", token: "[redacted]" }
        : msg.params;
    // P-08: the value is a credential too; `secretValues` holds it for a test to check.
    // SV-04: an item request carries the values instead.
    case "secret.submit":
      return {
        ...msg.params,
        secret: "[redacted]",
        ...(msg.params.values !== undefined ? { values: "[redacted]" } : {}),
      };
    // SV-03: the values are credentials; the item/metadata stays readable.
    case "vault.add":
    case "vault.update":
      return { ...msg.params, values: "[redacted]" };
    default:
      return msg.params;
  }
}

/** SV-03: the fixed refusal a bad vault call gets, naming the field and never the value. */
function invalid(field: string): RpcError {
  return new RpcError(ErrorCode.InvalidParams, field);
}

/** SV-02: a vault edit or reveal without a recent sign-in. */
function reauthRequired(): RpcError {
  return new RpcError(ErrorCode.ReauthRequired, "a recent sign-in is needed");
}

const VAULT_HANDLE_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** A `vlt_…` handle, the same 130-bit shape `newId` makes for other entities. */
function newVaultHandle(): SecretHandle {
  const bytes = crypto.getRandomValues(new Uint8Array(26));
  let body = "";
  for (const b of bytes) body += VAULT_HANDLE_ALPHABET[b & 31];
  return SecretHandle.parse(`vlt_${body}`);
}

/** SV-04: the name a chat-added item gets when the bot named none. */
function defaultItemName(item: VaultRequestForm): string {
  switch (item.type) {
    case "api_key": {
      const known =
        item.service === undefined ? undefined : vaultService(item.service);
      return known !== undefined && known.id !== "custom"
        ? known.name
        : "API key";
    }
    case "login":
      return item.sites?.[0]?.host ?? "Login";
    case "card":
      return "Card";
  }
}

/** The brand a card lists, from the number's prefix (the way a card is recognised). */
function cardBrand(digits: string): string {
  if (/^4/.test(digits)) return "Visa";
  if (/^(5[1-5]|2(2[2-9]|[3-6][0-9]|7[01]|720))/.test(digits))
    return "Mastercard";
  if (/^3[47]/.test(digits)) return "American Express";
  if (/^(6011|65|64[4-9])/.test(digits)) return "Discover";
  return "Card";
}

function errorName(code: number): string {
  return (
    Object.entries(ErrorCode).find(([, v]) => v === code)?.[0] ?? String(code)
  );
}

function versionError(): RpcError {
  return new RpcError(
    ErrorCode.UnsupportedVersion,
    `unsupported protocol version (this hub speaks ${PROTOCOL_VERSION})`,
  );
}

function messageOf(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 1000);
}

async function* toAsync<T>(
  source: Iterable<T> | AsyncIterable<T>,
): AsyncGenerator<T> {
  yield* source;
}

// ── The default script ──────────────────────────────────────────────────────────

type StepOf<K extends TraceStep["kind"]> = Extract<TraceStep, { kind: K }>;

/** The sample calls come from the fixtures; the third verifies on the PC. */
function defaultPlan(): ScriptedToolCall[] {
  const fromFixtures = (callId: ToolCallId): ScriptedToolCall => {
    const step = fixtures.traceSteps.find(
      (s): s is StepOf<"tool_call"> =>
        s.kind === "tool_call" && s.callId === callId,
    );
    if (!step?.deviceId) throw new Error("fixtures changed: sample call gone");
    return {
      tool: step.tool,
      args: step.args,
      deviceId: step.deviceId,
      risk: step.risk,
    };
  };
  return [
    fromFixtures(fixtures.ids.call1), // files_list ~ on the VM
    fromFixtures(fixtures.ids.call2), // files_write ~/hello.txt on the PC
    {
      tool: "files_list",
      args: { path: "~" },
      deviceId: fixtures.ids.pc,
      risk: "read",
    },
  ];
}

/** What the fake node would have said: used when no node is connected for the device. */
function simulatedOutput(call: ScriptedToolCall): string {
  switch (call.tool) {
    case "files_list": {
      if (call.deviceId !== fixtures.ids.vm) return "hello.txt\n";
      const sample = fixtures.traceSteps.find(
        (s): s is StepOf<"tool_result"> => s.kind === "tool_result",
      );
      return sample?.output ?? "notes/\nbackup.sh\n";
    }
    case "files_write": {
      const content =
        typeof call.args.content === "string" ? call.args.content : "";
      return `wrote ${Buffer.byteLength(content)} bytes to ${String(call.args.path)}\n`;
    }
    default:
      return "ok\n";
  }
}

/**
 * The scripted run: reasoning, 3 tool calls on 2 devices, the final answer. See the file
 * header for the trace conventions. A call that fails still ends the run `succeeded` with the
 * same answer: the script doesn't adapt.
 */
export function defaultRunScript(
  options: { stepDelayMs?: number } = {},
): (ctx: RunContext) => AsyncGenerator<ScriptItem> {
  const delay = options.stepDelayMs ?? 0;
  return async function* defaultScript(ctx) {
    const { run } = ctx;
    const base = {
      userId: run.userId,
      runId: run.id,
      conversationId: run.conversationId,
    };
    const trace = (step: TraceStep): ScriptItem => ({
      type: "trace.step",
      data: { step },
    });
    let index = 0;
    // U-23: the images the run's tools produced, newest last, as the real Hub collects them.
    const images: Attachment[] = [];

    yield { type: "run.started", data: { run } };

    const reasoning: StepOf<"reasoning"> = {
      ...base,
      id: newId("traceStep"),
      index: index++,
      kind: "reasoning",
      text:
        fixtures.traceSteps.find(
          (s): s is StepOf<"reasoning"> => s.kind === "reasoning",
        )?.text ?? "Two devices are involved.",
      startedAt: ctx.now(),
    };
    yield trace(reasoning);
    await ctx.sleep(delay);
    yield trace({ ...reasoning, endedAt: ctx.now() });

    for (const planned of defaultPlan()) {
      const callId = newId("toolCall");
      const call: StepOf<"tool_call"> = {
        ...base,
        id: newId("traceStep"),
        index: index++,
        kind: "tool_call",
        callId,
        tool: planned.tool,
        args: planned.args,
        deviceId: planned.deviceId,
        risk: planned.risk,
        startedAt: ctx.now(),
      };
      yield trace(call);
      await ctx.sleep(delay);
      const outcome = await ctx.callTool({ ...planned, callId });
      yield trace({ ...call, endedAt: ctx.now() });
      if (outcome.attachments) images.push(...outcome.attachments);
      yield trace({
        ...base,
        id: newId("traceStep"),
        index: index++,
        kind: "tool_result",
        callId,
        deviceId: planned.deviceId,
        status: outcome.status,
        output: outcome.output,
        truncated: outcome.truncated,
        ...(outcome.exitCode !== undefined
          ? { exitCode: outcome.exitCode }
          : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(outcome.attachments && outcome.attachments.length > 0
          ? { attachments: [...outcome.attachments] }
          : {}),
        trust: "untrusted",
        source: planned.tool === "shell" ? "shell" : "file",
        startedAt: call.startedAt,
        endedAt: ctx.now(),
      });
    }

    // The only message besides the user's: the final answer, streamed.
    const text = fixtures.answer.text;
    // A message carries at most `MAX_ATTACHMENTS`, so a run that screenshots more keeps its
    // newest images, as the real Hub does (U-23).
    const answerImages = images.slice(-MAX_ATTACHMENTS);
    const answer: Message = {
      id: newId("message"),
      userId: run.userId,
      conversationId: run.conversationId,
      role: "assistant",
      text: text.slice(0, text.indexOf(".") + 1 || text.length),
      final: false,
      runId: run.id,
      createdAt: ctx.now(),
      ...(answerImages.length > 0 ? { attachments: answerImages } : {}),
    };
    yield { type: "message.created", data: { message: answer } };
    await ctx.sleep(delay);
    yield {
      type: "message.updated",
      data: { message: { ...answer, text, final: true } },
    };

    yield {
      type: "run.finished",
      data: {
        run: {
          ...run,
          status: "succeeded",
          tainted: true,
          taintSources: ["file"],
          ...(fixtures.run.usage ? { usage: fixtures.run.usage } : {}),
          finishedAt: ctx.now(),
        },
      },
    };
  };
}

// ── The hub ─────────────────────────────────────────────────────────────────────

export class FakeHub {
  static async start(options: FakeHubOptions = {}): Promise<FakeHub> {
    const keys = await generateSigningKeyPair();
    const publicKey = await exportPublicKey(keys.publicKey);
    const keyId = await keyFingerprint(publicKey);
    if (!keyId) throw new Error("generated an unusable hub key");
    return new FakeHub(options, { keys, publicKey, keyId });
  }

  readonly port: number;
  /** `ws://127.0.0.1:PORT` */
  readonly url: string;
  readonly clientUrl: string;
  readonly nodeUrl: string;
  readonly clientToken: string;
  readonly nodeToken: string;
  readonly user: User;
  readonly hubName: string;
  /** The hub's signing key, as a pairing node sees it. */
  readonly hubPublicKey: Ed25519PublicKey;
  readonly hubKeyId: KeyFingerprint;
  /** Mutable: swap scripts between tests, e.g. `hub.scripts.default = [...]`. */
  readonly scripts: ScriptsConfig;
  /** Every valid call a peer sent, oldest first. See `ReceivedCall`. */
  readonly received: ReceivedCall[] = [];
  /** Errors thrown by scripts. The affected run is finished as `failed`. */
  readonly scriptErrors: unknown[] = [];

  private readonly server: Bun.Server<WsData>;
  private readonly bots: Bot[];
  private readonly hubSettings: HubSettings;
  private hubUpdate: HubUpdateStatus;
  private readonly devices: Device[];
  private readonly subscribeDeviceIds: readonly DeviceId[] | undefined;
  private readonly registry: RegistryEntryView[];
  /** Mutable, so `routine.update` is visible to the next `routine.list`. */
  private readonly routines: Map<RoutineId, Routine>;
  private readonly routineRuns: Map<RoutineId, Run[]>;
  private readonly tasks: Map<TaskId, Task>;
  private readonly gitAccounts = new Map<GitAccountId, GitAccountView>();
  private readonly gitRepos: GitRepoSummary[];
  private readonly brainSwarm = new Map<string, boolean>();
  private readonly notificationPreferences = new Map<
    UserId,
    NotificationPreferences
  >();
  private readonly uiPreferences = new Map<UserId, UiPreferences>();
  /** Security and Approvals: the user's per-bot, per-device approval modes. */
  private readonly botDeviceModes = new Map<
    string,
    { botId: BotId; deviceId: DeviceId; mode: ApprovalMode; updatedAt: number }
  >();
  /** SV-03: vault items and their values, by handle. Values stay out of events and logs. */
  private readonly vault = new Map<
    SecretHandle,
    { item: VaultItem; values: VaultValues }
  >();
  /**
   * SV-03: when true, `vault.update` and `vault.reveal` answer `ReauthRequired`, as a real
   * Hub does without a recent sign-in. A test (or its `api.reauth` stub) sets it back to
   * `false` to let the retried call through.
   */
  vaultStepUp = false;
  private readonly routeToNodes: boolean;
  private readonly toolTimeoutMs: number;
  private readonly heartbeatMs: number;
  private readonly authTimeoutMs: number;
  private readonly maxInvalidFrames: number;
  private readonly maxLogEvents: number;
  private readonly clock: () => number;
  private readonly defaultScript: RunScriptSpec;
  private readonly hubPrivateKey: CryptoKey;
  private readonly devicePollIntervalMs: number;
  private readonly maxPendingJoins: number;
  /** Devices asking to join, by user code. */
  private readonly joins = new Map<string, JoinRequest>();
  /** Keys registered by joining, by device. */
  private readonly deviceKeys = new Map<DeviceId, string>();
  private readonly revoked = new Set<DeviceId>();

  private readonly events: Event[] = [];
  private trimmedThrough = 0;
  private receivedCount = 0;
  /** Bytes accepted per `attachment.put` upload, so `received` grows as the Hub's would. */
  private readonly attachmentBytes = new Map<string, number>();
  private nextConnId = 1;
  private stopped = false;

  private readonly conns = new Set<Conn>();
  private readonly nodeByDevice = new Map<DeviceId, Conn>();
  private readonly conversations = new Map<ConversationId, Conversation>();
  private readonly approvals = new Map<ApprovalId, Approval>();
  private readonly secretRequests = new Map<SecretRequestId, SecretRequest>();
  /**
   * What `secret.submit` delivered, by request (P-08): where a real Hub's vault would put
   * it. Never in `received`, an event or the log.
   */
  readonly secretValues = new Map<SecretRequestId, string>();
  private readonly sends = new Map<
    string,
    { conversationId: ConversationId; messageId: Message["id"]; runId: RunId }
  >();
  private readonly runs = new Map<RunId, RunEntry>();
  private readonly activeCalls = new Map<ToolCallId, ActiveCall>();
  /** RD-01: the help id minted for a call's browser handover, until it closes. */
  private readonly takeoverHelps = new Map<ToolCallId, BrowserHelpId>();
  /** RD-05: the help id minted for a call's desktop hand-off, until it closes. */
  private readonly desktopHelps = new Map<ToolCallId, DesktopHelpId>();
  private readonly activeWork = new Set<Promise<unknown>>();
  private readonly controllers = new Set<AbortController>();
  private readonly waiters = new Set<() => boolean>();

  private constructor(
    options: FakeHubOptions,
    hubKey: { keys: CryptoKeyPair; publicKey: string; keyId: KeyFingerprint },
  ) {
    this.hubSettings = structuredClone(
      options.hubSettings ?? {
        features: {
          sharing: false,
          routines: true,
          projects: true,
          devices: true,
        },
        runtimeSandbox: true,
      },
    );
    this.hubUpdate = structuredClone(
      options.hubUpdate ?? {
        state: "idle",
        mode: "docker-compose",
        channel: "release",
        canApply: true,
        currentVersion: "0.1.0",
        currentCommit: "1ff44ce",
        latestVersion: "0.1.0",
        latestCommit: "1ff44ce",
        releaseNotes: null,
        releaseUrl: null,
        publishedAt: null,
        checkedAt: null,
        dismissedVersion: null,
        error: null,
        progressMessage: null,
        requestId: null,
      },
    );
    this.hubPrivateKey = hubKey.keys.privateKey;
    this.hubPublicKey = hubKey.publicKey;
    this.hubKeyId = hubKey.keyId;
    this.hubName = options.hubName ?? "Fake Hub";
    this.devicePollIntervalMs = Math.max(
      1,
      options.devicePollIntervalMs ?? 1000,
    );
    this.maxPendingJoins = Math.max(
      1,
      options.maxPendingJoins ?? DEFAULT_MAX_PENDING_JOINS,
    );
    this.clientToken = options.clientToken ?? DEFAULT_CLIENT_TOKEN;
    this.nodeToken = options.nodeToken ?? DEFAULT_NODE_TOKEN;
    this.user = { ...(options.user ?? fixtures.owner) };
    if (options.notificationPreferences) {
      this.notificationPreferences.set(this.user.id, {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        ...options.notificationPreferences,
      });
    }
    if (options.uiPreferences) {
      this.uiPreferences.set(this.user.id, {
        ...DEFAULT_UI_PREFERENCES,
        ...options.uiPreferences,
      });
    }
    this.bots = options.bots ?? [fixtures.boss];
    this.devices = options.devices ?? [
      fixtures.vm,
      fixtures.pc,
      fixtures.phone,
    ];
    this.subscribeDeviceIds = options.subscribeDeviceIds;
    this.registry = (options.registry ?? []).map((e) => ({ ...e }));
    this.routines = new Map(
      (options.routines ?? [fixtures.routine]).map((r) => [r.id, { ...r }]),
    );
    this.routineRuns = new Map(
      options.routineRuns
        ? [...options.routineRuns].map(([id, runs]) => [id, [...runs]] as const)
        : [[fixtures.ids.routine, [fixtures.routineRun]]],
    );
    this.tasks = new Map(
      (options.tasks ?? [fixtures.taskWorking, fixtures.task]).map((t) => [
        t.id,
        structuredClone(t),
      ]),
    );
    for (const acc of options.gitAccounts ?? []) {
      this.gitAccounts.set(acc.id, { ...acc });
    }
    this.gitRepos = (options.gitRepos ?? []).map((r) => ({ ...r }));
    for (const { item, values } of options.vaultItems ?? []) {
      this.vault.set(item.id, {
        item: structuredClone(item),
        values: structuredClone(values),
      });
    }
    this.routeToNodes = options.routeToNodes ?? true;
    this.toolTimeoutMs = options.toolTimeoutMs ?? 10_000;
    this.heartbeatMs = options.heartbeatMs ?? 30_000;
    this.authTimeoutMs = options.authTimeoutMs ?? 10_000;
    this.maxInvalidFrames = options.maxInvalidFrames ?? 3;
    this.maxLogEvents = options.maxLogEvents ?? 100_000;
    this.clock = options.now ?? Date.now;
    this.scripts = { ...options.scripts };
    this.defaultScript = defaultRunScript(
      options.stepDelayMs === undefined
        ? {}
        : { stepDelayMs: options.stepDelayMs },
    );

    for (const e of options.initialEvents ?? []) this.emit(e);

    this.server = Bun.serve<WsData>({
      hostname: "127.0.0.1",
      port: options.port ?? 0,
      fetch: (req, server) => {
        const path = new URL(req.url).pathname;
        const role =
          path === "/ws/client"
            ? "client"
            : path === "/ws/node"
              ? "node"
              : undefined;
        if (!role) return new Response("not found", { status: 404 });
        if (server.upgrade(req, { data: { role } })) return undefined;
        return new Response("expected a WebSocket upgrade", { status: 426 });
      },
      websocket: {
        // The codec enforces the real limits (1 MiB, 16 KiB before auth) and answers
        // PayloadTooLarge. This only caps what the transport buffers before that.
        maxPayloadLength: 2 * LIMITS.frameBytes,
        open: (ws) => this.onOpen(ws),
        message: (ws, data) => this.onMessage(ws, data),
        close: (ws) => {
          const conn = ws.data.conn;
          if (conn) this.cleanup(conn);
        },
      },
    });
    this.port = this.server.port ?? 0;
    this.url = `ws://127.0.0.1:${this.port}`;
    this.clientUrl = `${this.url}/ws/client`;
    this.nodeUrl = `${this.url}/ws/node`;
  }

  /** Closes every connection and stops the server. Running scripts are aborted. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const c of this.controllers) c.abort();
    for (const conn of [...this.conns]) this.cleanup(conn);
    await this.server.stop(true);
    await Promise.allSettled([...this.activeWork]);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.stop();
  }

  // ── Event log ─────────────────────────────────────────────────────────────────

  /** The retained event log, oldest first. */
  get log(): readonly Event[] {
    return this.events;
  }

  /** The `seq` of the newest event (0 when the log is empty). */
  get headSeq(): number {
    return this.events.at(-1)?.seq ?? this.trimmedThrough;
  }

  /**
   * Appends an event to the log and pushes it to subscribed clients. The hub assigns `seq`
   * and `ts` unless given. Throws if the event is invalid or too big for a frame, so a bad
   * test event fails at the call site. Returns the stored event.
   */
  emit(input: NewEvent): Event {
    const head = this.headSeq;
    const seq = input.seq ?? head + 1;
    if (!Number.isInteger(seq) || seq <= head) {
      throw new Error(`FakeHub.emit: seq ${seq} must be greater than ${head}`);
    }
    const event = Event.parse({ ...input, seq, ts: input.ts ?? this.now() });
    const wire = encodeNotification(HubToClient, "event", event);
    this.events.push(event);
    while (this.events.length > this.maxLogEvents) {
      const dropped = this.events.shift();
      if (dropped) this.trimmedThrough = dropped.seq;
    }
    this.observe(event);
    for (const conn of this.conns) {
      if (conn.role === "client" && conn.subscribed) this.send(conn, wire);
    }
    this.notify();
    return event;
  }

  /** Forgets all but the newest `keep` events, so older cursors get `CursorExpired`. */
  truncateLog(keep: number): void {
    while (this.events.length > keep) {
      const dropped = this.events.shift();
      if (dropped) this.trimmedThrough = dropped.seq;
    }
  }

  /** Keeps the hub's view of entities in sync with the events it emits (any source). */
  private observe(event: Event): void {
    switch (event.type) {
      case "conversation.created":
      case "conversation.updated":
        this.conversations.set(
          event.data.conversation.id,
          event.data.conversation,
        );
        break;
      case "conversation.deleted":
        this.conversations.delete(event.data.conversationId);
        break;
      case "approval.requested":
      case "approval.resolved":
        this.approvals.set(event.data.approval.id, event.data.approval);
        break;
      case "secret.requested":
      case "secret.resolved":
        this.secretRequests.set(event.data.request.id, event.data.request);
        break;
      case "run.started": {
        const entry = this.runs.get(event.data.run.id);
        if (entry) entry.started = true;
        break;
      }
      case "run.finished": {
        const entry = this.runs.get(event.data.run.id);
        if (entry) entry.finished = true;
        break;
      }
      default:
        break;
    }
  }

  private now(): number {
    return this.clock();
  }

  // ── Scripts ───────────────────────────────────────────────────────────────────

  /**
   * Plays a script now, not tied to a chat run: push a sequence of events (with delays) to
   * subscribed clients. Resolves when it is done.
   */
  async play(script: ScriptSpec<ScriptContext>): Promise<void> {
    const controller = new AbortController();
    const work = this.drive(script, this.scriptContext(controller)).then(
      () => undefined,
    );
    this.track(work, controller);
    await work;
  }

  /**
   * RD-01: drives a fake node's browser handover, as the owner's client would through the
   * real Hub. `watch` starts its (fake) screencast, `input` passes one person event,
   * `finish` ends the wait, and `unwatch` stops it. Throws when no handover is open for
   * `callId` (its `browser` `ask_person` has not run, or it already closed).
   */
  async takeover(
    callId: ToolCallId,
    message:
      | { kind: "watch"; viewport: TakeoverViewport }
      | { kind: "unwatch" }
      | { kind: "input"; event: TakeoverInput }
      | { kind: "finish"; outcome: "done" | "cancel" | "expired" },
  ): Promise<BrowserHelpId> {
    const call = this.activeCalls.get(callId);
    const helpId = this.takeoverHelps.get(callId);
    if (!call || !helpId) {
      throw new Error("no browser handover is open for that call");
    }
    switch (message.kind) {
      case "watch":
        await this.requestNode(call.conn, "takeover.watch", {
          callId,
          helpId,
          viewport: message.viewport,
        });
        return helpId;
      case "unwatch":
        await this.requestNode(call.conn, "takeover.unwatch", {
          callId,
          helpId,
        });
        return helpId;
      case "input":
        await this.requestNode(call.conn, "takeover.input", {
          callId,
          helpId,
          event: message.event,
        });
        return helpId;
      case "finish":
        await this.requestNode(call.conn, "takeover.finish", {
          callId,
          helpId,
          outcome: message.outcome,
        });
        return helpId;
    }
  }

  /**
   * RD-05: answers a fake node's desktop hand-off, as the owner's client would through the
   * real Hub. Throws when no hand-off is open for `callId` (its `desktop` `ask_person` has
   * not run, or it already closed).
   */
  async desktopHandoff(
    callId: ToolCallId,
    outcome: "done" | "cancel" | "expired",
  ): Promise<DesktopHelpId> {
    const call = this.activeCalls.get(callId);
    const helpId = this.desktopHelps.get(callId);
    if (!call || !helpId) {
      throw new Error("no desktop hand-off is open for that call");
    }
    await this.requestNode(call.conn, "desktophelp.finish", {
      callId,
      helpId,
      outcome,
    });
    return helpId;
  }

  /** Resolves once no run or `play()` is in progress. */
  whenIdle(timeoutMs = 5000): Promise<void> {
    return this.until(
      "runs to settle",
      () => (this.activeWork.size === 0 ? true : undefined),
      timeoutMs,
    ).then(() => undefined);
  }

  private track(work: Promise<unknown>, controller: AbortController): void {
    this.activeWork.add(work);
    this.controllers.add(controller);
    const done = () => {
      this.activeWork.delete(work);
      this.controllers.delete(controller);
      this.notify();
    };
    work.then(done, done);
  }

  private scriptContext(controller: AbortController): ScriptContext {
    return {
      hub: this,
      signal: controller.signal,
      now: () => this.now(),
      sleep: (ms) => sleep(ms, controller.signal),
      callTool: (call) => this.runTool(controller.signal, call),
    };
  }

  private pickScript(text: string): RunScriptSpec {
    const rule = this.scripts.rules?.find((r) =>
      typeof r.match === "string" ? text.includes(r.match) : r.match.test(text),
    );
    return rule?.script ?? this.scripts.default ?? this.defaultScript;
  }

  /** Feeds a script's items to `emit`. Stops early (returns "aborted") when the signal aborts. */
  private async drive<C extends ScriptContext>(
    spec: ScriptSpec<C>,
    ctx: C,
  ): Promise<"done" | "aborted"> {
    const iterator = toAsync(typeof spec === "function" ? spec(ctx) : spec);
    const aborted = new Promise<typeof ABORTED>((resolve) => {
      if (ctx.signal.aborted) resolve(ABORTED);
      else
        ctx.signal.addEventListener("abort", () => resolve(ABORTED), {
          once: true,
        });
    });
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next === ABORTED) {
        iterator.return(undefined).catch(() => {});
        return "aborted";
      }
      if (next.done) return "done";
      const item = next.value;
      if ("delayMs" in item) {
        try {
          await ctx.sleep(item.delayMs);
        } catch {
          return "aborted";
        }
      } else {
        this.emit(item);
      }
    }
  }

  /** Runs the script of a chat run, then closes the run if the script left it open. */
  private launch(
    init: Omit<RunContext, keyof ScriptContext>,
    script: RunScriptSpec,
  ): void {
    const controller = new AbortController();
    const entry: RunEntry = {
      controller,
      started: false,
      finished: false,
      settled: false,
    };
    this.runs.set(init.run.id, entry);
    const ctx: RunContext = { ...this.scriptContext(controller), ...init };
    const finishIfOpen = (
      status: "cancelled" | "failed",
      error?: ErrorInfo,
    ) => {
      if (this.stopped || !entry.started || entry.finished) return;
      this.emit({
        type: "run.finished",
        data: {
          run: {
            ...init.run,
            status,
            finishedAt: this.now(),
            ...(error ? { error } : {}),
          },
        },
      });
    };
    const work = this.drive(script, ctx)
      .then((outcome) => {
        if (outcome === "aborted") finishIfOpen("cancelled");
      })
      .catch((e) => {
        this.scriptErrors.push(e);
        finishIfOpen("failed", {
          code: "script_error",
          message: messageOf(e),
        });
      })
      .finally(() => {
        entry.settled = true;
      });
    this.track(work, controller);
  }

  // ── Scripted tool calls ───────────────────────────────────────────────────────

  private runTool(
    signal: AbortSignal,
    call: ScriptedToolCall,
  ): Promise<ToolOutcome> {
    const callId = call.callId ?? newId("toolCall");
    const node = this.routeToNodes
      ? this.nodeByDevice.get(call.deviceId)
      : undefined;
    if (!node) {
      return Promise.resolve({
        callId,
        status: "ok",
        output: simulatedOutput(call),
        truncated: false,
        durationMs: 0,
        via: "simulated",
      });
    }

    const timeoutMs = call.timeoutMs ?? this.toolTimeoutMs;
    const startedAt = Date.now();
    const issuedAt = this.now();
    return new Promise((resolve) => {
      let settled = false;
      const settle: ActiveCall["settle"] = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.activeCalls.delete(callId);
        resolve({
          callId,
          truncated: false,
          ...result,
          durationMs: Date.now() - startedAt,
          via: "node",
        });
      };
      const cancel = (reason: "run_cancelled" | "timeout") => {
        this.requestNode(node, "tool.cancel", { callId, reason }).catch(
          () => {},
        );
      };
      const onAbort = () => {
        cancel("run_cancelled");
        settle({ status: "cancelled", output: "" });
      };
      const timer = setTimeout(() => {
        cancel("timeout");
        settle({
          status: "timeout",
          output: "",
          error: { code: "timeout", message: `no result in ${timeoutMs}ms` },
        });
      }, timeoutMs);

      this.activeCalls.set(callId, { conn: node, settle });
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });

      this.signCall(node, {
        callId,
        deviceId: call.deviceId,
        tool: call.tool,
        args: call.args,
        risk: call.risk,
        issuedAt,
        expiresAt: issuedAt + 5 * 60_000,
        timeoutMs,
        ...(call.sandbox ? { sandbox: call.sandbox } : {}),
        ...(call.bot ? { bot: call.bot } : {}),
      })
        .then((params) => this.requestNode(node, "tool.call", params))
        .catch((e) =>
          settle({
            status: "error",
            output: "",
            error: {
              code: e instanceof RpcError ? errorName(e.code) : "error",
              message: messageOf(e),
            },
          }),
        );
    });
  }

  // ── Connections ───────────────────────────────────────────────────────────────

  connectionCount(role?: PeerRole): number {
    let n = 0;
    for (const c of this.conns) if (!role || c.role === role) n++;
    return n;
  }

  /** The device ids that currently have an authenticated node connected. */
  get connectedDevices(): DeviceId[] {
    return [...this.nodeByDevice.keys()];
  }

  /**
   * Drops every client connection (for reconnect tests). Runs keep going and their events
   * are logged, so a client that resumes with its cursor catches up. `abrupt` skips the
   * close handshake (the client sees code 1006).
   */
  disconnectClients(options: { abrupt?: boolean } = {}): number {
    return this.disconnect("client", options);
  }

  disconnectNodes(options: { abrupt?: boolean } = {}): number {
    return this.disconnect("node", options);
  }

  private disconnect(role: PeerRole, options: { abrupt?: boolean }): number {
    const targets = [...this.conns].filter((c) => c.role === role);
    for (const conn of targets) {
      if (options.abrupt) {
        conn.closed = true;
        conn.ws.terminate();
        this.cleanup(conn);
      } else {
        this.close(conn, 1001, "fake hub disconnect");
      }
    }
    return targets.length;
  }

  private close(conn: Conn, code: number, reason: string): void {
    if (!conn.closed) {
      conn.closed = true;
      try {
        conn.ws.close(code, reason);
      } catch {
        // already gone
      }
    }
    this.cleanup(conn);
  }

  private cleanup(conn: Conn): void {
    if (conn.cleaned) return;
    conn.cleaned = true;
    conn.closed = true;
    clearTimeout(conn.authTimer);
    clearInterval(conn.heartbeatTimer);
    for (const p of conn.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new RpcError(ErrorCode.Internal, "connection closed"));
    }
    conn.pending.clear();
    this.conns.delete(conn);

    const deviceId = conn.deviceId;
    if (conn.role === "node" && deviceId) {
      for (const call of this.activeCalls.values()) {
        if (call.conn !== conn) continue;
        call.settle({
          status: "error",
          output: "",
          error: { code: "node_disconnected", message: "node disconnected" },
        });
      }
      if (this.nodeByDevice.get(deviceId) === conn) {
        this.nodeByDevice.delete(deviceId);
        if (!this.stopped) {
          this.emit({
            type: "device.status",
            data: { deviceId, status: "offline", lastSeenAt: this.now() },
          });
        }
      }
    }
    this.notify();
  }

  private onOpen(ws: ServerWebSocket<WsData>): void {
    const conn: Conn = {
      id: this.nextConnId++,
      role: ws.data.role,
      ws,
      stage: "new",
      nonce: undefined,
      invalid: 0,
      lastSentAt: Date.now(),
      subscribed: false,
      closed: false,
      cleaned: false,
      deviceId: undefined,
      deviceInfo: undefined,
      joining: undefined,
      sessionId: undefined,
      nextRequestId: 1,
      pending: new Map(),
      authTimer: undefined,
      heartbeatTimer: undefined,
    };
    ws.data.conn = conn;
    this.conns.add(conn);
    conn.authTimer = setTimeout(() => {
      if (conn.stage !== "authed")
        this.close(conn, CLOSE_POLICY, "auth timeout");
    }, this.authTimeoutMs);
    conn.authTimer.unref?.();
    this.notify();
  }

  private startHeartbeat(conn: Conn): void {
    conn.heartbeatTimer = setInterval(
      () => {
        if (Date.now() - conn.lastSentAt < this.heartbeatMs) return;
        const id = conn.nextRequestId++;
        const t = this.now();
        this.send(
          conn,
          conn.role === "client"
            ? encodeRequest(HubToClient, "ping", id, { t })
            : encodeRequest(HubToNode, "ping", id, { t }),
        );
      },
      Math.max(5, Math.floor(this.heartbeatMs / 2)),
    );
    conn.heartbeatTimer.unref?.();
  }

  private send(conn: Conn, text: string): void {
    if (conn.closed) return;
    conn.lastSentAt = Date.now();
    conn.ws.send(text);
  }

  private respond<T extends MethodTable, M extends RequestMethods<T>>(
    conn: Conn,
    table: T,
    method: M,
    id: RpcId,
    result: ResultIn<T, M>,
  ): void {
    this.send(conn, encodeResult(table, method, id, result));
  }

  private reply(conn: Conn, id: RpcId | null, error: RpcError): void {
    this.send(conn, encodeError(id, error));
  }

  /** Counts an invalid frame and closes the connection once there are too many. */
  private strike(conn: Conn): void {
    conn.invalid++;
    if (conn.invalid >= this.maxInvalidFrames) {
      this.close(conn, CLOSE_POLICY, "too many invalid frames");
    }
  }

  /** Adds the hub's signature for a node that authenticated by device key (PR-12). */
  private async signCall(
    node: Conn,
    params: ToolCallParams,
  ): Promise<ToolCallParams> {
    if (!node.sessionId) return params;
    const sig = await sign(
      this.hubPrivateKey,
      toolCallSigningInput(params, node.sessionId),
    );
    return { ...params, sig };
  }

  /** A request from the hub to a node. Resolves with the validated result. */
  private requestNode<M extends RequestMethods<typeof HubToNode>>(
    conn: Conn,
    method: M,
    params: ParamsIn<typeof HubToNode, M>,
    timeoutMs = 5000,
  ): Promise<ResultOf<typeof HubToNode, M>> {
    return new Promise((resolve, reject) => {
      if (conn.closed) {
        return reject(new RpcError(ErrorCode.Internal, "connection closed"));
      }
      const id = conn.nextRequestId++;
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        reject(new RpcError(ErrorCode.Internal, `${method} timed out`));
      }, timeoutMs);
      conn.pending.set(id, {
        method,
        timer,
        resolve: (result) => resolve(result as ResultOf<typeof HubToNode, M>),
        reject,
      });
      try {
        this.send(conn, encodeRequest(HubToNode, method, id, params));
      } catch (e) {
        conn.pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  // ── Inbound frames ────────────────────────────────────────────────────────────

  private onMessage(ws: ServerWebSocket<WsData>, data: string | Buffer): void {
    const conn = ws.data.conn;
    if (!conn || conn.closed) return;
    const authed = conn.stage === "authed";
    const frame = decodeFrame(
      data,
      authed ? LIMITS.frameBytes : LIMITS.preAuthFrameBytes,
    );

    if (frame.kind === "invalid") {
      this.reply(conn, frame.id, frame.error);
      this.strike(conn);
      return;
    }
    if (frame.kind === "result" || frame.kind === "error") {
      if (authed) this.onResponse(conn, frame);
      return;
    }

    const preAuth: readonly string[] = PRE_AUTH_METHODS[conn.role];
    if (!authed && !preAuth.includes(frame.method)) {
      if (frame.kind === "request") {
        this.reply(
          conn,
          frame.id,
          new RpcError(ErrorCode.Unauthenticated, "authenticate first"),
        );
      }
      this.close(conn, CLOSE_POLICY, "unauthenticated");
      return;
    }

    const parsed =
      conn.role === "client"
        ? parseInbound(ClientToHub, frame)
        : parseInbound(NodeToHub, frame);
    if (!parsed.ok) {
      // Never reply to a notification, not even with an error.
      if (frame.kind === "request") this.reply(conn, parsed.id, parsed.error);
      this.strike(conn);
      return;
    }

    const msg = parsed.msg;
    const lifecycle = this.lifecycleError(conn, msg.method);
    if (lifecycle) {
      if (msg.kind === "request") this.reply(conn, msg.id, lifecycle);
      this.strike(conn);
      return;
    }

    this.record(conn, msg);
    try {
      if (conn.role === "client") {
        this.onClientCall(conn, msg as Inbound<typeof ClientToHub>);
      } else {
        this.onNodeCall(conn, msg as Inbound<typeof NodeToHub>);
      }
    } catch (e) {
      if (msg.kind === "request") {
        this.reply(
          conn,
          msg.id,
          e instanceof RpcError
            ? e
            : new RpcError(ErrorCode.Internal, "internal error"),
        );
      }
    }
  }

  /** hello once, then auth once. Everything else is gated by `PRE_AUTH_METHODS`. */
  private lifecycleError(conn: Conn, method: string): RpcError | undefined {
    if (method.endsWith(".hello") && conn.stage !== "new") {
      return new RpcError(ErrorCode.InvalidRequest, "already said hello");
    }
    if (
      method.endsWith(".auth") ||
      method === "device.register" ||
      method === "device.poll"
    ) {
      if (conn.stage === "new") {
        return new RpcError(ErrorCode.InvalidRequest, "send hello first");
      }
      if (conn.stage !== "hello") {
        return new RpcError(ErrorCode.InvalidRequest, "already authenticated");
      }
    }
    if (method === "device.register" && conn.joining) {
      return new RpcError(ErrorCode.InvalidRequest, "already registered");
    }
    return undefined;
  }

  private record(
    conn: Conn,
    msg: Inbound<typeof ClientToHub> | Inbound<typeof NodeToHub>,
  ): void {
    const entry: ReceivedCall = {
      n: ++this.receivedCount,
      at: this.now(),
      role: conn.role,
      connectionId: conn.id,
      kind: msg.kind,
      method: msg.method,
      params: redact(msg),
      ...(conn.deviceId ? { deviceId: conn.deviceId } : {}),
    };
    this.received.push(entry);
    this.notify();
  }

  /** The reply to a request the hub sent (a `tool.call`, `tool.cancel`; pings are ignored). */
  private onResponse(
    conn: Conn,
    frame: Extract<
      ReturnType<typeof decodeFrame>,
      { kind: "result" | "error" }
    >,
  ): void {
    if (frame.id === null) return;
    const pending = conn.pending.get(frame.id);
    if (!pending) return;
    conn.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.kind === "error") {
      pending.reject(
        new RpcError(frame.error.code, frame.error.message, frame.error.data),
      );
      return;
    }
    const result = parseResult(HubToNode, pending.method, frame.result);
    if (result.ok) pending.resolve(result.result);
    else pending.reject(result.error);
  }

  private helloResult(conn: Conn) {
    conn.stage = "hello";
    conn.nonce = crypto.randomUUID().replaceAll("-", "");
    return {
      protocolVersion: PROTOCOL_VERSION,
      hubVersion: HUB_VERSION,
      nonce: conn.nonce,
      heartbeatMs: this.heartbeatMs,
      maxFrameBytes: LIMITS.frameBytes,
      hubKeyId: this.hubKeyId,
    };
  }

  /** A failed hello or auth ends the connection, after the error reply. */
  private refuse(conn: Conn, id: RpcId, error: RpcError): void {
    this.reply(conn, id, error);
    this.close(conn, CLOSE_POLICY, errorName(error.code));
  }

  private authenticated(conn: Conn): void {
    conn.stage = "authed";
    clearTimeout(conn.authTimer);
    this.startHeartbeat(conn);
  }

  // ── Client calls ──────────────────────────────────────────────────────────────

  private onClientCall(conn: Conn, msg: Inbound<typeof ClientToHub>): void {
    switch (msg.method) {
      case "hub.settings.get":
        this.respond(conn, ClientToHub, msg.method, msg.id, this.hubSettings);
        return;
      case "user.setApprovalMode": {
        const mode = msg.params.mode;
        this.user.approvalMode = mode;
        this.emit({ type: "user.approvalMode.changed", data: { mode } });
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          user: this.user,
          devices: [],
        });
        return;
      }
      case "approval.settings.get": {
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          defaultMode: this.user.approvalMode ?? "auto",
          overrides: [...this.botDeviceModes.values()],
          bots: this.bots
            .filter((b) => b.userId === this.user.id && !b.archivedAt)
            .map((b) => ({
              id: b.id,
              name: b.name,
              avatar: b.avatar,
              sandboxMode: b.sandbox.mode,
              allowedDevices: b.allowedDevices,
              ...(b.primary ? { primary: true as const } : {}),
            })),
          devices: this.devices
            .filter((d) => d.userId === this.user.id && !d.revokedAt)
            .map((d) => ({ id: d.id, name: d.name, status: d.status })),
        });
        return;
      }
      case "approval.setBotDeviceMode": {
        const { botId, deviceId, mode } = msg.params;
        if (
          !this.bots.some((b) => b.id === botId && b.userId === this.user.id) ||
          !this.devices.some(
            (d) => d.id === deviceId && d.userId === this.user.id,
          )
        )
          throw new RpcError(ErrorCode.NotFound, "not found");
        const key = `${botId}:${deviceId}`;
        if (mode === null) this.botDeviceModes.delete(key);
        else
          this.botDeviceModes.set(key, {
            botId,
            deviceId,
            mode,
            updatedAt: Date.now(),
          });
        this.emit({
          type: "approval.botDeviceMode.changed",
          data: { botId, deviceId, mode },
        });
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          botId,
          deviceId,
          mode,
          overrides: [...this.botDeviceModes.values()],
        });
        return;
      }
      case "push.preferences.get": {
        const preferences = this.notificationPreferences.get(this.user.id) ?? {
          ...DEFAULT_NOTIFICATION_PREFERENCES,
        };
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          preferences: { ...preferences },
        });
        return;
      }
      case "push.preferences.set": {
        const current = this.notificationPreferences.get(this.user.id) ?? {
          ...DEFAULT_NOTIFICATION_PREFERENCES,
        };
        const p = msg.params;
        const next: NotificationPreferences = {
          messages: p.messages ?? current.messages,
          approvals: p.approvals ?? current.approvals,
          errors: p.errors ?? current.errors,
          routines: p.routines ?? current.routines,
          tasks: p.tasks ?? current.tasks,
        };
        this.notificationPreferences.set(this.user.id, next);
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          preferences: { ...next },
        });
        // Like the Hub: the user's other clients hear about a real change at once.
        if (
          (Object.keys(next) as (keyof NotificationPreferences)[]).some(
            (key) => next[key] !== current[key],
          )
        ) {
          this.emit({
            type: "push.preferences.changed",
            data: { preferences: { ...next } },
          });
        }
        return;
      }
      case "user.preferences.get": {
        const preferences = this.uiPreferences.get(this.user.id) ?? {
          ...DEFAULT_UI_PREFERENCES,
        };
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          preferences: { ...preferences },
        });
        return;
      }
      case "user.preferences.set": {
        const current = this.uiPreferences.get(this.user.id) ?? {
          ...DEFAULT_UI_PREFERENCES,
        };
        const next: UiPreferences = mergeUiPreferences(current, msg.params);
        this.uiPreferences.set(this.user.id, next);
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          preferences: { ...next },
        });
        if (!sameUiPreferences(next, current)) {
          this.emit({
            type: "user.preferences.changed",
            data: { preferences: { ...next } },
          });
        }
        return;
      }
      case "client.hello": {
        if (msg.params.protocolVersion !== PROTOCOL_VERSION) {
          this.refuse(conn, msg.id, versionError());
          return;
        }
        this.respond(
          conn,
          ClientToHub,
          msg.method,
          msg.id,
          this.helloResult(conn),
        );
        return;
      }
      case "client.auth": {
        // The fake hub has no accounts (H-10): a session is accepted like the token, from the
        // param only (no cookies here).
        if (!tokenMatches(msg.params.token ?? "", this.clientToken)) {
          this.refuse(
            conn,
            msg.id,
            new RpcError(ErrorCode.Unauthenticated, "invalid token"),
          );
          return;
        }
        this.authenticated(conn);
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          user: this.user,
        });
        return;
      }
      case "client.subscribe": {
        const cursor = msg.params.cursor;
        const head = this.headSeq;
        if (cursor < this.trimmedThrough || cursor > head) {
          throw new RpcError(
            ErrorCode.CursorExpired,
            cursor > head
              ? "cursor is ahead of the log: resubscribe from 0"
              : "cursor is older than the log: resubscribe from 0",
          );
        }
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          headSeq: head,
          ...(this.subscribeDeviceIds
            ? { deviceIds: [...this.subscribeDeviceIds] }
            : {}),
        });
        for (const event of this.events) {
          if (event.seq > cursor) {
            this.send(conn, encodeNotification(HubToClient, "event", event));
          }
        }
        conn.subscribed = true;
        return;
      }
      case "chat.send":
        this.onChatSend(conn, msg);
        return;
      case "run.cancel": {
        const entry = this.runs.get(msg.params.runId);
        if (!entry) throw new RpcError(ErrorCode.NotFound, "run not found");
        const cancelled = !entry.finished && !entry.settled;
        if (cancelled) entry.controller.abort();
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          cancelled,
        });
        return;
      }
      // OB-32: the fake keeps no runtime sessions and its runs carry no conversation, so a
      // restart of a conversation it knows stops and clears nothing; `received` shows it.
      case "conversation.restart": {
        if (!this.conversations.has(msg.params.conversationId))
          throw new RpcError(ErrorCode.NotFound, "conversation not found");
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          stopped: 0,
          cleared: 0,
        });
        return;
      }
      case "conversation.createTopic": {
        const bot = this.bots.find((b) => b.id === msg.params.botId);
        if (!bot) throw new RpcError(ErrorCode.NotFound, "bot not found");
        const t = this.now();
        const conversation: Conversation = {
          id: newId("conversation"),
          userId: this.user.id,
          botId: bot.id,
          title: msg.params.title?.trim() || "New topic",
          createdAt: t,
          updatedAt: t,
          kind: "topic",
          expiryDays:
            msg.params.expiryDays === undefined
              ? DEFAULT_TOPIC_EXPIRY_DAYS
              : msg.params.expiryDays,
        };
        this.conversations.set(conversation.id, conversation);
        this.emit({ type: "conversation.created", data: { conversation } });
        this.respond(conn, ClientToHub, msg.method, msg.id, { conversation });
        return;
      }
      case "conversation.update": {
        const conversation = this.conversations.get(msg.params.conversationId);
        if (!conversation) throw new RpcError(ErrorCode.NotFound, "not found");
        // OB-61: a main chat's title is its bot's name and it never expires.
        if (conversation.kind === "main")
          throw new RpcError(
            ErrorCode.InvalidParams,
            "a main chat can't be renamed or expire",
          );
        const updated: Conversation = {
          ...conversation,
          ...(msg.params.title !== undefined
            ? { title: msg.params.title.trim() || "New topic" }
            : {}),
          ...(msg.params.expiryDays !== undefined
            ? { expiryDays: msg.params.expiryDays }
            : {}),
          updatedAt: this.now(),
        };
        this.conversations.set(updated.id, updated);
        this.emit({
          type: "conversation.updated",
          data: { conversation: updated },
        });
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          conversation: updated,
        });
        return;
      }
      // OB-66: a topical or group chat is deleted outright; a main chat, or a card run's own
      // conversation, is refused as the Hub refuses it.
      case "conversation.delete": {
        const conversation = this.conversations.get(msg.params.conversationId);
        if (!conversation) throw new RpcError(ErrorCode.NotFound, "not found");
        if (conversation.kind === "main")
          throw new RpcError(
            ErrorCode.InvalidParams,
            "a main chat can't be deleted; restart it instead",
          );
        this.conversations.delete(conversation.id);
        this.emit({
          type: "conversation.deleted",
          data: { conversationId: conversation.id },
        });
        this.respond(conn, ClientToHub, msg.method, msg.id, { deleted: true });
        return;
      }
      case "approval.respond":
        this.onApprovalRespond(conn, msg);
        return;
      case "approvals.screenSessionEnd": {
        // RA-25: the fake keeps no grants; a real Hub ends only the caller's own.
        this.respond(conn, ClientToHub, msg.method, msg.id, { ended: 0 });
        return;
      }
      case "secret.submit":
      case "secret.cancel": {
        const request = this.secretRequests.get(msg.params.requestId);
        // Another user's request reads as absent, as on a real Hub (INV-04).
        if (!request || request.userId !== this.user.id)
          throw new RpcError(ErrorCode.NotFound, "not found");
        if (request.status !== "pending") {
          // Answered, cancelled or expired: it takes no value, and says what it is.
          this.respond(conn, ClientToHub, msg.method, msg.id, {
            status: request.status,
          });
          return;
        }
        const status =
          request.expiresAt <= this.now()
            ? "expired"
            : msg.method === "secret.submit"
              ? "submitted"
              : "cancelled";
        if (status === "submitted" && msg.method === "secret.submit") {
          // SV-04: an item request takes `values` and becomes a vault item, exactly as
          // `vault.add` would build it; a plain request takes `secret` as before.
          if (request.item !== undefined) {
            if (msg.params.secret !== undefined)
              throw invalid(
                "secret: this request takes the values of its item",
              );
            const values = msg.params.values;
            if (values === undefined)
              throw invalid(
                "values: this request takes the values of its item",
              );
            if (values.type !== request.item.type)
              throw invalid(`values.type: must be ${request.item.type}`);
            const item = this.vaultAddFromRequest(request, values, msg.params);
            this.emit({ type: "vault.changed", data: { item } });
          } else if (msg.params.values !== undefined) {
            throw invalid("values: this request takes a secret");
          } else if (msg.params.secret !== undefined) {
            this.secretValues.set(request.id, msg.params.secret);
          }
        }
        this.respond(conn, ClientToHub, msg.method, msg.id, { status });
        this.emit({
          type: "secret.resolved",
          data: { request: { ...request, status, resolvedAt: this.now() } },
        });
        return;
      }
      case "vault.list": {
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          items: this.vaultList(),
        });
        return;
      }
      case "vault.add": {
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          item: this.vaultAdd(msg.params),
        });
        return;
      }
      case "vault.update": {
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          item: this.vaultUpdate(msg.params),
        });
        return;
      }
      case "vault.reveal": {
        this.respond(
          conn,
          ClientToHub,
          msg.method,
          msg.id,
          this.vaultReveal(msg.params.id),
        );
        return;
      }
      case "vault.delete": {
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          deleted: this.vaultDelete(msg.params.ids),
        });
        return;
      }
      case "vault.revoke": {
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          changed: this.vaultRevoke(msg.params.ids, msg.params.revoked),
        });
        return;
      }
      case "vault.purge": {
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          deleted: this.vaultPurge(),
        });
        return;
      }
      case "vault.ssh.generate": {
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          item: this.vaultSshGenerate(msg.params),
        });
        return;
      }
      case "device.lookup": {
        const join = this.liveJoin(msg.params.userCode);
        if (!join) throw new RpcError(ErrorCode.NotFound, "not found");
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          request: {
            name: join.name,
            keyFingerprint: join.fingerprint,
            requestedAt: join.requestedAt,
            expiresAt: join.expiresAt,
          },
        });
        return;
      }
      case "device.approve": {
        const join = this.liveJoin(msg.params.userCode);
        if (!join) throw new RpcError(ErrorCode.NotFound, "not found");
        if (join.checkCode !== msg.params.checkCode) {
          throw new RpcError(
            ErrorCode.InvalidParams,
            "checkCode: does not match the device asking to join",
          );
        }
        this.approveJoin(join, msg.params.name)
          .then((deviceId) =>
            this.respond(conn, ClientToHub, "device.approve", msg.id, {
              deviceId,
            }),
          )
          .catch((e) => this.refuse(conn, msg.id, internal(e)));
        return;
      }
      case "device.deny": {
        const join = this.liveJoin(msg.params.userCode);
        if (join) join.status = "denied";
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          denied: join !== undefined,
        });
        return;
      }
      case "device.revoke": {
        const known =
          this.devices.some((d) => d.id === msg.params.deviceId) &&
          !this.revoked.has(msg.params.deviceId);
        if (known) this.revokeDevice(msg.params.deviceId);
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          revoked: known,
        });
        return;
      }
      case "device.delete": {
        const deleted = this.deleteDevice(msg.params.deviceId);
        this.respond(conn, ClientToHub, msg.method, msg.id, { deleted });
        return;
      }
      case "registry.list": {
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          entries: this.registry,
        });
        return;
      }
      case "registry.install": {
        const found = this.registry.find((e) => e.name === msg.params.name);
        if (!found) throw new RpcError(ErrorCode.NotFound, "not found");
        found.installed = true;
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          name: found.name,
        });
        return;
      }
      case "routine.list": {
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          routines: this.orderedRoutines(),
        });
        return;
      }
      case "routine.update": {
        const current = this.routines.get(msg.params.routineId);
        // Another user's routine reads as absent, as on a real Hub (INV-04).
        if (!current) throw new RpcError(ErrorCode.NotFound, "not found");
        const enabled = msg.params.enabled ?? current.enabled;
        const saved: Routine = {
          ...current,
          ...(msg.params.title !== undefined
            ? { title: msg.params.title }
            : {}),
          ...(msg.params.prompt !== undefined
            ? { prompt: msg.params.prompt }
            : {}),
          ...(msg.params.cron !== undefined ? { cron: msg.params.cron } : {}),
          ...(msg.params.timezone !== undefined
            ? { timezone: msg.params.timezone }
            : {}),
          enabled,
          // A real Hub recomputes this from the cron and timezone; the fake doesn't read
          // cron, so it keeps the one it had, or takes a canned day for a resume.
          nextRunAt: enabled
            ? (current.nextRunAt ?? this.now() + ROUTINE_NEXT_RUN_MS)
            : undefined,
          updatedAt: this.now(),
        };
        this.routines.set(saved.id, saved);
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          routine: saved,
        });
        return;
      }
      case "routine.runs": {
        if (!this.routines.has(msg.params.routineId)) {
          throw new RpcError(ErrorCode.NotFound, "not found");
        }
        const runs = [...(this.routineRuns.get(msg.params.routineId) ?? [])]
          .sort((a, b) => b.startedAt - a.startedAt)
          .slice(0, msg.params.limit ?? 20);
        this.respond(conn, ClientToHub, msg.method, msg.id, { runs });
        return;
      }
      case "brain.swarm.set": {
        const key = brainId(msg.params.brain);
        if (key) this.brainSwarm.set(key, msg.params.allowSwarm);
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          brain: msg.params.brain,
          allowSwarm: msg.params.allowSwarm,
        });
        return;
      }
      case "task.list": {
        const tasks = [...this.tasks.values()]
          .filter((t) => {
            if (
              msg.params.state !== undefined &&
              t.state !== msg.params.state
            ) {
              return false;
            }
            if (
              msg.params.botId !== undefined &&
              t.botId !== msg.params.botId
            ) {
              return false;
            }
            return true;
          })
          .sort((a, b) => {
            if (a.state !== b.state) return a.state === "working" ? -1 : 1;
            return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt;
          })
          .map((t) => structuredClone(t));
        this.respond(conn, ClientToHub, msg.method, msg.id, { tasks });
        return;
      }
      case "task.get": {
        const task = this.tasks.get(msg.params.taskId);
        if (!task) throw new RpcError(ErrorCode.NotFound, "not found");
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          task: structuredClone(task),
        });
        return;
      }
      case "task.create": {
        const bot = this.bots.find((b) => b.id === msg.params.botId);
        if (!bot) throw new RpcError(ErrorCode.NotFound, "bot not found");
        const at = this.now();
        const conversationId = newId("conversation");
        const title =
          msg.params.title?.trim() ||
          msg.params.prompt.split(/\r?\n/)[0]?.slice(0, 80) ||
          "New task";
        const conversation: Conversation = {
          id: conversationId,
          userId: this.user.id,
          botId: bot.id,
          title,
          createdAt: at,
          updatedAt: at,
          kind: "topic",
          expiryDays: null,
        };
        this.conversations.set(conversation.id, conversation);
        this.emit({ type: "conversation.created", data: { conversation } });
        const scheduled =
          msg.params.scheduledAt !== undefined && msg.params.scheduledAt > at;
        const task: Task = {
          id: newId("task"),
          userId: this.user.id,
          botId: bot.id,
          conversationId,
          ...(msg.params.sourceConversationId === undefined
            ? {}
            : { sourceConversationId: msg.params.sourceConversationId }),
          title,
          prompt: msg.params.prompt,
          state: "working",
          ...(msg.params.scheduledAt === undefined
            ? {}
            : { scheduledAt: msg.params.scheduledAt }),
          ...(scheduled ? {} : { lastRunStatus: "running" as const }),
          createdBy: { kind: "user" },
          createdAt: at,
          updatedAt: at,
        };
        this.tasks.set(task.id, task);
        this.emit({
          type: "task.updated",
          data: { task: structuredClone(task) },
        });
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          task: structuredClone(task),
        });
        return;
      }
      case "task.update": {
        const current = this.tasks.get(msg.params.taskId);
        if (!current) throw new RpcError(ErrorCode.NotFound, "not found");
        const at = this.now();
        const nextState = msg.params.state ?? current.state;
        const task: Task = {
          ...current,
          ...(msg.params.title === undefined
            ? {}
            : { title: msg.params.title }),
          state: nextState,
          updatedAt: at,
        };
        if (nextState === "settled") {
          task.settledAt = current.settledAt ?? at;
        } else {
          delete task.settledAt;
        }
        if (msg.params.scheduledAt === null) {
          delete task.scheduledAt;
        } else if (msg.params.scheduledAt !== undefined) {
          task.scheduledAt = msg.params.scheduledAt;
        }
        this.tasks.set(task.id, task);
        this.emit({
          type: "task.updated",
          data: { task: structuredClone(task) },
        });
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          task: structuredClone(task),
        });
        return;
      }
      case "task.handoff": {
        const current = this.tasks.get(msg.params.taskId);
        if (!current) throw new RpcError(ErrorCode.NotFound, "not found");
        const bot = this.bots.find((b) => b.id === msg.params.botId);
        if (!bot) throw new RpcError(ErrorCode.NotFound, "bot not found");
        const at = this.now();
        const task: Task = {
          ...current,
          botId: bot.id,
          handedOffFromBotId: current.botId,
          state: "working",
          lastRunStatus: "running",
          updatedAt: at,
        };
        delete task.settledAt;
        this.tasks.set(task.id, task);
        this.emit({
          type: "task.updated",
          data: { task: structuredClone(task) },
        });
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          task: structuredClone(task),
        });
        return;
      }
      case "task.run": {
        const current = this.tasks.get(msg.params.taskId);
        if (!current) throw new RpcError(ErrorCode.NotFound, "not found");
        const at = this.now();
        const task: Task = {
          ...current,
          ...(msg.params.prompt === undefined
            ? {}
            : { prompt: msg.params.prompt }),
          state: "working",
          lastRunStatus: "running",
          updatedAt: at,
        };
        delete task.settledAt;
        delete task.scheduledAt;
        this.tasks.set(task.id, task);
        this.emit({
          type: "task.updated",
          data: { task: structuredClone(task) },
        });
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          task: structuredClone(task),
        });
        return;
      }
      case "task.delete": {
        const current = this.tasks.get(msg.params.taskId);
        if (!current) throw new RpcError(ErrorCode.NotFound, "not found");
        this.tasks.delete(current.id);
        this.conversations.delete(current.conversationId);
        this.emit({
          type: "conversation.deleted",
          data: { conversationId: current.conversationId },
        });
        this.emit({
          type: "task.deleted",
          data: {
            taskId: current.id,
            userId: this.user.id,
          },
        });
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          ok: true,
          taskId: current.id,
        });
        return;
      }
      case "hub.status": {
        // H-85: the fake has no heartbeats, so it reports a Hub that never went down.
        const at = this.now();
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          startedAt: at,
          lastBeatAt: at,
          intervalMs: 60_000,
          downtime: null,
        });
        return;
      }
      case "hub.update.status": {
        this.respond(
          conn,
          ClientToHub,
          msg.method,
          msg.id,
          structuredClone(this.hubUpdate),
        );
        return;
      }
      case "hub.update.check": {
        this.hubUpdate = {
          ...this.hubUpdate,
          checkedAt: this.now(),
        };
        const status = structuredClone(this.hubUpdate);
        this.emit({ type: "hub.update.changed", data: { status } });
        this.respond(conn, ClientToHub, msg.method, msg.id, status);
        return;
      }
      case "hub.update.apply": {
        if (this.vaultStepUp) {
          this.refuse(conn, msg.id, reauthRequired());
          return;
        }
        if (!this.hubUpdate.canApply) {
          this.refuse(
            conn,
            msg.id,
            new RpcError(ErrorCode.Conflict, "updates cannot be applied here"),
          );
          return;
        }
        this.hubUpdate = {
          ...this.hubUpdate,
          state: "applying",
          error: null,
          progressMessage: "Applying update...",
          requestId: "fake-update-req",
        };
        const status = structuredClone(this.hubUpdate);
        this.emit({ type: "hub.update.changed", data: { status } });
        this.respond(conn, ClientToHub, msg.method, msg.id, status);
        return;
      }
      case "hub.update.dismiss": {
        const version =
          msg.params.version ??
          this.hubUpdate.latestVersion ??
          this.hubUpdate.latestCommit ??
          null;
        this.hubUpdate = {
          ...this.hubUpdate,
          dismissedVersion: version,
        };
        const status = structuredClone(this.hubUpdate);
        this.emit({ type: "hub.update.changed", data: { status } });
        this.respond(conn, ClientToHub, msg.method, msg.id, status);
        return;
      }
      case "git.account.list": {
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          accounts: [...this.gitAccounts.values()],
        });
        return;
      }
      case "git.account.add": {
        const at = this.now();
        const verified = msg.params.verify !== false;
        const username =
          msg.params.username?.trim() || (verified ? "fake-user" : undefined);
        const baseUrl =
          msg.params.baseUrl?.trim() ||
          (msg.params.provider === "github"
            ? "https://github.com"
            : "https://git.example.com");
        const account: GitAccountView = {
          id: newId("gitAccount"),
          provider: msg.params.provider,
          label: msg.params.label,
          baseUrl,
          ...(username ? { username } : {}),
          ...(msg.params.email ? { email: msg.params.email } : {}),
          status: verified ? "connected" : "unverified",
          createdAt: at,
          updatedAt: at,
        };
        this.gitAccounts.set(account.id, account);
        this.respond(conn, ClientToHub, msg.method, msg.id, { account });
        return;
      }
      case "git.account.update": {
        const cur = this.gitAccounts.get(msg.params.id);
        if (!cur) throw new RpcError(ErrorCode.NotFound, "not found");
        const updated: GitAccountView = {
          ...cur,
          ...(msg.params.label !== undefined
            ? { label: msg.params.label }
            : {}),
          ...(msg.params.email === null
            ? {}
            : msg.params.email !== undefined
              ? { email: msg.params.email }
              : cur.email !== undefined
                ? { email: cur.email }
                : {}),
          updatedAt: this.now(),
        };
        if (msg.params.email === null) delete updated.email;
        if (msg.params.username === null) {
          delete updated.username;
        } else if (msg.params.username !== undefined) {
          const trimmedUsername = msg.params.username.trim();
          if (trimmedUsername) {
            updated.username = trimmedUsername;
          } else {
            delete updated.username;
          }
        }
        if (msg.params.token !== undefined) {
          const verified = msg.params.verify !== false;
          updated.status = verified ? "connected" : "unverified";
          delete updated.lastError;
          if (
            verified &&
            msg.params.username === undefined &&
            !updated.username
          ) {
            updated.username = "fake-user";
          }
        }
        this.gitAccounts.set(updated.id, updated);
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          account: updated,
        });
        return;
      }
      case "git.account.remove": {
        const removed = this.gitAccounts.delete(msg.params.id);
        this.respond(conn, ClientToHub, msg.method, msg.id, { removed });
        return;
      }
      case "git.account.test": {
        const cur = this.gitAccounts.get(msg.params.id);
        if (!cur) throw new RpcError(ErrorCode.NotFound, "not found");
        const account: GitAccountView = {
          ...cur,
          username: cur.username ?? "fake-user",
          status: "connected",
          updatedAt: this.now(),
        };
        delete account.lastError;
        this.gitAccounts.set(account.id, account);
        this.respond(conn, ClientToHub, msg.method, msg.id, { account });
        return;
      }
      case "git.repos": {
        const q = msg.params.query?.trim().toLowerCase() ?? "";
        const filtered = this.gitRepos.filter(
          (r) =>
            r.accountId === msg.params.accountId &&
            (!q ||
              r.fullName.toLowerCase().includes(q) ||
              (r.description?.toLowerCase().includes(q) ?? false)),
        );
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          repos: filtered,
          hasMore: false,
        });
        return;
      }
      case "git.bot.sync": {
        const bot = this.bots.find((b) => b.id === msg.params.botId);
        if (!bot) throw new RpcError(ErrorCode.NotFound, "not found");
        const results = (bot.repos ?? [])
          .filter(
            (r) =>
              (!msg.params.accountId || r.accountId === msg.params.accountId) &&
              (!msg.params.owner || r.owner === msg.params.owner) &&
              (!msg.params.name || r.name === msg.params.name),
          )
          .map((r) => ({
            accountId: r.accountId,
            owner: r.owner,
            name: r.name,
            ok: true,
            status: "clean" as const,
            branch: r.defaultBranch ?? "main",
            headSha: "000000000000",
            defaultBranch: r.defaultBranch ?? "main",
            localPath: `/fake-workspace/repos/${r.owner}/${r.name}`,
          }));
        this.respond(conn, ClientToHub, msg.method, msg.id, { results });
        return;
      }
      case "ping":
        this.respond(conn, ClientToHub, msg.method, msg.id, {
          t: msg.params.t ?? this.now(),
        });
        return;
    }
  }

  /** Soonest next run first, paused (no `nextRunAt`) last, newest-created first in a tie. */
  private orderedRoutines(): Routine[] {
    return [...this.routines.values()].sort((a, b) => {
      if (a.nextRunAt === undefined || b.nextRunAt === undefined) {
        if (a.nextRunAt === undefined && b.nextRunAt === undefined) {
          return b.createdAt - a.createdAt;
        }
        return a.nextRunAt === undefined ? 1 : -1;
      }
      return a.nextRunAt - b.nextRunAt || b.createdAt - a.createdAt;
    });
  }

  private onChatSend(
    conn: Conn,
    msg: Extract<Inbound<typeof ClientToHub>, { method: "chat.send" }>,
  ): void {
    const p = msg.params;
    const prior = this.sends.get(p.clientMessageId);
    if (prior) {
      this.respond(conn, ClientToHub, msg.method, msg.id, prior);
      return;
    }

    let conversation: Conversation | undefined;
    let isNew = false;
    let bot: Bot | undefined;
    if (p.conversationId) {
      const existing = this.conversations.get(p.conversationId);
      if (!existing) throw new RpcError(ErrorCode.NotFound, "not found");
      conversation = existing;
      bot = this.bots.find((b) => b.id === existing.botId);
    } else {
      bot = this.bots.find((b) => b.id === p.botId);
      if (!bot) throw new RpcError(ErrorCode.NotFound, "not found");
      const group = (p.botIds ?? []).some((id) => id !== p.botId);
      // OB-61: a send with only a bot goes to its main chat; only a group starts a new one.
      if (!group) {
        conversation = [...this.conversations.values()].find(
          (c) =>
            c.userId === this.user.id &&
            c.botId === p.botId &&
            c.kind === "main" &&
            c.archivedAt === undefined,
        );
      }
      if (!conversation) {
        const t = this.now();
        conversation = {
          id: newId("conversation"),
          userId: this.user.id,
          botId: bot.id,
          title: group ? p.text.slice(0, 80) : bot.name,
          createdAt: t,
          updatedAt: t,
          kind: group ? "topic" : "main",
          ...(group ? { expiryDays: DEFAULT_TOPIC_EXPIRY_DAYS } : {}),
        };
        isNew = true;
      }
    }
    if (!bot || !conversation)
      throw new RpcError(ErrorCode.NotFound, "not found");

    const userMessage: Message = {
      id: newId("message"),
      userId: this.user.id,
      conversationId: conversation.id,
      role: "user",
      text: p.text,
      final: true,
      createdAt: this.now(),
    };
    const run: Run = {
      id: newId("run"),
      userId: this.user.id,
      conversationId: conversation.id,
      botId: bot.id,
      triggerMessageId: userMessage.id,
      status: "running",
      ...(bot.model ? { model: bot.model } : {}),
      trigger: "user",
      tainted: false,
      taintSources: [],
      startedAt: this.now(),
    };
    const ids = {
      conversationId: conversation.id,
      messageId: userMessage.id,
      runId: run.id,
    };
    this.sends.set(p.clientMessageId, ids);
    this.respond(conn, ClientToHub, msg.method, msg.id, ids);

    if (isNew) {
      this.emit({ type: "conversation.created", data: { conversation } });
    }
    this.emit({ type: "message.created", data: { message: userMessage } });
    this.launch(
      { text: p.text, user: this.user, bot, conversation, userMessage, run },
      this.pickScript(p.text),
    );
  }

  private onApprovalRespond(
    conn: Conn,
    msg: Extract<Inbound<typeof ClientToHub>, { method: "approval.respond" }>,
  ): void {
    const p = msg.params;
    const approval = this.approvals.get(p.approvalId);
    if (!approval) throw new RpcError(ErrorCode.NotFound, "not found");
    if (approval.status !== "pending") {
      throw new RpcError(ErrorCode.Conflict, "already decided");
    }
    if (p.argsHash !== approval.argsHash) {
      throw new RpcError(ErrorCode.Conflict, "argsHash does not match");
    }
    const status =
      p.decision === "approve"
        ? "approved"
        : p.decision === "self_entry"
          ? "self_entry"
          : "denied";
    this.respond(conn, ClientToHub, msg.method, msg.id, { status });
    this.emit({
      type: "approval.resolved",
      data: {
        approval: {
          ...approval,
          status,
          decidedBy: this.user.id,
          decidedAt: this.now(),
          scope: p.scope,
        },
      },
    });
  }

  // ── The Secret Vault (SV-03) ──────────────────────────────────────────────────

  /**
   * SV-03: serves `vault.*` in memory with the documented semantics. Values live in the
   * `vault` map only: no event, `received` entry or log line carries one. Expiry is read
   * against the injectable clock, so an item past `expiresAt` is gone on the next read.
   */
  private vaultList(): VaultItem[] {
    return [...this.vault.values()]
      .filter(({ item }) => !this.vaultExpired(item))
      .map(({ item }) => structuredClone(item))
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  }

  private vaultAdd(
    params: ParamsIn<typeof ClientToHub, "vault.add">,
  ): VaultItem {
    const { type } = params;
    const fields = VaultItemFields.parse(params.fields);
    const values = VaultValues.parse(params.values);
    if (values.type !== type)
      throw invalid("values.type: must match the item type");
    const item = this.vaultMaterialise({
      id: newVaultHandle(),
      source: "settings",
      status: "active",
      createdAt: this.now(),
      updatedAt: this.now(),
      fields,
      values,
      expiresAt:
        params.expiresIn === undefined
          ? undefined
          : this.now() + params.expiresIn * 1000,
    });
    this.vault.set(item.id, {
      item,
      values: structuredClone(values),
    });
    this.emit({ type: "vault.changed", data: { item } });
    return item;
  }

  /**
   * SV-04: the item a `secret.submit` with `values` adds. The fields come from the
   * request's card (the service fixes the hosts), and the name is the bot's or a default.
   */
  private vaultAddFromRequest(
    request: SecretRequest,
    values: VaultValues,
    params: ParamsIn<typeof ClientToHub, "secret.submit">,
  ): VaultItem {
    const form = request.item;
    if (form === undefined) throw invalid("item: required");
    const fields = VaultItemFields.parse({
      // SV-11: the person may name the key on the card; the request's name is the fallback.
      name: params.name ?? form.name ?? defaultItemName(form),
      bots: "all",
      ...(form.service !== undefined ? { service: form.service } : {}),
      ...(form.hosts !== undefined ? { hosts: form.hosts } : {}),
      ...(form.envName !== undefined ? { envName: form.envName } : {}),
      ...(form.sites !== undefined ? { sites: form.sites } : {}),
    });
    const item = this.vaultMaterialise({
      id: newVaultHandle(),
      source: "chat",
      status: "active",
      createdAt: this.now(),
      updatedAt: this.now(),
      fields,
      values,
      expiresAt:
        params.expiresIn === undefined
          ? undefined
          : this.now() + params.expiresIn * 1000,
    });
    this.vault.set(item.id, { item, values: structuredClone(values) });
    return item;
  }

  private vaultSshGenerate(
    params: ParamsIn<typeof ClientToHub, "vault.ssh.generate">,
  ): VaultItem {
    const publicKey =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeHubGeneratedPublicKey00000000000000000 bokybot@generated";
    const privateKey =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtz\nc2gtZWQyNTUxOQAAACBGW1NzaEdlbmVyYXRlZEtleUZha2VPbmx5MDAwMDAwMDAw\n-----END OPENSSH PRIVATE KEY-----\n";
    return this.vaultAdd({
      type: "ssh_key",
      fields: {
        name: params.name,
        ...(params.sshUsername !== undefined
          ? { sshUsername: params.sshUsername }
          : {}),
        ...(params.hosts !== undefined ? { hosts: params.hosts } : {}),
        ...(params.bots !== undefined ? { bots: params.bots } : {}),
      },
      values: {
        type: "ssh_key",
        privateKey,
        publicKey,
        ...(params.sudoPassword !== undefined
          ? { sudoPassword: params.sudoPassword }
          : {}),
        ...(params.note !== undefined ? { note: params.note } : {}),
      },
      ...(params.expiresIn !== undefined
        ? { expiresIn: params.expiresIn }
        : {}),
    });
  }

  private vaultUpdate(
    params: ParamsIn<typeof ClientToHub, "vault.update">,
  ): VaultItem {
    if (this.vaultStepUp) throw reauthRequired();
    const entry = this.vault.get(params.id);
    if (!entry || this.vaultExpired(entry.item))
      throw new RpcError(ErrorCode.NotFound, "not found");
    if (entry.item.source === "legacy")
      throw new RpcError(
        ErrorCode.Conflict,
        "a legacy item's binding can't change",
      );
    const patch = params.fields ?? {};
    const current = entry.item;
    const merged: Record<string, unknown> = {
      name: patch.name ?? current.name,
      bots: patch.bots ?? current.bots,
    };
    const keep = <T>(next: T | undefined, prev: T | undefined) => next ?? prev;
    if (keep(patch.service, current.service) !== undefined)
      merged.service = keep(patch.service, current.service);
    const hostsCleared =
      patch.hosts === null ||
      (Array.isArray(patch.hosts) && patch.hosts.length === 0);
    const hostsExplicit = patch.hosts !== undefined;
    const nextHosts = hostsCleared
      ? undefined
      : keep(patch.hosts, current.hosts);
    if (nextHosts !== undefined) merged.hosts = nextHosts;
    if (keep(patch.envName, current.envName) !== undefined)
      merged.envName = keep(patch.envName, current.envName);
    if (keep(patch.sites, current.sites) !== undefined)
      merged.sites = keep(patch.sites, current.sites);
    if (keep(patch.useFor, current.useFor) !== undefined)
      merged.useFor = keep(patch.useFor, current.useFor);
    const nextDevice =
      patch.device === null ? undefined : keep(patch.device, current.device);
    if (nextDevice !== undefined) merged.device = nextDevice;
    const nextSshItem =
      patch.sshItem === null ? undefined : keep(patch.sshItem, current.sshItem);
    if (nextSshItem !== undefined) merged.sshItem = nextSshItem;
    const nextSshUsername =
      patch.sshUsername === null
        ? undefined
        : keep(patch.sshUsername, current.sshUsername);
    if (nextSshUsername !== undefined) merged.sshUsername = nextSshUsername;
    const nextSudoUsesSshPassword =
      patch.sudoUsesSshPassword === null
        ? undefined
        : keep(patch.sudoUsesSshPassword, current.sudoUsesSshPassword);
    if (nextSudoUsesSshPassword !== undefined)
      merged.sudoUsesSshPassword = nextSudoUsesSshPassword;
    const fields = VaultItemFields.parse(merged);
    const values =
      params.values === undefined
        ? entry.values
        : VaultValues.parse(params.values);
    if (values.type !== current.type)
      throw invalid("values.type: must match the item type");
    const expiresAt =
      params.expiresIn === undefined
        ? current.expiresAt
        : params.expiresIn === null
          ? undefined
          : this.now() + params.expiresIn * 1000;
    const item = this.vaultMaterialise({
      id: current.id,
      source: current.source,
      status: current.status,
      createdAt: current.createdAt,
      updatedAt: this.now(),
      fields,
      values,
      hostsExplicit: hostsExplicit || current.type === "api_key",
      expiresAt,
      ...(current.lastUsedAt !== undefined
        ? { lastUsedAt: current.lastUsedAt }
        : {}),
    });
    this.vault.set(item.id, { item, values: structuredClone(values) });
    this.emit({ type: "vault.changed", data: { item } });
    return item;
  }

  private vaultReveal(id: SecretHandle): {
    values: VaultValues;
    totp?: { code: string; period: number; validUntil: number };
  } {
    if (this.vaultStepUp) throw reauthRequired();
    const entry = this.vault.get(id);
    if (!entry || this.vaultExpired(entry.item))
      throw new RpcError(ErrorCode.NotFound, "not found");
    const values = structuredClone(entry.values);
    if (values.type === "login" && values.totp !== undefined) {
      return { values, totp: this.vaultTotp() };
    }
    return { values };
  }

  private vaultDelete(ids: readonly SecretHandle[]): number {
    const gone: SecretHandle[] = [];
    for (const id of ids) {
      const entry = this.vault.get(id);
      if (!entry || this.vaultExpired(entry.item)) continue;
      this.vault.delete(id);
      gone.push(id);
    }
    if (gone.length > 0)
      this.emit({ type: "vault.removed", data: { ids: gone } });
    return gone.length;
  }

  private vaultRevoke(ids: readonly SecretHandle[], revoked: boolean): number {
    let changed = 0;
    for (const id of ids) {
      const entry = this.vault.get(id);
      if (!entry || this.vaultExpired(entry.item)) continue;
      const status = revoked ? "revoked" : "active";
      if (entry.item.status === status) continue;
      const item: VaultItem = { ...entry.item, status, updatedAt: this.now() };
      this.vault.set(id, { ...entry, item });
      this.emit({ type: "vault.changed", data: { item } });
      changed++;
    }
    return changed;
  }

  private vaultPurge(): number {
    const ids = [...this.vault.keys()];
    this.vault.clear();
    if (ids.length > 0) this.emit({ type: "vault.removed", data: { ids } });
    return ids.length;
  }

  private vaultExpired(item: VaultItem): boolean {
    return item.expiresAt !== undefined && item.expiresAt <= this.now();
  }

  /** A deterministic 6-digit code, so a test can read it without a TOTP dependency. */
  private vaultTotp(): { code: string; period: number; validUntil: number } {
    const period = 30;
    const seconds = Math.floor(this.now() / 1000);
    return {
      code: String(seconds % 1_000_000).padStart(6, "0"),
      period,
      validUntil: (Math.floor(seconds / period) + 1) * period * 1000,
    };
  }

  /**
   * Builds the item as a list shows it: hosts from the service, sites from a login (or a
   * passkey's `rpId`), a card's brand and last four, and the `has*` flags. The values are
   * never copied onto the item.
   */
  private vaultMaterialise(args: {
    id: SecretHandle;
    source: VaultItem["source"];
    status: VaultItem["status"];
    createdAt: number;
    updatedAt: number;
    fields: VaultItemFields;
    values: VaultValues;
    hostsExplicit?: boolean;
    expiresAt: number | undefined;
    lastUsedAt?: number;
  }): VaultItem {
    const {
      id,
      source,
      status,
      createdAt,
      updatedAt,
      fields,
      values,
      hostsExplicit,
    } = args;
    let derived: Record<string, unknown> = {};
    let service: string | undefined;
    const draft: Record<string, unknown> = {
      id,
      type: values.type,
      name: fields.name,
      bots: fields.bots ?? "all",
      status,
      source,
      createdAt,
      updatedAt,
    };
    if (args.expiresAt !== undefined) draft.expiresAt = args.expiresAt;
    if (args.lastUsedAt !== undefined) draft.lastUsedAt = args.lastUsedAt;
    switch (values.type) {
      case "api_key": {
        // SV-11: no service is a name and a key, stored as `custom` with no hosts until a
        // first use binds one. A service that was named must still be one of the catalogue.
        const svc =
          fields.service === undefined
            ? undefined
            : vaultService(fields.service);
        if (fields.service !== undefined && !svc)
          throw invalid("service: choose one of the known services");
        service = svc?.id ?? "custom";
        let normalizedHosts: string[] | undefined;
        if (fields.hosts !== undefined) {
          const seen = new Set<string>();
          normalizedHosts = [];
          for (const rawHost of fields.hosts) {
            const parsedHost = parseApiKeyHost(rawHost);
            if (!parsedHost.ok) {
              throw invalid(`fields.hosts: ${parsedHost.message}`);
            }
            if (seen.has(parsedHost.host)) {
              throw invalid("fields.hosts: duplicate host");
            }
            seen.add(parsedHost.host);
            normalizedHosts.push(parsedHost.host);
          }
        }
        derived = {
          service,
          ...(normalizedHosts !== undefined
            ? { hosts: normalizedHosts }
            : !hostsExplicit && svc !== undefined && svc.hosts.length > 0
              ? { hosts: [...svc.hosts] }
              : {}),
          envName: fields.envName ?? svc?.env ?? "CUSTOM_API_KEY",
          ...(fields.useFor !== undefined ? { useFor: fields.useFor } : {}),
        };
        break;
      }
      case "login": {
        if (fields.sites === undefined)
          throw invalid("sites: required for a login");
        derived = {
          sites: fields.sites,
          hasUsername: values.username !== undefined,
          hasPassword: values.password !== undefined,
          hasTotp: values.totp !== undefined,
        };
        break;
      }
      case "passkey": {
        derived = {
          rpId: values.rpId,
          sites: [{ host: values.rpId, match: "domain" }],
        };
        break;
      }
      case "card": {
        const digits = values.number.replace(/[ -]/g, "");
        derived = {
          brand: cardBrand(digits),
          last4: digits.slice(-4),
        };
        break;
      }
      case "sudo": {
        let deviceId: DeviceId | undefined;
        if (fields.device !== undefined) {
          const device = this.devices.find(
            (d) => d.id === fields.device && d.userId === this.user.id,
          );
          if (device === undefined)
            throw invalid("fields.device: must be a device you own");
          deviceId = device.id;
        }
        let sshItemId: SecretHandle | undefined;
        if (fields.sshItem !== undefined) {
          const entry = this.vault.get(fields.sshItem);
          if (
            !entry ||
            this.vaultExpired(entry.item) ||
            entry.item.type !== "ssh_key"
          ) {
            throw invalid(
              "fields.sshItem: must be one of your SSH credentials",
            );
          }
          sshItemId = entry.item.id;
        }
        const hasHosts = fields.hosts !== undefined && fields.hosts.length > 0;
        if (deviceId === undefined && sshItemId === undefined && !hasHosts) {
          throw invalid(
            "fields.device: a sudo password needs a device, an SSH credential, or SSH hosts",
          );
        }
        if (
          (sshItemId !== undefined || hasHosts) &&
          /[\r\n]/.test(values.password)
        ) {
          throw invalid(
            "values.password: must be a single-line password for SSH",
          );
        }
        derived = {
          ...(deviceId !== undefined ? { device: deviceId } : {}),
          ...(sshItemId !== undefined ? { sshItem: sshItemId } : {}),
          ...(hasHosts ? { hosts: fields.hosts } : {}),
          ...(fields.sshUsername !== undefined
            ? { sshUsername: fields.sshUsername }
            : {}),
          hasPassword: true,
        };
        break;
      }
      case "ssh_key": {
        if (values.password !== undefined) {
          if (fields.sshUsername === undefined) {
            throw invalid(
              "fields.sshUsername: an SSH password credential needs a username",
            );
          }
          derived = {
            sshUsername: fields.sshUsername,
            ...(fields.hosts !== undefined ? { hosts: fields.hosts } : {}),
            ...(fields.sudoUsesSshPassword === true
              ? { sudoUsesSshPassword: true }
              : {}),
            sshAuth: "password",
            hasPassword: true,
            hasPassphrase: false,
            hasSudoPassword:
              values.sudoPassword !== undefined ||
              fields.sudoUsesSshPassword === true,
          };
        } else {
          derived = {
            ...(fields.sshUsername !== undefined
              ? { sshUsername: fields.sshUsername }
              : {}),
            ...(fields.hosts !== undefined ? { hosts: fields.hosts } : {}),
            sshAuth: "key",
            hasPassword: false,
            publicKey:
              values.publicKey ??
              "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeHubPublicKeyForTestingOnly00000000000000",
            fingerprint: "SHA256:fakehubfingerprint00000000000000000000000000",
            keyType: "ed25519",
            hasPassphrase: values.passphrase !== undefined,
            hasSudoPassword: values.sudoPassword !== undefined,
          };
        }
        break;
      }
    }
    return VaultItem.parse({
      ...draft,
      ...derived,
      hasNote: values.note !== undefined,
    });
  }

  // ── Node calls ────────────────────────────────────────────────────────────────

  private onNodeCall(conn: Conn, msg: Inbound<typeof NodeToHub>): void {
    switch (msg.method) {
      case "node.hello": {
        if (msg.params.protocolVersion !== PROTOCOL_VERSION) {
          this.refuse(conn, msg.id, versionError());
          return;
        }
        conn.deviceInfo = msg.params.device;
        this.respond(
          conn,
          NodeToHub,
          msg.method,
          msg.id,
          this.helloResult(conn),
        );
        return;
      }
      case "node.auth": {
        if (msg.params.method === "device-sig") {
          this.authBySignature(conn, msg.id, msg.params);
          return;
        }
        if (!tokenMatches(msg.params.token, this.nodeToken)) {
          this.refuse(
            conn,
            msg.id,
            new RpcError(ErrorCode.Unauthenticated, "invalid token"),
          );
          return;
        }
        const device = conn.deviceInfo && this.resolveDevice(conn.deviceInfo);
        if (!device) {
          this.refuse(
            conn,
            msg.id,
            new RpcError(ErrorCode.Forbidden, "no free device for this node"),
          );
          return;
        }
        this.bindNode(conn, msg.id, device);
        return;
      }
      case "device.register":
        this.deviceRegister(conn, msg.id, msg.params).catch((e) =>
          this.refuse(conn, msg.id, internal(e)),
        );
        return;
      case "device.poll":
        this.devicePoll(conn, msg.id, msg.params).catch((e) =>
          this.refuse(conn, msg.id, internal(e)),
        );
        return;
      case "tool.progress":
        // Best effort and deduped by (callId, chunk) on a real hub; the fake only records it.
        return;
      // RD-01: a browser handover the fake answers with a minted help id. Tests drive it
      // with `hub.takeover(...)`; the real Hub's owner, expiry and frame rules are tested
      // against the assembled Hub (`packages/hub/src/browser/help.test.ts`).
      case "takeover.open": {
        const helpId = newId("browserHelp");
        this.takeoverHelps.set(msg.params.callId, helpId);
        this.respond(conn, NodeToHub, msg.method, msg.id, {
          helpId,
          expiresAt: this.now() + 10 * 60_000,
        });
        return;
      }
      case "takeover.closed": {
        this.takeoverHelps.delete(msg.params.callId);
        this.respond(conn, NodeToHub, msg.method, msg.id, { ok: true });
        return;
      }
      // RD-05: a desktop hand-off the fake answers the same way. Tests drive it with
      // `hub.desktopHandoff(...)`; the real Hub's owner and expiry rules are tested
      // against the assembled Hub (`packages/hub/src/desktop/help.test.ts`).
      case "desktophelp.open": {
        const helpId = newId("desktopHelp");
        this.desktopHelps.set(msg.params.callId, helpId);
        this.respond(conn, NodeToHub, msg.method, msg.id, {
          helpId,
          expiresAt: this.now() + 10 * 60_000,
        });
        return;
      }
      case "desktophelp.closed": {
        this.desktopHelps.delete(msg.params.callId);
        this.respond(conn, NodeToHub, msg.method, msg.id, { ok: true });
        return;
      }
      case "takeover.frame":
        // Live only: a fake hub keeps nothing, as the real one must not.
        return;
      case "attachment.put": {
        // U-23: mint an id on the first chunk and echo it back on the rest, as the Hub does.
        // `received` grows with each chunk, so a node test can rely on it (U-23 review 14).
        const id = msg.params.id ?? newId("attachment");
        const received =
          (this.attachmentBytes.get(id) ?? 0) +
          Buffer.from(msg.params.data, "base64").length;
        this.attachmentBytes.set(id, received);
        this.respond(conn, NodeToHub, msg.method, msg.id, { id, received });
        return;
      }
      case "tool.result": {
        const p = msg.params;
        const call = this.activeCalls.get(p.callId);
        // Only the connection the call went to may answer it. Duplicates and late results
        // for closed calls are acked and dropped.
        if (call && call.conn === conn) {
          call.settle({
            status: p.status,
            output: p.output,
            truncated: p.truncated,
            ...(p.exitCode !== undefined ? { exitCode: p.exitCode } : {}),
            ...(p.error ? { error: p.error } : {}),
            // U-23: the node's images travel as typed references, as they do on the real Hub.
            ...(p.attachments && p.attachments.length > 0
              ? { attachments: [...p.attachments] }
              : {}),
          });
        }
        this.respond(conn, NodeToHub, msg.method, msg.id, { ok: true });
        return;
      }
      case "ping":
        this.respond(conn, NodeToHub, msg.method, msg.id, {
          t: msg.params.t ?? this.now(),
        });
        return;
    }
  }

  /** The device whose known hostname matches, else the first one with no node connected. */
  private resolveDevice(info: DeviceInfo): Device | undefined {
    // A paired device never authenticates by token again (PR-05: no downgrade).
    const candidates = this.devices.filter(
      (d) => !this.deviceKeys.has(d.id) && !this.revoked.has(d.id),
    );
    return (
      candidates.find((d) => d.info?.hostname === info.hostname) ??
      candidates.find((d) => !this.nodeByDevice.has(d.id))
    );
  }

  /** Binds an authenticated node to its device; a newer connection replaces an older one. */
  private bindNode(conn: Conn, id: RpcId, device: Device): void {
    this.authenticated(conn);
    conn.deviceId = device.id;
    const previous = this.nodeByDevice.get(device.id);
    this.nodeByDevice.set(device.id, conn);
    if (previous) this.close(previous, CLOSE_POLICY, "replaced");
    this.respond(conn, NodeToHub, "node.auth", id, {
      deviceId: device.id,
      userId: this.user.id,
      deviceName: device.name,
    });
    this.emit({
      type: "device.status",
      data: { deviceId: device.id, status: "online", lastSeenAt: this.now() },
    });
  }

  // ── Joining by sign-in (P-07, H-12) ───────────────────────────────────────────

  /** Join requests still waiting for a decision, oldest first. */
  get pendingJoins(): {
    userCode: UserCode;
    name: string;
    keyFingerprint: string;
  }[] {
    return [...this.joins.values()]
      .filter((j) => j.status === "pending" && this.now() <= j.expiresAt)
      .map((j) => ({
        userCode: j.userCode,
        name: j.name,
        keyFingerprint: j.fingerprint,
      }));
  }

  /**
   * Approves a join request as the fake hub's user, as `device.approve` would. Pass the
   * check code to check it as a real approval does; omit it in tests that don't care.
   */
  async approveDevice(userCode: string, checkCode?: string): Promise<DeviceId> {
    const join = this.liveJoin(userCode);
    if (!join) throw new Error("no such pending join request");
    if (checkCode !== undefined && checkCode !== join.checkCode) {
      throw new Error("check code mismatch");
    }
    return this.approveJoin(join);
  }

  /** Denies a join request, as `device.deny` would. */
  denyDevice(userCode: string): boolean {
    const join = this.liveJoin(userCode);
    if (join) join.status = "denied";
    return join !== undefined;
  }

  /** The devices registered by joining, newest last. */
  get pairedDevices(): Device[] {
    return this.devices.filter((d) => this.deviceKeys.has(d.id));
  }

  /** Revokes a device: its live connection closes and it can't authenticate again (INV-17). */
  revokeDevice(deviceId: DeviceId): void {
    this.revoked.add(deviceId);
    const conn = this.nodeByDevice.get(deviceId);
    if (conn) this.close(conn, CLOSE_POLICY, "revoked");
  }

  /** Deletes a device: closes its live connection, forgets its key, removes it, and emits `device.deleted`. */
  deleteDevice(deviceId: DeviceId): boolean {
    const idx = this.devices.findIndex((d) => d.id === deviceId);
    if (idx < 0) return false;
    this.devices.splice(idx, 1);
    this.deviceKeys.delete(deviceId);
    this.revoked.add(deviceId);
    const conn = this.nodeByDevice.get(deviceId);
    if (conn) this.close(conn, CLOSE_POLICY, "deleted");
    this.emit({ type: "device.deleted", data: { deviceId } });
    return true;
  }

  private liveJoin(userCode: string): JoinRequest | undefined {
    const join = this.joins.get(userCode);
    if (join?.status !== "pending" || this.now() > join.expiresAt) {
      return undefined;
    }
    return join;
  }

  /**
   * Expired requests go, and so do decided ones whose node already heard the answer: join
   * state is unauthenticated and must not grow without bound (P-07 review M2).
   */
  private purgeJoins(): void {
    const t = this.now();
    for (const [code, join] of this.joins) {
      if (t > join.expiresAt) this.joins.delete(code);
    }
  }

  private newUserCode(): UserCode {
    // Rejection sampling: 256 isn't a multiple of 20, so `b % 20` would favour some letters.
    const limit = 256 - (256 % USER_CODE_ALPHABET.length);
    for (;;) {
      const chars: string[] = [];
      while (chars.length < 8) {
        for (const b of crypto.getRandomValues(new Uint8Array(16))) {
          if (b < limit && chars.length < 8) {
            chars.push(
              USER_CODE_ALPHABET[b % USER_CODE_ALPHABET.length] ?? "B",
            );
          }
        }
      }
      const code =
        `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}` as UserCode;
      if (!this.joins.has(code)) return code;
    }
  }

  private async deviceRegister(
    conn: Conn,
    id: RpcId,
    p: ParamsOf<typeof NodeToHub, "device.register">,
  ): Promise<void> {
    if (!publicKeyBytes(p.publicKey) || !conn.nonce) {
      this.refuse(
        conn,
        id,
        new RpcError(ErrorCode.InvalidParams, "unusable public key"),
      );
      return;
    }
    const valid = await verify(
      p.publicKey,
      deviceRegisterSigningInput({
        hubNonce: conn.nonce,
        nodeNonce: p.nodeNonce,
        hubKeyId: this.hubKeyId,
        publicKey: p.publicKey,
        name: p.name,
      }),
      p.sig,
    );
    if (conn.closed) return;
    if (!valid) {
      this.refuse(
        conn,
        id,
        new RpcError(ErrorCode.Unauthenticated, "invalid signature"),
      );
      return;
    }
    const fingerprint = await keyFingerprint(p.publicKey);
    if (conn.closed) return;
    if (!fingerprint) {
      this.refuse(
        conn,
        id,
        new RpcError(ErrorCode.InvalidParams, "unusable public key"),
      );
      return;
    }
    this.purgeJoins();
    // One request per key: a node that registers again replaces its earlier request.
    for (const [code, other] of this.joins) {
      if (other.publicKey === p.publicKey) this.joins.delete(code);
    }
    const pending = [...this.joins.values()].filter(
      (j) => j.status === "pending",
    ).length;
    if (pending >= this.maxPendingJoins) {
      this.refuse(
        conn,
        id,
        new RpcError(ErrorCode.RateLimited, "too many devices are joining"),
      );
      return;
    }
    const checkCode = await deviceCheckCode(p.publicKey);
    if (conn.closed) return;
    const requestedAt = this.now();
    const join: JoinRequest = {
      userCode: this.newUserCode(),
      publicKey: p.publicKey,
      fingerprint,
      checkCode,
      lastPollAt: undefined,
      name: p.name,
      deviceInfo: conn.deviceInfo,
      requestedAt,
      expiresAt: requestedAt + JOIN_TTL_MS,
      status: "pending",
      approved: undefined,
    };
    this.joins.set(join.userCode, join);
    conn.joining = join.userCode;
    this.respond(conn, NodeToHub, "device.register", id, {
      userCode: join.userCode,
      verificationUri: `http://127.0.0.1:${this.port}/device`,
      expiresAt: join.expiresAt,
      intervalMs: this.devicePollIntervalMs,
      hub: {
        name: this.hubName,
        publicKey: this.hubPublicKey,
        keyId: this.hubKeyId,
      },
    });
  }

  private async devicePoll(
    conn: Conn,
    id: RpcId,
    p: ParamsOf<typeof NodeToHub, "device.poll">,
  ): Promise<void> {
    let join: JoinRequest | undefined;
    if (p.proof) {
      // From a fresh connection: the node proves it holds the key it registered, for this
      // connection's nonce, so a captured proof is no good anywhere else.
      const proof = p.proof;
      const valid =
        conn.nonce !== undefined &&
        (await verify(
          proof.publicKey,
          devicePollSigningInput({
            hubNonce: conn.nonce,
            nodeNonce: proof.nodeNonce,
            hubKeyId: this.hubKeyId,
            publicKey: proof.publicKey,
          }),
          proof.sig,
        ));
      if (conn.closed) return;
      if (!valid) {
        this.refuse(
          conn,
          id,
          new RpcError(ErrorCode.Unauthenticated, "invalid signature"),
        );
        return;
      }
      join = [...this.joins.values()].find(
        (j) => j.publicKey === proof.publicKey,
      );
    } else {
      join = conn.joining ? this.joins.get(conn.joining) : undefined;
    }
    if (!join) {
      this.refuse(
        conn,
        id,
        new RpcError(ErrorCode.NotFound, "no such join request"),
      );
      return;
    }
    const t = this.now();
    if (
      join.lastPollAt !== undefined &&
      t - join.lastPollAt < this.devicePollIntervalMs
    ) {
      this.refuse(conn, id, new RpcError(ErrorCode.RateLimited, "slow down"));
      return;
    }
    join.lastPollAt = t;
    if (join.status === "approved" && join.approved) {
      // Handed over once: the request is done with.
      this.joins.delete(join.userCode);
      this.respond(conn, NodeToHub, "device.poll", id, {
        status: "approved",
        ...join.approved,
      });
      return;
    }
    if (join.status === "denied") {
      this.joins.delete(join.userCode);
      this.respond(conn, NodeToHub, "device.poll", id, { status: "denied" });
      return;
    }
    if (t > join.expiresAt) {
      this.joins.delete(join.userCode);
      this.respond(conn, NodeToHub, "device.poll", id, { status: "expired" });
      return;
    }
    this.respond(conn, NodeToHub, "device.poll", id, {
      status: "pending",
      expiresAt: join.expiresAt,
    });
  }

  /** Registers the device with a signed certificate; the next poll hands it over. */
  private async approveJoin(
    join: JoinRequest,
    name?: string,
  ): Promise<DeviceId> {
    join.status = "approved";
    const issuedAt = this.now();
    const deviceId = newId("device");
    const unsigned = {
      v: 0 as const,
      serial: newId("device").slice(4),
      deviceId,
      userId: this.user.id,
      publicKey: join.publicKey,
      hubKeyId: this.hubKeyId,
      issuedAt,
    };
    const certificate = {
      ...unsigned,
      sig: await sign(
        this.hubPrivateKey,
        deviceCertificateSigningInput(unsigned),
      ),
    };
    const device: Device = {
      id: deviceId,
      userId: this.user.id,
      name: name ?? (join.name || "new device"),
      kind: "desktop",
      ...(join.deviceInfo ? { info: join.deviceInfo } : {}),
      status: "offline",
      sharedWith: [],
      policy: defaultDevicePolicy(),
      createdAt: issuedAt,
      publicKey: join.publicKey,
      certSerial: unsigned.serial,
    };
    this.devices.push(device);
    this.deviceKeys.set(deviceId, join.publicKey);
    join.approved = {
      deviceId,
      userId: this.user.id,
      deviceName: device.name,
      certificate,
    };
    this.emit({ type: "device.updated", data: { device } });
    return deviceId;
  }

  private authBySignature(
    conn: Conn,
    id: RpcId,
    p: Extract<
      ParamsOf<typeof NodeToHub, "node.auth">,
      { method: "device-sig" }
    >,
  ): void {
    conn.stage = "authing";
    const deny = () =>
      this.refuse(
        conn,
        id,
        new RpcError(ErrorCode.Unauthenticated, "invalid signature"),
      );
    const key = this.deviceKeys.get(p.deviceId);
    const device = this.devices.find((d) => d.id === p.deviceId);
    const hubNonce = conn.nonce;
    if (!key || !device || !hubNonce || this.revoked.has(p.deviceId)) {
      deny();
      return;
    }
    const input = nodeAuthSigningInput({
      hubNonce,
      nodeNonce: p.nodeNonce,
      hubKeyId: this.hubKeyId,
      deviceId: p.deviceId,
      protocolVersion: PROTOCOL_VERSION,
    });
    Promise.all([
      verify(key, input, p.sig),
      deriveSessionId(hubNonce, p.nodeNonce),
    ])
      .then(([valid, sessionId]) => {
        if (conn.closed) return;
        // Revoked while the signature was being checked: still refused.
        if (!valid || this.revoked.has(p.deviceId)) return deny();
        conn.sessionId = sessionId;
        this.bindNode(conn, id, device);
      })
      .catch((e) => this.refuse(conn, id, internal(e)));
  }

  // ── Waiting (for tests) ───────────────────────────────────────────────────────

  /**
   * Resolves with the first call a peer sent (already received, or arriving later) that
   * matches. Call `clearReceived()` first to wait for a *new* one.
   */
  waitForCall(
    method: string,
    options: {
      role?: PeerRole;
      where?: (call: ReceivedCall) => boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<ReceivedCall> {
    return this.until(
      `a ${method} call`,
      () =>
        this.received.find(
          (c) =>
            c.method === method &&
            (!options.role || c.role === options.role) &&
            (!options.where || options.where(c)),
        ),
      options.timeoutMs ?? 5000,
    );
  }

  /** Resolves once a node has authenticated (as `deviceId`, if given). */
  waitForNode(deviceId?: DeviceId, timeoutMs = 5000): Promise<DeviceId> {
    return this.until(
      "a node to connect",
      () =>
        deviceId
          ? this.nodeByDevice.has(deviceId)
            ? deviceId
            : undefined
          : this.nodeByDevice.keys().next().value,
      timeoutMs,
    );
  }

  clearReceived(): void {
    this.received.length = 0;
  }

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
            `FakeHub: timed out after ${timeoutMs}ms waiting for ${what}`,
          ),
        );
      }, timeoutMs);
      if (!attempt()) this.waiters.add(attempt);
    });
  }
}
