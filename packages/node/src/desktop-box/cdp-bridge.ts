/**
 * RD-04: how the node reaches the desktop box's browser over CDP without the endpoint ever
 * leaving the box.
 *
 * Chromium's remote debugging listens on the box's own loopback, inside the container's
 * network namespace: nothing on the host, and nothing off the device, can connect to it.
 * The node reaches it through `podman exec -i <box> python3 <forwarder> <port>`, a byte
 * pipe over the exec's stdin/stdout (`argv.ts`, `boxForwardArgv`). Playwright needs a
 * WebSocket URL, so the node hands it one on a Unix socket of its own:
 *
 *   Playwright ──ws+unix──► <0700 temp dir>/cdp.sock ──exec stdio──► box 127.0.0.1:<port>
 *
 * - The socket lives in a fresh `mkdtemp` directory (mode 0700), so only the node's own
 *   user (and root) can even open it; there is no TCP listener on the host at all.
 * - The request path must carry a random 256-bit token, compared in constant time: a
 *   process that somehow reached the socket still drives nothing without it.
 * - One connection per bridge. The listener closes, and the socket file goes, as soon as
 *   the first good handshake arrives, and the whole bridge is closed when the call ends.
 * - The handshake is rewritten to the browser target's real path and a loopback `Host`, and
 *   any `Origin` is dropped (Chromium refuses a WebSocket with an Origin it wasn't told
 *   to allow). After the head, bytes pass through untouched.
 */
import { randomBytes as nodeRandomBytes, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamProcess } from "./runtime.ts";

/** The most a handshake head may be before the connection is dropped. */
const MAX_HEAD_BYTES = 16 * 1024;

/** `/devtools/browser/<uuid>`, as Chromium writes it to `DevToolsActivePort`. */
const WS_PATH_RE = /^\/devtools\/browser\/[A-Za-z0-9-]{1,64}$/;

/** What `DevToolsActivePort` says: the port and the browser target's path, or null. */
export function parseDevToolsActivePort(
  text: string,
): { port: number; wsPath: string } | null {
  const [portLine, pathLine] = text.trim().split("\n");
  const port = Number(portLine?.trim());
  const wsPath = pathLine?.trim() ?? "";
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) return null;
  if (!WS_PATH_RE.test(wsPath)) return null;
  return { port, wsPath };
}

export interface CdpBridgeOptions {
  /** The browser target's path inside the box (`/devtools/browser/<id>`). */
  wsPath: string;
  /** The box-loopback port Chromium chose. */
  port: number;
  /** Starts the forwarder into the box. Called once, for the one good handshake. */
  upstream: () => Promise<StreamProcess>;
  /** Called whenever bytes move: the bot is using the box (idle stop, RD-02). */
  onActivity?: () => void;
  /** Where the 0700 directory is made. Default the OS temp dir. */
  parentDir?: string;
  randomBytes?: (size: number) => Uint8Array;
  /** Binds the server to the socket path. Default `server.listen`; a test makes it fail. */
  listen?: (server: Server, path: string) => Promise<void>;
}

function listenOn(server: Server, path: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export interface CdpBridge {
  /** `ws+unix://<socket>:/<token>`, for `chromium.connectOverCDP`. */
  readonly endpoint: string;
  /** Ends the connection and the forwarder, and removes the socket's directory. */
  close(): Promise<void>;
}

export async function openCdpBridge(
  options: CdpBridgeOptions,
): Promise<CdpBridge> {
  if (!WS_PATH_RE.test(options.wsPath)) {
    throw new TypeError("not a browser target path");
  }
  const random =
    options.randomBytes ?? ((size: number) => nodeRandomBytes(size));
  const token = Buffer.from(random(32)).toString("hex");
  const expected = Buffer.from(`/${token}`);
  const dir = await mkdtemp(
    join(options.parentDir ?? tmpdir(), "bokybot-cdp-"),
  );
  const socketPath = join(dir, "cdp.sock");
  let accepted = false;
  let closed = false;
  let client: Socket | undefined;
  let proc: StreamProcess | undefined;
  const sockets = new Set<Socket>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    if (accepted || closed) {
      socket.destroy();
      return;
    }
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > MAX_HEAD_BYTES) socket.destroy();
        return;
      }
      socket.off("data", onData);
      socket.pause();
      const text = head.subarray(0, end).toString("latin1");
      const rest = head.subarray(end + 4);
      const lines = text.split("\r\n");
      const match = /^GET (\S+) HTTP\/1\.1$/.exec(lines[0] ?? "");
      const path = Buffer.from(match?.[1] ?? "");
      if (
        accepted ||
        path.length !== expected.length ||
        !timingSafeEqual(path, expected)
      ) {
        socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
        return;
      }
      accepted = true;
      client = socket;
      // One connection per bridge: nobody else gets to knock once Playwright is in.
      server.close();
      void rm(socketPath, { force: true }).catch(() => undefined);
      const rewritten = [
        `GET ${options.wsPath} HTTP/1.1`,
        `Host: 127.0.0.1:${options.port}`,
        ...lines
          .slice(1)
          .filter((line) => !/^(host|origin):/i.test(line) && line !== ""),
      ].join("\r\n");
      void connectUpstream(socket, `${rewritten}\r\n\r\n`, rest);
    };
    socket.on("data", onData);
  });

  const connectUpstream = async (
    socket: Socket,
    head: string,
    rest: Buffer,
  ): Promise<void> => {
    let child: StreamProcess;
    try {
      child = await options.upstream();
    } catch {
      socket.destroy();
      return;
    }
    if (closed || socket.destroyed) {
      child.kill();
      return;
    }
    proc = child;
    const end = (): void => {
      socket.destroy();
      child.kill();
    };
    child.stdin.on("error", end);
    child.stdout.on("error", end);
    child.stdout.once("end", end);
    void child.exited.then(end);
    socket.once("close", end);
    child.stdin.write(head);
    if (rest.length > 0) child.stdin.write(rest);
    socket.on("data", () => options.onActivity?.());
    child.stdout.on("data", () => options.onActivity?.());
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
    socket.resume();
  };

  try {
    await (options.listen ?? listenOn)(server, socketPath);
  } catch (error) {
    // Nothing is listening, so nothing else would ever remove the directory.
    closed = true;
    server.close();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  return {
    endpoint: `ws+unix://${socketPath}:/${token}`,
    close: async () => {
      if (closed) return;
      closed = true;
      server.close();
      client?.destroy();
      for (const socket of sockets) socket.destroy();
      proc?.kill();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
