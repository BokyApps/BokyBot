# BokyBot for Android

The native Android app (AA-01): a Kotlin shell around the Hub's own page. It is **not** a
second UI. Each Hub is a WebView on that Hub's origin, so chat, settings, bots, files and
voice are the Hub's UI, with its session cookie and CSP. Everything native is plain Android
(WebView, `androidx.webkit`, Custom Tabs, UnifiedPush, Shizuku, Accessibility, SAF); there is
no Capacitor. BokyBot ships a **single unified APK** (`bokybot.apk`, package `dev.bokybot.app`)
containing full **Device Access (Levels 1–4)**, hardened **built-in background Hub notifications**,
optional **UnifiedPush / embedded FCM** wake-ups (Apache-2.0 only, zero proprietary Google blobs),
and a **built-in self-updater** (`About & Updates`). This replaces the old `foss`/`play` flavor split
and the retired Capacitor client in `apps/mobile`.

## Build

Requires JDK 17 and an Android SDK with platform 36. Put the SDK path in
`apps/android/local.properties` (`sdk.dir=/home/you/Android/Sdk`, gitignored) or export
`ANDROID_HOME`.

```sh
export JAVA_HOME=$HOME/.local/jdk-17
export ANDROID_HOME=$HOME/Android/Sdk

bun run --cwd apps/android check
```

That runs `testDebugUnitTest guardFoss assembleDebug lintDebug`.
The unified APKs land in:

- `app/build/outputs/apk/debug/app-debug.apk`
- `app/build/outputs/apk/release/app-release.apk`

`guardFoss` resolves the full runtime classpath (`debugRuntimeClasspath` and
`releaseRuntimeClasspath`, transitive dependencies included) and fails the build when any
proprietary Google or Firebase artifact (`com.google.android.gms`, `com.google.firebase`) is
present. The Apache-2.0 `embedded-fcm-distributor` is permitted so Google Play Services users can
optionally enable battery-friendly FCM wake-ups without bundling any proprietary Google SDKs.

The JVM unit tests (`app/src/test/java/dev/bokybot/app/`) cover the logic that needs no
Android: Hub address validation, the origin lock, the Hub-list storage format, the
`BokyAndroid` bridge message parsing, the PKCE sign-in, the push payload and VAPID key
validation, the notification text/ids and the last-five-lines store, AA-05's bot cache,
widget targets, shortcut labels and deep-link fragments, AA-06's share policy and
staged-share expiry, Device Access pairing/routing, and self-updater policy/hash/identity checks.
There is no emulator on homelab (no KVM), so `assemble`, `lint`, `guardFoss`, plus these unit
tests are the gate.

## Device Access (Levels 1–4) and pairing

Every unified BokyBot APK includes full Device Access (Levels 1–4):

- **Level 1**: SAF workspace/file access (`READ_ONLY` / scoped folders).
- **Level 2**: All-files management (`MANAGE_EXTERNAL_STORAGE`) where granted.
- **Level 3**: Shizuku privileged shell / inspection (`IShizukuShellService`).
- **Level 4**: Accessibility UI observation & assisted automation (`BokyAccessibilityService`).

When Device Access asks for fresh authentication, **Sign in with passkey** opens the Hub's
passkey prompt in a Custom Tab. Returning to BokyBot resumes the same enrollment. The app
encrypts the pending enrollment key with Android Keystore so it can also resume after
process recreation. Pairing alone leaves the selected access level and foreground service
under the user's control.

**Open approval page** opens the original request on the configured Hub with the user and
check codes prefilled. Approve with the same Hub account and return to BokyBot to collect the
certificate. **Retry pairing** uses the pending request while it is valid.

## Notifications (Built-in background Hub + optional UnifiedPush / FCM)

Each Hub can receive notifications in two complementary ways:

