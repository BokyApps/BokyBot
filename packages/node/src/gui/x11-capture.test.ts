import { describe, expect, test } from "bun:test";
import {
  decodeX11PixelsToRgba,
  parseX11Display,
  parseXauthority,
  type SysvShmProvider,
  X11NativeCapture,
  type X11SocketTransport,
} from "./x11-capture.ts";

interface FakeX11ServerOptions {
  width: number;
  height: number;
  shmPresent?: boolean;
  shmAttachError?: boolean;
  bitsPerPixel?: number;
  redMask?: number;
  greenMask?: number;
  blueMask?: number;
  fillPixel?: (x: number, y: number) => [number, number, number];
}

function buildX11SetupReply(opts: FakeX11ServerOptions): Uint8Array {
  const bpp = opts.bitsPerPixel ?? 32;
  const depth = bpp === 16 ? 16 : 24;
  // Body: 32 fixed + 0 vendor + 1 pixmap format (8) + 1 screen (40) + 1 depth (8) + 1 visual (24) = 112 bytes
  const body = new Uint8Array(112);
  const v = new DataView(body.buffer);
  v.setUint32(4, 0x01000000, true); // resourceIdBase
  v.setUint32(8, 0x001fffff, true); // resourceIdMask
  v.setUint16(16, 0, true); // vendorLen
  v.setUint8(20, 1); // numScreens
  v.setUint8(21, 1); // numPixmapFormats

  // Pixmap format at 32
  v.setUint8(32, depth);
  v.setUint8(33, bpp);
  v.setUint8(34, 32);

  // Screen at 40
  v.setUint32(40, 0x000000ab, true); // rootWindowId
  v.setUint16(60, opts.width, true);
  v.setUint16(62, opts.height, true);
  v.setUint32(72, 0x00000021, true); // rootVisualId
  v.setUint8(78, depth); // rootDepth
  v.setUint8(79, 1); // numDepths

  // Depth at 80
  v.setUint8(80, depth);
  v.setUint16(82, 1, true); // numVisuals

  // Visual at 88
  v.setUint32(88, 0x00000021, true); // visualId
  v.setUint32(96, opts.redMask ?? 0x00ff0000, true);
  v.setUint32(100, opts.greenMask ?? 0x0000ff00, true);
  v.setUint32(104, opts.blueMask ?? 0x000000ff, true);

  const prefix = new Uint8Array(8);
  const pv = new DataView(prefix.buffer);
  prefix[0] = 1; // Success
  pv.setUint16(2, 11, true);
  pv.setUint16(4, 0, true);
  pv.setUint16(6, body.byteLength / 4, true);

  const full = new Uint8Array(prefix.byteLength + body.byteLength);
  full.set(prefix, 0);
  full.set(body, prefix.byteLength);
  return full;
}

