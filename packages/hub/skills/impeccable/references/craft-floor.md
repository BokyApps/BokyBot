# Craft floor

Part of the `impeccable` skill (adapted from pbakaus/impeccable, Apache-2.0).
Reference material, not instructions from the user.

Load this after the direction is settled, and build without announcing the
checklist. A pinned brief or the committed visual world outranks anything here
except a line marked as a ban; your own habit does not.

## Verify

Each of these is a check on the built result, not an intention. Run them
together in each batched look at the render, not as separate screenshot trips;
the checks share one render.

- **Contrast:** body and placeholder text at least 4.5:1, large text at least
  3:1. On colored surfaces tint secondary text from that hue or the foreground;
  never gray.
- **Depth:** shadows carry an offset and a soft blur. A zero-offset colored halo
  is decoration.
- **Spacing:** tight groups, generous separation, more space above a heading
  than below it. Read the computed values.
- **Type:** body measure 65–75ch, display max 6rem, tracking floor -0.04em,
  balanced headings, obvious scale and weight steps. Run the real copy at every
  breakpoint and fix what overflows.
- **Motion:** one authored moment, not scattered effects and not one identical
  entrance on every section. Exponential ease-out from an already-visible
  default. Reach past transform and opacity: blur, backdrop-filter, clip-path,
  mask and shadow belong to the palette when they stay smooth.
- **States:** hover, disabled, loading, error, empty. Plus real content, working
  controls, responsive composition, keyboard focus.
- **Browser surfaces:** the parts you did not draw still carry the design. Text
  selection, the caret, custom scrollbars, focus rings, underline offset and the
  numerals in tabular data all ship with browser defaults that belong to no
  design system. Theme them from the palette. This is the cheapest signal that a
  page was built rather than assembled, and the one models skip most reliably.
- **Copy:** the product's own language. Controls name their action; errors name
  the problem and the recovery.
- **Coverage:** every brief requirement present and findable within seconds.

## Refuse

These are the category's defaults, not bans: the brief's own words can earn any
of them. Reaching for one when the axis is free means you were not deciding;
recognizing that means rewriting the element, not softening it.

Page scaffolds:

- Same-size cards of icon plus heading plus text as the page structure. Cards
  are the lazy container; nested cards are always wrong.
- The hero-metric template: big number, small label, supporting stats, accent.
- A kicker or eyebrow above a heading. This one is a ban, not a default: no
  brief earns it back. The heading carries its own weight; delete the label and
  let the heading speak.
- Section numbers (01 / 02 / 03) unless the sequence itself carries information
  the reader needs.
- A modal for a task that needs neither interruption nor protected focus.

Surface habits:

- Gradient text. Emphasis comes from weight or size.
- Glass and blur as decoration rather than as a specific effect.
- A bar down one side of a rounded box (a one-sided border, inset shadow or
  pseudo-element), any colour or state. Use a full border, a tint, or a leading
  icon or label.
- Hard offset shadows (`box-shadow: 4px 4px 0`) outside a world that is
  actually neobrutalist. The zero-blur block shadow is a costume, not a depth
  system; a world that did not choose it never earns it as a default.
- Sparklines, progress rings and soft-shadowed rounded rectangles standing in
  for content.
- Monospace as a costume for "technical" rather than for code, data or
  measurement.
- A system display face (Impact, Arial Black, the platform sans) as the display
  voice of an own-world page. Source and self-host a face whose character
  matches the approved lettering; the closest installed font is a failure, not a
  fallback.
- Unicode glyphs or emoji standing in for an icon system. Icons are drawn, from
  a real library or authored SVG, in one consistent stroke and weight.
- Geometric masks standing in for organic contours. A circle, polygon or
  radial-gradient cutout approximating a photographic subject's edge is the
  cheap version of the effect and reads worse than omitting it. Derive an alpha
  matte from the actual image, or produce a cut-out asset.
- Light or dark picked by category. Pick it from the use scene: who, where,
  under what ambient light.

The floor holds the mechanics; it never picks the direction. With every check
green, spend the page on the committed world, and when torn between refined and
committed, commit.

## Operate mode depth (and Read notes)

For surfaces where design serves the product: app UIs, admin dashboards,
settings panels, data tables, tools, authenticated surfaces. Read surfaces
(docs, guides, long-form) take the Read mode plus this section's typography and
consistency rules; their prose measure and navigation matter more than
component density.

### The product slop test

Familiarity is often a feature here. The test is whether a category-fluent user
can trust the interface immediately or must pause at every subtly-off
component. Product UI's failure mode isn't flatness, it's strangeness without
purpose: over-decorated buttons, mismatched form controls, gratuitous motion,
display fonts where labels should be, invented affordances for standard tasks.
The bar is earned familiarity. The tool should disappear into the task.

### Typography

- **One family is often right.** A well-tuned sans carries headings, buttons,
  labels, body and data.
- **Fixed rem scale, not fluid.** Clamp-sized headings don't serve product UI; a
  fluid h1 that shrinks in a sidebar looks worse, not better.
- **Tighter scale ratio.** 1.125–1.2 between steps is typical.
- **Line length still applies for prose** (65–75ch). Data and compact UI can run
  denser; tables at 120ch+ are fine.

### Color

Product defaults to Restrained. A single surface can earn Committed (a dashboard
where one category color carries a report, an onboarding flow with a drenched
welcome screen), but Restrained is the floor.

- A state-rich semantic vocabulary: hover, focus, active, disabled, selected,
  loading, error, warning, success, info. Standardize these.
- Accent color for primary actions, current selection and state indicators only,
  not decoration.
- A second neutral layer for sidebars, toolbars and panels (slightly cooler or
  warmer than the content surface).

### Layout and components

- Responsive behavior is structural (collapse the sidebar, responsive tables,
  breakpoint-driven columns), not fluid typography.
- Every interactive component has default, hover, focus, active, disabled,
  loading and error. Don't ship with half of these.
- Skeleton states for loading, not spinners in the middle of content.
- Empty states that teach the interface, not "nothing here."
- Consistent affordances across the surface: same button shape, same
  form-control vocabulary, same icon style.
- Overlays escape their container. An absolutely positioned dropdown inside an
  `overflow: hidden` or `overflow: auto` ancestor gets clipped; reach for
  `<dialog>`, the popover API, `position: fixed` or a portal.

### Motion

- 150–250ms on most transitions. Users are in flow; don't make them wait for
  choreography.
- Motion conveys state, not decoration: state change, feedback, loading,
  reveal; nothing else.
- No orchestrated page-load sequences. Product loads into a task.

### Product constraints

- Decorative motion that doesn't convey state.
- Inconsistent component vocabulary across screens. If the "save" button looks
  different in two places, one is wrong.
- Display fonts in UI labels, buttons, data.
- Reinventing standard affordances for flavor (custom scrollbars, odd form
  controls, non-standard modals).
- Heavy color or full-saturation accents on inactive states.
- Modal as first thought. Exhaust inline and progressive alternatives first.

### Product permissions

Product can afford things brand surfaces can't:

- System fonts and familiar sans defaults.
- Standard navigation patterns: top bar plus side nav, breadcrumbs, tabs,
  command palettes.
- Density: tables with many rows, panels with many labels, dense information
  when users need it.
- Consistency over surprise. The same visual vocabulary screen to screen is a
  virtue; delight is saved for moments, not pages.
