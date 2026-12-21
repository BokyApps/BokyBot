/**
 * A minimal D-Bus client for the session bus. RA-11a.
 *
 * The node's GUI helper uses it to reach `org.freedesktop.portal.*` and the compositor's
 * window-list services. It is deliberately small: EXTERNAL authentication, optional
 * `NEGOTIATE_UNIX_FD` (`SCM_RIGHTS`) FD receiving for PipeWire `ScreenCast`, method calls,
 * signals, exported objects and `RequestName`.
 *
 * The wire format lives in `dbus-wire.ts`. That module never touches a socket, so every
 * rule it enforces is testable without a daemon.
 */

import { closeSync } from "node:fs";
import { createConnection } from "node:net";
import {
  DBusFrameDecoder,
  type DBusMessageIn,
  type DBusMessageOut,
  type DBusValue,
  DBusWireError,
  encodeMessage,
  FLAG_NO_REPLY_EXPECTED,
  MESSAGE_TYPE_ERROR,
  MESSAGE_TYPE_METHOD_CALL,
  MESSAGE_TYPE_METHOD_RETURN,
  MESSAGE_TYPE_SIGNAL,
  validateObjectPath,
} from "./dbus-wire.ts";

export {
  type DBusMessageIn,
  type DBusValue,
  DBusWireError,
  HEADER_UNIX_FDS,
  type UnixFdIndex,
  Variant,
} from "./dbus-wire.ts";

/** The default per-call timeout. Portal calls can take a few seconds; 25 is generous. */
export const DEFAULT_CALL_TIMEOUT_MS = 25_000;

const BUS_NAME = "org.freedesktop.DBus";
const BUS_PATH = "/org/freedesktop/DBus";
const BUS_INTERFACE = "org.freedesktop.DBus";

const ERROR_UNKNOWN_METHOD = "org.freedesktop.DBus.Error.UnknownMethod";
const ERROR_FAILED = "org.freedesktop.DBus.Error.Failed";
const ERROR_NO_REPLY = "org.freedesktop.DBus.Error.NoReply";
const ERROR_DISCONNECTED = "org.freedesktop.DBus.Error.Disconnected";
const ERROR_SERVICE_UNKNOWN = "org.freedesktop.DBus.Error.ServiceUnknown";
const ERROR_ABORTED = "org.bokybot.DBus.Aborted";

/**
 * A remote D-Bus error reply. The error's string body stays in `detail`, never in
 * `message`: it is peer text and may be a credential.
 */
export class DBusError extends Error {
  override readonly name: string;
  readonly detail?: string;

  constructor(name: string, detail?: string) {
    super(name);
    this.name = name;
    if (detail !== undefined) this.detail = detail;
  }
}

/** One method on an object the client exports. */
export type DBusMethodHandler = (
  message: DBusMessageIn,
) => Promise<DBusReply> | DBusReply;

export interface DBusReply {
  readonly signature: string;
  readonly body: DBusValue[];
  /** UNIX file descriptors transferred with this reply via `SCM_RIGHTS`, if any. */
  readonly fds?: readonly number[];
}

export interface DBusMethodCall {
  readonly destination: string;
  readonly path: string;
  readonly interface: string;
  readonly member: string;
  readonly signature?: string;
  readonly body?: readonly DBusValue[];
}

export interface DBusSignalMatch {
  readonly sender?: string;
  readonly path?: string;
  readonly interface?: string;
  readonly member?: string;
}

export interface DBusCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface DBusConnection {
  readonly uniqueName: string;
  /** True when the connection negotiated `NEGOTIATE_UNIX_FD` with the bus. */
  readonly unixFdSupported?: boolean;
  call(message: DBusMethodCall, options?: DBusCallOptions): Promise<DBusReply>;
  onSignal(
    match: DBusSignalMatch,
    handler: (message: DBusMessageIn) => void,
  ): Promise<() => Promise<void>>;
  exportObject(
    path: string,
    iface: string,
    methods: Record<string, DBusMethodHandler>,
  ): () => void;
  requestName?(name: string): Promise<number>;
  close(): void;
}

/** The socket operations the connection needs. `node:net`'s Socket satisfies it. */
export interface DuplexLike {
  write(chunk: Uint8Array | string): unknown;
  on(
    event: "data",
    listener: (chunk: Uint8Array, fds?: readonly number[]) => void,
  ): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  off(
    event: "data",
    listener: (chunk: Uint8Array, fds?: readonly number[]) => void,
  ): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
  off(event: "close", listener: () => void): unknown;
  destroy(): void;
  /** True when this socket transport can receive `SCM_RIGHTS` file descriptors. */
  readonly supportsUnixFd?: boolean;
  /** Closes an unclaimed received FD. Defaults to `closeSync`. */
  closeFd?(fd: number): void;
}

export interface ConnectSessionBusOptions {
  readonly address?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly uid?: number;
  readonly connect?: (path: string, abstract: boolean) => Promise<DuplexLike>;
  /**
   * When true, negotiates `NEGOTIATE_UNIX_FD` and (when `connect` is omitted on 64-bit
   * Linux) uses a `libc` `recvmsg` (`SCM_RIGHTS`) socket so calls like
   * `ScreenCast.OpenPipeWireRemote` receive file descriptors.
   */
  readonly unixFd?: boolean;
}

