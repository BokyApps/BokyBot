/**
 * H-67 abuse cases: a card run's fixed tool set and the calls it may make.
 *
 * The attacker: a tainted card run (a model that read untrusted content, or was steered by
 * it) that wants to reach further than its own card folder. What must hold:
 *
 * - a write or an exec that is the card's own pinned call — the card's folder as `cwd`,
 *   no network, the Hub's pinned image, `pull: "never"`, `strictCwd: true` — runs without
 *   asking, in Manual, in Smart and in YOLO alike (INV-10, decisions.md 2026-10-13);
 * - a call with any other `cwd`, with `network: true` or with another image asks the owner
 *   instead of running, in every mode;
 * - a destructive call asks the owner in every mode, YOLO included (PLAN §6);
 * - the ask goes to a person, never to Smart's approval model;
 * - the approval is bound to the card, waits 24 hours rather than chat's five minutes, and
 *   is answered once (H-77, INV-13);
 * - the grant is a card-run rule, not a device policy: a chat run's tainted exec on the
 *   same device still asks.
 *
 * The card run itself (its tools, its folder, its branch) is H-67's next slice; here the
 * card run's rule is exercised through the approvals service, which is where it is
 * enforced.
 */
import { describe, expect, test } from "bun:test";
import {
  type CallToAuthorize,
  createApprovals,
  createEventStream,
  pinnedCardCall,
  silentLogger,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type Approval,
  type ApprovalMode,
  approvalPolicy,
  type CardId,
  newId,
  type ProjectId,
  type Risk,
  type RunId,
  type ToolCallId,
  type ToolSpec,
} from "@bokybot/protocol";
import { eventually } from "./harness/index.ts";

/** The node's `sandbox` tool, as the card's dispatched call is named. */
const sandboxSpec: ToolSpec = {
  name: "sandbox",
  description: "Run a command line in a throwaway container.",
  params: {
    type: "object",
    properties: {
      command: { type: "string" },
      cwd: { type: "string" },
      image: { type: "string" },
      pull: { type: "string" },
      network: { type: "boolean" },
      strictCwd: { type: "boolean" },
    },
  },
  targetable: true,
  risk: "exec",
  egress: false,
};

const ref = {
  projectId: "prj_h67001" as ProjectId,
  cardId: "crd_h67001" as CardId,
  runId: "run_h67001" as RunId,
  workspace: "sandbox" as const,
};

function setup(mode: ApprovalMode) {
  const clock = { at: 1_791_000_000_000 };
  const now = () => clock.at;
  const storage = memoryStorage(now);
  const owner = seedTenant(storage, "sarel", "owner");
  storage.approvals.delete(owner.user.id, owner.approval.id);
  storage.devices.update(owner.user.id, owner.device.id, {
    policy: approvalPolicy(mode),
  });
  const stream = createEventStream({ storage, logger: silentLogger });
  /** Every call the approval model saw; a card run's ask must never reach it. */
  const judged: string[] = [];
  const approvals = createApprovals({
    storage,
    stream,
    logger: silentLogger,
    now,
    judge: async (input) => {
      judged.push(input.tool);
      return "allow";
    },
  });
  const call = (
    args: Record<string, unknown>,
    risk: Risk = "exec",
    card: CardId | null = ref.cardId,
    dispatchedRisk?: Risk,
  ): { controller: AbortController; call: CallToAuthorize } => {
    const controller = new AbortController();
    const base = {
      userId: owner.user.id,
      bot: owner.bot,
      runId: owner.run.id,
      tool: sandboxSpec,
      args,
      deviceId: owner.device.id,
      risk,
      tainted: true,
      callId: newId("toolCall") as ToolCallId,
      signal: controller.signal,
      ...(dispatchedRisk === undefined ? {} : { dispatchedRisk }),
    };
    return {
      controller,
      // A chat run's call carries no card; a card run's carries its own.
      call: card === null ? base : { ...base, cardId: card },
    };
  };
  const pending = () =>
    eventually("a pending approval", () =>
      storage.approvals.list(owner.user.id, { status: "pending" }).at(0),
    );
  return { clock, storage, owner, approvals, judged, call, pending };
}

/** The arguments of the card run's own call: the pinned shape. */
const pinned = (over: Record<string, unknown> = {}) => ({
  ...pinnedCardCall(ref),
  command: "git status",
  ...over,
});

