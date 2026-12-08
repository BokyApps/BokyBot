---
title: "Bots and brains"
summary: "What a bot is, what a brain is, and how to change either"
updated: "2026-12-08"
sources: []
---
# Bots and brains

## What a bot is

A bot is a persona, not a separate server. It has:

- a name and an avatar;
- **instructions** (what it is for) and an optional **personality** (its voice and tone);
- a **brain**, model and reasoning level, plus an optional backup brain;
- **tools** and **skills** it may use;
- **devices** it may act on;
- a **sandbox mode** and a tool-safety preset;
- a visibility: personal to you, or shared with other people on the Hub.

The starter bots are **Boss** (your primary assistant), **Coder** (code and projects),
**Researcher** (web research) and **SysAdmin** (your machines). On the Hub owner's account you
can rename, re-avatar, change or delete any bot. Deleting a bot deletes every chat with it
too, yours and every member's it is shared with, and none of it can be brought back; Boss
cannot be deleted and keeps the primary role. **New bot** starts a blank bot you configure yourself. Members do not manage bots; they
see the ones shared with them.

## Brains

A brain is what a bot thinks with. There are two kinds:

- **API brains.** A provider and a key: OpenAI-compatible endpoints, Anthropic or Gemini.
  The Hub's own agent loop runs the turn. Keys stay in the Hub's vault and are never sent to
  a device or shown back to you.
- **Harness brains.** A signed-in CLI agent: Claude Code, Codex, Grok, Antigravity, OpenCode
  or Command Code, depending on what your Hub has turned on and signed in. Each harness
  account has its own home folder, and several accounts can exist for one harness (not for
  Antigravity, which has one).

Every bot has its own brain, a model from that brain's real list, a reasoning level from that
model's real levels and an optional backup brain (there is no Hub default brain). **Settings > Brains** is where the owner adds, signs in, renames, removes and
tests brains and chooses the Approval brain: one column of cards, each with the brain's logo, its name
and small labels (subscription or API, Ready or its problem, Approvals when used for approvals, and how many bots use
it), and tapping the card opens its actions — **Rename**, **Use for approvals** (for supported signed-in harnesses), **Enabled** / **Disabled** (the whole harness, for all its accounts), **Update** when a
newer version is available, **Sign in** or **Sign out**, and **Remove**; API brains also have
**Edit** and **Test**. Every Claude Code account comes first, then Codex, Grok, Antigravity, OpenCode and Command Code, then API brains. A card's version and
install source are one muted line inside it, not a heading above it.
**Settings > Bots** is where each bot's brain is chosen.
Opening the Brain picker reuses the Hub's recent look at the brains for a few seconds, so it
opens at once; a sign-in, an account change or an install makes the Hub look again.

If a Grok account has run out of credits or has no Grok Build subscription, its turns fail
with a plain sentence instead of a generic error: "Your Grok account has no credits or
subscription for Grok Build. Check it at grok.com." The same sentence appears when you test a
Grok capability; add credits or a subscription to that account and try again.

### Antigravity (Google Gemini on your own subscription)

**Antigravity** is Google's own command-line agent (`agy`), signed in with your personal Google
Antigravity subscription, so a bot can think with Gemini. Add it from **Settings > Brains >
Add a brain > Antigravity**: the Hub installs Google's official `agy` (version 1.5.12 or newer,
checked against a pinned fingerprint) and turns it on. **Sign in** shows a Google link; open it,
sign in with your Google account, and paste the code Google shows you (or the whole address it
lands on) back into the box. The Hub refuses a link that isn't Google's own Antigravity sign-in,
and any pasted text that doesn't match it.

Under Google's Antigravity terms, BokyBot runs the unmodified official `agy` agent loop on the
owner's single account and keeps it out of third-party proxy serving or account rotation:

- **One Antigravity account per Hub**, the owner's. There is no "Another Antigravity account",
  and nothing rotates between accounts.
- **No OpenAI-compatible proxy serving, Approval brain, or backup brain.** You can use
  Antigravity on your own unshared bots for chats, routines, delegations/handoffs, and Project
  Mode (running through official `agy`), while apps calling the Hub's OpenAI-compatible served
  endpoint, the **Approval brain**, and **backup brains** refuse it before `agy` starts.
- **Your own, unshared bots.** An Antigravity bot can't be shared, and family members' bots
  can't use it.
