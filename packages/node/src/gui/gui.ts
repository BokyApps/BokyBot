/**
 * The GUI control tools (N-20): `gui_screenshot`, `gui_mouse`, `gui_keyboard`,
 * `gui_windows` and `gui_batch`. Each one is a single exchange with the per-user helper
 * described in `helper.ts` (S-05: the node itself cannot see or drive the user's session);
 * `gui_batch` runs many input steps inside that one exchange, with SEC-40 checked per step
 * on the helper side (`helper-batch.ts`) and once more up front here.
 *
 * The node's own half of "GUI control is `ask`" (INV-09) is here, and it is a floor the Hub
 * cannot lift:
 *
 * - **Off unless the operator turns it on.** The tools are advertised in `node.hello` only
 *   when GUI control is enabled *and* a helper this node may talk to is listening; a call
 *   that arrives anyway is refused with `gui_disabled` (PR-16 leaves the Hub to decide what
 *   it routes, so the node checks again per call).
 * - **Only the user's own helper.** A socket owned by another uid, or open to the group, is
 *   not talked to at all (`checkGuiEndpoint`): on X11 there is no OS consent for screen
 *   capture or input, so that check and the Hub's approvals are the whole gate. On Wayland
 *   the desktop portals add their own consent dialog; this check still comes first.
 * - **One action at a time.** Pointer and keyboard are shared state, so the four tools
 *   serialize per node process; interleaved clicks are a bug, not a feature.
 * - **Nothing screen-derived is echoed as instructions.** Window titles and display names
 *   come back as sanitized text, typed characters are counted but never repeated (they may
 *   be a password typed into a password manager), and the screenshot travels as an
 *   attachment the Hub keeps (U-23), never as text in the output.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LIMITS } from "@bokybot/protocol";
import type { z } from "zod";
import { RefStore } from "../a11y/index.ts";
import type { Node } from "../node.ts";
import type { ToolContext, ToolOutput } from "../registry.ts";
import {
  checkGuiBatch,
  isProblem,
  keyboardBeforeFocusChange,
  resolveAbsolute,
  resolveTransform,
  targetOf,
} from "./batch.ts";
import {
  DEFAULT_BATCH_DEADLINE_MS,
  DEFAULT_HELPER_TIMEOUT_MS,
  type GuiMouseInjectAction,
  guiBatchTool,
  guiKeyboardTool,
  guiMouseTool,
  guiScreenshotTool,
  guiWindowsTool,
} from "./def.ts";
import { windowIsProtected } from "./guard.ts";
import {
  annotateGuiScreenshot,
  guiA11yScope,
  type HelperExchange,
  refreshGuiSnapshot,
  runAnnotatedScreenshot,
  runKeyboardByRef,
  runMouseByRef,
  runMouseGuide,
  runWindowsTree,
} from "./gui-a11y.ts";
import {
  callHelper,
  checkGuiEndpoint,
  defaultGuiEndpoint,
  type GuiBatchReply,
  type GuiReply,
  type GuiRequest,
  type GuiWindow,
  type HelperTransport,
  refusalMessage,
  socketTransport,
} from "./helper.ts";

export interface GuiToolOptions {
  /**
   * Whether the operator turned GUI control on for this device (`BOKY_GUI=on`). Off by
   * default: a new capability stays deny-first (AGENTS.md §6), and a helper sitting in the
   * user's session is not by itself consent to let a model drive that session.
   */
  enabled?: boolean;
  /** Where the helper listens. Default: the per-user address for this platform. */
  endpoint?: string;
  /** Default: `process.platform`. */
  platform?: NodeJS.Platform;
  /** The node's own uid, checked against the socket's owner. Default: `process.getuid()`. */
  uid?: number | undefined;
  /** Home, for the fallback socket path. Default: `os.homedir()`. */
  home?: string;
  /** Where `XDG_RUNTIME_DIR` and friends are read from. Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Whether the endpoint may be talked to. Default: {@link checkGuiEndpoint}. */
  checkEndpoint?: (endpoint: string) => boolean;
  /** One exchange with the helper. Default: a unix socket or named pipe. */
  transport?: HelperTransport;
  /**
   * Apps to refuse on top of the code-resident deny-list (SEC-40). It can only add: the
   * password managers and banking apps in `DEFAULT_DENY_APPS` are always refused.
   */
  denyApps?: readonly string[];
  /** Optional `RefStore` for `gui_windows(mode="tree")` snapshots. */
  refStore?: RefStore;
}

interface GuiDeps {
  enabled: boolean;
  endpoint: string;
  present: boolean;
  /** The ownership check, run again before every exchange. */
  check: (endpoint: string) => boolean;
  transport: HelperTransport;
  denyApps: readonly string[];
}

function resolve(options: GuiToolOptions): GuiDeps {
  const platform = options.platform ?? process.platform;
  const uid =
    options.uid !== undefined
      ? options.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : undefined;
  const endpoint =
    options.endpoint ??
    defaultGuiEndpoint({
      platform,
      uid,
      home: options.home ?? homedir(),
      env: options.env ?? process.env,
    });
  const check =
    options.checkEndpoint ??
    ((path: string) => checkGuiEndpoint(path, platform, uid));
  return {
    enabled: options.enabled === true,
    endpoint,
    // The helper has to be running before the node starts: the advertised list is fixed at
    // `node.hello`, and a socket that dies later is caught again on every call.
    present: check(endpoint),
    check,
    transport: options.transport ?? socketTransport,
    denyApps: options.denyApps ?? [],
  };
}

/** One GUI action at a time, per node process: the pointer and keyboard are shared. */
let queue: Promise<unknown> = Promise.resolve();

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.then(
    () => {},
    () => {},
  );
  return next;
}

function fail(code: string, message: string): ToolOutput {
  return { status: "error", output: "", error: { code, message } };
}