interface PendingCall {
  readonly resolve: (reply: DBusReply) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  /** The unique name the reply's sender header must carry. */
  readonly expectedSender: string;
  abort?: () => void;
  readonly signal?: AbortSignal;
}

interface SignalSubscription {
  readonly match: DBusSignalMatch;
  readonly rule: string;
  readonly handler: (message: DBusMessageIn) => void;
}

interface ExportRecord {
  readonly methods: Record<string, DBusMethodHandler>;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error("the connection failed");
}

function asciiHex(text: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(text)) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function authenticatedUid(): number {
  const getuid = process.getuid;
  if (typeof getuid !== "function") {
    throw new Error("cannot determine the user id for EXTERNAL authentication");
  }
  return getuid();
}

/** A value in a D-Bus server address (`path=…`). Percent escapes are decoded. */
function decodeAddressValue(value: string): string {
  return value.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

interface BusAddress {
  readonly path: string;
  readonly abstract: boolean;
}

function parseBusAddress(address: string): BusAddress[] {
  const addresses: BusAddress[] = [];
  for (const entry of address.split(";")) {
    if (entry.length === 0) continue;
    if (!entry.startsWith("unix:")) continue;
    let path: string | undefined;
    let abstract: string | undefined;
    for (const pair of entry.slice("unix:".length).split(",")) {
      if (pair.length === 0) continue;
      const equals = pair.indexOf("=");
      if (equals <= 0) continue;
      const key = pair.slice(0, equals);
      const value = decodeAddressValue(pair.slice(equals + 1));
      if (key === "path") path = value;
      else if (key === "abstract") abstract = value;
    }
    if (path !== undefined && abstract !== undefined) {
      throw new Error(
        "a session bus address names both a path and an abstract socket",
      );
    }
    if (path !== undefined) {
      addresses.push({ path, abstract: false });
    } else if (abstract !== undefined) {
      addresses.push({ path: abstract, abstract: true });
    }
  }
  if (addresses.length === 0) {
    throw new Error("the session bus address has no supported unix transport");
  }
  return addresses;
}

function defaultBusAddress(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime === undefined || runtime.length === 0) {
    throw new Error("no session bus address and no XDG_RUNTIME_DIR");
  }
  return `unix:path=${runtime.replace(/\/+$/, "")}/bus`;
}

// Linux LP64 (x86_64 & aarch64) UNIX socket & SCM_RIGHTS constants.
const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SOCK_CLOEXEC = 0o2000000;
const SOL_SOCKET = 1;
const SCM_RIGHTS = 1;
const MSG_NOSIGNAL = 0x4000;
const MSG_DONTWAIT = 0x40;
const MSG_CMSG_CLOEXEC = 0x40000000;
const POLLIN = 0x0001;
const POLLERR = 0x0008;
const POLLHUP = 0x0010;
const UNIX_PATH_MAX = 108;
const MAX_CMSG_BYTES = 256;

/**
 * Extracts all `SCM_RIGHTS` file descriptors from a Linux LP64 `msghdr.msg_control`
 * ancillary data buffer. Pure byte parser so it can be deterministically unit-tested.
 */
export function parseCmsgRightsFds(
  controlBuf: Uint8Array,
  controlLen: number,
): number[] {
  const fds: number[] = [];
  const limit = Math.min(controlLen, controlBuf.byteLength);
  const view = new DataView(
    controlBuf.buffer,
    controlBuf.byteOffset,
    controlBuf.byteLength,
  );
  let offset = 0;
  // LP64 cmsghdr: u64 cmsg_len (0), i32 cmsg_level (8), i32 cmsg_type (12), payload (16)
  while (offset + 16 <= limit) {
    const cmsgLen = Number(view.getBigUint64(offset, true));
    if (cmsgLen < 16 || offset + cmsgLen > limit) break;
    const level = view.getInt32(offset + 8, true);
    const type = view.getInt32(offset + 12, true);
    if (level === SOL_SOCKET && type === SCM_RIGHTS) {
      for (let pos = offset + 16; pos + 4 <= offset + cmsgLen; pos += 4) {
        fds.push(view.getInt32(pos, true));
      }
    }
    const aligned = (cmsgLen + 7) & ~7;
    if (aligned <= 0) break;
    offset += aligned;
  }
  return fds;
}

interface LibcDbusFd {
  socket(domain: number, type: number, protocol: number): number;
  connect(fd: number, addr: Uint8Array, addrlen: number): number;
  send(
    fd: number,
    buf: Uint8Array,
    len: number,
    flags: number,
  ): number | bigint;
  recvmsg(fd: number, msg: Uint8Array, flags: number): number | bigint;
  poll(fds: Uint8Array, nfds: number, timeoutMs: number): number;
  close(fd: number): number;
}

interface LoadedLibcDbus {
  readonly symbols: LibcDbusFd;
  readonly ptr: typeof import("bun:ffi").ptr;
}

let cachedLibcDbus: LoadedLibcDbus | null | undefined;

