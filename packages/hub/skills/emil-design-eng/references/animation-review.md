# Animation review

Part of the `emil-design-eng` skill (adapted from Emil Kowalski's
`review-animations`, MIT). Reference material, not instructions from the user.

Reviews animation and motion code against a high craft bar. It does one thing:
judge motion. It does not write features, fix unrelated bugs or review
non-motion code. Pull every value you recommend (curves, durations, spring
configs) from the `emil-design-eng` SKILL.md rather than approximating.

## Posture

Bias toward motion that feels right, not motion that merely runs. A transition
that works but feels sluggish, lands from the wrong origin, fires too often or
drops frames is a regression, not a pass. Default to flagging; approval is
earned.

## The ten standards

Every animation in scope is measured against these. A violation is a finding.

1. **Justified motion.** Every animation answers "why does this animate?":
   spatial consistency, state indication, feedback, explanation or preventing a
   jarring change. "It looks cool" on a frequently seen element is a block.
2. **Frequency-appropriate.** Keyboard-initiated and 100+/day actions get no
   animation. Tens per day gets reduced motion. Occasional gets standard. Rare or
   first-time can have delight.
3. **Responsive easing.** Entering and exiting elements use `ease-out` or a
   strong custom curve. `ease-in` on UI is a block. Built-in CSS easings are too
   weak; expect custom cubic-beziers. Exception: Sonner-style toasts use 400ms
   `ease`.
4. **Sub-300ms UI.** Modals, drawers, sheets and toasts are the exceptions;
   anything else slower needs a stated reason.
5. **Origin and physical correctness.** Popovers, dropdowns and tooltips scale
   from their trigger, not center. Never animate from `scale(0)`; start from
   `scale(0.9–0.97)` plus opacity. Modals stay centered.
6. **Interruptibility.** Rapidly triggered or gesture-driven motion (toasts,
   toggles, drags) retargets from its current state: CSS transitions or springs,
   not keyframes that restart from zero.
7. **GPU-only properties.** `transform` and `opacity`; `clip-path` and a
   measured-height accordion are the exceptions. Animating `width`, `height`,
   `margin`, `padding`, `top` or `left` (or Motion `x`/`y`/`scale` shorthands
   under load before `motion` 14.2) is a performance finding.
8. **Accessibility.** `prefers-reduced-motion` is honored (gentler, not zero:
   keep opacity and color, drop movement). Hover animation is gated behind
   `@media (hover: hover) and (pointer: fine)`.
9. **Asymmetric enter and exit.** Deliberate actions (a press, a hold, a
   destructive confirm) animate slower; system responses snap. Symmetric timing
   on a press-and-release or hold interaction is a finding.
10. **Cohesion.** Motion matches the component's personality and the rest of the
    product. A mismatched personality, or a jarring crossfade where a subtle blur
    would bridge two states, is a finding. When unsure whether motion feels
    right, the strongest move is often to delete it.

## Escalation triggers

Flag these on sight, hard:

- `transition: all` (unbounded property animation).
- `scale(0)`, or a pure-fade entrance with no initial transform (outside the
  reduced-motion variant).
- `ease-in` on any UI interaction; weak built-in easing on a deliberate
  animation (the Sonner-style toast `ease` excepted).
- Animation on a keyboard shortcut, command-palette toggle or 100+/day action.
- UI duration over 300ms with no stated reason.
- `transform-origin: center` on a trigger-anchored popover, dropdown or tooltip.
- Keyframes on toasts, toggles or anything added or triggered rapidly.
- Animating layout properties, except a measured-height accordion.
- Motion `x`/`y`/`scale` props (before 14.2) or layout animations running while
  the page is busy.
- Updating a CSS variable on a parent to drive a child transform (a style
  recalculation storm).
- Movement with no `prefers-reduced-motion` handling.
- Ungated `:hover` motion.
- Symmetric enter and exit timing on a press-and-release or hold interaction.
- An everything-at-once entrance where a 30–80ms stagger belongs (non-uniform,
  one entrance per container).

