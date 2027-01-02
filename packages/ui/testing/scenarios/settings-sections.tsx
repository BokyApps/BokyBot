/**
 * Two Settings screens drawn inside the app shell: You & people (OB-44: the profile card,
 * theme control and sign-out), and Brains as a dialog over the open chat (OB-77), so the
 * dimmed backdrop and the inert chat behind it are in the proof (RF-17 scenario module).
 */
import type { Bot } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { BrainsPanel } from "../../src/brains/BrainsPanel.tsx";
import { AccountPanel } from "../../src/settings/AccountPanel.tsx";
import { ChatFontControl } from "../../src/settings/ChatFontControl.tsx";
import { ProfileCard } from "../../src/settings/ProfileCard.tsx";
import { SettingsPage } from "../../src/settings/SettingsPage.tsx";
import { ThemeControl } from "../../src/settings/ThemeControl.tsx";
import { chatClient, client } from "./clients.tsx";
import { proofApi, proofBots, proofChatProviders } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

export const settingsSectionScreens: readonly Screen[] = [
  // OB-44: who you are, at the top of Settings > You & people, with the theme control the old
  // shell's button used to be, and the sign-out below it.
  {
    name: "settings-people",
    tab: "settings",
    render: () =>
      renderToStaticMarkup(
        <App
          client={client([], "live")}
          initialTab="settings"
          settings={
            <SettingsPage
              replaceUrl={() => {}}
              sections={{
                account: (
                  <>
                    <ProfileCard />
                    <ThemeControl />
                    <ChatFontControl />
                    <AccountPanel api={proofApi} onSignedOut={() => {}} />
                  </>
                ),
              }}
            />
          }
        />,
      ),
  },
  // OB-77: Settings → Brains as a dialog over the open chat. The bot list and the chat stay
  // behind the dimmed backdrop (and are inert), and the × sits in the dialog's corner.
  {
    name: "settings-over-brains",
    tab: "settings",
    render: () => {
      const c = chatClient(true);
      return renderToStaticMarkup(
        <App
          client={c}
          initialTab="settings"
          initialConversationId={f.conversation.id}
          initialBots={[proofBots[0] as Bot]}
          initialProviders={proofChatProviders}
          settings={
            <SettingsPage
              replaceUrl={() => {}}
              sections={{
                brains: <BrainsPanel client={c} api={proofApi} totp={false} />,
              }}
            />
          }
        />,
      );
    },
  },
];
