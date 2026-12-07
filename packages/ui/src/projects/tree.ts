import {
  type BotId,
  type ProjectAuthor,
  TASK_SUBTASK_MAX_DEPTH,
  type Task,
  type TaskPriority,
  type TaskStatus,
} from "@bokybot/protocol";

export interface TaskTreeNode {
  readonly task: Task;
  readonly depth: number;
  readonly children: TaskTreeNode[];
  /** Number of direct subtasks. */
  readonly childCount: number;
  /** Number of direct subtasks with status "done". */
  readonly doneChildCount: number;
  /** Total descendants in this task's subtree. */
  readonly descendantCount: number;
  /** Total descendants with status "done" in this task's subtree. */
  readonly doneDescendantCount: number;
}

export interface FlattenedTaskRow {
  readonly task: Task;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly collapsed: boolean;
  readonly childCount: number;
  readonly doneChildCount: number;
  readonly descendantCount: number;
  readonly doneDescendantCount: number;
}

export interface TaskFilter {
  readonly query?: string;
  readonly status?: TaskStatus | "all";
  readonly priority?: TaskPriority | "all";
  readonly assigneeBotId?: BotId | "all" | "unassigned";
}

export function compareTasks(a: Task, b: Task): number {
  return (
    a.position - b.position ||
    a.createdAt - b.createdAt ||
    (a.id < b.id ? -1 : 1)
  );
}

/**
 * Builds a deterministic, cycle-safe task tree.
 * Tasks whose `parentTaskId` is missing from `tasks` fall back to root level so
 * filtered or partially hydrated views still display them.
 */
export function buildTaskTree(tasks: readonly Task[]): TaskTreeNode[] {
  const sorted = [...tasks].sort(compareTasks);
  const byId = new Map<string, Task>();
  for (const t of sorted) byId.set(t.id, t);

  const childrenMap = new Map<string, Task[]>();
  const roots: Task[] = [];
  for (const t of sorted) {
    const parentId = t.parentTaskId;
    if (parentId !== undefined && parentId !== t.id && byId.has(parentId)) {
      const list = childrenMap.get(parentId);
      if (list) list.push(t);
      else childrenMap.set(parentId, [t]);
    } else {
      roots.push(t);
    }
  }

  const build = (
    task: Task,
    depth: number,
    ancestors: Set<string>,
  ): TaskTreeNode => {
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(task.id);
    const rawChildren = childrenMap.get(task.id) ?? [];
    const children: TaskTreeNode[] = [];
    for (const child of rawChildren) {
      if (nextAncestors.has(child.id)) continue;
      children.push(build(child, depth + 1, nextAncestors));
    }
    let descendantCount = children.length;
    let doneDescendantCount = children.filter(
      (c) => c.task.status === "done",
    ).length;
    for (const c of children) {
      descendantCount += c.descendantCount;
      doneDescendantCount += c.doneDescendantCount;
    }
    return {
      task,
      depth,
      children,
      childCount: children.length,
      doneChildCount: children.filter((c) => c.task.status === "done").length,
      descendantCount,
      doneDescendantCount,
    };
  };

  const built = roots.map((r) => build(r, 0, new Set()));
  // If an orphaned cycle ever existed in untruthful external data, append unreachable nodes safely.
  const seen = new Set<string>();
  const collect = (node: TaskTreeNode) => {
    seen.add(node.task.id);
    for (const c of node.children) collect(c);
  };
  for (const node of built) collect(node);
  for (const t of sorted) {
    if (!seen.has(t.id)) {
      built.push(build(t, 0, new Set()));
      collect(built[built.length - 1] as TaskTreeNode);
    }
  }
  return built;
}

/** Flattens a task tree pre-order, skipping children of collapsed tasks. */
export function flattenTaskTree(
  roots: readonly TaskTreeNode[],
  collapsedIds?: ReadonlySet<string>,
): FlattenedTaskRow[] {
  const out: FlattenedTaskRow[] = [];
  const walk = (nodes: readonly TaskTreeNode[]) => {
    for (const node of nodes) {
      const collapsed = collapsedIds?.has(node.task.id) === true;
      out.push({
        task: node.task,
        depth: node.depth,
        hasChildren: node.children.length > 0,
        collapsed,
        childCount: node.childCount,
        doneChildCount: node.doneChildCount,
        descendantCount: node.descendantCount,
        doneDescendantCount: node.doneDescendantCount,
      });
      if (!collapsed && node.children.length > 0) {
        walk(node.children);
      }
    }
  };
  walk(roots);
  return out;
}

/**
 * Filters tasks while retaining ancestors of any matching subtask so tree hierarchy
 * remains intact in filtered views.
 */
