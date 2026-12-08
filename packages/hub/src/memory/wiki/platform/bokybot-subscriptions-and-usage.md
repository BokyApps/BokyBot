---
title: "Subscriptions and usage"
summary: "Which sign-ins exist, how the account pool works, and what the usage bars show"
updated: "2026-12-08"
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

Owner-only: a subscription brain serves only the owner's own, unshared bots. Family members'
bots do not use your subscriptions.

**Antigravity** (Google Gemini on your personal Antigravity subscription) is restricted to
the owner's single account and unshared bots running through the unmodified official `agy`
client (chats, routines, delegations, and project work) — never served over the
OpenAI-compatible model proxy, never as the Approval brain or a backup brain, and it never
joins the account pool. See [[bokybot-bots-and-brains]].

## The account pool

The Hub bundles **CLIProxyAPI** and supervises it on loopback, so several accounts of one
harness can share the work with session affinity and token refresh handled in one place. The
proxy is invisible in normal use: harness children are pointed at it, the keys are fresh for
each Hub run and never shown, and it never listens on a public interface. Claude Code and
Codex accounts move into the pool as they sign in.

Grok is the exception: it moves only when you click **Move to the pool** on its card, after one
real pooled call has succeeded, so a working direct sign-in is never taken unattended. **Add
another Grok account** signs in through the proxy and goes straight into the pool. A pooled Grok
account's card says **In the pool**, and **Sign out** takes it out.

Each pooled account also gets its own name inside the proxy, so a capability or a brain can name
one account instead of letting the pool choose (see [[bokybot-capabilities]]). The name is a
short internal label; no token, key or folder path is ever part of it. A bot whose brain is one
pooled account uses only that account: its card says **Uses you@example.com only**, and the
CLI's own default and background models are pointed at the same account, so a turn can never
drift to another login. A bot on the **Pool (any account)** entry shares the pool's accounts.

The fuller account-pool page (Disable/Enable per account, a shared usage view) is planned. Where
the pool is not set up, a harness still uses its own account directly. The pooled data path above
is already in use.

## Usage bars

The sidebar has a **Usage** button with a heart. It opens a popout grouped by brain: each
signed-in account is its own heading, titled as its card in Settings > Brains is (for example
"Claude Code – you@example.com"), with one thin bar per limit window underneath and when that
window resets. A subscription that is off shows nothing, and a provider that exposes no usage
shows no bars.

What is read today:

- **Claude Code** and **Codex** — through the pool, with the account's own token. The Hub
  never stores that token.
- **OpenCode Go** — the Go key from the Hub's OpenCode home.
- **Command Code** — its 5-hour, weekly and monthly windows.
- **Grok** — the plan's credit usage for the current period (weekly on SuperGrok), asked of
  Grok itself for each Grok account that signs in on its own. A Grok account moved into the
  pool shows no bars yet.
- **Antigravity** — its Gemini and Claude/GPT 5-hour and weekly quota bars, read by running
  Google's official unmodified `agy usage` CLI (the Hub never reads the sign-in token or calls
  Google directly). When its quota runs out, the chat also says so and when it resets, if Google said.

Usage is cached for five minutes, and the refresh button is throttled. A bar that looks stuck
usually means the subscription is off, signed out or rate-limited; check Settings > Brains.

## Costs

The Hub does not set spending limits at providers. Set them at the provider if you need a hard
cap; the trace shows the tokens and the priced cost of a run where a price is configured. An
operator can set a per-conversation token budget (`BOKY_*` configuration) for the whole Hub.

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
