import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  DesktopBoxId,
  DesktopBoxView,
  DesktopHelpId,
  DeviceId,
  ToolCallId,
} from "@bokybot/protocol";
import { FakeHub, fixtures } from "@bokybot/protocol/testing";
import { Node } from "../node.ts";
import type { ToolContext, ToolOutput } from "../registry.ts";
import { createDesktopHandoff } from "./handoff.ts";
import type { DesktopManager } from "./manager.ts";
import { registerDesktopTool } from "./tools.ts";

const BOX = "dsb_abcdefghijklmnopqrstuvwxyz" as DesktopBoxId;

/** A 1×1 PNG, enough for the tool's magic-byte check. */
const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

interface Fake {
  manager: DesktopManager;
  execs: string[][];
  box: DesktopBoxView;
}

function fakeManager(runtime: "podman" | null = "podman"): Fake {
  const box: DesktopBoxView = {
    id: BOX,
    deviceId: fixtures.ids.pc,
    name: "Desktop",
    state: "running",
    createdAt: 1,
  };
  const execs: string[][] = [];
  const manager = {
    runtimeKind: runtime,
    runtime: async () => runtime,
    setDevice: () => {},
    reconcile: async () => {},
    views: () => [box],
    target: () => ({ id: BOX, port: 13_300 }),
    start: async () => box,
    stop: async () => box,
    remove: async () => true,
    touch: () => {},
    exec: async (_id: DesktopBoxId, argv: readonly string[]) => {
      execs.push([...argv]);
      const isCat = argv.includes("cat");
      return { code: 0, stdout: isCat ? PNG : new Uint8Array(0), stderr: "" };
    },
    sweep: () => {},
    onStopped: () => {},
    dispose: () => {},
  } as unknown as DesktopManager;
  return { manager, execs, box };
}

/**
 * A manager whose box list and start are scripted, for the RD-05 start tests: `start()`
 * resolves with the given view (or never, when `hang` is set) and records what it was
 * asked to start.
 */
function scriptedManager(options: {
  boxes: DesktopBoxView[];
  hang?: boolean;
}): {
  manager: DesktopManager;
  starts: (DesktopBoxId | undefined)[];
  touches: DesktopBoxId[];
} {
  const boxes = [...options.boxes];
  const starts: (DesktopBoxId | undefined)[] = [];
  const touches: DesktopBoxId[] = [];
  const manager = {
    runtimeKind: "podman" as const,
    runtime: async () => "podman" as const,
    setDevice: () => {},
    reconcile: async () => {},
    views: () => [...boxes],
    target: () => ({ id: BOX, port: 13_300 }),
    start: async (id?: DesktopBoxId) => {
      starts.push(id);
      if (options.hang === true) {
        // A pull in flight: the view says so and the promise never settles in the test's
        // time. The real one settles when the image is down; the call must not wait.
        return await new Promise<DesktopBoxView>(() => {});
      }
      const view: DesktopBoxView = {
        id: id ?? ("dsb_created0001" as DesktopBoxId),
        deviceId: fixtures.ids.pc,
        name: "Desktop",
        state: "running",
        createdAt: 1,
      };
      if (id === undefined) boxes.push(view);
      else {
        const at = boxes.findIndex((b) => b.id === id);
        if (at >= 0 && boxes[at])
          boxes[at] = { ...boxes[at], state: "running" };
      }
      return view;
    },
    stop: async (id: DesktopBoxId) => {
      const at = boxes.findIndex((b) => b.id === id);
      if (at >= 0 && boxes[at])
        boxes[at] = { ...boxes[at], state: "stopped" as const };
      return boxes[at] as DesktopBoxView;
    },
    remove: async () => true,
    touch: (id: DesktopBoxId) => touches.push(id),
    exec: async () => ({ code: 0, stdout: new Uint8Array(0), stderr: "" }),
    sweep: () => {},
    onStopped: () => {},
    dispose: () => {},
  } as unknown as DesktopManager;
  return { manager, starts, touches };
}

