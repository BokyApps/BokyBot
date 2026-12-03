/**
 * RD-02: the node's half of the desktop tunnel — HTTP and WebSocket to one box's loopback
 * port, carried to the Hub as `desktop.tunnel.*` frames over the node link.
 *
 * Two rules from the card are structural here:
 *
 * - **The node picks the destination.** `open` takes a box id, never a host or a port; the
 *   port comes from the manager's own record of a running box, and the request is made to
 *   `127.0.0.1:<that port>` and nowhere else. A Hub that asks for another port cannot: the
 *   parameter does not exist.
 * - **Bytes are passed raw.** The HTTP client is `node:http`, which does not decompress:
 *   the body reaches the Hub exactly as the box sent it, and its `content-encoding` stays
 *   true. (The spike's gotcha was a proxy that decompressed with `fetch` and then forwarded
 *   the stale header, so the page never finished loading.)
 *
 * The node also drops `set-cookie` from a box's response: the box is served on the Hub's
 * own origin, and a cookie it set with `Path=/` would shadow the Hub's session cookie.
 * Cookies the browser sends are never forwarded in, either.
 */
import { request as httpRequest, type IncomingMessage } from "node:http";
import {
  DESKTOP_MAX_TUNNELS,
  DESKTOP_TUNNEL_CHUNK_BYTES,
  DesktopBoxId,
  type DesktopTunnelEndReason,
  DesktopTunnelId,
  type HubToNode,
  type ParamsIn,
  type ResultOf,
} from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import type { DesktopManager } from "./manager.ts";
import { DesktopError } from "./manager.ts";

export type TunnelOpenParams = ParamsIn<
  typeof HubToNode,
  "desktop.tunnel.open"
>;
export type TunnelOpenResult = ResultOf<
  typeof HubToNode,
  "desktop.tunnel.open"
>;

/** How the tunnel sends its downstream frames back to the Hub. */
export interface TunnelSink {
  data(params: {
    tunnelId: DesktopTunnelId;
    seq: number;
    data: string;
    binary: boolean;
    last: boolean;
    more: boolean;
  }): Promise<unknown>;
  end(params: {
    tunnelId: DesktopTunnelId;
    reason: DesktopTunnelEndReason;
  }): Promise<unknown>;
}

/** The slice of a WebSocket this file uses, so a test can stand in a fake box server. */
export interface UpstreamSocket {
  binaryType: string;
  readyState: number;
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

export const WS_OPEN = 1;

export interface DesktopTunnelOptions {
  manager: Pick<DesktopManager, "target" | "touch">;
  /** Live tunnels per node. Default `DESKTOP_MAX_TUNNELS`. */
  maxTunnels?: number;
  /** How long an HTTP response may take before it is ended. Default 2 minutes. */
  timeoutMs?: number;
  /** Queued downstream bytes before a slow Hub ends the tunnel. Default 8 MiB. */
  maxQueuedBytes?: number;
  /** How long a WebSocket may take to open. Default 10 s. */
  openTimeoutMs?: number;
  /** A socket for tests; default the global `WebSocket`. */
  webSocket?: (url: string) => UpstreamSocket;
  /** A manager's `target` may throw `DesktopError`; the caller maps it. */
  onBoxStopped?: (boxId: DesktopBoxId) => void;
  /** RD-03: the journal's view of a viewer opening, ending or failing. */
  logger?: Logger;
}

interface Queued {
  bytes: Uint8Array;
  binary: boolean;
  last: boolean;
  /** A WebSocket message continues in the next chunk (Sol's review of #509). */
  more: boolean;
}

interface Tunnel {
  id: DesktopTunnelId;
  boxId: DesktopBoxId;
  port: number;
  kind: "http" | "ws";
  sink: TunnelSink;
  seq: number;
  closed: boolean;
  queue: Queued[];
  queuedBytes: number;
  pumping: boolean;
  /** The HTTP response ended and its final chunk is queued. */
  finished: boolean;
  upstream: UpstreamSocket | undefined;
  response: IncomingMessage | undefined;
  request: ReturnType<typeof httpRequest> | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** Headers a box may set; everything else (framing, cookies, hops) is ours to decide. */
const RESPONSE_HEADERS = new Set([
  "accept-ranges",
  "cache-control",
  "content-disposition",
  "content-encoding",
  "content-language",
  "content-range",
  "content-type",
  "etag",
  "expires",
  "last-modified",
  "location",
  "vary",
  "x-content-type-options",
]);

/** Request headers the Hub may forward to the box. Nothing that authenticates anyone. */
const REQUEST_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-language",
  "content-type",
  "if-modified-since",
  "if-none-match",
  "origin",
  "pragma",
  "range",
  "user-agent",
]);

