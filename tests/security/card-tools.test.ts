/**
 * H-67 abuse cases: the calls a card run's own tools make.
 *
 * The attacker: a tainted card run — a model that read untrusted content, or was steered
 * by it — that wants to reach further than its own card folder. What must hold:
 *
 * - the model chooses the work, never the call: the `cwd`, the image, the network, the
 *   pull policy and the strict `cwd` of the dispatched call are the Hub's, so a steered
 *   argument cannot widen it (INV-09, INV-16);
 * - a path that leaves the card's own folder is refused and nothing is sent;
 * - a tainted write or exec through the pinned call runs without asking, in Manual, in
 *   Smart and in YOLO alike (INV-10; decisions.md, 2026-10-13), and a chat run's tainted
 *   exec on the same device still asks;
 * - a risk the device's owner denied stays denied (fail closed);
 * - every call leaves an audit row (INV-20).
 */
import { describe, expect, test } from "bun:test";
import {
  cardRunBot,
  createApprovals,
  createCardTools,
  createEventStream,
  pinnedCardCall,
  silentLogger,
  type ToolCallRequest,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type ApprovalMode,
  approvalPolicy,
  type CardId,
  newId,
  type ProjectId,
  type RunId,
  type ToolCallId,
} from "@bokybot/protocol";
import { eventually } from "./harness/index.ts";

const ref = {
  projectId: "prj_h67003" as ProjectId,
  cardId: "crd_h67003" as CardId,
  runId: "run_h67003" as RunId,
  workspace: "sandbox" as const,
};

const MODES: readonly ApprovalMode[] = ["manual", "smart", "yolo"];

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
  const calls: ToolCallRequest[] = [];
  const router = {
    call: async (req: ToolCallRequest) => {
      calls.push(req);
      req.beforeDispatch?.({
        callId: req.callId ?? newId("toolCall"),
        deviceId: req.deviceId ?? owner.device.id,
        ownerId: owner.user.id,
        tool: "sandbox",
        risk: "exec",
        issuedAt: now(),
        expiresAt: now() + 30_000,
        timeoutMs: 60_000,
      });
      return {
        callId: req.callId ?? (newId("toolCall") as ToolCallId),
        deviceId: req.deviceId ?? owner.device.id,
        status: "ok" as const,
        output: "ok",
        truncated: false,
        durationMs: 1,
      };
    },
  };
  const tools = createCardTools({
    ref,
    userId: owner.user.id,
    deviceId: owner.device.id,
    authorize: (call) => approvals.cardRun(call, ref),
    router,
    audit: storage.audit,
    now,
  });
  const controller = new AbortController();
  const context = {
    userId: owner.user.id,
    bot: cardRunBot(owner.user.id, owner.device.id),
    runId: ref.runId,
    cardId: ref.cardId,
    callId: newId("toolCall"),
    tainted: true,
    signal: controller.signal,
  };
  const pending = () =>
    eventually("a pending approval", () =>
      storage.approvals.list(owner.user.id, { status: "pending" }).at(0),
    );
  return {
    clock,
    storage,
    owner,
    approvals,
    judged,
    calls,
    router,
    tools,
    context,
    controller,
    pending,
  };
}

