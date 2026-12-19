import { describe, expect, test } from "bun:test";
import {
  deviceRegisterSigningInput,
  exportPublicKey,
  generateSigningKeyPair,
  keyFingerprint,
  newNonce,
  sign,
} from "@bokybot/protocol";
import { memoryStorage } from "../../testing/storage/testing.ts";
import { addressGroup, clientAddress } from "../net/client-address.ts";
import { createPairing } from "./service.ts";

async function setup(maxPending: number) {
  const storage = memoryStorage();
  const hubKeys = await generateSigningKeyPair();
  const hubPublic = await exportPublicKey(hubKeys.publicKey);
  const keyId = (await keyFingerprint(hubPublic)) ?? "";
  const pairing = createPairing({
    devices: storage.devices,
    hubKey: {
      publicKey: hubPublic,
      keyId,
      sign: (input) => sign(hubKeys.privateKey, input),
    },
    hubName: "Hub",
    pageOrigin: () => "http://localhost:8080",
    disconnect: () => {},
    maxPending,
  });
  const register = async (address: string) => {
    const keys = await generateSigningKeyPair();
    const publicKey = await exportPublicKey(keys.publicKey);
    const nonce = newNonce();
    const nodeNonce = newNonce();
    return pairing.register(
      { nonce, remoteAddress: address },
      {
        publicKey,
        nodeNonce,
        name: "n",
        sig: await sign(
          keys.privateKey,
          deviceRegisterSigningInput({
            hubNonce: nonce,
            nodeNonce,
            hubKeyId: keyId,
            publicKey,
            name: "n",
          }),
        ),
      },
    );
  };
  const lookupMethod = pairing.handler.client?.methods?.["device.lookup"];
  if (!lookupMethod) throw new Error("no device.lookup handler");
  const lookup = (code: string) =>
    (
      lookupMethod as unknown as (
        c: unknown,
        p: { userCode: string },
      ) => unknown
    )({}, { userCode: code });
  return { pairing, register, lookup };
}

describe("join request limits (H-12 review M1)", () => {
  test("a full Hub makes room by dropping the oldest request nobody opened, never one a user is looking at", async () => {
    const h = await setup(3);
    const honest = await h.register("198.51.100.1");
    h.lookup(honest.userCode);
    for (let i = 2; i <= 6; i++) await h.register(`203.0.113.${i}`);
    expect(h.pairing.pendingCount()).toBe(3);
    // The one being approved is still there.
    expect(() => h.lookup(honest.userCode)).not.toThrow();
  });

  test("one IPv6 /64 is one address for the per-address cap", async () => {
    const h = await setup(100);
    for (let i = 1; i <= 5; i++) await h.register(`2001:db8:1:2::${i}`);
    await expect(h.register("2001:db8:1:2::ffff")).rejects.toThrow(
      "too many devices",
    );
    await h.register("2001:db8:1:3::1");
  });

  test("behind a trusted proxy the client's address counts, and with no proxy the header is ignored", () => {
    expect(clientAddress("10.0.0.1", "1.2.3.4, 10.0.0.9", 1)).toBe("10.0.0.9");
    expect(clientAddress("10.0.0.1", "1.2.3.4, 5.6.7.8", 2)).toBe("1.2.3.4");
    expect(clientAddress("10.0.0.1", "1.2.3.4", 0)).toBe("10.0.0.1");
    expect(clientAddress("10.0.0.1", null, 1)).toBe("10.0.0.1");
    expect(addressGroup("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressGroup("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(addressGroup("192.0.2.1")).toBe("192.0.2.1");
  });
});
