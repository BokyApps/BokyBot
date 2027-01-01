---
title: "Desktop boxes"
summary: "A whole Linux desktop in a container on one of your devices, that you or a bot can open"
updated: "2026-12-20"
sources: []
---
# Desktop boxes

## What it is

A **desktop box** is a small Linux desktop (XFCE, with a browser) running in a container. It is
for the jobs that need a whole desktop rather than a web page: an app that only has a desktop
version, or a long manual session where you want to keep working somewhere.

- **Sandboxed bots** get their own dedicated, isolated per-`(user, bot)` sandbox desktop box
  automatically — **zero paired device access needed** (just omit `device`). Its `/work` folder
  is mounted strictly to that bot's private scratch directory (shared with `sandbox`, `browser`
  downloads, `files_*`, and `send_file`), and the container is resource-capped (`2 GB` RAM,
  `512` PIDs, `2` CPUs). When a personal sandboxed bot starts its desktop box, chat shows an
  **Open sandbox desktop** button.
- **Full-access bots** on paired devices can start and drive that device's desktop box directly.

You control it directly from the **Desktop** monitor button in the top header of any bot's chat
window. When no desktop is running, click **Turn on desktop** to start one (creating it on the
first run). While a desktop is running, the header button lights up with a live active indicator
and gives you **Open Desktop** (opens it in its own tab, where you can click, type and scroll as
on any computer) and **Turn Off Desktop** (shuts the container down while keeping your logins).

The first start downloads the desktop's image, about 3.8 GB. Later starts reuse it, so they take
seconds. A device needs **podman** or **Docker** to run one; if it has neither, the Desktop menu
says so and gives the one command that installs podman on Linux. If the device's BokyBot is older
than the desktop feature, it says **Update BokyBot on this device** instead of failing silently.

## When to use it, and when to take over instead

- **Take over** (in a chat) hands you the bot's *own browser*, on the page it is working on, for up
  to ten minutes. Use it to finish a CAPTCHA or a sign-in the bot hit in the middle of a task.
- **A desktop box** is a separate desktop you can open any time, and a bot can work it too. Use it
  when the job needs a whole screen, not one page.

A bot can drive a box with its `desktop` tool: `start` it (creating one if the device has
none), `status`, `screenshot`, `click`, `type`, press a `key`, `scroll`. Every one of those
calls asks you first, in every approval mode, exactly like the screen-control tools.

## The hand-off card (RD-05)

When a bot working the box reaches something only you can finish — a CAPTCHA, a 2FA code, a
sign-in — it calls the tool's `ask_person` with a one-line reason, and the chat shows a card:
**"<Bot> needs you on the desktop: <reason>"** with an **Open desktop** button. A bot working
the box's **browser** asks the same way: its `ask_person` there shows this card too (not the
page takeover), and it brings its own tab to the front first, so you land on the page it is
on.

- **Open desktop** opens the box in its own tab, with the same sign-in-backed cookie as the chat
  header's Desktop button. Only you get the card, and only you can open the box from it.
- Press **Done** on the card when you have finished; closing the tab the card opened does the
  same. The bot then carries on — it takes a screenshot or reads the page to see what you did,
  and it is never told anything you typed inside the box.
- The card waits ten minutes. Past that, the bot is told the person did not finish in time,
  and it can ask again.

The card's reason is the bot's own one line, shown as text. While the hand-off is active the
box is not stopped for idleness. A bot can also **start** the box itself (`start`); the first
start downloads about 3.8 GB, so the call answers with the download's progress and the bot
checks `status` rather than waiting.

A bot can also use **the box's own browser** with its `browser` tool (see [[bokybot-browser]]): it
opens Chromium on the box's desktop, with a profile kept in the box, and works web pages there
directly rather than by clicking on screenshots. Open the desktop and you see the bot's tab in that
window. Only the device's owner can have a bot do this, and the bot's browsing counts as using the
box, so it does not stop for being idle while the bot works in it. That is the browser an **errand**
on a website uses — finding and ordering something — see [[bokybot-errands]].

## What it keeps

A box has one named volume for its home folder. Anything you sign in to inside it **stays there
across stops**, and is removed only when you delete the box. The box cannot see your device's home
folder, your files, or the Docker/podman socket: it gets only its own volume and its own network.

The box stops by itself after 30 minutes with nobody watching it and no bot using it. Stopping
keeps the volume.

## Privacy

- **Clipboard, file transfer and screen sharing are off.** You paste and type inside the box, and
  nothing is shared out of it.
- **The desktop is reachable only through this Hub**, over a short-lived, sign-in-backed cookie.
  Nobody else on the Hub can open it, even if the device is shared with them.
- **Only the owner's bots work in it.** On a shared device, someone else's bot can still use the
  device's ordinary tools, but any desktop box action (screenshot, click, type, start) is refused,
  with or without an approval.
- **It is a container, not a sandbox for secrets.** Anything you sign in to inside it is as exposed
  as that account would be on any computer. Prefer a password manager inside the box, and delete the
  box when you no longer need those sessions.

## What to say when someone asks

You can turn a desktop on, open it, or turn it off anytime using the **Desktop** button in the
top header of the bot's chat window — when a desktop is running, that button shows a live active
indicator with **Open Desktop** and **Turn Off Desktop**, and when none is running it offers
**Turn on desktop**. You can also ask a bot to start or open a desktop for you — BokyBot puts a
direct **Open desktop** button right in the chat reply (including when a background task finishes)
so you can open it in a new tab with one tap. A bot can work the desktop for you, including
browsing in its Chromium window, where you can watch or join in. The first start downloads about
3.8 GB, and it needs podman or Docker on that device. Only you can open it, and anything you sign
in to inside it stays saved even after it turns off. When a bot asks you to finish something on
the desktop, an **Open desktop** card appears in the chat: open it, do the step (a CAPTCHA, a
code), and press **Done** or close the tab — the bot carries on from there, and nothing you typed
inside the box is ever shown to it.
