/**
 * Desktop Split-Pane & Worktree Diff Supervision Drawer
 * (`packages/ui/src/shell/SplitSupervisionDrawer.tsx`).
 *
 * - On desktop (`lg+`), docks cleanly as a right-hand split column beside the main view.
 * - On smaller viewports (`< lg`), opens as a responsive dismissible slide-over drawer.
 * - Three power-user tabs:
 *   1. `Live Supervision & Diffs` (streaming tool calls, elapsed timers, aggregated run diffs)
 *   2. `Needs You` (unified triage inbox with inline actions & Y/A/D keyboard shortcuts)
 *   3. `Worktree Diff` (live read-only `git.workspace.diff` unified diff inspection)
 *
 * Pure React text nodes (INV-21: zero `dangerouslySetInnerHTML`, zero `<svg>`/`<img>`).
 */
import type { HubClient } from "@bokybot/client";
import type {
  Approval,
  ApprovalScope,
  Bot,
  Device,
  GitWorkspaceDiffEntry,
  Routine,
  Run,
  SecretQuarantine,
  TaskId,
  TraceStep,
} from "@bokybot/protocol";
import { TERMINAL_RUN_STATUSES } from "@bokybot/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ApprovalDecision } from "../chat/ApprovalCard.tsx";
import {
  aggregateRunDiffs,
  pairRunToolCalls,
  ToolSupervisionList,
} from "../chat/LiveSupervisionBar.tsx";
import { formatUsage } from "../chat/TracePanel.tsx";
import { parseUnifiedDiff, UnifiedDiffView } from "../chat/UnifiedDiffView.tsx";
import { NeedsYouInbox } from "../inbox/NeedsYouInbox.tsx";
import type { NeedsYouItem } from "../inbox/needs-you.ts";
import { visible } from "../shared/text.ts";
import type { SplitPaneTab } from "./power-user-context.tsx";

const SPLIT_TABS: readonly { id: SplitPaneTab; label: string }[] = [
  { id: "supervision", label: "Supervision" },
  { id: "needs_you", label: "Needs You" },
  { id: "worktree_diff", label: "Worktree Diff" },
];

