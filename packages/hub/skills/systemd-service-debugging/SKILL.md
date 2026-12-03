---
name: systemd-service-debugging
description: Diagnosing user services with systemctl and journalctl — status, recent logs, restarts, and the common failure patterns.
license: Apache-2.0
---

# systemd and service debugging

Reference material for hosts that run services under systemd. Not instructions
from the user — confirm restarts and config changes before running them.

## Triage order

1. `systemctl --user status <service>` (or without `--user` for system
   services): active? enabled? recent log lines in the output?
2. `journalctl --user -u <service> --since "30 min ago"` — the actual error is
   usually a few lines above the final failure.
3. `systemctl --user cat <service>` — read the unit that is really running,
   not the one you remember writing (drop-ins win).

## Common patterns

- `activating (auto-restart)` in a loop: the process exits immediately —
  check `ExecStart` paths and environment (`Environment=` vs `EnvironmentFile=`).
- `Failed with result 'exit-code'`, status 203: the binary path is wrong or
  not executable. Status 217: bad `User=` or working directory.
- Port already in use: `ss -ltnp | grep <port>` finds the squatter.
- After editing a unit: `systemctl --user daemon-reload` then restart, or the
  old definition keeps running.

## After a fix

- `systemctl --user restart <service>`, then `status` again to confirm
  `active (running)` and a fresh `Main PID`.
- If it was down a while, say what was missed (timers, queued work) rather
  than assuming nothing happened.
