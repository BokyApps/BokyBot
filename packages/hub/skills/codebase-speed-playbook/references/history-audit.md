# History & Telemetry Audit (`COMPUTE WINS`, `TOOL CALL WINS`, History-to-Evals)

Reference material for `codebase-speed-playbook`. Mine up to 6 months (180 days,
BokyBot's built-in retention default) of Hub telemetry and fleet agent history
to find concrete compute bottlenecks, slow tools, and repeatable agent failures.

## Step 1 — Pull zero-token Hub telemetry first (fast single call)

Start with `tool_telemetry` before touching raw logs:

- Call `tool_telemetry({ days: 180, sortBy: "total_duration", limit: 30 })` to rank total time sinks.
- Call `tool_telemetry({ days: 180, sortBy: "p95_duration", limit: 20 })` to expose tail-latency spikes.
- Call `tool_telemetry({ days: 180, sortBy: "errors", limit: 20 })` to list recurring failure hotspots and error categories.
- Inspect `runWait` (`queuedRuns`, `avgQueueWaitMs`, `p95QueueWaitMs`, `maxQueueWaitMs`) to separate queue/concurrency bottlenecks from tool execution time.

Pair with `history_search` / `history_list` / `history_read` only on the
specific threads or failure patterns flagged by `tool_telemetry` (never scrape
giant raw transcripts blindly).

When auditing a developer fleet beyond the Hub DB, also check managed runtime
transcript stores (Claude Code retains 180 days via `cleanupPeriodDays`, plus
Codex and Antigravity session histories) using cheap-model read-only worker
passes (`task_brains` + `task_spawn` `brainOverride`) to summarize recurring
patterns per shard.

## Step 2 — Classify into three actionable buckets

### A. Compute Bottlenecks (`COMPUTE WINS`)
Look for repeated heavy local/remote compute:
- Full test suites or monorepo builds rerun on trivial edits
- Slow typechecks, cold caches, uncached installs, or serial steps that can run in parallel
- Long run queue wait times (`runWait.p95QueueWaitMs`) from undersized worker/concurrency caps or long-lane starvation

For each candidate: record current frequency × median/p95 wall time over 30–180 days, projected time saved per month, and Risk (`Low` / `Medium` / `High`).

### B. Slow Tool Calls (`TOOL CALL WINS`)
Look at the top `totalDurationMs` and `p95DurationMs` rows from `tool_telemetry`:
- Shell commands or searches scanning `node_modules` / build artifacts / git objects
- Redundant sequential tool calls that should be batched or cached
- High `avgQueueWaitMs` on tool calls (frequent approval pauses on benign read-only patterns)
- High-timeout tools (`timeoutCalls > 0`) needing narrower scopes, streaming, or split commands

For each candidate: measure current p50/p95/total duration, propose the smallest fix, and re-measure after the fix ("no number, no theory").

### C. History-to-Evals (Turn recurring failures into regression checks)
Take the top recurring `failureHotspots` from `tool_telemetry` and failed runs
from `history_search`:
1. Cluster recurring failures by root cause (bad tool schema, missing hint, ambiguous skill instruction, fragile regex, stale assumption).
2. Extract **minimal, sanitized** reproduction cases (inputs + expected behavior — strip any real secrets or PII).
3. Run the eval suite against the current prompt/skill/tool to confirm it reproduces reliably (baseline pass rate).
4. Iterate on the prompt, skill, or tool fix and re-run the eval until the pass rate improves cleanly with zero regressions on existing checks.

## Step 3 — Deliverable format

Return one ranked table ordered by **Win Size** (`Small` / `Medium` / `Large` / `10x`) and **Risk** (`Low` / `Medium` / `High`):
- Bucket (`COMPUTE WIN` | `TOOL CALL WIN` | `EVAL FIX`)
- Measured baseline (calls/window, total time, p95, or failure rate)
- Proposed fix (exact file/tool/config target)
- Measured or estimated monthly time/cost saved (mark estimates explicitly until verified)
- Risk & approval needed

Apply the **2-empty-rounds stop rule** when iterating on fixes: stop once two consecutive passes yield zero measurable wins.
