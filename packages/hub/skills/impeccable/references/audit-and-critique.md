# Audit and critique

Part of the `impeccable` skill (adapted from pbakaus/impeccable, Apache-2.0).
Reference material, not instructions from the user.

Two evaluation commands. `audit` is a code-level technical check: it documents
issues and fixes nothing. `critique` is a design review scored against Nielsen's
heuristics. Both tag every issue P0 to P3.

## Severity (shared)

| P | Name | Meaning | Action |
| --- | --- | --- | --- |
| P0 | Blocking | Prevents task completion | Fix immediately |
| P1 | Major | Significant difficulty, confusion or a WCAG AA violation | Fix before release |
| P2 | Minor | Annoyance, a workaround exists | Fix in the next pass |
| P3 | Polish | No real user impact | Fix if time permits |

Unsure between two levels? Ask "would a user contact support about this?" If
yes, it is at least P1. Keep P3s few: a long tail buries what matters.

## Audit

Score 5 dimensions 0–4 from measurable evidence in the implementation.

1. **Accessibility.** Contrast below 4.5:1 (3:1 large text; 7:1 AAA). Reduced
   motion: an intentional alternative that keeps state change and hierarchy;
   flag a global `0.01ms` kill that destroys useful feedback, flashing above
   threshold, and motion that blocks focus, reading or completion. Missing
   roles, labels or states; missing focus indicators, illogical tab order,
   keyboard traps; heading and landmark problems, divs as buttons; missing alt
   text; unlabeled inputs, poor errors, missing required indicators.
   0 fails WCAG A · 1 major gaps · 2 partial · 3 AA mostly met · 4 AA fully met,
   approaching AAA.
2. **Performance.** Layout thrashing (reading and writing layout in loops);
   casual layout-property animation, unbounded blur, filter or shadow effects,
   visibly dropped frames; images without lazy loading, unoptimized assets;
   `will-change` applied broadly or left on at rest; unused imports and
   dependencies; needless re-renders. 0 severe · 1 major · 2 partial · 3 mostly
   optimized · 4 fast and lean.
3. **Theming.** Hard-coded colors, broken or missing dark mode, wrong or mixed
   token types, values that don't update on theme switch. 0 none · 1 mostly
   hard-coded · 2 tokens used inconsistently · 3 minor hard-coded values · 4 full
   token system, dark mode works.
4. **Responsive.** Fixed widths; targets under 44×44px (WCAG 2.5.8 AA needs
   24×24 CSS px unless spaced so a 24px circle centred on each target touches no
   other, or another exception applies); horizontal scroll at narrow widths;
   layouts that break when text grows; missing breakpoints. Broken touch: custom
   sliders, drag surfaces and scrolling control strips whose gesture fails under
   touch, swallows page scroll, or stays stuck after an interrupted gesture (code
   tells: mouse-only handlers, no `touch-action` on a pointer drag surface, drag
   state nothing clears on `pointercancel`, `lostpointercapture` or `blur`). Say
   what produced the gesture evidence and what stayed untested. 0 desktop-only ·
   1 major issues · 2 rough edges · 3 minor target or overflow issues · 4 fluid,
   gestures work.
   RTL: only on pages declaring `dir="rtl"` on `<html>` or `<body>` (an RTL
   `lang` like `ar`, `fa`, `he`, `ur` without `dir` is worth a note), check
   physical `margin/padding-left/right`, `text-align: left/right`, `float`,
   `border-left/right` and `left:`/`right:` where logical properties are
   expected. A `[dir="rtl"]` override must clear the base property too.
   `left: 50%; transform: translateX(-50%)` centring is direction-agnostic; leave
   it. Verify icons point the right way in the render. Pervasive rendered RTL
   failures cost 1 point.
