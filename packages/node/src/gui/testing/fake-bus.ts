/**
 * An in-process D-Bus daemon for tests (RA-11a, RA-11c): a real unix socket speaking the
 * wire format, so the production client runs unmodified, with no dbus-daemon and no
 * desktop anywhere. `dbus.test.ts` uses it for the client itself; the Wayland backend's
 * tests add fake portal, GNOME Shell and KWin services on top of it.
 *
 * The bus behaves the way a real one must for the client's sender checks to mean
 * something: it overwrites every relayed message's sender with the connection that sent
 * it, and `signal()` lets a test send from a chosen unique name. A fake service is
 * handled by the bus but replies as `org.freedesktop.DBus`'s own unique name, which is
 * what a well-known name with no separate peer (the shape every portal test needs)
 * resolves to.
 */
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { join } from "node:path";
import {
  connectSessionBus,
  type DBusConnection,
  type DBusSignalMatch,
} from "../dbus.ts";
import {
  DBusFrameDecoder,
  type DBusMessageIn,
  type DBusMessageOut,
  type DBusValue,
  encodeMessage,
} from "../dbus-wire.ts";

export const CLIENT_NAME = ":1.42";
/** The bus driver's unique name; every message it sends carries it as the sender. */
export const FAKE_BUS_NAME = "org.freedesktop.DBus";
export const TEST_PATH = "/test";
export const TEST_INTERFACE = "org.bokybot.Test";
export const CLIENT_PATH = "/client";
export const CLIENT_INTERFACE = "org.bokybot.Client";
export const TEST_UID = 1000;

const BUS_NAME = FAKE_BUS_NAME;
const GUID = "0123456789abcdef0123456789abcdef";

/** One method's answer, as the bus sends it back. */
export interface InterfaceReply {
  readonly signature: string;
  readonly body: DBusValue[];
}

/** A fake service's method dispatcher. `undefined` means "no such method". */
export type FakeService = (
  message: DBusMessageIn,
) => InterfaceReply | undefined | Promise<InterfaceReply | undefined>;

/** A signal a test (or a fake service) sends to the client under test. */
export interface FakeSignal {
  readonly destination?: string;
  readonly path: string;
  readonly interface: string;
  readonly member: string;
  readonly signature: string;
  readonly body: DBusValue[];
}

interface PendingClientCall {
  readonly resolve: (message: DBusMessageIn) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface SocketState {
  buffer: Uint8Array;
  phase: "auth" | "begin" | "messages" | "done";
  readonly decoder: DBusFrameDecoder;
  uniqueName?: string;
}

const buses: FakeBus[] = [];

export class FakeBus {
  private serial = 0;
  private nextPeer = 42;
  private readonly sockets = new Set<Socket>();
  private readonly peers = new Map<Socket, SocketState>();
  private readonly byUniqueName = new Map<string, Socket>();
  private readonly names = new Map<string, string>();
  private readonly services = new Map<string, FakeService>();
  private readonly clientCalls = new Map<number, PendingClientCall>();
  private clientSocket: Socket | undefined;
  private clientName: string | undefined;
  /** Every method call the bus received, for "nothing was sent" assertions. */
  readonly received: DBusMessageIn[] = [];

  constructor(
    readonly path: string,
    private readonly server: Server,
    private readonly rejectAuth: boolean,
  ) {
    server.on("connection", (socket) => this.accept(socket));
    // The fake bus also answers org.bokybot.Test's methods, like a running service.
    this.names.set("org.bokybot.Test", BUS_NAME);
  }

  static async start(
    dir: string,
    options: { rejectAuth?: boolean } = {},
  ): Promise<FakeBus> {
    const path = join(dir, "bus");
    const server = createServer();
    const bus = new FakeBus(path, server, options.rejectAuth ?? false);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    buses.push(bus);
    return bus;
  }

  /** Registers a well-known name owned by the bus itself and its method dispatcher. */
  serve(name: string, handler: FakeService): void {
    this.services.set(name, handler);
    this.setNameOwner(name, BUS_NAME);
  }

  /** Removes a fake service; calls to it then fail with ServiceUnknown. */
  unserve(name: string): void {
    this.services.delete(name);
    this.setNameOwner(name, "");
    this.names.delete(name);
  }

