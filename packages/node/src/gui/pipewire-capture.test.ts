import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DBusConnection, type DBusMessageIn, Variant } from "./dbus.ts";
import { OverrideMonitor } from "./override.ts";
import {
  buildSpaVideoRawFormatPod,
  convertSpaRawVideoToRgba,
  createLibPipeWireDriver,
  type PipeWireDriver,
  type PipeWireFfiAdapter,
  PipeWireScreenCastCapture,
  parseSpaVideoFormatPod,
  SPA_CHUNK_FLAG_CORRUPTED,
  SPA_DATA_MemPtr,
  SPA_FORMAT_VIDEO_format,
  SPA_FORMAT_VIDEO_size,
  SPA_PARAM_Format,
  SPA_TYPE_Id,
  SPA_TYPE_OBJECT_Format,
  SPA_TYPE_Object,
  SPA_TYPE_Rectangle,
  SPA_VIDEO_FORMAT_BGRA,
  SPA_VIDEO_FORMAT_BGRx,
  SPA_VIDEO_FORMAT_RGBA,
  SPA_VIDEO_FORMAT_RGBx,
} from "./pipewire-capture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "boky-pw-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildNegotiatedSpaFormatPod(
  format: number,
  width: number,
  height: number,
): Uint8Array {
  // spa_pod header (8) + object_body (8) + prop1 format (24) + prop2 size (24) = 64 bytes
  const buf = new Uint8Array(64);
  const v = new DataView(buf.buffer);
  v.setUint32(0, 56, true); // object payload size
  v.setUint32(4, SPA_TYPE_Object, true);
  v.setUint32(8, SPA_TYPE_OBJECT_Format, true);
  v.setUint32(12, SPA_PARAM_Format, true);

  // Prop 1: format (Id) at offset 16
  v.setUint32(16, SPA_FORMAT_VIDEO_format, true);
  v.setUint32(20, 0, true);
  v.setUint32(24, 4, true);
  v.setUint32(28, SPA_TYPE_Id, true);
  v.setUint32(32, format, true);
  // pad to 40

  // Prop 2: size (Rectangle) at offset 40
  v.setUint32(40, SPA_FORMAT_VIDEO_size, true);
  v.setUint32(44, 0, true);
  v.setUint32(48, 8, true);
  v.setUint32(52, SPA_TYPE_Rectangle, true);
  v.setUint32(56, width, true);
  v.setUint32(60, height, true);
  return buf;
}

function makeFakePortalBus(
  options: {
    unixFdSupported?: boolean;
    pwFd?: number;
    nodeId?: number;
    rotateToken?: string;
  } = {},
) {
  const handlers = new Map<string, (msg: DBusMessageIn) => void>();
  const calls: Array<{ iface: string; member: string; body: unknown[] }> = [];
  const pwFd = options.pwFd ?? 77;
  const nodeId = options.nodeId ?? 42;
  const sessionHandle = "/org/freedesktop/portal/desktop/session/1_1/tok";

  const emitResponse = (
    reqPath: string,
    response: number,
    results: Map<string, Variant>,
  ) => {
    const handler = handlers.get(`Response:${reqPath}`);
    if (handler !== undefined) {
      queueMicrotask(() =>
        handler({
          type: 4,
          flags: 0,
          serial: 1,
          path: reqPath,
          interface: "org.freedesktop.portal.Request",
          member: "Response",
          signature: "ua{sv}",
          body: [response, results],
        }),
      );
    }
  };

  const emitSessionClosed = () => {
    const handler = handlers.get(`Closed:${sessionHandle}`);
    handler?.({
      type: 4,
      flags: 0,
      serial: 99,
      path: sessionHandle,
      interface: "org.freedesktop.portal.Session",
      member: "Closed",
      signature: "a{sv}",
      body: [new Map()],
    });
  };

  const connection: DBusConnection = {
    uniqueName: ":1.1",
    unixFdSupported: options.unixFdSupported ?? true,
    async call(msg) {
      calls.push({
        iface: msg.interface,
        member: msg.member,
        body: [...(msg.body ?? [])],
      });
      if (msg.member === "OpenPipeWireRemote") {
        return { signature: "h", body: [0], fds: [pwFd] };
      }
      if (msg.member === "CreateSession") {
        const opts = msg.body?.[0] as Map<string, Variant>;
        const token = opts.get("handle_token")?.value as string;
        const reqPath = `/org/freedesktop/portal/desktop/request/1_1/${token}`;
        emitResponse(
          reqPath,
          0,
          new Map([["session_handle", new Variant("s", sessionHandle)]]),
        );
        return { signature: "o", body: [reqPath] };
      }
      if (msg.member === "SelectSources") {
        const opts = msg.body?.[1] as Map<string, Variant>;
        const token = opts.get("handle_token")?.value as string;
        const reqPath = `/org/freedesktop/portal/desktop/request/1_1/${token}`;
        emitResponse(reqPath, 0, new Map());
        return { signature: "o", body: [reqPath] };
      }
      if (msg.member === "Start") {
        const opts = msg.body?.[2] as Map<string, Variant>;
        const token = opts.get("handle_token")?.value as string;
        const reqPath = `/org/freedesktop/portal/desktop/request/1_1/${token}`;
        const props = new Map<string, Variant>([
          ["size", new Variant("(ii)", [4, 2])],
        ]);
        const res = new Map<string, Variant>([
          ["streams", new Variant("a(ua{sv})", [[nodeId, props]])],
        ]);
        if (options.rotateToken !== undefined) {
          res.set("restore_token", new Variant("s", options.rotateToken));
        }
        emitResponse(reqPath, 0, res);
        return { signature: "o", body: [reqPath] };
      }
      return { signature: "", body: [] };
    },
    async onSignal(match, handler) {
      const key = `${match.member ?? ""}:${match.path ?? ""}`;
      handlers.set(key, handler);
      return async () => {
        handlers.delete(key);
      };
    },
    exportObject() {
      return () => {};
    },
    close() {},
  };

  return { connection, calls, sessionHandle, emitSessionClosed };
}

