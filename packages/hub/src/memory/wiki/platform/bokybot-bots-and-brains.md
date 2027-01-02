---
title: "Bots and brains"
summary: "Bots, multi-user accounts, shareable API brains with spend caps, Vercel AI Gateway, peer bot sharing, live model discovery/pricing, and Backup Brain failover"
updated: "2027-01-02"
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

The starter bots are **Boss** (your initial primary assistant), **Coder** (code and projects),
**Researcher** (web research) and **SysAdmin** (your machines). Every enabled Hub user gets
their own starter **Boss** primary bot automatically when their account is created, and can
create, rename, re-avatar, configure, share, and delete their own private bots (members'
bots start sandboxed by default and access only that member's own devices, private wiki,
Secret Vault, and connectors). Any user can also transfer their primary role to another
private (unshared) bot they own via **Set as primary bot** in **Settings > Bots**. Deleting a
bot deletes every chat with it too, yours and every member's it is shared with, and none of
it can be brought back; your active primary bot cannot be deleted or shared until you set
another bot as primary first. **New bot** starts a blank bot you configure yourself. Any bot
owner can share their own bots peer-to-peer with specific Hub members; shared bots can also
grant recipients scoped, inherited access to the bot's configured owner devices strictly
*through that bot* within its sandbox and folder boundaries, while keeping cross-user runs
capped at Auto (never Yolo), externally tainted, device-owner-approved on writes/execs, and
completely isolated from the bot owner's private Vault, connectors, and Wiki.

## Brains

A brain is what a bot thinks with. There are two kinds:

- **API brains.** A provider and a key: OpenAI-compatible endpoints, Anthropic, Gemini,
  OpenRouter, NanoGPT, **Vercel AI Gateway** (first-class preset with live model discovery,
  per-model pricing, and **Vercel Token Pass** subscription auto-detection/toggle that filters
  to Token Pass featured models and tracks live quota under Subscriptions), or local Ollama. The Hub's own agent loop runs the turn. Keys stay
  in the Hub's vault and are never sent to a device or shown back to you. Providers that
  publish live per-model pricing (including Vercel AI Gateway, OpenRouter, NanoGPT via its
  detailed catalog, OpenCode Zen, and compatible gateways, plus any operator-configured price
  table or built-in Decisions API rates) automatically show normalized USD per-1M-token
  indicators (`In / Out / Cache / Cache write`, or `Free` only when explicitly zero-cost) in
  **Settings > Brains** (AI Accounts) model selectors and enabled-model lists, as well as
  Brain/Model pickers, the chat composer model menu, and `Cmd+K` quick switching. Unknown or
  malformed pricing is omitted rather than shown as `$0`, and subscription harnesses or
  OAuth/monthly subscriptions never display per-token API pricing.
- **Shareable brains (family & team ready).** Brain owners can share an API brain with
  specific Hub users or all Hub members while keeping the raw API key hidden in the
  encrypted Vault. Each share supports optional **allowed model subsets**, optional per-user
  **daily and monthly USD spend caps** (enforced pre-run and mid-run with atomic in-flight
  reservation so concurrent calls cannot overshoot tight caps), and an **owner spend
  breakdown by recipient**. Recipients build and run their own private bots on the shared
  brain cleanly. Attempting to share a personal subscription harness or subscription-backed
  API brain triggers a loud ToS account-ban warning requiring explicit confirmation.
- **Harness brains.** A signed-in CLI agent: Claude Code, Codex, Grok, Antigravity, OpenCode
  or Command Code, depending on what your Hub has turned on and signed in. Each harness
  account belongs strictly to the user who signed it in and keeps its own isolated home
  folder and credentials on the Hub (including multiple isolated per-user Antigravity
  accounts). Members sign in to their own accounts for enabled harnesses without seeing or
  touching any other user's credentials.

