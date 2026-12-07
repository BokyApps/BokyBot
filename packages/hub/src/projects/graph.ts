import {
  TASK_BLOCKERS_MAX,
  TASK_SUBTASK_MAX_DEPTH,
  type TaskId,
} from "@bokybot/protocol";

export interface GraphTaskNode {
  readonly id: TaskId;
  readonly parentTaskId?: TaskId | undefined;
  readonly blockedBy: readonly TaskId[];
}

export type GraphValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

/**
 * Validates setting `parentTaskId` on `taskId` (or a new task when `taskId` is undefined).
 * Enforces same-project existence, rejects self-parenting and cycles, and caps subtree
 * depth at `maxDepth` (root tasks are depth 0).
 */
export function validateParentTask(
  tasksById: ReadonlyMap<TaskId, GraphTaskNode>,
  taskId: TaskId | undefined,
  newParentTaskId: TaskId | undefined,
  maxDepth = TASK_SUBTASK_MAX_DEPTH,
): GraphValidationResult<TaskId | undefined> {
  if (newParentTaskId === undefined) {
    return { ok: true, value: undefined };
  }
  if (taskId !== undefined && newParentTaskId === taskId) {
    return { ok: false, error: "A task cannot be its own parent" };
  }
  if (!tasksById.has(newParentTaskId)) {
    return { ok: false, error: "Parent task not found in this project" };
  }

  // Walk upward from newParentTaskId to determine its depth and catch cycles.
  let parentDepth = 0;
  let cursor: TaskId | undefined = newParentTaskId;
  const visitedAncestors = new Set<TaskId>();
  while (cursor !== undefined) {
    if (taskId !== undefined && cursor === taskId) {
      return { ok: false, error: "Parent task would create a cycle" };
    }
    if (visitedAncestors.has(cursor)) {
      return { ok: false, error: "Parent hierarchy contains a cycle" };
    }
    visitedAncestors.add(cursor);
    const node = tasksById.get(cursor);
    if (!node) break;
    if (node.parentTaskId !== undefined) {
      parentDepth += 1;
      cursor = node.parentTaskId;
    } else {
      cursor = undefined;
    }
  }

  const subtreeHeight =
    taskId !== undefined && tasksById.has(taskId)
      ? measureSubtreeHeight(tasksById, taskId)
      : 0;
  if (parentDepth + 1 + subtreeHeight > maxDepth) {
    return {
      ok: false,
      error: `Subtask nesting cannot exceed depth ${maxDepth}`,
    };
  }

  return { ok: true, value: newParentTaskId };
}

function measureSubtreeHeight(
  tasksById: ReadonlyMap<TaskId, GraphTaskNode>,
  rootId: TaskId,
): number {
  const childrenByParent = new Map<TaskId, TaskId[]>();
  for (const node of tasksById.values()) {
    if (node.parentTaskId !== undefined) {
      const list = childrenByParent.get(node.parentTaskId) ?? [];
      list.push(node.id);
      childrenByParent.set(node.parentTaskId, list);
    }
  }

  let maxHeight = 0;
  const visited = new Set<TaskId>([rootId]);
  const stack: Array<{ id: TaskId; depth: number }> = [
    { id: rootId, depth: 0 },
  ];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (current.depth > maxHeight) maxHeight = current.depth;
    for (const childId of childrenByParent.get(current.id) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      stack.push({ id: childId, depth: current.depth + 1 });
    }
  }
  return maxHeight;
}

/**
 * Validates `blockedBy` links on `taskId` (or a new task when `taskId` is undefined).
 * Deduplicates while preserving order, enforces the blocker cap and same-project
 * existence, and rejects self-blockers or dependency cycles.
 */
export function validateBlockers(
  tasksById: ReadonlyMap<TaskId, GraphTaskNode>,
  taskId: TaskId | undefined,
  rawBlockedBy: readonly TaskId[],
  maxBlockers = TASK_BLOCKERS_MAX,
): GraphValidationResult<TaskId[]> {
  const deduped: TaskId[] = [];
  const seen = new Set<TaskId>();
  for (const id of rawBlockedBy) {
    if (!seen.has(id)) {
      seen.add(id);
      deduped.push(id);
    }
  }

  if (deduped.length > maxBlockers) {
    return {
      ok: false,
      error: `A task can have at most ${maxBlockers} blockers`,
    };
  }

  for (const blockerId of deduped) {
    if (taskId !== undefined && blockerId === taskId) {
      return { ok: false, error: "A task cannot block itself" };
    }
    if (!tasksById.has(blockerId)) {
      return { ok: false, error: "Blocker task not found in this project" };
    }
  }

  if (taskId !== undefined && deduped.length > 0) {
    const visited = new Set<TaskId>();
    const stack: TaskId[] = [...deduped];
    while (stack.length > 0) {
      const currentId = stack.pop();
      if (currentId === undefined) continue;
      if (currentId === taskId) {
        return {
          ok: false,
          error: "Blocker link would create a dependency cycle",
        };
      }
      if (visited.has(currentId)) continue;
      visited.add(currentId);
      const current = tasksById.get(currentId);
      if (!current) continue;
      for (const upstreamId of current.blockedBy) {
        stack.push(upstreamId);
      }
    }
  }

  return { ok: true, value: deduped };
}

/**
 * Collects `rootTaskId` followed by all descendant task IDs in breadth-first order.
 */
export function collectSubtreeIds(
  tasks: readonly Pick<GraphTaskNode, "id" | "parentTaskId">[],
  rootTaskId: TaskId,
): TaskId[] {
  const childrenByParent = new Map<TaskId, TaskId[]>();
  for (const t of tasks) {
    if (t.parentTaskId !== undefined) {
      const list = childrenByParent.get(t.parentTaskId) ?? [];
      list.push(t.id);
      childrenByParent.set(t.parentTaskId, list);
    }
  }

  const result: TaskId[] = [];
  const visited = new Set<TaskId>([rootTaskId]);
  const queue: TaskId[] = [rootTaskId];
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++];
    if (id === undefined) break;
    result.push(id);
    for (const childId of childrenByParent.get(id) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      queue.push(childId);
    }
  }
  return result;
}
