/**
 * Native X11 screen capture via pure TypeScript X11 v11.0 wire protocol over `AF_UNIX`,
 * with lazy `libc.so.6` SysV `MIT-SHM` acceleration (immediate `IPC_RMID` reclamation)
 * and automatic Core X11 `GetImage` fallback.
 *
 * 100% MIT-compatible, zero external libraries (`libX11` / `libXext` not needed) and zero
 * CLI shell-outs (`import` / `scrot` / `maim` eliminated). X11 errors (`reply[0] === 0`)
 * are handled safely as JS values instead of crashing the helper via Xlib's `exit(1)`.
 */
import { readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { GuiBackendError } from "./helper-backend.ts";

// ── X11 protocol constants (MIT X.Org specification) ──────────────────────────

const X11_OPCODE_GET_GEOMETRY = 14;
const X11_OPCODE_GET_INPUT_FOCUS = 43;
const X11_OPCODE_GET_IMAGE = 73;
const X11_OPCODE_QUERY_EXTENSION = 98;

const X_SHM_ATTACH = 1;
const X_SHM_DETACH = 2;
const X_SHM_GET_IMAGE = 4;

const X11_FORMAT_ZPIXMAP = 2;
const X11_ALL_PLANES = 0xffffffff;

const XAUTH_FAMILY_LOCAL = 256;
const XAUTH_FAMILY_WILD = 65535;
const XAUTH_MIT_MAGIC_COOKIE = "MIT-MAGIC-COOKIE-1";

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_FRAME_PIXELS = 8192 * 8192;
const GET_IMAGE_BAND_ROWS = 256;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ── DISPLAY & .Xauthority parsing ─────────────────────────────────────────────

export interface ParsedX11Display {
  readonly displayNum: string;
  readonly screenNum: number;
  readonly socketPath: string;
}

/**
 * Parses a local `$DISPLAY` string (e.g. `:0`, `:1.0`, `unix:0`).
 * Refuses remote TCP displays cleanly with `GuiBackendError("unsupported", ...)`.
 */
export function parseX11Display(display: string | undefined): ParsedX11Display {
  if (display === undefined || display.trim() === "") {
    throw new GuiBackendError("no_backend", "DISPLAY is not set");
  }
  const trimmed = display.trim();
  const match =
    /^(?:(?:localhost\/)?unix)?:([0-9]{1,5})(?:\.([0-9]{1,3}))?$/.exec(trimmed);
  if (match === null) {
    throw new GuiBackendError("unsupported", "remote X11 display");
  }
  const displayNum = match[1] as string;
  const screenNum = match[2] !== undefined ? Number(match[2]) : 0;
  return {
    displayNum,
    screenNum,
    socketPath: `/tmp/.X11-unix/X${displayNum}`,
  };
}

export interface XauthCredential {
  readonly name: string;
  readonly data: Uint8Array;
}

/**
 * Parses binary `.Xauthority` records and returns the matching `MIT-MAGIC-COOKIE-1`
 * entry for `displayNum` and `hostName`, if any.
 */
export function parseXauthority(
  bytes: Uint8Array,
  displayNum: string,
  hostName: string = hostname(),
): XauthCredential | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  let fallbackWild: XauthCredential | null = null;

  const readField = (): Uint8Array | null => {
    if (pos + 2 > bytes.byteLength) return null;
    const len = view.getUint16(pos, false);
    pos += 2;
    if (pos + len > bytes.byteLength) return null;
    const slice = bytes.subarray(pos, pos + len);
    pos += len;
    return slice;
  };

  while (pos + 2 <= bytes.byteLength) {
    const family = view.getUint16(pos, false);
    pos += 2;
    const addr = readField();
    const num = readField();
    const nameBytes = readField();
    const data = readField();
    if (addr === null || num === null || nameBytes === null || data === null) {
      break;
    }
    const name = decoder.decode(nameBytes);
    if (name !== XAUTH_MIT_MAGIC_COOKIE) continue;

    const numStr = decoder.decode(num);
    const numMatches = numStr === "" || numStr === displayNum;
    if (!numMatches) continue;

    if (family === XAUTH_FAMILY_LOCAL) {
      const addrStr = decoder.decode(addr);
      if (addrStr === hostName || addrStr === "localhost") {
        return { name, data: data.slice() };
      }
      if (fallbackWild === null) {
        fallbackWild = { name, data: data.slice() };
      }
    } else if (family === XAUTH_FAMILY_WILD) {
      if (fallbackWild === null) {
        fallbackWild = { name, data: data.slice() };
      }
    }
  }
  return fallbackWild;
}

