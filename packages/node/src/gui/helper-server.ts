/**
 * The GUI helper's server (N-20): the process in the user's desktop session that
 * answers the node's four requests over a local socket.
 *
 * The protocol is the node's (`helper.ts`): one request per connection, one line of
 * newline-delimited JSON each way. The helper is a separate program the node does not
 * control, so it validates every request itself and answers a refusal for anything it
 * does not understand — it never throws a request's own words back.
 *
 * - **One request, one reply.** The node opens a connection per call; the helper reads
 *   one line, answers one line and closes.
 * - **Bounded.** A line longer than the node's own cap is refused rather than buffered.
 * - **Rule-only refusals.** A refusal is one of the codes the node has a message for
 *   (`no_backend`, `no_consent`, `no_window_list`, `display_not_found`, `out_of_bounds`,
 *   `unsupported`); what the desktop said stays in the helper's own log.
 */
import { z } from "zod";
import {
  A11yBoundsSchema,
  type A11yNode,
  MAX_REFS_HARD,
} from "../a11y/index.ts";
import {
  GUI_ARRANGE_STATES,
  GUI_BUTTONS,
  GUI_KEYBOARD_ACTIONS,
  GUI_MOUSE_INJECT_ACTIONS,
  GUI_PACES,
  type GuiArrangeState,
  GuiBatchStepSchema,
  GuiBatchTransformSchema,
  KEY_RE,
  MAX_BATCH_DEADLINE_MS,
  MAX_BATCH_STEPS,
  MAX_COORD,
  MAX_GUI_TYPE_CHARS,
  MAX_HELPER_LINE_BYTES,
  MAX_HELPER_TIMEOUT_MS,
  MAX_HOTKEY_KEYS,
  MAX_LISTED,
  MAX_MOVE_MS,
  MAX_SCROLL,
  MAX_WAIT_TIMEOUT_MS,
  MIN_WAIT_TIMEOUT_MS,
} from "./def.ts";
import { FrameBufferManager } from "./frame-buffer.ts";
import { filterGuiA11yNodes, windowIsProtected } from "./guard.ts";
import { a11yHandleSchema, type GuiWindow } from "./helper.ts";
import type {
  A11yActRequest,
  A11yTreeRequest,
  GuiBackend,
  GuiBackendError,
} from "./helper-backend.ts";
import { GuiBackendError as BackendError } from "./helper-backend.ts";
import { runBatch } from "./helper-batch.ts";
import { OverrideMonitor } from "./override.ts";

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const displaySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
const coordSchema = z.number().int().min(0).max(MAX_COORD);
const scrollSchema = z.number().int().min(-MAX_SCROLL).max(MAX_SCROLL);
const keySchema = z.string().regex(KEY_RE);

/**
 * The requests, as the helper reads them. The caps are the node's own (`def.ts`), so
 * the two sides cannot drift apart: the node validates a call before it is signed, and
 * the helper validates it again, because the helper is a separate program.
 */