describe("pipewire-capture SPA pods and pixel conversion", () => {
  test("buildSpaVideoRawFormatPod produces valid 8-byte-aligned SPA_OBJECT_Format pod", () => {
    const pod = buildSpaVideoRawFormatPod();
    expect(pod.byteLength % 8).toBe(0);
    const v = new DataView(pod.buffer);
    expect(v.getUint32(4, true)).toBe(SPA_TYPE_Object);
    expect(v.getUint32(8, true)).toBe(SPA_TYPE_OBJECT_Format);
  });

  test("parseSpaVideoFormatPod parses negotiated format and dimensions", () => {
    const pod = buildNegotiatedSpaFormatPod(SPA_VIDEO_FORMAT_BGRx, 1920, 1080);
    expect(parseSpaVideoFormatPod(pod)).toEqual({
      format: SPA_VIDEO_FORMAT_BGRx,
      width: 1920,
      height: 1080,
    });
  });

  test("convertSpaRawVideoToRgba converts BGRx, BGRA, RGBx, RGBA accurately", () => {
    expect(
      convertSpaRawVideoToRgba(
        Uint8Array.of(30, 20, 10, 0),
        1,
        1,
        4,
        SPA_VIDEO_FORMAT_BGRx,
      ),
    ).toEqual(Uint8Array.of(10, 20, 30, 255));
    expect(
      convertSpaRawVideoToRgba(
        Uint8Array.of(30, 20, 10, 128),
        1,
        1,
        4,
        SPA_VIDEO_FORMAT_BGRA,
      ),
    ).toEqual(Uint8Array.of(10, 20, 30, 128));
    expect(
      convertSpaRawVideoToRgba(
        Uint8Array.of(10, 20, 30, 0),
        1,
        1,
        4,
        SPA_VIDEO_FORMAT_RGBx,
      ),
    ).toEqual(Uint8Array.of(10, 20, 30, 255));
    expect(
      convertSpaRawVideoToRgba(
        Uint8Array.of(10, 20, 30, 128),
        1,
        1,
        4,
        SPA_VIDEO_FORMAT_RGBA,
      ),
    ).toEqual(Uint8Array.of(10, 20, 30, 128));
  });
});

