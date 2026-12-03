/**
 * SEC-05: per-connection rate limits. A peer that has authenticated can still flood the
 * Hub with cheap, valid frames (pings, notifications, fast requests) that the in-flight
 * cap never sees, because each one finishes at once. The token bucket in `connection.ts`
 * answers requests over the limit with `RateLimited`, drops notifications, and closes a
 * peer that keeps going for another burst.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { HubServer } from "@bokybot/hub";
import { startTestHub, TestSocket } from "@bokybot/hub/testing";
import { ErrorCode } from "@bokybot/protocol";

let hub: HubServer | undefined;
afterEach(async () => {
  await hub?.stop();
  hub = undefined;
});

const wsUrl = (h: HubServer) => `ws://127.0.0.1:${h.port}/ws/client`;
const ping = (id: number) =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "ping", params: { t: 0 } });

describe("SEC-05 rate limits", () => {
  test("requests past the burst are answered RateLimited, and the peer is not cut off for a short overrun", async () => {
    hub = await startTestHub({ ws: { clientFramesPerSecond: 5 } });
    const { socket } = await TestSocket.client(wsUrl(hub));
    const burst = 10;
    for (let i = 0; i < burst + 3; i++) socket.send(ping(1000 + i));
    const codes: (number | "ok")[] = [];
    for (let i = 0; i < burst + 3; i++) {
      const frame = JSON.parse(await socket.nextText()) as {
        error?: { code: number };
      };
      codes.push(frame.error ? frame.error.code : "ok");
    }
    // The handshake used two frames of the burst; the rest of it is served.
    const limited = codes.filter((c) => c === ErrorCode.RateLimited).length;
    expect(limited).toBeGreaterThanOrEqual(3);
    expect(codes.slice(0, burst - 2).every((c) => c === "ok")).toBe(true);
    expect(socket.closeInfo).toBeUndefined();
  });

  test("a peer that keeps flooding past another burst is closed with a policy code", async () => {
    hub = await startTestHub({ ws: { clientFramesPerSecond: 5 } });
    const { socket } = await TestSocket.client(wsUrl(hub));
    for (let i = 0; i < 100; i++) socket.send(ping(2000 + i));
    const closed = await socket.closed(3000);
    expect(closed.code).toBe(1008);
  });

  test("a well-behaved client under the limit is never refused", async () => {
    hub = await startTestHub({ ws: { clientFramesPerSecond: 50 } });
    const { socket } = await TestSocket.client(wsUrl(hub));
    for (let i = 0; i < 20; i++) {
      socket.send(ping(3000 + i));
      const frame = JSON.parse(await socket.nextText()) as { error?: unknown };
      expect(frame.error).toBeUndefined();
    }
  });
});