- **Built-in background Hub connection** (`HubConnectionService` + `HubWatchdogJobService`):
  maintains a persistent WebSocket to the active Hub when enabled in Settings, automatically
  resumes/reconciles on foregrounding, schedules a watchdog job if swiped away (`onTaskRemoved`),
  and delivers real-time messages, approvals, routines, `browser.help`, and `desktop.help`
  notifications with zero external push server required. Updates status notifications in place
  without redundant foreground service restarts.
- **Optional UnifiedPush / Embedded FCM**: each Hub is one UnifiedPush *instance* keyed by Hub
  ID with its own endpoint, Web Push keys and subscription, and removing one Hub unregisters only
  it. When GMS is available, the embedded Apache-2.0 FCM distributor can deliver wake-ups automatically;
  otherwise external distributors (such as ntfy) are detected automatically, or `push.register` answers
  `{"type":"push.error","reason":"no_distributor"}` while built-in background notifications remain
  available.

`push.register` first asks for the notification permission on API 33+ (a refusal answers
`permission_denied`), then registers with the Hub's VAPID key from `push.config` and answers
`{"type":"push.endpoint", endpoint, keys:{p256dh, auth}}`. The page sends that to the Hub's
`push.subscribe` itself. The connector generates the device's key pair and decrypts the RFC
8291 envelope, so the distributor and the push service see only ciphertext; the Hub's session
is never involved.

A preview shows the bot's name and the cleaned 160-character line as one `MessagingStyle`
notification per conversation, on the *Messages* channel. An approval goes to the
high-importance *Approvals* channel as "<bot> needs approval: …", a routine to *Routines*, and
a bot's proactive note to *Messages*. A v0 wake-up, a payload this build cannot parse, or a
Hub without AA-03's preview change shows the content-free "New activity in <Hub>" notice on
*Activity*. Notifications for the conversation currently visible in the resumed activity are suppressed;
other conversations can notify even while the app is open. Tapping opens the conversation (or the Hub page); the last five lines per
conversation are kept so appends read as a thread, and cleared when that conversation is
opened from a notification. Removing a Hub unregisters its instance and cancels its
notifications.

### Native local delivery, reconnect recovery & self-updates

- **App notifications** requests Android 13+ `POST_NOTIFICATIONS` independently of a push
  distributor, once after the first Hub is opened. Its Settings switch gates local, background
  Hub, and push alerts; Android notification settings remain available after denial or revocation.
- While the active Hub's WebSocket is connected (foreground or via `HubConnectionService`),
  committed `run.finished` events announce bot replies and completed/failed tasks; final
  assistant messages without a run, pending approvals, pending secret requests, and waiting
  `browser.help` / `desktop.help` prompts also notify. Intermediate replies, delegated helpers
  without an answer, cached snapshots and subscribe replay stay quiet. Notification text never
  includes raw approval arguments, secret labels/purposes, or provider error messages.
- **Built-in Self-Updater (`About & Updates`)** checks `/install/android.json` on the active Hub,
  compares `versionCode`, optionally pre-downloads updates on unmetered Wi-Fi, verifies the full
  SHA-256 digest, byte size, and `dev.bokybot.app` package identity before caching under
  `cacheDir/updates/`, prompts cleanly for `REQUEST_INSTALL_PACKAGES` if needed (resuming
  automatically on return), and launches the system package installer via `FileProvider`.
- Both delivery paths use one renderer and bounded persistent receipts (512 keys per Hub).
  The Hub includes an optional `notificationId` in encrypted preview/summary payloads, based
  on the committed run/message/approval/secret ID. Opening a conversation clears its displayed
  notification and transcript, while retaining receipts so a delayed push cannot re-alert for
  something already seen.
- Default-network callbacks wake recovery only when connectivity becomes validated after a
  loss/unvalidated interval or a handover. Signal/bandwidth changes stay quiet. A continuous
  1.8-second grace period across reconnect, authentication and sync hides brief recovery
  banners, with Retry shown if recovery stalls.

