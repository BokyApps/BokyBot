/**
 * Persistent PipeWire `ScreenCast` stream capture for GNOME & KDE Plasma Wayland
 * (Tier 1B in the Wayland capture cascade).
 *
 * 100% MIT-compatible (`libpipewire-0.3` / `libspa` are MIT-licensed). Loaded lazily
 * via `bun:ffi` only on 64-bit Linux; when `libpipewire-0.3.so.0` is absent on the host,
 * cleanly reports unavailable so `WaylandBackend` falls back to Tier 1C portal Screenshot.
 *
 * CRITICAL BUN FFI SAFETY INVARIANT:
 * Never uses `pw_thread_loop` (calling JSCallback from a foreign pthread crashes Bun/JSC).
 * Always uses `pw_main_loop_new` + `pw_main_loop_get_loop` + `pw_loop_iterate(loop, 0)`
 * driven on the JS thread so every callback runs synchronously inside JS execution.
 */
import { randomBytes } from "node:crypto";
import { closeSync } from "node:fs";
import {
  chmod,
  readFile as fsReadFile,
  rename as fsRename,
  writeFile as fsWriteFile,
  mkdir,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type DBusConnection, type DBusValue, Variant } from "./dbus.ts";
import { GuiBackendError } from "./helper-backend.ts";
import type { OverrideMonitor } from "./override.ts";
import type { RawRgbaCapture } from "./wayland-capture.ts";

// ── Portal & SPA / PipeWire 0.3 ABI constants (MIT) ───────────────────────────

const PORTAL_BUS = "org.freedesktop.portal.Desktop";
const PORTAL_PATH = "/org/freedesktop/portal/desktop";
const REQUEST_INTERFACE = "org.freedesktop.portal.Request";
const SESSION_INTERFACE = "org.freedesktop.portal.Session";
const SCREEN_CAST_INTERFACE = "org.freedesktop.portal.ScreenCast";

const RESTORE_TOKEN_RE = /^[A-Za-z0-9._-]{1,256}$/;
const MAX_FRAME_PIXELS = 8192 * 8192;
const DEFAULT_FRAME_TIMEOUT_MS = 5_000;
const DEFAULT_CALL_TIMEOUT_MS = 10_000;
const DEFAULT_START_TIMEOUT_MS = 60_000;

// SPA Pod & Video format constants (stable PipeWire 0.3 / SPA 0.2 ABI)
export const SPA_TYPE_Id = 3;
export const SPA_TYPE_Int = 4;
export const SPA_TYPE_Rectangle = 10;
export const SPA_TYPE_Fraction = 11;
export const SPA_TYPE_Object = 15;
export const SPA_TYPE_Choice = 19;

export const SPA_CHOICE_Range = 1;
export const SPA_CHOICE_Enum = 2;

export const SPA_TYPE_OBJECT_Format = 0x40003;
export const SPA_PARAM_EnumFormat = 3;
export const SPA_PARAM_Format = 4;

export const SPA_FORMAT_mediaType = 1;
export const SPA_FORMAT_mediaSubtype = 2;
export const SPA_FORMAT_VIDEO_format = 0x20001;
export const SPA_FORMAT_VIDEO_size = 0x20003;
export const SPA_FORMAT_VIDEO_framerate = 0x20004;

export const SPA_MEDIA_TYPE_video = 2;
export const SPA_MEDIA_SUBTYPE_raw = 1;

export const SPA_VIDEO_FORMAT_RGBx = 7;
export const SPA_VIDEO_FORMAT_BGRx = 8;
export const SPA_VIDEO_FORMAT_xRGB = 9;
export const SPA_VIDEO_FORMAT_xBGR = 10;
export const SPA_VIDEO_FORMAT_RGBA = 11;
export const SPA_VIDEO_FORMAT_BGRA = 12;
export const SPA_VIDEO_FORMAT_ARGB = 13;
export const SPA_VIDEO_FORMAT_ABGR = 14;

export const SPA_DATA_MemPtr = 1;
export const SPA_DATA_MemFd = 2;

const PW_VERSION_STREAM_EVENTS = 2;
const PW_DIRECTION_INPUT = 0;
const PW_STREAM_FLAG_AUTOCONNECT = 1 << 0;
const PW_STREAM_FLAG_MAP_BUFFERS = 1 << 2;
const PW_STREAM_STATE_ERROR = -1;

// ── Pure-TS SPA Video Format Pod builder & parser ─────────────────────────────

function align8(n: number): number {
  return (n + 7) & ~7;
}

class PodWriter {
  private buf = new Uint8Array(512);
  private view = new DataView(this.buf.buffer);
  private offset = 0;

  private ensure(extra: number): void {
    const need = this.offset + extra;
    if (need <= this.buf.byteLength) return;
    let cap = this.buf.byteLength * 2;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.offset));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  pos(): number {
    return this.offset;
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.offset, v >>> 0, true);
    this.offset += 4;
  }

  setU32(at: number, v: number): void {
    this.view.setUint32(at, v >>> 0, true);
  }

  pad8(): void {
    const next = align8(this.offset);
    this.ensure(next - this.offset);
    this.offset = next;
  }

  finish(): Uint8Array {
    this.pad8();
    return this.buf.slice(0, this.offset);
  }
}

