/**
 * Native Wayland screencopy capture (`ext-image-copy-capture-v1` primary,
 * `wlr-screencopy-unstable-v1` fallback) over the compositor UNIX socket.
 *
 * 100% MIT-compatible, zero external CLIs (`grim` etc.), pure TypeScript wire framing
 * reusing `wayland-input.ts`'s `SCM_RIGHTS` transport + lazy Linux `libc.so.6`
 * `memfd_create`/`ftruncate`/`mmap`/`munmap` for zero-copy shared memory pools.
 *
 * Every socket and SHM operation is injectable via `WaylandCaptureOptions` so unit tests
 * run deterministically against an in-memory fake compositor.
 */
import { GuiBackendError } from "./helper-backend.ts";
import {
  createLibcWaylandTransport,
  decodeWaylandMessages,
  encodeWaylandMessage,
  type RawWaylandMessage,
  type WaylandTransport,
  type WaylandTransportFactory,
  waylandSocketPath,
} from "./wayland-input.ts";

// ── Wayland protocol object IDs & opcodes ─────────────────────────────────────

const WL_DISPLAY_ID = 1;
const WL_DISPLAY_SYNC = 0;
const WL_DISPLAY_GET_REGISTRY = 1;
const WL_DISPLAY_EVENT_ERROR = 0;
const WL_DISPLAY_EVENT_DELETE_ID = 1;

const WL_REGISTRY_BIND = 0;
const WL_REGISTRY_EVENT_GLOBAL = 0;
const WL_CALLBACK_EVENT_DONE = 0;

const WL_SHM_INTERFACE = "wl_shm";
const WL_SHM_CREATE_POOL = 0;

const WL_SHM_POOL_CREATE_BUFFER = 0;
const WL_SHM_POOL_DESTROY = 1;
const WL_BUFFER_DESTROY = 0;

const WL_OUTPUT_INTERFACE = "wl_output";
const WL_OUTPUT_EVENT_GEOMETRY = 0;
const WL_OUTPUT_EVENT_MODE = 1;
const WL_OUTPUT_EVENT_DONE = 2;
const WL_OUTPUT_EVENT_SCALE = 3;
const WL_OUTPUT_EVENT_NAME = 4;

// ext-image-capture-source-v1 + ext-image-copy-capture-v1 (Wayland staging)
const EXT_OUTPUT_SOURCE_MGR = "ext_output_image_capture_source_manager_v1";
const EXT_OUTPUT_SOURCE_CREATE = 0;
const EXT_SOURCE_DESTROY = 0;

const EXT_COPY_CAPTURE_MGR = "ext_image_copy_capture_manager_v1";
const EXT_COPY_CREATE_SESSION = 0;

const EXT_SESSION_CREATE_FRAME = 0;
const EXT_SESSION_DESTROY = 1;
const EXT_SESSION_EVENT_BUFFER_SIZE = 0;
const EXT_SESSION_EVENT_SHM_FORMAT = 1;
const EXT_SESSION_EVENT_DONE = 4;
const EXT_SESSION_EVENT_STOPPED = 5;

const EXT_FRAME_DESTROY = 0;
const EXT_FRAME_ATTACH_BUFFER = 1;
const EXT_FRAME_DAMAGE_BUFFER = 2;
const EXT_FRAME_CAPTURE = 3;
const EXT_FRAME_EVENT_TRANSFORM = 0;
const EXT_FRAME_EVENT_READY = 3;
const EXT_FRAME_EVENT_FAILED = 4;

// wlr-screencopy-unstable-v1 (v1..v3)
const WLR_SCREENCOPY_MGR = "zwlr_screencopy_manager_v1";
const WLR_SCREENCOPY_CAPTURE_OUTPUT = 0;
const WLR_FRAME_COPY = 0;
const WLR_FRAME_DESTROY = 1;
const WLR_FRAME_EVENT_BUFFER = 0;
const WLR_FRAME_EVENT_FLAGS = 1;
const WLR_FRAME_EVENT_READY = 2;
const WLR_FRAME_EVENT_FAILED = 3;
const WLR_FRAME_EVENT_BUFFER_DONE = 6;
const WLR_FLAG_Y_INVERT = 1;

// wl_shm pixel formats (little-endian memory order, MIT Wayland protocol spec)
export const WL_SHM_FORMAT_ARGB8888 = 0;
export const WL_SHM_FORMAT_XRGB8888 = 1;
export const WL_SHM_FORMAT_XBGR8888 = 0x34324258;
export const WL_SHM_FORMAT_ABGR8888 = 0x34324241;
export const WL_SHM_FORMAT_RGBX8888 = 0x34325852;
export const WL_SHM_FORMAT_RGBA8888 = 0x34324152;
export const WL_SHM_FORMAT_BGRX8888 = 0x34325842;
export const WL_SHM_FORMAT_BGRA8888 = 0x34324142;

const SUPPORTED_SHM_FORMATS = new Set<number>([
  WL_SHM_FORMAT_XRGB8888,
  WL_SHM_FORMAT_ARGB8888,
  WL_SHM_FORMAT_XBGR8888,
  WL_SHM_FORMAT_ABGR8888,
  WL_SHM_FORMAT_RGBX8888,
  WL_SHM_FORMAT_RGBA8888,
  WL_SHM_FORMAT_BGRX8888,
  WL_SHM_FORMAT_BGRA8888,
]);

