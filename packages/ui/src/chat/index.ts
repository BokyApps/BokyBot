/**
 * The chat view's public surface, re-exported from `chat/` (RF-16, RF-18).
 *
 * The implementation was decomposed into `packages/ui/src/chat/`: the pure helpers
 * (`messages.ts`, `composer-helpers.ts`, `mentions.ts`, `activity.ts`, `brain-label.ts`),
 * the columns (`BotList.tsx`, `ConversationPane.tsx` and its rows and cards), the
 * `Composer`, and the view itself (`chat/ChatView.tsx`). It began life as the root
 * `ChatView.tsx` shim; RF-18 moved it here as `chat/index.ts`, so it remains the single
 * import path for `App.tsx`, the visual proof and the tests.
 */

export {
  ACTIVE_TASKS_HOVER_CLOSE_DELAY_MS,
  type ActiveBotTaskItem,
  type ActiveTaskDotTone,
  type ActiveTaskHealth,
  ActiveTasksPill,
  type ActiveTasksPillProps,
  type ActiveTasksPillSummary,
  ActiveTasksPopoverPanel,
  type ActiveTasksPopoverPanelProps,
  activeTaskItemHealth,
  type BotActiveTaskBadge,
  botTaskBadgeLabel,
  classifyTaskHealth,
  computeSidebarTasksPopoverPosition,
  dotToneForTaskHealth,
  formatBotTaskBadgeCount,
  type RectLike,
  type SelectActiveBotTasksParams,
  type SelectActiveTasksByBotParams,
  SidebarActiveTasksPopover,
  type SidebarActiveTasksPopoverProps,
  type SidebarTasksPopoverPlacement,
  type SidebarTasksPopoverPosition,
  selectActiveBotTasks,
  selectActiveTasksByBot,
  summarizeActiveTasksPill,
  summarizeBotTaskBadges,
} from "./ActiveTasksPill.tsx";
export type { Activity } from "./activity.ts";
export {
  avatarState,
  botLiveConversations,
  dominantState,
  failedSinceSuccess,
  latestBotConversation,
  previewText,
  runErrorHint,
  touchedDeviceIds,
} from "./activity.ts";
export type {
  BrainLabelLookup,
  BrainSourceProvider,
} from "./brain-label.ts";
export {
  brainLabel,
  formatModelWithEffort,
  providerSource,
  type RunModelInfo,
  runModelInfo,
} from "./brain-label.ts";
export {
  ChatDesktopControl,
  type ChatDesktopControlProps,
} from "./ChatDesktopControl.tsx";
export { BOTS_COLUMN, ChatView } from "./ChatView.tsx";
export { ContextDivider } from "./ContextDivider.tsx";
export type { KeyVerdict } from "./composer-helpers.ts";
export {
  composerHeight,
  composerSubmit,
  draftAfterSend,
  keyVerdict,
  textToSend,
} from "./composer-helpers.ts";
export {
  DESKTOP_NO_RUNTIME_TEXT,
  DESKTOP_STATE_LABEL,
  DESKTOP_UNSUPPORTED_TEXT,
  type DesktopTarget,
  type DesktopTargetStatus,
  type DesktopTargetsSummary,
  desktopStateText,
  eligibleDesktopDevices,
  FIRST_PULL_NOTE,
  selectBotDesktopTargets,
  summarizeDesktopTargets,
} from "./desktop-control.ts";
export {
  completeMention,
  findMentions,
  mentionCandidates,
  mentionQuery,
  mentionSlug,
  normalizeMention,
} from "./mentions.ts";
export {
  isBoundaryMessage,
  isVisibleMessage,
  visibleMessages,
} from "./messages.ts";
export type { ReplyTarget } from "./reply.ts";
export {
  dampSwipeOffset,
  isInsideHorizontalScroller,
  replySenderLabel,
  replySnippet,
  resolveMessageReply,
  toReplyTarget,
} from "./reply.ts";
export type { DayDivider, TimestampFormatOptions } from "./timestamp.ts";
export {
  formatMessageDayLabel,
  formatMessageFullTimestamp,
  formatMessageTime,
  localDayKey,
  messageDayLabels,
} from "./timestamp.ts";
export type {
  ChatViewProps,
  ComposerSeed,
  ComposerSeedFile,
} from "./types.ts";
