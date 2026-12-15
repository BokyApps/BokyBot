# Android client (U-21)

> **⛔ Freeze notice (`RF-06`).** `apps/mobile` — the Capacitor client — is **frozen**: no new features. It is
> slated for retirement in **`AA-08`** once the native `apps/android` app completes **`AA-07`** real-device
> sign-off. Target window: within two weeks, by **2026-12-06**.
>
> - Fast TypeScript typechecking stays on: root `tsc --noEmit` (part of `bun run check`) covers this package,
>   so it cannot silently rot.
> - Slow Capacitor/Gradle APK builds stay on demand: `bun run --cwd apps/mobile android:check`.
> - Unfreezing or modifying `apps/mobile` requires a green `bun run --cwd apps/mobile android:check`.

The Capacitor shell packages the mobile screen and `@bokybot/client`. It is a client only;
there is no node, background socket or model credential on the phone. Use an HTTPS Hub.
The browser build remains available at the Hub's `/app/` URL.

```sh
bun install --frozen-lockfile
bun run --cwd apps/mobile android:check
```

This needs JDK 21, Android SDK 36 and Build Tools 35. `android:check` builds the web bundle,
syncs Capacitor, builds both debug APKs and runs the native URL validation tests.
`android/app/build/outputs/apk/{foss,play}/debug/` contains the APKs. Release signing and
publication remain D-12/D-13; a debug APK is not a signed project release.

- Sign in opens a browser Custom Tab on the entered Hub. Passkeys belong to that Hub's
  domain. Each login has fresh state and a PKCE S256 verifier; the callback contains only a
  single-use code. Intercepting that code does not permit its exchange without the verifier.
- Session tokens are scoped to the Hub and encrypted with an Android Keystore AES-GCM key.
  The Hub key pin uses the same store. Backup, cleartext traffic and WebView debugging are
  disabled; the window uses `FLAG_SECURE`. A changed Hub key fails before session auth.
- Android's share sheet accepts text/plain. A cold-start or running-app share and a
  `bokybot://chat?text=...` link only prefill a bounded, cleaned draft. Press Send to submit.
- Voice requests microphone permission, records for up to 30 seconds, and uploads at most
  512 KiB to the Hub's existing authenticated transcription route. The transcript goes to
  the selected conversation. The Hub needs a voice-capable provider.
- Enable notifications requests permission and selects a UnifiedPush distributor. The
  `foss` flavor requires an installed distributor; `play` also includes the open-source
  embedded FCM fallback, which uses Play Services on the device without Firebase credentials
  or a project relay. A wake-up displays fixed, content-free text and opens the app. Resume
  reconnects and replays events. Sign-out unregisters the native endpoint.

- **Settings** opens a full-screen drawer with the Web Settings sections: Account & Profile,
  Notifications, Bots, Brains & Providers, Devices, Secret Vault, Connectors (External Bot
  Bridge, MCP servers, Git accounts, Composio, mail and calendars), Memory & Registry, People
  and Advanced. Brains & Providers, People and Advanced are the owner's only, as on the web.
  Sections use the client's RPCs over the socket; account and people use the Hub's
  `/api/auth/*` routes with the browser cookie, or the session token as
  `Authorization: Bearer` on a device. A sensitive change asks for the password (step-up)
  and retries. A revealed vault value hides after 30 seconds; a bridge token, webhook secret,
  invite link or TOTP key is shown once and goes when dismissed or when Settings closes.
  Everything is built with `textContent`, never parsed HTML. On the Capacitor build, the
  native transport (`MobileTransport.java`) still allows only `/api/auth/app/exchange` and
  `/api/voice/transcribe` over HTTP, so the account, people and step-up calls answer
  "could not be reached" there until that allowlist (POST-only today) is widened and
  re-verified with `android:check`; the socket-backed sections work on both builds.

Native dependencies are limited to the UnifiedPush connector (registration, Web Push keys,
decryption and distributor identity checks), its play-only embedded FCM distributor, and
OkHttp (TLS WebSockets, absent from Android's Java standard library). The native transport
only permits the client socket and the two required HTTP routes, rejects redirects and
bounds bodies. It needs no added Hub browser origins. OkHttp 5.3.2 supports this SDK 36
project; newer Android variants require SDK 37. The root `uuid: 11.1.1` override patches GHSA-w5hq-g745-h8pq in the
Capacitor CLI → xcode dependency while preserving its CommonJS `v4()` API.
The connector and embedded distributor
are documented at <https://unifiedpush.org/kdoc/>.

Every FOSS debug/release build resolves its full runtime dependency graph, then runs
`guard-foss.ts`. Unresolved dependencies fail closed. The guard also refuses the embedded
FCM fallback in FOSS. `.github/workflows/mobile.yml` runs the same native check. The guard
is the existing denylist; D-13 owns the complete license allowlist.

Device checks: install each APK, sign in with a real passkey, restart and restore the
session, share text with the app cold and warm, record a voice note, background the app
and receive a Hub wake-up through each distributor, tap it and observe replay, then sign
out and verify no more notifications arrive. These require a suitable Android device or
emulator and are separate from the host tests.
