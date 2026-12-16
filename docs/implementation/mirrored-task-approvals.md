# Task approvals in bot chats on Android

Branch `feat/mirror-task-approvals-in-bot-chat` includes `staging/live-test` at `1087396`.

## Scope

The Hub website (desktop and mobile browser) already shows background-task approval cards in
the bot chat. Only the Android app lacked them. The website (`packages/client` +
`packages/ui`) is the reference and is unchanged; Android now matches it. No Hub or protocol
change was needed: Android's state already has `tasks`, `conversations` and `approvals`.

## Routing (Android `HubSelectors`, mirrors `packages/client/src/store.ts`)

- `taskRouting` / `taskTargetConversationId` = the website's
  `selectTaskTargetConversationId`: a task's cards go to its live, unarchived, non-task source
  chat (`sourceConversationId`); otherwise to its assigned bot's (`task.botId`) active main chat
  (oldest live, non-task `main`); otherwise the task is unattached and shows in that bot's
  draft chat.
- `chatPendingApprovalsFor` = the website's `selectChatApprovals`, pending only: a chat's own
  approvals plus the pending, non-OQ-01 approvals of tasks routed to it, oldest first
  (`createdAt`, then `id`), each once. A task's own thread shows only its own approvals.
  Resolving an approval (`approval.resolved`) removes it from every chat at once; every card
  answers the same `approval.id`.
- A topic's own approvals stay in that topic, as on the website.

## Android surfaces

- `ApprovalCard` shows a `From task: <title>` chip on a routed card (the website's
  "Background task" frame). Tapping it opens the task thread, pushed on top of the current
  chat so Back returns to it.
- Chats list: `ApprovalBadgeIndex` is built once per state from exactly the visible cards. It
  drives the `n approvals` pills on bot groups, the single-bot main card and topic rows, the
  dot on bot chips, and bot ordering (a bot with a new card rises).
- Each approval allows one in-flight decision. The tap captures the Hub client before any
  destructive-action confirmation. Before sending, Android checks that the client is still
  active and the same approval is pending with the same `argsHash`. Normal responses go
  straight to the Hub. Only an explicit `REAUTH_REQUIRED` opens the compatibility prompt,
  with one retry subject to the same checks.

## Integration checks

The source chip has its own composable above the tool header. The three-mode branch can
render its Boss warning after the arguments and before the decision buttons on both cards.
Both views receive the original approval object.

On Hilda, run `./gradlew testDebugUnitTest lintDebug guardFoss assembleDebug` in
`apps/android` and check the four FOSS components in the APK manifest. For a device check,
open a mirrored card's source, press Back, then answer in the chat. Both cards and the badge
should clear on the same resolution event.
