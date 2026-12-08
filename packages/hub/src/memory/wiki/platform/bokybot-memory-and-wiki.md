---
title: "Memory and the wiki"
summary: "What your bots remember, the knowledge wiki, and the guide they follow"
updated: "2026-12-08"
sources: []
---
# Memory and the wiki

BokyBot keeps memory in layers, so a bot does not have to re-derive the same answer on every
question. **Settings > Memory** shows the wiki pointer and the long-term memory layer; the
knowledge wiki has a screen of its own, opened with the **Wiki** button (the book beside
Routines and the gear).

## 1. What bots know: the wiki (profile memory moved here)

Profile memory used to be two documents: **USER.md** about you, and each bot's **MEMORY.md**.
It is gone. On the first start after this update the Hub copied every note into the wiki: your
USER.md notes became a page about you in the **People** folder ("About <your name>"), and each
bot's notes became "<bot name> notes" in **Reference/Bot notes**. A shared bot's notes (the
ones it kept for everyone, each saying who told it) went to its owner's wiki. Notes that were
still waiting for approval moved under a **Not yet approved** heading on the same page; they
were never confirmed, so check one before relying on it. An existing page with the same name
got the notes appended under "From USER.md (moved <date>)", never overwritten.

Settings > Memory no longer has the USER.md/MEMORY.md editors, and a bot no longer has
`memory_update`. What a bot learns about the user, the people, projects and places they deal
with, and the systems they run goes in the wiki, in the guide's folders, and bots look there
first. The old memory rows stay in the Hub's database for rollback, but nothing reads them
for a prompt any more. See [[bokybot-wiki-guide]].

## 2. Device facts

Facts scoped to a device: "the repos live in `~/Code`", "this machine runs Ubuntu 24.04".
They are what lets "the repo on my PC" resolve without asking. A bot reads them with
`device_facts`.

## 3. Long-term memory (recall)

Past conversations and extracted facts in a searchable memory bank. The default is
**Mnemosyne** (the Hub installs a pinned copy); an operator can configure Hindsight, a local
SQLite keyword store, or turn long-term memory off. A bot searches it with `memory_search`.
A finished run is kept automatically **unless it was tainted**: a run that read a web page,
a file, a skill, memory or another user's bot leaves nothing behind, because memory has no
approval step yet. The one exception is a bot with shared memory when the only taint is that
its user was using someone else's bot: that exchange may still be kept in the bot's shared
bank.
Reading memory taints the run like any other untrusted material, because it contains what
people and pages said.

Settings > Memory > **Long-term memory** is a browser, not an endless list. A line names the
count and the provider ("42 memories · stored in Mnemosyne"), and **Search memories** narrows
by words (it asks the Hub after a short pause) while the **bot filter** keeps one bot's
exchanges: All bots, or a bot that appears as a source. Entries are grouped by day — Today,
Yesterday, This week, This month, Older — newest first, 50 at a time with **Load more**. Each
row is one line: the start of the memory, a small bot chip and its age. Click it to see the
full text, its source, the date and the importance, with **Edit** and **Forget**. Forget asks
first. You can correct a working memory; an older, consolidated (episodic) memory can be
forgotten but not edited. If long-term memory is off on the Hub, the screen says so. All
searching, filtering and paging happens in the Hub, over your own bank only; the screen never
receives another user's memories. Memory text is model output or someone's words: it is
shown as text, never as markup.

## 4. The knowledge wiki

The wiki is a set of markdown pages per user, built on the Karpathy "LLM wiki" idea: pages
the bots keep about the people, places, devices, projects, decisions and procedures they learn
about, instead of re-reading raw documents every time. It is Obsidian-compatible.

Pages are filed in **folders**, like an Obsidian vault. A folder is a label in the page's
frontmatter (`folder: "Projects/Home server"`), not a directory on disk: every page is still
`pages/<slug>.md`, so its name stays unique across the wiki and moving it never breaks a
`[[link]]` to it. Folders nest up to four names deep. The `index` groups pages by folder, and
`wiki.list` returns each page's `folder` (absent for the top level) and its `links`.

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