/**
 * Builds an 8-byte-aligned `SPA_OBJECT_Format` pod advertising raw CPU-readable video
 * (`BGRx`, `BGRA`, `RGBx`, `RGBA`), declining GPU-only `DmaBuf` modifiers.
 */
export function buildSpaVideoRawFormatPod(): Uint8Array {
  const w = new PodWriter();
  // spa_pod header (8 bytes): size (patched below), type = SPA_TYPE_Object
  const objSizeAt = w.pos();
  w.u32(0);
  w.u32(SPA_TYPE_Object);
  const objBodyStart = w.pos();
  // spa_pod_object_body: type = SPA_TYPE_OBJECT_Format, id = SPA_PARAM_EnumFormat
  w.u32(SPA_TYPE_OBJECT_Format);
  w.u32(SPA_PARAM_EnumFormat);

  // Prop 1: mediaType = video (Id)
  w.u32(SPA_FORMAT_mediaType);
  w.u32(0);
  w.u32(4);
  w.u32(SPA_TYPE_Id);
  w.u32(SPA_MEDIA_TYPE_video);
  w.pad8();

  // Prop 2: mediaSubtype = raw (Id)
  w.u32(SPA_FORMAT_mediaSubtype);
  w.u32(0);
  w.u32(4);
  w.u32(SPA_TYPE_Id);
  w.u32(SPA_MEDIA_SUBTYPE_raw);
  w.pad8();

  // Prop 3: format = Choice(Enum, Id, default=BGRx, [BGRx, BGRA, RGBx, RGBA])
  const formats = [
    SPA_VIDEO_FORMAT_BGRx,
    SPA_VIDEO_FORMAT_BGRx,
    SPA_VIDEO_FORMAT_BGRA,
    SPA_VIDEO_FORMAT_RGBx,
    SPA_VIDEO_FORMAT_RGBA,
  ];
  w.u32(SPA_FORMAT_VIDEO_format);
  w.u32(0);
  // spa_pod_choice_body: type(4) + flags(4) + child spa_pod(8) + values
  w.u32(16 + formats.length * 4);
  w.u32(SPA_TYPE_Choice);
  w.u32(SPA_CHOICE_Enum);
  w.u32(0);
  w.u32(4);
  w.u32(SPA_TYPE_Id);
  for (const fmt of formats) w.u32(fmt);
  w.pad8();

  // Prop 4: size = Choice(Range, Rectangle, default=1920x1080, min=1x1, max=8192x8192)
  w.u32(SPA_FORMAT_VIDEO_size);
  w.u32(0);
  w.u32(16 + 3 * 8);
  w.u32(SPA_TYPE_Choice);
  w.u32(SPA_CHOICE_Range);
  w.u32(0);
  w.u32(8);
  w.u32(SPA_TYPE_Rectangle);
  w.u32(1920);
  w.u32(1080);
  w.u32(1);
  w.u32(1);
  w.u32(8192);
  w.u32(8192);
  w.pad8();

  // Prop 5: framerate = Choice(Range, Fraction, default=25/1, min=0/1, max=60/1)
  w.u32(SPA_FORMAT_VIDEO_framerate);
  w.u32(0);
  w.u32(16 + 3 * 8);
  w.u32(SPA_TYPE_Choice);
  w.u32(SPA_CHOICE_Range);
  w.u32(0);
  w.u32(8);
  w.u32(SPA_TYPE_Fraction);
  w.u32(25);
  w.u32(1);
  w.u32(0);
  w.u32(1);
  w.u32(60);
  w.u32(1);
  w.pad8();

  w.setU32(objSizeAt, w.pos() - objBodyStart);
  return w.finish();
}

export interface ParsedSpaVideoFormat {
  readonly format: number;
  readonly width: number;
  readonly height: number;
}

/** Parses a negotiated `SPA_PARAM_Format` object pod for raw video format and size. */
export function parseSpaVideoFormatPod(
  pod: Uint8Array,
): ParsedSpaVideoFormat | null {
  if (pod.byteLength < 16) return null;
  const view = new DataView(pod.buffer, pod.byteOffset, pod.byteLength);
  const size = view.getUint32(0, true);
  const type = view.getUint32(4, true);
  if (type !== SPA_TYPE_Object || 8 + size > pod.byteLength || size < 8) {
    return null;
  }
  const objType = view.getUint32(8, true);
  if (objType !== SPA_TYPE_OBJECT_Format) return null;

  const end = 8 + size;
  let pos = 16;
  let format: number | undefined;
  let width = 0;
  let height = 0;

  while (pos + 16 <= end) {
    const key = view.getUint32(pos, true);
    // flags at pos + 4
    const valSize = view.getUint32(pos + 8, true);
    const valType = view.getUint32(pos + 12, true);
    const valStart = pos + 16;
    if (valStart + valSize > end) break;

    if (
      key === SPA_FORMAT_VIDEO_format &&
      valType === SPA_TYPE_Id &&
      valSize >= 4
    ) {
      format = view.getUint32(valStart, true);
    } else if (
      key === SPA_FORMAT_VIDEO_size &&
      valType === SPA_TYPE_Rectangle &&
      valSize >= 8
    ) {
      width = view.getUint32(valStart, true);
      height = view.getUint32(valStart + 4, true);
    }
    pos = align8(valStart + valSize);
  }

  if (format === undefined || width <= 0 || height <= 0) return null;
  return { format, width, height };
}