const PREFERRED_SHM_FORMATS = [
  WL_SHM_FORMAT_XRGB8888,
  WL_SHM_FORMAT_ARGB8888,
  WL_SHM_FORMAT_XBGR8888,
  WL_SHM_FORMAT_ABGR8888,
  WL_SHM_FORMAT_BGRX8888,
  WL_SHM_FORMAT_BGRA8888,
  WL_SHM_FORMAT_RGBX8888,
  WL_SHM_FORMAT_RGBA8888,
];

const MAX_RECV_BYTES = 2 * 1024 * 1024;
const MAX_FRAME_PIXELS = 8192 * 8192;
const DEFAULT_CAPTURE_TIMEOUT_MS = 5_000;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

// ── Shared memory allocator (lazy Linux libc memfd_create + mmap) ─────────────

export interface WaylandShmBuffer {
  readonly fd: number;
  readonly size: number;
  /** Returns a byte view over the mapped shared-memory region. */
  readBytes(): Uint8Array;
  /** Unmaps memory and closes `fd`. Idempotent. */
  close(): void;
}

export type WaylandShmAllocator = (size: number) => WaylandShmBuffer;

interface LibcShmSymbols {
  memfd_create(name: Uint8Array, flags: number): number;
  ftruncate(fd: number, length: bigint): number;
  mmap(
    addr: number,
    length: bigint,
    prot: number,
    flags: number,
    fd: number,
    offset: bigint,
  ): number | bigint;
  munmap(addr: number | bigint, length: bigint): number;
  close(fd: number): number;
}

interface LoadedLibcShm {
  readonly symbols: LibcShmSymbols;
  readonly toArrayBuffer: typeof import("bun:ffi").toArrayBuffer;
}

const MFD_CLOEXEC = 0x0001;
const PROT_READ = 1;
const PROT_WRITE = 2;
const MAP_SHARED = 1;

let cachedLibcShm: LoadedLibcShm | null | undefined;

function loadLibcShm(): LoadedLibcShm | null {
  if (cachedLibcShm !== undefined) return cachedLibcShm;
  cachedLibcShm = null;
  if (
    process.platform !== "linux" ||
    (process.arch !== "x64" && process.arch !== "arm64")
  ) {
    return cachedLibcShm;
  }
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    for (const lib of ["libc.so.6", "libc.so"]) {
      try {
        const { symbols } = ffi.dlopen(lib, {
          memfd_create: { args: ["ptr", "u32"], returns: "i32" },
          ftruncate: { args: ["i32", "i64"], returns: "i32" },
          mmap: {
            args: ["u64", "u64", "i32", "i32", "i32", "i64"],
            returns: "ptr",
          },
          munmap: { args: ["ptr", "u64"], returns: "i32" },
          close: { args: ["i32"], returns: "i32" },
        });
        cachedLibcShm = {
          symbols: symbols as unknown as LibcShmSymbols,
          toArrayBuffer: ffi.toArrayBuffer,
        };
        break;
      } catch {
        // Try next libc name.
      }
    }
  } catch {
    cachedLibcShm = null;
  }
  return cachedLibcShm;
}

/** Allocates an anonymous CLOEXEC `memfd` mapped with `PROT_READ | PROT_WRITE`. */
export function createLibcShmBuffer(size: number): WaylandShmBuffer {
  const libc = loadLibcShm();
  if (libc === null) {
    throw new GuiBackendError(
      "no_backend",
      "Wayland screencopy SHM requires 64-bit Linux libc",
    );
  }
  if (!Number.isInteger(size) || size <= 0 || size > MAX_FRAME_PIXELS * 4) {
    throw new GuiBackendError("unsupported", "invalid Wayland SHM buffer size");
  }
  const name = encoder.encode("bokybot-wl-shm\0");
  const fd = libc.symbols.memfd_create(name, MFD_CLOEXEC);
  void name.byteLength;
  if (fd < 0) {
    throw new GuiBackendError("no_backend", "memfd_create failed");
  }
  if (libc.symbols.ftruncate(fd, BigInt(size)) !== 0) {
    libc.symbols.close(fd);
    throw new GuiBackendError("no_backend", "ftruncate failed on memfd");
  }
  const mapped = libc.symbols.mmap(
    0,
    BigInt(size),
    PROT_READ | PROT_WRITE,
    MAP_SHARED,
    fd,
    0n,
  );
  const mappedBig = BigInt(mapped);
  if (
    mappedBig === 0n ||
    mappedBig === -1n ||
    mappedBig === 0xffffffffffffffffn
  ) {
    libc.symbols.close(fd);
    throw new GuiBackendError("no_backend", "mmap failed on memfd");
  }
  let closed = false;
  const view = new Uint8Array(
    libc.toArrayBuffer(mapped as unknown as import("bun:ffi").Pointer, 0, size),
  );
  return {
    fd,
    size,
    readBytes() {
      if (closed) {
        throw new GuiBackendError("no_backend", "SHM buffer is closed");
      }
      return view;
    },
    close() {
      if (closed) return;
      try {
        view.fill(0);
      } catch {
        // Ignore if already unmapped.
      }
      closed = true;
      libc.symbols.munmap(mapped, BigInt(size));
      libc.symbols.close(fd);
    },
  };
}

// ── Pixel format & transform normalization ────────────────────────────────────

