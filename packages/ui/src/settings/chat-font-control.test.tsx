import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { renderToStaticMarkup } from "react-dom/server";
import { CHAT_FONT_KEY } from "../chat/chat-font.ts";
import { ChatFontControl } from "./ChatFontControl.tsx";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  document.documentElement.removeAttribute("data-chat-font");
  window.localStorage.clear();
});

describe("ChatFontControl", () => {
  test("defaults to M (Medium (default)) with no data-chat-font attribute", () => {
    const view = rtl.render(<ChatFontControl />);
    const q = rtl.within(view.container);

    expect(q.getByText("Medium (default)")).toBeTruthy();
    expect(
      q.getByRole("button", { name: "M" }).getAttribute("aria-pressed"),
    ).toBe("true");
    for (const short of ["XS", "S", "L", "XL"]) {
      expect(
        q.getByRole("button", { name: short }).getAttribute("aria-pressed"),
      ).toBe("false");
    }
    expect(document.documentElement.getAttribute("data-chat-font")).toBeNull();
  });

  test("clicking size buttons updates pressed state, label, DOM attribute, and localStorage", () => {
    const view = rtl.render(<ChatFontControl />);
    const q = rtl.within(view.container);

    const cases = [
      { short: "XS", name: "Extra small", value: "xs" },
      { short: "S", name: "Small", value: "sm" },
      { short: "L", name: "Large", value: "lg" },
      { short: "XL", name: "Extra large", value: "xl" },
    ] as const;

    for (const item of cases) {
      rtl.act(() => {
        rtl.fireEvent.click(q.getByRole("button", { name: item.short }));
      });
      expect(
        q
          .getByRole("button", { name: item.short })
          .getAttribute("aria-pressed"),
      ).toBe("true");
      expect(q.getByText(item.name)).toBeTruthy();
      expect(document.documentElement.getAttribute("data-chat-font")).toBe(
        item.value,
      );
      expect(window.localStorage.getItem(CHAT_FONT_KEY)).toBe(item.value);
    }

    rtl.act(() => {
      rtl.fireEvent.click(q.getByRole("button", { name: "M" }));
    });
    expect(
      q.getByRole("button", { name: "M" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(q.getByText("Medium (default)")).toBeTruthy();
    expect(document.documentElement.getAttribute("data-chat-font")).toBeNull();
    expect(window.localStorage.getItem(CHAT_FONT_KEY)).toBeNull();
  });

  test("persists selected size across unmount and remount", () => {
    const first = rtl.render(<ChatFontControl />);
    rtl.act(() => {
      rtl.fireEvent.click(
        rtl.within(first.container).getByRole("button", { name: "S" }),
      );
    });
    first.unmount();

    const second = rtl.render(<ChatFontControl />);
    const q = rtl.within(second.container);
    expect(
      q.getByRole("button", { name: "S" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(q.getByText("Small")).toBeTruthy();
    expect(document.documentElement.getAttribute("data-chat-font")).toBe("sm");
  });

  test("renders a live chat bubble preview and is SSR-safe", () => {
    const view = rtl.render(<ChatFontControl />);
    expect(view.container.querySelector(".pixel-bubble")).toBeTruthy();
    expect(view.container.querySelector(".chat-markdown")).toBeTruthy();

    const html = renderToStaticMarkup(<ChatFontControl />);
    expect(html).toContain("Chat font size");
    expect(html).toContain("pixel-bubble");
    expect(html).toContain("chat-markdown");
  });
});