/** Converts a CPU-readable PipeWire raw video frame (`BGRx`/`BGRA`/`RGBx`/`RGBA`) to RGBA. */
export function convertSpaRawVideoToRgba(
  src: Uint8Array,
  width: number,
  height: number,
  stride: number,
  spaFormat: number,
): Uint8Array {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width * height > MAX_FRAME_PIXELS ||
    stride < width * 4 ||
    src.byteLength < stride * (height - 1) + width * 4
  ) {
    throw new GuiBackendError("unsupported", "invalid PipeWire frame geometry");
  }
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const sRow = y * stride;
    const dRow = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const s = sRow + x * 4;
      const d = dRow + x * 4;
      const b0 = src[s] as number;
      const b1 = src[s + 1] as number;
      const b2 = src[s + 2] as number;
      const b3 = src[s + 3] as number;
      switch (spaFormat) {
        case SPA_VIDEO_FORMAT_BGRx:
          out[d] = b2;
          out[d + 1] = b1;
          out[d + 2] = b0;
          out[d + 3] = 255;
          break;
        case SPA_VIDEO_FORMAT_BGRA:
          out[d] = b2;
          out[d + 1] = b1;
          out[d + 2] = b0;
          out[d + 3] = b3;
          break;
        case SPA_VIDEO_FORMAT_RGBx:
          out[d] = b0;
          out[d + 1] = b1;
          out[d + 2] = b2;
          out[d + 3] = 255;
          break;
        case SPA_VIDEO_FORMAT_RGBA:
          out[d] = b0;
          out[d + 1] = b1;
          out[d + 2] = b2;
          out[d + 3] = b3;
          break;
        case SPA_VIDEO_FORMAT_xRGB:
          out[d] = b1;
          out[d + 1] = b2;
          out[d + 2] = b3;
          out[d + 3] = 255;
          break;
        case SPA_VIDEO_FORMAT_ARGB:
          out[d] = b1;
          out[d + 1] = b2;
          out[d + 2] = b3;
          out[d + 3] = b0;
          break;
        case SPA_VIDEO_FORMAT_xBGR:
          out[d] = b3;
          out[d + 1] = b2;
          out[d + 2] = b1;
          out[d + 3] = 255;
          break;
        case SPA_VIDEO_FORMAT_ABGR:
          out[d] = b3;
          out[d + 1] = b2;
          out[d + 2] = b1;
          out[d + 3] = b0;
          break;
        default:
          throw new GuiBackendError(
            "unsupported",
            `unsupported PipeWire video format ${spaFormat}`,
          );
      }
    }
  }
  return out;
}

// ── PipeWire Stream Driver interface (injectable + lazy libpipewire FFI) ──────

export interface PipeWireVideoFrame {
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface PipeWireStreamHandle {
  /** Polls/drains the single-threaded PipeWire loop and returns the latest RGBA frame. */
  grabFrame(timeoutMs: number): Promise<PipeWireVideoFrame>;
  /** Tears down the stream and PipeWire main loop cleanly. Idempotent. */
  close(): void;
}

export interface PipeWireDriver {
  isAvailable(): boolean;
  openStream(pwRemoteFd: number, nodeId: number): PipeWireStreamHandle;
}

interface LibPipeWireSymbols {
  pw_init(argc: number, argv: number): void;
  pw_main_loop_new(props: number): number | bigint;
  pw_main_loop_get_loop(ml: number | bigint): number | bigint;
  pw_main_loop_destroy(ml: number | bigint): void;
  pw_loop_iterate(loop: number | bigint, timeout: number): number;
  pw_context_new(
    loop: number | bigint,
    props: number,
    userDataSize: number,
  ): number | bigint;
  pw_context_connect_fd(
    ctx: number | bigint,
    fd: number,
    props: number,
    userDataSize: number,
  ): number | bigint;
  pw_context_destroy(ctx: number | bigint): void;
  pw_core_disconnect(core: number | bigint): number;
  pw_stream_new(
    core: number | bigint,
    name: Uint8Array,
    props: number,
  ): number | bigint;
  pw_stream_add_listener(
    stream: number | bigint,
    listener: Uint8Array,
    events: Uint8Array,
    data: number,
  ): void;
  pw_stream_connect(
    stream: number | bigint,
    direction: number,
    targetId: number,
    flags: number,
    params: Uint8Array,
    nParams: number,
  ): number;
  pw_stream_dequeue_buffer(stream: number | bigint): number | bigint;
  pw_stream_queue_buffer(
    stream: number | bigint,
    buffer: number | bigint,
  ): number;
  pw_stream_disconnect(stream: number | bigint): number;
  pw_stream_destroy(stream: number | bigint): void;
}

interface LoadedPipeWire {
  readonly symbols: LibPipeWireSymbols;
  readonly ffi: typeof import("bun:ffi");
}

let cachedPipeWire: LoadedPipeWire | null | undefined;

function loadLibPipeWire(): LoadedPipeWire | null {
  if (cachedPipeWire !== undefined) return cachedPipeWire;
  cachedPipeWire = null;
  if (
    process.platform !== "linux" ||
    (process.arch !== "x64" && process.arch !== "arm64")
  ) {
    return cachedPipeWire;
  }
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    for (const lib of ["libpipewire-0.3.so.0", "libpipewire-0.3.so"]) {
      try {
        const { symbols } = ffi.dlopen(lib, {
          pw_init: { args: ["ptr", "ptr"], returns: "void" },
          pw_main_loop_new: { args: ["ptr"], returns: "ptr" },
          pw_main_loop_get_loop: { args: ["ptr"], returns: "ptr" },
          pw_main_loop_destroy: { args: ["ptr"], returns: "void" },
          pw_loop_iterate: { args: ["ptr", "i32"], returns: "i32" },
          pw_context_new: { args: ["ptr", "ptr", "u64"], returns: "ptr" },
          pw_context_connect_fd: {
            args: ["ptr", "i32", "ptr", "u64"],
            returns: "ptr",
          },
          pw_context_destroy: { args: ["ptr"], returns: "void" },
          pw_core_disconnect: { args: ["ptr"], returns: "i32" },
          pw_stream_new: { args: ["ptr", "ptr", "ptr"], returns: "ptr" },
          pw_stream_add_listener: {
            args: ["ptr", "ptr", "ptr", "ptr"],
            returns: "void",
          },
          pw_stream_connect: {
            args: ["ptr", "i32", "u32", "i32", "ptr", "u32"],
            returns: "i32",
          },
          pw_stream_dequeue_buffer: { args: ["ptr"], returns: "ptr" },
          pw_stream_queue_buffer: { args: ["ptr", "ptr"], returns: "i32" },
          pw_stream_disconnect: { args: ["ptr"], returns: "i32" },
          pw_stream_destroy: { args: ["ptr"], returns: "void" },
        });
        const typed = symbols as unknown as LibPipeWireSymbols;
        typed.pw_init(0, 0);
        cachedPipeWire = { symbols: typed, ffi };
        break;
      } catch {
        // Try next libpipewire candidate.
      }
    }
  } catch {
    cachedPipeWire = null;
  }
  return cachedPipeWire;
}