export interface NormalizedRgbaFrame {
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/**
 * Converts a raw `wl_shm` pixel buffer into tightly packed upright RGBA bytes,
 * honoring `Y_INVERT` (OpenGL bottom-up scanlines) and `wl_output.transform` (0..7).
 */
export function normalizeShmPixelsToRgba(
  src: Uint8Array,
  width: number,
  height: number,
  stride: number,
  format: number,
  options: { readonly yInvert?: boolean; readonly transform?: number } = {},
): NormalizedRgbaFrame {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width * height > MAX_FRAME_PIXELS ||
    stride < width * 4 ||
    src.byteLength < stride * (height - 1) + width * 4
  ) {
    throw new GuiBackendError("unsupported", "invalid Wayland frame geometry");
  }
  if (!SUPPORTED_SHM_FORMATS.has(format)) {
    throw new GuiBackendError(
      "unsupported",
      `unsupported wl_shm format 0x${format.toString(16)}`,
    );
  }

  const yInvert = options.yInvert === true;
  const transform = (options.transform ?? 0) & 7;
  const swapDims =
    transform === 1 || transform === 3 || transform === 5 || transform === 7;
  const dstW = swapDims ? height : width;
  const dstH = swapDims ? width : height;
  const out = new Uint8Array(dstW * dstH * 4);

  for (let sy = 0; sy < height; sy += 1) {
    const srcRow = (yInvert ? height - 1 - sy : sy) * stride;
    for (let sx = 0; sx < width; sx += 1) {
      const s = srcRow + sx * 4;
      const b0 = src[s] as number;
      const b1 = src[s + 1] as number;
      const b2 = src[s + 2] as number;
      const b3 = src[s + 3] as number;

      let r: number;
      let g: number;
      let b: number;
      let a: number;
      switch (format) {
        case WL_SHM_FORMAT_XRGB8888:
          b = b0;
          g = b1;
          r = b2;
          a = 255;
          break;
        case WL_SHM_FORMAT_ARGB8888:
          b = b0;
          g = b1;
          r = b2;
          a = b3;
          break;
        case WL_SHM_FORMAT_XBGR8888:
          r = b0;
          g = b1;
          b = b2;
          a = 255;
          break;
        case WL_SHM_FORMAT_ABGR8888:
          r = b0;
          g = b1;
          b = b2;
          a = b3;
          break;
        case WL_SHM_FORMAT_RGBX8888:
          b = b1;
          g = b2;
          r = b3;
          a = 255;
          break;
        case WL_SHM_FORMAT_RGBA8888:
          a = b0;
          b = b1;
          g = b2;
          r = b3;
          break;
        case WL_SHM_FORMAT_BGRX8888:
          r = b1;
          g = b2;
          b = b3;
          a = 255;
          break;
        case WL_SHM_FORMAT_BGRA8888:
          a = b0;
          r = b1;
          g = b2;
          b = b3;
          break;
        default:
          r = b2;
          g = b1;
          b = b0;
          a = 255;
          break;
      }

      // Map buffer coordinates (sx, sy) to upright display coordinates (dx, dy)
      // according to wl_output.transform (inverse of compositor buffer transform).
      let dx: number;
      let dy: number;
      switch (transform) {
        case 0: // NORMAL
          dx = sx;
          dy = sy;
          break;
        case 1: // 90 CCW buffer -> rotate 90 CW to upright
          dx = height - 1 - sy;
          dy = sx;
          break;
        case 2: // 180
          dx = width - 1 - sx;
          dy = height - 1 - sy;
          break;
        case 3: // 270 CCW buffer -> rotate 90 CCW to upright
          dx = sy;
          dy = width - 1 - sx;
          break;
        case 4: // FLIPPED (horizontal flip)
          dx = width - 1 - sx;
          dy = sy;
          break;
        case 5: // FLIPPED_90
          dx = height - 1 - sy;
          dy = width - 1 - sx;
          break;
        case 6: // FLIPPED_180
          dx = sx;
          dy = height - 1 - sy;
          break;
        case 7: // FLIPPED_270
          dx = sy;
          dy = sx;
          break;
        default:
          dx = sx;
          dy = sy;
          break;
      }

      const d = (dy * dstW + dx) * 4;
      out[d] = r;
      out[d + 1] = g;
      out[d + 2] = b;
      out[d + 3] = a;
    }
  }
  return { rgba: out, width: dstW, height: dstH };
}

// ── Wire helpers ──────────────────────────────────────────────────────────────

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

function u32At(payload: Uint8Array, offset: number): number {
  return new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  ).getUint32(offset, true);
}

function i32At(payload: Uint8Array, offset: number): number {
  return new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  ).getInt32(offset, true);
}

// ── Client implementation ─────────────────────────────────────────────────────

export interface RawRgbaCapture {
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly display?: string;
}

export interface WaylandCaptureClient {
  readonly hasNativeScreencopy?: boolean;
  capture(display?: string): Promise<RawRgbaCapture>;
  close(): void;
}

export interface WaylandCaptureOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly connect?: WaylandTransportFactory;
  readonly allocateShm?: WaylandShmAllocator;
  readonly timeoutMs?: number;
}

interface DiscoveredGlobal {
  readonly name: number;
  readonly interfaceName: string;
  readonly version: number;
}

