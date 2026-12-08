/**
 * BE-01: bot email, as still pages — the panel before a key and with the bot's address, the
 * owner's own addresses (the only From that may instruct a bot), and a mail in its own topic
 * chat with the verified/unverified chip (RF-17 scenario module).
 */
import { createStore, type HubClient } from "@bokybot/client";
import {
  type AgentMailStatusView,
  type Bot,
  type Conversation,
  ConversationId,
  type Message,
  MessageId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { BotEmailPanel } from "../../src/connectors/BotEmailPanel.tsx";
import { EmailAddressesPanel } from "../../src/connectors/EmailAddressesPanel.tsx";
import { chatClient } from "./clients.tsx";
import { PROOF_NOW, proofBots, proofChatProviders } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

const proofEmailEmpty: AgentMailStatusView = {
  connected: false,
  inboxes: [],
  addresses: [],
};

const proofEmailConnected: AgentMailStatusView = {
  connected: true,
  status: "connected",
  inboxes: [
    {
      botId: f.boss.id,
      address: "boss@agentmail.to",
      status: "connected",
      lastSeenAt: PROOF_NOW - 4 * 60_000,
      createdAt: PROOF_NOW - 3 * 24 * 60 * 60_000,
      updatedAt: PROOF_NOW - 4 * 60_000,
    },
  ],
  addresses: [
    {
      id: "ema_proof0001" as never,
      address: "sarel@example.com",
      verified: true,
      createdAt: PROOF_NOW - 2 * 24 * 60 * 60_000,
      verifiedAt: PROOF_NOW - 2 * 24 * 60 * 60_000 + 60_000,
    },
    {
      id: "ema_proof0002" as never,
      address: "sarel.work@example.com",
      verified: false,
      createdAt: PROOF_NOW - 60_000,
    },
  ],
  updatedAt: PROOF_NOW - 60_000,
};

const proofEmailClient = {
  agentMailStatus: async () => ({ status: proofEmailConnected }),
  agentMailConnect: async () => ({ status: proofEmailConnected }),
  agentMailInboxCreate: async () => ({
    inbox: proofEmailConnected.inboxes[0] as never,
  }),
  agentMailInboxAttach: async () => ({
    inbox: proofEmailConnected.inboxes[0] as never,
  }),
  agentMailInboxAvailable: async () => ({
    addresses: ["bokybot@agentmail.to"],
  }),
  agentMailInboxRemove: async () => ({ removed: true }),
  agentMailAddressAdd: async () => ({
    address: proofEmailConnected.addresses[1] as never,
  }),
  agentMailAddressVerify: async () => ({
    address: proofEmailConnected.addresses[0] as never,
  }),
  agentMailAddressRemove: async () => ({ removed: true }),
  botEmailPurelymailTest: async () => ({ ok: true as const, messageCount: 0 }),
  botEmailPurelymailConnect: async () => ({
    inbox: proofPurelymailInbox,
  }),
  botEmailPurelymailUpdate: async () => ({
    inbox: proofPurelymailInbox,
  }),
  botEmailPurelymailRemove: async () => ({ removed: true }),
  botEmailPurelymailSync: async () => ({
    inbox: proofPurelymailInbox,
    fetched: 0,
    ingested: 0,
    deleted: 0,
  }),
};

const proofPurelymailInbox = {
  botId: f.boss.id,
  provider: "purelymail" as const,
  address: "boss@yourdomain.com",
  status: "connected" as const,
  protocol: "pop3" as const,
  deleteAfterFetch: true,
  pollIntervalSec: 60,
  smtpHost: "smtp.purelymail.com",
  smtpPort: 465,
  inboundHost: "pop3.purelymail.com",
  inboundPort: 995,
  username: "boss@yourdomain.com",
  lastCheckedAt: PROOF_NOW - 60_000,
  lastSeenAt: PROOF_NOW - 4 * 60_000,
  createdAt: PROOF_NOW - 3 * 24 * 60 * 60_000,
  updatedAt: PROOF_NOW - 60_000,
};

const proofPurelymailConnected: AgentMailStatusView = {
  connected: false,
  inboxes: [proofPurelymailInbox],
  addresses: proofEmailConnected.addresses,
};

const proofMailConversation: Conversation = {
  ...f.conversation,
  id: ConversationId.parse("cnv_mailtopic01"),
  title: "📧 Invoice from Acme",
  kind: "topic",
  expiryDays: 7,
};

const proofMail: Message = {
  ...f.userMessage,
  id: MessageId.parse("msg_proofmail01"),
  conversationId: proofMailConversation.id,
  role: "system",
  text: "From: Accounts <billing@acme.example>\nTo: boss@agentmail.to\nSubject: Invoice from Acme\n\nHi Boss, attached is invoice 1041 for R 2,480.00. It is due on 30 November.",
  email: {
    from: "Accounts <billing@acme.example>",
    subject: "Invoice from Acme",
    verified: false,
    spf: "pass",
    dkim: "pass",
    dmarc: "fail",
  },
  createdAt: PROOF_NOW - 4 * 60_000,
};

const proofMailReply: Message = {
  ...f.answer,
  id: MessageId.parse("msg_proofmail02"),
  conversationId: proofMailConversation.id,
  text: "Invoice 1041 is for R 2,480.00, due 30 November. The sender's address is not verified, so I haven't acted on the request in it.",
  createdAt: PROOF_NOW - 3 * 60_000,
};

function mailChatClient(): HubClient {
  const base = chatClient(true);
  const state = base.store.getState();
  return {
    ...base,
    store: createStore({
      ...state,
      conversations: {
        ...state.conversations,
        [proofMailConversation.id]: proofMailConversation,
      },
      messages: {
        ...state.messages,
        [proofMailConversation.id]: {
          all: [proofMail, proofMailReply],
          final: [proofMail, proofMailReply],
        },
      },
    }),
  } as unknown as HubClient;
}

export const botEmailScreens: readonly Screen[] = [
  // BE-01: bot email. Before a key, with the bot's address, Purelymail states, and the owner's addresses.
  ...[
    {
      name: "settings-bot-email-empty",
      status: proofEmailEmpty,
      provider: "agentmail" as const,
    },
    { name: "settings-bot-email-address", status: proofEmailConnected },
    {
      name: "settings-bot-email-purelymail-empty",
      status: proofEmailEmpty,
      provider: "purelymail" as const,
    },
    {
      name: "settings-bot-email-purelymail-address",
      status: proofPurelymailConnected,
    },
  ].map(
    (state): Screen => ({
      name: state.name,
      tab: "settings",
      render: () =>
        renderToStaticMarkup(
          <App
            initialTab="settings"
            settings={
              <section className="flex flex-col gap-4 p-4">
                <h2>Boss</h2>
                <BotEmailPanel
                  botId={f.boss.id}
                  botName="Boss"
                  client={proofEmailClient}
                  initial={state.status}
                  initialProvider={state.provider}
                />
              </section>
            }
          />,
        ),
    }),
  ),
  {
    name: "settings-email-addresses",
    tab: "settings",
    render: () =>
      renderToStaticMarkup(
        <App
          initialTab="settings"
          settings={
            <section className="p-4">
              <EmailAddressesPanel
                client={proofEmailClient}
                initial={proofEmailConnected}
              />
            </section>
          }
        />,
      ),
  },
  {
    // BE-01: a mail in its own topic, with the verified/unverified chip.
    name: "chats-email-topic",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={mailChatClient()}
          initialTab="chats"
          initialConversationId={proofMailConversation.id}
          initialBots={[proofBots[0] as Bot]}
          initialProviders={proofChatProviders}
        />,
      ),
  },
];
