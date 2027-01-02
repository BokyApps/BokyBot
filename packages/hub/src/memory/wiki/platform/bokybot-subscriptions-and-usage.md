---
title: "Subscriptions and usage"
summary: "Which sign-ins exist, why every harness runs on its own sign-in, what subscription bars and API brain usage grids show, and how bots inspect their own usage"
updated: "2027-01-01"
sources: []
---
# Subscriptions and usage

## Brains you can connect

- **API brains** use a provider key: an OpenAI-compatible endpoint, Anthropic or Gemini. The
  key is stored in the vault and never returned to the UI or sent to a device.
- **Harness brains** use a CLI agent's own sign-in: Claude Code, Codex, Grok, Antigravity,
  OpenCode and Command Code, where the Hub has that harness turned on. Each account lives in its own home
  folder and signs in with the CLI's own flow. OpenCode can also run its free models without a
  sign-in.
- **Subscription sign-in through a provider** is offered only where the provider openly allows
  third-party use (OpenAI/ChatGPT and xAI/Grok). A provider that changes its terms can have
  that sign-in switched off. A Claude subscription is used through the Claude Code harness,
  not as a raw API key.

Owner-managed with ToS account-ban warnings: subscription harnesses (Antigravity, Claude
Code, Codex, Grok, Command Code, OpenCode) and subscription providers (ChatGPT Plus/Pro,
SuperGrok/X Premium, OpenCode Go, Vercel Token Pass) belong to the Hub owner. BokyBot does not disallow sharing a
bot that runs on one, nor does it block switching an already-shared bot onto one, but sharing a
personal subscription across multiple users risks a permanent account ban under provider Terms
of Service. Whenever the owner shares a bot on a ToS-risky subscription brain (or adds a new
recipient or multi-user gateway group), switches an already-shared bot from a safe API brain to
a ToS-risky brain (primary, backup, or named model), or updates a shared named model to one,
BokyBot pops up a loud **High Risk of Account Ban** confirmation dialog requiring explicit
acknowledgment (`acknowledgeTosBanRisk: true` on the Hub API) and displays a persistent warning
banner in the bot's Sharing settings, Brain settings, and bot card. For multi-user bots, use a
metered API brain (OpenRouter, Anthropic API, OpenAI API, Google Gemini API, NanoGPT, or a
self-hosted endpoint) instead.

**Antigravity** (Google Gemini on your personal Antigravity subscription) is restricted to
the owner's single account running through the unmodified official `agy` client (chats,
routines, delegations, Backup Brain failover on owned bots, and project work) — never served
over the OpenAI-compatible model proxy, and never as the Approval brain. Sharing a bot that
uses Antigravity (as primary or backup brain) is allowed only after confirming the explicit
ToS account-ban warning. See [[bokybot-bots-and-brains]].

## Straight harness, no account pool

Every harness brain runs straight through its own official command-line tool, on that
account's own sign-in. There is no subscription proxy or account pool: Sarel removed
CLIProxyAPI on 2026-12-09 rather than risk a provider treating a proxied or shared login as a
terms-of-service breach (Antigravity's terms in particular can get an account banned). Each
account is its own brain: pick the account you want on the bot's Brain select. Several
accounts of one harness never share work automatically.

## Usage bars and API brain usage

The sidebar has a **Usage** button (with a pixel heart when subscription limits are active, or
an API brain mark when only API brains are configured). It opens a popout grouped by brain:

- **Subscription harnesses (health bars, owner-only):** each signed-in account is its own
  heading, titled as its card in Settings > Brains is (for example "Claude Code – you@example.com"),
  with one thin bar per limit window underneath and when that window resets. A subscription that
  is off shows nothing, and a provider that exposes no usage shows no bars.

What is read today:

- **Claude Code** — Anthropic's own usage endpoint, asked with the account's own sign-in. The
  Hub only reads that sign-in; it never stores or refreshes it, so an account idle long enough
  for its sign-in to expire shows as unavailable until its next chat.
- **Codex** — asked of Codex itself for each signed-in account.
- **OpenCode Go** — the Go key from the Hub's OpenCode home.
- **Command Code** — its 5-hour, weekly and monthly windows.
- **Grok** — the plan's credit usage for the current period (weekly on SuperGrok), asked of
  Grok itself for each signed-in Grok account.
- **Antigravity** — its Gemini and Claude/GPT 5-hour and weekly quota bars, read by running
  Google's official unmodified `agy usage` CLI (the Hub never reads the sign-in token or calls
  Google directly). When its quota runs out, the chat also says so and when it resets, if Google said.
- **Vercel Token Pass** — live 5-hour window (on the $5 Token Pass tier) and monthly allowance
  remaining bars read from Vercel AI Gateway's `/v1/credits` endpoint using your connected
  Vercel AI Gateway API key. BokyBot auto-detects an active Token Pass when you test your
  Vercel brain and provides a **Token Pass** toggle on the Vercel card in Settings > Brains
  to switch between Token Pass subscription mode (featured models only, tracked here under
  Subscriptions) and pay-as-you-go API mode.