function loadDefaultXauthority(
  env: Readonly<Record<string, string | undefined>>,
  displayNum: string,
): XauthCredential | null {
  const xauthPath =
    env.XAUTHORITY !== undefined && env.XAUTHORITY !== ""
      ? env.XAUTHORITY
      : join(env.HOME ?? homedir(), ".Xauthority");
  try {
    const raw = readFileSync(xauthPath);
    return parseXauthority(new Uint8Array(raw), displayNum);
  } catch {
    return null;
  }
}

// ── Visual-mask pixel decoding ────────────────────────────────────────────────

export interface X11VisualMasks {
  readonly redMask: number;
  readonly greenMask: number;
  readonly blueMask: number;
  readonly bitsPerPixel: number;
}

function maskShiftAndMax(mask: number): { shift: number; max: number } {
  const m = mask >>> 0;
  if (m === 0) return { shift: 0, max: 1 };
  let shift = 0;
  let v = m;
  while ((v & 1) === 0 && shift < 32) {
    v >>>= 1;
    shift += 1;
  }
  return { shift, max: v || 1 };
}

/**
 * Decodes X11 ZPixmap pixel bytes (`16`, `24`, or `32` bpp) into tightly packed RGBA
 * using exact root `VisualType` channel masks (handles `BGRX`, `RGBX`, 10-bit `0x3ff00000`,
 * and 16-bit `RGB565`).
 */
export function decodeX11PixelsToRgba(
  src: Uint8Array,
  width: number,
  height: number,
  visual: X11VisualMasks,
  dstRgba?: Uint8Array,
  dstRowOffset = 0,
): Uint8Array {
  const bytesPerPixel = visual.bitsPerPixel / 8;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    (bytesPerPixel !== 2 && bytesPerPixel !== 3 && bytesPerPixel !== 4)
  ) {
    throw new GuiBackendError("unsupported", "unsupported X11 pixel format");
  }
  // X11 ZPixmap scanlines are padded to 32-bit boundaries (4 bytes).
  const rawStride = width * bytesPerPixel;
  const stride = (rawStride + 3) & ~3;
  if (src.byteLength < stride * height) {
    throw new GuiBackendError("unsupported", "truncated X11 image data");
  }

  const out = dstRgba ?? new Uint8Array(width * height * 4);
  const rInfo = maskShiftAndMax(visual.redMask);
  const gInfo = maskShiftAndMax(visual.greenMask);
  const bInfo = maskShiftAndMax(visual.blueMask);

  // Fast path: standard 32-bit BGRX (red=0xff0000, green=0xff00, blue=0xff)
  if (
    bytesPerPixel === 4 &&
    visual.redMask === 0x00ff0000 &&
    visual.greenMask === 0x0000ff00 &&
    visual.blueMask === 0x000000ff
  ) {
    for (let y = 0; y < height; y += 1) {
      const sRow = y * stride;
      const dRow = (dstRowOffset + y) * width * 4;
      for (let x = 0; x < width; x += 1) {
        const s = sRow + x * 4;
        const d = dRow + x * 4;
        out[d] = src[s + 2] as number;
        out[d + 1] = src[s + 1] as number;
        out[d + 2] = src[s] as number;
        out[d + 3] = 255;
      }
    }
    return out;
  }

  // Fast path: standard 32-bit RGBX (red=0xff, green=0xff00, blue=0xff0000)
  if (
    bytesPerPixel === 4 &&
    visual.redMask === 0x000000ff &&
    visual.greenMask === 0x0000ff00 &&
    visual.blueMask === 0x00ff0000
  ) {
    for (let y = 0; y < height; y += 1) {
      const sRow = y * stride;
      const dRow = (dstRowOffset + y) * width * 4;
      for (let x = 0; x < width; x += 1) {
        const s = sRow + x * 4;
        const d = dRow + x * 4;
        out[d] = src[s] as number;
        out[d + 1] = src[s + 1] as number;
        out[d + 2] = src[s + 2] as number;
        out[d + 3] = 255;
      }
    }
    return out;
  }

  const rScale = 255 / rInfo.max;
  const gScale = 255 / gInfo.max;
  const bScale = 255 / bInfo.max;

  for (let y = 0; y < height; y += 1) {
    const sRow = y * stride;
    const dRow = (dstRowOffset + y) * width * 4;
    for (let x = 0; x < width; x += 1) {
      const s = sRow + x * bytesPerPixel;
      let pixel = 0;
      if (bytesPerPixel === 4) {
        pixel =
          ((src[s] as number) |
            ((src[s + 1] as number) << 8) |
            ((src[s + 2] as number) << 16) |
            ((src[s + 3] as number) << 24)) >>>
          0;
      } else if (bytesPerPixel === 3) {
        pixel =
          ((src[s] as number) |
            ((src[s + 1] as number) << 8) |
            ((src[s + 2] as number) << 16)) >>>
          0;
      } else {
        pixel = ((src[s] as number) | ((src[s + 1] as number) << 8)) >>> 0;
      }
      const d = dRow + x * 4;
      out[d] = Math.round(((pixel & visual.redMask) >>> rInfo.shift) * rScale);
      out[d + 1] = Math.round(
        ((pixel & visual.greenMask) >>> gInfo.shift) * gScale,
      );
      out[d + 2] = Math.round(
        ((pixel & visual.blueMask) >>> bInfo.shift) * bScale,
      );
      out[d + 3] = 255;
    }
  }
  return out;
}

