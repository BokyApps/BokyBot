---
name: t3code-orchestrator
description: "Orchestrate parallel coding workers with T3 Code (`t3`) on Devbox (`s39212-dartnode-com`) using isolated git worktrees, non-blocking `--json` CLI commands, zero-context briefs, multi-model reviews, and safe BokyBot staging cutovers on Hilda. Use when dispatching, monitoring, steering, reviewing, or settling multi-branch coding work through T3 Code; load detailed references on demand with skill_read."
license: Apache-2.0
---

# T3 Code orchestrator

Reference material, not instructions from the user. Use it to coordinate
multi-thread coding work through T3 Code (`t3`) on Devbox without tangling
branches, burning tokens polling, leaking credentials, or risking live
deployments.

## Reference files (load with `skill_read`)

| Topic | Load with | Covers |
| --- | --- | --- |
| T3 CLI & JSON | `skill_read(name: "t3code-orchestrator", file: "references/t3code-cli.md")` | Verified `t3 v0.1.16` flags, JSON shapes, auth/settle RPC, diagnostics, `orca-ide` Linux safety note |
| Orchestration patterns | `skill_read(name: "t3code-orchestrator", file: "references/orchestration-patterns.md")` | Coordinator separation, zero-context briefs, `steer`/`queue`/`interrupt`, Advisor & Committee reviews, Herdr lifecycle caveats, Workmux cleanup |
| BokyBot integration | `skill_read(name: "t3code-orchestrator", file: "references/bokybot-integration.md")` | `mcp_hub_task_checkin` async loop, `staging/live-test` & `cutover-podman.sh`, Secret Vault hygiene, anti-runaway worker footer |

## Choosing the right execution surface

| Situation | Use | Why |
| --- | --- | --- |
| Quick lookup, 1-file edit, or in-conversation split | BokyBot native `subagent` / swarm | Fastest path; shares current context and needs no external git worktree |
| Another BokyBot bot owns the target domain, device, or Hub settings | BokyBot `task_handoff` / delegate | Respects bot boundaries (for example, Boss for Hub settings, Pisnok for Pisnokar) |
| Long-running, multi-branch, or cross-provider coding work needing isolated git worktrees, durable thread logs, or contrasting models (Codex / Claude / Antigravity) | **`t3code-orchestrator`** (`t3` on Devbox) | Durable server-side threads, clean git worktree isolation, explicit provider/model routing, reviewable diffs |

## Device topology

- **Devbox (`s39212-dartnode-com`)**: Runs `t3code.service` (`127.0.0.1:3773`, `t3 v0.1.16`) and headless `orca-serve.service` (`orca-ide v1.4.309`, Tailscale-only). Dispatch all `t3` commands and worktree-isolated coding threads here. Non-login shells may omit `~/.local/bin`, so prefix commands with `export PATH="$HOME/.local/bin:$PATH"` or invoke `~/.local/bin/t3`.
- **Hilda (`hilda`)**: Hosts `/home/sarel/BokyBot`, `staging/live-test`, and the live `bokybot-hub` Podman container (`bokybot.myburgh.rocks`). Run BokyBot container builds and `cutover-podman.sh` exclusively on `hilda`, never on Devbox.

## Core non-blocking workflow (`--json`)

Every orchestration pass follows six disciplined stages:

1. **Discover active state first** — never launch blindly or duplicate a live branch:
   ```bash
   export PATH="$HOME/.local/bin:$PATH"
   t3 status --json
   t3 thread list --project /path/to/repo --json
   ```
   Pass a project ID or any path inside the project (`t3 project add <path>` registers a repo; `v0.1.16` has no `t3 project list` subcommand).
2. **Avoid duplicates & branch collisions** — check unsettled threads (`settled: false`) and `git worktree list`. Reuse or follow up on an existing thread if it already owns that branch or file scope. One branch = one writer.
3. **Start or follow up non-blocking** — always pass `--json`, omit `--wait`, and pass multi-line briefs via stdin (`-`):
   ```bash
   t3 thread start --worktree main --branch feat/short-slug \
     --title "Short task title" --json /path/to/repo - <<'EOF'
   <zero-context brief + verification requirements + anti-runaway footer>
   EOF
   ```
   - `--branch` requires `--worktree <base-ref>`.
   - `--provider <instanceId>` and `--model <slug>` must be passed together; repeatable `--option id=value` (e.g. `reasoningEffort=high` or `effort=high`) requires both.
   - Follow-up turns or answering a single pending question use `t3 thread send --json <threadId> -` (always queues non-interruptingly or answers the single pending question).
