/**
 * Abuse cases for H-73: a project's workspace in a folder on one of the owner's
 * devices. TASKS.md rule 6; INV-10, INV-12. These are the H-73 slice of SEC-55's
 * "project-mode-runs" cases and should fold into `tests/security/project-mode-runs.test.ts`
 * when SEC-55 lands.
 *
 * The attackers: the project's model (it picks a card run's calls, steered by a tainted
 * card), another Hub user (they own a device the owner could be steered to pick), and the
 * card itself. What must hold:
 *
 * - a project can only land its workspace on a device the owner owns; a device they merely
 *   share is refused, so a member's device and its owner's policy stay out (INV-12);
 * - a tainted write or exec on a device folder becomes a "needs you" card in every approval
 *   mode, never H-67's sandbox auto-approve and never Smart's approval model;
 * - a destructive call asks even on a YOLO device, and a denied risk is refused outright.
 */
import { describe, expect, test } from "bun:test";
import {
  authorizeDeviceFolder,
  resolveWorkspaceDevice,
  tighten,
} from "@bokybot/hub";
import {
  type ApprovalMode,
  approvalPolicy,
  type Device,
  defaultDevicePolicy,
  newId,
} from "@bokybot/protocol";

const MODES: ApprovalMode[] = ["manual", "smart", "yolo"];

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

describe("H-73: who may host a project's workspace", () => {
  test("a device the owner can't use puts no project folder on it", () => {
    const owner = newId("user");
    const someoneElses = device({ userId: newId("user") });
    expect(
      resolveWorkspaceDevice([someoneElses], owner, someoneElses.id),
    ).toEqual({
      ok: false,
      code: "device_not_owned",
      message:
        "workspace: that device is not one you own, so it cannot host the project",
    });
  });

  test("a member's device only shared with the owner is refused, so its policy never answers the card", () => {
    const owner = newId("user");
    const memberDevice = device({
      userId: newId("user"),
      sharedWith: [owner],
    });
    expect(
      resolveWorkspaceDevice([memberDevice], owner, memberDevice.id).ok,
    ).toBe(false);
  });

  test("a guessed device id or a revoked device is refused", () => {
    const owner = newId("user");
    const revoked = device({ userId: owner, revokedAt: 1 });
    expect(resolveWorkspaceDevice([], owner, newId("device")).ok).toBe(false);
    expect(resolveWorkspaceDevice([revoked], owner, revoked.id).ok).toBe(false);
  });
});

describe("H-73: a card run on a device folder can't auto-run", () => {
  test("a tainted write needs the owner in Manual, Smart and YOLO", () => {
    // The owner's mode tightens the device's own policy (H-13 `tighten`) and can never
    // loosen it, so a default device keeps asking: the sandbox's auto-approve (H-67)
    // never reaches a device folder, in any mode.
    for (const mode of MODES) {
      const effective = tighten(defaultDevicePolicy(), approvalPolicy(mode));
      expect(authorizeDeviceFolder(effective, "write"), mode).toEqual({
        decision: "needs-you",
        reason: "policy",
      });
    }
  });

  test("a tainted exec needs the owner, and only the device's own autoWhenTainted loosens it", () => {
    expect(authorizeDeviceFolder(defaultDevicePolicy(), "exec").decision).toBe(
      "needs-you",
    );
    expect(authorizeDeviceFolder(approvalPolicy("yolo"), "exec")).toEqual({
      decision: "allow",
    });
  });

  test("a destructive call asks even on a YOLO device", () => {
    expect(
      authorizeDeviceFolder(approvalPolicy("yolo"), "destructive"),
    ).toEqual({ decision: "needs-you", reason: "policy" });
  });

  test("a denied risk is refused, not turned into a card the owner could be tricked into answering", () => {
    const p = { ...defaultDevicePolicy(), exec: "deny" as const };
    const verdict = authorizeDeviceFolder(p, "exec");
    expect(verdict.decision).toBe("deny");
  });
});