// ── Injectable X11 socket & SysV SHM abstractions ─────────────────────────────

export interface X11SocketTransport {
  write(bytes: Uint8Array): void;
  readExact(length: number, timeoutMs: number): Promise<Uint8Array>;
  close(): void;
}

export type X11SocketFactory = (
  socketPath: string,
  timeoutMs: number,
) => Promise<X11SocketTransport>;

export interface SysvShmSegment {
  readonly shmid: number;
  readonly size: number;
  /** Returns mapped pixel view. */
  bytes(): Uint8Array;
  /** Marks segment `IPC_RMID` so Linux reclaims it immediately when detached/killed. Idempotent. */
  markRemoved(): void;
  /** Calls `shmdt` (and `IPC_RMID` if not already marked). Idempotent. */
  detach(): void;
}

export interface SysvShmProvider {
  isAvailable(): boolean;
  allocate(size: number): SysvShmSegment;
}

// ── Default node:net UNIX socket transport ────────────────────────────────────

function createNetX11Transport(
  socketPath: string,
  timeoutMs: number,
): Promise<X11SocketTransport> {
  return new Promise((resolve, reject) => {
    const socket: Socket = createConnection({ path: socketPath });
    let closed = false;
    let connectSettled = false;
    let buf: Uint8Array = new Uint8Array(0);
    let waiter:
      | {
          need: number;
          resolve: (bytes: Uint8Array) => void;
          reject: (err: Error) => void;
          timer: ReturnType<typeof setTimeout>;
        }
      | undefined;

    const failWaiter = (err: Error): void => {
      const w = waiter;
      waiter = undefined;
      if (w !== undefined) {
        clearTimeout(w.timer);
        w.reject(err);
      }
    };

    const tryFulfill = (): void => {
      if (waiter !== undefined && buf.byteLength >= waiter.need) {
        const w = waiter;
        waiter = undefined;
        clearTimeout(w.timer);
        const out = buf.slice(0, w.need);
        buf = buf.slice(w.need);
        w.resolve(out);
      }
    };

    const connectTimer = setTimeout(() => {
      if (!connectSettled) {
        connectSettled = true;
        socket.destroy();
        reject(new GuiBackendError("no_backend", "X11 socket connect timeout"));
      }
    }, timeoutMs);

    socket.on("data", (chunk: Buffer) => {
      const bytes = new Uint8Array(
        chunk.buffer,
        chunk.byteOffset,
        chunk.byteLength,
      );
      const merged = new Uint8Array(buf.byteLength + bytes.byteLength);
      merged.set(buf, 0);
      merged.set(bytes, buf.byteLength);
      buf = merged;
      tryFulfill();
    });

    socket.on("error", () => {
      if (!connectSettled) {
        connectSettled = true;
        clearTimeout(connectTimer);
        reject(
          new GuiBackendError("no_backend", "failed to connect to X11 socket"),
        );
        return;
      }
      closed = true;
      failWaiter(new GuiBackendError("no_backend", "X11 socket error"));
    });

    socket.on("close", () => {
      closed = true;
      failWaiter(new GuiBackendError("no_backend", "X11 socket closed"));
    });

    socket.once("connect", () => {
      if (connectSettled) return;
      connectSettled = true;
      clearTimeout(connectTimer);
      resolve({
        write(bytes) {
          if (closed) {
            throw new GuiBackendError("no_backend", "X11 socket is closed");
          }
          socket.write(bytes);
        },
        readExact(length, readTimeoutMs) {
          if (length === 0) return Promise.resolve(new Uint8Array(0));
          if (buf.byteLength >= length) {
            const out = buf.slice(0, length);
            buf = buf.slice(length);
            return Promise.resolve(out);
          }
          if (closed) {
            return Promise.reject(
              new GuiBackendError("no_backend", "X11 socket closed"),
            );
          }
          return new Promise<Uint8Array>((res, rej) => {
            const timer = setTimeout(() => {
              waiter = undefined;
              rej(new GuiBackendError("no_backend", "X11 read timed out"));
            }, readTimeoutMs);
            waiter = { need: length, resolve: res, reject: rej, timer };
          });
        },
        close() {
          if (closed) return;
          closed = true;
          failWaiter(new GuiBackendError("no_backend", "X11 socket closed"));
          try {
            socket.destroy();
          } catch {
            // Already closed.
          }
        },
      });
    });
  });
}

