import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import {
  type Attachment,
  AttachmentMediaType,
  type AttachmentPutParams,
  type AttachmentPutResult,
  type BrowserHelpId,
  CONFINABLE_TOOLS,
  type DesktopBoxId,
  type DesktopHelpId,
  type DeviceId,
  ErrorCode,
  LIMITS,
  MAX_ATTACHMENTS,
  maskSecret,
  type Platform,
  type Risk,
  RpcError,
  type TakeoverOutcome,
  type ToolCallId,
  type ToolCallParams,
  type ToolProgressParams,
  type ToolResultParams,
  ToolResultStatus,
} from "@bokybot/protocol";
import type { ZodError } from "zod";
import type { AuditEntry, AuditSink } from "./audit.ts";
import type { DesktopHandoff } from "./desktop-box/handoff.ts";
import {
  createDesktopHandoff,
  type DesktopHandoffLink,
} from "./desktop-box/handoff.ts";
import type { Logger } from "./log.ts";
import {
  createPersonSession,
  type PersonLink,
  type PersonSession,
} from "./person.ts";
import { checkPolicy, DEFAULT_POLICY, type NodePolicy } from "./policy.ts";
import {
  createRedactor,
  type MergedRedactor,
  type Redactor,
} from "./redact.ts";
import type {
  ProgressStream,
  ToolContext,
  ToolImage,
  ToolOutput,
  ToolRegistry,
} from "./registry.ts";

/*
 * Tool-call lifecycle on the node (docs/protocol.md, "Hub <-> Node"). This file is where the
 * node-side rules live, so a security review reads one place:
 *
 *   accept()   refuses a call that is for another device (WrongDevice), expired, replayed
 *              or already running (Conflict), for a tool we don't have (UnknownTool), has
 *              invalid arguments (InvalidParams, never echoing values) or would exceed the
 *              concurrency bound (RateLimited). Nothing runs before all of that passed.
 *   start()    runs the handler (after the caller has replied `accepted`), enforcing
 *              `timeoutMs`, streaming `tool.progress` and building the authoritative result.
 *   cancel()   idempotent; the call still ends with a `cancelled` (or `timeout`) result.
 *   outbox     results stay until the Hub acks them, and are resent after a reconnect.
 */

export type CancelReason = "user" | "run_cancelled" | "timeout" | "shutdown";

export interface CallsOptions {
  /** Calls running at once. Further calls are refused with RateLimited. Default 8. */
  maxConcurrentCalls: number;
  /** Tolerated clock difference with the Hub for `expiresAt`. Protocol: 5 minutes. */
  clockSkewMs: number;
  /** How long a handler gets to return after it was aborted before the result is sent without its output. Default 3 s. */
  abortGraceMs: number;
  /** Progress is coalesced for this long before it is sent. Default 25 ms. */
  progressFlushMs: number;
  /** Retry delay for a result that couldn't be delivered on a live connection. Default 5 s. */
  resultRetryMs: number;
  /** Unacknowledged results kept; the oldest is dropped past this. Default 256. */
  maxPendingResults: number;
  /** callIds remembered for replay protection (entries also expire with the call). Default 10 000. */
  maxSeenCalls: number;
  /** The local policy floor, checked before every call (SEC-27, gap G1). */
  policy?: NodePolicy | undefined;
  /** The local append-only audit log: one entry per decision and per result (SEC-27). */
  audit?: AuditSink | undefined;
}

export const DEFAULT_CALLS: CallsOptions = {
  maxConcurrentCalls: 8,
  clockSkewMs: 5 * 60_000,
  abortGraceMs: 3000,
  progressFlushMs: 25,
  resultRetryMs: 5000,
  maxPendingResults: 256,
  maxSeenCalls: 10_000,
};

