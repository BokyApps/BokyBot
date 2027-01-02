/**
 * The chat view's public surface (U-03), extracted from `ChatView.tsx` (RF-16): the
 * props the container (`ChatTab` in `App.tsx`) passes, and the composer seed the visual
 * proof uses. The view stays presentational — data and the send function come in as
 * props, so it renders and tests without a Hub.
 */
import type { HubClient, ScreenSessionGrant } from "@bokybot/client";
import type {
  Approval,
  ApprovalScope,
  Attachment,
  Bot,
  BotBrain,
  BrowserHelp,
  Conversation,
  DesktopBoxId,
  DesktopDeviceView,
  DesktopHelp,
  Device,
  DeviceId,
  Message,
  ProviderView,
  Run,
  SecretQuarantine,
  SecretRequest,
  SecretUse,
  Task,
  TaskId,
  TraceStep,
  UserId,
} from "@bokybot/protocol";
import type { ReactNode } from "react";
import type { PendingChatShare } from "../android/android-share.ts";
import type { TopicInput } from "../bots/BotChats.tsx";
import type { BrainPickerClient } from "../brains/BrainPicker";
import type { SecretAnswer } from "../vault/SecretCard.tsx";
import type { ActiveBotTaskItem } from "./ActiveTasksPill.tsx";
import type { Activity } from "./activity.ts";
import type { ChatVoice } from "./ChatVoice.tsx";
import type { Upload } from "./ComposerAttachments.tsx";
import type {
  OpenDesktopBoxFn,
  OpenDesktopWindowFn,
} from "./DesktopLinkList.tsx";
import type { TraceView } from "./TracePanel.tsx";
import type { XPostEmbeds } from "./XPostCard.tsx";

/**
 * OB-48: one file the visual proof's still page starts the composer with. A real draft makes
 * its thumbnail from the local bytes; a page with no JavaScript needs a ready `url`.
 */
export interface ComposerSeedFile {
  name: string;
  mediaType: string;
  size: number;
  /** The thumbnail a still page loads (a data URL); real drafts use an object URL instead. */
  url: string;
}

/** OB-48: the text and files the composer starts with, for the visual proof. */
export interface ComposerSeed {
  text?: string;
  files?: readonly ComposerSeedFile[];
}