interface BoundOutput {
  readonly id: number;
  readonly globalName: number;
  name?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  transform: number;
  done: boolean;
}

interface CachedShmPool {
  readonly shm: WaylandShmBuffer;
  readonly poolId: number;
  readonly bufferId: number;
  readonly width: number;
  readonly height: number;
  readonly stride: number;
  readonly format: number;
}

/**
 * Native Wayland screencopy client supporting both `ext-image-copy-capture-v1`
 * (preferred) and `wlr-screencopy-unstable-v1` (fallback) over one persistent socket
 * with a reusable `wl_shm_pool` + `wl_buffer` cache.
 */
export class WaylandScreencopyCapture implements WaylandCaptureClient {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly connectImpl: WaylandTransportFactory;
  private readonly allocateShmImpl: WaylandShmAllocator;
  private readonly timeoutMs: number;

  private transport: WaylandTransport | undefined;
  private rxTail: Uint8Array = new Uint8Array(0);
  private nextId = 2;
  private freeIds: number[] = [];
  private registryId = 0;
  private shmId = 0;
  private extSourceMgrId = 0;
  private extCopyMgrId = 0;
  private wlrCopyMgrId = 0;
  private wlrCopyMgrVersion = 0;
  private extDisabled = false;
  private _hasNativeScreencopy = false;
  private hadSuccessfulCapture = false;
  private globals: DiscoveredGlobal[] = [];
  private outputs: BoundOutput[] = [];
  private cachedPool: CachedShmPool | undefined;

  constructor(options: WaylandCaptureOptions = {}) {
    this.env = options.env ?? process.env;
    this.connectImpl =
      options.connect ??
      ((socketPath) =>
        createLibcWaylandTransport(socketPath, this.env.XDG_RUNTIME_DIR));
    this.allocateShmImpl = options.allocateShm ?? createLibcShmBuffer;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  }

  get hasNativeScreencopy(): boolean {
    return this._hasNativeScreencopy;
  }

  async capture(display?: string): Promise<RawRgbaCapture> {
    return await this.captureAttempt(display, true);
  }

  private async captureAttempt(
    display: string | undefined,
    allowReconnect: boolean,
  ): Promise<RawRgbaCapture> {
    const wasConnected = this.transport !== undefined;
    try {
      await this.ensureConnected();
      const output = this.selectOutput(display);
      if (
        !this.extDisabled &&
        this.extSourceMgrId !== 0 &&
        this.extCopyMgrId !== 0
      ) {
        const hasWlr = this.wlrCopyMgrId !== 0;
        try {
          const shot = await this.captureExtImageCopy(output);
          this.hadSuccessfulCapture = true;
          return shot;
        } catch (extErr) {
          if (
            extErr instanceof GuiBackendError &&
            (extErr.code === "display_not_found" ||
              extErr.code === "no_consent")
          ) {
            throw extErr;
          }
          if (hasWlr) {
            this.extDisabled = true;
            this.disconnect();
            await this.ensureConnected();
            const freshOutput = this.selectOutput(display);
            const shot = await this.captureWlrScreencopy(freshOutput);
            this.hadSuccessfulCapture = true;
            return shot;
          }
          throw extErr;
        }
      }
      if (this.wlrCopyMgrId !== 0) {
        const shot = await this.captureWlrScreencopy(output);
        this.hadSuccessfulCapture = true;
        return shot;
      }
      throw new GuiBackendError(
        "no_backend",
        "compositor exposes neither ext-image-copy-capture-v1 nor wlr-screencopy",
      );
    } catch (error) {
      const isTransient =
        !(error instanceof GuiBackendError) || error.code === "no_backend";
      if (isTransient) {
        this.disconnect();
        if (allowReconnect && (wasConnected || this.hadSuccessfulCapture)) {
          return await this.captureAttempt(display, false);
        }
      }
      throw error;
    }
  }

  private disconnect(): void {
    this.destroyCachedPool(true);
    const transport = this.transport;
    this.transport = undefined;
    this.rxTail = new Uint8Array(0);
    this.nextId = 2;
    this.freeIds = [];
    this.registryId = 0;
    this.shmId = 0;
    this.extSourceMgrId = 0;
    this.extCopyMgrId = 0;
    this.wlrCopyMgrId = 0;
    this.wlrCopyMgrVersion = 0;
    this.globals = [];
    this.outputs = [];
    try {
      transport?.close();
    } catch {
      // Already closed.
    }
  }

  close(): void {
    this.disconnect();
    this.extDisabled = false;
    this.hadSuccessfulCapture = false;
  }

  // ── Connection & global discovery ───────────────────────────────────────────

  private allocId(): number {
    const recycled = this.freeIds.pop();
    if (recycled !== undefined) return recycled;
    const id = this.nextId;
    this.nextId += 1;
    return id;
  }

