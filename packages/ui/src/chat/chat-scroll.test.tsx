/**
 * End-to-end DOM tests for the chat & task transcript scroll lifecycle:
 * - Opening a long chat with cached + asynchronously synced newer messages
 * - Content height growth after initial render (lazy images, X post cards, ResizeObserver)
 * - Mobile viewport/keyboard shrink and mobile drawer `hidden -> flex` recovery
 * - Intentional user scroll-up (wheel, touch drag, keyboard) disabling auto-scroll while
 *   keeping older history steady on new messages and older-page prepends
 * - "Scroll to latest" jump button with unseen-message counter
 * - Switching chats / tasks resetting scroll state cleanly to the bottom
 * - App resume (`visibilitychange`) and `TaskThreadPane` initial/settled open
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Attachment,
  AttachmentId,
  BotId,
  type Conversation,
  ConversationId,
  type Message,
  MessageId,
  type Task,
  TaskId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { TaskThreadPane } from "../projects/TaskThreadPane.tsx";
import { ChatView } from "./ChatView.tsx";
import { ConversationPane } from "./ConversationPane.tsx";

withDom();

interface ScrollHarness {
  el: HTMLElement;
  setGeometry(next: { scrollHeight?: number; clientHeight?: number }): void;
  setScrollTop(value: number): void;
  getScrollTop(): number;
  getMaxScrollTop(): number;
}

/**
 * Installs realistic Chromium-like scroll geometry on an element (happy-dom defaults
 * `scrollHeight`/`clientHeight` to 0 and does not clamp `scrollTop`).
 */
function attachScrollGeometry(
  el: HTMLElement,
  initial: { scrollHeight: number; clientHeight: number; scrollTop?: number },
): ScrollHarness {
  let scrollHeight = initial.scrollHeight;
  let clientHeight = initial.clientHeight;
  let scrollTop = initial.scrollTop ?? 0;

  const clamp = (value: number): number => {
    if (clientHeight <= 0 || scrollHeight <= 0) return 0;
    const max = Math.max(0, scrollHeight - clientHeight);
    return Math.max(0, Math.min(value, max));
  };

  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = clamp(v);
    },
  });

  return {
    el,
    setGeometry(next) {
      if (next.scrollHeight !== undefined) scrollHeight = next.scrollHeight;
      if (next.clientHeight !== undefined) clientHeight = next.clientHeight;
      if (clientHeight <= 0 || scrollHeight <= 0) {
        // Real Chromium resets scrollTop to 0 when `display: none` collapses layout.
        scrollTop = 0;
      } else {
        scrollTop = clamp(scrollTop);
      }
    },
    setScrollTop(value: number) {
      scrollTop = clamp(value);
    },
    getScrollTop: () => scrollTop,
    getMaxScrollTop: () => Math.max(0, scrollHeight - clientHeight),
  };
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly targets = new Set<Element>();
  readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }

  observe(target: Element): void {
    this.targets.add(target);
  }

  unobserve(target: Element): void {
    this.targets.delete(target);
  }

  disconnect(): void {
    this.targets.clear();
  }

  static trigger(target: Element): void {
    for (const inst of FakeResizeObserver.instances) {
      if (!inst.targets.has(target)) continue;
      inst.callback(
        [{ target } as ResizeObserverEntry],
        inst as unknown as ResizeObserver,
      );
    }
  }
}

const origResizeObserver = globalThis.ResizeObserver;

beforeEach(() => {
  FakeResizeObserver.instances = [];
  globalThis.ResizeObserver =
    FakeResizeObserver as unknown as typeof ResizeObserver;
});

afterEach(() => {
  rtl.cleanup();
  FakeResizeObserver.instances = [];
  globalThis.ResizeObserver = origResizeObserver;
});

