import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UmbrielDisplay } from "./umbriel-windows.ts";
import {
  buildXkbKeymap,
  createLibcWaylandTransport,
  decodeWaylandMessages,
  encodeWaylandMessage,
  type RawWaylandMessage,
  type WaylandTransport,
  WaylandVirtualInput,
  waylandSocketPath,
} from "./wayland-input.ts";

interface SentPacket {
  readonly msg: RawWaylandMessage;
  readonly keymap?: Uint8Array;
}

/**
 * In-memory fake Wayland compositor implementing `wl_display`, `wl_registry`,
 * `wl_callback`, `zwlr_virtual_pointer_manager_v1`, and `zwp_virtual_keyboard_manager_v1`.
 */
function createFakeWaylandServer(
  options: {
    exposePointer?: boolean;
    exposeKeyboard?: boolean;
    protocolErrorOn?: { opcode: number; message: string };
  } = {},
) {
  const exposePointer = options.exposePointer ?? true;
  const exposeKeyboard = options.exposeKeyboard ?? true;
  const sent: SentPacket[] = [];
  const replyQueue: Uint8Array[] = [];
  let registryId = 0;

  const enqueue = (bytes: Uint8Array) => {
    replyQueue.push(bytes);
  };

  const transport: WaylandTransport = {
    send(bytes, keymapPayload) {
      const { messages } = decodeWaylandMessages(bytes);
      for (const msg of messages) {
        sent.push(
          keymapPayload !== undefined
            ? { msg, keymap: keymapPayload }
            : { msg },
        );
        if (
          options.protocolErrorOn !== undefined &&
          msg.opcode === options.protocolErrorOn.opcode &&
          msg.objectId > 2
        ) {
          enqueue(
            encodeWaylandMessage(1, 0, [
              { kind: "u32", value: msg.objectId },
              { kind: "u32", value: 1 },
              { kind: "string", value: options.protocolErrorOn.message },
            ]),
          );
          continue;
        }
        // wl_display.get_registry
        if (msg.objectId === 1 && msg.opcode === 1) {
          registryId = new DataView(
            msg.payload.buffer,
            msg.payload.byteOffset,
            msg.payload.byteLength,
          ).getUint32(0, true);
          enqueue(
            encodeWaylandMessage(registryId, 0, [
              { kind: "u32", value: 10 },
              { kind: "string", value: "wl_seat" },
              { kind: "u32", value: 9 },
            ]),
          );
          if (exposePointer) {
            enqueue(
              encodeWaylandMessage(registryId, 0, [
                { kind: "u32", value: 11 },
                { kind: "string", value: "zwlr_virtual_pointer_manager_v1" },
                { kind: "u32", value: 2 },
              ]),
            );
          }
          if (exposeKeyboard) {
            enqueue(
              encodeWaylandMessage(registryId, 0, [
                { kind: "u32", value: 12 },
                { kind: "string", value: "zwp_virtual_keyboard_manager_v1" },
                { kind: "u32", value: 1 },
              ]),
            );
          }
        }
        // wl_display.sync -> wl_callback.done + wl_display.delete_id
        if (msg.objectId === 1 && msg.opcode === 0) {
          const cbId = new DataView(
            msg.payload.buffer,
            msg.payload.byteOffset,
            msg.payload.byteLength,
          ).getUint32(0, true);
          enqueue(encodeWaylandMessage(cbId, 0, [{ kind: "u32", value: 1 }]));
          enqueue(encodeWaylandMessage(1, 1, [{ kind: "u32", value: cbId }]));
        }
      }
    },
    async recv() {
      const next = replyQueue.shift();
      if (next === undefined) {
        throw new Error("no queued Wayland reply");
      }
      return next;
    },
    close() {},
  };

  return { transport, sent };
}

const DISPLAYS: readonly UmbrielDisplay[] = [
  {
    id: "HDMI-A-1",
    name: "HDMI-A-1",
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    primary: false,
  },
  {
    id: "eDP-1",
    name: "eDP-1",
    x: 1920,
    y: 0,
    width: 1734,
    height: 1084,
    primary: true,
  },
];

