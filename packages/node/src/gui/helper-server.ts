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
  isPasswordInput,
  MAX_REFS_HARD,
  sanitizeNode,
} from "../a11y/index.ts";
import {
  GUI_BUTTONS,
  GUI_KEYBOARD_ACTIONS,
  GUI_MOUSE_INJECT_ACTIONS,
  KEY_RE,
  MAX_COORD,
  MAX_GUI_TYPE_CHARS,
  MAX_HELPER_LINE_BYTES,
  MAX_HELPER_TIMEOUT_MS,
  MAX_HOTKEY_KEYS,
  MAX_LISTED,
  MAX_MOVE_MS,
  MAX_PNG_BYTES,
  MAX_SCROLL,
} from "./def.ts";
import { windowIsProtected } from "./guard.ts";
import { a11yHandleSchema, type GuiWindow } from "./helper.ts";
import type {
  A11yActRequest,
  A11yTreeRequest,
  GuiBackend,
  GuiBackendError,
} from "./helper-backend.ts";
import { GuiBackendError as BackendError } from "./helper-backend.ts";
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
]);

export interface HelperA11yProvider {
  a11yTree(
    request: A11yTreeRequest,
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
  const state = new Map<
    import("bun").Socket,
    { buffer: string; bytes: number; answered: boolean }
  >();

  const server = Bun.listen({
    unix: options.endpoint,
    socket: {
      data(socket, chunk) {
        const entry = state.get(socket) ?? {
          buffer: "",
          bytes: 0,
          answered: false,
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
        void answer(socket, text, options, override, denyApps, timeoutMs);
      },
      close(socket) {
        state.delete(socket);
      },
    },
  });

  return {
    endpoint: options.endpoint,
    override,
    stop() {
      server.stop(true);
      state.clear();
    },
  };
}

/** One request in, one line out. */
async function answer(
  socket: import("bun").Socket,
  line: string,
  options: HelperServerOptions,
  override: OverrideMonitor,
  denyApps: readonly string[],
  timeoutMs: number,
): Promise<void> {
  const reply = await handle(line, options, override, denyApps, timeoutMs);
  try {
    socket.write(`${JSON.stringify(reply)}\n`);
    socket.end();
  } catch {
    // The node gave up and closed the connection: nothing left to say.
  }
}

/** The request's answer, or the refusal that replaces it. */
async function handle(
  line: string,
  options: HelperServerOptions,
  override: OverrideMonitor,
  denyApps: readonly string[],
  timeoutMs: number,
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
      dispatch(request.data, options, override, denyApps),
      timeoutMs,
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

function nodeMatchesWindow(node: A11yNode, target: GuiWindow): boolean {
  if (node.windowId !== undefined) return node.windowId === target.id;
  if (node.bounds !== undefined) {
    const cx = node.bounds.x + node.bounds.width / 2;
    const cy = node.bounds.y + node.bounds.height / 2;
    if (
      cx >= target.x &&
      cx < target.x + target.width &&
      cy >= target.y &&
      cy < target.y + target.height
    ) {
      return true;
    }
  }
  if (
    node.windowApp !== undefined &&
    node.windowApp.toLowerCase() === target.app.toLowerCase()
  ) {
    return true;
  }
  return false;
}

function filterProtectedNodes(
  rawNodes: readonly A11yNode[],
  windows: readonly GuiWindow[],
  denyApps: readonly string[],
  interactiveOnly: boolean,
  targetWindowId?: string,
): A11yNode[] {
  const visible = windows.filter((w) => !w.minimized);
  const protectedIds = new Set(
    windows.filter((w) => windowIsProtected(w, denyApps)).map((w) => w.id),
  );
  const targetWindow =
    targetWindowId !== undefined
      ? windows.find((w) => w.id === targetWindowId)
      : undefined;
  if (
    targetWindowId !== undefined &&
    (targetWindow === undefined || windowIsProtected(targetWindow, denyApps))
  ) {
    return [];
  }

  const out: A11yNode[] = [];
  for (const raw of rawNodes) {
    if (raw.windowId !== undefined && protectedIds.has(raw.windowId)) {
      continue;
    }
    if (
      raw.windowApp !== undefined &&
      windowIsProtected(
        { app: raw.windowApp, title: raw.windowTitle ?? "" },
        denyApps,
      )
    ) {
      continue;
    }
    if (
      raw.windowApp === undefined &&
      raw.windowTitle !== undefined &&
      windowIsProtected({ app: "window", title: raw.windowTitle }, denyApps)
    ) {
      continue;
    }
    if (raw.bounds !== undefined) {
      const cx = raw.bounds.x + raw.bounds.width / 2;
      const cy = raw.bounds.y + raw.bounds.height / 2;
      const top = topWindowAt(visible, cx, cy);
      if (top !== undefined && windowIsProtected(top, denyApps)) {
        continue;
      }
    }
    if (targetWindow !== undefined && !nodeMatchesWindow(raw, targetWindow)) {
      continue;
    }
    const sanitized = sanitizeNode(raw, { interactiveOnly });
    if (sanitized === null) continue;
    if (
      sanitized.isPassword === true ||
      isPasswordInput({ role: sanitized.role })
    ) {
      const { value: _drop, ...safe } = sanitized;
      out.push({ ...safe, isPassword: true });
    } else {
      out.push(sanitized);
    }
    if (out.length >= MAX_REFS_HARD) break;
  }
  return out;
}

/** What the helper does with a request it understood. */
async function dispatch(
  request: z.infer<typeof requestSchema>,
  options: HelperServerOptions,
  override: OverrideMonitor,
  denyApps: readonly string[],
): Promise<Reply> {
  const { backend } = options;
  switch (request.op) {
    case "screenshot": {
      const shot = await backend.screenshot(request.display);
      if (shot.png.byteLength > MAX_PNG_BYTES) {
        throw new BackendError("unsupported", "the capture is too large");
      }
      return {
        id: request.id,
        ok: true,
        ...(shot.display !== undefined ? { display: shot.display } : {}),
        width: shot.width,
        height: shot.height,
        png: Buffer.from(shot.png).toString("base64"),
      };
    }
    case "mouse": {
      await checkPointerOverride(backend, override);
      const at = await backend.mouse(request);
      override.recordBotPointer(at.x, at.y);
      return { id: request.id, ok: true, x: at.x, y: at.y };
    }
    case "keyboard": {
      assertOverrideAllowed(override);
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
    case "a11y_tree": {
      const listed = await backend.windows();
      const customA11y = options.a11y;
      const backendTree = backend.a11yTree;
      const treeFn =
        customA11y !== undefined
          ? (r: A11yTreeRequest) => customA11y.a11yTree(r)
          : backendTree !== undefined
            ? (r: A11yTreeRequest) => backendTree.call(backend, r)
            : undefined;
      if (treeFn === undefined) {
        return { id: request.id, ok: true, available: false, nodes: [] };
      }
      const tree = await treeFn(request);
      const filtered = filterProtectedNodes(
        tree.nodes,
        listed.windows,
        denyApps,
        request.interactiveOnly ?? true,
        request.window,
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
      await actFn(request);
      return { id: request.id, ok: true };
    }
    case "panic": {
      override.panic();
      return { id: request.id, ok: true };
    }
    case "resume": {
      override.resume();
      return { id: request.id, ok: true };
    }
  }
}

/** A request that never finishes is dropped, so the helper keeps no stuck connection. */
async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new BackendError("unsupported", "the desktop did not answer"),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type { GuiBackendError };