async function call(
  fake: { manager: DesktopManager },
  args: Record<string, unknown>,
  options: {
    /** RD-05: how long `start` waits before its progress sentence. */
    startWaitMs?: number;
    /** The transport deadline FakeHub gives a call (its own `toolTimeoutMs`). */
    toolTimeoutMs?: number;
    /** Runs while the call is in flight (drives a hand-off, for ask_person). */
    driver?: (hub: FakeHub, callId: ToolCallId) => Promise<unknown>;
    /** RD-05: recorded hand-off activity, to prove the idle sweep is held off. */
    onHandoffActive?: (boxId: DesktopBoxId, active: boolean) => void;
  } = {},
): Promise<{
  status: string;
  output: string;
  error?: { code: string; message?: string };
}> {
  const hub = await FakeHub.start({
    devices: [fixtures.vm],
    ...(options.toolTimeoutMs !== undefined
      ? { toolTimeoutMs: options.toolTimeoutMs }
      : {}),
  });
  const node = new Node({ hubUrl: hub.nodeUrl, token: hub.nodeToken });
  const dir = mkdtempSync(join(tmpdir(), "boky-desktop-tools-"));
  registerDesktopTool(node, {
    manager: fake.manager,
    screenshotDir: dir,
    ...(options.startWaitMs !== undefined
      ? { startWaitMs: options.startWaitMs }
      : {}),
    ...(options.onHandoffActive !== undefined
      ? { onHandoffActive: options.onHandoffActive }
      : {}),
  });
  try {
    node.start();
    await node.whenReady(5000);
    let out: {
      status: string;
      output: string;
      error?: { code: string; message?: string };
    } = {
      status: "?",
      output: "",
    };
    await hub.play(async function* (ctx) {
      const callId = "call_rd05test01" as ToolCallId;
      const pending = ctx.callTool({
        tool: "desktop",
        args,
        deviceId: fixtures.ids.vm as DeviceId,
        risk: "exec",
        callId,
      });
      if (options.driver !== undefined) {
        // Let the node reach the point where the hand-off is open, then drive it.
        yield { delayMs: 150 };
        await options.driver(hub, callId);
      }
      out = (await pending) as typeof out;
      yield { delayMs: 0 };
    });
    return out;
  } finally {
    node.stop();
    await hub.stop();
  }
}