function isNullPtr(p: number | bigint): boolean {
  return BigInt(p) === 0n;
}

function safeCloseFd(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Already closed.
  }
}

/**
 * Single-threaded `libpipewire-0.3.so.0` driver using `pw_main_loop` + `pw_loop_iterate(0)`
 * strictly on the JS thread (never `pw_thread_loop`).
 */
export function createLibPipeWireDriver(): PipeWireDriver {
  return {
    isAvailable(): boolean {
      return loadLibPipeWire() !== null;
    },
    openStream(pwRemoteFd: number, nodeId: number): PipeWireStreamHandle {
      const loaded = loadLibPipeWire();
      if (loaded === null) {
        safeCloseFd(pwRemoteFd);
        throw new GuiBackendError("no_backend", "libpipewire-0.3 unavailable");
      }
      const { symbols, ffi } = loaded;
      const ml = symbols.pw_main_loop_new(0);
      if (isNullPtr(ml)) {
        safeCloseFd(pwRemoteFd);
        throw new GuiBackendError("no_backend", "pw_main_loop_new failed");
      }
      const loop = symbols.pw_main_loop_get_loop(ml);
      const ctx = symbols.pw_context_new(loop, 0, 0);
      if (isNullPtr(ctx)) {
        symbols.pw_main_loop_destroy(ml);
        safeCloseFd(pwRemoteFd);
        throw new GuiBackendError("no_backend", "pw_context_new failed");
      }
      // pw_context_connect_fd takes ownership of pwRemoteFd on success; on failure we close it.
      const core = symbols.pw_context_connect_fd(ctx, pwRemoteFd, 0, 0);
      if (isNullPtr(core)) {
        symbols.pw_context_destroy(ctx);
        symbols.pw_main_loop_destroy(ml);
        safeCloseFd(pwRemoteFd);
        throw new GuiBackendError("no_backend", "pw_context_connect_fd failed");
      }
      const streamName = new TextEncoder().encode("bokybot-screencast\0");
      const stream = symbols.pw_stream_new(core, streamName, 0);
      void streamName.byteLength;
      if (isNullPtr(stream)) {
        symbols.pw_core_disconnect(core);
        symbols.pw_context_destroy(ctx);
        symbols.pw_main_loop_destroy(ml);
        throw new GuiBackendError("no_backend", "pw_stream_new failed");
      }

      let negotiated: ParsedSpaVideoFormat | null = null;
      let latestFrame: PipeWireVideoFrame | undefined;
      let frameSeq = 0;
      let streamError = false;
      let closed = false;

      const onStateChanged = new ffi.JSCallback(
        (_data: number, _old: number, state: number) => {
          if (state === PW_STREAM_STATE_ERROR) {
            streamError = true;
          }
        },
        { args: ["ptr", "i32", "i32", "ptr"], returns: "void" },
      );

      const onParamChanged = new ffi.JSCallback(
        (_data: number, id: number, paramPtr: number | bigint) => {
          if (id !== SPA_PARAM_Format || isNullPtr(paramPtr)) return;
          try {
            const hdr = new DataView(
              ffi.toArrayBuffer(
                paramPtr as unknown as import("bun:ffi").Pointer,
                0,
                8,
              ),
            );
            const podSize = hdr.getUint32(0, true);
            if (podSize === 0 || podSize > 65_536) return;
            const podBytes = new Uint8Array(
              ffi.toArrayBuffer(
                paramPtr as unknown as import("bun:ffi").Pointer,
                0,
                8 + podSize,
              ),
            );
            const parsed = parseSpaVideoFormatPod(podBytes);
            if (parsed !== null) negotiated = parsed;
          } catch {
            // Malformed param pod: ignore.
          }
        },
        { args: ["ptr", "u32", "ptr"], returns: "void" },
      );

      const onProcess = new ffi.JSCallback(
        () => {
          if (closed) return;
          const pwBuf = symbols.pw_stream_dequeue_buffer(stream);
          if (isNullPtr(pwBuf)) return;
          try {
            const fmt = negotiated;
            if (fmt === null) return;
            const pwBufView = new DataView(
              ffi.toArrayBuffer(
                pwBuf as unknown as import("bun:ffi").Pointer,
                0,
                24,
              ),
            );
            const spaBufPtr = pwBufView.getBigUint64(0, true);
            if (spaBufPtr === 0n) return;
            const spaBufView = new DataView(
              ffi.toArrayBuffer(
                Number(spaBufPtr) as unknown as import("bun:ffi").Pointer,
                0,
                32,
              ),
            );
            const nDatas = spaBufView.getUint32(12, true);
            const datasPtr = spaBufView.getBigUint64(24, true);
            if (nDatas === 0 || datasPtr === 0n) return;
            const spaDataView = new DataView(
              ffi.toArrayBuffer(
                Number(datasPtr) as unknown as import("bun:ffi").Pointer,
                0,
                40,
              ),
            );
            const dataType = spaDataView.getUint32(0, true);
            if (dataType !== SPA_DATA_MemPtr && dataType !== SPA_DATA_MemFd) {
              return;
            }
            const dataPtr = spaDataView.getBigUint64(24, true);
            const chunkPtr = spaDataView.getBigUint64(32, true);
            if (dataPtr === 0n || chunkPtr === 0n) return;
            const chunkView = new DataView(
              ffi.toArrayBuffer(
                Number(chunkPtr) as unknown as import("bun:ffi").Pointer,
                0,
                16,
              ),
            );
            const chunkOffset = chunkView.getUint32(0, true);
            const chunkSize = chunkView.getUint32(4, true);
            const rawStride = chunkView.getInt32(8, true);
            const stride = rawStride > 0 ? rawStride : fmt.width * 4;
            if (
              chunkSize === 0 ||
              stride < fmt.width * 4 ||
              chunkSize < stride * (fmt.height - 1) + fmt.width * 4
            ) {
              return;
            }
            const pixels = new Uint8Array(
              ffi.toArrayBuffer(
                Number(dataPtr) as unknown as import("bun:ffi").Pointer,
                chunkOffset,
                chunkSize,
              ),
            );
            const rgba = convertSpaRawVideoToRgba(
              pixels,
              fmt.width,
              fmt.height,
              stride,
              fmt.format,
            );
            latestFrame = { rgba, width: fmt.width, height: fmt.height };
            frameSeq += 1;
          } catch {
            // Keep PipeWire buffer queue intact on unexpected frame layout.
          } finally {
            symbols.pw_stream_queue_buffer(stream, pwBuf);
          }
        },
        { args: ["ptr"], returns: "void" },
      );

      // Pin spa_hook (48 bytes), pw_stream_events (96 bytes), and format pod for stream lifetime.
      const hookBuf = new Uint8Array(48);
      const eventsBuf = new Uint8Array(96);
      const evView = new DataView(eventsBuf.buffer);
      evView.setUint32(0, PW_VERSION_STREAM_EVENTS, true);
      evView.setBigUint64(16, BigInt(onStateChanged.ptr ?? 0), true);
      evView.setBigUint64(40, BigInt(onParamChanged.ptr ?? 0), true);
      evView.setBigUint64(64, BigInt(onProcess.ptr ?? 0), true);

      symbols.pw_stream_add_listener(stream, hookBuf, eventsBuf, 0);

      const formatPod = buildSpaVideoRawFormatPod();
      const paramsArray = new Uint8Array(8);
      new DataView(paramsArray.buffer).setBigUint64(
        0,
        BigInt(ffi.ptr(formatPod)),
        true,
      );
      const rc = symbols.pw_stream_connect(
        stream,
        PW_DIRECTION_INPUT,
        nodeId >>> 0,
        PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS,
        paramsArray,
        1,
      );
      void formatPod.byteLength;
      void paramsArray.byteLength;

      const teardown = (): void => {
        if (closed) return;
        closed = true;
        // Zero out any retained pixel buffer on teardown.
        latestFrame?.rgba.fill(0);
        latestFrame = undefined;
        try {
          symbols.pw_stream_disconnect(stream);
        } catch {}
        try {
          symbols.pw_stream_destroy(stream);
        } catch {}
        try {
          symbols.pw_core_disconnect(core);
        } catch {}
        try {
          symbols.pw_context_destroy(ctx);
        } catch {}
        try {
          symbols.pw_main_loop_destroy(ml);
        } catch {}
        try {
          onStateChanged.close();
          onParamChanged.close();
          onProcess.close();
        } catch {}
        void hookBuf.byteLength;
        void eventsBuf.byteLength;
      };

      if (rc < 0) {
        teardown();
        throw new GuiBackendError("no_backend", "pw_stream_connect failed");
      }

      return {
        async grabFrame(timeoutMs: number): Promise<PipeWireVideoFrame> {
          if (closed) {
            throw new GuiBackendError("no_backend", "PipeWire stream closed");
          }
          const startSeq = frameSeq;
          const deadline = Date.now() + Math.max(50, timeoutMs);
          // Pump non-blocking loop iterations on the JS thread so callbacks run safely.
          while (!closed && !streamError) {
            for (let i = 0; i < 8; i += 1) {
              const r = symbols.pw_loop_iterate(loop, 0);
              if (r <= 0) break;
            }
            if (frameSeq > startSeq && latestFrame !== undefined) {
              return {
                rgba: latestFrame.rgba.slice(),
                width: latestFrame.width,
                height: latestFrame.height,
              };
            }
            // If we already have a cached frame from a live stream and the desktop is static,
            // wait a brief window (25ms) for any new damage, then return the latest frame.
            if (
              latestFrame !== undefined &&
              Date.now() + Math.max(50, timeoutMs) - deadline >= 25
            ) {
              return {
                rgba: latestFrame.rgba.slice(),
                width: latestFrame.width,
                height: latestFrame.height,
              };
            }
            if (Date.now() >= deadline) break;
            await Bun.sleep(5);
          }
          if (streamError) {
            teardown();
            throw new GuiBackendError("no_backend", "PipeWire stream error");
          }
          if (latestFrame !== undefined) {
            return {
              rgba: latestFrame.rgba.slice(),
              width: latestFrame.width,
              height: latestFrame.height,
            };
          }
          throw new GuiBackendError(
            "no_backend",
            "PipeWire stream produced no frame in time",
          );
        },
        close: teardown,
      };
    },
  };
}