/** The live connection, as the call manager sees it. */
export interface CallLink {
  /** Sends a `tool.progress`. False if it couldn't be sent (best effort). */
  progress(params: ToolProgressParams): boolean;
  /** Sends a `tool.result` request. Resolves when the Hub acknowledged it. */
  result(params: ToolResultParams): Promise<void>;
  /**
   * Sends one `attachment.put` chunk (U-23) and resolves with the Hub's answer. Rejects
   * (usually an `RpcError`) when the Hub refused it, in which case the image is dropped.
   */
  putAttachment(params: AttachmentPutParams): Promise<AttachmentPutResult>;
  /** RD-01: asks the Hub for the bot's owner to take this call's page over. */
  takeoverOpen(params: {
    callId: ToolCallId;
    reason: string;
    host: string;
  }): Promise<{ helpId: BrowserHelpId; expiresAt: number }>;
  /** RD-01: one screencast frame, best effort. False if it could not be sent. */
  takeoverFrame(params: {
    callId: ToolCallId;
    helpId: BrowserHelpId;
    seq: number;
    data: string;
    width: number;
    height: number;
  }): boolean;
  /** RD-01: the page wait ended; the Hub resolves the card and the tool result follows. */
  takeoverClosed(params: {
    callId: ToolCallId;
    helpId: BrowserHelpId;
    outcome: TakeoverOutcome;
  }): Promise<void>;
  /**
   * RD-05: asks the Hub for its owner to take this call's desktop box over, naming the
   * box the card opens.
   */
  desktopHelpOpen(params: {
    callId: ToolCallId;
    boxId: DesktopBoxId;
    reason: string;
  }): Promise<{ helpId: DesktopHelpId; expiresAt: number }>;
  /** RD-05: the box wait ended; the Hub resolves the card and the tool result follows. */
  desktopHelpClosed(params: {
    callId: ToolCallId;
    helpId: DesktopHelpId;
    outcome: TakeoverOutcome;
  }): Promise<void>;
}

/** A handler's image file, read in full (bounded by `LIMITS.attachmentBytes`) and chunked. */
async function uploadImage(
  link: CallLink,
  callId: ToolCallId,
  image: ToolImage,
): Promise<Attachment | null> {
  const info = await stat(image.path);
  if (!info.isFile() || info.size <= 0 || info.size > LIMITS.attachmentBytes) {
    return null;
  }
  const bytes = await readFile(image.path);
  if (bytes.length === 0 || bytes.length > LIMITS.attachmentBytes) return null;
  const name = image.name ?? basename(image.path);
  const chunkBytes = LIMITS.attachmentChunkBytes;
  const total = Math.max(1, Math.ceil(bytes.length / chunkBytes));
  let id: Attachment["id"] | undefined;
  for (let chunk = 0; chunk < total; chunk++) {
    const slice = bytes.subarray(chunk * chunkBytes, (chunk + 1) * chunkBytes);
    const request: AttachmentPutParams = {
      callId,
      chunk,
      data: slice.toString("base64"),
      last: chunk === total - 1,
      ...(chunk === 0
        ? { mediaType: image.mediaType, size: bytes.length, name }
        : {}),
      ...(id !== undefined ? { id } : {}),
    };
    const answer = await link.putAttachment(request);
    id = answer.id;
  }
  if (id === undefined) return null;
  return { id, mediaType: image.mediaType, size: bytes.length, name };
}

interface RunningCall {
  params: ToolCallParams;
  /**
   * The tool's own declared risk, kept so the completion audit records what actually
   * ran, not the Hub's claim (SEC-27 review: a compromised Hub must not be able to
   * relabel a call after the floor let it through).
   */
  declaredRisk: Risk;
  args: unknown;
  handler: (
    args: unknown,
    ctx: ToolContext,
  ) => ToolOutput | Promise<ToolOutput>;
  controller: AbortController;
  pump: ProgressPump;
  /** RD-01: this call's handover of the browser page to its owner, if it asked for one. */
  person: PersonSession;
  /** RD-05: this call's hand-off of the desktop box to its owner, if it asked for one. */
  desktop: DesktopHandoff;
  cancelReason: CancelReason | undefined;
  timedOut: boolean;
  done: Promise<void>;
  finish: () => void;
}

interface OutboxEntry {
  params: ToolResultParams;
  sending: boolean;
}

