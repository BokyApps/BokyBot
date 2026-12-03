/**
 * OB-56: the wiki editor's toggle and its two untrusted-input paths (load and paste).
 *
 * The visual editor does run in this repo's happy-dom test window, so the load path renders the
 * real TipTap view. Paste is driven through ProseMirror's own `view.pasteHTML`, which is the
 * same code the browser's paste event calls; happy-dom has no clipboard event to dispatch.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { Editor } from "@tiptap/core";
import { useState } from "react";
import { CORPUS } from "../../testing/xss-corpus.ts";
import { editorExtensions, parseMarkdownSafe } from "./markdown.ts";
import { WikiBodyEditor } from "./WikiBodyEditor.tsx";
import WikiVisualEditor from "./WikiVisualEditor.tsx";

withDom();

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

beforeEach(() => {
  try {
    window.localStorage.clear();
  } catch {
    // A test that blocks storage owns the reason; the next one gets a fresh window's storage.
  }
});

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  await settle();
});

const SUPPORTED = `# Home network

Some **bold** text and [[router|the router]].`;

const UNSUPPORTED = `A footnote[^1]

[^1]: the note`;

function pasteEvent(): ClipboardEvent {
  // `ClipboardEvent` is not among the globals the test window registers; ProseMirror only uses
  // the argument for a `handlePaste` hook, and this editor has none.
  return document.createEvent("Event") as unknown as ClipboardEvent;
}

/**
 * happy-dom's CSSStyleSheet exposes `cssRules` but not ProseMirror's older `rules` alias, and
 * its `readHTML` walks `styleSheets` for the pasted document. Give the test window the alias so
 * a payload that carries a `<style>` element can reach the schema instead of crashing the test.
 */
function patchStyleSheets(): void {
  const proto = window.CSSStyleSheet?.prototype as unknown as {
    rules?: unknown;
    cssRules?: unknown;
  };
  if (proto && proto.rules === undefined) {
    Object.defineProperty(proto, "rules", {
      configurable: true,
      get: function (this: { cssRules?: unknown }) {
        return this.cssRules ?? [];
      },
    });
  }
}

/** The observable consequence of every XSS case: no executable element or attribute exists. */
function expectInert(root: ParentNode) {
  for (const selector of [
    "script",
    "iframe",
    "img",
    "svg",
    "style",
    "object",
    "embed",
    "base",
    "meta",
  ]) {
    expect(root.querySelector(selector)).toBeNull();
  }
  for (const element of root.querySelectorAll("*")) {
    for (const attribute of element.attributes) {
      const name = attribute.name.toLowerCase();
      expect(name.startsWith("on")).toBe(false);
      expect(name).not.toBe("style");
    }
  }
  for (const anchor of root.querySelectorAll("a")) {
    expect(anchor.getAttribute("href") ?? "").not.toMatch(
      /^\s*(javascript|data|vbscript):/i,
    );
  }
}