  async stop(): Promise<void> {
    const at = buses.indexOf(this);
    if (at >= 0) buses.splice(at, 1);
    this.services.clear();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.peers.clear();
    this.byUniqueName.clear();
    for (const call of this.clientCalls.values()) {
      clearTimeout(call.timer);
      call.reject(new Error("the fake bus stopped"));
    }
    this.clientCalls.clear();
    await new Promise<void>((resolve) => {
      if (!this.server.listening) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
    });
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    const state: SocketState = {
      buffer: new Uint8Array(0),
      phase: "auth",
      decoder: new DBusFrameDecoder(),
    };
    this.peers.set(socket, state);
    socket.on("error", () => {
      // A peer that fails authentication destroys its side; that is the point.
    });
    socket.on("close", () => this.onPeerClose(socket, state));
    socket.on("data", (chunk: Uint8Array) => {
      this.onSocketData(socket, state, chunk);
    });
  }

  private onPeerClose(socket: Socket, state: SocketState): void {
    this.sockets.delete(socket);
    this.peers.delete(socket);
    const name = state.uniqueName;
    if (name === undefined) return;
    this.byUniqueName.delete(name);
    for (const [wellKnown, owner] of [...this.names]) {
      if (owner !== name) continue;
      this.names.delete(wellKnown);
      this.emitNameOwnerChanged(wellKnown, name, "");
    }
  }

  private onSocketData(
    socket: Socket,
    state: SocketState,
    chunk: Uint8Array,
  ): void {
    if (state.phase === "done") return;
    if (state.phase === "messages") {
      this.onMessages(socket, state, chunk);
      return;
    }
    const merged = new Uint8Array(state.buffer.length + chunk.length);
    merged.set(state.buffer);
    merged.set(chunk, state.buffer.length);
    state.buffer = merged;
    for (;;) {
      const end = crlfAt(state.buffer);
      if (end < 0) return;
      const line = Buffer.from(state.buffer.subarray(0, end)).toString(
        "latin1",
      );
      const rest = state.buffer.slice(end + 2);
      state.buffer = rest;
      if (state.phase === "auth") {
        if (this.rejectAuth) {
          socket.write("REJECTED EXTERNAL\r\n");
          state.phase = "done";
          return;
        }
        const text = line.startsWith("\0") ? line.slice(1) : line;
        const expected = `AUTH EXTERNAL ${Buffer.from(
          String(TEST_UID),
          "ascii",
        ).toString("hex")}`;
        if (text !== expected) {
          socket.write("ERROR\r\n");
          state.phase = "done";
          return;
        }
        socket.write(`OK ${GUID}\r\n`);
        state.phase = "begin";
        continue;
      }
      if (state.phase === "begin") {
        if (line !== "BEGIN") {
          state.phase = "done";
          return;
        }
        state.phase = "messages";
        state.uniqueName = `:1.${this.nextPeer++}`;
        this.byUniqueName.set(state.uniqueName, socket);
        if (this.clientSocket === undefined) {
          this.clientSocket = socket;
          this.clientName = state.uniqueName;
        }
        if (state.buffer.length > 0) {
          const pending = state.buffer;
          state.buffer = new Uint8Array(0);
          this.onMessages(socket, state, pending);
        }
        return;
      }
    }
  }

  private onMessages(
    socket: Socket,
    state: SocketState,
    chunk: Uint8Array,
  ): void {
    for (const message of state.decoder.push(chunk)) {
      this.onClientMessage(socket, state, message);
    }
  }

  /**
   * Relays a message the way a real bus would: it rewrites the sender to the
   * connection that sent it, so a peer cannot claim to be another name.
   */
  private onClientMessage(
    socket: Socket,
    state: SocketState,
    message: DBusMessageIn,
  ): void {
    const sender = state.uniqueName ?? "";
    if (message.type === 1) {
      // A real bus writes the sending connection into every message it relays.
      const received: DBusMessageIn = { ...message, sender };
      this.received.push(received);
      const destination = message.destination ?? BUS_NAME;
      const target = this.peerFor(destination);
      if (target !== undefined) {
        this.relay(target, message, sender);
        return;
      }
      if (destination !== BUS_NAME && !this.names.has(destination)) {
        this.sendError(
          socket,
          message,
          "org.freedesktop.DBus.Error.ServiceUnknown",
          "the name has no owner",
        );
        return;
      }
      this.handleBusCall(socket, state, received);
      return;
    }
    if (message.type === 2 || message.type === 3) {
      const destination = message.destination;
      if (destination !== undefined && destination !== BUS_NAME) {
        const target = this.peerFor(destination);
        if (target !== undefined) {
          this.relay(target, message, sender);
          return;
        }
      }
      if (message.replySerial === undefined) return;
      const call = this.clientCalls.get(message.replySerial);
      if (call !== undefined) {
        this.clientCalls.delete(message.replySerial);
        clearTimeout(call.timer);
        call.resolve(message);
      }
      return;
    }
    if (message.type !== 4) return;
    if (message.destination !== undefined) {
      const target = this.peerFor(message.destination);
      if (target !== undefined) this.relay(target, message, sender);
      return;
    }
    for (const target of this.peers.keys()) {
      if (target === socket) continue;
      this.relay(target, message, sender);
    }
  }

