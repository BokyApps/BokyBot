import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectSessionBus, DBusError, type DuplexLike } from "./dbus.ts";
import {
  DBusFrameDecoder,
  type DBusMessageIn,
  type DBusValue,
  DBusWireError,
  decodeMessage,
  encodeMessage,
  MAX_MESSAGE_BYTES,
  marshalBody,
  parseSignature,
  unmarshalBody,
  Variant,
} from "./dbus-wire.ts";
import {
  CLIENT_INTERFACE,
  CLIENT_NAME,
  CLIENT_PATH,
  closeFakeBusFixtures,
  collect,
  connectToFakeBus,
  FakeBus,
  openPeer,
  sendPinged,
  TEST_INTERFACE,
  TEST_PATH,
  TEST_UID,
  trackConnection,
  waitFor,
} from "./testing/fake-bus.ts";

// ── Fixtures ───────────────────────────────────────────────────────────────────

const dirs: string[] = [];

afterEach(async () => {
  await closeFakeBusFixtures();
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "boky-scratch-"));
  dirs.push(dir);
  return dir;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const HELLO_HEX =
  "6c01000100000000010000006d00000001016f00150000002f6f72672f667265" +
  "656465736b746f702f4442757300000002017300140000006f72672e66726565" +
  "6465736b746f702e4442757300000000030173000500000048656c6c6f000000" +
  "06017300140000006f72672e667265656465736b746f702e4442757300000000";

const YV_HEX = "0701730002000000686900";

const ASV_HEX =
  "280000000000000005000000616c70686100017300000000030000006f6e6500" +
  "0400000062657461000175002a000000";

const BIG_ENDIAN_HEX =
  "4202000100000007000000050000002f0301730000000004506f6e670000000005" +
  "0175000000000906017300000000043a312e3500000000080167000173000000" +
  "0000026f6b00";

// ── Wire format ────────────────────────────────────────────────────────────────

describe("RA-11a the wire format", () => {
  test("every basic type survives a round trip", () => {
    const signature = "ybnqiuxtdhsog";
    const body: DBusValue[] = [
      255,
      true,
      -32768,
      65535,
      -2147483648,
      4294967295,
      -9223372036854775808n,
      18446744073709551615n,
      1.5,
      3,
      "hello",
      "/org/freedesktop/portal/desktop",
      "a{sv}",
    ];
    expect(unmarshalBody(signature, marshalBody(signature, body))).toEqual(
      body,
    );
  });

  test("nested containers, variants of structs and dictionaries round trip", () => {
    const signature = "a(ii)a{sv}(yv)";
    const body: DBusValue[] = [
      [
        [1, 2],
        [3, 4],
      ],
      new Map<DBusValue, DBusValue>([
        ["title", new Variant("s", "a window")],
        ["count", new Variant("u", 7)],
        ["size", new Variant("(ii)", [1280, 800])],
        ["names", new Variant("as", ["one", "two"])],
        ["bytes", new Variant("ay", [1, 2, 3])],
      ]),
      [9, new Variant("(ii)", [5, 6])],
    ];
    expect(unmarshalBody(signature, marshalBody(signature, body))).toEqual(
      body,
    );
  });

  test("a Hello method call matches the hand-computed byte layout", () => {
    const encoded = encodeMessage({
      type: 1,
      serial: 1,
      path: "/org/freedesktop/DBus",
      interface: "org.freedesktop.DBus",
      member: "Hello",
      destination: "org.freedesktop.DBus",
      signature: "",
      body: [],
    });
    expect(encoded.length).toBe(128);
    expect(hex(encoded)).toBe(HELLO_HEX);
  });

  test("a (yv) header field matches the hand-computed byte layout", () => {
    const encoded = marshalBody("(yv)", [[7, new Variant("s", "hi")]]);
    expect(hex(encoded)).toBe(YV_HEX);
    expect(unmarshalBody("(yv)", encoded)).toEqual([
      [7, new Variant("s", "hi")],
    ]);
  });

  test("an a{sv} with a string and a uint32 matches the hand-computed byte layout", () => {
    const entries = new Map<DBusValue, DBusValue>([
      ["alpha", new Variant("s", "one")],
      ["beta", new Variant("u", 42)],
    ]);
    const encoded = marshalBody("a{sv}", [entries]);
    expect(hex(encoded)).toBe(ASV_HEX);
    expect(unmarshalBody("a{sv}", encoded)).toEqual([entries]);
  });

  test("a big-endian message decodes field by field", () => {
    const message = decodeMessage(
      Uint8Array.from(Buffer.from(BIG_ENDIAN_HEX, "hex")),
    );
    expect(message).toMatchObject({
      type: 2,
      serial: 5,
      member: "Pong",
      replySerial: 9,
      destination: ":1.5",
      signature: "s",
    });
    expect(message.body).toEqual(["ok"]);
  });

  test("a body is rejected when its value count differs from the signature", () => {
    expect(() => marshalBody("ss", ["one"])).toThrow(DBusWireError);
  });

  test("a byte outside 0..255 is rejected", () => {
    expect(() => marshalBody("y", [256])).toThrow(DBusWireError);
    expect(() => marshalBody("y", [-1])).toThrow(DBusWireError);
  });
});

