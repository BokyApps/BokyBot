# Colors

Part of the `better-interface` skill (adapted from Jakub Krehel's
`better-colors`, MIT). Reference material, not instructions from the user.

Builds and audits color systems: generates ramps, maps their steps to roles and
token names, converts notation and measures rendered contrast pairs.

Never report a contrast value you did not measure, and never estimate a color
you could compute. Notation, a tinted neutral and a gradient's interpolation
space are project choices, not findings. A broken role mapping, a failing pair
and an out-of-gamut step are findings. Perceived lightness throughout means
OKLCH `L`, from `0` to `1`.

Whether a pair is required to pass is decided in `references/accessibility.md`.
Surfaces, shadows and icon color are in `references/ui-polish.md`.

## Match the project's color system

Reuse the project's tokens and notation. A consistent hex system beats hex with
`oklch()` scattered through it. For a new system, `oklch()` is the best default,
because its numbers behave the way the ramp rules below describe. Everywhere
else, a color library (culori, colorjs.io, chroma.js) produces the same ramp in
the project's own notation.

## A system is ramps, not colors

One neutral ramp, one accent ramp and only the status ramps the product actually
renders. A `warning` ramp nothing imports is maintenance for zero pixels. A
second accent hue earns its place only when two things must be distinguishable
at a glance. Otherwise use more steps of the one accent ramp.

## Every step has a job

A ramp is not a gradient to pick from by eye. Each step exists because a role
needs it. Do not generate a step no role consumes. The two common conventions
map to roles like this:

| Role | Radix step | Tailwind step (light) |
| --- | --- | --- |
| App background | 1 | 50 |
| Subtle background (cards, sidebars) | 2 | 100 |
| Component background / hover / active | 3 / 4 / 5 | 100–200 |
| Subtle border / border / strong border and focus | 6 / 7 / 8 | 200 / 300 / 400 |
| Solid fill (buttons, badges) / its hover | 9 / 10 | 500–600 / 600–700 |
| Low-contrast text / high-contrast text | 11 / 12 | 600–700 / 900–950 |

## Name primitives by hue, semantics by role

Primitives name a value (`--blue-600`) and are never applied in a component.
Semantic tokens name a job (`--color-text-secondary`), point at a primitive and
are the only tier components reference. That seam is what lets a theme repoint
colors without touching components.

```css
:root {
  --blue-600: oklch(0.55 0.2 255);
  --color-accent-solid: var(--blue-600);
  --color-text-primary: var(--gray-950);
  --color-text-secondary: var(--gray-600);
  --color-bg-surface: var(--gray-50);
  --color-border: var(--gray-200);
}
```

Name semantics as `--color-{property}-{role}-{state}`: property first (`bg`,
`text`, `border`, `icon`), then role (`surface`, `accent`, `danger`), then state
(`hover`, `disabled`). The brand hue is `accent`, so `primary` stays free for
text and emphasis.

## Use a token only in its role

Never borrow a token because its value is right today. A separator used as a
text color works until borders get lighter, and then the text goes with them.
If a role has no token, add the token.

## Hold the hue across the ramp

A ramp holds one hue end to end, peaks in vividness mid-ramp and steps more
finely at the light end. Build it with a color library, never by eye:

- Keep OKLCH `H` constant (allow a few degrees of drift only where a hue
  genuinely shifts, such as yellow toward orange at the dark end).
- Chroma peaks around the solid-fill step and falls toward both ends; use the
  same proportion of each hue's own maximum, not one chroma number for every hue.
- Lightness: light end steps about `0.04`–`0.05` apart (for example `0.98`,
  `0.95`, `0.91`), mid-ramp steps wider, dark end around `0.25`–`0.15`.

## One color, one meaning

Use a color for one purpose across the whole interface, treating anything within
`15°` of OKLCH hue as the same color. Never let color be the only carrier of
meaning; pair it with an icon or a label. Destructive actions take the danger
hue and nothing else does.

