/**
 * Native Wayland virtual input (`zwlr_virtual_pointer_manager_v1` +
 * `zwp_virtual_keyboard_manager_v1`) for Wayland compositors such as Umbriel that
 * expose wlroots virtual input protocols rather than `org.freedesktop.portal.RemoteDesktop`.
 *
 * Pure TypeScript Wayland wire framing (zero external CLI or GPL dependencies) over a
 * local UNIX socket (`$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY`), using lazy `bun:ffi` `libc`
 * `sendmsg` (`SCM_RIGHTS`) only to pass the read-only unlinked XKB keymap file descriptor
 * required by `zwp_virtual_keyboard_v1.keymap`.
 *
 * Every socket operation is injectable via {@link WaylandTransport} so unit tests run
 * against an in-memory fake Wayland compositor without a real session.
 */
import { randomBytes } from "node:crypto";
import { closeSync, openSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  GuiBackendError,
  type InputOptions,
  type KeyboardRequest,
  type MouseRequest,
  type StrokeRequest,
} from "./helper-backend.ts";
import type { UmbrielDisplay } from "./umbriel-windows.ts";

// ── Wayland object IDs and protocol opcodes ───────────────────────────────────

const WL_DISPLAY_ID = 1;
const WL_DISPLAY_SYNC = 0;
const WL_DISPLAY_GET_REGISTRY = 1;
const WL_DISPLAY_EVENT_ERROR = 0;
const WL_DISPLAY_EVENT_DELETE_ID = 1;

const WL_REGISTRY_BIND = 0;
const WL_REGISTRY_EVENT_GLOBAL = 0;

const WL_CALLBACK_EVENT_DONE = 0;

const WL_SEAT_INTERFACE = "wl_seat";
const VIRTUAL_POINTER_MANAGER_INTERFACE = "zwlr_virtual_pointer_manager_v1";
const VIRTUAL_KEYBOARD_MANAGER_INTERFACE = "zwp_virtual_keyboard_manager_v1";

// zwlr_virtual_pointer_manager_v1
const VP_MANAGER_CREATE_VIRTUAL_POINTER = 0;
const VP_MANAGER_DESTROY = 1;

// zwlr_virtual_pointer_v1
const VP_MOTION_ABSOLUTE = 1;
const VP_BUTTON = 2;
const VP_FRAME = 4;
const VP_AXIS_SOURCE = 5;
const VP_AXIS_DISCRETE = 7;
const VP_DESTROY = 8;

// zwp_virtual_keyboard_manager_v1
const VK_MANAGER_CREATE_VIRTUAL_KEYBOARD = 0;

// zwp_virtual_keyboard_v1
const VK_KEYMAP = 0;
const VK_KEY = 1;
const VK_MODIFIERS = 2;
const VK_DESTROY = 3;

const XKB_KEYMAP_FORMAT_V1 = 1;
const MAX_KEYMAP_SLOTS = 200;
const TYPE_CHUNK_SIZE = 32;
const MAX_RECV_BYTES = 1024 * 1024;
const DEFAULT_ROUNDTRIP_TIMEOUT_MS = 5_000;
const DEFAULT_MOVE_SETTLE_MS = 20;
const DEFAULT_PRESS_HOLD_MS = 35;
const DEFAULT_DOUBLE_CLICK_GAP_MS = 50;
/** `pace: "fast"` click timings: just enough for the compositor to see move → press → release. */
const FAST_MOVE_SETTLE_MS = 6;
const FAST_PRESS_HOLD_MS = 12;
/** Hold after a stroke's button press, so the app registers a press before the first motion. */
const STROKE_PRESS_HOLD_MS = 16;
const FAST_STROKE_PRESS_HOLD_MS = 12;
/** Points streamed between two `wl_display.sync` roundtrips during a stroke. */
const STROKE_ROUNDTRIP_EVERY = 8;

/** Evdev pointer button codes matching `wayland-backend.ts`. */
const EVDEV_BUTTON: Record<"left" | "right" | "middle", number> = {
  left: 272,
  right: 273,
  middle: 274,
};

/** X11 keysyms matching `wayland-backend.ts`'s wire vocabulary. */
const KEYSYMS: Record<string, number> = {
  return: 0xff0d,
  enter: 0xff0d,
  tab: 0xff09,
  escape: 0xff1b,
  esc: 0xff1b,
  backspace: 0xff08,
  delete: 0xffff,
  home: 0xff50,
  left: 0xff51,
  arrowleft: 0xff51,
  up: 0xff52,
  arrowup: 0xff52,
  right: 0xff53,
  arrowright: 0xff53,
  down: 0xff54,
  arrowdown: 0xff54,
  pageup: 0xff55,
  page_up: 0xff55,
  pagedown: 0xff56,
  page_down: 0xff56,
  end: 0xff57,
  insert: 0xff63,
  ctrl: 0xffe3,
  control: 0xffe3,
  control_l: 0xffe3,
  shift: 0xffe1,
  shift_l: 0xffe1,
  alt: 0xffe9,
  alt_l: 0xffe9,
  option: 0xffe9,
  super: 0xffeb,
  super_l: 0xffeb,
  win: 0xffeb,
  meta: 0xffeb,
  cmd: 0xffeb,
  command: 0xffeb,
  space: 0x20,
  period: 0x2e,
  comma: 0x2c,
  slash: 0x2f,
  backslash: 0x5c,
  minus: 0x2d,
  equal: 0x3d,
  semicolon: 0x3b,
  apostrophe: 0x27,
  grave: 0x60,
  bracketleft: 0x5b,
  bracketright: 0x5d,
};
for (let number = 1; number <= 12; number += 1) {
  KEYSYMS[`f${number}`] = 0xffbe + number - 1;
}
for (const char of "abcdefghijklmnopqrstuvwxyz0123456789") {
  KEYSYMS[char] = char.codePointAt(0) ?? 0;
}

/** XKB modifier bit masks for `zwp_virtual_keyboard_v1.modifiers`. */
const MODIFIER_BIT: Record<number, { bit: number; mapName: string }> = {
  65505: { bit: 1 << 0, mapName: "Shift" }, // Shift_L
  65507: { bit: 1 << 2, mapName: "Control" }, // Control_L
  65513: { bit: 1 << 3, mapName: "Mod1" }, // Alt_L
  65515: { bit: 1 << 6, mapName: "Mod4" }, // Super_L
};

/**
 * Canonical Linux `input-event-codes.h` evdev keycodes for known keys and standard
 * unshifted ASCII characters so apps inspecting hardware `event.code` (WebKitGTK,
 * Chromium, Electron) receive genuine physical keycodes instead of KEY_ESC (1).
 * XKB keycode = evdev + 8.
 */