Validation is recorded in `docs/implementation/android-notifications-reconnect.md`. Every
Gradle invocation on Hilda must hold `/tmp/bokybot-gradle.lock`, including tests and releases:

```sh
flock -w 600 /tmp/bokybot-gradle.lock env JAVA_HOME="$HOME/.local/jdk-17" ANDROID_HOME="$HOME/Android/Sdk" apps/android/gradlew -p apps/android testDebugUnitTest guardFoss assembleDebug lintDebug --no-daemon --no-configuration-cache
```

## WebView shell, Phone Controls and the shared session

Since 0.7.4 the app is a lean **Hub WebView shell** again: chats, wiki, tasks, usage, settings,
approvals and every other Hub feature are the Hub's live web UI (`web/HubWebViewHost.kt`), so a
Hub update needs no new APK. Native Compose is kept only for first-run onboarding, the offline
screen (Retry / Phone controls / Switch Hub) and **Phone Controls** (`ui/phone/`): Hub address,
switcher, reconnect and sign out (which also clears the page's storage and any waiting share); phone notification permission, the background connection,
battery optimisation and Android's notification settings; the Device Access levels 1–4
(`DeviceAccessSection`); and About & Updates. Notification *categories* are managed in the Hub's
own Settings page and synced through `push.preferences.get` / `push.preferences.changed`.

The page opens Phone Controls with `window.BokyAndroid.openPhoneControls()` (a document-start
script, top frame of the Hub origin only, that posts `{"type":"phoneControls.open"}`); the
`hello` reply lists `phoneControls` among its features. The node service and the updater open
it with `EXTRA_OPEN_SETTINGS` / `EXTRA_OPEN_PHONE_CONTROLS`.

**Sign in once.** The Hub accepts the same token as the `boky_session` cookie and as a Bearer /
`client.auth` session, and `web/WebViewSessionSync.kt` keeps the two carriers in step: a native
token (an upgrade from the Compose build or a PKCE Custom Tab sign-in) is written into the
WebView cookie jar before the page loads; a sign-in inside the page is copied into the encrypted
secret store when the page settles (and on resume, pause and a 4 s poll while in front) so the
background connection, the phone node and the updater start; a cookie seen earlier and now gone
after a *clean* same-origin load is a sign-out and clears the native token. A token the Hub
refused is remembered by SHA-256 digest only and never copied in again. Native Sign out calls
`/api/auth/logout` with the Bearer token, clears the token and expires the cookie
(`Max-Age=0`) before reloading. Neither cookie values nor tokens are ever logged.

**Hub identity before credentials.** For a Hub whose identity key is already pinned, every
WebView load waits for `HubIdentityProbe` (a `client.hello` over `/ws/client`, no cookie, no
`client.auth`): only the pinned key lets the page load and the cookie be injected. Another key
shows a "new identity key" screen (Phone Controls to review and trust it, or Switch Hub); an
unreachable Hub shows the offline screen. A key change the background connection sees unloads
the page the same way.

**One Hub per host name.** The WebView's single cookie jar shares cookies across the ports of a
host (RFC 6265 §8.5), so a second Hub on an already used host name (any port) is refused, and
on every Hub switch the outgoing Hub's `boky_session` is removed from the jar (its next load
re-injects the native token). Sign-out detection never acts before a load, never on an
unreadable or malformed cookie, and a signed-out token is never adopted back from the jar.

**`/desktop` stays out of the privileged frame.** The Hub's proxied desktop boxes under
`/desktop/` run with a relaxed CSP, so a top-level navigation there opens in a Custom Tab, and
bridge messages are refused while the top frame shows that path.

Phone Controls is also a static launcher shortcut (long-press the app icon), so it stays
reachable when a Hub page misbehaves.

