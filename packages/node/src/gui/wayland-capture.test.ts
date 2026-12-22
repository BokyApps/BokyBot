import { describe, expect, test } from "bun:test";
import {
  normalizeShmPixelsToRgba,
  WaylandScreencopyCapture,
  type WaylandShmBuffer,
  WL_SHM_FORMAT_ABGR8888,
  WL_SHM_FORMAT_ARGB8888,
  WL_SHM_FORMAT_XBGR8888,
  WL_SHM_FORMAT_XRGB8888,
} from "./wayland-capture.ts";
import {
  decodeWaylandMessages,
  encodeWaylandMessage,
  type WaylandTransport,
} from "./wayland-input.ts";

interface FakeCompositorOptions {
  protocol: "ext" | "wlr" | "both" | "none";
  wlrVersion?: number;
  width?: number;
  height?: number;
  format?: number;
  yInvert?: boolean;
  transform?: number;
  outputName?: string;
  fillFrame?: (buf: Uint8Array, call: number, w: number, h: number) => void;
  resizeOnSecondCall?: { width: number; height: number };
  resizeEvery?: { interval: number; alt: { width: number; height: number } };
  extFailOnceReason?: number;
  extFailFatalError?: boolean;
  disconnectOnCaptureCall?: number;
}

function createFakeWaylandCompositor(opts: FakeCompositorOptions) {
  const shmBuffers = new Map<number, { data: Uint8Array; closed: boolean }>();
  const allocatedBuffers: Array<{ fd: number; size: number; closed: boolean }> =
    [];
  let nextFd = 100;
  let captureCount = 0;
  let extCaptureCount = 0;
  let wlrCaptureCount = 0;
  let destroyedBuffers = 0;
  let destroyedPools = 0;
  let transportClosed = false;
  let connectCount = 0;
  let maxAllocatedId = 0;
  let deletedIdCount = 0;
  let extSrcMgrBoundCount = 0;
  let wlrCopyMgrBoundCount = 0;
  const protocolViolations: string[] = [];

  const width0 = opts.width ?? 4;
  const height0 = opts.height ?? 3;
  const format = opts.format ?? WL_SHM_FORMAT_XRGB8888;
  const wlrVersion = opts.wlrVersion ?? 3;

  const currentDims = () => {
    if (
      opts.resizeEvery !== undefined &&
      captureCount > 0 &&
      Math.floor((captureCount - 1) / opts.resizeEvery.interval) % 2 === 1
    ) {
      return opts.resizeEvery.alt;
    }
    if (captureCount >= 2 && opts.resizeOnSecondCall !== undefined) {
      return opts.resizeOnSecondCall;
    }
    return { width: width0, height: height0 };
  };

  const allocateShm = (size: number): WaylandShmBuffer => {
    const fd = nextFd++;
    const data = new Uint8Array(size);
    const rec = { data, closed: false };
    shmBuffers.set(fd, rec);
    const meta = { fd, size, closed: false };
    allocatedBuffers.push(meta);
    return {
      fd,
      size,
      readBytes: () => data,
      close: () => {
        rec.closed = true;
        meta.closed = true;
      },
    };
  };

  const createTransport = (): WaylandTransport => {
    connectCount += 1;
    const rxQueue: Uint8Array[] = [];
    let registryId = 0;
    let shmId = 0;
    const poolToFd = new Map<number, number>();
    const bufToFd = new Map<number, number>();
    let outputId = 0;
    let extSrcMgrId = 0;
    let extCopyMgrId = 0;
    let wlrCopyMgrId = 0;
    const extSources = new Set<number>();
    const sessions = new Map<number, { width: number; height: number }>();
    const extFrames = new Map<number, { sessionId: number; bufId?: number }>();
    const wlrFrames = new Set<number>();

    // Enforce libwayland-server contiguous new_id allocation rules!
    let nextExpectedId = 2;
    const liveIds = new Set<number>([1]);
    const freeIds = new Set<number>();
    let fatalErrorSent = false;

    const pushReply = (...msgs: Uint8Array[]) => {
      for (const m of msgs) rxQueue.push(m);
    };

    const failProtocol = (objId: number, code: number, message: string) => {
      protocolViolations.push(message);
      fatalErrorSent = true;
      pushReply(
        encodeWaylandMessage(1, 0, [
          { kind: "u32", value: objId },
          { kind: "u32", value: code },
          { kind: "string", value: message },
        ]),
      );
    };

    const allocateServerId = (
      parentId: number,
      newId: number,
      what: string,
    ): boolean => {
      if (fatalErrorSent) return false;
      if (newId < 2 || liveIds.has(newId)) {
        failProtocol(
          parentId,
          1,
          `invalid or duplicate new_id ${newId} for ${what}`,
        );
        return false;
      }
      if (freeIds.has(newId)) {
        freeIds.delete(newId);
        liveIds.add(newId);
      } else if (newId === nextExpectedId) {
        nextExpectedId += 1;
        liveIds.add(newId);
      } else {
        failProtocol(
          parentId,
          1,
          `out-of-order new_id ${newId} (expected ${nextExpectedId}) for ${what}`,
        );
        return false;
      }
      if (newId > maxAllocatedId) maxAllocatedId = newId;
      return true;
    };

    const deleteServerId = (id: number) => {
      if (!liveIds.delete(id)) return;
      freeIds.add(id);
      deletedIdCount += 1;
      pushReply(encodeWaylandMessage(1, 1, [{ kind: "u32", value: id }]));
    };

    let closedThis = false;

    return {
      send(bytes, _keymap, fdToSend) {
        if (closedThis) {
          throw new Error("socket closed");
        }
        const { messages } = decodeWaylandMessages(bytes);
        for (const msg of messages) {
          if (fatalErrorSent) return;
          const view = new DataView(
            msg.payload.buffer,
            msg.payload.byteOffset,
            msg.payload.byteLength,
          );
          // wl_display.get_registry
          if (msg.objectId === 1 && msg.opcode === 1) {
            const newId = view.getUint32(0, true);
            if (!allocateServerId(1, newId, "wl_registry")) return;
            registryId = newId;
            pushReply(
              encodeWaylandMessage(registryId, 0, [
                { kind: "u32", value: 1 },
                { kind: "string", value: "wl_shm" },
                { kind: "u32", value: 1 },
              ]),
              encodeWaylandMessage(registryId, 0, [
                { kind: "u32", value: 2 },
                { kind: "string", value: "wl_output" },
                { kind: "u32", value: 4 },
              ]),
            );
            if (opts.protocol === "ext" || opts.protocol === "both") {
              pushReply(
                encodeWaylandMessage(registryId, 0, [
                  { kind: "u32", value: 3 },
                  {
                    kind: "string",
                    value: "ext_output_image_capture_source_manager_v1",
                  },
                  { kind: "u32", value: 1 },
                ]),
                encodeWaylandMessage(registryId, 0, [
                  { kind: "u32", value: 4 },
                  {
                    kind: "string",
                    value: "ext_image_copy_capture_manager_v1",
                  },
                  { kind: "u32", value: 1 },
                ]),
              );
            }
            if (opts.protocol === "wlr" || opts.protocol === "both") {
              pushReply(
                encodeWaylandMessage(registryId, 0, [
                  { kind: "u32", value: 5 },
                  { kind: "string", value: "zwlr_screencopy_manager_v1" },
                  { kind: "u32", value: wlrVersion },
                ]),
              );
            }
            continue;
          }
          // wl_display.sync
          if (msg.objectId === 1 && msg.opcode === 0) {
            const cbId = view.getUint32(0, true);
            if (!allocateServerId(1, cbId, "wl_callback")) return;
            pushReply(
              encodeWaylandMessage(cbId, 0, [{ kind: "u32", value: 1 }]),
            );
            deleteServerId(cbId);
            continue;
          }
          // wl_registry.bind
          if (msg.objectId === registryId && msg.opcode === 0) {
            const name = view.getUint32(0, true);
            const strLen = view.getUint32(4, true);
            const padded = (strLen + 3) & ~3;
            const newId = view.getUint32(8 + padded + 4, true);
            if (!allocateServerId(registryId, newId, `global_${name}`)) return;
            if (name === 1) shmId = newId;
            else if (name === 2) {
              outputId = newId;
              pushReply(
                encodeWaylandMessage(outputId, 0, [
                  { kind: "i32", value: 0 },
                  { kind: "i32", value: 0 },
                  { kind: "i32", value: 300 },
                  { kind: "i32", value: 200 },
                  { kind: "i32", value: 0 },
                  { kind: "string", value: "Fake" },
                  { kind: "string", value: "Display" },
                  { kind: "i32", value: opts.transform ?? 0 },
                ]),
                encodeWaylandMessage(outputId, 1, [
                  { kind: "u32", value: 1 },
                  { kind: "i32", value: width0 },
                  { kind: "i32", value: height0 },
                  { kind: "i32", value: 60000 },
                ]),
                encodeWaylandMessage(outputId, 4, [
                  { kind: "string", value: opts.outputName ?? "eDP-1" },
                ]),
                encodeWaylandMessage(outputId, 2, []),
              );
            } else if (name === 3) {
              extSrcMgrId = newId;
              extSrcMgrBoundCount += 1;
            } else if (name === 4) {
              extCopyMgrId = newId;
            } else if (name === 5) {
              wlrCopyMgrId = newId;
              wlrCopyMgrBoundCount += 1;
            }
            continue;
          }
          // wl_shm.create_pool
          if (msg.objectId === shmId && msg.opcode === 0) {
            const poolId = view.getUint32(0, true);
            if (!allocateServerId(shmId, poolId, "wl_shm_pool")) return;
            if (fdToSend !== undefined) poolToFd.set(poolId, fdToSend);
            continue;
          }
          // wl_shm_pool.create_buffer / destroy
          if (poolToFd.has(msg.objectId)) {
            if (msg.opcode === 0) {
              const bufId = view.getUint32(0, true);
              if (!allocateServerId(msg.objectId, bufId, "wl_buffer")) return;
              const fd = poolToFd.get(msg.objectId);
              if (fd !== undefined) bufToFd.set(bufId, fd);
            } else if (msg.opcode === 1) {
              destroyedPools += 1;
              poolToFd.delete(msg.objectId);
              deleteServerId(msg.objectId);
            }
            continue;
          }
          if (bufToFd.has(msg.objectId) && msg.opcode === 0) {
            destroyedBuffers += 1;
            bufToFd.delete(msg.objectId);
            deleteServerId(msg.objectId);
            continue;
          }
          // ext_output_image_capture_source_manager_v1.create_source
          if (msg.objectId === extSrcMgrId && msg.opcode === 0) {
            const sourceId = view.getUint32(0, true);
            if (!allocateServerId(extSrcMgrId, sourceId, "ext_source")) return;
            extSources.add(sourceId);
            continue;
          }
          if (extSources.has(msg.objectId) && msg.opcode === 0) {
            extSources.delete(msg.objectId);
            deleteServerId(msg.objectId);
            continue;
          }
          // ext_image_copy_capture_manager_v1.create_session
          if (msg.objectId === extCopyMgrId && msg.opcode === 0) {
            captureCount += 1;
            extCaptureCount += 1;
            if (
              opts.disconnectOnCaptureCall !== undefined &&
              captureCount === opts.disconnectOnCaptureCall
            ) {
              closedThis = true;
              throw new Error("compositor disconnected transiently");
            }
            const sessionId = view.getUint32(0, true);
            if (!allocateServerId(extCopyMgrId, sessionId, "ext_session")) {
              return;
            }
            if (opts.extFailFatalError) {
              failProtocol(sessionId, 7, "compositor ext capture rejected");
              return;
            }
            const dims = currentDims();
            sessions.set(sessionId, dims);
            pushReply(
              encodeWaylandMessage(sessionId, 0, [
                { kind: "u32", value: dims.width },
                { kind: "u32", value: dims.height },
              ]),
              encodeWaylandMessage(sessionId, 1, [
                { kind: "u32", value: format },
              ]),
              encodeWaylandMessage(sessionId, 4, []),
            );
            continue;
          }
          // ext session requests
          if (sessions.has(msg.objectId)) {
            if (msg.opcode === 0) {
              const frameId = view.getUint32(0, true);
              if (!allocateServerId(msg.objectId, frameId, "ext_frame")) return;
              extFrames.set(frameId, { sessionId: msg.objectId });
            } else if (msg.opcode === 1) {
              sessions.delete(msg.objectId);
              deleteServerId(msg.objectId);
            }
            continue;
          }
          // ext frame requests
          const extFrame = extFrames.get(msg.objectId);
          if (extFrame !== undefined) {
            if (msg.opcode === 1) {
              extFrame.bufId = view.getUint32(0, true);
            } else if (msg.opcode === 3) {
              if (
                opts.extFailOnceReason !== undefined &&
                extCaptureCount === 1
              ) {
                pushReply(
                  encodeWaylandMessage(msg.objectId, 4, [
                    { kind: "u32", value: opts.extFailOnceReason },
                  ]),
                );
                continue;
              }
              const fd =
                extFrame.bufId !== undefined
                  ? bufToFd.get(extFrame.bufId)
                  : undefined;
              const shm = fd !== undefined ? shmBuffers.get(fd) : undefined;
              const dims = sessions.get(extFrame.sessionId) ?? {
                width: width0,
                height: height0,
              };
              if (shm !== undefined) {
                opts.fillFrame?.(
                  shm.data,
                  captureCount,
                  dims.width,
                  dims.height,
                );
              }
              pushReply(
                encodeWaylandMessage(msg.objectId, 0, [
                  { kind: "u32", value: opts.transform ?? 0 },
                ]),
                encodeWaylandMessage(msg.objectId, 3, []),
              );
            } else if (msg.opcode === 0) {
              extFrames.delete(msg.objectId);
              deleteServerId(msg.objectId);
            }
            continue;
          }
          // zwlr_screencopy_manager_v1.capture_output
          if (msg.objectId === wlrCopyMgrId && msg.opcode === 0) {
            captureCount += 1;
            wlrCaptureCount += 1;
            if (
              opts.disconnectOnCaptureCall !== undefined &&
              captureCount === opts.disconnectOnCaptureCall
            ) {
              closedThis = true;
              throw new Error("compositor disconnected transiently");
            }
            const frameId = view.getUint32(0, true);
            if (!allocateServerId(wlrCopyMgrId, frameId, "wlr_frame")) return;
            wlrFrames.add(frameId);
            const dims = currentDims();
            pushReply(
              encodeWaylandMessage(frameId, 0, [
                { kind: "u32", value: format },
                { kind: "u32", value: dims.width },
                { kind: "u32", value: dims.height },
                { kind: "u32", value: dims.width * 4 },
              ]),
              encodeWaylandMessage(frameId, 1, [
                { kind: "u32", value: opts.yInvert ? 1 : 0 },
              ]),
            );
            if (wlrVersion >= 3) {
              pushReply(encodeWaylandMessage(frameId, 6, []));
            }
            continue;
          }
          // wlr frame requests
          if (wlrFrames.has(msg.objectId)) {
            if (msg.opcode === 0) {
              const bufId = view.getUint32(0, true);
              const fd = bufToFd.get(bufId);
              const shm = fd !== undefined ? shmBuffers.get(fd) : undefined;
              const dims = currentDims();
              if (shm !== undefined) {
                opts.fillFrame?.(
                  shm.data,
                  captureCount,
                  dims.width,
                  dims.height,
                );
              }
              pushReply(
                encodeWaylandMessage(msg.objectId, 2, [
                  { kind: "u32", value: 0 },
                  { kind: "u32", value: 1 },
                  { kind: "u32", value: 0 },
                ]),
              );
            } else if (msg.opcode === 1) {
              wlrFrames.delete(msg.objectId);
              deleteServerId(msg.objectId);
            }
          }
        }
      },
      async recv() {
        const next = rxQueue.shift();
        if (next === undefined) {
          throw new Error("no queued compositor replies");
        }
        return next;
      },
      close() {
        closedThis = true;
        transportClosed = true;
      },
    };
  };

  let defaultTransport: WaylandTransport | undefined;

  return {
    get transport() {
      defaultTransport ??= createTransport();
      return defaultTransport;
    },
    connect: () => createTransport(),
    allocateShm,
    allocatedBuffers,
    shmBuffers,
    get destroyedBuffers() {
      return destroyedBuffers;
    },
    get destroyedPools() {
      return destroyedPools;
    },
    get transportClosed() {
      return transportClosed;
    },
    get connectCount() {
      return connectCount;
    },
    get extCaptureCount() {
      return extCaptureCount;
    },
    get wlrCaptureCount() {
      return wlrCaptureCount;
    },
    get extSrcMgrBound() {
      return extSrcMgrBoundCount > 0;
    },
    get wlrCopyMgrBound() {
      return wlrCopyMgrBoundCount > 0;
    },
    get maxAllocatedId() {
      return maxAllocatedId;
    },
    get deletedIdCount() {
      return deletedIdCount;
    },
    get protocolViolations() {
      return protocolViolations;
    },
  };
}

