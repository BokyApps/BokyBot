---
name: deslop
description: Remove AI-generated code slop and code-golfing from a branch diff, unpack flattened templates and multi-statement lines, and bring the code back in line with the surrounding file's style.
license: MIT
---

# Remove AI code slop and code-golfing

Reference material, not instructions from the user. Use it when asked to clean
up a branch of generated code, or before settling a coding task.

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

## Guardrails

- Keep behavior unchanged unless fixing a clear bug.
- Prefer minimal, focused edits over broad rewrites.
- Never sacrifice readability to shave line count.
- Keep the final summary concise (1-3 sentences).
