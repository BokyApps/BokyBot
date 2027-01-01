/**
 * RD-02: the `desktop` tool's handler — start, ask_person, screenshot, click, type, key
 * and scroll on a box.
 *
 * Every screen program is run as `podman exec <box> env DISPLAY=:1 <argv…>`: an argv array
 * with no shell, so a click coordinate, a key name or typed text is a literal argument.
 * Nothing is interpolated into a command line, and a value that the schema or the action
 * rules don't allow is refused before a process starts.
 *
 * The rules N-20 set for the GUI tools hold here too:
 * - typed text is never echoed back (it may be a password): the output says how many
 *   characters went in;
 * - the screenshot travels as an image attachment (U-23), never as text;
 * - a failure is one fixed sentence, never the runtime's or xdotool's stderr.
 *
 * RD-05 adds the two hand-off actions, which never touch the box's argv at all: `start`
 * kicks off the same manager start Settings uses and answers within a bounded wait, and
 * `ask_person` hands the box to the run's owner through the Hub and answers one fixed
 * sentence — nothing the person does inside the desktop comes back.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import {
  DESKTOP_HELP_DONE,
  DESKTOP_HELP_TIMEOUT,
  type DesktopBoxId,
  type DesktopBoxView,
  sandboxDesktopBoxId,
} from "@bokybot/protocol";
import { RefStore } from "../a11y/index.ts";
import { confinementFor, type PathContext } from "../files/paths.ts";
import type { Node } from "../node.ts";
import type { ToolArgs, ToolContext, ToolOutput } from "../registry.ts";
import {
  executeDesktopAction,
  executeDesktopBatch,
  pngSize,
} from "./actions.ts";
import { hubOrigin } from "./argv.ts";
import { desktopTool } from "./def.ts";
import { type DesktopHandoffResult, waitForDesktopHandoff } from "./handoff.ts";
import { DesktopError, type DesktopManager } from "./manager.ts";

export { pngSize };

export interface DesktopBoxToolOptions {
  manager: DesktopManager;
  /** The box's X display. Default `:1` (the image's XFCE). */
  display?: string;
  /** Host directory for the PNG a screenshot returns. Default a mode-0700 temp dir. */
  screenshotDir?: string;
  /**
   * RD-05: called when a hand-off starts and ends, so the idle sweep can keep the box up
   * while the person has it. Default: nothing (the caller wires the manager's viewer set).
   */
  onHandoffActive?: (boxId: DesktopBoxId, active: boolean) => void;
  /**
   * RD-05: how long `start` waits for the box before it answers with a progress sentence
   * instead. Default 60 s; tests inject a smaller one so no test sleeps a real minute.
   */
  startWaitMs?: number;
  /** Optional shared `RefStore` scoped by `desktop:<boxId>`. */
  refStore?: RefStore;
  /** Optional redactor hook for belt-and-suspenders snapshot sanitization. */
  redact?: (text: string) => string;
  /** Home directory for confined per-(userId, botId) sandbox scratch folders. */
  home?: string;
  /** Platform for sandbox scratch path resolution. */
  platform?: NodeJS.Platform;
  /** Protected node credential paths that a sandbox scratch folder may never overlap. */
  protectedPaths?: readonly string[];
  /** Strict descendants of protected paths carved out for workspaces. */
  allowedSubpaths?: readonly string[];
}

type DesktopArgs = ToolArgs<typeof desktopTool>;

const fail = (code: string, message: string): ToolOutput => ({
  status: "error",
  output: "",
  error: { code, message },
});

const ok = (output: string): ToolOutput => ({ status: "ok", output });

const NO_DESKTOP =
  "No desktop is running on this device. The user can start one in Settings, under Devices.";
const NO_RUNTIME =
  "This device has no container runtime (podman or Docker), so it can't run a desktop.";

/**
 * RD-05: how long a `start` waits before it answers with a progress sentence instead.
 * The first start pulls a ~3.8 GB image, which can take many minutes; a run must never
 * block on it, and `status` says how far along it is.
 *
 * PR #524 round 1 (Sol): this wait must end *comfortably inside* the transport deadline
 * an ordinary call gets (`DEFAULT_TOOL_TIMEOUT_MS`, 60 s), which starts counting at
 * dispatch — before the handler has even probed the runtime. At 60 s the two were equal,
 * so a slow first start raced its own deadline and the person's model saw a timeout
 * where the progress sentence should have been. Half the deadline leaves the whole
 * probe-and-reconcile prefix inside it; the pull itself keeps going in the background.
 */
