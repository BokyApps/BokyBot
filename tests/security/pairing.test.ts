/**
 * P-07: abuse cases for the pairing and device-signature contract (T1.03, T2.01–T2.04, T2.14,
 * PR-10, PR-12, INV-01, INV-17).
 *
 * Two targets:
 *
 * - **A Hub without pairing wired in** (the harness's): a `device-sig` auth for a device it
 *   doesn't know never authenticates, and `device.register` / `device.poll` before auth reach
 *   no handler. The assembled Hub's pairing (H-12) is attacked in `pairing-hub.test.ts`.
 * - **The contract, through the fake hub** (P-04), which implements it as written. These show
 *   the signing inputs make each attack fail by construction, so H-12 inherits that if it
 *   follows the contract. SEC-20 re-runs the same attacks against the real Hub once H-12 lands.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type DeviceCertificate,
  type DeviceId,
  deriveSessionId,
  deviceCheckCode,
  devicePollSigningInput,
  deviceRegisterSigningInput,
  ErrorCode,
  exportPublicKey,
  generateSigningKeyPair,
  HubToNode,
  NodeToHub,
  newNonce,
  nodeAuthSigningInput,
  PROTOCOL_VERSION,
  parseInbound,
  sign,
  type ToolCallParams,
  toBase64Url,
  toolCallSigningInput,
  verify,
} from "@bokybot/protocol";
import { FakeHub, fixtures } from "@bokybot/protocol/testing";
import {
  createHarness,
  eventually,
  expectDenied,
  expectDeniedAndAudited,
  RawPeer,
} from "./harness/index.ts";

const harness = createHarness();
afterEach(() => harness.cleanup());

// ── A Hub without pairing wired in ──────────────────────────────────────────────

describe("a Hub without pairing refuses joining and signature auth", () => {
  test("a device-signature auth for a device the Hub has no key for never authenticates, and opens nothing", async () => {
    const hut = await harness.startHub();
    const victim = hut.principals.node("alice", "laptop");
    const peer = await hut.open("node", "forger");
    await peer.nodeHello(fixtures.pcInfo);
    const keys = await generateSigningKeyPair();
    await expectDeniedAndAudited(
      peer,
      async () =>
        peer.requestRaw("node.auth", {
          method: "device-sig",
          deviceId: victim.identity.deviceId,
          nodeNonce: newNonce(),
          sig: await sign(keys.privateKey, new Uint8Array([1])),
        }),
      {
        error: ErrorCode.Unauthenticated,
        close: 1008,
        unchanged: {
          "handler opens": () => hut.spy.opened.length,
        },
        audit: { probe: hut.audit, kind: "auth.denied" },
      },
    );
  });

  test("device.register before auth reaches no handler and authenticates nothing", async () => {
    const hut = await harness.startHub();
    const peer = await hut.open("node", "pairer");
    await peer.nodeHello(fixtures.pcInfo);
    const keys = await generateSigningKeyPair();
    const res = await peer.call(NodeToHub, "device.register", {
      publicKey: await exportPublicKey(keys.publicKey),
      nodeNonce: newNonce(),
      name: "laptop",
      sig: toBase64Url(new Uint8Array(64)),
    });
    expect(res.kind).toBe("error");
    expect(hut.spy.calls).toEqual([]);
    expect(hut.spy.opened).toEqual([]);
    // Still unauthenticated: a node-only method is refused and the socket closed.
    await expectDenied(
      peer,
      () =>
        peer.request(NodeToHub, "tool.result", {
          callId: fixtures.ids.call1,
          status: "ok",
          output: "",
          durationMs: 1,
        }),
      { error: ErrorCode.Unauthenticated, close: 1008 },
    );
  });
});

// ── The contract, through the fake hub ──────────────────────────────────────────

interface Paired {
  keys: CryptoKeyPair;
  publicKey: string;
  deviceId: DeviceId;
  certificate: DeviceCertificate;
}

async function startFake(
  options: Parameters<typeof FakeHub.start>[0] = {},
): Promise<FakeHub> {
  const hub = await FakeHub.start(options);
  harness.defer(() => hub.stop());
  return hub;
}

async function openAndHello(
  hub: FakeHub,
  label: string,
): Promise<{ peer: RawPeer; hubNonce: string }> {
  const peer = await RawPeer.open(hub.nodeUrl, { label });
  harness.defer(() => peer.close());
  const hello = await peer.nodeHello(fixtures.pcInfo, ["shell"]);
  return { peer, hubNonce: RawPeer.nonceOf(hello) };
}

/**
 * The honest join-by-sign-in exchange: register, a user approves (`approve`), poll for the
 * certificate. `tamper` lets a test play the attacker at one step.
 */