/** Hop-by-hop and cookie headers a box's response may carry; dropped before the Hub sees it. */
const DROP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "set-cookie",
  "set-cookie2",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);

/** The node's live tunnels. One `DesktopTunnels` per node. */
export class DesktopTunnels {
  private readonly manager: DesktopTunnelOptions["manager"];
  private readonly maxTunnels: number;
  private readonly timeoutMs: number;
  private readonly maxQueuedBytes: number;
  private readonly openTimeoutMs: number;
  private readonly webSocket: (url: string) => UpstreamSocket;
  private readonly log: Logger | undefined;
  private readonly tunnels = new Map<string, Tunnel>();

  constructor(options: DesktopTunnelOptions) {
    this.manager = options.manager;
    this.maxTunnels = options.maxTunnels ?? DESKTOP_MAX_TUNNELS;
    this.timeoutMs = options.timeoutMs ?? 2 * 60_000;
    this.maxQueuedBytes = options.maxQueuedBytes ?? 8 * 1024 * 1024;
    this.openTimeoutMs = options.openTimeoutMs ?? 10_000;
    this.webSocket =
      options.webSocket ??
      ((url) => new WebSocket(url) as unknown as UpstreamSocket);
    this.log = options.logger;
  }

  /** Open tunnels, for a test or a health line. */
  get size(): number {
    return this.tunnels.size;
  }

  /** True while a viewer or an HTTP request is using this box: the idle timer waits. */
  hasViewer(boxId: DesktopBoxId): boolean {
    for (const tunnel of this.tunnels.values()) {
      if (tunnel.boxId === boxId && !tunnel.closed) return true;
    }
    return false;
  }

  /**
   * Opens one tunnel. Errors: `not_found` for a box this device doesn't hold or that isn't
   * running, `busy` at the cap, `timeout` when a WebSocket never opens, `error` when the
   * box's own HTTP client fails.
   */
  async open(
    params: TunnelOpenParams,
    sink: TunnelSink,
  ): Promise<TunnelOpenResult> {
    const boxId = DesktopBoxId.parse(params.boxId);
    const tunnelId = DesktopTunnelId.parse(params.tunnelId);
    const target = this.manager.target(boxId);
    if (this.tunnels.size >= this.maxTunnels) throw new DesktopError("busy");

    const tunnel: Tunnel = {
      id: tunnelId,
      boxId,
      port: target.port,
      kind: params.kind,
      sink,
      seq: 0,
      closed: false,
      queue: [],
      queuedBytes: 0,
      pumping: false,
      finished: false,
      upstream: undefined,
      response: undefined,
      request: undefined,
      timer: undefined,
    };
    this.tunnels.set(tunnel.id, tunnel);
    try {
      const result =
        params.kind === "http"
          ? await this.openHttp(tunnel, params)
          : await this.openWebSocket(tunnel, params);
      this.manager.touch(boxId);
      if (params.kind === "ws") {
        this.log?.info("a desktop viewer opened", { box: boxId });
      }
      return result;
    } catch (error) {
      this.log?.warn("a desktop tunnel could not open", {
        box: boxId,
        kind: params.kind,
        error: error instanceof DesktopError ? error.code : "internal",
      });
      this.forget(tunnel);
      throw error;
    }
  }

  /** One browser frame (or a WebSocket text frame) for a live tunnel. */
  send(id: string, data: string, binary: boolean): boolean {
    const tunnel = this.tunnels.get(id);
    if (!tunnel || tunnel.closed || tunnel.upstream === undefined) return false;
    if (tunnel.upstream.readyState !== WS_OPEN) return false;
    const bytes = Buffer.from(data, "base64");
    try {
      tunnel.upstream.send(binary ? bytes : bytes.toString("utf8"));
      this.manager.touch(tunnel.boxId);
      return true;
    } catch {
      this.end(id, "error");
      return false;
    }
  }