Every bot has its own brain (resolved through one canonical primary-brain helper across
session keying, guardrails, audio capability, and backup failover, with model presets taking
precedence over legacy fields), a model from that brain's real list, a reasoning level from
that model's real levels (explicit reasoning overrides never silently upgrade upward, and
guardrails resolve unset defaults to the model's real default effort), and an optional backup
brain (failover tracks the full set of already-tried brains to prevent ping-pong loops; API
credential pools treat reasoning tokens as committed output so failover never splices
mid-response, halt immediately on deterministic 4xx/policy/validation errors, and still fail
over on per-key billing exhaustion). Native audio attachments support `audio/mpeg`,
`audio/wav`, `audio/ogg`, `audio/webm`, `audio/mp4`, and raw ADTS `audio/aac`. **Settings > Brains** is where the owner adds, signs in, renames, removes and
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
  Antigravity on your bots for chats, routines, delegations/handoffs, and Project
  Mode (running through official `agy`), while apps calling the Hub's OpenAI-compatible served
  endpoint, the **Approval brain** (automated approval checks risk breaching Google's Terms of
  Service — pick Claude Code, Codex, Grok, or an API brain instead), and **backup brains** refuse
  it before `agy` starts.
- **Multi-user sharing requires explicit ToS ban-risk confirmation.** Sharing an Antigravity
  bot (or any bot on a direct personal subscription harness like Claude Code, Codex, Grok,
  Command Code, OpenCode, or OAuth subscription providers like ChatGPT Plus/Pro and SuperGrok)
  is not disallowed, but triggers a loud **High Risk of Account Ban** confirmation dialog
  (backed by `acknowledgeTosBanRisk: true` on the Hub API) and shows persistent warning banners
  in the bot's Sharing settings, Brain settings, and bot card. Metered API brains (OpenRouter,
  Anthropic API, OpenAI API, Google Gemini API, NanoGPT, or local/self-hosted models) and
  Claude Code / Codex running in API-key mode are safe for sharing without a ToS warning.
- **No back-channel.** The Hub never reads Antigravity's sign-in token or asks Google anything
  itself; official `agy` does all the talking to Google (including quota bars via `agy usage`).
  It tells `agy` it is "BokyBot", not another app, and sends it no hidden system prompt. When your
  Antigravity quota runs out, the chat says so in a plain sentence.
- **Configurable concurrency & dedicated coordinator lane.** By default, the Hub allows up to
  **6** concurrent Antigravity sessions (configurable via the `antigravityMaxConcurrent` Hub
  setting or `BOKY_ANTIGRAVITY_MAX_CONCURRENT`, range `1–16`), reserving **1** slot for
  interactive chat and **1** dedicated slot for supervising coordinator tasks (giving **4**
  worker slots + **1** coordinator + **1** interactive chat at default 6). If Antigravity hits
  a rate/quota limit, worker concurrency safely throttles during cooldown without starving
  interactive chat or coordinators.

Every tool call `agy` wants to make is asked of BokyBot's approvals, once each, and it runs in
the bot's sandbox.

What a bot should say if asked: "Antigravity is Google's Gemini through your own Antigravity
subscription. The Hub has one Antigravity account, yours, and runs your bots
through the official agy client for chats, routines, and delegations — never
served as an OpenAI-compatible proxy, and never as approvals or a backup. Sharing a bot on
Antigravity or other personal subscription harnesses is allowed after explicitly confirming
the High Risk of Account Ban Terms of Service warning, though metered API brains are
recommended for shared bots. Its usage bars are read through the official agy CLI, never by
the Hub reading tokens or calling Google directly."

### Every harness on its own sign-in

Each harness account signs in with its own tool's flow (Grok shows a link and a code) and
runs on that sign-in only. There is no account pool and no **Pool (any account)** brain: a
bot's Brain select names the one account it thinks with. (The Hub used to put Claude Code,
Codex and Grok sign-ins behind a bundled proxy; that was removed on 2026-12-09.)

### How a harness brain gets its rules

A harness brain reads the bot's rules the same way it reads a project's own: from a rules file.
At the start of every session the Hub writes the bot's instructions, personality, tools, devices,
knowledge hints, and any user-pinned wiki pages (as a compact, fenced hot cache for your own
bots) into `AGENTS.md`. It also writes a `CLAUDE.md` that points to it, both in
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
a fresh session with a summary of the earlier messages, and `history_search`, `history_list`
and `history_read` have the rest (including across past conversations). A Grok chat that resumes keeps the rules it started with, so a changed bot shows
up there in a new chat.

## Live model discovery, per-task routing, and subtask guardrails

