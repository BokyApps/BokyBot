---
title: "Background tasks, queues, and check-ins"
summary: "How BokyBot runs background tasks: lanes, concurrency, zero-token check-ins, session reuse, stall watchdogs, steering, handoffs, live progress bars, and recovery"
updated: "2027-01-02"
sources: []
---
# Background tasks, queues, and check-ins

Background tasks let the Hub owner run long, multi-step, or waiting work asynchronously in
dedicated threads (**Tasks** tab) without blocking everyday chats. Tasks are strictly
owner-only: shared bots and member accounts cannot view, spawn, or control them.

## Lanes, concurrency, and queue aging

The Hub schedules background tasks across three priority lanes so slow jobs never block quick
wins:

- **Active task cap:** Each owner can hold up to **200** active (`working`) tasks at a time
  (`TASKS_MAX`). Settled historical tasks never count toward this cap, so 180-day settled task
  retention never blocks spawning or reopening new tasks.
- **Concurrency cap:** Up to **8** concurrent active tasks by default across all bots
  (`BOKY_MAX_CONCURRENT_TASKS` raises or lowers the cap, up to a hard maximum of **32**).
- **Three lanes:** Each task is assigned to `quick` (base priority 100), `normal` (50), or
  `long` (0), either explicitly or automatically from the task's title and prompt length.
- **Fast-lane & coordinator reservation:** Dedicated `quick` reserve slots keep quick tasks
  moving even when the queue is busy, while `long` tasks are capped (at most half of total
  slots) so long-horizon audits, builds, or swarms never starve `quick` or `normal` work.
  **Coordinator tasks** (supervising active child tasks) outrank worker lanes, reserve a
  dedicated coordinator slot in the task queue so workers can never occupy 100% of slots and
  starve waking coordinators, and bypass the worker `long` cap (with Antigravity also reserving
  a dedicated coordinator runtime slot).
- **Queue aging:** Waiting tasks accumulate **+10 priority points every 60 seconds**, ensuring
  lower-priority work always advances instead of starving. Retried queue dispatches use
  bounded backoff (2 s up to 30 s).

Tasks live under **Working** (active, queued, waiting on approval, waiting for check-in, or
scheduled) or **Settled** (finished with outcome `completed` or `not_completed`), alongside
recurring **Routines** and one-off **Scheduled** tasks.

## Self-scoped routines

Any bot owned by the acting user can list, create, update/pause/resume, delete, and run its
**own** recurring routines directly with the `routines` tool on attended, non-routine,
non-delegated, non-external chats and tasks (respecting the Hub's Routines switch and the
user's unified approval mode — routine changes never inherit a sandboxed bot's YOLO mode, and
tainted conversations always ask the user directly). Non-primary bots fail closed on any
attempt to access another bot's or another user's routines, and shared-bot guests cannot use
the `routines` tool on someone else's bot. Boss retains cross-bot routine management for the
owner's bots (via `routines` with `bot`/`botId`, or `read_settings`/`change_setting`/`change_power`).

## Task tools and lifecycle

- `task_spawn` — starts a new background task in its own thread, with optional `lane`,
  `brain`, `model`, and `reasoning` overrides scoped strictly to that task.
- `task_list` — lists the owner's tasks with live state, idle duration, and active blockers.
- `task_inspect` — returns exact live state, pending approvals or person prompts, recent
  trace steps, and latest output.
- `task_steer` — sends mid-flight guidance to an active task, or cleanly stops and restarts a
  wedged or failed run when called with `restart: true`.
- `task_handoff` — transfers a task thread to another active owner bot under a clean context
  divider while preserving the conversation history.
- `task_checkin` — pauses the current turn and schedules a durable Hub wake-up timer,
  optionally with a zero-token `watch` (`tasks`, `t3_thread`, or `command`) so the Hub
  waits on child-task events or polls detached work in pure code and only wakes the model
  when state changes or a nudge fails.
- `task_cancel` — stops a running, queued, approval-paused, or check-in-waiting task and
  clears pending approvals, check-ins, and queued follow-ups. Cancelling a task is never
  blocked by settlement verification guards (post-merge integration or code readability).
- `task_settle` — marks a task `settled` (with `outcome: "completed"` or `"not_completed"`),
  or keeps/reopens it as `working` when waiting on the user. Completing a task runs built-in
  zero-token verification guards: a post-merge integration check guard for merged multi-worker
  branches (`skipIntegrationCheck: true` for documented non-code exceptions) and a code
  readability guard checking newly added/modified source and template lines for flattened
  mega-lines and crammed multi-statement lines (`skipReadabilityCheck: true` for documented
  generated/fixture exceptions).