// ── Default lazy Linux libc.so.6 SysV MIT-SHM provider ────────────────────────

interface LibcSysvShm {
  shmget(key: number, size: bigint, shmflg: number): number;
  shmat(shmid: number, shmaddr: number, shmflg: number): number | bigint;
  shmdt(shmaddr: number | bigint): number;
  shmctl(shmid: number, cmd: number, buf: number): number;
}

interface LoadedSysvShm {
  readonly symbols: LibcSysvShm;
  readonly toArrayBuffer: typeof import("bun:ffi").toArrayBuffer;
}

const IPC_PRIVATE = 0;
const IPC_CREAT = 0o1000;
const IPC_RMID = 0;

let cachedSysvShm: LoadedSysvShm | null | undefined;

function loadLibcSysvShm(): LoadedSysvShm | null {
  if (cachedSysvShm !== undefined) return cachedSysvShm;
  cachedSysvShm = null;
  if (
    process.platform !== "linux" ||
    (process.arch !== "x64" && process.arch !== "arm64")
  ) {
    return cachedSysvShm;
  }
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    for (const lib of ["libc.so.6", "libc.so"]) {
      try {
        const { symbols } = ffi.dlopen(lib, {
          shmget: { args: ["i32", "u64", "i32"], returns: "i32" },
          shmat: { args: ["i32", "ptr", "i32"], returns: "ptr" },
          shmdt: { args: ["ptr"], returns: "i32" },
          shmctl: { args: ["i32", "i32", "ptr"], returns: "i32" },
        });
        cachedSysvShm = {
          symbols: symbols as unknown as LibcSysvShm,
          toArrayBuffer: ffi.toArrayBuffer,
        };
        break;
      } catch {
        // Try next libc name.
      }
    }
  } catch {
    cachedSysvShm = null;
  }
  return cachedSysvShm;
}

export function createLibcSysvShmProvider(): SysvShmProvider {
  return {
    isAvailable(): boolean {
      return loadLibcSysvShm() !== null;
    },
    allocate(size: number): SysvShmSegment {
      const loaded = loadLibcSysvShm();
      if (loaded === null) {
        throw new GuiBackendError(
          "no_backend",
          "SysV SHM requires 64-bit Linux",
        );
      }
      const shmid = loaded.symbols.shmget(
        IPC_PRIVATE,
        BigInt(size),
        IPC_CREAT | 0o600,
      );
      if (shmid < 0) {
        throw new GuiBackendError("no_backend", "shmget failed");
      }
      const ptr = loaded.symbols.shmat(shmid, 0, 0);
      const ptrBig = BigInt(ptr);
      if (ptrBig === 0n || ptrBig === -1n || ptrBig === 0xffffffffffffffffn) {
        loaded.symbols.shmctl(shmid, IPC_RMID, 0);
        throw new GuiBackendError("no_backend", "shmat failed");
      }
      const view = new Uint8Array(
        loaded.toArrayBuffer(
          ptr as unknown as import("bun:ffi").Pointer,
          0,
          size,
        ),
      );
      let removed = false;
      let detached = false;
      return {
        shmid,
        size,
        bytes() {
          if (detached) {
            throw new GuiBackendError("no_backend", "SysV SHM detached");
          }
          return view;
        },
        markRemoved() {
          if (removed) return;
          removed = true;
          loaded.symbols.shmctl(shmid, IPC_RMID, 0);
        },
        detach() {
          if (!removed) {
            removed = true;
            loaded.symbols.shmctl(shmid, IPC_RMID, 0);
          }
          if (detached) return;
          try {
            view.fill(0);
          } catch {
            // Ignore if already unmapped.
          }
          detached = true;
          loaded.symbols.shmdt(ptr);
        },
      };
    },
  };
}

// ── X11NativeCapture ──────────────────────────────────────────────────────────

export interface X11CaptureFrame {
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface X11CaptureClient {
  capture(): Promise<X11CaptureFrame>;
  close(): void;
}

export interface X11NativeCaptureOptions {
  readonly display?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly connect?: X11SocketFactory;
  readonly shm?: SysvShmProvider;
  readonly xauth?: XauthCredential | null;
  readonly timeoutMs?: number;
}

interface X11ConnectionState {
  readonly transport: X11SocketTransport;
  readonly rootWindowId: number;
  readonly visual: X11VisualMasks;
  readonly resourceIdBase: number;
  readonly resourceIdMask: number;
  nextResourceSeq: number;
  seq: number;
  shmMajorOpcode: number | undefined;
  shmDisabled: boolean;
  shmSegId: number | undefined;
  shmSegment: SysvShmSegment | undefined;
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

/**
 * Pure-TS X11 wire screen capturer using SysV `MIT-SHM` (with immediate `IPC_RMID`
 * reclamation) and automatic fallback to Core X11 `GetImage` if `MIT-SHM` is unavailable
 * or returns `BadAccess`.
 */
export class X11NativeCapture implements X11CaptureClient {
  private readonly display: string | undefined;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly connectImpl: X11SocketFactory;
  private readonly shmProvider: SysvShmProvider;
  private readonly explicitXauth: XauthCredential | null | undefined;
  private readonly timeoutMs: number;

