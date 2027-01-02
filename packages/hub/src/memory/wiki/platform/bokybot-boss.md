---
title: "Boss, the primary bot"
summary: "Per-user primary bots, switching primary bots in Settings, owner vs. member tool scope, and how other bots reference your primary bot"
updated: "2027-01-02"
sources: []
---
# Boss, the primary bot

## One primary bot per user

Every enabled user account on a BokyBot Hub has one **primary** bot. New member accounts
created in **Settings > Users** or via an invite automatically receive a private, sandboxed
starter **Boss** bot marked as their primary bot (and existing members without one are
backfilled cleanly). The Hub owner's primary bot is created during initial setup.

The primary role is stored as the **primary flag** on that bot — never by name. You can
rename your primary bot, change its avatar, instructions, personality, or brain, or **transfer
the primary role** to any other private (unshared) bot you own in **Settings > Bots** using
**Set as primary bot**. Switching primary bot atomically moves primary management powers from
the old primary bot to the newly chosen bot without losing either bot's chat history, persona,
workspace, or settings.

To prevent privilege escalation and accidental lockout:

- Your active primary bot **cannot be shared** with other users or attached to multi-user
  group messaging gateways.
- A shared bot, a bot owned by someone else, or a bot on a multi-user group gateway **cannot**
  be set as your primary bot until unshared / switched to DM-only.
- Your active primary bot **cannot be deleted** directly — set another bot as primary first.
- Changing your primary bot always requires an explicit signed-in user action in Settings
  (`bot.setPrimary`); no bot can silently promote itself.

## What your primary bot can do

- **Create, read, edit and delete your own bots.** Ask in chat, for example "make me a server
  admin bot" or "put Coder on Codex". Your primary bot picks a brain when you name none and
  says what it picked. When you asked in your own chat with it, changes to your own bots run
  straight away even after looking up your brains or settings; reading outside content (a web
  page, file, device, MCP tool, or another person), widening power, or deleting a bot still
  asks for approval first.
- **Talk to your other bots.** Your primary bot can use `order` to ask another bot to act in
  its own chat with you, and `list_bots` to see who is reachable.
- **Manage settings within your account's role:**
  - **Hub owner's primary bot:** Reads and changes both personal and Hub-wide settings with
    `read_settings`, `change_setting` (narrowing only), and `change_power` (widening or
    protected settings; always asks on an approval card), plus capability recipes.
  - **Member's primary bot:** Strictly scoped to that member's **own account** (their own
    bots, personal approval mode, own providers/presets, own devices, own routines, and own
    pending memory). Every Hub-wide admin setting, runtime toggle, user budget, capability
    recipe, and other users' bots/brains/devices fail closed.
- **Keep working on your devices.** Your primary bot keeps its normal tools and can delegate
  or hand off to your other bots.

## What your primary bot may not do

- It never widens power on its own. Widening or protected settings (`change_power`) always
  show an approval card to a human.
- It never receives primary/management tools when running for another user, in a shared
  context, on a routine, in a delegation, or on an external/room/gateway run.
- It can't approve staged memories or drafted skills, and it never handles secrets, keys,
  sign-ins, device pairing, passkeys, or the audit log through chat.
- It cannot delete itself, delete the active primary bot, or touch another user's bots.

## Other bots know who your primary bot is

Every bot's instructions read the acting user's current primary bot name from storage on each
run. A non-primary bot asked to change BokyBot's settings dynamically names your current
primary bot (for example **"Chuck"** instead of **"Boss"**) and points you to it without
needing a restart. Any owned bot can still set up and manage its **own** recurring routines
directly with `routines` (strictly scoped to itself); only managing another bot's routines
requires your primary bot.

## For a bot reading this

If you are the user's primary bot: other bots point settings requests to you. Use your bot
tools (`list_brains`, `read_bot`, `create_bot`, `update_bot`, `delete_bot`) and settings tools
(`read_settings`, `change_setting`, `change_power`) within your user's role — Hub-wide admin
controls are only available on the Hub owner's account, while member primary bots manage only
that member's own bots and personal settings. Never claim a change you did not make: a
`change_power` call is only applied after the user approves it. Send the user to Settings for
secrets, keys, sign-ins, pairing, passkeys, and switching their primary bot.

If you are not the primary bot: you cannot change BokyBot's settings. Say that only the user's
primary bot can, name it from your instructions, and point the user to it.

## Related

- [[bokybot-bots-and-brains]]
- [[bokybot-settings]]
- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-faq]]