Usage is cached for five minutes, and the refresh button is throttled. A bar that looks stuck
usually means the subscription is off, signed out or rate-limited; check Settings > Brains.

- **API brains (compact 3×4 usage grid, no health bar):** every signed-in user (owner or member)
  sees their own enabled pay-as-you-go API brains (OpenRouter, NanoGPT, pay-as-you-go Vercel
  AI Gateway, Anthropic API, OpenAI API, Google Gemini API, xAI API, OpenCode Zen, Ollama,
  and custom OpenAI-compatible providers) plus active shared API brains (`from <Owner>`), aggregated
  locally from SQLite via `usage.apiBrains` with zero external API calls. Each API brain displays
  **Cost** (USD, with `+` when some runs in the window are unpriced and `—` when none are priced),
  **Tokens** (input + output), and weighted **Cache** hit rate across **Day** (24h), **Week**
  (7d), **Month** (30d), and **Year** (365d). Under an `API` heading, each active brain shows its
  name first, then its own italic, bold `Day / Week / Month / Year` header, then its numbers,
  while brains with no runs in the past year collapse to a single `No usage` line with no header.
  A subtle hairline separates every account in the Usage panel: each subscription account
  (sub-accounts of the same subscription included) and each API brain, idle ones too. Subscription
  providers (ChatGPT, Grok, OpenCode Go, Vercel Token Pass) stay excluded from the API grid. For shared API brains, the brain
  owner (payer) sees combined spend, tokens, and weighted cache hit across everyone using that
  brain, while recipients see strictly their own runs (never other members' runs or private base
  URLs). Clicking **Refresh** updates both subscription quotas and local API brain usage.

## Costs

The Hub does not set spending limits at providers. Set them at the provider if you need a hard
cap; the trace shows the tokens and the priced cost of a run where a price is configured.
Token usage is persisted incrementally after every completed model turn and reconciled on Hub
restart, crash, or cancel (including Antigravity transcripts) so interrupted runs never report
`$0`, and auxiliary Approval brain judge and 5-minute watchdog LLM calls record lightweight
usage when they fire. An operator can set a per-conversation token budget (`BOKY_*`
configuration) for the whole Hub.

## Bot self-usage inspection (`usage_summary`)

Every bot (API brains and harness brains alike) automatically receives the read-only,
non-tainting Hub tool `usage_summary` on normal chats and background task runs — no extra
per-bot tool setup is needed, and nothing live is injected into the system prompt so KV prompt
caching stays intact across turns.

- **Scopes in one call:**
  - `current_chat` (default) — exact tokens (input, fresh input, cached input, cache writes,
    output, reasoning, total), cache hit rate %, run counts, honest metered USD cost, and
    model/brain breakdown for the active chat (plus rolled-up child task spend when called inside
    a task thread).
  - `task` — lookup by `taskId` or case-insensitive title substring (`query`) with rolled-up
    direct + same-bot child task and subagent spend.
  - `summary` (or `chats`) — bot-wide totals across chats and tasks over an optional `days`
    window (1–3650) or all-time, ranked top chats and top tasks, model breakdown, and (when
    running on a shared API brain) the acting user's own remaining daily/monthly spend-cap
    allowance.
- **Honest pricing:** Metered/priced API runs report exact USD (`costUsd` + `pricingStatus:
  "metered"` or `"partial"`), while subscription harnesses and unpriced/OAuth subscription runs
  report `costUsd: null` with `unpricedRunCount` so subscription usage is never misreported as
  `$0.00`.
- **Strict isolation & Room safety:** Every query filters by **both** the acting user and the
  current bot (`user_id` and `bot_id`), never reads message text or prompts, never exposes
  another user's or another bot's usage or other members' shared-brain spend, and is blocked
  in multi-user Rooms and external-app chats.

## Zero-token tool timing & queue wait-time telemetry

Every Hub, device, special, and native harness tool call persists lightweight timing telemetry
in SQLite (`tool_telemetry` and `run_telemetry`) at zero extra model tokens: normalized tool
name, execution source, outcome, normalized error category, `durationMs`, approval/queue
`queueWaitMs`, and run queue wait times. Raw tool arguments, outputs, prompts, and secrets are
never stored.

- **Fast read-only audit tool (`tool_telemetry`):** Available to bots on normal and task runs
  (blocked in external-app chats and strictly isolated per user). Returns per-tool counts,
  `avg`/`p95`/`max`/`total` durations, run queue wait statistics, and recurring failure
  hotspots over 1–365 days (default 30) without scraping raw trace logs.
- **Bounded 180-day retention:** Expired telemetry rows prune automatically in bounded batches
  according to `historyRetentionDays` / `BOKY_HISTORY_RETENTION_DAYS` (default **180 days**).

## Any model you add is trusted

Every brain, harness account and API model you add is trusted: a free, preview or unknown
model works on any bot, Full access included, with no tick, warning or extra question. There
is no trusted-model list to keep. A bot's access (Sandboxed, Folders, Full access) and its
tool safety decide what it may do, never which model drives it.

## Related

- [[bokybot-bots-and-brains]]
- [[bokybot-settings]]
- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-faq]]
