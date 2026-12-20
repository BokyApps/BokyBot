/**
 * Quoted message replies UI tests:
 * - Mobile Telegram-style swipe-to-reply (threshold, snap-back, flick, haptics,
 *   vertical-scroll, rightward-swipe, multi-touch, and `<pre>`/`<code>`/`<table>`/
 *   horizontal-scroller non-interference).
 * - Desktop hover/focus-visible reply arrow button (`aria-label="Reply to message"`).
 * - Composer reply preview bar, dismiss button, `Escape` precedence (`@mention` -> reply ->
 *   stop run), send forwarding `replyToMessageId`, clear on success, preserve on failure,
 *   and clear on conversation switch.
 * - Quoted bubble header inside `.pixel-bubble` and click-to-jump scroll + highlight.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Attachment,
  type Conversation,
  ConversationId,
  type Device,
  DeviceId,
  type Message,
  MessageId,
} from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { ChatView, type ChatViewProps } from "./index.ts";
import {
  dampSwipeOffset,
  replySenderLabel,
  replySnippet,
  resolveMessageReply,
  SWIPE_MAX_PULL_PX,
  SWIPE_TRIGGER_PX,
} from "./reply.ts";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  window.localStorage.clear();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

interface SentCall {
  text: string;
  attachmentIds: readonly Attachment["id"][] | undefined;
  clientMessageId: string | undefined;
  replyToMessageId: Message["id"] | undefined;
}

interface TouchPoint {
  clientX: number;
  clientY: number;
  identifier?: number;
  target?: EventTarget;
}

interface TouchEventOptions {
  targetTouches?: TouchPoint[];
  changedTouches?: TouchPoint[];
}

function normalizeTouches(points: TouchPoint[]) {
  return points.map((p, index) => ({
    identifier: p.identifier ?? index,
    clientX: p.clientX,
    clientY: p.clientY,
    ...(p.target !== undefined ? { target: p.target } : {}),
  }));
}

function makeTouchEvent(
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  touches: TouchPoint[],
  timeStamp?: number,
  options?: TouchEventOptions,
) {
  const event = new window.Event(type, {
    bubbles: true,
    cancelable: type === "touchmove",
  });
  const normalizedTouches = normalizeTouches(touches);
  const normalizedTargetTouches = normalizeTouches(
    options?.targetTouches ?? touches,
  );
  const normalizedChangedTouches = normalizeTouches(
    options?.changedTouches ??
      (type === "touchend" || type === "touchcancel"
        ? touches.length > 0
          ? touches
          : [{ identifier: 0, clientX: 0, clientY: 0 }]
        : touches),
  );
  Object.defineProperty(event, "touches", {
    value: normalizedTouches,
    configurable: true,
  });
  Object.defineProperty(event, "targetTouches", {
    value: normalizedTargetTouches,
    configurable: true,
  });
  Object.defineProperty(event, "changedTouches", {
    value: normalizedChangedTouches,
    configurable: true,
  });
  if (timeStamp !== undefined) {
    Object.defineProperty(event, "timeStamp", {
      value: timeStamp,
      configurable: true,
    });
  }
  return event;
}

function renderChat(over: Partial<ChatViewProps> = {}) {
  const sent: SentCall[] = [];
  const defaultMessages: Message[] = [f.userMessage, f.answer];
  const props: ChatViewProps = {
    conversations: [f.conversation],
    selected: f.conversation,
    bots: [f.boss],
    activeBotId: f.boss.id,
    messages: defaultMessages,
    onSelect: () => {},
    onSend: async (text, attachmentIds, clientMessageId, replyToMessageId) => {
      sent.push({ text, attachmentIds, clientMessageId, replyToMessageId });
    },
    ...over,
  };
  const view = rtl.render(<ChatView {...props} />);
  const q = rtl.within(view.container);
  const box = () =>
    q.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  const type = async (text: string) => {
    await rtl.act(async () => {
      rtl.fireEvent.change(box(), { target: { value: text } });
    });
  };
  const submit = async () => {
    await rtl.act(async () => {
      rtl.fireEvent.submit(box().closest("form") as HTMLFormElement);
    });
  };
  return { view, q, sent, box, type, submit, props };
}

describe("reply helpers", () => {
  test("dampSwipeOffset tracks 1:1 to threshold and caps smoothly at max pull", () => {
    expect(dampSwipeOffset(20)).toBe(0);
    expect(dampSwipeOffset(0)).toBe(0);
    expect(dampSwipeOffset(-30)).toBe(-30);
    expect(dampSwipeOffset(-SWIPE_TRIGGER_PX)).toBe(-SWIPE_TRIGGER_PX);
    const pulled = dampSwipeOffset(-180);
    expect(pulled).toBeLessThan(-SWIPE_TRIGGER_PX);
    expect(pulled).toBeGreaterThanOrEqual(-SWIPE_MAX_PULL_PX);
  });

  test("replySenderLabel and replySnippet format roles and empty text cleanly", () => {
    expect(replySenderLabel("user", "Boss")).toBe("You");
    expect(replySenderLabel("assistant", "Boss")).toBe("Boss");
    expect(replySenderLabel("assistant")).toBe("Assistant");
    expect(replySenderLabel("system", "Boss")).toBe("Email");
    expect(replySnippet("  hello \n\t world  ")).toBe("hello world");
    expect(replySnippet("   ", true)).toBe("Attachment");
    expect(replySnippet("", false)).toBe("Message");
    // Bounds long client-resolved snippets without splitting UTF-16 surrogate pairs.
    const longWithEmoji = `${"a".repeat(239)}🥑tail`;
    const bounded = replySnippet(longWithEmoji);
    expect(bounded.length).toBeLessThanOrEqual(240);
    expect(bounded).toBe("a".repeat(239));
  });

  test("resolveMessageReply prefers replyTo and falls back to messagesById", () => {
    const withQuote: Message = {
      ...f.answer,
      replyToMessageId: f.userMessage.id,
      replyTo: {
        messageId: f.userMessage.id,
        role: "user",
        text: "stored snapshot",
      },
    };
    expect(resolveMessageReply(withQuote)).toEqual(withQuote.replyTo);

    const idOnly: Message = {
      ...f.answer,
      replyToMessageId: f.userMessage.id,
    };
    const lookup = new Map<string, Message>([
      [f.userMessage.id, f.userMessage],
    ]);
    expect(resolveMessageReply(idOnly, lookup)).toEqual({
      messageId: f.userMessage.id,
      role: f.userMessage.role,
      text: f.userMessage.text,
    });
  });
});

describe("mobile swipe-to-reply gesture", () => {
  test("left swipe past threshold tracks transform, vibrates once, snaps back, selects reply and focuses composer", async () => {
    const vibrated: number[] = [];
    const origVibrate = navigator.vibrate;
    Object.defineProperty(navigator, "vibrate", {
      value: (ms: number) => {
        vibrated.push(ms);
        return true;
      },
      configurable: true,
    });
    try {
      const s = renderChat();
      const row = s.view.container.querySelector(
        `li[data-message-id="${f.answer.id}"]`,
      ) as HTMLLIElement;
      const bubble = row.querySelector(".pixel-bubble") as HTMLElement;
      const content = row.querySelector(
        '[data-testid="message-swipe-content"]',
      ) as HTMLElement;
      const indicator = row.querySelector(
        '[data-testid="swipe-reply-indicator"]',
      ) as HTMLElement;

      await rtl.act(async () => {
        bubble.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 200, clientY: 100 }], 100),
        );
        const move1 = makeTouchEvent(
          "touchmove",
          [{ clientX: 165, clientY: 102 }],
          120,
        );
        bubble.dispatchEvent(move1);
        expect(move1.defaultPrevented).toBe(true);
        expect(content.style.transform).toBe("translateX(-35px)");
        expect(content.classList.contains("message-swipe-dragging")).toBe(true);
        expect(Number(indicator.style.opacity)).toBeGreaterThan(0);
        expect(vibrated).toEqual([]);

        const move2 = makeTouchEvent(
          "touchmove",
          [{ clientX: 130, clientY: 103 }],
          150,
        );
        bubble.dispatchEvent(move2);
        expect(content.style.transform).toContain("translateX(-");
        expect(vibrated).toEqual([10]);

        // Crossing deeper does not vibrate a second time.
        bubble.dispatchEvent(
          makeTouchEvent("touchmove", [{ clientX: 100, clientY: 103 }], 180),
        );
        expect(vibrated).toEqual([10]);

        bubble.dispatchEvent(makeTouchEvent("touchend", [], 210));
      });

      // Snapped back cleanly and active dragging will-change class removed.
      expect(content.style.transform).toBe("");
      expect(content.classList.contains("message-swipe-snap")).toBe(true);
      expect(content.classList.contains("message-swipe-dragging")).toBe(false);
      expect(indicator.style.opacity).toBe("");

      // Composer reply bar is shown and composer textarea is focused.
      const bar = s.q.getByTestId("composer-reply-bar");
      expect(bar.textContent).toContain("Replying to Boss");
      expect(bar.textContent).toContain(f.answer.text);
      expect(document.activeElement).toBe(s.box());
    } finally {
      Object.defineProperty(navigator, "vibrate", {
        value: origVibrate,
        configurable: true,
      });
    }
  });

  test("short slow swipe below threshold snaps back without triggering reply", async () => {
    const s = renderChat();
    const row = s.view.container.querySelector(
      `li[data-message-id="${f.answer.id}"]`,
    ) as HTMLLIElement;
    const bubble = row.querySelector(".pixel-bubble") as HTMLElement;
    const content = row.querySelector(
      '[data-testid="message-swipe-content"]',
    ) as HTMLElement;

    await rtl.act(async () => {
      bubble.dispatchEvent(
        makeTouchEvent("touchstart", [{ clientX: 200, clientY: 100 }], 100),
      );
      bubble.dispatchEvent(
        makeTouchEvent("touchmove", [{ clientX: 176, clientY: 100 }], 250),
      );
      expect(content.style.transform).toBe("translateX(-24px)");
      bubble.dispatchEvent(makeTouchEvent("touchend", [], 400));
    });

    expect(content.style.transform).toBe("");
    expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();
  });

  test("fast leftward flick past flick distance triggers reply", async () => {
    const s = renderChat();
    const row = s.view.container.querySelector(
      `li[data-message-id="${f.userMessage.id}"]`,
    ) as HTMLLIElement;
    const bubble = row.querySelector(".pixel-bubble") as HTMLElement;

    await rtl.act(async () => {
      bubble.dispatchEvent(
        makeTouchEvent("touchstart", [{ clientX: 200, clientY: 100 }], 100),
      );
      bubble.dispatchEvent(
        makeTouchEvent("touchmove", [{ clientX: 166, clientY: 101 }], 120),
      );
      bubble.dispatchEvent(makeTouchEvent("touchend", [], 125));
    });

    const bar = s.q.getByTestId("composer-reply-bar");
    expect(bar.textContent).toContain("Replying to You");
  });

  test("vertical scroll never calls preventDefault, never shifts bubble, and never triggers reply", async () => {
    const s = renderChat();
    const row = s.view.container.querySelector(
      `li[data-message-id="${f.answer.id}"]`,
    ) as HTMLLIElement;
    const bubble = row.querySelector(".pixel-bubble") as HTMLElement;
    const content = row.querySelector(
      '[data-testid="message-swipe-content"]',
    ) as HTMLElement;

    await rtl.act(async () => {
      bubble.dispatchEvent(
        makeTouchEvent("touchstart", [{ clientX: 200, clientY: 100 }], 100),
      );
      const move1 = makeTouchEvent(
        "touchmove",
        [{ clientX: 192, clientY: 130 }],
        120,
      );
      bubble.dispatchEvent(move1);
      expect(move1.defaultPrevented).toBe(false);
      expect(content.style.transform).toBe("");

      // Even if finger drifts left later during the same scroll gesture, axis stays vertical.
      const move2 = makeTouchEvent(
        "touchmove",
        [{ clientX: 100, clientY: 160 }],
        150,
      );
      bubble.dispatchEvent(move2);
      expect(move2.defaultPrevented).toBe(false);
      expect(content.style.transform).toBe("");
      bubble.dispatchEvent(makeTouchEvent("touchend", [], 180));
    });

    expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();
  });

  test("rightward swipe and multi-touch never interfere or trigger reply", async () => {
    const s = renderChat();
    const row = s.view.container.querySelector(
      `li[data-message-id="${f.answer.id}"]`,
    ) as HTMLLIElement;
    const bubble = row.querySelector(".pixel-bubble") as HTMLElement;
    const content = row.querySelector(
      '[data-testid="message-swipe-content"]',
    ) as HTMLElement;

    await rtl.act(async () => {
      bubble.dispatchEvent(
        makeTouchEvent("touchstart", [{ clientX: 50, clientY: 100 }], 100),
      );
      const rightMove = makeTouchEvent(
        "touchmove",
        [{ clientX: 140, clientY: 100 }],
        130,
      );
      bubble.dispatchEvent(rightMove);
      expect(rightMove.defaultPrevented).toBe(false);
      expect(content.style.transform).toBe("");
      bubble.dispatchEvent(makeTouchEvent("touchend", [], 160));

      // Multi-touch gesture ignored.
      bubble.dispatchEvent(
        makeTouchEvent(
          "touchstart",
          [
            { clientX: 200, clientY: 100 },
            { clientX: 220, clientY: 120 },
          ],
          200,
        ),
      );
      bubble.dispatchEvent(
        makeTouchEvent(
          "touchmove",
          [
            { clientX: 100, clientY: 100 },
            { clientX: 120, clientY: 120 },
          ],
          230,
        ),
      );
      bubble.dispatchEvent(makeTouchEvent("touchend", [], 260));
    });

    expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();
  });

  test("touch starting inside <pre>, <code>, <table>, or a horizontal scroller does not trigger swipe-to-reply", async () => {
    const codeMsg: Message = {
      ...f.answer,
      id: MessageId.parse("msg_codeblock01"),
      text: "```ts\nconst veryLongLine = 1234567890;\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
    };
    const s = renderChat({ messages: [codeMsg] });
    const row = s.view.container.querySelector(
      `li[data-message-id="${codeMsg.id}"]`,
    ) as HTMLLIElement;
    const content = row.querySelector(
      '[data-testid="message-swipe-content"]',
    ) as HTMLElement;
    const pre = row.querySelector("pre") as HTMLElement;
    const code = row.querySelector("code") as HTMLElement;
    const tableCell = row.querySelector("td") as HTMLElement;
    expect(pre).toBeTruthy();
    expect(code).toBeTruthy();
    expect(tableCell).toBeTruthy();

    for (const target of [pre, code, tableCell]) {
      await rtl.act(async () => {
        target.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 200, clientY: 100 }], 100),
        );
        const move = makeTouchEvent(
          "touchmove",
          [{ clientX: 110, clientY: 100 }],
          130,
        );
        target.dispatchEvent(move);
        expect(move.defaultPrevented).toBe(false);
        expect(content.style.transform).toBe("");
        target.dispatchEvent(makeTouchEvent("touchend", [], 160));
      });
    }

    // Also verify a generic overflowing horizontal scroller inside the row.
    const scroller = document.createElement("div");
    scroller.style.overflowX = "auto";
    Object.defineProperty(scroller, "scrollWidth", {
      value: 400,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientWidth", {
      value: 150,
      configurable: true,
    });
    row.querySelector(".pixel-bubble")?.appendChild(scroller);

    await rtl.act(async () => {
      scroller.dispatchEvent(
        makeTouchEvent("touchstart", [{ clientX: 200, clientY: 100 }], 200),
      );
      const move = makeTouchEvent(
        "touchmove",
        [{ clientX: 110, clientY: 100 }],
        230,
      );
      scroller.dispatchEvent(move);
      expect(move.defaultPrevented).toBe(false);
      expect(content.style.transform).toBe("");
      scroller.dispatchEvent(makeTouchEvent("touchend", [], 260));
    });

    expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();
  });

  test("viewport right/left edge swipes, active text selections, and long-press holds do not hijack into swipe-to-reply", async () => {
    const origWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      value: 390,
      configurable: true,
    });
    const origGetSelection = window.getSelection;
    try {
      const s = renderChat();
      const row = s.view.container.querySelector(
        `li[data-message-id="${f.answer.id}"]`,
      ) as HTMLLIElement;
      const bubble = row.querySelector(".pixel-bubble") as HTMLElement;
      const content = row.querySelector(
        '[data-testid="message-swipe-content"]',
      ) as HTMLElement;

      // 1. Right-edge Android Back / iOS Forward swipe (clientX within 16px of right edge).
      await rtl.act(async () => {
        bubble.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 380, clientY: 100 }], 100),
        );
        const move = makeTouchEvent(
          "touchmove",
          [{ clientX: 300, clientY: 100 }],
          130,
        );
        bubble.dispatchEvent(move);
        expect(move.defaultPrevented).toBe(false);
        expect(content.style.transform).toBe("");
        bubble.dispatchEvent(makeTouchEvent("touchend", [], 160));
      });

      // 2. Stationary long-press (>500ms) followed by drag left yields to mobile text selection.
      await rtl.act(async () => {
        bubble.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 200, clientY: 100 }], 100),
        );
        const lateMove = makeTouchEvent(
          "touchmove",
          [{ clientX: 120, clientY: 100 }],
          650,
        );
        bubble.dispatchEvent(lateMove);
        expect(lateMove.defaultPrevented).toBe(false);
        expect(content.style.transform).toBe("");
        bubble.dispatchEvent(makeTouchEvent("touchend", [], 680));
      });

      // 3. Active non-collapsed text selection inside THIS row aborts swipe capture.
      window.getSelection = (() => ({
        isCollapsed: false,
        anchorNode: bubble,
        focusNode: bubble,
        containsNode: (node: Node) => node.contains(bubble),
      })) as unknown as typeof window.getSelection;
      await rtl.act(async () => {
        bubble.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 200, clientY: 100 }], 100),
        );
        const selMove = makeTouchEvent(
          "touchmove",
          [{ clientX: 120, clientY: 100 }],
          130,
        );
        bubble.dispatchEvent(selMove);
        expect(selMove.defaultPrevented).toBe(false);
        expect(content.style.transform).toBe("");
        bubble.dispatchEvent(makeTouchEvent("touchend", [], 160));
      });

      expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        value: origWidth,
        configurable: true,
      });
      window.getSelection = origGetSelection;
    }
  });

  test("works reliably across 3+ consecutive swipes on different messages and repeat swipe on the same message", async () => {
    const msg3: Message = {
      ...f.answer,
      id: MessageId.parse("msg_third000001"),
      text: "Third message in the conversation",
      createdAt: f.answer.createdAt + 1000,
    };
    const s = renderChat({ messages: [f.userMessage, f.answer, msg3] });

    const swipeMessage = async (
      messageId: Message["id"],
      expectedSender: string,
      expectedSnippet: string,
      baseTime: number,
    ) => {
      const row = s.view.container.querySelector(
        `li[data-message-id="${messageId}"]`,
      ) as HTMLLIElement;
      const bubble = row.querySelector(".pixel-bubble") as HTMLElement;
      const content = row.querySelector(
        '[data-testid="message-swipe-content"]',
      ) as HTMLElement;
      const indicator = row.querySelector(
        '[data-testid="swipe-reply-indicator"]',
      ) as HTMLElement;

      await rtl.act(async () => {
        bubble.dispatchEvent(
          makeTouchEvent(
            "touchstart",
            [{ clientX: 260, clientY: 120, identifier: 1 }],
            baseTime,
          ),
        );
        bubble.dispatchEvent(
          makeTouchEvent(
            "touchmove",
            [{ clientX: 210, clientY: 121, identifier: 1 }],
            baseTime + 20,
          ),
        );
        bubble.dispatchEvent(
          makeTouchEvent(
            "touchmove",
            [{ clientX: 170, clientY: 121, identifier: 1 }],
            baseTime + 45,
          ),
        );
        bubble.dispatchEvent(
          makeTouchEvent("touchend", [], baseTime + 70, {
            changedTouches: [{ clientX: 170, clientY: 121, identifier: 1 }],
          }),
        );
      });

      const bar = s.q.getByTestId("composer-reply-bar");
      expect(bar.textContent).toContain(`Replying to ${expectedSender}`);
      expect(bar.textContent).toContain(expectedSnippet);
      expect(document.activeElement).toBe(s.box());

      // Simulate snap-back transition finishing and verify no stale classes/styles remain.
      await rtl.act(async () => {
        content.dispatchEvent(new window.Event("transitionend"));
        indicator.dispatchEvent(new window.Event("transitionend"));
      });
      expect(content.classList.contains("message-swipe-dragging")).toBe(false);
      expect(content.classList.contains("message-swipe-snap")).toBe(false);
      expect(indicator.classList.contains("message-swipe-dragging")).toBe(
        false,
      );
      expect(indicator.classList.contains("message-swipe-snap")).toBe(false);
      expect(content.style.transform).toBe("");
      expect(indicator.style.transform).toBe("");
      expect(indicator.style.opacity).toBe("");
    };

    // Swipe 1: user message
    await swipeMessage(f.userMessage.id, "You", f.userMessage.text, 100);
    // Swipe 2: first bot message
    await swipeMessage(f.answer.id, "Boss", f.answer.text, 500);
    // Swipe 3: third message
    await swipeMessage(msg3.id, "Boss", msg3.text, 900);
    // Swipe 4: repeat swipe on the same third message
    await swipeMessage(msg3.id, "Boss", msg3.text, 1300);
  });

  test("re-focuses already-focused composer textarea via blur-then-focus and moves cursor to end", async () => {
    const s = renderChat();
    const box = s.box();
    await s.type("draft text");
    box.focus();
    box.setSelectionRange(2, 2);
    expect(document.activeElement).toBe(box);

    const calls: string[] = [];
    const origBlur = box.blur.bind(box);
    const origFocus = box.focus.bind(box);
    box.blur = () => {
      calls.push("blur");
      origBlur();
    };
    box.focus = (options?: FocusOptions) => {
      calls.push(options?.preventScroll ? "focus:preventScroll" : "focus");
      origFocus(options);
    };

    const swipeRow = async (messageId: Message["id"], t: number) => {
      const bubble = s.view.container.querySelector(
        `li[data-message-id="${messageId}"] .pixel-bubble`,
      ) as HTMLElement;
      await rtl.act(async () => {
        bubble.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 240, clientY: 100 }], t),
        );
        bubble.dispatchEvent(
          makeTouchEvent("touchmove", [{ clientX: 150, clientY: 100 }], t + 30),
        );
        bubble.dispatchEvent(makeTouchEvent("touchend", [], t + 50));
      });
    };

    await swipeRow(f.answer.id, 100);
    expect(calls).toEqual(["blur", "focus:preventScroll"]);
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe("draft text".length);
    expect(box.selectionEnd).toBe("draft text".length);

    // A second swipe while still focused must blur and re-focus again.
    calls.length = 0;
    await swipeRow(f.userMessage.id, 300);
    expect(calls).toEqual(["blur", "focus:preventScroll"]);
    expect(document.activeElement).toBe(box);
  });

  test("expanded selection in another bubble or composer does not block swiping this row, while selection in this row does", async () => {
    const origGetSelection = window.getSelection;
    try {
      const s = renderChat();
      const userBubble = s.view.container.querySelector(
        `li[data-message-id="${f.userMessage.id}"] .pixel-bubble`,
      ) as HTMLElement;
      const botBubble = s.view.container.querySelector(
        `li[data-message-id="${f.answer.id}"] .pixel-bubble`,
      ) as HTMLElement;
      const botContent = s.view.container.querySelector(
        `li[data-message-id="${f.answer.id}"] [data-testid="message-swipe-content"]`,
      ) as HTMLElement;

      // Selection lives inside the user bubble: swiping the bot bubble MUST still work.
      window.getSelection = (() => ({
        isCollapsed: false,
        anchorNode: userBubble,
        focusNode: userBubble,
        containsNode: (node: Node) => node.contains(userBubble),
      })) as unknown as typeof window.getSelection;

      await rtl.act(async () => {
        botBubble.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 240, clientY: 100 }], 100),
        );
        botBubble.dispatchEvent(
          makeTouchEvent("touchmove", [{ clientX: 160, clientY: 100 }], 130),
        );
        botBubble.dispatchEvent(makeTouchEvent("touchend", [], 160));
      });
      expect(s.q.getByTestId("composer-reply-bar").textContent).toContain(
        f.answer.text,
      );

      // Selection inside the composer input does NOT block swiping the user bubble either.
      const composerBox = s.box();
      window.getSelection = (() => ({
        isCollapsed: false,
        anchorNode: composerBox,
        focusNode: composerBox,
        containsNode: (node: Node) => node.contains(composerBox),
      })) as unknown as typeof window.getSelection;

      await rtl.act(async () => {
        userBubble.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 240, clientY: 100 }], 200),
        );
        userBubble.dispatchEvent(
          makeTouchEvent("touchmove", [{ clientX: 160, clientY: 100 }], 230),
        );
        userBubble.dispatchEvent(makeTouchEvent("touchend", [], 260));
      });
      expect(s.q.getByTestId("composer-reply-bar").textContent).toContain(
        f.userMessage.text,
      );

      // Selection inside the bot bubble DOES block swiping the bot bubble.
      window.getSelection = (() => ({
        isCollapsed: false,
        anchorNode: botBubble,
        focusNode: botBubble,
        containsNode: (node: Node) => node.contains(botBubble),
      })) as unknown as typeof window.getSelection;

      await rtl.act(async () => {
        botBubble.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 240, clientY: 100 }], 300),
        );
        const blockedMove = makeTouchEvent(
          "touchmove",
          [{ clientX: 150, clientY: 100 }],
          330,
        );
        botBubble.dispatchEvent(blockedMove);
        expect(blockedMove.defaultPrevented).toBe(false);
        expect(botContent.style.transform).toBe("");
        botBubble.dispatchEvent(makeTouchEvent("touchend", [], 360));
      });
      // Reply bar remained on userMessage instead of switching to answer.
      expect(s.q.getByTestId("composer-reply-bar").textContent).toContain(
        f.userMessage.text,
      );
    } finally {
      window.getSelection = origGetSelection;
    }
  });

  test("tracks active touch by identifier so stray touches elsewhere on the page do not break the swipe", async () => {
    const s = renderChat();
    const row = s.view.container.querySelector(
      `li[data-message-id="${f.answer.id}"]`,
    ) as HTMLLIElement;
    const bubble = row.querySelector(".pixel-bubble") as HTMLElement;
    const content = row.querySelector(
      '[data-testid="message-swipe-content"]',
    ) as HTMLElement;

    await rtl.act(async () => {
      // Active swipe finger (id=7) touches down on row.
      bubble.dispatchEvent(
        makeTouchEvent(
          "touchstart",
          [{ identifier: 7, clientX: 250, clientY: 100 }],
          100,
        ),
      );
      // Stray finger (id=99) is resting elsewhere on the page (in touches, NOT targetTouches).
      const move1 = makeTouchEvent(
        "touchmove",
        [
          { identifier: 99, clientX: 20, clientY: 400 },
          { identifier: 7, clientX: 210, clientY: 101 },
        ],
        125,
        {
          targetTouches: [{ identifier: 7, clientX: 210, clientY: 101 }],
          changedTouches: [{ identifier: 7, clientX: 210, clientY: 101 }],
        },
      );
      bubble.dispatchEvent(move1);
      expect(move1.defaultPrevented).toBe(true);
      expect(content.style.transform).toBe("translateX(-40px)");

      // Stray finger (id=99) lifts: tracked swipe (id=7) stays active.
      bubble.dispatchEvent(
        makeTouchEvent(
          "touchend",
          [{ identifier: 7, clientX: 210, clientY: 101 }],
          140,
          {
            targetTouches: [{ identifier: 7, clientX: 210, clientY: 101 }],
            changedTouches: [{ identifier: 99, clientX: 20, clientY: 400 }],
          },
        ),
      );
      expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();

      // Tracked finger (id=7) continues past threshold and releases.
      bubble.dispatchEvent(
        makeTouchEvent(
          "touchmove",
          [{ identifier: 7, clientX: 180, clientY: 101 }],
          160,
          {
            targetTouches: [{ identifier: 7, clientX: 180, clientY: 101 }],
            changedTouches: [{ identifier: 7, clientX: 180, clientY: 101 }],
          },
        ),
      );
      bubble.dispatchEvent(
        makeTouchEvent("touchend", [], 180, {
          targetTouches: [],
          changedTouches: [{ identifier: 7, clientX: 180, clientY: 101 }],
        }),
      );
    });

    expect(s.q.getByTestId("composer-reply-bar").textContent).toContain(
      f.answer.text,
    );
  });

  test("320ms pause before dragging still swipes, while contextmenu aborts cleanly", async () => {
    const origWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      value: 390,
      configurable: true,
    });
    try {
      const s = renderChat();
      const userBubble = s.view.container.querySelector(
        `li[data-message-id="${f.userMessage.id}"] .pixel-bubble`,
      ) as HTMLElement;
      const botRow = s.view.container.querySelector(
        `li[data-message-id="${f.answer.id}"]`,
      ) as HTMLLIElement;
      const botBubble = botRow.querySelector(".pixel-bubble") as HTMLElement;
      const botContent = botRow.querySelector(
        '[data-testid="message-swipe-content"]',
      ) as HTMLElement;

      // 320ms pause before drag (< 500ms threshold) and starting 25px from right edge (> 16px guard) succeeds.
      await rtl.act(async () => {
        userBubble.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 365, clientY: 100 }], 100),
        );
        const move = makeTouchEvent(
          "touchmove",
          [{ clientX: 290, clientY: 101 }],
          420,
        );
        userBubble.dispatchEvent(move);
        expect(move.defaultPrevented).toBe(true);
        userBubble.dispatchEvent(makeTouchEvent("touchend", [], 450));
      });
      expect(s.q.getByTestId("composer-reply-bar").textContent).toContain(
        f.userMessage.text,
      );

      // contextmenu mid-gesture aborts cleanly and prevents reply switch.
      await rtl.act(async () => {
        botBubble.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 240, clientY: 100 }], 500),
        );
        botBubble.dispatchEvent(
          makeTouchEvent("touchmove", [{ clientX: 160, clientY: 100 }], 530),
        );
        expect(botContent.classList.contains("message-swipe-dragging")).toBe(
          true,
        );
        botBubble.dispatchEvent(
          new window.Event("contextmenu", { bubbles: true, cancelable: true }),
        );
        expect(botContent.classList.contains("message-swipe-dragging")).toBe(
          false,
        );
        expect(botContent.style.transform).toBe("");
        botBubble.dispatchEvent(makeTouchEvent("touchend", [], 560));
      });
      // Still replying to userMessage, not bot answer.
      expect(s.q.getByTestId("composer-reply-bar").textContent).toContain(
        f.userMessage.text,
      );
    } finally {
      Object.defineProperty(window, "innerWidth", {
        value: origWidth,
        configurable: true,
      });
    }
  });

  test("starting a new touch during snap-back cancels snap-back cleanly and triggers next swipe", async () => {
    const s = renderChat();
    const row = s.view.container.querySelector(
      `li[data-message-id="${f.answer.id}"]`,
    ) as HTMLLIElement;
    const bubble = row.querySelector(".pixel-bubble") as HTMLElement;
    const content = row.querySelector(
      '[data-testid="message-swipe-content"]',
    ) as HTMLElement;
    const indicator = row.querySelector(
      '[data-testid="swipe-reply-indicator"]',
    ) as HTMLElement;

    // First swipe enters snap-back (no transitionend yet).
    await rtl.act(async () => {
      bubble.dispatchEvent(
        makeTouchEvent("touchstart", [{ clientX: 250, clientY: 100 }], 100),
      );
      bubble.dispatchEvent(
        makeTouchEvent("touchmove", [{ clientX: 170, clientY: 100 }], 130),
      );
      bubble.dispatchEvent(makeTouchEvent("touchend", [], 150));
    });
    expect(content.classList.contains("message-swipe-snap")).toBe(true);
    expect(indicator.classList.contains("message-swipe-snap")).toBe(true);

    // Dismiss reply bar, then immediately touch again during snap-back.
    await rtl.act(async () => {
      rtl.fireEvent.click(s.q.getByRole("button", { name: "Cancel reply" }));
    });
    expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();

    await rtl.act(async () => {
      bubble.dispatchEvent(
        makeTouchEvent("touchstart", [{ clientX: 250, clientY: 100 }], 200),
      );
      expect(content.classList.contains("message-swipe-snap")).toBe(false);
      expect(content.classList.contains("message-swipe-dragging")).toBe(false);
      expect(indicator.classList.contains("message-swipe-snap")).toBe(false);
      expect(content.style.transform).toBe("");
      expect(indicator.style.opacity).toBe("");

      bubble.dispatchEvent(
        makeTouchEvent("touchmove", [{ clientX: 165, clientY: 100 }], 230),
      );
      bubble.dispatchEvent(makeTouchEvent("touchend", [], 255));
    });

    expect(s.q.getByTestId("composer-reply-bar").textContent).toContain(
      f.answer.text,
    );
  });

  test("multi-touch pinch across distinct descendants of the same row aborts swipe while a stray touch outside the row does not", async () => {
    const s = renderChat();
    const botRow = s.view.container.querySelector(
      `li[data-message-id="${f.answer.id}"]`,
    ) as HTMLLIElement;
    const botBubble = botRow.querySelector(".pixel-bubble") as HTMLElement;
    const botTimestamp = botRow.querySelector(
      '[data-testid="message-timestamp"]',
    ) as HTMLElement;
    const botContent = botRow.querySelector(
      '[data-testid="message-swipe-content"]',
    ) as HTMLElement;
    const userBubble = s.view.container.querySelector(
      `li[data-message-id="${f.userMessage.id}"] .pixel-bubble`,
    ) as HTMLElement;

    // 1. Pinch across two different descendants of the same row: targetTouches has 1 touch
    //    on botBubble, while e.touches has a second finger on botTimestamp inside the same row.
    await rtl.act(async () => {
      botBubble.dispatchEvent(
        makeTouchEvent(
          "touchstart",
          [{ identifier: 1, clientX: 250, clientY: 100, target: botBubble }],
          100,
        ),
      );
      botBubble.dispatchEvent(
        makeTouchEvent(
          "touchmove",
          [{ identifier: 1, clientX: 210, clientY: 100, target: botBubble }],
          120,
        ),
      );
      expect(botContent.classList.contains("message-swipe-dragging")).toBe(
        true,
      );

      // Second finger lands on timestamp descendant of the same row -> pinch must abort cleanly!
      botBubble.dispatchEvent(
        makeTouchEvent(
          "touchmove",
          [
            { identifier: 1, clientX: 160, clientY: 100, target: botBubble },
            {
              identifier: 2,
              clientX: 220,
              clientY: 115,
              target: botTimestamp,
            },
          ],
          140,
          {
            targetTouches: [
              { identifier: 1, clientX: 160, clientY: 100, target: botBubble },
            ],
            changedTouches: [
              { identifier: 1, clientX: 160, clientY: 100, target: botBubble },
            ],
          },
        ),
      );
      expect(botContent.classList.contains("message-swipe-dragging")).toBe(
        false,
      );
      expect(botContent.style.transform).toBe("");
      botBubble.dispatchEvent(
        makeTouchEvent("touchend", [], 160, {
          changedTouches: [
            { identifier: 1, clientX: 160, clientY: 100, target: botBubble },
          ],
        }),
      );
    });
    expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();

    // 2. Stray finger resting on a different row (outside botRow) must NOT abort the swipe.
    await rtl.act(async () => {
      botBubble.dispatchEvent(
        makeTouchEvent(
          "touchstart",
          [
            { identifier: 99, clientX: 40, clientY: 40, target: userBubble },
            { identifier: 3, clientX: 250, clientY: 100, target: botBubble },
          ],
          200,
          {
            targetTouches: [
              { identifier: 3, clientX: 250, clientY: 100, target: botBubble },
            ],
            changedTouches: [
              { identifier: 3, clientX: 250, clientY: 100, target: botBubble },
            ],
          },
        ),
      );
      botBubble.dispatchEvent(
        makeTouchEvent(
          "touchmove",
          [
            { identifier: 99, clientX: 40, clientY: 40, target: userBubble },
            { identifier: 3, clientX: 160, clientY: 100, target: botBubble },
          ],
          230,
          {
            targetTouches: [
              { identifier: 3, clientX: 160, clientY: 100, target: botBubble },
            ],
            changedTouches: [
              { identifier: 3, clientX: 160, clientY: 100, target: botBubble },
            ],
          },
        ),
      );
      botBubble.dispatchEvent(
        makeTouchEvent(
          "touchend",
          [{ identifier: 99, clientX: 40, clientY: 40, target: userBubble }],
          250,
          {
            targetTouches: [],
            changedTouches: [
              { identifier: 3, clientX: 160, clientY: 100, target: botBubble },
            ],
          },
        ),
      );
    });
    expect(s.q.getByTestId("composer-reply-bar").textContent).toContain(
      f.answer.text,
    );
  });

  test("clears message-swipe-snap on transitioncancel and skips snap class under prefers-reduced-motion: reduce", async () => {
    const s = renderChat();
    const row = s.view.container.querySelector(
      `li[data-message-id="${f.answer.id}"]`,
    ) as HTMLLIElement;
    const bubble = row.querySelector(".pixel-bubble") as HTMLElement;
    const content = row.querySelector(
      '[data-testid="message-swipe-content"]',
    ) as HTMLElement;
    const indicator = row.querySelector(
      '[data-testid="swipe-reply-indicator"]',
    ) as HTMLElement;

    // 1. transitioncancel removes message-swipe-snap on both content and icon.
    await rtl.act(async () => {
      bubble.dispatchEvent(
        makeTouchEvent("touchstart", [{ clientX: 250, clientY: 100 }], 100),
      );
      bubble.dispatchEvent(
        makeTouchEvent("touchmove", [{ clientX: 170, clientY: 100 }], 130),
      );
      bubble.dispatchEvent(makeTouchEvent("touchend", [], 150));
    });
    expect(content.classList.contains("message-swipe-snap")).toBe(true);
    expect(indicator.classList.contains("message-swipe-snap")).toBe(true);

    await rtl.act(async () => {
      content.dispatchEvent(new window.Event("transitioncancel"));
      indicator.dispatchEvent(new window.Event("transitioncancel"));
    });
    expect(content.classList.contains("message-swipe-snap")).toBe(false);
    expect(indicator.classList.contains("message-swipe-snap")).toBe(false);

    // 2. prefers-reduced-motion: reduce clears swipe classes immediately without adding message-swipe-snap.
    const origMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      await rtl.act(async () => {
        bubble.dispatchEvent(
          makeTouchEvent("touchstart", [{ clientX: 250, clientY: 100 }], 300),
        );
        bubble.dispatchEvent(
          makeTouchEvent("touchmove", [{ clientX: 170, clientY: 100 }], 330),
        );
        bubble.dispatchEvent(makeTouchEvent("touchend", [], 350));
      });
      expect(content.classList.contains("message-swipe-dragging")).toBe(false);
      expect(content.classList.contains("message-swipe-snap")).toBe(false);
      expect(indicator.classList.contains("message-swipe-dragging")).toBe(
        false,
      );
      expect(indicator.classList.contains("message-swipe-snap")).toBe(false);
      expect(content.style.transform).toBe("");
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  test("on iOS Safari, skips blur-before-focus when the soft keyboard is open, and blurs when closed", async () => {
    const origUaDesc = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    const origInnerHeightDesc = Object.getOwnPropertyDescriptor(
      window,
      "innerHeight",
    );
    const origVisualViewportDesc = Object.getOwnPropertyDescriptor(
      window,
      "visualViewport",
    );
    let vvHeight = 500;
    try {
      Object.defineProperty(navigator, "userAgent", {
        value:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        configurable: true,
      });
      Object.defineProperty(window, "innerHeight", {
        value: 844,
        configurable: true,
      });
      Object.defineProperty(window, "visualViewport", {
        get: () => ({ height: vvHeight }),
        configurable: true,
      });

      const s = renderChat();
      const box = s.box();
      box.focus();
      const calls: string[] = [];
      const origBlur = box.blur.bind(box);
      const origFocus = box.focus.bind(box);
      box.blur = () => {
        calls.push("blur");
        origBlur();
      };
      box.focus = (options?: FocusOptions) => {
        calls.push(options?.preventScroll ? "focus:preventScroll" : "focus");
        origFocus(options);
      };

      const swipeRow = async (messageId: Message["id"], t: number) => {
        const bubble = s.view.container.querySelector(
          `li[data-message-id="${messageId}"] .pixel-bubble`,
        ) as HTMLElement;
        await rtl.act(async () => {
          bubble.dispatchEvent(
            makeTouchEvent("touchstart", [{ clientX: 240, clientY: 100 }], t),
          );
          bubble.dispatchEvent(
            makeTouchEvent(
              "touchmove",
              [{ clientX: 150, clientY: 100 }],
              t + 30,
            ),
          );
          bubble.dispatchEvent(makeTouchEvent("touchend", [], t + 50));
        });
      };

      // Keyboard open (844 - 500 = 344 > 100): must NOT blur on iOS Safari.
      await swipeRow(f.answer.id, 100);
      expect(calls).toEqual(["focus:preventScroll"]);

      // Keyboard closed (844 - 844 = 0 <= 100): blurs then focuses cleanly.
      calls.length = 0;
      vvHeight = 844;
      await swipeRow(f.userMessage.id, 300);
      expect(calls).toEqual(["blur", "focus:preventScroll"]);
    } finally {
      if (origUaDesc) {
        Object.defineProperty(navigator, "userAgent", origUaDesc);
      }
      if (origInnerHeightDesc) {
        Object.defineProperty(window, "innerHeight", origInnerHeightDesc);
      }
      if (origVisualViewportDesc) {
        Object.defineProperty(window, "visualViewport", origVisualViewportDesc);
      } else {
        delete (window as { visualViewport?: unknown }).visualViewport;
      }
    }
  });
});

describe("desktop reply button, composer reply bar, Escape precedence, and sending", () => {
  test("reply arrow button on messages sets reply bar, focuses composer, and forwards replyToMessageId", async () => {
    const divider: Message = {
      ...f.answer,
      id: MessageId.parse("msg_divider0001"),
      role: "system",
      text: "",
      boundary: { kind: "restart" },
    };
    const s = renderChat({ messages: [f.userMessage, divider, f.answer] });
    const buttons = s.q.getAllByRole("button", { name: "Reply to message" });
    // User + assistant rows have reply buttons; boundary divider does not.
    expect(buttons).toHaveLength(2);

    await rtl.act(async () => {
      rtl.fireEvent.click(buttons[1] as HTMLButtonElement);
    });

    const bar = s.q.getByTestId("composer-reply-bar");
    expect(bar.textContent).toContain("Replying to Boss");
    expect(bar.textContent).toContain(f.answer.text);
    expect(document.activeElement).toBe(s.box());

    await s.type("Can you expand on that?");
    await s.submit();

    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]?.text).toBe("Can you expand on that?");
    expect(s.sent[0]?.replyToMessageId).toBe(f.answer.id);
    // Reply bar clears after a successful send.
    expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();
  });

  test("cancel button dismisses reply bar and failed send preserves reply bar", async () => {
    let shouldFail = true;
    const sent: SentCall[] = [];
    const s = renderChat({
      onSend: async (
        text,
        attachmentIds,
        clientMessageId,
        replyToMessageId,
      ) => {
        if (shouldFail) throw new Error("network down");
        sent.push({ text, attachmentIds, clientMessageId, replyToMessageId });
      },
    });
    const buttons = s.q.getAllByRole("button", { name: "Reply to message" });
    await rtl.act(async () => {
      rtl.fireEvent.click(buttons[0] as HTMLButtonElement);
    });
    expect(s.q.getByTestId("composer-reply-bar").textContent).toContain(
      "Replying to You",
    );

    // Cancel button clears it.
    await rtl.act(async () => {
      rtl.fireEvent.click(s.q.getByRole("button", { name: "Cancel reply" }));
    });
    expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();

    // Select reply again, fail send -> reply bar stays so retry keeps replyToMessageId.
    await rtl.act(async () => {
      rtl.fireEvent.click(buttons[1] as HTMLButtonElement);
    });
    await s.type("retry me");
    await s.submit();
    expect(s.q.getByTestId("composer-reply-bar")).toBeTruthy();
    expect(s.box().value).toBe("retry me");

    // Retry succeeds -> forwards replyToMessageId and clears bar.
    shouldFail = false;
    await s.submit();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.replyToMessageId).toBe(f.answer.id);
    expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();
  });

  test("Escape precedence: 1. mention menu, 2. active reply bar, 3. stop active run", async () => {
    const stopped: string[] = [];
    const device: Device = {
      ...f.pc,
      id: DeviceId.parse("dev_laptop0001"),
      name: "Laptop",
    };
    const s = renderChat({
      devices: [device],
      activeRun: { ...f.run, status: "running" },
      onStopRun: (runId) => {
        stopped.push(runId);
      },
    });

    // Pick a reply target first.
    const buttons = s.q.getAllByRole("button", { name: "Reply to message" });
    await rtl.act(async () => {
      rtl.fireEvent.click(buttons[1] as HTMLButtonElement);
    });
    expect(s.q.getByTestId("composer-reply-bar")).toBeTruthy();

    // Open @mention completion popup.
    await rtl.act(async () => {
      const el = s.box();
      rtl.fireEvent.change(el, { target: { value: "@lap" } });
      el.setSelectionRange(4, 4);
      rtl.fireEvent.select(el);
    });
    expect(s.q.getByRole("list", { name: "Mention a device" })).toBeTruthy();

    // 1st Escape dismisses mention popup only.
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(s.box(), { key: "Escape" });
    });
    expect(s.q.queryByRole("list", { name: "Mention a device" })).toBeNull();
    expect(s.q.getByTestId("composer-reply-bar")).toBeTruthy();
    expect(stopped).toEqual([]);

    // 2nd Escape clears reply bar without stopping the active run.
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(s.box(), { key: "Escape" });
    });
    expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();
    expect(stopped).toEqual([]);

    // 3rd Escape stops the active run.
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(s.box(), { key: "Escape" });
    });
    expect(stopped).toEqual([f.run.id]);
  });

  test("switching conversations clears the active reply bar", async () => {
    const otherConv: Conversation = {
      ...f.conversation,
      id: ConversationId.parse("cnv_other00001"),
      title: "Other topic",
    };
    const s = renderChat({ conversations: [f.conversation, otherConv] });
    const buttons = s.q.getAllByRole("button", { name: "Reply to message" });
    await rtl.act(async () => {
      rtl.fireEvent.click(buttons[0] as HTMLButtonElement);
    });
    expect(s.q.getByTestId("composer-reply-bar")).toBeTruthy();

    s.view.rerender(
      <ChatView {...s.props} selected={otherConv} messages={[]} />,
    );
    expect(s.q.queryByTestId("composer-reply-bar")).toBeNull();
  });
});

describe("quoted bubble header and scroll-to-original", () => {
  test("renders quoted message header inside bubble and clicking it scrolls to and highlights the original", async () => {
    const replyMsg: Message = {
      ...f.userMessage,
      id: MessageId.parse("msg_reply000001"),
      text: "Follow up question",
      replyToMessageId: f.answer.id,
      replyTo: {
        messageId: f.answer.id,
        role: "assistant",
        text: f.answer.text,
      },
    };
    const missingOrigReply: Message = {
      ...f.userMessage,
      id: MessageId.parse("msg_reply000002"),
      text: "Old quote",
      replyToMessageId: MessageId.parse("msg_unmounted01"),
      replyTo: {
        messageId: MessageId.parse("msg_unmounted01"),
        role: "user",
        text: "",
        hasAttachments: true,
      },
    };
    const s = renderChat({
      messages: [f.userMessage, f.answer, replyMsg, missingOrigReply],
    });

    const quotes = s.q.getAllByTestId("quoted-reply");
    expect(quotes).toHaveLength(2);
    // Mounted original renders as an interactive jump button with BiDi isolation.
    expect(quotes[0]?.tagName).toBe("BUTTON");
    expect(quotes[0]?.textContent).toContain("Boss");
    expect(quotes[0]?.textContent).toContain(f.answer.text);
    expect(quotes[0]?.querySelector('[dir="auto"]')).toBeTruthy();
    // Unmounted original renders as a non-interactive static quote block (no dead button).
    expect(quotes[1]?.tagName).toBe("DIV");
    expect(quotes[1]?.getAttribute("data-unavailable")).toBe("true");
    expect(quotes[1]?.textContent).toContain("You");
    expect(quotes[1]?.textContent).toContain("Attachment");

    const targetRow = s.view.container.querySelector(
      `li[data-message-id="${f.answer.id}"]`,
    ) as HTMLLIElement;
    expect(targetRow.classList.contains("chat-message-row")).toBe(true);
    const scrolled: unknown[] = [];
    targetRow.scrollIntoView = (opts?: boolean | ScrollIntoViewOptions) => {
      scrolled.push(opts);
    };

    await rtl.act(async () => {
      rtl.fireEvent.click(quotes[0] as HTMLButtonElement);
    });

    expect(scrolled).toEqual([{ behavior: "smooth", block: "center" }]);
    const targetBubble = targetRow.querySelector(
      ".pixel-bubble",
    ) as HTMLElement;
    expect(targetBubble.getAttribute("data-highlighted")).toBe("true");
    expect(targetBubble.classList.contains("message-jump-highlight")).toBe(
      true,
    );
  });

  test("ChatTab forwards replyToMessageId to client.chatSend", async () => {
    const hub = await FakeHub.start({
      bots: [f.boss],
      devices: [f.pc],
      user: f.owner,
      initialEvents: f.events.slice(0, 4) as never,
    });
    hubs.push(hub);
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 2000,
    });
    clients.push(client);
    client.botList = async () => ({ bots: [f.boss] });
    const sentInputs: unknown[] = [];
    client.chatSend = async (input) => {
      sentInputs.push(input);
      return {
        conversationId: f.conversation.id,
        messageId: MessageId.parse("msg_sentreply01"),
        runId: f.run.id,
        clientMessageId: input.clientMessageId ?? "cm_replytest01",
      };
    };

    const view = rtl.render(
      <App
        client={client}
        initialTab="chats"
        initialConversationId={f.conversation.id}
      />,
    );
    const until = async <T,>(check: () => T | undefined | null | false) => {
      const deadline = Date.now() + 2000;
      for (;;) {
        const value = check();
        if (value !== undefined && value !== null && value !== false)
          return value;
        if (Date.now() > deadline) throw new Error("timed out");
        await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
      }
    };

    const replyBtn = await until(() =>
      view.queryByRole("button", { name: "Reply to message" }),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(replyBtn);
    });
    const box = view.getByRole("textbox", {
      name: "Message",
    }) as HTMLTextAreaElement;
    await rtl.act(async () => {
      rtl.fireEvent.change(box, { target: { value: "Replying via app" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(box.closest("form") as HTMLFormElement);
    });

    expect(sentInputs).toHaveLength(1);
    expect(sentInputs[0]).toMatchObject({
      conversationId: f.conversation.id,
      text: "Replying via app",
      replyToMessageId: f.userMessage.id,
    });
  });
});
