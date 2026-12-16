# Mirrored task approvals in a bot's main chat

Branch: `feat/mirror-task-approvals-in-bot-chat`, based on `feat/bokybot-ux-overhaul-staging`.

## Rules (Web/Mobile `selectChatApprovals`, Android `HubSelectors.chatPendingApprovalsFor`)

- One source of truth: an approval is keyed by `approval.id`; every view lists it once and
  answering it anywhere resolves that same id. A non-pending approval never mirrors.
- A **task thread** shows only its own approvals. It never mirrors another task.
- A bot's **main chat** (or its draft, with no conversation yet) shows its own approvals plus
  the pending, non-OQ-01 approvals of:
  - every task assigned to the bot (`task.botId`). A handed-off task follows its new bot,
    even when its thread still carries the old bot's `botId`;
  - tasks started from this chat (`sourceConversationId`);
  - the bot's other live, unarchived non-main threads (topics, and task threads whose `Task`
    record has not synced yet);
  - runs of the bot whose conversation has not synced yet (`runs[approval.runId].botId`).
- A **topic** shows its own approvals plus those of tasks started from it.
- OQ-01 cross-user approvals (`deciderId` set and not the run's user) never mirror. They stay
  in the shared-device "Needs you" surface.
- `selectTaskTargetConversationId` (one primary target, for notifications and unread dots) is
  unchanged. Mirroring adds the assigned bot's main chat on top of it.

## Surfaces

- Web: mirrored cards keep the task frame (`Background task`, title, assigned bot,
  `Open task →`). A card from a thread with no task record gets a `From thread: <title>`
  frame (`From task` when untitled or unknown) with `Open thread →`.
- Web bot list: `conversationActivity` marks the owning bot's main chat as asking, so the row
  shows the review state even when the task's primary target is another bot's topic.
- Android: `ApprovalCard` shows a `From task: …` / `From thread: …` chip that opens the source
  thread. The chats list shows `n approvals` pills on bot groups, the single-bot main card and
  topic rows, plus a dot on bot chips. A bot with a new pending approval rises in
  `botChatGroups`.
- Android "Allow always" that needs a recent sign-in now opens the existing step-up prompt and
  retries the same decision once, instead of only showing a message.
