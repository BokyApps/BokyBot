---
title: "Capabilities"
summary: "How to give each capability a brain, a subscription, a vault key or a recipe, and what a bot does when one is missing"
updated: "2026-12-31"
sources: []
---
# Capabilities

Capabilities are the things a bot can do besides chat: **Speech to text**, **Text to speech**,
**Image generation**, **Video generation**, **X search** and **Web search**. The Hub owner sets a
default for each one in Settings → Brains → Capabilities. Bots use those defaults; a bot can be
given its own choice in Edit bot.

**Speech to text (Whisper) is only needed for models without native audio:** brains and models
that support native audio input (Antigravity, Google Gemini, audio-capable OpenRouter and Codex
models, and ACP harnesses advertising audio) receive chat mic voice notes, audio attachments,
and gateway voice notes directly with **zero Whisper call**. Speech to text is only used when
the active model cannot accept raw audio natively (such as Claude Code, Anthropic API, Command
Code, text-only models, or a Backup Brain failover to a non-audio model; see
[[bokybot-bots-and-brains]]).

**Web search is native-first:** brains and harnesses with built-in web search (Antigravity,
Claude Code, Codex, and Grok) use their own native web search automatically without burning
your Grok subscription or routing through a separate Hub search tool. The **Web search** source
configured here is used as a fallback for API brains and harnesses without native search
(Command Code, OpenCode, generic ACP, or a Backup Brain failover to an API brain), and defaults
to **Free web search (no API key)** out of the box — with optional **Tavily**, **Exa**,
**Brave**, **NanoGPT**, **SearXNG**, **Claude Code**, or **Grok** sources if you prefer. An
opt-in checkbox (**Use Hub web search even for brains with native search**, off by default)
lets you deliberately override native search with the Hub source. **X search** stays separate
and distinct from general web search.

## Pick a source, not an endpoint

Each slot has one select. The choices are grouped:

- **Built-in (free)** — Hub-provided keyless services such as **Free web search (no API key)**,
  ready with zero setup for models without native web search.
- **Your brains** — a signed-in harness. **Antigravity** and **Codex** add **Image generation**
  through your signed-in account, **Grok** adds **Image generation**, **X search** and optional
  **Web search** through your SuperGrok / X Premium subscription (signing in to Grok auto-wires
  **X search** and **Image generation** only, never general **Web search**), and **Claude Code**
  adds optional **Web search** through its own web search tool and your Claude subscription. The
  label says which account and subscription it is.
  Grok cannot make video for you: its command-line tool has no text-to-video tool, only one that
  starts from a picture.
- **API (from Vault)** — pick this option to open a dedicated Vault API key picker for that
  capability without cluttering the main dropdown with unrelated keys. Inside it are your
  ready-to-use Vault keys and recipes (such as OpenAI, xAI, Tavily, Brave, Exa, NanoGPT, Groq,
  Google AI, or ElevenLabs), plus any custom Vault keys you can ask Boss to set up.
- **Providers** — an API provider you added yourself. This is the same list as before.

There is no endpoint, header, base URL or key field. Choose the source, choose a model only when
that source has more than one sensible one (the best is already selected), and press **Save
capabilities**.

## Try it with Test

Every row has its own **Test**. It makes one real call and shows the result right under that
row: "Testing…" while it runs (other rows stay usable), then the picture, an audio player, the
video, the search hits or the transcript — or a plain sentence saying what went wrong, for
example "This xAI subscription has no credits left." A row with no source says "Choose a source
first." Pick one and Test becomes available.

Each capability already has a sensible test prompt, such as "A red apple on a white table,
studio light" for an image. **Change test text** opens a text box for that one row when you want
a different prompt. Speech to text uses a sample made by your Text to speech source when that is
configured; otherwise choose a short audio file to try it.

Test uses the source currently chosen on the screen, even before you save. Press **Save
capabilities** to make the choice the Hub's default for your bots.

When a slot has no source at all, the Hub says what would enable it: for example, "Sign in to
Claude Code or Grok, or add a Tavily, Brave, Exa or xAI key to the vault, to search the web." If a
source is shown but cannot work now, it is disabled and says why (for example, the brain is
signed out).

## Recipes: one key, one ready path

A **recipe** is a small fixed description of how a service's API works: where the call goes, how
the key travels and how to read the answer. The Hub runs every recipe the same way, so a new
service does not need new code. The repository ships recipes for OpenAI (images, speech,
transcription), NanoGPT (images, speech, transcription, video, web search), Groq (speech,
transcription), Google AI (images), ElevenLabs (speech and Scribe transcription), and Tavily,
Brave and Exa web search. A ready recipe appears inside the group of the vault key it belongs
to, for example **NanoGPT images** under `NanoGPT key "Work"`; pick it and press **Test**.

A recipe may name a web address your key has not been allowed to reach yet. It is shown as
**needs your OK** and cannot run until a person approves that one address. On the first use,
Boss asks on a card and the Hub remembers that address for that key. A recipe that stopped
working stays in the list, disabled, with the reason under its row: "Stopped working — ask
Boss to fix it."