const requestSchema = z.discriminatedUnion("op", [
  z.object({
    id: idSchema,
    op: z.literal("screenshot"),
    display: displaySchema.optional(),
  }),
  z.object({
    id: idSchema,
    op: z.literal("mouse"),
    action: z.enum(GUI_MOUSE_INJECT_ACTIONS),
    x: coordSchema.optional(),
    y: coordSchema.optional(),
    toX: coordSchema.optional(),
    toY: coordSchema.optional(),
    dx: scrollSchema.optional(),
    dy: scrollSchema.optional(),
    button: z.enum(GUI_BUTTONS),
    durationMs: z.number().int().min(0).max(MAX_MOVE_MS).optional(),
  }),
  z.object({
    id: idSchema,
    op: z.literal("keyboard"),
    action: z.enum(GUI_KEYBOARD_ACTIONS),
    text: z.string().min(1).max(MAX_GUI_TYPE_CHARS).optional(),
    key: keySchema.optional(),
    keys: z.array(keySchema).min(1).max(MAX_HOTKEY_KEYS).optional(),
  }),
  z.object({ id: idSchema, op: z.literal("windows") }),
  z.object({
    id: idSchema,
    op: z.literal("focus_window"),
    window: displaySchema,
  }),
  z.object({
    id: idSchema,
    op: z.literal("a11y_tree"),
    window: displaySchema.optional(),
    interactiveOnly: z.boolean().optional(),
    maxNodes: z.number().int().min(1).max(MAX_REFS_HARD).optional(),
  }),
  z.object({
    id: idSchema,
    op: z.literal("a11y_act"),
    handle: a11yHandleSchema,
    action: z.enum(["click", "focus", "type", "select"]),
    text: z.string().min(1).max(MAX_GUI_TYPE_CHARS).optional(),
    childIndex: z.number().int().min(0).max(10_000).optional(),
    windowApp: z.string().max(200).optional(),
    windowTitle: z.string().max(400).optional(),
    bounds: A11yBoundsSchema.optional(),
  }),
  z.object({ id: idSchema, op: z.literal("panic") }),
  z.object({ id: idSchema, op: z.literal("resume") }),
  z.object({
    id: idSchema,
    op: z.literal("wait_screen"),
    mode: z.enum(["change", "settle"]),
    display: displaySchema.optional(),
    timeoutMs: z.number().int().min(100).max(15_000).optional(),
    pollMs: z.number().int().min(40).max(500).optional(),
    thresholdPct: z.number().min(0.1).max(50).optional(),
    settleMs: z.number().int().min(100).max(2_000).optional(),
    baselineSeq: z.number().int().min(0).optional(),
  }),
  z.object({
    id: idSchema,
    op: z.literal("preview_frame"),
    sinceSeq: z.number().int().min(0).optional(),
    display: displaySchema.optional(),
    maxWidth: z.number().int().min(240).max(1280).optional(),
    maxBytes: z.number().int().min(16_384).max(393_216).optional(),
  }),
  z.object({ id: idSchema, op: z.literal("preview_stop") }),
  z.object({
    id: idSchema,
    op: z.literal("arrange_window"),
    window: displaySchema,
    state: z.enum(GUI_ARRANGE_STATES),
  }),
  // gui_batch: the caps are the node's own (`def.ts`), and the whole-batch caps
  // (stroke points, typed characters, sleep, Escape gap) are re-checked by `runBatch`.
  z.object({
    id: idSchema,
    op: z.literal("batch"),
    steps: z.array(GuiBatchStepSchema).min(1).max(MAX_BATCH_STEPS),
    pace: z.enum(GUI_PACES).optional(),
    transform: GuiBatchTransformSchema.optional(),
    timeoutMs: z
      .number()
      .int()
      .min(1_000)
      .max(MAX_BATCH_DEADLINE_MS)
      .optional(),
    final: z
      .object({
        wait: z.enum(["none", "change", "settle"]).optional(),
        waitTimeoutMs: z
          .number()
          .int()
          .min(MIN_WAIT_TIMEOUT_MS)
          .max(MAX_WAIT_TIMEOUT_MS)
          .optional(),
        screenshot: z.boolean().optional(),
      })
      .optional(),
  }),
]);

export interface HelperA11yProvider {
  a11yTree(
    request: A11yTreeRequest,
    denyApps?: readonly string[],
  ): Promise<{ available: boolean; nodes: A11yNode[] }>;
  a11yAct(request: A11yActRequest): Promise<void>;
}

export interface HelperServerOptions {
  /** The socket to listen on. The node looks for it at this path. */
  endpoint: string;
  /** The desktop the helper drives. */
  backend: GuiBackend;
  /**
   * How long one request may take. The node gives up first (its own default is 15 s),
   * so this is the backstop for a desktop that never answers.
   */
  timeoutMs?: number;
  /** Shared physical-override and kill-switch monitor. Default: a fresh monitor. */
  override?: OverrideMonitor;
  /** Extra protected apps appended on top of `DEFAULT_DENY_APPS` (SEC-40). */
  denyApps?: readonly string[];
  /** Optional accessibility provider overriding `backend.a11yTree` / `backend.a11yAct`. */
  a11y?: HelperA11yProvider;
}

