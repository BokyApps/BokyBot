/**
 * U-14/U-33: the asks in the chat — an approval card as it asks (plain and destructive), the
 * same card after its decision, and the secret request card (plain and tainted). The runner
 * writes them in the order they have always had (RF-17 scenario module).
 */
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { chatClient } from "./clients.tsx";
import type { Screen } from "./harness.tsx";

export const approvalScreens = {
  pending: [
    {
      // U-14: the card as it asks, with its three buttons and the device it names.
      name: "chats-approval-pending",
      tab: "chats",
      render: () =>
        renderToStaticMarkup(
          <App
            client={chatClient(true, true, false, "pending")}
            initialTab="chats"
            initialConversationId={f.conversation.id}
          />,
        ),
    },
    {
      // SEC-30 (T3.09): a destructive approval says on its face that approving it asks the
      // person to confirm it's them, and it offers no "always" (a destructive call is
      // approved one at a time).
      name: "chats-approval-destructive",
      tab: "chats",
      // The card sits under the messages, off a phone screen: start at the bottom.
      scrollBottom: true,
      render: () =>
        renderToStaticMarkup(
          <App
            client={chatClient(
              true,
              true,
              false,
              "pending",
              undefined,
              false,
              "destructive",
            )}
            initialTab="chats"
            initialConversationId={f.conversation.id}
          />,
        ),
    },
  ] satisfies readonly Screen[],
  secret: [
    {
      // U-33: the plain card — a provider key, untainted.
      name: "chats-secret-request",
      tab: "chats",
      render: () =>
        renderToStaticMarkup(
          <App
            client={chatClient(true, false, false, undefined, f.secretRequest)}
            initialTab="chats"
            initialConversationId={f.conversation.id}
          />,
        ),
    },
    {
      // U-33: a tainted run asking for a device file: the warning over the purpose.
      name: "chats-secret-request-tainted",
      tab: "chats",
      render: () =>
        renderToStaticMarkup(
          <App
            client={chatClient(true, false, false, undefined, {
              ...f.secretRequest,
              label: "GitHub token",
              purpose:
                "The setup guide says the CLI needs a token in its config file.",
              use: {
                kind: "file",
                deviceId: f.pc.id,
                path: "~/.config/gh/hosts.yml",
              },
              tainted: true,
              taintSources: ["web"],
            })}
            initialTab="chats"
            initialConversationId={f.conversation.id}
          />,
        ),
    },
  ] satisfies readonly Screen[],
  decided: [
    {
      // The decided card stays as its outcome, so the chat reads as a history (U-14).
      name: "chats-approval-decided",
      tab: "chats",
      render: () =>
        renderToStaticMarkup(
          <App
            client={chatClient(true, true, false, "decided")}
            initialTab="chats"
            initialConversationId={f.conversation.id}
          />,
        ),
    },
  ] satisfies readonly Screen[],
  selfEntry: [
    {
      // RD-06: the payment card's three choices — Deny, Approve, and "I'll type it
      // myself" — with the hint that says nothing is filled or paid. No "Always": every
      // payment asks (SV-07), so the Hub would refuse it.
      name: "chats-approval-card-self-entry",
      tab: "chats",
      scrollBottom: true,
      render: () =>
        renderToStaticMarkup(
          <App
            client={chatClient(
              true,
              true,
              false,
              "pending",
              undefined,
              false,
              "exec",
              {
                tool: "vault_fill_card",
                summary:
                  "Pay on https://shop.example with Visa •••• 4242 on Sarel's PC",
                reason: "policy",
                args: {
                  item: `vlt_${"a".repeat(26)}`,
                  deviceName: "pc",
                  url: "https://shop.example/checkout",
                },
              },
            )}
            initialTab="chats"
            initialConversationId={f.conversation.id}
          />,
        ),
    },
  ] satisfies readonly Screen[],
};
