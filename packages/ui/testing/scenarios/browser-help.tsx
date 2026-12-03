/**
 * RD-01: the bot's browser needs its owner (a CAPTCHA, a 2FA code, a login). The card sits
 * in the chat; Take over opens the live view with Done/Cancel and the phone field (RF-17
 * scenario module).
 */
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { BrowserHelpCard } from "../../src/devices/BrowserHelpCard.tsx";
import { BrowserTakeover } from "../../src/devices/BrowserTakeover.tsx";
import type { Screen } from "./harness.tsx";

export const browserScreens: readonly Screen[] = [
  // RD-01: the bot's browser needs its owner (a CAPTCHA, a 2FA code, a login). The card
  // sits in the chat; Take over opens the live view with Done/Cancel and the phone field.
  {
    name: "browser-help",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <section className="mx-auto flex max-w-3xl flex-col gap-2 p-4">
          <p className="text-xs text-muted">A bot asked for help in the chat</p>
          <BrowserHelpCard
            help={{ ...f.browserHelp, createdAt: 1_791_000_044_000 }}
            botName="Boss"
            now={1_791_000_044_000 + 60_000}
            onTakeOver={() => {}}
          />
        </section>,
      ),
  },
  {
    name: "browser-takeover",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <BrowserTakeover
          help={{ ...f.browserHelp, status: "watching" }}
          frame={{
            helpId: f.browserHelp.id,
            seq: 0,
            // A 1x1 JPEG: a frame is a real image, and the proof only needs the layout.
            data: "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
            width: 390,
            height: 844,
          }}
          botName="Boss"
          now={1_791_000_044_000 + 120_000}
          onDone={() => {}}
          onCancel={() => {}}
          onLeave={() => {}}
          onInput={() => {}}
        />,
      ),
  },
];
