import {
  type Bot,
  type BotId,
  type Project,
  type ProjectId,
  type ProjectStatus,
  TASK_TITLE_MAX,
  type Task,
  type TaskComment,
  type TaskCommentId,
  type TaskId,
  type TaskPriority,
  type TaskStatus,
} from "@bokybot/protocol";
import { useEffect, useId, useMemo, useState } from "react";
import { visible } from "../shared/text.ts";
import {
  ConfirmDeleteDialog,
  ProjectFormDialog,
  TaskCreateDialog,
} from "./ProjectModals.tsx";
import { TaskDetailDrawer } from "./TaskDetailDrawer.tsx";
import {
  buildTaskTree,
  filterTasks,
  flattenTaskTree,
  formatAuthor,
  unresolvedBlockers,
} from "./tree.ts";

const PRIMARY_BTN =
  "min-h-10 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const SECONDARY_BTN =
  "min-h-10 rounded-card border border-border bg-bg px-3 py-1.5 text-sm text-fg hover:bg-surface-2 disabled:opacity-60";
const DANGER_BTN =
  "min-h-10 rounded-card border border-danger/40 bg-danger/10 px-3 py-1.5 text-sm font-medium text-danger hover:bg-danger/20 disabled:opacity-60";
const INPUT_CLASS =
  "min-h-10 rounded-card border border-border bg-bg px-3 py-1.5 text-sm text-fg placeholder:text-muted";

const STATUS_LABEL: Record<TaskStatus, string> = {
  todo: "To do",
  in_progress: "In progress",
  blocked: "Blocked",
  done: "Done",
};

const PRIORITY_LABEL: Record<TaskPriority, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  urgent: "Urgent",
};

const PRIORITY_BADGE: Record<TaskPriority, string> = {
  low: "border border-border bg-bg text-muted",
  medium: "border border-border bg-surface-2 text-fg",
  high: "border border-accent/40 bg-accent/10 text-accent",
  urgent: "border border-danger/40 bg-danger/10 text-danger",
};

const STATUS_BADGE: Record<TaskStatus, string> = {
  todo: "bg-surface-2 text-muted",
  in_progress: "bg-accent/15 text-accent",
  blocked: "bg-danger/15 text-danger",
  done: "bg-ok/15 text-ok",
};

function visibleProse(text: string): string {
  return text
    .split("\n")
    .map((line) => visible(line.replace(/\t/g, "  ")))
    .join("\n");
}

export interface ProjectsPanelProps {
  projects: readonly Project[];
  selectedProjectId?: string | undefined;
  onSelectProject: (projectId: string | undefined) => void;
  tasks: readonly Task[];
  selectedTaskId?: TaskId | undefined;
  onSelectTask: (taskId: TaskId | undefined) => void;
  comments: readonly TaskComment[];
  bots: readonly Bot[];
  loading?: boolean;
  error?: string | undefined;
  onCreateProject?: (input: {
    name: string;
    description?: string;
  }) => Promise<Project | void> | void;
  onUpdateProject?: (input: {
    projectId: ProjectId;
    name?: string;
    description?: string | null;
    status?: ProjectStatus;
  }) => Promise<void> | void;
  onDeleteProject?: (projectId: ProjectId) => Promise<void> | void;
  onCreateTask?: (input: {
    projectId: ProjectId;
    title: string;
    description?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    assigneeBotId?: BotId;
    parentTaskId?: TaskId;
    blockedBy?: TaskId[];
  }) => Promise<void> | void;
  onUpdateTask?: (input: {
    taskId: TaskId;
    title?: string;
    description?: string | null;
    status?: TaskStatus;
    priority?: TaskPriority;
    assigneeBotId?: BotId | null;
    parentTaskId?: TaskId | null;
    blockedBy?: TaskId[];
  }) => Promise<void> | void;
  onDeleteTask?: (taskId: TaskId) => Promise<void> | void;
  onAddComment?: (taskId: TaskId, body: string) => Promise<void> | void;
  onDeleteComment?: (commentId: TaskCommentId) => Promise<void> | void;
}

