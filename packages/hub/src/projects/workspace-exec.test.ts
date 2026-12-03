/**
 * H-72: the production exec sends each workspace call through the router as the owner, to
 * the project's one device, and writes one audit row per Hub git call (INV-20) with the
 * project id and the owner as approver. No approval engine is involved: the owner's
 * `project.create` is the approval, so Manual mode never prompts for these calls.
 */
import { describe, expect, test } from "bun:test";
import type {
  DeviceId,
  ToolCallId,
  ToolResultStatus,
  UserId,
} from "@bokybot/protocol";
import {
  type ToolCallRequest,
  type ToolResult,
  ToolRouteError,
} from "../nodes/router.ts";
import type { AuditOutcome, NewAuditEntry } from "../storage/audit.ts";
import {
  createRouterSandboxExec,
  ProjectWorkspace,
  type SandboxCall,
} from "./index.ts";
import { PROJECT_GIT_AUDIT_KIND } from "./workspace-exec.ts";

const project = {
  id: "prj_abc123",
  ownerId: "usr_owner1" as UserId,
  deviceId: "dev_node0001" as DeviceId,
};
const SHA = "a".repeat(40);

function setup(
  answer: (req: ToolCallRequest) => ToolResult | Error = () => ({
    callId: "call_1" as ToolCallId,
    deviceId: project.deviceId,
    status: "ok" as ToolResultStatus,
    output: `SHA ${SHA}\n`,
    truncated: false,
    exitCode: 0,
    durationMs: 1,
  }),
) {
  const requests: ToolCallRequest[] = [];
  const opened: NewAuditEntry[] = [];
  const closed: { id: number; outcome: AuditOutcome }[] = [];
  let n = 0;
  const exec = createRouterSandboxExec({
    project,
    now: () => 1_700_000_000_000,
    router: {
      async call(req) {
        requests.push(req);
        n++;
        await req.beforeDispatch?.({
          callId: `call_${n}` as ToolCallId,
          deviceId: project.deviceId,
          ownerId: project.ownerId,
          tool: req.tool,
          risk: req.risk,
          issuedAt: 0,
          expiresAt: 1,
          timeoutMs: 1,
        });
        const a = answer(req);
        if (a instanceof Error) throw a;
        return a;
      },
    },
    audit: {
      open(entry) {
        opened.push(entry);
        return opened.length;
      },
      close(_userId, id, outcome) {
        closed.push({ id, outcome });
        return true;
      },
    },
  });
  return { exec, requests, opened, closed };
}

describe("workspace calls through the router", () => {
  test("go as the owner, to the project's device only, as the sandbox tool", async () => {
    const { exec, requests } = setup();
    const ws = new ProjectWorkspace({ exec });
    await ws.create(project);
    expect(requests).toHaveLength(1);
    const [req] = requests;
    expect(req).toMatchObject({
      userId: project.ownerId,
      deviceId: project.deviceId,
      allowedDevices: [project.deviceId],
      tool: "sandbox",
      risk: "exec",
    });
    const args = req?.args as unknown as SandboxCall;
    expect(args.network).toBe(false);
    expect(args.pull).toBe("missing");
  });

  test("each Hub git call writes one audit row, approved by the owner, then closes it", async () => {
    const { exec, opened, closed } = setup();
    const ws = new ProjectWorkspace({ exec });
    await ws.create(project);
    await ws.prepareRun({
      project,
      cardId: "crd_1",
      runId: "run_1",
      branch: "card/crd_1",
      startSha: SHA,
    });
    await ws.readMain(project);
    // create, prepare_run + checkout_run, read_main: four calls, four rows.
    expect(opened).toHaveLength(4);
    expect(opened.map((e) => e.detail)).toEqual([
      { projectId: project.id, op: "create" },
      { projectId: project.id, op: "prepare_run" },
      { projectId: project.id, op: "checkout_run" },
      { projectId: project.id, op: "read_main" },
    ]);
    for (const e of opened) {
      expect(e).toMatchObject({
        kind: PROJECT_GIT_AUDIT_KIND,
        userId: project.ownerId,
        approverUserId: project.ownerId,
        decision: "approved",
        tool: "sandbox",
        deviceId: project.deviceId,
      });
      expect(e.argsHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
    expect(closed.map((c) => c.id)).toEqual([1, 2, 3, 4]);
    expect(closed.every((c) => c.outcome.status === "ok")).toBe(true);
  });

  test("a call the router refuses closes its row and reports the route error, no node text", async () => {
    const { exec, closed } = setup(
      () => new ToolRouteError("device_not_found"),
    );
    const r = await new ProjectWorkspace({ exec }).create(project);
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("device_not_found");
    expect(closed[0]?.outcome.status).toBe("device_not_found");
  });

  test("a non-zero exit comes back with its exit code, so a conflict is told apart", async () => {
    const { exec } = setup(() => ({
      callId: "call_1" as ToolCallId,
      deviceId: project.deviceId,
      status: "error",
      output: "",
      truncated: false,
      exitCode: 3,
      error: { code: "exit_nonzero", message: "exited with 3" },
      durationMs: 1,
    }));
    const r = await new ProjectWorkspace({ exec }).merge({
      project,
      cardId: "crd_1",
      recordedSha: SHA,
      reviewedSha: "b".repeat(40),
    });
    expect(r.error?.code).toBe("conflict");
  });
});