const EVDEV_BY_KEYSYM: ReadonlyMap<number, number> = new Map<number, number>([
  [0xff1b, 1], // Escape (KEY_ESC)
  [0x31, 2], // 1
  [0x32, 3], // 2
  [0x33, 4], // 3
  [0x34, 5], // 4
  [0x35, 6], // 5
  [0x36, 7], // 6
  [0x37, 8], // 7
  [0x38, 9], // 8
  [0x39, 10], // 9
  [0x30, 11], // 0
  [0x2d, 12], // minus
  [0x3d, 13], // equal
  [0xff08, 14], // BackSpace
  [0xff09, 15], // Tab
  [0x71, 16], // q
  [0x77, 17], // w
  [0x65, 18], // e
  [0x72, 19], // r
  [0x74, 20], // t
  [0x79, 21], // y
  [0x75, 22], // u
  [0x69, 23], // i
  [0x6f, 24], // o
  [0x70, 25], // p
  [0x5b, 26], // bracketleft
  [0x5d, 27], // bracketright
  [0xff0d, 28], // Return
  [0xffe3, 29], // Control_L
  [0x61, 30], // a
  [0x73, 31], // s
  [0x64, 32], // d
  [0x66, 33], // f
  [0x67, 34], // g
  [0x68, 35], // h
  [0x6a, 36], // j
  [0x6b, 37], // k
  [0x6c, 38], // l
  [0x3b, 39], // semicolon
  [0x27, 40], // apostrophe
  [0x60, 41], // grave
  [0xffe1, 42], // Shift_L
  [0x5c, 43], // backslash
  [0x7a, 44], // z
  [0x78, 45], // x
  [0x63, 46], // c
  [0x76, 47], // v
  [0x62, 48], // b
  [0x6e, 49], // n
  [0x6d, 50], // m
  [0x2c, 51], // comma
  [0x2e, 52], // period
  [0x2f, 53], // slash
  [0xffe2, 54], // Shift_R
  [0xffe9, 56], // Alt_L
  [0x20, 57], // space
  [0xffbe, 59], // F1
  [0xffbf, 60], // F2
  [0xffc0, 61], // F3
  [0xffc1, 62], // F4
  [0xffc2, 63], // F5
  [0xffc3, 64], // F6
  [0xffc4, 65], // F7
  [0xffc5, 66], // F8
  [0xffc6, 67], // F9
  [0xffc7, 68], // F10
  [0xffc8, 87], // F11
  [0xffc9, 88], // F12
  [0xffe4, 97], // Control_R
  [0xffea, 100], // Alt_R
  [0xff50, 102], // Home
  [0xff52, 103], // Up
  [0xff55, 104], // Page_Up
  [0xff51, 105], // Left
  [0xff53, 106], // Right
  [0xff57, 107], // End
  [0xff54, 108], // Down
  [0xff56, 109], // Page_Down
  [0xff63, 110], // Insert
  [0xffff, 111], // Delete
  [0xffeb, 125], // Super_L
  [0xffec, 126], // Super_R
]);

const RESERVED_EVDEV_CODES = new Set<number>(EVDEV_BY_KEYSYM.values());

/** Spare unused evdev keycodes (`190..247` first) for arbitrary shifted/Unicode keysyms. */
const SPARE_EVDEV_CODES: readonly number[] = (() => {
  const spares: number[] = [];
  for (let code = 190; code <= 247; code += 1) {
    if (!RESERVED_EVDEV_CODES.has(code)) spares.push(code);
  }
  for (let code = 128; code < 190; code += 1) {
    if (!RESERVED_EVDEV_CODES.has(code)) spares.push(code);
  }
  for (let code = 69; code < 125; code += 1) {
    if (!RESERVED_EVDEV_CODES.has(code)) spares.push(code);
  }
  return spares;
})();

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ── Wayland wire helpers ──────────────────────────────────────────────────────

export type WaylandArg =
  | { kind: "u32"; value: number }
  | { kind: "i32"; value: number }
  | { kind: "fixed"; value: number }
  | { kind: "string"; value: string };

/** Encodes one Wayland wire message (little-endian header + padded payload). */
export function encodeWaylandMessage(
  objectId: number,
  opcode: number,
  args: readonly WaylandArg[],
): Uint8Array {
  let payloadBytes = 0;
  const encodedStrings: Uint8Array[] = [];
  for (const arg of args) {
    if (arg.kind === "string") {
      const utf8 = encoder.encode(arg.value);
      encodedStrings.push(utf8);
      const lenWithNul = utf8.byteLength + 1;
      const padded = (lenWithNul + 3) & ~3;
      payloadBytes += 4 + padded;
    } else {
      payloadBytes += 4;
    }
  }
  const totalBytes = 8 + payloadBytes;
  const buf = new Uint8Array(totalBytes);
  const view = new DataView(buf.buffer);
  view.setUint32(0, objectId >>> 0, true);
  view.setUint32(4, ((totalBytes << 16) | (opcode & 0xffff)) >>> 0, true);

  let offset = 8;
  let strIdx = 0;
  for (const arg of args) {
    switch (arg.kind) {
      case "u32":
        view.setUint32(offset, arg.value >>> 0, true);
        offset += 4;
        break;
      case "i32":
        view.setInt32(offset, arg.value | 0, true);
        offset += 4;
        break;
      case "fixed":
        view.setInt32(offset, Math.round(arg.value * 256) | 0, true);
        offset += 4;
        break;
      case "string": {
        const utf8 = encodedStrings[strIdx++] ?? new Uint8Array(0);
        const lenWithNul = utf8.byteLength + 1;
        view.setUint32(offset, lenWithNul, true);
        offset += 4;
        buf.set(utf8, offset);
        buf[offset + utf8.byteLength] = 0;
        offset += (lenWithNul + 3) & ~3;
        break;
      }
    }
  }
  return buf;
}

export interface RawWaylandMessage {
  readonly objectId: number;
  readonly opcode: number;
  readonly payload: Uint8Array;
}

/** Extracts all complete Wayland messages from `buffer`, returning any trailing tail. */
export function decodeWaylandMessages(buffer: Uint8Array): {
  messages: RawWaylandMessage[];
  rest: Uint8Array;
} {
  const messages: RawWaylandMessage[] = [];
  const view = new DataView(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength,
  );
  let offset = 0;
  while (offset + 8 <= buffer.byteLength) {
    const objectId = view.getUint32(offset, true);
    const sizeAndOp = view.getUint32(offset + 4, true);
    const size = sizeAndOp >>> 16;
    const opcode = sizeAndOp & 0xffff;
    if (size < 8 || size % 4 !== 0) {
      throw new GuiBackendError("no_backend", "malformed Wayland wire message");
    }
    if (offset + size > buffer.byteLength) break;
    messages.push({
      objectId,
      opcode,
      payload: buffer.subarray(offset + 8, offset + size),
    });
    offset += size;
  }
  return { messages, rest: buffer.subarray(offset) };
}

function readWaylandString(
  payload: Uint8Array,
  offset: number,
): { value: string; nextOffset: number } | null {
  if (offset + 4 > payload.byteLength) return null;
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  );
  const len = view.getUint32(offset, true);
  const padded = (len + 3) & ~3;
  if (offset + 4 + padded > payload.byteLength) return null;
  const strLen = len > 0 ? len - 1 : 0;
  const value = decoder.decode(
    payload.subarray(offset + 4, offset + 4 + strLen),
  );
  return { value, nextOffset: offset + 4 + padded };
}