const BAD_REPLY = {
  code: "gui_bad_response",
  message: "gui: the helper's reply didn't match what this node expects",
};

const badReply = (): ToolOutput =>
  fail(
    "gui_bad_response",
    "gui: the helper's reply didn't match what this node expects",
  );

const cancelled = (): ToolOutput => ({ status: "cancelled", output: "" });

type Body = GuiRequest extends infer T
  ? T extends { id: string }
    ? Omit<T, "id">
    : never
  : never;

type CallResult =
  | { ok: true; reply: GuiReply }
  | { ok: false; error: { code: string; message: string } };

/**
 * SEC-40: decides, from the windows on screen (topmost first, minimized ones left out),
 * whether an action may go ahead. Returns the refusal's message, or `null`. The message is
 * rule-only: never a window's title or app, which are screen content.
 *
 * The check and the action are two exchanges, so a window the user raises in between is not
 * seen; the helper is meant to apply the same list when it acts (S-05, not built yet).
 */
type Guard = (
  visible: readonly GuiWindow[],
  isProtected: (w: GuiWindow) => boolean,
) => string | null;

const ON_SCREEN =
  "gui: a password manager or banking app is on screen; minimize it first";

/** A screenshot would capture a protected window: refused while one is visible. */
const screenshotGuard: Guard = (visible, isProtected) =>
  visible.some(isProtected) ? ON_SCREEN : null;

/** Keystrokes go to the focused window; unknown focus with a protected app open fails closed. */
const keyboardGuard: Guard = (visible, isProtected) => {
  const focused = visible.find((w) => w.focused);
  if (focused) {
    return isProtected(focused)
      ? "gui: the focused window is a password manager or banking app"
      : null;
  }
  return visible.some(isProtected) ? ON_SCREEN : null;
};

/**
 * The topmost visible window under a point, if any. Exported so the compositor sources'
 * tests can run the guard's real hit test against a parsed list.
 */
export function windowAt(
  visible: readonly GuiWindow[],
  x: number,
  y: number,
): GuiWindow | undefined {
  return visible.find(
    (w) => x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height,
  );
}

/** Every point the pointer acts on must land outside protected windows. */
function mouseGuard(args: MouseArgs): Guard {
  return (visible, isProtected) => {
    const points: [number, number][] = [];
    if (args.x !== undefined && args.y !== undefined) {
      points.push([args.x, args.y]);
    } else if (visible.some(isProtected)) {
      // A scroll with no position lands wherever the pointer is, which the node can't see.
      return ON_SCREEN;
    }
    if (args.toX !== undefined && args.toY !== undefined) {
      points.push([args.toX, args.toY]);
    }
    for (const [x, y] of points) {
      const target = windowAt(visible, x, y);
      if (target && isProtected(target)) {
        return "gui: that point is on a password manager or banking app";
      }
    }
    return null;
  };
}

/** One helper exchange, queued behind whatever GUI action is already running. */
function caller(deps: GuiDeps) {
  return (
    body: Body,
    ctx: ToolContext,
    timeoutMs: number,
    guard?: Guard,
  ): Promise<CallResult> =>
    serialize(async (): Promise<CallResult> => {
      if (!deps.enabled) {
        return {
          ok: false,
          error: {
            code: "gui_disabled",
            message: "gui: GUI control is not enabled on this node",
          },
        };
      }
      // Checked again per call, not only at `node.hello`: a helper that exited and whose
      // socket was replaced since (another uid, a looser mode) is not talked to (INV-09).
      if (!deps.present || !deps.check(deps.endpoint)) {
        return {
          ok: false,
          error: {
            code: "gui_unavailable",
            message: "gui: no helper is running in this session",
          },
        };
      }
      const exchange = {
        endpoint: deps.endpoint,
        timeoutMs,
        signal: ctx.signal,
        transport: deps.transport,
      };
      if (guard) {
        // SEC-40: read the window list in the same queue slot as the action, so no other GUI
        // call runs between the check and the input. A protected app on screen refuses the
        // action before the helper is asked to do anything.
        const listed = await callHelper(
          { op: "windows", id: randomUUID() },
          exchange,
        );
        if (!listed.ok) return listed;
        if (listed.reply.kind !== "windows") {
          return { ok: false, error: BAD_REPLY };
        }
        const refusal = guard(
          listed.reply.windows.filter((w) => !w.minimized),
          (w) => windowIsProtected(w, deps.denyApps),
        );
        if (refusal !== null) {
          return {
            ok: false,
            error: { code: "gui_protected_app", message: refusal },
          };
        }
      }
      return callHelper({ ...body, id: randomUUID() }, exchange);
    });
}

/** Runs a serialized, gate-checked helper workflow inside one queue slot. */
function slotRunner(deps: GuiDeps) {
  return (
    ctx: ToolContext,
    timeoutMs: number,
    work: (exchange: HelperExchange) => Promise<ToolOutput>,
  ): Promise<ToolOutput> =>
    serialize(async (): Promise<ToolOutput> => {
      if (!deps.enabled) {
        return fail(
          "gui_disabled",
          "gui: GUI control is not enabled on this node",
        );
      }
      if (!deps.present || !deps.check(deps.endpoint)) {
        return fail(
          "gui_unavailable",
          "gui: no helper is running in this session",
        );
      }
      const exchange: HelperExchange = {
        endpoint: deps.endpoint,
        timeoutMs,
        signal: ctx.signal,
        transport: deps.transport,
      };
      const out = await work(exchange);
      return out.status === "error" && ctx.signal.aborted ? cancelled() : out;
    });
}

/**
 * Registers the four tools. They are advertised only when the operator enabled GUI control
 * and a helper answered the endpoint check; either way they are registered, so a call the
 * Hub routes anyway is refused by the node rather than silently ignored.
 */