- **Live model and effort discovery (never hardcoded):** Providers and harnesses query
  available chat models and per-model reasoning effort levels live — including Codex,
  OpenRouter, NanoGPT (`?detailed=true`), Vercel AI Gateway, OpenCode Zen, and any
  compatible gateway publishing structured effort metadata (filtering out non-chat,
  decision-only, and retired models, omitting models that only expose a binary toggle
  with no effort levels, and probing per-model effort levels for Antigravity and
  Command Code). Results are cached briefly and refreshed on sign-in, install, or explicit
  refresh.
- **Per-task brain, model, and effort override:** When spawning a background task
  (`task_spawn` or `task.create`), the owner or a bot can specify a `brain`, `model`, and
  `reasoning` level for that task thread alone. Overrides are strictly owner-only, never
  mutate the bot's saved settings, never enable a disabled runtime, and never escalate an
  API-only bot into a harness runtime with native local tools.
- **Per-bot subtask toggles & Downgrade-Free policy:** Each bot's **Brain** section in
  **Settings → Bots** exposes **Allow subtask models** and **Allow other brains** (while
  each brain card in **Settings → Brains** keeps **Allow swarm**):
  - **Downgrade Free:** Choosing the same brain with the same or a cheaper/lighter model
    (within the same model family or lower price tier) and non-higher reasoning effort is
    always allowed automatically with no prompt.
  - **Upgrade or unknown tier asks approval:** Picking a pricier/larger model, higher
    reasoning effort, or an unrecognized cost tier on the same brain runs automatically only
    when **Allow subtask models** is on for the bot; otherwise it shows a user approval card
    naming the exact proposed brain, model, and effort.
  - **Cross-brain asks approval:** Routing a task to a different brain, account, or provider
    runs automatically only when **Allow other brains** is on for the bot; otherwise it asks
    the user first. Even when enabled, subtasks can only reach brains the user owns or has
    been explicitly granted via brain sharing (enforcing allowed-model subsets, per-user spend
    caps, and ToS rules).
  - **Swarm control:** **Allow swarm** on each brain card controls whether background tasks on
    that brain may spawn multiple parallel subagents or at most one focused worker.

## Built-in API-brain harness (NanoGPT, OpenRouter, Vercel, Anthropic, OpenAI, Gemini)

Bots running directly on metered API brains share a full built-in agent harness designed for
long multi-step reliability, low token cost, and high prompt-cache hit rates:

- **Dynamic model-aware budgets:** Reads live context-window and max-output limits from each
  provider's `/models` catalog (with conservative family fallbacks instead of a fixed 32K
  ceiling or 4K Anthropic output cap), reserves serialized tool schemas and output headroom,
  anchors `max_tokens` to provider-reported usage, and refits cleanly on overflow or model switch.
- **Cache-stable LLM summary autocompact:** Keeps the system prompt and message prefix
  byte-identical below an 85% high-water mark (including run-scoped deterministic untrusted
  fences so live tool outputs match cross-turn rehydrated history for KV prompt caching). When
  the prompt crosses 85% (or hits context-length overflow recovery), the harness summarizes the
  oldest complete prior-turn chat units into a concise, structured rolling summary (preserving
  goals, decisions, constraints, key facts/artifacts, completed work, and open next steps) while
  keeping recent turns and the latest unread tool batch verbatim. Summaries are scrubbed of
  secrets, fenced as untrusted reference data in the opening kept user turn (never promoted into
  the system prompt), carry accumulated taint fail-closed across compaction boundaries, and are
  persisted per conversation checkpoint so subsequent turns reuse the exact same prefix
  byte-for-byte without re-summarizing on every turn (folding older summaries cleanly into newer
  ones on subsequent compaction cycles). If summarization fails, times out, hits rate limits, or
  produces an empty/oversized result (or hits per-run loop guardrails), it falls back cleanly to
  deterministic two-stage trimming (dropping oldest prior turns before stubbing older
  *already-read* tool outputs with informative JSON stubs, never eliding the newest unread tool
  batch). Each committed summary checkpoint posts a subtle context divider in chat without
  polluting model context or search, and users can also run `/compact` on API-brain chats to
  compact earlier turns on demand (cleared automatically on `/restart`).
- **Higher split step budgets, doom-loop protection, and graceful wrap-up:** Defaults to **40
  tool rounds** in normal chat and **120** inside background tasks, detects repeated or alternating
  tool loops, injects a wrap-up warning near the limit, runs a `toolChoice: "none"` synthesis
  turn (keeping tool definitions intact so caches stay warm), and retries once on empty answers.