describe("OB-56 mode toggle", () => {
  test("Visual is the default, Markdown is remembered on the device, and a remount uses it", async () => {
    const view = rtl.render(
      <WikiBodyEditor
        value={SUPPORTED}
        onChange={() => {}}
        label="Page body"
      />,
    );
    await rtl.waitFor(() =>
      expect(document.querySelector(".ProseMirror")).toBeTruthy(),
    );
    expect(
      view.getByRole("button", { name: "Visual" }).getAttribute("aria-pressed"),
    ).toBe("true");

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Markdown" }));
    });
    expect(window.localStorage.getItem("boky.wiki.editorMode")).toBe(
      "markdown",
    );
    const textarea = view.getByLabelText("Page body");
    expect(textarea.tagName).toBe("TEXTAREA");
    expect((textarea as HTMLTextAreaElement).value).toBe(SUPPORTED);

    await rtl.act(async () => rtl.cleanup());
    const second = rtl.render(
      <WikiBodyEditor
        value={SUPPORTED}
        onChange={() => {}}
        label="Page body"
      />,
    );
    expect(second.getByLabelText("Page body").tagName).toBe("TEXTAREA");
    expect(
      second
        .getByRole("button", { name: "Markdown" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    await rtl.act(async () => {
      rtl.fireEvent.click(second.getByRole("button", { name: "Visual" }));
    });
    await rtl.waitFor(() =>
      expect(document.querySelector(".ProseMirror")).toBeTruthy(),
    );
    expect(window.localStorage.getItem("boky.wiki.editorMode")).toBe("visual");
  });

  test("a blocked localStorage accessor falls back to Visual and never throws", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("storage is blocked");
      },
    });
    try {
      const view = rtl.render(
        <WikiBodyEditor
          value={SUPPORTED}
          onChange={() => {}}
          label="Page body"
        />,
      );
      await rtl.waitFor(() =>
        expect(document.querySelector(".ProseMirror")).toBeTruthy(),
      );
      expect(
        view
          .getByRole("button", { name: "Visual" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByRole("button", { name: "Markdown" }));
      });
      expect(view.getByLabelText("Page body").tagName).toBe("TEXTAREA");
    } finally {
      if (descriptor) {
        Object.defineProperty(window, "localStorage", descriptor);
      }
    }
  });

  test("a quota error on write keeps the toggle working and does not throw", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: () => null,
        setItem: () => {
          throw new Error("quota");
        },
      },
    });
    try {
      const view = rtl.render(
        <WikiBodyEditor
          value={SUPPORTED}
          onChange={() => {}}
          label="Page body"
        />,
      );
      await rtl.waitFor(() =>
        expect(document.querySelector(".ProseMirror")).toBeTruthy(),
      );
      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByRole("button", { name: "Markdown" }));
      });
      expect(view.getByLabelText("Page body").tagName).toBe("TEXTAREA");
    } finally {
      if (descriptor) {
        Object.defineProperty(window, "localStorage", descriptor);
      }
    }
  });

  test("unsupported formatting keeps Markdown mode and says why", async () => {
    window.localStorage.setItem("boky.wiki.editorMode", "visual");
    const view = rtl.render(
      <WikiBodyEditor
        value={UNSUPPORTED}
        onChange={() => {}}
        label="Page body"
      />,
    );
    await rtl.waitFor(() =>
      expect(
        view.getByText(
          "This page uses formatting the visual editor can't keep, so it opens as Markdown.",
        ),
      ).toBeTruthy(),
    );
    expect(document.querySelector(".ProseMirror")).toBeNull();
    const textarea = view.getByLabelText("Page body") as HTMLTextAreaElement;
    expect(textarea.tagName).toBe("TEXTAREA");
    expect(textarea.value).toBe(UNSUPPORTED);
    expect(
      view
        .getByRole("button", { name: "Markdown" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    // The person's stored preference is Visual; only this page is forced to Markdown.
    expect(window.localStorage.getItem("boky.wiki.editorMode")).toBe("visual");
  });

  test("a new value from outside while Visual is open is checked again, and unsupported source survives (Sol, #466)", async () => {
    window.localStorage.setItem("boky.wiki.editorMode", "visual");
    const sent: string[] = [];
    let swap: (next: string) => void = () => {};

    function Controlled() {
      const [value, setValue] = useState(SUPPORTED);
      swap = setValue;
      return (
        <WikiBodyEditor
          value={value}
          onChange={(md) => {
            sent.push(md);
            setValue(md);
          }}
          label="Page body"
        />
      );
    }

    const view = rtl.render(<Controlled />);
    await rtl.waitFor(() =>
      expect(document.querySelector(".ProseMirror")).toBeTruthy(),
    );
    // Another page arrives without a remount: the visual schema can't keep its footnote.
    await rtl.act(async () => swap(UNSUPPORTED));
    await rtl.waitFor(() =>
      expect(
        view.getByText(
          "This page uses formatting the visual editor can't keep, so it opens as Markdown.",
        ),
      ).toBeTruthy(),
    );
    expect(document.querySelector(".ProseMirror")).toBeNull();
    expect(
      (view.getByLabelText("Page body") as HTMLTextAreaElement).value,
    ).toBe(UNSUPPORTED);
    // Nothing was written back on the person's behalf, so the source is as it came.
    expect(sent).toEqual([]);
  });

  test("markdown typed in the text box shows in Visual and comes back unchanged", async () => {
    window.localStorage.setItem("boky.wiki.editorMode", "markdown");
    const typed = `# Draft

Typed **here** and [[router]].`;

    function Controlled() {
      const [value, setValue] = useState(SUPPORTED);
      return (
        <WikiBodyEditor value={value} onChange={setValue} label="Page body" />
      );
    }

    const view = rtl.render(<Controlled />);
    const textarea = view.getByLabelText("Page body");
    rtl.fireEvent.change(textarea, { target: { value: typed } });
    await rtl.act(async () => {});
    expect((textarea as HTMLTextAreaElement).value).toBe(typed);

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Visual" }));
    });
    await rtl.waitFor(() =>
      expect(document.querySelector(".ProseMirror")).toBeTruthy(),
    );
    expect(document.querySelector(".ProseMirror")?.textContent).toContain(
      "Typed here and router",
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Markdown" }));
    });
    expect(
      (view.getByLabelText("Page body") as HTMLTextAreaElement).value,
    ).toBe(typed);
  });

  test("a known wikilink and a missing one get different chips", async () => {
    const view = rtl.render(
      <WikiBodyEditor
        value={"See [[home-network]] and [[printer]]."}
        onChange={() => {}}
        label="Page body"
        knownSlugs={new Set(["home-network"])}
      />,
    );
    await rtl.waitFor(() =>
      expect(document.querySelector(".ProseMirror")).toBeTruthy(),
    );
    expect(view.container.querySelectorAll(".wiki-wikilink")).toHaveLength(2);
    expect(
      view.container.querySelector(".wiki-wikilink-missing")?.textContent,
    ).toBe("printer");
  });

  test("the visual editor names its surface and offers the formatting buttons", async () => {
    const view = rtl.render(
      <WikiBodyEditor
        value={SUPPORTED}
        onChange={() => {}}
        label="Page body"
      />,
    );
    await rtl.waitFor(() =>
      expect(document.querySelector(".ProseMirror")).toBeTruthy(),
    );
    expect(view.getByLabelText("Page body").getAttribute("role")).toBe(
      "textbox",
    );
    expect(view.getByRole("toolbar", { name: "Formatting" })).toBeTruthy();
    for (const label of [
      "Heading 1",
      "Heading 2",
      "Heading 3",
      "Bold",
      "Italic",
      "Strikethrough",
      "Inline code",
      "Code block",
      "Bullet list",
      "Numbered list",
      "Task list",
      "Quote",
      "Horizontal rule",
      "Link",
      "Insert table",
    ]) {
      expect(view.getByRole("button", { name: label })).toBeTruthy();
    }
  });
});

