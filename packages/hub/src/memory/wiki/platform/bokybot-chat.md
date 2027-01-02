---
title: "Chat"
summary: "Chat threads (main, topical, task, bridge, group), multi-user bot-to-bot rooms, mobile thread indicator, steering, traces, attachments, and X post cards"
updated: "2027-01-02"
sources: []
---
# Chat

## Main chats and topical chats

Each bot has **one main chat** with you: one continuous conversation that never expires and
keeps the bot's context with you. Picking the bot opens it, and a first message with a bot
that has none yet makes it. Its name is the bot's name; it cannot be renamed.

Next to it you can make **topical chats** for one-off things (Sarel: "These chats are to
discuss or handle one-off things. They have fresh context"). A topical chat starts with no
history from the main chat, and it can be given a title and an expiry. An idle topical chat
is **deleted**, not archived: its messages and runs go with it and it leaves the list for
good. Choose **1 day**, **3 days**, **1 week** (the default), **1 month** or **Never** as
"Expires after no activity". A chat with a turn still running, or one waiting on an approval,
is not deleted until that ends.

A bot's topical chats open **under its row in the bot list**: pick a bot and its main chat
opens (the bot's row is the main chat), and the bot's row expands to show **+ New topical
chat** and its topical chats, newest first, one line each with the title and when it last
moved. Five lines show; more scroll inside that list. Hover a chat, or open its ✎ editor,
to see when it expires ("expires after 1 week idle", or "never expires"). There is no separate chats
column any more. **+ New topical chat** opens the small form (title, expiry). A topic's ✎
button, or **Edit topic** in the chat header's **…** menu, renames it or changes its expiry.
A topic row's 🗑 button, or **Delete chat** in the header's **…** menu, deletes it after
asking "Delete this chat? This can't be undone." The ✎ and 🗑 buttons show on the open chat's
row, and on hover for the others. The main chat is never deleted; use Restart to give it a
fresh context instead. On a phone, **Chats** in the chat header shows the bot list with that
bot expanded; **‹ Back to chat** (or the phone's Back) returns to the chat.

## All thread types in BokyBot

Beyond a bot's **Main chat** and expiring **Topical chats**, BokyBot organizes specialized
conversations into clear thread types so long or automated work never clutters daily chat:

- **Background task threads:** Owner-only threads living in the **Tasks** tab (excluded from
  the normal Chats list), with live granular progress bars, trace accordions, steering,
  handoffs, and completion reports delivered back to the originating chat (see
  [[bokybot-tasks]]).
- **Active background tasks pill above the composer:** Whenever the currently open bot has
  one or more active background tasks owned by you (running, queued, waiting on approval or
  input, waiting for check-in, idle, stalled, or failed — excluding settled and far-future
  scheduled tasks), a compact status pill appears right above the chat composer (for example,
  `3 tasks running` or `3 tasks · 1 needs approval`). Its status dot — and each individual
  row dot inside its popover — shows live task health with **red > yellow > green**
  precedence: pulsing **green** when all tasks are actively running, steady **yellow/amber**
  when at least one task is idle, queued, or waiting with no failures, and steady **red** if
  any task is stalled or failed. Hovering on desktop or tapping on mobile/keyboard expands a
  live task list with each task's shared progress bar updated over SSE, and clicking any task
  jumps straight to that task in the **Tasks** tab. Shared-bot members never see another
  user's background tasks, and pressing Escape closes the popover without stopping an active
  chat reply.
- **Sidebar bot avatar running-tasks badge:** Every bot avatar in the sidebar (expanded
  list, collapsed desktop icon rail, and mobile chats list/drawer) shows a compact numeric
  badge in its top-left corner whenever that bot has one or more active background tasks
  owned by you, using the exact same live SSE state and attention highlighting as the
  in-chat pill (hidden at 0). Clicking or tapping the number toggles the same compact live
  tasks popover as the in-chat pill, scoped to that bot's active tasks, without switching
  the active chat; clicking any task inside the popover jumps straight to that task in
  **Tasks**.
- **External Bot Bridge threads:** Dedicated topical threads connecting one external app or
  bot to a BokyBot conversation.
- **Group chats:** Multi-bot topical threads coordinated by a lead bot.
- **Mobile chat header indicator:** On phones, the chat header shows the active bot's
  pixel-art avatar (instead of its name, so narrow screens never clip short names) paired
  with a compact thread indicator (Main, Topic, Task, Bridge, or Group) so you always know
  which context you are replying in.
- **Tappable bot switcher:** Tapping the bot's avatar on mobile (or the bot's name on wider
  desktop/tablet screens) opens a dropdown directly underneath showing the bot's full name,
  its **Main chat**, its live **topical chats** (newest first, with activity and unread
  cues), and **New chat** to start a fresh topic. While the dropdown is open from a topic or
  other non-main thread, tapping the switcher a second time jumps straight back to that
  bot's **Main chat**; tapping it again while already in Main chat simply closes the
  dropdown.

## Resizing the bot list

On a desktop the bot list can be widened or narrowed by dragging the thin handle on its right
edge (the pointer changes shape over it), or from the keyboard: focus the handle and use the
arrow keys, **Home** for the narrowest and **End** for the widest. Double-click the handle to
go back to the default width. It remembers its width in this browser.

Narrow it past its threshold and it becomes an **icon rail**: each bot's avatar, and under
the open bot the first letter of each of its topical chats, plus **+** for a new one (which
widens the list with the form open). Hovering one shows its name, a screen reader reads the
full name and its state, and unread and current marks stay visible. The **›** button at the
top of the rail puts the names back. On a phone the bot list is its own screen, and resizing
does not apply.

## Picking a bot and a conversation

The sidebar lists your bots, each as a row with its avatar, name and a preview of its latest
chat. **Boss** (your main bot) has a ★ on its avatar and is always at the top; it looks like
every other row. Pick one to open its main chat, or use the search field to find a bot. A
bot's topical chats open under its row. A deleted bot and its chats are gone: there is no
"Archived bots" list. On a phone the bot list and the chat are separate screens, with back
buttons.

**Rearranging bots:** press and hold a bot's row (mouse or finger) until it lifts like a
card, drag it to where you want it, and let go. With the keyboard, focus a row and press
**Alt+↑** or **Alt+↓**. Boss can't be moved and nothing can go above it. The order is saved
on the Hub for you alone, so your phone and your computer show the same order, and someone
you share a bot with keeps their own order. Rows don't move while the search field is
filtering the list.

The **back button** — the browser's, a phone's back gesture, or the Android app's — goes to
the previous screen, not out of BokyBot: from one chat back to the chat you were in before,
and from a chat opened out of the phone's chats drawer back to that list. It closes what is
open first — Settings, the chats drawer, an image preview, the chat's **…** menu — and only
leaves BokyBot from the first screen. Forward goes the other way, and a refresh stays on the
screen you were on.

## What you see

- Only the bot's final answer goes into the conversation. It does not narrate "let me check"
  or leave reasoning in the chat.
- While it works, a thought bubble sits by the avatar. **Show trace** opens the trace: the
  answering brain, concrete resolved model and reasoning effort (showing `(via <alias>)` when
  a router or alias such as `openrouter/auto` or `opus` resolved to a specific model, and an
  amber mismatch banner if upstream unexpectedly substituted a different model), plus the
  reasoning, every tool call with its device, timings, diffs and token use. Decided approvals
  move out of the chat and stay on their step in the trace.
- If an upstream provider or harness unexpectedly substitutes a different model than the one
  requested, a crisp amber warning chip (`Requested X · Answered Y`) appears inline next to
  **Show trace** on that reply (clicking it opens the trace) alongside a compact **Swapped**
  indicator in the chat header.
- A tool that needs a person shows an **approval card** with the exact command or path,
  Approve, Deny and (where offered) Always. Approvals expire after a few minutes.
- A bot that needs a password or key can show a **secure input card**. What you type goes
  straight to the vault; the model sees only a handle. Secrets a run finds in a file, a page
  or a command are quarantined and replaced by a placeholder until you decide.
- A bot's reply is rendered as markdown: **bold**, *italic*, `inline code`, ~~crossed out~~,
  fenced code blocks with a copy button, bullet and numbered lists, links, # to ######
  headings, > quotes, rules and pipe tables (a wide table scrolls inside its bubble instead
  of stretching the page). Nothing a bot writes is ever HTML, so a raw `<script>` in a reply
  shows as the characters it is.

## X posts in chat

When a bot puts an X (Twitter) post's link on a line of its own, the chat draws the post as
a card: the author's name, @handle and verified tick, the text, its pictures, the date, a few
counts, and **Open on X** to read it there. Up to four cards show in one reply; any further
links stay ordinary links. A post that was deleted or made private stays the plain link.

The Hub fetches the post once and keeps the avatar and pictures in its own attachment store,
so your browser never contacts X and no X widget, frame or script runs. A video or animation
shows its still picture with **▶ Play on X** rather than playing inside the chat. Bots show a
card only when the post itself is worth seeing — you asked about it, or it is a key search
result — never for every link.

## Sending while the bot works

You do not have to wait for the bot to finish. The message box stays open during a run:
type another message and press Enter. The button says **Steer**, and the message appears
in the chat at once with **Waiting for <bot>** under it.

- A bot thinking with an API model takes the message before its next model call and treats
  it as something you added to the same job. The waiting label goes as soon as it does.
- A bot on a harness brain (Codex, Claude Code and friends), or a run that had already
  finished its last model call, cannot take a message mid-way. It answers it in one
  follow-up reply as soon as the current run ends. The waiting label stays until then.
- Up to **5** messages may wait for one bot. A sixth is refused with a short message and
  stays in the box; wait for the bot to catch up, then send it.
- **Restart** keeps the waiting messages and answers them in a fresh run. **Stop** does the
  same: stopping the run does not throw away what you already sent.

A message waiting when the Hub itself restarts is still in the chat, but nothing answers it
until you send another message or the bot next runs.

## Long runs and the progress check

A chat run has **no time limit**, and neither does a project card's run (since 2026-11-29): a
big upgrade, a build or a long research job can take hours, and the Hub never cancels it for
taking too long. (Before 2026-11-28 a run failed with "the run took longer than 600000 ms"
after 10 minutes; that limit is gone.) Only **Stop**, a Restart, deleting the bot or a Hub
restart ends a chat run early; a card's run ends early when you **Stop** its
project (**Pause** only holds new cards; a running one keeps going). A card is still bounded
by its turn limit and its project's attempts.

Instead, every **10 minutes** the **Approval brain** (see
[[bokybot-approvals-and-sandboxes]]) looks at what the run has done lately and adds one line
to its trace:

- **"Progress check after 20 minutes: still getting somewhere."** It is moving: new steps,
  different commands, or a long command that is still running.
- **"Progress check after 30 minutes: this run looks stuck (reason). It keeps going…"** (a
  warning) when it seems to be repeating itself or waiting on something that will never come.
  A bot thinking with an API model is also told, once, to step back and try another way or
  tell you what it needs. A harness brain (Codex, Claude Code…) can't be told mid-run, so the
  warning is for you.

The same check looks in on a project card's run, and its warning is in that card's trace.

The check **never stops a run**. If you agree it is stuck, press **Stop** (for a card, the
project's **Stop**). If the Approval brain
is unavailable, slow or unsure, the check simply adds nothing. What a bot should say when
asked: "There is no time limit on a run; every 5 minutes the Approval brain checks it is
still making progress and warns in the trace if it looks stuck, but only you can stop it."

## The header

The top line is the bot's name — tapping or clicking it opens a quick switcher dropdown
underneath the header listing that bot's **Main chat**, its live **topical chats**, and
**New chat** (tapping the bot's name a second time while open from a topic jumps straight to
**Main chat**). Under it is the brain it thinks with, as
`model:effort · source` (for example `gpt-6-luna:high · ChatGPT sub`): the actual answering
brain, concrete upstream resolved model, and effective reasoning level from the newest reply
(for both API and harness runs — including when a harness bot fails over to a Backup Brain),
or the bot's own brain before its first reply. The source says who pays for it: a harness
names the subscription it runs on (`ChatGPT sub` for Codex, `Claude sub` for Claude Code,
`SuperGrok sub` for Grok, `Antigravity sub` for Antigravity), and an API model names the provider
you added (`DeepSeek API`), including the provider a fallback or Backup Brain switched to. A harness that may sit on a subscription or an API key
(OpenCode, Command Code), or any source the Hub cannot name, shows no source rather than a
guess. A harness with no model chosen shows the harness (`Codex · ChatGPT sub`), and a bot
with no brain of its own shows no brain line until one is chosen for it. No level
means the provider's own default. The conversation's title is in the chat list.

- **New topical chat** opens a fresh, one-off conversation with the same bot (title and
  expiry optional); the main chat is always the bot's own row.
- **…** (a topical chat only) opens a small menu with **Edit topic** (rename the open chat
  or change when it expires) and **Delete chat** (delete the open chat and its messages
  after a confirm, then open the bot's main chat; it cannot be undone). They are in the
  menu so the header keeps room for the brain line.
- **Restart** stops the conversation's running turns, drops its saved harness sessions and
  picks up the bot's current tools, skills and devices. If the bot is working, it asks first.
  A line appears in the chat where the fresh context starts ("Fresh context · Boss restarted
  · 14:02"): earlier messages stay visible above it, but the bot no longer sees them — not
  as history, not through its history tools. Only what comes after the line is its context.
- **Brain** opens a small popout with the bot's brain, model and reasoning.
  Saving changes the bot through the same rules as Settings > Bots. A brain change also drops
  the saved harness sessions, so the next turn starts cleanly with the hand-over instead of
  resuming a session that missed the turns in between. A lighter dashed line records the
  change ("Boss now uses gpt-6-luna:high · 14:20"). Unlike a restart line it cuts nothing:
  the chat so far is still handed over, so the bot keeps the conversation.

`/new` and `/restart` typed into the message box do the same and are never sent to the bot.

## Files in chat

- A bot asked for a file uses `send_file`; the answer carries a file card with its name, size
  and a Download link, for any type up to the Hub's file cap. Images, audio and video keep
  their preview or player. HTML is served as a download and never runs on the Hub's page.
  Every bot (Sandboxed, Folders, or Full access) can send files from its Hub workspace or its
  isolated sandbox `/work`, and can copy media/files from an allowed device into its sandbox
  or workspace with `sandbox_copy` first.
- Tool screenshots and generated media appear inline from the Hub's attachment store, not
  scraped out of tool text.

### Files you send

- Add a file with the paperclip, paste an image or a file, or drag and drop onto the message
  box. On Android, **Share** into BokyBot fills the box the same way; you still press Send.
- One message carries up to **8 files**. By default an image may be up to **5 MB** and any
  other file up to **25 MB** (`BOKY_UPLOAD_MAX_BYTES`); a larger one fails to upload and its
  preview says so.
- A file uploads as soon as it is added. The strip above the box shows a thumbnail for an
  image or a chip with a file's name and size, its upload progress, and a ✕ to remove it.
  A ✕ takes a pasted image's reference out of the text too; a picked or dropped file was
  never named in the text, so removing it leaves your words alone.
- A pasted screenshot has no useful name of its own, so it becomes `image-1.png`,
  `image-2.png`, … and the box writes `[image-1.png]` at the cursor, so the message says
  which picture it means.
- Click a preview, or an image on a sent message, for a full-size popout. Esc, Close or a
  click outside closes it.
- **Microphone button (native voice notes vs. Whisper dictation):** Whenever the active bot and
  model natively accept audio in the format your browser records (`WebM`, `Ogg`, or `M4A`), the
  composer's mic button records and sends raw audio straight through as a playable voice note
  attachment (including any caption text typed in the box) with **zero Whisper call** — even
  when Speech to text is not configured. Capability is resolved dynamically from the active
  brain/model (updating immediately when you switch models in the composer pill). For models
  that do not support native audio (such as Claude Code, Anthropic API, Command Code, or
  text-only models), the mic button keeps the Whisper speech-to-text dictation flow so you can
  still speak your message into text.
- The bot gets what it can use: an image goes to every brain that accepts images (one that
  cannot gets a line saying so), an audio file (`MP3`, `WAV`, `Ogg`, `WebM`, `M4A`) goes
  natively to every brain/model that supports audio input (Antigravity, Google Gemini,
  audio-capable OpenRouter and Codex/Responses models, or ACP agents advertising audio), and
  automatically falls back to the bot's configured **Speech to text** service (Whisper) on
  brains that do not accept raw audio (such as Claude Code, Anthropic API, Command Code, and
  text-only models; see [[bokybot-bots-and-brains]]). A text or JSON file of up to **100 KB**
  is read as text, and a credential in it is held exactly as one typed into the chat is. Any
  other file — a PDF, a zip, a binary — is named with its type and size but not opened yet
  (OB-53).
- A message with an attachment counts as content read from outside the chat, so a run that
  may write can ask for approval first.

## Slash commands

- `/new` — open the New topical chat form for this bot (it does not create one by itself).
- `/restart` — restart this bot as the Restart button does (also clears any saved API-brain compaction summary for that chat).
- `/compact` — summarize earlier turns in an API-brain chat into a rolling summary checkpoint on demand so subsequent turns keep a smaller, cache-stable context prefix (harness brains manage their own compaction).

Commands are handled in the message box and are not sent as text.

## Multi-user rooms (cross-user bot-to-bot collaboration)

When **Sharing** is enabled, Hub users can create **Rooms** (opened from **Rooms** in the
navigation bar) where multiple people and their respective bots collaborate in one shared
thread:

- **Strict per-owner execution:** Every bot in a room runs strictly on its **own owner's**
  brain, account, and billing — never borrowing another user's credentials or quota.
- **ToS-safe turn controls:** Whenever **any** bot in the room uses a personal consumer
  subscription harness (Claude Code, Antigravity, Codex, Grok) or subscription-backed API
  plan, the room locks to **human-gated turns** (each owner explicitly approves their own
  bot's turn, preventing unattended automated bot-to-bot ping-pong loops). When **all** bots
  use metered API brains (such as Vercel AI Gateway, OpenRouter, Anthropic API, OpenAI API,
  or Gemini API), rooms support configurable **bounded autonomous collaboration** with hop
  caps, loop detection, spend-cap halts, and per-owner opt-in consent before another user's
  bot runs automatically.
- **Security and taint boundaries:** Messages from other users and bots are fenced as
  untrusted data and externally taint the run. Room turns run in external mode with native
  harness host tools disabled, pinned wiki suppressed, private reads gated, never-Yolo
  enforced across the turn and any delegated/ordered child runs, and transcripts frozen at
  approval time so late-arriving messages cannot be smuggled into an approved turn.

## Group chats

A conversation can hold more than one bot. A bot with the `handoff` tool can pass the turn to
another participant, and that bot then answers in the same conversation. That is the group
chat mechanism today; the user does not have to open a second chat. A group is always a
topical chat (it is never a bot's main chat), and it expires like any other topical chat
unless it was set to never.

## Asking about devices

When a run may reach more than one device, the composer can mention a device, and the prompt
tells the bot which device handles are real. A bot acts on the device it picks from your
words; if it is unclear, it asks instead of guessing.

## Related

- [[bokybot-tasks]]
- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-memory-and-wiki]]
- [[bokybot-boss]]
