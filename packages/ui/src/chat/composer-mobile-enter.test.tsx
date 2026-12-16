import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { Composer } from "./Composer.tsx";

withDom();

let originalMatchMedia: typeof window.matchMedia | undefined;
let originalUserAgentDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  originalMatchMedia = window.matchMedia;
  originalUserAgentDescriptor = Object.getOwnPropertyDescriptor(
    navigator,
    "userAgent",
  );
});

function restoreEnvironment() {
  delete (window as unknown as { BokyAndroid?: unknown }).BokyAndroid;
  if (originalMatchMedia !== undefined) {
    window.matchMedia = originalMatchMedia;
  } else {
    delete (window as unknown as { matchMedia?: unknown }).matchMedia;
  }
  if (originalUserAgentDescriptor) {
    Object.defineProperty(navigator, "userAgent", originalUserAgentDescriptor);
  }
}

afterEach(async () => {
  restoreEnvironment();
  await rtl.act(async () => rtl.cleanup());
});

function renderComposer(onSend: (text: string) => Promise<void>) {
  return rtl.render(
    <Composer
      voice={undefined}
      enabled
      onSend={async (text) => {
        await onSend(text);
      }}
      devices={[]}
      onTyping={() => {}}
      share={undefined}
      onShareApplied={() => {}}
    />,
  );
}

describe("Composer Enter key ergonomics on Android/mobile vs desktop", () => {
  test("on Android WebView (window.BokyAndroid), Enter does not send and sets enterKeyHint=enter while Send button sends", async () => {
    (window as unknown as { BokyAndroid?: unknown }).BokyAndroid = {
      postMessage: () => {},
    };
    const sent: string[] = [];
    const view = renderComposer(async (text) => {
      sent.push(text);
    });
    const q = rtl.within(view.container);
    const box = q.getByLabelText("Message") as HTMLTextAreaElement;
    expect(box.getAttribute("enterkeyhint")).toBe("enter");

    await rtl.act(async () => {
      rtl.fireEvent.change(box, { target: { value: "Line 1" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(box, { key: "Enter", shiftKey: false });
    });
    expect(sent).toEqual([]);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Send" }));
    });
    expect(sent).toEqual(["Line 1"]);
  });

  test("on coarse touch pointer (mobile keyboard), Enter does not send and sets enterKeyHint=enter", async () => {
    window.matchMedia = ((query: string) =>
      ({
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList) as typeof window.matchMedia;

    const sent: string[] = [];
    const view = renderComposer(async (text) => {
      sent.push(text);
    });
    const q = rtl.within(view.container);
    const box = q.getByLabelText("Message") as HTMLTextAreaElement;
    expect(box.getAttribute("enterkeyhint")).toBe("enter");

    await rtl.act(async () => {
      rtl.fireEvent.change(box, { target: { value: "Hello mobile" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(box, { key: "Enter", shiftKey: false });
    });
    expect(sent).toEqual([]);
  });

  test("on Android browser userAgent, Enter does not send and sets enterKeyHint=enter", async () => {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value:
        "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
    });

    const sent: string[] = [];
    const view = renderComposer(async (text) => {
      sent.push(text);
    });
    const q = rtl.within(view.container);
    const box = q.getByLabelText("Message") as HTMLTextAreaElement;
    expect(box.getAttribute("enterkeyhint")).toBe("enter");

    await rtl.act(async () => {
      rtl.fireEvent.change(box, { target: { value: "Android Chrome" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(box, { key: "Enter", shiftKey: false });
    });
    expect(sent).toEqual([]);
  });

  test("on desktop browser, Enter sends and Shift+Enter inserts a newline", async () => {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    });
    window.matchMedia = ((query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList) as typeof window.matchMedia;

    const sent: string[] = [];
    const view = renderComposer(async (text) => {
      sent.push(text);
    });
    const q = rtl.within(view.container);
    const box = q.getByLabelText("Message") as HTMLTextAreaElement;
    expect(box.getAttribute("enterkeyhint")).toBe("send");

    await rtl.act(async () => {
      rtl.fireEvent.change(box, { target: { value: "Desktop line" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    });
    expect(sent).toEqual([]);

    await rtl.act(async () => {
      rtl.fireEvent.keyDown(box, { key: "Enter", shiftKey: false });
    });
    expect(sent).toEqual(["Desktop line"]);
  });
});