describe("RA-11a malformed input fails closed", () => {
  test("a truncated message names the header rule", () => {
    const full = Uint8Array.from(Buffer.from(HELLO_HEX, "hex"));
    expect(() => decodeMessage(full.subarray(0, 100))).toThrow(DBusWireError);
  });

  test("an unknown signature type is rejected", () => {
    expect(() => parseSignature("z")).toThrow(DBusWireError);
    expect(() => parseSignature("")).not.toThrow();
  });

  test("an array length past the end of the body is rejected", () => {
    expect(() => unmarshalBody("ay", Uint8Array.of(0x10, 0, 0, 0))).toThrow(
      DBusWireError,
    );
  });

  test("a signature nested 33 levels deep is rejected", () => {
    expect(() => parseSignature(`${"a".repeat(33)}y`)).toThrow(DBusWireError);
  });

  test("a message above the 16 MiB cap is rejected before allocation", () => {
    const header = new Uint8Array(16);
    header[0] = 0x6c;
    header[1] = 1;
    header[3] = 1;
    new DataView(header.buffer).setUint32(4, MAX_MESSAGE_BYTES + 1, true);
    new DataView(header.buffer).setUint32(8, 1, true);
    expect(() => decodeMessage(header)).toThrow(DBusWireError);
    expect(() => new DBusFrameDecoder().push(header)).toThrow(DBusWireError);
  });

  test("an error message never echoes the malformed value", () => {
    let message = "";
    try {
      marshalBody("o", ["/secret value"]);
    } catch (error) {
      expect(error).toBeInstanceOf(DBusWireError);
      message = (error as DBusWireError).message;
    }
    expect(message).not.toContain("secret");
  });

  test("a stream decoder handles a message split byte by byte", () => {
    const encoded = encodeMessage({
      type: 2,
      serial: 3,
      signature: "s",
      body: ["ok"],
    });
    const decoder = new DBusFrameDecoder();
    const messages: DBusMessageIn[] = [];
    for (const byte of encoded) {
      messages.push(...decoder.push(Uint8Array.of(byte)));
    }
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).toEqual(["ok"]);
  });

  test("a stream decoder handles two messages in one write", () => {
    const first = encodeMessage({
      type: 2,
      serial: 4,
      signature: "s",
      body: ["a"],
    });
    const second = encodeMessage({
      type: 2,
      serial: 5,
      signature: "s",
      body: ["b"],
    });
    const joined = new Uint8Array(first.length + second.length);
    joined.set(first);
    joined.set(second, first.length);
    const messages = new DBusFrameDecoder().push(joined);
    expect(messages.map((message) => message.serial)).toEqual([4, 5]);
  });
});

// ── The connection ────────────────────────────────────────────────────────────