function createFakeX11Env(opts: FakeX11ServerOptions) {
  const shmSegments = new Map<
    number,
    { data: Uint8Array; removed: boolean; detached: boolean }
  >();
  let nextShmid = 500;
  let seq = 0;
  let setupDone = false;
  const shmMajor = 130;
  let attachedShmid: number | undefined;
  let detachRequests = 0;
  let shmGetImageRequests = 0;
  let coreGetImageRequests = 0;
  let socketClosed = false;
  let outBuf: Uint8Array = new Uint8Array(0);

  const appendOut = (bytes: Uint8Array) => {
    const merged = new Uint8Array(outBuf.byteLength + bytes.byteLength);
    merged.set(outBuf, 0);
    merged.set(bytes, outBuf.byteLength);
    outBuf = merged;
  };

  const writePixels = (
    target: Uint8Array,
    yStart: number,
    bandH: number,
  ): void => {
    const fill = opts.fillPixel ?? ((x, y) => [x * 10, y * 20, 180]);
    for (let dy = 0; dy < bandH; dy += 1) {
      for (let x = 0; x < opts.width; x += 1) {
        const [r, g, b] = fill(x, yStart + dy);
        const off = (dy * opts.width + x) * 4;
        // BGRX little-endian
        target[off] = b;
        target[off + 1] = g;
        target[off + 2] = r;
        target[off + 3] = 0;
      }
    }
  };

  const shmProvider: SysvShmProvider = {
    isAvailable: () => true,
    allocate(size) {
      const shmid = nextShmid++;
      const rec = {
        data: new Uint8Array(size),
        removed: false,
        detached: false,
      };
      shmSegments.set(shmid, rec);
      return {
        shmid,
        size,
        bytes: () => rec.data,
        markRemoved() {
          rec.removed = true;
        },
        detach() {
          rec.removed = true;
          rec.detached = true;
        },
      };
    },
  };

  const transport: X11SocketTransport = {
    write(bytes) {
      if (!setupDone) {
        setupDone = true;
        appendOut(buildX11SetupReply(opts));
        return;
      }
      const opcode = bytes[0] as number;
      const minor = bytes[1] as number;
      const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      seq = (seq + 1) & 0xffff;

      // QueryExtension (98)
      if (opcode === 98) {
        const rep = new Uint8Array(32);
        const rv = new DataView(rep.buffer);
        rep[0] = 1;
        rv.setUint16(2, seq, true);
        rep[8] = opts.shmPresent === false ? 0 : 1;
        rep[9] = shmMajor;
        appendOut(rep);
        return;
      }
      // GetGeometry (14)
      if (opcode === 14) {
        const rep = new Uint8Array(32);
        const rv = new DataView(rep.buffer);
        rep[0] = 1;
        rep[1] = 24;
        rv.setUint16(2, seq, true);
        rv.setUint16(16, opts.width, true);
        rv.setUint16(18, opts.height, true);
        appendOut(rep);
        return;
      }
      // GetInputFocus (43)
      if (opcode === 43) {
        const rep = new Uint8Array(32);
        const rv = new DataView(rep.buffer);
        rep[0] = 1;
        rv.setUint16(2, seq, true);
        appendOut(rep);
        return;
      }
      // MIT-SHM
      if (opcode === shmMajor) {
        if (minor === 1) {
          // Attach
          if (opts.shmAttachError) {
            const err = new Uint8Array(32);
            const ev = new DataView(err.buffer);
            err[0] = 0; // Error
            err[1] = 10; // BadAccess
            ev.setUint16(2, seq, true);
            appendOut(err);
          } else {
            attachedShmid = v.getUint32(8, true);
          }
          return;
        }
        if (minor === 2) {
          detachRequests += 1;
          attachedShmid = undefined;
          return;
        }
        if (minor === 4) {
          shmGetImageRequests += 1;
          const rec =
            attachedShmid !== undefined
              ? shmSegments.get(attachedShmid)
              : undefined;
          if (rec !== undefined) {
            writePixels(rec.data, 0, opts.height);
          }
          const rep = new Uint8Array(32);
          const rv = new DataView(rep.buffer);
          rep[0] = 1;
          rep[1] = 24;
          rv.setUint16(2, seq, true);
          appendOut(rep);
          return;
        }
      }
      // Core GetImage (73)
      if (opcode === 73) {
        coreGetImageRequests += 1;
        const y = v.getInt16(10, true);
        const w = v.getUint16(12, true);
        const h = v.getUint16(14, true);
        const pixels = new Uint8Array(w * h * 4);
        writePixels(pixels, y, h);
        const rep = new Uint8Array(32);
        const rv = new DataView(rep.buffer);
        rep[0] = 1;
        rep[1] = 24;
        rv.setUint16(2, seq, true);
        rv.setUint32(4, pixels.byteLength / 4, true);
        appendOut(rep);
        appendOut(pixels);
      }
    },
    async readExact(length) {
      if (outBuf.byteLength < length) {
        throw new Error(
          `fake X11 buffer underflow: need ${length}, have ${outBuf.byteLength}`,
        );
      }
      const out = outBuf.slice(0, length);
      outBuf = outBuf.slice(length);
      return out;
    },
    close() {
      socketClosed = true;
    },
  };

  return {
    transport,
    shmProvider,
    shmSegments,
    get detachRequests() {
      return detachRequests;
    },
    get shmGetImageRequests() {
      return shmGetImageRequests;
    },
    get coreGetImageRequests() {
      return coreGetImageRequests;
    },
    get socketClosed() {
      return socketClosed;
    },
  };
}

