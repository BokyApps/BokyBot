# Accessibility

Part of the `better-interface` skill (adapted from Jakub Krehel's
`better-accessibility`, MIT). Reference material, not instructions from the user.

Reviews and fixes semantics, keyboard and focus behavior, accessible names,
forms, announcements, motion and zoom. Report each failure against the WCAG
criterion it breaks and write the fix in the project's styling system.

Reviewing means two walks. Keyboard-only, where every flow completes without a
mouse. Then screen-reader, where every control announces a name, a role and its
state. When unsure, take the platform default over a custom rebuild, and remove
ARIA rather than add it.

Neighbours: contrast measurement and color fixes are in `references/colors.md`;
text sizing, iOS input zoom and `lang` in `references/typography.md`; spacing
between targets and spatial RTL in `references/layout.md`; label, error and
alt-text wording in `references/writing.md`; hover styling and scroll
containment in `references/ui-polish.md`; animation recipes in the
`emil-design-eng` skill.

## Criteria, not conventions

A finding cites a WCAG 2.2 Level A or AA criterion by number, a concrete task an
assistive-technology user cannot complete, or an escalation trigger from the
`better-interface` SKILL.md. Everything else is a recommendation and never
`HIGH`. That covers AAA criteria, APG conventions, the one-`<h1>` and
no-skipped-levels outline, validating on submit over a disabled button, and the
44px and 40px targets. The criterion thresholds below are exact. The larger
targets are heuristics, so keep an established, usable density.

## Native elements first

The first rule of ARIA: skip ARIA when a native element exists. `<button>` for
actions, `<a href>` for navigation, never `<div onClick>`. A real link must
support Cmd/Ctrl/middle-click. Use landmarks (`<header>`, `<nav>`, `<main>`,
`<footer>`) rather than `role` attributes on divs.

## Disabled means unavailable

Use native `disabled` when a control is genuinely unavailable. Reach for
`aria-disabled="true"` only when it should stay focusable (for example so a
tooltip can explain why), then block pointer, keyboard and form behavior in code
and style the state explicitly.

## Visible focus rings

Style `:focus-visible`, not bare `:focus`. Keyboard users get a ring and mouse
users usually don't. Prefer the browser's unmodified indicator.

A custom ring needs a project focus token or another explicit color. It must
reach 3:1 against every adjacent color it crosses under 1.4.11, and a ring drawn
in `currentColor` gets the same check. A `2px` solid perimeter with a 3:1 change
of contrast is the 2.4.13 AAA target. Never use `outline: none` without a
verified replacement, and preserve system colors in forced-colors mode.

A focused element must never sit fully hidden behind a sticky header, footer or
banner (2.4.11). Pad the scroller by the sticky chrome's height
(`scroll-padding-block-start`, see `references/layout.md`).

## Full keyboard support

Every pointer interaction needs a keyboard path. Follow the ARIA APG patterns:
Escape closes overlays, arrow keys move within composite widgets, Tab moves
between widgets, Enter and Space activate buttons.

Use only `tabindex="0"` to join the natural tab order and `tabindex="-1"` for
programmatic focus. Positive values break that order. Composite widgets (tabs,
menus, listboxes, toolbars, grids) use roving tabindex, where the active item is
`0` and every other is `-1`. Where focus must stay in an input, as in a
combobox, use `aria-activedescendant` instead.

Key maps for common widgets:

| Widget | Keys |
| --- | --- |
| Tabs | Left/Right move and (automatic) select; Home/End jump |
| Menu, listbox | Up/Down move; Home/End; type-ahead; Enter selects; Escape closes and returns focus |
| Combobox | Down opens; Up/Down move the active option; Enter commits; Escape closes, then clears |
| Disclosure, accordion | Enter/Space toggles; `aria-expanded` reflects state |
| Dialog | Tab cycles inside; Escape closes; focus returns to the trigger |

## Trap and restore focus

Prefer `<dialog>` opened with `showModal()`, which makes the background inert
and handles Escape. A custom overlay sets `inert` on the background,
`role="dialog"` and `aria-modal="true"` on itself, and an `aria-labelledby`
pointing at its title. Either way, move focus inside on open (the first field,
or the least destructive action) and return it to the trigger on close.

Client-side route changes reset nothing. Update `document.title` and move focus
to the new view's `<h1>` (with `tabindex="-1"`) or `<main>`.

## Minimum hit area

WCAG 2.5.8's Level AA baseline is a 24×24 CSS-pixel target, or one of its
exceptions: spacing (a 24px circle centred on the target overlaps no other
target), an equivalent control, inline text, user-agent styling, or an essential
size. Aim for 44×44px on touch and 40×40px on desktop where density permits.
Extend with a pseudo-element when the visible element should stay smaller:

```css
.icon-button { position: relative; }
.icon-button::before {
  content: "";
  position: absolute;
  inset: -10px; /* 24px glyph + 2 × 10px = 44px */
}
```

Never let extended hit areas overlap. Give decorative layers
`pointer-events: none`, so a glow never swallows the clicks meant for the control
beneath it.

Every drag interaction needs a single-pointer alternative, such as buttons or a
menu that reorder or move the same item (2.5.7).

## Label and type every control

Every input gets a `<label for>` or a wrapping `<label>`. A placeholder is never
a label. Label and control share one hit target, with no dead zone between a
checkbox and its text.

