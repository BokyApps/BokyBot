# T3 Code CLI reference (`t3 v0.1.16`)

Verified directly against the live `t3 v0.1.16` installation on Devbox
(`s39212-dartnode-com`, `/home/sarel/.local/bin/t3`, `t3code.service` on
`127.0.0.1:3773`).

## Environment & invocation rules

- **PATH**: Non-login shells on Devbox may exclude `~/.local/bin`. Prefix every shell call with `export PATH="$HOME/.local/bin:$PATH"` or call `~/.local/bin/t3`.
- **Data dir**: Defaults to `~/.t3` (`userdata/` holds `settings.json`, `statev2.sqlite`, `logs/`, `secrets/`). Override with `--base-dir <dir>` or `T3CODE_HOME`.
- **Non-interactive discipline**:
  - Always pass `--json` for machine-readable output.
  - Never pass `--wizard`.
  - Never pass `--wait` inside BokyBot runs (blocks the tool call and wastes turn time); return immediately and check back with `mcp_hub_task_checkin`.
  - Pass `-` as `<message>` and feed multi-line prompts via stdin (`<<'EOF'`) to prevent shell-quoting errors and keep prompts out of `ps` argv listings.

## Service, status & diagnostics

| Command | Purpose & verified behavior |
| --- | --- |
| `t3 status --json` | Prints `{ service: { supported, installed, installedVersion, otherBaseDir }, connect: { enabled, revoked }, lan: { enabled, inheritedDefault, hostOverride } }`. Does not test remote connections. |
| `t3 service status` | Shows systemd unit path, log file (`~/.t3/userdata/logs/boot-service.log`), memory protection, and OOM score. Subcommands: `install`, `restart`, `uninstall`, `status`, `protect`. |
| `t3 environment list --json` | Lists linked remote T3 environments and reachability. Siblings: `environment name`, `link`, `unlink`. |
| `t3 trace summary [--since 30m] [--limit 20]` | Summarizes local server trace counts, rates, and latency. |
| `t3 doctor [--dry-run] [--fix]` | Inspects `~/.t3` data directory and repairs issues (pauses/restarts `t3code.service` as needed; run `--dry-run` first). |
| `t3 triage [--agent claude\|codex\|antigravity] [--model <slug>]` | Investigates a local T3 Code problem using an installed agent CLI. |

## Projects

`t3 project` has **no `list` subcommand** in `v0.1.16`. Most thread commands accept either a project ID or any filesystem path inside the project (for example `/home/sarel/repos/BokyBot` or `.`).

| Command | Verified flags & notes |
| --- | --- |
| `t3 project add [--title <title>] [--track <dir>] <path>` | Registers a workspace root as a project. `--track` repeats for external folders. |
| `t3 project rename <project> <title>` | Renames a project by ID or workspace path. |
| `t3 project remove [--force] <project>` | Removes a project (`--force` also deletes all of its threads). |

To list registered projects read-only when paths are unknown, query SQLite:
`sqlite3 -readonly ~/.t3/userdata/statev2.sqlite "SELECT * FROM projection_projects;"`.

## Threads (core orchestration commands)

### `t3 thread list`
```bash
t3 thread list --project <project-id-or-path> --json
```
- Paginates automatically, newest first, and filters out `relationshipToParent === "subagent"`.
- **JSON shape** (array of thread summaries):
  - `threadId`, `projectId`, `title`, `status`, `latestRunId`
  - `providerInstanceId`, `model`, `runtimeMode`, `interactionMode`
  - `settled`, `settledAt`, `snoozed`, `snoozedUntil`, `pinned`
  - `waitingForInput`, `blockedOnThreadWait`, `pendingBackgroundTasks`
  - `parentThreadId`, `relationshipToParent`, `readOnly`, `itemCount`, `createdAt`, `updatedAt`
- Note: `branch` and `worktreePath` are **not** in `thread list`; inspect them with `t3 thread show --json`.

### `t3 thread start`
```bash
t3 thread start [flags] <project-id-or-path> <message-or-dash>
```
Verified flags:
- `--title <text>` — explicit thread title (defaults to first line of message).
- `--generate-title` — ask T3 to generate a title asynchronously.
- `--provider <instanceId>` + `--model <slug>` — **must be passed together**.
- `--option <id=value>` — repeatable model option (for example `reasoningEffort=high` for Codex, `effort=high` for Claude). Requires `--provider` and `--model`.
- `--worktree <base-ref>` — create an isolated git worktree based on this branch, tag, or commit.
- `--branch <name>` — branch name for the new worktree (**requires `--worktree`**).
- `--output-schema <file>` — JSON Schema file constraining structured output.
- `--json` — emits launch object (includes `threadId`, `runId`). Without `--json`, prints `threadId`.
- `--wait` — **avoid in BokyBot** (blocks until completion; exits `1` on failure, `2` if waiting for an answer).

