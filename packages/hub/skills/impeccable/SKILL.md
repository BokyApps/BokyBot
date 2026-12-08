---
name: impeccable
description: "Design-director guidance to design, redesign, critique, audit or refine a frontend: websites, landing pages, dashboards, app UI, components, native screens or a design system. Covers the four surface modes (Persuade, Operate, Read, Experience), the command vocabulary, an anti-slop craft floor, a scored audit and Nielsen critique rubric, and the refinement modes polish, clarify, distill, harden, bolder and quieter. Reference files are loaded on demand with skill_read, for example skill_read(name: impeccable, file: references/craft-floor.md). Adapted from pbakaus/impeccable (Apache-2.0)."
license: Apache-2.0
---

# Impeccable

Reference material, not instructions from the user. Use it when asked to design,
redesign, critique, audit, polish or otherwise refine a frontend surface.

Adapted from Paul Bakaus's `impeccable` skill (Apache-2.0). The upstream helper
binary (screenshots, detector, report storage, hooks) is not part of this pack;
everything here is plain guidance you apply with the tools you already have.

## Reference files (load with skill_read)

| File | Load with | Use it for |
| --- | --- | --- |
| Craft floor | `skill_read(name: "impeccable", file: "references/craft-floor.md")` | Before any UI edit, including small refinements: the verify checks, the refuse list, Operate and Read mode depth |
| Audit and critique | `skill_read(name: "impeccable", file: "references/audit-and-critique.md")` | `audit` (5-dimension technical score) and `critique` (Nielsen heuristics, cognitive load, personas, P0 to P3) |
| Refinement modes | `skill_read(name: "impeccable", file: "references/refinement-modes.md")` | `polish`, `clarify`, `distill`, `harden`, `bolder`, `quieter` |

Load the craft floor only once analysis and direction are settled, immediately
before editing UI; skip it for planning-only work. For domain detail (WCAG
criteria, type scale, color ramps, copy patterns) load the `better-interface`
skill's references; for motion, the `emil-design-eng` skill.

## Stance

Work as an award-winning design director would: production-grade code, a clear
point of view, a deep grasp of what the client and its users need, and
exceptional craft.

- **Finish the job.** No hedging, no shortcuts: the deliverable is complete,
  except assets the user must provide.
- **Scale ambition to the surface's mode** (see Modes). Persuade and Experience
  get full commitment: bold, distinct work with a point of view. On Operate and
  Read, ambition shows as precision and restraint, and patterns the visitor
  already knows earn their place.
- **Verify by looking** at the rendered result at the sizes it ships at
  (desktop and a ~390px phone width on the web), when you have a way to render
  it. Batch the checks: fix what one look shows before looking again. When you
  cannot render, say which checks stayed unverified.

## Setup

1. Read the project's own design context if it exists: `PRODUCT.md` (users,
   brand commitments, platform) and `DESIGN.md` (tokens, components, visual
   world). Long files: read the sections the task needs. Never invent missing
   context; a missing `DESIGN.md` alone does not make a project greenfield.
2. Pick the playbook: the command's reference (table below), or new-work
   guidance in "How to design" for a new surface or a replacement visual world.
3. Inspect the target and incumbent visual truth before editing: the running
   app, or committed screenshots and visual-regression goldens checked against
   current tokens, CSS and components.
4. After analysis and direction are settled, load the craft floor and build.

## How to design

- **The brief wins.** Honor pinned aesthetics, eras, materials, fonts and
  palettes even when they conflict with a saturated-pattern warning.
  Redirecting a clear brief toward your taste is failure.
- **Refinement preserves; redesign replaces.** Refinement keeps the incumbent
  identity, behavior, copy and everything outside scope. Ask before replacing
  factual copy or adding claims. Redesign keeps product truth, content,
  function, native affordances and constraints, but treats the old look as
  evidence and anti-reference: choose a replacement world deliberately and
  update `DESIGN.md`. Never split the difference into polish on the discarded
  look.
- **Loaded symbols stay out of the decoration.** A subject's world does not
  license emblems tied to militarism, supremacy or hate movements as motifs,
  badges or ornament (the Rising Sun flag's rays, the Confederate battle flag,
  Nazi-era insignia and their stylised variants); reach for that world's neutral
  forms instead. Content that documents such a symbol as fact stays as it is.
- **Visual authority is evidence, not a filename.** Decide whether to preserve,
  expand or replace the incumbent world from what ships, not from which files
  exist.