describe("RA-11a the connection", () => {
  test("Hello gives the client its unique name", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    expect(connection.uniqueName).toBe(CLIENT_NAME);
  });

  test("a method call gets its reply body and signature", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    const reply = await connection.call({
      destination: "org.bokybot.Test",
      path: TEST_PATH,
      interface: TEST_INTERFACE,
      member: "Echo",
      signature: "su",
      body: ["hello", 7],
    });
    expect(reply).toEqual({ signature: "su", body: ["hello", 7] });
  });

  test("an error reply becomes a DBusError with its name and detail", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    let caught: unknown;
    try {
      await connection.call({
        destination: "org.bokybot.Test",
        path: TEST_PATH,
        interface: TEST_INTERFACE,
        member: "Fail",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DBusError);
    expect((caught as DBusError).name).toBe("org.bokybot.Test.Failed");
    expect((caught as DBusError).detail).toBe("boom");
    expect((caught as DBusError).message).not.toContain("boom");
  });

  test("a signal arrives, and only when its match fits", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    const collector = await collect(
      connection,
      { path: TEST_PATH, interface: TEST_INTERFACE, member: "Pinged" },
      1,
    );
    await connection.call({
      destination: "org.bokybot.Test",
      path: TEST_PATH,
      interface: TEST_INTERFACE,
      member: "EmitPair",
    });
    expect(collector.messages.map((message) => message.body[0])).toEqual([
      "pinged",
    ]);
    await collector.unsubscribe();
  });

  test("unsubscribe removes the match and stops delivery", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    const collector = await collect(
      connection,
      { path: TEST_PATH, interface: TEST_INTERFACE, member: "Pinged" },
      1,
    );
    const call = {
      destination: "org.bokybot.Test",
      path: TEST_PATH,
      interface: TEST_INTERFACE,
      member: "EmitPair",
    } as const;
    await connection.call(call);
    expect(collector.messages).toHaveLength(1);
    await collector.unsubscribe();
    await connection.call(call);
    await delay(20);
    expect(collector.messages).toHaveLength(1);
  });

  test("an exported method answers a call from the bus", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    let seen: DBusMessageIn | undefined;
    const unexport = connection.exportObject(CLIENT_PATH, CLIENT_INTERFACE, {
      Ping: (message) => {
        seen = message;
        return { signature: "s", body: ["pong"] };
      },
    });
    const reply = await connection.call({
      destination: "org.bokybot.Test",
      path: TEST_PATH,
      interface: TEST_INTERFACE,
      member: "AskClient",
    });
    expect(seen).toMatchObject({
      path: CLIENT_PATH,
      interface: CLIENT_INTERFACE,
      member: "Ping",
      signature: "s",
    });
    expect(seen?.body).toEqual(["from-bus"]);
    expect(reply).toEqual({ signature: "s", body: ["pong"] });
    unexport();
  });

  test("an unknown exported method answers UnknownMethod", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    connection.exportObject(CLIENT_PATH, CLIENT_INTERFACE, {});
    const reply = await connection.call({
      destination: "org.bokybot.Test",
      path: TEST_PATH,
      interface: TEST_INTERFACE,
      member: "AskUnknown",
    });
    expect(reply.body).toEqual(["org.freedesktop.DBus.Error.UnknownMethod"]);
  });

  test("a message split byte by byte and two coalesced messages both decode", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    const collector = await collect(
      connection,
      { path: TEST_PATH, interface: TEST_INTERFACE },
      3,
    );
    await connection.call({
      destination: "org.bokybot.Test",
      path: TEST_PATH,
      interface: TEST_INTERFACE,
      member: "Burst",
    });
    const messages = await collector.done;
    expect(messages.map((message) => message.body[0])).toEqual([
      "split",
      "one",
      "two",
    ]);
    await collector.unsubscribe();
  });

  test("a call that never gets an answer times out", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    await expect(
      connection.call(
        {
          destination: "org.bokybot.Test",
          path: TEST_PATH,
          interface: TEST_INTERFACE,
          member: "Hang",
        },
        { timeoutMs: 40 },
      ),
    ).rejects.toMatchObject({ name: "org.freedesktop.DBus.Error.NoReply" });
  });

  test("an abort signal rejects a pending call", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    const controller = new AbortController();
    const pending = connection.call(
      {
        destination: "org.bokybot.Test",
        path: TEST_PATH,
        interface: TEST_INTERFACE,
        member: "Hang",
      },
      { signal: controller.signal, timeoutMs: 5000 },
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      name: "org.bokybot.DBus.Aborted",
    });
  });

  test("close rejects pending calls", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    const pending = connection.call(
      {
        destination: "org.bokybot.Test",
        path: TEST_PATH,
        interface: TEST_INTERFACE,
        member: "Hang",
      },
      { timeoutMs: 5000 },
    );
    let caught: unknown;
    const rejection = pending.then(
      () => {
        caught = new Error("the call resolved after close");
      },
      (error: unknown) => {
        caught = error;
      },
    );
    connection.close();
    await rejection;
    expect(caught).toBeInstanceOf(DBusError);
    expect((caught as DBusError).name).toBe(
      "org.freedesktop.DBus.Error.Disconnected",
    );
  });

  test("a bus that rejects EXTERNAL authentication fails the connect", async () => {
    const bus = await FakeBus.start(await scratchDir(), { rejectAuth: true });
    await expect(
      connectSessionBus({
        address: `unix:path=${bus.path}`,
        env: {},
        uid: TEST_UID,
      }),
    ).rejects.toThrow(/authentication/);
  });

  test("the first usable unix address in the list wins", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectSessionBus({
      address: `unix:path=${join(await scratchDir(), "missing")};unix:path=${bus.path}`,
      env: {},
      uid: TEST_UID,
    });
    trackConnection(connection);
    expect(connection.uniqueName).toBe(CLIENT_NAME);
  });

  test("a non-unix address is refused", async () => {
    await expect(
      connectSessionBus({
        address: "tcp:host=127.0.0.1,port=1",
        env: {},
        uid: TEST_UID,
      }),
    ).rejects.toThrow(/unix transport/);
  });

  test("RequestName returns the bus's result", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    expect(await connection.requestName?.("org.bokybot.Test")).toBe(1);
  });

  test("an injected connect receives the transport kind", async () => {
    const seen: { path: string; abstract: boolean }[] = [];
    const connect = async (
      path: string,
      abstract: boolean,
    ): Promise<DuplexLike> => {
      seen.push({ path, abstract });
      throw new Error("not used");
    };
    await expect(
      connectSessionBus({
        address: "unix:abstract=my-bus",
        env: {},
        uid: TEST_UID,
        connect,
      }),
    ).rejects.toThrow("not used");
    expect(seen).toEqual([{ path: "my-bus", abstract: true }]);
  });
});

