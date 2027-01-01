---
title: "The bot's browser"
summary: "How a bot browses the web for you, and how to step in when a page needs a person"
updated: "2026-12-20"
sources: []
---
# The bot's browser

A bot can open web pages with the `browser` tool: navigate, click, type, read the page's text
and take screenshots.

- **Sandboxed bots** (the default) get their own isolated Chromium browser inside their own
  sandboxed desktop container — **no paired device access is required** (omit `device`). They
  never touch a host machine's Chrome profile or host files, and browser downloads go directly
  into the bot's private `/work` scratch folder so `send_file` can share them back cleanly.
- **Full-access bots** with assigned paired devices use the device's own Chrome or Edge in the
  background (with a separate profile per bot, headless by default), or the device's desktop box
  browser when `desktop: true` is passed.

## The browser in your desktop box

A bot can also use the browser **inside your desktop box** (see [[bokybot-desktop]]): the same
Chromium window you see when you open the desktop from the **Desktop** button in the chat header. That is the
browser to use for an errand you may need to join in on, like "find this on a shop and order
it": you and the bot share one window, one set of logins and one set of cookies, and anything
signed in there stays signed in across stops.

- The bot keeps one tab of its own there; your other tabs are left alone. The tab stays open
  after the bot's step, so when you open the desktop you see exactly where it got to.
- If the box is stopped, the bot starts it first (this takes a few seconds). If the device has
  no desktop box yet, the bot says so and can start one with the desktop tool's start action.
- Vault sign-ins, one-time codes, saved cards and passkeys work there too, with the same checks
  as everywhere else: a login is only filled on its own sites, a card only on the shop you
  approved, and the approval card says "in the desktop box".
- Only the device's owner can have a bot use the desktop box's browser. Someone the device is
  shared with can still use the bot's ordinary browser on it.
- Files the page downloads stay inside the box.
- Handing the page to you from there goes through the desktop itself ("Open desktop"), not the
  Take over card below.

## When a bot asks for your help

Some pages need a person: a CAPTCHA, a one-time code, a password only you have. When the bot
reaches one, it asks instead of guessing. In the chat you see a card:

> **Boss needs your help on example.com** — a CAPTCHA is in the way · **Take over**

**Take over** opens a live view of the page. You can click, scroll and type in it as if it
were your own browser, on a desktop or on your phone. On a phone, type into the **Type into
the page** field and press **Send**, because phone keyboards do not send the special keys a
web page may expect. The address shown is read-only: the bot opened the page, you are only
driving it.

- **Done** hands the page back to the bot, which continues from where you left it. It sees
  the page as it is then — a screenshot and the page's text — the same as any other page it
  reads.
- **Cancel** tells the bot you could not help, so it can try another way or ask you.
- **×** (Stop watching) closes the live view without answering. The bot stays paused and you
  can take over again from the card.

## What it does with what you type

Nothing. What you type goes straight to the page and nowhere else: it is not saved in the
chat, the bot's trace, the Hub's log or the bot's memory, and the bot does not see it. After
**Done** the bot reads the page, so if the page itself displays something you typed (a user
name, say), the bot sees the page as you left it. Passwords and codes are not copied out of
the field.

## Who can take over, and for how long

Only the bot's owner can take over — not someone the bot is shared with, and not another
person on the Hub. The live view lasts at most ten minutes and ends when the bot's task ends,
when you press Done or Cancel, or when you close the tab. While you drive, the bot cannot use
that browser profile: it is paused, and it says so instead of clicking underneath you.

## What to say when someone asks

"I browse in my own background browser on your device by default. For errands you might need to
join in on, like signing in or checking out on a shop, I can work in your desktop box's browser
instead, so you see the same window when you open the desktop. Vault logins and cards are filled
there by the device, never shown to me, and only on the right site."

## Related

- [[bokybot-desktop]]
- [[bokybot-devices-and-remote-agent]]
- [[bokybot-vault]]
- [[bokybot-approvals-and-sandboxes]]
- [[bokybot-errands]]