function loadLibcDbus(): LoadedLibcDbus | null {
  if (cachedLibcDbus !== undefined) return cachedLibcDbus;
  cachedLibcDbus = null;
  if (
    process.platform !== "linux" ||
    (process.arch !== "x64" && process.arch !== "arm64")
  ) {
    return cachedLibcDbus;
  }
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    for (const lib of ["libc.so.6", "libc.so"]) {
      try {
        const { symbols } = ffi.dlopen(lib, {
          socket: { args: ["i32", "i32", "i32"], returns: "i32" },
          connect: { args: ["i32", "ptr", "u32"], returns: "i32" },
          send: { args: ["i32", "ptr", "u64", "i32"], returns: "i64" },
          recvmsg: { args: ["i32", "ptr", "i32"], returns: "i64" },
          poll: { args: ["ptr", "u64", "i32"], returns: "i32" },
          close: { args: ["i32"], returns: "i32" },
        });
        cachedLibcDbus = {
          symbols: symbols as unknown as LibcDbusFd,
          ptr: ffi.ptr,
        };
        break;
      } catch {
        // Try next libc candidate.
      }
    }
  } catch {
    cachedLibcDbus = null;
  }
  return cachedLibcDbus;
}

function defaultCloseFd(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Already closed or invalid fd.
  }
}

/**
 * Connects a UNIX stream socket via `libc.so.6` capable of receiving `SCM_RIGHTS` FDs
 * using `recvmsg(..., MSG_DONTWAIT | MSG_CMSG_CLOEXEC)` on the JS thread.
 */
async function connectLibcUnixFdSocket(
  path: string,
  abstract: boolean,
): Promise<DuplexLike> {
  const libc = loadLibcDbus();
  if (libc === null) {
    return defaultConnect(path, abstract);
  }
  const pathBytes = new TextEncoder().encode(path);
  const needed = abstract ? pathBytes.byteLength + 1 : pathBytes.byteLength + 1;
  if (needed > UNIX_PATH_MAX) {
    throw new Error("the session bus socket path is too long");
  }
  const fd = libc.symbols.socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) {
    throw new Error("failed to create D-Bus UNIX socket");
  }
  const addr = new Uint8Array(2 + UNIX_PATH_MAX);
  new DataView(addr.buffer).setUint16(0, AF_UNIX, true);
  let addrlen: number;
  if (abstract) {
    addr[2] = 0;
    addr.set(pathBytes, 3);
    addrlen = 2 + 1 + pathBytes.byteLength;
  } else {
    addr.set(pathBytes, 2);
    addrlen = 2 + pathBytes.byteLength + 1;
  }
  if (libc.symbols.connect(fd, addr, addrlen) !== 0) {
    libc.symbols.close(fd);
    throw new Error("failed to connect to D-Bus UNIX socket");
  }

  const dataListeners = new Set<
    (chunk: Uint8Array, fds?: readonly number[]) => void
  >();
  const errorListeners = new Set<(error: Error) => void>();
  const closeListeners = new Set<() => void>();
  let destroyed = false;

  const emitClose = (): void => {
    for (const listener of [...closeListeners]) {
      try {
        listener();
      } catch {
        // Listener error must not break teardown.
      }
    }
  };
  const emitError = (error: Error): void => {
    for (const listener of [...errorListeners]) {
      try {
        listener(error);
      } catch {
        // Listener error must not break teardown.
      }
    }
  };

  const cleanup = (): void => {
    if (destroyed) return;
    destroyed = true;
    clearInterval(pollTimer);
    libc.symbols.close(fd);
    emitClose();
  };

  const drainReadable = (): void => {
    if (destroyed) return;
    const pfd = new Uint8Array(8);
    const pfdView = new DataView(pfd.buffer);
    pfdView.setInt32(0, fd, true);
    pfdView.setInt16(4, POLLIN, true);
    for (let iter = 0; iter < 64 && !destroyed; iter += 1) {
      pfdView.setInt16(6, 0, true);
      const ready = libc.symbols.poll(pfd, 1, 0);
      if (ready === 0) return;
      if (ready < 0) {
        emitError(new Error("D-Bus UNIX socket poll failed"));
        cleanup();
        return;
      }
      const revents = pfdView.getInt16(6, true);
      if ((revents & POLLIN) === 0) {
        if ((revents & (POLLERR | POLLHUP)) !== 0) {
          cleanup();
        }
        return;
      }

      const dataBuf = new Uint8Array(16_384);
      const iov = new Uint8Array(16);
      const iovView = new DataView(iov.buffer);
      iovView.setBigUint64(0, BigInt(libc.ptr(dataBuf)), true);
      iovView.setBigUint64(8, BigInt(dataBuf.byteLength), true);

      const cmsg = new Uint8Array(MAX_CMSG_BYTES);
      const msg = new Uint8Array(56);
      const msgView = new DataView(msg.buffer);
      msgView.setBigUint64(16, BigInt(libc.ptr(iov)), true);
      msgView.setBigUint64(24, 1n, true);
      msgView.setBigUint64(32, BigInt(libc.ptr(cmsg)), true);
      msgView.setBigUint64(40, BigInt(cmsg.byteLength), true);

      const n = Number(
        libc.symbols.recvmsg(fd, msg, MSG_DONTWAIT | MSG_CMSG_CLOEXEC),
      );
      const controlLen = Number(msgView.getBigUint64(40, true));
      // Keep all FFI-referenced TypedArrays rooted until after recvmsg returns.
      void dataBuf.byteLength;
      void iov.byteLength;
      void cmsg.byteLength;
      void msg.byteLength;

      if (n === 0) {
        cleanup();
        return;
      }
      if (n < 0) {
        // Non-blocking EAGAIN or transient error when poll was readable.
        return;
      }
      const fds =
        controlLen > 0 ? parseCmsgRightsFds(cmsg, controlLen) : undefined;
      const chunk = dataBuf.slice(0, n);
      if (dataListeners.size === 0 && fds !== undefined) {
        for (const receivedFd of fds) defaultCloseFd(receivedFd);
      } else {
        for (const listener of [...dataListeners]) {
          listener(chunk, fds && fds.length > 0 ? fds : undefined);
        }
      }
    }
  };

  const pollTimer = setInterval(drainReadable, 4);
  pollTimer.unref?.();

  const textEncoder = new TextEncoder();
  return {
    supportsUnixFd: true,
    closeFd: defaultCloseFd,
    write(chunk: Uint8Array | string) {
      if (destroyed) throw new Error("D-Bus UNIX socket is closed");
      const bytes =
        typeof chunk === "string" ? textEncoder.encode(chunk) : chunk;
      let offset = 0;
      while (offset < bytes.byteLength) {
        const slice = bytes.subarray(offset);
        const sent = Number(
          libc.symbols.send(fd, slice, slice.byteLength, MSG_NOSIGNAL),
        );
        void slice.byteLength;
        if (sent <= 0) {
          const err = new Error("D-Bus UNIX socket write failed");
          emitError(err);
          cleanup();
          throw err;
        }
        offset += sent;
      }
    },
    on(event, listener) {
      if (event === "data") {
        dataListeners.add(
          listener as (chunk: Uint8Array, fds?: readonly number[]) => void,
        );
      } else if (event === "error") {
        errorListeners.add(listener as (error: Error) => void);
      } else if (event === "close") {
        closeListeners.add(listener as () => void);
      }
    },
    off(event, listener) {
      if (event === "data") {
        dataListeners.delete(
          listener as (chunk: Uint8Array, fds?: readonly number[]) => void,
        );
      } else if (event === "error") {
        errorListeners.delete(listener as (error: Error) => void);
      } else if (event === "close") {
        closeListeners.delete(listener as () => void);
      }
    },
    destroy() {
      cleanup();
    },
  };
}