  /** Ends a tunnel; idempotent, and tells the Hub only the first time. */
  end(id: string, reason: DesktopTunnelEndReason): void {
    const tunnel = this.tunnels.get(id);
    if (!tunnel) return;
    const first = !tunnel.closed;
    // A viewer leaving normally (`done`) or the box closing it is ordinary; a timeout, an
    // error or a slow Hub is worth a line (RD-03).
    if (reason === "error" || reason === "timeout" || reason === "busy") {
      this.log?.warn("a desktop tunnel ended badly", {
        box: tunnel.boxId,
        kind: tunnel.kind,
        reason,
      });
    } else if (tunnel.kind === "ws") {
      this.log?.info("a desktop viewer left", {
        box: tunnel.boxId,
        reason,
      });
    }
    tunnel.closed = true;
    if (tunnel.timer !== undefined) clearTimeout(tunnel.timer);
    tunnel.timer = undefined;
    try {
      tunnel.response?.destroy();
    } catch {
      // Already gone.
    }
    try {
      tunnel.request?.destroy();
    } catch {
      // Already gone.
    }
    try {
      if (tunnel.upstream && tunnel.upstream.readyState === WS_OPEN) {
        tunnel.upstream.close(1000);
      }
    } catch {
      // Already closed.
    }
    this.tunnels.delete(id);
    if (first) {
      void tunnel.sink.end({ tunnelId: id, reason }).catch(() => undefined);
    }
  }

  /** Every open tunnel for a box (a stop or a delete): the viewer sees its reason. */
  endForBox(boxId: DesktopBoxId, reason: DesktopTunnelEndReason): void {
    for (const tunnel of [...this.tunnels.values()]) {
      if (tunnel.boxId === boxId) this.end(tunnel.id, reason);
    }
  }

  /** The node link went away: every tunnel is dead (the Hub will open new ones). */
  endAll(reason: DesktopTunnelEndReason = "error"): void {
    for (const tunnel of [...this.tunnels.values()]) {
      this.end(tunnel.id, reason);
    }
  }

  // ── HTTP ───────────────────────────────────────────────────────────────────────

  private openHttp(
    tunnel: Tunnel,
    params: TunnelOpenParams,
  ): Promise<TunnelOpenResult> {
    return new Promise<TunnelOpenResult>((resolve, reject) => {
      let headSent = false;
      const headers: Record<string, string> = {
        host: `127.0.0.1:${tunnel.port}`,
        connection: "close",
      };
      for (const [name, value] of params.headers ?? []) {
        const lower = name.toLowerCase();
        if (REQUEST_HEADERS.has(lower)) headers[lower] = value;
      }
      let body: Buffer | undefined;
      if (params.body !== undefined && params.body !== "") {
        body = Buffer.from(params.body, "base64");
      }
      let request: ReturnType<typeof httpRequest>;
      try {
        request = httpRequest(
          {
            host: "127.0.0.1",
            port: tunnel.port,
            path: params.path,
            method: params.method ?? (body ? "POST" : "GET"),
            headers,
            agent: false,
          },
          (response) => {
            tunnel.response = response;
            // RD-03: a box's own error status is what the person sees as a blank page.
            this.log?.debug("a desktop request was answered", {
              box: tunnel.boxId,
              path: params.path.split("?")[0]?.slice(0, 200),
              status: response.statusCode ?? 0,
            });
            const out: Array<[string, string]> = [];
            for (const [name, value] of Object.entries(response.headers)) {
              if (value === undefined) continue;
              const lower = name.toLowerCase();
              if (DROP_RESPONSE_HEADERS.has(lower)) continue;
              if (!RESPONSE_HEADERS.has(lower)) continue;
              for (const one of Array.isArray(value) ? value : [value]) {
                out.push([lower, one]);
              }
            }
            headSent = true;
            resolve({
              kind: "http",
              status: response.statusCode ?? 502,
              headers: out.slice(0, 64),
              data: "",
              last: false,
            });
            response.on("data", (chunk: Buffer) => {
              this.enqueue(tunnel, new Uint8Array(chunk), false, false);
            });
            response.on("end", () => {
              tunnel.finished = true;
              this.enqueue(tunnel, new Uint8Array(0), false, true);
            });
            response.on("error", () => this.end(tunnel.id, "error"));
          },
        );
      } catch {
        reject(new DesktopError("runtime_failed"));
        return;
      }
      tunnel.request = request;
      tunnel.timer = setTimeout(
        () => this.end(tunnel.id, "timeout"),
        this.timeoutMs,
      );
      tunnel.timer.unref?.();
      request.on("error", (error: NodeJS.ErrnoException) => {
        if (!headSent) {
          this.log?.warn("a desktop HTTP request failed", {
            box: tunnel.boxId,
            error: error.code ?? error.name,
          });
          reject(new DesktopError("runtime_failed"));
        } else {
          this.end(tunnel.id, "error");
        }
      });
      request.end(body);
    });
  }

