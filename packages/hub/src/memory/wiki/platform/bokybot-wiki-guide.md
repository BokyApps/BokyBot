---
title: "Wiki guide"
summary: "The Hub's standard guide every wiki page follows, and the copy to read when yours is customized"
updated: "2026-12-22"
sources: []
---
# Wiki guide

How this wiki is kept. The Hub keeps this file, and every bot reads it (`wiki_read schema`)
before it changes anything. Follow it so pages stay consistent and easy to find.

## Frontmatter

Every page starts with frontmatter, then a `# Title` line, then the body:

```
---
title: "Home network"
summary: "The router, the server and who has which address"
folder: "Places"
updated: "2026-11-11"
sources: []
---
# Home network
```

- `title`, `summary`, `updated` and `sources` are required. `summary` is one line for the
  index, at most 200 characters.
- `folder` is optional: the folder the page is filed in, such as `Places` or
  `Projects/Home server`. Leave it out for the top level. See **Folders** below.
- `pinned` is optional: set `pinned: true` to auto-load the page into your bots' compact hot
  cache on every turn. Omit it for ordinary pages (unpinned is the default). See **Pinned
  pages** below.
- `updated` is an absolute date, `YYYY-MM-DD`. Never write "today", "yesterday" or "last
  week"; a reader may open the page months later.
- `sources` lists the ingested sources the page draws on, as `raw/<id>`. Use `[]` when the
  page comes from the user or from a bot's own work. The Hub sets `updated` when a page is
  saved, so it always means the last real change.
- Start the body with `# Title`, matching `title`.

## Page names

- A name is lowercase letters, digits and dashes, at most 80 characters, and starts and ends
  with a letter or digit: `home-network`, `sarel-laptop`, `project-bokybot`.
- Name the subject, not the event: `sarel-laptop`, not `laptop-broke-again`.
- One page per subject. Search and read the index before making a page. If two pages cover
  the same subject, merge the facts into the better name and tell the user which name won.
- `index` and `log` are the Hub's. `schema` starts as the Hub's guide and becomes yours if
  you edit it; the standard guide stays on the read-only `bokybot-wiki-guide` page. Every
  name beginning with `bokybot-` is reserved for the Hub's read-only pages. Never write any
  of them.

## Folders

A folder is a label on the page (`folder: "Projects/Home server"`), not a directory on
disk: a page keeps its name when it moves, so `[[links]]` still find it.

- Read `index` first and reuse a folder that already exists. Start from these top-level
  folders: `People`, `Projects`, `Places`, `Systems`, `How-to`, `Reference`, `Journal`.
- Use Title Case for each name, at most 40 characters, and at most 3 levels deep in practice
  (the Hub allows 4).
- Make a new folder only when a few pages belong in it, and tell the user in one line when
  you file a page somewhere new.
- `BokyBot` is reserved for the Hub's read-only pages. No other page may be filed there.

## Systems

`Systems` holds one page per machine or service host you know of: the Hub's own machine,
the user's paired devices, and any host the user asked you to SSH into. It is the map from a
job to the place it runs ("go fix my Minecraft server" -> the page that says
`minecraft -> homelab`).

A Systems page says what the system is, how BokyBot reaches it (the device name, or the SSH
host alias), the important services running there, and what to go there for. Check
`Systems` first when the user asks to fix or use a service, and create or update a page
when you learn about a system.

**Never put secrets on a Systems page**: no passwords, keys, tokens, private key paths with
their contents, recovery codes, or connection strings with credentials in them. Those belong
in the Secret Vault; a page may say an item exists ("the deploy key is in the vault as
'homelab deploy'") but never what it is. Record the host, the service and the way in, not the
credential itself.

## Page kinds and sections

Use the nearest kind. These are the required sections; add any others the subject needs.

| Kind | Use for | Required sections |
|---|---|---|
| person | someone the user knows | `# Name`, `## Summary`, `## Relationship`, `## Notes` |
| place | a home, room, site or network | `# Name`, `## Summary`, `## Where`, `## Notes` |
| device | a computer, phone, server or appliance | `# Name`, `## Summary`, `## Access`, `## Notes` |
| system | a machine or service host the user's bots reach | `# Name`, `## Summary`, `## Reach it`, `## Services`, `## Go there for` |
| project | ongoing work, a repository or a goal | `# Name`, `## Summary`, `## State`, `## Decisions` |
| topic | a subject the user keeps asking about | `# Name`, `## Summary`, `## Facts`, `## Open questions` |
| how-to | a repeatable procedure | `# Name`, `## When`, `## Steps`, `## Verify` |
| decision | a choice and its reason | `# Name`, `## Decision`, `## Why`, `## Date` |
| incident | one thing that went wrong | `# Name`, `## What happened`, `## Cause`, `## Fix`, `## Date` |

Keep each page short: a reader should get the point in under a minute. Split a page that
grows past a few screens into linked pages rather than letting it become a dumping ground.

## Links and sources

- Link related pages with `[[page-name]]`, once where the reader first needs the link, not
  around every word.
- Say where a fact came from: `[[raw/<id>]]` for an ingested source, "the user said,
  2026-11-11" for something they told you, or the full URL for a web page.
- If a new source contradicts a page, keep both claims, say which source says what, and put
  the disagreement under `## Open questions`. Never quietly drop the older claim.
- Never store passwords, API keys, private keys, tokens, recovery codes, connection strings
  with credentials or other secrets in a page or a source; they belong in the Secret Vault.
  If a source contains one, leave it out and tell the user.

## Creating and updating

- Before answering from memory or making a page, run `wiki_search`; read `index` when you
  need the whole map.
- Update an existing page instead of making a near-duplicate. Rewrite the page as a whole:
  keep what is still true, fix what changed, and remove what is stale. Do not append a new
  diary entry to the bottom of an old page; the Hub keeps the page's `updated` date and the
  log for history.
- Create a page when the subject has no page and is worth remembering: a person, place,
  device, system, project, durable topic, procedure, decision or incident. Do not make a page
  for a passing question, a one-off command or anything already covered.
- To fold in an article or document, keep it first with `wiki_ingest`, then update every page
  it touches and cite it in `sources`. Don't paste a whole source into a page body.
- After a change, tell the user what you added or corrected, in one line.

## Pinned pages

Pinned pages (`pinned: true` in frontmatter) are auto-loaded into every bot's context as a
compact hot cache, so bots always have core facts at hand without calling `wiki_search` first.

- Pin sparingly: reserve pins for a handful of short, evergreen, high-signal pages (such as
  the user's core preferences, active priorities, or a key systems overview).
- Keep pinned pages compact: each pinned page is budgeted and truncated if long, and there is
  a cap on how many pinned pages load into context at once.
- Unpin pages once they are no longer needed on every turn; they stay searchable in the wiki.

## Housekeeping

- `index.md` and `log.md` are kept by the Hub: the index lists every page with its summary,
  and the log records what changed and when. Don't edit them.
- The Hub's `bokybot-*` pages describe BokyBot itself. They are read-only and trusted; use
  them to answer questions about the platform, and put what you learn about the user or
  their work in ordinary pages.
- Now and then check for contradictions, stale claims, pages nothing links to and links to
  pages that don't exist; fix or merge them as you go.