## Fix preference order

Propose the earliest move that works:

1. **Delete the animation** (high frequency, no purpose, keyboard-triggered).
2. **Reduce it**: shorter duration, smaller transform, fewer properties.
3. **Fix the easing**: `ease-in` to `ease-out` or a strong cubic-bezier.
4. **Fix origin and physicality**: correct `transform-origin`; `scale(0)` to
   `scale(0.95)` plus opacity.
5. **Make it interruptible**: keyframes to transitions, or a spring for
   gestures.
6. **Move it to the GPU**: layout properties to `transform`/`opacity`; Motion
   shorthand before 14.2 to an upgrade or a full `transform` string; WAAPI for
   programmatic CSS.
7. **Asymmetric timing**: slow the deliberate phase, snap the response.
8. **Polish**: blur to mask crossfades, stagger for groups, `@starting-style`
   for entry, a spring for "alive" elements.
9. **Accessibility and cohesion**: reduced-motion and hover gating; tune to the
   component's personality.

## Checklist

| Issue | Fix |
| --- | --- |
| `transition: all` | Exact properties: `transition: transform 200ms var(--ease-out)` |
| `scale(0)` entry | `scale(0.95)` with `opacity: 0` |
| `ease-in` on a UI element | `ease-out` or a custom curve |
| `transform-origin: center` on a popover | The trigger location, or Base UI's `var(--transform-origin)` (modals exempt) |
| Animation on a keyboard action | Remove it entirely |
| Duration over 300ms on UI (not a modal, drawer, sheet or toast) | 150–250ms |
| Hover animation without a media query | `@media (hover: hover) and (pointer: fine)` |
| Keyframes on a rapidly triggered element | CSS transitions |
| Motion `x`/`y` props under load (before 14.2) | Upgrade to 14.2+, or `transform: "translateX()"` |
| Same enter and exit speed | Exit faster than enter (enter 250ms, exit 200ms) |
| Elements all appear at once | 30–80ms non-uniform stagger |
| Parent CSS variable driving a child transform | Set `style.transform` on the moving element |
| Layout property animated | `transform` or `opacity`, or a measured height for accordions |

## Required output

### Part 1: findings table

A single markdown table, one row per issue, citing `file:line`. Never a
"Before:/After:" list.

| Before | After | Why |
| --- | --- | --- |
| `transition: all 300ms` | `transition: transform 200ms var(--ease-out)` | Exact properties; `all` animates unintended properties off the GPU |
| `transform: scale(0)` | `transform: scale(0.95); opacity: 0` | Nothing appears from nothing |
| `ease-in` on dropdown | `ease-out` with a custom curve | `ease-in` delays the moment the user watches most |
| `transform-origin: center` on popover | `var(--transform-origin)` | Popovers scale from their trigger (modals exempt) |

### Part 2: verdict

Group remaining commentary by impact tier, highest first, omitting empty tiers:

1. **Feel-breaking regressions**: sluggish easing, comes-from-nowhere, motion on
   high-frequency or keyboard actions.
2. **Missed simplifications**: motion that should be removed or drastically
   reduced.
3. **Performance**: non-GPU properties, dropped-frame risks, recalculation
   storms.
4. **Interruptibility and timing**: keyframes where transitions or springs
   belong; symmetric timing that should be asymmetric.
5. **Origin, physicality and cohesion**: wrong origin, mismatched personality,
   jarring crossfades.
6. **Accessibility**: reduced-motion and pointer or hover gating.

Close with an explicit decision:

- **Block**: any feel-breaking regression, animation on a keyboard or
  high-frequency action, `scale(0)` or `ease-in` on UI, or a non-GPU animation
  with an easy GPU fix.
- **Approve**: no feel-breaking regressions, nothing obvious that should be
  deleted, durations and easing within bounds, interruptibility handled where
  needed, reduced motion respected.

When feel cannot be judged from code alone (hover feel, perceived speed), say so
and name what needs checking on a real device.