export interface HelperServer {
  readonly endpoint: string;
  readonly override: OverrideMonitor;
  /** Stops listening and forgets the socket. */
  stop(): void;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

interface SocketState {
  buffer: string;
  bytes: number;
  answered: boolean;
  pendingWrite: Uint8Array;
  closing: boolean;
  abort: AbortController;
}

/** A reply the node understands: one of its shapes, or a rule-only refusal. */
type Reply = Record<string, unknown>;

function refusal(id: string, code: string): Reply {
  return { id, ok: false, error: { code } };
}

/**
 * Starts the helper: one connection per request, one line of JSON each way.
 */
export function startHelperServer(options: HelperServerOptions): HelperServer {
  const timeoutMs = options.timeoutMs ?? MAX_HELPER_TIMEOUT_MS;
  const override = options.override ?? new OverrideMonitor();
  const denyApps = options.denyApps ?? [];
  const frameBuffer = new FrameBufferManager({
    backend: options.backend,
    override,
    denyApps,
  });
  const unsubTrip = override.addTripListener(() => {
    frameBuffer.purge();
  });
  const state = new Map<import("bun").Socket, SocketState>();

  /**
   * Flushes buffered reply bytes to a Bun UNIX socket and only closes the socket
   * once every byte has been accepted by the kernel. Large screenshot replies
   * (multi-MB base64 PNGs) exceed the ~212 KiB Linux UNIX socket buffer and
   * would otherwise be truncated by an immediate `socket.end()`.
   */
  const flushWrite = (
    socket: import("bun").Socket,
    entry: SocketState,
  ): void => {
    try {
      while (entry.pendingWrite.byteLength > 0) {
        const wrote = socket.write(entry.pendingWrite);
        if (wrote < 0) {
          state.delete(socket);
          socket.end();
          return;
        }
        if (wrote === 0) {
          return;
        }
        entry.pendingWrite = entry.pendingWrite.subarray(wrote);
      }
      if (entry.closing) {
        state.delete(socket);
        socket.end();
      }
    } catch {
      state.delete(socket);
      try {
        socket.end();
      } catch {
        // Already closed.
      }
    }
  };

  const server = Bun.listen({
    unix: options.endpoint,
    socket: {
      data(socket, chunk) {
        const entry = state.get(socket) ?? {
          buffer: "",
          bytes: 0,
          answered: false,
          pendingWrite: new Uint8Array(0),
          closing: false,
          abort: new AbortController(),
        };
        state.set(socket, entry);
        if (entry.answered) return;
        entry.bytes += chunk.byteLength;
        if (entry.bytes > MAX_HELPER_LINE_BYTES) {
          // A line this long is not a request: the node's own cap, so the helper
          // refuses it instead of buffering it.
          state.delete(socket);
          socket.end();
          return;
        }
        entry.buffer += decoder.decode(chunk, { stream: true });
        const line = entry.buffer.indexOf("\n");
        if (line < 0) return;
        entry.answered = true;
        const text = entry.buffer.slice(0, line);
        void answer(
          socket,
          text,
          options,
          override,
          denyApps,
          frameBuffer,
          timeoutMs,
          entry.abort,
          state,
          flushWrite,
        );
      },
      drain(socket) {
        const entry = state.get(socket);
        if (!entry || entry.pendingWrite.byteLength === 0) return;
        flushWrite(socket, entry);
      },
      close(socket) {
        state.get(socket)?.abort.abort();
        state.delete(socket);
      },
      error(socket) {
        state.get(socket)?.abort.abort();
        state.delete(socket);
      },
    },
  });

  return {
    endpoint: options.endpoint,
    override,
    stop() {
      unsubTrip();
      for (const entry of state.values()) {
        entry.abort.abort();
      }
      frameBuffer.purge();
      server.stop(true);
      state.clear();
    },
  };
}

/** One request in, one line out (backpressure-safe for multi-MB screenshots). */
async function answer(
  socket: import("bun").Socket,
  line: string,
  options: HelperServerOptions,
  override: OverrideMonitor,
  denyApps: readonly string[],
  frameBuffer: FrameBufferManager,
  timeoutMs: number,
  abort: AbortController,
  state: Map<import("bun").Socket, SocketState>,
  flushWrite: (socket: import("bun").Socket, entry: SocketState) => void,
): Promise<void> {
  const reply = await handle(
    line,
    options,
    override,
    denyApps,
    frameBuffer,
    timeoutMs,
    abort,
  );
  const entry = state.get(socket);
  if (!entry) return; // Client already disconnected while handling the request.
  entry.pendingWrite = encoder.encode(`${JSON.stringify(reply)}\n`);
  entry.closing = true;
  flushWrite(socket, entry);
}

/** The request's answer, or the refusal that replaces it. */
async function handle(
  line: string,
  options: HelperServerOptions,
  override: OverrideMonitor,
  denyApps: readonly string[],
  frameBuffer: FrameBufferManager,
  timeoutMs: number,
  abort: AbortController,
): Promise<Reply> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // No id to answer with: the node reads a reply without its id as a bad response.
    return refusal("", "unsupported");
  }
  const request = requestSchema.safeParse(parsed);
  if (!request.success) {
    const id = idOf(parsed);
    return id === null
      ? refusal("", "unsupported")
      : refusal(id, "unsupported");
  }
  const { id } = request.data;
  try {
    return await withTimeout(
      dispatch(
        request.data,
        options,
        override,
        denyApps,
        frameBuffer,
        abort.signal,
      ),
      timeoutMs,
      abort,
    );
  } catch (e) {
    if (e instanceof BackendError) {
      return refusal(id, e.code);
    }
    return refusal(id, "unsupported");
  }
}