describe("Wayland wire framing and socket path", () => {
  test("encodes and decodes messages including padded strings", () => {
    const a = encodeWaylandMessage(2, 0, [
      { kind: "u32", value: 42 },
      { kind: "string", value: "wl_seat" },
      { kind: "u32", value: 9 },
    ]);
    const b = encodeWaylandMessage(1, 0, [{ kind: "u32", value: 3 }]);
    const combined = new Uint8Array(a.byteLength + b.byteLength);
    combined.set(a, 0);
    combined.set(b, a.byteLength);

    const { messages, rest } = decodeWaylandMessages(combined);
    expect(rest.byteLength).toBe(0);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.objectId).toBe(2);
    expect(messages[1]?.objectId).toBe(1);
  });

  test("resolves waylandSocketPath safely", () => {
    expect(
      waylandSocketPath({
        XDG_RUNTIME_DIR: "/run/user/1000",
        WAYLAND_DISPLAY: "wayland-0",
      }),
    ).toBe("/run/user/1000/wayland-0");
    expect(
      waylandSocketPath({ WAYLAND_DISPLAY: "/run/user/1000/wayland-0" }),
    ).toBe("/run/user/1000/wayland-0");
    expect(
      waylandSocketPath({
        XDG_RUNTIME_DIR: "/run/user/1000",
        WAYLAND_DISPLAY: "../escape",
      }),
    ).toBeNull();
    expect(waylandSocketPath({})).toBeNull();
  });
});

describe("buildXkbKeymap", () => {
  test("generates NUL-terminated XKB v1 keymap with modifiers and Unicode keysyms", () => {
    const built = buildXkbKeymap([0x61, 0xffe3, 0x01002192, 0xff0d]);
    expect(built.bytes[built.bytes.byteLength - 1]).toBe(0);
    const text = new TextDecoder().decode(
      built.bytes.subarray(0, built.bytes.byteLength - 1),
    );
    expect(text).toContain("xkb_keymap {");
    expect(text).toContain("0x0061");
    expect(text).toContain("0xffe3");
    expect(text).toContain("0x1002192");
    expect(text).toContain("modifier_map Control");
    expect(built.evdevBySym.size).toBe(4);
    expect(built.evdevBySym.get(0x61)).toBe(30); // KEY_A
    expect(built.evdevBySym.get(0xffe3)).toBe(29); // KEY_LEFTCTRL
    expect(built.evdevBySym.get(0xff0d)).toBe(28); // KEY_ENTER
    // Unmapped Unicode keysym uses spare evdev pool 190..247 (never KEY_ESC=1).
    const unicodeCode = built.evdevBySym.get(0x01002192) ?? 0;
    expect(unicodeCode).toBeGreaterThanOrEqual(190);
    expect(unicodeCode).toBeLessThanOrEqual(247);
  });

  test("maps real Linux evdev keycodes (never KEY_ESC=1 for Space/Enter/Arrows/letters) and XKB = evdev + 8", () => {
    const built = buildXkbKeymap([
      0xff1b, // Escape -> 1
      0x20, // Space -> 57
      0xff0d, // Return -> 28
      0xff08, // BackSpace -> 14
      0xff09, // Tab -> 15
      0xff51, // Left -> 105
      0xff52, // Up -> 103
      0xff53, // Right -> 106
      0xff54, // Down -> 108
      0xffbe, // F1 -> 59
      0xffc9, // F12 -> 88
      0xffe1, // Shift_L -> 42
      0xffe3, // Control_L -> 29
      0xffe9, // Alt_L -> 56
      0xffeb, // Super_L -> 125
      0x71, // q -> 16
      0x31, // 1 -> 2
      0x30, // 0 -> 11
    ]);
    expect(built.evdevBySym.get(0xff1b)).toBe(1);
    expect(built.evdevBySym.get(0x20)).toBe(57);
    expect(built.evdevBySym.get(0xff0d)).toBe(28);
    expect(built.evdevBySym.get(0xff08)).toBe(14);
    expect(built.evdevBySym.get(0xff09)).toBe(15);
    expect(built.evdevBySym.get(0xff51)).toBe(105);
    expect(built.evdevBySym.get(0xff52)).toBe(103);
    expect(built.evdevBySym.get(0xff53)).toBe(106);
    expect(built.evdevBySym.get(0xff54)).toBe(108);
    expect(built.evdevBySym.get(0xffbe)).toBe(59);
    expect(built.evdevBySym.get(0xffc9)).toBe(88);
    expect(built.evdevBySym.get(0xffe1)).toBe(42);
    expect(built.evdevBySym.get(0xffe3)).toBe(29);
    expect(built.evdevBySym.get(0xffe9)).toBe(56);
    expect(built.evdevBySym.get(0xffeb)).toBe(125);
    expect(built.evdevBySym.get(0x71)).toBe(16);
    expect(built.evdevBySym.get(0x31)).toBe(2);
    expect(built.evdevBySym.get(0x30)).toBe(11);

    const text = new TextDecoder().decode(
      built.bytes.subarray(0, built.bytes.byteLength - 1),
    );
    // Space evdev 57 -> XKB keycode 65
    expect(text).toContain("<K57> = 65;");
    // Return evdev 28 -> XKB keycode 36
    expect(text).toContain("<K28> = 36;");
    // Left evdev 105 -> XKB keycode 113
    expect(text).toContain("<K105> = 113;");
  });
});