async function pair(
  hub: FakeHub,
  tamper: {
    publicKey?: string;
    hubKeyIdSeen?: string;
    signWith?: CryptoKeyPair;
    approve?: (userCode: string, checkCode: string) => Promise<unknown>;
  } = {},
): Promise<{
  peer: RawPeer;
  paired?: Paired;
  error?: number;
  status?: string;
  userCode?: string;
}> {
  const keys = await generateSigningKeyPair();
  const publicKey = tamper.publicKey ?? (await exportPublicKey(keys.publicKey));
  const { peer, hubNonce } = await openAndHello(hub, "joining node");
  const nodeNonce = newNonce();
  const name = "joining node";
  const sig = await sign(
    (tamper.signWith ?? keys).privateKey,
    deviceRegisterSigningInput({
      hubNonce,
      nodeNonce,
      hubKeyId: tamper.hubKeyIdSeen ?? hub.hubKeyId,
      publicKey,
      name,
    }),
  );
  const reg = await peer.call(NodeToHub, "device.register", {
    publicKey,
    nodeNonce,
    name,
    sig,
  });
  if (reg.kind === "error") return { peer, error: reg.error.code };
  const { userCode } = reg.result as { userCode: string };
  const checkCode = await deviceCheckCode(publicKey);
  try {
    await (tamper.approve ?? ((c, check) => hub.approveDevice(c, check)))(
      userCode,
      checkCode,
    );
  } catch {
    // An approval the user (or a test) couldn't make leaves the request pending.
  }
  const done = await peer.call(NodeToHub, "device.poll", {});
  if (done.kind === "error") return { peer, error: done.error.code, userCode };
  const r = done.result as {
    status: string;
    deviceId: DeviceId;
    certificate: DeviceCertificate;
  };
  if (r.status !== "approved") return { peer, status: r.status, userCode };
  return {
    peer,
    userCode,
    status: r.status,
    paired: {
      keys,
      publicKey,
      deviceId: r.deviceId,
      certificate: r.certificate,
    },
  };
}

async function mustPair(hub: FakeHub): Promise<Paired> {
  const { paired } = await pair(hub);
  if (!paired) throw new Error("setup: pairing failed");
  return paired;
}

async function deviceSigParams(paired: Paired, hub: FakeHub, hubNonce: string) {
  const nodeNonce = newNonce();
  return {
    method: "device-sig" as const,
    deviceId: paired.deviceId,
    nodeNonce,
    sig: await sign(
      paired.keys.privateKey,
      nodeAuthSigningInput({
        hubNonce,
        nodeNonce,
        hubKeyId: hub.hubKeyId,
        deviceId: paired.deviceId,
        protocolVersion: PROTOCOL_VERSION,
      }),
    ),
  };
}

describe("join requests (T1.03, T2.01)", () => {
  test("approving with a check code that isn't the joining key's is refused, and nothing is registered", async () => {
    // What a TLS-terminating proxy is reduced to: it can register its own key, but the user
    // types the check code their device shows, which is not the proxy's key's.
    const hub = await startFake();
    const shownOnTheDevice = await deviceCheckCode(
      await exportPublicKey((await generateSigningKeyPair()).publicKey),
    );
    const { status } = await pair(hub, {
      approve: (code) => hub.approveDevice(code, shownOnTheDevice),
    });
    expect(status).toBe("pending");
    expect(hub.pairedDevices).toEqual([]);
  });

  test("a user code is single use: once decided it can't be approved again", async () => {
    const hub = await startFake();
    const { userCode, paired } = await pair(hub);
    if (!paired || !userCode) throw new Error("setup: join failed");
    await expect(hub.approveDevice(userCode)).rejects.toThrow();
    expect(hub.denyDevice(userCode)).toBe(false);
    expect(hub.pairedDevices.length).toBe(1);
  });

  test("a request expires: after its time, it polls as expired and can't be approved", async () => {
    let t = 1_791_000_000_000;
    const hub = await startFake({ now: () => t });
    const { status, userCode } = await pair(hub, {
      approve: async () => {
        t += 11 * 60_000;
      },
    });
    if (!userCode) throw new Error("setup: no user code");
    expect(status).toBe("expired");
    await expect(hub.approveDevice(userCode)).rejects.toThrow();
    expect(hub.pairedDevices).toEqual([]);
  });

  test("without a proof of the key, a request can only be polled on the connection that registered it", async () => {
    const hub = await startFake();
    await pair(hub, { approve: async () => {} });
    const { peer } = await openAndHello(hub, "eavesdropper");
    const res = await peer.call(NodeToHub, "device.poll", {});
    expect(res.kind === "error" && res.error.code).toBe(ErrorCode.NotFound);
  });
});

