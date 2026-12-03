import { describe, expect, test } from "bun:test";
import {
  type CommandResult,
  type RunCommand,
  X11Backend,
} from "./helper-backend.ts";

/** A PNG with a size in its header, as a capture would be. */
function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x89504e47);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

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
  test("a capture is a PNG and its size comes from the picture", async () => {
    const { run } = runner(forCommand({ import: { stdout: png(1280, 800) } }));
    const shot = await new X11Backend({ display: DISPLAY, run }).screenshot();
    expect(shot.width).toBe(1280);
    expect(shot.height).toBe(800);
    expect(shot.display).toBe("x11-0");
  });

  test("a desktop without ImageMagick's import is refused, not a crash", async () => {
    const { run } = runner(
      forCommand({ import: { missing: true }, magick: { missing: true } }),
    );
    const backend = new X11Backend({ display: DISPLAY, run });
    await expect(backend.screenshot()).rejects.toMatchObject({
      code: "no_backend",
    });
  });

  test("a capture of another display is refused", async () => {
    const { run } = runner(forCommand({ import: { stdout: png(1, 1) } }));
    const backend = new X11Backend({ display: DISPLAY, run });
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
});
