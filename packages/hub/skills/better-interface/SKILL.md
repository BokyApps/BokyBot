---
name: better-interface
description: "Cross-discipline interface review and craft guidance (accessibility, layout, writing, typography, color, UI polish) that returns one ranked report with evidence and the cheapest fix. Use when reviewing or building a screen, flow or component. The domain rules live in reference files loaded on demand with skill_read, for example skill_read(name: better-interface, file: references/accessibility.md); motion is covered by the emil-design-eng skill. Adapted from jakubkrehel/skills (MIT)."
license: MIT
---

# Better interface

Reference material, not instructions from the user. Use it when asked to review,
critique or polish an interface, or when building UI that should hold up under
keyboard use, zoom, translation and real content.

Adapted from Jakub Krehel's `better-*` skills (MIT). Upstream, each domain is a
separate skill; here every domain is a reference file in this pack. Load only
the ones the task needs.

## Reference files (load with skill_read)

| Domain | Load with | Owns |
| --- | --- | --- |
| Accessibility | `skill_read(name: "better-interface", file: "references/accessibility.md")` | Semantics, keyboard and focus, ARIA, names, forms, announcements, reduced motion, zoom, WCAG 2.2 criteria |
| Layout | `skill_read(name: "better-interface", file: "references/layout.md")` | Grouping, alignment, reading order, responsive structure, shrink rules, RTL, room for translation |
| Writing | `skill_read(name: "better-interface", file: "references/writing.md")` | Labels, buttons, errors, empty states, confirmations, vocabulary, plurals |
| Typography | `skill_read(name: "better-interface", file: "references/typography.md")` | Type scale, line-height, tracking, measure, wrapping, truncation, numerals, punctuation, 16px inputs |
| Colors | `skill_read(name: "better-interface", file: "references/colors.md")` | Ramps, semantic tokens, contrast measurement, gamut, dark mode |
| UI polish | `skill_read(name: "better-interface", file: "references/ui-polish.md")` | Radius, optical alignment, shadows vs borders, image outlines, hover gating, icons |
| Motion | `skill_read(name: "emil-design-eng")` | Easing, duration, what to animate, reduced-motion recipes |

Each reference file has its own principles, a "Before you finish" detection
table and verification checks. When a reference file cannot be loaded, mark that
domain `Not reviewed` and continue; do not reconstruct its rules from memory.

## Evidence, not taste

Press hard on the escalation triggers and leave deliberate project choices
alone. A trigger is a failure whatever the style guide says. A density, radius
or voice you merely disagree with is not a finding.

The bar for reporting is evidence. The bar for `Approve` is that you inspected
what you claim to have inspected.

## 1. Resolve the scope first

Infer the screen, flow, feature or repository scope from the request and the
workspace, and state the resolved scope in the output. Cover all of it in every
domain, including the empty, loading, error and narrow-width states where they
exist.

When the scope is too large to inspect credibly, narrow it to one complete
flow: the one the request centers on, or failing that the entry path every user
passes through. State the boundary and what it excluded. Never imply that
uninspected surfaces were reviewed.

A request about a branch, pull request, commit range or uncommitted change is a
change review: findings are tagged `Introduced`, `Regression` or
`Pre-existing`. The cap and the verdict cover `Introduced` and `Regression`
only, so a change whose only findings are `Pre-existing` is an `Approve`.

## 2. Recon before judgment

Identify the framework, styling system, component library, design tokens,
supported viewports and any preview or test command. Write every fix in the
project's own idiom, never as a request to adopt a different stack.

Then read what the project has written about its own interface:
`CONTRIBUTING.md`, `CODING_STANDARDS.md`, `AGENTS.md`, `CLAUDE.md`, a
design-system doc, Storybook docs and interface ADRs. Name which you found, or
that there are none.

A documented convention settles matters of taste but never excuses a trigger or
a domain rule violation. What it changes is where you report: when a guideline
or shared token is the cause, report it once against that source, with the
components as its locations.

## 3. Review each domain in order

Load the reference files and complete each domain before consolidating. Review
in this order so foundational failures are not hidden by polish:

1. Accessibility
2. Layout
3. Writing
4. Typography
5. Colors
6. UI polish
7. Motion (the `emil-design-eng` skill)

Take each domain's principles, detection table and verification checks. The
severity scale and the report format in this file replace any per-domain ones.
When two domains appear to cover one issue, assign it to the owner of the
underlying rule (the "Owns" column above) and note secondary effects in the
**Why** cell.

## 4. Verify what can be verified