describe("join requests outlive their connection, but only for the key holder (P-07 review)", () => {
  async function register(hub: FakeHub) {
    const keys = await generateSigningKeyPair();
    const publicKey = await exportPublicKey(keys.publicKey);
    const { peer, hubNonce } = await openAndHello(hub, "joining node");
    const nodeNonce = newNonce();
    const reg = await peer.call(NodeToHub, "device.register", {
      publicKey,
      nodeNonce,
      name: "joining node",
      sig: await sign(
        keys.privateKey,
        deviceRegisterSigningInput({
          hubNonce,
          nodeNonce,
          hubKeyId: hub.hubKeyId,
          publicKey,
          name: "joining node",
        }),
      ),
    });
    if (reg.kind === "error") throw new Error("setup: register failed");
    const { userCode } = reg.result as { userCode: string };
    return { keys, publicKey, peer, userCode };
  }
  async function proofFor(
    hub: FakeHub,
    keys: CryptoKeyPair,
    publicKey: string,
    hubNonce: string,
  ) {
    const nodeNonce = newNonce();
    return {
      publicKey,
      nodeNonce,
      sig: await sign(
        keys.privateKey,
        devicePollSigningInput({
          hubNonce,
          nodeNonce,
          hubKeyId: hub.hubKeyId,
          publicKey,
        }),
      ),
    };
  }

  test("a node that reconnects after its pre-auth connection closed collects its approval with a proof, once", async () => {
    const hub = await startFake();
    const { keys, publicKey, peer, userCode } = await register(hub);
    peer.close();
    await hub.approveDevice(userCode, await deviceCheckCode(publicKey));
    const again = await openAndHello(hub, "joining node");
    const res = await again.peer.call(NodeToHub, "device.poll", {
      proof: await proofFor(hub, keys, publicKey, again.hubNonce),
    });
    expect(
      res.kind === "result" && (res.result as { status: string }).status,
    ).toBe("approved");
    // Handed over once: the request is gone.
    const third = await openAndHello(hub, "joining node");
    await Bun.sleep(5);
    const twice = await third.peer.call(NodeToHub, "device.poll", {
      proof: await proofFor(hub, keys, publicKey, third.hubNonce),
    });
    expect(twice.kind === "error" && twice.error.code).toBe(ErrorCode.NotFound);
  });

  test("a proof made for one connection is refused on another, and another key's proof finds nothing", async () => {
    const hub = await startFake();
    const { keys, publicKey } = await register(hub);
    const first = await openAndHello(hub, "eavesdropper");
    const captured = await proofFor(hub, keys, publicKey, first.hubNonce);
    const second = await openAndHello(hub, "eavesdropper");
    const replayed = await second.peer.call(NodeToHub, "device.poll", {
      proof: captured,
    });
    expect(replayed.kind === "error" && replayed.error.code).toBe(
      ErrorCode.Unauthenticated,
    );
    const stranger = await generateSigningKeyPair();
    const strangerKey = await exportPublicKey(stranger.publicKey);
    const third = await openAndHello(hub, "eavesdropper");
    const other = await third.peer.call(NodeToHub, "device.poll", {
      proof: await proofFor(hub, stranger, strangerKey, third.hubNonce),
    });
    expect(other.kind === "error" && other.error.code).toBe(ErrorCode.NotFound);
  });

  test("anyone can register, but only so many requests wait at once", async () => {
    const hub = await startFake({ maxPendingJoins: 2 });
    await register(hub);
    await register(hub);
    await expect(register(hub)).rejects.toThrow(/register failed/);
  });

  test("the Hub never hands a client the check code it must type", async () => {
    const hub = await startFake();
    const { publicKey, userCode } = await register(hub);
    const pending = JSON.stringify(hub.pendingJoins);
    expect(pending).toContain(userCode);
    expect(pending).not.toContain(await deviceCheckCode(publicKey));
  });
});

