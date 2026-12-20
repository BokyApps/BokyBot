# BokyBot integration, staging safety & guardrails

How to drive T3 Code cleanly from inside BokyBot background tasks without
burning tokens, leaking secrets, causing nested worker runaways, or breaking
the live Hub on Hilda.

## 1. Zero-token async loop (`mcp_hub_task_checkin`)

Never use `t3 thread start --wait`, `t3 thread send --wait`, runtime-local
timers, or shell `sleep` loops inside a BokyBot background task.

1. Dispatch 1–4 non-blocking `t3` threads on Devbox (`s39212-dartnode-com`) with `--json` and capture each `threadId`.
2. Call `mcp_hub_task_checkin` with:
   - `delaySeconds`: typically `120`–`300` for active coding turns, `60` for quick reviews or container cutovers.
   - `note`: compact state ledger — active `threadId`s, branches, worktree paths, and what to check on wakeup.
3. End your turn with no further tool calls. BokyBot wakes the task automatically at check-in with **0 tokens spent waiting**, and check-ins survive Hub restarts.
4. On wakeup, inspect each thread (`t3 thread show --messages 5 --json <threadId>`) and its worktree git state:
   - Still working -> schedule the next `mcp_hub_task_checkin` and end turn.
   - Waiting for input -> answer via `t3 thread send --json <threadId> -` (or escalate to user if it needs a product decision).
   - Verified done -> review, integrate, deploy if applicable, clean up, and finish.

## 2. BokyBot staging, migration & live cutover safety (Hilda)

When orchestrating changes to **BokyBot itself**:

### Branch & migration rules
- **Keep `main` untouched** until the user explicitly approves after testing live.
- **NEVER deploy a feature branch directly to `localhost/bokybot-hub:current`.** Always integrate verified feature branch(es) into `staging/live-test` (for example in `/home/sarel/.cache/bokybot-wt-staging-live`) first.
- **Keep SQLite migrations contiguous**: Merging into `staging/live-test` guarantees migration version numbers never collide with or downgrade the live Hub database schema.
- Run project verification before building the image:
  - Affected `bun test` suites (plus skill/frontmatter/trust tests when touching skills).
  - `bun run check` (`biome check . && tsc --noEmit`).

### Safe Podman build & cutover on Hilda (`hilda`)
- **NEVER run raw `podman tag ... :current && systemctl --user restart bokybot-hub`** manually or from inside an agent task.
- Build a uniquely tagged candidate image from the clean `staging/live-test` worktree:
  ```bash
  cd /home/sarel/.cache/bokybot-wt-staging-live
  podman build -f deploy/Dockerfile \
    --build-arg BOKY_COMMIT="$(git rev-parse --short HEAD)" \
    -t localhost/bokybot-hub:<feature>-$(git rev-parse --short HEAD) .
  ```
- **Schedule `mcp_hub_task_checkin` BEFORE triggering cutover** (for example `delaySeconds: 60`, noting the candidate tag and rollback tag) so the task automatically wakes up to verify after `bokybot-hub` restarts.
- Execute the safe detached cutover script on `hilda`:
  ```bash
  /home/sarel/BokyBot/deploy/cutover-podman.sh \
    --image localhost/bokybot-hub:<tag> \
    --health-url https://bokybot.myburgh.rocks/healthz \
    --rollback-tag rollback-YYYYMMDD-pre-<feature> \
    --detach --delay 5
  ```
  `cutover-podman.sh` runs a read-only `--check-migrations` pre-flight against the live DB before stopping the Hub, executes inside an independent `systemd-run --user` transient unit, requires two consecutive healthy `/healthz` checks, and automatically rolls back on failure.
- End your turn after `--detach` confirms the transient unit started.

### Post-cutover verification & cleanup
On check-in wakeup:
1. Verify live `/healthz` returns HTTP 200 and the expected feature/skill/migration is active in `bokybot-hub`.
2. Report clearly what is live and how the user can test it; wait for sign-off before merging/pushing to `main`.
3. Immediately after work is merged (or once temporary threads/worktrees are no longer needed):
   - Settle finished T3 threads via the scoped local RPC (see `references/t3code-cli.md`) and verify `settled: true` in `t3 thread list --json`.
   - Remove merged worktrees (`git worktree remove <path>` + `git worktree prune`) and delete merged local branches (`git branch -d <branch>`).
   - Check `mcp_hub_task_list` (`state: "working"`) and call `mcp_hub_task_settle` on completed or superseded tasks.

## 3. Secret Vault hygiene

- **Never inline secrets** in `t3 thread start`/`send` messages, `--title`, shell arguments, commit messages, or wiki pages.
- For commands needing credentials on a device, use:
  - `mcp_hub_vault_run` (injects a Secret Vault item into one environment variable without exposing it to the model or logs).
  - `mcp_hub_secret_http_request` (sends authenticated HTTPS requests directly via a `vlt_...` handle).
  - `mcp_hub_secret_write_file` (writes a vaulted value directly to its target host file).
- For short-lived T3 auth sessions used during headless `thread.settle`, capture the bearer value inside the shell/script memory only, never print it to stdout/logs, and call `t3 auth session revoke <sessionId>` immediately after the RPC completes.

## 4. Anti-runaway worker prompt footer

Append this exact block to **every** worker brief dispatched via `t3 thread start` (both implementation and review workers):

```markdown
## Orchestration guardrails (mandatory)
- Single-level execution: do NOT invoke `t3`, `orca-ide`, or `paseo` to create, message, or orchestrate additional threads or workspaces.
- Stay strictly inside your assigned worktree and branch; do not push or merge to `main`, and do not restart or cut over live production services.
- Never print, commit, or paste credentials, bearer values, or `.env` contents.
```
