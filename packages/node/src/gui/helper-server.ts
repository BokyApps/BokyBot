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
  GUI_BUTTONS,
  GUI_KEYBOARD_ACTIONS,
  GUI_MOUSE_ACTIONS,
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
import type { GuiBackend, GuiBackendError } from "./helper-backend.ts";
import { GuiBackendError as BackendError } from "./helper-backend.ts";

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
    action: z.enum(GUI_MOUSE_ACTIONS),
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
]);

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
}

export interface HelperServer {
  readonly endpoint: string;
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
        void answer(socket, text, options, timeoutMs);
      },
      close(socket) {
        state.delete(socket);
      },
    },
  });

  return {
    endpoint: options.endpoint,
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
  timeoutMs: number,
): Promise<void> {
  const reply = await handle(line, options, timeoutMs);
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
      dispatch(request.data, options.backend),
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

/** What the helper does with a request it understood. */
async function dispatch(
  request: z.infer<typeof requestSchema>,
  backend: GuiBackend,
): Promise<Reply> {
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
      const at = await backend.mouse(request);
      return { id: request.id, ok: true, x: at.x, y: at.y };
    }
    case "keyboard": {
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