function defaultConnect(path: string, abstract: boolean): Promise<DuplexLike> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(
      abstract ? { path: `\0${path}` } : { path },
    );
    const onConnect = (): void => {
      socket.off("error", onError);
      resolve(socket as unknown as DuplexLike);
    };
    const onError = (error: Error): void => {
      socket.off("connect", onConnect);
      reject(error);
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

function crlfAt(bytes: Uint8Array): number {
  for (let index = 0; index + 1 < bytes.length; index += 1) {
    if (bytes[index] === 0x0d && bytes[index + 1] === 0x0a) return index;
  }
  return -1;
}

interface AuthResult {
  readonly rest: Uint8Array;
  readonly initialFds: number[];
  readonly unixFdAgreed: boolean;
}

/**
 * Performs the EXTERNAL handshake (and optional `NEGOTIATE_UNIX_FD`) and returns any bytes
 * (and FDs) that arrived after the final handshake line.
 */
function authenticate(
  socket: DuplexLike,
  uid: number,
  negotiateUnixFd: boolean,
): Promise<AuthResult> {
  return new Promise((resolve, reject) => {
    let buffer = new Uint8Array(0);
    const initialFds: number[] = [];
    let settled = false;
    let stage: "auth" | "unix_fd" = "auth";
    const closeFd = socket.closeFd ?? defaultCloseFd;

    const closeInitialFds = (): void => {
      for (const fd of initialFds.splice(0)) closeFd(fd);
    };
    const cleanup = (): void => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      closeInitialFds();
      reject(error);
    };
    const onError = (error: Error): void => {
      fail(error);
    };
    const onClose = (): void => {
      fail(new Error("the session bus closed during authentication"));
    };
    const onData = (chunk: Uint8Array, fds?: readonly number[]): void => {
      if (fds !== undefined && fds.length > 0) {
        initialFds.push(...fds);
      }
      const merged = new Uint8Array(buffer.length + chunk.length);
      merged.set(buffer);
      merged.set(chunk, buffer.length);
      buffer = merged;

      while (!settled) {
        const lineEnd = crlfAt(buffer);
        if (lineEnd < 0) {
          if (buffer.length > 1024) {
            fail(
              new Error(
                "the session bus sent an oversized authentication reply",
              ),
            );
          }
          return;
        }
        const line = new TextDecoder().decode(buffer.subarray(0, lineEnd));
        buffer = buffer.slice(lineEnd + 2);

        if (stage === "auth") {
          if (!/^OK [0-9A-Fa-f]{32}$/.test(line)) {
            fail(
              new Error(
                "the session bus did not accept EXTERNAL authentication",
              ),
            );
            return;
          }
          if (negotiateUnixFd) {
            stage = "unix_fd";
            socket.write("NEGOTIATE_UNIX_FD\r\n");
            continue;
          }
          settled = true;
          cleanup();
          socket.write("BEGIN\r\n");
          resolve({
            rest: buffer,
            initialFds: initialFds.splice(0),
            unixFdAgreed: false,
          });
          return;
        }

        // stage === "unix_fd"
        const agreed = line === "AGREE_UNIX_FD";
        if (!agreed && !line.startsWith("ERROR")) {
          fail(
            new Error(
              "the session bus sent an unexpected reply to NEGOTIATE_UNIX_FD",
            ),
          );
          return;
        }
        settled = true;
        cleanup();
        socket.write("BEGIN\r\n");
        resolve({
          rest: buffer,
          initialFds: initialFds.splice(0),
          unixFdAgreed: agreed,
        });
        return;
      }
    };

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.write(Uint8Array.of(0));
    socket.write(`AUTH EXTERNAL ${asciiHex(String(uid))}\r\n`);
  });
}