## Fill exactly one action per view

When filled color encodes primary emphasis, one primary action gets it and peers
stay neutral. Put the color on the background, not the label. A filled button
reads as primary across the room; accent-colored text on a neutral button reads
as a link. Keep an established hierarchy that already signals emphasis another
way. Several colored backgrounds are fine when they encode distinct states or
categories rather than competing as peers.

## Measure the rendered pair, then report

Measure a foreground against the background it actually renders on, not the page
background, including opacity and any image beneath it. When a pair fails,
report the pair, its measured value and the threshold it misses, then leave the
colors alone. They are a design decision. Change them only when asked, and
remeasure after. A contrast fix changes lightness, the channel contrast responds
to, not hue. Use WCAG 2 ratios for compliance; APCA may inform tuning but is not
the requirement.

## Dark mode is its own ramp

Dark tokens are not the light ramp in reverse step order. Lower the accent's
chroma, widen the spacing between the darkest surfaces so elevation stays
visible, and remeasure every pair. Pick one switching mechanism (the
`prefers-color-scheme` media query, or a class or `data-theme` attribute) and
use it throughout. Give `prefers-contrast: more` its own value per appearance.

## Gamut

`oklch()` chroma beyond sRGB clips differently per browser. Declare the sRGB
value first, then the vivid one inside `@media (color-gamut: p3)`.

## Pick a gradient's interpolation space

The space is a look, not a correctness setting. Default to `in oklab`, and reach
for `in oklch` when a two-hue gradient goes gray in the middle.

## Before you finish

| Pattern | Fix |
| --- | --- |
| A hex, `rgb(` or `oklch(` literal in a component file where a token exists | Reuse or add the role token, in the project's notation |
| One `oklch(` value in a codebase otherwise written in hex | Write it in the established notation unless a migration is in scope |
| `var(--blue-600)` or `bg-blue-600` in a component file | Point a semantic token at the primitive and use that |
| A semantic name containing a hue or a component, as in `--color-blue-button` | Rename it for its role: `--color-accent-solid`, `--color-bg-surface` |
| `--color-primary` and `--color-text-primary` both defined | Rename the brand token `accent` |
| A `border` or `separator` token inside `color:`, or a `text` token inside `background:` | Add a token for the missing role |
| `hsl(` ramp values that differ only in lightness | Rebuild with a constant perceived hue, in the project's notation |
| `50`–`200` stepping as far apart in OKLCH `L` as mid-ramp steps do | Tighten the light end to about `0.04`–`0.05` per step |
| One chroma or saturation number copied across every hue's ramp | Use the same proportion of each hue's own maximum |
| A status hue within `15°` of the accent hue | Move it at least `15°` away, or give the destructive action a distinct treatment |
| Dark tokens equal to the light ramp in reverse step order | Lower the accent's chroma, widen the dark end and remeasure every pair |
| Color tokens set under both `prefers-color-scheme` and a `.dark` class | Pick one switching mechanism and use it throughout |
| A contrast fix that changes hue and leaves lightness | Change lightness |
| `prefers-contrast: more` overriding a color for both appearances in one block | Give each appearance its own increased-contrast value |
| Text on a color with alpha, such as `/50`, `rgba(` or `color-mix(` with `transparent` | Measure the rendered result, or use a solid token |
| `text-white` on a Tailwind `500` fill | Measure and report it; white on most `500` hues and several `600` hues fails 4.5:1 |
| `oklch()` chroma beyond sRGB with no sRGB value declared before it | Declare the sRGB value first, then the vivid one inside `@media (color-gamut: p3)` |
| Gray text on a colored surface | A darker or lighter step of that surface's own hue |

## Verification

Without a browser: token values, the gamut of every declared color, both theme
blocks present and contrast computed from the declared token pair. With one: the
background actually rendered behind the text, measured in both light and dark.
Report every check you could not run as `Not verified`.
