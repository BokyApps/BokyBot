/**
 * A minimal D-Bus client for the session bus. RA-11a.
 *
 * The node's GUI helper uses it to reach `org.freedesktop.portal.*` and the compositor's
 * window-list services. It is deliberately small: EXTERNAL authentication, method calls,
 * signals, exported objects and `RequestName`. It does not pass file descriptors.
 *
 * The wire format lives in `dbus-wire.ts`. That module never touches a socket, so every
 * rule it enforces is testable without a daemon.
 */

import { createConnection } from "node:net";
import {
  DBusFrameDecoder,
  type DBusMessageIn,
  type DBusMessageOut,
  type DBusValue,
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
  on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  off(event: "data", listener: (chunk: Uint8Array) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
  off(event: "close", listener: () => void): unknown;
  destroy(): void;
}

export interface ConnectSessionBusOptions {
  readonly address?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly uid?: number;
  readonly connect?: (path: string, abstract: boolean) => Promise<DuplexLike>;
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

/**
 * Performs the EXTERNAL handshake and returns any bytes that arrived after the `OK` line
 * (they belong to the message stream once `BEGIN` is sent).
 */
function authenticate(socket: DuplexLike, uid: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    let buffer = new Uint8Array(0);
    let settled = false;

    const cleanup = (): void => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onError = (error: Error): void => {
      fail(error);
    };
    const onClose = (): void => {
      fail(new Error("the session bus closed during authentication"));
    };
    const onData = (chunk: Uint8Array): void => {
      const merged = new Uint8Array(buffer.length + chunk.length);
      merged.set(buffer);
      merged.set(chunk, buffer.length);
      buffer = merged;
      const lineEnd = crlfAt(buffer);
      if (lineEnd < 0) {
        if (buffer.length > 1024) {
          fail(
            new Error("the session bus sent an oversized authentication reply"),
          );
        }
        return;
      }
      const line = new TextDecoder().decode(buffer.subarray(0, lineEnd));
      if (!/^OK [0-9A-Fa-f]{32}$/.test(line)) {
        fail(
          new Error("the session bus did not accept EXTERNAL authentication"),
        );
        return;
      }
      settled = true;
      cleanup();
      const rest = buffer.slice(lineEnd + 2);
      socket.write("BEGIN\r\n");
      resolve(rest);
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
  private serial = 0;
  private closed = false;
  private readonly decoder = new DBusFrameDecoder();
  private readonly pending = new Map<number, PendingCall>();
  private readonly signals = new Set<SignalSubscription>();
  private readonly exports = new Map<string, ExportRecord>();
  /** Well-known name to current unique owner, kept fresh by NameOwnerChanged. */
  private readonly nameOwners = new Map<string, string>();
  private busWatch: Promise<void> | undefined;

  constructor(socket: DuplexLike, initial: Uint8Array = new Uint8Array(0)) {
    this.socket = socket;
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
    if (initial.length > 0) this.feed(initial);
  }

  private readonly socket: DuplexLike;

  private readonly onData = (chunk: Uint8Array): void => {
    this.feed(chunk);
  };

  private readonly onError = (error: Error): void => {
    this.fail(error);
  };

  private readonly onClose = (): void => {
    this.fail(
      new DBusError(ERROR_DISCONNECTED, "the session bus connection closed"),
    );
  };

  private feed(chunk: Uint8Array): void {
    if (this.closed) return;
    try {
      for (const message of this.decoder.push(chunk)) this.dispatch(message);
    } catch (error) {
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
        if (message.replySerial === undefined) return;
        const call = this.pending.get(message.replySerial);
        if (call === undefined || !replyMatches(call, message)) return;
        this.takePending(message.replySerial)?.resolve({
          signature: message.signature,
          body: message.body,
        });
        return;
      }
      case MESSAGE_TYPE_ERROR: {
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
        return;
      }
      case MESSAGE_TYPE_METHOD_CALL:
        void this.handleCall(message).catch(() => {
          // handleCall already answers its peer; nothing else may escape here.
        });
        return;
      default:
        return;
    }
  }

  private async handleCall(message: DBusMessageIn): Promise<void> {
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
  const connect = options.connect ?? defaultConnect;
  const addresses = parseBusAddress(address);
  let lastError: unknown;

  for (const candidate of addresses) {
    let socket: DuplexLike | undefined;
    let connection: Connection | undefined;
    try {
      socket = await connect(candidate.path, candidate.abstract);
      const rest = await authenticate(socket, uid);
      connection = new Connection(socket, rest);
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