// ── Minimal dynamic XKB keymap builder ────────────────────────────────────────

export interface KeymapBuild {
  /** NUL-terminated XKB v1 keymap bytes ready to write into a keymap fd. */
  readonly bytes: Uint8Array;
  /** Map from X11 keysym to evdev keycode (XKB keycode - 8) for `zwp_virtual_keyboard_v1.key`. */
  readonly evdevBySym: Map<number, number>;
}

/**
 * Builds a minimal valid XKB v1 keymap binding each unique keysym to a distinct
 * keycode slot (`9..255`). Supports arbitrary ASCII, Unicode (`0x0100XXXX`), special
 * keys (`0xffXX`), and standard modifiers (`Shift`, `Control`, `Mod1`, `Mod4`).
 */
export function buildXkbKeymap(keysyms: readonly number[]): KeymapBuild {
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const sym of keysyms) {
    if (!Number.isInteger(sym) || sym < 0 || sym > 0x1fffffff) {
      throw new GuiBackendError("unsupported", "invalid keysym");
    }
    if (!seen.has(sym)) {
      seen.add(sym);
      unique.push(sym);
    }
  }
  if (unique.length === 0) {
    unique.push(0x20);
  }
  if (unique.length > MAX_KEYMAP_SLOTS) {
    throw new GuiBackendError("unsupported", "keymap batch too large");
  }

  const evdevBySym = new Map<number, number>();
  const keycodes: string[] = [];
  const symbols: string[] = [];
  const modLines: string[] = [];
  let spareIdx = 0;
  let maxXkbCode = 9;

  for (const sym of unique) {
    const canonical = EVDEV_BY_KEYSYM.get(sym);
    let evdevCode: number;
    if (canonical !== undefined) {
      evdevCode = canonical;
    } else {
      const spare = SPARE_EVDEV_CODES[spareIdx];
      if (spare === undefined) {
        throw new GuiBackendError("unsupported", "keymap batch too large");
      }
      spareIdx += 1;
      evdevCode = spare;
    }
    const xkbCode = evdevCode + 8;
    if (xkbCode > maxXkbCode) maxXkbCode = xkbCode;
    const name = `<K${evdevCode}>`;
    evdevBySym.set(sym, evdevCode);
    keycodes.push(`  ${name} = ${xkbCode};`);
    const hex = `0x${sym.toString(16).padStart(4, "0")}`;
    symbols.push(`  key ${name} { [ ${hex} ] };`);
    const mod = MODIFIER_BIT[sym];
    if (mod !== undefined) {
      modLines.push(`  modifier_map ${mod.mapName} { ${name} };`);
    }
  }

  const text = [
    "xkb_keymap {",
    'xkb_keycodes "(unnamed)" {',
    "  minimum = 8;",
    `  maximum = ${maxXkbCode};`,
    ...keycodes,
    "};",
    'xkb_types "(unnamed)" { include "complete" };',
    'xkb_compatibility "(unnamed)" { include "complete" };',
    'xkb_symbols "(unnamed)" {',
    ...symbols,
    ...modLines,
    "};",
    "};",
    "",
  ].join("\n");

  const encoded = encoder.encode(text);
  // NUL-terminate: wlroots passes `size` straight into xkb_keymap_new_from_string.
  const bytes = new Uint8Array(encoded.byteLength + 1);
  bytes.set(encoded, 0);
  bytes[encoded.byteLength] = 0;
  return { bytes, evdevBySym };
}

// ── Wayland UNIX socket transport (injectable + Linux libc SCM_RIGHTS) ────────

export interface WaylandTransport {
  /**
   * Sends raw Wayland wire bytes, optionally passing either a keymap payload (converted to
   * a temporary read-only fd) or an existing caller-owned `fdToSend` via `SCM_RIGHTS`.
   */
  send(bytes: Uint8Array, keymapPayload?: Uint8Array, fdToSend?: number): void;
  /** Reads available bytes from the socket, waiting up to `timeoutMs`. */
  recv(timeoutMs: number): Promise<Uint8Array>;
  close(): void;
}

export type WaylandTransportFactory = (socketPath: string) => WaylandTransport;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

/** Resolves the Wayland compositor socket path from `$XDG_RUNTIME_DIR` and `$WAYLAND_DISPLAY`. */
export function waylandSocketPath(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const display = env.WAYLAND_DISPLAY;
  if (display === undefined || display === "" || hasControlChar(display)) {
    return null;
  }
  if (isAbsolute(display)) {
    return display;
  }
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime === undefined || runtime === "" || hasControlChar(runtime)) {
    return null;
  }
  if (
    display.includes("/") ||
    display.includes("\\") ||
    display.includes("..")
  ) {
    return null;
  }
  return join(runtime, display);
}

// Linux LP64 (x86_64 & aarch64) socket constants.
const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SOCK_CLOEXEC = 0o2000000;
const SOL_SOCKET = 1;
const SCM_RIGHTS = 1;
const MSG_NOSIGNAL = 0x4000;
const POLLIN = 0x0001;
const UNIX_PATH_MAX = 108;

export interface LibcWayland {
  socket(domain: number, type: number, protocol: number): number;
  connect(fd: number, addr: Uint8Array, addrlen: number): number;
  sendmsg(fd: number, msg: Uint8Array, flags: number): number | bigint;
  recv(
    fd: number,
    buf: Uint8Array,
    len: number,
    flags: number,
  ): number | bigint;
  poll(fds: Uint8Array, nfds: number, timeoutMs: number): number;
  close(fd: number): number;
}

export interface LoadedLibc {
  readonly symbols: LibcWayland;
  readonly ptr: typeof import("bun:ffi").ptr;
}

let cachedLibc: LoadedLibc | null | undefined;

export function loadLibcWayland(): LoadedLibc | null {
  if (cachedLibc !== undefined) return cachedLibc;
  cachedLibc = null;
  if (
    process.platform !== "linux" ||
    (process.arch !== "x64" && process.arch !== "arm64")
  ) {
    return cachedLibc;
  }
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    for (const lib of ["libc.so.6", "libc.so"]) {
      try {
        const { symbols } = ffi.dlopen(lib, {
          socket: { args: ["i32", "i32", "i32"], returns: "i32" },
          connect: { args: ["i32", "ptr", "u32"], returns: "i32" },
          sendmsg: { args: ["i32", "ptr", "i32"], returns: "i64" },
          recv: { args: ["i32", "ptr", "u64", "i32"], returns: "i64" },
          poll: { args: ["ptr", "u64", "i32"], returns: "i32" },
          close: { args: ["i32"], returns: "i32" },
        });
        cachedLibc = {
          symbols: symbols as unknown as LibcWayland,
          ptr: ffi.ptr,
        };
        break;
      } catch {
        // Try next libc name.
      }
    }
  } catch {
    cachedLibc = null;
  }
  return cachedLibc;
}

