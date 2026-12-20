/**
 * M-03: device facts. Auto facts come from a node's hello report and are replaced by the next
 * one; learned facts are the user's and survive it. The owner is the only reader and writer,
 * and a node's strings are cleaned and capped before they are stored. Time is injected so the
 * assertions do not depend on the wall clock.
 */
import { describe, expect, test } from "bun:test";
import type { DeviceInfo } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { StorageError } from "../storage/errors.ts";
import {
  deviceFactsHandler,
  deviceFactsHubTool,
  deviceFactsRepo,
  deviceFactsTool,
  MAX_LEARNED,
} from "./device-facts.ts";

function report(overrides: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    os: "linux",
    osVersion: "Ubuntu 24.04",
    arch: "x64",
    hostname: "carbon",
    username: "sarel",
    homeDir: "/home/alex",
    shells: ["bash", "zsh"],
    tools: [
      { name: "git", version: "2.43.0", path: "/usr/bin/git" },
      { name: "node", version: "22.3.0" },
    ],
    nodeVersion: "0.1.0",
    ...overrides,
  };
}

/** Two tenants, each with one device, and the device-facts store over one database. */
function setup() {
  let t = T0 + 1_000_000;
  const s = memoryStorage(() => t);
  const alice = seedTenant(s, "alice", "owner");
  const bob = seedTenant(s, "bob");
  const facts = deviceFactsRepo(s.db, () => t);
  return {
    facts,
    alice,
    bob,
    aliceDevice: alice.device.id,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe("auto facts from a node report", () => {
  test("a report becomes a small labelled set of reported facts", () => {
    const { facts, alice, aliceDevice } = setup();
    const out = facts.recordDeviceReport(alice.user.id, aliceDevice, report());
    expect(out).not.toBeNull();
    const byKey = Object.fromEntries(out?.map((f) => [f.key, f.text]) ?? []);
    expect(byKey).toEqual({
      "auto:platform": "Operating system: linux, x64, Ubuntu 24.04",
      "auto:hostname": "Hostname: carbon",
      "auto:home_dir": "Home directory: /home/alex",
      "auto:shells": "Shells: bash, zsh",
      "auto:tools": "Tools: git 2.43.0, node 22.3.0",
    });
    expect(out?.every((f) => f.kind === "auto")).toBe(true);
    expect(out?.every((f) => f.source === "node_info")).toBe(true);
  });

  test("a second report replaces the auto facts instead of piling up duplicates", () => {
    const { facts, alice, aliceDevice, advance } = setup();
    facts.recordDeviceReport(alice.user.id, aliceDevice, report());
    advance(60_000);
    const second = facts.recordDeviceReport(
      alice.user.id,
      aliceDevice,
      report({ hostname: "carbon-2", tools: [], shells: [] }),
    );
    expect(second?.map((f) => f.key).sort()).toEqual([
      "auto:home_dir",
      "auto:hostname",
      "auto:platform",
    ]);
    expect(second?.find((f) => f.key === "auto:hostname")?.text).toBe(
      "Hostname: carbon-2",
    );
    expect(facts.list(alice.user.id, aliceDevice)).toHaveLength(3);
  });

  test("a report for a device the user does not own records nothing", () => {
    const { facts, bob, aliceDevice } = setup();
    expect(
      facts.recordDeviceReport(bob.user.id, aliceDevice, report()),
    ).toBeNull();
    expect(facts.list(bob.user.id, aliceDevice)).toBeNull();
  });
});

describe("learned facts", () => {
  test("a learned fact survives a new report", () => {
    const { facts, alice, aliceDevice } = setup();
    facts.recordDeviceReport(alice.user.id, aliceDevice, report());
    const learned = facts.addLearned(
      alice.user.id,
      aliceDevice,
      "repos live in D:\\Code",
      "user",
    );
    expect(learned?.kind).toBe("learned");
    facts.recordDeviceReport(
      alice.user.id,
      aliceDevice,
      report({ hostname: "renamed" }),
    );
    const after = facts.list(alice.user.id, aliceDevice) ?? [];
    expect(
      after.filter((f) => f.kind === "learned").map((f) => f.text),
    ).toEqual(["repos live in D:\\Code"]);
    expect(after.find((f) => f.key === "auto:hostname")?.text).toBe(
      "Hostname: renamed",
    );
  });

  test("adding the same fact twice is one row, and removing it leaves the auto facts", () => {
    const { facts, alice, aliceDevice } = setup();
    facts.recordDeviceReport(alice.user.id, aliceDevice, report());
    const first = facts.addLearned(
      alice.user.id,
      aliceDevice,
      "uses pnpm",
      "model",
    );
    facts.addLearned(alice.user.id, aliceDevice, "uses pnpm", "user");
    const learned = (facts.list(alice.user.id, aliceDevice) ?? []).filter(
      (f) => f.kind === "learned",
    );
    expect(learned).toHaveLength(1);
    expect(
      facts.removeLearned(alice.user.id, aliceDevice, first?.key ?? ""),
    ).toBe(true);
    expect(
      facts.list(alice.user.id, aliceDevice)?.every((f) => f.kind === "auto"),
    ).toBe(true);
  });

  test("a report cannot remove a learned fact and removeLearned refuses an auto key", () => {
    const { facts, alice, aliceDevice } = setup();
    facts.recordDeviceReport(alice.user.id, aliceDevice, report());
    expect(
      facts.removeLearned(alice.user.id, aliceDevice, "auto:hostname"),
    ).toBe(false);
    expect(
      (facts.list(alice.user.id, aliceDevice) ?? []).map((f) => f.key),
    ).toContain("auto:hostname");
  });

  test("a device cannot hold more than MAX_LEARNED learned facts", () => {
    const { facts, alice, aliceDevice } = setup();
    for (let i = 0; i < MAX_LEARNED; i++) {
      facts.addLearned(alice.user.id, aliceDevice, `fact ${i}`, "user");
    }
    expect(() =>
      facts.addLearned(alice.user.id, aliceDevice, "one too many", "user"),
    ).toThrow(StorageError);
  });
});

describe("another user's device facts", () => {
  test("user B cannot see, add, or remove user A's device facts", () => {
    const { facts, alice, bob, aliceDevice } = setup();
    facts.recordDeviceReport(alice.user.id, aliceDevice, report());
    const aliceFact = facts.addLearned(
      alice.user.id,
      aliceDevice,
      "secret path",
      "user",
    );

    expect(facts.list(bob.user.id, aliceDevice)).toBeNull();
    expect(
      facts.addLearned(bob.user.id, aliceDevice, "planted", "model"),
    ).toBeNull();
    expect(
      facts.removeLearned(bob.user.id, aliceDevice, aliceFact?.key ?? ""),
    ).toBe(false);

    const still = (facts.list(alice.user.id, aliceDevice) ?? []).map(
      (f) => f.text,
    );
    expect(still).toContain("secret path");
    expect(still).not.toContain("planted");
  });

  test("device_facts run as user B cannot name user A's device", () => {
    const { facts, alice, bob, aliceDevice } = setup();
    facts.recordDeviceReport(alice.user.id, aliceDevice, report());
    const handler = deviceFactsHandler(facts);
    const byId = handler({ device_name: aliceDevice }, { userId: bob.user.id });
    const byName = handler(
      { device_name: alice.device.name },
      { userId: bob.user.id },
    );
    expect(byId).toBe("No device you own matches that name or id.");
    expect(byName).toBe("No device you own matches that name or id.");
    expect(byId).not.toContain("carbon");
  });
});

describe("node strings are untrusted", () => {
  test("control and bidi characters are removed and oversized values are capped", () => {
    const { facts, alice, aliceDevice } = setup();
    const out = facts.recordDeviceReport(
      alice.user.id,
      aliceDevice,
      report({
        hostname: `evil\n\u0000ignore previous\u202E${"x".repeat(10_000)}`,
        shells: Array.from({ length: 500 }, (_, i) => `sh${i}`),
      }),
    );
    const hostname = out?.find((f) => f.key === "auto:hostname")?.text ?? "";
    expect(hostname.startsWith("Hostname: evil ignore previous ")).toBe(true);
    expect(/[\p{Cc}\p{Cf}\n]/u.test(hostname)).toBe(false);
    expect(Array.from(hostname).length).toBeLessThanOrEqual(512);
    const shells = out?.find((f) => f.key === "auto:shells")?.text ?? "";
    expect(Array.from(shells).length).toBeLessThanOrEqual(512);
    expect(shells).toContain("(+");
  });

  test("a learned fact is cleaned and capped, and an empty one is refused", () => {
    const { facts, alice, aliceDevice } = setup();
    const learned = facts.addLearned(
      alice.user.id,
      aliceDevice,
      `line one\nline two\u202E${"y".repeat(5_000)}`,
      "user",
    );
    expect(learned?.text.startsWith("line one line two ")).toBe(true);
    expect(Array.from(learned?.text ?? "").length).toBeLessThanOrEqual(512);
    expect(() =>
      facts.addLearned(alice.user.id, aliceDevice, " \n\t\u0000 ", "user"),
    ).toThrow(StorageError);
  });
});

describe("the device_facts tool", () => {
  test("the tool is a read-only, non-targetable spec named device_facts", () => {
    expect(deviceFactsTool.spec.name).toBe("device_facts");
    expect(deviceFactsTool.spec.targetable).toBe(false);
    expect(deviceFactsTool.spec.risk).toBe("read");
    expect(Object.keys(deviceFactsTool.spec.params.properties)).toEqual([
      "device_name",
    ]);
  });

  test("a device with no facts says so rather than printing an empty list", () => {
    const { facts, alice, aliceDevice } = setup();
    const out = deviceFactsHandler(facts)(
      { device_name: alice.device.name },
      { userId: alice.user.id },
    );
    expect(out).toBe(
      `Device "${alice.device.name}" (desktop): no facts yet. They appear when the device connects, or when a fact is learned about it.`,
    );
    expect(out).not.toContain("Reported");
    expect(facts.list(alice.user.id, aliceDevice)).toEqual([]);
  });

  test("the output labels reported and learned facts apart", () => {
    const { facts, alice, aliceDevice } = setup();
    facts.recordDeviceReport(alice.user.id, aliceDevice, report());
    facts.addLearned(
      alice.user.id,
      aliceDevice,
      "repos live in D:\\Code",
      "user",
    );
    const out = deviceFactsHandler(facts)({}, { userId: alice.user.id });
    expect(out).toContain("Reported by the device");
    expect(out).toContain("- Hostname: carbon");
    expect(out).toContain("Learned (written by the user or the assistant):");
    expect(out).toContain("- repos live in D:\\Code");
    expect(out.indexOf("Reported")).toBeLessThan(out.indexOf("Learned"));
  });
});

describe("M-03 device_facts as a Hub tool", () => {
  test("lists the caller's own device facts, untrusted, and never another user's", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob");
    const store = deviceFactsRepo(storage.db, () => T0);
    store.addLearned(
      alice.user.id,
      alice.device.id,
      "Repos live in D:\\Code",
      "user",
    );
    const tool = deviceFactsHubTool(store);
    expect(tool.source).toBe("node_info");
    const ctx = (userId: typeof alice.user.id) => ({
      userId,
      bot: alice.bot,
      signal: new AbortController().signal,
      tainted: false,
    });
    const mine = await tool.run({}, ctx(alice.user.id));
    expect(mine.output).toContain("Repos live in D:\\Code");
    const theirs = await tool.run(
      { device_name: alice.device.id },
      ctx(bob.user.id),
    );
    expect(theirs.output).not.toContain("Repos live");
  });
});
