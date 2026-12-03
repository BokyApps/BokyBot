/**
 * OB-79/OB-69d/OB-89: Settings > Brains as the reference — one column of logo cards (two Claude
 * accounts, Codex, Grok, OpenCode, Command Code and an API brain), the same page
 * with one account open, and a Grok account moved into the pool (RF-17 scenario module).
 */
import { createStore, type HubClient } from "@bokybot/client";
import {
  type Bot,
  BotId,
  type HarnessView,
  type ProviderView,
  type RuntimeView,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import type { BrainSettings } from "../../src/brains/BrainCards.tsx";
import { BrainsPanel } from "../../src/brains/BrainsPanel.tsx";
import { proofApi } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/** The default Boss, without a model: its brain is the default Claude Code account. */
const { model: _proofBossModel, ...proofBoss } = f.boss;

/** OB-79: four bots, so the usage chips say something. */
const proofBrainBots: Bot[] = [
  {
    ...proofBoss,
    brain: {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
    },
  },
  {
    ...proofBoss,
    id: BotId.parse("bot_brains00002"),
    name: "Household",
    brain: {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
    },
  },
  {
    ...proofBoss,
    id: BotId.parse("bot_brains00003"),
    name: "Researcher",
    brain: {
      kind: "api",
      providerId: f.provider.id,
      model: "deepseek-chat",
    },
    model: { providerId: f.provider.id, model: "deepseek-chat" },
  },
  {
    ...proofBoss,
    id: BotId.parse("bot_brains00004"),
    name: "Errands",
  },
];

/** OB-79: the reference's list — two Claude Code accounts, a Codex, and the rest. */
const proofBrainHarnesses: HarnessView[] = [
  {
    id: "claude-code",
    found: "managed",
    version: "2.1.299",
    tooOld: false,
    adapter: "ready",
    signIn: "signed-in",
    mode: "subscription",
    accounts: [
      {
        id: "default",
        label: "owner@example.com",
        email: "owner@example.com",
        createdAt: 1_791_000_000_000,
        signIn: "signed-in",
        refused: false,
        ready: true,
      },
      {
        id: "a-work",
        label: "sarel@bokybot.dev",
        email: "sarel@bokybot.dev",
        createdAt: 1_791_000_000_000,
        signIn: "signed-in",
        refused: false,
        ready: true,
      },
    ],
  },
  {
    id: "codex",
    found: "managed",
    version: "0.164.0",
    tooOld: false,
    adapter: "ready",
    signIn: "signed-in",
    mode: "subscription",
    accounts: [
      {
        id: "default",
        label: "sarel@example.com",
        email: "sarel@example.com",
        createdAt: 1_791_000_000_000,
        signIn: "signed-in",
        refused: false,
        ready: true,
      },
    ],
  },
  {
    id: "grok",
    found: "system",
    version: "1.0.77",
    tooOld: false,
    adapter: "ready",
    signIn: "signed-in",
    mode: "subscription",
    accounts: [
      {
        id: "default",
        label: "default",
        email: null,
        createdAt: 1_791_000_000_000,
        signIn: "signed-in",
        refused: false,
        ready: true,
      },
    ],
  },
  {
    id: "opencode",
    found: "system",
    version: "2.2.7",
    tooOld: false,
    adapter: "ready",
    signIn: "signed-in",
    mode: "subscription",
    accounts: [
      {
        id: "default",
        label: "default",
        email: null,
        createdAt: 1_791_000_000_000,
        signIn: "signed-in",
        refused: false,
        ready: true,
      },
    ],
  },
  {
    id: "commandcode",
    found: "system",
    version: "1.65.2",
    tooOld: false,
    adapter: "ready",
    signIn: "signed-in",
    mode: "subscription",
    accounts: [
      {
        id: "default",
        label: "default",
        email: null,
        createdAt: 1_791_000_000_000,
        signIn: "signed-in",
        refused: false,
        ready: true,
      },
    ],
  },
];

/** OB-79: Claude Code has the update the reference shows. */
const proofBrainRuntimes: RuntimeView[] = [
  {
    id: "claude-code",
    status: "managed",
    version: "2.1.299",
    latest: "2.1.323",
    enabled: true,
    bots: [],
  },
  {
    id: "codex",
    status: "managed",
    version: "0.164.0",
    latest: "0.164.0",
    enabled: true,
    bots: [],
  },
  {
    id: "grok",
    status: "system",
    version: "1.0.77",
    enabled: true,
    bots: [],
  },
  {
    id: "opencode",
    status: "system",
    version: "2.2.7",
    enabled: true,
    bots: [],
  },
  {
    id: "commandcode",
    status: "system",
    version: "1.65.2",
    enabled: true,
    bots: [],
  },
];

const proofBrainSettings: BrainSettings = {
  bots: proofBrainBots,
  runtimes: proofBrainRuntimes,
  presets: {},
};

/** DeepSeek as the one API brain. */
const proofBrainProviders: ProviderView[] = [
  { ...f.provider, mine: true, hasKey: true },
];

/** No socket: the panel's reads are never made in a static render. */
const noBrains = {
  store: createStore(),
  botList: () => new Promise<never>(() => {}),
  request: () => new Promise<never>(() => {}),
} as unknown as HubClient;

/** OB-69d: the same page with one Grok account direct and one already in the pool. */
const proofGrokPoolHarnesses: HarnessView[] = proofBrainHarnesses.map((h) =>
  h.id === "grok"
    ? {
        ...h,
        accounts: [
          ...(h.accounts ?? []),
          {
            id: "a-second",
            label: "sarel@example.com",
            email: "sarel@example.com",
            createdAt: 1_791_000_000_000,
            signIn: "signed-in",
            refused: false,
            ready: true,
            pooled: true,
          },
        ],
      }
    : h,
);

/** OB-76: Settings > Brains, optionally with one account's actions open. */
function brainsScreen(
  expanded?: string,
  harnesses: HarnessView[] = proofBrainHarnesses,
): string {
  return renderToStaticMarkup(
    <App
      initialTab="settings"
      settings={
        <BrainsPanel
          client={noBrains}
          api={proofApi}
          totp={false}
          initialSettings={proofBrainSettings}
          initialHarnesses={harnesses}
          initialProviders={proofBrainProviders}
          {...(expanded ? { initialExpanded: expanded } : {})}
        />
      }
    />,
  );
}

export const brainScreens: readonly Screen[] = [
  {
    name: "settings-brains",
    tab: "settings",
    render: () => brainsScreen(),
  },
  {
    name: "settings-brains-expanded",
    tab: "settings",
    render: () => brainsScreen("harness:claude-code:a-work"),
  },
  // OB-69d: a direct Grok account with "Move to the pool" open, and one already in the pool.
  {
    name: "settings-brains-grok-pool",
    tab: "settings",
    render: () => brainsScreen("harness:grok:default", proofGrokPoolHarnesses),
  },
];