// ── PipeWire ScreenCast Capture Manager ───────────────────────────────────────

export interface PipeWireExistingSession {
  readonly handle: string;
  readonly streams: readonly {
    readonly nodeId: number;
    readonly width: number;
    readonly height: number;
  }[];
}

export interface PipeWireCaptureClient {
  isAvailable(): boolean;
  capture(options: {
    connection: DBusConnection;
    existingSession?: PipeWireExistingSession;
    display?: string;
  }): Promise<RawRgbaCapture>;
  onSessionClosed(): void;
  close(): void;
}

export interface PipeWireCaptureOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stateDir?: string;
  readonly driver?: PipeWireDriver;
  readonly override?: OverrideMonitor;
  readonly randomToken?: () => string;
  readonly readFile?: (path: string) => Promise<Uint8Array>;
  readonly writeFile?: (
    path: string,
    data: Uint8Array,
    mode: number,
  ) => Promise<void>;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly frameTimeoutMs?: number;
  readonly callTimeoutMs?: number;
  readonly startTimeoutMs?: number;
}

function defaultStateDir(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const xdg = env.XDG_STATE_HOME;
  if (xdg !== undefined && xdg.length > 0) return join(xdg, "bokybot");
  return join(homedir(), ".local", "state", "bokybot");
}

