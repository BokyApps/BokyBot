/**
 * RD-05: a bot's desktop box needs its owner (a CAPTCHA, a 2FA code, a sign-in). The card
 * sits in the chat; Open desktop opens the box in its own tab, and Done — or closing that
 * tab — hands it back (RF-17 scenario module).
 */
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { DesktopHelpCard } from "../../src/devices/DesktopHelpCard.tsx";
import type { Screen } from "./harness.tsx";

export const desktopHandoffScreens: readonly Screen[] = [
  // RD-05: the chat's ask — the bot's one line, the minutes left, and the box's owner
  // only.
  {
    name: "desktop-help",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <section className="mx-auto flex max-w-3xl flex-col gap-2 p-4">
          <p className="text-xs text-muted">
            A bot asked for the desktop in the chat
          </p>
          <DesktopHelpCard
            help={{ ...f.desktopHelp, createdAt: 1_791_000_044_000 }}
            botName="Boss"
            now={1_791_000_044_000 + 60_000}
            onOpen={() => {}}
          />
        </section>,
      ),
  },
  // The box is open in its own tab: the card offers Done and says closing the tab also
  // hands it back.
  {
    name: "desktop-help-opened",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <section className="mx-auto flex max-w-3xl flex-col gap-2 p-4">
          <p className="text-xs text-muted">
            The desktop is open in its own tab
          </p>
          <DesktopHelpCard
            help={{ ...f.desktopHelp, createdAt: 1_791_000_044_000 }}
            botName="Boss"
            now={1_791_000_044_000 + 60_000}
            opened
            onDone={() => {}}
          />
        </section>,
      ),
  },
];
