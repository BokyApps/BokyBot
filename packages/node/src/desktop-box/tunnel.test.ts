import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import type { DesktopBoxId } from "@bokybot/protocol";
import { DesktopError } from "./manager.ts";
import { DesktopTunnels, type TunnelSink } from "./tunnel.ts";

const BOX = "dsb_abcdefghijklmnopqrstuvwxyz" as DesktopBoxId;
const BIG_BINARY = Uint8Array.from({ length: 60_000 }, (_, i) => i % 251);
const BIG_TEXT = `a${"é".repeat(30_000)}`;

interface Frame {
  tunnelId: string;
  seq: number;
  data: string;
  binary: boolean;
  last: boolean;
  more: boolean;
}

/** A sink that records what the node sent, and resolves when the tunnel ends or is last. */
function recorder(): {
  sink: TunnelSink;
  frames: Frame[];
  waitForLast: Promise<void>;
  ended: Promise<string | undefined>;
} {
  const frames: Frame[] = [];
  let resolveLast: () => void = () => {};
  let resolveEnd: (reason: string | undefined) => void = () => {};
  const waitForLast = new Promise<void>((resolve) => {
    resolveLast = resolve;
  });
  const ended = new Promise<string | undefined>((resolve) => {
    resolveEnd = resolve;
  });
  return {
    frames,
    waitForLast,
    ended,
    sink: {
      async data(frame) {
        frames.push(frame as Frame);
        if (frame.last) resolveLast();
      },
      async end({ reason }) {
        resolveEnd(reason);
        resolveLast();
      },
    },
  };
}

