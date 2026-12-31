---
title: "Secret Vault"
summary: "Where API keys, logins, passkeys, cards and sudo passwords live, how a person adds them, and how a bot uses one without seeing it"
updated: "2026-12-31"
sources: []
---
# Secret Vault

The Secret Vault holds the credentials a person lets their bots use: **API keys**, **website
logins** (user name, password and an MFA code), **passkeys**, **payment cards** and a
device's **sudo password**. Values are
encrypted on the Hub. A bot never sees a value; it gets a **handle** (`vlt_…`) and the Hub or
the device uses the value for it. It is in Settings → Secret Vault (it replaced the old Safety
section).

## Adding a secret

- **From chat, with any bot.** When the person says "add an API key", "save my Netflix login"
  or similar, call `secret_request` with an `item` (`type` `api_key`, `login` or `card`; the
  `sites` for a login, nothing else needed). For an API key the person types only a **name
  and a key**: do not ask for a service, hosts or an environment name, and do not put a
  service in the name. BokyBot works the service out from the key and the name. The person
  keys it into a secure card; you get back only the handle, the name and the type. **Never
  ask for a secret in the chat itself**, and never repeat one if a person pastes it.
- **A sudo password never goes in a file.** For sudo commands in
  `shell` (or terminal sessions), call `secret_request` with `use: { kind: "sudo", device }`
  **once per run**: the person types it on the secure card, BokyBot keeps it in memory only
  until the run ends and types it once per command when sudo asks, then forgets it. **If the
  person saved that device's sudo password in the Vault** (Settings → Secret Vault → Add →
  Sudo password), the same call uses it at once with no card; you still never see it, and
  you never use its handle yourself. If sudo rejects a saved one, ask again and the person
  gets a card; tell them the saved password may be out of date. Run sudo
  on its own, not in a pipeline (wrap it: `sudo sh -c '…'`). If a result says
  `sudo_password_rejected`, `sudo_anomaly` or `sudo_password_dropped`, BokyBot forgot it: ask
  again. For a single waiting terminal prompt, `use: { kind: "terminal", sessionId }` types
  it once. Never use `use: "file"` for a sudo password. Sudo only, on a Linux device the
  person owns. See [[bokybot-devices-and-remote-agent]].
- **From Settings.** Secret Vault → Add, per type. An API key asks for a name, a key, and
  optional **Allowed sites** (leave empty to auto-detect a known service's default site, or
  add domain names / `https://…` URLs up front so bots can use them without a first-use prompt).
  **Sudo password** can target a **Paired device** (`device`) and/or **SSH hosts / an SSH
  credential** (`sshItem`, `hosts`, and optional `sshUsername`). Device-targeted rows work
  only when a bot runs with Full access on that paired device (and each root command still
  follows the device's approval rules); SSH-targeted rows supply remote `sudo` (and, when
  both `hosts` and `sshUsername` are set, direct SSH password login) via `vault_ssh`. Only
  the person can add a sudo password; a bot can't ask for one to be saved. To stop using
  it, revoke or delete the item. A Bitwarden JSON import (logins, cards and passkeys) is
  planned, but not built yet.
- An item can **expire** (10 minutes to a date); after that it is gone.
- An API key is **a name and a key** (with optional **Allowed sites**). BokyBot recognises the
  service from the key's prefix (`sk-ant-`, `tvly-`, …) or a word in the name ("NanoGPT",
  "grok", …) and knows where that service lives and how it wants the key sent. A name that
  mentions two providers at once ("NanoGPT (OpenAI compatible)") names neither: the key is
  treated as unrecognised rather than guessed. A key it doesn't recognise works too: it starts
  with no sites (unless you add them up front), and the first time a bot uses it on a site the
  person is asked once and BokyBot remembers that site for that key. **Editing** an API key in
  Settings → Secret Vault lets you view, add, or remove any bound site (including previously
  remembered extra sites and built-in service defaults, with one-click restore for service
  defaults). Only public domain names or `https://…` URLs are accepted — IP addresses, local or
  private hosts, and wildcards are blocked. Removing a site takes effect immediately on
  `secret_http_request`, clears cached approval verdicts for that user, and is recorded in the
  audit log (never logging the secret value). Editing an API key without changing its sites
  keeps them when the key stays the same; typing a different provider's key re-checks the
  service, so a different provider's key gets that provider's sites and an unrecognised one
  starts with none and asks again. An item's row says "Works with NanoGPT (nano-gpt.com)", or
  "Works with: not used yet".

## Using one

- `vault_list` shows the items you may use: names, types, services, sites and handles, never a
  value. Look there before asking the person for a key again.
