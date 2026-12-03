import { describe, expect, test } from "bun:test";
import {
  type ApprovalMode,
  approvalPolicy,
  type CardId,
  defineTool,
  type ProjectId,
  type Risk,
  type RunId,
} from "@bokybot/protocol";
import { tools } from "@bokybot/protocol/testing";
import { z } from "zod";
import { decide } from "../approvals/policy.ts";
import {
  CARD_RUN_TOOL_DEFS,
  CARD_RUN_TOOLS,
  type CardRunRef,
  cardRelPath,
  cardRunTools,
  decideCardRunCall,
  isPinnedCardCall,
  pinnedCardCall,
} from "./card-run.ts";
import { cardSandboxCall } from "./workspace.ts";

const ref: CardRunRef = {
  projectId: "prj_h67001" as ProjectId,
  cardId: "crd_h67001" as CardId,
  runId: "run_h67001" as RunId,
  workspace: "sandbox",
};

/** The arguments of the card run's own call: the pinned shape. */
const pinnedArgs = (over: Record<string, unknown> = {}) => ({
  ...pinnedCardCall(ref),
  ...over,
});

/** The verdict the device's policy gives a card run's call, in one approval mode. */
const verdict = (mode: ApprovalMode, risk: Risk) =>
  decide(approvalPolicy(mode), risk, true);

const MODES: readonly ApprovalMode[] = ["manual", "smart", "yolo"];

describe("H-67: a card run's tool list", () => {
  /** The projects service's own `needs_you` tool (H-77), as the catalogue carries it. */
  const needsYou = defineTool({
    name: "needs_you",
    description: "Ask the project's owner to decide something.",
    params: z.object({ question: z.string().min(1) }),
    targetable: false,
    risk: "read",
  });

  test("is exactly the fixed set, whatever else the Hub knows", () => {
    const known = [
      ...CARD_RUN_TOOL_DEFS,
      needsYou,
      // The tools a card run must never have (decisions.md, 2026-10-13).
      ...tools.all,
      { spec: { name: "web_search" }, name: "web_search" },
      { spec: { name: "browser" }, name: "browser" },
      { spec: { name: "memory_update" }, name: "memory_update" },
      { spec: { name: "subagent" }, name: "subagent" },
      { spec: { name: "delegate" }, name: "delegate" },
    ] as unknown as Parameters<typeof cardRunTools>[0];
    expect(cardRunTools(known).map((d) => d.spec.name)).toEqual([
      ...CARD_RUN_TOOLS,
    ]);
  });

  test("offers no web_fetch or web_search, so a call to one is an unknown tool", () => {
    const names = cardRunTools([...CARD_RUN_TOOL_DEFS, needsYou]).map(
      (d) => d.spec.name,
    );
    expect(names).not.toContain("web_fetch");
    expect(names).not.toContain("web_search");
  });
});

describe("H-67: the pinned card call", () => {
  test("is the card's own folder, no network, the pinned image, never a pull and a strict cwd", () => {
    expect(pinnedCardCall(ref)).toEqual({
      cwd: "~/bokybot-projects/prj_h67001/cards/crd_h67001/run_h67001",
      network: false,
      image: expect.stringContaining("@sha256:"),
      pull: "never",
      strictCwd: true,
    });
  });

  test("is the same shape the workspace's card wrapper dispatches", () => {
    const call = cardSandboxCall({
      projectId: ref.projectId,
      cardId: ref.cardId,
      runId: ref.runId,
      command: "git status",
    });
    const pinned = pinnedCardCall(ref);
    expect(call.cwd).toBe(pinned.cwd);
    expect(call.network).toBe(pinned.network);
    expect(call.image).toBe(pinned.image);
    expect(call.pull).toBe(pinned.pull);
    expect(call.strictCwd).toBe(pinned.strictCwd);
  });

  test("matches only that exact call: another folder, the network, another image, a pull or a loose cwd is not it", () => {
    expect(isPinnedCardCall(pinnedArgs(), ref)).toBe(true);
    for (const over of [
      { cwd: "~/bokybot-projects/prj_h67001/cards/crd_h67001/run_other" },
      { cwd: "~" },
      { network: true },
      { image: "alpine:3.21" },
      { pull: "missing" },
      { strictCwd: false },
    ]) {
      expect(isPinnedCardCall(pinnedArgs(over), ref)).toBe(false);
    }
    // A missing field is not a match either: the node's own defaults would let the call
    // pull an image.
    for (const missing of ["cwd", "network", "image", "pull", "strictCwd"]) {
      const args = pinnedArgs() as Record<string, unknown>;
      delete args[missing];
      expect(isPinnedCardCall(args, ref)).toBe(false);
    }
  });

  test("is the card run's own: another card's or another run's call is not it", () => {
    const other: CardRunRef = { ...ref, cardId: "crd_other001" as CardId };
    expect(isPinnedCardCall(pinnedArgs(), other)).toBe(false);
    const otherRun: CardRunRef = { ...ref, runId: "run_other001" as RunId };
    expect(isPinnedCardCall(pinnedArgs(), otherRun)).toBe(false);
  });
});