/** Errors worth retrying; anything else from the Hub means the result is not wanted. */
const RETRYABLE: ReadonlySet<number> = new Set([
  ErrorCode.Internal,
  ErrorCode.RateLimited,
]);

// ── Helpers ─────────────────────────────────────────────────────────────────────

/** Issue paths and messages only: never the offending input, which may hold a secret. */
function summarize(error: ZodError): { path: string; message: string }[] {
  return error.issues.slice(0, 10).map((i) => ({
    path: i.path.map(String).join("."),
    // zod names the unexpected keys it found in the input, which is input echoed back.
    message: (i.code === "unrecognized_keys"
      ? "unrecognized key"
      : i.message
    ).slice(0, 200),
  }));
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

/** `s` cut to `max` UTF-16 units without leaving half a surrogate pair at the end. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  const end = isHighSurrogate(s.charCodeAt(max - 1)) ? max - 1 : max;
  return s.slice(0, end);
}

function* split(s: string, max: number): Generator<string> {
  let i = 0;
  while (i < s.length) {
    let end = Math.min(i + max, s.length);
    if (end < s.length && isHighSurrogate(s.charCodeAt(end - 1))) end--;
    yield s.slice(i, end);
    i = end;
  }
}

/** Turns whatever a handler returned into a well-formed `ToolOutput`. */
function normalizeOutput(value: unknown): ToolOutput {
  const bad = (): ToolOutput => ({
    status: "error",
    output: "",
    error: {
      code: "invalid_tool_output",
      message: "the tool returned a malformed result",
    },
  });
  if (value === null || typeof value !== "object") return bad();
  const v = value as Record<string, unknown>;
  const status = ToolResultStatus.safeParse(v.status);
  if (!status.success || typeof v.output !== "string") return bad();
  const out: ToolOutput = { status: status.data, output: v.output };
  if (typeof v.exitCode === "number" && Number.isSafeInteger(v.exitCode)) {
    out.exitCode = v.exitCode;
  }
  if (v.truncated === true) out.truncated = true;
  const e = v.error;
  if (e !== null && typeof e === "object") {
    const { code, message } = e as Record<string, unknown>;
    if (typeof code === "string" && typeof message === "string") {
      out.error = { code: cut(code, 64), message: cut(message, 4000) };
    }
  }
  // The images a handler says it wrote: only paths to allowlisted raster files pass.
  if (Array.isArray(v.images)) {
    const images: ToolImage[] = [];
    for (const raw of v.images.slice(0, MAX_ATTACHMENTS)) {
      if (raw === null || typeof raw !== "object") continue;
      const { path, mediaType, name } = raw as Record<string, unknown>;
      if (typeof path !== "string" || path.length === 0) continue;
      const media = AttachmentMediaType.safeParse(mediaType);
      if (!media.success) continue;
      images.push({
        path,
        mediaType: media.data,
        ...(typeof name === "string" && name !== "" ? { name } : {}),
      });
    }
    if (images.length > 0) out.images = images;
  }
  return out;
}

// ── Progress ────────────────────────────────────────────────────────────────────

/**
 * Coalesces a call's progress into chunks, numbers them, and enforces the per-call cap.
 * Coalescing bounds the frame rate no matter how often a handler writes.
 */
class ProgressPump {
  private chunk = 0;
  private bytes = 0;
  private pending: { stream: ProgressStream; data: string }[] = [];
  private pendingLength = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  /** True once something was dropped because of the per-call cap. */
  capped = false;
  /**
   * One redactor over the merged release order, not one per stream (SEC-13/RT-02):
   * a secret can be made to straddle stdout and stderr (`echo -n half1; echo -n half2
   * >&2`), and per-stream hold-back released exactly that. Holding back across streams
   * also keeps the output in the order it was written, which is what the per-stream
   * carry release used to do by hand.
   */
  private readonly merged: MergedRedactor;

  constructor(
    private readonly callId: ToolCallId,
    private readonly send: (params: ToolProgressParams) => boolean,
    private readonly flushMs: number,
    redactor: Redactor,
  ) {
    this.merged = redactor.merged();
  }

  push(stream: ProgressStream, raw: string): void {
    if (this.closed || this.capped || typeof raw !== "string") return;
    for (const released of this.merged.push([{ stream, text: raw }])) {
      this.enqueue(progressStream(released.stream), released.text);
    }
  }

  private enqueue(stream: ProgressStream, data: string): void {
    if (data.length === 0) return;
    const last = this.pending.at(-1);
    if (last && last.stream === stream) last.data += data;
    else this.pending.push({ stream, data });
    this.pendingLength += data.length;
    if (this.pendingLength >= LIMITS.progressChunk) this.flush();
    else if (this.timer === undefined) {
      this.timer = setTimeout(() => this.flush(), this.flushMs);
    }
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const items = this.pending;
    this.pending = [];
    this.pendingLength = 0;
    for (const { stream, data } of items) {
      for (const piece of split(data, LIMITS.progressChunk)) {
        const size = Buffer.byteLength(piece);
        if (this.bytes + size > LIMITS.progressBytesPerCall) {
          this.capped = true;
          return;
        }
        this.bytes += size;
        this.send({
          callId: this.callId,
          chunk: this.chunk++,
          stream,
          data: piece,
        });
      }
    }
  }

  /** Sends what is buffered; later pushes are ignored. */
  close(): void {
    if (!this.closed && !this.capped) {
      for (const released of this.merged.end()) {
        this.enqueue(progressStream(released.stream), released.text);
      }
    }
    this.flush();
    this.closed = true;
  }
}

/**
 * A redactor label back to the protocol's stream names. Anything that isn't one of the
 * two real output streams is stdout: a progress frame's label is a hint, so the fallback
 * is safe, and it keeps the redactor free of protocol types.
 */
function progressStream(value: string): ProgressStream {
  return value === "stderr" || value === "status" ? value : "stdout";
}

// ── The call manager ────────────────────────────────────────────────────────────

/** OB-95: only these host-mode tools ever receive the out-of-band run-scoped sudo secret. */
const SUDO_SECRET_TOOLS = new Set([
  "shell",
  "terminal_open",
  "terminal_send",
  "terminal_read",
]);

export class CallManager {
  private link: CallLink | undefined;
  private closing = false;
  private readonly running = new Map<ToolCallId, RunningCall>();
  /** callId -> when it may be forgotten (the call is refused as expired from then on). */
  private readonly seen = new Map<ToolCallId, number>();
  private readonly outbox = new Map<ToolCallId, OutboxEntry>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly registry: ToolRegistry,
    private readonly platform: () => Platform | undefined,
    private readonly log: Logger,
    private readonly options: CallsOptions = DEFAULT_CALLS,
    private readonly now: () => number = Date.now,
    /** Removes the node's own secrets from every tool's output (`redact.ts`). */
    private readonly redactor: Redactor = createRedactor([]),
  ) {}

  get runningCount(): number {
    return this.running.size;
  }

  get unackedCount(): number {
    return this.outbox.size;
  }

  /** Attaches the live connection (and resends unacknowledged results), or detaches it. */
  setLink(link: CallLink | undefined): void {
    this.link = link;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (link) this.flush();
  }

  /** Sends every unacknowledged result that isn't already in flight. */
  flush(): void {
    for (const entry of this.outbox.values()) this.send(entry);
  }

  /**
   * Checks a `tool.call` against every node-side rule and, if it passes, registers it.
   * Throws an `RpcError` to send back as the error response. The caller must reply
   * `{ accepted: true }` and only then call `start()` on the result.
   */
  accept(
    params: ToolCallParams,
    ownDeviceId: DeviceId | undefined,
  ): { start(): void } {
    if (this.closing) {
      throw new RpcError(ErrorCode.Internal, "the node is shutting down");
    }
    // INV-01: a second check behind the Hub's router.
    if (ownDeviceId === undefined || params.deviceId !== ownDeviceId) {
      throw new RpcError(
        ErrorCode.WrongDevice,
        "tool call is addressed to another device",
      );
    }
    const now = this.now();
    if (now > params.expiresAt + this.options.clockSkewMs) {
      throw new RpcError(ErrorCode.InvalidRequest, "tool call expired");
    }
    this.forgetExpired(now);
    if (this.running.has(params.callId)) {
      throw new RpcError(ErrorCode.Conflict, "callId is already running");
    }
    if (this.seen.has(params.callId)) {
      throw new RpcError(ErrorCode.Conflict, "callId was already used");
    }

    const platform = this.platform();
    const tool = platform && this.registry.find(params.tool, platform);
    if (!tool) throw new RpcError(ErrorCode.UnknownTool, "unknown tool");

    // SB-03b: a confined call may only run a tool that honours the confinement (the
    // container `sandbox` and the `files_*` tools, `CONFINABLE_TOOLS`). Every other tool
    // (`shell`, `coding_cli`, `browser`, the GUI tools, an MCP server) runs as the node's
    // own user on the host, so it is refused here rather than reach past the confinement
    // the Hub asked for.
    if (params.sandbox && !CONFINABLE_TOOLS.has(params.tool)) {
      this.audit({
        callId: params.callId,
        tool: params.tool,
        deviceId: params.deviceId,
        risk: tool.def.spec.risk,
        decision: "deny",
        reason: "sandbox_confined",
      });
      this.remember(params.callId, params.expiresAt + this.options.clockSkewMs);
      throw new RpcError(
        ErrorCode.Forbidden,
        "refused: this tool cannot run in a confined call",
      );
    }

    // The local policy floor (SEC-27, gap G1): the tool's own declared risk, not the
    // Hub's claim, so a compromised Hub can't relabel a destructive tool as a read.
    const floor = checkPolicy(
      this.options.policy ?? DEFAULT_POLICY,
      params.tool,
      tool.def.spec.risk,
    );
    if (!floor.allow) {
      this.audit({
        callId: params.callId,
        tool: params.tool,
        deviceId: params.deviceId,
        risk: tool.def.spec.risk,
        decision: "deny",
        reason: floor.reason,
      });
      // A refused callId is used up too, so a replay of it is a Conflict, not another
      // deny line: a hostile Hub can't pad the log with one call (SEC-27 review).
      this.remember(params.callId, params.expiresAt + this.options.clockSkewMs);
      throw new RpcError(
        ErrorCode.Forbidden,
        "refused by this device's local policy",
      );
    }

    const parsed = tool.def.params.safeParse(params.args);
    if (!parsed.success) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "invalid params",
        summarize(parsed.error),
      );
    }
    if (this.running.size >= this.options.maxConcurrentCalls) {
      throw new RpcError(
        ErrorCode.RateLimited,
        "too many concurrent tool calls",
      );
    }

    this.audit({
      callId: params.callId,
      tool: params.tool,
      deviceId: params.deviceId,
      risk: tool.def.spec.risk,
      decision: "allow",
    });
    this.remember(params.callId, params.expiresAt + this.options.clockSkewMs);
    let finish = () => {};
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const call: RunningCall = {
      params,
      declaredRisk: tool.def.spec.risk,
      args: parsed.data,
      handler: tool.handler,
      controller: new AbortController(),
      pump: new ProgressPump(
        params.callId,
        (p) => this.link?.progress(p) ?? false,
        this.options.progressFlushMs,
        this.redactor,
      ),
      // RD-01: one handover slot per call, whether the tool uses it or not. It resolves
      // the link per send, so a reconnect mid-session does not strand it.
      person: createPersonSession({
        callId: params.callId,
        link: () => this.personLink(),
      }),
      // RD-05: one desktop hand-off slot per call, same rule as the browser's above.
      desktop: createDesktopHandoff({
        callId: params.callId,
        link: () => this.desktopLink(),
      }),
      cancelReason: undefined,
      timedOut: false,
      done,
      finish,
    };
    this.running.set(params.callId, call);
    return { start: () => void this.run(call) };
  }

  /**
   * RD-01: the handover slot of a running call, for the Hub's `takeover.*` messages. Only a
   * call that is still running has one, so a late message for a finished call is dropped.
   */
  takeover(callId: ToolCallId): PersonSession | undefined {
    return this.running.get(callId)?.person;
  }

  /**
   * RD-05: the desktop hand-off slot of a running call, for the Hub's `desktophelp.finish`.
   * Same rule as `takeover`: only a still-running call has one.
   */
  desktopHelp(callId: ToolCallId): DesktopHandoff | undefined {
    return this.running.get(callId)?.desktop;
  }

  /** Stops a running call. True if there was one (it then still reports a result). */
  cancel(callId: ToolCallId, reason?: CancelReason): boolean {
    const call = this.running.get(callId);
    if (!call) return false;
    this.abort(call, reason);
    return true;
  }

  /**
   * Refuses new calls, aborts the running ones and gives them (and the delivery of their
   * results) until `graceMs` to finish.
   */
  async shutdown(graceMs: number): Promise<void> {
    this.closing = true;
    const calls = [...this.running.values()];
    for (const call of calls) this.abort(call, "shutdown");
    const deadline = Date.now() + graceMs;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const graceOver = new Promise((resolve) => {
      graceTimer = setTimeout(resolve, graceMs);
    });
    await Promise.race([Promise.all(calls.map((c) => c.done)), graceOver]);
    clearTimeout(graceTimer);
    // Wait for the Hub to acknowledge the results of the calls we just stopped. Older
    // unacknowledged results were already retried; they don't hold up shutdown.
    const stopped = calls.map((c) => c.params.callId);
    while (
      this.link &&
      stopped.some((id) => this.outbox.has(id)) &&
      Date.now() < deadline
    ) {
      await sleep(10);
    }
    clearTimeout(this.retryTimer);
  }

  // ── internals ─────────────────────────────────────────────────────────────────

  private abort(call: RunningCall, reason: CancelReason | undefined): void {
    call.cancelReason ??= reason;
    call.controller.abort();
  }

  /**
   * RD-01: the person session's view of the live link. Null before the first connection (or
   * after the last), which makes `open` and frames fail closed.
   */
  private personLink(): PersonLink | undefined {
    const link = this.link;
    if (!link) return undefined;
    return {
      open: (params) => link.takeoverOpen(params),
      frame: (params) => link.takeoverFrame(params),
      closed: (params) => link.takeoverClosed(params),
    };
  }

  /**
   * RD-05: the desktop hand-off's view of the live link. Null before the first
   * connection (or after the last), which makes `open` fail closed.
   */
  private desktopLink(): DesktopHandoffLink | undefined {
    const link = this.link;
    if (!link) return undefined;
    return {
      open: (params) => link.desktopHelpOpen(params),
      closed: (params) => link.desktopHelpClosed(params),
    };
  }

  /** Appends one entry to the local audit log, stamped from the injected clock. */
  private audit(entry: Omit<AuditEntry, "v" | "t">): void {
    this.options.audit?.record({
      v: 0,
      t: new Date(this.now()).toISOString(),
      ...entry,
    });
  }

  private remember(callId: ToolCallId, forgetAfter: number): void {
    this.seen.set(callId, forgetAfter);
    // Hard bound for a Hub that sends far-future deadlines: forget the oldest first.
    while (this.seen.size > this.options.maxSeenCalls) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  /** Forgetting an expired callId loses nothing: the call is refused as expired anyway. */
  private forgetExpired(now: number): void {
    for (const [callId, forgetAfter] of this.seen) {
      if (forgetAfter < now) this.seen.delete(callId);
    }
  }

  private async run(call: RunningCall): Promise<void> {
    const { params } = call;
    const startedAt = performance.now();
    try {
      let outcome: ToolOutput | undefined;
      if (!call.controller.signal.aborted) {
        const timer = setTimeout(() => {
          call.timedOut = true;
          this.abort(call, "timeout");
        }, params.timeoutMs);
        try {
          outcome = await this.invoke(call);
        } finally {
          clearTimeout(timer);
        }
      }
      // Upload any images the tool wrote before reporting the result, so the ids exist for
      // the references in it (U-23). A failed upload drops that image, never the result.
      const attachments =
        outcome?.images && !call.controller.signal.aborted
          ? await this.uploadImages(call, outcome.images)
          : [];
      const result = this.buildResult(
        call,
        outcome,
        performance.now() - startedAt,
        attachments,
      );
      call.pump.close();
      this.running.delete(params.callId);
      this.audit({
        callId: params.callId,
        tool: params.tool,
        deviceId: params.deviceId,
        // The tool's declared risk, not the Hub's claim: the entry must say what
        // actually ran (SEC-27 review).
        risk: call.declaredRisk,
        decision: "allow",
        status: result.status,
        ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
        durationMs: result.durationMs,
      });
      this.enqueue(result);
    } catch (e) {
      // A bug in the bookkeeping must not leave the call hanging on the Hub.
      this.log.error("failed to complete a tool call", {
        callId: params.callId,
        error: e instanceof Error ? e.name : typeof e,
      });
      call.pump.close();
      this.running.delete(params.callId);
      this.audit({
        callId: params.callId,
        tool: params.tool,
        deviceId: params.deviceId,
        risk: call.declaredRisk,
        decision: "allow",
        status: "error",
      });
      this.enqueue({
        callId: params.callId,
        status: "error",
        output: "",
        truncated: false,
        error: {
          code: "internal_error",
          message: "the node failed to complete the call",
        },
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      });
    } finally {
      // RD-01: a handover that is still open when the call ends (a timeout, a cancel, an
      // unexpected tool error) is closed here, so the card never outlives its call and
      // frames stop with the page. A session the tool already finished is a no-op. Not
      // awaited: a slow or gone link must not hold the tool result back.
      void call.person.close("expired");
      // RD-05: the same for a desktop hand-off.
      void call.desktop.close("expired");
      call.finish();
    }
  }

  /** Runs the handler. Undefined when it ignored an abort for longer than the grace period. */
  private async invoke(call: RunningCall): Promise<ToolOutput | undefined> {
    const { params, controller } = call;
    // N-10: the bot the call belongs to. A confined call names the same bot in its
    // `sandbox`, so that fills the gap when the Hub sent no `bot` of its own.
    const bot = params.bot ?? params.sandbox?.bot;
    const sudoSecret =
      params.sudo && !params.sandbox && SUDO_SECRET_TOOLS.has(params.tool)
        ? params.sudo.secret
        : undefined;
    const ctx: ToolContext = {
      callId: params.callId,
      deviceId: params.deviceId,
      risk: params.risk,
      ...(params.sandbox ? { sandbox: params.sandbox } : {}),
      ...(bot ? { bot } : {}),
      ...(sudoSecret === undefined ? {} : { sudoSecret }),
      signal: controller.signal,
      person: call.person,
      desktop: call.desktop,
      progress: (stream, data) => call.pump.push(stream, data),
      registerSecret: (value) => this.redactor.register([value]),
      registerDigits: (value) => this.redactor.registerDigits([value]),
    };
    const settled = (async () => call.handler(call.args, ctx))().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const graceExpired = new Promise<"grace">((resolve) => {
      const onAbort = () => {
        graceTimer = setTimeout(
          () => resolve("grace"),
          this.options.abortGraceMs,
        );
      };
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener("abort", onAbort, { once: true });
    });

    const first = await Promise.race([settled, graceExpired]);
    clearTimeout(graceTimer);
    if (first === "grace") {
      this.log.warn(
        "tool handler ignored the abort; reporting without its output",
        {
          tool: params.tool,
          callId: params.callId,
        },
      );
      return undefined;
    }
    if (!first.ok) {
      // Details stay in the local log; the Hub and the model only get a generic error.
      this.log.warn("tool handler threw", {
        tool: params.tool,
        callId: params.callId,
        error:
          first.error instanceof Error ? first.error.name : typeof first.error,
      });
      return {
        status: "error",
        output: "",
        error: {
          code: "handler_error",
          message: "the tool failed unexpectedly",
        },
      };
    }
    return normalizeOutput(first.value);
  }

  /** Uploads the handler's images one by one; a refusal or a read failure drops just that one. */
  private async uploadImages(
    call: RunningCall,
    images: readonly ToolImage[],
  ): Promise<Attachment[]> {
    const link = this.link;
    if (!link) return [];
    const out: Attachment[] = [];
    for (const image of images.slice(0, MAX_ATTACHMENTS)) {
      try {
        const ref = await uploadImage(link, call.params.callId, image);
        if (ref) out.push(ref);
      } catch (e) {
        this.log.warn("could not upload a tool image", {
          callId: call.params.callId,
          tool: call.params.tool,
          error: e instanceof Error ? e.name : typeof e,
        });
      }
    }
    return out;
  }

  private buildResult(
    call: RunningCall,
    outcome: ToolOutput | undefined,
    durationMs: number,
    attachments: readonly Attachment[] = [],
  ): ToolResultParams {
    const { params } = call;
    let status: ToolOutput["status"] = outcome?.status ?? "error";
    let error = outcome?.error;
    if (call.controller.signal.aborted) {
      // Whatever the handler returned after an abort, the call did not complete.
      if (call.timedOut || call.cancelReason === "timeout") {
        status = "timeout";
        error = {
          code: "timeout",
          message: call.timedOut
            ? `the call timed out after ${params.timeoutMs} ms`
            : "the call timed out",
        };
      } else {
        status = "cancelled";
        error = {
          code: "cancelled",
          message: `the call was cancelled (${call.cancelReason ?? "no reason given"})`,
        };
      }
    }

    const sudoSecret = params.sudo?.secret;
    const scrub = (s: string): string => {
      const redacted = this.redactor.redact(s);
      return sudoSecret === undefined
        ? redacted
        : maskSecret(redacted, sudoSecret);
    };
    const full = scrub(outcome?.output ?? "");
    if (error) error = { ...error, message: scrub(error.message) };
    const output = cut(full, LIMITS.toolOutput);
    const result: ToolResultParams = {
      callId: params.callId,
      status,
      output,
      truncated:
        output.length < full.length ||
        outcome?.truncated === true ||
        call.pump.capped,
      durationMs: Math.max(0, Math.round(durationMs)),
    };
    if (outcome?.exitCode !== undefined) result.exitCode = outcome.exitCode;
    if (error) result.error = error;
    if (attachments.length > 0) result.attachments = [...attachments];
    // OB-95: what the call did with the run's sudo password, for the Hub's per-run cap and
    // its drop. Only a call that carried one reports, and only what its tool reported.
    if (sudoSecret !== undefined && outcome?.sudo !== undefined) {
      result.sudo = {
        entered: Math.min(1000, Math.max(0, Math.floor(outcome.sudo.entered))),
        ...(outcome.sudo.drop ? { drop: outcome.sudo.drop } : {}),
      };
    }
    return result;
  }

  private enqueue(params: ToolResultParams): void {
    while (this.outbox.size >= this.options.maxPendingResults) {
      const oldest = this.outbox.keys().next().value;
      if (oldest === undefined) break;
      this.outbox.delete(oldest);
      this.log.warn(
        "too many unacknowledged tool results; dropped the oldest",
        {
          callId: oldest,
        },
      );
    }
    const entry: OutboxEntry = { params, sending: false };
    this.outbox.set(params.callId, entry);
    this.send(entry);
  }

  private send(entry: OutboxEntry): void {
    const link = this.link;
    if (!link || entry.sending) return;
    entry.sending = true;
    const { callId } = entry.params;
    link.result(entry.params).then(
      () => {
        this.outbox.delete(callId);
      },
      (error: unknown) => {
        entry.sending = false;
        if (error instanceof RpcError && !RETRYABLE.has(error.code)) {
          // The Hub understood and refused it (e.g. it closed the call): resending can't help.
          this.log.warn("the Hub rejected a tool result; dropping it", {
            callId,
            code: error.code,
          });
          this.outbox.delete(callId);
          return;
        }
        this.scheduleRetry();
      },
    );
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== undefined || !this.link || this.closing) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.flush();
    }, this.options.resultRetryMs);
  }
}