  private handleBusCall(
    socket: Socket,
    state: SocketState,
    message: DBusMessageIn,
  ): void {
    const destination = message.destination ?? BUS_NAME;
    const service = this.services.get(destination);
    if (service !== undefined) {
      void this.runService(socket, service, message, destination);
      return;
    }
    switch (message.member) {
      case "Hello":
        this.reply(socket, message, {
          signature: "s",
          body: [state.uniqueName ?? ""],
        });
        return;
      case "AddMatch":
      case "RemoveMatch":
        this.reply(socket, message, { signature: "", body: [] });
        return;
      case "GetNameOwner": {
        const name = message.body[0];
        const owner =
          typeof name === "string"
            ? name === BUS_NAME
              ? BUS_NAME
              : this.names.get(name)
            : undefined;
        if (owner === undefined) {
          this.sendError(
            socket,
            message,
            "org.freedesktop.DBus.Error.NameHasNoOwner",
            "the name has no owner",
          );
          return;
        }
        this.reply(socket, message, { signature: "s", body: [owner] });
        return;
      }
      case "Echo":
        this.reply(socket, message, {
          signature: message.signature,
          body: message.body,
        });
        return;
      case "Fail":
        this.sendError(socket, message, "org.bokybot.Test.Failed", "boom");
        return;
      case "Hang":
        return;
      case "EmitPair":
        this.sendSignal("Pinged", "pinged");
        this.sendSignal("Other", "other");
        this.reply(socket, message, { signature: "", body: [] });
        return;
      case "Burst":
        this.reply(socket, message, { signature: "", body: [] });
        void this.sendBurst();
        return;
      case "AskClient":
        void this.askClient(socket, message);
        return;
      case "AskUnknown":
        void this.askUnknown(socket, message);
        return;
      case "RequestName": {
        const name = message.body[0];
        if (typeof name === "string" && state.uniqueName !== undefined) {
          this.setNameOwner(name, state.uniqueName);
        }
        this.reply(socket, message, { signature: "u", body: [1] });
        return;
      }
      default:
        this.sendError(
          socket,
          message,
          "org.freedesktop.DBus.Error.UnknownMethod",
          "unknown method",
        );
        return;
    }
  }

  /** Answers a call to a fake service, as that service's owner. */
  private async runService(
    socket: Socket,
    service: FakeService,
    call: DBusMessageIn,
    name: string,
  ): Promise<void> {
    let reply: InterfaceReply | undefined;
    try {
      reply = await service(call);
    } catch {
      this.sendError(
        socket,
        call,
        "org.bokybot.Test.Failed",
        "the service failed",
      );
      return;
    }
    if (reply === undefined) {
      this.sendError(
        socket,
        call,
        "org.freedesktop.DBus.Error.UnknownMethod",
        "unknown method",
      );
      return;
    }
    this.replyAs(socket, call, reply, this.names.get(name) ?? BUS_NAME);
  }

  /**
   * Sends a signal from `sender` (a unique name, or the bus's own name for a fake
   * service). With no destination it reaches every peer, like a real broadcast.
   */
  signal(sender: string, message: FakeSignal): void {
    const out: DBusMessageOut = {
      type: 4,
      serial: this.nextSerial(),
      path: message.path,
      interface: message.interface,
      member: message.member,
      sender,
      signature: message.signature,
      body: message.body,
      ...(message.destination === undefined
        ? {}
        : { destination: message.destination }),
    };
    if (message.destination !== undefined) {
      const target = this.byUniqueName.get(message.destination);
      if (target !== undefined) this.send(target, out);
      return;
    }
    for (const target of this.peers.keys()) this.send(target, out);
  }