/** The request's id, when it is one. Never anything else: an error must not echo. */
function idOf(parsed: unknown): string | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const id = (parsed as { id?: unknown }).id;
  if (typeof id !== "string") return null;
  return idSchema.safeParse(id).success ? id : null;
}

function topWindowAt(
  visible: readonly GuiWindow[],
  x: number,
  y: number,
): GuiWindow | undefined {
  return visible.find(
    (w) => x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height,
  );
}

function assertOverrideAllowed(override: OverrideMonitor): void {
  const status = override.check();
  if (!status.ok) {
    throw new BackendError(status.code, "override active");
  }
}

async function checkPointerOverride(
  backend: GuiBackend,
  override: OverrideMonitor,
): Promise<void> {
  assertOverrideAllowed(override);
  if (backend.pointerPosition === undefined) return;
  const live = await backend.pointerPosition();
  const drift = override.checkPointerDrift(live.x, live.y);
  if (!drift.ok) {
    throw new BackendError("user_intervened", "pointer drift detected");
  }
}

/** What the helper does with a request it understood. */
async function dispatch(
  request: z.infer<typeof requestSchema>,
  options: HelperServerOptions,
  override: OverrideMonitor,
  denyApps: readonly string[],
  frameBuffer: FrameBufferManager,
  signal: AbortSignal,
): Promise<Reply> {
  const { backend } = options;
  switch (request.op) {
    case "screenshot": {
      const frame = await frameBuffer.captureGuarded(request.display);
      return {
        id: request.id,
        ok: true,
        ...(frame.display !== undefined ? { display: frame.display } : {}),
        width: frame.width,
        height: frame.height,
        png: Buffer.from(frame.png).toString("base64"),
      };
    }
    case "mouse": {
      await checkPointerOverride(backend, override);
      frameBuffer.markActionBaseline();
      const at = await backend.mouse(request);
      override.recordBotPointer(at.x, at.y);
      return { id: request.id, ok: true, x: at.x, y: at.y };
    }
    case "keyboard": {
      assertOverrideAllowed(override);
      frameBuffer.markActionBaseline();
      await backend.keyboard(request);
      return { id: request.id, ok: true };
    }
    case "windows": {
      const listed = await backend.windows();
      return {
        id: request.id,
        ok: true,
        displays: listed.displays.slice(0, MAX_LISTED),
        windows: listed.windows.slice(0, MAX_LISTED),
      };
    }
    case "focus_window": {
      await checkPointerOverride(backend, override);
      const focused = await guardedFocus(
        backend,
        denyApps,
        frameBuffer,
        request.window,
      );
      return {
        id: request.id,
        ok: true,
        window: focused,
      };
    }
    case "arrange_window": {
      await checkPointerOverride(backend, override);
      const arranged = await guardedArrange(
        backend,
        denyApps,
        frameBuffer,
        request.window,
        request.state,
      );
      return { id: request.id, ok: true, window: arranged };
    }
    case "batch": {
      await checkPointerOverride(backend, override);
      return await runBatch(request, {
        backend,
        override,
        denyApps,
        frameBuffer,
        signal,
        focusWindow: async (windowId) => {
          assertOverrideAllowed(override);
          return await guardedFocus(backend, denyApps, frameBuffer, windowId);
        },
        arrangeWindow: async (windowId, state) => {
          assertOverrideAllowed(override);
          return await guardedArrange(
            backend,
            denyApps,
            frameBuffer,
            windowId,
            state,
          );
        },
      });
    }
    case "a11y_tree": {
      const listed = await backend.windows();
      const customA11y = options.a11y;
      const backendTree = backend.a11yTree;
      const treeFn =
        customA11y !== undefined
          ? (r: A11yTreeRequest) => customA11y.a11yTree(r, denyApps)
          : backendTree !== undefined
            ? (r: A11yTreeRequest) => backendTree.call(backend, r, denyApps)
            : undefined;
      if (treeFn === undefined) {
        return { id: request.id, ok: true, available: false, nodes: [] };
      }
      const tree = await treeFn(request);
      const filtered = filterGuiA11yNodes(
        tree.nodes,
        listed.windows,
        denyApps,
        {
          interactiveOnly: request.interactiveOnly ?? true,
          ...(request.window !== undefined
            ? { targetWindowId: request.window }
            : {}),
        },
      );
      return {
        id: request.id,
        ok: true,
        available: tree.available,
        nodes: filtered,
      };
    }
    case "a11y_act": {
      await checkPointerOverride(backend, override);
      if (
        request.windowApp !== undefined &&
        windowIsProtected(
          { app: request.windowApp, title: request.windowTitle ?? "" },
          denyApps,
        )
      ) {
        throw new BackendError("gui_protected_app", "protected target app");
      }
      if (
        request.windowApp === undefined &&
        request.windowTitle !== undefined &&
        windowIsProtected(
          { app: "window", title: request.windowTitle },
          denyApps,
        )
      ) {
        throw new BackendError("gui_protected_app", "protected target title");
      }
      const listed = await backend.windows();
      const visible = listed.windows.filter((w) => !w.minimized);
      if (request.bounds !== undefined) {
        const cx = request.bounds.x + request.bounds.width / 2;
        const cy = request.bounds.y + request.bounds.height / 2;
        const top = topWindowAt(visible, cx, cy);
        if (top !== undefined && windowIsProtected(top, denyApps)) {
          throw new BackendError(
            "gui_protected_app",
            "protected window covers target",
          );
        }
      } else if (
        request.windowApp === undefined &&
        visible.some((w) => windowIsProtected(w, denyApps))
      ) {
        throw new BackendError(
          "gui_protected_app",
          "protected window open without target bounds",
        );
      }
      const customA11y = options.a11y;
      const backendAct = backend.a11yAct;
      const actFn =
        customA11y !== undefined
          ? (r: A11yActRequest) => customA11y.a11yAct(r)
          : backendAct !== undefined
            ? (r: A11yActRequest) => backendAct.call(backend, r)
            : undefined;
      if (actFn === undefined) {
        throw new BackendError("unsupported", "a11y_act unavailable");
      }
      frameBuffer.markActionBaseline();
      await actFn(request);
      return { id: request.id, ok: true };
    }
    case "panic": {
      override.panic();
      frameBuffer.purge();
      return { id: request.id, ok: true };
    }
    case "resume": {
      override.resume();
      return { id: request.id, ok: true };
    }
    case "wait_screen": {
      const result = await frameBuffer.waitScreen({
        mode: request.mode,
        display: request.display,
        timeoutMs: request.timeoutMs,
        pollMs: request.pollMs,
        thresholdPct: request.thresholdPct,
        settleMs: request.settleMs,
        baselineSeq: request.baselineSeq,
        signal,
      });
      return {
        id: request.id,
        ok: true,
        settled: result.settled,
        changed: result.changed,
        diffPct: result.diffPct,
        elapsedMs: result.elapsedMs,
        seq: result.frame.seq,
        width: result.frame.width,
        height: result.frame.height,
        ...(result.frame.display !== undefined
          ? { display: result.frame.display }
          : {}),
        png: Buffer.from(result.frame.png).toString("base64"),
      };
    }
    case "preview_frame": {
      const result = await frameBuffer.previewFrame({
        sinceSeq: request.sinceSeq,
        display: request.display,
        maxWidth: request.maxWidth,
        maxBytes: request.maxBytes,
      });
      if (result.status === "frame") {
        return {
          id: request.id,
          ok: true,
          status: "frame",
          seq: result.seq,
          width: result.width,
          height: result.height,
          png: Buffer.from(result.png).toString("base64"),
        };
      }
      return {
        id: request.id,
        ok: true,
        status: result.status,
        seq: result.seq,
      };
    }
    case "preview_stop": {
      frameBuffer.purge();
      return { id: request.id, ok: true };
    }
  }
}