describe("joining proves the key and binds the Hub key (T2.02)", () => {
  test("a registration signed by a different key than the one offered is refused", async () => {
    const hub = await startFake();
    const other = await generateSigningKeyPair();
    const { error } = await pair(hub, { signWith: other });
    expect(error).toBe(ErrorCode.Unauthenticated);
    expect(hub.pairedDevices).toEqual([]);
  });

  test("a proxy that shows the node its own Hub key can't register it", async () => {
    // The node signs over the key id it was shown. A man in the middle showed it the
    // attacker's key, so the real Hub's check fails and nothing is registered.
    const hub = await startFake();
    const attackerKeyId = `sha256:${"ab".repeat(32)}`;
    const { error } = await pair(hub, { hubKeyIdSeen: attackerKeyId });
    expect(error).toBe(ErrorCode.Unauthenticated);
    expect(hub.pairedDevices).toEqual([]);
  });

  test("a small-order public key, which would verify forged signatures, is refused at device.register", async () => {
    const hub = await startFake();
    const identity = new Uint8Array(32);
    identity[0] = 1;
    const { error } = await pair(hub, { publicKey: toBase64Url(identity) });
    expect(error).toBe(ErrorCode.InvalidParams);
    expect(hub.pairedDevices).toEqual([]);
  });

  test("joining can't be used to re-key an already authenticated connection", async () => {
    const hub = await startFake();
    const paired = await mustPair(hub);
    const { peer, hubNonce } = await openAndHello(hub, "paired node");
    const auth = await peer.callRaw(
      "node.auth",
      await deviceSigParams(paired, hub, hubNonce),
    );
    expect(auth.kind).toBe("result");
    const keys = await generateSigningKeyPair();
    const res = await peer.call(NodeToHub, "device.register", {
      publicKey: await exportPublicKey(keys.publicKey),
      nodeNonce: newNonce(),
      name: "rekey",
      sig: toBase64Url(new Uint8Array(64)),
    });
    expect(res.kind).toBe("error");
    expect(hub.pairedDevices.length).toBe(1);
  });
});

describe("device-signature auth (PR-10, T2.01)", () => {
  test("a captured handshake replayed on a new connection is refused", async () => {
    const hub = await startFake();
    const paired = await mustPair(hub);
    const first = await openAndHello(hub, "victim");
    const captured = await deviceSigParams(paired, hub, first.hubNonce);
    expect((await first.peer.callRaw("node.auth", captured)).kind).toBe(
      "result",
    );

    const replay = await openAndHello(hub, "replayer");
    await expectDenied(
      replay.peer,
      () => replay.peer.requestRaw("node.auth", captured),
      {
        error: ErrorCode.Unauthenticated,
        close: 1008,
      },
    );
  });

  test("a signature made for registering doesn't authenticate (purposes are separate)", async () => {
    const hub = await startFake();
    const paired = await mustPair(hub);
    const { peer, hubNonce } = await openAndHello(hub, "cross-purpose");
    const nodeNonce = newNonce();
    // Same nonces and key, but the device.register purpose.
    const sig = await sign(
      paired.keys.privateKey,
      deviceRegisterSigningInput({
        hubNonce,
        nodeNonce,
        hubKeyId: hub.hubKeyId,
        publicKey: paired.publicKey,
        name: "joining node",
      }),
    );
    await expectDenied(
      peer,
      () =>
        peer.requestRaw("node.auth", {
          method: "device-sig",
          deviceId: paired.deviceId,
          nodeNonce,
          sig,
        }),
      { error: ErrorCode.Unauthenticated, close: 1008 },
    );
  });

  test("one paired device can't sign in as another", async () => {
    const hub = await startFake();
    const mine = await mustPair(hub);
    const { paired: theirs } = await pair(hub);
    if (!theirs) throw new Error("setup: second pairing failed");
    const { peer, hubNonce } = await openAndHello(hub, "impersonator");
    const params = await deviceSigParams(mine, hub, hubNonce);
    await expectDenied(
      peer,
      () =>
        peer.requestRaw("node.auth", { ...params, deviceId: theirs.deviceId }),
      { error: ErrorCode.Unauthenticated, close: 1008 },
    );
    expect(hub.connectedDevices).not.toContain(theirs.deviceId);
  });

  test("after pairing, the bootstrap token can't stand in for the device (no downgrade)", async () => {
    const hub = await startFake({ devices: [] });
    await mustPair(hub);
    const { peer } = await openAndHello(hub, "downgrader");
    await expectDenied(
      peer,
      () =>
        peer.requestRaw("node.auth", { method: "token", token: hub.nodeToken }),
      {
        error: ErrorCode.Forbidden,
        close: 1008,
      },
    );
  });

  test("revoking a device closes its live connection and refuses it from then on (INV-17)", async () => {
    const hub = await startFake();
    const paired = await mustPair(hub);
    const live = await openAndHello(hub, "revoked node");
    const auth = await live.peer.callRaw(
      "node.auth",
      await deviceSigParams(paired, hub, live.hubNonce),
    );
    expect(auth.kind).toBe("result");

    hub.revokeDevice(paired.deviceId);
    await eventually(
      "the revoked socket to close",
      () => live.peer.closeInfo,
      5000,
    );
    const again = await openAndHello(hub, "revoked node, again");
    await expectDenied(
      again.peer,
      async () =>
        again.peer.requestRaw(
          "node.auth",
          await deviceSigParams(paired, hub, again.hubNonce),
        ),
      { error: ErrorCode.Unauthenticated, close: 1008 },
    );
  });
});