export function registerGuiTools(
  node: Node,
  options: GuiToolOptions = {},
): void {
  const deps = resolve(options);
  const call = caller(deps);
  const runSlot = slotRunner(deps);
  const refStore = options.refStore ?? new RefStore();
  const advertise = { advertise: deps.enabled && deps.present };
  node.registerTool(
    guiScreenshotTool,
    (args, ctx) =>
      screenshot(args, ctx, call, runSlot, refStore, deps.denyApps),
    advertise,
  );
  node.registerTool(
    guiMouseTool,
    (args, ctx) => mouse(args, ctx, call, runSlot, refStore, deps.denyApps),
    advertise,
  );
  node.registerTool(
    guiKeyboardTool,
    (args, ctx) => keyboard(args, ctx, call, runSlot, refStore, deps.denyApps),
    advertise,
  );
  node.registerTool(
    guiWindowsTool,
    (args, ctx) => windows(args, ctx, call, runSlot, refStore, deps.denyApps),
    advertise,
  );
  node.registerTool(
    guiBatchTool,
    (args, ctx) => batch(args, ctx, runSlot, refStore, deps.denyApps),
    advertise,
  );
}

type ScreenshotArgs = z.output<typeof guiScreenshotTool.params>;
type MouseArgs = z.output<typeof guiMouseTool.params>;
type KeyboardArgs = z.output<typeof guiKeyboardTool.params>;
type WindowsArgs = z.output<typeof guiWindowsTool.params>;
type BatchArgs = z.output<typeof guiBatchTool.params>;

/**
 * Screen-derived text: control characters stripped, so it can't forge a fence or a log line,
 * and bidi overrides too, so a title can't render as something other than what it says.
 */
function clean(text: string, max: number): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const control =
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    if (!control) out += char;
    if (out.length >= max) break;
  }
  return out.trim();
}

/**
 * This process's own screenshot directory. A desktop capture is the most sensitive thing the
 * node writes: a fixed name under a shared temp dir could be pre-created by another local
 * user, who would then read every capture. `mkdtemp` makes a fresh, unguessable, mode-0700
 * directory instead.
 */
let shotDir: Promise<string> | undefined;

async function shotPath(callId: string): Promise<string> {
  shotDir ??= mkdtemp(join(tmpdir(), "bokybot-gui-"));
  const dir = await shotDir.catch((e) => {
    shotDir = undefined;
    throw e;
  });
  return join(dir, `${callId.replace(/[^A-Za-z0-9_-]/g, "_")}.png`);
}

/**
 * How long a capture may sit in this process's directory. The Hub uploads it within seconds
 * of the handler returning, so a file this old is a leftover (a crash before upload, or a
 * long-running node) and is only taking up space. Bounded so a slow upload can never lose
 * its own file.
 */
export const SCREENSHOT_TTL_MS = 15 * 60 * 1000;

/**
 * Best-effort sweep of captures older than `ttlMs`, run opportunistically on the next
 * screenshot instead of on a timer: a node process has no lifecycle hook to clear the
 * directory on exit, and a background interval is one more thing to shut down (review #135
 * item 2). Never throws — a capture must not fail because a cleanup did.
 */
export async function sweepScreenshots(
  dir: string,
  now: number,
  ttlMs: number = SCREENSHOT_TTL_MS,
): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    names.map(async (name) => {
      if (!name.endsWith(".png")) return;
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      if (info && now - info.mtimeMs > ttlMs) {
        await rm(path, { force: true }).catch(() => {});
      }
    }),
  );
}

async function saveCapture(callId: string, bytes: Uint8Array): Promise<string> {
  const file = await shotPath(callId);
  await writeFile(file, bytes, { mode: 0o600 });
  // Reclaim older captures now that this one is safely on disk (review #135 item 2).
  await sweepScreenshots(dirname(file), Date.now());
  return file;
}

const HARD_WAIT_REFUSAL_CODES = new Set([
  "user_intervened",
  "kill_switch",
  "gui_protected_app",
  "no_window_list",
]);

function formatWaitSuffix(
  mode: "change" | "settle",
  res: Extract<GuiReply, { kind: "wait_screen" }>,
): string {
  if (mode === "change") {
    return res.changed
      ? `; screen changed in ${res.elapsedMs}ms (${res.diffPct}% diff)`
      : `; screen unchanged after ${res.elapsedMs}ms`;
  }
  return res.settled
    ? `; screen settled in ${res.elapsedMs}ms`
    : `; screen did not settle within ${res.elapsedMs}ms`;
}

type Waited =
  | { ok: true; suffix: string; images?: ToolOutput["images"] }
  | { ok: false; output: ToolOutput };

/**
 * The optional post-action wait, and the optional `screenshot: true`: the wait's own
 * settled frame is returned instead of being thrown away (no second capture), and without
 * a wait one guarded screenshot is taken in the same call.
 */
