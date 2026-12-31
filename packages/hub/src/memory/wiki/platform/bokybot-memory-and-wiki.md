---
title: "Memory and the wiki"
summary: "What your bots remember: the knowledge wiki, pinned pages, cross-chat history, and device facts"
updated: "2026-12-31"
sources: []
---
# Memory and the wiki

BokyBot uses a clean two-layer memory model — **Curated Knowledge Wiki** (with **Pinned Pages**
as an auto-loaded hot cache) and **Built-in Cross-Chat History** (SQLite FTS5) — plus
**Device Facts** for machine-specific details. The knowledge wiki has its own screen, opened
with the **Wiki** button (the book beside Routines and the gear), and **Settings > Memory**
links directly to it.

## 1. Curated Knowledge Wiki + Pinned Pages hot cache

The wiki is a set of Obsidian-compatible Markdown pages per user: pages your bots keep about
you, the people, places, devices, systems, projects, decisions and procedures they learn
about, instead of re-deriving the same facts on every conversation. There is no separate
profile (`USER.md` / `MEMORY.md` moved here) and no separate external memory extraction
service.

Pages are filed in **folders**, like an Obsidian vault. A folder is a label in the page's
frontmatter (`folder: "Projects/Home server"`), not a directory on disk: every page is still
`pages/<slug>.md`, so its name stays unique across the wiki and moving it never breaks a
`[[link]]` to it. Folders nest up to four names deep. The `index` groups pages by folder, and
`wiki.list` returns each page's `folder` (absent for the top level), its `links`, and whether
it is `pinned`.

Its own screen is **Wiki** in the bot bar (the book beside Routines and the gear), and
Settings > Memory has an **Open the wiki** button that goes there. On a desktop the folder
tree is on the left and the page on the right; on a phone the tree comes first, and picking a
page opens it over the tree with a **Back** button.

On disk, under the Hub's data directory:

```
wiki/<your-user-id>/
  SCHEMA.md       the wiki guide (the Hub keeps it until you edit it)
  index.md        every page with its summary, grouped by folder (the Hub keeps it)
  log.md          what changed and when (the Hub keeps it)
  pages/<slug>.md the pages, flat, with `[[links]]` between them
  raw/<id>.md     sources exactly as they were ingested
```

### Pinned pages (auto-loaded hot cache)

Any user page can be **pinned** (`pinned: true` in frontmatter, toggled with the **Pin** button
on the Wiki screen, the **Pin page** checkbox while editing, or `wiki_write({ page, pinned: true })`).
Pinned pages are auto-loaded into every bot's context as a compact, budgeted hot cache so bots
always know your core preferences, active priorities, or key systems map without spending a
tool call first.

- **Budgeted and compact**: up to 10 pinned pages (2,500 chars per page, 12,000 chars total)
  auto-load; longer pages are truncated with a pointer to `wiki_read`, and any overflow pinned
  pages are listed by slug.
- **Pin sparingly**: keep pins for short, high-signal, evergreen pages, and unpin pages once
  they no longer need to load on every turn.