describe("H-67: what a card run's call does", () => {
  test("a tainted write or exec through the pinned wrapper runs without asking, in Manual, in Smart and in YOLO", () => {
    for (const mode of MODES) {
      for (const risk of ["write", "exec"] as const) {
        expect(
          decideCardRunCall({
            verdict: verdict(mode, risk),
            risk,
            args: pinnedArgs(),
            ref,
          }),
        ).toEqual({ decision: "allow" });
      }
    }
  });

  test("a call with another cwd, with the network or with another image asks the owner", () => {
    for (const over of [
      { cwd: "~/bokybot-projects/prj_h67001/cards/crd_h67001/run_other" },
      { network: true },
      { image: "alpine:3.21" },
    ]) {
      for (const mode of MODES) {
        expect(
          decideCardRunCall({
            verdict: verdict(mode, "exec"),
            risk: "exec",
            args: pinnedArgs(over),
            ref,
          }),
        ).toEqual({
          decision: "needs-you",
          reason:
            mode === "manual"
              ? "policy"
              : mode === "smart"
                ? "tainted"
                : "policy",
        });
      }
    }
  });

  test("a destructive call asks the owner in every mode, even YOLO", () => {
    for (const mode of MODES) {
      expect(
        decideCardRunCall({
          verdict: verdict(mode, "destructive"),
          risk: "destructive",
          args: pinnedArgs(),
          ref,
        }),
      ).toEqual({ decision: "needs-you", reason: "policy" });
    }
  });

  test("a risk the device's owner denied stays denied", () => {
    expect(
      decideCardRunCall({
        verdict: {
          decision: "deny",
          reason: "the device's policy doesn't allow exec actions",
        },
        risk: "exec",
        args: pinnedArgs(),
        ref,
      }),
    ).toEqual({
      decision: "deny",
      reason: "the device's policy doesn't allow exec actions",
    });
  });

  test("a risk the device's owner denied for the dispatched call stays denied too", () => {
    // The node is told to run a command (the sandbox tool's own floor), so a device whose
    // owner denied exec denied this call as well, whatever the model meant to read.
    expect(
      decideCardRunCall({
        verdict: verdict("manual", "read"),
        dispatchedVerdict: {
          decision: "deny",
          reason: "the device's policy doesn't allow exec actions",
        },
        risk: "read",
        args: pinnedArgs(),
        ref,
      }),
    ).toEqual({
      decision: "deny",
      reason: "the device's policy doesn't allow exec actions",
    });
  });

  test("an ask for the dispatched call is the card's rule to make, not a second ask", () => {
    // Manual mode asks about a command; the card's own pinned call runs unasked.
    expect(
      decideCardRunCall({
        verdict: verdict("manual", "exec"),
        dispatchedVerdict: { decision: "ask", reason: "policy", judge: false },
        risk: "exec",
        args: pinnedArgs(),
        ref,
      }),
    ).toEqual({ decision: "allow" });
  });

  test("a read runs when the device allows it and asks when the device asks about it", () => {
    expect(
      decideCardRunCall({
        verdict: verdict("manual", "read"),
        risk: "read",
        args: pinnedArgs(),
        ref,
      }),
    ).toEqual({ decision: "allow" });
    expect(
      decideCardRunCall({
        verdict: { decision: "ask", reason: "policy", judge: false },
        risk: "read",
        args: pinnedArgs(),
        ref,
      }),
    ).toEqual({ decision: "needs-you", reason: "policy" });
  });

  test("a read outside the card's own folder asks: only the pinned call runs unasked", () => {
    expect(
      decideCardRunCall({
        verdict: verdict("manual", "read"),
        risk: "read",
        args: pinnedArgs({ cwd: "~" }),
        ref,
      }),
    ).toEqual({ decision: "needs-you", reason: "policy" });
  });
});