- **Malformed tool-call recovery:** Returns structured error feedback for truncated/invalid JSON
  tool arguments instead of aborting the run, skips subsequent write calls in the same batch, and
  deterministically disambiguates duplicate call IDs.
- **Provider-native multi-turn reasoning replay:** Preserves pre-tool assistant text and
  provider-native reasoning (`reasoning_content`, `reasoning_details`, Anthropic signed `thinking`
  / `redacted_thinking`, Gemini `extra_content` / `thought_signature`, and OpenAI Responses
  reasoning items) across active tool rounds, scrubbing secrets and stripping incompatible blocks
  on model or protocol fallback.
- **Failed-run rehydration:** Rehydrates completed tool batches (and flags unfinished calls) from
  failed or stopped runs on the next user turn, merging taint fail-closed before any content.
- **Prompt clarity & default recommended tools:** Generates a concise `## Choosing a tool` guide
  only for tools actually offered to the bot (plus parallel read-batching guidance and UTC date).
  New custom bots default to recommended tools (`COMMON_TOOLS` + `web_search` + `web_fetch` where
  available), and **Settings > Bots > Tools** offers a one-click **Add recommended tools** button.

## Pre-output fallback, self-healing retries, and Backup Brain failover

- **Pre-output API fallback:** Before any output token is emitted, an API run can make up to
  2 fallback hops across eligible models on rate limits (429), timeouts, provider errors, or
  HTTP 5xx. It never switches on `bad_key`, after output starts, or from a `:free` model
  to a paid model.
- **Background task self-healing & Backup Brain failover:** Background tasks classify errors
  fail-closed (user stops, denied approvals, policy/safety blocks, and budget exhaustion are
  never retried). Transient errors retry up to 2 times on the primary brain (`15 s`, `45 s`
  backoff), resetting a bloated or poisoned session when needed. On hard provider errors
  (quota/429, auth/401/403, unavailable/404) or once primary retries exhaust, the task
  automatically fails over to the bot's (or Hub's) configured **Backup Brain** (including
  Antigravity or a different model on the same brain; up to 1 backup retry; 4 recoveries max)
  with a sanitized, fenced continuation summary. Failover never relaxes sandbox, devices,
  tools, approvals, sticky taint, or account ownership, and never escalates an API-only bot to
  a harness brain (see [[bokybot-tasks]]).
- **In-chat quota & failover notices:** Whenever a brain hits its usage/quota limit — mid-turn
  or while an active cooldown hold is already in effect — BokyBot posts a concise, persisted
  status notice directly in the chat (and in both the task thread and parent chat for background
  tasks, as well as owner-only direct messaging gateways) naming which brain ran out of quota,
  when it resets if known, and either which Backup Brain took over or that no backup brain is
  available (queued for reset or stopped). Notices are deduplicated per conversation and
  cooldown window so follow-up messages during the same hold stay quiet, while re-notifying if
  a different backup brain takes over or a new cooldown begins. Private account and provider
  labels are scoped strictly to their owner and never leaked on shared bots or group gateways.

## Upstream model transparency and silent-swap detection

BokyBot reads back the **actual upstream answering model** across every harness and API
provider so you always know which concrete model produced each reply — even behind routers,
aliases, snapshots, or Backup Brain failover:

- **Harnesses:** Antigravity extracts the real executed model recorded in each completed
  `PLANNER_RESPONSE` turn of its session `transcript.jsonl` (not only the requested alias),
  and emits a visible trace warning while updating recorded effort whenever Antigravity no
  longer offers a bot's saved reasoning level. Claude Code captures the concrete resolved model
  from assistant message/stream metadata and `result.modelUsage` (resolving aliases such as
  `default`, `opus`, and `sonnet`). Codex, Command Code, Grok, OpenCode, and generic ACP
  harnesses capture upstream model updates, reroutes, and prompt-result metadata wherever
  reported.
- **API providers:** OpenAI-compatible gateways (OpenRouter, NanoGPT, Vercel AI Gateway,
  OpenAI, Gemini, Ollama), native Anthropic Messages, and OpenAI Responses capture the
  response `model` field from both SSE chunks and non-streaming JSON payloads (revealing the
  actual model behind `openrouter/auto` and dated model snapshots) and log the resolved model
  on shared-brain spend entries and `run_telemetry`.