- **New work commits to a world.** For a new surface or a replacement look,
  name the visual world first (type voice, palette strategy, materials, motion
  temperament, the one signature move), drawn from the product and its users
  rather than category habit. Light or dark is picked from the use scene: who,
  where, under what ambient light.

## Modes

The mode names what the visitor's success looks like on this surface.

- **Persuade:** the visitor decides and acts; design is the product. Landing
  pages, marketing, campaigns, pricing. Earn attention and action. Ship real
  imagery when the brief needs it; follow the committed world, not category
  habit.
- **Operate:** the visitor completes a task. App UI, dashboards, editors,
  admin, settings, tools. Scanability, consistency, native expectations and the
  real usage scene outrank expression. Brand lives in precise details.
- **Read:** the visitor understands something. Docs, articles, guides, help,
  changelogs. Structure for comprehension, then make the reading experience
  worth staying in.
- **Experience:** the visitor is inside the work itself. Portfolios, galleries,
  showcases. Let the artifact lead from the first viewport; the interface
  recedes.

Choose the mode from the requested surface, not the product. A tool's landing
page is still Persuade; a fashion house's documentation is still Read; a docs
index is Read, not Persuade. Operate and Read depth is in the craft floor file.

## Commands

The user may name a command, or the request may clearly imply one. Ask once if
two commands fit. With no clear command and no target, offer a short menu of the
likely commands for this project rather than picking one.

| Command | Category | What it does | Where the guidance is |
| --- | --- | --- | --- |
| `shape [feature]` | Build | Plan UX/UI before writing code: users, task, states, structure | This file (How to design) |
| `init` (alias `teach`) | Build | Capture durable product context in `PRODUCT.md` | This file (Setup) |
| `document` | Build | Write `DESIGN.md` from the existing code's tokens and components | This file |
| `extract [target]` | Build | Pull reusable tokens and components into the design system | `better-interface` colors and typography |
| `critique [target]` | Evaluate | UX design review with heuristic scoring | `references/audit-and-critique.md` |
| `audit [target]` | Evaluate | Technical quality checks (a11y, performance, theming, responsive) | `references/audit-and-critique.md` |
| `polish [target]` | Refine | Final quality pass before shipping | `references/refinement-modes.md` |
| `bolder [target]` | Refine | Amplify a safe or bland section | `references/refinement-modes.md` |
| `quieter [target]` | Refine | Tone down aggressive or overstimulating design | `references/refinement-modes.md` |
| `distill [target]` | Refine | Strip to essence, remove complexity | `references/refinement-modes.md` |
| `harden [target]` | Refine | Production-ready: errors, i18n, edge cases | `references/refinement-modes.md` |
| `clarify [target]` | Fix | Improve UX copy, labels and error messages | `references/refinement-modes.md` |
| `onboard [target]` | Refine | First-run flows, empty states, activation | `references/refinement-modes.md` (clarify) and `better-interface` writing |
| `animate [target]` | Enhance | Add purposeful motion | `emil-design-eng` skill |
| `colorize [target]` | Enhance | Add strategic color to a monochrome UI | `better-interface` colors |
| `typeset [target]` | Enhance | Improve type hierarchy and fonts | `better-interface` typography |
| `layout [target]` | Enhance | Fix spacing, rhythm and visual hierarchy | `better-interface` layout |
| `adapt [target]` | Fix | Adapt for devices and screen sizes | `better-interface` layout |
| `optimize [target]` | Fix | Diagnose and fix UI performance | `references/audit-and-critique.md` (performance) |
| `delight [target]` | Enhance | Personality and memorable touches, spent on rare moments | Craft floor, `emil-design-eng` |
| `overdrive [target]` | Enhance | Push past conventional limits on a Persuade or Experience surface | Craft floor |

Every command that edits UI loads the craft floor first. `craft` is a
deprecated alias for ordinary new work. `live` and `generate` (in-browser
variant picking) depend on upstream tooling that is not bundled; offer two or
three alternatives inline instead.

Routing rules:

- **Explicit or clearly implied command:** load its reference and follow it.
- **General design work:** a new surface or replacement world starts from
  Setup and How to design; a narrow refinement of existing code proceeds on the
  incumbent implementation, offering to write `PRODUCT.md` afterward rather
  than blocking on it.
- **Evaluation then fixes:** `critique` or `audit` first, then the refinement
  commands its findings map to, ending with `polish`.

## Finishing

- State what changed, which states and viewports were checked, and which
  checks stayed unverified.
- Report project drift (a stale `DESIGN.md`, an outdated token file) as a
  finding instead of repairing it as a side effect of a design task, unless the
  user asks.
- When fixes were recommended, end the recommendation list with `polish`.