describe("H-67: a card run in a device folder (H-73)", () => {
  /** The same run, in a folder on the owner's own device. */
  const folderRef: CardRunRef = { ...ref, workspace: "device-folder" };
  /**
   * A device folder's pinned call: the card's own folder and nothing else. There is no
   * container, so none of the sandbox's fields (image, pull, network, strict cwd) is on it.
   */
  const folderArgs = (over: Record<string, unknown> = {}) => ({
    cwd: pinnedCardCall(folderRef).cwd,
    ...over,
  });

  test("the sandbox's grant never reaches it: the device's own policy decides", () => {
    // Manual and Smart ask about a tainted write, so the owner is asked; the pinned call
    // of a card run in the sandbox would have run unasked.
    for (const mode of ["manual", "smart"] as const) {
      expect(
        decideCardRunCall({
          verdict: verdict(mode, "write"),
          risk: "write",
          args: folderArgs(),
          ref: folderRef,
        }),
      ).toEqual({
        decision: "needs-you",
        reason: mode === "manual" ? "policy" : "tainted",
      });
    }
  });

  test("a device that allows a tainted call runs it, and a deny stays denied", () => {
    expect(
      decideCardRunCall({
        verdict: verdict("yolo", "write"),
        risk: "write",
        args: folderArgs(),
        ref: folderRef,
      }),
    ).toEqual({ decision: "allow" });
    expect(
      decideCardRunCall({
        verdict: {
          decision: "deny",
          reason: "the device's policy doesn't allow write actions",
        },
        risk: "write",
        args: folderArgs(),
        ref: folderRef,
      }),
    ).toEqual({
      decision: "deny",
      reason: "the device's policy doesn't allow write actions",
    });
  });

  test("a destructive call asks even where the device allows it", () => {
    expect(
      decideCardRunCall({
        verdict: verdict("yolo", "destructive"),
        risk: "destructive",
        args: folderArgs(),
        ref: folderRef,
      }),
    ).toEqual({ decision: "needs-you", reason: "policy" });
  });

  test("a call outside the card's own folder asks, as it does in the sandbox", () => {
    // The folder's device policy may allow the call, but the call is still not the card's
    // own: only the card's own folder may be touched (decisions.md, 2026-10-13).
    for (const over of [
      { cwd: "~" },
      { network: true },
      { image: "alpine:3.21" },
      { pull: "missing" },
    ]) {
      expect(
        decideCardRunCall({
          verdict: verdict("yolo", "exec"),
          risk: "exec",
          args: folderArgs(over),
          ref: folderRef,
        }),
      ).toEqual({ decision: "needs-you", reason: "policy" });
    }
  });

  test("a device folder's pinned call is the card's own folder and none of the sandbox's fields", () => {
    // A device folder has no container: the call is a plain command in the card's own
    // folder on the device, so the folder alone is the pinned shape.
    const cwd = pinnedCardCall(folderRef).cwd;
    expect(isPinnedCardCall({ cwd }, folderRef)).toBe(true);
    for (const over of [
      { cwd: "~" },
      { cwd: "~/bokybot-projects/prj_h67001/cards/crd_h67001/run_other" },
      { network: false },
      { image: "alpine:3.21" },
      { pull: "never" },
      { strictCwd: true },
    ]) {
      expect(isPinnedCardCall({ cwd, ...over }, folderRef)).toBe(false);
    }
  });
});

describe("H-67: a path a card run names", () => {
  test("stays relative to the card's own folder", () => {
    expect(cardRelPath("src/app.ts")).toBe("src/app.ts");
    expect(cardRelPath("./src/../src/app.ts")).toBe("src/app.ts");
  });

  test("is refused when it leaves the folder", () => {
    for (const path of [
      "../other-card/file.ts",
      "src/../../other-card/file.ts",
      "/etc/passwd",
      "..",
      "src/\0.ts",
    ]) {
      expect(cardRelPath(path)).toBeNull();
    }
  });
});