describe("signed tool calls (PR-12, T2.03, T2.04)", () => {
  async function capturedCall(): Promise<{
    call: ToolCallParams;
    sessionId: string;
    hubPublicKey: string;
  }> {
    const hub = await startFake();
    const paired = await mustPair(hub);
    const { peer, hubNonce } = await openAndHello(hub, "paired node");
    const params = await deviceSigParams(paired, hub, hubNonce);
    expect((await peer.callRaw("node.auth", params)).kind).toBe("result");
    const sessionId = await deriveSessionId(hubNonce, params.nodeNonce);

    hub.scripts.default = async function* (ctx) {
      yield { type: "run.started", data: { run: ctx.run } };
      await ctx.callTool({
        tool: "shell",
        args: { command: "ls ~" },
        deviceId: paired.deviceId,
        risk: "exec",
        timeoutMs: 200,
      });
      yield {
        type: "run.finished",
        data: {
          run: { ...ctx.run, status: "succeeded", finishedAt: ctx.now() },
        },
      };
    };
    const client = await RawPeer.open(hub.clientUrl, { label: "client" });
    harness.defer(() => client.close());
    await client.clientHello();
    await client.auth("client", hub.clientToken);
    await client.callRaw("chat.send", {
      clientMessageId: "cm_pairing01",
      botId: fixtures.ids.boss,
      text: "list my home dir",
    });
    const frame = await peer.next(
      (f) => f.frame.kind === "request" && f.frame.method === "tool.call",
    );
    if (frame.frame.kind !== "request") throw new Error("unreachable");
    const parsed = parseInbound(HubToNode, frame.frame);
    if (!parsed.ok || parsed.msg.method !== "tool.call") {
      throw new Error("expected a valid tool.call");
    }
    return {
      call: parsed.msg.params,
      sessionId,
      hubPublicKey: hub.hubPublicKey,
    };
  }

  test("a call rewritten in transit no longer verifies", async () => {
    const { call, sessionId, hubPublicKey } = await capturedCall();
    const sig = call.sig;
    if (!sig) throw new Error("expected a signed call");
    expect(
      await verify(hubPublicKey, toolCallSigningInput(call, sessionId), sig),
    ).toBe(true);
    for (const tampered of [
      { ...call, args: { command: "rm -rf ~" } },
      { ...call, risk: "read" as const },
      { ...call, expiresAt: call.expiresAt + 86_400_000 },
      { ...call, deviceId: fixtures.ids.vm },
    ]) {
      expect(
        await verify(
          hubPublicKey,
          toolCallSigningInput(tampered, sessionId),
          sig,
        ),
      ).toBe(false);
    }
  });

  test("a call captured on one session doesn't verify on another", async () => {
    const { call, hubPublicKey } = await capturedCall();
    const elsewhere = await deriveSessionId(newNonce(), newNonce());
    expect(
      await verify(
        hubPublicKey,
        toolCallSigningInput(call, elsewhere),
        call.sig ?? "",
      ),
    ).toBe(false);
  });
});
