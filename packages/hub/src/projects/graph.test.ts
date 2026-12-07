import { describe, expect, test } from "bun:test";
import { TaskId } from "@bokybot/protocol";
import {
  collectSubtreeIds,
  type GraphTaskNode,
  validateBlockers,
  validateParentTask,
} from "./graph.ts";

const id = (suffix: string) => TaskId.parse(`tsk_${suffix.padEnd(6, "0")}`);

function mapOf(nodes: GraphTaskNode[]): Map<TaskId, GraphTaskNode> {
  return new Map(nodes.map((n) => [n.id, n]));
}

describe("validateParentTask", () => {
  const a = id("a");
  const b = id("b");
  const c = id("c");
  const d = id("d");
  const missing = id("missing");

  const nodes = mapOf([
    { id: a, blockedBy: [] },
    { id: b, parentTaskId: a, blockedBy: [] },
    { id: c, parentTaskId: b, blockedBy: [] },
    { id: d, parentTaskId: c, blockedBy: [] },
  ]);

  test("allows clearing parent or parenting within TASK_SUBTASK_MAX_DEPTH", () => {
    expect(validateParentTask(nodes, c, undefined)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(validateParentTask(nodes, undefined, c)).toEqual({
      ok: true,
      value: c,
    });
  });

  test("rejects depth beyond maxDepth including subtree height when reparenting", () => {
    expect(validateParentTask(nodes, undefined, d)).toEqual({
      ok: false,
      error: "Subtask nesting cannot exceed depth 3",
    });

    // Moving b (height 2 below it: b -> c -> d) under another depth-0 node stays valid:
    // x(0) -> b(1) -> c(2) -> d(3) = depth 3.
    const x = id("x");
    const y = id("y");
    const withBranch = mapOf([
      ...nodes.values(),
      { id: x, blockedBy: [] },
      { id: y, parentTaskId: x, blockedBy: [] },
    ]);
    expect(validateParentTask(withBranch, b, x)).toEqual({
      ok: true,
      value: x,
    });
    // Moving b (height 2) under y (depth 1) would push d to depth 4.
    expect(validateParentTask(withBranch, b, y)).toEqual({
      ok: false,
      error: "Subtask nesting cannot exceed depth 3",
    });
  });

  test("rejects self-parenting, cycles, and missing parent tasks", () => {
    expect(validateParentTask(nodes, a, a)).toEqual({
      ok: false,
      error: "A task cannot be its own parent",
    });
    expect(validateParentTask(nodes, a, d)).toEqual({
      ok: false,
      error: "Parent task would create a cycle",
    });
    expect(validateParentTask(nodes, b, missing)).toEqual({
      ok: false,
      error: "Parent task not found in this project",
    });
  });
});

describe("validateBlockers", () => {
  const a = id("a");
  const b = id("b");
  const c = id("c");
  const d = id("d");
  const missing = id("missing");

  const nodes = mapOf([
    { id: a, blockedBy: [] },
    { id: b, blockedBy: [a] },
    { id: c, blockedBy: [b] },
    { id: d, blockedBy: [] },
  ]);

  test("deduplicates valid blockers preserving order", () => {
    expect(validateBlockers(nodes, d, [c, a, c])).toEqual({
      ok: true,
      value: [c, a],
    });
  });

  test("rejects self-blocker, missing blocker, blocker cap, and cycles", () => {
    expect(validateBlockers(nodes, a, [a])).toEqual({
      ok: false,
      error: "A task cannot block itself",
    });
    expect(validateBlockers(nodes, d, [missing])).toEqual({
      ok: false,
      error: "Blocker task not found in this project",
    });
    expect(validateBlockers(nodes, a, [c])).toEqual({
      ok: false,
      error: "Blocker link would create a dependency cycle",
    });
    expect(validateBlockers(nodes, a, [b, c], 1)).toEqual({
      ok: false,
      error: "A task can have at most 1 blockers",
    });
  });
});

describe("collectSubtreeIds", () => {
  test("collects root and all descendants in BFS order", () => {
    const a = id("a");
    const b = id("b");
    const c = id("c");
    const d = id("d");
    const other = id("other");
    const tasks = [
      { id: a },
      { id: b, parentTaskId: a },
      { id: c, parentTaskId: a },
      { id: d, parentTaskId: b },
      { id: other },
    ];
    expect(collectSubtreeIds(tasks, a)).toEqual([a, b, c, d]);
  });
});