describe("WaylandVirtualInput", () => {
  test("drives zwlr_virtual_pointer_v1 across multi-monitor layout and rejects out-of-bounds", async () => {
    const fake = createFakeWaylandServer();
    const input = new WaylandVirtualInput({
      env: { XDG_RUNTIME_DIR: "/run/user/1000", WAYLAND_DISPLAY: "wayland-0" },
      connect: () => fake.transport,
      now: () => 1000,
    });

    const pos = await input.mouse(
      {
        id: "m1",
        op: "mouse",
        action: "click",
        x: 2020,
        y: 500,
        button: "left",
      },
      DISPLAYS,
    );
    expect(pos).toEqual({ x: 2020, y: 500 });

    // Check motion_absolute args: relX=2020, relY=500, extentW=1920+1734=3654, extentH=1084
    const motion = fake.sent.find(
      (p) =>
        p.msg.objectId > 2 &&
        p.msg.opcode === 1 &&
        p.msg.payload.byteLength === 20,
    );
    expect(motion).toBeDefined();
    if (motion !== undefined) {
      const view = new DataView(
        motion.msg.payload.buffer,
        motion.msg.payload.byteOffset,
        motion.msg.payload.byteLength,
      );
      expect(view.getUint32(4, true)).toBe(2020);
      expect(view.getUint32(8, true)).toBe(500);
      expect(view.getUint32(12, true)).toBe(3654);
      expect(view.getUint32(16, true)).toBe(1084);
    }

    // Button down (272, 1) and up (272, 0)
    const buttons = fake.sent.filter(
      (p) =>
        p.msg.objectId > 2 &&
        p.msg.opcode === 2 &&
        p.msg.payload.byteLength === 12,
    );
    expect(buttons).toHaveLength(2);

    await expect(
      input.mouse(
        {
          id: "m2",
          op: "mouse",
          action: "move",
          x: 9999,
          y: 10,
          button: "left",
        },
        DISPLAYS,
      ),
    ).rejects.toMatchObject({ code: "out_of_bounds" });

    input.close();
  });

  test("drives zwp_virtual_keyboard_v1 for type, press, and hotkeys with modifier masks", async () => {
    const fake = createFakeWaylandServer();
    const input = new WaylandVirtualInput({
      env: { XDG_RUNTIME_DIR: "/run/user/1000", WAYLAND_DISPLAY: "wayland-0" },
      connect: () => fake.transport,
      now: () => 2000,
    });

    await input.keyboard({
      id: "k1",
      op: "keyboard",
      action: "hotkey",
      keys: ["ctrl", "shift", "t"],
    });

    const keymaps = fake.sent.filter((p) => p.keymap !== undefined);
    expect(keymaps).toHaveLength(1);

    // Modifiers updated: Control (4), Control|Shift (5), Control (4), 0
    const modPackets = fake.sent.filter(
      (p) =>
        p.msg.objectId > 2 &&
        p.msg.opcode === 2 &&
        p.msg.payload.byteLength === 16,
    );
    const masks = modPackets.map((p) =>
      new DataView(
        p.msg.payload.buffer,
        p.msg.payload.byteOffset,
        p.msg.payload.byteLength,
      ).getUint32(0, true),
    );
    expect(masks).toEqual([4, 5, 4, 0]);

    await expect(
      input.keyboard({
        id: "k2",
        op: "keyboard",
        action: "press",
        key: "not_a_real_key",
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    input.close();
  });

  test("single-key presses send real evdev keycodes (Space=57, Left=105, Enter=28, never Escape=1)", async () => {
    const fake = createFakeWaylandServer();
    const input = new WaylandVirtualInput({
      env: { XDG_RUNTIME_DIR: "/run/user/1000", WAYLAND_DISPLAY: "wayland-0" },
      connect: () => fake.transport,
      now: () => 500,
    });

    await input.keyboard({
      id: "k1",
      op: "keyboard",
      action: "press",
      key: "space",
    });
    await input.keyboard({
      id: "k2",
      op: "keyboard",
      action: "press",
      key: "left",
    });
    await input.keyboard({
      id: "k3",
      op: "keyboard",
      action: "press",
      key: "enter",
    });

    // VK_KEY is opcode 1 with 12-byte payload (time, key, state)
    const keyEvents = fake.sent
      .filter(
        (p) =>
          p.msg.objectId > 2 &&
          p.msg.opcode === 1 &&
          p.msg.payload.byteLength === 12,
      )
      .map((p) => {
        const v = new DataView(
          p.msg.payload.buffer,
          p.msg.payload.byteOffset,
          p.msg.payload.byteLength,
        );
        return [v.getUint32(4, true), v.getUint32(8, true)];
      });
    expect(keyEvents).toEqual([
      [57, 1],
      [57, 0],
      [105, 1],
      [105, 0],
      [28, 1],
      [28, 0],
    ]);
    input.close();
  });

  test("applies move settle, press hold, and double-click gap timing with roundtrips and boundary clamping", async () => {
    const fake = createFakeWaylandServer();
    const sleeps: number[] = [];
    const input = new WaylandVirtualInput({
      env: { XDG_RUNTIME_DIR: "/run/user/1000", WAYLAND_DISPLAY: "wayland-0" },
      connect: () => fake.transport,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      moveSettleMs: 20,
      pressHoldMs: 35,
      doubleClickGapMs: 50,
    });

    await input.mouse(
      {
        id: "dc1",
        op: "mouse",
        action: "double_click",
        x: 3653, // exact right edge (1920 + 1734 - 1)
        y: 1083, // exact bottom edge (1084 - 1)
        button: "left",
      },
      DISPLAYS,
    );
    expect(sleeps).toEqual([20, 35, 50, 35]);

    const motion = fake.sent.find(
      (p) =>
        p.msg.objectId > 2 &&
        p.msg.opcode === 1 &&
        p.msg.payload.byteLength === 20,
    );
    expect(motion).toBeDefined();
    if (motion !== undefined) {
      const v = new DataView(
        motion.msg.payload.buffer,
        motion.msg.payload.byteOffset,
        motion.msg.payload.byteLength,
      );
      expect(v.getUint32(4, true)).toBe(3653);
      expect(v.getUint32(8, true)).toBe(1083);
      expect(v.getUint32(12, true)).toBe(3654);
      expect(v.getUint32(16, true)).toBe(1084);
    }
    input.close();
  });

  test("chunks long text typing into 32-char batches with roundtrips and recycles delete_id", async () => {
    const fake = createFakeWaylandServer();
    const input = new WaylandVirtualInput({
      env: { XDG_RUNTIME_DIR: "/run/user/1000", WAYLAND_DISPLAY: "wayland-0" },
      connect: () => fake.transport,
    });

    const text70 = "a".repeat(32) + "b".repeat(32) + "c".repeat(6);
    await input.keyboard({
      id: "t1",
      op: "keyboard",
      action: "type",
      text: text70,
    });

    // Each of the 3 batches issues a keymap + roundtrip; callback IDs get recycled via delete_id!
    const syncCallbackIds = fake.sent
      .filter((p) => p.msg.objectId === 1 && p.msg.opcode === 0)
      .map((p) =>
        new DataView(
          p.msg.payload.buffer,
          p.msg.payload.byteOffset,
          p.msg.payload.byteLength,
        ).getUint32(0, true),
      );
    expect(syncCallbackIds.length).toBeGreaterThanOrEqual(6);
    // Recycling prevents unbounded callback ID growth.
    expect(Math.max(...syncCallbackIds)).toBeLessThanOrEqual(10);

    // 70 characters -> 140 key press/release events.
    const keyEvents = fake.sent.filter(
      (p) =>
        p.msg.objectId > 2 &&
        p.msg.opcode === 1 &&
        p.msg.payload.byteLength === 12,
    );
    expect(keyEvents).toHaveLength(140);
    input.close();
  });

  test("resets dead connection on Wayland protocol error and reconnects cleanly on next call", async () => {
    let connections = 0;
    const input = new WaylandVirtualInput({
      env: { XDG_RUNTIME_DIR: "/run/user/1000", WAYLAND_DISPLAY: "wayland-0" },
      connect: () => {
        connections += 1;
        return createFakeWaylandServer(
          connections === 1
            ? { protocolErrorOn: { opcode: 1, message: "bad pointer op" } }
            : {},
        ).transport;
      },
      sleep: async () => {},
    });

    await expect(
      input.mouse(
        { id: "m1", op: "mouse", action: "move", x: 10, y: 10, button: "left" },
        DISPLAYS,
      ),
    ).rejects.toMatchObject({
      code: "unsupported",
      detail: expect.stringContaining("message=bad pointer op"),
    });
    expect(connections).toBe(1);

    // Connection was reset on protocol error, so next action reconnects on a fresh socket and succeeds!
    const pos = await input.mouse(
      { id: "m2", op: "mouse", action: "move", x: 20, y: 30, button: "left" },
      DISPLAYS,
    );
    expect(pos).toEqual({ x: 20, y: 30 });
    expect(connections).toBe(2);
    input.close();
  });

  test("fails with no_backend when compositor lacks virtual pointer/keyboard globals", async () => {
    const fake = createFakeWaylandServer({
      exposePointer: false,
      exposeKeyboard: false,
    });
    const input = new WaylandVirtualInput({
      env: { XDG_RUNTIME_DIR: "/run/user/1000", WAYLAND_DISPLAY: "wayland-0" },
      connect: () => fake.transport,
    });

    await expect(
      input.mouse(
        { id: "m1", op: "mouse", action: "move", x: 10, y: 10, button: "left" },
        DISPLAYS,
      ),
    ).rejects.toMatchObject({ code: "no_backend" });

    await expect(
      input.keyboard({
        id: "k1",
        op: "keyboard",
        action: "press",
        key: "enter",
      }),
    ).rejects.toMatchObject({ code: "no_backend" });
  });

  if (
    process.platform === "linux" &&
    (process.arch === "x64" || process.arch === "arm64")
  ) {
    test("Linux libc transport delivers real SCM_RIGHTS keymap fd over UNIX socket", async () => {
      const dir = mkdtempSync(join(tmpdir(), "boky-wl-scm-"));
      const sockPath = join(dir, "wayland-test");
      const pyScript = [
        "import array, os, socket, sys",
        "s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
        "s.bind(sys.argv[1])",
        "s.listen(1)",
        "sys.stdout.write('READY\\n'); sys.stdout.flush()",
        "conn, _ = s.accept()",
        "fds = array.array('i')",
        "msg, ancdata, flags, addr = conn.recvmsg(4096, socket.CMSG_LEN(fds.itemsize))",
        "for level, ctype, cdata in ancdata:",
        "    if level == socket.SOL_SOCKET and ctype == socket.SCM_RIGHTS:",
        "        fds.frombytes(cdata[:len(cdata) - (len(cdata) % fds.itemsize)])",
        "data = os.read(fds[0], 4096).decode('utf-8', 'replace') if fds else ''",
        "if fds: os.close(fds[0])",
        "conn.sendall(b'OK:' + str(len(msg)).encode() + b':' + str(len(data)).encode())",
        "conn.close(); s.close()",
      ].join("\n");
      const proc = Bun.spawn(["python3", "-c", pyScript, sockPath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        const reader = proc.stdout.getReader();
        const ready = await reader.read();
        reader.releaseLock();
        expect(new TextDecoder().decode(ready.value)).toContain("READY");

        const transport = createLibcWaylandTransport(sockPath, dir);
        try {
          const built = buildXkbKeymap([0x61, 0xff0d]);
          const wire = encodeWaylandMessage(8, 0, [
            { kind: "u32", value: 1 },
            { kind: "u32", value: built.bytes.byteLength },
          ]);
          transport.send(wire, built.bytes);
          const reply = new TextDecoder().decode(await transport.recv(2000));
          expect(reply).toBe(`OK:${wire.byteLength}:${built.bytes.byteLength}`);
        } finally {
          transport.close();
        }
        expect(await proc.exited).toBe(0);
      } finally {
        proc.kill();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("virtual pointer polyline stroke (gui_batch)", () => {
  const env = {
    XDG_RUNTIME_DIR: "/run/user/1000",
    WAYLAND_DISPLAY: "wayland-0",
  };
  /** Pointer events in send order: `down`/`up` for buttons, `x,y` for motion. */
  const pointerEvents = (sent: readonly SentPacket[]): string[] =>
    sent
      .filter((p) => p.msg.objectId > 2)
      .flatMap((p) => {
        const view = new DataView(
          p.msg.payload.buffer,
          p.msg.payload.byteOffset,
          p.msg.payload.byteLength,
        );
        if (p.msg.opcode === 2 && p.msg.payload.byteLength === 12) {
          return [view.getUint32(8, true) === 1 ? "down" : "up"];
        }
        if (p.msg.opcode === 1 && p.msg.payload.byteLength === 20) {
          return [`${view.getUint32(4, true)},${view.getUint32(8, true)}`];
        }
        return [];
      });

  test("move → down → stream points → up, with the press hold and step delay", async () => {
    const fake = createFakeWaylandServer();
    const sleeps: number[] = [];
    const input = new WaylandVirtualInput({
      env,
      connect: () => fake.transport,
      now: () => 1000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const after: string[] = [];
    const pos = await input.stroke(
      {
        points: [
          { x: 100, y: 100 },
          { x: 110, y: 100 },
          { x: 120, y: 105 },
        ],
        button: "left",
        stepMs: 8,
      },
      DISPLAYS,
      { afterPoint: (x, y) => after.push(`${x},${y}`) },
      { pace: "fast" },
    );
    expect(pos).toEqual({ x: 120, y: 105 });
    expect(pointerEvents(fake.sent)).toEqual([
      "100,100",
      "down",
      "110,100",
      "120,105",
      "up",
    ]);
    expect(after).toEqual(["100,100", "110,100", "120,105"]);
    // Fast press hold, then one step delay per streamed point.
    expect(sleeps).toEqual([12, 8, 8]);
  });

  test("a hook that refuses mid-stroke still releases the button", async () => {
    const fake = createFakeWaylandServer();
    const input = new WaylandVirtualInput({
      env,
      connect: () => fake.transport,
      now: () => 1000,
      sleep: async () => {},
    });
    await expect(
      input.stroke(
        {
          points: [
            { x: 100, y: 100 },
            { x: 110, y: 100 },
            { x: 120, y: 100 },
          ],
          button: "left",
          stepMs: 0,
        },
        DISPLAYS,
        {
          beforePoint: async (_x, _y, i) => {
            if (i === 2) throw new Error("protected window appeared");
          },
        },
      ),
    ).rejects.toThrow("protected window appeared");
    expect(pointerEvents(fake.sent)).toEqual([
      "100,100",
      "down",
      "110,100",
      "up",
    ]);
  });

  test("points outside every display are refused before the button goes down", async () => {
    const fake = createFakeWaylandServer();
    const input = new WaylandVirtualInput({
      env,
      connect: () => fake.transport,
      now: () => 1000,
      sleep: async () => {},
    });
    await expect(
      input.stroke(
        {
          points: [
            { x: 100, y: 100 },
            { x: 99_999, y: 100 },
          ],
          button: "left",
          stepMs: 0,
        },
        DISPLAYS,
      ),
    ).rejects.toMatchObject({ code: "out_of_bounds" });
    expect(pointerEvents(fake.sent)).not.toContain("down");
  });

  test("pace fast trims click settle and press hold", async () => {
    const fake = createFakeWaylandServer();
    const sleeps: number[] = [];
    const input = new WaylandVirtualInput({
      env,
      connect: () => fake.transport,
      now: () => 1000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await input.mouse(
      { id: "m1", op: "mouse", action: "click", x: 50, y: 50, button: "left" },
      DISPLAYS,
      { pace: "fast" },
    );
    expect(sleeps).toEqual([6, 12]);
    sleeps.length = 0;
    await input.mouse(
      { id: "m2", op: "mouse", action: "click", x: 50, y: 50, button: "left" },
      DISPLAYS,
    );
    expect(sleeps).toEqual([20, 35]);
  });
});
