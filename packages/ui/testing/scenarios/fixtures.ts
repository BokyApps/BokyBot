/**
 * The proof's shared fixtures (RF-17, split out of `proof.tsx`): the device list,
 * the proof clock, the seeded composer screenshots, the never-answering stub clients,
 * the bots every chat screen starts with, and the provider lists the pickers read.
 * Scenario modules import these; nothing here renders anything.
 */
import {
  approvalPolicy,
  type Bot,
  BotId,
  type Device,
  DeviceId,
  type ProviderView,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { authApi } from "../../src/settings/auth-api.ts";

/**
 * U-34: held secrets, timed against the proof's own clock so the card reads "found
 * 12 min ago" rather than a fixture date. One a run of the open conversation found, one a
 * sweep found with no bot (Discard only), and one already kept.
 */
export const PROOF_NOW = Date.now();

/** The fixtures' fixed clock, plus one device that is offline with a last-seen time. */
export const devices: readonly Device[] = [
  f.vm,
  f.pc,
  {
    ...f.pc,
    id: DeviceId.parse("dev_laptop0001"),
    name: "Sarel's laptop",
    status: "offline" as const,
    lastSeenAt: Date.now() - 2 * 3_600_000,
  },
  f.phone,
];

/**
 * The same list with the PC's policy edited risk by risk (U-13), so the settings panel renders
 * the "Custom" state: a policy that matches no preset any more.
 */
export const customDevices: readonly Device[] = devices.map((d) =>
  d.id === f.pc.id
    ? { ...d, policy: { ...approvalPolicy("smart"), exec: "deny" as const } }
    : d,
);

/**
 * OB-48: the two screenshots a person pastes into the chat box. A still proof page has no
 * object URLs, so the composer's seeded previews name a small SVG as their bytes; the real
 * composer makes an object URL of the file on the clipboard instead.
 */
export const shot = (label: string, fill: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160"><rect width="240" height="160" fill="${fill}"/><text x="12" y="32" fill="#ffffff" font-family="monospace" font-size="16">${label}</text></svg>`,
  )}`;
export const SHOT_ONE = shot("works fine", "#3b6fb6");
export const SHOT_TWO = shot("the error", "#a8483f");
/**
 * OB-80's proof avatar: a small square head-and-shoulders, so the card's round avatar reads
 * as one instead of a plain disc (the card crops it to a circle).
 */
export const SHOT_AVATAR = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#b35a3b"/><circle cx="40" cy="30" r="14" fill="#f2d3bc"/><path d="M10 80c4-18 20-26 30-26s26 8 30 26z" fill="#f2d3bc"/></svg>',
)}`;

/** The auth API every static settings screen gets: nothing is ever asked of a Hub. */
export const proofApi = authApi({ fetch: () => new Promise<never>(() => {}) });

/** No socket: the bots, providers and skills screens' calls are never made. */
export const noBots = {
  botList: () => new Promise<never>(() => {}),
  botCreate: () => new Promise<never>(() => {}),
  botUpdate: () => new Promise<never>(() => {}),
  botDelete: () => new Promise<never>(() => {}),
  skillCuratorStatus: () => new Promise<never>(() => {}),
  providerList: () => new Promise<never>(() => {}),
  providerTest: () => new Promise<never>(() => {}),
};

/**
 * A bot name with no space in it, at the 120 characters a review tried: it must wrap or be
 * cut short, never widen the page at 390 px.
 */
export const LONG_NAME =
  `Researcher${"OfEverythingInTheHouse".repeat(5)}`.slice(0, 120);
/**
 * The owner's bots: the open one (the fixture conversation's own bot, so its chip is the
 * current one), one to switch to, and one with a long unbroken name.
 */
// The other bots are built from Boss, but only Boss is the primary bot (D-03).
const { primary: _primary, ...notPrimary } = f.boss;
export const proofBots: Bot[] = [
  {
    ...f.boss,
    name: "Boss",
    avatar: "preset:boss",
    instructions: "Run the household.",
    tools: ["shell", "files_read"],
    skills: ["disk-check"],
    allowedDevices: "all",
    visibility: "personal",
    // DA-08: the list and the edit form show the preset in force.
    safetyPreset: "balanced",
  },
  {
    ...notPrimary,
    id: BotId.parse("bot_coder00001"),
    name: "Coder",
    avatar: "preset:coder",
    instructions: "Write and review code.",
    tools: ["shell"],
    skills: [],
    allowedDevices: [],
    visibility: "shared",
    safetyPreset: "cautious",
  },
  {
    ...notPrimary,
    id: BotId.parse("bot_research01"),
    name: LONG_NAME,
    avatar: "preset:researcher",
    instructions: "Find things out.",
    tools: [],
    skills: [],
    allowedDevices: [],
    visibility: "personal",
  },
];
/**
 * What a member sees: a bot the Hub's owner shares with them. Its owner is the Hub owner,
 * never the member (only the owner owns bots, H-20).
 */
export const memberBots: Bot[] = [
  { ...(proofBots[1] as Bot), userId: f.owner.id },
];
/**
 * A bot whose model is on one of the proof providers, so the open edit form's picker has a
 * provider and a model list to draw (BUG-01).
 */
export const proofBotEditing: Bot = {
  ...(proofBots[0] as Bot),
  model: {
    providerId: "prv_proof000001" as NonNullable<Bot["model"]>["providerId"],
    model: "openai/gpt-5.2",
  },
  reasoningEffort: "high",
  // OB-41b: the proof shows the new Personality and Backup brain controls.
  personality: "Warm and concise, with a dry streak.",
  backupBrain: {
    kind: "api",
    providerId: "prv_proof000001" as NonNullable<Bot["model"]>["providerId"],
    model: "anthropic/claude-sonnet-4",
  },
};

/** Two providers, in the two shapes a list takes: an API key, and a subscription. */
export const proofProviders: ProviderView[] = [
  {
    id: "prv_proof000001" as ProviderView["id"],
    scope: "user",
    kind: "openai-compatible",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    auth: "api_key",
    models: ["anthropic/claude-sonnet-4", "openai/gpt-5.2"],
    reasoning: {
      "openai/gpt-5.2": {
        levels: ["none", "low", "medium", "high", "xhigh"],
        default: "medium",
      },
    },
    enabled: true,
    createdAt: 1_791_000_000_000,
    mine: true,
    hasKey: true,
  },
  {
    id: "prv_proof000002" as ProviderView["id"],
    scope: "user",
    kind: "openai-compatible",
    name: "Grok (SuperGrok / X Premium)",
    auth: "oauth",
    subscription: "xai",
    models: [],
    enabled: true,
    createdAt: 1_791_000_000_000,
    mine: true,
    hasKey: true,
  },
];

/**
 * OB-67: the chat header's provider list. The fixture bot's model is on the DeepSeek
 * provider, so the header says "deepseek-chat · DeepSeek API".
 */
export const proofChatProviders: ProviderView[] = [
  { ...f.provider, mine: true, hasKey: true },
  ...proofProviders,
];