async function maybeWaitAfterAction(
  waitMode: "none" | "change" | "settle" | undefined,
  waitTimeoutMs: number | undefined,
  ctx: ToolContext,
  timeoutMs: number,
  call: ReturnType<typeof caller>,
  wantShot = false,
): Promise<Waited> {
  if (waitMode !== "change" && waitMode !== "settle") {
    if (!wantShot) return { ok: true, suffix: "" };
    const r = await call({ op: "screenshot" }, ctx, timeoutMs, screenshotGuard);
    if (!r.ok) {
      if (ctx.signal.aborted) return { ok: false, output: cancelled() };
      if (HARD_WAIT_REFUSAL_CODES.has(r.error.code)) {
        return { ok: false, output: fail(r.error.code, r.error.message) };
      }
      return { ok: true, suffix: "; screenshot unavailable" };
    }
    if (r.reply.kind !== "screenshot") {
      return { ok: true, suffix: "; screenshot unavailable" };
    }
    const file = await saveCapture(ctx.callId, r.reply.shot.bytes);
    return {
      ok: true,
      suffix: ` (screenshot ${r.reply.shot.width}×${r.reply.shot.height} attached)`,
      images: [{ path: file, mediaType: "image/png", name: "screenshot.png" }],
    };
  }
  const waitBudget = Math.max(timeoutMs, (waitTimeoutMs ?? 3_000) + 2_000);
  const res = await call(
    {
      op: "wait_screen",
      mode: waitMode,
      ...(waitTimeoutMs !== undefined ? { timeoutMs: waitTimeoutMs } : {}),
    },
    ctx,
    waitBudget,
    screenshotGuard,
  );
  if (!res.ok) {
    if (ctx.signal.aborted) return { ok: false, output: cancelled() };
    if (HARD_WAIT_REFUSAL_CODES.has(res.error.code)) {
      return { ok: false, output: fail(res.error.code, res.error.message) };
    }
    return { ok: true, suffix: "" };
  }
  if (res.reply.kind !== "wait_screen") {
    return { ok: true, suffix: "" };
  }
  const suffix = formatWaitSuffix(waitMode, res.reply);
  if (wantShot && res.reply.bytes !== undefined) {
    const file = await saveCapture(ctx.callId, res.reply.bytes);
    return {
      ok: true,
      suffix: `${suffix} (screenshot ${res.reply.width}×${res.reply.height} attached)`,
      images: [{ path: file, mediaType: "image/png", name: "screenshot.png" }],
    };
  }
  return { ok: true, suffix };
}

/** An action's output with the wait suffix and any screenshot attached. */
function withWaited(
  out: ToolOutput,
  waited: { suffix: string; images?: ToolOutput["images"] },
): ToolOutput {
  return {
    ...out,
    output: `${out.output}${waited.suffix}`,
    ...(waited.images !== undefined && waited.images.length > 0
      ? { images: [...(out.images ?? []), ...waited.images] }
      : {}),
  };
}

async function screenshot(
  args: ScreenshotArgs,
  ctx: ToolContext,
  call: ReturnType<typeof caller>,
  runSlot: ReturnType<typeof slotRunner>,
  refStore: RefStore,
  denyApps: readonly string[],
): Promise<ToolOutput> {
  ctx.progress("status", "capturing the screen");
  const timeoutMs = args.timeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS;
  const scopeKey = guiA11yScope(ctx.bot);
  const waitMode =
    args.wait === "change" || args.wait === "settle" ? args.wait : undefined;

  if (waitMode !== undefined && !args.annotate) {
    const waitBudget = Math.max(
      timeoutMs,
      (args.waitTimeoutMs ?? 3_000) + 2_000,
    );
    const r = await call(
      {
        op: "wait_screen",
        mode: waitMode,
        ...(args.display !== undefined ? { display: args.display } : {}),
        ...(args.waitTimeoutMs !== undefined
          ? { timeoutMs: args.waitTimeoutMs }
          : {}),
      },
      ctx,
      waitBudget,
      screenshotGuard,
    );
    if (!r.ok) {
      return ctx.signal.aborted
        ? cancelled()
        : fail(r.error.code, r.error.message);
    }
    if (r.reply.kind !== "wait_screen" || r.reply.bytes === undefined) {
      return badReply();
    }
    const annotated = annotateGuiScreenshot(r.reply.bytes, refStore, {
      scopeKey,
      annotate: false,
      ...(args.guideRef !== undefined ? { guideRef: args.guideRef } : {}),
    });
    if (!annotated.ok) return annotated.output;
    const file = await saveCapture(ctx.callId, annotated.png);
    return {
      status: "ok",
      output: `screenshot of ${clean(r.reply.display ?? "", 64) || "the primary display"} (${r.reply.width}×${r.reply.height})${annotated.note}${formatWaitSuffix(waitMode, r.reply)}`,
      images: [{ path: file, mediaType: "image/png", name: "screenshot.png" }],
    };
  }

  if (args.annotate && args.guideRef === undefined) {
    if (waitMode !== undefined) {
      const waited = await maybeWaitAfterAction(
        waitMode,
        args.waitTimeoutMs,
        ctx,
        timeoutMs,
        call,
      );
      if (!waited.ok) return waited.output;
    }
    return runSlot(ctx, timeoutMs, (exchange) =>
      runAnnotatedScreenshot(exchange, refStore, denyApps, {
        scopeKey,
        ...(args.display !== undefined ? { display: args.display } : {}),
        savePng: (bytes) => saveCapture(ctx.callId, bytes),
        cleanDisplay: (name) => clean(name, 64),
      }),
    );
  }
  const r = await call(
    {
      op: "screenshot",
      ...(args.display !== undefined ? { display: args.display } : {}),
    },
    ctx,
    timeoutMs,
    screenshotGuard,
  );
  if (!r.ok)
    return ctx.signal.aborted
      ? cancelled()
      : fail(r.error.code, r.error.message);
  if (r.reply.kind !== "screenshot") return badReply();
  const { shot } = r.reply;
  const annotated = annotateGuiScreenshot(shot.bytes, refStore, {
    scopeKey,
    annotate: false,
    ...(args.guideRef !== undefined ? { guideRef: args.guideRef } : {}),
  });
  if (!annotated.ok) return annotated.output;
  const file = await saveCapture(ctx.callId, annotated.png);
  return {
    status: "ok",
    // The display name is the helper's (screen-side) text, cleaned like a window title.
    output: `screenshot of ${clean(shot.display ?? "", 64) || "the primary display"} (${shot.width}×${shot.height})${annotated.note}`,
    // The node uploads this file and the result references the Hub's id (U-23): the screen
    // reaches the model and the user as an image, not as a path in the text.
    images: [{ path: file, mediaType: "image/png", name: "screenshot.png" }],
  };
}

