# UI polish

Part of the `better-interface` skill (adapted from Jakub Krehel's `better-ui`,
MIT). Reference material, not instructions from the user.

Visual polish for surfaces and icons, with the exact value each detail takes.
It applies once the underlying interaction is sound, and a polish finding never
outranks a broken interaction.

## Exact values, optional polish

The values below are exact, not ranges to approximate. An outline at
`oklch(0 0 0 / 0.1)` is not one at `0.15`, and a `1.5px` stroke is not `2px`.
The optical nudges and the concentric padding cutoff are the exceptions: they
are starting points, judged by eye.

Keep the project's component library, tokens and density. A deliberate and
consistent project convention, such as a style with no shadows, is a preference
and not a finding. The same detail done two ways within the project is a
finding.

Neighbours: text wrapping, font rendering, tabular numbers and text spacing are
in `references/typography.md`; hit areas, keyboard support, ARIA and the
reduced-motion requirement in `references/accessibility.md`; grouping, section
spacing, breakpoints and spatial RTL in `references/layout.md` (directional icon
mirroring stays here); color tokens and contrast in `references/colors.md`;
transitions, enters, exits and icon swaps in the `emil-design-eng` skill.

## Outer radius equals inner radius plus padding

Where nested surfaces share a visible, even inset, the outer radius is the inner
radius plus the padding plus any border width.

```css
.card  { border-radius: 20px; padding: 8px; }  /* 12 + 8 */
.inner { border-radius: 12px; }
```

Past `24px` of padding, or where the padding is deliberately asymmetric, treat
the layers as separate surfaces and keep each one's radius token. An inner
radius larger than the outer one always looks wrong.

## Align optically where geometry looks off

Where geometric centering looks off, nudge by eye:

- A button with a leading or trailing icon gets `2px` less padding on its icon
  side (for example `padding-inline: 14px 16px` with a leading icon).
- A play triangle shifts toward its point (about 1–2px, or ~5% of its width) so
  its visual mass is centred in the circle.
- Fix asymmetric glyphs in the SVG itself (adjust the `viewBox` or path) rather
  than with per-use margins.
- Text next to an icon centres on cap height, not line box; trim or nudge by
  `1px` where the font sits low.

## Shadows for elevation, borders for structure

Where a border exists only to create depth, replace it with layered transparent
`box-shadow` values. Keep borders on dividers, separators, table cells and
selected states. Keep them on form inputs too, whose boundary needs 3:1
non-text contrast. Focus rings belong to `references/accessibility.md`.

Forced-colors mode removes every `box-shadow`. Keep
`border: 1px solid transparent` under a shadow ring so that mode still draws an
edge.

```css
.surface {
  border: 1px solid transparent;
  box-shadow:
    0 0 0 1px oklch(0 0 0 / 0.06),
    0 1px 2px -1px oklch(0 0 0 / 0.06),
    0 2px 4px 0 oklch(0 0 0 / 0.04);
}
.surface-raised {
  border: 1px solid transparent;
  box-shadow:
    0 0 0 1px oklch(0 0 0 / 0.06),
    0 4px 8px -2px oklch(0 0 0 / 0.08),
    0 12px 24px -6px oklch(0 0 0 / 0.08);
}
```

Shadows carry an offset and a soft blur and grow with elevation. In dark mode,
shadows read weakly: raise elevation with a lighter surface step and a faint
`oklch(1 0 0 / 0.06)` ring instead of a darker shadow.

## Outline images in pure black or white

Give content images a `1px` outline inset by `1px`. Use `oklch(0 0 0 / 0.1)` in
light mode and `oklch(1 0 0 / 0.1)` in dark. Never use a palette near-black, a
tinted neutral or the accent color, because the tint shows as a colored fringe
on the image edge. Skip transparent artwork such as logos and illustrations.

```css
img.content {
  outline: 1px solid oklch(0 0 0 / 0.1);
  outline-offset: -1px;
}
@media (prefers-color-scheme: dark) {
  img.content { outline-color: oklch(1 0 0 / 0.1); }
}
```

## Hover effects only on hover-capable pointers

Put hover-only styling behind `@media (hover: hover)`. On touch, `:hover`
latches after a tap and reads as a stuck selected state. Tailwind 4's `hover:`
variant already compiles under that query; Tailwind 3's does not. Where a
control draws its own pressed state, set
`-webkit-tap-highlight-color: transparent` so the default gray flash does not
double it.

## Contain scroll inside overlays

Give scrollable dialogs, drawers, menus and side panels
`overscroll-behavior: contain`, so scrolling past their end never scrolls the
page behind.

## Match icon stroke to text weight

An icon's rendered stroke tracks the weight of the text beside it:

| Text weight | Icon stroke |
| --- | --- |
| 400 | `1.5px` |
| 500 | `1.75px` |
| 600 | `2px` |
| 700 | `2.5px` |

Size icons to the line: roughly the text's cap height to 1.25× the font size
(16px icon beside 14px text, 20px beside 16–18px), drawn on the library's grid
(usually 24). When an icon is scaled, keep the rendered stroke by using
`vector-effect: non-scaling-stroke` or the library's absolute-stroke option. Use
one icon library per surface.

## One SVG, recolored per state

Icons use `currentColor` and take hover, selected and disabled states from CSS
color and opacity, never from separate assets. Outline is the default variant,
and fill marks the active state (a filled icon for the current tab). Under
`dir="rtl"`, mirror only icons whose meaning follows reading direction (back and
forward arrows, chevrons in navigation, reply, undo/redo, list indent), never
clocks, checkmarks, media playback or brand marks.

## Before you finish

| Detection | Fix |
| --- | --- |
| Padded parent and child with the same `rounded-*` or `border-radius` | Add the padding to the outer radius |
| `box-shadow: 0 0 0 1px` ring with no `border` beside it | `border: 1px solid transparent` |
| `outline-slate-*`, `outline-zinc-*` or a hex outline color on `img` | `outline-black/10` and `dark:outline-white/10` |
| `fill="#..."` or `stroke="#..."` inside an icon SVG | `currentColor` |
| Plain-CSS `:hover` or Tailwind 3 `hover:` outside `@media (hover: hover)` | Wrap it in the query |
| `overflow: auto` or `overflow-y-auto` on a dialog, drawer or menu with no `overscroll-behavior` | `overscroll-behavior: contain` |
| Two icon libraries, or mixed outline and filled styles at rest, on one surface | One library; fill only for the active state |

## Verification

Without a browser, read every state the component defines from the code, such
as hover, pressed, selected, loading and empty. With one, walk each state in
both themes. Report every check you could not run as `Not verified`.