describe("RD-02: the bot's desktop tool", () => {
  test("typed text is passed as one literal argv element and never echoed back", async () => {
    const fake = fakeManager();
    const secret = "hunter2; $(touch /tmp/pwned) && echo nope";
    const result = await call(fake, { action: "type", text: secret });
    expect(result.status).toBe("ok");
    expect(result.output).not.toContain("hunter2");
    expect(result.output).not.toContain("pwned");
    expect(result.output).toContain("character");
    const typed = fake.execs.find((argv) => argv.includes("type"));
    expect(typed).toBeDefined();
    // `--` then the text, as its own element: no shell ever sees it.
    expect(typed?.at(-1)).toBe(secret);
    expect(typed?.filter((arg) => arg === secret)).toHaveLength(1);
  });

  test("a click sends xdotool only numbers and a button name", async () => {
    const fake = fakeManager();
    const result = await call(fake, {
      action: "click",
      x: 10,
      y: 20,
      button: "right",
    });
    expect(result.status).toBe("ok");
    expect(fake.execs.at(-1)).toContain("mousemove");
    expect(fake.execs.at(-1)).toContain("3");
    // No argument is a string a shell would read as code.
    for (const arg of fake.execs.at(-1) ?? []) {
      expect(arg).not.toMatch(/[;|&`$<>]/);
    }
  });

  test("a screenshot comes back as an image, not text, and status says what runs", async () => {
    const fake = fakeManager();
    const shot = await call(fake, { action: "screenshot" });
    expect(shot.status).toBe("ok");
    expect(shot.output).toContain("1×1");
    const status = await call(fake, { action: "status" });
    expect(status.output).toContain(BOX);
    expect(status.output).toContain("running");
  });

  test("a device with no container runtime says so in one plain sentence", async () => {
    const fake = fakeManager(null);
    const status = await call(fake, { action: "status" });
    expect(status.output).toContain("no container runtime");
    const type = await call(fake, { action: "type", text: "hi" });
    expect(type.status).toBe("error");
    expect(type.error?.code).toBe("no_runtime");
    expect(fake.execs).toEqual([]);
  });

  test("no desktop running is a plain answer, not a crash", async () => {
    const fake = fakeManager();
    const empty = {
      ...fake,
      manager: { ...fake.manager, views: () => [] } as DesktopManager,
    };
    const result = await call(empty, { action: "screenshot" });
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("not_found");
    expect(result.error?.message).toContain("No desktop");
  });

  test("snapshot and guide work through the registered desktop tool", async () => {
    const fake = fakeManager();
    const snapJson = JSON.stringify({
      ok: true,
      backend: "atspi",
      viewport: { width: 100, height: 100 },
      windows: [{ id: "w1", app: "App", title: "Main", focused: true }],
      nodes: [
        {
          role: "push button",
          name: "OK",
          windowId: "w1",
          windowApp: "App",
          interactive: true,
          bounds: { x: 10, y: 10, width: 20, height: 10 },
          backendHandle: { kind: "box-atspi", appIndex: 0, path: [0] },
          source: "atspi",
        },
      ],
    });
    const manager = {
      ...fake.manager,
      exec: async (_id: DesktopBoxId, argv: readonly string[]) => {
        fake.execs.push([...argv]);
        if (argv.includes("cat")) {
          return { code: 0, stdout: PNG, stderr: "" };
        }
        if (argv.includes("python3")) {
          return {
            code: 0,
            stdout: new TextEncoder().encode(snapJson),
            stderr: "",
          };
        }
        return { code: 0, stdout: new Uint8Array(0), stderr: "" };
      },
    } as unknown as DesktopManager;
    const snap = await call({ manager }, { action: "snapshot" });
    expect(snap.status).toBe("ok");
    expect(snap.output).toContain('[e1] button "OK"');
    const guide = await call({ manager }, { action: "guide", x: 15, y: 15 });
    expect(guide.status).toBe("ok");
    expect(guide.output).toContain("read-only, no input sent");
  });
});

describe("RD-05: the desktop tool's start and ask_person", () => {
  test("start on no box creates and starts one, and the answer names the box", async () => {
    const scripted = scriptedManager({ boxes: [] });
    const result = await call(
      { manager: scripted.manager },
      { action: "start" },
    );
    expect(result.status).toBe("ok");
    expect(scripted.starts).toEqual([undefined]);
    expect(result.output).toContain("The desktop box is running");
    expect(result.output).toContain("dsb_created0001");
  });

  test("start on a stopped box restarts the same one, so its logins survive", async () => {
    const stopped: DesktopBoxView = {
      id: BOX,
      deviceId: fixtures.ids.pc,
      name: "Desktop",
      state: "stopped",
      createdAt: 1,
    };
    const scripted = scriptedManager({ boxes: [stopped] });
    const result = await call(
      { manager: scripted.manager },
      { action: "start" },
    );
    expect(scripted.starts).toEqual([BOX]);
    expect(result.output).toContain("The desktop box is running");
  });

  test("start on a running box says so without starting anything", async () => {
    const running: DesktopBoxView = {
      id: BOX,
      deviceId: fixtures.ids.pc,
      name: "Desktop",
      state: "running",
      createdAt: 1,
    };
    const scripted = scriptedManager({ boxes: [running] });
    const result = await call(
      { manager: scripted.manager },
      { action: "start" },
    );
    expect(scripted.starts).toEqual([]);
    expect(result.status).toBe("ok");
    expect(result.output).toContain("already running");
  });

  test("a start that is still downloading answers one progress sentence, not a blocked run", async () => {
    const pulling: DesktopBoxView = {
      id: BOX,
      deviceId: fixtures.ids.pc,
      name: "Desktop",
      state: "pulling",
      progress: 42,
      createdAt: 1,
    };
    const scripted = scriptedManager({ boxes: [pulling], hang: true });
    const result = await call(
      { manager: scripted.manager },
      { action: "start" },
      { startWaitMs: 100 },
    );
    expect(result.status).toBe("ok");
    expect(result.output).toContain("still downloading");
    expect(result.output).toContain("42%");
    expect(result.output).toContain("status");
    // The start that is already in flight is reported, never doubled with a second box.
    expect(scripted.starts).toEqual([]);
  });

  test("open now tells the bot to hand the desktop over with ask_person", async () => {
    const fake = fakeManager();
    const result = await call(fake, { action: "open" });
    expect(result.status).toBe("ok");
    expect(result.output).toContain("ask_person");
    expect(result.output).not.toContain("Settings");
  });

  test("ask_person hands the box over and Done returns the fixed sentence", async () => {
    const scripted = scriptedManager({
      boxes: [
        {
          id: BOX,
          deviceId: fixtures.ids.pc,
          name: "Desktop",
          state: "running",
          createdAt: 1,
        },
      ],
    });
    const activity: [DesktopBoxId, boolean][] = [];
    const result = await call(
      { manager: scripted.manager },
      { action: "ask_person", reason: "the site wants a 2FA code" },
      {
        driver: (hub, callId) => hub.desktopHandoff(callId, "done"),
        onHandoffActive: (boxId, active) => activity.push([boxId, active]),
      },
    );
    expect(result.status).toBe("ok");
    expect(result.output).toBe(
      "The person is done with the desktop. Take a screenshot or read the page before you continue.",
    );
    // The box was held for the hand-off and released, so the idle sweep never saw it free.
    expect(activity).toEqual([
      [BOX, true],
      [BOX, false],
    ]);
    // The wait ends with the box touched, so a long hand-off restarts its idle window.
    expect(scripted.touches.length).toBeGreaterThanOrEqual(2);
  });

  test("ask_person without a reason is refused before anything is asked", async () => {
    const fake = fakeManager();
    const result = await call(fake, { action: "ask_person" });
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("invalid_args");
  });

  test("a hand-off the person never finishes returns the timeout sentence", async () => {
    const fake = fakeManager();
    const result = await call(
      fake,
      { action: "ask_person", reason: "a CAPTCHA is in the way" },
      { driver: (hub, callId) => hub.desktopHandoff(callId, "expired") },
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("help_expired");
    expect(result.error?.message).toBe("The person did not finish in time.");
  });

  test("a hand-off the person gives up on says so, and the run resumes", async () => {
    const fake = fakeManager();
    const result = await call(
      fake,
      { action: "ask_person", reason: "a CAPTCHA is in the way" },
      { driver: (hub, callId) => hub.desktopHandoff(callId, "cancel") },
    );
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("person_couldnt_help");
  });

  test("ask_person without a running box is a plain answer, not a crash", async () => {
    const fake = fakeManager();
    const empty = {
      ...fake,
      manager: { ...fake.manager, views: () => [] } as DesktopManager,
    };
    const result = await call(empty, { action: "ask_person", reason: "2FA" });
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("not_found");
  });

  test("a first start that never settles answers its progress sentence inside the transport deadline, not a timeout", async () => {
    // PR #524 round 1 (Sol, finding 2): the progress wait used to equal the transport
    // deadline, which starts counting at dispatch — so a slow first pull raced its own
    // deadline and the model saw a timeout instead of the sentence. Here the deadline is
    // 4 s and the (injected, as production injects nothing) wait 1 s: the sentence must
    // get out first. The coupling of the real constants is pinned in
    // tests/security/desktop-handoff.test.ts.
    const scripted = scriptedManager({ boxes: [], hang: true });
    const result = await call(
      { manager: scripted.manager },
      { action: "start" },
      { startWaitMs: 1_000, toolTimeoutMs: 4_000 },
    );
    expect(result.status).toBe("ok");
    expect(result.output).toContain("still");
    expect(result.output).toContain("status");
  });
});

describe("RD-05 fix round: a cancel during the ask is not missed", () => {
  // PR #524 round 1 (Sol, finding 3): the abort listener used to go on only after the
  // ask, so a run cancelled while `desktophelp.open` was in flight left the handler
  // waiting on the ten-minute timer, holding the idle-exempt box for nobody. These
  // tests call the registered handler directly, with the real hand-off session over a
  // controllable link — the ask itself hangs, as an offline or slow Hub would leave it.

  const BOX_RUNNING: DesktopBoxView = {
    id: BOX,
    deviceId: fixtures.ids.pc,
    name: "Desktop",
    state: "running",
    createdAt: 1,
  };

  interface Direct {
    run(args: Record<string, unknown>): Promise<{
      status: string;
      output: string;
      error?: { code: string; message?: string };
    }>;
    abort(): void;
    answerAsk(): Promise<void>;
    activity: [DesktopBoxId, boolean][];
    closed: { callId: ToolCallId; helpId: DesktopHelpId; outcome: string }[];
    helpId: DesktopHelpId;
  }

  function direct(): Direct {
    const manager = {
      runtimeKind: "podman" as const,
      runtime: async () => "podman" as const,
      setDevice: () => {},
      reconcile: async () => {},
      views: () => [BOX_RUNNING],
      target: () => ({ id: BOX, port: 13_300 }),
      start: async () => BOX_RUNNING,
      stop: async () => BOX_RUNNING,
      remove: async () => true,
      touch: () => {},
      exec: async () => ({ code: 0, stdout: new Uint8Array(0), stderr: "" }),
      sweep: () => {},
      onStopped: () => {},
      dispose: () => {},
    } as unknown as DesktopManager;
    const activity: [DesktopBoxId, boolean][] = [];
    let handler:
      | ((args: unknown, ctx: ToolContext) => Promise<ToolOutput>)
      | undefined;
    const node = {
      registerTool: (
        _def: unknown,
        h: (args: unknown, ctx: ToolContext) => Promise<ToolOutput>,
      ) => {
        handler = h;
      },
    } as unknown as Node;
    registerDesktopTool(node, {
      manager,
      onHandoffActive: (boxId, active) => activity.push([boxId, active]),
    });
    const controller = new AbortController();
    let answerAsk!: (value: {
      helpId: DesktopHelpId;
      expiresAt: number;
    }) => void;
    const closed: {
      callId: ToolCallId;
      helpId: DesktopHelpId;
      outcome: string;
    }[] = [];
    const handoff = createDesktopHandoff({
      callId: "call_rd05direct1" as ToolCallId,
      link: () => ({
        open: () =>
          new Promise((resolve) => {
            answerAsk = resolve;
          }),
        closed: async (params) => {
          closed.push(
            params as {
              callId: ToolCallId;
              helpId: DesktopHelpId;
              outcome: string;
            },
          );
        },
      }),
    });
    const ctx: ToolContext = {
      callId: "call_rd05direct1" as ToolCallId,
      deviceId: fixtures.ids.pc,
      risk: "exec",
      signal: controller.signal,
      desktop: handoff,
      progress: () => {},
      registerSecret: () => {},
      registerDigits: () => {},
    };
    const helpId = "dhf_rd05direct01" as DesktopHelpId;
    return {
      run: (args) => {
        if (!handler) throw new Error("no handler registered");
        return handler(args, ctx);
      },
      abort: () => controller.abort(),
      answerAsk: async () => {
        answerAsk({ helpId, expiresAt: Date.now() + 10 * 60_000 });
      },
      activity,
      closed,
      helpId,
    };
  }

  test("a cancel while the ask is in flight settles the handler and releases the idle hold", async () => {
    const d = direct();
    const pending = d.run({ action: "ask_person", reason: "a 2FA code" });
    // Let the handler reach the ask, then cancel the run mid-ask.
    await Bun.sleep(30);
    d.abort();
    // Without the fix this hang never ends; the guard keeps the test honest and fast.
    const result = await Promise.race([
      pending,
      Bun.sleep(2_000).then(() => undefined),
    ]);
    expect(result).toBeDefined();
    expect(result?.status).toBe("error");
    expect(result?.error?.code).toBe("cancelled");
    // The idle-hold went on and came off; the box is not left exempt for ten minutes.
    expect(d.activity).toEqual([
      [BOX, true],
      [BOX, false],
    ]);
    // The ask's answer lands after the cancel: the card it opened is closed, not left to
    // the Hub's timer.
    await d.answerAsk();
    await Bun.sleep(20);
    expect(d.closed).toEqual([
      {
        callId: "call_rd05direct1" as ToolCallId,
        helpId: d.helpId,
        outcome: "expired",
      },
    ]);
  });

  test("a refused ask releases the idle hold and answers its fixed sentence", async () => {
    // The refused path (offline Hub, another user's device) must not leak the hold
    // either: one try/finally covers every way out.
    const manager = {
      runtimeKind: "podman" as const,
      runtime: async () => "podman" as const,
      setDevice: () => {},
      reconcile: async () => {},
      views: () => [BOX_RUNNING],
      target: () => ({ id: BOX, port: 13_300 }),
      start: async () => BOX_RUNNING,
      stop: async () => BOX_RUNNING,
      remove: async () => true,
      touch: () => {},
      exec: async () => ({ code: 0, stdout: new Uint8Array(0), stderr: "" }),
      sweep: () => {},
      onStopped: () => {},
      dispose: () => {},
    } as unknown as DesktopManager;
    const activity: [DesktopBoxId, boolean][] = [];
    let handler:
      | ((args: unknown, ctx: ToolContext) => Promise<ToolOutput>)
      | undefined;
    const node = {
      registerTool: (
        _def: unknown,
        h: (args: unknown, ctx: ToolContext) => Promise<ToolOutput>,
      ) => {
        handler = h;
      },
    } as unknown as Node;
    registerDesktopTool(node, {
      manager,
      onHandoffActive: (boxId, active) => activity.push([boxId, active]),
    });
    const handoff = createDesktopHandoff({
      callId: "call_rd05refuse1" as ToolCallId,
      // The Hub refuses the ask: a shared bot's run, or nobody to ask.
      link: () => ({
        open: () => Promise.reject(new Error("refused")),
        closed: async () => {},
      }),
    });
    const ctx: ToolContext = {
      callId: "call_rd05refuse1" as ToolCallId,
      deviceId: fixtures.ids.pc,
      risk: "exec",
      signal: new AbortController().signal,
      desktop: handoff,
      progress: () => {},
      registerSecret: () => {},
      registerDigits: () => {},
    };
    if (!handler) throw new Error("no handler registered");
    const result = await handler({ action: "ask_person", reason: "2FA" }, ctx);
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("help_unavailable");
    expect(activity).toEqual([
      [BOX, true],
      [BOX, false],
    ]);
  });
});