  private async ensureConnected(): Promise<void> {
    if (this.transport !== undefined) return;
    const path = waylandSocketPath(this.env);
    if (path === null) {
      throw new GuiBackendError("no_backend", "WAYLAND_DISPLAY is not set");
    }
    this.transport = this.connectImpl(path);
    this.rxTail = new Uint8Array(0);
    this.nextId = 2;
    this.freeIds = [];
    this.globals = [];
    this.outputs = [];

    this.registryId = this.allocId();
    this.sendRaw(
      encodeWaylandMessage(WL_DISPLAY_ID, WL_DISPLAY_GET_REGISTRY, [
        { kind: "u32", value: this.registryId },
      ]),
    );
    await this.roundtrip((msg) => this.handleRegistryMessage(msg));

    const shmGlobal = this.globals.find(
      (g) => g.interfaceName === WL_SHM_INTERFACE,
    );
    if (shmGlobal === undefined) {
      throw new GuiBackendError("no_backend", "compositor missing wl_shm");
    }
    this.shmId = this.bindGlobal(shmGlobal, 1);

    const extSrc = this.globals.find(
      (g) => g.interfaceName === EXT_OUTPUT_SOURCE_MGR,
    );
    const extCopy = this.globals.find(
      (g) => g.interfaceName === EXT_COPY_CAPTURE_MGR,
    );
    const wlrCopy = this.globals.find(
      (g) => g.interfaceName === WLR_SCREENCOPY_MGR,
    );

    if (extSrc !== undefined && extCopy !== undefined) {
      this.extSourceMgrId = this.bindGlobal(extSrc, 1);
      this.extCopyMgrId = this.bindGlobal(extCopy, 1);
    }
    if (wlrCopy !== undefined) {
      this.wlrCopyMgrVersion = Math.min(wlrCopy.version, 3);
      this.wlrCopyMgrId = this.bindGlobal(wlrCopy, this.wlrCopyMgrVersion);
    }
    if (
      (this.extSourceMgrId !== 0 && this.extCopyMgrId !== 0) ||
      this.wlrCopyMgrId !== 0
    ) {
      this._hasNativeScreencopy = true;
    } else {
      throw new GuiBackendError(
        "no_backend",
        "compositor has no supported screencopy protocol",
      );
    }

    const outputGlobals = this.globals.filter(
      (g) => g.interfaceName === WL_OUTPUT_INTERFACE,
    );
    if (outputGlobals.length === 0) {
      throw new GuiBackendError("no_backend", "compositor reported no outputs");
    }
    for (const outGlobal of outputGlobals) {
      const id = this.bindGlobal(outGlobal, Math.min(outGlobal.version, 4));
      this.outputs.push({
        id,
        globalName: outGlobal.name,
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        scale: 1,
        transform: 0,
        done: false,
      });
    }
    // Collect wl_output geometry/mode/name/done events.
    await this.roundtrip((msg) => this.handleOutputMessage(msg));
  }

  private bindGlobal(global: DiscoveredGlobal, version: number): number {
    const id = this.allocId();
    this.sendRaw(
      encodeWaylandMessage(this.registryId, WL_REGISTRY_BIND, [
        { kind: "u32", value: global.name },
        { kind: "string", value: global.interfaceName },
        { kind: "u32", value: version },
        { kind: "u32", value: id },
      ]),
    );
    return id;
  }

  private handleRegistryMessage(msg: RawWaylandMessage): void {
    if (
      msg.objectId !== this.registryId ||
      msg.opcode !== WL_REGISTRY_EVENT_GLOBAL
    ) {
      return;
    }
    if (msg.payload.byteLength < 12) return;
    const name = u32At(msg.payload, 0);
    const iface = readWaylandString(msg.payload, 4);
    if (iface === null || iface.nextOffset + 4 > msg.payload.byteLength) return;
    const version = u32At(msg.payload, iface.nextOffset);
    this.globals.push({ name, interfaceName: iface.value, version });
  }

  private handleOutputMessage(msg: RawWaylandMessage): void {
    const out = this.outputs.find((o) => o.id === msg.objectId);
    if (out === undefined) return;
    switch (msg.opcode) {
      case WL_OUTPUT_EVENT_GEOMETRY: {
        if (msg.payload.byteLength < 20) return;
        out.x = i32At(msg.payload, 0);
        out.y = i32At(msg.payload, 4);
        // skip physical_width(8), physical_height(12), subpixel(16)
        const make = readWaylandString(msg.payload, 20);
        if (make === null) return;
        const model = readWaylandString(msg.payload, make.nextOffset);
        if (model === null || model.nextOffset + 4 > msg.payload.byteLength) {
          return;
        }
        out.transform = i32At(msg.payload, model.nextOffset) & 7;
        return;
      }
      case WL_OUTPUT_EVENT_MODE: {
        if (msg.payload.byteLength < 16) return;
        const flags = u32At(msg.payload, 0);
        if ((flags & 1) !== 0 || (out.width === 0 && out.height === 0)) {
          out.width = i32At(msg.payload, 4);
          out.height = i32At(msg.payload, 8);
        }
        return;
      }
      case WL_OUTPUT_EVENT_SCALE: {
        if (msg.payload.byteLength < 4) return;
        out.scale = Math.max(1, i32At(msg.payload, 0));
        return;
      }
      case WL_OUTPUT_EVENT_NAME: {
        const name = readWaylandString(msg.payload, 0);
        if (name !== null && name.value !== "") out.name = name.value;
        return;
      }
      case WL_OUTPUT_EVENT_DONE:
        out.done = true;
        return;
    }
  }

