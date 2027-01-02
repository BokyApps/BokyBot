/**
 * The chat view (U-03), extracted from `ChatView.tsx` (RF-16): the two desktop columns —
 * the bot list beside the open conversation. `src/ChatView.tsx` is the thin shell that
 * re-exports this and the helpers the tests and `App.tsx` import.
 */

import type { Bot, Conversation } from "@bokybot/protocol";
import { useCallback, useEffect, useId, useState } from "react";
import { BotChats, BotChatsRail, type TopicInput } from "../bots/BotChats.tsx";
import { BokyLogo } from "../shared/BokyLogo.tsx";
import {
  BOTS_WIDTH_KEY,
  ColumnResizeHandle,
  type ColumnSize,
  columnStyle,
  useColumnWidth,
  useIsDesktop,
} from "../shared/ResizableColumn.tsx";
import { useImmersivePaneActive } from "../shell/immersive-pane.tsx";
import { useNav } from "../shell/nav-history.ts";
import { usePowerUser } from "../shell/power-user-context.tsx";
import {
  avatarState,
  dominantState,
  latestBotConversation,
} from "./activity.ts";
import { BotList } from "./BotList.tsx";
import { ConversationPane } from "./ConversationPane.tsx";
import { DEFAULT_TOPIC_DAYS } from "./topics.ts";
import type { ChatViewProps } from "./types.ts";