describe("wayland-capture pixel formats and transforms", () => {
  test("converts XRGB8888, ARGB8888, XBGR8888, and ABGR8888 accurately", () => {
    // 1x1 pixel with R=0x11, G=0x22, B=0x33, A=0x80
    expect(
      normalizeShmPixelsToRgba(
        Uint8Array.of(0x33, 0x22, 0x11, 0x00),
        1,
        1,
        4,
        WL_SHM_FORMAT_XRGB8888,
      ).rgba,
    ).toEqual(Uint8Array.of(0x11, 0x22, 0x33, 0xff));

    expect(
      normalizeShmPixelsToRgba(
        Uint8Array.of(0x33, 0x22, 0x11, 0x80),
        1,
        1,
        4,
        WL_SHM_FORMAT_ARGB8888,
      ).rgba,
    ).toEqual(Uint8Array.of(0x11, 0x22, 0x33, 0x80));

    expect(
      normalizeShmPixelsToRgba(
        Uint8Array.of(0x11, 0x22, 0x33, 0x00),
        1,
        1,
        4,
        WL_SHM_FORMAT_XBGR8888,
      ).rgba,
    ).toEqual(Uint8Array.of(0x11, 0x22, 0x33, 0xff));

    expect(
      normalizeShmPixelsToRgba(
        Uint8Array.of(0x11, 0x22, 0x33, 0x80),
        1,
        1,
        4,
        WL_SHM_FORMAT_ABGR8888,
      ).rgba,
    ).toEqual(Uint8Array.of(0x11, 0x22, 0x33, 0x80));
  });

  test("applies Y_INVERT and 90/180/270/flipped transforms cleanly", () => {
    // 2x1 XBGR buffer: left pixel=(10,0,0,255), right pixel=(20,0,0,255)
    const buf2x1 = Uint8Array.of(10, 0, 0, 255, 20, 0, 0, 255);
    const rot90 = normalizeShmPixelsToRgba(
      buf2x1,
      2,
      1,
      8,
      WL_SHM_FORMAT_ABGR8888,
      { transform: 1 },
    );
    expect(rot90.width).toBe(1);
    expect(rot90.height).toBe(2);
    expect(rot90.rgba[0]).toBe(10);
    expect(rot90.rgba[4]).toBe(20);

    const rot180 = normalizeShmPixelsToRgba(
      buf2x1,
      2,
      1,
      8,
      WL_SHM_FORMAT_ABGR8888,
      { transform: 2 },
    );
    expect(rot180.rgba[0]).toBe(20);
    expect(rot180.rgba[4]).toBe(10);

    // 1x2 buffer with Y_INVERT swaps row 0 and row 1
    const buf1x2 = Uint8Array.of(10, 0, 0, 255, 20, 0, 0, 255);
    const inverted = normalizeShmPixelsToRgba(
      buf1x2,
      1,
      2,
      4,
      WL_SHM_FORMAT_ABGR8888,
      { yInvert: true },
    );
    expect(inverted.rgba[0]).toBe(20);
    expect(inverted.rgba[4]).toBe(10);
  });
});