/** The same run in a folder on the owner's own device (H-73). */
const folderRef = { ...ref, workspace: "device-folder" as const };

/**
 * A device folder's pinned call (H-73): the card's own folder and nothing else. There is
 * no container there, so none of the sandbox's fields (image, pull, network, strict cwd)
 * is on the call.
 */
const folderPinned = (over: Record<string, unknown> = {}) => ({
  cwd: pinnedCardCall(folderRef).cwd,
  command: "git status",
  ...over,
});

const MODES: readonly ApprovalMode[] = ["manual", "smart", "yolo"];

describe("SEC H-67: the card run's own call", () => {
  test("a tainted write or exec runs without asking, in Manual, in Smart and in YOLO", async () => {
    for (const mode of MODES) {
      const h = setup(mode);
      for (const risk of ["write", "exec"] as const) {
        const { call } = h.call(pinned(), risk);
        expect(await h.approvals.cardRun(call, ref)).toEqual({
          decision: "allow",
        });
      }
      // Nothing waited for a person, and the approval model saw nothing.
      expect(
        h.storage.approvals.list(h.owner.user.id, { status: "pending" }),
      ).toHaveLength(0);
      expect(h.judged).toEqual([]);
      h.approvals.close();
    }
  });

  test("a call with another folder, with the network or with another image asks the owner instead of running", async () => {
    for (const mode of MODES) {
      for (const over of [
        { cwd: "~/bokybot-projects/prj_h67001/cards/crd_h67001/run_other" },
        { network: true },
        { image: "alpine:3.21" },
      ]) {
        const h = setup(mode);
        const { controller, call } = h.call(pinned(over));
        const asked = h.approvals.cardRun(call, ref);
        const approval = await h.pending();
        expect(approval.cardId).toBe(ref.cardId);
        expect(approval.deviceId).toBe(h.owner.device.id);
        controller.abort();
        expect((await asked).decision).toBe("deny");
        expect(h.judged).toEqual([]);
        h.approvals.close();
      }
    }
  });

  test("a destructive call asks the owner in every mode, YOLO included", async () => {
    for (const mode of MODES) {
      const h = setup(mode);
      const { controller, call } = h.call(pinned(), "destructive");
      const asked = h.approvals.cardRun(call, ref);
      const approval = await h.pending();
      expect(approval.risk).toBe("destructive");
      controller.abort();
      expect((await asked).decision).toBe("deny");
      expect(h.judged).toEqual([]);
      h.approvals.close();
    }
  });

  test("the approval waits 24 hours, not chat's five minutes, and is bound to what it showed", async () => {
    const h = setup("manual");
    const { controller, call } = h.call(pinned({ cwd: "~" }));
    const asked = h.approvals.cardRun(call, ref);
    const approval = await h.pending();
    expect(approval.expiresAt - approval.createdAt).toBe(24 * 60 * 60_000);
    expect(approval.argsHash).toBeTruthy();
    // The card's own call is what the card shows: the arguments are the ones asked about.
    expect(approval.args).toMatchObject({ cwd: "~" });
    controller.abort();
    expect((await asked).decision).toBe("deny");
    h.approvals.close();
  });

  test("the card run's own card binds the ask, whatever the call carried", async () => {
    const h = setup("manual");
    // A call with no card on it: the card run knows its own card and binds the ask to it,
    // so the wait is the card's 24 hours and the owner sees it on that card.
    const { controller, call } = h.call(pinned({ cwd: "~" }), "exec", null);
    const asked = h.approvals.cardRun(call, ref);
    const approval = await h.pending();
    expect(approval.cardId).toBe(ref.cardId);
    expect(approval.expiresAt - approval.createdAt).toBe(24 * 60 * 60_000);
    controller.abort();
    expect((await asked).decision).toBe("deny");
    h.approvals.close();
  });

  test("a read outside the card's own folder asks the owner", async () => {
    const h = setup("manual");
    const { controller, call } = h.call(pinned({ cwd: "~" }), "read");
    const asked = h.approvals.cardRun(call, ref);
    const approval = await h.pending();
    expect(approval.risk).toBe("read");
    controller.abort();
    expect((await asked).decision).toBe("deny");
    h.approvals.close();
  });

  test("a chat run's tainted exec on the same device still asks: the grant is a card-run rule", async () => {
    const h = setup("manual");
    const { controller, call } = h.call(pinned(), "exec", null);
    const asked = h.approvals.authorize(call);
    const approval = await h.pending();
    // Chat's own five minutes, and no card on it.
    expect(approval.expiresAt - approval.createdAt).toBe(5 * 60_000);
    expect(approval.cardId).toBeUndefined();
    controller.abort();
    expect((await asked).decision).toBe("deny");
    h.approvals.close();
  });

  test("a device whose owner denies exec refuses the card run too", async () => {
    const h = setup("manual");
    h.storage.devices.update(h.owner.user.id, h.owner.device.id, {
      policy: { ...approvalPolicy("manual"), exec: "deny" },
    });
    const { call } = h.call(pinned(), "exec");
    expect(await h.approvals.cardRun(call, ref)).toMatchObject({
      decision: "deny",
    });
    expect(
      h.storage.approvals.list(h.owner.user.id, { status: "pending" }),
    ).toHaveLength(0);
    h.approvals.close();
  });

  test("a device whose owner denies exec refuses a card read too: the node is told to run a command", async () => {
    const h = setup("manual");
    h.storage.devices.update(h.owner.user.id, h.owner.device.id, {
      policy: { ...approvalPolicy("manual"), exec: "deny" },
    });
    // The call the model made is a read; the call the node is told to make is a `cat` in a
    // container, and that is the risk the owner's deny is about (INV-12).
    const { call } = h.call(pinned(), "read", ref.cardId, "exec");
    expect(await h.approvals.cardRun(call, ref)).toMatchObject({
      decision: "deny",
    });
    expect(
      h.storage.approvals.list(h.owner.user.id, { status: "pending" }),
    ).toHaveLength(0);
    h.approvals.close();
  });

  test("a card run in a device folder asks the owner: the sandbox's grant is not for a folder", async () => {
    // H-73: the sandbox's auto-approve never applies to a device folder, so the folder's
    // own device decides — and under the default policy a tainted write asks.
    for (const mode of ["manual", "smart"] as const) {
      const h = setup(mode);
      const { controller, call } = h.call(folderPinned(), "write");
      const asked = h.approvals.cardRun(call, folderRef);
      const approval = await h.pending();
      expect(approval.cardId).toBe(ref.cardId);
      controller.abort();
      expect((await asked).decision).toBe("deny");
      expect(h.judged).toEqual([]);
      h.approvals.close();
    }
  });

  test("a card run in a device folder runs only where that device allows a tainted call", async () => {
    // The device's own policy decides there, so a device that allows a tainted write (YOLO)
    // runs it — the folder is not the sandbox, and the sandbox's grant is not the rule there.
    const h = setup("yolo");
    const { call } = h.call(folderPinned(), "write");
    expect(await h.approvals.cardRun(call, folderRef)).toEqual({
      decision: "allow",
    });
    h.approvals.close();
  });

  test("a card run in a device folder may not leave the card's own folder either", async () => {
    // The folder's device may well allow the call, but the call must still be the card's
    // own: another folder, the network or another image asks the owner, as it does in the
    // sandbox (decisions.md, 2026-10-13).
    for (const over of [
      { cwd: "~" },
      { network: true },
      { image: "alpine:3.21" },
    ]) {
      const h = setup("yolo");
      const { controller, call } = h.call(folderPinned(over), "exec");
      const asked = h.approvals.cardRun(call, folderRef);
      const approval = await h.pending();
      expect(approval.cardId).toBe(ref.cardId);
      controller.abort();
      expect((await asked).decision).toBe("deny");
      expect(h.judged).toEqual([]);
      h.approvals.close();
    }
  });

  test("the owner approves a card run's call once, and the call runs only then", async () => {
    const h = setup("manual");
    const { call } = h.call(pinned({ cwd: "~" }));
    const asked = h.approvals.cardRun(call, ref);
    const approval = await h.pending();
    const answered = h.approvals.handler.client?.methods?.["approval.respond"];
    expect(answered).toBeDefined();
    const reply = (
      answered as unknown as (
        conn: unknown,
        p: unknown,
      ) => { status: Approval["status"] }
    )(
      { identity: { userId: h.owner.user.id } },
      {
        approvalId: approval.id,
        decision: "approve",
        argsHash: approval.argsHash,
        scope: "once",
      },
    );
    expect(reply).toEqual({ status: "approved" });
    expect(await asked).toMatchObject({
      decision: "allow",
      via: "approval",
      approvalId: approval.id,
    });
    h.approvals.close();
  });
});