/** SEC-40 helper-side checks around a window id: exactly one, and not protected. */
async function assertTargetWindow(
  backend: GuiBackend,
  denyApps: readonly string[],
  windowId: string,
): Promise<void> {
  const listed = await backend.windows();
  const matches = listed.windows.filter((w) => w.id === windowId);
  if (matches.length === 0) {
    throw new BackendError("window_not_found", "window not found");
  }
  if (matches.length > 1) {
    throw new BackendError("unsupported", "duplicate window id");
  }
  const target = matches[0];
  if (target === undefined || windowIsProtected(target, denyApps)) {
    throw new BackendError("gui_protected_app", "target window is protected");
  }
}

/** After a focus/arrange: the window itself and everything now visible re-checked. */
async function assertNothingRevealed(
  backend: GuiBackend,
  denyApps: readonly string[],
  window: GuiWindow,
): Promise<void> {
  if (windowIsProtected(window, denyApps)) {
    throw new BackendError("gui_protected_app", "focused window is protected");
  }
  const after = await backend.windows();
  if (
    after.windows
      .filter((w) => !w.minimized)
      .some((w) => windowIsProtected(w, denyApps))
  ) {
    throw new BackendError(
      "gui_protected_app",
      "protected window revealed after focus",
    );
  }
}

/** The `focus_window` op's guarded focus, shared with batch `focus` steps. */
async function guardedFocus(
  backend: GuiBackend,
  denyApps: readonly string[],
  frameBuffer: FrameBufferManager,
  windowId: string,
): Promise<GuiWindow> {
  if (backend.focusWindow === undefined) {
    throw new BackendError("unsupported", "focus_window unavailable");
  }
  // SEC-40 helper-side pre-check before touching backend focus IPC.
  await assertTargetWindow(backend, denyApps, windowId);
  let focused: GuiWindow;
  try {
    focused = await backend.focusWindow(windowId, denyApps);
  } finally {
    // Focusing/scrolling invalidates all cached frames unconditionally.
    frameBuffer.purge();
  }
  await assertNothingRevealed(backend, denyApps, focused);
  return focused;
}

/** The `arrange_window` op's guarded canonical geometry, shared with batch `arrange`. */
async function guardedArrange(
  backend: GuiBackend,
  denyApps: readonly string[],
  frameBuffer: FrameBufferManager,
  windowId: string,
  state: GuiArrangeState,
): Promise<GuiWindow> {
  if (backend.arrangeWindow === undefined) {
    throw new BackendError("unsupported", "arrange_window unavailable");
  }
  await assertTargetWindow(backend, denyApps, windowId);
  let arranged: GuiWindow;
  try {
    arranged = await backend.arrangeWindow(windowId, state, denyApps);
  } finally {
    // A resized window invalidates every cached frame.
    frameBuffer.purge();
  }
  await assertNothingRevealed(backend, denyApps, arranged);
  return arranged;
}

/** A request that never finishes is dropped, so the helper keeps no stuck connection. */
async function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  abort: AbortController,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new BackendError("unsupported", "the desktop did not answer"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type { GuiBackendError };