function makeMessages(
  conversationId: Conversation["id"],
  startIndex: number,
  count: number,
  options?: { withImageAtLast?: boolean },
): Message[] {
  const baseTime = Date.UTC(2026, 11, 13, 10, 0, 0);
  const out: Message[] = [];
  for (let i = 0; i < count; i++) {
    const idx = startIndex + i;
    const isLast = i === count - 1;
    const attachments: Attachment[] | undefined =
      options?.withImageAtLast && isLast
        ? [
            {
              id: AttachmentId.parse(`att_${String(idx).padStart(8, "0")}`),
              mediaType: "image/png",
              name: "screenshot.png",
              size: 42_000,
            },
          ]
        : undefined;
    out.push({
      id: MessageId.parse(`msg_${String(idx).padStart(8, "0")}`),
      userId: f.userMessage.userId,
      conversationId,
      role: idx % 2 === 0 ? "user" : "assistant",
      text: `Message #${idx}`,
      final: true,
      createdAt: baseTime + idx * 60_000,
      ...(attachments ? { attachments } : {}),
    });
  }
  return out;
}

function makeConversation(
  id: string,
  title: string,
  botId = f.boss.id,
): Conversation {
  return {
    ...f.conversation,
    id: ConversationId.parse(id),
    botId,
    title,
  };
}

function findScroller(container: HTMLElement): HTMLElement {
  const scroller = container.querySelector<HTMLElement>(".overflow-y-auto");
  if (!scroller) throw new Error("expected .overflow-y-auto scroller");
  return scroller;
}

function findContentWrapper(scroller: HTMLElement): HTMLElement {
  const child = scroller.firstElementChild as HTMLElement | null;
  if (!child) throw new Error("expected inner content wrapper inside scroller");
  return child;
}

function basePaneProps(
  selected: Conversation,
  messages: readonly Message[],
  overrides: Partial<Parameters<typeof ConversationPane>[0]> = {},
): Parameters<typeof ConversationPane>[0] {
  return {
    voice: undefined,
    selected,
    starting: undefined,
    headerBot: f.boss,
    messages,
    onBack: () => {},
    onSend: async () => {},
    upload: undefined,
    initialComposer: undefined,
    activeRun: undefined,
    liveText: undefined,
    headerExtras: undefined,
    composerAccessory: undefined,
    failedRuns: [],
    lastRun: undefined,
    approvals: [],
    onApproval: undefined,
    busyApprovalId: undefined,
    approvalError: undefined,
    browserHelps: [],
    onTakeOver: undefined,
    busyBrowserHelpId: undefined,
    browserHelpError: undefined,
    desktopHelps: [],
    onDesktopOpen: undefined,
    onDesktopDone: undefined,
    openedDesktopHelpId: undefined,
    busyDesktopHelpId: undefined,
    desktopHelpError: undefined,
    screenSessions: [],
    onEndScreenSession: undefined,
    busyScreenSessionKey: undefined,
    screenSessionError: undefined,
    secretRequests: [],
    onSecretSubmit: undefined,
    onSecretCancel: undefined,
    busySecretId: undefined,
    secretError: undefined,
    quarantines: [],
    onQuarantineKeep: undefined,
    onQuarantineDiscard: undefined,
    busyQuarantineId: undefined,
    quarantineError: undefined,
    devices: [],
    stepsByRun: {},
    trace: undefined,
    onOpenTrace: undefined,
    onStopRun: undefined,
    stoppingRunId: undefined,
    stopError: undefined,
    onOpenSettings: undefined,
    bots: [f.boss],
    doneAnimationRunId: undefined,
    onDoneAnimationComplete: undefined,
    live: "idle",
    userAvatar: undefined,
    now: Date.UTC(2026, 11, 19, 12, 0, 0),
    clock: undefined,
    draftKey: selected.id,
    onTyping: () => {},
    providers: undefined,
    onNewTopic: undefined,
    onOpenChats: undefined,
    initialMoreOpen: undefined,
    autoEditTopic: false,
    onAutoEditHandled: undefined,
    onUpdateTopic: undefined,
    onDeleteTopic: undefined,
    onRestart: undefined,
    share: undefined,
    onShareApplied: undefined,
    onChangeBrain: undefined,
    brainClient: undefined,
    me: undefined,
    xPosts: undefined,
    taskByConversation: undefined,
    runs: undefined,
    onOpenTask: undefined,
    visible: true,
    ...overrides,
  };
}

