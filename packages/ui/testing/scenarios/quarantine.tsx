/**
 * U-34: held secrets — the card and the placeholder chip in the chat, Settings' list with the
 * places that held one, and the Keep form with where the value may be sent (RF-17 scenario
 * module).
 */
import { createStore, type HubClient } from "@bokybot/client";
import {
  type Message,
  MessageId,
  QuarantineId,
  quarantinePlaceholder,
  type SecretQuarantine,
  SecretSourceId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { QuarantineCard } from "../../src/quarantine/QuarantineCard.tsx";
import { QuarantineSection } from "../../src/quarantine/QuarantinePanel.tsx";
import { chatClient } from "./clients.tsx";
import { PROOF_NOW, proofBots } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

const heldNow: SecretQuarantine = {
  ...f.quarantine,
  createdAt: PROOF_NOW - 12 * 60_000,
  expiresAt: PROOF_NOW + 23 * 60 * 60_000,
};
const { runId: _sweptRun, botId: _sweptBot, ...sweptBase } = f.quarantine;
const heldSwept: SecretQuarantine = {
  ...sweptBase,
  id: QuarantineId.parse("q_swept0001"),
  kind: "password",
  label: "Database password",
  placeholder: quarantinePlaceholder(
    "Database password",
    QuarantineId.parse("q_swept0001"),
  ),
  source: { kind: "url", url: "https://wiki.example.com/setup/postgres" },
  createdAt: PROOF_NOW - 3 * 60 * 60_000,
  expiresAt: PROOF_NOW + 21 * 60 * 60_000,
};
const heldKept: SecretQuarantine = {
  ...f.quarantine,
  id: QuarantineId.parse("q_kept00001"),
  placeholder: quarantinePlaceholder(
    f.quarantine.label,
    QuarantineId.parse("q_kept00001"),
  ),
  status: "kept",
  createdAt: PROOF_NOW - 2 * 24 * 60 * 60_000,
  resolvedAt: PROOF_NOW - 2 * 24 * 60 * 60_000 + 60_000,
};

/** The chat with a held secret: its run, the card, and the placeholder in the answer. */
function quarantineChatClient(): HubClient {
  const client = chatClient(true);
  const s = client.store.getState();
  const answer: Message = {
    ...f.answer,
    id: MessageId.parse("msg_held00001"),
    text: `I read \`~/projects/app/.env\`. The key in it, ${heldNow.placeholder}, was held back, so I can't see it.`,
    createdAt: f.answer.createdAt + 2_000,
  };
  const all = [...(s.messages[f.conversation.id as string]?.all ?? []), answer];
  (client as { store: HubClient["store"] }).store = createStore({
    ...s,
    runs: { [f.run.id as string]: f.run },
    runIds: { [f.conversation.id as string]: [f.run.id as string] },
    quarantines: { [heldNow.id as string]: heldNow },
    devices: { ...s.devices, [f.pc.id as string]: f.pc },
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

/** Settings' held secrets: three holds in the store, and two recorded places. */
function quarantineSettings(): string {
  const client = chatClient(true);
  (client as { store: HubClient["store"] }).store = createStore({
    ...client.store.getState(),
    quarantines: {
      [heldNow.id as string]: heldNow,
      [heldSwept.id as string]: heldSwept,
      [heldKept.id as string]: heldKept,
    },
    devices: { [f.pc.id as string]: f.pc },
  });
  return renderToStaticMarkup(
    <App
      client={client}
      initialTab="settings"
      settings={
        <QuarantineSection
          client={client}
          now={PROOF_NOW}
          initialBots={proofBots}
          initialSources={[
            {
              id: SecretSourceId.parse("src_place0001"),
              source: heldSwept.source,
              foundAt: heldSwept.createdAt,
            },
            {
              id: SecretSourceId.parse("src_place0002"),
              source: f.quarantine.source,
              foundAt: heldNow.createdAt,
            },
          ]}
        />
      }
    />,
  );
}

export const quarantineScreens: readonly Screen[] = [
  // U-34: a held secret in the chat (the card and the placeholder chip), Settings' list
  // with the places that held one, and the Keep form, which a static render can't click to.
  {
    name: "chats-quarantine",
    tab: "chats",
    // U-34 review #5: the card and the placeholder chip sit under the messages, off a phone
    // screen. Start the proof at the bottom so the static screenshot shows them.
    scrollBottom: true,
    render: () =>
      renderToStaticMarkup(
        <App
          client={quarantineChatClient()}
          initialTab="chats"
          initialConversationId={f.conversation.id}
        />,
      ),
  },
  {
    name: "settings-quarantine",
    tab: "settings",
    render: quarantineSettings,
  },
  {
    name: "settings-quarantine-keep",
    tab: "settings",
    render: () =>
      renderToStaticMarkup(
        <App
          initialTab="settings"
          settings={
            <QuarantineCard
              quarantine={heldNow}
              botName={f.boss.name}
              devices={[f.pc]}
              now={PROOF_NOW}
              onKeep={() => {}}
              onDiscard={() => {}}
              initialNaming
            />
          }
        />,
      ),
  },
];
