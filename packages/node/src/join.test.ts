/**
 * N-05: joining by sign-in, then running as the joined device. Against the fake hub (P-04),
 * which implements the pairing contract, plus a hostile stand-in Hub for what the fake one
 * never does (an unsigned call, a different key).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeFrame,
  deriveSessionId,
  ErrorCode,
  encodeRequest,
  encodeResult,
  exportPublicKey,
  generateSigningKeyPair,
  HubToNode,
  keyFingerprint,
  NodeToHub,
  PROTOCOL_VERSION,
  parseVerificationLinkParts,
  sign,
  toolCallSigningInput,
} from "@bokybot/protocol";
import { FakeHub, fixtures } from "@bokybot/protocol/testing";
import { registerEcho } from "./echo.ts";
import {
  type DeviceIdentity,
  IDENTITY_FILE,
  loadIdentity,
  saveIdentity,
} from "./identity.ts";
import { joinHub, printable } from "./join.ts";
import { silentLogger } from "./log.ts";
import { Node } from "./node.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "n05-"));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

async function fakeHub() {
  const hub = await FakeHub.start({ devicePollIntervalMs: 10 });
  cleanups.push(() => hub.stop());
  return hub;
}

/** Joins `hub`, approving with the codes from the verification link the node printed. */
async function joined(hub: FakeHub) {
  let printed = "";
  const joining = joinHub({
    hub: hub.nodeUrl,
    name: "Test laptop",
    deviceInfo: () => fixtures.pcInfo,
    out: (t) => {
      printed += t;
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
  });
  for (let i = 0; i < 200 && !printed.includes("Waiting"); i++) {
    await Bun.sleep(5);
  }
  const link = /http:\/\/127\.0\.0\.1:\d+\/device#[^\s]+/.exec(printed)?.[0];
  const parts = link ? parseVerificationLinkParts(link) : null;
  const userCode = parts?.userCode ?? "";
  const checkCode = parts?.checkCode ?? "";
  await hub.approveDevice(userCode, checkCode);
  return { identity: await joining, printed, userCode, checkCode, link };
}

describe("joining", () => {
  test("register, print a one-click link carrying both codes and a manual fallback, then collect a certificate the pinned key signed", async () => {
    const hub = await fakeHub();
    const { identity, printed, userCode, checkCode, link } = await joined(hub);
    expect(identity.hubKeyId).toBe(hub.hubKeyId);
    expect(identity.certificate.publicKey).toBe(identity.publicKey);
    expect(printed).toContain("open this link and sign in:");
    expect(printed).not.toContain("When asked, type this check code");
    expect(link).toMatch(
      new RegExp(
        `^http://127\\.0\\.0\\.1:\\d+/device#code=${userCode}&check=${checkCode}$`,
      ),
    );
    expect(printed).toContain(checkCode);
    expect(printed).toContain(hub.hubKeyId);
    expect(printed).toContain(
      (await keyFingerprint(identity.publicKey)) ?? "x",
    );
    // Manual fallback preserves the regex shape expected by existing parsers (desktop sidecar).
    expect(
      /check code[^\n]*\n\s*\n\s*([0-9A-Za-z-]{8,10})/.exec(printed)?.[1],
    ).toBe(checkCode);
  });

  test("the identity is saved readable only by its owner, and a widened file is refused", async () => {
    const hub = await fakeHub();
    const { identity } = await joined(hub);
    const dir = tempDir();
    await saveIdentity(dir, identity);
    const loaded = await loadIdentity(dir);
    expect(loaded?.deviceId).toBe(identity.certificate.deviceId);
    if (process.platform !== "win32") {
      chmodSync(join(dir, IDENTITY_FILE), 0o644);
      await expect(loadIdentity(dir)).rejects.toThrow(
        "readable by other users",
      );
    }
    expect(await loadIdentity(tempDir())).toBeNull();
  });

  test("a Hub name can't put terminal escapes on the user's screen", () => {
    expect(printable("Hub\u001b[2J\u0007 name")).toBe("Hub[2J name");
  });
});

describe("running as the joined device", () => {
  test("signs in with the device key and runs calls the Hub signed", async () => {
    const hub = await fakeHub();
    const dir = tempDir();
    await saveIdentity(dir, (await joined(hub)).identity);
    const device = (await loadIdentity(dir)) as DeviceIdentity;
    const node = new Node({
      hubUrl: hub.nodeUrl,
      device,
      logger: silentLogger,
      deviceInfo: () => fixtures.pcInfo,
    });
    registerEcho(node);
    cleanups.push(() => node.stop());
    node.start();
    await node.whenReady(5000);
    expect(node.device?.deviceId).toBe(device.deviceId);
    let outcome: unknown;
    await hub.play(async function* (ctx) {
      outcome = await ctx.callTool({
        deviceId: device.deviceId,
        tool: "echo",
        args: { text: "hi" },
        risk: "read",
      });
      yield { delayMs: 0 };
    });
    expect(outcome).toMatchObject({ status: "ok" });
  });

  test("a Hub showing another key is refused for good, before any credential is sent", async () => {
    const first = await fakeHub();
    const device = (await joined(first)).identity as unknown as DeviceIdentity;
    const impostor = await fakeHub();
    // Same address (DNS taken over, or the Hub reinstalled), another key.
    const node = new Node({
      hubUrl: impostor.nodeUrl,
      device: {
        ...device,
        hub: impostor.nodeUrl,
        deviceId: "dev_x" as never,
        userId: "usr_x" as never,
      },
      logger: silentLogger,
      deviceInfo: () => fixtures.pcInfo,
    });
    cleanups.push(() => node.stop());
    node.start();
    const exit = await node.finished;
    expect(exit).toMatchObject({
      reason: "fatal",
      error: { reason: "hub_key_mismatch" },
    });
    expect(impostor.received.some((c) => c.method === "node.auth")).toBe(false);
  });

  test("a joined device won't connect to any address but the one it joined (no silent relay)", async () => {
    const hub = await fakeHub();
    const device = (await joined(hub)).identity as unknown as DeviceIdentity;
    expect(
      () =>
        new Node({
          hubUrl: "wss://relay.example.com",
          device,
          logger: silentLogger,
        }),
    ).toThrow("different Hub address");
  });

  test("an unsigned tool.call is refused and nothing runs", async () => {
    // A stand-in Hub with the pinned key's fingerprint that skips the signature.
    const keys = await generateSigningKeyPair();
    const hubPublicKey = await exportPublicKey(keys.publicKey);
    const hubKeyId = (await keyFingerprint(hubPublicKey)) ?? "";
    const replies: { id?: unknown; error?: { code: number } }[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: (req, srv) =>
        srv.upgrade(req) ? undefined : new Response("no", { status: 400 }),
      websocket: {
        message(ws, raw) {
          const f = decodeFrame(String(raw));
          if (f.kind === "request" && f.method === "node.hello") {
            ws.send(
              encodeResult(NodeToHub, "node.hello", f.id, {
                protocolVersion: PROTOCOL_VERSION,
                hubVersion: "x",
                nonce: "n".repeat(32),
                heartbeatMs: 30_000,
                maxFrameBytes: 1 << 20,
                hubKeyId,
              }),
            );
          } else if (f.kind === "request" && f.method === "node.auth") {
            ws.send(
              encodeResult(NodeToHub, "node.auth", f.id, {
                deviceId: fixtures.ids.pc,
                userId: fixtures.ids.owner,
                deviceName: "pc",
              }),
            );
            const t = Date.now();
            ws.send(
              encodeRequest(HubToNode, "tool.call", 99, {
                callId: fixtures.ids.call1,
                deviceId: fixtures.ids.pc,
                tool: "echo",
                args: { text: "hi" },
                risk: "read",
                issuedAt: t,
                expiresAt: t + 30_000,
                timeoutMs: 5_000,
              }),
            );
          } else if (f.kind === "error" || f.kind === "result") {
            replies.push(f as never);
          }
        },
      },
    });
    cleanups.push(() => server.stop(true));
    const pc = await generateSigningKeyPair();
    const node = new Node({
      hubUrl: `ws://127.0.0.1:${server.port}`,
      device: {
        hub: `ws://127.0.0.1:${server.port}`,
        hubPublicKey,
        hubKeyId,
        publicKey: await exportPublicKey(pc.publicKey),
        deviceId: fixtures.ids.pc as never,
        userId: fixtures.ids.owner as never,
        deviceName: "pc",
        certificate: {} as never,
        privateKey: pc.privateKey,
      },
      logger: silentLogger,
      deviceInfo: () => fixtures.pcInfo,
    });
    registerEcho(node);
    node.on?.("ready", () => {});
    cleanups.push(() => node.stop());
    node.start();
    for (let i = 0; i < 300 && replies.length === 0; i++) await Bun.sleep(10);
    expect(replies[0]?.error?.code).toBe(ErrorCode.Unauthenticated);
    expect(node.runningCalls).toBe(0);
    // No result ever came back: the call never ran.
    expect(replies.some((r) => "result" in r)).toBe(false);
  });
});

