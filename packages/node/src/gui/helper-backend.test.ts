import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  A11Y_BUS_NAME,
  ATSPI_ACCESSIBLE_IFACE,
  ATSPI_ACTION_IFACE,
  ATSPI_CACHE_IFACE,
  ATSPI_COMPONENT_IFACE,
  ATSPI_REGISTRY_BUS,
  ATSPI_STATE,
  AtspiClient,
} from "./atspi.ts";
import { connectSessionBus, type DBusValue, Variant } from "./dbus.ts";
import {
  type CommandResult,
  createXi2KeyParser,
  GuiBackendError,
  type KeyWatcherProcess,
  type RunCommand,
  X11Backend,
  x11StrokeChunk,
} from "./helper-backend.ts";
import { OverrideMonitor } from "./override.ts";
import { FakeBus, TEST_UID } from "./testing/fake-bus.ts";
import { WaylandBackend } from "./wayland-backend.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

type Answer = Partial<CommandResult> & { missing?: boolean };

/**
 * A runner that answers by command and records what it was asked to run. The answer
 * may depend on which call it is: the pointer is somewhere else after it moved.
 */
function runner(
  answers: (cmd: readonly string[], call: number) => Answer | undefined,
): { run: RunCommand; calls: { cmd: readonly string[]; stdin?: string }[] } {
  const calls: { cmd: readonly string[]; stdin?: string }[] = [];
  const run: RunCommand = async (cmd, options) => {
    calls.push({
      cmd,
      ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
    });
    const answer = answers(cmd, calls.length - 1);
    if (answer?.missing) {
      throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    }
    return {
      code: answer?.code ?? 0,
      stdout: answer?.stdout ?? new Uint8Array(0),
      stderr: answer?.stderr ?? "",
    };
  };
  return { run, calls };
}

/** The answer for a command, whatever else was asked. */
function forCommand(
  answers: Record<string, Answer>,
): (cmd: readonly string[], call: number) => Answer | undefined {
  return (cmd) => answers[cmd.join(" ")] ?? answers[cmd[0] ?? ""];
}

const DISPLAY = ":0";

