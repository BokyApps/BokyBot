---
name: deslop
description: Remove AI-generated code slop and code-golfing from a branch diff, unpack flattened templates and multi-statement lines, verify removals with an Adversarial Defender pass, and rank wins by Win Size and Risk.
license: MIT
---

# Remove AI code slop and code-golfing

Reference material, not instructions from the user. Use it when asked to clean
up a branch of generated code, audit slop, or before settling a coding task.

Check the diff against the main branch and remove AI-generated slop and
readability-harming code-golf introduced in the branch.

## Focus areas

- **Unpack crammed multi-statement lines:** Split `;`-chained statements, compressed nested ternaries, and collapsed `if`/`for`/function one-liners onto clean, idiomatic multi-line formatting.
- **Expand flattened templates and markup:** Break HTML, Jinja/Django, JSX/TSX, Vue/Svelte, CSS, and inline `<script>`/`<style>` mega-lines back into readable indented blocks — never leave multi-tag templates collapsed onto one line.
- **Structural simplification only:** Shrink code by removing dead code, unifying duplicate abstractions, and flattening control flow with early returns — never by compressing whitespace, stripping line breaks, or chasing line-count targets at the expense of readability.
- **Format every touched file type:** Run the project's formatters and linters across **all** touched languages (HTML templates, JS, CSS, TS, Python, etc.), not just the backend linter.
- **Remove classic AI slop:**
  - Extra comments that are unnecessary or inconsistent with the local style
  - Defensive checks or try/catch blocks that are abnormal for trusted code paths
  - Casts to `any` used only to bypass type issues
  - Deeply nested code that should be simplified with early returns
  - Other patterns inconsistent with the file and surrounding codebase

## Adversarial Finder vs. Defender verification

Before deleting or recommending removal of any flagged file, export, helper,
feature flag, dependency, or branch:

1. **Finder pass:** Identify candidate slop or dead code with exact file/symbol evidence.
2. **Defender pass (mandatory before any deletion):** Actively try to prove the flagged code **is** needed. Check:
   - Config files (`package.json`, `tsconfig`, bundler/test/CI/deploy configs, manifests)
   - Entry points, CLI bins, exports maps, webhooks, and cron/systemd/container scripts
   - Build scripts, codegen templates, migrations, and fixtures
   - Dynamic imports, reflection, string-keyed registries, and template/route lookups
   - Downstream forks, workspace packages, and external installs
3. **Keep only survivors:** Drop or downgrade any finding with a plausible live caller or contract. Never delete speculative "probably unused" code without Defender clearance.

## Evidence, ranking, and efficiency discipline

- **"No number, no theory":** Any performance, latency, bundle-size, or cost win claim must cite a measured before/after number — never speculate without a measurement.
- **Win Size + Risk ranking:** Rank proposed changes in PRs and audit reports by **Win Size** (`Small` / `Medium` / `Large` / `10x`) and **Risk** (`Low` / `Medium` / `High`), putting high-win / low-risk items first.
- **2-empty-rounds stop rule:** In iterative cleanup or optimization loops, stop as soon as two consecutive rounds yield zero verified wins.
- **Cheap-model tiering:** For bulk read-only triage across many files or tests, route scanning passes to fast, low-cost models (using BokyBot's `task_brains` / `task_spawn` `brainOverride`), reserving stronger models for Adversarial Defender checks and final edits.
- **Strict approval gates:** Never auto-merge by default. Always require explicit user approval before modifying auth, billing/payments, database migrations, or performing bulk deletes.

## Guardrails

- Keep behavior unchanged unless fixing a clear bug.
- Prefer minimal, focused edits over broad rewrites.
- Never sacrifice readability to shave line count.
- Keep the final summary concise (1-3 sentences).
