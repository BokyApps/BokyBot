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
  /^(project|card|devTeam)\./.test(m),
);

describe("P-11 / INV-03: a node can't steer a project", () => {
  test("the sweep below covers Project Mode's methods", () => {
    expect(PROJECT_METHODS).toHaveLength(29);
    expect(PROJECT_METHODS).toContain("project.setTeam");
    expect(PROJECT_METHODS).toContain("project.setBotTeam");
    expect(PROJECT_METHODS).toContain("project.setUpdates");
    expect(PROJECT_METHODS).toContain("project.replan");
    expect(PROJECT_METHODS).toContain("project.leadAct");
    expect(PROJECT_METHODS).toContain("project.exportBoard");
    expect(PROJECT_METHODS).toContain("card.get");
    expect(PROJECT_METHODS).toContain("card.notes");
    expect(PROJECT_METHODS).toContain("card.comment");
    expect(PROJECT_METHODS).toContain("card.assignBot");
    expect(PROJECT_METHODS).toContain("card.move");
    expect(PROJECT_METHODS).toContain("card.accept");
    expect(PROJECT_METHODS).toContain("card.update");
    expect(PROJECT_METHODS).toContain("card.delete");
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
            cardId: "crd_card0001",
            goal: "approve your own plan",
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