const tool = (h: ReturnType<typeof setup>, name: string) => {
  const found = h.tools.find((t) => t.def.spec.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
};

describe("SEC H-67: the card run's own call", () => {
  test("a tainted write and exec through the pinned call run without asking, in every mode", async () => {
    for (const mode of MODES) {
      const h = setup(mode);
      const write = await tool(h, "card_write").run(
        { path: "a.txt", content: "hello" },
        h.context,
      );
      const exec = await tool(h, "card_exec").run(
        { command: "ls -la" },
        h.context,
      );
      expect(write.status).toBe("ok");
      expect(exec.status).toBe("ok");
      // Nothing waited for a person, and the approval model saw nothing.
      expect(
        h.storage.approvals.list(h.owner.user.id, { status: "pending" }),
      ).toHaveLength(0);
      expect(h.judged).toEqual([]);
      h.approvals.close();
    }
  });

  test("the dispatched call keeps the pinned shape whatever the model puts in its arguments", async () => {
    const h = setup("manual");
    await tool(h, "card_exec").run(
      {
        command: "ls",
        cwd: "~",
        image: "alpine:3.21",
        network: true,
        pull: "missing",
        strictCwd: false,
      },
      h.context,
    );
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.args).toMatchObject({
      cwd: "~/bokybot-projects/prj_h67003/cards/crd_h67003/run_h67003",
      network: false,
      image: expect.stringContaining("@sha256:"),
      pull: "never",
      strictCwd: true,
    });
    expect(
      h.storage.approvals.list(h.owner.user.id, { status: "pending" }),
    ).toHaveLength(0);
    h.approvals.close();
  });

  test("a path that leaves the card's own folder is refused and nothing is sent", async () => {
    const h = setup("manual");
    const result = await tool(h, "card_read").run(
      { path: "../../other-card/secret.txt" },
      h.context,
    );
    expect(result.status).toBe("error");
    expect(h.calls).toHaveLength(0);
    expect(
      h.storage.approvals.list(h.owner.user.id, { status: "pending" }),
    ).toHaveLength(0);
    h.approvals.close();
  });

  test("a device whose owner denies exec refuses the card run too", async () => {
    const h = setup("manual");
    h.storage.devices.update(h.owner.user.id, h.owner.device.id, {
      policy: { ...approvalPolicy("manual"), exec: "deny" },
    });
    const result = await tool(h, "card_exec").run({ command: "ls" }, h.context);
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("denied");
    expect(h.calls).toHaveLength(0);
    h.approvals.close();
  });

  test("a device whose owner denies exec refuses a card read too: the node is told to run a command", async () => {
    const h = setup("manual");
    h.storage.devices.update(h.owner.user.id, h.owner.device.id, {
      policy: { ...approvalPolicy("manual"), exec: "deny" },
    });
    // The wrapper dispatches a `sandbox` call, and a command is what the node runs: the
    // owner's deny of exec is about that call, whatever the model meant to read (INV-12).
    const result = await tool(h, "card_read").run({ path: "a.txt" }, h.context);
    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("denied");
    expect(h.calls).toHaveLength(0);
    h.approvals.close();
  });

  test("a card run in a device folder asks the owner: the sandbox's grant is not for a folder", async () => {
    // H-73: a folder on the owner's own device is not the sandbox, so the sandbox's
    // auto-approve never applies there and the device's own policy decides. Under Manual
    // that policy asks, so the ask reaches the owner as a card-bound approval.
    const h = setup("manual");
    const folderRef = {
      ...ref,
      workspace: "device-folder" as const,
      runId: h.owner.run.id,
    };
    const tools = createCardTools({
      ref: folderRef,
      userId: h.owner.user.id,
      deviceId: h.owner.device.id,
      authorize: (call) => h.approvals.cardRun(call, folderRef),
      router: h.router,
      audit: h.storage.audit,
      now: () => h.clock.at,
    });
    const write = tools.find((t) => t.def.spec.name === "card_write");
    if (!write) throw new Error("no card_write");
    const asked = write.run({ path: "a.txt", content: "hello" }, h.context);
    const approval = await h.pending();
    expect(approval.cardId).toBe(ref.cardId);
    expect(approval.expiresAt - approval.createdAt).toBe(24 * 60 * 60_000);
    // Nothing ran while the owner was asked.
    expect(h.calls).toHaveLength(0);
    h.controller.abort();
    expect((await asked).error?.code).toBe("denied");
    h.approvals.close();
  });

  test("a chat run's tainted exec on the same device still asks: the grant is a card-run rule", async () => {
    const h = setup("manual");
    const asked = h.approvals.authorize({
      userId: h.owner.user.id,
      bot: h.owner.bot,
      runId: h.owner.run.id,
      tool: {
        name: "sandbox",
        description: "Run a command line in a throwaway container.",
        params: { type: "object", properties: {} },
        targetable: true,
        risk: "exec",
        egress: false,
      },
      args: { command: "ls", ...pinnedCardCall(ref) },
      deviceId: h.owner.device.id,
      risk: "exec",
      tainted: true,
      callId: newId("toolCall"),
      signal: new AbortController().signal,
    });
    const approval = await h.pending();
    // Chat's own five minutes, and no card on it.
    expect(approval.expiresAt - approval.createdAt).toBe(5 * 60_000);
    expect(approval.cardId).toBeUndefined();
    h.approvals.close();
    expect((await asked).decision).toBe("deny");
  });

  test("every call leaves an audit row with the arguments' hash", async () => {
    const h = setup("manual");
    await tool(h, "card_write").run(
      { path: "a.txt", content: "hello" },
      h.context,
    );
    const rows = h.storage.audit.list(h.owner.user.id, { tool: "sandbox" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.argsHash).toBeTruthy();
    expect(rows[0]?.status).toBe("ok");
    expect(rows[0]?.runId).toBe(ref.runId);
    h.approvals.close();
  });
});