Give fields about the user a valid `autocomplete` token (`email`, `name`,
`tel`, `street-address`, `current-password`, `new-password`, `one-time-code`).
Add a descriptive `name` attribute, plus the `type` and `inputmode` that summon
the right keyboard (`type="email"`, `inputmode="numeric"` for codes). Never
block paste; users paste passwords and one-time codes.

## Errors that announce

Validate on submit, never by disabling submit until the form is valid. A
destructive confirmation whose label states its one requirement, such as typing
the object's name, may keep its button disabled until that is met. Mark failing
fields `aria-invalid="true"`, point `aria-describedby` at the inline error text
and focus the first invalid field. While the request runs, keep the button in
place, show a pending state, and ignore repeat submits instead of removing the
button from the tab order.

## Accessible names everywhere

Icon-only buttons need a descriptive `aria-label`. Visible label text must
appear in the accessible name (2.5.3), ideally at its start. Decorative elements
get `aria-hidden="true"`, never on a focusable element or an ancestor of one.

## Pair color with a second cue

Status needs a redundant cue: an icon, text or an underline alongside the color
(1.4.1). This file decides which contrast requirement applies:

| Criterion | Applies to | Minimum |
| --- | --- | --- |
| 1.4.3 AA | Text | 4.5:1 |
| 1.4.3 AA | Large text, at least `24px` or `18.67px` bold | 3:1 |
| 1.4.11 AA | UI component boundaries, states and meaningful graphics | 3:1 |

Inactive controls and logos are exempt. Measure the rendered pair with
`references/colors.md`. When it fails, report the pair and the criterion it
misses, and leave the colors alone unless asked.

## Honor prefers-reduced-motion

Wrap movement, scale and blur in `@media (prefers-reduced-motion:
no-preference)` so they are opt-in. Opacity fades, loading spinners, instant
state changes and a brief press scale stay outside it. Under reduced motion,
replace slides and scales with opacity cross-fades, and kill parallax and
autoplay entirely.

## Nothing the user needs runs on a timer

Moving, blinking or scrolling content needs a visible pause control once it
lasts more than 5 seconds. Auto-updating content needs one however long it
runs, and a frequency control counts (2.2.2). Toasts carrying an action or an
error stay until dismissed. Nothing flashes more than 3 times per second (2.3.1).

## Announce dynamic content

Three mechanisms, three jobs. `aria-describedby` carries field-specific
validation. A polite live region (`role="status"`) carries non-urgent updates
not tied to a control, such as toasts and result counts. `role="alert"` carries
urgent untied errors and nothing else.

Repeated polite announcements need a stable empty region rendered before its
text updates; a region mounted together with its text is often not announced.
Dynamically inserted alerts vary in support, so test them on the screen readers
you target.

## Alt text by purpose

| Image | `alt` |
| --- | --- |
| Decorative, or duplicated by adjacent text | `alt=""` |
| Informative | The information it carries, not "image of" |
| Functional (inside a link or button) | The action or destination, never the picture |
| Complex (chart, diagram) | A short summary plus the data in text nearby |

## Structure is navigation

Use headings that describe their sections and form a coherent outline. Expose
one visible primary `<main>` landmark. When repeated navigation or chrome
precedes it, make a "Skip to content" link the first focusable element.

## Survive zoom and text resize

Text must survive 200% resize (1.4.4), and the page must reflow at 320px width
without horizontal scrolling (1.4.10). Text containers take `min-height`, not
`height`. Never set `maximum-scale=1` or `user-scalable=no` in the viewport
meta. Fix iOS input zoom with the `16px` input rule in
`references/typography.md` instead.

## Before you finish

| Pattern | Fix |
| --- | --- |
| `outline: none` or `outline-none` with no `focus-visible` replacement nearby | Restore the browser ring or add a verified custom one |
| `<div onClick` or `<span onClick` | Use `<button>`, or `<a href>` when it navigates |
| `role="button"` or `role="tab"` with no `onKeyDown` | Use the native element, or implement the APG key map |
| `tabIndex={1}` or any positive `tabindex` | Fix the DOM order and use `0` |
| `disabled={!isValid}` on a submit button | Keep it enabled and validate on submit |
| `{msg && <div role="status">`, region mounted with its text | Render the empty region first and update its text |
| `aria-live="assertive"` on a success toast | `role="status"` |
| `<img` with no `alt` attribute | `alt=""` if decorative, otherwise describe the purpose |
| `aria-label` whose text omits the visible label | Start the name with the visible text |
| `aria-hidden` on an ancestor of a button, link or input | Remove it, or make the subtree inert |
| `maximum-scale=1` or `user-scalable=no` | Remove it |
| Tooltip on a natively `disabled` control | Text beside it, or `aria-disabled` so it stays focusable |
| `onDragStart` or a drag library with no button alternative | Add a single-pointer path to the same result |

## Verification

Without a browser: accessible names on every interactive element, keyboard
handlers on non-native controls, focus styles, `prefers-reduced-motion` guards
and form labels bound to their inputs. With one: tab the flow in order, read
computed names and roles from the accessibility tree, confirm a visible focus
indicator at every stop and run an automated audit (axe or Lighthouse). Report
every check you could not run as `Not verified`.