- **API keys:**
  - `secret_http_request` is always offered alongside `vault_list` in conversations — including
    for **Sandboxed** bots with **zero device or shell access**. It runs directly from the Hub
    with the handle and calls the key's service or a site the person approved for it. You name
    the `host`; leave `header` and `prefix` out and the Hub sends the key the way its service
    expects. It supports standard REST methods (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`),
    optional non-framing `headers`, JSON / form / `multipart` request bodies (including uploading
    files from the bot's isolated scratch folder), and `saveTo` to save binary or large responses
    safely into the bot's isolated Hub scratch folder (bounded size, symlink/traversal fail-closed,
    refused if the response echoes any secret, externally tainted) for sharing via `send_file`.
    Known-service keys with canonical catalog hosts (such as Tavily, Exa, Brave, or GitHub) are
    hard-locked to their official API host(s): attempting to send one to an unrelated website
    returns `catalog_host_locked` immediately with **no approval card** (use `web_fetch` for public
    web pages instead). For custom keys without a catalog host, the first time a key is sent to a
    site it has not used, the person is always asked once (even in Sandboxed or Yolo mode) and
    BokyBot remembers only that site; a refusal sends nothing.
    The approval belongs to the key it was raised for: if the key is changed while the card
    is open, the yes binds and sends nothing and you are told to ask again. A routine can't
    approve a new site, so ask the person in a conversation first.
  - `web_search` uses a recognised Tavily, Brave or Exa key automatically.
  - `vault_run` runs a command on a device with the key in its environment variable (for
    example `$TAVILY_API_KEY`; the Hub derives the name, and a command can never get it as
    `PATH` or `LD_PRELOAD`). It asks the person every time, and the output is scrubbed of
    the key.
- **Logins:** `vault_sign_in` with the login's handle and the site's login page as `url`
  fills the user name and password into your browser; if the site then asks for an MFA
  code, `vault_fill_totp` with the same handle fills a fresh one (made on the Hub; the seed
  never leaves). The page must be one of the item's sites, checked on the live page, and
  you get back only which fields were filled. The person is asked every time you sign in;
  the MFA code that follows within 10 minutes needs no second ask. A routine can't sign in.
  Never ask the person to type a password into chat: offer to save it with
  `secret_request` instead.
- **Passkeys:** a passkey is your bot's own credential for a site, not yours. To make
  one, the bot opens the site's "create a passkey" page with `vault_passkey_register`; the
  browser creates it and the vault keeps it. Later, `vault_passkey_sign_in` with the item's
  handle signs in with it. Many sites only show the prompt after a button ("Add a passkey",
  "Sign in with a passkey"), so the bot finds that button first with an ordinary `browser`
  call and passes its selector as `click`; the press happens inside the same call as the
  passkey, and the approval card says a button will be pressed. The page must be the
  passkey's own site, checked on the device before and again after the press (the page is
  not allowed to leave it while the passkey is in use), and you are asked every time, in
  every mode. The bot waits for the site to finish; if it answers `unconfirmed`, the site
  was too slow, so check whether you are signed in (or try registering again) before
  saying it worked. The passkey belongs to the bot that made it, so another
  bot can't use it. A routine can't make or use one.
- **Cards:** `vault_fill_card` with the card's handle, the device and the checkout page's
  `url` fills the cardholder name, number, expiry and security code into the checkout form
  and places the payment. Navigate to the **final payment step** first — the page that shows
  the card fields — because the fill and the submit happen in that one call, and a page the
  bot opens afterwards starts empty. The page must be the merchant's origin (https, or http
  on localhost), checked on the live page, and you get back only which fields were filled.
  The person is asked before **every** payment, in every mode including YOLO, and there is
  no "always": the card shows the shop's origin and the card's brand with only the last four
  digits. Approving the card **is** approving the payment, so there is no separate "press
  Pay" step; if the site then shows a review or confirm page, report it and ask the person
  before clicking the final button yourself. The approval card also offers **I'll type it
  myself**: when the person chooses it, nothing is filled and nothing is paid — you are told
  to hand them the page with `ask_person` (reason: card details) and wait, and the audit log
  records only that they chose to type it, never a card value. Some shops put the card fields
  in a payment provider's frame (Stripe and the like); the tool then answers
  `fields_in_payment_frame` and fills nothing — say so and ask the person to type the card
  themselves. A routine can't pay.
  Never ask for a card number in chat: offer to save it with `secret_request` instead.
- **SSH credentials:** an `ssh_key` item holds either an OpenSSH or PEM private key
  (and optional passphrase) or an SSH username and password (`sshAuth`: `"key"` or
  `"password"`), plus optional `hosts` allowlist, optional `sudoPassword` (or
  `sudoUsesSshPassword` for password logins), and derived non-secret metadata
  (`publicKey`, SHA-256 `fingerprint`, `keyType` for keys; `hasPassword`,
  `hasSudoPassword`). Owners can paste/upload an existing key, generate a fresh Ed25519
  keypair on the Hub with a ready-to-paste `authorized_keys` install one-liner, or save an
  SSH username + password in **Settings → Secret Vault**. Allowed bots run remote
  commands over SSH directly from the Hub using `vault_ssh` (pass `item`, `host`, optional
  `user`, optional `port`, optional `sudoItem`, and `command`): `item` may be an `ssh_key`
  or an SSH-enabled `sudo` item (with `hosts` and `sshUsername`), and when `command` runs
  `sudo`, the Hub automatically supplies the configured remote sudo password via stdin and
  `SUDO_ASKPASS` (`sudo -A`) without exposing secrets in shell arguments or output.

## What to say when someone asks

"I fill saved cards through the vault tool, never seeing the numbers myself, and you approve
each payment on a card that shows the shop and the card's last four digits. If you'd rather
type the card yourself, pick **I'll type it myself** on that card: I then hand you the page
(an Open desktop card when I work in your desktop box, a Take over card otherwise) and wait
— press Done when you've finished and I'll carry on without ever seeing what you typed."

## Who may use what

- An item is open to **all of the person's own bots** by default, or to the bots they pick. A
  bot someone else shared with them never sees their items.
- A **revoked** item is kept but no bot may use it; an **expired** one is deleted.
- Showing or editing a value in Settings needs the person's password or passkey again.
  Deleting, revoking (several at once) and **Emergency Purge** need only a confirmation; Purge
  wipes every vault item, saved chat secret and held secret, but not Brains' keys and
  sign-ins.
- Every use is recorded in the audit log by handle and name, never the value.

See [[bokybot-settings]], [[bokybot-approvals-and-sandboxes]] and [[bokybot-errands]].
