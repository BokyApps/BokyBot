/**
 * H-73: a project's workspace may live in a folder on one of the owner's devices instead of
 * H-72's Hub-host sandbox. This module owns the two rules H-73's "done when" names: which
 * device may host it, and what a card run's calls on it do.
 *
 * `resolveWorkspaceDevice` is the folder-side twin of H-72's `resolveProjectDevice` (device.ts),
 * which settles the sandbox host. Both refuse a device the owner doesn't own with the same code
 * and message, so the owner gets one answer whichever way the project is hosted (INV-12).
 *
 * A card run starts tainted and taint never clears (INV-10), so every card-run call on a device
 * folder is judged tainted, whatever the caller says. A write or exec resolves to `ask` and
 * becomes a "needs you" card (H-77) in every approval mode, unless that device's own policy says
 * "auto even when tainted". H-67's sandbox auto-approve never applies here (Sarel 2026-10-13,
 * `decisions.md`). A destructive call always asks: neither YOLO nor `autoWhenTainted` reaches it
 * (PLAN §6).
 */
import type {
  Device,
  DeviceId,
  DevicePolicy,
  Risk,
  UserId,
} from "@bokybot/protocol";
import { decide, type Verdict } from "../approvals/policy.ts";

export type WorkspaceDevice =
  | { ok: true; device: Device }
  | {
      ok: false;
      code: "device_not_owned" | "device_revoked" | "device_offline";
      message: string;
    };

/**
 * Where a project's workspace lives (H-72, H-73): the sandbox, or a plain folder on one
 * of the owner's devices.
 */
export type WorkspaceKind = "sandbox" | "device-folder" | "board";

/**
 * The kind a project's workspace is (H-73). Absent means H-72's sandbox, so a project row
 * written before the field keeps working.
 *
 * The field is typed as possibly undefined because the schema's own optional field is:
 * a workspace read back from the store may carry `kind: undefined` rather than no key
 * at all, and both mean the sandbox.
 */
export function workspaceKind(
  workspace: { kind?: WorkspaceKind | undefined } | undefined,
): WorkspaceKind {
  const kind = workspace?.kind;
  if (kind === undefined) return "sandbox";
  if (kind === "sandbox" || kind === "device-folder" || kind === "board")
    return kind;
  throw new Error("project: unknown workspace kind");
}

/**
 * The device a project's workspace folder may live on (H-73, INV-12). The device must be the
 * owner's own and not revoked. A device only *shared* with the owner is refused as well: its
 * real owner's policy would answer the card, and H-77's cards go to the project's owner.
 * Refusals name the rule, never a value.
 */
export function resolveWorkspaceDevice(
  devices: readonly Device[],
  ownerId: UserId,
  deviceId: DeviceId,
): WorkspaceDevice {
  const device = devices.find((d) => d.id === deviceId);
  // Unknown, someone else's and shared-only are one refusal, as in H-72, so the answer is no
  // existence oracle for devices the owner doesn't hold.
  if (!device || device.userId !== ownerId) {
    return {
      ok: false,
      code: "device_not_owned",
      message:
        "workspace: that device is not one you own, so it cannot host the project",
    };
  }
  if (device.revokedAt !== undefined) {
    return {
      ok: false,
      code: "device_revoked",
      message:
        "workspace: that device was revoked, so it cannot host the project",
    };
  }
  // A device that is not online cannot hold the folder: every call into it would fail, so
  // the project would sit there with nothing behind it.
  if (device.status !== "online") {
    return {
      ok: false,
      code: "device_offline",
      message:
        "workspace: that device is offline, so it cannot host the project",
    };
  }
  return { ok: true, device };
}

export type DeviceFolderVerdict =
  | { decision: "allow" }
  | { decision: "deny"; reason: string }
  | { decision: "needs-you"; reason: "policy" | "tainted" };

/**
 * H-73's rule on a verdict the policy already gave: a deny stays denied, an allowed call
 * runs, and anything else asks the owner. A destructive call always asks.
 *
 * It is the rule {@link authorizeDeviceFolder} applies, split out so a caller that
 * already has the verdict — the approvals service, which reads the policy itself and adds
 * the secrets and the always-ask rules on top — reaches the same answer without deciding
 * the policy twice.
 */
export function deviceFolderVerdict(
  verdict: Verdict,
  risk: Risk,
): DeviceFolderVerdict {
  if (verdict.decision === "deny") return verdict;
  if (verdict.decision === "allow" && risk !== "destructive") return verdict;
  // A destructive call asks even when the device's policy allows it (PLAN §6).
  return {
    decision: "needs-you",
    reason: verdict.decision === "ask" ? verdict.reason : "policy",
  };
}

/**
 * What one card-run call on a device folder does (H-73). It follows the device's own policy,
 * not the owner's approval mode directly: `tighten` (H-13) has already applied the mode to that
 * policy, and an `ask` becomes a "needs you" card rather than a chat approval. Smart's approval
 * model never gets a first look here, whatever the device's `judge` says. A read follows the
 * device's read setting, as it does everywhere.
 */
export function authorizeDeviceFolder(
  policy: DevicePolicy,
  risk: Risk,
): DeviceFolderVerdict {
  // A card run is tainted from its first call (INV-10). The caller can't say otherwise: an
  // untainted claim would let a write run on a device whose policy allows writes.
  return deviceFolderVerdict(decide(policy, risk, true), risk);
}
