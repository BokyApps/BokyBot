import { describe, expect, test } from "bun:test";
import {
  type ApprovalMode,
  approvalPolicy,
  type Device,
  defaultDevicePolicy,
  newId,
  type Risk,
} from "@bokybot/protocol";
import { tighten } from "../approvals/policy.ts";
import {
  authorizeDeviceFolder,
  type DeviceFolderVerdict,
  deviceFolderVerdict,
  resolveWorkspaceDevice,
  workspaceKind,
} from "./device-folder.ts";

function device(overrides: Partial<Device> = {}): Device {
  return {
    id: newId("device"),
    userId: newId("user"),
    name: "pc",
    kind: "desktop",
    status: "online",
    sharedWith: [],
    policy: defaultDevicePolicy(),
    createdAt: 0,
    ...overrides,
  };
}

const MODES: ApprovalMode[] = ["manual", "smart", "yolo"];

describe("resolveWorkspaceDevice", () => {
  test("the owner's own device hosts the workspace", () => {
    const owner = newId("user");
    const pc = device({ userId: owner });
    expect(resolveWorkspaceDevice([pc], owner, pc.id)).toEqual({
      ok: true,
      device: pc,
    });
  });

  test("a device the owner doesn't own is refused with H-72's refusal", () => {
    const owner = newId("user");
    const other = device({ userId: newId("user") });
    expect(resolveWorkspaceDevice([other], owner, other.id)).toEqual({
      ok: false,
      code: "device_not_owned",
      message:
        "workspace: that device is not one you own, so it cannot host the project",
    });
  });

  test("a device only shared with the owner is refused, so its owner can't answer the card", () => {
    const owner = newId("user");
    const shared = device({ userId: newId("user"), sharedWith: [owner] });
    expect(resolveWorkspaceDevice([shared], owner, shared.id)).toMatchObject({
      ok: false,
      code: "device_not_owned",
    });
  });

  test("an unknown device gets the same refusal as someone else's, so ids can't be probed", () => {
    const owner = newId("user");
    const other = device({ userId: newId("user") });
    const unknown = resolveWorkspaceDevice([], owner, newId("device"));
    const notOwned = resolveWorkspaceDevice([other], owner, other.id);
    expect(unknown).toEqual(notOwned);
  });

  test("a revoked device the owner holds is refused with its own reason", () => {
    const owner = newId("user");
    const revoked = device({ userId: owner, revokedAt: 1 });
    expect(resolveWorkspaceDevice([revoked], owner, revoked.id)).toMatchObject({
      ok: false,
      code: "device_revoked",
    });
  });

  test("an offline device is refused: it cannot hold the folder", () => {
    const owner = newId("user");
    const offline = device({ userId: owner, status: "offline" });
    expect(resolveWorkspaceDevice([offline], owner, offline.id)).toEqual({
      ok: false,
      code: "device_offline",
      message:
        "workspace: that device is offline, so it cannot host the project",
    });
  });
});

describe("workspaceKind", () => {
  test("is the sandbox unless the project says it is a device folder", () => {
    expect(workspaceKind(undefined)).toBe("sandbox");
    expect(workspaceKind({})).toBe("sandbox");
    expect(workspaceKind({ kind: "sandbox" })).toBe("sandbox");
    expect(workspaceKind({ kind: "device-folder" })).toBe("device-folder");
  });

  test("is the sandbox for a workspace whose kind is explicitly undefined", () => {
    // A workspace read back from the store may carry `kind: undefined` rather than no
    // key at all (the schema's own optional field), and that still means the sandbox.
    expect(workspaceKind({ kind: undefined })).toBe("sandbox");
  });
});