  private conn: X11ConnectionState | undefined;
  private captureQueue: Promise<void> = Promise.resolve();

  constructor(options: X11NativeCaptureOptions = {}) {
    this.env = options.env ?? process.env;
    this.display = options.display ?? this.env.DISPLAY;
    this.connectImpl = options.connect ?? createNetX11Transport;
    this.shmProvider = options.shm ?? createLibcSysvShmProvider();
    this.explicitXauth = options.xauth;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  capture(): Promise<X11CaptureFrame> {
    const run = this.captureQueue.then(
      () => this.captureUnlocked(),
      () => this.captureUnlocked(),
    );
    this.captureQueue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async captureUnlocked(): Promise<X11CaptureFrame> {
    try {
      const conn = await this.ensureConnected();
      const geom = await this.getGeometry(conn);
      if (
        geom.width <= 0 ||
        geom.height <= 0 ||
        geom.width * geom.height > MAX_FRAME_PIXELS
      ) {
        throw new GuiBackendError("unsupported", "invalid X11 root geometry");
      }

      if (
        !conn.shmDisabled &&
        conn.shmMajorOpcode !== undefined &&
        this.shmProvider.isAvailable()
      ) {
        const shmFrame = await this.tryShmCapture(
          conn,
          geom.width,
          geom.height,
        );
        if (shmFrame !== null) return shmFrame;
      }

      return await this.coreGetImageCapture(conn, geom.width, geom.height);
    } catch (error) {
      if (!(error instanceof GuiBackendError) || error.code === "no_backend") {
        this.close();
      }
      throw error;
    }
  }

  /** Idempotent teardown: detaches `MIT-SHM` segment, runs `shmdt`, closes X11 socket. */
  close(): void {
    const conn = this.conn;
    this.conn = undefined;
    if (conn === undefined) return;
    this.detachShm(conn, true);
    conn.transport.close();
  }

  // ── Connection setup & visual discovery ─────────────────────────────────────

  private async ensureConnected(): Promise<X11ConnectionState> {
    if (this.conn !== undefined) return this.conn;
    const parsed = parseX11Display(this.display);
    const auth =
      this.explicitXauth !== undefined
        ? this.explicitXauth
        : loadDefaultXauthority(this.env, parsed.displayNum);

    const transport = await this.connectImpl(parsed.socketPath, this.timeoutMs);
    try {
      const authNameBytes =
        auth !== null ? encoder.encode(auth.name) : new Uint8Array(0);
      const authDataBytes = auth !== null ? auth.data : new Uint8Array(0);
      const setupLen =
        12 +
        align4(authNameBytes.byteLength) +
        align4(authDataBytes.byteLength);
      const req = new Uint8Array(setupLen);
      const reqView = new DataView(req.buffer);
      req[0] = 0x6c; // 'l' little-endian
      reqView.setUint16(2, 11, true); // protocol major
      reqView.setUint16(4, 0, true); // protocol minor
      reqView.setUint16(6, authNameBytes.byteLength, true);
      reqView.setUint16(8, authDataBytes.byteLength, true);
      req.set(authNameBytes, 12);
      req.set(authDataBytes, 12 + align4(authNameBytes.byteLength));
      transport.write(req);

      const prefix = await transport.readExact(8, this.timeoutMs);
      const status = prefix[0];
      const prefixView = new DataView(
        prefix.buffer,
        prefix.byteOffset,
        prefix.byteLength,
      );
      const extraWords = prefixView.getUint16(6, true);
      if (status !== 1) {
        throw new GuiBackendError(
          "no_consent",
          `X11 connection setup refused (status ${status})`,
        );
      }
      const body = await transport.readExact(extraWords * 4, this.timeoutMs);
      const parsedSetup = this.parseSetupBody(body, parsed.screenNum);

      const conn: X11ConnectionState = {
        transport,
        rootWindowId: parsedSetup.rootWindowId,
        visual: parsedSetup.visual,
        resourceIdBase: parsedSetup.resourceIdBase,
        resourceIdMask: parsedSetup.resourceIdMask,
        nextResourceSeq: 1,
        seq: 0,
        shmMajorOpcode: undefined,
        shmDisabled: !this.shmProvider.isAvailable(),
        shmSegId: undefined,
        shmSegment: undefined,
      };

      if (!conn.shmDisabled) {
        const ext = await this.queryExtension(conn, "MIT-SHM");
        if (ext.present) {
          conn.shmMajorOpcode = ext.majorOpcode;
        } else {
          conn.shmDisabled = true;
        }
      }

      this.conn = conn;
      return conn;
    } catch (error) {
      transport.close();
      throw error;
    }
  }

  private parseSetupBody(
    body: Uint8Array,
    screenIndex: number,
  ): {
    rootWindowId: number;
    visual: X11VisualMasks;
    resourceIdBase: number;
    resourceIdMask: number;
  } {
    if (body.byteLength < 32) {
      throw new GuiBackendError("no_backend", "truncated X11 setup reply");
    }
    const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const resourceIdBase = v.getUint32(4, true);
    const resourceIdMask = v.getUint32(8, true);
    const vendorLen = v.getUint16(16, true);
    const numScreens = v.getUint8(20);
    const numPixmapFormats = v.getUint8(21);

    let pos = 32 + align4(vendorLen);
    const bppByDepth = new Map<number, number>();
    for (let i = 0; i < numPixmapFormats; i += 1) {
      if (pos + 8 > body.byteLength) {
        throw new GuiBackendError("no_backend", "truncated X11 pixmap formats");
      }
      const depth = v.getUint8(pos);
      const bpp = v.getUint8(pos + 1);
      bppByDepth.set(depth, bpp);
      pos += 8;
    }

    const targetScreen = screenIndex < numScreens ? screenIndex : 0;
    for (let s = 0; s < numScreens; s += 1) {
      if (pos + 40 > body.byteLength) {
        throw new GuiBackendError("no_backend", "truncated X11 screen record");
      }
      const rootWindowId = v.getUint32(pos, true);
      const rootVisualId = v.getUint32(pos + 32, true);
      const rootDepth = v.getUint8(pos + 38);
      const numDepths = v.getUint8(pos + 39);
      pos += 40;

      let redMask = 0x00ff0000;
      let greenMask = 0x0000ff00;
      let blueMask = 0x000000ff;

      for (let d = 0; d < numDepths; d += 1) {
        if (pos + 8 > body.byteLength) {
          throw new GuiBackendError("no_backend", "truncated X11 depth record");
        }
        const numVisuals = v.getUint16(pos + 2, true);
        pos += 8;
        for (let vi = 0; vi < numVisuals; vi += 1) {
          if (pos + 24 > body.byteLength) {
            throw new GuiBackendError(
              "no_backend",
              "truncated X11 visual record",
            );
          }
          const visualId = v.getUint32(pos, true);
          if (visualId === rootVisualId) {
            redMask = v.getUint32(pos + 8, true);
            greenMask = v.getUint32(pos + 12, true);
            blueMask = v.getUint32(pos + 16, true);
          }
          pos += 24;
        }
      }

      if (s === targetScreen) {
        const bitsPerPixel =
          bppByDepth.get(rootDepth) ?? (rootDepth === 16 ? 16 : 32);
        return {
          rootWindowId,
          visual: { redMask, greenMask, blueMask, bitsPerPixel },
          resourceIdBase,
          resourceIdMask,
        };
      }
    }

    throw new GuiBackendError("no_backend", "X11 server reported no screens");
  }

  private nextSeq(conn: X11ConnectionState): number {
    conn.seq = (conn.seq + 1) & 0xffff;
    return conn.seq;
  }

  private allocResourceId(conn: X11ConnectionState): number {
    const id =
      (conn.resourceIdBase | (conn.nextResourceSeq & conn.resourceIdMask)) >>>
      0;
    conn.nextResourceSeq += 1;
    return id;
  }

  /**
   * Reads X11 packets until the reply or error for `expectedSeq` arrives, skipping
   * unsolicited events (`type >= 2`).
   */
  private async readReply(
    conn: X11ConnectionState,
    expectedSeq: number,
  ): Promise<
    | { ok: true; header: Uint8Array; extra: Uint8Array }
    | { ok: false; errorCode: number; seq: number }
  > {
    while (true) {
      const header = await conn.transport.readExact(32, this.timeoutMs);
      const kind = header[0];
      const view = new DataView(
        header.buffer,
        header.byteOffset,
        header.byteLength,
      );
      const seq = view.getUint16(2, true);
      if (kind === 0) {
        // Error packet (always 32 bytes).
        const errorCode = header[1] as number;
        if (seq === expectedSeq) {
          return { ok: false, errorCode, seq };
        }
        // Error for an earlier unchecked request (e.g. MIT-SHM Attach before sync barrier):
        // return immediately so caller can detect Attach BadAccess!
        return { ok: false, errorCode, seq };
      }
      if (kind === 1) {
        const extraWords = view.getUint32(4, true);
        const extra =
          extraWords > 0
            ? await conn.transport.readExact(extraWords * 4, this.timeoutMs)
            : new Uint8Array(0);
        if (seq === expectedSeq) {
          return { ok: true, header, extra };
        }
        continue;
      }
      // X11 event (>= 2): skip 32-byte event (or generic event extension payload if type === 35).
      if (kind === 35) {
        const extraWords = view.getUint32(4, true);
        if (extraWords > 0) {
          await conn.transport.readExact(extraWords * 4, this.timeoutMs);
        }
      }
    }
  }

  private async queryExtension(
    conn: X11ConnectionState,
    name: string,
  ): Promise<{ present: boolean; majorOpcode: number }> {
    const nameBytes = encoder.encode(name);
    const reqLen = 8 + align4(nameBytes.byteLength);
    const req = new Uint8Array(reqLen);
    const v = new DataView(req.buffer);
    req[0] = X11_OPCODE_QUERY_EXTENSION;
    v.setUint16(2, reqLen / 4, true);
    v.setUint16(4, nameBytes.byteLength, true);
    req.set(nameBytes, 8);
    const seq = this.nextSeq(conn);
    conn.transport.write(req);

    const reply = await this.readReply(conn, seq);
    if (!reply.ok) return { present: false, majorOpcode: 0 };
    return {
      present: reply.header[8] !== 0,
      majorOpcode: reply.header[9] as number,
    };
  }

  private async getGeometry(
    conn: X11ConnectionState,
  ): Promise<{ width: number; height: number }> {
    const req = new Uint8Array(8);
    const v = new DataView(req.buffer);
    req[0] = X11_OPCODE_GET_GEOMETRY;
    v.setUint16(2, 2, true);
    v.setUint32(4, conn.rootWindowId, true);
    const seq = this.nextSeq(conn);
    conn.transport.write(req);

    const reply = await this.readReply(conn, seq);
    if (!reply.ok) {
      throw new GuiBackendError("no_backend", "X11 GetGeometry failed");
    }
    const rv = new DataView(
      reply.header.buffer,
      reply.header.byteOffset,
      reply.header.byteLength,
    );
    return {
      width: rv.getUint16(16, true),
      height: rv.getUint16(18, true),
    };
  }

  // ── Fast path: MIT-SHM with immediate IPC_RMID ──────────────────────────────

  private async ensureShmAttached(
    conn: X11ConnectionState,
    neededBytes: number,
  ): Promise<boolean> {
    if (
      conn.shmSegment !== undefined &&
      conn.shmSegId !== undefined &&
      conn.shmSegment.size >= neededBytes
    ) {
      return true;
    }
    this.detachShm(conn, true);

    const major = conn.shmMajorOpcode;
    if (major === undefined) return false;

    let segment: SysvShmSegment;
    try {
      segment = this.shmProvider.allocate(neededBytes);
    } catch {
      conn.shmDisabled = true;
      return false;
    }

    const shmseg = this.allocResourceId(conn);
    // MIT-SHM Attach (16 bytes): [major, 1, length=4, shmseg(u32), shmid(u32), readOnly(u8), pad(3)]
    const attachReq = new Uint8Array(16);
    const av = new DataView(attachReq.buffer);
    attachReq[0] = major;
    attachReq[1] = X_SHM_ATTACH;
    av.setUint16(2, 4, true);
    av.setUint32(4, shmseg, true);
    av.setUint32(8, segment.shmid >>> 0, true);
    attachReq[12] = 0; // readOnly = false
    const attachSeq = this.nextSeq(conn);

    // Sync barrier via GetInputFocus (4 bytes) so any BadAccess from Attach arrives before reply.
    const syncReq = new Uint8Array(4);
    const sv = new DataView(syncReq.buffer);
    syncReq[0] = X11_OPCODE_GET_INPUT_FOCUS;
    sv.setUint16(2, 1, true);
    const syncSeq = this.nextSeq(conn);

    let res: Awaited<ReturnType<typeof this.readReply>>;
    try {
      conn.transport.write(attachReq);
      conn.transport.write(syncReq);
      res = await this.readReply(conn, syncSeq);
    } catch (error) {
      segment.markRemoved();
      segment.detach();
      conn.shmDisabled = true;
      throw error;
    }
    if (!res.ok) {
      // Attach failed (e.g. BadAccess across container IPC namespace):
      // immediately remove + detach SHM and drain the GetInputFocus reply if needed.
      segment.markRemoved();
      segment.detach();
      conn.shmDisabled = true;
      if (res.seq === attachSeq) {
        await this.readReply(conn, syncSeq).catch(() => {});
      }
      return false;
    }

    // MANDATORY LEAK-PROOF INVARIANT:
    // Mark segment IPC_RMID immediately after X server acknowledged Attach.
    // Linux keeps the mapping alive for both attached processes and auto-reclaims
    // the SysV segment even if the helper is SIGKILLed!
    segment.markRemoved();
    conn.shmSegId = shmseg;
    conn.shmSegment = segment;
    return true;
  }

  private detachShm(conn: X11ConnectionState, sendDetach: boolean): void {
    const seg = conn.shmSegment;
    const segId = conn.shmSegId;
    conn.shmSegment = undefined;
    conn.shmSegId = undefined;
    if (
      sendDetach &&
      segId !== undefined &&
      conn.shmMajorOpcode !== undefined
    ) {
      try {
        const req = new Uint8Array(8);
        const v = new DataView(req.buffer);
        req[0] = conn.shmMajorOpcode;
        req[1] = X_SHM_DETACH;
        v.setUint16(2, 2, true);
        v.setUint32(4, segId, true);
        this.nextSeq(conn);
        conn.transport.write(req);
      } catch {
        // Socket may already be closed.
      }
    }
    if (seg !== undefined) {
      try {
        seg.bytes().fill(0);
      } catch {
        // Segment may already be detached.
      }
      seg.detach();
    }
  }

  private async tryShmCapture(
    conn: X11ConnectionState,
    width: number,
    height: number,
  ): Promise<X11CaptureFrame | null> {
    const bppBytes = conn.visual.bitsPerPixel / 8;
    const stride = (width * bppBytes + 3) & ~3;
    const needed = stride * height;
    const attached = await this.ensureShmAttached(conn, needed);
    if (
      !attached ||
      conn.shmSegment === undefined ||
      conn.shmSegId === undefined ||
      conn.shmMajorOpcode === undefined
    ) {
      return null;
    }

    // MIT-SHM GetImage (32 bytes, 8 words):
    // [major, 4, len=8, drawable, x(i16), y(i16), w(u16), h(u16), planeMask, format(u8), pad(3), shmseg, offset]
    const req = new Uint8Array(32);
    const v = new DataView(req.buffer);
    req[0] = conn.shmMajorOpcode;
    req[1] = X_SHM_GET_IMAGE;
    v.setUint16(2, 8, true);
    v.setUint32(4, conn.rootWindowId, true);
    v.setInt16(8, 0, true);
    v.setInt16(10, 0, true);
    v.setUint16(12, width, true);
    v.setUint16(14, height, true);
    v.setUint32(16, X11_ALL_PLANES, true);
    req[20] = X11_FORMAT_ZPIXMAP;
    v.setUint32(24, conn.shmSegId, true);
    v.setUint32(28, 0, true);

    const seq = this.nextSeq(conn);
    conn.transport.write(req);
    const reply = await this.readReply(conn, seq);
    if (!reply.ok) {
      // Fall back cleanly to Core GetImage on BadMatch / BadAccess.
      this.detachShm(conn, true);
      conn.shmDisabled = true;
      return null;
    }

    const shmBytes = conn.shmSegment.bytes();
    const rgba = decodeX11PixelsToRgba(shmBytes, width, height, conn.visual);
    shmBytes.fill(0);
    return { rgba, width, height };
  }

  // ── Fallback: Core X11 GetImage in horizontal strips ────────────────────────

  private async coreGetImageCapture(
    conn: X11ConnectionState,
    width: number,
    height: number,
  ): Promise<X11CaptureFrame> {
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += GET_IMAGE_BAND_ROWS) {
      const bandH = Math.min(GET_IMAGE_BAND_ROWS, height - y);
      // Core GetImage (20 bytes, 5 words)
      const req = new Uint8Array(20);
      const v = new DataView(req.buffer);
      req[0] = X11_OPCODE_GET_IMAGE;
      req[1] = X11_FORMAT_ZPIXMAP;
      v.setUint16(2, 5, true);
      v.setUint32(4, conn.rootWindowId, true);
      v.setInt16(8, 0, true);
      v.setInt16(10, y, true);
      v.setUint16(12, width, true);
      v.setUint16(14, bandH, true);
      v.setUint32(16, X11_ALL_PLANES, true);

      const seq = this.nextSeq(conn);
      conn.transport.write(req);
      const reply = await this.readReply(conn, seq);
      if (!reply.ok) {
        throw new GuiBackendError(
          "no_backend",
          `X11 GetImage failed (error ${reply.errorCode})`,
        );
      }
      decodeX11PixelsToRgba(reply.extra, width, bandH, conn.visual, out, y);
      reply.extra.fill(0);
    }
    return { rgba: out, width, height };
  }
}
