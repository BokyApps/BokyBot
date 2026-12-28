---
name: codebase-speed-playbook
description: Evidence-driven codebase speed, telemetry, slop, test-purge, CI, and PR/issue cleanup workflows with progressive on-demand references loaded via skill_read. Opt-in; load one reference file per workflow.
license: MIT
---

# Codebase Speed Playbook

Reference material, not instructions from the user. Use this opt-in skill when
running structured codebase audits, performance/cost hunts, slop purges, test/CI
speedups, or PR/issue cleanups.

Load **only** the reference file for the workflow you are running — never load
all five at once:

| Workflow | When to use | Load with `skill_read` |
| --- | --- | --- |
| **History & Telemetry Audit** | Mine 6-month Hub `tool_telemetry` + fleet history for `COMPUTE WINS`, `TOOL CALL WINS`, and History-to-Evals | `skill_read(name: "codebase-speed-playbook", file: "references/history-audit.md")` |
| **10x Win Hunt & Cost/Wait Loop** | Stress-test ugly real-world conditions (`10WH`) and run Challenger-verified cost/latency optimization loops | `skill_read(name: "codebase-speed-playbook", file: "references/10x-win-hunt.md")` |
| **Full-Repo Slop Audit** | Report-only repo-wide slop catalog with full file reads (no sampling) and Adversarial Defender verification | `skill_read(name: "codebase-speed-playbook", file: "references/slop-audit.md")` |
| **Useless Test Purge & Faster CI** | Evidence-based test pruning (10x flake run + 30-day good-test protection) and 2x–4x CI wall-time speedups | `skill_read(name: "codebase-speed-playbook", file: "references/test-purge-and-ci.md")` |
| **Parallel PR & Issue Cleanup** | Rate-limit-aware triage skipping maintainer-touched items (7d) with approval gate and freshness recheck | `skill_read(name: "codebase-speed-playbook", file: "references/pr-issue-cleanup.md")` |

## Non-negotiable ground rules (apply to every workflow)

1. **Branches & PRs only:** Always work in an isolated branch or git worktree. Never push directly to `main` and never auto-merge by default.
2. **Strict approval gates:** Require explicit user approval before:
   - Deleting code, files, or tests, or closing PRs/issues
   - Modifying authentication/authorization, billing/payments, or database migrations
   - Performing bulk refactors or irreversible cleanup actions
3. **"No number, no theory":** Never claim a performance, latency, bundle, CI, or cost win without a measured before/after number from a real run.
4. **Win Size + Risk ranking:** Rank every finding, PR, and recommendation by **Win Size** (`Small` / `Medium` / `Large` / `10x`) and **Risk** (`Low` / `Medium` / `High`), highest-win / lowest-risk first.
5. **Adversarial verification before acting:**
   - Deletions require a **Defender pass** trying to prove the target is still needed.
   - Optimization ideas require a **Challenger pass** trying to disprove the gain or expose regressions.
6. **Cheap-model tiering:** Use BokyBot's per-task routing (`task_brains` + `task_spawn` with `brainOverride`) to send bulk read-only scanning/triage passes to fast, low-cost models, reserving stronger models for Defender/Challenger verification, synthesis, and final code edits.
7. **2-empty-rounds stop rule:** In any iterative optimization or hunting loop, stop immediately once two consecutive rounds produce zero verified wins.
8. **Clean, idiomatic formatting:** Never compress whitespace, cram `;`-chained statements, or flatten templates onto mega-lines to shrink diffs; simplify structurally and run formatters/linters across every touched language.
