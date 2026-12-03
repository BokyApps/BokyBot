import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import {
  type CdpBridge,
  openCdpBridge,
  parseDevToolsActivePort,
} from "./cdp-bridge.ts";
import type { StreamProcess } from "./runtime.ts";

const WS_PATH = "/devtools/browser/0b7c7a43-9a31-4d8e-8f1b-3f1c0b2a9d11";

/** A stand-in for the forwarder: records what reached "the box", answers, then echoes. */
function fakeUpstream() {
  const received: Buffer[] = [];
  let started = 0;
  let killed = 0;
  const open = async (): Promise<StreamProcess> => {
    started += 1;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let resolveExit: () => void = () => {};
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    let answered = false;
    stdin.on("data", (chunk: Buffer) => {
      received.push(chunk);
      if (!answered && Buffer.concat(received).includes("\r\n\r\n")) {
        answered = true;
        stdout.write("HTTP/1.1 101 Switching Protocols\r\n\r\n");
        return;
      }
      if (answered) stdout.write(Buffer.concat([Buffer.from("echo:"), chunk]));
    });
    return {
      stdin,
      stdout,
      exited,
      kill: () => {
        killed += 1;
        stdout.end();
        resolveExit();
      },
    };
  };
  return {
    open,
    text: () => Buffer.concat(received).toString("latin1"),
    started: () => started,
    killed: () => killed,
  };
}

function socketOf(bridge: CdpBridge): { path: string; token: string } {
  const match = /^ws\+unix:\/\/(.+):\/([0-9a-f]{64})$/.exec(bridge.endpoint);
  if (!match) throw new Error("not a bridge endpoint");
  return { path: match[1] as string, token: match[2] as string };
}

/** Sends `request` on the bridge's socket and collects what comes back for a moment. */
async function knock(
  path: string,
  request: string,
  then?: string,
): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(path);
    let got = "";
    let sentTail = false;
    socket.on("data", (chunk) => {
      got += chunk.toString("latin1");
      if (then !== undefined && !sentTail && got.includes("101")) {
        sentTail = true;
        socket.write(then);
      }
    });
    socket.on("error", () => resolve(got));
    socket.on("close", () => resolve(got));
    socket.write(request);
    setTimeout(() => {
      socket.destroy();
      resolve(got);
    }, 300);
  });
}

const handshake = (path: string, extra = "") =>
  `GET ${path} HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`;

const open: CdpBridge[] = [];
let parent: string | undefined;
afterEach(async () => {
  for (const bridge of open.splice(0)) await bridge.close();
  if (parent !== undefined) await rm(parent, { recursive: true, force: true });
  parent = undefined;
});

async function bridgeWith(upstream: ReturnType<typeof fakeUpstream>) {
  parent = await mkdtemp(join(tmpdir(), "boky-scratch-cdp-"));
  const touches: number[] = [];
  const bridge = await openCdpBridge({
    wsPath: WS_PATH,
    port: 43_345,
    upstream: upstream.open,
    onActivity: () => touches.push(1),
    parentDir: parent,
  });
  open.push(bridge);
  return { bridge, touches };
}

