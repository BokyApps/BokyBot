# Full-Repo Report-Only Slop Audit

Reference material for `codebase-speed-playbook`. Audit an entire repository for
real structural slop without sampling, verify every removal candidate with an
Adversarial Defender pass, and make **zero edits until explicitly approved**.

## Non-negotiable rules

1. **Report-only first — zero edits until approved:** Do not delete files, modify code, or open cleanup commits until the user reviews and approves the ranked report.
2. **Full file reads, no sampling:** Every in-scope source file must be read completely. Never extrapolate from "a sample of 10 files" or grep-only heuristics.
3. **Cheap-model sharded triage:** Partition the repo by package/directory into clean non-overlapping shards and dispatch parallel read-only Finder workers on fast, low-cost models (`task_brains` + `task_spawn` `brainOverride`). Reserve stronger models for the Adversarial Defender pass and final synthesis.
4. **Adversarial Defender on every candidate:** No finding enters the final delete/remove list without surviving a dedicated Defender check.

## Real slop catalog (what Finders look for)

Focus on high-signal structural slop — ignore bikeshedding and style nitpicks:

- **Dead code & zombie exports:** Unreachable functions, unused exports, orphaned modules, abandoned feature flags, superseded v1/v2 shims.
- **Redundant indirection:** Pass-through wrappers, pointless adapter layers, single-caller abstractions that obscure control flow without adding a real boundary.
- **Copy-paste drift:** Near-duplicate logic across packages/components where bug fixes diverged.
- **AI-generated boilerplate & noise:** Defensive `try/catch` or null checks on trusted internal invariants, `as any` casts hiding type bugs, comments restating obvious code, over-engineered one-off factories.
- **Readability-harming code-golf:** Crammed `;`-chained statements, nested ternary soup, collapsed `if`/`for` one-liners, flattened HTML/JSX/CSS/JS template mega-lines.
- **Zombie dependencies & scripts:** Unused packages in `package.json`, dead npm/bun scripts, obsolete CI steps or Docker build stages.

## Adversarial Defender pass (mandatory for every removal candidate)

For every file, export, dependency, flag, or branch flagged by a Finder, run a
separate Defender pass whose sole goal is to **prove it is still needed**:

- Check **configs**: `package.json` (`exports`, `bin`, `main`, `scripts`), `tsconfig*.json`, bundler/Vite/esbuild/Tailwind/Biome/ESLint/Vitest/Jest configs, Dockerfiles, compose files, CI workflows.
- Check **entry points & contracts**: public API barrels, CLI entry points, RPC/HTTP route tables, webhooks, cron/systemd units, mobile/desktop sidecars.
- Check **build scripts & migrations**: codegen scripts, SQL/data migrations, seeders, test fixtures/scenarios, snapshot baselines.
- Check **dynamic loading**: `import(...)`, `require(...)`, string-keyed maps/registries, reflection, template/view resolvers, file-system conventions.
- Check **external callers**: workspace siblings, forks, published SDK consumers, plugin/install hooks.

**Verdict per candidate:**
- `SURVIVED` — Defender found no live caller or contract; safe candidate for report.
- `DOWNGRADED` — Uncertain dynamic/external contract; mark `High` risk or move to manual check.
- `DROPPED` — Defender proved live usage; remove from report entirely.

## Deliverable format

Present **one** consolidated report (no edits yet):
1. **Coverage proof:** Total files scanned / read in full, shards completed, skipped generated/vendor paths.
2. **Totals:** Candidate count found → dropped by Defender → surviving findings by Risk (`Low` / `Medium` / `High`).
3. **Ranked findings table** sorted by **Win Size** (`Small` / `Medium` / `Large` / `10x`) then **Risk** (`Low` / `Medium` / `High`):
   - Category, exact file(s) & symbol(s), concise evidence, Defender verification note, estimated deletion/simplification win, and Risk.
4. **Approval prompt:** Ask the user which buckets or items to execute on a clean branch/PR (defaulting to Low-risk wins first, never touching auth/billing/migrations without explicit sign-off).