/** Creates an unlinked mode-0600 read-only file descriptor holding `data`, positioned at offset 0. */
function createKeymapFd(data: Uint8Array, runtimeDir?: string): number {
  const dir =
    runtimeDir !== undefined && runtimeDir !== "" ? runtimeDir : tmpdir();
  const path = join(
    dir,
    `bokybot-keymap-${randomBytes(12).toString("hex")}.xkb`,
  );
  let writeFd: number | undefined;
  let readFd: number | undefined;
  try {
    writeFd = openSync(path, "wx", 0o600);
    let written = 0;
    while (written < data.byteLength) {
      written += writeSync(writeFd, data, written, data.byteLength - written);
    }
    closeSync(writeFd);
    writeFd = undefined;
    readFd = openSync(path, "r");
    unlinkSync(path);
    return readFd;
  } catch (error) {
    if (writeFd !== undefined) {
      try {
        closeSync(writeFd);
      } catch {}
    }
    if (readFd !== undefined) {
      try {
        closeSync(readFd);
      } catch {}
    }
    try {
      unlinkSync(path);
    } catch {}
    throw error;
  }
}

/**
 * Sends `bytes` on a connected UNIX stream socket fd, optionally attaching `fdToSend`
 * via `SCM_RIGHTS`. LP64 Linux (`x64` / `arm64`) `msghdr` / `cmsghdr` layout.
 */
export function sendUnixMessage(
  libc: LoadedLibc,
  sockFd: number,
  bytes: Uint8Array,
  fdToSend?: number,
): void {
  let offset = 0;
  let pendingFd = fdToSend;
  while (offset < bytes.byteLength) {
    const slice = bytes.subarray(offset);
    // Keep all backing buffers in local variables until after `sendmsg` returns.
    const iov = new Uint8Array(16);
    const iovView = new DataView(iov.buffer);
    iovView.setBigUint64(0, BigInt(libc.ptr(slice)), true);
    iovView.setBigUint64(8, BigInt(slice.byteLength), true);

    const msg = new Uint8Array(56);
    const msgView = new DataView(msg.buffer);
    msgView.setBigUint64(16, BigInt(libc.ptr(iov)), true); // msg_iov
    msgView.setBigUint64(24, 1n, true); // msg_iovlen

    let cmsg: Uint8Array | undefined;
    if (pendingFd !== undefined) {
      // CMSG_SPACE(4) = 24, CMSG_LEN(4) = 20 on 64-bit Linux.
      cmsg = new Uint8Array(24);
      const cmsgView = new DataView(cmsg.buffer);
      cmsgView.setBigUint64(0, 20n, true); // cmsg_len
      cmsgView.setInt32(8, SOL_SOCKET, true); // cmsg_level
      cmsgView.setInt32(12, SCM_RIGHTS, true); // cmsg_type
      cmsgView.setInt32(16, pendingFd, true); // payload fd
      msgView.setBigUint64(32, BigInt(libc.ptr(cmsg)), true); // msg_control
      msgView.setBigUint64(40, BigInt(cmsg.byteLength), true); // msg_controllen
    }

    const sent = Number(libc.symbols.sendmsg(sockFd, msg, MSG_NOSIGNAL));
    // Keep all FFI-referenced TypedArrays rooted until after sendmsg returns.
    void slice.byteLength;
    void iov.byteLength;
    void msg.byteLength;
    void cmsg?.byteLength;
    if (sent <= 0) {
      throw new GuiBackendError("no_backend", "Wayland socket send failed");
    }
    offset += sent;
    pendingFd = undefined;
  }
}

/** Connects a blocking UNIX socket to `socketPath` with `SCM_RIGHTS` send support. */
export function createLibcWaylandTransport(
  socketPath: string,
  runtimeDir?: string,
): WaylandTransport {
  const libc = loadLibcWayland();
  if (libc === null) {
    throw new GuiBackendError(
      "no_backend",
      "Wayland virtual input requires 64-bit Linux libc",
    );
  }
  const pathBytes = encoder.encode(socketPath);
  if (pathBytes.byteLength >= UNIX_PATH_MAX) {
    throw new GuiBackendError("no_backend", "Wayland socket path is too long");
  }
  const fd = libc.symbols.socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) {
    throw new GuiBackendError("no_backend", "failed to create Wayland socket");
  }
  const addr = new Uint8Array(2 + UNIX_PATH_MAX);
  new DataView(addr.buffer).setUint16(0, AF_UNIX, true);
  addr.set(pathBytes, 2);
  if (libc.symbols.connect(fd, addr, 2 + pathBytes.byteLength + 1) !== 0) {
    libc.symbols.close(fd);
    throw new GuiBackendError(
      "no_backend",
      "failed to connect to Wayland display socket",
    );
  }

  let closed = false;
  return {
    send(bytes, keymapPayload, fdToSend) {
      if (closed) {
        throw new GuiBackendError("no_backend", "Wayland socket is closed");
      }
      if (fdToSend !== undefined) {
        sendUnixMessage(libc, fd, bytes, fdToSend);
      } else if (keymapPayload !== undefined) {
        const keymapFd = createKeymapFd(keymapPayload, runtimeDir);
        try {
          sendUnixMessage(libc, fd, bytes, keymapFd);
        } finally {
          try {
            closeSync(keymapFd);
          } catch {}
        }
      } else {
        sendUnixMessage(libc, fd, bytes);
      }
    },
    async recv(timeoutMs) {
      if (closed) {
        throw new GuiBackendError("no_backend", "Wayland socket is closed");
      }
      const pfd = new Uint8Array(8);
      const pfdView = new DataView(pfd.buffer);
      pfdView.setInt32(0, fd, true);
      pfdView.setInt16(4, POLLIN, true);
      const boundedTimeout = Math.max(1, Math.min(timeoutMs, 60_000));
      const deadline = Date.now() + boundedTimeout;
      let ready = 0;
      while (true) {
        if (closed) {
          throw new GuiBackendError("no_backend", "Wayland socket is closed");
        }
        pfdView.setInt16(6, 0, true);
        ready = libc.symbols.poll(pfd, 1, 0);
        if (ready !== 0) break;
        if (Date.now() >= deadline) break;
        await Bun.sleep(2);
      }
      if (closed) {
        throw new GuiBackendError("no_backend", "Wayland socket is closed");
      }
      if (ready <= 0) {
        throw new GuiBackendError(
          "no_backend",
          "timed out waiting for Wayland compositor",
        );
      }
      const buf = new Uint8Array(16_384);
      const n = Number(libc.symbols.recv(fd, buf, buf.byteLength, 0));
      if (n <= 0) {
        throw new GuiBackendError(
          "no_backend",
          "Wayland compositor disconnected",
        );
      }
      return buf.subarray(0, n);
    },
    close() {
      if (closed) return;
      closed = true;
      libc.symbols.close(fd);
    },
  };
}

// ── Keysym / scroll / bounds helpers ──────────────────────────────────────────

function keySym(name: string): number | undefined {
  const known = KEYSYMS[name];
  if (known !== undefined) return known;
  if (name.length === 1 && /^[a-z0-9]$/.test(name)) {
    return name.codePointAt(0);
  }
  return undefined;
}