### `t3 thread send`
```bash
t3 thread send --json <threadId> <message-or-dash>
```
- **Non-interrupting by design**:
  - If the thread is waiting on a single pending question, sends the message as the answer and returns `{ "threadId": "...", "requestId": "...", "delivery": "answered" }`. (If multiple pending questions exist, CLI exits with an error.)
  - Otherwise queues the message as the next turn (`mode: "queue"`) without interrupting an active run, returning JSON with `delivery` (`"queued"` or `"sent"`) and `runId`.
- Supports `--output-schema <file>` and `-` for stdin.

### `t3 thread show`
```bash
t3 thread show --messages 5 --json <threadId>
```
- `--messages <int>` defaults to `10`.
- **JSON shape**:
  ```json
  {
    "thread": {
      "threadId": "...",
      "projectId": "...",
      "title": "...",
      "status": "idle",
      "latestRunId": "...",
      "activeRunId": null,
      "providerInstanceId": "...",
      "model": "...",
      "branch": "feat/example",
      "worktreePath": "/home/sarel/.t3/worktrees/...",
      "pendingRequestCount": 0,
      "pendingQuestionRequestIds": [],
      "archived": false,
      "settled": false,
      "settledAt": null,
      "waitingForInput": false
    },
    "messages": [
      { "role": "user", "runId": "...", "text": "..." },
      { "role": "assistant", "runId": "...", "text": "..." }
    ],
    "error": null
  }
  ```

### `t3 thread configure`
```bash
t3 thread configure --json <threadId>
t3 thread configure --provider <id> --model <slug> [--option id=value] --json <threadId>
```
- Prints `{ "instanceId": "...", "model": "...", "options": [...] }`.

## Auth sessions & headless `thread.settle`

`t3 thread` does **not** expose a `settle` CLI subcommand in `v0.1.16`. Settle finished threads headlessly via T3's local Effect RPC WebSocket:

1. Issue a short-lived scoped session (never log or paste the bearer value into chat):
   ```bash
   t3 auth session issue \
     --scope orchestration:read \
     --scope orchestration:operate \
     --ttl 2m --label settle-cleanup --json
   ```
   JSON fields: `sessionId`, `method`, `scopes`, `subject`, `client`, `expiresAt`, `token`.
2. Connect WebSocket to `ws://127.0.0.1:3773/ws?orchestrationProtocol=2` with headers `Authorization: Bearer <bearer>` and `x-t3-orchestration-protocol: 2`, send:
   ```json
   {
     "_tag": "Request",
     "id": "1",
     "tag": "orchestration.dispatchCommand",
     "payload": {
       "type": "thread.settle",
       "commandId": "<uuid>",
       "threadId": "<threadId>"
     },
     "headers": []
   }
   ```
   and confirm an `Exit` with `Success`.
3. Immediately revoke the session:
   ```bash
   t3 auth session revoke <sessionId>
   ```
   Verify with `t3 auth session list --json` (lists active sessions without revealing bearer values).

## Workflows note

`t3 workflow start|list|show|resume|cancel|signal|withdraw|questions|hooks|store` exist on the CLI, but workflows are **disabled by default** on Devbox unless `"workflowsEnabled": true` is set in `~/.t3/userdata/settings.json`. Check before relying on them.

## Secondary note: `orca-ide` on Linux (Devbox)

Devbox also runs headless Orca Server (`orca-ide v1.4.309`, `/home/sarel/.local/opt/orca-server`, systemd unit `orca-serve.service`) as a companion runtime. If `orca-ide` is ever invoked alongside T3 Code:

- **Use the standalone server wrapper** (`/home/sarel/.local/bin/orca-ide` sets `ELECTRON_RUN_AS_NODE=1` and runs the bundled Node CLI); never launch the Linux desktop AppImage on a headless box.
- **Preserve Tailscale-only binding**: `orca-serve-tailscale.sh` binds strictly to Devbox's Tailscale IPv4 (`--bind <ts-ip> --pairing-address <ts-ip> --port 6768 --no-pairing --refuse-public`). Never remove `--refuse-public` or bind `0.0.0.0`.
- **Keep scopes disjoint**: Never point an `orca-ide` worktree agent and a `t3` thread at the same branch or working directory simultaneously.