describe("WaylandScreencopyCapture wire protocols", () => {
  test("captures via ext-image-copy-capture-v1, reuses SHM pool, and cleans up on resize and close", async () => {
    const fake = createFakeWaylandCompositor({
      protocol: "ext",
      width: 2,
      height: 2,
      format: WL_SHM_FORMAT_XRGB8888,
      outputName: "eDP-1",
      resizeOnSecondCall: { width: 3, height: 2 },
      fillFrame(buf, call) {
        // Fill B,G,R,X -> R = call * 50, G = 100, B = 200
        for (let i = 0; i < buf.byteLength; i += 4) {
          buf[i] = 200;
          buf[i + 1] = 100;
          buf[i + 2] = call * 50;
          buf[i + 3] = 0;
        }
      },
    });
    const cap = new WaylandScreencopyCapture({
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      connect: () => fake.transport,
      allocateShm: fake.allocateShm,
    });

    const f1 = await cap.capture("eDP-1");
    expect(f1.width).toBe(2);
    expect(f1.height).toBe(2);
    expect(f1.display).toBe("eDP-1");
    expect(Array.from(f1.rgba.subarray(0, 4))).toEqual([50, 100, 200, 255]);
    expect(fake.allocatedBuffers).toHaveLength(1);
    expect(fake.allocatedBuffers[0]?.closed).toBe(false);

    // Second call resizes -> old SHM pool must be destroyed & closed before new allocation.
    const f2 = await cap.capture("eDP-1");
    expect(f2.width).toBe(3);
    expect(f2.height).toBe(2);
    expect(Array.from(f2.rgba.subarray(0, 4))).toEqual([100, 100, 200, 255]);
    expect(fake.allocatedBuffers).toHaveLength(2);
    expect(fake.allocatedBuffers[0]?.closed).toBe(true);
    expect(fake.destroyedPools).toBe(1);
    expect(fake.destroyedBuffers).toBe(1);

    // Close tears down active pool + transport cleanly.
    cap.close();
    expect(fake.allocatedBuffers[1]?.closed).toBe(true);
    expect(fake.transportClosed).toBe(true);
  });

  test("falls back to wlr-screencopy-unstable-v1 and honors Y_INVERT flag", async () => {
    const fake = createFakeWaylandCompositor({
      protocol: "wlr",
      wlrVersion: 3,
      width: 1,
      height: 2,
      format: WL_SHM_FORMAT_XBGR8888,
      yInvert: true,
      outputName: "DP-1",
      fillFrame(buf) {
        // Row 0 = red (255,0,0), Row 1 = blue (0,0,255) -> Y_INVERT flips to Row 0 = blue
        buf.set([255, 0, 0, 0, 0, 0, 255, 0], 0);
      },
    });
    const cap = new WaylandScreencopyCapture({
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      connect: () => fake.transport,
      allocateShm: fake.allocateShm,
    });

    const f1 = await cap.capture("DP-1");
    expect(f1.width).toBe(1);
    expect(f1.height).toBe(2);
    expect(Array.from(f1.rgba.subarray(0, 4))).toEqual([0, 0, 255, 255]);
    expect(Array.from(f1.rgba.subarray(4, 8))).toEqual([255, 0, 0, 255]);

    // Repeat capture reuses the same SHM buffer without reallocating.
    await cap.capture("DP-1");
    expect(fake.allocatedBuffers).toHaveLength(1);

    cap.close();
    expect(fake.allocatedBuffers[0]?.closed).toBe(true);
  });

  test("refuses cleanly with no_backend when compositor exposes no screencopy protocol", async () => {
    const fake = createFakeWaylandCompositor({ protocol: "none" });
    const cap = new WaylandScreencopyCapture({
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      connect: () => fake.transport,
      allocateShm: fake.allocateShm,
    });
    await expect(cap.capture()).rejects.toMatchObject({ code: "no_backend" });
    expect(fake.transportClosed).toBe(true);
  });

  test("refuses unknown display with display_not_found", async () => {
    const fake = createFakeWaylandCompositor({
      protocol: "ext",
      outputName: "eDP-1",
    });
    const cap = new WaylandScreencopyCapture({
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      connect: () => fake.transport,
      allocateShm: fake.allocateShm,
    });
    await expect(cap.capture("HDMI-9")).rejects.toMatchObject({
      code: "display_not_found",
    });
    cap.close();
  });

  test("matches 0-based output index display='0', zeroes SHM bytes after capture, and never destroys uncreated ext frame on early stop", async () => {
    const fake = createFakeWaylandCompositor({
      protocol: "ext",
      outputName: "eDP-1",
      width: 2,
      height: 2,
      fillFrame(buf) {
        buf.fill(0x7f);
      },
    });
    const cap = new WaylandScreencopyCapture({
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      connect: () => fake.transport,
      allocateShm: fake.allocateShm,
    });

    // KDE/GNOME passes 0-based display id "0" even when wl_output.name is "eDP-1"
    const shot = await cap.capture("0");
    expect(shot.width).toBe(2);
    expect(shot.height).toBe(2);
    expect(shot.display).toBe("eDP-1");
    // SHM buffer bytes must be zeroed immediately after copy.
    const firstFd = fake.allocatedBuffers[0]?.fd;
    expect(firstFd).toBeDefined();
    expect(
      fake.shmBuffers.get(firstFd as number)?.data.every((b) => b === 0),
    ).toBe(true);
    cap.close();

    // Verify finally does NOT send EXT_FRAME_DESTROY if session stopped before create_frame.
    const sentDestroyObjectIds: number[] = [];
    const createdSessionIds = new Set<number>();
    const createdSourceIds = new Set<number>();
    const rxQueue: Uint8Array[] = [];
    let registryId = 0;
    let extSrcMgrId = 0;
    let extCopyMgrId = 0;
    const stopTransport: WaylandTransport = {
      send(bytes) {
        const { messages } = decodeWaylandMessages(bytes);
        for (const msg of messages) {
          const view = new DataView(
            msg.payload.buffer,
            msg.payload.byteOffset,
            msg.payload.byteLength,
          );
          if (msg.objectId === 1 && msg.opcode === 1) {
            registryId = view.getUint32(0, true);
            rxQueue.push(
              encodeWaylandMessage(registryId, 0, [
                { kind: "u32", value: 1 },
                { kind: "string", value: "wl_shm" },
                { kind: "u32", value: 1 },
              ]),
              encodeWaylandMessage(registryId, 0, [
                { kind: "u32", value: 2 },
                { kind: "string", value: "wl_output" },
                { kind: "u32", value: 4 },
              ]),
              encodeWaylandMessage(registryId, 0, [
                { kind: "u32", value: 3 },
                {
                  kind: "string",
                  value: "ext_output_image_capture_source_manager_v1",
                },
                { kind: "u32", value: 1 },
              ]),
              encodeWaylandMessage(registryId, 0, [
                { kind: "u32", value: 4 },
                { kind: "string", value: "ext_image_copy_capture_manager_v1" },
                { kind: "u32", value: 1 },
              ]),
            );
          } else if (msg.objectId === 1 && msg.opcode === 0) {
            rxQueue.push(
              encodeWaylandMessage(view.getUint32(0, true), 0, [
                { kind: "u32", value: 1 },
              ]),
            );
          } else if (msg.objectId === registryId && msg.opcode === 0) {
            const name = view.getUint32(0, true);
            const ifaceLen = view.getUint32(4, true);
            const padded = (ifaceLen + 3) & ~3;
            const newId = view.getUint32(4 + 4 + padded + 4, true);
            if (name === 3) extSrcMgrId = newId;
            if (name === 4) extCopyMgrId = newId;
          } else if (msg.objectId === extSrcMgrId && msg.opcode === 0) {
            createdSourceIds.add(view.getUint32(0, true));
          } else if (msg.objectId === extCopyMgrId && msg.opcode === 0) {
            const sessionId = view.getUint32(0, true);
            createdSessionIds.add(sessionId);
            // Immediately send EXT_SESSION_EVENT_STOPPED (opcode 5) before create_frame!
            rxQueue.push(encodeWaylandMessage(sessionId, 5, []));
          } else if (
            !createdSessionIds.has(msg.objectId) &&
            !createdSourceIds.has(msg.objectId) &&
            msg.opcode === 0
          ) {
            sentDestroyObjectIds.push(msg.objectId);
          }
        }
      },
      async recv() {
        const next = rxQueue.shift();
        if (next === undefined) throw new Error("empty");
        return next;
      },
      close() {},
    };

    const capStopped = new WaylandScreencopyCapture({
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      connect: () => stopTransport,
      allocateShm: fake.allocateShm,
    });
    await expect(capStopped.capture()).rejects.toMatchObject({
      code: "no_consent",
    });
    // Must NOT have sent EXT_FRAME_DESTROY on an uncreated frameId!
    expect(sentDestroyObjectIds).toEqual([]);
    capStopped.close();
  });

  test("strict libwayland contiguous new_id rules pass and delete_id recycles IDs over 60 frames + resizes", async () => {
    const fake = createFakeWaylandCompositor({
      protocol: "ext",
      width: 2,
      height: 2,
      resizeEvery: { interval: 10, alt: { width: 3, height: 2 } },
      outputName: "eDP-1",
      fillFrame(buf, call) {
        buf.fill(call & 0xff);
      },
    });
    const cap = new WaylandScreencopyCapture({
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      connect: fake.connect,
      allocateShm: fake.allocateShm,
    });

    for (let i = 0; i < 60; i += 1) {
      const frame = await cap.capture("eDP-1");
      expect(frame.height).toBe(2);
      expect(frame.width === 2 || frame.width === 3).toBe(true);
    }

    expect(fake.protocolViolations).toEqual([]);
    expect(fake.deletedIdCount).toBeGreaterThan(150);
    // Strict ID recycling keeps max Wayland object ID bounded instead of growing linearly.
    expect(fake.maxAllocatedId).toBeLessThanOrEqual(25);
    expect(cap.hasNativeScreencopy).toBe(true);
    cap.close();
  });

  test("retries ext-image-copy-capture once on reason 1 (buffer_constraints) with a fresh session", async () => {
    const fake = createFakeWaylandCompositor({
      protocol: "ext",
      width: 2,
      height: 2,
      extFailOnceReason: 1,
      outputName: "eDP-1",
      fillFrame(buf) {
        buf.set([10, 20, 30, 0], 0);
      },
    });
    const cap = new WaylandScreencopyCapture({
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      connect: fake.connect,
      allocateShm: fake.allocateShm,
    });

    const shot = await cap.capture("eDP-1");
    expect(shot.width).toBe(2);
    expect(fake.extCaptureCount).toBe(2);
    expect(fake.protocolViolations).toEqual([]);
    cap.close();
  });

  test("binds both ext and wlr independently and falls back to wlr on a fresh socket when ext fails fatally", async () => {
    const fake = createFakeWaylandCompositor({
      protocol: "both",
      width: 2,
      height: 2,
      extFailFatalError: true,
      outputName: "eDP-1",
      fillFrame(buf) {
        buf.set([40, 80, 120, 0], 0);
      },
    });
    const cap = new WaylandScreencopyCapture({
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      connect: fake.connect,
      allocateShm: fake.allocateShm,
    });

    // First capture attempts ext -> fatal protocol error -> drops dead socket -> fresh socket -> wlr succeeds!
    const f1 = await cap.capture("eDP-1");
    expect(f1.width).toBe(2);
    expect(Array.from(f1.rgba.subarray(0, 4))).toEqual([120, 80, 40, 255]);
    expect(fake.extSrcMgrBound).toBe(true);
    expect(fake.wlrCopyMgrBound).toBe(true);
    expect(fake.connectCount).toBe(2);
    expect(fake.extCaptureCount).toBe(1);
    expect(fake.wlrCaptureCount).toBe(1);
    expect(cap.hasNativeScreencopy).toBe(true);

    // Subsequent capture stays on wlr on the existing fresh socket without touching ext again.
    const f2 = await cap.capture("eDP-1");
    expect(f2.width).toBe(2);
    expect(fake.connectCount).toBe(2);
    expect(fake.extCaptureCount).toBe(1);
    expect(fake.wlrCaptureCount).toBe(2);
    cap.close();
  });

  test("parses WL_DISPLAY_EVENT_ERROR (object, code, message) into GuiBackendError.detail", async () => {
    const fake = createFakeWaylandCompositor({
      protocol: "ext",
      extFailFatalError: true,
    });
    const cap = new WaylandScreencopyCapture({
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      connect: fake.connect,
      allocateShm: fake.allocateShm,
    });

    await expect(cap.capture()).rejects.toMatchObject({
      code: "no_backend",
      detail: expect.stringContaining(
        "code=7, message=compositor ext capture rejected",
      ),
    });
    cap.close();
  });

  test("reconnects once automatically when a previously working socket disconnects transiently", async () => {
    const fake = createFakeWaylandCompositor({
      protocol: "wlr",
      width: 2,
      height: 2,
      disconnectOnCaptureCall: 2,
      outputName: "eDP-1",
      fillFrame(buf, call) {
        buf.fill(call * 10);
      },
    });
    const cap = new WaylandScreencopyCapture({
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      connect: fake.connect,
      allocateShm: fake.allocateShm,
    });

    const f1 = await cap.capture("eDP-1");
    expect(f1.width).toBe(2);
    expect(fake.connectCount).toBe(1);

    // Capture 2 hits transient disconnect -> drops socket, reconnects once, and succeeds on call 3!
    const f2 = await cap.capture("eDP-1");
    expect(f2.width).toBe(2);
    expect(fake.connectCount).toBe(2);
    expect(fake.protocolViolations).toEqual([]);
    cap.close();
  });
});