describe("chat scroll pinning lifecycle", () => {
  test("lands at bottom through cache hydration, async server sync, and same-length bootstrap replacement", async () => {
    const terry = makeConversation("cnv_terry001", "Terry");
    const cached = makeMessages(terry.id, 1, 100);

    // Cold open before cache resolves (0 messages), then cache hydrates, then server syncs.
    const view = rtl.render(<ConversationPane {...basePaneProps(terry, [])} />);
    const scroller = findScroller(view.container);
    const geom = attachScrollGeometry(scroller, {
      scrollHeight: 600,
      clientHeight: 600,
    });

    // 1. IndexedDB cache hydrates 100 messages.
    geom.setGeometry({ scrollHeight: 15_000, clientHeight: 600 });
    await rtl.act(async () => {
      view.rerender(<ConversationPane {...basePaneProps(terry, cached)} />);
    });
    expect(geom.getScrollTop()).toBe(14_400);

    // 2. WebSocket sync appends 40 newer messages (Dec 14 -> Dec 19).
    const synced = makeMessages(terry.id, 1, 140);
    geom.setGeometry({ scrollHeight: 21_000, clientHeight: 600 });
    await rtl.act(async () => {
      view.rerender(<ConversationPane {...basePaneProps(terry, synced)} />);
    });
    expect(geom.getScrollTop()).toBe(20_400);

    // 3. CursorExpired bootstrap replaces with 100 newer messages (same length as earlier
    // cache, different tail ID) — must STILL stay pinned at the bottom.
    const bootstrapped = makeMessages(terry.id, 61, 100);
    geom.setGeometry({ scrollHeight: 16_500, clientHeight: 600 });
    await rtl.act(async () => {
      view.rerender(
        <ConversationPane {...basePaneProps(terry, bootstrapped)} />,
      );
    });
    expect(geom.getScrollTop()).toBe(15_900);
    expect(scroller.style.overflowAnchor).toBe("none");
  });

  test("stays pinned through dynamic content growth (images, cards, ResizeObserver), spurious scroll events, and keyboard shrink", async () => {
    const terry = makeConversation("cnv_terry002", "Terry");
    const messages = makeMessages(terry.id, 1, 60, { withImageAtLast: true });

    const view = rtl.render(
      <ConversationPane {...basePaneProps(terry, messages)} />,
    );
    const scroller = findScroller(view.container);
    const content = findContentWrapper(scroller);
    const geom = attachScrollGeometry(scroller, {
      scrollHeight: 12_000,
      clientHeight: 600,
    });

    // Trigger initial layout recovery from 0 -> 600 clientHeight.
    await rtl.act(async () => {
      FakeResizeObserver.trigger(scroller);
    });
    expect(geom.getScrollTop()).toBe(11_400);

    // X post cards / markdown expand content height from 12,000 -> 18,500 AFTER initial paint.
    geom.setGeometry({ scrollHeight: 18_500 });
    // Even if a spurious non-user scroll event fires right before ResizeObserver runs, it
    // must NOT falsely unpin.
    await rtl.act(async () => {
      scroller.dispatchEvent(new window.Event("scroll"));
      FakeResizeObserver.trigger(content);
    });
    expect(geom.getScrollTop()).toBe(17_900);

    // Lazy inline image finishes decoding and grows scrollHeight to 21,000.
    const img = scroller.querySelector("img");
    expect(img).not.toBeNull();
    geom.setGeometry({ scrollHeight: 21_000 });
    await rtl.act(async () => {
      img?.dispatchEvent(new window.Event("load"));
    });
    expect(geom.getScrollTop()).toBe(20_400);

    // Mobile soft keyboard opens: viewport shrinks from 600 -> 340.
    geom.setGeometry({ clientHeight: 340 });
    await rtl.act(async () => {
      scroller.dispatchEvent(new window.Event("scroll"));
      FakeResizeObserver.trigger(scroller);
    });
    expect(geom.getScrollTop()).toBe(20_660);
    expect(view.queryByTestId("jump-to-latest")).toBeNull();
  });

  test("recovers to bottom after mobile drawer display:none -> flex hides and reveals the same chat", async () => {
    const terry = makeConversation("cnv_terry003", "Terry");
    const messages = makeMessages(terry.id, 1, 80);

    const view = rtl.render(
      <ConversationPane
        {...basePaneProps(terry, messages, { visible: true })}
      />,
    );
    const scroller = findScroller(view.container);
    const geom = attachScrollGeometry(scroller, {
      scrollHeight: 15_000,
      clientHeight: 600,
    });
    await rtl.act(async () => {
      FakeResizeObserver.trigger(scroller);
    });
    expect(geom.getScrollTop()).toBe(14_400);

    // User opens mobile Chats drawer (`hidden` -> display:none collapses clientHeight to 0
    // and Chromium resets scrollTop to 0). A new message arrives while hidden.
    geom.setGeometry({ scrollHeight: 0, clientHeight: 0 });
    const withNewer = makeMessages(terry.id, 1, 82);
    await rtl.act(async () => {
      scroller.dispatchEvent(new window.Event("scroll"));
      FakeResizeObserver.trigger(scroller);
      view.rerender(
        <ConversationPane
          {...basePaneProps(terry, withNewer, { visible: false })}
        />,
      );
    });
    expect(geom.getScrollTop()).toBe(0);

    // User taps Terry again: pane becomes visible (`flex`), Chromium restores layout height
    // with scrollTop still at 0 until our hook recovers it.
    geom.setGeometry({ scrollHeight: 15_400, clientHeight: 600 });
    await rtl.act(async () => {
      view.rerender(
        <ConversationPane
          {...basePaneProps(terry, withNewer, { visible: true })}
        />,
      );
      FakeResizeObserver.trigger(scroller);
    });
    expect(geom.getScrollTop()).toBe(14_800);
  });

  test("user wheel & touch scroll-up disables sticking, keeps reading position on new messages & prepends, and jump button returns to latest", async () => {
    const terry = makeConversation("cnv_terry004", "Terry");
    const messages = makeMessages(terry.id, 21, 80);

    const view = rtl.render(
      <ConversationPane {...basePaneProps(terry, messages)} />,
    );
    const scroller = findScroller(view.container);
    const content = findContentWrapper(scroller);
    const geom = attachScrollGeometry(scroller, {
      scrollHeight: 15_000,
      clientHeight: 600,
    });
    await rtl.act(async () => {
      FakeResizeObserver.trigger(scroller);
    });
    expect(geom.getScrollTop()).toBe(14_400);

    // User genuinely wheels upward to read older messages.
    await rtl.act(async () => {
      scroller.dispatchEvent(
        new window.WheelEvent("wheel", { deltaY: -240, bubbles: true }),
      );
      geom.setScrollTop(6_000);
      scroller.dispatchEvent(new window.Event("scroll"));
    });

    // Overflow anchoring returns to browser auto when unpinned, and jump button appears.
    expect(scroller.style.overflowAnchor).toBe("");
    const jumpBtn = view.getByTestId("jump-to-latest");
    expect(jumpBtn.textContent).toContain("Latest");

    // Two new messages arrive at the bottom — must NOT yank user away from 6,000!
    const withTwoNew = makeMessages(terry.id, 21, 82);
    geom.setGeometry({ scrollHeight: 15_500 });
    await rtl.act(async () => {
      view.rerender(<ConversationPane {...basePaneProps(terry, withTwoNew)} />);
      FakeResizeObserver.trigger(content);
    });
    expect(geom.getScrollTop()).toBe(6_000);
    expect(view.getByTestId("jump-to-latest").textContent).toContain(
      "2 new messages",
    );

    // Prepending 20 older messages at the top must NOT yank user down OR inflate unseenCount.
    const withOlderPrepended = makeMessages(terry.id, 1, 102);
    geom.setGeometry({ scrollHeight: 19_000 });
    await rtl.act(async () => {
      view.rerender(
        <ConversationPane {...basePaneProps(terry, withOlderPrepended)} />,
      );
      FakeResizeObserver.trigger(content);
    });
    expect(geom.getScrollTop()).toBe(6_000);
    expect(view.getByTestId("jump-to-latest").textContent).toContain(
      "2 new messages",
    );

    // Clicking the jump button snaps immediately to the latest message and re-enables pinning.
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByTestId("jump-to-latest"));
    });
    expect(geom.getScrollTop()).toBe(18_400);
    expect(view.queryByTestId("jump-to-latest")).toBeNull();

    // Subsequent message follows automatically again.
    const withThirdNew = makeMessages(terry.id, 1, 103);
    geom.setGeometry({ scrollHeight: 19_300 });
    await rtl.act(async () => {
      view.rerender(
        <ConversationPane {...basePaneProps(terry, withThirdNew)} />,
      );
    });
    expect(geom.getScrollTop()).toBe(18_700);

    // Touch drag downward (scrolling viewport upward) also unpins cleanly.
    const mkTouchEvent = (type: string, clientY: number) => {
      const ev = new window.Event(type, { bubbles: true });
      const list = [{ clientY }];
      Object.defineProperty(ev, "touches", {
        value: type === "touchend" ? [] : list,
      });
      Object.defineProperty(ev, "changedTouches", { value: list });
      return ev;
    };
    await rtl.act(async () => {
      scroller.dispatchEvent(mkTouchEvent("touchstart", 200));
      scroller.dispatchEvent(mkTouchEvent("touchmove", 320));
      geom.setScrollTop(10_000);
      scroller.dispatchEvent(new window.Event("scroll"));
      scroller.dispatchEvent(mkTouchEvent("touchend", 320));
    });
    expect(view.getByTestId("jump-to-latest")).not.toBeNull();
    geom.setGeometry({ scrollHeight: 20_000 });
    await rtl.act(async () => {
      FakeResizeObserver.trigger(content);
    });
    expect(geom.getScrollTop()).toBe(10_000);
  });

  test("switching chats resets unpinned scroll state cleanly and lands at the new chat's latest message", async () => {
    const convA = makeConversation("cnv_alpha001", "Alpha");
    const convB = makeConversation(
      "cnv_beta0001",
      "Beta",
      BotId.parse("bot_beta00001"),
    );
    const msgsA = makeMessages(convA.id, 1, 60);
    const msgsB = makeMessages(convB.id, 1, 90);

    const view = rtl.render(
      <ConversationPane {...basePaneProps(convA, msgsA)} />,
    );
    const scroller = findScroller(view.container);
    const geom = attachScrollGeometry(scroller, {
      scrollHeight: 10_000,
      clientHeight: 600,
    });
    await rtl.act(async () => {
      FakeResizeObserver.trigger(scroller);
    });
    expect(geom.getScrollTop()).toBe(9_400);

    // Scroll up in Chat A.
    await rtl.act(async () => {
      scroller.dispatchEvent(
        new window.WheelEvent("wheel", { deltaY: -300, bubbles: true }),
      );
      geom.setScrollTop(2_000);
      scroller.dispatchEvent(new window.Event("scroll"));
    });
    expect(view.getByTestId("jump-to-latest")).not.toBeNull();

    // Switch to Chat B without unmounting: must reset pinning and jump to Chat B's bottom.
    geom.setGeometry({ scrollHeight: 16_000, clientHeight: 600 });
    await rtl.act(async () => {
      view.rerender(<ConversationPane {...basePaneProps(convB, msgsB)} />);
    });
    expect(geom.getScrollTop()).toBe(15_400);
    expect(view.queryByTestId("jump-to-latest")).toBeNull();
  });

  test("ChatView passes visible state to ConversationPane across mobile drawer toggles", async () => {
    const terry = makeConversation("cnv_terry005", "Terry");
    const messages = makeMessages(terry.id, 1, 50);

    const view = rtl.render(
      <ChatView
        conversations={[terry]}
        selected={terry}
        messages={messages}
        bots={[f.boss]}
        activeBotId={f.boss.id}
        onSelect={() => {}}
        onSend={async () => {}}
        initialChatsOpen={false}
      />,
    );
    const scrollers =
      view.container.querySelectorAll<HTMLElement>(".overflow-y-auto");
    // Second .overflow-y-auto is the conversation transcript (first is BotList).
    const transcriptScroller = scrollers[scrollers.length - 1];
    expect(transcriptScroller).toBeDefined();
    if (!transcriptScroller) return;

    const geom = attachScrollGeometry(transcriptScroller, {
      scrollHeight: 12_000,
      clientHeight: 600,
    });
    await rtl.act(async () => {
      FakeResizeObserver.trigger(transcriptScroller);
    });
    expect(geom.getScrollTop()).toBe(11_400);
  });

  test("app resume via visibilitychange re-pins when pinned and preserves position when scrolled up", async () => {
    const terry = makeConversation("cnv_terry006", "Terry");
    const messages = makeMessages(terry.id, 1, 50);

    const view = rtl.render(
      <ConversationPane {...basePaneProps(terry, messages)} />,
    );
    const scroller = findScroller(view.container);
    const geom = attachScrollGeometry(scroller, {
      scrollHeight: 10_000,
      clientHeight: 600,
    });
    await rtl.act(async () => {
      FakeResizeObserver.trigger(scroller);
    });
    expect(geom.getScrollTop()).toBe(9_400);

    // While backgrounded, height grows before visibility returns.
    geom.setGeometry({ scrollHeight: 13_000 });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    try {
      await rtl.act(async () => {
        document.dispatchEvent(new window.Event("visibilitychange"));
      });
      expect(geom.getScrollTop()).toBe(12_400);

      // Now user scrolls up; resuming from background must NOT yank them down.
      await rtl.act(async () => {
        scroller.dispatchEvent(
          new window.WheelEvent("wheel", { deltaY: -300, bubbles: true }),
        );
        geom.setScrollTop(4_000);
        scroller.dispatchEvent(new window.Event("scroll"));
      });
      geom.setGeometry({ scrollHeight: 14_000 });
      await rtl.act(async () => {
        document.dispatchEvent(new window.Event("visibilitychange"));
      });
      expect(geom.getScrollTop()).toBe(4_000);
    } finally {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
    }
  });

  test("TaskThreadPane opens settled tasks at the bottom, resets on task switch, and respects user scroll-up", async () => {
    const taskA: Task = {
      id: TaskId.parse("tsk_alpha001"),
      userId: f.userMessage.userId,
      botId: f.boss.id,
      conversationId: ConversationId.parse("cnv_taska01"),
      title: "Audit scroll",
      prompt: "Audit scroll",
      state: "settled",
      createdBy: { kind: "user" },
      createdAt: Date.UTC(2026, 11, 18, 10, 0, 0),
      updatedAt: Date.UTC(2026, 11, 19, 10, 0, 0),
    };
    const taskB: Task = {
      ...taskA,
      id: TaskId.parse("tsk_beta0001"),
      conversationId: ConversationId.parse("cnv_taskb01"),
      title: "Fix scroll",
    };
    const msgsA = makeMessages(taskA.conversationId, 1, 40);
    const msgsB = makeMessages(taskB.conversationId, 1, 70);

    const view = rtl.render(
      <TaskThreadPane
        task={taskA}
        routine={undefined}
        bots={[f.boss]}
        messages={msgsA}
        activeRun={undefined}
        paneVisible={true}
      />,
    );
    const scroller = findScroller(view.container);
    const geom = attachScrollGeometry(scroller, {
      scrollHeight: 8_000,
      clientHeight: 500,
    });
    await rtl.act(async () => {
      FakeResizeObserver.trigger(scroller);
    });
    // Previously failed to scroll settled tasks on open because prevShownLen started at shown.length!
    expect(geom.getScrollTop()).toBe(7_500);

    // User scrolls up in Task A.
    await rtl.act(async () => {
      scroller.dispatchEvent(
        new window.WheelEvent("wheel", { deltaY: -200, bubbles: true }),
      );
      geom.setScrollTop(1_500);
      scroller.dispatchEvent(new window.Event("scroll"));
    });
    expect(view.getByTestId("jump-to-latest")).not.toBeNull();

    // Switching to Task B resets pinning and lands at Task B's bottom.
    geom.setGeometry({ scrollHeight: 14_000, clientHeight: 500 });
    await rtl.act(async () => {
      view.rerender(
        <TaskThreadPane
          task={taskB}
          routine={undefined}
          bots={[f.boss]}
          messages={msgsB}
          activeRun={undefined}
          paneVisible={true}
        />,
      );
    });
    expect(geom.getScrollTop()).toBe(13_500);
    expect(view.queryByTestId("jump-to-latest")).toBeNull();
  });
});