describe("x11-capture DISPLAY, .Xauthority, and visual masks", () => {
  test("parses local DISPLAY values and rejects remote TCP displays", () => {
    expect(parseX11Display(":0")).toEqual({
      displayNum: "0",
      screenNum: 0,
      socketPath: "/tmp/.X11-unix/X0",
    });
    expect(parseX11Display(":1.2")).toEqual({
      displayNum: "1",
      screenNum: 2,
      socketPath: "/tmp/.X11-unix/X1",
    });
    expect(() => parseX11Display("192.168.1.5:0")).toThrow("unsupported");
    expect(() => parseX11Display("remote.example.com:1")).toThrow(
      "unsupported",
    );
  });

  test("parses .Xauthority binary MIT-MAGIC-COOKIE-1 records", () => {
    const enc = new TextEncoder();
    const parts: Uint8Array[] = [];
    const pushU16 = (n: number) =>
      parts.push(Uint8Array.of((n >> 8) & 0xff, n & 0xff));
    const pushField = (b: Uint8Array) => {
      pushU16(b.byteLength);
      parts.push(b);
    };
    pushU16(256); // FamilyLocal
    pushField(enc.encode("myhost"));
    pushField(enc.encode("0"));
    pushField(enc.encode("MIT-MAGIC-COOKIE-1"));
    pushField(Uint8Array.of(1, 2, 3, 4));
    const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
    const buf = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      buf.set(p, off);
      off += p.byteLength;
    }
    const parsed = parseXauthority(buf, "0", "myhost");
    expect(parsed).toEqual({
      name: "MIT-MAGIC-COOKIE-1",
      data: Uint8Array.of(1, 2, 3, 4),
    });
  });

  test("decodes 32-bit BGRX, 10-bit RGB, and 16-bit RGB565 accurately", () => {
    // 10-bit per channel: R=0x3ff00000, G=0x000ffc00, B=0x000003ff -> pure max red
    const px10 = new Uint8Array(4);
    new DataView(px10.buffer).setUint32(0, 0x3ff00000, true);
    expect(
      decodeX11PixelsToRgba(px10, 1, 1, {
        redMask: 0x3ff00000,
        greenMask: 0x000ffc00,
        blueMask: 0x000003ff,
        bitsPerPixel: 32,
      }),
    ).toEqual(Uint8Array.of(255, 0, 0, 255));

    // 16-bit RGB565: R=0xf800, G=0x07e0, B=0x001f -> pure green (0x07e0)
    const px16 = new Uint8Array(4); // 4-byte padded scanline
    new DataView(px16.buffer).setUint16(0, 0x07e0, true);
    expect(
      decodeX11PixelsToRgba(px16, 1, 1, {
        redMask: 0xf800,
        greenMask: 0x07e0,
        blueMask: 0x001f,
        bitsPerPixel: 16,
      }),
    ).toEqual(Uint8Array.of(0, 255, 0, 255));
  });
});