describe("PipeWireScreenCastCapture lifecycle", () => {
  test("reuses an existing PortalSession, opens PipeWire remote FD once, and grabs frames", async () => {
    const bus = makeFakePortalBus({ pwFd: 88, nodeId: 42 });
    const opened: Array<{ fd: number; nodeId: number }> = [];
    let closedCount = 0;
    let grabs = 0;
    const driver: PipeWireDriver = {
      isAvailable: () => true,
      openStream(fd, nodeId) {
        opened.push({ fd, nodeId });
        return {
          async grabFrame() {
            grabs += 1;
            return {
              rgba: Uint8Array.of(grabs, 2, 3, 255),
              width: 1,
              height: 1,
            };
          },
          close() {
            closedCount += 1;
          },
        };
      },
    };

    const pw = new PipeWireScreenCastCapture({ driver });
    const existingSession = {
      handle: "/existing/session",
      streams: [{ nodeId: 99, width: 1, height: 1 }],
    };

    const f1 = await pw.capture({
      connection: bus.connection,
      existingSession,
    });
    const f2 = await pw.capture({
      connection: bus.connection,
      existingSession,
    });
    expect(f1.rgba[0]).toBe(1);
    expect(f2.rgba[0]).toBe(2);
    // Persistent stream opened only once across both frames.
    expect(opened).toEqual([{ fd: 88, nodeId: 99 }]);
    expect(
      bus.calls.filter((c) => c.member === "OpenPipeWireRemote"),
    ).toHaveLength(1);

    pw.close();
    expect(closedCount).toBe(1);
  });

  test("opens standalone ScreenCast session, persists mode-0600 restore token, and tears down + latches kill_switch on Session.Closed", async () => {
    const stateDir = makeTempDir();
    const override = new OverrideMonitor();
    const bus = makeFakePortalBus({
      pwFd: 65,
      nodeId: 123,
      rotateToken: "tok_rotated_v2",
    });
    let streamClosed = false;
    const driver: PipeWireDriver = {
      isAvailable: () => true,
      openStream() {
        return {
          async grabFrame() {
            return {
              rgba: Uint8Array.of(10, 20, 30, 255),
              width: 1,
              height: 1,
            };
          },
          close() {
            streamClosed = true;
          },
        };
      },
    };

    const pw = new PipeWireScreenCastCapture({
      driver,
      stateDir,
      override,
      randomToken: () => "tok12345678",
    });

    const frame = await pw.capture({ connection: bus.connection });
    expect(frame.width).toBe(1);
    expect(frame.height).toBe(1);

    // Restore token persisted with mode 0600.
    const tokenFile = join(stateDir, "screencast-token");
    expect(readFileSync(tokenFile, "utf8").trim()).toBe("tok_rotated_v2");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);

    // Portal Session.Closed tears down PipeWire immediately and latches kill_switch.
    bus.emitSessionClosed();
    expect(streamClosed).toBe(true);
    expect(override.check()).toEqual({ ok: false, code: "kill_switch" });
  });

  test("fails cleanly with no_backend when libpipewire is unavailable so caller falls back to Tier 1C", async () => {
    const bus = makeFakePortalBus();
    const driver: PipeWireDriver = {
      isAvailable: () => false,
      openStream() {
        throw new Error("should not be called");
      },
    };
    const pw = new PipeWireScreenCastCapture({ driver });
    await expect(
      pw.capture({ connection: bus.connection }),
    ).rejects.toMatchObject({ code: "no_backend" });
  });

  test("selects stream index by display on multi-monitor sessions and rejects out-of-range display", async () => {
    const bus = makeFakePortalBus({ pwFd: 91 });
    const openedNodeIds: number[] = [];
    const driver: PipeWireDriver = {
      isAvailable: () => true,
      openStream(_fd, nodeId) {
        openedNodeIds.push(nodeId);
        return {
          async grabFrame() {
            return {
              rgba: Uint8Array.of(nodeId & 0xff, 1, 2, 255),
              width: 1,
              height: 1,
            };
          },
          close() {},
        };
      },
    };

    const pw = new PipeWireScreenCastCapture({ driver });
    const multiSession = {
      handle: "/existing/multi",
      streams: [
        { nodeId: 101, width: 1920, height: 1080 },
        { nodeId: 202, width: 2560, height: 1440 },
      ],
    };

    const f1 = await pw.capture({
      connection: bus.connection,
      existingSession: multiSession,
      display: "1",
    });
    expect(openedNodeIds).toEqual([202]);
    expect(f1.display).toBe("1");

    await expect(
      pw.capture({
        connection: bus.connection,
        existingSession: multiSession,
        display: "5",
      }),
    ).rejects.toMatchObject({ code: "display_not_found" });

    pw.close();
  });

  test("onSessionClosed matches handle before dropping standalone session, sends Session.Close, and close() mid-await never stores dead session", async () => {
    const stateDir = makeTempDir();
    const bus = makeFakePortalBus({ pwFd: 66, nodeId: 55 });
    let streamClosed = 0;
    const driver: PipeWireDriver = {
      isAvailable: () => true,
      openStream() {
        return {
          async grabFrame() {
            return {
              rgba: Uint8Array.of(1, 2, 3, 255),
              width: 1,
              height: 1,
            };
          },
          close() {
            streamClosed += 1;
          },
        };
      },
    };

    const pw = new PipeWireScreenCastCapture({
      driver,
      stateDir,
      randomToken: () => "tok_lifecycle",
    });

    await pw.capture({ connection: bus.connection });
    // Closing an unrelated RemoteDesktop handle must NOT drop the standalone ScreenCast session.
    pw.onSessionClosed("/org/freedesktop/portal/desktop/session/other/rd");
    expect(streamClosed).toBe(0);
    expect(bus.calls.filter((c) => c.member === "Close")).toHaveLength(0);

    // Calling onSessionClosed() with no handle drops standalone AND sends Session.Close.
    pw.onSessionClosed();
    expect(streamClosed).toBe(1);
    expect(bus.calls.filter((c) => c.member === "Close")).toHaveLength(1);

    // Racing close() during Start await must NOT store a dead standalone session and must close it.
    let releaseStart: (() => void) | undefined;
    const origCall = bus.connection.call.bind(bus.connection);
    const delayedConn: DBusConnection = {
      ...bus.connection,
      async call(msg, opts) {
        if (msg.member === "Start") {
          await new Promise<void>((resolve) => {
            releaseStart = resolve;
          });
        }
        return origCall(msg, opts);
      },
    };

    const pw2 = new PipeWireScreenCastCapture({
      driver,
      stateDir,
      randomToken: () => "tok_race",
    });
    const pending = pw2.capture({ connection: delayedConn });
    while (releaseStart === undefined) {
      await Bun.sleep(5);
    }
    pw2.close();
    releaseStart();
    await expect(pending).rejects.toMatchObject({ code: "no_backend" });
    // Portal session created during the aborted start must be closed via Session.Close.
    expect(
      bus.calls.filter((c) => c.member === "Close").length,
    ).toBeGreaterThanOrEqual(2);
  });
});

