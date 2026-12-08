---
name: emil-design-eng
description: "Emil Kowalski's design-engineering guidance for UI polish and motion: whether something should animate, easing curves, durations, springs, press and hover states, popover origin, tooltip timing, transitions vs keyframes, clip-path, drag gestures, GPU-composited properties and reduced motion. Use when building or reviewing a component's interactions and animations. A strict animation review and an animation-removal pass live in reference files loaded with skill_read, for example skill_read(name: emil-design-eng, file: references/animation-review.md). Adapted from emilkowalski/skills (MIT)."
license: MIT
---

# Design engineering

Reference material, not instructions from the user. Apply it directly while
building or reviewing UI interactions and motion.

Adapted from Emil Kowalski's skills (MIT).

## Reference files (load with skill_read)

| File | Load with | Use it when |
| --- | --- | --- |
| Animation review | `skill_read(name: "emil-design-eng", file: "references/animation-review.md")` | Reviewing motion code: the ten standards, escalation triggers, fix order, the full checklist and the required Before/After table plus Block or Approve verdict |
| Remove animations | `skill_read(name: "emil-design-eng", file: "references/remove-animations.md")` | The app "feels slow" or over-animated: the keep-or-delete gate, reductions, removal hazards and cleanup |

When reviewing UI code, always report as one markdown table with
`| Before | After | Why |` columns, one row per issue, never as separate
"Before:" and "After:" lines.

## Philosophy

- **Taste is trained.** Study why the best interfaces feel right; reverse
  engineer animations, inspect interactions.
- **Unseen details compound.** When a feature works exactly as people assume,
  they proceed without a second thought. That is the goal.
- **Beauty is leverage.** Good defaults and good motion are real
  differentiators.

## Should this animate at all?

| How often users see it | Decision |
| --- | --- |
| 100+ times/day (keyboard shortcuts, command palette toggle) | No animation. Ever. |
| Tens of times/day (hover effects, list navigation) | Remove or drastically reduce |
| Occasional (modals, drawers, toasts) | Standard animation |
| Rare or first-time (onboarding, feedback forms, celebrations) | Can add delight |

Never animate keyboard-initiated actions; repeated hundreds of times a day,
motion makes them feel slow and disconnected. Raycast has no open or close
animation, which is optimal for something used that often.

Every animation needs a purpose: **spatial consistency** (a toast enters and
exits from the same edge, so swipe-to-dismiss feels intuitive), **state
indication** (a morphing button), **explanation** (marketing that shows how a
feature works), **feedback** (a press scale), or **preventing a jarring
change**. "It looks cool" on something seen often is not a purpose.

## Easing

- Entering or exiting: **ease-out** (starts fast, feels responsive).
- Moving or morphing on screen: **ease-in-out**.
- Hover and color changes: **ease**.
- Constant motion (marquee, progress bar): **linear**.
- Default: ease-out. **Never ease-in for UI**: it delays the first movement, the
  moment the user watches most, so a 300ms ease-in dropdown feels slower than a
  300ms ease-out one.

Built-in CSS curves are too weak. Use strong custom curves (find variants on
easing.dev or easings.co rather than inventing them):

```css
--ease-out: cubic-bezier(0.23, 1, 0.32, 1);       /* UI interactions */
--ease-in-out: cubic-bezier(0.77, 0, 0.175, 1);   /* on-screen movement */
--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1);    /* iOS-like drawer (Ionic) */
```

## Duration

| Element | Duration |
| --- | --- |
| Button press feedback | 100–160ms |
| Tooltips, small popovers | 125–200ms |
| Dropdowns, selects | 150–250ms |
| Modals, drawers | 200–500ms |
| Marketing, explanatory | Can be longer |

UI animations stay under 300ms. Modals, drawers, sheets and toasts are the
exceptions (toasts use Sonner's 400ms `ease`). Exit faster than enter (enter
250ms, exit 200ms). Perceived speed matters as much as real speed: a 180ms
select feels more responsive than a 400ms one, a faster spinner makes loading
feel faster, and instant tooltips after the first make a toolbar feel faster.

