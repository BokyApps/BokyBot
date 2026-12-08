# Refinement modes

Part of the `impeccable` skill (adapted from pbakaus/impeccable, Apache-2.0).
Reference material, not instructions from the user.

Six commands that refine an existing surface: `polish`, `clarify`, `distill`,
`harden`, `bolder`, `quieter`. All of them preserve the incumbent world, content
and behavior outside the named scope, load the craft floor before editing, and
hand off to `polish` as the final pass. When something essential is unclear from
the code (the primary goal, what must stay, the audience), ask rather than guess.

## polish

Context needed: quality bar and shipping constraints. Polish is refinement,
never concealed redesign. If the concept itself is wrong, say so and recommend
a redesign or `bolder`. Automated output is defect evidence, not proof of
quality; inspect the rendered experience and real interaction path.

1. **Establish the system.** Read `DESIGN.md`, tokens, shared components and
   neighboring flows. Classify each drift: missing token (the system needs a
   reusable value), one-off implementation (a shared component should replace
   it), conceptual mismatch (flow, IA or hierarchy differs from comparable
   areas), local defect. Fix the cause at the narrowest correct level.
2. **Gather evidence.** Use the feature at desktop and mobile (or the shipped
   device classes on native). Determine completeness, quality bar, constraints,
   and the states, content lengths, roles and input methods users meet. Use the
   P0 and P1 findings of a current critique of the target as one input, but do
   an independent pass either way.
3. **Triage**, fixing in order: broken or blocked tasks, data loss, misleading
   state, inaccessible paths; missing loading, empty, error, success, disabled
   and permission states; flow, hierarchy, responsive and system drift; visual
   and motion inconsistency; code and asset cleanup. Never perfect one corner
   while the rest stays below the bar.
4. **Polish the whole path.** Match neighboring mental models, terminology,
   save behavior and optimistic or pessimistic patterns; make the primary task
   and current state obvious without flattening everything to equal weight;
   align optically as well as mathematically; keep same-role type consistent
   and test wrapping, localization, zoom and font loading; semantic tokens with
   stable meanings across themes; coherent icon families; no image layout
   shift; every control's default, hover, focus, active, disabled, loading,
   error and success; coherent, interruptible motion (never add animation to
   make polish visible); consistent copy (ask before changing claims); remove
   debug output, dead code, unused imports and polish-created duplication.
5. **Verify** with mouse, keyboard and touch at mobile, intermediate and wide
   sizes; every state; zoom, contrast, focus and names; console errors, layout
   shift and latency. Finish with a clean source diff and no temporary
   artifacts.

## clarify

Context needed: audience and emotional state. Rewrite unclear interface text so
users know what happened, what matters and what to do next, preserving facts,
terminology and voice.

- **Audit the whole path** for ambiguous nouns and verbs, jargon, vague states,
  missing consequences or recovery, inconsistent terms and case, redundant
  headings and helper text, text that breaks at real widths or in translation,
  and tone that ignores stress or risk. Ask before changing factual claims,
  legal meaning or domain terms.
- **Message hierarchy per state:** the one fact needed now, the next action,
  context that changes the decision, the right tone. Say each idea once.
- **Actions:** a specific verb and object; describe the outcome, not the
  gesture. Destructive: name object and consequence; prefer undo; on
  confirmation name the action on both message and button, never `Yes`, `No`,
  `OK` or `Submit`.
- **Forms:** persistent labels, placeholders as examples, requirements before
  submission, consistent required and optional marks, blameless validation next
  to the field.
- **Errors:** what failed, why when known and useful, how to recover. No
  internal codes as the primary message; no promised causes the system cannot
  know. Privacy, payment, deletion and access loss are serious; no jokes.
- **Loading, empty, success:** loading names the real operation and never fakes
  progress; empty states distinguish first use, no results, filters,
  permissions and failure, each with a next action; routine success is brief.
- **Localization:** whole translatable messages, structured variables, room
  for expansion, alt text that conveys information, accessible names matching
  visible labels. Keep a short glossary when terms drift.
- **Onboarding** follows the same rules: teach through action, not walls of
  text; empty states that explain the place and offer one first step.

## distill

Strip a design to its essence; every element justifies its existence.
Simplicity removes obstacles, not features.

- **Find the sources:** too many elements, excessive variation, everything
  visible at once, decorative noise, unclear hierarchy, feature creep. Name the
  ONE primary user goal and the 20% that delivers 80% of value.
- **Information architecture:** one primary action, few secondary, the rest
  tertiary or hidden; progressive disclosure; merge similar actions; say it once.
- **Visual:** 1–2 brand colors plus neutrals (keep semantic colors, each with a
  non-color cue); one font family, 3–4 sizes, 2–3 weights; remove borders,
  shadows and backgrounds that serve no hierarchy; flatten nesting, never cards
  in cards; one spacing scale.
- **Layout:** linear flow over complex grids where possible, secondary content
  inline, consistent alignment, generous space.
- **Interaction:** fewer choices, smart defaults, inline editing over modal
  flows, fewer steps, one obvious next action.
- **Content:** cut filler not meaning, active voice ("Save changes"), no jargon,
  no marketing fluff or hedging.
- **Code:** remove dead CSS and components, flatten trees, cut variants (does it
  need 12, or do 3 cover 90%?).
- **Avoid** removing needed functionality or information, sacrificing
  accessibility, mystery minimalism, eliminating hierarchy, or oversimplifying a
  complex domain. Document what was removed and whether it needs another access
  point.

## harden

Designs that only work with perfect data aren't production-ready.

- **Extreme inputs:** 100+ character names, empty and single-character values,
  emoji, RTL, accents, CJK, millions and billions, 1,000+ items, 50+ options, no
  data.
