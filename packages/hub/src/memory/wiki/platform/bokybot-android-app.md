---
title: "Android app"
summary: "Unified BokyBot Android app: built-in Hub notifications, Device Access (Levels 1-4), optional UnifiedPush/FCM, widgets, and self-updates"
updated: "2026-12-23"
sources: []
---
# Android app

The Android app is a unified native Kotlin APK (`bokybot.apk`, `dev.bokybot.app`) around the
Hub's own web UI, so chat, bots, settings, files and voice come from the Hub with no second UI
to keep in step. Every install now carries **built-in background Hub notifications**, full
**Device Access (Levels 1–4)**, optional **UnifiedPush / embedded Apache-2.0 FCM** wake-ups,
and a **built-in self-updater** checking `/install/android.json` — replacing the old `foss` /
`play` flavor split.

## What the app does

- **Several Hubs.** Keep a list of Hub addresses; each Hub gets its own web session, push
  registration, widgets and notifications. Two Hubs may not share a host name (cookies ignore
  ports), and adding one is refused with a message saying why.
- **Sign in.** Passwords work in the app's WebView. A passkey uses a Custom Tab and returns
  through the Hub's own app login, writing the Hub's `boky_session` cookie; the session token
  is never exposed to the page.
- **Built-in background Hub notifications + optional UnifiedPush/FCM.** Every build includes a
  persistent `HubConnectionService` (backed by a `HubWatchdogJobService`) so messages, approvals,
  routines, `browser.help`, and `desktop.help` arrive even with the UI closed and without needing
  Google Play or external apps. Optional battery-friendly UnifiedPush wake-ups are also included
  via external distributors (such as ntfy) or the embedded Apache-2.0 FCM distributor when Play
  Services is present. A subscription can ask for a **preview**: the bot's name and a cleaned
  160-character preview, end-to-end encrypted to the device. Channels: Messages, Approvals (high),
  Routines (low), and Activity. Nothing is shown while that conversation is in the foreground,
  and opening/reading a conversation, replying, or resolving an approval automatically clears the
  matching notification(s) immediately on this phone and across all of your other signed-in
  devices (even while the phone is locked), removing empty group summaries without touching the
  ongoing connection notification.
- **Device Access (Levels 1–4).** Every build supports SAF folder access (Level 1), all-files
  access (Level 2), Shizuku privileged shell/inspection (Level 3), and Accessibility automation
  (Level 4), with Keystore-backed pairing resume.
- **Built-in self-updater.** Checks the active Hub's `/install/android.json`, verifies SHA-256,
  byte size, and package identity (`dev.bokybot.app`), optionally pre-downloads over unmetered
  Wi-Fi, prompts cleanly for unknown-app install permission if missing, and launches Android's
  package installer via `FileProvider`.
- **A favourite-bot widget** (1×1 to 4×1: avatar, bot name, Hub name) and launcher shortcuts
  for the four most recent bots.
- **Chat from the home screen**: at a chat size (about 4×3 cells) the widget shows the bot's
  newest messages, a Refresh button that updates the transcript in place, and a "Message <Bot>…"
  pill that opens a small floating chat card over the home screen — type there and the reply lands
  on the widget itself, without opening the app. Smaller sizes stay the avatar (1×1) and the
  avatar+name chip.
- **Share into the app**: text and files from other apps go into the chat composer, and the
  person still presses Send. BokyBot appears reliably in Android's Sharesheet (a static
  share target, one MIME type per manifest filter, and the bot shortcuts tagged with the
  share category), on Android 10 through 16.
- **Send and receive files**: the page's file picker for sending; the app's own downloader
  saves Hub files to Downloads with the Hub's cookie, same-origin only.
- **Stay on the Hub.** The WebView loads only its Hub's origin; other links open in the
  browser, other schemes are refused, and the page/native bridge is offered only to that Hub's
  origin.

## Architecture highlights

- **Unified APK & Hub hosting**: `/install/android/bokybot.apk` serves the canonical APK
  (`/install/android/play.apk` and `/install/android/foss.apk` remain as compatibility aliases),
  and `/install/android.json` exposes `versionName`, `versionCode`, `sha256`, `sizeBytes`, and
  `downloadPath`.
- **Zero proprietary Google SDKs**: `guardFoss` verifies that neither `debugRuntimeClasspath` nor
  `releaseRuntimeClasspath` includes proprietary `com.google.android.gms` or `com.google.firebase`
  artifacts while permitting the Apache-2.0 `embedded-fcm-distributor`.
- **Live event parity, deduplication & auto-clearing**: foreground WebView, `HubConnectionService`,
  and UnifiedPush share bounded persistent receipt deduplication (`512` keys per Hub), separate
  deterministic IDs for conversations vs individual approvals/help requests, and real-time
  cross-device notification clearing (`conversation.read` -> `notifications.cleared`, plus
  approval/secret/help resolution events and zero-latency local `BokyAndroid` bridge clearing).

## Related

- [[bokybot-chat]]
- [[bokybot-devices-and-remote-agent]]
- [[bokybot-faq]]