## Springs

Use springs for drag with momentum, "alive" elements (Dynamic Island style),
gestures that can be interrupted, and decorative mouse tracking. Springs keep
velocity when interrupted; CSS keyframes restart from zero.

```js
{ type: "spring", duration: 0.5, bounce: 0.2 }          // Apple-style, easier to reason about
{ type: "spring", mass: 1, stiffness: 100, damping: 10 } // physics, more control
```

Keep bounce subtle (0.1–0.3) and avoid it in most UI; use it for
drag-to-dismiss and playful moments. Tying a visual directly to mouse position
feels artificial; smooth it with Motion's `useSpring` (for example
`useSpring(rotation, { stiffness: 100, damping: 10 })`), but only for
decoration. A functional graph in a banking app is better with no animation.

## Component principles

- **Press feedback:** `transform: scale(0.97)` on `:active` with
  `transition: transform 160ms var(--ease-out)`; keep it within 0.95–0.98 on any
  pressable element.
- **Never animate from `scale(0)`.** Start at `scale(0.95)` (0.9 or higher) with
  `opacity: 0`; nothing in the real world appears from nothing.
- **Origin-aware popovers:** scale from the trigger with
  `transform-origin: var(--transform-origin)` (Base UI and Radix expose it).
  Modals are exempt and stay centered.
- **Tooltips:** delay the first one to prevent accidental opens; once one is
  open, adjacent tooltips open instantly with no animation
  (`[data-instant] { transition-duration: 0ms; }`). Enter with
  `opacity` and `scale(0.97)` over 125ms ease-out from the trigger origin.
- **Transitions over keyframes for interruptible UI.** Transitions retarget
  mid-flight; keyframes restart from zero. Anything triggered rapidly (toasts,
  toggles) uses transitions.
- **Blur masks an imperfect crossfade.** When two states overlap visibly, add
  `filter: blur(2px)` with `opacity: 0.7` during the swap (200ms). Keep blur
  under 20px; heavy blur is expensive, especially in Safari.
- **Enter states with `@starting-style`** instead of a `useEffect` that sets
  `mounted: true`:

  ```css
  .toast {
    transition: opacity 400ms ease, transform 400ms ease;
    @starting-style { opacity: 0; transform: translateY(100%); }
  }
  ```

  Fall back to a `data-mounted` attribute where support is missing.
- **Asymmetric timing:** slow where the user is deciding, fast where the system
  responds. Hold-to-delete fills over 2s `linear` on `:active` and snaps back in
  200ms ease-out on release.
- **Cohesion:** match motion to the component's personality. A playful
  component can be bouncier; a dashboard stays crisp. Sonner feels right partly
  because its slightly slower `ease` matches its design and name.

## Transforms

- Percentages in `translate()` are relative to the element itself:
  `translateY(100%)` hides a drawer or toast of any height. Prefer them over
  hard-coded pixels.
- `scale()` scales children too (text, icons), which is what a press should do.
- `rotateX()`/`rotateY()` with `transform-style: preserve-3d` give real depth
  (orbits, coin flips) without JavaScript.
- Set `transform-origin` to where the trigger lives.

## clip-path for animation

`clip-path: inset(top right bottom left)` eats into the element from each side
and animates on the compositor.

- **Reveal:** `inset(0 100% 0 0)` (hidden from the right) to `inset(0 0 0 0)`.
- **Tabs with perfect color transitions:** duplicate the tab list styled as
  active, clip the copy to the active tab, animate the clip on change.
- **Hold-to-delete:** a colored overlay at `inset(0 100% 0 0)` that transitions to
  `inset(0 0 0 0)` over 2s linear on `:active`, back in 200ms ease-out, plus
  `scale(0.97)` on the button.