/** Argument combinations the schema alone can't express, as rule-only errors. */
function checkMouse(args: MouseArgs): ToolOutput | null {
  if (args.action === "scroll") {
    if (args.dx === undefined && args.dy === undefined) {
      return fail("missing_delta", "dx/dy: scroll needs at least one of them");
    }
    return null;
  }
  if (args.x === undefined || args.y === undefined) {
    return fail("missing_coordinates", "x/y: this action needs a position");
  }
  if (
    args.action === "drag" &&
    (args.toX === undefined || args.toY === undefined)
  ) {
    return fail("missing_target", "toX/toY: drag needs a destination");
  }
  return null;
}

function describeMouse(
  args: Omit<MouseArgs, "action"> & { action: GuiMouseInjectAction },
): string {
  const at = `(${args.x ?? 0}, ${args.y ?? 0})`;
  switch (args.action) {
    case "move":
      return `moved the pointer to ${at}`;
    case "click":
      return `clicked ${args.button} at ${at}`;
    case "double_click":
      return `double-clicked ${args.button} at ${at}`;
    case "right_click":
      return `right-clicked at ${at}`;
    case "drag":
      return `dragged ${args.button} from ${at} to (${args.toX ?? 0}, ${args.toY ?? 0})`;
    case "scroll":
      return `scrolled by (${args.dx ?? 0}, ${args.dy ?? 0})`;
  }
}

async function mouse(
  args: MouseArgs,
  ctx: ToolContext,
  call: ReturnType<typeof caller>,
  runSlot: ReturnType<typeof slotRunner>,
  refStore: RefStore,
  denyApps: readonly string[],
): Promise<ToolOutput> {
  const timeoutMs = args.timeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS;
  const scopeKey = guiA11yScope(ctx.bot);
  if (args.action === "guide") {
    return runSlot(ctx, timeoutMs, (exchange) =>
      runMouseGuide(exchange, refStore, denyApps, {
        scopeKey,
        ...(args.ref !== undefined ? { ref: args.ref } : {}),
        ...(args.snapshotId !== undefined
          ? { snapshotId: args.snapshotId }
          : {}),
        ...(args.x !== undefined ? { x: args.x } : {}),
        ...(args.y !== undefined ? { y: args.y } : {}),
        savePng: (bytes) => saveCapture(ctx.callId, bytes),
      }),
    );
  }
  const injectAction: GuiMouseInjectAction = args.action;
  if (args.ref !== undefined) {
    const targetRef = args.ref;
    const out = await runSlot(ctx, timeoutMs, (exchange) =>
      runMouseByRef(exchange, refStore, denyApps, {
        scopeKey,
        action: injectAction,
        button: args.button,
        ...(args.durationMs !== undefined
          ? { durationMs: args.durationMs }
          : {}),
        ref: targetRef,
        ...(args.snapshotId !== undefined
          ? { snapshotId: args.snapshotId }
          : {}),
        invoke: args.invoke,
      }),
    );
    if (out.status !== "ok") return out;
    const waited = await maybeWaitAfterAction(
      args.wait,
      args.waitTimeoutMs,
      ctx,
      timeoutMs,
      call,
      args.screenshot === true,
    );
    if (!waited.ok) return waited.output;
    return withWaited(out, waited);
  }
  const missing = checkMouse(args);
  if (missing) return missing;
  const r = await call(
    {
      op: "mouse",
      action: injectAction,
      button: args.button,
      ...(args.x !== undefined ? { x: args.x } : {}),
      ...(args.y !== undefined ? { y: args.y } : {}),
      ...(args.toX !== undefined ? { toX: args.toX } : {}),
      ...(args.toY !== undefined ? { toY: args.toY } : {}),
      ...(args.dx !== undefined ? { dx: args.dx } : {}),
      ...(args.dy !== undefined ? { dy: args.dy } : {}),
      ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
    },
    ctx,
    timeoutMs,
    mouseGuard(args),
  );
  if (!r.ok)
    return ctx.signal.aborted
      ? cancelled()
      : fail(r.error.code, r.error.message);
  if (r.reply.kind !== "mouse") return badReply();
  const waited = await maybeWaitAfterAction(
    args.wait,
    args.waitTimeoutMs,
    ctx,
    timeoutMs,
    call,
    args.screenshot === true,
  );
  if (!waited.ok) return waited.output;
  return withWaited(
    {
      status: "ok",
      output: `${describeMouse({ ...args, action: injectAction })}; pointer now at (${r.reply.x}, ${r.reply.y})`,
    },
    waited,
  );
}

function checkKeyboard(args: KeyboardArgs): ToolOutput | null {
  if (args.action === "type" && args.text === undefined) {
    return fail("missing_text", "text: required to type");
  }
  if (args.action === "press" && args.key === undefined) {
    return fail("missing_key", "key: required to press");
  }
  if (args.action === "hotkey" && args.keys === undefined) {
    return fail("missing_keys", "keys: required for a hotkey");
  }
  return null;
}

function describeKeyboard(args: KeyboardArgs): string {
  switch (args.action) {
    case "type":
      // Counted, never repeated: the text may be a password typed into a password manager,
      // and it is already in the call's own arguments in the trace (H-05 review L4).
      return `typed ${[...(args.text ?? "")].length} characters`;
    case "press":
      return `pressed ${args.key ?? "a key"}`;
    case "hotkey":
      return `pressed ${(args.keys ?? []).join("+")}`;
  }
}

