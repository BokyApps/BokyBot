# Evidence-Based Useless Test Purge & Faster CI

Reference material for `codebase-speed-playbook`. Speed up local and CI test
loops by 2x–4x using hard evidence — never delete tests that actually catch
real regressions.

## Part 1 — Evidence-Based Useless Test Purge

### Step 1: Measure baseline timing
- Run the full test suite and record per-file / per-suite wall-clock durations and current CI wall time (median & p95 over the last 30 days).
- Identify the slowest 20% of test files (typically 70–85% of total wall time).

### Step 2: 10x flake run
- Run suspect or slow test files **10 times** in a loop (or with randomized order / parallel load) to expose nondeterministic timing sleeps, shared-state leaks, port collisions, and flaky assertions.
- Record exact flake rate (`x/10`) and root cause for each flaky test.

### Step 3: 30-day CI & local failure mining (Protect "Good Tests"!)
**Never delete a test blindly.** Mine the last **30 days** of:
- CI workflow runs / failed checks (e.g. GitHub Actions history)
- Local test failures in git history, PR review fixes, and BokyBot `tool_telemetry` / `history_search`

Mark every test that caught a **real bug or regression** (not an infra/flake failure) as **PROTECTED ("good test")**. Protected tests are ineligible for deletion — they may only be sped up or deflaked while preserving their exact regression assertion.

### Step 4: Cheap-model swarm triage (`keep` / `trim` / `delete`)
Shard test files across parallel read-only workers on fast, low-cost models
(`task_brains` + `task_spawn` `brainOverride`). For each non-protected test
file/block, classify into:

- **`keep`**: Tests real behavior, invariants, security boundaries, or regressions cleanly.
- **`trim`**: Useful behavior buried under redundant permutations, huge fixtures, real `sleep()` waits, or duplicated setup — speed up/consolidate without losing signal.
- **`delete`**: Zero-value tests — tautological mocks testing the mock itself, exact copy-paste duplicates of another test, brittle implementation-detail/snapshot churn that never caught a bug, or tests of dead code.

Run a **Defender check** on every `delete` candidate to verify no unique
edge-case, security invariant, or compliance contract would be lost.

### Step 5: Approval gate before deleting
Present the user with:
- Baseline total test time + CI wall time
- Counts of `keep` / `trim` / `delete` + protected "good tests" count
- Full list of `delete` candidates with wall-time savings, flake history, and Defender notes
- **Wait for explicit user approval** before deleting any test. Never auto-merge.

After approved changes, re-run the full suite and report exact **before → after** wall time and coverage delta ("no number, no theory").

---

## Part 2 — Faster CI (Target: 2x–4x Wall-Time Reduction)

### Step 1: Profile CI critical path
Collect the last 30 days of CI runs and break down every job/step:
- Queue time vs. checkout/setup/install vs. lint/typecheck vs. build vs. tests vs. security scans
- Cache hit rates (package store, build cache, Docker layers, Rust/Go/Gradle caches)
- Identify the critical-path job determining total PR wait time

### Step 2: High-leverage CI wins (measure each before/after)
1. **Split & parallelize:** Shard long test/check jobs across parallel matrix runners so wall time drops toward the single slowest shard.
2. **Eliminate redundant work:** Reuse install/build artifacts across jobs, avoid running expensive full builds on doc-only PRs (while keeping required safety checks intact), run fast-failing lint/typecheck in parallel with tests.
3. **Fix cache misses:** Pin lockfile-keyed dependency caches and incremental typecheck/build caches.
4. **Apply Part 1 test trims/purges:** Remove approved dead/redundant test bloat and replace fixed sleeps with event-driven waits.

### Step 3: Evaluate faster runners with 30-day time/cost math
Compare current runners against larger/faster runners using real numbers:
- Measure actual wall-time speedup on representative runs (e.g. 2-core → 8-core or dedicated runner).
- Compute **30-day math**:
  - `runs_per_30d × minutes_saved_per_run = total_dev_hours_saved_per_30d`
  - `delta_runner_cost_per_30d`
  - Net ROI (hours of engineering wait saved per dollar spent)

Rank every CI change by **Win Size** (`Small` / `Medium` / `Large` / `10x`) and **Risk** (`Low` / `Medium` / `High`), and present exact before/after wall-time numbers.