export const DEFAULT_START_WAIT_MS = 30_000;

/** Resolves after `ms`, or as soon as the call is aborted — whichever comes first. */
function waitOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * RD-05: the "still working on it" sentence a bounded `start` answers with, from the
 * box's own view. One clear line, never the runtime's stderr.
 */
function startProgress(box: DesktopBoxView): string {
  if (box.state === "pulling") {
    return box.progress === undefined
      ? "The desktop image is still downloading (the first start pulls about 3.8 GB). Call status to check on it."
      : `The desktop image is still downloading (${box.progress}%). Call status to check on it.`;
  }
  return "The desktop box is still starting. Call status to check on it.";
}

/** The box an action names, or the only running one. */
function pickBox(
  manager: DesktopManager,
  id: string | undefined,
): { ok: true; box: DesktopBoxView } | { ok: false; result: ToolOutput } {
  const boxes = manager.views();
  if (id !== undefined) {
    const box = boxes.find((b) => b.id === id);
    if (!box) return { ok: false, result: fail("not_found", NO_DESKTOP) };
    if (box.state !== "running")
      return { ok: false, result: fail("not_running", NO_DESKTOP) };
    return { ok: true, box };
  }
  const running = boxes.filter((b) => b.state === "running");
  const only = running[0];
  if (only === undefined)
    return { ok: false, result: fail("not_found", NO_DESKTOP) };
  if (running.length > 1) {
    return {
      ok: false,
      result: fail(
        "ambiguous",
        "More than one desktop is running; name one from status.",
      ),
    };
  }
  return { ok: true, box: only };
}