## Check-ins, deterministic watches, session reuse, and prompt caching

Long detached jobs (builds, installs, copies, remote waits, T3 Code coding workers, or
parallel child BokyBot tasks) should never spin in shell sleep loops or runtime-local timers
— and should avoid waking a full model session just to see that a job is still running.
Instead, a bot calls `task_checkin` (30 s minimum, 300 s / 5 min default, 24 h maximum; up
to **12** plain timer wakeups for ordinary workers, or up to **40** wakeups for coordinator /
watched supervision tasks) and ends its turn:

- **Zero-token deterministic & event-driven watches (`watch`):** Pass `watch` on
  `task_checkin` so the Hub waits or polls in pure code with **0 LLM tokens** and without
  consuming the task's model check-in budget while healthy/waiting (bounded by
  `maxWaitSeconds`, default 60 min / max 24 h):
  - **`kind: "tasks"`** (event-driven child-task watcher): Watches up to **32** child
    BokyBot `taskIds` (`mode: "all_settled"` or `"any_settled"`) driven purely by Hub
    lifecycle events (**0 tokens, 0 polling**). Wakes the coordinator immediately when the
    watched children settle, or early when any child fails, needs approval/input, or stalls.
  - **`kind: "t3_thread"`** (first-class T3 Code worker watcher): Strictly validates `threadId`
    with an allowlist regex (zero arbitrary shell strings), runs `t3 thread show --messages N --json`,
    and hashes status + `itemCount` + assistant-only output (stripping ANSI/CR spinner noise
    and excluding Hub watchdog nudges so nudges can never fake progress).
  - **`kind: "command"`** (bounded device probe): Runs a non-destructive device command (15 s
    timeout, 16 KB bounded tail) checked against ReDoS-safe `doneRegex`/`errorRegex` and
    `doneExitCodes`/`errorExitCodes`, plus tail-hash stability tracking and an optional static
    nudge target (`t3_thread` or approval-gated `command`).
  - **Escalation ladder:**
    1. **Healthy forward progress -> 0 tokens:** Silently re-arms the next poll.
    2. **10-minute unchanged tail (`stallSeconds`, default 600 s) -> static nudge (0 owner tokens):**
       Sends hardcoded, injection-safe council static nudges (`1/2`, then final `2/2` after
       cooldown, capped by `maxNudges`, default 2) that instruct the worker to check state
       first, never repeat completed side effects, and either advance or emit
       `STATUS: DONE|BLOCKED|NEEDS_INPUT`. If the worker advances afterward, the owner stays
       asleep at 0 tokens.
    3. **Escalate to task-owner model only when needed:** Wakes the full task-owner model
       immediately on completion (`idle`/`completed`, `doneRegex`, `doneExitCodes`), error
       (`error`, `errorRegex`, `errorExitCodes`, 3 consecutive probe failures, or revoked
       device access), `waitingForInput`/`pendingRequestCount > 0`, `STATUS: DONE|BLOCKED|NEEDS_INPUT`,
       exhausted static nudges, or `maxWaitSeconds` expiry. Any included output tail snippet is
       fenced as untrusted data and taints the wakeup turn.
  - **Restart persistence:** Watch spec and runtime state (`lastTailHash`,
    `tailUnchangedSince`, `nudgesSent`, `lastNudgeAt`, `maxWaitAt`) persist in SQLite so Hub
    restarts never lose stall timers or duplicate nudges.
- **Plain timer wait (no `watch`):** While waiting, the Hub persists `checkinAt` and optional
  `checkinPrompt` on the task and checks due timestamps on an internal Hub timer (`setInterval`)
  with **0 LLM tokens spent** while sleeping, then wakes the bot with `[Check-in N/12]` when
  `checkinAt` arrives.
- **Self check-in fast path & watch security boundary:** In **Auto** approval mode, a working
  background task calling plain timer `task_checkin` (no `watch`) or a Hub-only
  `watch: { kind: "tasks" }` on itself outside routines, email runs, or external apps
  bypasses the Approval brain (zero device or shell execution). When a device-probing watch
  (`t3_thread` or `command`) is supplied, the tainted auto-allow shortcut is disabled,
  destructive commands are rejected outright, any non-read probe command or shell nudge
  command requires explicit approval, and device ownership plus `bot.allowedDevices` are
  re-verified on every poll (see [[bokybot-approvals-and-sandboxes]]).
- **Session reuse:** Harness runtimes (such as Claude Code and Codex) persist a session
  `resumeId` per conversation so follow-up turns and check-ins resume the live session instead
  of replaying full history. If the runtime reports a lost or corrupted session, the Hub
  starts a fresh session with a compact sanitized handoff summary.