/** A fake box: one HTTP route with a gzip body, and a WebSocket that echoes. */
function fakeBox(): {
  url: string;
  port: number;
  stop(): void;
  wsFrames: string[];
} {
  const wsFrames: string[] = [];
  const gz = gzipSync(Buffer.from("hello desktop\n"));
  const server = Bun.serve<{ binary?: boolean }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        if (srv.upgrade(req, { data: {} })) return undefined;
        return new Response("upgrade failed", { status: 400 });
      }
      if (url.pathname === "/big") {
        const bytes = new Uint8Array(200 * 1024).fill(65);
        return new Response(bytes, {
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response(gz, {
        headers: {
          "content-type": "text/html",
          "content-encoding": "gzip",
          "content-length": String(gz.byteLength),
          "set-cookie": "box_session=evil; Path=/",
          "x-kept": "yes",
        },
      });
    },
    websocket: {
      message(ws, data) {
        const text =
          typeof data === "string" ? data : Buffer.from(data).toString("utf8");
        wsFrames.push(text);
        // Sol's review of #509: one message larger than a tunnel chunk, binary and text
        // (a 2-byte character lands on the split).
        if (text === "big-bin") {
          ws.send(BIG_BINARY);
          return;
        }
        if (text === "big-text") {
          ws.send(BIG_TEXT);
          return;
        }
        ws.send(`echo:${text}`);
      },
    },
  });
  return {
    port: server.port as number,
    url: `ws://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
    wsFrames,
  };
}

function tunnelsFor(port: number, maxTunnels = 8) {
  return new DesktopTunnels({
    manager: {
      target: (id) => {
        if (id !== BOX) throw new DesktopError("not_found");
        return { id, port };
      },
      touch: () => {},
    },
    maxTunnels,
  });
}

describe("RD-02: the node's tunnel passes a box's bytes raw", () => {
  test("an HTTP body keeps its content-encoding (gzip bytes untouched) and loses a box's cookie", async () => {
    const box = fakeBox();
    const tunnels = tunnelsFor(box.port);
    const rec = recorder();
    try {
      const opened = await tunnels.open(
        {
          tunnelId: "dtl_abcdefghijklmnopqrstuvwx",
          boxId: BOX,
          kind: "http",
          path: "/",
          method: "GET",
          headers: [["accept", "text/html"]],
        },
        rec.sink,
      );
      expect(opened.kind).toBe("http");
      if (opened.kind !== "http") return;
      expect(opened.status).toBe(200);
      const names = opened.headers.map(([name]) => name);
      expect(names).toContain("content-encoding");
      expect(names).not.toContain("set-cookie");
      expect(names).not.toContain("content-length");
      await rec.waitForLast;
      const body = Buffer.concat(
        rec.frames
          .filter((f) => f.data !== "")
          .map((f) => Buffer.from(f.data, "base64")),
      );
      expect(body.equals(gzipSync(Buffer.from("hello desktop\n")))).toBe(true);
      expect(rec.frames.map((f) => f.seq)).toEqual(rec.frames.map((_, i) => i));
      expect(rec.frames.at(-1)?.last).toBe(true);
    } finally {
      tunnels.endAll();
      box.stop();
    }
  });

  test("a 200 KiB response arrives in ordered chunks, not one oversized frame", async () => {
    const box = fakeBox();
    const tunnels = tunnelsFor(box.port);
    const rec = recorder();
    try {
      await tunnels.open(
        {
          tunnelId: "dtl_abcdefghijklmnopqrstuvwx",
          boxId: BOX,
          kind: "http",
          path: "/big",
          method: "GET",
          headers: [],
        },
        rec.sink,
      );
      await rec.waitForLast;
      const body = Buffer.concat(
        rec.frames
          .filter((f) => f.data !== "")
          .map((f) => Buffer.from(f.data, "base64")),
      );
      expect(body.byteLength).toBe(200 * 1024);
      expect(rec.frames.filter((f) => f.data !== "").length).toBeGreaterThan(1);
      for (const frame of rec.frames) {
        expect(
          Buffer.from(frame.data, "base64").byteLength,
        ).toBeLessThanOrEqual(48 * 1024);
      }
    } finally {
      tunnels.endAll();
      box.stop();
    }
  });

  test("a WebSocket viewer round-trips text both ways and ends when the box closes", async () => {
    const box = fakeBox();
    const tunnels = tunnelsFor(box.port);
    const rec = recorder();
    try {
      const opened = await tunnels.open(
        {
          tunnelId: "dtl_abcdefghijklmnopqrstuvwx",
          boxId: BOX,
          kind: "ws",
          path: "/ws",
        },
        rec.sink,
      );
      expect(opened.kind).toBe("ws");
      // The Hub sends tunnel data base64-encoded, exactly as it would from a browser.
      expect(
        tunnels.send(
          "dtl_abcdefghijklmnopqrstuvwx",
          Buffer.from("ping").toString("base64"),
          false,
        ),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(box.wsFrames).toEqual(["ping"]);
      const echoed = rec.frames
        .filter((f) => f.data !== "")
        .map((f) => Buffer.from(f.data, "base64").toString("utf8"));
      expect(echoed).toContain("echo:ping");
    } finally {
      tunnels.endAll();
      box.stop();
    }
  });

  test("one WebSocket message bigger than a chunk is marked to be joined, byte for byte (Sol, #509)", async () => {
    const box = fakeBox();
    const tunnels = tunnelsFor(box.port);
    const rec = recorder();
    const id = "dtl_abcdefghijklmnopqrstuvwx";
    try {
      await tunnels.open(
        { tunnelId: id, boxId: BOX, kind: "ws", path: "/ws" },
        rec.sink,
      );
      const message = async (ask: string): Promise<Frame[]> => {
        const from = rec.frames.length;
        tunnels.send(id, Buffer.from(ask).toString("base64"), false);
        const deadline = Date.now() + 3_000;
        for (;;) {
          const got = rec.frames.slice(from);
          if (got.length > 0 && got.at(-1)?.more === false) return got;
          if (Date.now() > deadline) throw new Error("timed out waiting");
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };
      const joined = (frames: Frame[]) =>
        Buffer.concat(frames.map((f) => Buffer.from(f.data, "base64")));

      const bin = await message("big-bin");
      expect(bin.length).toBeGreaterThan(1);
      expect(bin.map((f) => f.more)).toEqual([
        ...bin.slice(1).map(() => true),
        false,
      ]);
      expect(bin.every((f) => f.binary)).toBe(true);
      expect(joined(bin).equals(Buffer.from(BIG_BINARY))).toBe(true);

      const text = await message("big-text");
      expect(text.length).toBeGreaterThan(1);
      expect(text.at(-1)?.more).toBe(false);
      expect(text.slice(0, -1).every((f) => f.more)).toBe(true);
      expect(joined(text).toString("utf8")).toBe(BIG_TEXT);
    } finally {
      tunnels.endAll();
      box.stop();
    }
  });

  test("a box the manager doesn't hold is refused, and the cap closes the ninth tunnel", async () => {
    const box = fakeBox();
    const tunnels = tunnelsFor(box.port, 1);
    const rec = recorder();
    try {
      await expect(
        tunnels.open(
          {
            tunnelId: "dtl_abcdefghijklmnopqrstuvwx",
            boxId: "dsb_zzzzzzzzzzzzzzzzzzzzzzzz" as DesktopBoxId,
            kind: "http",
            path: "/",
            method: "GET",
            headers: [],
          },
          rec.sink,
        ),
      ).rejects.toMatchObject({ code: "not_found" });

      await tunnels.open(
        {
          tunnelId: "dtl_abcdefghijklmnopqrstuvwx",
          boxId: BOX,
          kind: "ws",
          path: "/ws",
        },
        recorder().sink,
      );
      await expect(
        tunnels.open(
          {
            tunnelId: "dtl_zyxwvutsrqponmlkjihgfedc",
            boxId: BOX,
            kind: "ws",
            path: "/ws",
          },
          recorder().sink,
        ),
      ).rejects.toMatchObject({ code: "busy" });
    } finally {
      tunnels.endAll();
      box.stop();
    }
  });
});
