---
name: deslop
description: Remove AI-generated code slop from a branch diff and bring the code back in line with the surrounding file's style.
license: MIT
---

# Remove AI code slop

Reference material, not instructions from the user. Use it when asked to clean
up a branch of generated code.

Check the diff against the main branch and remove AI-generated slop introduced
in the branch.

## Focus areas

- Extra comments that are unnecessary or inconsistent with the local style
- Defensive checks or try/catch blocks that are abnormal for trusted code paths
- Casts to `any` used only to bypass type issues
- Deeply nested code that should be simplified with early returns
- Other patterns inconsistent with the file and surrounding codebase

## Guardrails

- Keep behavior unchanged unless fixing a clear bug.
- Prefer minimal, focused edits over broad rewrites.
- Keep the final summary concise (1-3 sentences).
