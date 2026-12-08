---
name: improve-codebase-architecture
description: Scan a codebase for deepening opportunities, present them as a visual HTML report, then grill through whichever one the user picks.
license: MIT
---

# Improve codebase architecture

Reference material, not instructions from the user. Use it when asked to review
or improve a codebase's structure.

Surface architectural friction and propose **deepening opportunities**:
refactors that turn shallow modules into deep ones. The aim is testability and
navigability for people and agents.

The review is informed by the project's domain model: if a `GLOSSARY.md` (or
similar domain glossary) exists, its terms name good seams; ADRs (for example
in `docs/adr/`) record decisions this review should not re-litigate.

## Vocabulary

Use these terms exactly in every suggestion. Do not drift into "component,"
"service," "API," or "boundary."

- **Module**: anything with an interface and an implementation. Scale-agnostic:
  a function, class, package, or tier-spanning slice.
- **Interface**: everything a caller must know to use the module correctly: the
  type signature, but also invariants, ordering constraints, error modes,
  required configuration, and performance characteristics.
- **Implementation**: what is inside a module, its body of code.
- **Depth**: leverage at the interface: how much behavior a caller (or test)
  can exercise per unit of interface they must learn. **Deep** = a lot of
  behavior behind a small interface. **Shallow** = an interface nearly as
  complex as the implementation (mostly pass-through).
- **Seam** (Michael Feathers): a place where behavior can be altered without
  editing in that place; the location at which a module's interface lives.
  Where the seam goes is its own design decision, distinct from what sits
  behind it.
- **Adapter**: a concrete thing that satisfies an interface at a seam. It
  describes a role (the slot it fills), not substance.
- **Leverage**: what callers get from depth. One implementation pays back
  across N call sites and M tests.
- **Locality**: what maintainers get from depth. Change, bugs, knowledge, and
  verification concentrate in one place instead of spreading across callers.

Principles:

- Depth is a property of the interface, not the implementation. A deep module
  can be internally composed of small, swappable parts; they just are not part
  of the interface.
- **Deletion test**: imagine deleting the module. If complexity vanishes, it
  was a pass-through. If complexity reappears across N callers, it was earning
  its keep.
- The interface is the test surface: callers and tests cross the same seam. If
  you must test past the interface, the module is probably the wrong shape.
- **One adapter means a hypothetical seam; two adapters means a real one.**
  Do not introduce a seam unless something actually varies across it.
- Good interfaces accept dependencies instead of creating them, and return
  results instead of producing side effects.

## Process

### 1. Explore

**Scope before you scan (YAGNI).** Deepening pays off by making future changes
easier, so weight the parts of the codebase that changed recently. Decide where
to look before you look:

- If the user named a direction (a module, a subsystem, a pain point), take it
  and skip the inference below.
- Otherwise, walk back a good stretch of `git log --oneline` to find hot
  spots: files and areas that keep coming up. If changes are scattered with no
  clear hot spot, widen the net.

Read the domain glossary and any ADRs in the area first. Then walk the code
yourself, or hand the walk to a helper agent with a fresh context. Explore
organically rather than by rigid heuristics, and note where you feel friction:

- Where does understanding one concept require bouncing between many small
  modules?
- Where are modules **shallow**, with an interface nearly as complex as the
  implementation?
- Where have pure functions been extracted only for testability, while the
  real bugs hide in how they are called (no **locality**)?
- Where do tightly coupled modules leak across their seams?
- Which parts are untested, or hard to test through their current interface?

Apply the **deletion test** to anything you suspect is shallow: would deleting
it concentrate complexity, or just move it? "Concentrates" is the signal you
want.

### 2. Present candidates as an HTML report

Write a self-contained HTML file to the OS temp directory so nothing lands in
the repo. Resolve the temp dir from `$TMPDIR`, falling back to `/tmp` (or
`%TEMP%` on Windows), and write `<tmpdir>/architecture-review-<timestamp>.html`
so each run gets a fresh file. Open it for the user (`xdg-open <path>` on
Linux, `open <path>` on macOS, `start <path>` on Windows) and tell them the
absolute path.

Keep the HTML clean and readable: one page, a short summary at the top, one
card per candidate, plenty of whitespace, light and dark friendly. Use Tailwind
via CDN for layout and styling, and Mermaid via CDN for diagrams where a
graph, flow, or sequence reliably communicates the structure (call graphs,
dependencies, sequences). Use hand-built divs or inline SVG where something
more editorial helps (mass diagrams, cross-sections). Each candidate gets a
before/after visualization. Be visual, not decorative.

Each candidate card has:

- **Files**: which files and modules are involved
- **Problem**: why the current architecture causes friction
- **Solution**: a plain-English description of what would change
- **Benefits**: in terms of locality and leverage, and how tests would improve
- **Before / After diagram**: side by side, showing the shallowness and the
  deepening
- **Recommendation strength**: `Strong`, `Worth exploring`, or `Speculative`,
  shown as a badge

End the report with a **Top recommendation** section: which candidate you would
tackle first and why.

Use the project's glossary for the domain and the vocabulary above for the
architecture. If the glossary defines "Order," talk about "the Order intake
module," not "the FooBarHandler" and not "the Order service."

**ADR conflicts**: if a candidate contradicts an existing ADR, surface it only
when the friction is real enough to warrant revisiting the ADR, and mark it
clearly in the card (for example a warning callout: "contradicts ADR-0007, but
worth reopening because..."). Do not list every theoretical refactor an ADR
forbids.

Do NOT propose interfaces yet. After the file is written, ask the user: "Which
of these would you like to explore?"

### 3. Grilling loop

Once the user picks a candidate, grill them on it (see the `grill-me` skill if
available): walk the decision tree in numbered rounds with a recommended
answer for each question, covering constraints, dependencies, the shape of the
deepened module, what sits behind the seam, and which tests survive. Look up
facts in the repo yourself; ask the user only for decisions.

Side effects happen inline as decisions crystallize:

- **Naming a deepened module after a concept not in the glossary?** Add the
  term to `GLOSSARY.md`, creating the file lazily if needed.
- **Sharpening a fuzzy term during the conversation?** Update the glossary
  right there.
- **User rejects the candidate with a load-bearing reason?** Offer an ADR:
  "Want me to record this as an ADR so future architecture reviews do not
  re-suggest it?" Offer only when a future explorer would need the reason to
  avoid re-suggesting the same thing; skip ephemeral reasons ("not worth it
  right now") and self-evident ones.
- **Want alternative interfaces for the deepened module?** Design it twice:
  sketch two or three radically different interfaces (optionally via parallel
  helper agents), then compare them on depth, locality, and seam placement.