function matchRule(match: DBusSignalMatch): string {
  const quote = (value: string): string =>
    `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  const parts = ["type='signal'"];
  if (match.sender !== undefined) parts.push(`sender=${quote(match.sender)}`);
  if (match.path !== undefined) parts.push(`path=${quote(match.path)}`);
  if (match.interface !== undefined) {
    parts.push(`interface=${quote(match.interface)}`);
  }
  if (match.member !== undefined) parts.push(`member=${quote(match.member)}`);
  return parts.join(",");
}

function matchesSignal(
  match: DBusSignalMatch,
  message: DBusMessageIn,
  owners: ReadonlyMap<string, string>,
): boolean {
  // The bus writes the sender's unique name into every message. A match on a
  // well-known name is only a filter the bus applies, and AddMatch does not stop
  // another connection from unicasting at us, so compare against the owner we
  // resolved instead of accepting any sender (spoofing).
  let senderFits = true;
  if (match.sender !== undefined) {
    const expected =
      match.sender === BUS_NAME || match.sender.startsWith(":")
        ? match.sender
        : owners.get(match.sender);
    senderFits = expected !== undefined && message.sender === expected;
  }
  return (
    senderFits &&
    (match.path === undefined || match.path === message.path) &&
    (match.interface === undefined || match.interface === message.interface) &&
    (match.member === undefined || match.member === message.member)
  );
}

function replyMatches(call: PendingCall, message: DBusMessageIn): boolean {
  if (message.sender === call.expectedSender) return true;
  // The bus answers on a destination's behalf when it cannot deliver the call
  // (ServiceUnknown, NoReply, …), so its errors settle any pending call. It
  // never sends a METHOD_RETURN for another connection's call.
  return message.type === MESSAGE_TYPE_ERROR && message.sender === BUS_NAME;
}

class Connection implements DBusConnection {
  uniqueName = "";
  readonly unixFdSupported: boolean;
  private serial = 0;
  private closed = false;
  private readonly decoder = new DBusFrameDecoder();
  private readonly pending = new Map<number, PendingCall>();
  private readonly signals = new Set<SignalSubscription>();
  private readonly exports = new Map<string, ExportRecord>();
  /** Well-known name to current unique owner, kept fresh by NameOwnerChanged. */
  private readonly nameOwners = new Map<string, string>();
  /** FIFO queue of received `SCM_RIGHTS` FDs waiting to be claimed by decoded messages. */
  private readonly pendingFds: number[] = [];
  private readonly closeFd: (fd: number) => void;
  private busWatch: Promise<void> | undefined;

  constructor(
    socket: DuplexLike,
    initial: Uint8Array = new Uint8Array(0),
    initialFds: readonly number[] = [],
    unixFdSupported = false,
  ) {
    this.socket = socket;
    this.unixFdSupported = unixFdSupported;
    this.closeFd = socket.closeFd ?? defaultCloseFd;
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
    if (initial.length > 0 || initialFds.length > 0) {
      this.feed(initial, initialFds);
    }
  }

  private readonly socket: DuplexLike;

  private readonly onData = (
    chunk: Uint8Array,
    fds?: readonly number[],
  ): void => {
    this.feed(chunk, fds);
  };

  private readonly onError = (error: Error): void => {
    this.fail(error);
  };

  private readonly onClose = (): void => {
    this.fail(
      new DBusError(ERROR_DISCONNECTED, "the session bus connection closed"),
    );
  };

  private closeFds(fds: readonly number[] | undefined): void {
    if (fds === undefined || fds.length === 0) return;
    for (const fd of fds) this.closeFd(fd);
  }

  private drainPendingFds(): void {
    if (this.pendingFds.length === 0) return;
    this.closeFds(this.pendingFds.splice(0));
  }

  private feed(chunk: Uint8Array, fds?: readonly number[]): void {
    if (this.closed) {
      this.closeFds(fds);
      return;
    }
    if (fds !== undefined && fds.length > 0) {
      this.pendingFds.push(...fds);
    }
    try {
      const messages = this.decoder.push(chunk);
      for (const decoded of messages) {
        const claimedCount = decoded.unixFds ?? 0;
        let message: DBusMessageIn = decoded;
        if (claimedCount > 0) {
          if (this.pendingFds.length < claimedCount) {
            throw new DBusWireError(
              "the message claims more unix fds than were received",
            );
          }
          const msgFds = this.pendingFds.splice(0, claimedCount);
          message = { ...decoded, fds: msgFds };
        }
        this.dispatch(message);
      }
    } catch (error) {
      this.drainPendingFds();
      this.fail(asError(error));
    }
  }

  async start(): Promise<void> {
    const reply = await this.call({
      destination: BUS_NAME,
      path: BUS_PATH,
      interface: BUS_INTERFACE,
      member: "Hello",
    });
    const name = reply.body[0];
    if (
      reply.signature !== "s" ||
      typeof name !== "string" ||
      !name.startsWith(":")
    ) {
      throw new DBusError(ERROR_FAILED, "the bus did not answer Hello");
    }
    this.uniqueName = name;
  }

  call(
    message: DBusMethodCall,
    options: DBusCallOptions = {},
  ): Promise<DBusReply> {
    if (this.closed) {
      return Promise.reject(
        new DBusError(ERROR_DISCONNECTED, "the connection is closed"),
      );
    }
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(
        new DBusError(ERROR_ABORTED, "the call was aborted"),
      );
    }
    return this.sendCall(message, options);
  }

  private async sendCall(
    message: DBusMethodCall,
    options: DBusCallOptions,
  ): Promise<DBusReply> {
    // Resolve the expected replier before sending. The bus delivers the call to
    // the destination, but it does not stop another connection from forging a
    // reply with our serial, so the sender header is checked on the way back.
    let expectedSender: string;
    try {
      expectedSender = await this.replierFor(message.destination);
    } catch (error) {
      if (this.closed) {
        throw new DBusError(ERROR_DISCONNECTED, "the connection is closed");
      }
      if (options.signal?.aborted) {
        throw new DBusError(ERROR_ABORTED, "the call was aborted");
      }
      throw error;
    }
    if (this.closed) {
      throw new DBusError(ERROR_DISCONNECTED, "the connection is closed");
    }
    const signal = options.signal;
    if (signal?.aborted) {
      throw new DBusError(ERROR_ABORTED, "the call was aborted");
    }
    const serial = this.nextSerial();
    let bytes: Uint8Array;
    try {
      bytes = encodeMessage({
        type: MESSAGE_TYPE_METHOD_CALL,
        serial,
        destination: message.destination,
        path: message.path,
        interface: message.interface,
        member: message.member,
        signature: message.signature ?? "",
        body: message.body ?? [],
      });
    } catch (error) {
      throw asError(error);
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    return new Promise<DBusReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.takePending(serial);
        pending?.reject(new DBusError(ERROR_NO_REPLY, "the call timed out"));
      }, timeoutMs);
      const pending: PendingCall = {
        resolve,
        reject,
        timer,
        expectedSender,
        ...(signal === undefined ? {} : { signal }),
      };
      this.pending.set(serial, pending);
      if (signal !== undefined) {
        const abort = (): void => {
          const call = this.takePending(serial);
          call?.reject(new DBusError(ERROR_ABORTED, "the call was aborted"));
        };
        signal.addEventListener("abort", abort, { once: true });
        pending.abort = abort;
        if (signal.aborted) {
          abort();
          return;
        }
      }
      try {
        this.socket.write(bytes);
      } catch (error) {
        this.pending.delete(serial);
        clearTimeout(timer);
        removeAbort(pending);
        reject(asError(error));
      }
    });
  }

  private async replierFor(destination: string): Promise<string> {
    if (destination === BUS_NAME || destination.startsWith(":")) {
      return destination;
    }
    // Resolve the well-known name before sending. If it has no owner, refuse:
    // a reply we cannot attribute must not settle the call. A name that is
    // activatable but not running therefore fails with ServiceUnknown; the
    // portal and compositor services we call are already running.
    const owner = await this.resolveNameOwner(destination);
    if (owner === undefined) {
      throw new DBusError(
        ERROR_SERVICE_UNKNOWN,
        "the destination has no owner",
      );
    }
    return owner;
  }

  private async resolveNameOwner(name: string): Promise<string | undefined> {
    if (name === BUS_NAME) return BUS_NAME;
    if (name.startsWith(":")) return name;
    const cached = this.nameOwners.get(name);
    if (cached !== undefined) return cached;
    // Watch for ownership changes before asking, so a move between the
    // GetNameOwner reply and the next message cannot leave the cache stale.
    await this.ensureBusWatch();
    const watched = this.nameOwners.get(name);
    if (watched !== undefined) return watched;
    let reply: DBusReply;
    try {
      reply = await this.call({
        destination: BUS_NAME,
        path: BUS_PATH,
        interface: BUS_INTERFACE,
        member: "GetNameOwner",
        signature: "s",
        body: [name],
      });
    } catch {
      // No owner (NameHasNoOwner), a timeout or a closed connection all mean
      // the reply cannot be attributed; the caller decides whether that is fatal.
      return undefined;
    }
    const owner = reply.body[0];
    if (
      reply.signature !== "s" ||
      typeof owner !== "string" ||
      (owner !== BUS_NAME && !owner.startsWith(":"))
    ) {
      return undefined;
    }
    this.nameOwners.set(name, owner);
    return owner;
  }

  private ensureBusWatch(): Promise<void> {
    this.busWatch ??= this.installBusWatch();
    return this.busWatch;
  }

  private async installBusWatch(): Promise<void> {
    const match: DBusSignalMatch = {
      sender: BUS_NAME,
      path: BUS_PATH,
      interface: BUS_INTERFACE,
      member: "NameOwnerChanged",
    };
    const subscription: SignalSubscription = {
      match,
      rule: matchRule(match),
      handler: (message) => this.onNameOwnerChanged(message),
    };
    this.signals.add(subscription);
    try {
      await this.addMatch(subscription.rule);
    } catch (error) {
      this.signals.delete(subscription);
      this.busWatch = undefined;
      throw error;
    }
  }

  private onNameOwnerChanged(message: DBusMessageIn): void {
    const name = message.body[0];
    const newOwner = message.body[2];
    if (typeof name !== "string" || typeof newOwner !== "string") return;
    if (newOwner.length === 0) this.nameOwners.delete(name);
    else this.nameOwners.set(name, newOwner);
  }

  private async addMatch(rule: string): Promise<void> {
    await this.call({
      destination: BUS_NAME,
      path: BUS_PATH,
      interface: BUS_INTERFACE,
      member: "AddMatch",
      signature: "s",
      body: [rule],
    });
  }

  private async removeMatch(rule: string): Promise<void> {
    await this.call({
      destination: BUS_NAME,
      path: BUS_PATH,
      interface: BUS_INTERFACE,
      member: "RemoveMatch",
      signature: "s",
      body: [rule],
    });
  }

  async onSignal(
    match: DBusSignalMatch,
    handler: (message: DBusMessageIn) => void,
  ): Promise<() => Promise<void>> {
    const subscription: SignalSubscription = {
      match: { ...match },
      rule: matchRule(match),
      handler,
    };
    if (
      match.sender !== undefined &&
      match.sender !== BUS_NAME &&
      !match.sender.startsWith(":")
    ) {
      // Resolve the current owner before subscribing. When the name has no
      // owner the subscription still exists; it starts delivering when one
      // appears, because NameOwnerChanged updates the owner map.
      await this.resolveNameOwner(match.sender);
    }
    this.signals.add(subscription);
    try {
      await this.addMatch(subscription.rule);
    } catch (error) {
      this.signals.delete(subscription);
      throw error;
    }
    let active = true;
    return async (): Promise<void> => {
      if (!active) return;
      active = false;
      this.signals.delete(subscription);
      if (this.closed) return;
      await this.removeMatch(subscription.rule);
    };
  }

  exportObject(
    path: string,
    iface: string,
    methods: Record<string, DBusMethodHandler>,
  ): () => void {
    validateObjectPath(path);
    const key = `${path}\u0000${iface}`;
    const record: ExportRecord = { methods: { ...methods } };
    this.exports.set(key, record);
    let active = true;
    return (): void => {
      if (!active) return;
      active = false;
      if (this.exports.get(key) === record) this.exports.delete(key);
    };
  }

  async requestName(name: string): Promise<number> {
    const reply = await this.call({
      destination: BUS_NAME,
      path: BUS_PATH,
      interface: BUS_INTERFACE,
      member: "RequestName",
      signature: "su",
      body: [name, 0],
    });
    const result = reply.body[0];
    if (reply.signature !== "u" || typeof result !== "number") {
      throw new DBusError(ERROR_FAILED, "the bus did not answer RequestName");
    }
    return result;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.drainPendingFds();
    this.rejectPending(
      new DBusError(ERROR_DISCONNECTED, "the connection was closed"),
    );
    try {
      this.socket.destroy();
    } catch {
      // Destroying an already-broken socket must not escape close().
    }
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.drainPendingFds();
    this.rejectPending(error);
    try {
      this.socket.destroy();
    } catch {
      // Same as close(): the connection is already unusable.
    }
  }

  private rejectPending(error: Error): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const call of pending) {
      clearTimeout(call.timer);
      removeAbort(call);
      call.reject(error);
    }
  }

  private nextSerial(): number {
    this.serial = this.serial >= 0xffffffff ? 1 : this.serial + 1;
    return this.serial;
  }

  private takePending(serial: number): PendingCall | undefined {
    const call = this.pending.get(serial);
    if (call === undefined) return undefined;
    this.pending.delete(serial);
    clearTimeout(call.timer);
    removeAbort(call);
    return call;
  }

  private dispatch(message: DBusMessageIn): void {
    switch (message.type) {
      case MESSAGE_TYPE_METHOD_RETURN: {
        if (message.replySerial === undefined) {
          this.closeFds(message.fds);
          return;
        }
        const call = this.pending.get(message.replySerial);
        if (call === undefined || !replyMatches(call, message)) {
          this.closeFds(message.fds);
          return;
        }
        const pending = this.takePending(message.replySerial);
        if (pending === undefined) {
          this.closeFds(message.fds);
          return;
        }
        pending.resolve({
          signature: message.signature,
          body: message.body,
          ...(message.fds !== undefined && message.fds.length > 0
            ? { fds: message.fds }
            : {}),
        });
        return;
      }
      case MESSAGE_TYPE_ERROR: {
        this.closeFds(message.fds);
        if (message.replySerial === undefined) return;
        const call = this.pending.get(message.replySerial);
        if (call === undefined || !replyMatches(call, message)) return;
        const detail = message.body.find(
          (value): value is string => typeof value === "string",
        );
        const name = message.errorName ?? ERROR_FAILED;
        this.takePending(message.replySerial)?.reject(
          detail === undefined
            ? new DBusError(name)
            : new DBusError(name, detail),
        );
        return;
      }
      case MESSAGE_TYPE_SIGNAL: {
        try {
          for (const subscription of [...this.signals]) {
            if (!matchesSignal(subscription.match, message, this.nameOwners)) {
              continue;
            }
            try {
              subscription.handler(message);
            } catch {
              // A subscriber's bug must not take the connection down.
            }
          }
        } finally {
          this.closeFds(message.fds);
        }
        return;
      }
      case MESSAGE_TYPE_METHOD_CALL:
        void this.handleCall(message).catch(() => {
          // handleCall already answers its peer; nothing else may escape here.
        });
        return;
      default:
        this.closeFds(message.fds);
        return;
    }
  }

  private async handleCall(message: DBusMessageIn): Promise<void> {
    try {
      const key = `${message.path ?? ""}\u0000${message.interface ?? ""}`;
      const handler = this.exports.get(key)?.methods[message.member ?? ""];
      if (handler === undefined) {
        this.sendError(message, ERROR_UNKNOWN_METHOD, "unknown method");
        return;
      }
      try {
        const reply = await handler(message);
        if ((message.flags & FLAG_NO_REPLY_EXPECTED) !== 0) return;
        this.send({
          type: MESSAGE_TYPE_METHOD_RETURN,
          serial: this.nextSerial(),
          replySerial: message.serial,
          ...(message.sender === undefined
            ? {}
            : { destination: message.sender }),
          signature: reply.signature,
          body: reply.body,
        });
      } catch {
        this.sendError(message, ERROR_FAILED, "the method failed");
      }
    } finally {
      this.closeFds(message.fds);
    }
  }

  private sendError(message: DBusMessageIn, name: string, text: string): void {
    if ((message.flags & FLAG_NO_REPLY_EXPECTED) !== 0) return;
    try {
      this.send({
        type: MESSAGE_TYPE_ERROR,
        serial: this.nextSerial(),
        replySerial: message.serial,
        errorName: name,
        ...(message.sender === undefined
          ? {}
          : { destination: message.sender }),
        signature: "s",
        body: [text],
      });
    } catch {
      // The peer gets no answer if we cannot even encode one.
    }
  }

  private send(message: DBusMessageOut): void {
    if (this.closed) return;
    const bytes = encodeMessage(message);
    try {
      this.socket.write(bytes);
    } catch (error) {
      this.fail(asError(error));
    }
  }
}

function removeAbort(call: PendingCall): void {
  if (call.abort !== undefined && call.signal !== undefined) {
    call.signal.removeEventListener("abort", call.abort);
  }
}

/**
 * Connects to the user's session bus. `options.connect` is injectable so tests can use an
 * in-process fake over a real unix socket without a daemon.
 */
export async function connectSessionBus(
  options: ConnectSessionBusOptions = {},
): Promise<DBusConnection> {
  const env = options.env ?? process.env;
  const configured = env.DBUS_SESSION_BUS_ADDRESS;
  const address =
    options.address ??
    (configured === undefined || configured.length === 0
      ? defaultBusAddress(env)
      : configured);
  const uid = options.uid ?? authenticatedUid();
  const wantUnixFd = options.unixFd === true;
  const connect =
    options.connect ?? (wantUnixFd ? connectLibcUnixFdSocket : defaultConnect);
  const addresses = parseBusAddress(address);
  let lastError: unknown;

  for (const candidate of addresses) {
    let socket: DuplexLike | undefined;
    let connection: Connection | undefined;
    try {
      socket = await connect(candidate.path, candidate.abstract);
      const auth = await authenticate(
        socket,
        uid,
        wantUnixFd || socket.supportsUnixFd === true,
      );
      connection = new Connection(
        socket,
        auth.rest,
        auth.initialFds,
        auth.unixFdAgreed,
      );
      await connection.start();
      return connection;
    } catch (error) {
      lastError = error;
      connection?.close();
      try {
        socket?.destroy();
      } catch {
        // The candidate is already unusable; try the next address.
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("the session bus connection failed");
}
