import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { createElement } from "react";
import {
  applyStoredChatFontSize,
  CHAT_FONT_KEY,
  CHAT_FONT_SIZES,
  DEFAULT_CHAT_FONT_SIZE,
  loadChatFontSize,
  parseChatFontSize,
  setChatFontSize,
  useChatFontSize,
} from "./chat-font.ts";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  document.documentElement.removeAttribute("data-chat-font");
  window.localStorage.clear();
});

function FontConsumer({
  testId,
  onUpdate,
}: {
  testId: string;
  onUpdate?: (setSize: ReturnType<typeof useChatFontSize>["setSize"]) => void;
}) {
  const { size, setSize } = useChatFontSize();
  onUpdate?.(setSize);
  return createElement(
    "button",
    {
      type: "button",
      "data-testid": testId,
      onClick: () => setSize("lg"),
    },
    size,
  );
}

describe("chat font size state and persistence", () => {
  test("parseChatFontSize accepts known sizes and falls back to md", () => {
    for (const size of CHAT_FONT_SIZES) {
      expect(parseChatFontSize(size)).toBe(size);
    }
    expect(parseChatFontSize(null)).toBe(DEFAULT_CHAT_FONT_SIZE);
    expect(parseChatFontSize(undefined)).toBe(DEFAULT_CHAT_FONT_SIZE);
    expect(parseChatFontSize("")).toBe(DEFAULT_CHAT_FONT_SIZE);
    expect(parseChatFontSize("xxl")).toBe(DEFAULT_CHAT_FONT_SIZE);
  });

  test("applyStoredChatFontSize sets data-chat-font for non-default sizes and clears it for default or invalid values", () => {
    window.localStorage.setItem(CHAT_FONT_KEY, "sm");
    expect(applyStoredChatFontSize()).toBe("sm");
    expect(document.documentElement.getAttribute("data-chat-font")).toBe("sm");

    window.localStorage.setItem(CHAT_FONT_KEY, "md");
    expect(applyStoredChatFontSize()).toBe("md");
    expect(document.documentElement.getAttribute("data-chat-font")).toBeNull();

    window.localStorage.setItem(CHAT_FONT_KEY, "xl");
    applyStoredChatFontSize();
    window.localStorage.setItem(CHAT_FONT_KEY, "bogus");
    expect(applyStoredChatFontSize()).toBe("md");
    expect(document.documentElement.getAttribute("data-chat-font")).toBeNull();

    window.localStorage.removeItem(CHAT_FONT_KEY);
    expect(loadChatFontSize()).toBe("md");
  });

  test("setChatFontSize persists non-default values, clears default, and survives throwing localStorage", () => {
    setChatFontSize("xs");
    expect(window.localStorage.getItem(CHAT_FONT_KEY)).toBe("xs");
    expect(document.documentElement.getAttribute("data-chat-font")).toBe("xs");

    setChatFontSize("md");
    expect(window.localStorage.getItem(CHAT_FONT_KEY)).toBeNull();
    expect(document.documentElement.getAttribute("data-chat-font")).toBeNull();

    let setter: ReturnType<typeof useChatFontSize>["setSize"] | undefined;
    const view = rtl.render(
      createElement(FontConsumer, {
        testId: "throwing-storage",
        onUpdate: (fn) => {
          setter = fn;
        },
      }),
    );

    const descriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("storage blocked");
      },
    });
    try {
      rtl.act(() => {
        setter?.("xl");
      });
      expect(view.getByTestId("throwing-storage").textContent).toBe("xl");
      expect(document.documentElement.getAttribute("data-chat-font")).toBe(
        "xl",
      );
    } finally {
      if (descriptor) {
        Object.defineProperty(window, "localStorage", descriptor);
      }
    }
  });

  test("two mounted hook consumers stay in sync and respond to StorageEvent updates", () => {
    const view = rtl.render(
      createElement(
        "div",
        null,
        createElement(FontConsumer, { testId: "first" }),
        createElement(FontConsumer, { testId: "second" }),
      ),
    );

    expect(view.getByTestId("first").textContent).toBe("md");
    expect(view.getByTestId("second").textContent).toBe("md");

    rtl.act(() => {
      rtl.fireEvent.click(view.getByTestId("first"));
    });

    expect(view.getByTestId("first").textContent).toBe("lg");
    expect(view.getByTestId("second").textContent).toBe("lg");
    expect(document.documentElement.getAttribute("data-chat-font")).toBe("lg");

    const storageEvent = (key: string | null, newValue: string | null) =>
      typeof window.StorageEvent === "function"
        ? new window.StorageEvent("storage", { key, newValue })
        : Object.assign(new window.Event("storage"), { key, newValue });

    rtl.act(() => {
      window.dispatchEvent(storageEvent(CHAT_FONT_KEY, "xs"));
    });

    expect(view.getByTestId("first").textContent).toBe("xs");
    expect(view.getByTestId("second").textContent).toBe("xs");
    expect(document.documentElement.getAttribute("data-chat-font")).toBe("xs");

    rtl.act(() => {
      window.dispatchEvent(storageEvent(null, null));
    });

    expect(view.getByTestId("first").textContent).toBe("md");
    expect(view.getByTestId("second").textContent).toBe("md");
    expect(document.documentElement.getAttribute("data-chat-font")).toBeNull();
  });
});
