/**
 * RD-05: the desktop hand-off card, as markup and as pure mapping. The container's
 * network calls (`openDesktop`, `desktophelp.finish`) are the App's, and the Hub's
 * owner rules are tested in the Hub's `desktop/help.test.ts`; here the card's text
 * stays text, the minutes count down, and the four states read right.
 */
import { describe, expect, test } from "bun:test";
import { fixtures } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { DesktopHelpCard, desktopHelpMinutesLeft } from "./DesktopHelpCard.tsx";

const help = fixtures.desktopHelp;
const T = help.createdAt;

describe("RD-05 the desktop hand-off card", () => {
  test("waiting: it names the bot and the reason, and offers Open desktop", () => {
    const html = renderToStaticMarkup(
      <DesktopHelpCard
        help={help}
        botName="Boss"
        now={T + 60_000}
        onOpen={() => {}}
      />,
    );
    expect(html).toContain("Boss");
    expect(html).toContain("needs you on the desktop");
    expect(html).toContain("the site wants a 2FA code");
    expect(html).toContain("9 min left");
    expect(html).toContain("Open desktop");
    expect(html).toContain("only you can open this desktop");
  });

  test("opened: it offers Done and says closing the tab also hands it back", () => {
    const html = renderToStaticMarkup(
      <DesktopHelpCard
        help={help}
        botName="Boss"
        now={T + 60_000}
        opened
        onDone={() => {}}
      />,
    );
    expect(html).toContain("Done");
    expect(html).toContain("closing that tab also hands it back");
    expect(html).not.toContain("Open desktop");
  });

  test("the bot's and model's text stays text: a hostile name is escaped", () => {
    const html = renderToStaticMarkup(
      <DesktopHelpCard
        help={{
          ...help,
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

  test("done and timed out show no card: the bot carries on without it", () => {
    // Done: the card's job is over, and the outcome is the bot's fixed sentence.
    expect(
      renderToStaticMarkup(
        <DesktopHelpCard
          help={{ ...help, status: "done" }}
          botName="Boss"
          now={T}
        />,
      ),
    ).toBe("");
    // Timed out: the Hub's window is over even if its event never arrived.
    expect(
      renderToStaticMarkup(
        <DesktopHelpCard
          help={{ ...help, status: "expired" }}
          botName="Boss"
          now={T}
        />,
      ),
    ).toBe("");
    expect(
      renderToStaticMarkup(
        <DesktopHelpCard
          help={help}
          botName="Boss"
          now={help.expiresAt + 1_000}
        />,
      ),
    ).toBe("");
    expect(desktopHelpMinutesLeft(help.expiresAt, help.expiresAt + 1)).toBe(0);
  });
});