function portalRequestPath(uniqueName: string, token: string): string {
  const sender = uniqueName.replace(/^:/, "").replace(/\./g, "_");
  return `/org/freedesktop/portal/desktop/request/${sender}/${token}`;
}

function variantValue(
  map: Map<DBusValue, DBusValue>,
  key: string,
): DBusValue | undefined {
  const raw = map.get(key);
  return raw instanceof Variant ? raw.value : raw;
}

function stringResult(
  map: Map<DBusValue, DBusValue>,
  key: string,
): string | undefined {
  const v = variantValue(map, key);
  return typeof v === "string" ? v : undefined;
}

function parseStreamNodeIds(
  results: Map<DBusValue, DBusValue>,
): { nodeId: number; width: number; height: number }[] {
  const raw = variantValue(results, "streams");
  if (!Array.isArray(raw)) return [];
  const out: { nodeId: number; width: number; height: number }[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const nodeId = item[0];
    const props = item[1];
    if (typeof nodeId !== "number" || !(props instanceof Map)) continue;
    const size = variantValue(props, "size");
    let width = 0;
    let height = 0;
    if (
      Array.isArray(size) &&
      typeof size[0] === "number" &&
      typeof size[1] === "number"
    ) {
      width = size[0];
      height = size[1];
    }
    out.push({ nodeId, width, height });
  }
  return out;
}

interface StandaloneSession {
  readonly connection: DBusConnection;
  readonly handle: string;
  readonly nodeId: number;
  unsubscribe?: () => Promise<void>;
}

/**
 * Manages a persistent PipeWire `ScreenCast` stream (reusing an active `RemoteDesktop`
 * session when available, or lazily opening a standalone `ScreenCast` session with
 * `screencast-token` persistence).
 */
export class PipeWireScreenCastCapture implements PipeWireCaptureClient {
  private readonly driver: PipeWireDriver;
  private readonly override: OverrideMonitor | undefined;
  private readonly stateDir: string;
  private readonly randomToken: () => string;
  private readonly readFileImpl: (path: string) => Promise<Uint8Array>;
  private readonly writeFileImpl: (
    path: string,
    data: Uint8Array,
    mode: number,
  ) => Promise<void>;
  private readonly renameImpl: (from: string, to: string) => Promise<void>;
  private readonly frameTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly startTimeoutMs: number;