/** OB-71: the two desktop columns' widths. `min` is the rail's threshold and `rail` its width. */
export const BOTS_COLUMN: ColumnSize = {
  default: 260,
  min: 200,
  max: 360,
  rail: 64,
  step: 20,
};
export function ChatView({
  client,
  providers,
  onCreateTopic,
  onUpdateTopic,
  onDeleteTopic,
  onRestart,
  onCompact,
  onChangeBrain,
  brainClient,
  me,
  voice,
  conversations,
  selected,
  messages,
  onSelect,
  onSend,
  upload,
  initialComposer,
  initialChatsOpen,
  initialTopicForm,
  initialMoreOpen,
  initialBotsWidth,
  onReorderBots,
  reorderHoldMs,
  xPosts,
  note,
  activeRun,
  liveText,
  headerExtras,
  composerAccessory,
  failedRuns = [],
  lastRun,
  approvals = [],
  onApproval,
  busyApprovalId,
  approvalError,
  browserHelps = [],
  onTakeOver,
  busyBrowserHelpId,
  browserHelpError,
  desktopHelps = [],
  onDesktopOpen,
  onDesktopDone,
  openedDesktopHelpId,
  busyDesktopHelpId,
  desktopHelpError,
  screenSessions = [],
  onEndScreenSession,
  busyScreenSessionKey,
  screenSessionError,
  secretRequests = [],
  onSecretSubmit,
  onSecretCancel,
  busySecretId,
  secretError,
  quarantines = [],
  onQuarantineKeep,
  onQuarantineDiscard,
  busyQuarantineId,
  quarantineError,
  devices = [],
  desktops,
  onDesktopStart,
  onDesktopStop,
  onDesktopRefresh,
  onDesktopOpenBox,
  openDesktopWindow,
  initialDesktopOpen,
  stepsByRun = {},
  trace,
  onOpenTrace,
  onStopRun,
  stoppingRunId,
  stopError,
  onOpenSettings,
  bots = [],
  activeBotId,
  onSelectBot,
  starting,
  activity = {},
  doneAnimationRunId,
  onDoneAnimationComplete,
  unread = {},
  clock,
  userAvatar,
  pane,
  onClosePane,
  share,
  onShareApplied,
  barFooter,
  mobileNav,
  taskByConversation,
  runs,
  activeBotTasks,
  activeTasksByBot,
  onOpenTask,
  taskReviewBotIds,
}: ChatViewProps) {
  // Read once per render, so a parent that doesn't re-render can't freeze the card's expiry.
  const now = clock?.() ?? Date.now();
  // OB-67: the header names the provider a brain runs on. A static render passes the list
  // (effects never run there); otherwise one `provider.list` read fills it in, once for the
  // whole chat screen rather than on every conversation switch.
  const [sourceProviders, setSourceProviders] = useState(providers);
  useEffect(() => {
    setSourceProviders(providers);
    // A static render, or a small test client: no provider list is needed for the line to
    // show its model, so a missing reader is not an error.
    const read = brainClient?.providerList;
    if (providers !== undefined || typeof read !== "function") return;
    let alive = true;
    void read
      .call(brainClient)
      .then((r) => {
        if (alive) setSourceProviders(r.providers);
      })
      .catch(() => {
        // The brain line keeps its model; no source is better than a wrong one.
      });
    return () => {
      alive = false;
    };
  }, [brainClient, providers]);
  // A new chat with a bot is as open as a conversation: on mobile the pane replaces the
  // list, or switching to a bot with no history would drop the user back on the list.
  const draft = selected ? undefined : starting;
  const open =
    pane !== undefined || selected !== undefined || draft !== undefined;
  // Typing to a bot is what "listening" means (U-12), so the composer reports it.
  const [typing, setTyping] = useState(false);
  // OB-71: both desktop columns remember their width per browser. The chats column's rail
  // is its collapsed state, so OB-61's toggle and the drag handle agree by construction.
  const botsColumn = useColumnWidth(BOTS_WIDTH_KEY, BOTS_COLUMN, {
    initialWidth: initialBotsWidth,
  });
  // Sol's review of #484: the bot rail is a desktop width; a phone always gets the full list.
  const desktop = useIsDesktop();
  const botsRail = desktop && botsColumn.rail;
  const [botSearchOpen, setBotSearchOpen] = useState(false);
  const showHeaderSearch = desktop && !botsRail && bots.length > 0;
  // OB-71: the column's id lets its separator name what it resizes (`aria-controls`).
  const botsBarId = useId();
  // OB-86: on a phone the header's Chats button shows the bot list over the chat, with the
  // open bot's chats under its row. OB-81: opening it pushes a history entry, so Back
  // closes it before it leaves the chat.
  const nav = useNav();
  const powerUser = usePowerUser();
  const [drawerOpen, setDrawerOpen] = useState(initialChatsOpen ?? false);
  const chatsOpen = nav ? nav.state.overlay === "chats" : drawerOpen;
  const openChats = () => {
    if (nav) nav.push({ overlay: "chats" });
    else setDrawerOpen(true);
  };
  const closeChats = () => {
    if (nav) nav.closeOverlay();
    else setDrawerOpen(false);
  };
  // A chat pick closes the drawer; through the nav it replaces the drawer's entry, so Back
  // lands on the list and does not reopen the drawer.
  const settleDrawer = () => {
    if (!nav) setDrawerOpen(false);
  };
  const [creating, setCreating] = useState(initialTopicForm ?? false);
  // Newly created topical chats immediately enter edit/rename mode; if dismissed, they
  // keep the Hub's default "New topic" title and 1-week expiry. Tracked with its botId so
  // a brief `activeBotId === undefined` frame while the created event lands never drops it.
  const [pendingEditTopic, setPendingEditTopic] = useState<
    { botId: Bot["id"]; id: Conversation["id"] } | undefined
  >(undefined);
  const clearPendingEdit = useCallback(
    () => setPendingEditTopic(undefined),
    [],
  );
  useEffect(() => {
    if (
      activeBotId !== undefined &&
      pendingEditTopic !== undefined &&
      activeBotId !== pendingEditTopic.botId
    ) {
      setPendingEditTopic(undefined);
    }
  }, [activeBotId, pendingEditTopic]);
  const createTopicAndEdit = async (
    botId: Bot["id"],
    input: TopicInput,
  ): Promise<Conversation["id"] | undefined> => {
    if (!onCreateTopic) return undefined;
    const createdId = await onCreateTopic(botId, input);
    if (createdId) {
      setPendingEditTopic({ botId, id: createdId });
      return createdId;
    }
    return undefined;
  };
  const chatBot = bots?.find((b) => b.id === activeBotId);
  const botChats = chatBot
    ? conversations.filter((c) => c.botId === chatBot.id)
    : [];
  const mainChat = botChats.find(
    (c) => c.kind === "main" && c.archivedAt === undefined,
  );
  const mainSelected =
    (selected === undefined && starting !== undefined) ||
    (mainChat !== undefined && selected?.id === mainChat.id);
  const topics = botChats
    .filter((c) => c.kind !== "main" && c.archivedAt === undefined)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  // Keyed on the bot, not the conversation: a bot with no history has no conversation id,
  // so keying on the id would light every history-less row up while composing a new chat.
  const stateOf = (
    botId: Bot["id"] | undefined,
    id: Conversation["id"] | undefined,
  ) => {
    const base = avatarState(
      id === undefined ? undefined : activity[id],
      typing &&
        botId !== undefined &&
        botId === activeBotId &&
        (id === selected?.id ||
          (selected === undefined && draft !== undefined)),
    );
    if (
      id === undefined &&
      botId !== undefined &&
      taskReviewBotIds?.has(botId)
    ) {
      return dominantState([base, "review"]);
    }
    return base;
  };
  // Per-topic progress state: only the topic currently being typed in is "listening".
  const topicStateOf = (id: Conversation["id"]) =>
    avatarState(activity[id], typing && selected?.id === id);
  const draftKey = selected?.id ?? (draft ? `new:${draft.id}` : undefined);
  // Mobile overhaul: the bottom tab bar belongs to the root screens (the list, the drawer,
  // the panes). A conversation or immersive detail pane keeps the whole height, its composer
  // on the bottom edge.
  const immersivePane = useImmersivePaneActive();
  const conversationOnScreen = open && !chatsOpen && pane === undefined;
  const showMobileNav =
    mobileNav !== undefined &&
    !desktop &&
    !conversationOnScreen &&
    !immersivePane;
  // Wiki and Tasks are tabs of their own on a phone; only Routines (no tab) keeps "‹ Chats".
  // Do not gate on `showMobileNav`, so hiding the tab bar for an immersive detail pane does
  // not bring back the fallback "Back to chats" bar.
  const paneHasTab =
    mobileNav !== undefined &&
    !desktop &&
    (nav?.state.screen === "wiki" || nav?.state.screen === "tasks");
  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      {/* On mobile the list is its own screen; on md+ it is a fixed side column. OB-44: it is
          the app's only sidebar. The list scrolls inside it; the footer under the list stays
          put. OB-71: its right edge is a drag handle; narrow enough and it is the avatar rail. */}
      <aside
        id={botsBarId}
        style={columnStyle(botsColumn.width)}
        className={`${open && !chatsOpen ? "hidden" : "flex"} relative min-h-0 flex-1 flex-col md:flex md:w-[var(--col-w)] md:flex-none md:border-r md:border-border md:bg-surface`}
      >
        <ColumnResizeHandle
          label="Resize the bot list"
          size={BOTS_COLUMN}
          width={botsColumn.width}
          controls={botsBarId}
          onResize={botsColumn.setWidth}
          onReset={botsColumn.reset}
        />
        <div
          data-testid="sidebar-brand"
          className={`sidebar-brand-bar hidden shrink-0 items-center border-b border-border md:flex ${
            botsRail ? "justify-center px-1 py-2" : "gap-2 px-3 py-2"
          }`}
        >
          <BokyLogo
            {...(botsRail ? { label: "BokyBot" } : {})}
            className="sidebar-brand-logo size-7 shrink-0"
          />
          {botsRail ? null : (
            <>
              <span className="sidebar-brand-title flex-1 truncate font-semibold tracking-tight">
                BokyBot
              </span>
              {showHeaderSearch || powerUser ? (
                <div className="flex shrink-0 items-center gap-1">
                  {showHeaderSearch ? (
                    <button
                      type="button"
                      aria-label="Search bots"
                      title="Search bots"
                      aria-expanded={botSearchOpen}
                      onClick={() => setBotSearchOpen((v) => !v)}
                      className={`inline-flex size-7 items-center justify-center rounded border transition-colors ${
                        botSearchOpen
                          ? "border-accent bg-accent/15 text-accent"
                          : "border-border bg-surface-2 text-muted hover:border-accent/50 hover:text-fg"
                      }`}
                    >
                      <svg
                        aria-hidden="true"
                        viewBox="0 0 16 16"
                        className="size-3.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.7"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <circle cx="7" cy="7" r="4.5" />
                        <path d="m10.5 10.5 3 3" />
                      </svg>
                    </button>
                  ) : null}
                  {powerUser ? (
                    <>
                      <button
                        type="button"
                        onClick={powerUser.openPalette}
                        aria-label="Open command palette"
                        title="Command palette (⌘K / Ctrl+K)"
                        className="inline-flex h-7 items-center rounded border border-border bg-surface-2 px-1.5 font-mono text-[11px] text-muted hover:border-accent/50 hover:text-fg"
                      >
                        ⌘K
                      </button>
                      <button
                        type="button"
                        onClick={powerUser.toggleSplitPane}
                        aria-label="Toggle split supervision pane"
                        aria-pressed={powerUser.splitOpen}
                        title="Toggle desktop split-pane (Supervision, Needs You, Worktree Diff)"
                        className={`hidden h-7 items-center rounded border px-1.5 font-mono text-[11px] lg:inline-flex ${
                          powerUser.splitOpen
                            ? "border-accent bg-accent/15 text-accent"
                            : "border-border bg-surface-2 text-muted hover:border-accent/50 hover:text-fg"
                        }`}
                      >
                        ◫
                      </button>
                    </>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>
        {desktop && powerUser && powerUser.needsYouCount > 0 ? (
          <div className="shrink-0 border-b border-border px-2 py-1.5">
            <button
              type="button"
              data-testid="sidebar-needs-you"
              onClick={powerUser.openNeedsYou}
              aria-label={`Needs You (${powerUser.needsYouCount})`}
              title={`Needs You (${powerUser.needsYouCount} pending)`}
              className={`flex w-full items-center rounded-card border border-warning/40 bg-warning/12 text-xs font-medium text-warning hover:bg-warning/20 ${
                botsRail
                  ? "justify-center px-1 py-1.5"
                  : "justify-between px-2.5 py-1.5"
              }`}
            >
              {botsRail ? null : <span>Needs You</span>}
              <span className="rounded-full bg-warning/25 px-1.5 py-0.5 font-mono text-[11px] font-semibold">
                {powerUser.needsYouCount}
              </span>
            </button>
          </div>
        ) : null}
        {chatsOpen && open ? (
          // OB-86: the phone's Chats screen is this list with the open bot's chats under
          // it; the way back to the chat it came from.
          <div className="flex shrink-0 items-center border-b border-border px-2 py-1 md:hidden">
            <button
              type="button"
              aria-label="Back to chat"
              onClick={() => {
                setCreating(false);
                closeChats();
              }}
              className="min-h-11 rounded-card px-2 text-sm text-accent"
            >
              ‹ Back to chat
            </button>
          </div>
        ) : null}
        {share !== undefined && !open ? (
          // AA-02: nothing is applied until a chat is picked; the banner says why.
          <p
            role="status"
            className="shrink-0 border-b border-border bg-surface-2 px-4 py-2 text-sm"
          >
            Pick a chat to share into
          </p>
        ) : null}
        {note ? (
          <p
            className="shrink-0 border-b border-border px-4 py-2 text-sm text-muted"
            role="status"
          >
            {note}
          </p>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {/* DF-20: one list for one data set, a row per bot. OB-66: no "Archived bots"
              group — a deleted bot's chats are deleted with it. */}
          <BotList
            bots={bots}
            conversations={conversations}
            selectedId={selected?.id}
            activeBotId={activeBotId}
            onSelectBot={(id) => {
              // OB-86: on the phone's Chats screen, the open bot's own row is its main
              // chat; when that is already open, the row just goes back to it.
              if (chatsOpen && id === activeBotId && mainSelected) {
                closeChats();
                return;
              }
              settleDrawer();
              if (onSelectBot) onSelectBot(id);
              else {
                const target =
                  pane === undefined && id === activeBotId
                    ? conversations.find(
                        (c) =>
                          c.botId === id &&
                          c.kind === "main" &&
                          c.archivedAt === undefined,
                      )
                    : latestBotConversation(conversations, id);
                if (target) onSelect(target.id);
              }
            }}
            activity={activity}
            doneAnimationRunId={doneAnimationRunId}
            onDoneAnimationComplete={onDoneAnimationComplete}
            unread={unread}
            stateOf={stateOf}
            rail={botsRail}
            onExpand={botsColumn.reset}
            onReorder={onReorderBots}
            holdMs={reorderHoldMs}
            mainSelected={mainSelected}
            searchOpen={showHeaderSearch ? botSearchOpen : undefined}
            onSearchOpenChange={showHeaderSearch ? setBotSearchOpen : undefined}
            hideSearchButton={showHeaderSearch}
            activeTasksByBot={activeTasksByBot}
            onOpenTask={
              onOpenTask
                ? (taskId) => {
                    settleDrawer();
                    onOpenTask(taskId);
                  }
                : undefined
            }
            clock={clock}
            sidebarVisible={desktop || !open || chatsOpen}
            chats={
              chatBot && (onCreateTopic || onUpdateTopic) ? (
                botsRail ? (
                  <BotChatsRail
                    bot={chatBot}
                    topics={topics}
                    selectedId={selected?.id}
                    onSelect={onSelect}
                    stateOf={topicStateOf}
                    doneRunId={doneAnimationRunId}
                    onDone={onDoneAnimationComplete}
                    onNewTopic={
                      onCreateTopic
                        ? () => {
                            botsColumn.reset();
                            void createTopicAndEdit(chatBot.id, {
                              expiryDays: DEFAULT_TOPIC_DAYS,
                            });
                          }
                        : undefined
                    }
                    now={now}
                  />
                ) : (
                  <BotChats
                    bot={chatBot}
                    topics={topics}
                    selectedId={selected?.id}
                    onSelect={(id) => {
                      if (chatsOpen && id === selected?.id) {
                        closeChats();
                        return;
                      }
                      settleDrawer();
                      onSelect(id);
                    }}
                    onCreate={async (input) => {
                      const createdId = await createTopicAndEdit(
                        chatBot.id,
                        input,
                      );
                      settleDrawer();
                      return createdId;
                    }}
                    onUpdate={async (id, input) => {
                      if (!onUpdateTopic) return;
                      await onUpdateTopic(id, input);
                    }}
                    {...(onDeleteTopic ? { onDelete: onDeleteTopic } : {})}
                    creating={creating}
                    onCreatingChange={setCreating}
                    stateOf={topicStateOf}
                    doneRunId={doneAnimationRunId}
                    onDone={onDoneAnimationComplete}
                    autoEditId={
                      desktop && pendingEditTopic?.botId === chatBot.id
                        ? pendingEditTopic.id
                        : undefined
                    }
                    onAutoEditHandled={clearPendingEdit}
                    now={now}
                  />
                )
              ) : undefined
            }
          />
          {conversations.length === 0 ? (
            <p className="px-4 py-6 text-sm text-muted">
              No conversations yet. Chats you start appear here.
            </p>
          ) : null}
        </div>
        {barFooter ? (
          <div
            className={`sidebar-footer-wrap shrink-0 border-t border-border empty:hidden has-[>:empty:only-child]:hidden ${
              botsRail ? "p-1" : "p-2"
            }`}
          >
            {barFooter(botsRail)}
          </div>
        ) : null}
      </aside>

      <section
        className={`${open && !chatsOpen ? "flex" : "hidden"} min-h-0 min-w-0 flex-1 flex-col md:flex`}
      >
        {pane !== undefined ? (
          <>
            {onClosePane && !paneHasTab ? (
              // A phone shows the list or the pane, never both: this is the way back, and it
              // also clears the open chat, as tapping Chats in the old bar did.
              <div className="flex shrink-0 items-center border-b border-border bg-surface px-2 py-1 md:hidden">
                <button
                  type="button"
                  onClick={onClosePane}
                  aria-label="Back to chats"
                  title="Back to chats"
                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-card text-accent hover:bg-surface-2"
                >
                  <span
                    aria-hidden="true"
                    className="icon-mask icon-home size-5"
                  />
                </button>
              </div>
            ) : null}
            <div
              className={`chat-pane-body min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto ${
                immersivePane ? "p-0" : "p-3"
              } md:p-4`}
            >
              {pane}
            </div>
          </>
        ) : (
          <ConversationPane
            client={client}
            voice={voice}
            key={selected?.id ?? (draft ? `new:${draft.id}` : "none")}
            visible={desktop || (open && !chatsOpen)}
            selected={selected}
            starting={draft}
            headerBot={bots?.find((b) => b.id === activeBotId)}
            messages={messages}
            onBack={() => onSelect(undefined)}
            onSend={onSend}
            upload={upload}
            initialComposer={initialComposer}
            activeRun={activeRun}
            liveText={liveText}
            headerExtras={headerExtras}
            composerAccessory={composerAccessory}
            failedRuns={failedRuns}
            lastRun={lastRun}
            approvals={approvals}
            onApproval={onApproval}
            busyApprovalId={busyApprovalId}
            approvalError={approvalError}
            browserHelps={browserHelps}
            onTakeOver={onTakeOver}
            busyBrowserHelpId={busyBrowserHelpId}
            browserHelpError={browserHelpError}
            desktopHelps={desktopHelps}
            onDesktopOpen={onDesktopOpen}
            onDesktopDone={onDesktopDone}
            openedDesktopHelpId={openedDesktopHelpId}
            busyDesktopHelpId={busyDesktopHelpId}
            desktopHelpError={desktopHelpError}
            screenSessions={screenSessions}
            onEndScreenSession={onEndScreenSession}
            busyScreenSessionKey={busyScreenSessionKey}
            screenSessionError={screenSessionError}
            secretRequests={secretRequests}
            onSecretSubmit={onSecretSubmit}
            onSecretCancel={onSecretCancel}
            busySecretId={busySecretId}
            secretError={secretError}
            quarantines={quarantines}
            onQuarantineKeep={onQuarantineKeep}
            onQuarantineDiscard={onQuarantineDiscard}
            busyQuarantineId={busyQuarantineId}
            quarantineError={quarantineError}
            devices={devices}
            desktops={desktops}
            onDesktopStart={onDesktopStart}
            onDesktopStop={onDesktopStop}
            onDesktopRefresh={onDesktopRefresh}
            onDesktopOpenBox={onDesktopOpenBox}
            openDesktopWindow={openDesktopWindow}
            initialDesktopOpen={initialDesktopOpen}
            stepsByRun={stepsByRun}
            trace={trace}
            onOpenTrace={onOpenTrace}
            onStopRun={onStopRun}
            stoppingRunId={stoppingRunId}
            stopError={stopError}
            onOpenSettings={onOpenSettings}
            bots={bots}
            doneAnimationRunId={doneAnimationRunId}
            onDoneAnimationComplete={onDoneAnimationComplete}
            live={stateOf(activeBotId, selected?.id)}
            userAvatar={userAvatar}
            now={now}
            clock={clock}
            draftKey={draftKey}
            onTyping={setTyping}
            providers={sourceProviders}
            onNewTopic={
              onCreateTopic && chatBot
                ? () => {
                    void createTopicAndEdit(chatBot.id, {
                      expiryDays: DEFAULT_TOPIC_DAYS,
                    });
                  }
                : undefined
            }
            autoEditTopic={
              !desktop &&
              pendingEditTopic !== undefined &&
              selected?.id === pendingEditTopic.id
            }
            onAutoEditHandled={clearPendingEdit}
            onOpenChats={chatBot ? openChats : undefined}
            botTopics={topics}
            mainChat={mainChat}
            mainSelected={mainSelected}
            mainState={chatBot ? stateOf(chatBot.id, mainChat?.id) : "idle"}
            topicStateOf={topicStateOf}
            unread={unread}
            onSelectMain={
              chatBot
                ? () => {
                    if (mainSelected) return;
                    if (mainChat) {
                      onSelect(mainChat.id);
                      return;
                    }
                    onSelectBot?.(chatBot.id);
                  }
                : undefined
            }
            onSelectTopic={
              chatBot
                ? (id) => {
                    if (id !== selected?.id) onSelect(id);
                  }
                : undefined
            }
            initialMoreOpen={initialMoreOpen}
            onUpdateTopic={onUpdateTopic}
            onDeleteTopic={onDeleteTopic}
            onRestart={onRestart}
            onCompact={onCompact}
            share={share}
            onShareApplied={onShareApplied}
            onChangeBrain={onChangeBrain}
            brainClient={brainClient}
            me={me}
            xPosts={xPosts}
            taskByConversation={taskByConversation}
            runs={runs}
            activeBotTasks={activeBotTasks}
            onOpenTask={onOpenTask}
          />
        )}
      </section>
      {showMobileNav ? mobileNav : null}
    </div>
  );
}