  /** Test hook: give a well-known name an owner and tell every peer. */
  setNameOwner(name: string, uniqueName: string): void {
    const previous = this.names.get(name) ?? "";
    this.names.set(name, uniqueName);
    this.emitNameOwnerChanged(name, previous, uniqueName);
  }

  /** Test hook: an error the bus sends on a destination's behalf. */
  sendBusError(
    destination: string,
    replySerial: number,
    name: string,
    detail: string,
  ): void {
    const socket = this.byUniqueName.get(destination);
    if (socket === undefined) return;
    this.send(socket, {
      type: 3,
      serial: this.nextSerial(),
      replySerial,
      destination,
      errorName: name,
      sender: BUS_NAME,
      signature: "s",
      body: [detail],
    });
  }

  private emitNameOwnerChanged(
    name: string,
    oldOwner: string,
    newOwner: string,
  ): void {
    const message: DBusMessageOut = {
      type: 4,
      serial: this.nextSerial(),
      path: "/org/freedesktop/DBus",
      interface: "org.freedesktop.DBus",
      member: "NameOwnerChanged",
      sender: BUS_NAME,
      signature: "sss",
      body: [name, oldOwner, newOwner],
    };
    for (const socket of this.peers.keys()) this.send(socket, message);
  }

  private peerFor(name: string): Socket | undefined {
    const unique = name.startsWith(":") ? name : this.names.get(name);
    return unique === undefined ? undefined : this.byUniqueName.get(unique);
  }

  private relay(target: Socket, message: DBusMessageIn, sender: string): void {
    this.send(target, {
      type: message.type,
      serial: message.serial,
      flags: message.flags,
      ...(message.path === undefined ? {} : { path: message.path }),
      ...(message.interface === undefined
        ? {}
        : { interface: message.interface }),
      ...(message.member === undefined ? {} : { member: message.member }),
      ...(message.errorName === undefined
        ? {}
        : { errorName: message.errorName }),
      ...(message.replySerial === undefined
        ? {}
        : { replySerial: message.replySerial }),
      ...(message.destination === undefined
        ? {}
        : { destination: message.destination }),
      sender,
      signature: message.signature,
      body: message.body,
    });
  }

  private async askClient(socket: Socket, call: DBusMessageIn): Promise<void> {
    const reply = await this.callClient({
      member: "Ping",
      signature: "s",
      body: ["from-bus"],
    });
    if (reply.type === 3) {
      this.sendError(
        socket,
        call,
        reply.errorName ?? "org.bokybot.Test.Failed",
        "the client failed",
      );
      return;
    }
    this.reply(socket, call, {
      signature: reply.signature,
      body: reply.body,
    });
  }

  private async askUnknown(socket: Socket, call: DBusMessageIn): Promise<void> {
    const reply = await this.callClient({
      member: "Nope",
      signature: "",
      body: [],
    });
    this.reply(socket, call, {
      signature: "s",
      body: [reply.errorName ?? "missing"],
    });
  }

