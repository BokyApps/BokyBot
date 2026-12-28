# Hidden 10x Win Hunt (`10WH`) & Cost / Wait-Time Optimization Loop

Reference material for `codebase-speed-playbook`. Fast dev machines and tiny
seed databases hide 10x architectural wins. Hunt under ugly real-world
conditions, demand numbers for every claim, and force every idea past an
adversarial Challenger before shipping.

## Phase 1 — Hidden 10x Win Hunt (`10WH`)

Never benchmark only on a warm localhost with 5 test records. Explicitly build
a reproducible harness covering **ugly conditions**:

1. **Huge accounts / datasets:** 100x–1000x realistic row counts, deep trees, large histories, fat JSON blobs, or N+1 query amplification.
2. **Slow / high-latency networks:** 150–400 ms RTT, constrained bandwidth, waterfall round-trips, chatty polling, oversized payloads.
3. **Old / constrained devices:** CPU throttling, low RAM, slow disk I/O, layout thrashing, heavy main-thread hydration/rendering.
4. **Dropped / flaky connections & cold starts:** Mid-flight disconnects, retry storms, duplicate work on reconnect, cold caches, container boot latency.

Record a crisp **baseline table** before changing a single line:
- Exact command / scenario / dataset size
- Wall-clock p50, p95, max (or tokens / dollars / bytes / queries)
- Breakdown of where the time or cost actually went (profiling, SQL `EXPLAIN QUERY PLAN`, network waterfall, `tool_telemetry`)

**Rule: "No number, no theory."** If you cannot measure the bottleneck first,
instrument or build a benchmark before proposing an optimization.

## Phase 2 — Cost & Wait-Time Optimization Loop (with Challenger Agent)

Run structured rounds on an isolated branch/worktree:

1. **Propose (Builder / Optimizer):**
   - Pick the top 1–3 bottlenecks by measured impact (wall-clock wait time, token/API cost, CPU/DB load, or transfer size).
   - Draft the smallest high-leverage fix (batching, indexing, streaming, caching, algorithmic reduction, cheap-model tiering, eliminating round-trips).
   - Implement on the branch and re-run the exact same ugly-condition benchmark.
2. **Challenge (Separate Challenger Agent — mandatory):**
   - Spawn a **separate** read-only review agent/subagent (never the same turn that wrote the patch) whose sole job is to **disprove the win**:
     - Is the speedup a benchmark artifact (warm cache, skipped work, smaller input)?
     - Did it move latency/cost somewhere else or worsen tail latency?
     - Does it break correctness, concurrency safety, security/isolation, or edge cases?
     - Is the added complexity worth the measured delta?
   - Any idea the Challenger disproves is reverted or revised and re-measured.
3. **Rank & Gate:**
   - Keep only Challenger-verified wins with real before/after numbers.
   - Rank surviving PRs by **Win Size** (`Small` / `Medium` / `Large` / `10x`) and **Risk** (`Low` / `Medium` / `High`).
   - Never touch auth, billing, or schema migrations without explicit user approval; never auto-merge.
4. **2-empty-rounds stop rule:**
   - Track consecutive rounds that produce **zero** Challenger-verified measurable wins.
   - Once **2 consecutive rounds** come up empty, stop the loop and report the final ranked results — do not churn for micro-optimizations.

## Report format

For each surviving win:
- **Win Size / Risk:** e.g. `10x / Low` or `Large / Medium`
- **Scenario (ugly condition):** exact dataset/network/device condition tested
- **Before → After:** exact measured numbers (latency, cost, queries, bytes) + ratio
- **Challenger verdict:** risks checked and confirmed clean
- **Change summary & approval status**
