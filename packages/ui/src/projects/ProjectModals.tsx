import {
  type Bot,
  type BotId,
  PROJECT_DESCRIPTION_MAX,
  PROJECT_NAME_MAX,
  type Project,
  type ProjectId,
  type ProjectStatus,
  TASK_BLOCKERS_MAX,
  TASK_DESCRIPTION_MAX,
  TASK_TITLE_MAX,
  type Task,
  type TaskId,
  type TaskPriority,
  type TaskStatus,
} from "@bokybot/protocol";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { visible } from "../shared/text.ts";
import { eligibleParents } from "./tree.ts";

const INPUT_CLASS =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const PRIMARY_BTN =
  "min-h-11 rounded-card bg-accent px-4 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const SECONDARY_BTN =
  "min-h-11 rounded-card border border-border bg-bg px-4 py-2 text-sm text-fg hover:bg-surface-2 disabled:opacity-60";
const DANGER_BTN =
  "min-h-11 rounded-card border border-danger/40 bg-danger/10 px-4 py-2 text-sm font-medium text-danger hover:bg-danger/20 disabled:opacity-60";

function ModalDialog({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === "function") el.showModal();
        else el.setAttribute("open", "");
      }
    } else if (el.open) {
      if (typeof el.close === "function") el.close();
      else el.removeAttribute("open");
      el.returnValue = "";
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={ref}
      aria-labelledby={headingId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (ref.current) ref.current.returnValue = "";
        onClose();
      }}
      className="m-auto max-h-[90dvh] w-[min(36rem,calc(100%-2rem))] overflow-y-auto rounded-card border border-border bg-surface p-5 text-fg shadow-xl backdrop:bg-black/50"
    >
      <div className="mb-4 flex items-center justify-between gap-2">
        <h1 id={headingId} className="text-lg font-semibold text-fg">
          {title}
        </h1>
        <button
          type="button"
          aria-label="Close dialog"
          onClick={onClose}
          className="min-h-9 rounded-card border border-border px-2.5 py-1 text-xs text-muted hover:text-fg"
        >
          Close
        </button>
      </div>
      {children}
    </dialog>
  );
}

export interface ProjectFormDialogProps {
  open: boolean;
  project?: Project | undefined;
  busy?: boolean;
  error?: string | undefined;
  onSubmit: (input: {
    name: string;
    description?: string | null;
    status?: ProjectStatus;
  }) => Promise<void> | void;
  onClose: () => void;
}