// ── Sender checks ─────────────────────────────────────────────────────────────

describe("RA-11a sender checks", () => {
  test("a signal from another connection cannot pass as a well-known sender", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    const owner = await openPeer(bus);
    const attacker = await openPeer(bus);
    bus.setNameOwner("org.bokybot.Signal", owner.uniqueName);

    const received: DBusMessageIn[] = [];
    const unsubscribe = await connection.onSignal(
      {
        sender: "org.bokybot.Signal",
        path: TEST_PATH,
        interface: TEST_INTERFACE,
        member: "Pinged",
      },
      (message) => received.push(message),
    );

    // The bus overwrites the sender header with the attacker's unique name, so
    // only resolving the well-known name at subscribe time catches this.
    sendPinged(attacker, "forged");
    await delay(30);
    expect(received).toHaveLength(0);

    sendPinged(owner, "real");
    await waitFor(() => received.length === 1);
    expect(received.map((message) => message.body[0])).toEqual(["real"]);
    expect(received[0]?.sender).toBe(owner.uniqueName);
    await unsubscribe();
  });

  test("NameOwnerChanged moves a signal subscription to the new owner", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    const oldOwner = await openPeer(bus);
    const newOwner = await openPeer(bus);
    bus.setNameOwner("org.bokybot.Signal", oldOwner.uniqueName);

    const received: DBusMessageIn[] = [];
    const unsubscribe = await connection.onSignal(
      {
        sender: "org.bokybot.Signal",
        path: TEST_PATH,
        interface: TEST_INTERFACE,
        member: "Pinged",
      },
      (message) => received.push(message),
    );

    sendPinged(oldOwner, "old-owner");
    await waitFor(() => received.length === 1);

    bus.setNameOwner("org.bokybot.Signal", newOwner.uniqueName);
    await delay(30);
    sendPinged(oldOwner, "old-owner-again");
    await delay(30);
    expect(received).toHaveLength(1);

    sendPinged(newOwner, "new-owner");
    await waitFor(() => received.length === 2);
    expect(received.map((message) => message.body[0])).toEqual([
      "old-owner",
      "new-owner",
    ]);
    expect(received[1]?.sender).toBe(newOwner.uniqueName);
    await unsubscribe();
  });

  test("a well-known sender with no owner delivers nothing until one appears", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    const lateOwner = await openPeer(bus);

    const received: DBusMessageIn[] = [];
    const unsubscribe = await connection.onSignal(
      {
        sender: "org.bokybot.Late",
        path: TEST_PATH,
        interface: TEST_INTERFACE,
        member: "Pinged",
      },
      (message) => received.push(message),
    );

    sendPinged(lateOwner, "before-owner");
    await delay(30);
    expect(received).toHaveLength(0);

    bus.setNameOwner("org.bokybot.Late", lateOwner.uniqueName);
    await delay(30);
    sendPinged(lateOwner, "after-owner");
    await waitFor(() => received.length === 1);
    expect(received.map((message) => message.body[0])).toEqual(["after-owner"]);
    await unsubscribe();
  });

  test("a forged reply or error from another connection never settles a call", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    const service = await openPeer(bus);
    const attacker = await openPeer(bus);
    bus.setNameOwner("org.bokybot.Service", service.uniqueName);

    const pending = connection.call({
      destination: "org.bokybot.Service",
      path: TEST_PATH,
      interface: TEST_INTERFACE,
      member: "Echo",
      signature: "s",
      body: ["hello"],
    });
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    const call = await service.waitFor(
      (message) => message.type === 1 && message.member === "Echo",
    );
    expect(call.sender).toBe(connection.uniqueName);

    attacker.send({
      type: 2,
      serial: attacker.nextSerial(),
      replySerial: call.serial,
      destination: connection.uniqueName,
      sender: "org.bokybot.Service",
      signature: "s",
      body: ["forged"],
    });
    attacker.send({
      type: 3,
      serial: attacker.nextSerial(),
      replySerial: call.serial,
      destination: connection.uniqueName,
      errorName: "org.bokybot.Test.Forged",
      signature: "s",
      body: ["forged"],
    });
    await delay(50);
    expect(settled).toBe(false);

    service.send({
      type: 2,
      serial: service.nextSerial(),
      replySerial: call.serial,
      destination: connection.uniqueName,
      signature: "s",
      body: ["real"],
    });
    await expect(pending).resolves.toEqual({
      signature: "s",
      body: ["real"],
    });
  });

  test("the bus's own error settles a call even when a service was expected", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);
    const service = await openPeer(bus);
    const attacker = await openPeer(bus);
    bus.setNameOwner("org.bokybot.Service", service.uniqueName);

    const pending = connection.call({
      destination: "org.bokybot.Service",
      path: TEST_PATH,
      interface: TEST_INTERFACE,
      member: "Hang",
    });
    void pending.catch(() => {
      // The assertion below still sees the rejection.
    });
    const call = await service.waitFor(
      (message) => message.type === 1 && message.member === "Hang",
    );

    attacker.send({
      type: 3,
      serial: attacker.nextSerial(),
      replySerial: call.serial,
      destination: connection.uniqueName,
      errorName: "org.bokybot.Test.Forged",
      signature: "s",
      body: ["forged"],
    });
    await delay(50);

    bus.sendBusError(
      connection.uniqueName,
      call.serial,
      "org.freedesktop.DBus.Error.ServiceUnknown",
      "not activatable",
    );
    await expect(pending).rejects.toMatchObject({
      name: "org.freedesktop.DBus.Error.ServiceUnknown",
    });
  });

  test("a call to a well-known name with no owner is refused without sending", async () => {
    const bus = await FakeBus.start(await scratchDir());
    const connection = await connectToFakeBus(bus);

    await expect(
      connection.call({
        destination: "org.bokybot.Missing",
        path: TEST_PATH,
        interface: TEST_INTERFACE,
        member: "Echo",
      }),
    ).rejects.toMatchObject({
      name: "org.freedesktop.DBus.Error.ServiceUnknown",
    });
    expect(
      bus.received.filter((message) => message.member === "Echo"),
    ).toHaveLength(0);
  });
});