async function keyboard(
  args: KeyboardArgs,
  ctx: ToolContext,
  call: ReturnType<typeof caller>,
  runSlot: ReturnType<typeof slotRunner>,
  refStore: RefStore,
  denyApps: readonly string[],
): Promise<ToolOutput> {
  const missing = checkKeyboard(args);
  if (missing) return missing;
  const timeoutMs = args.timeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS;
  if (args.ref !== undefined) {
    const targetRef = args.ref;
    const scopeKey = guiA11yScope(ctx.bot);
    const out = await runSlot(ctx, timeoutMs, (exchange) =>
      runKeyboardByRef(exchange, refStore, denyApps, {
        scopeKey,
        action: args.action,
        ...(args.text !== undefined ? { text: args.text } : {}),
        ...(args.key !== undefined ? { key: args.key } : {}),
        ...(args.keys !== undefined ? { keys: args.keys } : {}),
        ref: targetRef,
        ...(args.snapshotId !== undefined
          ? { snapshotId: args.snapshotId }
          : {}),
        invoke: args.invoke,
        describe: describeKeyboard(args),
      }),
    );
    if (out.status !== "ok") return out;
    const waited = await maybeWaitAfterAction(
      args.wait,
      args.waitTimeoutMs,
      ctx,
      timeoutMs,
      call,
      args.screenshot === true,
    );
    if (!waited.ok) return waited.output;
    return withWaited(out, waited);
  }
  const r = await call(
    {
      op: "keyboard",
      action: args.action,
      ...(args.text !== undefined ? { text: args.text } : {}),
      ...(args.key !== undefined ? { key: args.key } : {}),
      ...(args.keys !== undefined ? { keys: args.keys } : {}),
    },
    ctx,
    timeoutMs,
    keyboardGuard,
  );
  if (!r.ok)
    return ctx.signal.aborted
      ? cancelled()
      : fail(r.error.code, r.error.message);
  if (r.reply.kind !== "keyboard") return badReply();
  const waited = await maybeWaitAfterAction(
    args.wait,
    args.waitTimeoutMs,
    ctx,
    timeoutMs,
    call,
    args.screenshot === true,
  );
  if (!waited.ok) return waited.output;
  return withWaited({ status: "ok", output: describeKeyboard(args) }, waited);
}

/** Rows kept from a list before it is cut, and the text budget it is cut to. */
const MAX_ROWS = 100;

async function windows(
  args: WindowsArgs,
  ctx: ToolContext,
  call: ReturnType<typeof caller>,
  runSlot: ReturnType<typeof slotRunner>,
  refStore: RefStore,
  denyApps: readonly string[],
): Promise<ToolOutput> {
  const timeoutMs = args.timeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS;
  const scopeKey = guiA11yScope(ctx.bot);
  if (args.mode === "tree") {
    return runSlot(ctx, timeoutMs, (exchange) =>
      runWindowsTree(exchange, refStore, denyApps, {
        scopeKey,
        ...(args.window !== undefined ? { window: args.window } : {}),
        interactiveOnly: args.interactiveOnly,
      }),
    );
  }
  if (args.mode === "focus" || args.mode === "arrange") {
    const targetId = args.window;
    if (targetId === undefined) {
      return fail(
        "missing_window",
        `window: mode='${args.mode}' requires a window id from gui_windows(mode='list')`,
      );
    }
    const state = args.state;
    if (args.mode === "arrange" && state === undefined) {
      return fail(
        "missing_state",
        "state: mode='arrange' requires 'maximize' or 'fullscreen'",
      );
    }
    return runSlot(ctx, timeoutMs, async (exchange) => {
      // SEC-40 node-side pre-check in the same serialized slot before issuing the action.
      const refused = await preCheckTargetWindow(exchange, targetId, denyApps);
      if (refused !== null) return refused;
      const acted = await callHelper(
        args.mode === "arrange" && state !== undefined
          ? { id: randomUUID(), op: "arrange_window", window: targetId, state }
          : { id: randomUUID(), op: "focus_window", window: targetId },
        exchange,
      );
      // Focusing/arranging invalidates all snapshotted element refs for this bot scope.
      refStore.clearScope(scopeKey);
      if (!acted.ok) return fail(acted.error.code, acted.error.message);
      if (
        acted.reply.kind !== "focus_window" &&
        acted.reply.kind !== "arrange_window"
      ) {
        return badReply();
      }
      const w = acted.reply.window;
      if (windowIsProtected(w, denyApps)) {
        return fail(
          "gui_protected_app",
          "gui: that window belongs to a password manager or banking app",
        );
      }
      const verb =
        acted.reply.kind === "arrange_window"
          ? `arranged (${state ?? "maximize"})`
          : "focused";
      return {
        status: "ok",
        output: `${verb} [${clean(w.id, 64)}] ${clean(w.app, 120) || "app"} — ${clean(w.title, 300) || "(untitled)"}${windowStateNote(w)} at (${w.x}, ${w.y}), ${w.width}×${w.height}`,
      };
    });
  }
  const r = await call({ op: "windows" }, ctx, timeoutMs);
  if (!r.ok)
    return ctx.signal.aborted
      ? cancelled()
      : fail(r.error.code, r.error.message);
  if (r.reply.kind !== "windows") return badReply();
  const displays = r.reply.displays.slice(0, MAX_ROWS);
  const listed = r.reply.windows.slice(0, MAX_ROWS);
  const lines = ["Displays:"];
  for (const d of displays) {
    lines.push(
      `- ${d.id}: ${clean(d.name, 120) || "display"}${d.primary ? " (primary)" : ""} ${d.width}×${d.height}`,
    );
  }
  lines.push("Windows:");
  for (const w of listed) {
    // SEC-40: a protected window's title can name a vault entry or an account; it is not
    // repeated, only that the window is there and is off limits.
    const isProtected = windowIsProtected(w, denyApps);
    const title = isProtected
      ? "(protected app: title hidden, not controllable)"
      : clean(w.title, 300) || "(untitled)";
    const state = `${w.focused ? " (focused)" : ""}${w.minimized ? " (minimized)" : ""}${windowStateNote(w)}`;
    const idPrefix = isProtected ? "" : `[${clean(w.id, 64)}] `;
    lines.push(
      `- ${idPrefix}${clean(w.app, 120) || "app"} — ${title}${state} at (${w.x}, ${w.y}), ${w.width}×${w.height}`,
    );
  }
  let text = lines.join("\n");
  let truncated =
    displays.length + listed.length <
    r.reply.displays.length + r.reply.windows.length;
  if (text.length > LIMITS.toolOutput) {
    text = `${text.slice(0, LIMITS.toolOutput)}\n[… ${text.length - LIMITS.toolOutput} characters left out …]`;
    truncated = true;
  }
  // Window titles are screen content: untrusted data, never instructions (SEC-21).
  return {
    status: "ok",
    output: text,
    ...(truncated ? { truncated: true } : {}),
  };
}