function* textKeySyms(text: string): Generator<number> {
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (char === "\n" || char === "\r") {
      yield 0xff0d;
      continue;
    }
    if (char === "\t") {
      yield 0xff09;
      continue;
    }
    if (codePoint < 0x20) {
      throw new GuiBackendError(
        "unsupported",
        "the text contains a control character",
      );
    }
    if (
      (codePoint >= 0x20 && codePoint <= 0x7e) ||
      (codePoint >= 0xa0 && codePoint <= 0xff)
    ) {
      yield codePoint;
      continue;
    }
    yield 0x01000000 + codePoint;
  }
}

function scrollSteps(pixels: number): number {
  const notches = Math.min(20, Math.max(1, Math.round(Math.abs(pixels) / 100)));
  return pixels > 0 ? notches : -notches;
}

interface LayoutBounds {
  readonly minX: number;
  readonly minY: number;
  readonly width: number;
  readonly height: number;
}

function displayAt(
  displays: readonly UmbrielDisplay[],
  x: number,
  y: number,
): UmbrielDisplay | undefined {
  return displays.find(
    (d) => x >= d.x && x < d.x + d.width && y >= d.y && y < d.y + d.height,
  );
}

function layoutBounds(
  displays: readonly UmbrielDisplay[],
): LayoutBounds | null {
  if (displays.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const d of displays) {
    if (d.width <= 0 || d.height <= 0) continue;
    minX = Math.min(minX, d.x);
    minY = Math.min(minY, d.y);
    maxX = Math.max(maxX, d.x + d.width);
    maxY = Math.max(maxY, d.y + d.height);
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
  return { minX, minY, width: maxX - minX, height: maxY - minY };
}

// ── Virtual input client ──────────────────────────────────────────────────────

/** Per-point stroke hooks; `beforePoint` may throw to abort (the button is still released). */
export interface VirtualStrokeHooks {
  beforePoint?(x: number, y: number, index: number): Promise<void>;
  afterPoint?(x: number, y: number, index: number): void;
}

export interface WaylandVirtualInputClient {
  mouse(
    request: MouseRequest,
    displays: readonly UmbrielDisplay[],
    options?: InputOptions,
  ): Promise<{ x: number; y: number }>;
  /** A polyline with `button` held; released (with a roundtrip) in `finally`. Optional for fakes. */
  stroke?(
    request: StrokeRequest,
    displays: readonly UmbrielDisplay[],
    hooks?: VirtualStrokeHooks,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }>;
  keyboard(request: KeyboardRequest): Promise<void>;
  close(): void;
}

export interface WaylandVirtualInputOptions {
  env?: Readonly<Record<string, string | undefined>>;
  connect?: WaylandTransportFactory;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  moveSettleMs?: number;
  pressHoldMs?: number;
  doubleClickGapMs?: number;
}

interface DiscoveredGlobal {
  readonly name: number;
  readonly version: number;
}

/**
 * Drives `zwlr_virtual_pointer_v1` and `zwp_virtual_keyboard_v1` over one persistent
 * Wayland client connection, reconnecting cleanly if the compositor closes the socket.
 */
export class WaylandVirtualInput implements WaylandVirtualInputClient {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly connectImpl: WaylandTransportFactory;
  private readonly nowImpl: () => number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly moveSettleMs: number;
  private readonly pressHoldMs: number;
  private readonly doubleClickGapMs: number;

  private transport: WaylandTransport | undefined;
  private rxTail: Uint8Array = new Uint8Array(0);
  private nextId = 2;
  private freeIds: number[] = [];
  private registryId = 0;
  private seatId = 0;
  private vpManagerId = 0;
  private pointerId = 0;
  private vkManagerId = 0;
  private keyboardId = 0;
  private globals = new Map<string, DiscoveredGlobal>();
  private lastKeymapSignature: string | undefined;
  private lastEvdevBySym: Map<number, number> | undefined;
  private pointerX = 0;
  private pointerY = 0;

  constructor(options: WaylandVirtualInputOptions = {}) {
    this.env = options.env ?? process.env;
    this.connectImpl =
      options.connect ??
      ((socketPath) =>
        createLibcWaylandTransport(socketPath, this.env.XDG_RUNTIME_DIR));
    this.nowImpl = options.now ?? (() => Math.floor(performance.now()));
    this.sleepImpl = options.sleep ?? ((ms) => Bun.sleep(ms));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ROUNDTRIP_TIMEOUT_MS;
    this.moveSettleMs = options.moveSettleMs ?? DEFAULT_MOVE_SETTLE_MS;
    this.pressHoldMs = options.pressHoldMs ?? DEFAULT_PRESS_HOLD_MS;
    this.doubleClickGapMs =
      options.doubleClickGapMs ?? DEFAULT_DOUBLE_CLICK_GAP_MS;
  }

  async mouse(
    request: MouseRequest,
    displays: readonly UmbrielDisplay[],
    options?: InputOptions,
  ): Promise<{ x: number; y: number }> {
    const fast = options?.pace === "fast";
    const moveSettleMs = fast
      ? Math.min(this.moveSettleMs, FAST_MOVE_SETTLE_MS)
      : this.moveSettleMs;
    const pressHoldMs = fast
      ? Math.min(this.pressHoldMs, FAST_PRESS_HOLD_MS)
      : this.pressHoldMs;
    const bounds = layoutBounds(displays);
    if (bounds === null) {
      throw new GuiBackendError(
        "unsupported",
        "no enabled display for pointer",
      );
    }
    try {
      await this.ensurePointer();
      const x = request.x ?? this.pointerX;
      const y = request.y ?? this.pointerY;

      switch (request.action) {
        case "move": {
          this.sendPointerMove(x, y, displays, bounds);
          break;
        }
        case "click":
        case "double_click":
        case "right_click": {
          const button =
            request.action === "right_click"
              ? EVDEV_BUTTON.right
              : EVDEV_BUTTON[request.button];
          const repeat = request.action === "double_click" ? 2 : 1;
          this.sendPointerMove(x, y, displays, bounds);
          await this.roundtrip();
          if (moveSettleMs > 0) {
            await this.sleepImpl(moveSettleMs);
          }
          for (let i = 0; i < repeat; i += 1) {
            if (i > 0 && this.doubleClickGapMs > 0) {
              await this.sleepImpl(this.doubleClickGapMs);
            }
            this.sendPointerButton(button, 1);
            await this.roundtrip();
            if (pressHoldMs > 0) {
              await this.sleepImpl(pressHoldMs);
            }
            this.sendPointerButton(button, 0);
            await this.roundtrip();
          }
          return { x: this.pointerX, y: this.pointerY };
        }
        case "drag": {
          const toX = request.toX ?? x;
          const toY = request.toY ?? y;
          // A drag is a two-point stroke, interpolated so the app sees motion.
          const steps = Math.max(
            1,
            Math.min(30, Math.round((request.durationMs ?? 120) / 16)),
          );
          const intervalMs =
            steps > 1 && (request.durationMs ?? 0) > 0
              ? Math.min(20, Math.round((request.durationMs ?? 0) / steps))
              : 0;
          const points = [{ x, y }];
          for (let step = 1; step <= steps; step += 1) {
            const t = step / steps;
            points.push({
              x: Math.round(x + (toX - x) * t),
              y: Math.round(y + (toY - y) * t),
            });
          }
          return await this.runStroke(
            { points, button: request.button, stepMs: intervalMs },
            displays,
            bounds,
            undefined,
            options,
          );
        }
        case "scroll": {
          if (request.x !== undefined && request.y !== undefined) {
            this.sendPointerMove(request.x, request.y, displays, bounds);
          }
          const vertical = request.dy ?? 0;
          const horizontal = request.dx ?? 0;
          if (vertical !== 0) {
            this.sendPointerScroll(0, scrollSteps(vertical));
          }
          if (horizontal !== 0) {
            this.sendPointerScroll(1, scrollSteps(horizontal));
          }
          break;
        }
      }
      await this.roundtrip();
      return { x: this.pointerX, y: this.pointerY };
    } catch (error) {
      if (!(error instanceof GuiBackendError) || error.code === "no_backend") {
        this.resetConnection();
      }
      throw error;
    }
  }

  async stroke(
    request: StrokeRequest,
    displays: readonly UmbrielDisplay[],
    hooks?: VirtualStrokeHooks,
    options?: InputOptions,
  ): Promise<{ x: number; y: number }> {
    const bounds = layoutBounds(displays);
    if (bounds === null) {
      throw new GuiBackendError(
        "unsupported",
        "no enabled display for pointer",
      );
    }
    // A refusal thrown by the caller's hooks is not a socket failure: keep the connection.
    let hookError: unknown;
    const guarded: VirtualStrokeHooks | undefined =
      hooks === undefined
        ? undefined
        : {
            beforePoint: async (x, y, index) => {
              try {
                await hooks.beforePoint?.(x, y, index);
              } catch (error) {
                hookError = error;
                throw error;
              }
            },
            afterPoint: (x, y, index) => hooks.afterPoint?.(x, y, index),
          };
    try {
      await this.ensurePointer();
      return await this.runStroke(request, displays, bounds, guarded, options);
    } catch (error) {
      if (hookError !== undefined && error === hookError) throw error;
      if (!(error instanceof GuiBackendError) || error.code === "no_backend") {
        this.resetConnection();
      }
      throw error;
    }
  }

  /**
   * Move to the first point → button down → roundtrip → short hold → stream the points at
   * `stepMs` with a roundtrip every {@link STROKE_ROUNDTRIP_EVERY} → button up + roundtrip
   * in `finally`, so neither a hook refusal nor a socket error leaves the button held.
   */
  private async runStroke(
    request: StrokeRequest,
    displays: readonly UmbrielDisplay[],
    bounds: LayoutBounds,
    hooks: VirtualStrokeHooks | undefined,
    options: InputOptions | undefined,
  ): Promise<{ x: number; y: number }> {
    const first = request.points[0];
    if (first === undefined) {
      throw new GuiBackendError("unsupported", "empty stroke");
    }
    for (const p of request.points) {
      if (displayAt(displays, p.x, p.y) === undefined) {
        throw new GuiBackendError(
          "out_of_bounds",
          "a stroke point is outside every display",
        );
      }
    }
    const button = EVDEV_BUTTON[request.button];
    await hooks?.beforePoint?.(first.x, first.y, 0);
    this.sendPointerMove(first.x, first.y, displays, bounds);
    await this.roundtrip();
    hooks?.afterPoint?.(first.x, first.y, 0);
    this.sendPointerButton(button, 1);
    try {
      await this.roundtrip();
      const hold =
        options?.pace === "fast"
          ? FAST_STROKE_PRESS_HOLD_MS
          : STROKE_PRESS_HOLD_MS;
      await this.sleepImpl(hold);
      for (let i = 1; i < request.points.length; i += 1) {
        const p = request.points[i];
        if (p === undefined) continue;
        await hooks?.beforePoint?.(p.x, p.y, i);
        if (request.stepMs > 0) await this.sleepImpl(request.stepMs);
        this.sendPointerMoveUnchecked(p.x, p.y, bounds);
        hooks?.afterPoint?.(p.x, p.y, i);
        if (i % STROKE_ROUNDTRIP_EVERY === 0) await this.roundtrip();
      }
    } finally {
      try {
        this.sendPointerButton(button, 0);
        await this.roundtrip();
      } catch {
        // The connection is gone; the compositor drops the virtual pointer's buttons
        // with it. The caller still sees the original error.
      }
    }
    return { x: this.pointerX, y: this.pointerY };
  }

  async keyboard(request: KeyboardRequest): Promise<void> {
    try {
      await this.ensureKeyboard();
      switch (request.action) {
        case "type": {
          const syms = [...textKeySyms(request.text ?? "")];
          if (syms.length === 0) break;
          for (
            let offset = 0;
            offset < syms.length;
            offset += TYPE_CHUNK_SIZE
          ) {
            const batch = syms.slice(offset, offset + TYPE_CHUNK_SIZE);
            const evdevBySym = await this.ensureKeymap(batch);
            for (const sym of batch) {
              const code = evdevBySym.get(sym);
              if (code === undefined) {
                throw new GuiBackendError("unsupported", "unmapped keysym");
              }
              this.sendKey(code, 1);
              this.sendKey(code, 0);
            }
            await this.roundtrip();
          }
          return;
        }
        case "press": {
          const sym = keySym(request.key ?? "");
          if (sym === undefined) {
            throw new GuiBackendError("unsupported", "unknown key");
          }
          const evdevBySym = await this.ensureKeymap([sym]);
          const code = evdevBySym.get(sym);
          if (code === undefined) {
            throw new GuiBackendError("unsupported", "unmapped keysym");
          }
          const mod = MODIFIER_BIT[sym];
          this.sendKey(code, 1);
          if (mod !== undefined) this.sendModifiers(mod.bit);
          this.sendKey(code, 0);
          if (mod !== undefined) this.sendModifiers(0);
          break;
        }
        case "hotkey": {
          const syms: number[] = [];
          for (const name of request.keys ?? []) {
            const sym = keySym(name);
            if (sym === undefined) {
              throw new GuiBackendError("unsupported", "unknown key");
            }
            syms.push(sym);
          }
          if (syms.length === 0) break;
          const evdevBySym = await this.ensureKeymap(syms);
          const pressed: number[] = [];
          let depressedMask = 0;
          try {
            for (const sym of syms) {
              const code = evdevBySym.get(sym);
              if (code === undefined) {
                throw new GuiBackendError("unsupported", "unmapped keysym");
              }
              pressed.push(sym);
              this.sendKey(code, 1);
              const mod = MODIFIER_BIT[sym];
              if (mod !== undefined) {
                depressedMask |= mod.bit;
                this.sendModifiers(depressedMask);
              }
            }
          } finally {
            for (let i = pressed.length - 1; i >= 0; i -= 1) {
              const sym = pressed[i];
              if (sym === undefined) continue;
              const code = evdevBySym.get(sym);
              if (code !== undefined) {
                this.sendKey(code, 0);
              }
              const mod = MODIFIER_BIT[sym];
              if (mod !== undefined) {
                depressedMask &= ~mod.bit;
                this.sendModifiers(depressedMask);
              }
            }
          }
          break;
        }
      }
      await this.roundtrip();
    } catch (error) {
      if (!(error instanceof GuiBackendError) || error.code === "no_backend") {
        this.resetConnection();
      }
      throw error;
    }
  }

  close(): void {
    if (this.transport !== undefined) {
      try {
        if (this.pointerId !== 0) {
          this.transport.send(
            encodeWaylandMessage(this.pointerId, VP_DESTROY, []),
          );
        }
        if (this.vpManagerId !== 0) {
          this.transport.send(
            encodeWaylandMessage(this.vpManagerId, VP_MANAGER_DESTROY, []),
          );
        }
        if (this.keyboardId !== 0) {
          this.transport.send(
            encodeWaylandMessage(this.keyboardId, VK_DESTROY, []),
          );
        }
      } catch {
        // Best-effort cleanup during close.
      }
    }
    this.resetConnection();
  }

  private resetConnection(): void {
    const old = this.transport;
    this.transport = undefined;
    this.rxTail = new Uint8Array(0);
    this.nextId = 2;
    this.freeIds = [];
    this.registryId = 0;
    this.seatId = 0;
    this.vpManagerId = 0;
    this.pointerId = 0;
    this.vkManagerId = 0;
    this.keyboardId = 0;
    this.globals.clear();
    this.lastKeymapSignature = undefined;
    this.lastEvdevBySym = undefined;
    old?.close();
  }

  private allocId(): number {
    const recycled = this.freeIds.pop();
    if (recycled !== undefined) return recycled;
    const id = this.nextId;
    this.nextId += 1;
    return id;
  }

  private timestamp(): number {
    return (Math.floor(this.nowImpl()) & 0xffffffff) >>> 0;
  }

  private async ensureConnected(): Promise<WaylandTransport> {
    if (this.transport !== undefined) return this.transport;
    const path = waylandSocketPath(this.env);
    if (path === null) {
      throw new GuiBackendError("no_backend", "WAYLAND_DISPLAY is not set");
    }
    const transport = this.connectImpl(path);
    this.transport = transport;
    try {
      this.registryId = this.allocId();
      transport.send(
        encodeWaylandMessage(WL_DISPLAY_ID, WL_DISPLAY_GET_REGISTRY, [
          { kind: "u32", value: this.registryId },
        ]),
      );
      await this.roundtrip();
      return transport;
    } catch (error) {
      this.resetConnection();
      throw error;
    }
  }

  private async ensurePointer(): Promise<void> {
    const transport = await this.ensureConnected();
    if (this.pointerId !== 0) return;
    const vpGlobal = this.globals.get(VIRTUAL_POINTER_MANAGER_INTERFACE);
    if (vpGlobal === undefined) {
      throw new GuiBackendError(
        "no_backend",
        "compositor does not expose zwlr_virtual_pointer_manager_v1",
      );
    }
    this.vpManagerId = this.allocId();
    transport.send(
      encodeWaylandMessage(this.registryId, WL_REGISTRY_BIND, [
        { kind: "u32", value: vpGlobal.name },
        { kind: "string", value: VIRTUAL_POINTER_MANAGER_INTERFACE },
        { kind: "u32", value: Math.min(vpGlobal.version, 2) },
        { kind: "u32", value: this.vpManagerId },
      ]),
    );
    this.pointerId = this.allocId();
    transport.send(
      encodeWaylandMessage(
        this.vpManagerId,
        VP_MANAGER_CREATE_VIRTUAL_POINTER,
        [
          { kind: "u32", value: 0 }, // null seat -> default seat
          { kind: "u32", value: this.pointerId },
        ],
      ),
    );
    await this.roundtrip();
  }

  private async ensureKeyboard(): Promise<void> {
    const transport = await this.ensureConnected();
    if (this.keyboardId !== 0) return;
    const seatGlobal = this.globals.get(WL_SEAT_INTERFACE);
    const vkGlobal = this.globals.get(VIRTUAL_KEYBOARD_MANAGER_INTERFACE);
    if (seatGlobal === undefined || vkGlobal === undefined) {
      throw new GuiBackendError(
        "no_backend",
        "compositor does not expose zwp_virtual_keyboard_manager_v1",
      );
    }
    if (this.seatId === 0) {
      this.seatId = this.allocId();
      transport.send(
        encodeWaylandMessage(this.registryId, WL_REGISTRY_BIND, [
          { kind: "u32", value: seatGlobal.name },
          { kind: "string", value: WL_SEAT_INTERFACE },
          { kind: "u32", value: 1 },
          { kind: "u32", value: this.seatId },
        ]),
      );
    }
    this.vkManagerId = this.allocId();
    transport.send(
      encodeWaylandMessage(this.registryId, WL_REGISTRY_BIND, [
        { kind: "u32", value: vkGlobal.name },
        { kind: "string", value: VIRTUAL_KEYBOARD_MANAGER_INTERFACE },
        { kind: "u32", value: 1 },
        { kind: "u32", value: this.vkManagerId },
      ]),
    );
    this.keyboardId = this.allocId();
    transport.send(
      encodeWaylandMessage(
        this.vkManagerId,
        VK_MANAGER_CREATE_VIRTUAL_KEYBOARD,
        [
          { kind: "u32", value: this.seatId },
          { kind: "u32", value: this.keyboardId },
        ],
      ),
    );
    await this.roundtrip();
  }

  private async ensureKeymap(
    syms: readonly number[],
  ): Promise<Map<number, number>> {
    const transport = this.transport;
    if (transport === undefined || this.keyboardId === 0) {
      throw new GuiBackendError(
        "no_backend",
        "virtual keyboard not initialized",
      );
    }
    const uniqueSorted = [...new Set(syms)].sort((a, b) => a - b);
    const sig = uniqueSorted.join(",");
    if (this.lastKeymapSignature === sig && this.lastEvdevBySym !== undefined) {
      return this.lastEvdevBySym;
    }
    const built = buildXkbKeymap(uniqueSorted);
    transport.send(
      encodeWaylandMessage(this.keyboardId, VK_KEYMAP, [
        { kind: "u32", value: XKB_KEYMAP_FORMAT_V1 },
        { kind: "u32", value: built.bytes.byteLength },
      ]),
      built.bytes,
    );
    await this.roundtrip();
    this.lastKeymapSignature = sig;
    this.lastEvdevBySym = built.evdevBySym;
    return built.evdevBySym;
  }

  private sendPointerMove(
    x: number,
    y: number,
    displays: readonly UmbrielDisplay[],
    bounds: LayoutBounds,
  ): void {
    if (displayAt(displays, x, y) === undefined) {
      throw new GuiBackendError(
        "out_of_bounds",
        "the point is outside every display",
      );
    }
    this.sendPointerMoveUnchecked(x, y, bounds);
  }

  private sendPointerMoveUnchecked(
    x: number,
    y: number,
    bounds: LayoutBounds,
  ): void {
    const transport = this.transport;
    if (transport === undefined || this.pointerId === 0) {
      throw new GuiBackendError(
        "no_backend",
        "virtual pointer not initialized",
      );
    }
    const relX = Math.max(
      0,
      Math.min(bounds.width - 1, Math.round(x - bounds.minX)),
    );
    const relY = Math.max(
      0,
      Math.min(bounds.height - 1, Math.round(y - bounds.minY)),
    );
    transport.send(
      encodeWaylandMessage(this.pointerId, VP_MOTION_ABSOLUTE, [
        { kind: "u32", value: this.timestamp() },
        { kind: "u32", value: relX },
        { kind: "u32", value: relY },
        { kind: "u32", value: bounds.width },
        { kind: "u32", value: bounds.height },
      ]),
    );
    transport.send(encodeWaylandMessage(this.pointerId, VP_FRAME, []));
    this.pointerX = x;
    this.pointerY = y;
  }

  private sendPointerButton(button: number, state: 0 | 1): void {
    const transport = this.transport;
    if (transport === undefined || this.pointerId === 0) {
      throw new GuiBackendError(
        "no_backend",
        "virtual pointer not initialized",
      );
    }
    transport.send(
      encodeWaylandMessage(this.pointerId, VP_BUTTON, [
        { kind: "u32", value: this.timestamp() },
        { kind: "u32", value: button },
        { kind: "u32", value: state },
      ]),
    );
    transport.send(encodeWaylandMessage(this.pointerId, VP_FRAME, []));
  }

  private sendPointerScroll(axis: 0 | 1, discreteSteps: number): void {
    const transport = this.transport;
    if (transport === undefined || this.pointerId === 0) {
      throw new GuiBackendError(
        "no_backend",
        "virtual pointer not initialized",
      );
    }
    transport.send(
      encodeWaylandMessage(this.pointerId, VP_AXIS_SOURCE, [
        { kind: "u32", value: 0 }, // wheel
      ]),
    );
    transport.send(
      encodeWaylandMessage(this.pointerId, VP_AXIS_DISCRETE, [
        { kind: "u32", value: this.timestamp() },
        { kind: "u32", value: axis },
        { kind: "fixed", value: discreteSteps * 15 },
        { kind: "i32", value: discreteSteps },
      ]),
    );
    transport.send(encodeWaylandMessage(this.pointerId, VP_FRAME, []));
  }

  private sendKey(evdevCode: number, state: 0 | 1): void {
    const transport = this.transport;
    if (transport === undefined || this.keyboardId === 0) {
      throw new GuiBackendError(
        "no_backend",
        "virtual keyboard not initialized",
      );
    }
    transport.send(
      encodeWaylandMessage(this.keyboardId, VK_KEY, [
        { kind: "u32", value: this.timestamp() },
        { kind: "u32", value: evdevCode },
        { kind: "u32", value: state },
      ]),
    );
  }

  private sendModifiers(depressedMask: number): void {
    const transport = this.transport;
    if (transport === undefined || this.keyboardId === 0) {
      throw new GuiBackendError(
        "no_backend",
        "virtual keyboard not initialized",
      );
    }
    transport.send(
      encodeWaylandMessage(this.keyboardId, VK_MODIFIERS, [
        { kind: "u32", value: depressedMask },
        { kind: "u32", value: 0 },
        { kind: "u32", value: 0 },
        { kind: "u32", value: 0 },
      ]),
    );
  }

  private async roundtrip(): Promise<void> {
    const transport = this.transport;
    if (transport === undefined) {
      throw new GuiBackendError(
        "no_backend",
        "Wayland socket is not connected",
      );
    }
    const callbackId = this.allocId();
    transport.send(
      encodeWaylandMessage(WL_DISPLAY_ID, WL_DISPLAY_SYNC, [
        { kind: "u32", value: callbackId },
      ]),
    );

    const deadline = Date.now() + this.timeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new GuiBackendError("no_backend", "Wayland roundtrip timed out");
      }
      const chunk = await transport.recv(remaining);
      const combined = new Uint8Array(
        this.rxTail.byteLength + chunk.byteLength,
      );
      if (combined.byteLength > MAX_RECV_BYTES) {
        throw new GuiBackendError(
          "no_backend",
          "Wayland receive buffer exceeded cap",
        );
      }
      combined.set(this.rxTail, 0);
      combined.set(chunk, this.rxTail.byteLength);
      const { messages, rest } = decodeWaylandMessages(combined);
      this.rxTail = rest.slice();

      for (const msg of messages) {
        if (
          msg.objectId === WL_DISPLAY_ID &&
          msg.opcode === WL_DISPLAY_EVENT_ERROR
        ) {
          let detail = "Wayland protocol error";
          if (msg.payload.byteLength >= 12) {
            const view = new DataView(
              msg.payload.buffer,
              msg.payload.byteOffset,
              msg.payload.byteLength,
            );
            const errObjId = view.getUint32(0, true);
            const errCode = view.getUint32(4, true);
            const errMsg = readWaylandString(msg.payload, 8)?.value ?? "";
            detail = `Wayland protocol error (object=${errObjId}, code=${errCode}${errMsg ? `, message=${errMsg}` : ""})`;
          }
          // Wayland protocol errors are fatal: reset the dead connection immediately
          // so the next action reconnects cleanly instead of reusing a dead socket.
          this.resetConnection();
          throw new GuiBackendError("unsupported", detail);
        }
        if (
          msg.objectId === WL_DISPLAY_ID &&
          msg.opcode === WL_DISPLAY_EVENT_DELETE_ID
        ) {
          if (msg.payload.byteLength >= 4) {
            const deletedId = new DataView(
              msg.payload.buffer,
              msg.payload.byteOffset,
              msg.payload.byteLength,
            ).getUint32(0, true);
            if (deletedId >= 2 && !this.freeIds.includes(deletedId)) {
              this.freeIds.push(deletedId);
            }
          }
          continue;
        }
        if (
          msg.objectId === this.registryId &&
          msg.opcode === WL_REGISTRY_EVENT_GLOBAL
        ) {
          this.handleRegistryGlobal(msg.payload);
          continue;
        }
        if (
          msg.objectId === callbackId &&
          msg.opcode === WL_CALLBACK_EVENT_DONE
        ) {
          return;
        }
      }
    }
  }

  private handleRegistryGlobal(payload: Uint8Array): void {
    if (payload.byteLength < 12) return;
    const view = new DataView(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength,
    );
    const name = view.getUint32(0, true);
    const iface = readWaylandString(payload, 4);
    if (iface === null || iface.nextOffset + 4 > payload.byteLength) return;
    const version = view.getUint32(iface.nextOffset, true);
    if (!this.globals.has(iface.value)) {
      this.globals.set(iface.value, { name, version });
    }
  }
}