export function filterTasks(
  tasks: readonly Task[],
  filter: TaskFilter,
): Task[] {
  const q = filter.query?.trim().toLowerCase() ?? "";
  const hasFilter =
    q !== "" ||
    (filter.status !== undefined && filter.status !== "all") ||
    (filter.priority !== undefined && filter.priority !== "all") ||
    (filter.assigneeBotId !== undefined && filter.assigneeBotId !== "all");

  const sorted = [...tasks].sort(compareTasks);
  if (!hasFilter) return sorted;

  const byId = new Map<string, Task>();
  for (const t of sorted) byId.set(t.id, t);

  const matches = (t: Task): boolean => {
    if (
      filter.status &&
      filter.status !== "all" &&
      t.status !== filter.status
    ) {
      return false;
    }
    if (
      filter.priority &&
      filter.priority !== "all" &&
      t.priority !== filter.priority
    ) {
      return false;
    }
    if (filter.assigneeBotId && filter.assigneeBotId !== "all") {
      if (filter.assigneeBotId === "unassigned") {
        if (t.assigneeBotId !== undefined) return false;
      } else if (t.assigneeBotId !== filter.assigneeBotId) {
        return false;
      }
    }
    if (q !== "") {
      const titleHit = t.title.toLowerCase().includes(q);
      const descHit = t.description?.toLowerCase().includes(q) ?? false;
      if (!titleHit && !descHit) return false;
    }
    return true;
  };

  const kept = new Set<string>();
  for (const t of sorted) {
    if (!matches(t)) continue;
    let cur: Task | undefined = t;
    const guard = new Set<string>();
    while (cur && !guard.has(cur.id)) {
      guard.add(cur.id);
      kept.add(cur.id);
      cur =
        cur.parentTaskId !== undefined ? byId.get(cur.parentTaskId) : undefined;
    }
  }
  return sorted.filter((t) => kept.has(t.id));
}

/** Returns prerequisite tasks in `task.blockedBy` whose status is not yet "done". */
export function unresolvedBlockers(
  task: Task,
  taskMap: ReadonlyMap<string, Task> | Readonly<Record<string, Task>>,
): Task[] {
  const lookup = (id: string): Task | undefined => {
    if (taskMap instanceof Map) return taskMap.get(id);
    const record = taskMap as Readonly<Record<string, Task>>;
    return Object.hasOwn(record, id) ? record[id] : undefined;
  };
  const out: Task[] = [];
  for (const id of task.blockedBy) {
    const dep = lookup(id);
    if (dep && dep.status !== "done") out.push(dep);
  }
  return out;
}

function depthOf(byId: ReadonlyMap<string, Task>, id: string): number {
  let depth = 0;
  let cur = byId.get(id)?.parentTaskId;
  const visited = new Set<string>([id]);
  while (cur !== undefined && !visited.has(cur)) {
    const next = byId.get(cur);
    if (!next) break;
    visited.add(cur);
    depth += 1;
    cur = next.parentTaskId;
  }
  return depth;
}

function subtreeHeightOf(tasks: readonly Task[], rootId: string): number {
  const childrenMap = new Map<string, string[]>();
  for (const t of tasks) {
    if (t.parentTaskId !== undefined) {
      const list = childrenMap.get(t.parentTaskId);
      if (list) list.push(t.id);
      else childrenMap.set(t.parentTaskId, [t.id]);
    }
  }
  let max = 0;
  const visited = new Set<string>([rootId]);
  const stack: Array<{ id: string; h: number }> = [{ id: rootId, h: 0 }];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur.h > max) max = cur.h;
    for (const childId of childrenMap.get(cur.id) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      stack.push({ id: childId, h: cur.h + 1 });
    }
  }
  return max;
}

function descendantsSet(tasks: readonly Task[], rootId: string): Set<string> {
  const childrenMap = new Map<string, string[]>();
  for (const t of tasks) {
    if (t.parentTaskId !== undefined) {
      const list = childrenMap.get(t.parentTaskId);
      if (list) list.push(t.id);
      else childrenMap.set(t.parentTaskId, [t.id]);
    }
  }
  const out = new Set<string>([rootId]);
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    for (const childId of childrenMap.get(id) ?? []) {
      if (out.has(childId)) continue;
      out.add(childId);
      stack.push(childId);
    }
  }
  return out;
}

/**
 * Tasks that can be selected as `parentTaskId` for `taskId` (or a new task when undefined),
 * enforcing no cycles and `TASK_SUBTASK_MAX_DEPTH`.
 */
export function eligibleParents(
  tasks: readonly Task[],
  taskId: string | undefined,
  maxDepth = TASK_SUBTASK_MAX_DEPTH,
): Task[] {
  const sorted = [...tasks].sort(compareTasks);
  const byId = new Map<string, Task>();
  for (const t of sorted) byId.set(t.id, t);

  const forbidden =
    taskId !== undefined ? descendantsSet(sorted, taskId) : new Set<string>();
  const ownHeight =
    taskId !== undefined && byId.has(taskId)
      ? subtreeHeightOf(sorted, taskId)
      : 0;

  return sorted.filter((candidate) => {
    if (forbidden.has(candidate.id)) return false;
    return depthOf(byId, candidate.id) + 1 + ownHeight <= maxDepth;
  });
}

/**
 * Tasks that can be added to `blockedBy` of `taskId` (or a new task when undefined)
 * without creating self-blockers or dependency cycles.
 */
export function eligibleBlockers(
  tasks: readonly Task[],
  taskId: string | undefined,
): Task[] {
  const sorted = [...tasks].sort(compareTasks);
  if (taskId === undefined) return sorted;

  const byId = new Map<string, Task>();
  for (const t of sorted) byId.set(t.id, t);

  const reachesTask = (startId: string): boolean => {
    const visited = new Set<string>();
    const stack = [startId];
    while (stack.length > 0) {
      const curId = stack.pop() as string;
      if (curId === taskId) return true;
      if (visited.has(curId)) continue;
      visited.add(curId);
      const node = byId.get(curId);
      if (!node) continue;
      for (const depId of node.blockedBy) stack.push(depId);
    }
    return false;
  };

  return sorted.filter((candidate) => !reachesTask(candidate.id));
}

/** Formats a user or bot author into a readable plain-text label. */
export function formatAuthor(
  author: ProjectAuthor,
  botName?: (botId: BotId) => string | undefined,
): string {
  if (author.kind === "user") return "Owner";
  return botName?.(author.botId) ?? author.botId;
}
