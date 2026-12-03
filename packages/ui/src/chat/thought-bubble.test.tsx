/**
 * U-04: when the thought bubble shows, what it says, whether it animates, and where the
 * "Show trace" buttons appear. Rendered through `ChatView` so the list it sits in is covered.
 *
 * OB-49: the words turn over on a fixed interval, hold still under reduced motion, and the
 * button's accessible name never changes. The turnover tests render on a happy-dom window
 * with a fake clock, so they assert the text a user actually sees without waiting 2.5 s.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Message, Run } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatView, type ChatViewProps } from "./index.ts";
import {
  isBubbleRun,
  THINKING_INTERVAL_MS,
  THINKING_WORDS,
  ThoughtBubble,
} from "./ThoughtBubble.tsx";
import type { TraceView } from "./TracePanel.tsx";

withDom();

afterEach(() => {
  rtl.cleanup();
  jest.useRealTimers();
});

const BUBBLE = "Show what the bot is doing";

const messages: Message[] = [f.userMessage, f.answer];

function withRun(status: Run["status"]): Run {
  return { ...f.run, status };
}

function chat(extra: Partial<ChatViewProps> = {}): string {
  const props: ChatViewProps = {
    conversations: [f.conversation],
    selected: f.conversation,
    messages,
    onSelect: () => {},
    onSend: async () => {},
    ...extra,
  };
  return renderToStaticMarkup(<ChatView {...props} />);
}

describe("the thought bubble", () => {
  test("the bubble shows while the latest run is running", () => {
    expect(chat({ activeRun: withRun("running") })).toContain(BUBBLE);
  });

  test("the bubble shows while the run waits for an approval", () => {
    expect(chat({ activeRun: withRun("awaiting_approval") })).toContain(BUBBLE);
  });

  test("the bubble is hidden once the run has succeeded, failed or been cancelled", () => {
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
      expect(chat({ activeRun: withRun(status) })).not.toContain(BUBBLE);
    }
  });

  test("the bubble is hidden when no run is active", () => {
    expect(chat({ activeRun: undefined })).not.toContain(BUBBLE);
  });

  test("a queued run does not show the bubble, which is for work in progress", () => {
    expect(isBubbleRun(withRun("queued"))).toBe(false);
    expect(chat({ activeRun: withRun("queued") })).not.toContain(BUBBLE);
  });

  test("a conversation with no messages still shows the bubble while it works", () => {
    const markup = chat({
      messages: [],
      activeRun: withRun("running"),
    });
    expect(markup).toContain(BUBBLE);
    expect(markup).not.toContain("No messages yet");
  });

  test("the dots animate when reduced motion is not requested", () => {
    const markup = renderToStaticMarkup(
      <ThoughtBubble onOpen={() => {}} reducedMotion={false} />,
    );
    expect(markup).toContain("animate-pulse");
  });

  test("reduced motion removes the animation class from the dots", () => {
    const markup = renderToStaticMarkup(
      <ThoughtBubble onOpen={() => {}} reducedMotion={true} />,
    );
    expect(markup).not.toContain("animate-");
    expect(markup).not.toContain("animation-delay");
    expect(markup).toContain(BUBBLE);
  });
});

describe("the thinking words (OB-49)", () => {
  const word = (view: { container: HTMLElement }) =>
    view.container.querySelector("button")?.textContent;

  test("the bubble opens on Thinking… so the first paint is the plain word", () => {
    const view = rtl.render(
      <ThoughtBubble onOpen={() => {}} reducedMotion={false} />,
    );
    expect(word(view)).toBe("Thinking…");
  });

  test("the word turns over on the interval and cycles back to the start", async () => {
    jest.useFakeTimers();
    const view = rtl.render(
      <ThoughtBubble
        onOpen={() => {}}
        reducedMotion={false}
        intervalMs={2000}
      />,
    );
    expect(word(view)).toBe(`${THINKING_WORDS[0]}…`);

    await rtl.act(async () => jest.advanceTimersByTime(2000));
    expect(word(view)).toBe(`${THINKING_WORDS[1]}…`);

    await rtl.act(async () => jest.advanceTimersByTime(2000));
    expect(word(view)).toBe(`${THINKING_WORDS[2]}…`);

    // Round the whole list: the last word is followed by the first again, not by nothing.
    await rtl.act(async () =>
      jest.advanceTimersByTime((THINKING_WORDS.length - 2) * 2000),
    );
    expect(word(view)).toBe(`${THINKING_WORDS[0]}…`);
  });

  test("with no injected interval a word holds for 2.5 seconds", async () => {
    jest.useFakeTimers();
    const view = rtl.render(
      <ThoughtBubble onOpen={() => {}} reducedMotion={false} />,
    );
    expect(THINKING_INTERVAL_MS).toBe(2500);

    await rtl.act(async () => jest.advanceTimersByTime(2499));
    expect(word(view)).toBe("Thinking…");

    await rtl.act(async () => jest.advanceTimersByTime(1));
    expect(word(view)).toBe(`${THINKING_WORDS[1]}…`);
  });

  test("reduced motion holds one word instead of turning over", async () => {
    jest.useFakeTimers();
    const view = rtl.render(
      <ThoughtBubble onOpen={() => {}} reducedMotion={true} />,
    );
    await rtl.act(async () =>
      jest.advanceTimersByTime(THINKING_INTERVAL_MS * 10),
    );
    expect(word(view)).toBe("Thinking…");
  });

  test("reduced motion starts no timer, and unmounting clears the one it started", () => {
    // Sol on #447: the render alone pins "Thinking…", so count the intervals themselves.
    const live = new Set<unknown>();
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      const id = realSet(fn, ms);
      live.add(id);
      return id;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id?: Parameters<typeof clearInterval>[0]) => {
      live.delete(id);
      realClear(id);
    }) as typeof clearInterval;
    try {
      const still = rtl.render(
        <ThoughtBubble onOpen={() => {}} reducedMotion={true} />,
      );
      expect(live.size).toBe(0);
      still.unmount();

      const moving = rtl.render(
        <ThoughtBubble onOpen={() => {}} reducedMotion={false} />,
      );
      expect(live.size).toBe(1);
      moving.unmount();
      expect(live.size).toBe(0);
    } finally {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    }
  });

  test("the accessible name stays put while the visible word changes", async () => {
    jest.useFakeTimers();
    const view = rtl.render(
      <ThoughtBubble
        onOpen={() => {}}
        reducedMotion={false}
        intervalMs={1000}
      />,
    );
    const button = () => view.container.querySelector("button");

    expect(button()?.getAttribute("aria-label")).toBe(BUBBLE);
    expect(word(view)).toBe("Thinking…");

    await rtl.act(async () => jest.advanceTimersByTime(1000));
    expect(button()?.getAttribute("aria-label")).toBe(BUBBLE);

    // The changing word is aria-hidden, so no screen reader announces every change.
    const changing = Array.from(button()?.children ?? []).find((el) =>
      el.textContent?.endsWith("…"),
    );
    expect(changing?.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("the trace buttons", () => {
  test("a final assistant answer with a run gets a Show trace button", () => {
    expect(chat({ onOpenTrace: () => {} })).toContain("Show trace");
  });

  test("the Show trace button points and underlines on hover, so it reads as pressable", () => {
    const markup = chat({ onOpenTrace: () => {} });
    expect(markup).toMatch(/class="[^"]*cursor-pointer[^"]*"[^>]*>Show trace/);
    expect(markup).toMatch(/class="[^"]*hover:underline[^"]*"[^>]*>Show trace/);
  });

  test("a user message gets no Show trace button", () => {
    const markup = chat({ messages: [f.userMessage], onOpenTrace: () => {} });
    expect(markup).not.toContain("Show trace");
  });

  test("without a way to open a trace, no Show trace button is offered", () => {
    expect(chat()).not.toContain("Show trace");
  });

  test("an open trace renders its panel over the conversation", () => {
    const trace: TraceView = {
      runId: f.run.id,
      run: f.run,
      steps: f.traceSteps,
    };
    const markup = chat({
      trace,
      devices: [f.vm, f.pc],
      onOpenTrace: () => {},
    });
    expect(markup).toContain('role="dialog"');
    expect(markup).toContain("Two devices are involved");
  });
});
