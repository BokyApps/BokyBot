/**
 * Unified "Needs You" Triage Inbox (`packages/ui/src/inbox/NeedsYouInbox.tsx`).
 *
 * Calm, scannable panel for resolving pending approvals, blocked tasks, external app
 * requests, and failed routines inline — with keyboard shortcuts (`Y` approve, `A` always,
 * `D` deny, `↑`/`↓` navigate, `Enter` jump to thread) and zero status-echo noise.
 *
 * Pure React text nodes (INV-21: zero `dangerouslySetInnerHTML`, zero `<svg>`/`<img>`).
 */
import type {
  Approval,
  ApprovalScope,
  Routine,
  SecretQuarantine,
  TaskId,
} from "@bokybot/protocol";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useMemo,
  useState,
} from "react";
import {
  type ApprovalDecision,
  canAlways,
  canScreenSession,
  SCREEN_SESSION_MINUTES,
} from "../chat/ApprovalCard.tsx";
import { visible } from "../shared/text.ts";
import type { NeedsYouCategory, NeedsYouItem } from "./needs-you.ts";

const CATEGORY_TABS: readonly {
  id: "all" | NeedsYouCategory;
  label: string;
}[] = [
  { id: "all", label: "All" },
  { id: "approvals", label: "Approvals" },
  { id: "tasks", label: "Tasks" },
  { id: "external_apps", label: "External Apps" },
  { id: "routines", label: "Routines" },
];

const KIND_BADGE: Readonly<
  Record<NeedsYouItem["kind"], { label: string; className: string }>
> = {
  approval: {
    label: "Approval",
    className: "border-accent/50 bg-accent/12 text-accent",
  },
  secret: {
    label: "Secret",
    className: "border-accent/50 bg-accent/12 text-accent",
  },
  browser_help: {
    label: "Browser",
    className: "border-accent/50 bg-accent/12 text-accent",
  },
  desktop_help: {
    label: "Desktop",
    className: "border-accent/50 bg-accent/12 text-accent",
  },
  quarantine: {
    label: "Held Secret",
    className: "border-warning/40 bg-warning/12 text-warning",
  },
  task: {
    label: "Blocked Task",
    className: "border-warning/40 bg-warning/12 text-warning",
  },
  external_app: {
    label: "External App",
    className: "border-border bg-surface-2 text-fg",
  },
  routine: {
    label: "Failed Routine",
    className: "border-danger/40 bg-danger/10 text-danger",
  },
};

function formatTimeRemaining(
  expiresAt: number | undefined,
  now: number,
): string | undefined {
  if (expiresAt === undefined) return undefined;
  const diffSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  if (diffSec < 60) return `${diffSec}s left`;
  const mins = Math.ceil(diffSec / 60);
  if (mins < 60) return `${mins}m left`;
  return `${Math.round(mins / 60)}h left`;
}

export interface NeedsYouInboxProps {
  items: readonly NeedsYouItem[];
  now?: number | undefined;
  busyApprovalId?: Approval["id"] | undefined;
  approvalError?: { id: Approval["id"]; message: string } | undefined;
  busyQuarantineId?: SecretQuarantine["id"] | undefined;
  discardingAllQuarantines?: boolean | undefined;
  quarantineError?: { id: SecretQuarantine["id"]; message: string } | undefined;
  quarantineBulkError?: string | undefined;
  retryingRoutineId?: Routine["id"] | undefined;
  onRespondApproval?:
    | ((
        approval: Approval,
        decision: ApprovalDecision,
        scope: ApprovalScope,
      ) => void | Promise<void>)
    | undefined;
  onSaveQuarantineToVault?:
    | ((quarantine: SecretQuarantine) => void | Promise<void>)
    | undefined;
  onDiscardQuarantine?:
    | ((quarantine: SecretQuarantine) => void | Promise<void>)
    | undefined;
  onDiscardAllQuarantines?: (() => void | Promise<void>) | undefined;
  onOpenVault?: (() => void) | undefined;
  onJumpToConversation?:
    | ((conversationId: string, botId?: string) => void)
    | undefined;
  onJumpToTask?: ((taskId: TaskId) => void) | undefined;
  onOpenRoutines?: (() => void) | undefined;
  onRetryRoutine?: ((routine: Routine) => void | Promise<void>) | undefined;
}