- **No back-channel.** The Hub never reads Antigravity's sign-in token or asks Google anything
  itself; official `agy` does all the talking to Google (including quota bars via `agy usage`).
  It tells `agy` it is "BokyBot", not another app, and sends it no hidden system prompt. When your
  Antigravity quota runs out, the chat says so in a plain sentence.

Every tool call `agy` wants to make is asked of BokyBot's approvals, once each, and it runs in
the bot's sandbox.

What a bot should say if asked: "Antigravity is Google's Gemini through your own Antigravity
subscription. The Hub has one Antigravity account, yours, and runs your own unshared bots
through the official agy client for chats, routines, and delegations — never
shared, never served as an OpenAI-compatible proxy, never in the account pool, and never as
approvals or a backup. Its usage bars are read through the official agy CLI, never by the Hub
reading tokens or calling Google directly."

### Grok in the account pool

Claude Code and Codex accounts join the Hub's account pool as they sign in. Grok joins only
when you ask it to: a Grok card with its own sign-in shows **Move to the pool**. The Hub imports
that sign-in into the bundled proxy, checks it with one real pooled call, and only then removes
the copy the Grok tool was using. If the check fails — no credits, the proxy is off, the account
is refused — nothing changes, and the card says why in one sentence. Until you move it, Grok
works exactly as it did before. **Add another Grok account** signs in through the proxy directly:
it shows a link and a code, and the account is added to the pool with no token left in its
folder. A pooled Grok account's card says **In the pool**; **Sign out** takes it back out.

A pooled Claude Code or Codex account's card says **Uses you@example.com only**: its brain sends
every turn to that account, and its CLI's own default and background models are pointed at the
same account, so a conversation can never drift to another login. (Grok's card says **In the
pool**, and its brain pins the account the same way.)

With more than one pooled account you can choose one: the Brain picker has a **Pool (any
account)** entry, and each pooled account keeps its own entry. Picking an account's entry runs
that account's turns only; **Pool (any account)** lets the pool share the work and keep one
conversation on one account.

### How a harness brain gets its rules

A harness brain reads the bot's rules the same way it reads a project's own: from a rules file.
At the start of every session the Hub writes the bot's instructions, personality, tools, devices
and knowledge hints into `AGENTS.md`. It also writes a `CLAUDE.md` that points to it, both in
a folder kept for that bot and that person. The harness starts in that
folder and works in the bot's own folders beside it. The folder is read-only to the bot. Any
change to it is replaced at the next session, so a bot can't rewrite its own rules: edit the
bot in **Settings > Bots** instead. A bot shared with several people gets a separate folder for
each of them, so one person's devices never show up in another person's chat.

If a bot asks why it starts in a read-only folder, the answer is that this folder holds its
rules. It should `cd` into its workspace, or give files their full path there. A project's own
`AGENTS.md` or `CLAUDE.md` in the bot's folder is not loaded automatically any more: the bot
is told to read it before it works on that project. If a chat can't
pick up where its harness left off (for example a chat from before this change), the bot starts
a fresh session with a summary of the earlier messages, and `history_search` and `history_read`
have the rest. A Grok chat that resumes keeps the rules it started with, so a changed bot shows
up there in a new chat.

## What a bot may do

A bot is offered only the tools it enables, and only on the devices it is allowed to reach.
Boss, as the primary bot, also gets the bot-making tools: `create_bot`, `read_bot`,
`update_bot`, `delete_bot`, `list_brains` and `order`. On the owner's account it can create
and edit the owner's own bots, but no tool lets it widen a bot's power: tools, devices,
sandbox mode and sharing stay the owner's decisions, and a widening change is a
person's, never the approval model's.

Bots can work together: `delegate` hands a task to another bot and waits for its report,
`order` asks another bot to act in its own chat with you, and a bot with `handoff` can pass a
group conversation's turn to another participant.

## Creating and changing bots

- On the Hub owner's account, ask Boss in chat, for example "make me a server admin bot" or
  "put Coder on Codex". Boss uses the bot tools and reports what it made or changed.
- Or open **Settings > Bots**, tap a bot's card and edit Instructions and Personality, Brain,
  Security, Tools and Skills, and Avatar. A whole card is one button; the sections inside it
  are collapsed until you open them.
- **New bot** is at the left of the same screen.

## Related

- [[bokybot-capabilities]]
- [[bokybot-boss]]
- [[bokybot-settings]]
- [[bokybot-subscriptions-and-usage]]
- [[bokybot-memory-and-wiki]]