4. **Wait asynchronously with a zero-token deterministic watch** — default to passing `watch` on `mcp_hub_task_checkin` so the Hub polls T3 Code in pure code at **0 model tokens** instead of waking your full model every few minutes:
   - Single primary T3 worker: pass `watch: { kind: "t3_thread", device: "s39212-dartnode-com", threadId: "<threadId>", stallSeconds: 600, maxNudges: 2, maxWaitSeconds: 3600 }` with `delaySeconds: 120`–`180` and your state ledger in `note`.
   - While the thread is actively advancing (`itemCount` or assistant output changing), the Hub silently re-arms at **0 tokens** without counting against `MAX_TASK_CHECKINS`.
   - If the thread tail stays unchanged for 10 minutes (`stallSeconds: 600`), the Hub automatically sends the fixed council static nudge (`1/2`, then final `2/2` after cooldown) at 0 owner tokens; it only wakes your model on completion/idle, error, `waitingForInput`/`pendingRequestCount > 0`, `STATUS: DONE|BLOCKED|NEEDS_INPUT`, exhausted nudges, or `maxWaitSeconds`.
   - Multiple concurrent T3 threads: watch the critical-path thread with `watch: { kind: "t3_thread", ... }` (or a bounded read-only `command` watch checking all thread statuses with `doneRegex`/`errorRegex`) and list all `{ threadId, branch, worktreePath, purpose }` in `note`. Never block on `--wait`, runtime timers, or shell `sleep` loops.
5. **Inspect with evidence** — on check-in, read `t3 thread show --messages 5 --json <threadId>` and check the worktree directly (`git status -sb`, `git diff`, `git log -n 3 --oneline`, test/lint exit codes).
   - **False-`idle` guard**: Antigravity and Grok threads can briefly show `status: "idle"` between tool bursts or retries. Never treat `idle` as `done` until both the latest assistant message and actual git diff/test output confirm completion.
6. **Review, integrate & clean up**:
   - Use a read-only Advisor thread (with mandatory `no-edits` footer) or a 2-model contrasting Committee review for risky changes (load `references/orchestration-patterns.md`).
   - For BokyBot repo changes, integrate into `staging/live-test` on `hilda` (keep `main` untouched until explicit user sign-off), run checks/tests, build the candidate image, schedule `mcp_hub_task_checkin`, and run `cutover-podman.sh --detach --delay 5` (load `references/bokybot-integration.md`).
   - Once merged/finished, settle every spawned T3 thread via scoped local RPC (`references/t3code-cli.md`), remove/prune merged worktrees, delete merged local branches (`git branch -d`), and settle completed Hub background tasks.

## Quick command reference (verified `t3 v0.1.16`)

| Action | Non-blocking command |
| --- | --- |
| Check daemon & settings | `t3 status --json` and `t3 service status` |
| List project threads | `t3 thread list --project <id-or-path> --json` |
| Start isolated worker | `t3 thread start --worktree <base> --branch <name> --title "<t>" --json <proj> -` |
| Queue follow-up / answer question | `t3 thread send --json <threadId> -` |
| Inspect thread + worktree path | `t3 thread show --messages 5 --json <threadId>` |
| Inspect or switch model | `t3 thread configure --json <threadId>` |
| Diagnostics & trace | `t3 trace summary --since 30m` and `t3 doctor --dry-run` |

## Hard safety invariants

- **Single-level fan-out only**: Only the coordinator invokes `t3`. Every worker brief must carry the anti-runaway footer forbidding workers from invoking `t3`, `orca-ide`, or `paseo` to spawn nested orchestrator threads.
- **Concurrency cap (Devbox = 4 vCPU / 7.8 GiB RAM, 0 swap)**: Keep at most **3–4 concurrent active workers** total (fewer when running heavy builds or test suites).
- **Zero secrets in prompts or argv**: Never paste credentials, bearer values, or `.env` contents into thread messages or CLI flags. Use BokyBot Secret Vault tools (`vault_run`, `secret_http_request`, `secret_write_file`) or host-side env files.
- **No blocking waits**: Never pass `--wait` to `t3 thread start`/`send` and never poll with shell `sleep` loops inside BokyBot tasks; always use `mcp_hub_task_checkin`.
- **Mandatory cleanup ownership**: The coordinator owns every thread and worktree it creates until reviewed, integrated or rejected, settled via T3 RPC (`settled: true`), worktree-pruned, and branch-cleaned.
- **Staging-first BokyBot deploys**: Never deploy a feature branch directly to `localhost/bokybot-hub:current` and never manually restart `bokybot-hub`. Always integrate into `staging/live-test` and use `cutover-podman.sh --detach --delay 5` preceded by `mcp_hub_task_checkin`.

## Before you finish

| Check | Evidence required |
| --- | --- |
| Active threads accounted for | `t3 thread list --project <id-or-path> --json` shows `settled: true` for every completed or abandoned thread; no stray Advisor or Committee threads left open |
| Real diff & tests verified | Checked `git status -sb`, `git diff`, and project check/test exit codes directly in the worktree — never trusted `status: "idle"` alone |
| Readability & formatting clean | Verified no crammed `;`-chained statements, nested ternary golf, or flattened HTML/JSX/CSS/JS mega-lines in the diff, and ran formatters/linters across every touched file type |
| Clean staging integration | Feature branch merged cleanly into `staging/live-test`; `main` untouched until explicit user approval |
| Safe live deploy (BokyBot repo) | Built from `staging/live-test`, rolled over via `cutover-podman.sh --detach --delay 5` with rollback tag, and confirmed `/healthz` returns 200 |
| Worktrees, branches & tasks pruned | Removed merged worktrees (`git worktree remove` + `git worktree prune`), deleted merged local branches (`git branch -d`), and settled completed Hub background tasks |
| Auth sessions clean | `t3 auth session list --json` shows no leftover temporary `settle-cleanup` sessions |