  /**
   * Calls a method on the (first) client connection under test. Used by a fake compositor
   * to call the object the helper exported, as KWin's `callDBus` does.
   */
  callClient(call: {
    path?: string;
    interface?: string;
    member: string;
    signature: string;
    body: DBusValue[];
    timeoutMs?: number;
  }): Promise<DBusMessageIn> {
    const serial = this.nextSerial();
    const socket = this.clientSocket;
    if (socket === undefined) {
      return Promise.reject(new Error("no authenticated client"));
    }
    const destination = this.clientName ?? CLIENT_NAME;
    return new Promise<DBusMessageIn>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.clientCalls.delete(serial);
        reject(new Error("the client did not answer"));
      }, call.timeoutMs ?? 2000);
      this.clientCalls.set(serial, { resolve, reject, timer });
      this.send(socket, {
        type: 1,
        serial,
        path: call.path ?? CLIENT_PATH,
        interface: call.interface ?? CLIENT_INTERFACE,
        member: call.member,
        destination,
        sender: BUS_NAME,
        signature: call.signature,
        body: call.body,
      });
    });
  }

  private async sendBurst(): Promise<void> {
    const split = this.signalMessage("Split", "split");
    for (const byte of split) {
      this.clientSocket?.write(Uint8Array.of(byte));
      await delay(1);
    }
    const first = this.signalMessage("Coalesced", "one");
    const second = this.signalMessage("Coalesced", "two");
    const joined = new Uint8Array(first.length + second.length);
    joined.set(first);
    joined.set(second, first.length);
    this.clientSocket?.write(joined);
  }

  private sendSignal(member: string, text: string): void {
    this.clientSocket?.write(this.signalMessage(member, text));
  }

  private signalMessage(member: string, text: string): Uint8Array {
    return encodeMessage({
      type: 4,
      serial: this.nextSerial(),
      path: TEST_PATH,
      interface: TEST_INTERFACE,
      member,
      sender: BUS_NAME,
      signature: "s",
      body: [text],
    });
  }

  private reply(
    socket: Socket,
    call: DBusMessageIn,
    reply: InterfaceReply,
  ): void {
    this.replyAs(socket, call, reply, BUS_NAME);
  }

  private replyAs(
    socket: Socket,
    call: DBusMessageIn,
    reply: InterfaceReply,
    sender: string,
  ): void {
    this.send(socket, {
      type: 2,
      serial: this.nextSerial(),
      replySerial: call.serial,
      ...(call.sender === undefined ? {} : { destination: call.sender }),
      sender,
      signature: reply.signature,
      body: reply.body,
    });
  }

  private sendError(
    socket: Socket,
    call: DBusMessageIn,
    name: string,
    detail: string,
  ): void {
    this.send(socket, {
      type: 3,
      serial: this.nextSerial(),
      replySerial: call.serial,
      errorName: name,
      ...(call.sender === undefined ? {} : { destination: call.sender }),
      sender: BUS_NAME,
      signature: "s",
      body: [detail],
    });
  }

  private send(socket: Socket, message: DBusMessageOut): void {
    if (socket.destroyed) return;
    socket.write(encodeMessage(message));
  }

  private nextSerial(): number {
    this.serial = this.serial >= 0xffffffff ? 1 : this.serial + 1;
    return this.serial;
  }
}

function crlfAt(bytes: Uint8Array): number {
  for (let index = 0; index + 1 < bytes.length; index += 1) {
    if (bytes[index] === 0x0d && bytes[index + 1] === 0x0a) return index;
  }
  return -1;
}

// ── A second peer on the fake bus ─────────────────────────────────────────────

const peerSockets: Socket[] = [];
const connections: DBusConnection[] = [];

interface PeerWaiter {
  readonly predicate: (message: DBusMessageIn) => boolean;
  readonly resolve: (message: DBusMessageIn) => void;
}

export interface TestPeer {
  readonly socket: Socket;
  uniqueName: string;
  readonly received: DBusMessageIn[];
  nextSerial(): number;
  send(message: DBusMessageOut): void;
  call(
    member: string,
    signature: string,
    body: DBusValue[],
  ): Promise<DBusMessageIn>;
  waitFor(
    predicate: (message: DBusMessageIn) => boolean,
  ): Promise<DBusMessageIn>;
}

function mergeBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const merged = new Uint8Array(left.length + right.length);
  merged.set(left);
  merged.set(right, left.length);
  return merged;
}