describe("OB-56 untrusted page bodies", () => {
  test("every XSS corpus payload loaded as markdown stays inert, and raw HTML stays literal text", async () => {
    for (const item of CORPUS) {
      const view = rtl.render(
        <WikiVisualEditor
          value={item.payload}
          onChange={() => {}}
          label="Page body"
          disabled={false}
        />,
      );
      await rtl.waitFor(() =>
        expect(document.querySelector(".ProseMirror")).toBeTruthy(),
      );
      expectInert(view.container);
      // The guard's observable promise: markup is text, not a DOM element that is then dropped.
      // This check is independent of `inspectMarkdown`, so disabling its raw-HTML guard makes
      // the test fail instead of quietly agreeing with the broken implementation. A bare
      // `<javascript:…>` autolink is not an HTML tag; the round-trip gate refuses it separately.
      if (/^\s*(<!--|<[a-zA-Z][a-zA-Z0-9-]*(\s|\/?>))/.test(item.payload)) {
        expect(document.querySelector(".ProseMirror")?.textContent).toContain(
          item.payload,
        );
      }
      await rtl.act(async () => rtl.cleanup());
      await settle();
    }
  });

  test("every XSS corpus payload pasted as HTML is reduced to the schema and stays inert", async () => {
    patchStyleSheets();
    // Prove the paste path is live before trusting the loop below.
    const probe = document.createElement("div");
    document.body.appendChild(probe);
    const probeEditor = new Editor({
      element: probe,
      extensions: editorExtensions(),
      content: "<p>Start</p>",
      injectCSS: false,
    });
    probeEditor.view.pasteHTML("<b>pasted</b>", pasteEvent());
    expect(probeEditor.view.dom.textContent).toContain("pasted");
    probeEditor.destroy();
    probe.remove();

    for (const item of CORPUS) {
      const host = document.createElement("div");
      document.body.appendChild(host);
      const editor = new Editor({
        element: host,
        extensions: editorExtensions(),
        content: "<p>Start</p>",
        injectCSS: false,
      });
      editor.view.pasteHTML(item.payload, pasteEvent());
      expectInert(editor.view.dom);
      editor.destroy();
      host.remove();
    }
  });

  test("a disallowed link scheme is dropped when markdown is loaded and when HTML is pasted", () => {
    // The markdown loader removes the link mark before TipTap ever sees it.
    const loaded = new Editor({
      extensions: editorExtensions(),
      content: parseMarkdownSafe("[x](javascript:alert(1))"),
      injectCSS: false,
    });
    expect(loaded.view.dom.querySelector("a")).toBeNull();
    expect(loaded.view.dom.textContent).toContain("x");
    loaded.destroy();

    // The Link extension is the second line of defence if a mark reached it anyway.
    const refusedMark = new Editor({
      extensions: editorExtensions(),
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "x",
                marks: [
                  { type: "link", attrs: { href: "javascript:alert(1)" } },
                ],
              },
            ],
          },
        ],
      },
      injectCSS: false,
    });
    expect(refusedMark.view.dom.querySelector("a")?.getAttribute("href")).toBe(
      "",
    );
    refusedMark.destroy();

    const host = document.createElement("div");
    document.body.appendChild(host);
    const pasted = new Editor({
      element: host,
      extensions: editorExtensions(),
      content: "<p>Start</p>",
      injectCSS: false,
    });
    pasted.view.pasteHTML('<a href="javascript:alert(1)">x</a>', pasteEvent());
    expect(pasted.view.dom.querySelector("a")?.getAttribute("href") ?? "").toBe(
      "",
    );
    pasted.destroy();
    host.remove();
  });
});