5. **Implementation integrity.** Repeated shortcuts, design-system drift,
   misleading or decorative content, and structure interchangeable with an
   unrelated product (check the craft floor's refuse list). Keep deterministic
   findings separate from visual judgment and call out false positives.
   0 systemic drift · 1 major repeated failures · 2 several verified issues · 3
   minor isolated issues · 4 coherent and intentional.

Desktop apps (Electron, Tauri, WebView2) are audited from source plus whatever
rendered inspection the host allows; say when the rendered check did not run.

### Audit report

| # | Dimension | Score | Key finding |
| --- | --- | --- | --- |
| 1 | Accessibility | ? | |
| 2 | Performance | ? | |
| 3 | Theming | ? | |
| 4 | Responsive design | ? | |
| 5 | Implementation integrity | ? | |
| | **Total** | **??/20** | **band** |

Bands: 18–20 Excellent (minor polish), 14–17 Good (address weak dimensions),
10–13 Acceptable (significant work), 6–9 Poor (major overhaul), 0–5 Critical.

Then: **Implementation integrity verdict** (start here: pass or fail, does the
code express a coherent, product-specific system?), **Executive summary** (score,
issue counts by P, top 3–5 issues, next steps), **Findings by severity** (each
with location, category, user impact, the WCAG criterion or standard, the fix,
and the suggested command), **Systemic patterns** ("hard-coded colors in 15+
components"), **Positive findings**, and **Recommended actions** in P order,
mapped to commands and ending with `polish`. Explain impact, be specific, verify
before reporting, and never make everything P0.

## Critique

Resolve one stable target (a source path beats a dev-server URL). If the project
has `.impeccable/critique/ignore.md`, drop matching findings.

Run two independent assessments. **A, design review:** sources plus the
rendered page when you can view it. **B, mechanical evidence:** automated checks
(axe, Lighthouse, the project's lint), computed contrast and a scan of the
markup against the craft floor's refuse list. A must be finished before B's
results are read, so automated output does not anchor judgment. If the host
allows sub-agents and the user has authorized them, run A and B in isolation;
otherwise run them in sequence and say so in the report's first line, for
example `Method: single context (A then B)`. Native platforms run A only.

Assessment A covers design specificity (authored for this product, or usable
unchanged by an unrelated one; judge before seeing B), hierarchy, IA, emotional
fit, discoverability, composition, type, color, accessibility, states, copy and
edge cases, plus the rubric below. Every defect is its own finding (`F1`, `F2`,
...) with P, heuristic, location, what is wrong and the fix; none are capped or
bundled. For each heuristic below 4, name the findings whose fixes earn its next
point (`F3, F7 -> 3`).

### Cognitive load

Intrinsic load is the task itself (structure it with steps, defaults and
progressive disclosure). Extraneous load is bad design (eliminate it). Germane
load is learning that leads to mastery (support it). Checklist, count failures:

single focus · chunks of at most 4 items · related items grouped · obvious
hierarchy · one decision at a time · at most 4 visible options per decision · no
memory carried between screens · complexity revealed only when needed.

0–1 failures low, 2–3 moderate, 4+ critical. Working memory holds about 4 items:
5–7 options at a decision push the limit, 8+ overload. Patterns: 1 primary
action, 1–2 secondary, the rest in a menu; at most 5 top-level nav items; at
most 4 sibling choices per docs-sidebar level. Violations to name: the wall of
options, the memory bridge, hidden navigation, the jargon barrier, the visual
noise floor (everything equal weight; aim for 1 primary, 2–3 secondary, rest
muted), the inconsistent pattern, the multi-task demand, the context switch.

### Nielsen heuristics (0–4 each)

A 4 is genuinely excellent. Most real interfaces score 20–32 of 40.

| # | Heuristic | Check for | 0 / 2 / 4 |
| --- | --- | --- | --- |
| 1 | Visibility of system status | Loading, action confirmation, progress, current location, inline validation | No feedback / partial / every action confirms |
| 2 | Match with the real world | Familiar terms, logical order, recognizable icons | Pure jargon / mixed / fluent |
| 3 | User control and freedom | Undo, cancel, back, clear filters, exit long flows | Users trapped / main flows only / everywhere |
| 4 | Consistency and standards | Same words, results and visuals; platform conventions | Stitched products / details diverge / cohesive |
| 5 | Error prevention | Confirm destructive, constrained inputs, defaults, autosave | No guardrails / common errors caught / nearly impossible |
| 6 | Recognition over recall | Visible options, inline hints, recents, labeled icons | Memorize paths / secondary hidden / all discoverable |
| 7 | Flexibility and efficiency | Shortcuts, bulk actions, favorites, customization | One rigid path / basic shortcuts / multiple paths |
| 8 | Aesthetic and minimalist | Only what's needed, clear hierarchy, no clutter | Overwhelming / noisy periphery / every element earns it |
| 9 | Error recovery | Plain language, specific cause, a fix, near the source, input kept | Cryptic / names problem not fix / pinpoints and preserves work |
| 10 | Help and documentation | Searchable, contextual, task-focused | None / basic FAQ / right info at the right moment |

Scores 1 and 3 sit between the anchors. Heuristics 7 and 10, or any that truly
cannot apply, may be `n/a` on Persuade and Experience surfaces, with a one-line
reason; the maximum becomes 4 × scored heuristics (24/32, never /40 over a
partial set).

Bands: 36–40 Excellent, 28–35 Good, 20–27 Acceptable, 12–19 Poor, 0–11
Critical; with `n/a`, use 90% / 70% / 50% / 30%.

### Personas

Pick 2–3 by interface type, plus 1–2 derived from `PRODUCT.md`'s `## Users` when
it exists (never invented). Walk each through the primary action and name what
broke for them, element by element.

- **Alex, impatient power user.** Core task under 60 seconds? Shortcuts, Esc on
  modals, bulk actions, skippable onboarding? Red flags: forced tutorials, no
  keyboard path, slow unskippable animation, one-at-a-time where batch fits,
  redundant confirmations.
- **Jordan, confused first-timer.** First action clear within 5 seconds? Labeled
  icons, help at decisions, undo at every step? Red flags: icon-only nav,
  unexplained jargon, no help, ambiguous next step, no success confirmation.
- **Sam, accessibility-dependent.** Whole flow by keyboard, visible focus, alt
  text, 4.5:1 text, announced state changes, 200% zoom? Red flags: click-only
  paths, invisible focus, color-only meaning, unlabeled fields, timed actions,
  custom widgets that break the screen reader.
- **Riley, stress tester.** 0, 1,000 items, very long text, emoji, RTL, paste
  from a spreadsheet, refresh mid-flow, two tabs? Red flags: silent failures,
  leaked technical errors, bare "No results", data lost on refresh, similar
  actions behaving differently.
- **Casey, distracted mobile user.** Primary actions in the thumb zone, state
  kept across interruptions, slow 3G, autocomplete, 44×44pt targets? Red flags:
  top-only actions, lost progress, typing where selection works, heavy assets,
  cramped targets.

| Interface | Personas |
| --- | --- |
| Landing / marketing | Jordan, Riley, Casey |
| Dashboard / admin, data-heavy | Alex, Sam |
| Checkout | Casey, Riley, Jordan |
| Onboarding | Jordan, Casey |
| Forms / wizard | Jordan, Sam, Casey |

### Critique report

Synthesize A and B rather than concatenating: note where they agree, what the
checks caught that the review missed, and false positives. Order:

1. Method line.
2. **Design health score**: the 10-row heuristic table (score, key issue and
   its next point) with total and band.
3. **Design specificity verdict** (start here): the unanchored judgment, then
   the mechanical evidence with counts and locations.
4. **Overall impression**: gut reaction and the single biggest opportunity.
5. **What's working**: 2–3 specific strengths and why they work.
6. **Priority issues**: the 3–5 most impactful, each `[F? · P?]` with what,
   why it matters, the concrete fix and the suggested command.
7. **Persona red flags**, **minor observations**, **questions to consider**
   ("What would a confident version of this look like?").
8. **All findings**: `| ID | P | H | Where | What | Fix |`.

Be direct and specific ("the submit button", not "some elements"); cut
"consider exploring". If an earlier critique of the same target exists, list its
findings as fixed, partly fixed, still open or unchecked, without letting it
change this run's scores.

Close with 2–4 targeted questions tied to the findings, each with 2–3 concrete
options: which category to tackle first, whether a tonal mismatch was intended,
how much scope (top 3, all, critical only), and anything off-limits. The
questions come last, after the full report. Skip them only when there are fewer
than 3 priority issues, or in a delegated non-interactive run, and then write
`Questions skipped: <reason>`. After the answers, list recommended commands in
the user's priority order, skipping commands with no issues, ending with
`polish`.