export function ProjectsPanel({
  projects,
  selectedProjectId,
  onSelectProject,
  tasks,
  selectedTaskId,
  onSelectTask,
  comments,
  bots,
  loading = false,
  error,
  onCreateProject,
  onUpdateProject,
  onDeleteProject,
  onCreateTask,
  onUpdateTask,
  onDeleteTask,
  onAddComment,
  onDeleteComment,
}: ProjectsPanelProps) {
  const idBase = useId();
  const [projectScope, setProjectScope] = useState<
    "active" | "archived" | "all"
  >("active");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<TaskStatus | "all">("all");
  const [priorityFilter, setPriorityFilter] = useState<TaskPriority | "all">(
    "all",
  );
  const [assigneeFilter, setAssigneeFilter] = useState<
    BotId | "all" | "unassigned"
  >("all");
  const [quickTitle, setQuickTitle] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();

  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [editingProject, setEditingProject] = useState<Project>();
  const [taskDialogOpen, setTaskDialogOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<
    | { kind: "project"; project: Project }
    | { kind: "task"; task: Task }
    | undefined
  >();

  const visibleProjects = useMemo(
    () =>
      projects.filter(
        (p) => projectScope === "all" || p.status === projectScope,
      ),
    [projects, projectScope],
  );

  const selectedProject = useMemo(() => {
    if (selectedProjectId) {
      const match = projects.find((p) => p.id === selectedProjectId);
      if (match) return match;
    }
    return visibleProjects[0] ?? projects[0];
  }, [projects, visibleProjects, selectedProjectId]);

  const projectTasks = useMemo(
    () =>
      selectedProject
        ? tasks.filter((t) => t.projectId === selectedProject.id)
        : [],
    [tasks, selectedProject],
  );

  const taskMap = useMemo(
    () => new Map(projectTasks.map((t) => [t.id, t] as const)),
    [projectTasks],
  );

  const filteredTasks = useMemo(
    () =>
      filterTasks(projectTasks, {
        query,
        status: statusFilter,
        priority: priorityFilter,
        assigneeBotId: assigneeFilter,
      }),
    [projectTasks, query, statusFilter, priorityFilter, assigneeFilter],
  );

  const rows = useMemo(
    () => flattenTaskTree(buildTaskTree(filteredTasks), collapsed),
    [filteredTasks, collapsed],
  );

  const selectedTask = useMemo(
    () =>
      selectedTaskId
        ? projectTasks.find((t) => t.id === selectedTaskId)
        : undefined,
    [projectTasks, selectedTaskId],
  );

  useEffect(() => {
    if (selectedProject && selectedProject.id !== selectedProjectId) {
      onSelectProject(selectedProject.id);
    }
  }, [selectedProject, selectedProjectId, onSelectProject]);

  const botName = (id: BotId) => bots.find((b) => b.id === id)?.name;

  const doneCount = projectTasks.filter((t) => t.status === "done").length;
  const totalCount = projectTasks.length;
  const progressPct =
    totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  const runAction = async (fn: () => Promise<unknown> | unknown) => {
    setBusy(true);
    setActionError(undefined);
    try {
      await fn();
      return true;
    } catch (e) {
      setActionError(
        e instanceof Error && e.message.trim() !== ""
          ? e.message
          : "Operation failed. Please try again.",
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleQuickAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProject || !onCreateTask) return;
    const trimmed = quickTitle.trim();
    if (!trimmed) return;
    const ok = await runAction(() =>
      onCreateTask({
        projectId: selectedProject.id,
        title: trimmed,
        status: "todo",
        priority: "medium",
      }),
    );
    if (ok) setQuickTitle("");
  };

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const shownError = actionError ?? error;

  if (projects.length === 0) {
    return (
      <section
        aria-label="Projects"
        className="mx-auto flex w-full max-w-4xl flex-col items-start gap-4 p-6"
      >
        <div className="flex w-full items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-fg">Projects</h1>
            <p className="text-sm text-muted">
              Long-running multi-step todo lists shared across you and your
              bots.
            </p>
          </div>
          {onCreateProject ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setEditingProject(undefined);
                setProjectDialogOpen(true);
              }}
              className={PRIMARY_BTN}
            >
              + New project
            </button>
          ) : null}
        </div>
        {shownError ? (
          <p role="alert" className="text-sm text-danger">
            {visible(shownError)}
          </p>
        ) : null}
        <div className="w-full rounded-card border border-border bg-surface p-6">
          <p className="text-base font-medium text-fg">No projects yet.</p>
          <p className="mt-1 text-sm text-muted">
            Create a project here or let a bot start one to track tasks,
            subtasks, blockers, and handoff comments.
          </p>
        </div>
        <ProjectFormDialog
          open={projectDialogOpen}
          project={editingProject}
          busy={busy}
          error={actionError}
          onClose={() => setProjectDialogOpen(false)}
          onSubmit={async (input) => {
            if (!onCreateProject) return;
            const ok = await runAction(async () => {
              const created = await onCreateProject({
                name: input.name,
                ...(input.description
                  ? { description: input.description }
                  : {}),
              });
              if (created) onSelectProject(created.id);
            });
            if (ok) setProjectDialogOpen(false);
          }}
        />
      </section>
    );
  }

  return (
    <section
      aria-label="Projects"
      className="flex h-full min-h-0 flex-col gap-4 p-4 md:flex-row"
    >
      {/* Left sidebar: project picker */}
      <aside
        aria-label="Projects list"
        className="flex w-full shrink-0 flex-col gap-3 rounded-card border border-border bg-surface p-3 md:w-64"
      >
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-base font-semibold text-fg">Projects</h1>
          {onCreateProject ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setEditingProject(undefined);
                setProjectDialogOpen(true);
              }}
              className="min-h-9 rounded-card bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-60"
            >
              + New
            </button>
          ) : null}
        </div>

        <fieldset
          aria-label="Project status filter"
          className="m-0 grid grid-cols-3 gap-1 border-0 rounded-card border-border bg-bg p-1"
        >
          {(["active", "archived", "all"] as const).map((scope) => (
            <button
              key={scope}
              type="button"
              aria-pressed={projectScope === scope}
              onClick={() => setProjectScope(scope)}
              className={`min-h-8 rounded-card px-2 py-1 text-xs capitalize ${
                projectScope === scope
                  ? "bg-surface-2 font-medium text-fg"
                  : "text-muted hover:text-fg"
              }`}
            >
              {scope}
            </button>
          ))}
        </fieldset>

        {visibleProjects.length === 0 ? (
          <p className="px-1 py-2 text-xs text-muted">
            No {projectScope} projects.
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5 overflow-y-auto">
            {visibleProjects.map((p) => {
              const current = selectedProject?.id === p.id;
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    aria-current={current ? "true" : undefined}
                    onClick={() => {
                      onSelectProject(p.id);
                      onSelectTask(undefined);
                    }}
                    className={`flex w-full flex-col gap-0.5 rounded-card border px-3 py-2 text-left transition-colors ${
                      current
                        ? "border-accent bg-accent/10 text-fg"
                        : "border-transparent bg-bg text-fg hover:border-border hover:bg-surface-2"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-sm font-medium">
                        {visible(p.name)}
                      </span>
                      {p.status === "archived" ? (
                        <span className="shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] text-muted">
                          Archived
                        </span>
                      ) : null}
                    </div>
                    <span className="text-[11px] text-muted">
                      by {visible(formatAuthor(p.createdBy, botName))}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </aside>

      {/* Main content area */}
      <div className="flex min-w-0 flex-1 flex-col gap-4">
        {shownError ? (
          <p
            role="alert"
            className="rounded-card border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger"
          >
            {visible(shownError)}
          </p>
        ) : null}

        {selectedProject ? (
          <>
            {/* Project header */}
            <header className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-lg font-semibold text-fg">
                      {visible(selectedProject.name)}
                    </h2>
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs ${
                        selectedProject.status === "active"
                          ? "bg-ok/15 text-ok"
                          : "bg-surface-2 text-muted"
                      }`}
                    >
                      {selectedProject.status === "active"
                        ? "Active"
                        : "Archived"}
                    </span>
                  </div>
                  {selectedProject.description ? (
                    <p className="mt-1 whitespace-pre-wrap break-words text-sm text-muted">
                      {visibleProse(selectedProject.description)}
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {onUpdateProject ? (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setEditingProject(selectedProject);
                          setProjectDialogOpen(true);
                        }}
                        className={SECONDARY_BTN}
                      >
                        Edit project
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void runAction(() =>
                            onUpdateProject({
                              projectId: selectedProject.id,
                              status:
                                selectedProject.status === "active"
                                  ? "archived"
                                  : "active",
                            }),
                          )
                        }
                        className={SECONDARY_BTN}
                      >
                        {selectedProject.status === "active"
                          ? "Archive"
                          : "Unarchive"}
                      </button>
                    </>
                  ) : null}
                  {onDeleteProject ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        setDeleteTarget({
                          kind: "project",
                          project: selectedProject,
                        })
                      }
                      className={DANGER_BTN}
                    >
                      Delete
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between text-xs text-muted">
                  <span>
                    {loading
                      ? "Loading tasks…"
                      : `${doneCount} of ${totalCount} tasks done`}
                  </span>
                  <span>{progressPct}%</span>
                </div>
                <div
                  aria-hidden="true"
                  className="h-1.5 w-full overflow-hidden rounded-full bg-bg"
                >
                  <div
                    className="h-full bg-ok transition-all"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
            </header>

            {/* Quick add + Filter toolbar */}
            <div className="flex flex-col gap-2">
              {onCreateTask ? (
                <form
                  onSubmit={(e) => void handleQuickAdd(e)}
                  className="flex flex-wrap gap-2"
                >
                  <label htmlFor={`${idBase}-quick-add`} className="sr-only">
                    Add a task
                  </label>
                  <input
                    id={`${idBase}-quick-add`}
                    type="text"
                    maxLength={TASK_TITLE_MAX}
                    value={quickTitle}
                    disabled={busy}
                    placeholder="Quick add a task…"
                    onChange={(e) => setQuickTitle(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (
                        e.key === "Enter" &&
                        (e.nativeEvent.isComposing || e.keyCode === 229)
                      ) {
                        e.preventDefault();
                      }
                    }}
                    className={`${INPUT_CLASS} min-w-[14rem] flex-1`}
                  />
                  <button
                    type="submit"
                    disabled={busy || quickTitle.trim() === ""}
                    className={PRIMARY_BTN}
                  >
                    Add task
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setTaskDialogOpen(true)}
                    className={SECONDARY_BTN}
                  >
                    Detailed task
                  </button>
                </form>
              ) : null}

              <search
                aria-label="Filter tasks"
                className="grid grid-cols-1 gap-2 rounded-card border border-border bg-surface p-2.5 sm:grid-cols-2 lg:grid-cols-4"
              >
                <div>
                  <label htmlFor={`${idBase}-search`} className="sr-only">
                    Search tasks
                  </label>
                  <input
                    id={`${idBase}-search`}
                    type="search"
                    value={query}
                    placeholder="Search tasks…"
                    onChange={(e) => setQuery(e.currentTarget.value)}
                    className={`${INPUT_CLASS} w-full`}
                  />
                </div>
                <div>
                  <label htmlFor={`${idBase}-f-status`} className="sr-only">
                    Filter by status
                  </label>
                  <select
                    id={`${idBase}-f-status`}
                    value={statusFilter}
                    onChange={(e) =>
                      setStatusFilter(
                        e.currentTarget.value as TaskStatus | "all",
                      )
                    }
                    className={`${INPUT_CLASS} w-full`}
                  >
                    <option value="all">All statuses</option>
                    <option value="todo">To do</option>
                    <option value="in_progress">In progress</option>
                    <option value="blocked">Blocked</option>
                    <option value="done">Done</option>
                  </select>
                </div>
                <div>
                  <label htmlFor={`${idBase}-f-priority`} className="sr-only">
                    Filter by priority
                  </label>
                  <select
                    id={`${idBase}-f-priority`}
                    value={priorityFilter}
                    onChange={(e) =>
                      setPriorityFilter(
                        e.currentTarget.value as TaskPriority | "all",
                      )
                    }
                    className={`${INPUT_CLASS} w-full`}
                  >
                    <option value="all">All priorities</option>
                    <option value="urgent">Urgent</option>
                    <option value="high">High</option>
                    <option value="medium">Medium</option>
                    <option value="low">Low</option>
                  </select>
                </div>
                <div>
                  <label htmlFor={`${idBase}-f-assignee`} className="sr-only">
                    Filter by assignee
                  </label>
                  <select
                    id={`${idBase}-f-assignee`}
                    value={assigneeFilter}
                    onChange={(e) =>
                      setAssigneeFilter(
                        e.currentTarget.value as BotId | "all" | "unassigned",
                      )
                    }
                    className={`${INPUT_CLASS} w-full`}
                  >
                    <option value="all">All assignees</option>
                    <option value="unassigned">Unassigned</option>
                    {bots
                      .filter((b) => b.archivedAt === undefined)
                      .map((b) => (
                        <option key={b.id} value={b.id}>
                          {visible(b.name)}
                        </option>
                      ))}
                  </select>
                </div>
              </search>
            </div>

            {/* Task tree + Detail drawer */}
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-12">
              <div
                className={selectedTask ? "lg:col-span-7" : "lg:col-span-12"}
              >
                {rows.length === 0 ? (
                  <div className="rounded-card border border-border bg-surface p-5 text-sm text-muted">
                    {totalCount === 0
                      ? "No tasks in this project yet."
                      : "No tasks match your filters."}
                  </div>
                ) : (
                  <ul aria-label="Tasks" className="flex flex-col gap-1.5">
                    {rows.map((row) => {
                      const t = row.task;
                      const isSelected = selectedTask?.id === t.id;
                      const openBlockers = unresolvedBlockers(t, taskMap);
                      const assigneeName = t.assigneeBotId
                        ? (botName(t.assigneeBotId) ?? t.assigneeBotId)
                        : undefined;
                      return (
                        <li
                          key={t.id}
                          style={{ paddingLeft: `${row.depth * 20}px` }}
                        >
                          <div
                            className={`flex flex-wrap items-center gap-2 rounded-card border px-3 py-2 ${
                              isSelected
                                ? "border-accent bg-accent/10"
                                : "border-border bg-surface hover:bg-surface-2/50"
                            }`}
                          >
                            {row.hasChildren ? (
                              <button
                                type="button"
                                aria-expanded={!row.collapsed}
                                aria-label={`${row.collapsed ? "Expand" : "Collapse"} subtasks of ${visible(t.title)}`}
                                onClick={() => toggleCollapse(t.id)}
                                className="min-h-7 min-w-7 rounded-card border border-border bg-bg text-xs text-muted hover:text-fg"
                              >
                                {row.collapsed ? "▸" : "▾"}
                              </button>
                            ) : (
                              <span className="inline-block w-7 shrink-0" />
                            )}

                            <input
                              type="checkbox"
                              aria-label={`Mark ${visible(t.title)} done`}
                              checked={t.status === "done"}
                              disabled={busy || !onUpdateTask}
                              onChange={(e) => {
                                if (!onUpdateTask) return;
                                void runAction(() =>
                                  onUpdateTask({
                                    taskId: t.id,
                                    status: e.currentTarget.checked
                                      ? "done"
                                      : "todo",
                                  }),
                                );
                              }}
                            />

                            <button
                              type="button"
                              onClick={() => onSelectTask(t.id)}
                              className={`min-w-0 flex-1 truncate text-left text-sm font-medium hover:underline ${
                                t.status === "done"
                                  ? "text-muted line-through"
                                  : "text-fg"
                              }`}
                            >
                              {visible(t.title)}
                            </button>

                            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                              <span
                                className={`rounded-full px-2 py-0.5 ${STATUS_BADGE[t.status]}`}
                              >
                                {STATUS_LABEL[t.status]}
                              </span>
                              <span
                                className={`rounded-full px-2 py-0.5 ${PRIORITY_BADGE[t.priority]}`}
                              >
                                {PRIORITY_LABEL[t.priority]}
                              </span>
                              {assigneeName ? (
                                <span className="rounded-full border border-border bg-bg px-2 py-0.5 text-fg">
                                  {visible(assigneeName)}
                                </span>
                              ) : null}
                              {openBlockers.length > 0 ? (
                                <span className="rounded-full bg-danger/15 px-2 py-0.5 text-danger">
                                  {`Blocked by ${openBlockers.length}`}
                                </span>
                              ) : null}
                              {row.childCount > 0 ? (
                                <span className="rounded-full bg-surface-2 px-2 py-0.5 text-muted">
                                  {`${row.doneChildCount}/${row.childCount} subtasks`}
                                </span>
                              ) : null}
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              {selectedTask ? (
                <div className="lg:col-span-5">
                  <TaskDetailDrawer
                    task={selectedTask}
                    projectTasks={projectTasks}
                    comments={comments}
                    bots={bots}
                    busy={busy}
                    error={actionError}
                    onClose={() => onSelectTask(undefined)}
                    onSelectTask={(taskId) => onSelectTask(taskId)}
                    onUpdateTask={async (patch) => {
                      if (!onUpdateTask) return;
                      await runAction(() => onUpdateTask(patch));
                    }}
                    onCreateSubtask={async (sub) => {
                      if (!onCreateTask) return;
                      await runAction(() =>
                        onCreateTask({
                          projectId: selectedProject.id,
                          parentTaskId: sub.parentTaskId,
                          title: sub.title,
                          status: "todo",
                          priority: "medium",
                        }),
                      );
                    }}
                    onAddComment={async (taskId, body) => {
                      if (!onAddComment) return;
                      await runAction(() => onAddComment(taskId, body));
                    }}
                    onDeleteComment={async (commentId) => {
                      if (!onDeleteComment) return;
                      await runAction(() => onDeleteComment(commentId));
                    }}
                    onRequestDeleteTask={(task) =>
                      setDeleteTarget({ kind: "task", task })
                    }
                  />
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </div>

      {/* Modals */}
      <ProjectFormDialog
        open={projectDialogOpen}
        project={editingProject}
        busy={busy}
        error={actionError}
        onClose={() => setProjectDialogOpen(false)}
        onSubmit={async (input) => {
          if (editingProject) {
            if (!onUpdateProject) return;
            const ok = await runAction(() =>
              onUpdateProject({
                projectId: editingProject.id,
                name: input.name,
                ...(input.description !== undefined
                  ? { description: input.description }
                  : {}),
                ...(input.status !== undefined ? { status: input.status } : {}),
              }),
            );
            if (ok) setProjectDialogOpen(false);
          } else {
            if (!onCreateProject) return;
            const ok = await runAction(async () => {
              const created = await onCreateProject({
                name: input.name,
                ...(input.description
                  ? { description: input.description }
                  : {}),
              });
              if (created) onSelectProject(created.id);
            });
            if (ok) setProjectDialogOpen(false);
          }
        }}
      />

      {selectedProject ? (
        <TaskCreateDialog
          open={taskDialogOpen}
          projectId={selectedProject.id}
          tasks={projectTasks}
          bots={bots}
          busy={busy}
          error={actionError}
          onClose={() => setTaskDialogOpen(false)}
          onSubmit={async (input) => {
            if (!onCreateTask) return;
            const ok = await runAction(() => onCreateTask(input));
            if (ok) setTaskDialogOpen(false);
          }}
        />
      ) : null}

      <ConfirmDeleteDialog
        open={deleteTarget !== undefined}
        title={
          deleteTarget?.kind === "project"
            ? `Delete project "${visible(deleteTarget.project.name)}"?`
            : deleteTarget?.kind === "task"
              ? `Delete task "${visible(deleteTarget.task.title)}"?`
              : "Confirm delete"
        }
        message={
          deleteTarget?.kind === "project"
            ? "This permanently deletes the project along with all of its tasks, subtasks, and comments."
            : "This permanently deletes the task along with any subtasks and comments, and removes it from dependent blocker lists."
        }
        confirmLabel={
          deleteTarget?.kind === "project" ? "Delete project" : "Delete task"
        }
        busy={busy}
        error={actionError}
        onClose={() => setDeleteTarget(undefined)}
        onConfirm={async () => {
          if (!deleteTarget) return;
          if (deleteTarget.kind === "project") {
            if (!onDeleteProject) return;
            const ok = await runAction(() =>
              onDeleteProject(deleteTarget.project.id),
            );
            if (ok) {
              setDeleteTarget(undefined);
              onSelectTask(undefined);
            }
          } else {
            if (!onDeleteTask) return;
            const ok = await runAction(() =>
              onDeleteTask(deleteTarget.task.id),
            );
            if (ok) {
              setDeleteTarget(undefined);
              if (selectedTaskId === deleteTarget.task.id) {
                onSelectTask(undefined);
              }
            }
          }
        }}
      />
    </section>
  );
}
