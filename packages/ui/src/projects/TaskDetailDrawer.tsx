import {
  type Bot,
  type BotId,
  TASK_BLOCKERS_MAX,
  TASK_COMMENT_MAX,
  TASK_DESCRIPTION_MAX,
  TASK_TITLE_MAX,
  type Task,
  type TaskComment,
  type TaskCommentId,
  type TaskId,
  type TaskPriority,
  type TaskStatus,
} from "@bokybot/protocol";
import { useEffect, useId, useState } from "react";
import { visible } from "../shared/text.ts";
import {
  compareTasks,
  eligibleBlockers,
  eligibleParents,
  formatAuthor,
} from "./tree.ts";

const INPUT_CLASS =
  "min-h-10 w-full rounded-card border border-border bg-bg px-3 py-1.5 text-sm text-fg placeholder:text-muted";
const COMPACT_BTN =
  "min-h-9 rounded-card border border-border bg-bg px-3 py-1 text-xs font-medium text-fg hover:bg-surface-2 disabled:opacity-60";
const PRIMARY_SMALL =
  "min-h-9 rounded-card bg-accent px-3 py-1 text-xs font-medium text-accent-fg disabled:opacity-60";
const DANGER_SMALL =
  "min-h-9 rounded-card border border-danger/40 bg-danger/10 px-3 py-1 text-xs font-medium text-danger hover:bg-danger/20 disabled:opacity-60";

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

function visibleProse(text: string): string {
  return text
    .split("\n")
    .map((line) => visible(line.replace(/\t/g, "  ")))
    .join("\n");
}

function formatDate(ts: number): string {
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return String(ts);
  }
}

export interface TaskDetailDrawerProps {
  task: Task;
  projectTasks: readonly Task[];
  comments: readonly TaskComment[];
  bots: readonly Bot[];
  busy?: boolean;
  error?: string | undefined;
  onClose: () => void;
  onSelectTask: (taskId: TaskId) => void;
  onUpdateTask: (patch: {
    taskId: TaskId;
    title?: string;
    description?: string | null;
    status?: TaskStatus;
    priority?: TaskPriority;
    assigneeBotId?: BotId | null;
    parentTaskId?: TaskId | null;
    blockedBy?: TaskId[];
  }) => Promise<void> | void;
  onCreateSubtask: (input: {
    parentTaskId: TaskId;
    title: string;
  }) => Promise<void> | void;
  onAddComment: (taskId: TaskId, body: string) => Promise<void> | void;
  onDeleteComment: (commentId: TaskCommentId) => Promise<void> | void;
  onRequestDeleteTask: (task: Task) => void;
}