  // ── WebSocket ──────────────────────────────────────────────────────────────────

  private openWebSocket(
    tunnel: Tunnel,
    params: TunnelOpenParams,
  ): Promise<TunnelOpenResult> {
    return new Promise<TunnelOpenResult>((resolve, reject) => {
      let settled = false;
      const socket = this.webSocket(
        `ws://127.0.0.1:${tunnel.port}${params.path}`,
      );
      tunnel.upstream = socket;
      socket.binaryType = "arraybuffer";
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          socket.close();
        } catch {
          // Never opened.
        }
        reject(new DesktopError("timeout"));
      }, this.openTimeoutMs);
      tunnel.timer = timer;
      socket.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        tunnel.timer = undefined;
        resolve({ kind: "ws" });
      };
      socket.onmessage = (event) => {
        const data = event.data;
        if (typeof data === "string") {
          this.enqueue(
            tunnel,
            new Uint8Array(Buffer.from(data, "utf8")),
            false,
          );
        } else if (data instanceof ArrayBuffer) {
          this.enqueue(tunnel, new Uint8Array(data), true);
        } else if (ArrayBuffer.isView(data)) {
          this.enqueue(
            tunnel,
            new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
            true,
          );
        }
      };
      socket.onclose = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new DesktopError("runtime_failed"));
          return;
        }
        this.end(tunnel.id, "box_closed");
      };
      socket.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new DesktopError("runtime_failed"));
          return;
        }
        this.end(tunnel.id, "error");
      };
    });
  }

  // ── Downstream pumping ─────────────────────────────────────────────────────────

  private enqueue(
    tunnel: Tunnel,
    bytes: Uint8Array,
    binary: boolean,
    last = false,
  ): void {
    if (tunnel.closed) return;
    // One frame stays well inside `LIMITS.frameBytes` after base64, whatever size the box's
    // own stream delivered (a Bun read is up to 64 KiB).
    let offset = 0;
    for (;;) {
      const end = Math.min(
        offset + DESKTOP_TUNNEL_CHUNK_BYTES,
        bytes.byteLength,
      );
      const slice = bytes.subarray(offset, end);
      const final = end >= bytes.byteLength;
      tunnel.queue.push({
        bytes: slice,
        binary,
        last: last && final,
        // One WebSocket message split across chunks stays one message at the Hub.
        more: tunnel.kind === "ws" && !final,
      });
      tunnel.queuedBytes += slice.byteLength;
      if (tunnel.queuedBytes > this.maxQueuedBytes) {
        // A Hub that cannot keep up gets a closed tunnel, not a growing buffer.
        this.end(tunnel.id, "busy");
        return;
      }
      if (final) break;
      offset = end;
    }
    void this.pump(tunnel);
  }

  private async pump(tunnel: Tunnel): Promise<void> {
    if (tunnel.pumping) return;
    tunnel.pumping = true;
    try {
      while (!tunnel.closed && tunnel.queue.length > 0) {
        const item = tunnel.queue.shift() as Queued;
        tunnel.queuedBytes -= item.bytes.byteLength;
        const frame: {
          tunnelId: DesktopTunnelId;
          seq: number;
          data: string;
          binary: boolean;
          last: boolean;
          more: boolean;
        } = {
          tunnelId: tunnel.id,
          seq: tunnel.seq++,
          data: Buffer.from(item.bytes).toString("base64"),
          binary: item.binary,
          last: item.last,
          more: item.more,
        };
        try {
          await tunnel.sink.data(frame);
        } catch {
          this.end(tunnel.id, "error");
          return;
        }
      }
    } finally {
      tunnel.pumping = false;
    }
    if (
      tunnel.kind === "http" &&
      tunnel.finished &&
      tunnel.queue.length === 0
    ) {
      this.forget(tunnel);
    }
  }

  private forget(tunnel: Tunnel): void {
    if (this.tunnels.get(tunnel.id) === tunnel) this.tunnels.delete(tunnel.id);
    tunnel.closed = true;
    if (tunnel.timer !== undefined) clearTimeout(tunnel.timer);
    tunnel.timer = undefined;
  }
}
