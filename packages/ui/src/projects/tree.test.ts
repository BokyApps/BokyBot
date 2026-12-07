import { describe, expect, test } from "bun:test";
import type { BotId, Task, TaskId } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import {
  buildTaskTree,
  eligibleBlockers,
  eligibleParents,
  filterTasks,
  flattenTaskTree,
  formatAuthor,
  unresolvedBlockers,
} from "./tree.ts";

const makeTask = (id: string, overrides: Partial<Task> = {}): Task => ({
  ...fixtures.taskRoot,
  id: id as TaskId,
  title: `Task ${id}`,
  status: "todo",
  priority: "medium",
  parentTaskId: undefined,
  blockedBy: [],
  assigneeBotId: undefined,
  assignedBy: undefined,
  position: 0,
  ...overrides,
});

describe("projects/tree helpers", () => {
  test("buildTaskTree and flattenTaskTree respect hierarchy, ordering, and collapse", () => {
    const a = makeTask("tsk_a00001", { position: 0, status: "done" });
    const b = makeTask("tsk_b00001", { position: 1, status: "todo" });
    const a1 = makeTask("tsk_a10001", {
      parentTaskId: a.id,
      position: 0,
      status: "done",
    });
    const a2 = makeTask("tsk_a20001", {
      parentTaskId: a.id,
      position: 1,
      status: "in_progress",
    });
    const a2i = makeTask("tsk_a21001", {
      parentTaskId: a2.id,
      position: 0,
      status: "todo",
    });

    const tree = buildTaskTree([a2i, b, a2, a, a1]);
    expect(tree.map((n) => n.task.id)).toEqual([a.id, b.id]);
    expect(tree[0]?.childCount).toBe(2);
    expect(tree[0]?.doneChildCount).toBe(1);
    expect(tree[0]?.descendantCount).toBe(3);
    expect(tree[0]?.doneDescendantCount).toBe(1);

    const flatAll = flattenTaskTree(tree);
    expect(flatAll.map((r) => [r.task.id, r.depth])).toEqual([
      [a.id, 0],
      [a1.id, 1],
      [a2.id, 1],
      [a2i.id, 2],
      [b.id, 0],
    ]);

    const collapsed = flattenTaskTree(tree, new Set([a.id]));
    expect(collapsed.map((r) => [r.task.id, r.collapsed])).toEqual([
      [a.id, true],
      [b.id, false],
    ]);
  });

  test("filterTasks keeps ancestor chain when only a deeply nested subtask matches", () => {
    const root = makeTask("tsk_root01", { title: "Backend", createdAt: 1 });
    const mid = makeTask("tsk_mid001", {
      parentTaskId: root.id,
      title: "API layer",
      createdAt: 2,
    });
    const leaf = makeTask("tsk_leaf01", {
      parentTaskId: mid.id,
      title: "Fix SQLite WAL lock",
      priority: "urgent",
      assigneeBotId: "bot_coder1" as BotId,
      createdAt: 3,
    });
    const other = makeTask("tsk_other1", {
      title: "Docs cleanup",
      status: "done",
      createdAt: 4,
    });

    const byQuery = filterTasks([root, mid, leaf, other], { query: "wal" });
    expect(byQuery.map((t) => t.id)).toEqual([root.id, mid.id, leaf.id]);

    const byAssignee = filterTasks([root, mid, leaf, other], {
      assigneeBotId: "bot_coder1" as BotId,
    });
    expect(byAssignee.map((t) => t.id)).toEqual([root.id, mid.id, leaf.id]);

    const unassigned = filterTasks([root, mid, leaf, other], {
      assigneeBotId: "unassigned",
    });
    expect(unassigned.map((t) => t.id)).toEqual([root.id, mid.id, other.id]);
  });

  test("unresolvedBlockers returns non-done prerequisites only", () => {
    const d1 = makeTask("tsk_done01", { status: "done" });
    const d2 = makeTask("tsk_todo01", { status: "in_progress" });
    const target = makeTask("tsk_main01", { blockedBy: [d1.id, d2.id] });
    const map = new Map([
      [d1.id, d1],
      [d2.id, d2],
      [target.id, target],
    ]);
    expect(unresolvedBlockers(target, map).map((t) => t.id)).toEqual([d2.id]);
  });

  test("eligibleParents prevents cycles and enforces TASK_SUBTASK_MAX_DEPTH", () => {
    const d0 = makeTask("tsk_d00001");
    const d1 = makeTask("tsk_d10001", { parentTaskId: d0.id });
    const d2 = makeTask("tsk_d20001", { parentTaskId: d1.id });
    const d3 = makeTask("tsk_d30001", { parentTaskId: d2.id });
    const list = [d0, d1, d2, d3];

    // New leaf cannot attach under depth 3 (would become depth 4 > 3).
    expect(eligibleParents(list, undefined).map((t) => t.id)).toEqual([
      d0.id,
      d1.id,
      d2.id,
    ]);

    // Reparenting d1 (subtree height 2: d1->d2->d3): only depth 0 roots keep d1+2 <= 3?
    // parentDepth(root)=0 => 0+1+2 = 3 <= 3, so d0 is allowed, while d1/d2/d3 are descendants or deeper.
    const free = makeTask("tsk_free01");
    expect(eligibleParents([...list, free], d1.id).map((t) => t.id)).toEqual([
      d0.id,
      free.id,
    ]);
  });

  test("eligibleBlockers rejects self and dependency cycles", () => {
    const a = makeTask("tsk_a00001");
    const b = makeTask("tsk_b00001", { blockedBy: [a.id] });
    const c = makeTask("tsk_c00001", { blockedBy: [b.id] });
    const d = makeTask("tsk_d00001");

    // For `a`, making b or c a blocker of a creates a cycle (`a -> b` or `a -> c -> b`).
    expect(eligibleBlockers([a, b, c, d], a.id).map((t) => t.id)).toEqual([
      d.id,
    ]);
    expect(eligibleBlockers([a, b, c, d], undefined).map((t) => t.id)).toEqual([
      a.id,
      b.id,
      c.id,
      d.id,
    ]);
  });

  test("formatAuthor labels user and resolves bot name with id fallback", () => {
    expect(formatAuthor({ kind: "user" })).toBe("Owner");
    expect(
      formatAuthor({ kind: "bot", botId: fixtures.boss.id }, () => "Boss"),
    ).toBe("Boss");
    expect(
      formatAuthor({ kind: "bot", botId: fixtures.boss.id }, () => undefined),
    ).toBe(fixtures.boss.id);
  });
});