describe("N-20 the X11 desktop", () => {
  test("a native capture encodes PNG in-process and stop() detaches SHM cleanly", async () => {
    let closed = false;
    const rgba = new Uint8Array(16 * 12 * 4);
    rgba.fill(180);
    const backend = new X11Backend({
      display: DISPLAY,
      captureClient: {
        async capture() {
          return { rgba, width: 16, height: 12 };
        },
        close() {
          closed = true;
        },
      },
    });
    const shot = await backend.screenshot();
    expect(shot.width).toBe(16);
    expect(shot.height).toBe(12);
    expect(shot.display).toBe("x11-0");
    // Valid PNG magic header
    expect(Array.from(shot.png.subarray(0, 4))).toEqual([
      0x89, 0x50, 0x4e, 0x47,
    ]);
    backend.stop();
    expect(closed).toBe(true);
  });

  test("an unreachable X11 display socket is refused with no_backend, not a crash", async () => {
    const backend = new X11Backend({
      display: DISPLAY,
      captureClient: {
        async capture() {
          throw new GuiBackendError(
            "no_backend",
            "failed to connect to X11 socket",
          );
        },
        close() {},
      },
    });
    await expect(backend.screenshot()).rejects.toMatchObject({
      code: "no_backend",
    });
  });

  test("a capture of another display is refused", async () => {
    const backend = new X11Backend({
      display: DISPLAY,
      captureClient: {
        async capture() {
          return { rgba: new Uint8Array(4), width: 1, height: 1 };
        },
        close() {},
      },
    });
    await expect(backend.screenshot("x11-1")).rejects.toMatchObject({
      code: "display_not_found",
    });
  });

  test("a click moves the pointer there and presses the button", async () => {
    const { run, calls } = runner((cmd, call) => {
      if (cmd.join(" ") === "xdotool getmouselocation --shell") {
        // The pointer is elsewhere before the move, and where it was asked to go after.
        return {
          stdout: text(call === 0 ? "X=0\nY=0\n" : "X=10\nY=20\n"),
        };
      }
      return undefined;
    });
    const at = await new X11Backend({ display: DISPLAY, run }).mouse({
      id: "r1",
      op: "mouse",
      action: "click",
      x: 10,
      y: 20,
      button: "left",
    });
    expect(at).toEqual({ x: 10, y: 20 });
    expect(calls.map((c) => c.cmd.join(" "))).toEqual([
      "xdotool getmouselocation --shell",
      "xdotool mousemove --sync 10 20",
      "xdotool click --repeat 1 --delay 120 1",
      "xdotool getmouselocation --shell",
    ]);
  });

  test("a click where the pointer already is moves nothing", async () => {
    const { run, calls } = runner(
      forCommand({
        "xdotool getmouselocation --shell": { stdout: text("X=10\nY=20\n") },
      }),
    );
    await new X11Backend({ display: DISPLAY, run }).mouse({
      id: "r1",
      op: "mouse",
      action: "click",
      x: 10,
      y: 20,
      button: "left",
    });
    expect(calls.map((c) => c.cmd.join(" "))).not.toContain(
      "xdotool mousemove --sync 10 20",
    );
  });

  test("typed text goes in on stdin, never in the command line", async () => {
    const { run, calls } = runner(forCommand({ xdotool: {} }));
    await new X11Backend({ display: DISPLAY, run }).keyboard({
      id: "r1",
      op: "keyboard",
      action: "type",
      text: "a secret",
    });
    expect(calls[0]?.stdin).toBe("a secret");
    expect(calls[0]?.cmd.join(" ")).not.toContain("secret");
  });

  test("a hotkey is one key chord", async () => {
    const { run, calls } = runner(forCommand({ xdotool: {} }));
    await new X11Backend({ display: DISPLAY, run }).keyboard({
      id: "r1",
      op: "keyboard",
      action: "hotkey",
      keys: ["ctrl", "alt", "t"],
    });
    expect(calls[0]?.cmd).toEqual(["xdotool", "key", "ctrl+alt+t"]);
  });

  test("the window list is the desktop's own, with the focused window marked", async () => {
    // `wmctrl -lxG`: the window, the desktop it is on, the geometry, the WM_CLASS, the
    // host and the title.
    const listing = [
      "0x00400024  0 583  401  116  52   xmessage.Xmessage     homelab xmessage",
      "0x00400025  0 -10 0  200  100  keepass.KeePassXC      homelab vault",
    ].join("\n");
    const { run } = runner(
      forCommand({
        "wmctrl -lxG": { stdout: text(listing) },
        // `xprop` writes the property on stdout.
        "xprop -root _NET_ACTIVE_WINDOW": {
          stdout: text("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x400024\n"),
        },
        "xdotool getdisplaygeometry": { stdout: text("1280 800\n") },
      }),
    );
    const { displays, windows } = await new X11Backend({
      display: DISPLAY,
      run,
    }).windows();
    expect(displays).toEqual([
      { id: "x11-0", name: "X11 :0", width: 1280, height: 800, primary: true },
    ]);
    expect(windows[0]).toMatchObject({
      id: "0x00400024",
      app: "Xmessage",
      title: "xmessage",
      focused: true,
      // The geometry is the third to sixth column, after the desktop.
      x: 583,
      y: 401,
      width: 116,
      height: 52,
    });
    // A window left of the origin is cut to the on-screen part, keeping its far edge:
    // it spans [-10, 190), not [0, 200).
    expect(windows[1]).toMatchObject({ app: "KeePassXC", x: 0, width: 190 });
  });

  test("a window with no title is still a window the deny-list can see", async () => {
    const { run } = runner(
      forCommand({
        "wmctrl -lxG": {
          stdout: text(
            "0x00400026  0 10 20  30  40  keepass.KeePassXC  homelab\n",
          ),
        },
        "xdotool getdisplaygeometry": { stdout: text("1280 800\n") },
      }),
    );
    const { windows } = await new X11Backend({
      display: DISPLAY,
      run,
    }).windows();
    expect(windows[0]).toMatchObject({ app: "KeePassXC", title: "" });
  });

  test("a desktop that will not list its windows is refused, not guessed at", async () => {
    const { run } = runner(
      forCommand({
        // No window manager: wmctrl cannot list anything.
        "wmctrl -lxG": {
          code: 1,
          stderr: "Cannot get client list properties.",
        },
        "xdotool getdisplaygeometry": { stdout: text("1280 800\n") },
      }),
    );
    // The deny-list reads this list, so an empty one would let the helper act blind.
    await expect(
      new X11Backend({ display: DISPLAY, run }).windows(),
    ).rejects.toMatchObject({ code: "unsupported" });
  });

  test("XI2 parser detects Escape (keycode 9), deduplicates paired RawKeyPress+KeyPress, and resets on other keys", () => {
    const keys: string[] = [];
    const feed = createXi2KeyParser((k) => keys.push(k));

    // One physical Escape emitting paired RawKeyPress + KeyPress counts ONCE.
    feed(
      [
        "EVENT type 13 (RawKeyPress)",
        "    device: 3 (10)",
        "    detail: 9",
        "EVENT type 2 (KeyPress)",
        "    device: 2 (10)",
        "    detail: 9",
        "EVENT type 14 (RawKeyRelease)",
        "    detail: 9",
        "",
      ].join("\n"),
    );
    expect(keys).toEqual(["Escape"]);

    // Chunk split mid-line, non-Escape keycode 38, then KeyPress-only Escape.
    feed("EVENT type 13 (RawKey");
    feed("Press)\n    detail: 38\nEVENT type 2 (KeyPress)\n    detail: 9\n");
    expect(keys).toEqual(["Escape", "key_38", "Escape"]);
  });

  test("X11Backend xinput watcher trips kill_switch on user Esc+Esc, suppresses bot-injected keys, cleans up on stop(), and degrades if absent", async () => {
    let now = 1_000;
    const override = new OverrideMonitor({ now: () => now });
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let killed = false;
    const stdout = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const proc: KeyWatcherProcess = {
      stdout,
      kill: () => {
        killed = true;
        try {
          controller?.close();
        } catch {
          // already closed
        }
      },
    };

    const enc = new TextEncoder();
    const pushXi2 = (keycode: number) => {
      controller?.enqueue(
        enc.encode(`EVENT type 13 (RawKeyPress)\n    detail: ${keycode}\n`),
      );
    };

    let releaseKeyboard: (() => void) | undefined;
    const run: RunCommand = async () => {
      await new Promise<void>((resolve) => {
        releaseKeyboard = resolve;
      });
      return { code: 0, stdout: new Uint8Array(), stderr: "" };
    };

    const backend = new X11Backend({
      display: DISPLAY,
      run,
      override,
      spawnKeyWatcher: () => proc,
    });
    backend.start();

    // While backend.keyboard() is actively injecting, Escape events are suppressed!
    const typing = backend.keyboard({
      id: "k1",
      op: "keyboard",
      action: "press",
      key: "escape",
    });
    pushXi2(9);
    now += 100;
    pushXi2(9);
    await new Promise((r) => setTimeout(r, 15));
    expect(override.check()).toEqual({ ok: true });
    releaseKeyboard?.();
    await typing;

    // Real user Esc+Esc after injection completes trips kill_switch!
    now += 100;
    pushXi2(9);
    now += 150;
    pushXi2(9);
    await new Promise((r) => setTimeout(r, 15));
    expect(override.check()).toEqual({ ok: false, code: "kill_switch" });

    // stop() kills the xinput watcher cleanly.
    backend.stop();
    expect(killed).toBe(true);

    // Absent xinput degrades gracefully with zero errors.
    const noXinput = new X11Backend({
      display: DISPLAY,
      override: new OverrideMonitor(),
      spawnKeyWatcher: () => null,
    });
    expect(() => noXinput.start()).not.toThrow();
    expect(() => noXinput.stop()).not.toThrow();
  });

  test("X11Backend and WaylandBackend both wire AT-SPI2 a11yTree/a11yAct and exclude protected apps pre-query", async () => {
    const dir = mkdtempSync(join(tmpdir(), "backend-atspi-"));
    const sessionBus = await FakeBus.start(dir);
    const a11yDir = mkdtempSync(join(tmpdir(), "backend-atspi-a11y-"));
    const a11yBus = await FakeBus.start(a11yDir);
    cleanups.push(async () => {
      await a11yBus.stop();
      await sessionBus.stop();
      rmSync(dir, { recursive: true, force: true });
      rmSync(a11yDir, { recursive: true, force: true });
    });

    sessionBus.serve(A11Y_BUS_NAME, (msg) =>
      msg.member === "GetAddress"
        ? { signature: "s", body: [`unix:path=${a11yBus.path}`] }
        : undefined,
    );

    const STATE_VISIBLE =
      (1 << ATSPI_STATE.ENABLED) |
      (1 << ATSPI_STATE.SENSITIVE) |
      (1 << ATSPI_STATE.SHOWING) |
      (1 << ATSPI_STATE.VISIBLE);
    const appBus = "org.bokybot.Files";
    const vaultBus = "org.bokybot.Bitwarden";
    const vaultQueries: string[] = [];
    const clicks: string[] = [];

    a11yBus.serve(ATSPI_REGISTRY_BUS, (msg) =>
      msg.interface === ATSPI_ACCESSIBLE_IFACE && msg.member === "GetChildren"
        ? {
            signature: "a(so)",
            body: [
              [
                [appBus, "/app"],
                [vaultBus, "/app"],
              ],
            ],
          }
        : undefined,
    );
    a11yBus.serve(appBus, (msg) => {
      if (msg.member === "Get" && msg.path === "/app") {
        return { signature: "v", body: [new Variant("s", "Files")] };
      }
      if (msg.interface === ATSPI_CACHE_IFACE && msg.member === "GetItems") {
        const items: DBusValue[] = [
          [
            [appBus, "/app"],
            [appBus, "/app"],
            [appBus, "/app"],
            0,
            0,
            [ATSPI_ACCESSIBLE_IFACE],
            "Files",
            75,
            "",
            [STATE_VISIBLE, 0],
          ],
          [
            [appBus, "/btn"],
            [appBus, "/app"],
            [appBus, "/app"],
            0,
            0,
            [ATSPI_ACCESSIBLE_IFACE, ATSPI_COMPONENT_IFACE, ATSPI_ACTION_IFACE],
            "Open",
            43,
            "",
            [STATE_VISIBLE, 0],
          ],
        ];
        return { signature: "a((so)(so)(so)iiassusau)", body: [items] };
      }
      if (
        msg.interface === ATSPI_COMPONENT_IFACE &&
        msg.member === "GetExtents"
      ) {
        return { signature: "(iiii)", body: [[10, 10, 80, 30]] };
      }
      if (msg.interface === ATSPI_ACTION_IFACE && msg.member === "GetActions") {
        return { signature: "a(sss)", body: [[["click", "Click", ""]]] };
      }
      if (msg.interface === ATSPI_ACTION_IFACE && msg.member === "DoAction") {
        clicks.push(msg.path ?? "");
        return { signature: "b", body: [true] };
      }
      return undefined;
    });
    a11yBus.serve(vaultBus, (msg) => {
      if (msg.member === "Get" && msg.path === "/app") {
        return { signature: "v", body: [new Variant("s", "Bitwarden")] };
      }
      vaultQueries.push(`${msg.interface ?? ""}.${msg.member ?? ""}`);
      return { signature: "(iiii)", body: [[0, 0, 100, 30]] };
    });

    const makeAtspi = () =>
      new AtspiClient({
        connectSession: () =>
          connectSessionBus({
            address: `unix:path=${sessionBus.path}`,
            uid: TEST_UID,
          }),
        connectA11y: (address) => connectSessionBus({ address, uid: TEST_UID }),
      });

    const x11 = new X11Backend({ display: DISPLAY, atspi: makeAtspi() });
    cleanups.push(() => x11.stop());
    const x11Tree = await x11.a11yTree({ id: "t1", op: "a11y_tree" });
    expect(x11Tree.available).toBe(true);
    expect(x11Tree.nodes.map((n) => n.name)).toEqual(["Open"]);
    await x11.a11yAct({
      id: "a1",
      op: "a11y_act",
      handle: { kind: "atspi", busName: appBus, objectPath: "/btn" },
      action: "click",
    });

    const wayland = new WaylandBackend({ atspi: makeAtspi() });
    cleanups.push(() => wayland.close());
    const wlTree = await wayland.a11yTree({ id: "t2", op: "a11y_tree" });
    expect(wlTree.available).toBe(true);
    expect(wlTree.nodes.map((n) => n.name)).toEqual(["Open"]);
    await wayland.a11yAct({
      id: "a2",
      op: "a11y_act",
      handle: { kind: "atspi", busName: appBus, objectPath: "/btn" },
      action: "click",
    });

    expect(clicks).toEqual(["/btn", "/btn"]);
    expect(vaultQueries).toEqual([]);
  });

  test("X11Backend.releaseCapture() closes captureClient without killing the xinput double-Escape watcher, and screenshot() zeroes raw RGBA", async () => {
    const override = new OverrideMonitor();
    let watcherKilled = false;
    let captureCloses = 0;
    let streamController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    const stdout = new ReadableStream<Uint8Array>({
      start(c) {
        streamController = c;
      },
    });
    const rawRgba = new Uint8Array(4 * 4 * 4).fill(123);
    const backend = new X11Backend({
      display: DISPLAY,
      override,
      spawnKeyWatcher: () => ({
        stdout,
        kill() {
          watcherKilled = true;
        },
      }),
      captureClient: {
        async capture() {
          return { rgba: rawRgba, width: 4, height: 4 };
        },
        close() {
          captureCloses += 1;
        },
      },
    });
    cleanups.push(() => backend.stop());

    backend.start();
    const unsub = override.addTripListener(() => {
      backend.releaseCapture();
    });
    cleanups.push(unsub);

    const shot = await backend.screenshot();
    expect(shot.width).toBe(4);
    expect(rawRgba.every((b) => b === 0)).toBe(true);

    const enc = new TextEncoder();
    const sendDoubleEsc = () => {
      streamController?.enqueue(
        enc.encode(
          "EVENT type 13 (RawKeyPress)\n    detail: 9\nEVENT type 13 (RawKeyPress)\n    detail: 9\n",
        ),
      );
    };

    // First double-Escape trips override -> releaseCapture() closes captureClient,
    // but xinput watcher stays alive!
    sendDoubleEsc();
    await Bun.sleep(20);
    expect(override.check()).toEqual({ ok: false, code: "kill_switch" });
    expect(captureCloses).toBe(1);
    expect(watcherKilled).toBe(false);

    // Resume and send a SECOND double-Escape -> watcher still trips!
    override.resume();
    expect(override.check()).toEqual({ ok: true });
    sendDoubleEsc();
    await Bun.sleep(20);
    expect(override.check()).toEqual({ ok: false, code: "kill_switch" });
    expect(watcherKilled).toBe(false);

    // stop() kills the watcher cleanly.
    backend.stop();
    expect(watcherKilled).toBe(true);
  });

  test("X11Backend.focusWindow enforces SEC-40 on raw wmctrl list, validates 0x hex id, runs wmctrl -i -a, and settles geometry", async () => {
    let now = 1_000;
    let activeHex = "0x00400001";
    let focusedOnce = false;
    const listing = [
      "0x00400001  0 10  20  800  600  firefox.Firefox       host Docs",
      "0x00400002  0 50  50  500  400  keepass.KeePassXC     host Vault",
    ].join("\n");

    const { run, calls } = runner((cmd) => {
      const joined = cmd.join(" ");
      if (joined === "wmctrl -lxG") return { stdout: text(listing) };
      if (joined === "xdotool getdisplaygeometry") {
        return { stdout: text("1920 1080\n") };
      }
      if (joined === "xprop -root _NET_ACTIVE_WINDOW") {
        return {
          stdout: text(
            `_NET_ACTIVE_WINDOW(WINDOW): window id # ${activeHex}\n`,
          ),
        };
      }
      if (joined === "wmctrl -i -a 0x00400001") {
        focusedOnce = true;
        activeHex = "0x00400001";
        return {};
      }
      return {};
    });

    const backend = new X11Backend({
      display: DISPLAY,
      run,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });

    // Invalid non-hex ID refused without calling wmctrl -i -a.
    await expect(backend.focusWindow("not-hex")).rejects.toMatchObject({
      code: "unsupported",
    });

    // Protected window refused fail-closed without calling wmctrl -i -a.
    await expect(backend.focusWindow("0x00400002")).rejects.toMatchObject({
      code: "gui_protected_app",
    });
    expect(calls.some((c) => c.cmd.includes("-a"))).toBe(false);

    // Safe window is focused, but because KeePassXC is visible on screen, post-focus check refuses!
    await expect(backend.focusWindow("0x00400001")).rejects.toMatchObject({
      code: "gui_protected_app",
    });
    expect(focusedOnce).toBe(true);

    // When no protected window is on screen, focusWindow settles and returns the window.
    const safeListing =
      "0x00400001  0 10  20  800  600  firefox.Firefox       host Docs\n";
    const safeRun = runner((cmd) => {
      const joined = cmd.join(" ");
      if (joined === "wmctrl -lxG") return { stdout: text(safeListing) };
      if (joined === "xdotool getdisplaygeometry") {
        return { stdout: text("1920 1080\n") };
      }
      if (joined === "xprop -root _NET_ACTIVE_WINDOW") {
        return {
          stdout: text("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x00400001\n"),
        };
      }
      return {};
    });
    const safeBackend = new X11Backend({
      display: DISPLAY,
      run: safeRun.run,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const settled = await safeBackend.focusWindow("0x00400001");
    expect(settled).toMatchObject({
      id: "0x00400001",
      app: "Firefox",
      focused: true,
    });
    expect(
      safeRun.calls.some((c) => c.cmd.join(" ") === "wmctrl -i -a 0x00400001"),
    ).toBe(true);
  });
});

describe("X11 gui_batch primitives", () => {
  const listing = [
    "0x00400024  0 0 0  1280  800   gedit.Gedit     homelab notes",
    "0x00400025  0 -10 0  200  100  keepass.KeePassXC      homelab vault",
  ].join("\n");
  const answers = forCommand({
    "wmctrl -lxG": { stdout: text(listing) },
    "xprop -root _NET_ACTIVE_WINDOW": {
      stdout: text("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x400024\n"),
    },
    "xdotool getdisplaygeometry": { stdout: text("1280 800\n") },
    "xdotool getmouselocation --shell": { stdout: text("X=0\nY=0\n") },
    "xprop -id 0x00400024 _NET_WM_STATE": {
      stdout: text("_NET_WM_STATE(ATOM) = _NET_WM_STATE_MAXIMIZED_VERT\n"),
    },
  });
  const xdotool = (calls: { cmd: readonly string[] }[]) =>
    calls
      .map((c) => c.cmd.join(" "))
      .filter(
        (c) =>
          c.startsWith("xdotool mouse") || c.startsWith("xdotool mousemove"),
      );

  test("a stroke chains moves per chunk and always releases the button", async () => {
    const { run, calls } = runner(answers);
    const backend = new X11Backend({
      display: DISPLAY,
      run,
      sleep: async () => {},
    });
    const points = Array.from({ length: 20 }, (_, i) => ({ x: 10 + i, y: 50 }));
    const at = await backend.stroke(
      { points, button: "left", stepMs: 8 },
      undefined,
      { pace: "fast" },
    );
    expect(at).toEqual({ x: 29, y: 50 });
    const cmds = xdotool(calls);
    expect(cmds[0]).toBe("xdotool mousemove --sync 10 50");
    expect(cmds[1]).toBe("xdotool mousedown 1");
    // 19 remaining points: one chained invocation of 16, then one of 3.
    expect(cmds[2]?.split(" mousemove ").length).toBe(17);
    expect(cmds[2]).toContain(" sleep 0.008");
    expect(cmds[3]?.split(" mousemove ").length).toBe(4);
    expect(cmds.at(-1)).toBe("xdotool mouseup 1");
  });

  test("a hook refusal mid-stroke sends no further moves and still releases", async () => {
    const { run, calls } = runner(answers);
    const backend = new X11Backend({
      display: DISPLAY,
      run,
      sleep: async () => {},
    });
    const points = Array.from({ length: 20 }, (_, i) => ({ x: 10 + i, y: 50 }));
    await expect(
      backend.stroke(
        { points, button: "right", stepMs: 0 },
        {
          beforePoint: async (_x, _y, i) => {
            if (i === 5) throw new GuiBackendError("gui_protected_app", "test");
          },
        },
      ),
    ).rejects.toMatchObject({ code: "gui_protected_app" });
    expect(xdotool(calls)).toEqual([
      "xdotool mousemove --sync 10 50",
      "xdotool mousedown 3",
      "xdotool mouseup 3",
    ]);
  });

  test("arrange maximize uses EWMH state via wmctrl, after the guarded focus", async () => {
    const { run, calls } = runner((cmd, call) =>
      cmd.join(" ") === "wmctrl -lxG"
        ? { stdout: text(listing.split("\n")[0] ?? "") }
        : answers(cmd, call),
    );
    let now = 0;
    const backend = new X11Backend({
      display: DISPLAY,
      run,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const w = await backend.arrangeWindow("0x00400024", "maximize");
    const wm = calls
      .map((c) => c.cmd.join(" "))
      .filter((c) => c.startsWith("wmctrl -i"));
    expect(wm).toEqual([
      "wmctrl -i -a 0x00400024",
      "wmctrl -i -r 0x00400024 -b remove,fullscreen",
      "wmctrl -i -r 0x00400024 -b add,maximized_vert,maximized_horz",
    ]);
    expect(w).toMatchObject({ id: "0x00400024", fullscreen: false });
  });

  test("arrange refuses a protected window before any wmctrl action", async () => {
    const { run, calls } = runner(answers);
    const backend = new X11Backend({ display: DISPLAY, run });
    await expect(
      backend.arrangeWindow("0x00400025", "fullscreen"),
    ).rejects.toMatchObject({ code: "gui_protected_app" });
    expect(
      calls.filter((c) => c.cmd.join(" ").startsWith("wmctrl -i")),
    ).toEqual([]);
  });

  test("raw window boxes keep their unclipped geometry", async () => {
    const { run } = runner(answers);
    const raw = await new X11Backend({ display: DISPLAY, run }).rawWindows();
    expect(raw).toContainEqual({
      id: "0x00400025",
      x: -10,
      y: 0,
      width: 200,
      height: 100,
    });
  });
});

describe("x11StrokeChunk", () => {
  test("one xdotool chunk never plays longer than the 250 ms window re-check", () => {
    expect(x11StrokeChunk(0)).toBe(16);
    expect(x11StrokeChunk(8)).toBe(16);
    expect(x11StrokeChunk(16)).toBe(15);
    expect(x11StrokeChunk(100)).toBe(2);
    expect(x11StrokeChunk(200)).toBe(1);
    for (const stepMs of [1, 8, 15, 16, 17, 50, 125, 126, 200]) {
      expect(x11StrokeChunk(stepMs) * stepMs).toBeLessThanOrEqual(
        Math.max(250, stepMs),
      );
    }
  });
});
