# Layout

Part of the `better-interface` skill (adapted from Jakub Krehel's
`better-layout`, MIT). Reference material, not instructions from the user.

Sets grouping, alignment, spacing and responsive structure, then stress-tests
that structure by resizing it, translating it and mirroring it for RTL.

Write every fix in the project's styling system. The numbers below apply only
where the project has no spacing scale or density system; otherwise use its
tokens. A finding needs a failure you can show, such as a clip, an overlap, a
broken mirror or a misread group. A value that differs from these starting
points is not one.

Neighbours: hit areas and focus behavior are in `references/accessibility.md`;
radius and shadows in `references/ui-polish.md`; line length, text spacing and
truncation mechanics in `references/typography.md`; the words in
`references/writing.md`; animation in the `emil-design-eng` skill.

## Group with space, not lines

Space groups first, background shapes second, separator lines last and only
where space alone can't carry the structure. The gap between groups is at least
2× the gap within one, so `8px` inside a group means `16px` or more between
groups. More space sits above a heading than below it, so the heading binds to
the content it introduces.

## Keep controls distinct from content

Give every interactive element a background shape, a border, an underline or a
consistent placement zone such as a toolbar. A control styled like the static
text beside it does not read as a control.

## Align to shared edges

Pick a small set of alignment edges and put everything on them. Use one project
spacing step per level of nesting, where `16px` is a useful default. Text inside
a padded container aligns with text outside it on the same edge where the design
intends one column.

## Logical properties for anything that mirrors

Write direction-dependent layout as leading and trailing. Reserve physical left
and right for physical geometry such as safe-area insets.

| Physical | Logical |
| --- | --- |
| `margin-left` / `margin-right` | `margin-inline-start` / `margin-inline-end` |
| `padding-left` / `padding-right` | `padding-inline-start` / `padding-inline-end` |
| `left` / `right` (positioned) | `inset-inline-start` / `inset-inline-end` |
| `border-left` / `border-right` | `border-inline-start` / `border-inline-end` |
| `text-align: left` / `right` | `text-align: start` / `end` |
| `float: left` / `right` | `float: inline-start` / `inline-end` |
| `border-top-left-radius` | `border-start-start-radius` |
| `width` / `height` | `inline-size` / `block-size` (optional) |

RTL progression: content, navigation order, progress, back/forward arrows and
sliders mirror. Clocks, media playback controls, phone numbers, code and
logos do not. `left: 50%; transform: translateX(-50%)` centring is
direction-agnostic and stays physical; swapping `left` for
`inset-inline-start` there breaks the centring. A `[dir="rtl"]` override on a
physical property must also clear the base property (`margin-left: 0`), or both
apply.

## Order by importance

The most important content sits near the top and the leading edge. Within a
row, identifying content leads and metadata and actions trail. Visual order
matches DOM order, so never move content out of source sequence with `order`,
`row-reverse` or grid placement; keyboard and screen-reader order follow the DOM.

## One primary action per view

Give each view one primary action. Once a view has more than 3 secondary
actions, put them behind a menu. Prefer a short view that links deeper over one
long view that shows everything at the top level. How color marks the primary
action is in `references/colors.md`.

## Hint at hidden content

Every piece of off-screen or collapsed content needs a visible cue. Use the
project's established cue, let the next item peek `16–32px` past the scroll edge,
or show a disclosure control. A horizontal scroller whose items end exactly at
the container edge hides that it scrolls.

A truncated value the user needs has a way to the full text: an expand control,
a detail view, or a tooltip that is also keyboard-reachable.

## Borderless controls need more clearance

Without an established density system, start with `12px` between adjacent
bordered or filled controls. Leave `24px` between the visible glyphs of
borderless text and icon controls, counting each button's own padding. Compact
layouts may use less, as long as hit areas never overlap and the controls stay
distinct.

## Inset buttons from the edges

In content layouts, keep full-width buttons inside the layout margins, starting
near `16px` inline on mobile. Edge-to-edge actions work when they follow
established platform chrome, account for safe areas and stay distinguishable
from system UI.