  private selectOutput(display: string | undefined): BoundOutput {
    if (this.outputs.length === 0) {
      throw new GuiBackendError("no_backend", "no Wayland outputs available");
    }
    if (display !== undefined) {
      const exact =
        this.outputs.find(
          (o) =>
            o.name === display ||
            `wl-output-${o.globalName}` === display ||
            String(o.globalName) === display,
        ) ?? this.outputs.find((_o, idx) => String(idx) === display);
      if (exact === undefined) {
        throw new GuiBackendError("display_not_found", display);
      }
      return exact;
    }
    const primary =
      this.outputs.find((o) => o.x === 0 && o.y === 0) ?? this.outputs[0];
    if (primary === undefined) {
      throw new GuiBackendError("no_backend", "no Wayland outputs available");
    }
    return primary;
  }

  // ── SHM pool lifecycle (reused across frames, destroyed on resize/close) ───

  private ensureShmBuffer(
    width: number,
    height: number,
    stride: number,
    format: number,
  ): CachedShmPool {
    const existing = this.cachedPool;
    if (
      existing !== undefined &&
      existing.width === width &&
      existing.height === height &&
      existing.stride === stride &&
      existing.format === format
    ) {
      return existing;
    }
    this.destroyCachedPool(true);

    const size = stride * height;
    const shm = this.allocateShmImpl(size);
    let poolId = 0;
    let bufferId = 0;
    try {
      poolId = this.allocId();
      this.sendRaw(
        encodeWaylandMessage(this.shmId, WL_SHM_CREATE_POOL, [
          { kind: "u32", value: poolId },
          { kind: "i32", value: size },
        ]),
        shm.fd,
      );
      bufferId = this.allocId();
      this.sendRaw(
        encodeWaylandMessage(poolId, WL_SHM_POOL_CREATE_BUFFER, [
          { kind: "u32", value: bufferId },
          { kind: "i32", value: 0 },
          { kind: "i32", value: width },
          { kind: "i32", value: height },
          { kind: "i32", value: stride },
          { kind: "u32", value: format },
        ]),
      );
    } catch (error) {
      shm.close();
      throw error;
    }
    const pool: CachedShmPool = {
      shm,
      poolId,
      bufferId,
      width,
      height,
      stride,
      format,
    };
    this.cachedPool = pool;
    return pool;
  }

  private destroyCachedPool(sendDestroy: boolean): void {
    const pool = this.cachedPool;
    this.cachedPool = undefined;
    if (pool === undefined) return;
    if (sendDestroy && this.transport !== undefined) {
      try {
        this.sendRaw(
          encodeWaylandMessage(pool.bufferId, WL_BUFFER_DESTROY, []),
        );
        this.sendRaw(
          encodeWaylandMessage(pool.poolId, WL_SHM_POOL_DESTROY, []),
        );
      } catch {
        // Transport may already be closed.
      }
    }
    try {
      pool.shm.readBytes().fill(0);
    } catch {
      // Already closed.
    }
    pool.shm.close();
  }

  // ── Primary: ext-image-copy-capture-v1 ──────────────────────────────────────