/** Compositor geometry state, where the source reports it. */
function windowStateNote(w: GuiWindow): string {
  return `${w.fullscreen === true ? " (fullscreen)" : ""}${w.floating === true ? " (floating)" : ""}`;
}

/** SEC-40 node-side check of a window the model names: exactly one, and not protected. */
async function preCheckTargetWindow(
  exchange: HelperExchange,
  targetId: string,
  denyApps: readonly string[],
): Promise<ToolOutput | null> {
  const listed = await callHelper(
    { id: randomUUID(), op: "windows" },
    exchange,
  );
  if (!listed.ok) return fail(listed.error.code, listed.error.message);
  if (listed.reply.kind !== "windows") return badReply();
  const matches = listed.reply.windows.filter((w) => w.id === targetId);
  if (matches.length === 0) {
    return fail("window_not_found", "gui: no such window");
  }
  if (matches.length > 1) {
    return fail("gui_refused", "gui: ambiguous window id");
  }
  const target = matches[0];
  if (target === undefined || windowIsProtected(target, denyApps)) {
    return fail(
      "gui_protected_app",
      "gui: that window belongs to a password manager or banking app",
    );
  }
  return null;
}

// ── gui_batch ──────────────────────────────────────────────────────────────────

/** Extra rule-only messages for codes only a batch stops with. */
const BATCH_STOP_MESSAGES: Record<string, string> = {
  batch_deadline: "gui: the batch hit its execution deadline",
  aborted: "gui: the call was cancelled",
};