- **Prompt caching:** Anthropic and OpenAI-compatible providers place ephemeral prompt-cache
  breakpoints on stable instructions, tool definitions, and conversation prefixes, recording
  cached reads in `cachedInputTokens`.

## Stall watchdogs and restart recovery

- **Zero-token-first 5-minute progress watchdog:** Every **5 minutes** during an active turn,
  deterministic Hub code evaluates trace progress first (step delta, SHA-256 tail hash of
  recent non-watchdog steps with ANSI/CR normalization, in-flight long-command grace of 30 min
  for builds/tests/installs, 3x identical `(tool, canonicalArgs)` call loop detection, 3x
  identical normalized error loop detection, and 4x consecutive failing tool error storms):
  - **Healthy progress -> 0 tokens:** Skips the auxiliary LLM judge completely.
  - **Deterministic loop/error storm or 10-minute unchanged tail -> static nudge first (0 judge tokens):**
    On API-brain runs, injects the hardcoded council static nudge (capped at 2 nudges with a
    5-minute cooldown) before spending any judge tokens.
  - **Auxiliary LLM judge escalation only when nudges fail (or on unsupported harness stalls):**
    Only after static nudges fail to advance state (or when a harness turn hits a deterministic
    loop/stall) does the Hub call the stateless auxiliary judge on the last 40 trace steps
    (60 s timeout), replying strictly `PROGRESS` or `STUCK: <reason>` (defaulting to `PROGRESS`
    when unsure; never kills a run on a false positive, and never repeats judge calls on an
    already-escalated unchanged tail).
- **Automatic stall recovery:** Stalled background tasks automatically schedule up to **2**
  recovery attempts (`MAX_TASK_STALL_RECOVERIES`), clearing the runtime session on the second
  attempt so a wedged session gets a clean slate.
- **Hub restart recovery & per-turn usage reconciliation:** After a Hub restart, interrupted
  working tasks automatically resume with a restart-recovery prompt telling the bot to inspect
  current workspace state first so completed work is not duplicated. Token usage is persisted
  incrementally after every completed model turn and reconciled on restart, crash, or cancel
  (including Antigravity transcripts) so interrupted runs never report `$0`; lightweight
  token usage for Approval brain judge and watchdog LLM calls is recorded when they fire.
  Bots can inspect their own task token and metered USD spend (including rolled-up same-bot
  child tasks and subagent runs) via the read-only `usage_summary` tool; see
  [[bokybot-subscriptions-and-usage]].
- **Post-merge integration gate (multi-worker & swarm tasks):** Whenever a task merges,
  rebases, or cherry-picks worker branches, settling the task as `completed` checks that a
  real passing integration pass (typecheck, build, test suite, or cross-slice runtime import
  check — never syntax-only `node --check`) ran after the final merge, catching cross-slice
  export mismatches before handoff.
- **Code readability gate (zero-token diff guard):** When a coding task writes or edits
  source or template files, BokyBot runs a fast, deterministic (0-token) readability audit
  on newly added/modified lines — surfacing an immediate `[readability warning]` on
  `files_write` / `files_edit` and blocking `task_settle` (`completed`) if unresolved
  flattened HTML/JSX/CSS mega-lines, crammed `;`-chained multi-statement lines, or densely
  packed golfed code lines remain. It automatically ignores non-coding tasks, lockfiles,
  data/JSON/SQL/doc files, minified/generated/vendor/cache files, snapshots, fixtures, SVG
  paths, data URIs, and long URLs, and clears findings as soon as the worker unpacks the
  lines, deletes the file (or its parent directory), or runs formatters covering those file
  types — and skips local-host files that no longer exist on disk (`skipReadabilityCheck:
  true` is available only for documented generated/fixture exceptions).

## Self-healing error recovery and Backup Brain failover

- **Fail-closed classification:** Explicit user stops, denied approvals, policy or safety
  refusals, and budget limits are never retried.
- **Primary retries & bloat resets:** Transient provider/runtime errors retry up to **2**
  times on the primary brain with backoff (`15 s`, `45 s`). If the Hub detects session bloat
  (high step count, high input tokens, or screenshot accumulation) or a context-length /
  corrupted-session error, it resets the runtime session and continues with a sanitized,
  fenced handoff summary.
- **Separate recovery counters & accurate idle tracking:** Stall recoveries and crash-restart
  recoveries use separate persistent counters so crash restarts never prematurely exhaust stall
  budgets (or vice versa), watchdog nudge messages are ignored when measuring last real task
  activity so nudges never mask stalled tasks, and watch evaluators enforce hard `maxWaitSeconds`
  deadlines with unified stall-escalation ladders and cumulative nudge preservation.
