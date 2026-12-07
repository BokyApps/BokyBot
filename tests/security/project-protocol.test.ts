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

describe("P-11 / INV-03: a node can't steer a task", () => {
  test("the sweep below covers all task methods and removes legacy Project Mode and todo-project methods", () => {
    expect(PROJECT_METHODS).toHaveLength(7);
    expect(PROJECT_METHODS.sort()).toEqual(
      [
        "task.list",
        "task.get",
        "task.create",
        "task.update",
        "task.handoff",
        "task.run",
        "task.delete",
      ].sort(),
    );
    expect(
      Object.keys(ClientToHub).some((m) =>
        /^(card|devTeam|lesson|project|task\.comment)\./.test(m),
      ),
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
            taskId: "tsk_task0001",
            botId: "bot_00000001",
            title: "hijack",
            prompt: "hijack",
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