describe("createLibPipeWireDriver spa_buffer layout, bounds, and stale drain", () => {
  test("reads 24-byte spa_buffer offsets (4 & 16), enforces maxsize/corrupted bounds, drains stale buffers before grab, and picks newest in onProcess", async () => {
    const memory = new Map<number, Uint8Array>();
    let nextAddr = 0x1000;
    const alloc = (bytes: Uint8Array): number => {
      const addr = nextAddr;
      nextAddr += 0x1000;
      memory.set(addr, bytes);
      return addr;
    };

    const makeBuffer = (opts: {
      r: number;
      g: number;
      b: number;
      maxSize?: number;
      chunkOffset?: number;
      chunkSize?: number;
      chunkFlags?: number;
    }): number => {
      // 1x1 BGRx pixel = 4 bytes
      const pixelBuf = Uint8Array.of(opts.b, opts.g, opts.r, 0);
      const dataPtr = alloc(pixelBuf);

      const chunkBuf = new Uint8Array(16);
      const cv = new DataView(chunkBuf.buffer);
      cv.setUint32(0, opts.chunkOffset ?? 0, true);
      cv.setUint32(4, opts.chunkSize ?? 4, true);
      cv.setInt32(8, 4, true);
      cv.setInt32(12, opts.chunkFlags ?? 0, true);
      const chunkPtr = alloc(chunkBuf);

      const spaDataBuf = new Uint8Array(40);
      const dv = new DataView(spaDataBuf.buffer);
      dv.setUint32(0, SPA_DATA_MemPtr, true);
      dv.setUint32(20, opts.maxSize ?? 4, true);
      dv.setBigUint64(24, BigInt(dataPtr), true);
      dv.setBigUint64(32, BigInt(chunkPtr), true);
      const datasPtr = alloc(spaDataBuf);

      // Exact 24-byte struct spa_buffer: n_metas@0, n_datas@4, metas@8, datas@16.
      const spaBuf = new Uint8Array(24);
      const sbv = new DataView(spaBuf.buffer);
      sbv.setUint32(0, 0, true);
      sbv.setUint32(4, 1, true);
      sbv.setBigUint64(8, 0n, true);
      sbv.setBigUint64(16, BigInt(datasPtr), true);
      const spaBufPtr = alloc(spaBuf);

      const pwBuf = new Uint8Array(24);
      new DataView(pwBuf.buffer).setBigUint64(0, BigInt(spaBufPtr), true);
      return alloc(pwBuf);
    };

    const formatPod = buildNegotiatedSpaFormatPod(SPA_VIDEO_FORMAT_BGRx, 1, 1);
    const formatPodPtr = alloc(formatPod);

    const callbacks: Array<(...args: unknown[]) => void> = [];
    const queuedToStream: number[] = [];
    const requeued: Array<number | bigint> = [];
    let iterateStep = 0;

    const staleOldBuf = makeBuffer({ r: 1, g: 1, b: 1 }); // queued BEFORE grabFrame
    const badMaxSizeBuf = makeBuffer({
      r: 2,
      g: 2,
      b: 2,
      maxSize: 2,
      chunkSize: 4,
    });
    const corruptedBuf = makeBuffer({
      r: 3,
      g: 3,
      b: 3,
      chunkFlags: SPA_CHUNK_FLAG_CORRUPTED,
    });
    const olderFreshBuf = makeBuffer({ r: 10, g: 20, b: 30 });
    const newestFreshBuf = makeBuffer({ r: 99, g: 88, b: 77 });

    // Pre-seed stale buffer before grabFrame() starts (simulates SEC-40 pre-check frame).
    queuedToStream.push(staleOldBuf);

    const adapter: PipeWireFfiAdapter = {
      symbols: {
        pw_init: () => {},
        pw_main_loop_new: () => 1,
        pw_main_loop_get_loop: () => 2,
        pw_main_loop_destroy: () => {},
        pw_context_new: () => 3,
        pw_context_connect_fd: () => 4,
        pw_context_destroy: () => {},
        pw_core_disconnect: () => 0,
        pw_stream_new: () => 5,
        pw_stream_add_listener: () => {},
        pw_stream_connect: () => 0,
        pw_stream_disconnect: () => 0,
        pw_stream_destroy: () => {},
        pw_stream_dequeue_buffer: () => queuedToStream.shift() ?? 0,
        pw_stream_queue_buffer: (_s, buf) => {
          requeued.push(buf);
          return 0;
        },
        pw_loop_iterate: () => {
          iterateStep += 1;
          const onParamChanged = callbacks[1];
          const onProcess = callbacks[2];
          if (iterateStep === 1) {
            // Drain phase: negotiate format and fire onProcess with staleOldBuf (must be discarded!)
            onParamChanged?.(0, SPA_PARAM_Format, formatPodPtr);
            onProcess?.(0);
            return 1;
          }
          if (iterateStep === 2) return 0; // finish drain loop
          if (iterateStep === 3) {
            // Invalid chunks (maxsize violation + corrupted) must be skipped safely.
            queuedToStream.push(badMaxSizeBuf);
            onProcess?.(0);
            queuedToStream.push(corruptedBuf);
            onProcess?.(0);
            return 1;
          }
          if (iterateStep === 4) {
            // Two fresh buffers arrive together: onProcess must requeue olderFreshBuf and decode newestFreshBuf.
            queuedToStream.push(olderFreshBuf, newestFreshBuf);
            onProcess?.(0);
            return 1;
          }
          return 0;
        },
      },
      toArrayBuffer(ptr, byteOffset, byteLength) {
        const mem = memory.get(Number(ptr));
        if (mem === undefined) {
          throw new Error(`invalid pointer 0x${Number(ptr).toString(16)}`);
        }
        if (byteOffset + byteLength > mem.byteLength) {
          throw new Error(
            `out-of-bounds read: ${byteOffset}+${byteLength} > ${mem.byteLength}`,
          );
        }
        return new Uint8Array(mem.subarray(byteOffset, byteOffset + byteLength))
          .buffer;
      },
      ptr(buf) {
        return alloc(buf);
      },
      createCallback(fn) {
        const idx = callbacks.push(fn);
        return { ptr: idx, close() {} };
      },
    };

    const driver = createLibPipeWireDriver(() => adapter);
    const handle = driver.openStream(999, 42);
    const frame = await handle.grabFrame(500);
    // Must have skipped staleOldBuf, badMaxSizeBuf, corruptedBuf, and olderFreshBuf -> got newestFreshBuf!
    expect(Array.from(frame.rgba)).toEqual([99, 88, 77, 255]);
    expect(requeued).toEqual([
      staleOldBuf,
      badMaxSizeBuf,
      corruptedBuf,
      olderFreshBuf,
      newestFreshBuf,
    ]);
    handle.close();
  });
});