export interface ChatViewProps {
  /** Optional Hub client for subscribing to ephemeral live screen preview frames in TracePanel. */
  client?: Pick<HubClient, "watchScreenPreview"> | undefined;
  voice?: ChatVoice | undefined;
  conversations: readonly Conversation[];
  /**
   * The bots the caller can chat with (U-11), listed in the side column with their avatars
   * (U-12). Absent: the column lists conversations only.
   */
  bots?: readonly Bot[];
  /** The bot whose conversation is open, and how to switch. */
  activeBotId?: Bot["id"] | undefined;
  onSelectBot?: (botId: Bot["id"]) => void;
  /**
   * A bot the caller switched to that has no conversation yet (U-11): the pane opens on it
   * with the composer ready, and the first message starts the conversation. Ignored while a
   * conversation is `selected`.
   */
  starting?: Bot | undefined;
  /** What each conversation is doing, by conversation id: the avatars' states (U-12). */
  activity?: Readonly<Record<string, Activity>>;
  /** The unseen done run in the open chat, whose avatar plays one cycle (OB-U3). */
  doneAnimationRunId?: string | undefined;
  /** Marks the open chat's run seen after its done cycle. */
  onDoneAnimationComplete?: (runId: string) => void;
  /** DF-15: conversations with an answer another bot asked for, not opened yet. */
  unread?: Readonly<Record<string, true>>;
  /**
   * The clock the held-secret card reads (U-34). A function, read at this render rather than
   * frozen by a parent that doesn't re-render; defaults to `Date.now`.
   */
  clock?: (() => number) | undefined;
  /** The caller's own avatar key, beside their messages (U-12). */
  userAvatar?: string | undefined;
  /** The open conversation. Undefined shows the list (and the empty message pane on desktop). */
  selected: Conversation | undefined;
  messages: readonly Message[];
  onSelect: (conversationId: Conversation["id"] | undefined) => void;
  /**
   * Sends the composer's text to the selected conversation, with the upload ids of any files
   * attached (OB-48). `attachmentIds` is absent for a text-only message, so existing callers
   * that take the text alone keep working. `clientMessageId` is the idempotency key for this
   * logical send: a retry of the same text and files reuses it, so a lost answer never posts
   * twice (Sol, #461). Rejects when the send fails.
   */
  onSend: (
    text: string,
    attachmentIds?: readonly Attachment["id"][],
    clientMessageId?: string,
    replyToMessageId?: Message["id"],
  ) => Promise<void>;
  /**
   * OB-48: how a file in the chat box is uploaded. Defaults to the client's `uploadFile`;
   * tests pass their own so no Hub is needed.
   */
  upload?: Upload | undefined;
  /** OB-48: the text and files the composer starts with. Used by the visual proof. */
  initialComposer?: ComposerSeed | undefined;
  /** OB-61/OB-86: the phone's bot list starts open over the chat. Used by the visual proof. */
  initialChatsOpen?: boolean | undefined;
  /** OB-61: the New topical chat form starts open. Used by the visual proof. */
  initialTopicForm?: boolean | undefined;
  /** OB-70: the header's "…" menu starts open. Used by the visual proof. */
  initialMoreOpen?: boolean | undefined;
  /** OB-71: the bot column's width on first paint. Used by the visual proof. */
  initialBotsWidth?: number | undefined;
  /**
   * OB-86: saves a new order for the bot list, Boss first, after a hold-and-drag (or
   * Alt+↑/↓). Absent: the rows don't move.
   */
  onReorderBots?: ((botIds: Bot["id"][]) => void) | undefined;
  /** OB-86: how long a press holds before a row lifts. Tests pass a shorter one. */
  reorderHoldMs?: number | undefined;
  /**
   * OB-80: a standalone X post link in a **bot's** reply becomes a card. The app passes the
   * Hub loader and any seeded results (the proof); the chat adds the lightbox itself. Absent:
   * every link stays a link.
   */
  xPosts?: Omit<XPostEmbeds, "onOpenImage"> | undefined;
  /** Why the list may be stale, e.g. "Reconnecting". Shown above the list when set. */
  note?: string | undefined;
  /** The conversation's run in progress, if any. Drives the thought bubble (U-04). */
  activeRun?: Run | undefined;
  /** Live incremental reply text streaming for `activeRun` (from `run.text` live events). */
  liveText?: string | undefined;
  /** Optional extra controls rendered in the conversation header (extension slot). */
  headerExtras?: ReactNode | undefined;
  /** Optional accessory rendered inside the composer toolbar (extension slot). */
  composerAccessory?: ReactNode | undefined;
  /** The conversation's failed runs (F1): each says why under the message that started it. */
  failedRuns?: readonly Run[];
  /** The conversation's newest run: its reasoning level goes in the header (DF-12). */
  lastRun?: Run | undefined;
  /** The conversation's approvals, oldest first (U-14). Only pending ones show in the chat (OB-24). */
  approvals?: readonly Approval[];
  /**
   * Sends an approval decision with its scope. Present: the cards can be answered here.
   * RD-06 adds `self_entry` (a payment card's "I'll type it myself"), always `once`.
   */
  onApproval?:
    | ((
        approval: Approval,
        decision: "approve" | "deny" | "self_entry",
        scope: ApprovalScope,
      ) => Promise<void>)
    | undefined;
  /** The approval whose decision is in flight: its buttons wait, and only its. */
  busyApprovalId?: Approval["id"] | undefined;
  /** Why a card's last decision failed, already safe to show. */
  approvalError?: { id: Approval["id"]; message: string } | undefined;
  /** RA-25: the conversation's live screen-control grants, soonest to expire first. */
  screenSessions?: readonly ScreenSessionGrant[];
  /** Ends a grant; the Stop button calls it. Present: the notices offer Stop. */
  onEndScreenSession?:
    | ((session: ScreenSessionGrant) => Promise<void>)
    | undefined;
  /** The grant whose Stop is in flight. */
  busyScreenSessionKey?: string | undefined;
  /** Why a grant's last Stop failed, already safe to show. */
  screenSessionError?: { key: string; message: string } | undefined;
  /** RD-01: the browser handovers waiting for this chat's owner, oldest first. */
  browserHelps?: readonly BrowserHelp[];
  /** Opens the live view of a page the bot asked about. Present: the card offers it. */
  onTakeOver?: ((help: BrowserHelp) => void) | undefined;
  /** The handover whose live view is opening. */
  busyBrowserHelpId?: BrowserHelp["id"] | undefined;
  /** Why the last Take over failed, already safe to show. */
  browserHelpError?: { id: BrowserHelp["id"]; message: string } | undefined;
  /** RD-05: the desktop hand-offs waiting for this chat's owner, oldest first. */
  desktopHelps?: readonly DesktopHelp[];
  /** Opens the box the card names (the cookie mint is the container's). */
  onDesktopOpen?: ((help: DesktopHelp) => void) | undefined;
  /** The person is done with the box (Done, or the tab they opened closed). */
  onDesktopDone?: ((help: DesktopHelp) => void) | undefined;
  /** Which hand-off's box the container opened, so its card shows Done. */
  openedDesktopHelpId?: DesktopHelp["id"] | undefined;
  /** The hand-off whose open or Done is in flight. */
  busyDesktopHelpId?: DesktopHelp["id"] | undefined;
  /** Why the last open or Done failed, already safe to show. */
  desktopHelpError?: { id: DesktopHelp["id"]; message: string } | undefined;
  /** The conversation's secret requests, oldest first (U-33). */
  secretRequests?: readonly SecretRequest[];
  /** Sends a typed value or a card's values. An argument only, never kept (U-33, SV-04). */
  onSecretSubmit?:
    | ((request: SecretRequest, answer: SecretAnswer) => Promise<void>)
    | undefined;
  onSecretCancel?: ((request: SecretRequest) => Promise<void>) | undefined;
  /** The request whose answer is in flight. */
  busySecretId?: SecretRequest["id"] | undefined;
  /** Why a card's last answer failed, already safe to show. */
  secretError?: { id: SecretRequest["id"]; message: string } | undefined;
  /** The conversation's held secrets, oldest first (U-34). */
  quarantines?: readonly SecretQuarantine[];
  onQuarantineKeep?:
    | ((
        quarantine: SecretQuarantine,
        label: string,
        use: SecretUse,
      ) => Promise<void>)
    | undefined;
  onQuarantineDiscard?:
    | ((quarantine: SecretQuarantine) => Promise<void>)
    | undefined;
  /** The held secret whose Keep or Discard is in flight. */
  busyQuarantineId?: string | undefined;
  /** Why a held secret's last action failed, already safe to show. */
  quarantineError?: { id: string; message: string } | undefined;
  /** The devices, for the device chips in the trace panel. */
  devices?: readonly Device[];
  /** Live desktop box states by device id, for the persistent chat header Desktop controls. */
  desktops?: Readonly<Record<string, DesktopDeviceView>> | undefined;
  /** Starts a desktop box on an owned online device from the chat header. */
  onDesktopStart?: ((deviceId: DeviceId) => Promise<void>) | undefined;
  /** Turns off a running desktop box from the chat header. */
  onDesktopStop?:
    | ((deviceId: DeviceId, boxId: DesktopBoxId) => Promise<void>)
    | undefined;
  /** Refreshes one device's desktop box state from the Hub. */
  onDesktopRefresh?: ((deviceId: DeviceId) => Promise<void>) | undefined;
  /** Injectable cookie-mint helper for opening a desktop box from the chat header. */
  onDesktopOpenBox?: OpenDesktopBoxFn | undefined;
  /** Injectable `window.open` helper for tests. */
  openDesktopWindow?: OpenDesktopWindowFn | undefined;
  /** Opens the chat header's Desktop popover on first paint (for tests/proofs). */
  initialDesktopOpen?: boolean | undefined;
  /** Trace steps by run id, for the "which device answered" chips on replies. */
  stepsByRun?: Readonly<Record<string, readonly TraceStep[]>>;
  /** The run whose trace is open, if any. */
  trace?: TraceView | undefined;
  /** Opens the trace of a run, or closes it with undefined. */
  onOpenTrace?: (runId: string | undefined) => void;
  /** Stops the run whose trace is open (U-30). */
  onStopRun?: ((runId: string) => void) | undefined;
  /** The run whose stop is in flight. */
  stoppingRunId?: string | undefined;
  /** Why a stop failed, already safe to show. */
  stopError?: string | undefined;
  /** Opens Settings, where a model is picked (BUG-02). */
  onOpenSettings?: (() => void) | undefined;
  /**
   * OB-67: the providers the brain line names its source from. Absent, ChatView reads
   * `provider.list` through the brain client; a static render (the visual proof) passes it
   * because effects never run there.
   */
  providers?: readonly ProviderView[] | undefined;
  /**
   * OB-61: makes a topical chat for the bot (the column's or the header's "New topical
   * chat"). The result is opened by the container; a rejection is shown in the form.
   */
  onCreateTopic?:
    | ((
        botId: Bot["id"],
        input: TopicInput,
      ) => Promise<Conversation["id"] | undefined> | Promise<void>)
    | undefined;
  /** OB-61: renames a topical chat or changes when it expires. */
  onUpdateTopic?:
    | ((conversationId: Conversation["id"], input: TopicInput) => Promise<void>)
    | undefined;
  /**
   * OB-66: deletes a topical chat outright (the column's trash button, or the header's
   * Delete chat). The caller confirms first; the container opens the bot's main chat when
   * the deleted one was open.
   */
  onDeleteTopic?:
    | ((conversationId: Conversation["id"]) => Promise<void>)
    | undefined;
  /**
   * OB-32: restarts the open conversation's bots (the header's Restart, or `/restart`): its
   * running turn stops and the next message starts a fresh session.
   */
  onRestart?:
    | ((
        conversationId: Conversation["id"],
      ) => Promise<{ stopped: number; cleared: number }>)
    | undefined;
  /** Manually compacts earlier API-brain history into a rolling summary (`/compact`). */
  onCompact?:
    | ((conversationId: Conversation["id"]) => Promise<{
        compacted: boolean;
        reason?:
          | "compacted"
          | "nothing_to_compact"
          | "harness_managed"
          | "no_model"
          | "failed"
          | undefined;
        compactedMessages?: number | undefined;
        message?: string | undefined;
      }>)
    | undefined;
  /**
   * AA-02: a share from the Android shell waiting for a chat. The list shows a
   * picker banner while none is open; the composer applies the text and files once
   * one is, and never sends by itself.
   */
  share?: PendingChatShare | undefined;
  /** Called after the composer took a share, so the container can forget it. */
  onShareApplied?: ((nonce: number) => void) | undefined;
  /**
   * OB-50: changes the open chat's bot brain from the header (Sarel 2026-11-11: "next to
   * Restart and New, add a 'Brain' button"). A brain change is seamless: the Hub drops the
   * bot's sessions, so the next turn starts from the hand-over of the whole chat.
   */
  onChangeBrain?:
    | ((botId: Bot["id"], brain: BotBrain | null) => Promise<void>)
    | undefined;
  /** OB-50: the client the Brain popout reads the brain list and providers from. */
  brainClient?: BrainPickerClient | undefined;
  /** OB-50: who is signed in; another user's bot (shared with me) is theirs to edit. */
  me?: UserId | undefined;
  /** Background tasks indexed by their dedicated `conversationId`, for mirrored card banners. */
  taskByConversation?: Readonly<Record<string, Task>> | undefined;
  /** Runs by id, used to attribute mirrored held-secret cards to their task. */
  runs?: Readonly<Record<string, Run>> | undefined;
  /** Active/working background tasks for the currently viewed bot (strictly owned by `me`). */
  activeBotTasks?: readonly ActiveBotTaskItem[] | undefined;
  /** Per-bot live active background tasks for sidebar avatar badges and their compact popover (strictly owned by `me`). */
  activeTasksByBot?:
    | Readonly<Record<string, readonly ActiveBotTaskItem[]>>
    | undefined;
  /** Opens the Tasks screen focused on a specific task thread. */
  onOpenTask?: ((taskId: TaskId) => void) | undefined;
  /** Bots with unattached background tasks currently awaiting review (draft state). */
  taskReviewBotIds?: ReadonlySet<string> | undefined;
  /**
   * OB-44: a screen shown in the pane where the conversation normally is (Settings, Routines,
   * Projects). The bot bar stays beside it on md+; on a phone it takes the whole screen and a
   * "‹ Chats" button goes back to the list.
   */
  pane?: ReactNode | undefined;
  /** The pane's phone back button: back to the chat list, as tapping Chats used to. */
  onClosePane?: (() => void) | undefined;
  /** OB-44: pinned under the scrolling bot list, after the usage monitor: Settings, and the areas that have no tab. OB-71: told when the bar is its icon rail, so its buttons stack and drop their words. */
  barFooter?: ((rail: boolean) => ReactNode) | undefined;
  /**
   * Mobile overhaul: the phone's bottom tab bar. Rendered under the list, the drawer and the
   * Wiki/Tasks/Routines panes; hidden while a conversation is on screen so the composer keeps
   * the bottom edge.
   */
  mobileNav?: ReactNode | undefined;
}