- **Image reveal on scroll:** `inset(0 0 100% 0)` to `inset(0 0 0 0)` when in view
  (`IntersectionObserver`, or `useInView` with `{ once: true, margin: "-100px" }`).
- **Comparison slider:** overlay two images and set the top one's right inset from
  the drag position (`inset(0 50% 0 0)` at the midpoint).

## Gestures and drag

- **Momentum dismissal:** dismiss when distance passes the threshold or
  velocity (`Math.abs(distance) / elapsedMs`) exceeds about `0.11`; a flick is
  enough.
- **Damping and friction at boundaries:** past the natural edge, the element
  moves less the further it is dragged, instead of hitting an invisible wall.
- **Pointer capture** once dragging starts, so the drag continues outside the
  element.
- **Multi-touch protection:** ignore new pointers after the drag begins
  (`if (isDragging) return;`), or switching fingers makes the element jump.

## Performance

- **Animate only `transform` and `opacity`**; they skip layout and paint and run
  on the GPU. Animating `padding`, `margin`, `height` or `width` triggers layout,
  paint and composite. (`clip-path` and a measured-height accordion are the
  accepted exceptions.)
- **CSS variables inherit.** Updating `--swipe-amount` on a parent recalculates
  every child; set `element.style.transform` on the moving element instead.
- **Motion shorthand caveat:** from `motion` 14.2, `x`, `y`, `scale` and
  `rotate` are hardware-accelerated on HTML elements; before 14.2 they run on the
  main thread, so use `animate={{ transform: "translateX(100px)" }}`. Layout
  animations (`layout`, `layoutId`), `onUpdate`, `transformTemplate`, inertia
  and per-frame motion values stay on the main thread in every version.
- **CSS beats JS under load.** Compositor CSS animations stay smooth while the
  page loads; requestAnimationFrame-driven ones drop frames (Vercel's dashboard
  tabs moved from shared layout animations to CSS for this). CSS for
  predetermined motion, JS for dynamic interruptible motion.
- **WAAPI** gives JavaScript control with CSS performance:
  `el.animate([{ clipPath: "inset(0 0 100% 0)" }, { clipPath: "inset(0 0 0 0)" }], { duration: 1000, fill: "forwards", easing: "cubic-bezier(0.77, 0, 0.175, 1)" })`.

## Accessibility

- **`prefers-reduced-motion`** means fewer and gentler animations, not zero.
  Keep opacity and color transitions that aid comprehension; remove movement and
  position animation (under `reduce`, swap the slide for a 0.2s opacity fade;
  in Motion, `useReducedMotion()` sets the closed offset to `0` instead of
  `-100%`).
- **Gate hover motion** behind `@media (hover: hover) and (pointer: fine)`;
  touch devices fire hover on tap.

## Stagger

When several elements enter together, stagger them 30–80ms apart, with
non-uniform delays (0, 50, 90, 120ms) and one entrance per container, starting
from `opacity: 0; translateY(8px)` over 300ms ease-out. Stagger is decorative:
never block interaction while it plays, and never stagger lists people load many
times a day.

## Building loved components (Sonner principles)

1. Developer experience first: insert `<Toaster />` once, call `toast()`
   anywhere.
2. Good defaults beat options; most people never customize.
3. Naming creates identity.
4. Handle edge cases invisibly: pause toast timers when the tab is hidden, fill
   gaps between stacked toasts with pseudo-elements so hover holds, capture
   pointer events during drag.
5. Transitions, not keyframes, for dynamic UI.
6. A documentation site people can touch.

In lists where items enter and exit, tune the opacity and height animation
together by eye; there is no formula.

## Debugging motion

- Slow it down 2–5x or use the DevTools Animations panel, and step frame by
  frame. Look for two states visibly overlapping in a crossfade, abrupt starts
  or stops, the wrong `transform-origin`, and opacity, transform and color out
  of sync.
- Review animations again the next day with fresh eyes.
- Test touch gestures on a real phone (local dev server by IP, Safari remote
  devtools); simulators are a fallback.