## Content bleeds, controls float

Backgrounds and media extend to the viewport edges. Controls and text stay
inside the layout margins and safe areas. `env(safe-area-inset-*)` is non-zero
only when the viewport meta includes `viewport-fit=cover`.

```css
.bottom-bar {
  padding-bottom: max(16px, env(safe-area-inset-bottom));
}
```

Content scrolls beneath sticky chrome. Set `scroll-padding-block-start` to the
sticky header's height, so anchored targets and focused elements never land
under it.

## Hold structure until it breaks

Breakpoints come from the content, not device presets. Keep the expanded layout
until it stops fitting, then collapse. Prefer container queries for
component-level adaptation, and test the smallest and largest supported sizes
first.

```css
.card-list { container-type: inline-size; }
@container (min-width: 40rem) {
  .card { grid-template-columns: 12rem minmax(0, 1fr); }
}
```

## Say which children shrink

Flex items shrink by default, but never below their content's minimum width. A
row that pairs a fixed-size item with text needs both defaults overridden.

Set `flex-shrink: 0` on icons, avatars, checkboxes and icon buttons, or a tight
row squashes a circle into a capsule. It goes on the flex item, which is the
wrapper when there is one.

Set `min-width: 0` on the child that holds text and `minmax(0, 1fr)` on a `1fr`
grid track. Without them a long word, URL, ID or wide table pushes the layout
past the viewport. Ellipsis and `overflow-wrap: break-word` do nothing in a flex
child until it has `min-width: 0`.

```css
.row { display: flex; gap: 12px; align-items: center; }
.row > .avatar { flex-shrink: 0; }
.row > .text { min-width: 0; flex: 1; }
```

## Plan for growth and clipping

Translated strings grow, and short ones grow proportionally more (often 30–40%
or more), so a one-word button label is the riskiest thing on the screen. Size
text containers with `max-width` and `min-height`, never a fixed width or
height, and let rows wrap. Test with pseudo-localization and one long-string
locale such as German.

Never park a critical action where resizing, zoom or scrolling clips it. Keep it
in the normal flow or in stable chrome.

## Before you finish

| Detection pattern | Fix |
| --- | --- |
| `grid-template-columns: … 1fr` on a track holding long text or a wide table | `minmax(0, 1fr)` |
| `text-overflow: ellipsis`, `truncate` or `overflow-wrap` on a flex child with no `min-width: 0` | `min-width: 0` on the flex child |
| `border-radius: 50%`, `rounded-full` or an `<svg>` on a flex child with no `flex-shrink: 0` | `flex-shrink: 0` on the flex item |
| `width: 100vw` | `width: 100%`; `100vw` includes the scrollbar and scrolls horizontally on desktop |
| `height: 100vh` on a full-height mobile pane | `100dvh` tracks the toolbar. The on-screen keyboard resizes only the visual viewport, so keep the bottom action in stable chrome |
| `height:` with a fixed length on a box holding text | `min-height`, or `max-height` with `overflow-y: auto` |
| `@media (max-width: …)` inside a reusable component | `@container` on the component's parent |
| `container-type: inline-size` on a flex item, inline-block or absolute element with no width | Give it a definite width; size containment collapses a shrink-to-fit box to zero |
| `env(safe-area-inset-*)` with no `viewport-fit=cover` in the viewport meta | Add it, or the insets resolve to `0` |
| `inset-inline-*` or `*-inline-*` combined with `safe-area-inset-left` or `-right` | Physical `left` or `right` with the matching inset, plus a `[dir="rtl"]` override |
| `float: left` on mirrored UI | `float: inline-start` |
| `translateX` or `background-position: left` on mirrored UI | A `[dir="rtl"]` rule; neither has a logical form |
| Sticky header with no `scroll-padding-block-start` | Set it to the header height |

## Verification

Without a browser, check logical properties in place of physical ones,
container and media queries against the supported viewport list, and DOM order
against visual order. With one, check every supported width, 320px, 200% zoom
and the RTL mirror. Report every check you could not run as `Not verified`.