export function TaskDetailDrawer({
  task,
  projectTasks,
  comments,
  bots,
  busy = false,
  error,
  onClose,
  onSelectTask,
  onUpdateTask,
  onCreateSubtask,
  onAddComment,
  onDeleteComment,
  onRequestDeleteTask,
}: TaskDetailDrawerProps) {
  const idBase = useId();
  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description ?? "");
  const [newBlockerId, setNewBlockerId] = useState<string>("");
  const [subtaskTitle, setSubtaskTitle] = useState("");
  const [commentBody, setCommentBody] = useState("");
  const [savingText, setSavingText] = useState(false);

  useEffect(() => {
    setTitle(task.title);
    setDescription(task.description ?? "");
  }, [task.title, task.description]);

  useEffect(() => {
    if (!task.id) return;
    setNewBlockerId("");
    setSubtaskTitle("");
    setCommentBody("");
  }, [task.id]);

  const botName = (id: BotId) => bots.find((b) => b.id === id)?.name;
  const activeBots = bots.filter(
    (b) => b.archivedAt === undefined || b.id === task.assigneeBotId,
  );
  const taskMap = new Map(projectTasks.map((t) => [t.id, t] as const));
  const parentOptions = eligibleParents(projectTasks, task.id);
  const canHaveSubtasks = eligibleParents(projectTasks, undefined).some(
    (t) => t.id === task.id,
  );
  const blockerCandidates = eligibleBlockers(projectTasks, task.id).filter(
    (t) => !task.blockedBy.includes(t.id),
  );
  const blockers = task.blockedBy
    .map((id) => taskMap.get(id))
    .filter((t): t is Task => t !== undefined);
  const subtasks = projectTasks
    .filter((t) => t.parentTaskId === task.id)
    .sort(compareTasks);
  const doneSubtasks = subtasks.filter((t) => t.status === "done").length;

  const textDirty =
    title.trim() !== task.title ||
    description.trim() !== (task.description ?? "");

  const saveText = async (e: React.FormEvent) => {
    e.preventDefault();
    const nextTitle = title.trim();
    if (!nextTitle) return;
    const nextDesc = description.trim();
    setSavingText(true);
    try {
      await onUpdateTask({
        taskId: task.id,
        ...(nextTitle !== task.title ? { title: nextTitle } : {}),
        ...(nextDesc !== (task.description ?? "")
          ? { description: nextDesc === "" ? null : nextDesc }
          : {}),
      });
    } finally {
      setSavingText(false);
    }
  };

  const addBlocker = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBlockerId) return;
    const next = [...task.blockedBy, newBlockerId as TaskId];
    setNewBlockerId("");
    await onUpdateTask({ taskId: task.id, blockedBy: next });
  };

  const submitSubtask = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = subtaskTitle.trim();
    if (!trimmed) return;
    setSubtaskTitle("");
    await onCreateSubtask({ parentTaskId: task.id, title: trimmed });
  };

  const submitComment = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = commentBody.trim();
    if (!trimmed) return;
    setCommentBody("");
    await onAddComment(task.id, trimmed);
  };

  return (
    <aside
      aria-label={`Task details: ${visible(task.title)}`}
      className="flex min-w-0 flex-col gap-4 rounded-card border border-border bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="min-w-0">
          <p className="text-xs text-muted">
            Created by {visible(formatAuthor(task.createdBy, botName))} ·{" "}
            {formatDate(task.createdAt)}
          </p>
          {task.assignedBy ? (
            <p className="text-xs text-muted">
              Assigned by {visible(formatAuthor(task.assignedBy, botName))}
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => onRequestDeleteTask(task)}
            className={DANGER_SMALL}
          >
            Delete task
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close task details"
            className={COMPACT_BTN}
          >
            Close
          </button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}

      <form onSubmit={(e) => void saveText(e)} className="flex flex-col gap-2">
        <div>
          <label
            htmlFor={`${idBase}-title`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Title
          </label>
          <input
            id={`${idBase}-title`}
            type="text"
            required
            maxLength={TASK_TITLE_MAX}
            value={title}
            disabled={busy || savingText}
            onChange={(e) => setTitle(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              }
            }}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label
            htmlFor={`${idBase}-desc`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Description
          </label>
          <textarea
            id={`${idBase}-desc`}
            rows={3}
            maxLength={TASK_DESCRIPTION_MAX}
            value={description}
            disabled={busy || savingText}
            placeholder="Add details or acceptance criteria…"
            onChange={(e) => setDescription(e.currentTarget.value)}
            className={INPUT_CLASS}
          />
        </div>
        {textDirty ? (
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy || savingText}
              className={PRIMARY_SMALL}
            >
              {savingText ? "Saving…" : "Save text changes"}
            </button>
          </div>
        ) : null}
      </form>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label
            htmlFor={`${idBase}-status`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Status
          </label>
          <select
            id={`${idBase}-status`}
            value={task.status}
            disabled={busy}
            onChange={(e) =>
              void onUpdateTask({
                taskId: task.id,
                status: e.currentTarget.value as TaskStatus,
              })
            }
            className={INPUT_CLASS}
          >
            {(Object.keys(STATUS_LABEL) as TaskStatus[]).map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label
            htmlFor={`${idBase}-priority`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Priority
          </label>
          <select
            id={`${idBase}-priority`}
            value={task.priority}
            disabled={busy}
            onChange={(e) =>
              void onUpdateTask({
                taskId: task.id,
                priority: e.currentTarget.value as TaskPriority,
              })
            }
            className={INPUT_CLASS}
          >
            {(Object.keys(PRIORITY_LABEL) as TaskPriority[]).map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABEL[p]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label
            htmlFor={`${idBase}-assignee`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Assigned bot
          </label>
          <select
            id={`${idBase}-assignee`}
            value={task.assigneeBotId ?? ""}
            disabled={busy}
            onChange={(e) => {
              const v = e.currentTarget.value;
              void onUpdateTask({
                taskId: task.id,
                assigneeBotId: v === "" ? null : (v as BotId),
              });
            }}
            className={INPUT_CLASS}
          >
            <option value="">Unassigned</option>
            {activeBots.map((b) => (
              <option key={b.id} value={b.id}>
                {visible(b.name)}
                {b.archivedAt !== undefined ? " (archived)" : ""}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label
            htmlFor={`${idBase}-parent`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Parent task
          </label>
          <select
            id={`${idBase}-parent`}
            value={task.parentTaskId ?? ""}
            disabled={busy}
            onChange={(e) => {
              const v = e.currentTarget.value;
              void onUpdateTask({
                taskId: task.id,
                parentTaskId: v === "" ? null : (v as TaskId),
              });
            }}
            className={INPUT_CLASS}
          >
            <option value="">Top-level task</option>
            {parentOptions.map((p) => (
              <option key={p.id} value={p.id}>
                {visible(p.title)}
              </option>
            ))}
          </select>
        </div>
      </div>

      <section
        aria-label="Blockers and prerequisites"
        className="flex flex-col gap-2 border-t border-border pt-3"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted">
            Blocked by ({blockers.length})
          </h2>
        </div>
        {blockers.length === 0 ? (
          <p className="text-xs text-muted">No prerequisite tasks.</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {blockers.map((b) => (
              <li
                key={b.id}
                className="flex items-center justify-between gap-2 rounded-card border border-border bg-bg px-2.5 py-1.5 text-xs"
              >
                <button
                  type="button"
                  onClick={() => onSelectTask(b.id)}
                  className="min-w-0 flex-1 truncate text-left font-medium text-fg hover:underline"
                >
                  {visible(b.title)}
                </button>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] ${
                    b.status === "done"
                      ? "bg-ok/15 text-ok"
                      : "bg-surface-2 text-muted"
                  }`}
                >
                  {STATUS_LABEL[b.status]}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Remove blocker ${visible(b.title)}`}
                  onClick={() =>
                    void onUpdateTask({
                      taskId: task.id,
                      blockedBy: task.blockedBy.filter((id) => id !== b.id),
                    })
                  }
                  className="text-xs text-muted hover:text-danger"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        {blockerCandidates.length > 0 &&
        task.blockedBy.length < TASK_BLOCKERS_MAX ? (
          <form onSubmit={(e) => void addBlocker(e)} className="flex gap-2">
            <label htmlFor={`${idBase}-add-blocker`} className="sr-only">
              Add blocker task
            </label>
            <select
              id={`${idBase}-add-blocker`}
              value={newBlockerId}
              disabled={busy}
              onChange={(e) => setNewBlockerId(e.currentTarget.value)}
              className={`${INPUT_CLASS} flex-1`}
            >
              <option value="">Add prerequisite blocker…</option>
              {blockerCandidates.map((c) => (
                <option key={c.id} value={c.id}>
                  {visible(c.title)}
                </option>
              ))}
            </select>
            <button
              type="submit"
              disabled={busy || newBlockerId === ""}
              className={COMPACT_BTN}
            >
              Add blocker
            </button>
          </form>
        ) : null}
      </section>

      <section
        aria-label="Subtasks"
        className="flex flex-col gap-2 border-t border-border pt-3"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted">
            Subtasks ({doneSubtasks}/{subtasks.length})
          </h2>
        </div>
        {subtasks.length === 0 ? (
          <p className="text-xs text-muted">No subtasks yet.</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {subtasks.map((sub) => (
              <li
                key={sub.id}
                className="flex items-center gap-2 rounded-card border border-border bg-bg px-2.5 py-1.5 text-xs"
              >
                <input
                  type="checkbox"
                  aria-label={`Mark ${visible(sub.title)} done`}
                  checked={sub.status === "done"}
                  disabled={busy}
                  onChange={(e) =>
                    void onUpdateTask({
                      taskId: sub.id,
                      status: e.currentTarget.checked ? "done" : "todo",
                    })
                  }
                />
                <button
                  type="button"
                  onClick={() => onSelectTask(sub.id)}
                  className={`min-w-0 flex-1 truncate text-left hover:underline ${
                    sub.status === "done"
                      ? "text-muted line-through"
                      : "text-fg"
                  }`}
                >
                  {visible(sub.title)}
                </button>
                <span className="shrink-0 text-[11px] text-muted">
                  {STATUS_LABEL[sub.status]}
                </span>
              </li>
            ))}
          </ul>
        )}
        {canHaveSubtasks ? (
          <form onSubmit={(e) => void submitSubtask(e)} className="flex gap-2">
            <label htmlFor={`${idBase}-new-subtask`} className="sr-only">
              New subtask title
            </label>
            <input
              id={`${idBase}-new-subtask`}
              type="text"
              maxLength={TASK_TITLE_MAX}
              value={subtaskTitle}
              disabled={busy}
              placeholder="Add a subtask…"
              onChange={(e) => setSubtaskTitle(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  (e.nativeEvent.isComposing || e.keyCode === 229)
                ) {
                  e.preventDefault();
                }
              }}
              className={`${INPUT_CLASS} flex-1`}
            />
            <button
              type="submit"
              disabled={busy || subtaskTitle.trim() === ""}
              className={COMPACT_BTN}
            >
              Add subtask
            </button>
          </form>
        ) : null}
      </section>

      <section
        aria-label="Comments"
        className="flex flex-col gap-2 border-t border-border pt-3"
      >
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted">
          Comments ({comments.length})
        </h2>
        {comments.length === 0 ? (
          <p className="text-xs text-muted">No comments yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {comments.map((c) => (
              <li
                key={c.id}
                className="rounded-card border border-border bg-bg p-2.5 text-sm"
              >
                <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted">
                  <span>
                    <strong className="font-medium text-fg">
                      {visible(formatAuthor(c.author, botName))}
                    </strong>{" "}
                    · {formatDate(c.createdAt)}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label="Delete comment"
                    onClick={() => void onDeleteComment(c.id)}
                    className="text-xs text-muted hover:text-danger"
                  >
                    Delete
                  </button>
                </div>
                <p className="whitespace-pre-wrap break-words text-sm text-fg">
                  {visibleProse(c.body)}
                </p>
              </li>
            ))}
          </ul>
        )}
        <form
          onSubmit={(e) => void submitComment(e)}
          className="mt-1 flex flex-col gap-2"
        >
          <label htmlFor={`${idBase}-comment`} className="sr-only">
            Add a comment
          </label>
          <textarea
            id={`${idBase}-comment`}
            rows={2}
            maxLength={TASK_COMMENT_MAX}
            value={commentBody}
            disabled={busy}
            placeholder="Write a comment or handoff note…"
            onChange={(e) => setCommentBody(e.currentTarget.value)}
            className={INPUT_CLASS}
          />
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy || commentBody.trim() === ""}
              className={PRIMARY_SMALL}
            >
              Add comment
            </button>
          </div>
        </form>
      </section>
    </aside>
  );
}
