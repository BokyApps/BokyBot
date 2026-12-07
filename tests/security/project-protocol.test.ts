/**
 * P-11: Project Mode's methods steer a dev team that writes and runs code, so only a human's
 * client session may call them (INV-03), and no bot tool can carry them (INV-08). A paired
 * node is a device the bot drives: if it could send `project.approvePlan` or `devTeam.set`,
 * an injected run could approve its own plan or pick its own models.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ClientToHub, ErrorCode } from "@bokybot/protocol";
import { createHarness, expectDeniedAndAudited } from "./harness/index.ts";

const harness = createHarness();
afterEach(() => harness.cleanup());

const PROJECT_METHODS = Object.keys(ClientToHub).filter((m) =>
  /^(project|task)\./.test(m),
);

describe("P-11 / INV-03: a node can't steer a project", () => {
  test("the sweep below covers all project and task methods and removes legacy Project Mode methods", () => {
    expect(PROJECT_METHODS).toHaveLength(12);
    expect(PROJECT_METHODS).toEqual(
      expect.arrayContaining([
        "project.list",
        "project.get",
        "project.create",
        "project.update",
        "project.delete",
        "task.list",
        "task.get",
        "task.create",
        "task.update",
        "task.delete",
        "task.comment.add",
        "task.comment.delete",
      ]),
    );
    expect(
      Object.keys(ClientToHub).some((m) => /^(card|devTeam|lesson)\./.test(m)),
    ).toBe(false);
  });

  for (const method of PROJECT_METHODS) {
    test(`${method} from an authenticated node is MethodNotFound, reaches no handler, and is audited`, async () => {
      const hut = await harness.startHub();
      const node = await hut.loginNode("alice", "laptop");
      await expectDeniedAndAudited(
        node.peer,
        () =>
          node.peer.requestRaw(method, {
            projectId: "prj_todoist1",
            taskId: "tsk_task0001",
            name: "hijack",
            title: "hijack",
            body: "hijack",
          }),
        {
          error: ErrorCode.MethodNotFound,
          unchanged: { calls: () => hut.spy.calls.length },
          audit: { probe: hut.audit, kind: "frame.rejected", role: "node" },
        },
      );
    });
  }
});
