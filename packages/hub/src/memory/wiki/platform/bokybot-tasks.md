---
title: "Background tasks, queues, and check-ins"
summary: "How BokyBot runs background tasks: lanes, concurrency, zero-token check-ins, session reuse, stall watchdogs, steering, handoffs, live progress bars, and recovery"
updated: "2026-12-23"
sources: []
---
# Background tasks, queues, and check-ins

Background tasks let the Hub owner run long, multi-step, or waiting work asynchronously in
dedicated threads (**Tasks** tab) without blocking everyday chats. Tasks are strictly
owner-only: shared bots and member accounts cannot view, spawn, or control them.

## Lanes, concurrency, and queue aging

The Hub schedules background tasks across three priority lanes so slow jobs never block quick
wins:

- **Concurrency cap:** Up to **8** concurrent active tasks by default across all bots
  (`BOKY_MAX_CONCURRENT_TASKS` raises or lowers the cap, up to a hard maximum of **32**).
- **Three lanes:** Each task is assigned to `quick` (base priority 100), `normal` (50), or
  `long` (0), either explicitly or automatically from the task's title and prompt length.
- **Fast-lane reservation & long cap:** Dedicated `quick` reserve slots keep quick tasks
  moving even when the queue is busy, while `long` tasks are capped (at most half of total
  slots) so long-horizon audits, builds, or swarms never starve `quick` or `normal` work.
- **Queue aging:** Waiting tasks accumulate **+10 priority points every 60 seconds**, ensuring
  lower-priority work always advances instead of starving. Retried queue dispatches use
  bounded backoff (2 s up to 30 s).

Tasks live under **Working** (active, queued, waiting on approval, waiting for check-in, or
scheduled) or **Settled** (finished with outcome `completed` or `not_completed`), alongside
recurring **Routines** and one-off **Scheduled** tasks.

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
  optionally with a zero-token deterministic `watch` (`t3_thread` or `command`) so the Hub
  polls in pure code and only wakes the model when state changes or a nudge fails.
- `task_cancel` — stops a running, queued, approval-paused, or check-in-waiting task and
  clears pending approvals, check-ins, and queued follow-ups.
- `task_settle` — marks a task `settled` (with `outcome: "completed"` or `"not_completed"`),
  or keeps/reopens it as `working` when waiting on the user.

## Check-ins, deterministic watches, session reuse, and prompt caching

Long detached jobs (builds, installs, copies, remote waits, T3 Code coding workers) should
never spin in shell sleep loops or runtime-local timers — and should avoid waking a full
model session just to see that a job is still running. Instead, a bot calls `task_checkin`
(30 s minimum, 300 s / 5 min default, 24 h maximum; up to **12** model check-in wakeups per
task) and ends its turn:

- **Zero-token deterministic watches (`watch`):** Pass `watch` on `task_checkin` so the Hub
  polls in pure code on each interval with **0 LLM tokens** and without consuming
  `MAX_TASK_CHECKINS` (bounded by `maxWaitSeconds`, default 60 min / max 24 h, and a 240-poll
  safety cap):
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
  background task calling plain timer `task_checkin` (no `watch`) on itself outside routines,
  email runs, or external apps bypasses the Approval brain. When `watch` is supplied, the
  tainted auto-allow shortcut is disabled, destructive commands are rejected outright, any
  non-read probe command or shell nudge command requires explicit approval, and device
  ownership plus `bot.allowedDevices` are re-verified on every poll (see
  [[bokybot-approvals-and-sandboxes]]).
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
- **Hub restart recovery:** After a Hub restart, interrupted working tasks automatically
  resume with a restart-recovery prompt telling the bot to inspect current workspace state
  first so completed work is not duplicated.

## Self-healing error recovery and Backup Brain failover

- **Fail-closed classification:** Explicit user stops, denied approvals, policy or safety
  refusals, and budget limits are never retried.
- **Primary retries & bloat resets:** Transient provider/runtime errors retry up to **2**
  times on the primary brain with backoff (`15 s`, `45 s`). If the Hub detects session bloat
  (high step count, high input tokens, or screenshot accumulation) or a context-length /
  corrupted-session error, it resets the runtime session and continues with a sanitized,
  fenced handoff summary.
- **Backup Brain failover:** On "big" errors (quota/credits/429, auth/401/403, unavailable
  model/404) or once primary retries are exhausted, tasks automatically fail over to the
  configured **Backup Brain** (up to **1** backup retry; **4** total recoveries max). Failover
  only switches brain/model fields — sandbox, device access, tools, approvals, and sticky
  taint are never relaxed, and Antigravity is never used as a Backup Brain.

## Live granular progress bars

Tasks stream live progress bars to the **Tasks** UI and task list summaries:

- Checklist updates from `todo`, `todowrite`, `update_steps`, or `write_todos` power ordered
  step lists and completion percentages, supplemented by micro-activity updates.
- Event persistence is throttled (4 s between micro-activity broadcasts, 400 ms hard floor for
  checklist updates) so active loops never flood SQLite events.
- Waiting labels are derived strictly from tool categories (for example, "Needs your approval
  to run a command") and never expose raw shell commands, file paths, or environment variables.

## Per-task brain routing and swarm control

- A bot (or the owner) can pick a specific `brain`, `model`, and `reasoning` effort for one
  task without altering the bot's default settings.
- Per-brain guardrails (**Allow subtask models** and **Allow other brains**) enforce a
  **Downgrade Free, Upgrade / Cross-Brain Asks Approval** policy; see
  [[bokybot-bots-and-brains]].
- Each brain's **Allow swarm** toggle controls whether background tasks on that brain may
  spawn multiple parallel subagents or at most one focused worker.

## Related

- [[bokybot-bots-and-brains]]
- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-chat]]
- [[bokybot-settings]]
- [[bokybot-faq]]