describe("RD-04: the CDP bridge into the box", () => {
  test("the socket sits in a directory only the node's user can enter, and nothing listens on TCP", async () => {
    const upstream = fakeUpstream();
    const { bridge } = await bridgeWith(upstream);
    const { path } = socketOf(bridge);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    expect(bridge.endpoint.startsWith("ws+unix://")).toBe(true);
    expect(bridge.endpoint).not.toContain("127.0.0.1");
  });

  test("a handshake without the token gets 403, and the box is never reached", async () => {
    const upstream = fakeUpstream();
    const { bridge } = await bridgeWith(upstream);
    const { path, token } = socketOf(bridge);
    for (const guess of [
      "/",
      WS_PATH,
      // One nibble off, always: a fixed replacement would be the real one 1 time in 16.
      `/${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`,
      `/${token}x`,
    ]) {
      const answer = await knock(path, handshake(guess));
      expect(answer).toStartWith("HTTP/1.1 403");
    }
    expect(upstream.started()).toBe(0);
    // A refused knock doesn't use the bridge up: the right token still gets in.
    const answer = await knock(path, handshake(`/${token}`));
    expect(answer).toContain("101 Switching Protocols");
  });

  test("the right token reaches the browser's real path with a loopback Host and no Origin, then bytes pass both ways", async () => {
    const upstream = fakeUpstream();
    const { bridge, touches } = await bridgeWith(upstream);
    const { path, token } = socketOf(bridge);
    const answer = await knock(path, handshake(`/${token}`), "frame-1");
    expect(answer).toContain("101 Switching Protocols");
    expect(answer).toContain("echo:frame-1");
    const head = upstream.text();
    expect(head).toStartWith(`GET ${WS_PATH} HTTP/1.1\r\n`);
    expect(head).toContain("Host: 127.0.0.1:43345\r\n");
    expect(head).not.toMatch(/\r\norigin:/i);
    expect(head).not.toContain(token);
    expect(head).toContain("Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==");
    // Moving bytes is the bot using the box: the idle stop waits.
    expect(touches.length).toBeGreaterThan(0);
  });

  test("one connection per bridge: once in, the socket file is gone and a second client gets nothing", async () => {
    const upstream = fakeUpstream();
    const { bridge } = await bridgeWith(upstream);
    const { path, token } = socketOf(bridge);
    const first = connect(path);
    first.write(handshake(`/${token}`));
    await Bun.sleep(100);
    expect(existsSync(path)).toBe(false);
    const second = await knock(path, handshake(`/${token}`));
    expect(second).toBe("");
    expect(upstream.started()).toBe(1);
    first.destroy();
  });

  test("closing the bridge ends the forwarder and removes its directory", async () => {
    const upstream = fakeUpstream();
    const { bridge } = await bridgeWith(upstream);
    const { path, token } = socketOf(bridge);
    const client = connect(path);
    client.write(handshake(`/${token}`));
    await Bun.sleep(100);
    await bridge.close();
    expect(upstream.killed()).toBeGreaterThan(0);
    expect(existsSync(dirname(path))).toBe(false);
  });

  test("an oversized handshake head is dropped without reaching the box", async () => {
    const upstream = fakeUpstream();
    const { bridge } = await bridgeWith(upstream);
    const { path } = socketOf(bridge);
    const answer = await knock(path, `GET /${"a".repeat(20_000)}`);
    expect(answer).toBe("");
    expect(upstream.started()).toBe(0);
  });

  test("a target path that isn't Chromium's browser path is refused before anything listens", async () => {
    parent = await mkdtemp(join(tmpdir(), "boky-scratch-cdp-"));
    for (const wsPath of [
      "/devtools/page/abc",
      "/devtools/browser/../x",
      "/devtools/browser/a b",
    ]) {
      await expect(
        openCdpBridge({
          wsPath,
          port: 43_345,
          upstream: fakeUpstream().open,
          parentDir: parent,
        }),
      ).rejects.toThrow("not a browser target path");
    }
  });
});

describe("RD-04: a bridge that can't listen", () => {
  test("leaves no directory behind when its socket can't be bound", async () => {
    parent = await mkdtemp(join(tmpdir(), "boky-scratch-cdp-"));
    await expect(
      openCdpBridge({
        wsPath: WS_PATH,
        port: 43_345,
        upstream: fakeUpstream().open,
        parentDir: parent,
        listen: async () => {
          throw new Error("EADDRINUSE");
        },
      }),
    ).rejects.toThrow("EADDRINUSE");
    // The 0700 directory was made before the bind; nothing else would remove it.
    expect(readdirSync(parent)).toEqual([]);
  });
});

describe("RD-04: DevToolsActivePort", () => {
  test("a port and a browser path are read; anything else is no answer", () => {
    expect(parseDevToolsActivePort(`43345\n${WS_PATH}\n`)).toEqual({
      port: 43_345,
      wsPath: WS_PATH,
    });
    for (const text of [
      "",
      "43345",
      `0\n${WS_PATH}`,
      `80\n${WS_PATH}`,
      `99999\n${WS_PATH}`,
      "43345\n/devtools/page/1",
      "43345\n/devtools/browser/x?y",
    ]) {
      expect(parseDevToolsActivePort(text)).toBeNull();
    }
  });
});
