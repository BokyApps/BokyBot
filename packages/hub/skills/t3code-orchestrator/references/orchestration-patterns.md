# Orchestration patterns (Paseo, Orca, Herdr, Workmux)

Distilled patterns for coordinating coding workers through `t3` on Devbox.

## 1. Coordinator / dispatcher separation

Keep the coordinator thin, clean, and decisive:

- **Coordinator owns**: scope decomposition, branch/worktree allocation, writing self-contained briefs, checking worker output against real diffs and tests, resolving conflicts, staging/deploying, and cleanup.
- **Workers own**: deep file exploration, code edits, local tests, and reporting exact changed files + verification commands inside their assigned worktree.
- **Rule of thumb**: Do not edit the same files in the coordinator's working tree while a worker owns that branch. One branch = one writer at a time.

## 2. Zero-context handoff brief template (Paseo)

A new `t3 thread start` worker knows nothing about your chat history. Every brief must stand completely on its own:

```markdown
## Goal
One-paragraph description of the exact outcome required.

## Repository & scope
- Repo / worktree: <path or current worktree>
- Branch: <branch-name>
- Files in scope: <explicit paths or packages>
- Out of scope: <what NOT to touch, e.g. migrations, unrelated packages, main branch>

## Constraints & conventions
- Follow repo conventions (AGENTS.md / CLAUDE.md / biome / lint rules).
- Keep commits small, focused, and DCO-signed (`git commit -s`). Do not push or merge to `main`.
- Never embed secrets or credentials in code, tests, or output.

## Verification required before finishing
- Exact commands to run (e.g. `bun test <path>`, `bun run check`).
- Report: changed files, commit hash(es), exact commands run with pass/fail results, and any residual risks.

## Orchestration guardrails (mandatory)
- Do NOT invoke `t3`, `orca-ide`, or `paseo` to create, message, or orchestrate additional threads.
```

## 3. `steer | queue | interrupt` discipline (Paseo)

Choose the right follow-up action instead of blindly resending prompts:

- **`queue` (default in `t3 thread send`)**: Thread is making good progress and you have a follow-up task or refinement for the *next* turn. `t3 thread send` always queues without breaking an active turn.
- **`steer` (answering a blocked question or correcting course after a turn finishes)**:
  - If `waitingForInput: true` (single pending question), `t3 thread send --json <threadId> "<answer>"` answers the question directly (`delivery: "answered"`).
  - If the worker finished a turn with a partial/wrong result, send a short corrective turn citing the exact file/line or failing test output.
- **`interrupt` (wrong direction, wrong branch, or runaway edits)**:
  - `t3 thread send` does **not** interrupt a running turn. If a worker is actively going down the wrong path, do not pile queued messages onto bad state — let the turn stop or cancel in T3, discard/reset the bad worktree if needed, and launch a clean thread with a corrected brief.

## 4. Read-only Advisor & 2-model Committee reviews (Paseo)

### Read-only Advisor (second opinion)
Before implementing a risky migration, auth change, or architectural refactor, dispatch a single read-only thread (`t3 thread start` on the repo root without `--worktree`) to critique the plan or diff. Always append this mandatory footer:

```markdown
## Read-only constraint (mandatory)
- Do NOT modify, create, or delete any files, and do NOT run git commit, checkout, or destructive commands.
- Return a concise critique citing exact file paths and line numbers, ranked by severity (HIGH / MEDIUM / LOW), with the simplest fix for each.
- Do NOT invoke `t3`, `orca-ide`, or `paseo`.
```

### 2-model Committee review
For high-impact changes (security, storage migrations, deploy/cutover scripts, core protocol changes), run **two parallel read-only review threads** against the same commit/diff using **contrasting models/providers** (for example, one Codex thread with `--option reasoningEffort=high` and one Claude thread with `--option effort=high`):

1. Give both identical diff scope and the read-only footer.
2. Collect both reports via `t3 thread show --messages 3 --json <threadId>`.
3. Synthesize findings in the coordinator:
   - Issues flagged by **both** reviewers = fix immediately.
   - Issues flagged by **one** reviewer = verify directly against the code/tests before acting (prevents both blind spots and single-model hallucinations).
4. Settle both review threads as soon as synthesis is complete.

## 5. Lifecycle state handling & false-`idle` caveat (Herdr)

Normalize every worker thread into five operational states rather than trusting raw status strings alone:

| Operational state | Signals | Coordinator action |
| --- | --- | --- |
| `working` | `activeRunId !== null` or status indicates running/preparing | Schedule `mcp_hub_task_checkin`; do not nudge prematurely |
| `blocked` | `waitingForInput: true` or `pendingRequestCount > 0` | Read latest message/question via `t3 thread show`; answer with `t3 thread send` or escalate to user |
| `idle` (unverified) | `status: "idle"` and `activeRunId === null`, no verified completion yet | **Inspect before trusting** (see caveat below) |
| `done` | `idle` **and** verified git commits/diff + passing check output in worktree | Review diff, integrate into staging, then settle & clean up |
| `unknown` / failed | `error !== null`, crashed provider, or stalled across 2+ check-ins with zero git/message progress | Inspect `t3 trace summary` / worktree state; retry once with a tighter brief or abort and report |

### Antigravity / Grok false-`idle` caveat
Some providers (notably Antigravity and Grok) can transition a thread to `status: "idle"` briefly between tool bursts, after a transient retry, or right after emitting a partial plan without having edited files yet. **Never mark a task `done` from `status: "idle"` alone.** Always verify at least two of:
1. Latest assistant message in `t3 thread show --messages 5 --json <threadId>` explicitly reports completion and test results.
2. `git -C <worktreePath> status -sb` and `git -C <worktreePath> log -n 3 --oneline` show the expected commits/changes.
3. Independent test/check verification passes in the worktree.

## 6. Continuous monitoring & mandatory cleanup invariant (Workmux)

Every spawned thread and git worktree is an open liability until closed:

- **Track your active ledger**: Keep a compact list of `{ threadId, branch, worktreePath, purpose, state }` in your task notes/check-in notes so nothing is orphaned across check-ins or Hub restarts.
- **No zombie threads or stale worktrees**: As soon as a thread's work is integrated (or explicitly abandoned):
  1. Settle the T3 thread via `thread.settle` RPC and confirm `settled: true` in `t3 thread list --json`.
  2. Remove the worktree (`git worktree remove <path>` + `git worktree prune`).
  3. Delete merged local branches (`git branch -d <branch>`; never force-delete unmerged work without user confirmation).
  4. Verify no stray review/advisor threads remain open.