/** Opens a raw connection to the fake bus, authenticates and says Hello. */
export async function openPeer(bus: FakeBus): Promise<TestPeer> {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const candidate = createConnection({ path: bus.path });
    candidate.once("connect", () => {
      candidate.off("error", reject);
      resolve(candidate);
    });
    candidate.once("error", reject);
  });
  peerSockets.push(socket);
  socket.on("error", () => {
    // The peer is a test fixture; a dead socket only fails its own assertions.
  });

  let authBuffer: Uint8Array = new Uint8Array(0);
  const authLine = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("data", onData);
      reject(new Error("the fake bus did not answer authentication"));
    }, 2000);
    const onData = (chunk: Uint8Array): void => {
      authBuffer = mergeBytes(authBuffer, chunk);
      const end = crlfAt(authBuffer);
      if (end < 0) return;
      clearTimeout(timer);
      socket.off("data", onData);
      const line = Buffer.from(authBuffer.subarray(0, end)).toString("latin1");
      authBuffer = authBuffer.slice(end + 2);
      resolve(line);
    };
    socket.on("data", onData);
  });
  socket.write(Uint8Array.of(0));
  socket.write(
    `AUTH EXTERNAL ${Buffer.from(String(TEST_UID), "ascii").toString("hex")}\r\n`,
  );
  const line = await authLine;
  if (!line.startsWith("OK ")) {
    throw new Error("the fake bus refused EXTERNAL authentication");
  }
  socket.write("BEGIN\r\n");

  const decoder = new DBusFrameDecoder();
  const received: DBusMessageIn[] = [];
  const waiters = new Map<number, PeerWaiter>();
  let waiterId = 0;
  const deliver = (message: DBusMessageIn): void => {
    received.push(message);
    for (const [id, waiter] of [...waiters]) {
      if (!waiter.predicate(message)) continue;
      waiters.delete(id);
      waiter.resolve(message);
    }
  };
  for (const message of decoder.push(authBuffer)) deliver(message);
  socket.on("data", (chunk: Uint8Array) => {
    for (const message of decoder.push(chunk)) deliver(message);
  });

  let serial = 0;
  const peer: TestPeer = {
    socket,
    uniqueName: "",
    received,
    nextSerial(): number {
      serial += 1;
      return serial;
    },
    send(message: DBusMessageOut): void {
      if (socket.destroyed) return;
      socket.write(encodeMessage(message));
    },
    waitFor(predicate): Promise<DBusMessageIn> {
      return new Promise<DBusMessageIn>((resolve, reject) => {
        const id = ++waiterId;
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error("the peer did not receive the expected message"));
        }, 3000);
        waiters.set(id, {
          predicate,
          resolve: (message) => {
            clearTimeout(timer);
            resolve(message);
          },
        });
      });
    },
    async call(member, signature, body): Promise<DBusMessageIn> {
      const callSerial = peer.nextSerial();
      peer.send({
        type: 1,
        serial: callSerial,
        destination: BUS_NAME,
        path: "/org/freedesktop/DBus",
        interface: "org.freedesktop.DBus",
        member,
        signature,
        body,
      });
      return peer.waitFor(
        (message) =>
          (message.type === 2 || message.type === 3) &&
          message.replySerial === callSerial,
      );
    },
  };
  const hello = await peer.call("Hello", "", []);
  const uniqueName = hello.body[0];
  if (typeof uniqueName !== "string") {
    throw new Error("the fake bus did not answer Hello");
  }
  peer.uniqueName = uniqueName;
  return peer;
}

/** Sends the Pinged signal every sender-spoofing test watches for. */
export function sendPinged(peer: TestPeer, text: string): void {
  peer.send({
    type: 4,
    serial: peer.nextSerial(),
    path: TEST_PATH,
    interface: TEST_INTERFACE,
    member: "Pinged",
    signature: "s",
    body: [text],
  });
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("the expected state did not arrive");
    }
    await delay(5);
  }
}

/** A client connection to the fake bus, closed by {@link closeFakeBusFixtures}. */
export async function connectToFakeBus(bus: FakeBus): Promise<DBusConnection> {
  const connection = await connectSessionBus({
    address: `unix:path=${bus.path}`,
    env: {},
    uid: TEST_UID,
  });
  trackConnection(connection);
  return connection;
}

/** Registers a connection a test made itself, so the fixture cleanup closes it. */
export function trackConnection(connection: DBusConnection): void {
  connections.push(connection);
}

/**
 * Closes every client connection, peer socket and bus a test opened through this module.
 * Call it from `afterEach`, so a failed assertion can never leave a listener behind.
 */
export async function closeFakeBusFixtures(): Promise<void> {
  for (const connection of connections.splice(0)) connection.close();
  for (const socket of peerSockets.splice(0)) socket.destroy();
  for (const bus of buses.splice(0)) await bus.stop();
}

export interface Collector {
  readonly messages: DBusMessageIn[];
  readonly done: Promise<DBusMessageIn[]>;
  readonly unsubscribe: () => Promise<void>;
}

export async function collect(
  connection: DBusConnection,
  match: DBusSignalMatch,
  count: number,
): Promise<Collector> {
  const messages: DBusMessageIn[] = [];
  let resolveDone: (messages: DBusMessageIn[]) => void = () => {};
  let rejectDone: (error: Error) => void = () => {};
  const done = new Promise<DBusMessageIn[]>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const timer = setTimeout(() => {
    rejectDone(new Error("the expected signals did not arrive"));
  }, 3000);
  const unsubscribe = await connection.onSignal(match, (message) => {
    messages.push(message);
    if (messages.length === count) {
      clearTimeout(timer);
      resolveDone([...messages]);
    }
  });
  return {
    messages,
    done,
    async unsubscribe(): Promise<void> {
      clearTimeout(timer);
      await unsubscribe();
    },
  };
}