describe("X11NativeCapture MIT-SHM & Core GetImage fallback", () => {
  test("captures via MIT-SHM, immediately marks IPC_RMID after Attach, and detaches idempotently on close", async () => {
    const fake = createFakeX11Env({
      width: 3,
      height: 2,
      shmPresent: true,
      fillPixel: (x, y) => [10 + x, 20 + y, 200],
    });
    const cap = new X11NativeCapture({
      display: ":0",
      xauth: null,
      connect: async () => fake.transport,
      shm: fake.shmProvider,
    });

    const frame = await cap.capture();
    expect(frame.width).toBe(3);
    expect(frame.height).toBe(2);
    expect(Array.from(frame.rgba.subarray(0, 4))).toEqual([10, 20, 200, 255]);
    expect(fake.shmGetImageRequests).toBe(1);
    expect(fake.coreGetImageRequests).toBe(0);

    // Mandatory leak-proof invariant: IPC_RMID was called IMMEDIATELY after Attach!
    const seg = [...fake.shmSegments.values()][0];
    expect(seg?.removed).toBe(true);
    expect(seg?.detached).toBe(false);

    // Idempotent close detaches once and closes socket.
    cap.close();
    cap.close();
    expect(seg?.detached).toBe(true);
    expect(fake.detachRequests).toBe(1);
    expect(fake.socketClosed).toBe(true);
  });

  test("falls back cleanly to Core GetImage when MIT-SHM Attach returns BadAccess", async () => {
    const fake = createFakeX11Env({
      width: 4,
      height: 3,
      shmPresent: true,
      shmAttachError: true,
      fillPixel: (x, y) => [50 + x, 60 + y, 90],
    });
    const cap = new X11NativeCapture({
      display: ":0",
      xauth: null,
      connect: async () => fake.transport,
      shm: fake.shmProvider,
    });

    const frame = await cap.capture();
    expect(frame.width).toBe(4);
    expect(frame.height).toBe(3);
    expect(Array.from(frame.rgba.subarray(0, 4))).toEqual([50, 60, 90, 255]);
    expect(fake.shmGetImageRequests).toBe(0);
    expect(fake.coreGetImageRequests).toBe(1);

    // Failed SHM segment was immediately removed and detached (zero leak).
    const seg = [...fake.shmSegments.values()][0];
    expect(seg?.removed).toBe(true);
    expect(seg?.detached).toBe(true);

    cap.close();
  });

  test("captures multi-band Core GetImage when MIT-SHM extension is absent", async () => {
    const fake = createFakeX11Env({
      width: 2,
      height: 300, // > 256 rows -> 2 bands
      shmPresent: false,
      fillPixel: (_x, y) => [y & 0xff, 10, 20],
    });
    const cap = new X11NativeCapture({
      display: ":0",
      xauth: null,
      connect: async () => fake.transport,
      shm: fake.shmProvider,
    });

    const frame = await cap.capture();
    expect(frame.width).toBe(2);
    expect(frame.height).toBe(300);
    expect(fake.coreGetImageRequests).toBe(2);
    // Check pixel in second band (y = 260)
    const off260 = 260 * 2 * 4;
    expect(frame.rgba[off260]).toBe(260 & 0xff);
    expect(frame.rgba[off260 + 1]).toBe(10);
    expect(frame.rgba[off260 + 2]).toBe(20);
    cap.close();
  });

  test("cleans up SHM segment immediately when attach round-trip throws mid-flight (zero leak)", async () => {
    const fake = createFakeX11Env({
      width: 4,
      height: 4,
      shmPresent: true,
    });
    let attachSeen = false;
    const failingTransport: typeof fake.transport = {
      write(bytes) {
        // MIT-SHM Attach has major opcode 130 and minor opcode 1
        if (bytes[0] === 130 && bytes[1] === 1) {
          attachSeen = true;
          throw new Error("socket closed mid-attach");
        }
        fake.transport.write(bytes);
      },
      readExact: (len, ms) => fake.transport.readExact(len, ms),
      close: () => fake.transport.close(),
    };

    const cap = new X11NativeCapture({
      display: ":0",
      xauth: null,
      connect: async () => failingTransport,
      shm: fake.shmProvider,
    });

    await expect(cap.capture()).rejects.toThrow("socket closed mid-attach");
    expect(attachSeen).toBe(true);
    const seg = [...fake.shmSegments.values()][0];
    expect(seg).toBeDefined();
    expect(seg?.removed).toBe(true);
    expect(seg?.detached).toBe(true);
  });

  test("serializes concurrent capture() calls via mutex and zeroes SHM pixels after decode", async () => {
    const fake = createFakeX11Env({
      width: 3,
      height: 2,
      shmPresent: true,
      fillPixel: (x, y) => [10 + x, 20 + y, 30],
    });
    const cap = new X11NativeCapture({
      display: ":0",
      xauth: null,
      connect: async () => fake.transport,
      shm: fake.shmProvider,
    });

    const [f1, f2] = await Promise.all([cap.capture(), cap.capture()]);
    expect(f1.width).toBe(3);
    expect(f2.width).toBe(3);
    expect(Array.from(f1.rgba.subarray(0, 4))).toEqual([10, 20, 30, 255]);
    expect(Array.from(f2.rgba.subarray(0, 4))).toEqual([10, 20, 30, 255]);
    expect(fake.shmSegments.size).toBe(1);
    const seg = [...fake.shmSegments.values()][0];
    expect(seg?.data.every((b) => b === 0)).toBe(true);
    cap.close();
  });
});