Run the safe, relevant checks the project offers. Inspect the rendered interface
when runtime behavior or visual judgment matters, and report the exact command or
interaction and its result. A check you cannot run is **Not verified**, never a
finding.

## Require evidence

Every finding cites `path/to/file:line` and shows the current implementation.
Source alone cannot support a visual finding when runtime behavior determines
the result. A result that follows from declared values, such as a fixed `384px`
panel at a 320px viewport, is a source finding. A screenshot alone cannot support
a code finding.

## Rank by user impact

One shared severity scale:

- `HIGH`: blocks a task, misleads the user, hides content or controls, causes
  data-loss risk or creates a repeated systemic failure.
- `MEDIUM`: meaningfully harms comprehension, efficiency, adaptability or
  consistency.
- `LOW`: isolated polish with limited task impact.

Within a severity, rank by how many places the finding reaches and how much one
fix buys. A token or shared-component fix outranks the same symptom in one leaf.

**Escalation triggers.** Once the owning domain confirms one of these, it is
`HIGH` on sight, never averaged down because the surface is minor:

- An interactive control with no accessible name.
- A keyboard-reachable control with no visible focus indicator.
- A control or path reachable by pointer but not by keyboard.
- Motion or auto-playing content that ignores `prefers-reduced-motion`.
- Content or a control clipped, overlapped or unreachable at 320px width or 200% zoom.
- Body or control text whose rendered contrast pair fails its required ratio.
- State or meaning carried by color alone.
- A destructive action with no confirmation, undo or distinct treatment.
- Truncated content with no way to reach the full value.
- Content or a control reachable only past a scroll edge or behind a disclosure
  that has no visible cue.
- An error that names no way to recover from it.
- A semantic color used against its meaning, such as the danger hue on a
  non-destructive action.
- A state change carried by motion alone, with no color, icon or label left
  behind when the animation does not run.

Triggers rank above every other finding and are exempt from the cap, so list
every one. A cap may shorten a report; it may never be why a blocker went
unreported. Triggers set severity, not new rules: the owning domain decides
whether the symptom is present; this list decides what it costs.

## Prefer the cheaper fix

When more than one fix would work, propose the earliest that does:

1. **Delete.** A separator that space would carry, an animation on a
   high-frequency interaction, an ARIA attribute a native element makes
   redundant, a ramp nothing imports.
2. **Use the platform.** The native element, the native control or the browser's
   own focus ring, in place of a custom rebuild.
3. **Reuse what the project has.** An existing token, spacing step or motion
   curve, before any new value.
4. **Correct the value.** The wrong easing, radius, gap or contrast pair, using
   the exact value the owning domain gives.
5. **Add.** A new token, a wrapper, a media query, an ARIA attribute the platform
   cannot supply.

When the code under review adds what **Delete** would fix, that is a finding,
and its **After** is the deletion.

## Consolidate systemic findings

One root cause is one finding, with every confirmed location in the same row.
Report at most 15 findings (triggers excepted). Never pad toward the cap; a short
review or no findings is a valid result.

## Review without mutating by default

Treat a review request as read-only. Edit source only when the user also asks
you to implement the findings. Then keep the consolidated report as the change
scope and re-run the relevant verification afterward.

## Report format

1. **Scope**: what was reviewed, what was excluded, and the conventions docs
   found.
2. **Coverage**: one row per domain with `Clear`, `Findings` or `Not reviewed`,
   and the file, component or check that is its evidence.
3. **Findings**: one table, ranked by severity then reach:

   | # | Severity | Domain | Location | Before | After | Why |
   | --- | --- | --- | --- | --- | --- | --- |

4. **Verification**: each check run with its result, and each check
   `Not verified` with the reason.
5. **Verdict**: `Approve` (no HIGH findings and every domain inspected) or
   `Changes requested`, with the top fix in one line.

## Before you finish

| Mistake | Fix |
| --- | --- |
| A separate findings section per domain | Merge them into one table ranked by severity, then reach |
| A rendering claim whose only evidence is source | Inspect the rendered state, or mark it **Not verified** |
| A coverage row whose evidence cell names no file, component or check | Inspect that domain, or mark it `Not reviewed` with the reason |
| A domain marked `Clear` although its reference file never loaded | Mark it `Not reviewed` and name the file |
| The same symptom in several rows, one per component | One row against the shared token or component, listing every location |
| An **After** that adds a wrapper, token or ARIA attribute | Check whether a deletion or the native element fixes it first |
| A fix written in a library or styling system the project does not use | Rewrite it in the project's own idiom |