- **Run persistence and mismatch alerts:** Every API and harness run records its answering
  brain, requested model, effective reasoning effort, upstream resolved model, and a
  `modelMismatch` flag. Benign resolution (such as `default`/`openrouter/auto`, short family
  aliases like `opus`, provider prefixes, dated snapshots, or Antigravity effort suffixes) is
  separated from genuine unexpected substitutions or silent downgrades (for example requesting
  one flagship model and receiving a different or smaller model). Genuine mismatches emit a
  prominent trace warning and surface amber mismatch indicators in **Show trace**, inline on
  the reply, and in the chat header (see [[bokybot-chat]]).

## Native audio input and Whisper fallback

Chat composer mic recordings, audio attachments (`MP3`, `WAV`, `Ogg`, `WebM`, `M4A`), and
inbound gateway voice notes are routed natively whenever the active brain and model support raw
audio input — no Whisper transcription is required or called. In the web/mobile chat composer,
the microphone button checks the active bot/model's live capability (including model switches
and per-task overrides) and sends raw audio straight through as a voice note whenever the
active model accepts the browser's recorded format; Whisper dictation is only used for models
that do not accept raw audio natively. Capability is detected dynamically per runtime and per
model (never from hardcoded static model lists):

- **Antigravity (`agy acp`):** Native audio supported when ACP `promptCapabilities.audio` is
  advertised (`agy` 1.6.1+ advertises `audio: true`). Receives inline ACP `audio` blocks.
- **Google Gemini API:** Native audio supported on Gemini multimodal chat models via
  OpenAI-compatible `input_audio` (`MP3`, `WAV`, `Ogg`, `WebM`, `M4A`). Non-Gemini models on
  the same host (such as Gemma) fall back to Speech to text.
- **OpenRouter:** Detected live from each model's `architecture.input_modalities` metadata.
  Models advertising `"audio"` receive native `input_audio`; all other OpenRouter models
  fall back to Speech to text.
- **Codex CLI (`codex app-server`) and ChatGPT subscription (OpenAI Responses API):**
  Detected live from each model's `inputModalities` / `input_modalities` metadata. Audio-capable
  models receive native audio (`AudioUserInput` / Responses `input_audio`); text/vision-only
  Codex models fall back to Speech to text.
- **OpenAI Direct API (`/chat/completions`):** Only audio-capable Chat Completions models
  accept native `input_audio`, and only for `WAV` and `MP3`; `Ogg`/`WebM`/`M4A` clips and
  text/vision-only models automatically fall back to Speech to text.
- **Generic ACP harnesses (OpenCode, Grok, Gemini CLI, custom ACP):** Detected dynamically from
  ACP `promptCapabilities.audio` during `initialize`.
- **Claude Code, Anthropic Messages API, and Command Code:** Raw audio input is not supported
  natively by the Anthropic Messages API (`ContentBlockParam` has text, image, and document
  blocks only) or Command Code (`promptCapabilities.audio: false`). They automatically fall back
  to the bot's configured **Speech to text** service (Whisper) in **Settings → Brains →
  Capabilities** (see [[bokybot-capabilities]]).

All audio attachments remain subject to file-attachment tainting (`file` trust source) and size
limits, and fallback transcripts are secret-scrubbed and fenced as untrusted file content. If a
run fails over to a Backup Brain that does not support native audio, BokyBot automatically
switches that attempt to the Speech-to-text fallback rather than sending unsupported audio bytes.

## Native web search and Hub fallback

Web search is routed **native-first** based on the active runtime's declared capability (never
hardcoded model lists):

- **Native web search (used directly by default, zero Hub/Grok calls):**
  - **Antigravity (`agy acp`):** Built-in `search_web`.
  - **Claude Code:** Built-in `WebSearch` and `WebFetch`.
  - **Codex CLI (`codex app-server`):** Built-in Responses `web_search` (`web_search = "live"`),
    reported in the tool trace and tainted as `web`.
  - **Grok CLI:** Built-in web search and X search.
