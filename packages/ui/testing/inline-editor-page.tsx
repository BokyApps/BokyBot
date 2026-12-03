/**
 * DF-18: the page `inline-editor-e2e.ts` drives. The real `App` and the real panels, bundled for
 * the browser, against a stub client with lists long enough to scroll: the editors open on the
 * screen a person uses, inside DF-14's scroll pane, without a Hub or a sign-in behind them.
 * RPCs the scenarios don't need are left unanswered. The tab comes from the fragment
 * (`#settings`, `#routines`, `#devices`, `#projects`). The rows are written out here rather than
 * taken from `@bokybot/protocol/testing`, whose barrel also exports the Node-only fake Hub; the
 * one project (for its team rows) is that fixture, put on the page by the runner.
 */
import { createStore, type HubClient, initialState } from "@bokybot/client";
import {
  Bot,
  type BotId,
  type ConversationId,
  type Device,
  type DeviceId,
  type Project,
  type ProviderView,
  type Routine,
  type RoutineId,
  type User,
  type UserId,
} from "@bokybot/protocol";
import { createRoot } from "react-dom/client";
import { App, DevicesTab } from "../src/App.tsx";
import { BotsPanel } from "../src/bots/BotsPanel.tsx";
import { authApi } from "../src/settings/auth-api.ts";
import { SettingsPage } from "../src/settings/SettingsPage.tsx";
import type { Tab } from "../src/shell/tabs.ts";

const project = (globalThis as { DF18_PROJECT?: Project }).DF18_PROJECT;
const T0 = 1_791_000_000_000;
const owner: User = {
  id: "usr_owner00001" as UserId,
  displayName: "Owner",
  role: "owner",
  createdAt: T0,
  disabled: false,
};
const ROWS = 12;
const n = (i: number) => String(i + 1).padStart(5, "0");
const bots: Bot[] = Array.from({ length: ROWS }, (_, i) => ({
  id: `bot_row${n(i)}` as BotId,
  userId: owner.id,
  name: `Bot ${i + 1}`,
  avatar: "preset:boss",
  instructions: "Be concise.",
  tools: ["shell", "files_read"],
  skills: [],
  allowedDevices: "all",
  visibility: "personal",
  sandbox: { mode: "sandboxed" },
  createdAt: T0,
  updatedAt: T0,
  ...(i === 0 ? { primary: true as const } : {}),
}));
const devices: Device[] = Array.from({ length: ROWS }, (_, i) => ({
  id: `dev_row${n(i)}` as DeviceId,
  userId: owner.id,
  name: `Device ${i + 1}`,
  kind: "server",
  status: "offline",
  sharedWith: [],
  policy: {
    read: "auto",
    write: "ask",
    exec: "ask",
    destructive: "ask",
    autoWhenTainted: [],
  },
  createdAt: T0,
}));
const routines: Routine[] = Array.from({ length: ROWS }, (_, i) => ({
  id: `rtn_row${n(i)}` as RoutineId,
  userId: owner.id,
  botId: bots[0]?.id as BotId,
  conversationId: "cnv_conv0001" as ConversationId,
  title: `Routine ${i + 1}`,
  prompt: "Check the disk space.",
  cron: "0 7 * * MON-FRI",
  timezone: "Africa/Johannesburg",
  enabled: true,
  nextRunAt: T0 + 86_400_000,
  createdAt: T0,
  updatedAt: T0,
}));
const providers: ProviderView[] = Array.from({ length: 3 }, (_, i) => ({
  id: `prv_row${n(i)}` as ProviderView["id"],
  scope: "user",
  kind: "openai-compatible",
  name: `Provider ${i + 1}`,
  baseUrl: "https://example.com/v1",
  auth: "api_key",
  models: ["model-a", "model-b"],
  reasoning: {
    "model-a": { levels: ["low", "high"], default: "low" },
    "model-b": {
      levels: ["none", "minimal", "high", "xhigh"],
      default: "high",
    },
  },
  enabled: true,
  createdAt: T0,
  mine: true,
  hasKey: true,
}));

// DF-23: keep the fake server's saved bots through a page reload.
const storedBots = sessionStorage.getItem("DF23_BOTS");
if (storedBots)
  bots.splice(0, bots.length, ...Bot.array().parse(JSON.parse(storedBots)));

const never = () => new Promise<never>(() => {});
const botUpdate = async (patch: Parameters<HubClient["botUpdate"]>[0]) => {
  const index = bots.findIndex((b) => b.id === patch.botId);
  if (index < 0) throw new Error("Bot not found");
  const saved = Bot.parse({
    ...bots[index],
    ...patch,
    reasoningEffort: patch.reasoningEffort ?? undefined,
    safetyPreset: patch.safetyPreset ?? undefined,
    sharedMemory: patch.sharedMemory || undefined,
  });
  bots[index] = saved;
  sessionStorage.setItem("DF23_BOTS", JSON.stringify(bots));
  return { bot: saved };
};
const answers = {
  botUpdate,
  botList: async () => ({ bots }),
  routineList: async () => ({ routines }),
  providerList: async () => ({ providers }),
  providerSubscriptions: async () => ({ subscriptions: [] }),
};
const base = {
  store: createStore({
    ...initialState,
    devices: Object.fromEntries(devices.map((d) => [d.id as string, d])),
    projects: project ? { [project.id]: project } : {},
  }),
  connection: {
    state: "live",
    attempt: 0,
    retryAt: undefined,
    error: undefined,
    user: owner,
    headSeq: 1,
  },
  subscribeConnection: () => () => {},
  connect: () => Promise.resolve(),
  close: () => Promise.resolve(),
};
const client = new Proxy(base, {
  get(target, key) {
    if (key in target) return target[key as keyof typeof target];
    if (typeof key !== "string" || key === "then") return undefined;
    return answers[key as keyof typeof answers] ?? never;
  },
}) as unknown as HubClient;
const api = authApi({ fetch: never });

const tab = (location.hash.slice(1) || "settings") as Tab;
const root = document.getElementById("root");
if (!root) throw new Error("#root missing");
createRoot(root).render(
  <App
    client={client}
    initialTab={tab}
    initialRoutines={routines}
    settings={
      <SettingsPage
        replaceUrl={() => {}}
        sections={{
          // OB-44: a device's editor is a Settings section now; the page opens it from `#devices`.
          devices: (
            <DevicesTab
              auth={{ api, totp: false }}
              initialManageDeviceId={undefined}
            />
          ),
          bots: (
            <BotsPanel
              client={client}
              api={api}
              owner
              initialBots={bots}
              initialProviders={providers}
            />
          ),
        }}
      />
    }
  />,
);