describe("authorizeDeviceFolder", () => {
  test("a card-run write on the default policy needs the owner in Manual, Smart and YOLO", () => {
    // The owner's mode reaches a device folder the way H-13 says: `tighten` applies the mode to
    // the device's own policy and can only make it stricter. A default device stays `ask` at
    // write under every mode, so the folder needs the owner whatever mode they run.
    for (const mode of MODES) {
      const effective = tighten(defaultDevicePolicy(), approvalPolicy(mode));
      expect(authorizeDeviceFolder(effective, "write"), mode).toEqual({
        decision: "needs-you",
        reason: "policy",
      });
    }
  });

  test("a Smart device's write becomes a card, and its judge never gets a first look", () => {
    const judged = { ...approvalPolicy("smart"), judge: true };
    expect(authorizeDeviceFolder(judged, "write")).toEqual({
      decision: "needs-you",
      reason: "tainted",
    });
  });

  test("a write or exec the device allows untainted still asks, because the run is tainted", () => {
    const open = {
      ...defaultDevicePolicy(),
      write: "auto" as const,
      exec: "auto" as const,
    };
    expect(authorizeDeviceFolder(open, "write")).toEqual({
      decision: "needs-you",
      reason: "tainted",
    });
    expect(authorizeDeviceFolder(open, "exec")).toEqual({
      decision: "needs-you",
      reason: "tainted",
    });
  });

  test("a YOLO device's own autoWhenTainted is the one way a write runs without a person", () => {
    expect(authorizeDeviceFolder(approvalPolicy("yolo"), "write")).toEqual({
      decision: "allow",
    });
  });

  test("a destructive call asks even on a YOLO device and even when the device allows it", () => {
    expect(
      authorizeDeviceFolder(approvalPolicy("yolo"), "destructive"),
    ).toEqual({
      decision: "needs-you",
      reason: "policy",
    });
    const allowed = { ...defaultDevicePolicy(), destructive: "auto" as const };
    // The run is tainted and nothing in the device's policy auto-allows destructive when
    // tainted, so the card says why: the taint.
    expect(authorizeDeviceFolder(allowed, "destructive")).toEqual({
      decision: "needs-you",
      reason: "tainted",
    });
  });

  test("a read follows the device's read setting, whatever the taint", () => {
    expect(authorizeDeviceFolder(defaultDevicePolicy(), "read")).toEqual({
      decision: "allow",
    });
  });

  test("a denied risk is refused, never turned into a card", () => {
    const p = { ...defaultDevicePolicy(), write: "deny" as const };
    const verdict = authorizeDeviceFolder(p, "write");
    expect(verdict.decision).toBe("deny");
    if (verdict.decision === "deny")
      expect(verdict.reason).toContain("doesn't allow");
  });

  test("every mode and risk resolves to the documented verdict for a card-run call", () => {
    // Every cell is a card-run call, so it is tainted. Reads run; destructive always asks; a
    // write or exec runs only where the mode's own policy lets a tainted call through (YOLO).
    // Asserting the whole cell is what makes this matrix an oracle, not a presence check.
    const ask = (reason: "policy" | "tainted"): DeviceFolderVerdict => ({
      decision: "needs-you",
      reason,
    });
    const expected: Record<ApprovalMode, Record<Risk, DeviceFolderVerdict>> = {
      manual: {
        read: { decision: "allow" },
        write: ask("policy"),
        exec: ask("policy"),
        destructive: ask("policy"),
      },
      smart: {
        read: { decision: "allow" },
        write: ask("tainted"),
        exec: ask("tainted"),
        // OB-88: Smart judges destructive calls too, so on a tainted card run the ask is
        // tainted; a card run still never gets the model's first look (needs you).
        destructive: ask("tainted"),
      },
      yolo: {
        read: { decision: "allow" },
        write: { decision: "allow" },
        exec: { decision: "allow" },
        destructive: ask("policy"),
      },
    };
    const risks: Risk[] = ["read", "write", "exec", "destructive"];
    for (const mode of MODES) {
      for (const risk of risks) {
        expect(
          authorizeDeviceFolder(approvalPolicy(mode), risk),
          `${mode} ${risk}`,
        ).toEqual(expected[mode][risk]);
      }
    }
  });
});

describe("deviceFolderVerdict", () => {
  test("is the rule authorizeDeviceFolder applies, on a verdict the policy already gave", () => {
    // The approvals service reads the policy itself (and adds the secrets and the
    // always-ask rules on top), so it needs the mapping without deciding the policy twice.
    const verdict = {
      decision: "ask",
      reason: "tainted",
      judge: false,
    } as const;
    expect(deviceFolderVerdict(verdict, "write")).toEqual({
      decision: "needs-you",
      reason: "tainted",
    });
    expect(authorizeDeviceFolder(approvalPolicy("smart"), "write")).toEqual(
      deviceFolderVerdict(verdict, "write"),
    );
  });

  test("a deny stays denied and an allowed call runs, but a destructive call asks", () => {
    expect(
      deviceFolderVerdict(
        {
          decision: "deny",
          reason: "the device's policy doesn't allow write actions",
        },
        "write",
      ),
    ).toEqual({
      decision: "deny",
      reason: "the device's policy doesn't allow write actions",
    });
    expect(deviceFolderVerdict({ decision: "allow" }, "write")).toEqual({
      decision: "allow",
    });
    expect(deviceFolderVerdict({ decision: "allow" }, "destructive")).toEqual({
      decision: "needs-you",
      reason: "policy",
    });
  });
});