  private async captureExtImageCopy(
    output: BoundOutput,
  ): Promise<RawRgbaCapture> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await this.captureExtImageCopyOnce(output);
      if (res.ok) return res.capture;
      if (attempt === 1) {
        throw new GuiBackendError(
          "unsupported",
          "ext-image-copy-capture frame failed (buffer_constraints)",
        );
      }
    }
    throw new GuiBackendError(
      "unsupported",
      "ext-image-copy-capture frame failed",
    );
  }

  private async captureExtImageCopyOnce(
    output: BoundOutput,
  ): Promise<{ ok: true; capture: RawRgbaCapture } | { ok: false }> {
    let sourceId = 0;
    let sessionId = 0;
    let frameId = 0;
    let sourceCreated = false;
    let sessionCreated = false;
    let frameCreated = false;

    try {
      sourceId = this.allocId();
      this.sendRaw(
        encodeWaylandMessage(this.extSourceMgrId, EXT_OUTPUT_SOURCE_CREATE, [
          { kind: "u32", value: sourceId },
          { kind: "u32", value: output.id },
        ]),
      );
      sourceCreated = true;

      // Create a fresh session per capture so the compositor never blocks waiting
      // for screen damage on subsequent static frames (per ext_image_copy_capture_v1 spec).
      sessionId = this.allocId();
      this.sendRaw(
        encodeWaylandMessage(this.extCopyMgrId, EXT_COPY_CREATE_SESSION, [
          { kind: "u32", value: sessionId },
          { kind: "u32", value: sourceId },
          { kind: "u32", value: 0 },
        ]),
      );
      sessionCreated = true;

      let width = 0;
      let height = 0;
      const formats: number[] = [];
      let constraintsDone = false;
      let stopped = false;

      await this.readUntil(
        () => constraintsDone || stopped,
        (msg) => {
          this.handleOutputMessage(msg);
          if (msg.objectId !== sessionId) return;
          if (msg.opcode === EXT_SESSION_EVENT_BUFFER_SIZE) {
            if (msg.payload.byteLength >= 8) {
              width = u32At(msg.payload, 0);
              height = u32At(msg.payload, 4);
            }
          } else if (msg.opcode === EXT_SESSION_EVENT_SHM_FORMAT) {
            if (msg.payload.byteLength >= 4) {
              formats.push(u32At(msg.payload, 0));
            }
          } else if (msg.opcode === EXT_SESSION_EVENT_DONE) {
            constraintsDone = true;
          } else if (msg.opcode === EXT_SESSION_EVENT_STOPPED) {
            stopped = true;
          }
        },
      );

      if (stopped) {
        throw new GuiBackendError(
          "no_consent",
          "ext-image-copy-capture session stopped",
        );
      }
      const format = PREFERRED_SHM_FORMATS.find((f) => formats.includes(f));
      if (format === undefined || width <= 0 || height <= 0) {
        throw new GuiBackendError(
          "unsupported",
          "ext-image-copy-capture offered no supported SHM format",
        );
      }
      const stride = width * 4;
      const pool = this.ensureShmBuffer(width, height, stride, format);

      // Allocate frameId ONLY immediately before EXT_SESSION_CREATE_FRAME so
      // libwayland-server sees strictly contiguous new_id allocation after SHM pool/buffer.
      frameId = this.allocId();
      this.sendRaw(
        encodeWaylandMessage(sessionId, EXT_SESSION_CREATE_FRAME, [
          { kind: "u32", value: frameId },
        ]),
      );
      frameCreated = true;
      this.sendRaw(
        encodeWaylandMessage(frameId, EXT_FRAME_ATTACH_BUFFER, [
          { kind: "u32", value: pool.bufferId },
        ]),
      );
      this.sendRaw(
        encodeWaylandMessage(frameId, EXT_FRAME_DAMAGE_BUFFER, [
          { kind: "i32", value: 0 },
          { kind: "i32", value: 0 },
          { kind: "i32", value: width },
          { kind: "i32", value: height },
        ]),
      );
      this.sendRaw(encodeWaylandMessage(frameId, EXT_FRAME_CAPTURE, []));

      let frameTransform = output.transform;
      let ready = false;
      let failedReason: number | undefined;

      await this.readUntil(
        () => ready || failedReason !== undefined || stopped,
        (msg) => {
          if (
            msg.objectId === sessionId &&
            msg.opcode === EXT_SESSION_EVENT_STOPPED
          ) {
            stopped = true;
            return;
          }
          if (msg.objectId !== frameId) return;
          if (msg.opcode === EXT_FRAME_EVENT_TRANSFORM) {
            if (msg.payload.byteLength >= 4) {
              frameTransform = u32At(msg.payload, 0) & 7;
            }
          } else if (msg.opcode === EXT_FRAME_EVENT_READY) {
            ready = true;
          } else if (msg.opcode === EXT_FRAME_EVENT_FAILED) {
            failedReason =
              msg.payload.byteLength >= 4 ? u32At(msg.payload, 0) : 0;
          }
        },
      );

      if (!ready) {
        if (!stopped && failedReason === 1) {
          return { ok: false };
        }
        throw new GuiBackendError(
          stopped || failedReason === 2 ? "no_consent" : "unsupported",
          `ext-image-copy-capture frame failed (${failedReason ?? "stopped"})`,
        );
      }

      const shmBytes = pool.shm.readBytes();
      const normalized = normalizeShmPixelsToRgba(
        shmBytes,
        width,
        height,
        stride,
        format,
        { transform: frameTransform },
      );
      shmBytes.fill(0);
      return {
        ok: true,
        capture: {
          rgba: normalized.rgba,
          width: normalized.width,
          height: normalized.height,
          ...(output.name !== undefined ? { display: output.name } : {}),
        },
      };
    } finally {
      try {
        if (frameCreated && frameId !== 0) {
          this.sendRaw(encodeWaylandMessage(frameId, EXT_FRAME_DESTROY, []));
        }
        if (sessionCreated && sessionId !== 0) {
          this.sendRaw(
            encodeWaylandMessage(sessionId, EXT_SESSION_DESTROY, []),
          );
        }
        if (sourceCreated && sourceId !== 0) {
          this.sendRaw(encodeWaylandMessage(sourceId, EXT_SOURCE_DESTROY, []));
        }
      } catch {
        // Ignore cleanup send failure if socket already disconnected.
      }
    }
  }

  // ── Fallback: wlr-screencopy-unstable-v1 ────────────────────────────────────

  private async captureWlrScreencopy(
    output: BoundOutput,
  ): Promise<RawRgbaCapture> {
    const frameId = this.allocId();
    this.sendRaw(
      encodeWaylandMessage(this.wlrCopyMgrId, WLR_SCREENCOPY_CAPTURE_OUTPUT, [
        { kind: "u32", value: frameId },
        { kind: "i32", value: 0 }, // overlay_cursor = 0
        { kind: "u32", value: output.id },
      ]),
    );

    let format: number | undefined;
    let width = 0;
    let height = 0;
    let stride = 0;
    let flags = 0;
    let bufferReady = false;
    let failed = false;

    try {
      await this.readUntil(
        () => bufferReady || failed,
        (msg) => {
          this.handleOutputMessage(msg);
          if (msg.objectId !== frameId) return;
          if (msg.opcode === WLR_FRAME_EVENT_BUFFER) {
            if (msg.payload.byteLength >= 16) {
              const candFmt = u32At(msg.payload, 0);
              const candW = u32At(msg.payload, 4);
              const candH = u32At(msg.payload, 8);
              const candStride = u32At(msg.payload, 12);
              if (
                SUPPORTED_SHM_FORMATS.has(candFmt) &&
                (format === undefined ||
                  PREFERRED_SHM_FORMATS.indexOf(candFmt) <
                    PREFERRED_SHM_FORMATS.indexOf(format))
              ) {
                format = candFmt;
                width = candW;
                height = candH;
                stride = candStride;
              }
              if (this.wlrCopyMgrVersion < 3 && format !== undefined) {
                bufferReady = true;
              }
            }
          } else if (msg.opcode === WLR_FRAME_EVENT_FLAGS) {
            if (msg.payload.byteLength >= 4) {
              flags = u32At(msg.payload, 0);
            }
          } else if (msg.opcode === WLR_FRAME_EVENT_BUFFER_DONE) {
            bufferReady = true;
          } else if (msg.opcode === WLR_FRAME_EVENT_FAILED) {
            failed = true;
          }
        },
      );

      if (failed || format === undefined || width <= 0 || height <= 0) {
        throw new GuiBackendError(
          "unsupported",
          "wlr-screencopy offered no supported SHM buffer",
        );
      }

      const pool = this.ensureShmBuffer(width, height, stride, format);
      this.sendRaw(
        encodeWaylandMessage(frameId, WLR_FRAME_COPY, [
          { kind: "u32", value: pool.bufferId },
        ]),
      );

      let ready = false;
      await this.readUntil(
        () => ready || failed,
        (msg) => {
          if (msg.objectId !== frameId) return;
          if (msg.opcode === WLR_FRAME_EVENT_FLAGS) {
            if (msg.payload.byteLength >= 4) {
              flags = u32At(msg.payload, 0);
            }
          } else if (msg.opcode === WLR_FRAME_EVENT_READY) {
            ready = true;
          } else if (msg.opcode === WLR_FRAME_EVENT_FAILED) {
            failed = true;
          }
        },
      );

      if (!ready) {
        throw new GuiBackendError("unsupported", "wlr-screencopy copy failed");
      }

      const shmBytes = pool.shm.readBytes();
      const normalized = normalizeShmPixelsToRgba(
        shmBytes,
        width,
        height,
        stride,
        format,
        {
          yInvert: (flags & WLR_FLAG_Y_INVERT) !== 0,
          transform: output.transform,
        },
      );
      shmBytes.fill(0);
      return {
        rgba: normalized.rgba,
        width: normalized.width,
        height: normalized.height,
        ...(output.name !== undefined ? { display: output.name } : {}),
      };
    } finally {
      try {
        this.sendRaw(encodeWaylandMessage(frameId, WLR_FRAME_DESTROY, []));
      } catch {
        // Ignore cleanup send failure.
      }
    }
  }

  // ── Low-level wire I/O ──────────────────────────────────────────────────────

  private sendRaw(bytes: Uint8Array, fdToSend?: number): void {
    if (this.transport === undefined) {
      throw new GuiBackendError("no_backend", "Wayland capture not connected");
    }
    this.transport.send(bytes, undefined, fdToSend);
  }

  private async roundtrip(
    onMessage: (msg: RawWaylandMessage) => void,
  ): Promise<void> {
    const callbackId = this.allocId();
    this.sendRaw(
      encodeWaylandMessage(WL_DISPLAY_ID, WL_DISPLAY_SYNC, [
        { kind: "u32", value: callbackId },
      ]),
    );
    let done = false;
    await this.readUntil(
      () => done,
      (msg) => {
        if (
          msg.objectId === callbackId &&
          msg.opcode === WL_CALLBACK_EVENT_DONE
        ) {
          done = true;
          return;
        }
        onMessage(msg);
      },
    );
  }

  private async readUntil(
    isDone: () => boolean,
    onMessage: (msg: RawWaylandMessage) => void,
  ): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    while (!isDone()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new GuiBackendError(
          "no_backend",
          "Wayland screencopy timed out waiting for compositor",
        );
      }
      if (this.transport === undefined) {
        throw new GuiBackendError("no_backend", "Wayland socket closed");
      }
      const chunk = await this.transport.recv(remaining);
      const merged = new Uint8Array(this.rxTail.byteLength + chunk.byteLength);
      merged.set(this.rxTail, 0);
      merged.set(chunk, this.rxTail.byteLength);
      if (merged.byteLength > MAX_RECV_BYTES) {
        throw new GuiBackendError(
          "no_backend",
          "Wayland receive buffer overflow",
        );
      }
      const decoded = decodeWaylandMessages(merged);
      this.rxTail = decoded.rest.slice();
      for (const msg of decoded.messages) {
        if (
          msg.objectId === WL_DISPLAY_ID &&
          msg.opcode === WL_DISPLAY_EVENT_ERROR
        ) {
          let detail = "Wayland protocol error";
          if (msg.payload.byteLength >= 12) {
            const errObjId = u32At(msg.payload, 0);
            const errCode = u32At(msg.payload, 4);
            const errMsg = readWaylandString(msg.payload, 8)?.value ?? "";
            detail = `Wayland protocol error (object=${errObjId}, code=${errCode}${errMsg ? `, message=${errMsg}` : ""})`;
          }
          throw new GuiBackendError("no_backend", detail);
        }
        if (
          msg.objectId === WL_DISPLAY_ID &&
          msg.opcode === WL_DISPLAY_EVENT_DELETE_ID
        ) {
          if (msg.payload.byteLength >= 4) {
            const deletedId = u32At(msg.payload, 0);
            if (deletedId >= 2 && !this.freeIds.includes(deletedId)) {
              this.freeIds.push(deletedId);
            }
          }
          continue;
        }
        onMessage(msg);
      }
    }
  }
}