export function registerDesktopTool(
  node: Node,
  options: DesktopBoxToolOptions,
): void {
  const manager = options.manager;
  const display = options.display ?? ":1";
  const refStore = options.refStore ?? new RefStore();
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const protectedPaths = options.protectedPaths ?? [];
  const allowedSubpaths = options.allowedSubpaths ?? [];

  const resolveSandboxTarget = async (
    sandbox: NonNullable<ToolContext["sandbox"]>,
  ): Promise<
    | { ok: true; boxId: DesktopBoxId; workDir: string }
    | { ok: false; result: ToolOutput }
  > => {
    const protectedReal = protectedPaths.map((entry) => {
      try {
        return realpathSync(entry);
      } catch {
        return entry;
      }
    });
    const pathCtx: PathContext = {
      home,
      platform,
      pid: process.pid,
      protectedPaths,
      allowedSubpaths,
    };
    // Desktop boxes mount ONLY the bot's own isolated scratch folder at `/work`.
    const confined = await confinementFor(
      { ...sandbox, roots: [] },
      pathCtx,
      protectedReal,
    );
    if ("code" in confined) {
      return { ok: false, result: fail(confined.code, confined.message) };
    }
    if (sandbox.publicOrigin !== undefined) {
      try {
        manager.setHubOrigin(hubOrigin(sandbox.publicOrigin));
      } catch {
        // Ignore invalid origin; manager keeps its own safe Hub origin.
      }
    }
    const boxId = await sandboxDesktopBoxId(sandbox.bot, sandbox.user);
    return { ok: true, boxId, workDir: confined.roots[0].path };
  };

  node.registerTool(
    desktopTool,
    async (args: DesktopArgs, ctx: ToolContext) => {
      try {
        if (ctx.sandbox) {
          return await actSandboxed(args, ctx, ctx.sandbox);
        }
        return await act(args, ctx);
      } catch (error) {
        if (error instanceof DesktopError) {
          return fail(error.code, error.message);
        }
        return fail(
          "runtime_failed",
          "The desktop did not answer. Nothing changed.",
        );
      }
    },
  );

  async function actSandboxed(
    args: DesktopArgs,
    ctx: ToolContext,
    sandbox: NonNullable<ToolContext["sandbox"]>,
  ): Promise<ToolOutput> {
    const resolved = await resolveSandboxTarget(sandbox);
    if (!resolved.ok) return resolved.result;
    const { boxId, workDir } = resolved;

    if (args.boxId !== undefined && args.boxId !== boxId) {
      return fail(
        "not_found",
        "There is no desktop with that name in this sandbox.",
      );
    }

    if (args.action === "status") {
      if ((await manager.runtime()) === null) {
        return { status: "ok", output: NO_RUNTIME };
      }
      await manager.reconcile();
      const box = manager.sandboxView(boxId);
      if (!box) {
        return {
          status: "ok",
          output:
            "No sandbox desktop has been started yet. Call start to launch your isolated desktop box.",
        };
      }
      const progress =
        box.state === "pulling" && box.progress !== undefined
          ? `, ${box.progress}% downloaded`
          : "";
      return {
        status: "ok",
        output: `Sandbox desktop:\n- ${box.id}: ${box.state}${progress}`,
      };
    }

    if ((await manager.runtime()) === null) {
      return fail("no_runtime", NO_RUNTIME);
    }
    await manager.reconcile();

    if (args.action === "start") {
      return await startSandboxBox(boxId, workDir, ctx);
    }
    if (args.action === "open") {
      const existing = manager.sandboxView(boxId);
      if (existing?.state === "running") {
        manager.touch(boxId);
        return ok(
          `The desktop is running (${boxId}). An Open desktop button is shown to the user right in chat. ` +
            "To pause and wait while the person finishes something themselves " +
            "(a CAPTCHA, a 2FA code, a sign-in), call ask_person with a one-line reason.",
        );
      }
      return await startSandboxBox(boxId, workDir, ctx);
    }
    if (args.action === "ask_person") {
      return await askPersonForBox(boxId, args.reason, ctx, true);
    }

    const existing = manager.sandboxView(boxId);
    if (existing?.state !== "running") {
      return fail(
        "not_found",
        "Your sandbox desktop is not running yet. Call start first, then try again.",
      );
    }
    manager.touch(boxId);

    const actionDeps = {
      manager,
      boxId,
      display,
      callId: ctx.callId,
      signal: ctx.signal,
      screenshotDir: options.screenshotDir,
      refStore,
      redact: options.redact,
    };

    if (args.action === "batch") {
      if (args.steps === undefined) {
        return fail("invalid_args", "batch needs 1–8 steps.");
      }
      return await executeDesktopBatch(actionDeps, args.steps);
    }

    return await executeDesktopAction(actionDeps, {
      ...args,
      action: args.action,
    });
  }

  async function startSandboxBox(
    boxId: DesktopBoxId,
    workDir: string,
    ctx: ToolContext,
  ): Promise<ToolOutput> {
    const existing = manager.sandboxView(boxId);
    if (existing !== undefined) {
      if (existing.state === "running") {
        manager.touch(boxId);
        return ok(
          `The desktop is already running (${boxId}). An Open desktop button is shown to the user right in chat.`,
        );
      }
      if (existing.state === "pulling" || existing.state === "starting") {
        return ok(startProgress(existing));
      }
    }
    const settled = manager
      .startSandbox(boxId, workDir)
      .then((box) => ({ ready: true as const, box }))
      .catch((error: unknown) => ({ error }));
    const waitMs = options.startWaitMs ?? DEFAULT_START_WAIT_MS;
    const outcome = await Promise.race([
      settled,
      waitOrAbort(waitMs, ctx.signal).then(() => undefined),
    ]);
    if (outcome === undefined) {
      const settling = manager.sandboxView(boxId);
      if (settling !== undefined && settling.state === "error") {
        return fail("start_failed", "The desktop did not start. Check status.");
      }
      return ok(
        settling === undefined
          ? "The desktop box is still starting. Call status to check on it."
          : startProgress(settling),
      );
    }
    if ("error" in outcome) {
      if (outcome.error instanceof DesktopError) {
        return fail(outcome.error.code, outcome.error.message);
      }
      return fail(
        "start_failed",
        "The desktop did not start. Nothing changed.",
      );
    }
    manager.touch(boxId);
    return ok(
      `The desktop box is running (${boxId}). An Open desktop button is shown to the user right in chat, ` +
        "or you can work it with screenshot, click, type, key and scroll. Files in /work are shared with your sandbox and send_file.",
    );
  }

  async function act(args: DesktopArgs, ctx: ToolContext): Promise<ToolOutput> {
    if (args.action === "status") {
      if ((await manager.runtime()) === null) {
        return { status: "ok", output: NO_RUNTIME };
      }
      const boxes = manager.views();
      if (boxes.length === 0) {
        return {
          status: "ok",
          output: "No desktop has been started on this device.",
        };
      }
      const lines = boxes.map((box) => {
        const progress =
          box.state === "pulling" && box.progress !== undefined
            ? `, ${box.progress}% downloaded`
            : "";
        return `- ${box.id}: ${box.state}${progress}`;
      });
      return {
        status: "ok",
        output: `Desktops on this device:\n${lines.join("\n")}`,
      };
    }
    if ((await manager.runtime()) === null)
      return fail("no_runtime", NO_RUNTIME);

    // RD-05: start and ask_person come before the running-box pick — a start may have to
    // create the box, and ask_person needs its own error sentences.
    if (args.action === "start") return await startBox(args, ctx);
    if (args.action === "ask_person") return await askPerson(args, ctx);

    const picked = pickBox(manager, args.boxId);
    if (!picked.ok) return picked.result;
    const box = picked.box;
    const id = box.id as DesktopBoxId;

    if (args.action === "open") {
      return ok(
        `The desktop is running (${id}). An Open desktop button is shown to the user right in chat. ` +
          "To pause and wait while the person finishes something themselves " +
          "(a CAPTCHA, a 2FA code, a sign-in), call ask_person with a one-line reason.",
      );
    }

    const actionDeps = {
      manager,
      boxId: id,
      display,
      callId: ctx.callId,
      signal: ctx.signal,
      screenshotDir: options.screenshotDir,
      refStore,
      redact: options.redact,
    };

    if (args.action === "batch") {
      if (args.steps === undefined) {
        return fail("invalid_args", "batch needs 1–8 steps.");
      }
      return await executeDesktopBatch(actionDeps, args.steps);
    }

    return await executeDesktopAction(actionDeps, {
      ...args,
      action: args.action,
    });
  }

  /**
   * RD-05: start the device's box, or create one if none exists — the same manager start
   * Settings → Devices uses. A start is *not* awaited to completion: the first one pulls a
   * ~3.8 GB image, and a run must never block for minutes. Within a bounded wait it
   * answers "running"; past that it answers one clear progress sentence ("still
   * downloading N%") and the bot is told to check `status` again. The start itself keeps
   * going in the background, exactly as it does when a person presses Start.
   */
  async function startBox(
    args: Pick<DesktopArgs, "boxId">,
    ctx: ToolContext,
  ): Promise<ToolOutput> {
    const boxes = manager.views();
    if (args.boxId === undefined) {
      const running = boxes.filter((b) => b.state === "running");
      if (running.length === 1)
        return ok(
          `The desktop is already running (${running[0]?.id}). An Open desktop button is shown to the user right in chat.`,
        );
      if (running.length > 1)
        return fail(
          "ambiguous",
          "More than one desktop is running; name one from status.",
        );
    }
    const named =
      args.boxId !== undefined
        ? boxes.find((b) => b.id === args.boxId)
        : undefined;
    if (args.boxId !== undefined && !named)
      return fail("not_found", NO_DESKTOP);
    // Without a name, the box this device already has (oldest first) is restarted, so its
    // named volume — and any login inside it — survives.
    const target = named ?? boxes[0];
    if (target !== undefined) {
      if (target.state === "running")
        return ok(
          `The desktop is already running (${target.id}). An Open desktop button is shown to the user right in chat.`,
        );
      // A start already in flight is reported, never doubled with a second box.
      if (target.state === "pulling" || target.state === "starting")
        return ok(startProgress(target));
    }
    const known = new Set(boxes.map((b) => b.id));
    const startId = target?.id as DesktopBoxId | undefined;
    // The eventual failure must not surface as an unhandled rejection after this call has
    // answered: the box view's `error` state is where a late failure shows up.
    const settled = manager
      .start(startId)
      .then((box) => ({ ready: true as const, box }))
      .catch((error: unknown) => ({ error }));
    const waitMs = options.startWaitMs ?? DEFAULT_START_WAIT_MS;
    const outcome = await Promise.race([
      settled,
      waitOrAbort(waitMs, ctx.signal).then(() => undefined),
    ]);
    if (outcome === undefined) {
      const settling =
        manager.views().find((b) => b.id === startId) ??
        manager.views().find((b) => !known.has(b.id));
      if (settling !== undefined && settling.state === "error")
        return fail("start_failed", "The desktop did not start. Check status.");
      return ok(
        settling === undefined
          ? "The desktop box is still starting. Call status to check on it."
          : startProgress(settling),
      );
    }
    if ("error" in outcome) {
      if (outcome.error instanceof DesktopError)
        return fail(outcome.error.code, outcome.error.message);
      return fail(
        "start_failed",
        "The desktop did not start. Nothing changed.",
      );
    }
    manager.touch(outcome.box.id as DesktopBoxId);
    return ok(
      `The desktop box is running (${outcome.box.id}). An Open desktop button is shown to the user right in chat, ` +
        "or you can work it with screenshot, click, type, key and scroll.",
    );
  }

  /**
   * RD-05: hand the box to the person. The node asks the Hub (which shows the card and
   * ends it at its ten-minute window, with the run), and waits; the person works the box
   * in their own tab and presses Done — or closes the tab, which the card turns into Done.
   * Nothing the person does comes back: the result is one fixed sentence, so the bot goes
   * and looks at the desktop itself.
   *
   * RD-06: the wait itself is `waitForDesktopHandoff` in `handoff.ts`, shared with the
   * `browser` tool's `ask_person` inside the box, so both callers keep the same window and
   * the same fixed sentences. What stays here is this tool's own: picking the box, and the
   * idle-exempt hold around the wait (PR #524 round 1: one try/finally releases it on every
   * path out — Done, Cancel, the window, a refused ask, a cancelled run).
   */
  async function askPersonForBox(
    id: DesktopBoxId,
    reason: string | undefined,
    ctx: ToolContext,
    sandboxed: boolean,
  ): Promise<ToolOutput> {
    if (reason === undefined)
      return fail("invalid_args", "ask_person needs a one-line reason.");
    const handoff = ctx.desktop;
    if (handoff === undefined)
      return fail("unsupported", "this node cannot ask a person");
    if (sandboxed) {
      const box = manager.sandboxView(id);
      if (box?.state !== "running") {
        return fail(
          "not_found",
          "Your sandbox desktop is not running yet. Call start first, then try again.",
        );
      }
    }
    manager.touch(id);
    options.onHandoffActive?.(id, true);
    let result: DesktopHandoffResult;
    try {
      result = await waitForDesktopHandoff({
        handoff,
        boxId: id,
        reason,
        signal: ctx.signal,
      });
    } finally {
      options.onHandoffActive?.(id, false);
      manager.touch(id);
    }
    if (result === "done") return ok(DESKTOP_HELP_DONE);
    if (result === "cancel")
      return fail(
        "person_couldnt_help",
        "The person could not finish on the desktop.",
      );
    if (result === "refused")
      return fail(
        "help_unavailable",
        "nobody could be asked to take the desktop over.",
      );
    if (result === "cancelled")
      return fail("cancelled", "The run stopped before the person was asked.");
    return fail("help_expired", DESKTOP_HELP_TIMEOUT);
  }

  async function askPerson(
    args: Pick<DesktopArgs, "boxId" | "reason">,
    ctx: ToolContext,
  ): Promise<ToolOutput> {
    if (args.reason === undefined)
      return fail("invalid_args", "ask_person needs a one-line reason.");
    if (ctx.desktop === undefined)
      return fail("unsupported", "this node cannot ask a person");
    const picked = pickBox(manager, args.boxId);
    if (!picked.ok) return picked.result;
    return await askPersonForBox(
      picked.box.id as DesktopBoxId,
      args.reason,
      ctx,
      false,
    );
  }
}