- **Backup Brain failover:** On "big" errors (quota/credits/429, auth/401/403, unavailable
  model/404) or once primary retries are exhausted, tasks automatically fail over to the
  configured **Backup Brain** (including Antigravity or a different model on the same
  multi-model brain; tracking the full set of already-tried `(brain, model)` pairs to prevent
  ping-pong loops; up to **1** backup retry; **4** total recoveries max). Failover only
  switches brain/model fields — sandbox, device access, tools, approvals, sticky taint, and
  harness account ownership are never relaxed, and an API-only bot never escalates to a harness
  backup brain.

## Live granular progress bars

Tasks stream live progress bars to the **Tasks** UI, task list summaries, and the compact
**active background tasks pill** right above the chat composer:

- Checklist updates from `todo`, `todowrite`, `update_steps`, or `write_todos` power ordered
  step lists and completion percentages, supplemented by micro-activity updates.
- Event persistence is throttled (4 s between micro-activity broadcasts, 400 ms hard floor for
  checklist updates) so active loops never flood SQLite events.
- Waiting labels are derived strictly from tool categories (for example, "Needs your approval
  to run a command") and never expose raw shell commands, file paths, or environment variables.
- **In-chat active tasks pill:** While chatting with a bot in its main or topical chats, a
  compact pill right above the composer shows how many owner-owned background tasks that bot
  currently has active. Its live status dot (and each row dot inside the expanded popover)
  reflects live health at a glance with **red > yellow > green** precedence: pulsing **green**
  when all tasks are actively running, steady **yellow/amber** when no task has a problem and
  at least one is idle, queued, waiting for check-in, or waiting for approval/input, and
  steady **red** whenever any task is stalled, failed, or errored. Hovering on desktop or
  tapping on mobile expands the live progress list with zero extra polling, and clicking any
  row opens that exact task in **Tasks** (see [[bokybot-chat]]).
- **Sidebar avatar task count badge:** Each bot avatar in the sidebar displays a matching
  live count in its top-left corner whenever that bot has active background tasks owned by
  you (hidden at 0, switching to warm amber when any task needs attention). Clicking or
  tapping the number toggles the same compact live tasks popover as the in-chat pill,
  scoped to that bot's active tasks without changing your current chat, and clicking any
  row jumps straight to that task in **Tasks**.

## Per-task brain routing and swarm control

- A bot (or the owner) can pick a specific `brain`, `model`, and `reasoning` effort for one
  task without altering the bot's default settings.
- Per-bot guardrails (**Allow subtask models** and **Allow other brains** in **Settings →
  Bots**) enforce a **Downgrade Free, Upgrade / Cross-Brain Asks Approval** policy and only
  target brains the user has access to; see [[bokybot-bots-and-brains]].
- Each brain's **Allow swarm** toggle controls whether background tasks on that brain may
  spawn multiple parallel subagents or at most one focused worker.
- **Live swarm and subagent visibility:** Whenever a task runs subagents, native swarms
  (Antigravity, Claude Code, Codex, Grok, OpenCode), delegated bots, or spawned child tasks,
  the Hub tracks how many agents are involved (active vs. total while running, total once
  done) and resolves each agent's human-readable model name (inheriting the parent task's
  model when none is specified). The **Tasks** view, task cards, and active-tasks popover
  update in real time as agents spawn, switch models, or finish, preserve the summary after
  reload or settlement, and stay hidden on ordinary single-agent tasks.

## Retention and engineering discipline

- **180-day settled task retention:** Settled background task threads (along with their
  messages, runs, and traces) are retained for **180 days (6 months)** by default instead of
  being pruned after 7 days. Hub owners can adjust the retention window via the
  `historyRetentionDays` Hub setting or `BOKY_HISTORY_RETENTION_DAYS` (`7`–`3650` days).
- **Engineering discipline on coding tasks:** Coding task prompts include concise guidance
  alongside the code readability gate — measure before/after on performance or cost claims
  ("no number, no theory"), rank PRs and reports by Win Size and Risk (`Low` / `Medium` /
  `High`), run an Adversarial Defender check across configs, entry points, build scripts, and
  dynamic imports before deleting code, stop optimization loops after 2 consecutive empty
  rounds, route bulk read-only triage workers to fast low-cost models via per-task brain
  overrides, and require explicit approval before merging or touching auth, billing,
  migrations, or bulk deletes.

## Related

- [[bokybot-bots-and-brains]]
- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-chat]]
- [[bokybot-settings]]
- [[bokybot-faq]]
