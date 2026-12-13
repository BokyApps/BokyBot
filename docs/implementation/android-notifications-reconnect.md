# Android FOSS notifications and reconnect recovery

Branch: `fix/android-notifications-and-reconnect`, based on `staging/live-test`.

## Findings and decisions

- `HubRpcClient` treated a normal `withTimeout` backoff expiry as coroutine cancellation,
  stopping automatic reconnect after attempt 1. Handshake request timeouts could stop the
  loop for the same reason. Backoff now uses `withTimeoutOrNull`, and request timeouts retry.
- `NetworkMonitor` previously woke both the client and device node on every validated
  capabilities update. It now wakes once on each transition to a usable default network,
  including the first connection after offline launch. Duplicate bandwidth/signal updates and
  late callbacks for the old default are ignored. Healthy client sockets survive these wakes.
- There is no `ProcessLifecycleOwner` observer in the native client. Activity resume wakes
  existing recovery without replacing a healthy socket. Manual Retry can close a stalled
  connection. Transient connect/auth/sync/retry banners have one continuous 1.8-second grace
  period; Retry is available in every visible recovery branch.
- The existing Android 13 permission request was only reached through UnifiedPush
  registration. The app now asks once after opening its first Hub, with an independent
  App notifications switch and an Android notification settings link. A second switch reports
  distributor availability and controls per-Hub background push.
- The active Hub's live WebSocket now feeds the existing Android notification renderer for
  bot replies, pending approvals, secret requests, and completed/failed tasks. Replay and cached
  snapshots stay quiet. Intermediate final messages in a run and unanswered delegated helpers
  stay quiet. Opening one conversation suppresses that conversation, rather than the whole Hub.
- One app-scoped renderer and bounded persistent receipts deduplicate local and push delivery.
  Hub preview/summary payloads gain an optional stable `notificationId` based on entity IDs.
  Older deployed Hubs use a compatibility alias from event timestamp, kind, and conversation.
  Task approval routing and successful routine-task kind match the existing Hub previews.
  Distinct IDs with identical timestamps stay distinct after the Hub update; old payloads may
  coalesce same-kind events committed in the same millisecond.
- Notification text omits raw approval arguments, secret labels/purposes and raw provider
  errors. FOSS gains no dependencies. Local notifications require a living process/socket;
  reliable delivery after suspension/disconnection/process death still requires UnifiedPush.

Live diagnostics on 2026-12-13 showed repeated client authentications, but no detailed close
reasons in the available Hub log. Caddy uses plain reverse proxying with `flush_interval -1`
and no custom idle timeout. Hub WS idle timeout is 120 seconds, with application heartbeats
advertised at 30 seconds; the Android client already answers Hub pings and sends its own.
No speculative proxy/heartbeat configuration changes were made.

## Validation and handoff

- Hub push suite: **77 passed**, including exact stable IDs in run, approval, secret, task and
  summary payloads; content-free subscriptions stay content-free.
- TypeScript `tsc --noEmit`: passed.
- Android FOSS unit tests: **326 passed**, 48 suites, no failures/errors/skips. FOSS dependency
  guard passed for debug and release dependency closures.
  The initial combined validation reached debug/release Kotlin compilation, but a missing
  `currentTime` import in new tests failed test compilation. Fixed. That invocation was stopped
  after host pressure caused repeated tool-runtime failures; the retry uses one Gradle worker,
  sequential tasks and in-process Kotlin compilation, while holding the required flock.
- Release assembly and lint were **not completed**. The first queued release/lint-only
  invocation timed out waiting for the shared lock; the requeued invocation was canceled
  while still waiting, with no Gradle child started. No other checkout's build was interrupted.
  Run the locked command below when the shared builder is available. Production/debug Kotlin
  compilation and all unit tests passed, but no final release APK is claimed as verified.
- Independent read-only review completed. Its three findings were fixed in one round:
  old-Hub task routing/kind dedup, offline-launch restoration, and Retry during stalled sync.
  Regression tests cover routing and both delivery orders, capability noise/restoration,
  repeated backoff expiry, handshake timeout and live events preceding subscribe response.
- ADB reported no devices/emulators. Release install/launch and real Android permission,
  notification sound/tap and distributor checks require a connected device.
- No merge, deployment, or Hub restart performed.

Device follow-up: install the FOSS release using the established signing process; allow App
notifications; receive a bot reply while viewing another conversation and while backgrounded;
verify approvals, secrets and task results; then enable ntfy/UnifiedPush and verify one alert
when both paths deliver. Deny/revoke permission and use the Android settings link to re-enable.
Switch Wi-Fi/mobile, disconnect/reconnect, and check that recovery completes without a brief
banner while a prolonged recovery offers Retry.

Remaining optional build validation (from repository root):

```sh
flock -w 600 /tmp/bokybot-gradle.lock env JAVA_HOME="$HOME/.local/jdk-17" ANDROID_HOME="$HOME/Android/Sdk" apps/android/gradlew -p apps/android assembleFossRelease lintFossDebug --no-daemon --no-configuration-cache --max-workers=1 -Dorg.gradle.parallel=false -Pkotlin.compiler.execution.strategy=in-process
```

All Gradle invocations started by this task have finished or were canceled; no queued Gradle work
remains from this thread. The required Android/Hub tests and FOSS guard passed. Use a fresh
thread for the next feature after integrating this focused fix; device validation can continue
from the steps above.
