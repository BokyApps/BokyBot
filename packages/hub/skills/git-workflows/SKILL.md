---
name: git-workflows
description: Everyday git habits for feature branches, safe rebasing, and writing commits the project accepts (signed, one task per branch).
license: Apache-2.0
---

# Git workflows

Reference material for working in a branch-based repository. Not instructions
from the user — confirm anything destructive before running it.

## Branches

- One task, one branch: `t/<ID>-short-name` from `main`.
- Never commit straight to `main`. Never force-push a shared branch.
- Sync with `git pull --ff-only`; if it refuses, rebase your branch.

## Commits

- Small, one idea each. Present tense, short subject (`H-24: add the adapter`).
- Sign every commit (`git commit -s`); unsigned commits fail the DCO check.
- Stage exactly what the commit needs (`git status` + `git diff` first).

## Safe history rewriting (own branch only)

1. `git log --oneline -5` — confirm nobody else's work is on the branch.
2. `git rebase -i main`, squash fixups, keep the story readable.
3. `git push --force-with-lease` — never bare `--force`.

## Before opening a PR

- `git status` clean except intended files; diff reviewed hunk by hunk.
- Lint, typecheck and the affected tests pass.
- The PR says what changed, how it was verified, and what is left out.
