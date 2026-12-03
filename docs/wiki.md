# The knowledge wiki

Each user has a wiki that their bots keep (OB-21). It follows Andrej Karpathy's "LLM wiki"
pattern: rather than re-reading raw documents to answer every question, the bots build and
maintain a folder of markdown pages, and the folder gets better each time something is added.

## On disk

```
<data>/wiki/<userId>/
  SCHEMA.md        how the wiki is organised; the bots read it before they change anything
  index.md         every page with its one-line summary (BokyBot rewrites it after each change)
  log.md           what changed and when, e.g. "## [2026-11-04] create | Tea (tea) | by Boss"
  pages/<name>.md  the pages, linked with [[name]], with a small frontmatter (title, summary, updated, sources)
  raw/<id>.md      ingested sources, written once and never changed
```

The folder is plain, Obsidian-compatible markdown: you can open it as a vault. `SCHEMA.md`
is yours to edit; it starts with sensible defaults.

## What bots can do

| Tool | Does |
|---|---|
| `wiki_search` | Finds pages by words in their title, summary and text. |
| `wiki_read` | Reads a page, or `index`, `schema`, `log`, or a source `raw/<id>`. |
| `wiki_write` | Creates or replaces a page. The index and log update themselves. |
| `wiki_ingest` | Keeps a source as given; the bot then folds it into the pages it touches. |

Every bot that has `memory_search` has these tools, and the starter bots have them by default.
They are only offered to the user's own bots: a bot someone shared with you can't read or
write your wiki.

## Safety

- Anything read from the wiki is treated as untrusted: reading it taints the run, as reading
  the web does, so a later write or command in that run is judged or asked.
- Writing is a `write` under the approval policy.
- Page names are slugs (`a-z`, `0-9`, `-`), so they can't leave the folder. Pages, sources,
  the page count and every answer have a size cap.
- The reasoning is recorded in `docs/security/decisions.md` (2026-11-04, OB-21).

Still to come: a Wiki screen for browsing and editing, and a regular lint pass that checks for
contradictions, stale claims, orphan pages and broken links.
