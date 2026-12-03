/**
 * OB-59/OB-60: Settings → Memory — the pointer to the wiki, and the long-term memory browser
 * with every date group, a search that found something, a Load more, and one row's actions
 * open (RF-17 scenario module).
 */
import { BotId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { WikiMemorySection } from "../../src/connectors/KnowledgePanel.tsx";
import {
  LongTermMemorySection,
  type RecallListAnswer,
} from "../../src/connectors/LongTermMemory.tsx";
import type { Screen } from "./harness.tsx";

/** Settings → Memory after OB-59: the pointer to the wiki. */
function memoryScreen(): string {
  return renderToStaticMarkup(
    <App initialTab="settings" settings={<WikiMemorySection />} />,
  );
}

/**
 * OB-60: the long-term memory browser from fixed memories, so a static page has every date
 * group. The clock is fixed too: the groups must not depend on the day the proof runs.
 */
const proofNow = new Date(2026, 10, 13, 12, 0, 0).getTime();
const proofAt = (days: number, hour = 9): string => {
  const d = new Date(proofNow);
  d.setDate(d.getDate() - days);
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
};

const proofHousehold = BotId.parse("bot_household01");

const proofLongTerm: RecallListAnswer = {
  provider: "mnemosyne",
  editable: true,
  total: 87,
  nextCursor: "cHJvb2YtcGFnZS0y.signature",
  bots: [
    { id: f.boss.id, name: f.boss.name },
    { id: proofHousehold, name: "Household" },
  ],
  memories: [
    {
      id: "proofmemory001",
      content: "Sarel likes rooibos, not coffee, and takes it without sugar.",
      kind: "working",
      source: "conversation with the bot Boss",
      createdAt: proofAt(0, 10),
      botId: f.boss.id,
      importance: 0.7,
    },
    {
      id: "proofmemory002",
      content:
        "The printer is on 192.168.1.40 and speaks IPP; its toner is a 26A.",
      kind: "working",
      source: "conversation with the bot Household",
      createdAt: proofAt(0, 9),
      botId: proofHousehold,
      importance: 0.4,
    },
    {
      id: "proofmemory003",
      content:
        "Homelab is the always-on server, runs Ubuntu 24.04, and every backup lands on the NAS.",
      kind: "working",
      source: "conversation with the bot Boss",
      createdAt: proofAt(1, 18),
      botId: f.boss.id,
      importance: 0.9,
    },
    {
      id: "proofmemory004",
      content:
        "Trash day is Thursday; the green bin goes out on Wednesday night.",
      kind: "working",
      source: "conversation with the bot Household",
      createdAt: proofAt(1, 8),
      botId: proofHousehold,
    },
    {
      id: "proofmemory005",
      content:
        "The weekly shop list starts with oats, rooibos, olive oil and dog food.",
      kind: "working",
      source: "conversation with the bot Boss",
      createdAt: proofAt(3, 19),
      botId: f.boss.id,
      importance: 0.3,
    },
    {
      id: "proofmemory006",
      content: "The garage door remote is kept in the kitchen drawer.",
      kind: "episodic",
      source: "conversation with the bot Household",
      createdAt: proofAt(4, 7),
      botId: proofHousehold,
    },
    {
      id: "proofmemory007",
      content:
        "Anna bought a PS5 this month and wants a second controller for co-op.",
      kind: "working",
      source: "conversation with the bot Household",
      createdAt: proofAt(9, 16),
      botId: proofHousehold,
      importance: 0.5,
    },
    {
      id: "proofmemory008",
      content: "Deploys go through the VM and never straight from the laptop.",
      kind: "working",
      source: "conversation with the bot Boss",
      createdAt: proofAt(11, 11),
      botId: f.boss.id,
    },
    {
      id: "proofmemory009",
      content: "The Wi-Fi password is in the vault, never in the wiki.",
      kind: "working",
      source: "conversation with the bot Boss",
      createdAt: proofAt(23, 14),
      botId: f.boss.id,
      importance: 0.8,
    },
    {
      id: "proofmemory010",
      content: "The old NAS was retired after its third disk failed.",
      kind: "working",
      source: "conversation with the bot Boss",
      createdAt: proofAt(45, 9),
      botId: f.boss.id,
    },
    {
      id: "proofmemory011",
      content:
        "A memory with <b>not markup</b> & a <script>alert(1)</script> in it stays text.",
      kind: "working",
      source: "conversation with the bot Household",
      createdAt: proofAt(70, 9),
      botId: proofHousehold,
    },
    {
      id: "proofmemory012",
      content: "The house was built in 1968 and the wiring was redone in 2005.",
      kind: "episodic",
      source: "conversation with the bot Household",
      createdAt: proofAt(120, 9),
      botId: proofHousehold,
    },
  ],
};

/** No socket: the static page shows the first page from the fixture, never a request. */
const noLongTerm = {
  request: () => new Promise<never>(() => {}),
} as never;

function longTermMemoryScreen(expanded?: string): string {
  return renderToStaticMarkup(
    <App
      initialTab="settings"
      settings={
        <LongTermMemorySection
          client={noLongTerm}
          initial={proofLongTerm}
          now={proofNow}
          {...(expanded ? { initialExpanded: expanded } : {})}
        />
      }
    />,
  );
}

export const memoryScreens = {
  pointer: [
    {
      name: "settings-memory",
      tab: "settings",
      render: memoryScreen,
    },
  ] satisfies readonly Screen[],
  longTerm: [
    {
      // OB-60: the long-term memory browser. Many memories across bots and dates, a search
      // that found something and a Load more; the second screen opens one row's actions.
      name: "settings-memory-long-term",
      tab: "settings",
      render: () => longTermMemoryScreen(),
    },
    {
      name: "settings-memory-long-term-expanded",
      tab: "settings",
      render: () => longTermMemoryScreen(proofLongTerm.memories[0]?.id),
    },
  ] satisfies readonly Screen[],
};