  private activeSessionHandle: string | undefined;
  private activeNodeId: number | undefined;
  private stream: PipeWireStreamHandle | undefined;
  private standalone: StandaloneSession | undefined;

  constructor(options: PipeWireCaptureOptions = {}) {
    const env = options.env ?? process.env;
    this.driver = options.driver ?? createLibPipeWireDriver();
    this.override = options.override;
    this.stateDir = options.stateDir ?? defaultStateDir(env);
    this.randomToken =
      options.randomToken ?? (() => randomBytes(16).toString("hex"));
    this.readFileImpl = options.readFile ?? ((p) => fsReadFile(p));
    this.writeFileImpl =
      options.writeFile ??
      (async (p, data, mode) => {
        await fsWriteFile(p, data, { mode });
        await chmod(p, mode);
      });
    this.renameImpl = options.rename ?? fsRename;
    this.frameTimeoutMs = options.frameTimeoutMs ?? DEFAULT_FRAME_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  }

  isAvailable(): boolean {
    return this.driver.isAvailable();
  }

  async capture(options: {
    connection: DBusConnection;
    existingSession?: PipeWireExistingSession;
    display?: string;
  }): Promise<RawRgbaCapture> {
    const ov = this.override?.check();
    if (ov !== undefined && !ov.ok) {
      throw new GuiBackendError(ov.code, "override active");
    }
    if (!this.driver.isAvailable()) {
      throw new GuiBackendError("no_backend", "libpipewire-0.3 unavailable");
    }
    if (options.connection.unixFdSupported === false) {
      throw new GuiBackendError(
        "no_backend",
        "D-Bus connection does not support UNIX FD passing",
      );
    }

    const { connection, existingSession, display } = options;
    let targetHandle: string;
    let targetNodeId: number;

    if (
      existingSession !== undefined &&
      existingSession.streams.length > 0 &&
      existingSession.streams[0] !== undefined
    ) {
      targetHandle = existingSession.handle;
      targetNodeId = existingSession.streams[0].nodeId;
    } else {
      const own = await this.ensureStandaloneSession(connection);
      targetHandle = own.handle;
      targetNodeId = own.nodeId;
    }

    if (
      this.stream === undefined ||
      this.activeSessionHandle !== targetHandle ||
      this.activeNodeId !== targetNodeId
    ) {
      this.closeStreamOnly();
      const pwFd = await this.openPipeWireRemote(connection, targetHandle);
      this.stream = this.driver.openStream(pwFd, targetNodeId);
      this.activeSessionHandle = targetHandle;
      this.activeNodeId = targetNodeId;
    }

    try {
      const frame = await this.stream.grabFrame(this.frameTimeoutMs);
      return {
        rgba: frame.rgba,
        width: frame.width,
        height: frame.height,
        ...(display !== undefined ? { display } : {}),
      };
    } catch (error) {
      this.closeStreamOnly();
      throw error;
    }
  }

  onSessionClosed(): void {
    this.closeStreamOnly();
    const own = this.standalone;
    this.standalone = undefined;
    if (own?.unsubscribe !== undefined) {
      void own.unsubscribe().catch(() => {});
    }
  }

  close(): void {
    this.closeStreamOnly();
    const own = this.standalone;
    this.standalone = undefined;
    if (own !== undefined) {
      if (own.unsubscribe !== undefined) {
        void own.unsubscribe().catch(() => {});
      }
      void own.connection
        .call(
          {
            destination: PORTAL_BUS,
            path: own.handle,
            interface: SESSION_INTERFACE,
            member: "Close",
          },
          { timeoutMs: this.callTimeoutMs },
        )
        .catch(() => {});
    }
  }

  private closeStreamOnly(): void {
    const s = this.stream;
    this.stream = undefined;
    this.activeSessionHandle = undefined;
    this.activeNodeId = undefined;
    try {
      s?.close();
    } catch {
      // Ignore double-close.
    }
  }

  private async openPipeWireRemote(
    connection: DBusConnection,
    sessionHandle: string,
  ): Promise<number> {
    const reply = await connection.call(
      {
        destination: PORTAL_BUS,
        path: PORTAL_PATH,
        interface: SCREEN_CAST_INTERFACE,
        member: "OpenPipeWireRemote",
        signature: "oa{sv}",
        body: [sessionHandle, new Map()],
      },
      { timeoutMs: this.callTimeoutMs },
    );
    const fdIdx = reply.body[0];
    if (
      reply.signature !== "h" ||
      typeof fdIdx !== "number" ||
      reply.fds === undefined ||
      reply.fds[fdIdx] === undefined
    ) {
      if (reply.fds !== undefined) {
        for (const fd of reply.fds) safeCloseFd(fd);
      }
      throw new GuiBackendError(
        "no_backend",
        "OpenPipeWireRemote returned no PipeWire file descriptor",
      );
    }
    const chosen = reply.fds[fdIdx] as number;
    for (let i = 0; i < reply.fds.length; i += 1) {
      if (i !== fdIdx) {
        const extra = reply.fds[i];
        if (extra !== undefined) safeCloseFd(extra);
      }
    }
    return chosen;
  }