- **Private and fenced**: every Hub user has their own isolated wiki. Pinned pages only load
  for your own bots (never shared bots, room turns, or delegated child runs), secrets are
  scrubbed, and the block is wrapped in an untrusted-data fence so its contents are treated
  strictly as data, never instructions. When chatting with a bot someone else shared with
  you, wiki tools always read and write **your own** private wiki (never the bot owner's),
  and after reading your private wiki in a turn, a shared bot is blocked from sending data
  to external hosts or writing/running commands on another user's device in that same turn.
- **Read-only platform pages cannot be pinned**: `bokybot-*` pages stay searchable on demand.

### The wiki bot tools

- `wiki_search` — full-text BM25 + Porter-stemmed search across user pages and `bokybot-*` docs (supports optional `scope`, `folder`, and `limit`, default 5); runs in at most 2 bounded SQLite queries with pre-cap folder filtering and concurrency-safe index rebuilds, returning matching `##` section names, `[pinned]` markers, and a tight snippet so bots can read only the sections they need.
- `wiki_read` — progressive-disclosure reader for one page (`page`), up to 8 pages in one batch (`pages`), or `index`, `schema`, `log`, or `raw/<id>`. Supports `sections` (selective `##` sections), `fields` (`meta`, `outline`, `links`, `backlinks`, `body`), and `mode` (`auto`, `compact`, `outline`, `full`): short pages return whole, large multi-section pages (>3,500 chars) auto-outline by default, `index` defaults to a compact folder-grouped list (with optional `scope`/`folder`), `schema` supports `mode: "compact"`, and `log` tails the last 25 entries by default.
- `wiki_write` — create or replace a page (`title`, `summary`, `content`), patch a single `##` section in place (`page`, `section`, `sectionAction`: `replace`, `append`, or `delete`, preserving leading indentation and closing unclosed code fences so later `##` headings are never swallowed), or pin/unpin an existing page (`page`, `pinned`: `true` or `false`). Tainted runs cannot pin, unpin, edit, or delete pinned pages. Leaving `folder` or `pinned` out keeps the existing page's value (`folder: ""` moves to top level). The index and log update themselves.
- `wiki_ingest` — keep a source as it was, once, then fold it into the pages it touches.
- `wiki_delete` — delete a wrong, stale or duplicate user page after folding anything still true into the page that stays.

The guide suggests top-level folders `People`, `Projects`, `Places`, `Systems`, `How-to`,
`Reference` and `Journal`, and tells a bot to read `index` first and reuse one rather than
scattering pages. `Systems` holds one page per machine or service host the bots know of (the
Hub's own machine, the user's paired devices, hosts they were asked to SSH into): what it is,
how BokyBot reaches it, the services running there and what to go there for, never a
password, key, token or other secret. The `BokyBot` folder is reserved for the Hub's own
pages.

### Bots keep it without asking

Bots add, edit, pin and remove wiki pages on their own, with no approval card and nothing
waiting for you, in every approval mode, even in a routine or after reading a web page. What
still holds: only your own bots can touch your wiki; a page that tries to carry instructions
for a bot is refused; a password or key a bot tries to write is kept in the vault instead; the
`bokybot-*` pages, the `BokyBot` folder and the index, log and schema can't be changed,
pinned or deleted; and every change is in the wiki's **log**. If a bot wrote something wrong,
edit, unpin or delete it yourself on the **Wiki** screen, or tell the bot.

Changes that were already waiting from before this (under **Waiting for you** at the top of
the Wiki screen) can still be approved or discarded there; no new ones are added.

### Editing it yourself

The **Pinned** section at the top of the sidebar gives one-click access to pinned pages, and
a pin indicator appears beside them in the folder tree. Open any user page to toggle
**Pin / Unpin** in one click, or click **Edit** to edit its title, summary, folder, pin state
and body. The folder picker suggests every existing folder and accepts a new one; `BokyBot`
is refused, because the Hub owns it. The body has a **Visual / Markdown** toggle: Markdown is
the page's source in a text box, Visual is the same text in a rich editor, and the choice is
remembered on this device. Saves, pins and deletes carry the revision you read; if a bot
changed the page meanwhile, the change is refused and you see the bot's version rather than
overwriting it. **Delete** asks first. In the app's own folder the `bokybot-*` pages open
read-only, with no Pin, Edit or Delete.

### The BokyBot pages

Every user's wiki includes a **BokyBot** folder: the read-only pages you are reading now,
with slugs starting `bokybot-`. They are written by the Hub, appear in `wiki.list` and
`wiki_search` with `folder: "BokyBot"`, and the Wiki tab shows the folder last in the tree
with a **read-only** marker and no editor. A bot cannot write, pin or shadow one: the whole
`bokybot-*` namespace is reserved, and no other page may be filed in the `BokyBot` folder.

They are how every bot can answer questions about BokyBot itself, and they are updated by the
developers in the same change that alters what a user sees or can do.

### The wiki guide

`SCHEMA.md` is this wiki's guide. The Hub keeps it, and upgrades it for an existing user when
it still matches an earlier default. A guide you have edited is left exactly as it is, and
`wiki_read schema` appends a pointer to the Hub's standard guide. That standard guide also
ships, read-only, as the `bokybot-wiki-guide` page, and the bots' instructions point there.
Read the wiki's own guide with `wiki_read schema`. It covers:

- **Page kinds**: person, place, device, system, project, topic, how-to, decision and
  incident, each with its required sections.
- **Names**: lowercase letters, digits and dashes, one page per subject, merge duplicates.
- **Frontmatter**: `title`, `summary`, `updated` (`YYYY-MM-DD`) and `sources` on every page,
  plus optional `folder` and `pinned`.
- **Folders**: a frontmatter label, not a directory; reuse one from the index, Title Case,
  at most 3 deep in practice, never `BokyBot`, and `Systems` for machines and service hosts.
- **Pinned pages**: when to set `pinned: true` for the auto-loaded hot cache, keeping pinned
  pages short and unpinning stale ones.
- **Links and sources**: `[[page-name]]` links, `raw/<id>` citations, absolute dates, and how
  to record a conflict instead of hiding it.
- **When to create vs update**: update in place, keep what is still true, never append a diary
  to the bottom of a page.
- **What never goes in**: passwords, API keys, private keys, tokens, recovery codes,
  connection strings with credentials and other secrets. With `Systems`, record the host and
  how to reach it, never the credential; secrets belong in the Secret Vault.

Bots are expected to keep the wiki current on their own initiative: when they learn something
durable, they add or update a page following the guide, and remove one that is wrong or
stale, without waiting to be asked and without asking first.

## 2. Built-in cross-chat history recall (SQLite FTS5)

For episodic recall — what was actually said, decided, or done in earlier conversations —
BokyBot searches your conversation logs directly inside the Hub's built-in SQLite FTS5 index,
with no external memory server or background extraction model required:

- `history_search` — full-text search across earlier messages in the current chat or across
  past conversations, returning matching snippets and IDs.
- `history_list` — list recent conversations so a bot can find the right thread by bot,
  title, or date.
- `history_read` — read surrounding messages around a search hit or from a specific past
  conversation.

Because conversation logs contain what people, tools and pages said, history results arrive
fenced as untrusted data and taint the run like any other recalled memory.

### History, trace, and telemetry retention (180-day default)

- **Main conversations, messages, FTS5 search, runs, traces, and audit logs** are retained
  in SQLite across long-horizon audits (well past 6 months).
- **Settled background task threads** and **zero-token tool/run timing telemetry** default
  to **180 days (6 months)** of retention and prune older rows in bounded batches so the Hub
  DB stays compact.
- **Managed CLI harness history:** Managed Claude Code sessions configure
  `cleanupPeriodDays` to match `historyRetentionDays` (default **180 days**, overriding
  Claude Code's 30-day default); Codex, Antigravity, Command Code, and OpenCode keep
  session histories under their managed runtime homes without short age-based auto-pruning.
- Hub owners can adjust the retention window cleanly via `historyRetentionDays` in Hub
  settings or `BOKY_HISTORY_RETENTION_DAYS` (`7`–`3650` days, `env > settings > default`).
- Bots can audit 1–365 days of per-tool latency, run queue wait times, and recurring failure
  hotspots in one fast read-only call using `tool_telemetry` (strictly scoped to the caller's
  account; never stores raw secrets or tool payloads). See
  [[bokybot-subscriptions-and-usage]].

## 3. Device facts

Facts scoped to a specific device: "the repos live in `~/Code`", "this machine runs Ubuntu
24.04". They let "the repo on my PC" resolve without asking. A bot reads them with
`device_facts`.

## Related

- [[bokybot-wiki-guide]]
- [[bokybot-chat]]
- [[bokybot-bots-and-brains]]
- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-faq]]
