/**
 * RD-01: the help card and the live view, as markup and as pure mapping. The container's
 * network calls are the client's `takeover.*` methods (tested in the Hub's
 * `browser/help.test.ts`); here the card's text stays text, the page coordinates map to the
 * picture (not the letterboxing), and only the allowlisted keys become key events.
 */
import { describe, expect, test } from "bun:test";
import { fixtures } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { BrowserHelpCard, browserHelpMinutesLeft } from "./BrowserHelpCard.tsx";
import {
  BrowserTakeover,
  containedRect,
  keyInputFor,
  normalizedPoint,
  takeoverViewport,
} from "./BrowserTakeover.tsx";

const help = fixtures.browserHelp;
const T = help.createdAt;
const frame = {
  helpId: help.id,
  seq: 0,
  data: "aGVsbG8=",
  width: 390,
  height: 844,
};

describe("RD-01 the help card", () => {
  test("it names the bot, the host and the reason, and offers Take over", () => {
    const html = renderToStaticMarkup(
      <BrowserHelpCard
        help={help}
        botName="Boss"
        now={T + 60_000}
        onTakeOver={() => {}}
      />,
    );
    expect(html).toContain("Boss");
    expect(html).toContain("needs your help on example.com");
    expect(html).toContain("a CAPTCHA is in the way");
    expect(html).toContain("9 min left");
    expect(html).toContain("Take over");
  });

  test("the bot's and model's text stays text: a hostile name is escaped", () => {
    const html = renderToStaticMarkup(
      <BrowserHelpCard
        help={{
          ...help,
          host: "evil.example",
          reason: "<img src=x onerror=alert(1)>",
        }}
        botName="<script>steal()</script>"
        now={T}
      />,
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x");
  });

  test("a terminal or expired help shows no card", () => {
    for (const status of ["done", "cancelled", "expired"] as const) {
      expect(
        renderToStaticMarkup(
          <BrowserHelpCard help={{ ...help, status }} botName="Boss" now={T} />,
        ),
      ).toBe("");
    }
    expect(
      renderToStaticMarkup(
        <BrowserHelpCard
          help={help}
          botName="Boss"
          now={help.expiresAt + 1_000}
        />,
      ),
    ).toBe("");
    expect(browserHelpMinutesLeft(help.expiresAt, help.expiresAt + 1)).toBe(0);
  });
});

describe("RD-01 the live view", () => {
  test("it shows the frame, the read-only address, the phone field and Done/Cancel", () => {
    const html = renderToStaticMarkup(
      <BrowserTakeover
        help={{ ...help, status: "watching" }}
        frame={frame}
        botName="Boss"
        now={T}
        onDone={() => {}}
        onCancel={() => {}}
        onLeave={() => {}}
        onInput={() => {}}
      />,
    );
    expect(html).toContain("data:image/jpeg;base64,aGVsbG8=");
    expect(html).toContain("Address: example.com");
    expect(html).toContain("read only");
    expect(html).toContain("Type into the page");
    expect(html).toContain("Send");
    expect(html).toContain("Done");
    expect(html).toContain("Cancel");
    expect(html).toContain("What you type goes to the page only.");
    expect(html).not.toContain("dangerouslySetInnerHTML");
  });

  test("with no frame it says it is waiting, and an error is announced", () => {
    const html = renderToStaticMarkup(
      <BrowserTakeover
        help={help}
        now={T}
        error="The page didn't take that. Try again."
        onDone={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain("Waiting for the page");
    expect(html).toContain('role="alert"');
    expect(html).toContain("didn&#x27;t take that");
  });
});

describe("RD-01 page coordinates", () => {
  test("a tall picture is letterboxed, and a point maps to the picture, not the box", () => {
    // A 400x400 box showing an 800x400 picture: a 400x200 strip centred vertically.
    const picture = containedRect(
      { left: 0, top: 0, width: 400, height: 400 },
      800,
      400,
    );
    expect(picture).toEqual({ left: 0, top: 100, width: 400, height: 200 });
    expect(normalizedPoint(picture, 200, 200)).toEqual({ x: 5_000, y: 5_000 });
    // Above the picture is the top of the page, never a negative coordinate.
    expect(normalizedPoint(picture, 200, 0)).toEqual({ x: 5_000, y: 0 });
    expect(normalizedPoint(picture, 999, 999)).toEqual({
      x: 10_000,
      y: 10_000,
    });
    expect(normalizedPoint(picture, -50, 150)).toEqual({ x: 0, y: 2_500 });
  });

  test("a degenerate box or picture is the box itself, never a divide by zero", () => {
    expect(
      containedRect({ left: 10, top: 10, width: 0, height: 20 }, 1, 1),
    ).toEqual({ left: 10, top: 10, width: 0, height: 20 });
    expect(
      normalizedPoint({ left: 0, top: 0, width: 0, height: 0 }, 5, 5),
    ).toEqual({ x: 0, y: 0 });
  });
});

describe("RD-01 keys and viewport", () => {
  test("special keys are key events, letters are text, shortcuts are nothing", () => {
    expect(keyInputFor("Enter")).toEqual({
      kind: "key",
      key: "Enter",
      modifiers: [],
    });
    expect(keyInputFor("ArrowLeft", { shiftKey: true })).toEqual({
      kind: "key",
      key: "ArrowLeft",
      modifiers: ["Shift"],
    });
    expect(keyInputFor("a")).toEqual({ kind: "text", text: "a" });
    expect(keyInputFor("a", { ctrlKey: true })).toBeUndefined();
    expect(keyInputFor("F12")).toBeUndefined();
    expect(keyInputFor("Shift")).toBeUndefined();
    // A pasted or composed character is text, not a key.
    expect(keyInputFor("😀")).toEqual({ kind: "text", text: "😀" });
  });

  test("the viewport is clamped to what the protocol allows", () => {
    expect(takeoverViewport(390, 844)).toEqual({ width: 390, height: 844 });
    expect(takeoverViewport(100, 100)).toEqual({ width: 240, height: 180 });
    expect(takeoverViewport(9_999, 9_999)).toEqual({
      width: 1_920,
      height: 1_080,
    });
  });
});