  private async ensureStandaloneSession(
    connection: DBusConnection,
  ): Promise<StandaloneSession> {
    if (this.standalone !== undefined) return this.standalone;

    const created = await this.portalRequest(
      connection,
      "CreateSession",
      (token) => ({
        signature: "a{sv}",
        body: [
          new Map<DBusValue, DBusValue>([
            ["handle_token", new Variant("s", token)],
            ["session_handle_token", new Variant("s", token)],
          ]),
        ],
      }),
      this.callTimeoutMs,
    );
    const handle = stringResult(created.results, "session_handle");
    if (handle === undefined) {
      throw new GuiBackendError(
        "no_backend",
        "ScreenCast.CreateSession returned no session_handle",
      );
    }

    try {
      const restoreToken = await this.readRestoreToken();
      await this.portalRequest(
        connection,
        "SelectSources",
        (token) => ({
          signature: "oa{sv}",
          body: [
            handle,
            new Map<DBusValue, DBusValue>([
              ["handle_token", new Variant("s", token)],
              ["types", new Variant("u", 1)], // MONITOR
              ["cursor_mode", new Variant("u", 2)], // Embedded cursor
              ["persist_mode", new Variant("u", 2)], // Persist until revoked
              ...(restoreToken !== undefined
                ? ([["restore_token", new Variant("s", restoreToken)]] as const)
                : []),
            ]),
          ],
        }),
        this.callTimeoutMs,
      );

      const started = await this.portalRequest(
        connection,
        "Start",
        (token) => ({
          signature: "osa{sv}",
          body: [
            handle,
            "",
            new Map<DBusValue, DBusValue>([
              ["handle_token", new Variant("s", token)],
            ]),
          ],
        }),
        this.startTimeoutMs,
      );
      const streams = parseStreamNodeIds(started.results);
      const first = streams[0];
      if (first === undefined) {
        throw new GuiBackendError(
          "no_backend",
          "ScreenCast.Start returned no PipeWire streams",
        );
      }
      const rotated = stringResult(started.results, "restore_token");
      if (rotated !== undefined) {
        await this.saveRestoreToken(rotated);
      }

      const session: StandaloneSession = {
        connection,
        handle,
        nodeId: first.nodeId,
      };
      try {
        session.unsubscribe = await connection.onSignal(
          {
            sender: PORTAL_BUS,
            path: handle,
            interface: SESSION_INTERFACE,
            member: "Closed",
          },
          () => {
            if (this.standalone === session) {
              this.onSessionClosed();
              this.override?.onPortalSessionClosed();
            }
          },
        );
      } catch {
        // Still usable without signal listener.
      }
      this.standalone = session;
      return session;
    } catch (error) {
      void connection
        .call(
          {
            destination: PORTAL_BUS,
            path: handle,
            interface: SESSION_INTERFACE,
            member: "Close",
          },
          { timeoutMs: this.callTimeoutMs },
        )
        .catch(() => {});
      throw error;
    }
  }

  private async portalRequest(
    connection: DBusConnection,
    member: string,
    build: (token: string) => { signature: string; body: DBusValue[] },
    timeoutMs: number,
  ): Promise<{ response: number; results: Map<DBusValue, DBusValue> }> {
    const token = this.randomToken();
    const path = portalRequestPath(connection.uniqueName, token);
    let resolveAnswer:
      | ((ans: {
          response: number;
          results: Map<DBusValue, DBusValue>;
        }) => void)
      | undefined;
    const answered = new Promise<{
      response: number;
      results: Map<DBusValue, DBusValue>;
    }>((resolve) => {
      resolveAnswer = resolve;
    });
    const unsubscribe = await connection.onSignal(
      {
        sender: PORTAL_BUS,
        path,
        interface: REQUEST_INTERFACE,
        member: "Response",
      },
      (msg) => {
        const resp = msg.body[0];
        const res = msg.body[1];
        if (typeof resp !== "number" || !(res instanceof Map)) return;
        resolveAnswer?.({ response: resp, results: res });
        resolveAnswer = undefined;
      },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const built = build(token);
      await connection.call(
        {
          destination: PORTAL_BUS,
          path: PORTAL_PATH,
          interface: SCREEN_CAST_INTERFACE,
          member,
          signature: built.signature,
          body: built.body,
        },
        { timeoutMs },
      );
      const result = await Promise.race([
        answered,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new GuiBackendError(
                  "no_consent",
                  "ScreenCast portal request timed out",
                ),
              ),
            timeoutMs,
          );
        }),
      ]);
      if (result.response === 1) {
        throw new GuiBackendError("no_consent", "ScreenCast consent declined");
      }
      if (result.response !== 0) {
        throw new GuiBackendError(
          "no_backend",
          `ScreenCast.${member} failed (${result.response})`,
        );
      }
      return result;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      await unsubscribe().catch(() => {});
    }
  }

  private tokenPath(): string {
    return join(this.stateDir, "screencast-token");
  }

  private async readRestoreToken(): Promise<string | undefined> {
    try {
      const bytes = await this.readFileImpl(this.tokenPath());
      const value = new TextDecoder().decode(bytes).trim();
      return RESTORE_TOKEN_RE.test(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  private async saveRestoreToken(token: string): Promise<void> {
    if (!RESTORE_TOKEN_RE.test(token)) return;
    try {
      const target = this.tokenPath();
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
      await this.writeFileImpl(
        tmp,
        new TextEncoder().encode(`${token}\n`),
        0o600,
      );
      await this.renameImpl(tmp, target);
    } catch {
      // Restore token persistence is best-effort.
    }
  }
}