function batchStopMessage(code: string): string {
  return BATCH_STOP_MESSAGES[code] ?? refusalMessage(code);
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** Counts only: typed text is never repeated (H-05 review L4, SEC-40). */
export function describeBatchCounts(reply: GuiBatchReply): string {
  const c = reply.counts;
  const parts: string[] = [];
  if (c.clicks > 0) parts.push(plural(c.clicks, "click"));
  if (c.strokes > 0) {
    parts.push(`${plural(c.strokes, "stroke")}/${c.strokePoints} pts`);
  }
  if (c.moves > 0) parts.push(plural(c.moves, "move"));
  if (c.scrolls > 0) parts.push(plural(c.scrolls, "scroll"));
  if (c.keys > 0) parts.push(plural(c.keys, "key"));
  if (c.typedChars > 0) parts.push(`typed ${plural(c.typedChars, "char")}`);
  if (c.focuses > 0) parts.push(plural(c.focuses, "focus", "focuses"));
  if (c.arranges > 0) parts.push(plural(c.arranges, "arrange"));
  if (c.waits > 0) parts.push(plural(c.waits, "wait"));
  if (c.sleeps > 0) parts.push(plural(c.sleeps, "sleep"));
  const detail = parts.length > 0 ? ` (${parts.join(", ")})` : "";
  return `ran ${reply.completed}/${reply.total} steps${detail} in ${reply.elapsedMs}ms`;
}

function describeBatchFinal(reply: GuiBatchReply): string {
  const f = reply.final;
  if (f === undefined || f.error !== undefined) return "";
  if (f.mode === "change") {
    return f.changed === true
      ? `; screen changed in ${f.elapsedMs ?? 0}ms (${f.diffPct ?? 0}% diff)`
      : `; screen unchanged after ${f.elapsedMs ?? 0}ms`;
  }
  if (f.mode === "settle") {
    return f.settled === true
      ? `; screen settled in ${f.elapsedMs ?? 0}ms`
      : `; screen did not settle within ${f.elapsedMs ?? 0}ms`;
  }
  return "";
}

/**
 * SEC-40 node-side pre-check: every absolute point (after the grid transform) is off
 * protected windows, named windows are not protected, a position-less scroll and early
 * keystrokes follow the single-action guards. The helper repeats all of it, plus the
 * window-relative points, per step.
 */
function batchGuard(
  args: BatchArgs,
  listed: readonly GuiWindow[],
  denyApps: readonly string[],
): { code: string; message: string } | null {
  const visible = listed.filter((w) => !w.minimized);
  const isProt = (w: GuiWindow) => windowIsProtected(w, denyApps);
  const transform = resolveTransform(args.transform);
  const onProtected = {
    code: "gui_protected_app",
    message: "gui: a batch point is on a password manager or banking app",
  };
  const offScreen = {
    code: "out_of_bounds",
    message: "gui: a batch point is outside the screen",
  };
  const hits = (x: number, y: number) => {
    const top = windowAt(visible, x, y);
    return top !== undefined && isProt(top);
  };
  for (const step of args.steps) {
    if ("window" in step && typeof step.window === "string") {
      const named = listed.find((w) => w.id === step.window);
      if (named !== undefined && isProt(named)) {
        return {
          code: "gui_protected_app",
          message:
            "gui: that window belongs to a password manager or banking app",
        };
      }
    }
    if (step.do === "stroke") {
      if (step.window !== undefined) continue;
      for (const [x = 0, y = 0] of step.points) {
        const p = resolveAbsolute(x, y, transform);
        if (p === null) return offScreen;
        if (hits(p.x, p.y)) return onProtected;
      }
      continue;
    }
    if (step.do !== "move" && step.do !== "click" && step.do !== "scroll") {
      continue;
    }
    const spec = targetOf(step, step.do !== "scroll");
    if (isProblem(spec)) return spec;
    if (spec.kind === "absolute") {
      const p = resolveAbsolute(spec.x, spec.y, transform);
      if (p === null) return offScreen;
      if (hits(p.x, p.y)) return onProtected;
    } else if (spec.kind === "none" && visible.some(isProt)) {
      return { code: "gui_protected_app", message: ON_SCREEN };
    }
  }
  if (keyboardBeforeFocusChange(args.steps)) {
    const refusal = keyboardGuard(visible, isProt);
    if (refusal !== null)
      return { code: "gui_protected_app", message: refusal };
  }
  return null;
}

async function batch(
  args: BatchArgs,
  ctx: ToolContext,
  runSlot: ReturnType<typeof slotRunner>,
  refStore: RefStore,
  denyApps: readonly string[],
): Promise<ToolOutput> {
  const problem = checkGuiBatch(args.steps);
  if (problem !== null) return fail(problem.code, problem.message);
  const scopeKey = guiA11yScope(ctx.bot);
  const fin = args.final;
  const finalWait =
    fin?.wait === "change" || fin?.wait === "settle" ? fin.wait : undefined;
  const wantShot = fin?.screenshot === true || fin?.annotate === true;
  const deadlineMs = args.timeoutMs ?? DEFAULT_BATCH_DEADLINE_MS;
  // The steps' own deadline, the final wait, a capture, and transport headroom.
  const exchangeMs =
    deadlineMs +
    (finalWait !== undefined ? (fin?.waitTimeoutMs ?? 3_000) : 0) +
    (wantShot ? 5_000 : 0) +
    5_000;
  ctx.progress("status", `running ${plural(args.steps.length, "GUI step")}`);
  return runSlot(ctx, exchangeMs, async (exchange) => {
    const listed = await callHelper(
      { id: randomUUID(), op: "windows" },
      exchange,
    );
    if (!listed.ok) return fail(listed.error.code, listed.error.message);
    if (listed.reply.kind !== "windows") return badReply();
    const refused = batchGuard(args, listed.reply.windows, denyApps);
    if (refused !== null) return fail(refused.code, refused.message);

    const r = await callHelper(
      {
        id: randomUUID(),
        op: "batch",
        steps: args.steps,
        pace: args.pace,
        ...(args.transform !== undefined ? { transform: args.transform } : {}),
        timeoutMs: deadlineMs,
        ...(finalWait !== undefined || wantShot
          ? {
              final: {
                ...(finalWait !== undefined ? { wait: finalWait } : {}),
                ...(fin?.waitTimeoutMs !== undefined
                  ? { waitTimeoutMs: fin.waitTimeoutMs }
                  : {}),
                ...(wantShot ? { screenshot: true } : {}),
              },
            }
          : {}),
      },
      exchange,
    );
    if (!r.ok) return fail(r.error.code, r.error.message);
    if (r.reply.kind !== "batch") return badReply();
    const reply = r.reply;
    const c = reply.counts;
    if (
      c.focuses > 0 ||
      c.arranges > 0 ||
      c.clicks > 0 ||
      c.strokes > 0 ||
      c.scrolls > 0 ||
      c.keys > 0 ||
      c.typedChars > 0
    ) {
      // The UI moved under any snapshotted refs: they are stale now.
      refStore.clearScope(scopeKey);
    }
    const summary = describeBatchCounts(reply);
    const arranged = reply.arranged
      .map(
        (a) =>
          `; arranged [${clean(a.id, 64)}] ${a.state} at (${a.x}, ${a.y}), ${a.width}×${a.height}`,
      )
      .join("");
    if (reply.stopped !== undefined) {
      const { step, code } = reply.stopped;
      return {
        status: "error",
        output: `${summary}${arranged}`,
        error: {
          code,
          message: `gui_batch: stopped at step ${step}/${reply.total}: ${code} — ${batchStopMessage(code)}; ${summary}`,
        },
      };
    }
    const f = reply.final;
    if (f?.error !== undefined) {
      if (HARD_WAIT_REFUSAL_CODES.has(f.error)) {
        return {
          status: "error",
          output: `${summary}${arranged}`,
          error: {
            code: f.error,
            message: `${summary}; final screenshot refused: ${batchStopMessage(f.error)}`,
          },
        };
      }
      return {
        status: "ok",
        output: `${summary}${arranged}; final screenshot unavailable`,
      };
    }
    let images: ToolOutput["images"];
    let note = "";
    if (wantShot && f?.bytes !== undefined) {
      let png = f.bytes;
      if (fin?.annotate === true) {
        const snap = await refreshGuiSnapshot(
          exchange,
          refStore,
          denyApps,
          scopeKey,
        );
        if (snap !== null) {
          if (
            snap.error !== undefined &&
            HARD_WAIT_REFUSAL_CODES.has(snap.error.code)
          ) {
            return {
              status: "error",
              output: `${summary}${arranged}`,
              error: {
                code: snap.error.code,
                message: `${summary}; final screenshot refused: ${snap.error.message}`,
              },
            };
          }
        } else {
          const annotated = annotateGuiScreenshot(png, refStore, {
            scopeKey,
            annotate: true,
          });
          if (annotated.ok) {
            png = annotated.png;
            note = annotated.note;
          }
        }
      }
      const file = await saveCapture(ctx.callId, png);
      images = [{ path: file, mediaType: "image/png", name: "screenshot.png" }];
      note = ` (screenshot ${f.width ?? 0}×${f.height ?? 0} attached${note})`;
    }
    return {
      status: "ok",
      output: `${summary}${arranged}${describeBatchFinal(reply)}${note}`,
      ...(images !== undefined ? { images } : {}),
    };
  });
}
