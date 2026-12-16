# Task approvals in bot chats on Android

Branch: `feat/mirror-task-approvals-in-bot-chat`, based on `feat/bokybot-ux-overhaul-staging`.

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
- Approving: one decision in flight per approval (`ApprovalRespondGuard`). When the Hub asks
  for a recent sign-in, the existing step-up prompt is bound to that one approval. The
  decision is resent once only if the active Hub is the same and the approval is still pending
  for the same call (`argsHash`).