export function ProjectFormDialog({
  open,
  project,
  busy = false,
  error,
  onSubmit,
  onClose,
}: ProjectFormDialogProps) {
  const idBase = useId();
  const [name, setName] = useState(project?.name ?? "");
  const [description, setDescription] = useState(project?.description ?? "");
  const [status, setStatus] = useState<ProjectStatus>(
    project?.status ?? "active",
  );
  const [localError, setLocalError] = useState<string>();
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setName(project?.name ?? "");
    setDescription(project?.description ?? "");
    setStatus(project?.status ?? "active");
    setLocalError(undefined);
    nameRef.current?.focus();
  }, [open, project]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setLocalError("Project name is required.");
      return;
    }
    setLocalError(undefined);
    const trimmedDesc = description.trim();
    if (project) {
      await onSubmit({
        name: trimmedName,
        description: trimmedDesc === "" ? null : trimmedDesc,
        status,
      });
    } else {
      await onSubmit({
        name: trimmedName,
        ...(trimmedDesc !== "" ? { description: trimmedDesc } : {}),
      });
    }
  };

  const shownError = localError ?? error;

  return (
    <ModalDialog
      open={open}
      title={project ? "Edit project" : "New project"}
      onClose={onClose}
    >
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
        <div>
          <label
            htmlFor={`${idBase}-name`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Project name
          </label>
          <input
            ref={nameRef}
            id={`${idBase}-name`}
            type="text"
            required
            maxLength={PROJECT_NAME_MAX}
            value={name}
            disabled={busy}
            placeholder="e.g. Launch billing v2"
            onChange={(e) => setName(e.currentTarget.value)}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label
            htmlFor={`${idBase}-desc`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Description (optional)
          </label>
          <textarea
            id={`${idBase}-desc`}
            rows={3}
            maxLength={PROJECT_DESCRIPTION_MAX}
            value={description}
            disabled={busy}
            placeholder="Context, goals, or scope for bots working in this project"
            onChange={(e) => setDescription(e.currentTarget.value)}
            className={INPUT_CLASS}
          />
        </div>
        {project ? (
          <div>
            <label
              htmlFor={`${idBase}-status`}
              className="mb-1 block text-xs font-medium text-muted"
            >
              Status
            </label>
            <select
              id={`${idBase}-status`}
              value={status}
              disabled={busy}
              onChange={(e) =>
                setStatus(e.currentTarget.value as ProjectStatus)
              }
              className={INPUT_CLASS}
            >
              <option value="active">Active</option>
              <option value="archived">Archived</option>
            </select>
          </div>
        ) : null}
        {shownError ? (
          <p role="alert" className="text-sm text-danger">
            {shownError}
          </p>
        ) : null}
        <div className="mt-2 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className={SECONDARY_BTN}
          >
            Cancel
          </button>
          <button type="submit" disabled={busy} className={PRIMARY_BTN}>
            {busy ? "Saving…" : project ? "Save project" : "Create project"}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

export interface TaskCreateDialogProps {
  open: boolean;
  projectId: ProjectId;
  tasks: readonly Task[];
  bots: readonly Bot[];
  initialParentTaskId?: TaskId | undefined;
  busy?: boolean;
  error?: string | undefined;
  onSubmit: (input: {
    projectId: ProjectId;
    title: string;
    description?: string;
    status: TaskStatus;
    priority: TaskPriority;
    assigneeBotId?: BotId;
    parentTaskId?: TaskId;
    blockedBy?: TaskId[];
  }) => Promise<void> | void;
  onClose: () => void;
}

export function TaskCreateDialog({
  open,
  projectId,
  tasks,
  bots,
  initialParentTaskId,
  busy = false,
  error,
  onSubmit,
  onClose,
}: TaskCreateDialogProps) {
  const idBase = useId();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<TaskStatus>("todo");
  const [priority, setPriority] = useState<TaskPriority>("medium");
  const [assigneeBotId, setAssigneeBotId] = useState<string>("");
  const [parentTaskId, setParentTaskId] = useState<string>(
    initialParentTaskId ?? "",
  );
  const [blockedBy, setBlockedBy] = useState<TaskId[]>([]);
  const [localError, setLocalError] = useState<string>();
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setDescription("");
    setStatus("todo");
    setPriority("medium");
    setAssigneeBotId("");
    setParentTaskId(initialParentTaskId ?? "");
    setBlockedBy([]);
    setLocalError(undefined);
    titleRef.current?.focus();
  }, [open, initialParentTaskId]);

  const activeBots = bots.filter((b) => b.archivedAt === undefined);
  const parentOptions = eligibleParents(tasks, undefined);

  const toggleBlocker = (id: TaskId) => {
    setBlockedBy((prev) => {
      if (prev.includes(id)) return prev.filter((item) => item !== id);
      if (prev.length >= TASK_BLOCKERS_MAX) return prev;
      return [...prev, id];
    });
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setLocalError("Task title is required.");
      return;
    }
    setLocalError(undefined);
    const trimmedDesc = description.trim();
    await onSubmit({
      projectId,
      title: trimmedTitle,
      ...(trimmedDesc !== "" ? { description: trimmedDesc } : {}),
      status,
      priority,
      ...(assigneeBotId !== ""
        ? { assigneeBotId: assigneeBotId as BotId }
        : {}),
      ...(parentTaskId !== "" ? { parentTaskId: parentTaskId as TaskId } : {}),
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
    });
  };

  const shownError = localError ?? error;

  return (
    <ModalDialog open={open} title="New task" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
        <div>
          <label
            htmlFor={`${idBase}-title`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Task title
          </label>
          <input
            ref={titleRef}
            id={`${idBase}-title`}
            type="text"
            required
            maxLength={TASK_TITLE_MAX}
            value={title}
            disabled={busy}
            placeholder="What needs to be done?"
            onChange={(e) => setTitle(e.currentTarget.value)}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label
            htmlFor={`${idBase}-desc`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Description (optional)
          </label>
          <textarea
            id={`${idBase}-desc`}
            rows={3}
            maxLength={TASK_DESCRIPTION_MAX}
            value={description}
            disabled={busy}
            placeholder="Acceptance criteria, notes, or instructions"
            onChange={(e) => setDescription(e.currentTarget.value)}
            className={INPUT_CLASS}
          />
        </div>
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
              value={status}
              disabled={busy}
              onChange={(e) => setStatus(e.currentTarget.value as TaskStatus)}
              className={INPUT_CLASS}
            >
              <option value="todo">To do</option>
              <option value="in_progress">In progress</option>
              <option value="blocked">Blocked</option>
              <option value="done">Done</option>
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
              value={priority}
              disabled={busy}
              onChange={(e) =>
                setPriority(e.currentTarget.value as TaskPriority)
              }
              className={INPUT_CLASS}
            >
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="urgent">Urgent</option>
            </select>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor={`${idBase}-bot`}
              className="mb-1 block text-xs font-medium text-muted"
            >
              Assignee bot
            </label>
            <select
              id={`${idBase}-bot`}
              value={assigneeBotId}
              disabled={busy}
              onChange={(e) => setAssigneeBotId(e.currentTarget.value)}
              className={INPUT_CLASS}
            >
              <option value="">Unassigned</option>
              {activeBots.map((b) => (
                <option key={b.id} value={b.id}>
                  {visible(b.name)}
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
              value={parentTaskId}
              disabled={busy}
              onChange={(e) => setParentTaskId(e.currentTarget.value)}
              className={INPUT_CLASS}
            >
              <option value="">Top-level task</option>
              {parentOptions.map((t) => (
                <option key={t.id} value={t.id}>
                  {visible(t.title)}
                </option>
              ))}
            </select>
          </div>
        </div>
        {tasks.length > 0 ? (
          <fieldset className="rounded-card border border-border bg-bg p-3">
            <legend className="px-1 text-xs font-medium text-muted">
              Blocked by prerequisites ({blockedBy.length}/{TASK_BLOCKERS_MAX})
            </legend>
            <div className="mt-1 flex max-h-32 flex-col gap-1 overflow-y-auto">
              {tasks.map((t) => (
                <label
                  key={t.id}
                  className="flex min-h-8 items-center gap-2 text-xs text-fg"
                >
                  <input
                    type="checkbox"
                    checked={blockedBy.includes(t.id)}
                    disabled={
                      busy ||
                      (!blockedBy.includes(t.id) &&
                        blockedBy.length >= TASK_BLOCKERS_MAX)
                    }
                    onChange={() => toggleBlocker(t.id)}
                  />
                  <span className="truncate">{visible(t.title)}</span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : null}
        {shownError ? (
          <p role="alert" className="text-sm text-danger">
            {shownError}
          </p>
        ) : null}
        <div className="mt-2 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className={SECONDARY_BTN}
          >
            Cancel
          </button>
          <button type="submit" disabled={busy} className={PRIMARY_BTN}>
            {busy ? "Creating…" : "Create task"}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

export interface ConfirmDeleteDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  busy?: boolean;
  error?: string | undefined;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}

export function ConfirmDeleteDialog({
  open,
  title,
  message,
  confirmLabel = "Delete",
  busy = false,
  error,
  onConfirm,
  onClose,
}: ConfirmDeleteDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open) cancelRef.current?.focus();
  }, [open]);

  return (
    <ModalDialog open={open} title={title} onClose={onClose}>
      <p className="text-sm text-muted">{message}</p>
      {error ? (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button
          ref={cancelRef}
          type="button"
          disabled={busy}
          onClick={onClose}
          className={SECONDARY_BTN}
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void onConfirm()}
          className={DANGER_BTN}
        >
          {busy ? "Deleting…" : confirmLabel}
        </button>
      </div>
    </ModalDialog>
  );
}