- **Hub `web_search` fallback (automatic for models without native search):**
  - **API brains** (OpenAI, Anthropic, Google Gemini OpenAI-compat, OpenRouter, NanoGPT, local
    models) and non-search harnesses (**Command Code**, **OpenCode**, generic **ACP**)
    automatically receive the Hub `web_search` tool.
  - **Free keyless default:** Out of the box with zero API keys, Hub `web_search` uses the
    built-in free keyless search (Exa public keyless MCP endpoint with DuckDuckGo Lite fallback
    if rate-limited; fails closed on any CAPTCHA/anti-bot challenge and enforces SSRF host
    pinning and `web` tainting).
  - **Dedicated search providers:** Add a **Tavily**, **Exa**, **Brave**, or **NanoGPT** API
    key in **Settings → Vault** (or configure **SearXNG** / `BOKY_WEB_SEARCH`) and pick it in
    **Settings → Brains → Capabilities** for higher limits.
  - **Explicit override:** Native-capable harnesses ignore Hub `web_search` (even if Grok or
    another provider was previously selected in Settings) unless the Hub owner enables **Use Hub
    web search even for brains with native search** in Capabilities or sets a per-bot Web search
    override in Edit bot. **X search** (`x_search`) remains separate and distinct.
  - **Backup Brain failover:** If a task running on a native-search harness fails over to an
    API Backup Brain without native search, BokyBot automatically supplies Hub `web_search` on
    the failover attempt.

## What a bot may do

A bot is offered only the tools it enables, and only on the devices it is allowed to reach.
Each user's **primary bot** (marked with a ★ **Primary** badge, **Boss** by default and
transferable to any private bot they own) also gets the bot-making tools (`create_bot`,
`read_bot`, `update_bot`, `delete_bot`, `list_brains`, `order`) and settings tools scoped to
their role (full Hub settings for the Hub owner; strictly personal account settings for
members). No tool lets it widen power silently: widening changes and destructive actions ask
a human first.

Bots can work together: `delegate` hands a task to another bot and waits for its report,
`order` asks another bot to act in its own chat with you, and a bot with `handoff` can pass a
group conversation's turn to another participant. Any owned bot can also manage its own
recurring schedules with `routines` (strictly scoped to itself and its owner, respecting the
user's approval mode; shared-bot guests cannot use it), while only Boss can change Hub
settings or manage another bot's routines.

## Bundled skills and coding discipline

- **Upgraded `deslop` (enabled by default on Coder):** Combines anti-golf readability cleanup
  with **Adversarial Finder vs. Defender** verification before any deletion (checking configs,
  entry points, build scripts, dynamic imports, and downstream installs), **"No number, no
  theory"** measurement discipline, **Win Size + Risk** (`Low` / `Medium` / `High`) ranking,
  the **2-empty-rounds stop rule**, cheap-model tiering via per-task routing, and strict
  approval gates for auth, billing, migrations, bulk deletes, and merges.
- **Opt-in `codebase-speed-playbook` skill (inactive by default — zero base prompt bloat):**
  Bundled on disk and ready to enable per bot. Uses progressive on-demand `skill_read`
  references for five workflows: `references/history-audit.md` (6-month `tool_telemetry` &
  fleet history mining + History-to-Evals), `references/10x-win-hunt.md` (ugly-condition 10x
  hunts + Challenger-verified optimization loops), `references/slop-audit.md` (full-repo
  report-only slop audit with Defender checks), `references/test-purge-and-ci.md` (10x flake
  runs, 30-day good-test protection, and 2x–4x CI speedups), and
  `references/pr-issue-cleanup.md` (rate-limit-safe triage skipping 7-day maintainer-touched
  items with approval package + pre-close freshness recheck).
- **Managed CLI history retention:** Managed Claude Code runs configure `cleanupPeriodDays`
  from `historyRetentionDays` (default **180 days** instead of 30 days) so long-horizon
  audits work out of the box.

## Creating and changing bots

- Ask your primary bot in chat, for example "make me a server admin bot" or "put Coder on
  Codex". Your primary bot uses the bot tools for your own account and reports what it made
  or changed.
- Or open **Settings > Bots**, tap a bot's card and edit Instructions and Personality, Brain,
  Security, Tools and Skills, and Avatar. A whole card is one button; the sections inside it
  are collapsed until you open them.
- **New bot** is at the left of the same screen.

## Related

- [[bokybot-tasks]]
- [[bokybot-capabilities]]
- [[bokybot-boss]]
- [[bokybot-settings]]
- [[bokybot-subscriptions-and-usage]]
- [[bokybot-memory-and-wiki]]
