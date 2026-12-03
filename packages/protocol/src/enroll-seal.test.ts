/** RA-02: sealed enrolment credentials open only with their key, for their own enrolment. */
import { expect, test } from "bun:test";
import {
  newSealKeyPair,
  openCredentials,
  type SealBinding,
  sealCredentials,
} from "./enroll-seal.ts";

const binding: SealBinding = {
  hubNonce: "a".repeat(48),
  hubKeyId: "sha256:abc",
  publicKey: "tbSzc6dRR8OBjdKOle80n81ZM-nMl76LxwS9X2npDG4",
  name: "pc",
  loginName: "sarel",
};

test("credentials sealed to the Hub's key open there, spaces and code intact", async () => {
  const hub = await newSealKeyPair();
  const sealed = await sealCredentials(hub.publicKey, binding, {
    password: "  spaced pass ",
    totp: "123456",
  });
  expect(sealed.ct).not.toContain("spaced");
  expect(
    await openCredentials(hub.privateKey, hub.publicKey, binding, sealed),
  ).toEqual({ password: "  spaced pass ", totp: "123456" });
});

test("a flipped byte, a changed field or another key opens nothing", async () => {
  const hub = await newSealKeyPair();
  const other = await newSealKeyPair();
  const sealed = await sealCredentials(hub.publicKey, binding, {
    password: "pw",
  });
  const flipped = {
    ...sealed,
    ct: `${sealed.ct[0] === "A" ? "B" : "A"}${sealed.ct.slice(1)}`,
  };
  expect(
    await openCredentials(hub.privateKey, hub.publicKey, binding, flipped),
  ).toBeNull();
  for (const changed of [
    { ...binding, name: "other" },
    { ...binding, loginName: "mallory" },
    { ...binding, hubNonce: "b".repeat(48) },
    { ...binding, publicKey: `${binding.publicKey.slice(0, -1)}A` },
  ]) {
    expect(
      await openCredentials(hub.privateKey, hub.publicKey, changed, sealed),
    ).toBeNull();
  }
  expect(
    await openCredentials(other.privateKey, other.publicKey, binding, sealed),
  ).toBeNull();
});