Picked JPEGs that lack their `FF D9` end marker are repaired before the page gets them
(`web/FileUploadNormalizerHelper.kt`, at most 32 MiB read; repaired copies in
`cacheDir/normalized-uploads/`, served through the app's FileProvider and deleted after an hour).
The repair is lossless first (`JpegInspector.repairLossless`: trailers after `FF D9` are cut,
a missing `FF D9` is appended); only a JPEG whose structure cannot be followed is decoded and
re-encoded with `BitmapFactory`. The page repeats the same lossless repair
(`packages/client` `repairJpegLossless`) and never uploads a canvas re-encode whose draw did
not provably paint, so older app versions are covered by the Hub's web bundle alone.
The native Compose build's Room/JSON chat caches are deleted on first start.

## Widget and shortcuts

**The favourite-bot widget.** A widget shows one bot: its avatar, its name and its Hub. It
resizes from one cell (the avatar alone) to a wide row, and a tap opens that bot's chat in
the Hub that is already signed in.

Add it one of two ways:

- from the app: a bot's menu has **Add to home screen**, which asks the launcher's pin
  dialog for that bot (the page's `widget.pin` bridge message, AA-02);
- from the launcher's widget picker: **BokyBot → Favourite bot**. The configure activity
  lists every bot the app has cached, grouped by Hub. If no Hub has loaded its bots yet it
  says so and offers the Hub list; open the Hub once, then add the widget.

A widget whose bot or Hub is gone — the Hub was removed, or its page stopped sending that
bot — says "Bot not found — tap to choose" and opens the configure activity on a tap.

**Launcher shortcuts.** Long-press the app icon for the four bots of the Hub you last had
open, in the order its page sent them. Each one opens that bot's chat; removing the Hub
removes its shortcuts.

The bots are cached from the page's `bots` message: id, name ≤ 80 characters and an optional
96 px PNG avatar (the PNG's own header must say ≤ 256 px a side, and the bytes are capped at
48 KiB). They live in the app's private prefs and `filesDir/avatars/<hub>/<bot>.png`; the
avatar is decoded with a bounded sample and drawn as a circle, so a widget never decodes a
full-size image.

## Sharing into the app

BokyBot is a share target for text and files (`ACTION_SEND` and `ACTION_SEND_MULTIPLE`, any
MIME type), so a link, a photo or a document goes to a Hub from the share sheet. With one Hub
the app opens it straight away; with several, a dialog lists the Hub name and origin and a
cancel drops the share. With no Hub it says "Add a Hub first, then share again" and opens the
Hub list.

The share is **staged, not sent**: the text goes into the chat composer and the files into
the attachment tray, and the person still presses Send. The page says `share.ready` once it
is signed in with the chat mounted (again after every page load), and the app then posts
`{"type":"share", text?, files:[{name, mime, dataBase64}]}`; a page that reloads before the
hand-off must say `share.ready` again.

The caps: the first **10 files**, **20 MiB** each and **24 MiB** in total (the base64 message
then stays under the bridge's 32 MiB); text is capped at 8000 characters and the subject is
put before it as a title line. A file over a cap is skipped with "Skipped 2 files: too large"
and a share over ten files with "Only the first 10 files were shared". A file is copied into
`cacheDir/share/<random>/<n>` under a numeric name, with the display name and MIME type kept
as labels only; the declared size is a hint and the caps are enforced again by counting bytes
while copying. A progress dialog appears if the copy takes more than 300 ms.

The staged share waits in an app-scoped holder, at most one per Hub. A newer share replaces
the older one and deletes its files; removing the Hub drops its share; and a share no page
takes within 10 minutes is deleted. The Hub is opened with a boolean extra only — the bytes
never travel in an intent, which Binder caps at 1 MiB.

## Security choices

- **The WebView loads only its Hub's origin.** A same-origin link stays in the page, another
  `http(s)` link opens in the system browser, `bokybot://auth` is handled internally, and
  every other scheme (`intent:`, `javascript:`, `file:`, `content:`, `data:`) is refused. A
  main-frame navigation to another origin is also stopped in `onPageStarted`, for redirects.
- **The bridge is origin-scoped.** `BokyAndroid` is registered with the one Hub origin as
  its allowlist, and the listener re-checks `sourceOrigin`, `isMainFrame`, the message size
  and every field. A message from another frame is ignored; a malformed one gets no reply.
- **Downloads only from the Hub.** A download URL must be the same origin, and its redirects are
  followed by the app's own downloader rather than `DownloadManager`: each hop is resolved and checked
  against the Hub's origin, and the session cookie is attached only after that check, so a redirect
  cannot carry it to another site. The file name is stripped of separators and controls before it lands
  in Downloads, the size is capped at 512 MiB, and progress and the finished file are shown on a
  low-importance *Downloads* notification (API 33+ asks for notification permission on the first
  download; the file is saved either way).
- **The microphone is the Hub's, after the Android permission.** Only
  `RESOURCE_AUDIO_CAPTURE`, only from the Hub's origin, and only when `RECORD_AUDIO` is
  granted; every other WebView permission request is denied.
- **No cleartext.** `usesCleartextTraffic="false"`; the debug source set adds a network
  security config that permits cleartext for `localhost`, `127.0.0.1` and `10.0.2.2` only,
  matching the three loopback names `HubUrl` accepts when `BuildConfig.DEBUG` is on.
- **Backup off**, WebView debugging on only in debug builds, file access off (content access
  on only so the page can read what the file chooser returns),
  mixed content never allowed, third-party cookies off, algorithmic darkening off (the UI
  has its own theme).
- **Passkey sign-in** opens `/app/login` in a Custom Tab (state + PKCE S256), takes the
  `bokybot://auth?code=…&state=…` callback only when the state matches, exchanges the code
  over HTTPS with no redirects, and writes `boky_session` into the WebView's cookie jar. The
  code and the token are never logged or sent to the page.
- **Push text is untrusted twice over.** The connector decrypts the RFC 8291 envelope, and the
  app then checks the plaintext's size (2 KiB), JSON depth, version, ids and lengths, and
  strips controls, `Cf`, bidi characters and variation-selector runs again. Anything that does
  not validate is shown as the content-free notice, never as text from the payload. A
  notification carries only the bot's name and a 160-character line; the Hub's session is not
  involved.

- **The widget's pin callback is the one mutable PendingIntent.** `requestPinAppWidget` needs
  `FLAG_MUTABLE` so the system can add the new widget's id; it targets an explicit,
  non-exported receiver of ours, so no other app can supply that id or receive the callback.
  Every other PendingIntent in the app is `FLAG_IMMUTABLE`.
- **Widget taps and shortcuts open a checked fragment.** Only `chats&bot=<id>` and
  `chats&conversation=<id>` are accepted (the two forms the design defines), the ids must be
  Hub-shaped, and the widget draws only bots from the Hub's own cache. The configure activity
  accepts an incoming widget id only when it is one of this app's widgets.
- **Bot avatars are validated twice.** The bridge checks the base64 PNG signature and the
  48 KiB cap; the cache reads the PNG's IHDR and refuses an image whose header is over 256 px
  a side, keeping the bot without an avatar. Files land under `filesDir/avatars` only, with
  ids that are pattern-checked and asserted free of separators.
- **A share is read only from another app's provider.** The share target opens no URI it was
  handed blindly: the scheme must be `content` (so `file://` and every other scheme are
  refused), the URI must name an authority, and that authority must not be one of this app's
  own providers (the download FileProvider included), so a sender cannot make the app read
  its private files. The display name never becomes a path — staged files are numbered — and
  the MIME type is accepted only when it is one, lowercased and capped; anything else is
  `application/octet-stream`. Nothing about a share (URI, name or bytes) is logged.

## Not done yet

- AA-02 is the UI side of the bridge, AA-07 the device check and a downloadable APK.
- The Hub needs AA-03 for previews; without it, every push is content-free.
