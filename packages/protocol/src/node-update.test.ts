import { expect, test } from "bun:test";
import { fixtures as f } from "../testing/index.ts";
import {
  canonicalJson,
  DeviceInfo,
  NODE_BINARY_TARGETS,
  NodeUpdateProgressParams,
  NodeUpdateUnsigned,
  nodeUpdateSigningInput,
} from "./index.ts";

const update = {
  updateId: "nup_0123456789abcdef",
  deviceId: f.ids.vm,
  targetName: "bokybot-node-linux-x64",
  sha256: "a".repeat(64),
  version: "1.2",
  commit: "abcdef1",
  nonce: "abcdefghijklmnop",
  expiresAt: 100000,
};
test("node updates bind every canonical field, domain and connection", () => {
  const bytes = nodeUpdateSigningInput(update, "session");
  expect(new TextDecoder().decode(bytes)).toBe(
    canonicalJson({
      domain: "bokybot.node.update.v1",
      sessionId: "session",
      ...update,
    }),
  );
  const reordered = {
    ...update,
    ...Object.fromEntries(Object.entries(update).reverse()),
    extra: 1,
  };
  expect(nodeUpdateSigningInput(reordered, "session")).toEqual(bytes);
  expect(nodeUpdateSigningInput(update, "other")).not.toEqual(bytes);
  for (const key of Object.keys(update)) {
    expect(
      nodeUpdateSigningInput({ ...update, [key]: "changed" }, "session"),
    ).not.toEqual(bytes);
  }
});
test("only supported targets, lowercase hashes, fresh-format nonces and bounded progress parse", () => {
  for (const t of NODE_BINARY_TARGETS)
    expect(
      NodeUpdateUnsigned.safeParse({ ...update, targetName: t.name }).success,
    ).toBe(true);
  for (const invalid of [
    { sha256: "A".repeat(64) },
    { sha256: "a".repeat(63) },
    { targetName: "../node" },
    { targetName: "https://example.org" },
    { nonce: "x" },
    { expiresAt: -1 },
    { updateId: "invalid" },
  ]) {
    expect(
      NodeUpdateUnsigned.safeParse({ ...update, ...invalid }).success,
    ).toBe(false);
  }
  expect(DeviceInfo.safeParse(f.vmInfo).success).toBe(true);
  expect(
    DeviceInfo.safeParse({ ...f.vmInfo, nodeBinarySha256: "invalid" }).success,
  ).toBe(false);
  const progress = { updateId: update.updateId, stage: "downloading" };
  for (const invalid of [
    { progressPct: 101 },
    { progressPct: -1 },
    { stage: "updated" },
    { errorCode: "unknown" },
  ]) {
    expect(
      NodeUpdateProgressParams.safeParse({ ...progress, ...invalid }).success,
    ).toBe(false);
  }
});
