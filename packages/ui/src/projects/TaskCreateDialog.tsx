import {
  type Bot,
  type BotId,
  TASK_PROMPT_MAX,
  TASK_TITLE_MAX,
  type TaskLane,
} from "@bokybot/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { brainLabel } from "../chat/brain-label.ts";
import { visible } from "../shared/text.ts";
import { useBackDismiss } from "../shell/nav-layer.ts";

const INPUT_CLASS =
  "min-h-11 min-w-0 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const PRIMARY_BTN =
  "min-h-11 rounded-card bg-accent px-4 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const SECONDARY_BTN =
  "min-h-11 rounded-card border border-border bg-bg px-4 py-2 text-sm text-fg hover:bg-surface-2 disabled:opacity-60";

export interface TaskCreateInput {
  title?: string;
  prompt: string;
  botId: BotId;
  scheduledAt?: number;
  lane?: TaskLane;
}

export interface TaskCreateDialogProps {
  open: boolean;
  bots: readonly Bot[];
  swarmByBot?: Readonly<Record<string, boolean>> | undefined;
  busy?: boolean;
  error?: string | undefined;
  clock?: (() => number) | undefined;
  onSubmit: (input: TaskCreateInput) => Promise<void> | void;
  onClose: () => void;
}

function defaultDateTimeLocal(nowMs: number): string {
  const date = new Date(nowMs + 60 * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function TaskCreateDialog({
  open,
  bots,
  swarmByBot = {},
  busy = false,
  error,
  clock,
  onSubmit,
  onClose,
}: TaskCreateDialogProps) {
  const idBase = useId();
  const headingId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);

  const activeBots = bots.filter((b) => b.archivedAt === undefined);
  const defaultBotId =
    activeBots.find((b) => b.primary)?.id ?? activeBots[0]?.id ?? "";

  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [botId, setBotId] = useState<string>(defaultBotId);
  const [lane, setLane] = useState<"" | TaskLane>("");
  const [scheduleMode, setScheduleMode] = useState<"now" | "later">("now");
  const [scheduledLocal, setScheduledLocal] = useState(() =>
    defaultDateTimeLocal((clock ?? Date.now)()),
  );
  const [localError, setLocalError] = useState<string>();

  useEffect(() => {
    const el = dialogRef.current;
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

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setPrompt("");
    setBotId(defaultBotId);
    setLane("");
    setScheduleMode("now");
    setScheduledLocal(defaultDateTimeLocal((clock ?? Date.now)()));
    setLocalError(undefined);
    promptRef.current?.focus();
  }, [open, defaultBotId, clock]);

  useBackDismiss(open, onClose, "task-create");

  if (!open) return null;

  const selectedBot = activeBots.find((b) => b.id === botId);
  const selectedBotBrain = selectedBot
    ? (brainLabel(undefined, selectedBot) ?? "No brain configured")
    : undefined;
  const selectedBotSwarm = selectedBot
    ? swarmByBot[selectedBot.id] === true
    : false;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      setLocalError("Task prompt is required.");
      return;
    }
    if (!botId) {
      setLocalError("Choose a bot for this task.");
      return;
    }
    let scheduledAt: number | undefined;
    if (scheduleMode === "later") {
      const parsed = Date.parse(scheduledLocal);
      if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
        setLocalError("Enter a valid date and time.");
        return;
      }
      if (parsed <= (clock ?? Date.now)()) {
        setLocalError("Scheduled time must be in the future.");
        return;
      }
      scheduledAt = parsed;
    }
    setLocalError(undefined);
    const trimmedTitle = title.trim();
    await onSubmit({
      ...(trimmedTitle !== "" ? { title: trimmedTitle } : {}),
      prompt: trimmedPrompt,
      botId: botId as BotId,
      ...(scheduledAt !== undefined ? { scheduledAt } : {}),
      ...(lane !== "" ? { lane } : {}),
    });
  };

  const shownError = localError ?? error;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = "";
        onClose();
      }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[min(36rem,calc(100%-2rem))] overflow-y-auto rounded-card border border-border bg-surface p-5 text-fg shadow-xl backdrop:bg-black/50"
    >
      <div className="mb-4 flex items-center justify-between gap-2">
        <h2 id={headingId} className="text-lg font-semibold text-fg">
          New task
        </h2>
        <button
          type="button"
          aria-label="Close dialog"
          onClick={onClose}
          className="min-h-11 md:min-h-9 rounded-card border border-border px-2.5 py-1 text-xs text-muted hover:text-fg"
        >
          Close
        </button>
      </div>

      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
        <div>
          <label
            htmlFor={`${idBase}-title`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Title (optional)
          </label>
          <input
            id={`${idBase}-title`}
            type="text"
            maxLength={TASK_TITLE_MAX}
            value={title}
            disabled={busy}
            placeholder="Auto-generated from prompt if left blank"
            onChange={(e) => setTitle(e.currentTarget.value)}
            className={INPUT_CLASS}
          />
        </div>

        <div>
          <label
            htmlFor={`${idBase}-prompt`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Prompt
          </label>
          <textarea
            ref={promptRef}
            id={`${idBase}-prompt`}
            rows={4}
            required
            maxLength={TASK_PROMPT_MAX}
            value={prompt}
            disabled={busy}
            placeholder="Describe what the bot should work on in the background…"
            onChange={(e) => setPrompt(e.currentTarget.value)}
            className={INPUT_CLASS}
          />
        </div>

        <div>
          <label
            htmlFor={`${idBase}-bot`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Bot
          </label>
          {activeBots.length === 0 ? (
            <p className="text-sm text-muted">
              No active bots available. Create a bot in Settings first.
            </p>
          ) : (
            <>
              <select
                id={`${idBase}-bot`}
                value={botId}
                disabled={busy}
                onChange={(e) => setBotId(e.currentTarget.value)}
                className={INPUT_CLASS}
              >
                {activeBots.map((b) => {
                  const brain = brainLabel(undefined, b) ?? "No brain";
                  const mode = swarmByBot[b.id] === true ? "Swarm" : "Single";
                  return (
                    <option key={b.id} value={b.id}>
                      {`${visible(b.name)} (${visible(brain)} · ${mode})`}
                    </option>
                  );
                })}
              </select>
              {selectedBot ? (
                <p className="mt-1 text-xs text-muted">
                  Brain: {visible(selectedBotBrain ?? "")} ·{" "}
                  {selectedBotSwarm
                    ? "Swarm enabled (can spawn worker agents)"
                    : "Single agent"}
                </p>
              ) : null}
            </>
          )}
        </div>

        <div>
          <label
            htmlFor={`${idBase}-lane`}
            className="mb-1 block text-xs font-medium text-muted"
          >
            Priority lane
          </label>
          <select
            id={`${idBase}-lane`}
            value={lane}
            disabled={busy}
            onChange={(e) => setLane(e.currentTarget.value as "" | TaskLane)}
            className={INPUT_CLASS}
          >
            <option value="">Auto (detect quick wins vs long work)</option>
            <option value="quick">Quick win (fast lane)</option>
            <option value="normal">Normal</option>
            <option value="long">Long horizon</option>
          </select>
        </div>

        <fieldset className="flex flex-col gap-2 rounded-card border border-border bg-bg p-3">
          <legend className="px-1 text-xs font-medium text-muted">
            Schedule
          </legend>
          <div className="flex flex-wrap gap-3">
            <label className="flex min-h-11 md:min-h-9 items-center gap-2 text-sm text-fg">
              <input
                type="radio"
                name={`${idBase}-schedule`}
                value="now"
                checked={scheduleMode === "now"}
                disabled={busy}
                onChange={() => setScheduleMode("now")}
              />
              <span>Run immediately</span>
            </label>
            <label className="flex min-h-11 md:min-h-9 items-center gap-2 text-sm text-fg">
              <input
                type="radio"
                name={`${idBase}-schedule`}
                value="later"
                checked={scheduleMode === "later"}
                disabled={busy}
                onChange={() => setScheduleMode("later")}
              />
              <span>Schedule for</span>
            </label>
          </div>
          {scheduleMode === "later" ? (
            <div className="mt-1">
              <label
                htmlFor={`${idBase}-scheduled-at`}
                className="mb-1 block text-xs text-muted"
              >
                Scheduled date &amp; time
              </label>
              <input
                id={`${idBase}-scheduled-at`}
                type="datetime-local"
                value={scheduledLocal}
                disabled={busy}
                onChange={(e) => setScheduledLocal(e.currentTarget.value)}
                className={INPUT_CLASS}
              />
            </div>
          ) : null}
        </fieldset>

        {shownError ? (
          <p role="alert" className="text-sm text-danger">
            {visible(shownError)}
          </p>
        ) : null}

        <div className="sticky bottom-0 mt-1 flex flex-wrap justify-end gap-2 bg-surface py-2 md:static md:py-0">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className={SECONDARY_BTN}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || activeBots.length === 0}
            className={PRIMARY_BTN}
          >
            {busy
              ? "Creating…"
              : scheduleMode === "later"
                ? "Schedule task"
                : "Start task"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