export function NeedsYouInbox({
  items,
  now = Date.now(),
  busyApprovalId,
  approvalError,
  busyQuarantineId,
  discardingAllQuarantines = false,
  quarantineError,
  quarantineBulkError,
  retryingRoutineId,
  onRespondApproval,
  onSaveQuarantineToVault,
  onDiscardQuarantine,
  onDiscardAllQuarantines,
  onOpenVault,
  onJumpToConversation,
  onJumpToTask,
  onOpenRoutines,
  onRetryRoutine,
}: NeedsYouInboxProps) {
  const [filter, setFilter] = useState<"all" | NeedsYouCategory>("all");
  const [focusedIndex, setFocusedIndex] = useState(0);

  const categoryCounts = useMemo(() => {
    const counts: Record<"all" | NeedsYouCategory, number> = {
      all: items.length,
      approvals: 0,
      tasks: 0,
      external_apps: 0,
      routines: 0,
    };
    for (const item of items) {
      counts[item.category]++;
    }
    return counts;
  }, [items]);

  const activeCategories = useMemo(
    () =>
      CATEGORY_TABS.filter(
        (tab) => tab.id === "all" || categoryCounts[tab.id] > 0,
      ),
    [categoryCounts],
  );

  const visibleItems = useMemo(
    () =>
      filter === "all"
        ? items
        : items.filter((item) => item.category === filter),
    [filter, items],
  );

  const visibleQuarantineCount = useMemo(
    () => visibleItems.filter((item) => item.kind === "quarantine").length,
    [visibleItems],
  );

  const clampedIndex =
    visibleItems.length === 0
      ? 0
      : Math.min(focusedIndex, visibleItems.length - 1);

  const jumpToItem = (item: NeedsYouItem) => {
    if (item.taskId && onJumpToTask) {
      onJumpToTask(item.taskId);
      return;
    }
    if (item.conversationId && onJumpToConversation) {
      onJumpToConversation(item.conversationId, item.botId);
      return;
    }
    if (item.kind === "quarantine" && onOpenVault) {
      onOpenVault();
      return;
    }
    if (item.kind === "routine" && onOpenRoutines) {
      onOpenRoutines();
    }
  };

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (visibleItems.length === 0) return;

    const key = event.key.toLowerCase();
    if (event.key === "ArrowDown" || key === "j") {
      event.preventDefault();
      setFocusedIndex((clampedIndex + 1) % visibleItems.length);
      return;
    }
    if (event.key === "ArrowUp" || key === "k") {
      event.preventDefault();
      setFocusedIndex(
        (clampedIndex - 1 + visibleItems.length) % visibleItems.length,
      );
      return;
    }

    const current = visibleItems[clampedIndex];
    if (!current) return;

    if (event.key === "Enter") {
      // Only handle Enter on the card container itself so focused inner buttons run their own click.
      if ((event.target as { tagName?: string } | null)?.tagName === "BUTTON") {
        return;
      }
      event.preventDefault();
      jumpToItem(current);
      return;
    }

    if (
      current.approval &&
      onRespondApproval &&
      busyApprovalId !== current.approval.id
    ) {
      if (key === "y") {
        event.preventDefault();
        void onRespondApproval(current.approval, "approve", "once");
      } else if (key === "a" && canAlways(current.approval)) {
        event.preventDefault();
        void onRespondApproval(current.approval, "approve", "always_device");
      } else if (key === "a" && canScreenSession(current.approval)) {
        event.preventDefault();
        void onRespondApproval(current.approval, "approve", "screen_session");
      } else if (key === "d" || key === "n") {
        event.preventDefault();
        void onRespondApproval(current.approval, "deny", "once");
      }
      return;
    }

    if (
      current.quarantine &&
      !discardingAllQuarantines &&
      busyQuarantineId !== current.quarantine.id
    ) {
      if (key === "s" && onSaveQuarantineToVault) {
        event.preventDefault();
        void onSaveQuarantineToVault(current.quarantine);
      } else if (key === "d" && onDiscardQuarantine) {
        event.preventDefault();
        void onDiscardQuarantine(current.quarantine);
      }
    }
  };

  return (
    <section
      aria-label="Needs You inbox"
      data-testid="needs-you-inbox"
      className="flex min-h-0 flex-1 flex-col gap-3"
    >
      {activeCategories.length > 2 ? (
        <div
          role="tablist"
          aria-label="Filter triage items"
          className="flex flex-wrap items-center gap-1"
        >
          {activeCategories.map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setFilter(tab.id);
                  setFocusedIndex(0);
                }}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                  active
                    ? "border-accent bg-accent/15 font-medium text-fg"
                    : "border-border bg-surface text-muted hover:bg-surface-2 hover:text-fg"
                }`}
              >
                <span>{tab.label}</span>
                <span className="font-mono text-[11px] opacity-80">
                  {categoryCounts[tab.id]}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {visibleItems.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-card border border-dashed border-border bg-surface/60 px-4 py-10 text-center">
          <p className="text-sm font-medium text-fg">All clear</p>
          <p className="mt-1 text-xs text-muted">
            No pending approvals, blocked tasks, external app requests, or
            failed routines.
          </p>
        </div>
      ) : (
        <>
          {visibleQuarantineCount >= 1 &&
          (onOpenVault ||
            (visibleQuarantineCount >= 2 && onDiscardAllQuarantines)) ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-warning/35 bg-warning/10 px-3 py-2">
              <span className="text-xs font-medium text-fg">
                {visibleQuarantineCount === 1
                  ? "1 held secret waiting"
                  : `${visibleQuarantineCount} held secrets waiting`}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {onOpenVault ? (
                  <button
                    type="button"
                    onClick={onOpenVault}
                    className="min-h-9 rounded-card border border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-surface-2"
                  >
                    Secret Vault →
                  </button>
                ) : null}
                {visibleQuarantineCount >= 2 && onDiscardAllQuarantines ? (
                  <button
                    type="button"
                    disabled={
                      discardingAllQuarantines || busyQuarantineId !== undefined
                    }
                    onClick={() => void onDiscardAllQuarantines()}
                    className="min-h-9 rounded-card border border-border bg-surface px-3 py-1.5 text-xs font-medium text-fg hover:bg-surface-2 disabled:opacity-50"
                  >
                    {discardingAllQuarantines ? "Dismissing…" : "Dismiss all"}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          {quarantineBulkError ? (
            <p role="alert" className="text-xs text-danger">
              {quarantineBulkError}
            </p>
          ) : null}
          <p className="kbd-hint text-[11px] text-muted">
            Shortcuts: <kbd className="font-mono">↑↓</kbd> select ·{" "}
            <kbd className="font-mono">Y</kbd> approve ·{" "}
            <kbd className="font-mono">A</kbd> always ·{" "}
            <kbd className="font-mono">S</kbd> save ·{" "}
            <kbd className="font-mono">D</kbd> deny/dismiss ·{" "}
            <kbd className="font-mono">↵</kbd> open
          </p>
          <div
            role="listbox"
            aria-label="Triage items"
            onKeyDown={onListKeyDown}
            className="flex flex-col gap-2.5 outline-none"
          >
            {visibleItems.map((item, idx) => {
              const selected = idx === clampedIndex;
              const badge = KIND_BADGE[item.kind];
              const remaining = formatTimeRemaining(item.expiresAt, now);
              const approval = item.approval;
              const quarantine = item.quarantine;
              const busy =
                approval !== undefined && busyApprovalId === approval.id;
              const qBusy =
                quarantine !== undefined &&
                (discardingAllQuarantines ||
                  busyQuarantineId === quarantine.id);
              const err =
                approval !== undefined && approvalError?.id === approval.id
                  ? approvalError.message
                  : quarantine !== undefined &&
                      quarantineError?.id === quarantine.id
                    ? quarantineError.message
                    : undefined;

              return (
                <div
                  key={item.id}
                  role="option"
                  aria-selected={selected}
                  tabIndex={0}
                  data-testid={`needs-you-item-${item.kind}`}
                  onFocus={() => setFocusedIndex(idx)}
                  onClick={() => setFocusedIndex(idx)}
                  onKeyDown={(e) => {
                    if (e.key === " ") {
                      setFocusedIndex(idx);
                    }
                  }}
                  className={`flex flex-col rounded-card border bg-surface transition-colors focus:outline-none ${
                    quarantine ? "gap-1.5 p-2.5" : "gap-2 p-3"
                  } ${
                    selected
                      ? "border-accent ring-1 ring-accent/35"
                      : "border-border hover:border-accent/40"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                      {item.externalAppName ? (
                        <span className="rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-muted">
                          {visible(item.externalAppName)}
                        </span>
                      ) : null}
                      {item.deviceName ? (
                        <span className="rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-muted">
                          on {visible(item.deviceName)}
                        </span>
                      ) : null}
                    </div>
                    {remaining ? (
                      <span className="shrink-0 font-mono text-[11px] text-muted">
                        {remaining}
                      </span>
                    ) : null}
                  </div>

                  <div className="min-w-0">
                    <h3 className="truncate text-sm font-semibold text-fg">
                      {visible(item.title)}
                    </h3>
                    <p
                      className={`mt-0.5 break-words text-xs text-muted ${
                        quarantine ? "line-clamp-2" : "line-clamp-3"
                      }`}
                    >
                      {visible(item.summary)}
                    </p>
                  </div>

                  {err ? (
                    <p role="alert" className="text-xs text-danger">
                      {err}
                    </p>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {approval && onRespondApproval ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void onRespondApproval(approval, "approve", "once")
                          }
                          className="rounded-card bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-50"
                        >
                          Approve
                          <span aria-hidden="true" className="kbd-hint">
                            {" "}
                            (Y)
                          </span>
                        </button>
                        {canAlways(approval) ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void onRespondApproval(
                                approval,
                                "approve",
                                "always_device",
                              )
                            }
                            className="rounded-card border border-border bg-bg px-2.5 py-1 text-xs text-fg hover:bg-surface-2 disabled:opacity-50"
                          >
                            Always
                            <span aria-hidden="true" className="kbd-hint">
                              {" "}
                              (A)
                            </span>
                          </button>
                        ) : canScreenSession(approval) ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void onRespondApproval(
                                approval,
                                "approve",
                                "screen_session",
                              )
                            }
                            className="rounded-card border border-border bg-bg px-2.5 py-1 text-xs text-fg hover:bg-surface-2 disabled:opacity-50"
                          >
                            Allow {SCREEN_SESSION_MINUTES}m
                            <span aria-hidden="true" className="kbd-hint">
                              {" "}
                              (A)
                            </span>
                          </button>
                        ) : null}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void onRespondApproval(approval, "deny", "once")
                          }
                          className="rounded-card border border-border bg-bg px-2.5 py-1 text-xs text-fg hover:bg-surface-2 disabled:opacity-50"
                        >
                          Deny
                          <span aria-hidden="true" className="kbd-hint">
                            {" "}
                            (D)
                          </span>
                        </button>
                      </>
                    ) : null}

                    {quarantine &&
                    (onSaveQuarantineToVault || onDiscardQuarantine) ? (
                      <>
                        {onSaveQuarantineToVault ? (
                          <button
                            type="button"
                            disabled={qBusy}
                            onClick={() =>
                              void onSaveQuarantineToVault(quarantine)
                            }
                            className="min-h-9 rounded-card bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50"
                          >
                            Save
                          </button>
                        ) : null}
                        {onDiscardQuarantine ? (
                          <button
                            type="button"
                            disabled={qBusy}
                            onClick={() => void onDiscardQuarantine(quarantine)}
                            className="min-h-9 rounded-card border border-border bg-bg px-3 py-1.5 text-xs text-fg hover:bg-surface-2 disabled:opacity-50"
                          >
                            Dismiss
                          </button>
                        ) : null}
                      </>
                    ) : null}

                    {item.routine && onRetryRoutine ? (
                      <button
                        type="button"
                        disabled={retryingRoutineId === item.routine.id}
                        onClick={() => {
                          if (item.routine) void onRetryRoutine(item.routine);
                        }}
                        className="rounded-card bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-50"
                      >
                        {retryingRoutineId === item.routine.id
                          ? "Retrying…"
                          : "Retry routine"}
                      </button>
                    ) : null}

                    {(item.taskId && onJumpToTask) ||
                    (item.conversationId && onJumpToConversation) ||
                    (item.kind === "routine" && onOpenRoutines) ? (
                      <button
                        type="button"
                        onClick={() => jumpToItem(item)}
                        className="min-h-9 rounded-card border border-border bg-surface-2 px-2.5 py-1 text-xs text-accent hover:bg-bg"
                      >
                        {item.taskId
                          ? "Jump to task →"
                          : item.conversationId
                            ? "Jump to thread →"
                            : "Open Routines →"}
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