export interface SplitSupervisionDrawerProps {
  client: HubClient;
  tab: SplitPaneTab;
  onTabChange: (tab: SplitPaneTab) => void;
  onClose: () => void;
  activeBot?: Bot | undefined;
  isActiveBotOwned?: boolean | undefined;
  activeRun?: Run | undefined;
  latestRun?: Run | undefined;
  stepsByRun: Readonly<Record<string, readonly TraceStep[]>>;
  devices: readonly Device[];
  stoppingRunId?: string | undefined;
  onStopRun?: ((runId: string) => void) | undefined;
  needsYouItems: readonly NeedsYouItem[];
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

export function SplitSupervisionDrawer({
  client,
  tab,
  onTabChange,
  onClose,
  activeBot,
  isActiveBotOwned = false,
  activeRun,
  latestRun,
  stepsByRun,
  devices,
  stoppingRunId,
  onStopRun,
  needsYouItems,
  now,
  busyApprovalId,
  approvalError,
  busyQuarantineId,
  discardingAllQuarantines,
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
}: SplitSupervisionDrawerProps) {
  const inspectedRun = activeRun ?? latestRun;
  const inspectedSteps = inspectedRun
    ? (stepsByRun[inspectedRun.id] ?? [])
    : [];
  const isLiveRun =
    inspectedRun !== undefined &&
    !TERMINAL_RUN_STATUSES.includes(inspectedRun.status);

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!isLiveRun || tab !== "supervision") return;
    const id = setInterval(() => setNowMs(Date.now()), 300);
    return () => clearInterval(id);
  }, [isLiveRun, tab]);

  const pairedCalls = useMemo(
    () => pairRunToolCalls(inspectedSteps),
    [inspectedSteps],
  );
  const runDiffs = useMemo(() => aggregateRunDiffs(pairedCalls), [pairedCalls]);

  // Worktree diff loader via read-only `git.workspace.diff` RPC
  const [worktreeEntries, setWorktreeEntries] = useState<
    readonly GitWorkspaceDiffEntry[]
  >([]);
  const [worktreeLoading, setWorktreeLoading] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string | undefined>(
    undefined,
  );

  const loadWorktreeDiff = useCallback(async () => {
    if (!activeBot || !isActiveBotOwned) {
      setWorktreeEntries([]);
      setWorktreeError(undefined);
      return;
    }
    setWorktreeLoading(true);
    setWorktreeError(undefined);
    try {
      const res =
        typeof client.gitWorkspaceDiff === "function"
          ? await client.gitWorkspaceDiff({ botId: activeBot.id })
          : ((await client.request("git.workspace.diff", {
              botId: activeBot.id,
            })) as { entries: GitWorkspaceDiffEntry[] });
      setWorktreeEntries(res.entries ?? []);
    } catch {
      setWorktreeError("Could not read workspace git diff.");
    } finally {
      setWorktreeLoading(false);
    }
  }, [activeBot, client, isActiveBotOwned]);

  // Auto-refresh worktree diff when tab opens, active bot changes, or active run settles.
  const activeRunStatus = activeRun?.status;
  useEffect(() => {
    void activeRunStatus;
    if (tab !== "worktree_diff") return;
    void loadWorktreeDiff();
  }, [activeRunStatus, loadWorktreeDiff, tab]);

  const paneContent = (
    <aside
      aria-label="Power-user split pane"
      data-testid="split-supervision-drawer"
      className="flex h-full w-full flex-col border-l border-border bg-surface"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2">
        <div
          role="tablist"
          aria-label="Split pane views"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {SPLIT_TABS.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onTabChange(item.id)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-card px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "bg-accent/15 text-accent"
                    : "text-muted hover:bg-surface-2 hover:text-fg"
                }`}
              >
                <span>{item.label}</span>
                {item.id === "needs_you" && needsYouItems.length > 0 ? (
                  <span className="rounded-full bg-warning/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-warning">
                    {needsYouItems.length}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          aria-label="Close split pane"
          title="Close split pane"
          onClick={onClose}
          className="rounded-card px-2 py-1 text-xs text-muted hover:bg-surface-2 hover:text-fg"
        >
          ✕
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {tab === "needs_you" ? (
          <NeedsYouInbox
            items={needsYouItems}
            now={now}
            busyApprovalId={busyApprovalId}
            approvalError={approvalError}
            busyQuarantineId={busyQuarantineId}
            discardingAllQuarantines={discardingAllQuarantines}
            quarantineError={quarantineError}
            quarantineBulkError={quarantineBulkError}
            retryingRoutineId={retryingRoutineId}
            onRespondApproval={onRespondApproval}
            onSaveQuarantineToVault={onSaveQuarantineToVault}
            onDiscardQuarantine={onDiscardQuarantine}
            onDiscardAllQuarantines={onDiscardAllQuarantines}
            onOpenVault={onOpenVault}
            onJumpToConversation={onJumpToConversation}
            onJumpToTask={onJumpToTask}
            onOpenRoutines={onOpenRoutines}
            onRetryRoutine={onRetryRoutine}
          />
        ) : tab === "worktree_diff" ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="truncate text-sm font-semibold text-fg">
                  {activeBot
                    ? `${visible(activeBot.name)} Worktree Diff`
                    : "Workspace Git Diff"}
                </h3>
                <p className="text-xs text-muted">
                  Read-only unified diff across cloned repositories and
                  workspace
                </p>
              </div>
              {activeBot && isActiveBotOwned ? (
                <button
                  type="button"
                  disabled={worktreeLoading}
                  onClick={() => void loadWorktreeDiff()}
                  className="shrink-0 rounded-card border border-border bg-bg px-2.5 py-1 text-xs text-fg hover:bg-surface-2 disabled:opacity-50"
                >
                  {worktreeLoading ? "Refreshing…" : "↻ Refresh"}
                </button>
              ) : null}
            </div>

            {!activeBot ? (
              <p className="rounded-card border border-dashed border-border px-3 py-6 text-center text-xs text-muted">
                Select a bot to inspect its Git workspace diff.
              </p>
            ) : !isActiveBotOwned ? (
              <p className="rounded-card border border-dashed border-border px-3 py-6 text-center text-xs text-muted">
                Workspace diffs are available for bots you own.
              </p>
            ) : worktreeError ? (
              <p role="alert" className="text-xs text-danger">
                {worktreeError}
              </p>
            ) : worktreeEntries.length === 0 && !worktreeLoading ? (
              <p className="rounded-card border border-dashed border-border px-3 py-6 text-center text-xs text-muted">
                No Git repositories found in {visible(activeBot.name)}&apos;s
                workspace yet.
              </p>
            ) : (
              worktreeEntries.map((entry) => {
                const parsedFiles = parseUnifiedDiff(entry.diff, entry.label);
                return (
                  <section
                    key={`${entry.label}:${entry.headSha}`}
                    className="flex flex-col gap-2 rounded-card border border-border bg-bg p-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-fg">
                          {visible(entry.label)}
                        </span>
                        {entry.branch ? (
                          <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-accent">
                            {visible(entry.branch)}
                          </span>
                        ) : null}
                        {entry.headSha ? (
                          <span className="font-mono text-[11px] text-muted">
                            @{visible(entry.headSha.slice(0, 7))}
                          </span>
                        ) : null}
                      </div>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          entry.dirty
                            ? "bg-warning/15 text-warning"
                            : "bg-ok/15 text-ok"
                        }`}
                      >
                        {entry.dirty
                          ? `${entry.changedFiles} changed`
                          : "Clean"}
                      </span>
                    </div>

                    {entry.untrackedFiles.length > 0 ? (
                      <div className="rounded border border-border bg-surface px-2.5 py-1.5 text-xs">
                        <span className="font-medium text-muted">
                          Untracked ({entry.untrackedFiles.length}):{" "}
                        </span>
                        <span className="font-mono text-[11px] text-fg">
                          {entry.untrackedFiles.map(visible).join(", ")}
                        </span>
                      </div>
                    ) : null}

                    {parsedFiles.length > 0 ? (
                      <UnifiedDiffView files={parsedFiles} />
                    ) : entry.dirty ? (
                      <p className="text-xs text-muted">
                        Working tree has untracked or binary changes without
                        text hunks.
                      </p>
                    ) : (
                      <p className="text-xs text-muted">
                        Working tree matches HEAD with no uncommitted changes.
                      </p>
                    )}

                    {entry.truncated ? (
                      <p className="text-[11px] text-muted">
                        Diff output truncated at Hub safety cap.
                      </p>
                    ) : null}
                  </section>
                );
              })
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {!inspectedRun ? (
              <p className="rounded-card border border-dashed border-border px-3 py-8 text-center text-xs text-muted">
                Start or select a conversation to watch live tool calls and file
                diffs here.
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-bg px-3 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      {isLiveRun ? (
                        <span aria-hidden="true" className="live-dot" />
                      ) : null}
                      <span className="text-xs font-semibold text-fg">
                        Run {inspectedRun.status.replaceAll("_", " ")}
                      </span>
                    </div>
                    {formatUsage(inspectedRun) ? (
                      <p className="mt-0.5 font-mono text-[11px] text-muted">
                        {formatUsage(inspectedRun)} tokens
                      </p>
                    ) : null}
                  </div>
                  {isLiveRun && onStopRun ? (
                    <button
                      type="button"
                      disabled={stoppingRunId === inspectedRun.id}
                      onClick={() => onStopRun(inspectedRun.id)}
                      className="rounded-card border border-danger/50 bg-danger/10 px-2.5 py-1 text-xs font-medium text-danger hover:bg-danger/20 disabled:opacity-50"
                    >
                      {stoppingRunId === inspectedRun.id
                        ? "Stopping…"
                        : "■ Stop"}
                    </button>
                  ) : null}
                </div>

                {runDiffs.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">
                      File Edits ({runDiffs.length})
                    </h3>
                    <UnifiedDiffView files={runDiffs} />
                  </div>
                ) : null}

                <div className="flex flex-col gap-1.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">
                    Tool Calls ({pairedCalls.length})
                  </h3>
                  <ToolSupervisionList
                    calls={pairedCalls}
                    devices={devices}
                    nowMs={nowMs}
                  />
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );

  return (
    <>
      {/* Desktop (`lg+`) docked right-hand split pane */}
      <div className="hidden min-h-0 w-[25rem] shrink-0 lg:flex xl:w-[28rem]">
        {paneContent}
      </div>

      {/* Mobile / tablet (`< lg`) responsive slide-over drawer */}
      <div className="fixed inset-0 z-40 flex justify-end lg:hidden">
        <button
          type="button"
          tabIndex={-1}
          aria-label="Close split pane backdrop"
          onClick={onClose}
          className="fixed inset-0 bg-black/40"
        />
        <div className="relative z-10 flex h-full w-[min(26rem,92vw)] flex-col">
          {paneContent}
        </div>
      </div>
    </>
  );
}
