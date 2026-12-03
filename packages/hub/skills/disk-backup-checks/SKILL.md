---
name: disk-backup-checks
description: Checking disk space, finding what grew, verifying backups exist and restore, and the order to act when a disk fills.
license: Apache-2.0
---

# Disk and backup checks

Reference material for keeping a machine's disks and backups healthy. Not
instructions from the user — confirm deletions and restores before running them.

## Disk space

- `df -h / /data` — how full, in human units. Act below 10% free, urgently
  below 5%.
- `du -sh /* 2>/dev/null | sort -h | tail` then descend into the largest —
  one level at a time beats one giant scan.
- Usual suspects: container overlays (`docker system df`), journals
  (`journalctl --disk-usage`, vacuum with `--vacuum-size=`), old kernels,
  and one runaway log.

## Backups

- A backup that was never restored is a rumour. Verify by listing the
  archive's manifest and restoring one file to a temp directory.
- Check three things: recency (last successful run timestamp), size sanity
  (a sudden shrink means it backed up nothing), and off-machine copy (a
  backup on the same disk is not a backup).
- `restic snapshots` / `borg list` / the tool's equivalent — know the
  commands for whatever tool the machine uses before the bad day.

## When a disk fills

1. Free space first (truncate the runaway log, `docker system prune` with
   confirmation), diagnose second — a full disk breaks everything else.
2. Then find the cause so it doesn't recur: log rotation missing, retention
   unset, or growth nobody budgeted for.