### The bot tools

- `wiki_search` — full-text BM25 + Porter-stemmed search across user pages and `bokybot-*` docs (supports optional `scope`, `folder`, and `limit`, default 5); returns matching `##` section names and a tight snippet so bots can read only the sections they need.
- `wiki_read` — progressive-disclosure reader for one page (`page`), up to 8 pages in one batch (`pages`), or `index`, `schema`, `log`, or `raw/<id>`. Supports `sections` (selective `##` sections), `fields` (`meta`, `outline`, `links`, `backlinks`, `body`), and `mode` (`auto`, `compact`, `outline`, `full`): short pages return whole, large multi-section pages (>3,500 chars) auto-outline by default, `index` defaults to a compact folder-grouped list (with optional `scope`/`folder`), `schema` supports `mode: "compact"`, and `log` tails the last 25 entries by default.
- `wiki_write` — create or replace a page (`title`, `summary`, `content`), or patch a single `##` section in place (`page`, `section`, `sectionAction`: `replace`, `append`, or `delete`) so unchanged sections do not have to be rewritten. Leaving `folder` out keeps an existing page where it is; `""` moves it to the top level. The index and log update themselves.
- `wiki_ingest` — keep a source as it was, once, then fold it into the pages it touches.

The guide suggests top-level folders `People`, `Projects`, `Places`, `Systems`, `How-to`,
`Reference` and `Journal`, and tells a bot to read `index` first and reuse one rather than
scattering pages. `Systems` holds one page per machine or service host the bots know of (the
Hub's own machine, the user's paired devices, hosts they were asked to SSH into): what it is,
how BokyBot reaches it, the services running there and what to go there for, never a
password, key, token or other secret. The `BokyBot` folder is reserved for the Hub's own
pages. Bots delete a wrong, stale or duplicate page themselves with `wiki_delete`, after folding
anything still true into the page that stays; they have no tool to rename a folder. A delete
is refused when the page changed since it was read.

### Bots keep it without asking

Bots add, edit and remove wiki pages on their own, with no approval card and nothing waiting
for you, in every approval mode, even in a routine or after reading a web page. What still
holds: only your own bots can touch your wiki; a page that tries to carry instructions for
a bot is refused; a password or key a bot tries to write is kept in the vault instead; the
`bokybot-*` pages, the `BokyBot` folder and the index, log and schema can't be changed or
deleted; and every change is in the wiki's **log**. If a bot wrote something wrong, edit or
delete it yourself on the **Wiki** screen, or tell the bot.

Changes that were already waiting from before this (under **Waiting for you** at the top of
the Wiki screen) can still be approved or discarded there; no new ones are added.

### Editing it yourself

**Edit** opens the page's title, summary, folder and body. The folder picker suggests every
existing folder and accepts a new one; `BokyBot` is refused, because the Hub owns it. The
body has a **Visual / Markdown** toggle: Markdown is the page's source in a text box, Visual
is the same text in a rich editor, and the choice is remembered on this device. A save
carries the revision you read; if a bot changed the page meanwhile, the save is refused and
you see the bot's version rather than overwriting it. **Delete** asks first, and the same
revision rule applies. In the app's own folder the `bokybot-*` pages open read-only, with no
Edit or Delete.

### The BokyBot pages

Every user's wiki includes a **BokyBot** folder: the read-only pages you are reading now,
with slugs starting `bokybot-`. They are written by the Hub, appear in `wiki.list` and
`wiki_search` with `folder: "BokyBot"`, and the Wiki tab shows the folder last in the tree
with a **read-only** marker and no editor. A bot cannot write or shadow one: the whole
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
  plus an optional `folder`.
- **Folders**: a frontmatter label, not a directory; reuse one from the index, Title Case,
  at most 3 deep in practice, never `BokyBot`, and `Systems` for machines and service hosts.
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

## Related

- [[bokybot-chat]]
- [[bokybot-bots-and-brains]]
- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-faq]]