/**
 * H-12 review M3: the node's check of the Hub's signature on a tool.call, beyond "no
 * signature at all". A stand-in Hub with the pinned key sends one call, signed however
 * the case says; only the right key, over this connection's session and these exact
 * fields, may run it. The first case is the control: a good signature does run.
 */
describe("a tool.call runs only with the pinned Hub's signature over this session and these fields", () => {
  type Signer = (ctx: {
    call: Record<string, unknown>;
    sessionId: string;
    hubKey: CryptoKey;
  }) => Promise<{ sig: string; call?: Record<string, unknown> }>;

  async function standIn(signer: Signer) {
    const keys = await generateSigningKeyPair();
    const hubPublicKey = await exportPublicKey(keys.publicKey);
    const hubKeyId = (await keyFingerprint(hubPublicKey)) ?? "";
    const hubNonce = "n".repeat(32);
    const replies: {
      id?: unknown;
      error?: { code: number };
      result?: unknown;
    }[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: (req, srv) =>
        srv.upgrade(req) ? undefined : new Response("no", { status: 400 }),
      websocket: {
        async message(ws, raw) {
          const f = decodeFrame(String(raw));
          if (f.kind === "request" && f.method === "node.hello") {
            ws.send(
              encodeResult(NodeToHub, "node.hello", f.id, {
                protocolVersion: PROTOCOL_VERSION,
                hubVersion: "x",
                nonce: hubNonce,
                heartbeatMs: 30_000,
                maxFrameBytes: 1 << 20,
                hubKeyId,
              }),
            );
          } else if (f.kind === "request" && f.method === "node.auth") {
            const nodeNonce = (f.params as { nodeNonce: string }).nodeNonce;
            ws.send(
              encodeResult(NodeToHub, "node.auth", f.id, {
                deviceId: fixtures.ids.pc,
                userId: fixtures.ids.owner,
                deviceName: "pc",
              }),
            );
            const t = Date.now();
            const call = {
              callId: fixtures.ids.call1,
              deviceId: fixtures.ids.pc,
              tool: "echo",
              args: { text: "hi" },
              risk: "read",
              issuedAt: t,
              expiresAt: t + 30_000,
              timeoutMs: 5_000,
            };
            const sessionId = await deriveSessionId(hubNonce, nodeNonce);
            const signed = await signer({
              call,
              sessionId,
              hubKey: keys.privateKey,
            });
            ws.send(
              encodeRequest(HubToNode, "tool.call", 99, {
                ...(signed.call ?? call),
                sig: signed.sig,
              } as never),
            );
          } else if (f.kind === "error" || f.kind === "result") {
            replies.push(f as never);
          }
        },
      },
    });
    cleanups.push(() => server.stop(true));
    const pc = await generateSigningKeyPair();
    const node = new Node({
      hubUrl: `ws://127.0.0.1:${server.port}`,
      device: {
        hub: `ws://127.0.0.1:${server.port}`,
        hubPublicKey,
        hubKeyId,
        publicKey: await exportPublicKey(pc.publicKey),
        deviceId: fixtures.ids.pc as never,
        userId: fixtures.ids.owner as never,
        deviceName: "pc",
        certificate: {} as never,
        privateKey: pc.privateKey,
      },
      logger: silentLogger,
      deviceInfo: () => fixtures.pcInfo,
    });
    registerEcho(node);
    cleanups.push(() => node.stop());
    node.start();
    for (let i = 0; i < 300 && replies.length === 0; i++) await Bun.sleep(10);
    return replies;
  }

  test("control: signed by the pinned key over this session and these fields, it is accepted", async () => {
    const replies = await standIn(async ({ call, sessionId, hubKey }) => ({
      sig: await sign(hubKey, toolCallSigningInput(call as never, sessionId)),
    }));
    expect(replies[0]?.error).toBeUndefined();
    expect(replies[0]?.result).toEqual({ accepted: true });
  });

  test("a signature made for another connection's session (a replay) is refused", async () => {
    const replies = await standIn(async ({ call, hubKey }) => ({
      sig: await sign(
        hubKey,
        toolCallSigningInput(
          call as never,
          await deriveSessionId("o".repeat(32), "another-node-nonce"),
        ),
      ),
    }));
    expect(replies[0]?.error?.code).toBe(ErrorCode.Unauthenticated);
  });

  test("a signature by any key but the pinned Hub's is refused", async () => {
    const other = await generateSigningKeyPair();
    const replies = await standIn(async ({ call, sessionId }) => ({
      sig: await sign(
        other.privateKey,
        toolCallSigningInput(call as never, sessionId),
      ),
    }));
    expect(replies[0]?.error?.code).toBe(ErrorCode.Unauthenticated);
  });

  test("a good signature over other args (the call was changed after signing) is refused", async () => {
    const replies = await standIn(async ({ call, sessionId, hubKey }) => ({
      sig: await sign(hubKey, toolCallSigningInput(call as never, sessionId)),
      call: { ...call, args: { text: "rm -rf ~" } },
    }));
    expect(replies[0]?.error?.code).toBe(ErrorCode.Unauthenticated);
  });
});