### Set up a service from this screen

Keys for services BokyBot already knows (NanoGPT, OpenAI, Google AI, ElevenLabs, Tavily and the
others) offer what they can do straight away under **API (from Vault)**, from the built-in
recipes. For a key BokyBot doesn't know (an "Other" key such as Replicate), choose **API (from
Vault)** and pick that key under **Set up another vault key with Boss**, then click **Set up
… with Boss…**. That does not save anything: Settings closes, Boss's main chat opens and the
message is already typed — "Set up my Replicate key for video generation." You can edit it and
press Send, or ignore it. The **Ask Boss to add a service…** button beside the Capabilities
heading starts the same kind of draft for a service you have not added yet. Boss does the rest:
it reads the provider's docs, builds and tests the recipe, and saves it when the test passes.

### Ask Boss to set up a service

If a service has no recipe yet, ask Boss in a chat: "Set up my Replicate key for video" or
"Use my Nano-GPT key for images". Boss reads the provider's API docs, builds a recipe to the
standard in [[bokybot-capability-recipes]], tests it once with your key, fixes it until the
test passes and saves it. Before it is saved you see a card naming the recipe, the
capability, the key and every web address the key will be sent to. A recipe never contains
your key.

If a saved recipe stops working (the provider changed its API), it is marked **broken** and
shows "Stopped working — ask Boss to fix it." Ask Boss to fix it; it drafts a new version,
tests it and saves it, and the previous version is kept in the history.

### Recipes Boss made

Under the capability rows, a collapsible **Recipes Boss made** list shows every recipe Boss
saved for you. Each row says its name, the capability, the vault key it uses, its version, a
status (Active, Draft, Waiting for you, Stopped working) and when its last test ran and whether
it passed or why it failed. If there are no saved recipes the list is not shown at all.

- **Waiting for you** means Boss tried to save it while you were not watching; **Approve**
  publishes it. A refusal from the Hub is shown under the row in its own words.
- **Stopped working** adds **Ask Boss to fix**, which opens Boss with "Fix my <name> recipe; it
  stopped working." already typed.
- **Delete** asks first, then removes the recipe and its saved versions. Your key stays in the
  Secret Vault.

Built-in services are files and are always available, so they are not listed there; the line
"Built-in services work out of the box; Boss can add more." says so.

## What each source does

- **A brain** spends your own signed-in subscription. A subscription brain serves only the Hub
  owner's own bots that are not shared with anyone else. Antigravity image generation runs the
  sandboxed Antigravity CLI in that account's profile using its built-in image generator and cleans
  up temporary conversation artifacts afterwards. Codex image generation runs an ephemeral,
  read-only `codex app-server` turn with tool execution disabled and reads the generated image
  safely. Grok image generation runs the Grok CLI in that account's own home with only its image
  tool allowed; the picture it saves is kept as an attachment in the chat. Grok search runs the
  same CLI with only a search tool allowed. Claude Code search runs the Claude Code CLI there
  with only its own web search tool; it answers in text, so the results are a best effort and a
  link is only shown when it is a real `http` or `https` address.
- **A vault key** stays in the Secret Vault. The Hub reads it only for the call and sends it only
  to the service's own host (for a recipe, only to the hosts that key is already allowed to reach).
  A bot must be on the key's **allowed bots** list (all of your bots by default). The item's status
  and expiry apply. Every use is recorded in the audit log with the key's name, never its value.
- **A provider** is unchanged: the Hub uses the provider's base URL and its key from the vault.

Changing a capability is a Hub-owner action. A member never sees the owner's capabilities or
uses the owner's vault key or subscription brain, including through a shared bot.

## If a capability fails

A bot says plainly that the capability is unavailable and names the source, for example "the
selected brain is not signed in; sign in again" or "the selected vault key is not available".
It never falls back to a different source without being told. Check Settings → Brains →
Capabilities, run **Test**, and sign in again or pick another source.

If the source is a Grok account that has run out of credits or has no Grok Build subscription,
the bot and the Test both say: "Your Grok account has no credits or subscription for Grok
Build. Check it at grok.com." Add credits or a subscription on grok.com, then run **Test** again.
If Grok's image service is busy, the answer is "Grok's image limit was reached; try again
later." Wait a few minutes, then run **Test** again. Speech is different: your Grok subscription
does not include it in the command-line tool, so add an xAI API key to the vault for speech to
text and text to speech.

A recipe failure says one of a few fixed things: "That key was refused. Check it in the Secret
Vault.", "The service says the account is out of credit or over its limit.", "The service could
not use what BokyBot sent.", "The service could not find what the recipe asked for.", "The service
had a problem or could not be reached. Try again later.", "The service took too long to answer."
or "The service's answer was not what the recipe expected." The service's own error text is never
shown, because it can contain anything.

## Related

- [[bokybot-bots-and-brains]]
- [[bokybot-subscriptions-and-usage]]
- [[bokybot-vault]]
- [[bokybot-settings]]
