---
title: "Android app"
summary: "What the Android app does, what is built, and what is still landing"
updated: "2026-11-23"
sources: []
---
# Android app

The Android app is a native Kotlin shell around the Hub's own web UI, so chat, bots, settings,
files and voice come from the Hub and there is no second UI to keep in step. It is in
progress: the shell is built, but it has not been checked on a phone or released yet. **For
now, open the Hub in your phone's browser**; that is the same web app.

## What the app will do

- **Several Hubs.** Keep a list of Hub addresses; each Hub gets its own web session, push
  registration, widgets and notifications. Two Hubs may not share a host name (cookies ignore
  ports), and adding one is refused with a message saying why.
- **Sign in.** Passwords work in the app's WebView. A passkey uses a Custom Tab and returns
  through the Hub's own app login, writing the Hub's `boky_session` cookie; the session token
  is never exposed to the page.
- **Notifications when the app is closed.** UnifiedPush on the free build, with an embedded
  distributor fallback on the Play build. A subscription can ask for a **preview**: the bot's
  name and a cleaned 160-character preview, end-to-end encrypted to the device. Without it,
  the wake-up carries no content, as before. Channels: Messages, Approvals (high) and
  Routines (low). Nothing is shown while that Hub's page is in the foreground.
- **A favourite-bot widget** (1×1 to 4×1: avatar, bot name, Hub name) and launcher shortcuts
  for the four most recent bots.
- **Chat from the home screen** (new): at a chat size (about 4×3 cells) the widget shows the
  bot's newest messages, a Refresh button that updates the transcript in place, and a
  "Message <Bot>…" pill that opens a small floating chat card over the home screen — type
  there and the reply lands on the widget itself, without opening the app. Smaller sizes
  stay the avatar (1×1) and the avatar+name chip.
- **Share into the app**: text and files from other apps go into the chat composer, and the
  person still presses Send. BokyBot now appears reliably in Android's Sharesheet (a static
  share target, one MIME type per manifest filter, and the bot shortcuts tagged with the
  share category), on Android 10 through 16.
- **Send and receive files**: the page's file picker for sending; the app's own downloader
  saves Hub files to Downloads with the Hub's cookie, same-origin only.
- **Stay on the Hub.** The WebView loads only its Hub's origin; other links open in the
  browser, other schemes are refused, and the page/native bridge is offered only to that Hub's
  origin.

## What is built

- The native shell (AA-01): the Hub list, one WebView per Hub, origin lock, file chooser,
  downloads, Back behaviour and the Custom Tab passkey sign-in. It builds both variants and
  has JVM tests; the device check is still open.
- The Hub-side push previews (AA-03): an additive `content: "preview"` subscription with the
  bot name, a cleaned body, ids and a kind, capped at 2 KiB. Content-free remains the default.
- Android push (AA-04): a UnifiedPush instance per Hub, the preview shown as a notification
  per conversation, three channels, tap opens the conversation, and nothing while that Hub's
  page is in the foreground.
- The favourite-bot widget and launcher shortcuts (AA-05): a widget from 1×1 to 4×1 with the
  avatar, bot name and Hub name, plus shortcuts for the most recent bots.
- The home-screen chat (AA-09): the widget's chat panel and floating composer card, backed by
  the Hub's own session-authenticated `/api/widget/chat` endpoints — the POST is the same
  agent-loop send a browser's `chat.send` uses, so approvals, tainting, the audit log and
  push notifications all behave exactly as in the app.

Still to land:

- **AA-02** — the UI side of the bridge: deep links, push registration from the page, the
  widget pin, bot avatars, passkey sign-in through `signin`, and `open`/`share`.
- **AA-06** — share into the app: text and files from other apps, with a Hub picker.
- **AA-07** — the device check and a downloadable APK (a stable debug key, the APK served to
  a phone, every feature checked on the device).
- **AA-08** — retire the old Capacitor shell (`apps/mobile`).

## Related

- [[bokybot-chat]]
- [[bokybot-devices-and-remote-agent]]
- [[bokybot-faq]]
