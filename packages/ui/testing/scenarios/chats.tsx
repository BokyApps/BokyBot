/**
 * The chat screens (OB-61/OB-70/OB-71/OB-80/OB-62/OB-48/U-30/DF-12/U-23): the conversation
 * with its markdown, the X post card, topical chats, the bot column's widths and drawer, the
 * context dividers, the composer's pasted screenshots, and the trace in its closed, running
 * and live-session states (RF-17 scenario module).
 */
import { createStore, type HubClient } from "@bokybot/client";
import {
  AttachmentId,
  type Bot,
  ConversationId,
  type EmbedXPostResult,
  type Message,
  MessageId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { BOTS_COLUMN } from "../../src/chat/index.ts";
import { chatClient } from "./clients.tsx";
import {
  PROOF_NOW,
  proofBots,
  proofChatProviders,
  SHOT_AVATAR,
  SHOT_ONE,
  SHOT_TWO,
} from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/**
 * OB-62: one conversation with both dividers: an old exchange, the restart line, a fresh
 * exchange, and the lighter brain-change line. The times are the proof's own clock, so the
 * rule reads "14:02" rather than a fixture date.
 */
function contextDividerChatClient(): HubClient {
  const client = chatClient(true);
  const s = client.store.getState();
  const at = PROOF_NOW - 26 * 60_000;
  const restart: Message = {
    id: MessageId.parse("msg_proofrestart"),
    userId: f.owner.id,
    conversationId: f.conversation.id,
    role: "system",
    text: "",
    final: true,
    boundary: { kind: "restart", label: `${f.boss.name} restarted` },
    createdAt: at,
  };
  const later: Message = {
    id: MessageId.parse("msg_prooflater01"),
    userId: f.owner.id,
    conversationId: f.conversation.id,
    role: "user",
    text: "Fresh start: check the VM's backups again.",
    final: true,
    createdAt: at + 60_000,
  };
  const { runId: _runId, ...plainAnswer } = f.answer;
  const freshAnswer: Message = {
    ...plainAnswer,
    id: MessageId.parse("msg_prooffresh01"),
    text: "All four nightly backups are there and the newest is from 03:00.",
    createdAt: at + 120_000,
  };
  const brain: Message = {
    id: MessageId.parse("msg_proofbrain001"),
    userId: f.owner.id,
    conversationId: f.conversation.id,
    role: "system",
    text: "",
    final: true,
    boundary: {
      kind: "brain",
      label: `${f.boss.name} now uses gpt-6-luna:high`,
    },
    createdAt: at + 180_000,
  };
  const all = [
    ...(s.messages[f.conversation.id as string]?.all ?? []),
    restart,
    later,
    freshAnswer,
    brain,
  ];
  (client as { store: HubClient["store"] }).store = createStore({
    ...s,
    messages: {
      ...s.messages,
      [f.conversation.id as string]: {
        all,
        final: all.filter((m) => m.final),
      },
    },
  });
  return client;
}

/**
 * OB-80: the chat with one X post card and one that is gone. The card's bytes are a seeded
 * data URL (a still page has no Hub route), so the picture is in the screenshot.
 */
const X_POST_URL = "https://x.com/sarel/status/1791000000000000000";
const X_POST_GONE = "https://x.com/sarel/status/1791000000000000001";
/** A still page has no attachment route, so the card's avatar is its own seeded picture. */
const X_POST_AVATAR = AttachmentId.parse("att_xpostavatar0001");
const X_POST_SHOT = AttachmentId.parse("att_xpostimage0001");
const xPostCard: EmbedXPostResult = {
  status: "ok",
  post: {
    id: "1791000000000000000",
    url: X_POST_URL,
    author: { name: "Sarel", handle: "sarel", verified: true },
    avatar: {
      id: X_POST_AVATAR,
      mediaType: "image/jpeg",
      size: 8192,
    },
    text: "Every chat you have with a bot, on every device, in one place. The wiki, the vault and the brains all come with it.",
    // Noon UTC: the card's label is the reader's local date, and this is that date nearly
    // everywhere the proof runs.
    createdAt: Date.parse("2026-11-13T12:00:00.000Z"),
    media: [
      {
        kind: "image",
        attachment: {
          id: X_POST_SHOT,
          mediaType: "image/jpeg",
          size: 65_536,
        },
        width: 1200,
        height: 800,
      },
    ],
    metrics: { replies: 56, reposts: 78, likes: 1234 },
  },
};

function xPostChatClient(): HubClient {
  const client = chatClient(true);
  const s = client.store.getState();
  const ask: Message = {
    ...f.userMessage,
    id: MessageId.parse("msg_xpostask01"),
    text: "What did they announce?",
  };
  const { attachments: _attachments, ...plainAnswer } = f.answer;
  const answer: Message = {
    ...plainAnswer,
    id: MessageId.parse("msg_xpostans01"),
    text: `BokyBot 1.0 is out:\n\n${X_POST_URL}\n\nThis older one is gone now:\n\n${X_POST_GONE}`,
  };
  const all = [ask, answer];
  (client as { store: HubClient["store"] }).store = createStore({
    ...s,
    runs: {},
    runIds: {},
    messages: {
      ...s.messages,
      [f.conversation.id as string]: {
        all,
        final: all.filter((m) => m.final),
      },
    },
  });
  return client;
}

export const chatScreens: readonly Screen[] = [
  {
    name: "chats-conversation",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          // One bot, so no switcher: this state is the conversation, and U-12's avatar.
          initialBots={[proofBots[0] as Bot]}
          // OB-67: the header names the provider its model ran on.
          initialProviders={proofChatProviders}
        />,
      ),
  },
  {
    // OB-80: an answer with one X post card (with its picture) and one deleted post, which
    // stays the plain link the bot wrote.
    name: "chats-x-post",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={xPostChatClient()}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialBots={[proofBots[0] as Bot]}
          initialProviders={proofChatProviders}
          initialXPosts={{
            [X_POST_URL]: xPostCard,
            [X_POST_GONE]: { status: "unavailable" },
          }}
          xPostImage={(attachment) =>
            attachment.id === X_POST_AVATAR ? SHOT_AVATAR : SHOT_ONE
          }
        />,
      ),
  },
  {
    // OB-61/OB-86: the open bot's row expanded in the bot list: its topical chats under it,
    // newest first, one line each with when they last moved; five lines, then it scrolls.
    name: "chats-topics",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialBots={[proofBots[0] as Bot]}
          clock={() => f.conversation.updatedAt + 60_000}
        />,
      ),
  },
  {
    // OB-71: the bot list at its widest, the drag handle on its right edge.
    name: "chats-sidebars-wide",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialBots={[proofBots[0] as Bot]}
          initialBotsWidth={BOTS_COLUMN.max}
          clock={() => f.conversation.updatedAt + 60_000}
        />,
      ),
  },
  {
    // OB-71/OB-86: the bot list as its icon rail: avatars, and the open bot's chat initials.
    name: "chats-sidebars-rail",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialBots={[proofBots[0] as Bot]}
          initialBotsWidth={BOTS_COLUMN.rail}
          clock={() => f.conversation.updatedAt + 60_000}
        />,
      ),
  },
  {
    // OB-61: the New topical chat form (title optional, expiry one week by default).
    name: "chats-topics-form",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialBots={[proofBots[0] as Bot]}
          initialTopicForm
          clock={() => f.conversation.updatedAt + 60_000}
        />,
      ),
  },
  {
    // OB-61: on a phone the column is a drawer opened from the chat header.
    name: "chats-topics-mobile",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialBots={[proofBots[0] as Bot]}
          initialChatsOpen
          clock={() => f.conversation.updatedAt + 60_000}
        />,
      ),
  },
  {
    // OB-66: a topical chat open; OB-70: its Edit topic and Delete chat in the header's "…"
    // menu (open here), and its row's trash button beside it. No archived chats or bots.
    name: "chats-topic-delete",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true)}
          initialTab="chats"
          initialConversationId={ConversationId.parse("cnv_tax00001")}
          initialBots={[proofBots[0] as Bot]}
          initialProviders={proofChatProviders}
          initialMoreOpen
          clock={() => f.conversation.updatedAt + 60_000}
        />,
      ),
  },
  {
    // OB-62: the transcript draws where a restart starts a fresh context, and where the
    // bot's brain changed, as lines rather than messages.
    name: "chats-context-divider",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={contextDividerChatClient()}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialBots={[proofBots[0] as Bot]}
        />,
      ),
  },
  {
    // OB-48: the chat box holding two pasted screenshots and a file, with the
    // `[image-N.png]` references Sarel asked for. The send button is live with no text of its
    // own, because the files are the message.
    name: "chats-composer-attachments",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialBots={[proofBots[0] as Bot]}
          initialComposer={{
            text: "In this screenshot [image-1.png] the app works fine, but in this one [image-2.png] I am getting the error. What went wrong? [notes.txt]",
            files: [
              {
                name: "image-1.png",
                mediaType: "image/png",
                size: 184_320,
                url: SHOT_ONE,
              },
              {
                name: "image-2.png",
                mediaType: "image/png",
                size: 201_456,
                url: SHOT_TWO,
              },
              {
                name: "notes.txt",
                mediaType: "text/plain",
                size: 1_204,
                url: "",
              },
            ],
          }}
        />,
      ),
  },
  {
    // DF-12: the header names the model and the reasoning level its newest run used.
    name: "chats-reasoning-level",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true, true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialBots={[proofBots[0] as Bot]}
        />,
      ),
  },
  {
    name: "chats-trace-open",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true, true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialTraceRunId={f.run.id as string}
        />,
      ),
  },
  {
    name: "chats-run-active",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true, true, true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          // One bot, so no switcher: the state is the bubble and its thinking avatar.
          initialBots={[proofBots[0] as Bot]}
        />,
      ),
  },
  {
    // U-30: an active browser session's trace, with its newest frame and the Stop button.
    name: "chats-live-view",
    tab: "chats",
    render: () =>
      renderToStaticMarkup(
        <App
          client={chatClient(true, true, true, undefined, undefined, true)}
          initialTab="chats"
          initialConversationId={f.conversation.id}
          initialTraceRunId={f.run.id as string}
        />,
      ),
  },
];