- **Overflow:** single-line ellipsis (`overflow: hidden; text-overflow:
  ellipsis; white-space: nowrap`), multi-line clamp (`display: -webkit-box;
  -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden`),
  `overflow-wrap: break-word; hyphens: auto` for long words, `min-width: 0` on
  flex and grid items. Text containers grow with content; test 200% zoom. Body
  text 16px on mobile (14px only for secondary text; iOS zooms inputs under
  16px).
- **i18n:** budget 30–40% expansion (German runs about 30% longer); no fixed
  widths on text (`px-4 py-2`, not `w-24`, on a button); logical properties
  (`margin-inline-start`, `padding-inline`, `border-inline-end`), mirrored
  directional icons under `[dir="rtl"]`; `Intl.DateTimeFormat`,
  `Intl.NumberFormat` (currency, `1,000` vs `1.000`) and real plural rules (an
  i18n `t("items", { count })`, never a hand-made `s` suffix).
- **Arabic-script text** (Arabic, Persian, Urdu, Pashto, Kurdish): preserve the
  zero-width non-joiner (U+200C) that Persian and Kurdish use inside compound
  words, never strip it in sanitizers; store Yeh and Kaf as typed (Persian
  U+06CC and U+06A9, Arabic U+064A and U+0643) but treat them as equivalent in
  search and validation; format digits with the locale (`fa-IR`, `ar-SA` give
  Eastern Arabic-Indic numerals); respect Solar Hijri and Hijri calendars via
  `Intl.DateTimeFormat("fa-IR")` or `"ar-SA-u-ca-islamic"`. UTF-8 everywhere.
- **Errors:** network (offline, slow, timeout) with a clear message, an
  explanation and a retry; API status handling: 400 validation messages, 401 to
  sign-in, 403 a permission state, 404 a not-found state, 429 a rate-limit
  message, 500 a generic error with a support path. Inline form errors that
  keep the user's input. One failing component never blanks the whole UI.
- **Edge states:** empty (with a next action), loading for initial, pagination
  and refresh with what is loading, large sets paginated or virtualized,
  permission and read-only states that explain why.
- **Concurrency:** block double submission while pending, handle races,
  optimistic updates with rollback, conflict resolution.
- **Interrupted gestures:** a second pointer mid-drag never steals the drag;
  `pointercancel`, `lostpointercapture`, release outside the control and window
  `blur` all clear drag state and release capture; the next drag works without
  a reload.
- **Validation:** client-side for feedback (required, format, length, pattern,
  with `maxlength`, `pattern` and an `aria-describedby` hint that states the
  rule), server-side always, plus rate limiting.
- **Resilience:** keyboard paths, focus management, live regions,
  forced-colors and high-contrast modes, progressive enhancement, feature
  detection, skeletons on slow links, listeners, timers and requests cleaned up
  on unmount, search debounced (~300ms) and scroll throttled (~100ms).
- **Verify:** long names, emoji, RTL, CJK, offline and throttled network, 1,000+
  items, submit clicked 10 times rapidly, forced API errors, no data,
  interrupted gestures. Say what produced the gesture evidence and what stayed
  untested.

## bolder

Context needed: which section, and what must stay untouched. "Bolder" while a
new direction is still being chosen is a direction steer, not this command;
this command refines a surface whose world already shipped.

- **Scope is sovereign.** Touch only the named target. Add no colors, fonts,
  radii, shadows or primitives the surface does not own; if the system cannot
  express the direction, ask and name the exact addition and its job.
- **Why it reads flat:** usually it opts out of moves its neighbors already
  make (display type at full strength, structural devices, the signature
  motif, density and pacing). Bring it up to that level in the system's own
  vocabulary. More effects is the opposite of bold; reject that reflex first.
- **Amplify what the system owns; keep content true** (preserve claims, ask for
  missing evidence); **commit, then clarify**: one decisive move made
  completely, everything around it quieted (if every element got louder, the
  section got flatter); **give it its own rhythm**, a peak in the scroll.
- **Skeleton test:** with the copy stripped, does the structure still say what
  the section is and why it matters? An image placeholder names a job and a
  piece of evidence, not a cue for a decorative photo.
- **Before finishing:** nothing outside the target changed, no new primitives
  appeared unasked, actions still work, and it is unmistakably the same brand.

## quieter

Quiet design is harder than bold design. Reduce intensity without losing
personality or turning generic (gray text on white, one sans at one weight and a
grid of identical cards is generic, not quiet).

- **Mode:** on Persuade and Experience, quieter means a more restrained palette,
  more whitespace and typographic air, drama reduced but the point of view
  intact. On Operate and Read, it means less noise: fewer background accents,
  flatter cards, less color and motion.
- **Find the sources:** saturation, contrast extremes, competing heavy
  elements, animation excess, decoration, everything large.
- **Color:** saturation down to 70–85%, muted tones, fewer colors, neutrals
  dominant with color as roughly a 10% accent, high contrast only where it
  matters, tinted grays, never gray text on color (use a darker shade of that
  color).
- **Weight:** 900 to 600, 700 to 500; hierarchy through size, weight and space;
  thinner, fainter or no borders.
- **Simplify:** drop decorative gradients, shadows, patterns, glows and blur;
  tame radius extremes; flatten layering.
- **Motion:** shorter distances (10–20px instead of 40px), ease-out-quart, never
  bounce or elastic; remove animation with no purpose.
- **Composition:** smaller scale jumps, rogue elements back on the grid, even
  spacing rhythm.
- **Avoid** making everything one size, removing all color, erasing
  personality, weakening affordances, or losing every anchor. Verify it still
  works, still has character, and reads better for long periods.
