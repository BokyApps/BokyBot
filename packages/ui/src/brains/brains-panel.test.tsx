/**
 * OB-79: Settings > Brains as Sarel's reference — one column of logo cards, ordered like with
 * like, each expanding to every action. These tests pin the card shape, the order, and every
 * flow OB-76's rows had: rename, default, the enable toggle, update/install, sign in and out,
 * removal with its bot preview, and the API card's edit, test and removal.
 */
import { afterEach, expect, jest, test } from "bun:test";
import { createStore, type HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  type BotBrain,
  type BrainView,
  ErrorCode,
  type HarnessView,
  type ModelPresetView,
  type ProviderView,
  RpcError,
  type RuntimeAccountView,
  type RuntimeLogin,
  type RuntimeView,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { authApi } from "../settings/auth-api";
import { fragmentTab, redirectBrainRoute } from "../shell/tabs";
import { BrainsPanel } from "./BrainsPanel";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});
const api = authApi({
  fetch: async () => {
    throw new Error("no network");
  },
});
const account = (
  id: string,
  label: string,
  over: Partial<RuntimeAccountView> = {},
): RuntimeAccountView => ({
  id,
  label,
  email: null,
  createdAt: 1,
  ready: true,
  refused: false,
  signIn: "signed-in",
  ...over,
});
const provider: ProviderView = {
  id: "prv_0123456789ab" as ProviderView["id"],
  scope: "user",
  kind: "openai-compatible",
  name: "DeepSeek",
  baseUrl: "https://api.deepseek.com/v1",
  auth: "api_key",
  models: ["deepseek-chat", "deepseek-reasoner"],
  enabled: true,
  createdAt: 1,
  mine: true,
  hasKey: true,
};
const single = (label = "default"): RuntimeAccountView[] => [
  account("default", label),
];
function hub() {
  const accounts = [
    account("default", "Personal"),
    account("a-work", "Work"),
    account("a-out", "Offline", { ready: false, signIn: "signed-out" }),
    account("a-denied", "Refused login", {
      ready: false,
      refused: true,
      signIn: "refused",
      reason: "This account can't be used here",
    }),
    account("a-broken", "Broken", {
      ready: false,
      signIn: "unknown",
      reason: "The CLI didn't answer",
    }),
  ];
  const state = {
    accounts,
    harnesses: [
      {
        id: "claude-code",
        found: "managed",
        version: "2.1.300",
        tooOld: false,
        adapter: "ready",
        signIn: "signed-in",
        mode: "subscription",
        accounts,
      },
      {
        id: "codex",
        found: "none",
        tooOld: false,
        adapter: "ready",
        signIn: "signed-out",
      },
      {
        id: "grok",
        found: "system",
        version: "1.0.77",
        tooOld: false,
        adapter: "ready",
        signIn: "signed-in",
        mode: "subscription",
        accounts: single(),
      },
      {
        id: "opencode",
        found: "system",
        version: "2.2.0",
        tooOld: false,
        adapter: "ready",
        signIn: "signed-in",
        mode: "subscription",
        accounts: single(),
      },
      {
        id: "commandcode",
        found: "system",
        version: "1.65.2",
        tooOld: false,
        adapter: "ready",
        signIn: "signed-in",
        mode: "subscription",
        accounts: single(),
      },
    ] as HarnessView[],
    runtimes: [
      {
        id: "claude-code",
        status: "managed",
        version: "2.1.300",
        latest: "2.1.301",
        enabled: true,
        bots: [],
      },
      {
        id: "codex",
        status: "missing",
        latest: "1.1.0",
        enabled: false,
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
        version: "2.2.0",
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
    ] as RuntimeView[],
    providers: [
      structuredClone(provider),
      {
        ...structuredClone(provider),
        id: "prv_disabled0001" as ProviderView["id"],
        name: "Paused API",
        enabled: false,
      },
    ],
    bots: [
      {
        ...f.boss,
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
        model: undefined,
      },
      {
        ...f.boss,
        id: "bot_inherited01",
        name: "Follows Hub",
        brain: undefined,
        model: undefined,
      },
      {
        // A legacy bare `{kind:"api"}` with no provider has no brain.
        ...f.boss,
        id: "bot_inherited02",
        name: "Bare API bot",
        brain: { kind: "api" },
        model: undefined,
      },
      {
        // A preset is the bot's own choice: never counted as following the default.
        ...f.boss,
        id: "bot_preset00001",
        name: "Preset bot",
        brain: undefined,
        model: undefined,
        modelPresetId: "mp_0123456789ab",
      },
      {
        ...f.boss,
        id: "bot_api0000001",
        name: "API bot",
        brain: { kind: "api", providerId: provider.id, model: "deepseek-chat" },
        model: { providerId: provider.id, model: "deepseek-chat" },
      },
    ] as Bot[],
    presets: [] as ModelPresetView[],
    approval: null as BotBrain | null,
    computerUse: null as BotBrain | null,
    reauthApprovalOnce: false,
    reauthSwarmOnce: false,
    approvalFail: undefined as RpcError | undefined,
    /** The owner's sign-in `runtime.scan` reports running (another tab, a device, a reload). */
    activeLogin: undefined as RuntimeLogin | undefined,
    /** `runtime.login.start` refuses with this while set. */
    loginStartFail: undefined as RpcError | undefined,
    addFail: undefined as RpcError | undefined,
    fail: new Set<string>(),
    testOK: true,
    moveFails: false,
    connected: "live",
    listeners: new Set<() => void>(),
    calls: [] as [string, Record<string, unknown>][],
  };
  const store = createStore();
  const request = async (method: string, params: Record<string, unknown>) => {
    state.calls.push([method, params]);
    if (state.fail.has(method)) throw new Error("disconnected");
    switch (method) {
      case "runtime.scan":
        return {
          harnesses: structuredClone(state.harnesses),
          ...(state.activeLogin ? { activeLogin: state.activeLogin } : {}),
        };
      case "runtime.login.start":
        if (state.loginStartFail) throw state.loginStartFail;
        return { ok: true };
      case "runtime.list":
        return { runtimes: structuredClone(state.runtimes) };
      case "brain.approval.get":
        return { brain: state.approval };
      case "brain.computerUse.get":
        return { brain: state.computerUse };
      case "brain.computerUse.set":
        state.computerUse = (params.brain ?? null) as BotBrain | null;
        return { brain: state.computerUse };
      case "brain.approval.set":
        if (state.reauthApprovalOnce) {
          state.reauthApprovalOnce = false;
          throw new RpcError(ErrorCode.ReauthRequired, "Re-auth required");
        }
        if (state.approvalFail) throw state.approvalFail;
        state.approval = (params.brain ?? null) as BotBrain | null;
        return { brain: state.approval };
      case "brain.swarm.set": {
        if (state.reauthSwarmOnce) {
          state.reauthSwarmOnce = false;
          throw new RpcError(ErrorCode.ReauthRequired, "Re-auth required");
        }
        const brain = params.brain as
          | { kind: "harness"; runtimeId: string; accountId: string }
          | { kind: "api"; providerId: string };
        const allowSwarm = params.allowSwarm === true;
        if (brain.kind === "harness") {
          const harness = state.harnesses.find((x) => x.id === brain.runtimeId);
          const a = harness?.accounts?.find((x) => x.id === brain.accountId);
          if (a) a.allowSwarm = allowSwarm;
        } else {
          const p = state.providers.find((x) => x.id === brain.providerId);
          if (p) p.allowSwarm = allowSwarm;
        }
        return { brain, allowSwarm };
      }
      case "brain.list": {
        const brains: BrainView[] = [
          {
            id: "harness:claude-code:default",
            ref: {
              kind: "harness",
              runtimeId: "claude-code",
              accountId: "default",
            },
            label: "Claude Code",
            account: "Personal",
            ready: true,
            models: [{ id: "sonnet", label: "Sonnet", reasoning: ["low"] }],
          },
          {
            id: "harness:grok:default",
            ref: { kind: "harness", runtimeId: "grok", accountId: "default" },
            label: "Grok",
            account: "default",
            ready: true,
            models: [{ id: "grok-3", reasoning: [] }],
          },
          {
            id: "harness:opencode:default",
            ref: {
              kind: "harness",
              runtimeId: "opencode",
              accountId: "default",
            },
            label: "OpenCode",
            account: "default",
            ready: true,
            models: [],
          },
          {
            id: "harness:commandcode:default",
            ref: {
              kind: "harness",
              runtimeId: "commandcode",
              accountId: "default",
            },
            label: "Command Code",
            account: "default",
            ready: true,
            models: [],
          },
          ...state.providers
            .filter((p) => p.enabled)
            .map((p) => ({
              id: `api:${p.id}`,
              ref: { kind: "api" as const, providerId: p.id },
              label: p.name,
              ready: true,
              models: p.models.map((id) => ({ id, reasoning: [] })),
            })),
        ];
        return { brains };
      }
      case "runtime.account.rename": {
        const a = accounts.find((a) => a.id === params.accountId);
        if (a) a.label = String(params.label);
        break;
      }
      case "runtime.account.remove":
        if (params.confirm)
          accounts.splice(
            accounts.findIndex((a) => a.id === params.accountId),
            1,
          );
        return {
          bots: [{ id: f.boss.id, name: "Bot that will move" }],
          removed: !!params.confirm,
        };
      case "runtime.login.signOut": {
        const a = accounts.find((a) => a.id === params.accountId);
        if (a) {
          a.ready = false;
          a.refused = false;
          a.signIn = "signed-out";
        }
        break;
      }
      case "runtime.account.add":
        if (state.addFail) throw state.addFail;
        accounts.push(
          account("a-new", "New account", {
            ready: false,
            signIn: "signed-out",
          }),
        );
        return { accountId: "a-new" };
      case "runtime.enable": {
        const r = state.runtimes.find((r) => r.id === params.runtimeId);
        if (r) r.enabled = params.enabled === true;
        break;
      }
      case "runtime.check": {
        const r = state.runtimes.find((r) => r.id === "claude-code");
        if (r) r.latest = "2.1.302";
        break;
      }
      case "runtime.install": {
        const r = state.runtimes.find((r) => r.id === params.runtimeId);
        if (r) r.progress = "waiting";
        break;
      }
      case "runtime.cancel": {
        const r = state.runtimes.find((r) => r.id === params.runtimeId);
        if (r) delete r.progress;
        break;
      }
      case "provider.list":
        return { providers: structuredClone(state.providers) };
      case "bot.list":
        return { bots: state.bots };
      case "capability.list":
        return { selections: {}, offers: [] };
      case "modelPreset.list":
        return { modelPresets: state.presets };
      case "provider.subscriptions":
        return { subscriptions: [] };
      case "provider.test":
        return state.testOK
          ? { ok: true, models: provider.models }
          : {
              ok: false,
              models: [],
              error: { message: "HTTP 401 private fixture credential" },
            };
      case "provider.update": {
        const p = state.providers.find((p) => p.id === params.providerId);
        if (p) p.name = String(params.name);
        return { provider: p };
      }
      case "provider.remove":
        state.providers = [];
        return { removed: true };
      case "provider.add": {
        const p = { ...provider, name: String(params.name) };
        state.providers.push(p);
        return { provider: p };
      }
    }
    return { ok: true };
  };
  const client = {
    request,
    store,
    get connection() {
      return { state: state.connected };
    },
    subscribeConnection: (fn: () => void) => {
      state.listeners.add(fn);
      return () => state.listeners.delete(fn);
    },
    providerList: () => request("provider.list", {}),
    botList: () => request("bot.list", {}),
    capabilityList: () => request("capability.list", {}),
    providerSubscriptions: () => request("provider.subscriptions", {}),
    providerTest: (providerId: string) =>
      request("provider.test", { providerId }),
    providerUpdate: (p: Record<string, unknown>) =>
      request("provider.update", p),
    providerRemove: (providerId: string) =>
      request("provider.remove", { providerId }),
    providerAdd: (p: Record<string, unknown>) => request("provider.add", p),
  } as unknown as HubClient;
  const open = async (auth = api, owner = true) => {
    const view = rtl.render(
      <BrainsPanel client={client} api={auth} totp={false} owner={owner} />,
    );
    await rtl.act(async () => {});
    return rtl.within(view.container);
  };
  return { state, client, store, open };
}
type Query = ReturnType<typeof rtl.within>;
const escaped = (label: string) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const row = (q: Query, label: string) => {
  // OB-79: the card's whole header is a button, so its name starts with the title and goes
  // on with the chips.
  const el = q
    .getByRole("button", { name: new RegExp(`^${escaped(label)}(?: |$)`) })
    .closest("li");
  if (!el) throw new Error("missing brain card");
  return rtl.within(el);
};
/** A card starts collapsed; its actions are reachable once it is open. */
const open = async (r: Query) => {
  const toggle = r.queryByRole("button", { expanded: false });
  if (toggle) await rtl.act(async () => rtl.fireEvent.click(toggle));
  return r;
};
const click = async (q: Query, name: string) => {
  await rtl.act(async () =>
    rtl.fireEvent.click(q.getByRole("button", { name, exact: true })),
  );
};
/** The cards' titles, in the order the one column draws them. */
const titles = (q: Query) =>
  q
    .getAllByRole("listitem")
    .filter((li: Element) => li.querySelector("button[aria-expanded]"))
    .map(
      (li: Element) =>
        li.querySelector("button span.block.font-semibold")?.textContent,
    );

test("Brains is one left-aligned column of logo cards ordered like with like, with no runtime group headers", async () => {
  const h = hub();
  const q = await h.open();
  expect(q.getByRole("heading", { name: "Brains" })).toBeTruthy();
  expect(q.queryByRole("heading", { name: "Providers" })).toBeNull();
  expect(q.queryByRole("heading", { name: "Runtimes" })).toBeNull();
  const list = q.getByRole("list", { name: "Brains" });
  expect(list.className).toContain("max-w-[45rem]");
  expect(list.className).toContain("flex-col");
  expect(list.className).not.toContain("grid");
  // Every Claude Code account together (sorted by name), then each installed/configured runtime, then APIs.
  // Codex is not installed and not configured (0 bots), so it stays hidden until added.
  expect(titles(q)).toEqual([
    "Claude Code – Broken",
    "Claude Code – Offline",
    "Claude Code – Personal",
    "Claude Code – Refused login",
    "Claude Code – Work",
    "Grok – default",
    "OpenCode – default",
    "Command Code – default",
    "DeepSeek",
    "Paused API",
  ]);
  // No runtime headings or one-header-per-runtime lines are left.
  for (const name of [
    "Claude Code",
    "Codex",
    "Grok",
    "OpenCode",
    "Command Code",
  ])
    expect(q.queryByRole("heading", { name })).toBeNull();
  // The logos are decorative: the title carries the name.
  expect(q.queryAllByRole("img")).toHaveLength(0);
  expect(q.getAllByText("API", { exact: true })).toHaveLength(2);
  expect(q.getAllByText("Subscription")).toHaveLength(8);
});

test("a member sees only their own harness accounts, can add one for any harness that is on, and gets nothing Hub-wide", async () => {
  const h = hub();
  // What the Hub answers a member: installs, and none of the owner's accounts.
  h.state.harnesses = h.state.harnesses.map((row) => ({
    ...row,
    signIn: "unknown",
    accounts: row.id === "claude-code" ? [account("a-mine", "Mine")] : [],
  }));
  h.state.runtimes.push({
    id: "antigravity",
    status: "managed",
    version: "1.5.14",
    enabled: true,
    bots: [],
  });
  h.state.providers = [];
  const q = await h.open(api, false);
  expect(titles(q)).toEqual(["Claude Code – Mine"]);
  const card = await open(row(q, "Claude Code – Mine"));
  expect(card.getByRole("button", { name: "Sign out" })).toBeTruthy();
  expect(card.queryByRole("button", { name: /swarm|update/i })).toBeNull();
  expect(q.queryByRole("button", { name: "Check for updates" })).toBeNull();

  await click(q, "Add a brain");
  expect(
    q.getByRole("button", { name: "Another Claude Code account" }),
  ).toBeTruthy();
  expect(q.getByRole("button", { name: "Antigravity account" })).toBeTruthy();
  // Not installed, so there is nothing for a member to sign in to.
  expect(q.queryByRole("button", { name: /Codex/ })).toBeNull();
  // Members can also add their own API key brains alongside their own harness accounts (S1 + S2).
  expect(q.getByRole("button", { name: "API key" })).toBeTruthy();
  const asked = h.state.calls.map(([method]) => method);
  for (const method of [
    "brain.approval.get",
    "brain.computerUse.get",
    "brain.backup.get",
    "capability.list",
  ])
    expect(asked).not.toContain(method);
});

test("a card's header is one button that opens its actions and closes them again, for a keyboard or screen reader", async () => {
  const h = hub();
  const q = await h.open();
  const check = async (name: string, action: string) => {
    const toggle = q.getByRole("button", {
      name: new RegExp(`^${escaped(name)}(?: |$)`),
    });
    // A real button gets Enter and Space for free; nothing custom can break it.
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("type")).toBe("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const panelId = toggle.getAttribute("aria-controls");
    if (!panelId) throw new Error("no panel id");
    const panel = document.getElementById(panelId);
    if (!panel) throw new Error("no panel");
    expect(panel.hidden).toBe(true);
    // Closed, the actions are neither drawn nor in the tab order.
    expect(
      rtl.within(panel).queryByRole("button", { name: action }),
    ).toBeNull();
    await rtl.act(async () => rtl.fireEvent.click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(panel.hidden).toBe(false);
    expect(
      rtl.within(panel).getByRole("button", { name: action }),
    ).toBeTruthy();
    await rtl.act(async () => rtl.fireEvent.click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel.hidden).toBe(true);
  };
  await check("Claude Code – Work", "Rename");
  await check("DeepSeek", "Test DeepSeek");
});

test("each card says the brain's own state in its chips: mode, readiness, and its bot count (no Default chip)", async () => {
  const h = hub();
  const q = await h.open();
  const personal = await open(row(q, "Claude Code – Personal"));
  expect(personal.getByText("Ready", { exact: true })).toBeTruthy();
  expect(personal.queryByText("Default", { exact: true })).toBeNull();
  expect(personal.getByText("1 bot", { exact: true })).toBeTruthy();
  expect(personal.getByText("Used by 1 bot", { exact: true })).toBeTruthy();
  expect(personal.queryByRole("button", { name: "Set as default" })).toBeNull();
  expect(
    (await open(row(q, "Claude Code – Work"))).getByText("Used by 0 bots", {
      exact: true,
    }),
  ).toBeTruthy();
  expect(
    (await open(row(q, "DeepSeek"))).getByText("Used by 1 bot", {
      exact: true,
    }),
  ).toBeTruthy();
  const broken = await open(row(q, "Claude Code – Broken"));
  expect(
    broken.getByText("Error · The CLI didn't answer", { exact: true }),
  ).toBeTruthy();
  expect(broken.queryByRole("button", { name: "Set as default" })).toBeNull();
  const paused = await open(row(q, "Paused API"));
  expect(
    paused.getByText("Error · Provider is disabled", { exact: true }),
  ).toBeTruthy();
  expect(paused.queryByRole("button", { name: "Set as default" })).toBeNull();
});

test("OB-89: no card wears a Default chip or calls brain.default.*", async () => {
  const h = hub();
  const q = await h.open();
  expect(q.queryByText("Default", { exact: true })).toBeNull();
  const personal = await open(row(q, "Claude Code – Personal"));
  expect(personal.queryByRole("button", { name: "Default ✓" })).toBeNull();
  expect(personal.queryByRole("button", { name: "Set as default" })).toBeNull();
  expect(h.state.calls.some(([m]) => m.startsWith("brain.default."))).toBe(
    false,
  );
});

test("the enable control is a pressed toggle that turns the whole runtime on or off", async () => {
  const h = hub();
  const q = await h.open();
  const work = await open(row(q, "Claude Code – Work"));
  const on = work.getByRole("button", { name: "Enabled" });
  expect(on.getAttribute("aria-pressed")).toBe("true");
  expect(
    work.getByText("Turns Claude Code on or off for all its accounts."),
  ).toBeTruthy();
  await rtl.act(async () => rtl.fireEvent.click(on));
  expect(h.state.calls).toContainEqual([
    "runtime.enable",
    { runtimeId: "claude-code", enabled: false },
  ]);
  const off = (await open(row(q, "Claude Code – Work"))).getByRole("button", {
    name: "Disabled",
  });
  expect(off.getAttribute("aria-pressed")).toBe("false");
  // Every Claude Code card shows the one runtime's switch.
  expect(
    (await open(row(q, "Claude Code – Personal"))).getByRole("button", {
      name: "Disabled",
    }),
  ).toBeTruthy();
});

test("Update names the version gap, starts the install and can be cancelled", async () => {
  jest.useFakeTimers();
  try {
    const h = hub();
    const q = await h.open();
    const work = await open(row(q, "Claude Code – Work"));
    expect(
      work.getByText("Installed by BokyBot · 2.1.300", { exact: true }),
    ).toBeTruthy();
    await click(work, "Update (2.1.300 → 2.1.301)");
    expect(h.state.calls).toContainEqual([
      "runtime.install",
      { runtimeId: "claude-code" },
    ]);
    const running = await open(row(q, "Claude Code – Work"));
    expect(running.getByRole("status").textContent).toContain("Waiting");
    await click(running, "Cancel installation");
    expect(h.state.calls).toContainEqual([
      "runtime.cancel",
      { runtimeId: "claude-code" },
    ]);
    await rtl.act(async () => jest.advanceTimersByTime(1000));
  } finally {
    jest.useRealTimers();
  }
});

test("a runtime with nothing to update shows its version as plain text, and Check for updates renames the button", async () => {
  const h = hub();
  (h.state.runtimes[0] as RuntimeView).latest = "2.1.300";
  const q = await h.open();
  expect(
    (await open(row(q, "Claude Code – Work"))).queryByRole("button", {
      name: /^Update/,
    }),
  ).toBeNull();
  await click(q, "Check for updates");
  expect(h.state.calls.some(([m]) => m === "runtime.check")).toBe(true);
  expect(
    (await open(row(q, "Claude Code – Work"))).getByRole("button", {
      name: "Update (2.1.300 → 2.1.302)",
    }),
  ).toBeTruthy();
});

test("a not-installed harness is reachable via Add a brain, offers Install once, and an install that fails keeps its reason", async () => {
  jest.useFakeTimers();
  try {
    const h = hub();
    const q = await h.open();
    expect(
      q.queryByRole("button", { name: /^Codex – Codex(?: |$)/ }),
    ).toBeNull();
    await click(q, "Add a brain");
    await click(q, "Add Codex");
    const codex = row(q, "Codex – Codex");
    expect(codex.getByText("Not installed")).toBeTruthy();
    expect(codex.queryByRole("button", { name: "Sign in" })).toBeNull();
    // A stand-in card has no account on the Hub to rename.
    expect(codex.queryByRole("button", { name: "Rename" })).toBeNull();
    await click(codex, "Install");
    expect(h.state.calls).toContainEqual([
      "runtime.install",
      { runtimeId: "codex" },
    ]);
    expect(
      (await open(row(q, "Codex – Codex"))).getByRole("status").textContent,
    ).toContain("Waiting");
    const runtime = h.state.runtimes[1] as RuntimeView;
    delete runtime.progress;
    runtime.error = "Couldn't download Codex 1.1.0 (HTTP 403)";
    await rtl.act(async () => jest.advanceTimersByTime(1000));
    await rtl.act(async () => {});
    const failed = await open(row(q, "Codex – Codex"));
    expect(failed.queryByRole("status")).toBeNull();
    expect(
      failed
        .getAllByRole("alert")
        .some((a: HTMLElement) => a.textContent?.includes("HTTP 403")),
    ).toBe(true);
    expect(failed.getByRole("button", { name: "Install" })).toBeTruthy();
  } finally {
    jest.useRealTimers();
  }
});

test("an install already running when Settings opens keeps reporting progress and, once it ends, shows the installed harness", async () => {
  jest.useFakeTimers();
  try {
    const h = hub();
    const codex = h.state.runtimes[1] as RuntimeView;
    codex.progress = "downloading";
    const q = await h.open();
    expect(
      (await open(row(q, "Codex – Codex"))).getByRole("status").textContent,
    ).toContain("Downloading");
    codex.progress = "verifying";
    await rtl.act(async () => jest.advanceTimersByTime(1000));
    expect(
      (await open(row(q, "Codex – Codex"))).getByRole("status").textContent,
    ).toContain("Verifying");
    delete codex.progress;
    codex.status = "managed";
    codex.version = "1.1.0";
    h.state.harnesses[1] = {
      ...(h.state.harnesses[1] as HarnessView),
      found: "managed",
      version: "1.1.0",
    };
    await rtl.act(async () => jest.advanceTimersByTime(1000));
    await rtl.act(async () => {});
    const done = await open(row(q, "Codex – Codex"));
    expect(done.queryByRole("status")).toBeNull();
    expect(done.queryByRole("button", { name: "Install" })).toBeNull();
    expect(done.getByText("Signed out")).toBeTruthy();
  } finally {
    jest.useRealTimers();
  }
});

test("a harness found on the machine offers a managed copy", async () => {
  const h = hub();
  h.state.harnesses[0] = {
    ...(h.state.harnesses[0] as HarnessView),
    found: "system",
  };
  h.state.runtimes[0] = {
    ...(h.state.runtimes[0] as RuntimeView),
    status: "system",
  };
  const q = await h.open();
  const work = await open(row(q, "Claude Code – Work"));
  expect(
    work.getByText("On this machine · 2.1.300", { exact: true }),
  ).toBeTruthy();
  await click(work, "Install managed copy");
  expect(h.state.calls).toContainEqual([
    "runtime.install",
    { runtimeId: "claude-code" },
  ]);
});

test("a signed-out brain starts its own guided login and submits only to that account", async () => {
  const h = hub();
  const q = await h.open();
  const r = await open(row(q, "Claude Code – Offline"));
  expect(r.getByText("Signed out", { exact: true })).toBeTruthy();
  await click(r, "Sign in");
  expect(h.state.calls).toContainEqual([
    "runtime.login.start",
    { runtimeId: "claude-code", accountId: "a-out" },
  ]);
  await rtl.act(async () =>
    h.store.applyEvents([
      {
        seq: 1,
        ts: 1,
        type: "runtime.login",
        data: {
          login: {
            runtimeId: "claude-code",
            accountId: "a-out",
            state: "waiting",
            paste: true,
            url: "https://example.invalid/login",
          },
        },
      },
    ]),
  );
  expect(
    r
      .getByRole("link", { name: "Open the Claude Code sign-in page" })
      .getAttribute("href"),
  ).toBe("https://example.invalid/login");
  // Sol's review of #497: another account of the same runtime shows no sign-in panel, so a
  // code can't be entered on the wrong card and sent to the wrong account.
  const other = await open(row(q, "Claude Code – Refused login"));
  expect(other.queryByLabelText("Paste the code the page shows")).toBeNull();
  expect(
    other.queryByRole("link", { name: "Open the Claude Code sign-in page" }),
  ).toBeNull();
  rtl.fireEvent.change(r.getByLabelText("Paste the code the page shows"), {
    target: { value: "fixture-code" },
  });
  await click(r, "Submit code");
  expect(h.state.calls).toContainEqual([
    "runtime.login.submit",
    { runtimeId: "claude-code", accountId: "a-out", code: "fixture-code" },
  ]);
  await click(r, "Cancel sign-in");
  expect(h.state.calls).toContainEqual([
    "runtime.login.cancel",
    { runtimeId: "claude-code", accountId: "a-out" },
  ]);
});

test("a refused brain explains the refusal, offers Sign out and never offers Set as default", async () => {
  const h = hub();
  const q = await h.open();
  const r = await open(row(q, "Claude Code – Refused login"));
  expect(r.getByText(/Refused · This account/)).toBeTruthy();
  expect(r.queryByRole("button", { name: "Set as default" })).toBeNull();
  await click(r, "Sign out");
  expect(r.getByText("Signed out", { exact: true })).toBeTruthy();
  expect(h.state.calls).toContainEqual([
    "runtime.login.signOut",
    { runtimeId: "claude-code", accountId: "a-denied" },
  ]);
});

test("a ready brain signs out, renames and previews every affected bot before confirmed removal", async () => {
  const h = hub();
  const q = await h.open();
  let r = await open(row(q, "Claude Code – Work"));
  await click(r, "Sign out");
  expect(r.getByText("Signed out", { exact: true })).toBeTruthy();
  await click(r, "Rename");
  rtl.fireEvent.change(r.getByLabelText("Account label"), {
    target: { value: "Family" },
  });
  await click(r, "Save label");
  r = await open(row(q, "Claude Code – Family"));
  await click(r, "Remove");
  expect(
    r.getByRole("dialog", { name: "Remove account" }).textContent,
  ).toContain("Bot that will move");
  expect(
    h.state.calls.filter(
      ([m, p]) => m === "runtime.account.remove" && p.confirm,
    ),
  ).toHaveLength(0);
  await click(r, "Keep account");
  expect(r.queryByRole("dialog")).toBeNull();
  await click(r, "Remove");
  await click(r, "Confirm removal");
  expect(
    q.queryByRole("button", { name: /^Claude Code – Family(?: |$)/ }),
  ).toBeNull();
  expect(h.state.calls).toContainEqual([
    "runtime.account.remove",
    { runtimeId: "claude-code", accountId: "a-work", confirm: true },
  ]);
});

test("an API brain tests ok or reports a safe error", async () => {
  const h = hub();
  const q = await h.open();
  const r = await open(row(q, "DeepSeek"));
  expect(r.getByText("Ready", { exact: true })).toBeTruthy();
  await click(r, "Test DeepSeek");
  expect(h.state.calls).toContainEqual([
    "provider.test",
    { providerId: provider.id },
  ]);
  expect(r.queryByRole("button", { name: "Set as default" })).toBeNull();
  h.state.testOK = false;
  await click(await open(row(q, "DeepSeek")), "Test DeepSeek");
  expect(
    (await open(row(q, "DeepSeek"))).getByText(
      "Error · Test refused; check the key and address",
    ),
  ).toBeTruthy();
  expect(q.queryByText(/private fixture credential/)).toBeNull();
});

test("a picked model that the model filter later hides is neither shown nor used for approvals", async () => {
  const h = hub();
  const q = await h.open();
  let r = await open(row(q, "DeepSeek"));
  rtl.fireEvent.change(r.getByLabelText("Model for DeepSeek"), {
    target: { value: "deepseek-reasoner" },
  });
  (h.state.providers[0] as ProviderView).modelFilter = {
    mode: "only",
    ids: ["deepseek-chat"],
  };
  await rtl.act(async () =>
    window.dispatchEvent(new window.Event("provider-models-changed")),
  );
  r = await open(row(q, "DeepSeek"));
  expect(
    (r.getByLabelText("Model for DeepSeek") as HTMLSelectElement).value,
  ).toBe("deepseek-chat");
  await click(r, "Use for approvals");
  expect(h.state.calls).toContainEqual([
    "brain.approval.set",
    {
      brain: { kind: "api", providerId: provider.id, model: "deepseek-chat" },
    },
  ]);
});

test("removing an API brain first lists the bots that use it, directly or through a preset", async () => {
  const h = hub();
  h.state.presets = [preset];
  const q = await h.open();
  const r = await open(row(q, "DeepSeek"));
  await click(r, "Remove DeepSeek");
  const names = rtl
    .within(r.getByRole("list", { name: "Bots using DeepSeek" }))
    .getAllByRole("listitem")
    .map((li) => li.textContent);
  expect(names.sort()).toEqual(["API bot", "Preset bot"].sort());
  expect(r.queryByText(/It is the default brain/)).toBeNull();
  expect(h.state.calls.some(([m]) => m === "provider.remove")).toBe(false);
});

test("API provider editing keeps the key write-only and removal confirms deletion", async () => {
  const h = hub();
  const q = await h.open();
  let r = await open(row(q, "DeepSeek"));
  await click(r, "Edit");
  const key = r.getByLabelText(
    "Replacement API key (leave blank to keep)",
  ) as HTMLInputElement;
  expect(key.value).toBe("");
  expect(key.type).toBe("password");
  rtl.fireEvent.change(r.getByLabelText("Name"), {
    target: { value: "Family API" },
  });
  rtl.fireEvent.change(key, { target: { value: "fixture-replacement" } });
  await click(r, "Save provider");
  expect(h.state.calls).toContainEqual([
    "provider.update",
    {
      providerId: provider.id,
      name: "Family API",
      apiKey: "fixture-replacement",
    },
  ]);
  expect(q.queryByDisplayValue("fixture-replacement")).toBeNull();
  r = await open(row(q, "Family API"));
  await click(r, "Remove Family API");
  expect(h.state.calls.some(([m]) => m === "provider.remove")).toBe(false);
  await rtl.act(async () =>
    rtl.fireEvent.click(
      r.getByRole("button", { name: "Yes, remove Family API" }),
    ),
  );
  expect(q.queryByRole("button", { name: /^Family API(?: |$)/ })).toBeNull();
});

test("OB-96 the Brains page reads no trusted-models list and shows no trust controls", async () => {
  const h = hub();
  const q = await h.open();
  expect(h.state.calls.some(([m]) => m.startsWith("model.trust"))).toBe(false);
  expect(
    q.queryByRole("region", { name: "Trusted but not listed" }),
  ).toBeNull();
  expect(q.queryByLabelText(/^Trust /)).toBeNull();
});

test("Add a brain offers only installed harnesses and starts the added account's CLI login without selecting it", async () => {
  const h = hub();
  const q = await h.open();
  await click(q, "Add a brain");
  expect(q.queryByRole("button", { name: "Another Codex account" })).toBeNull();
  await click(q, "Another Claude Code account");
  expect(
    (await open(row(q, "Claude Code – New account"))).getByRole("status")
      .textContent,
  ).toBe("Starting Claude Code sign-in…");
  expect(h.state.calls).toContainEqual([
    "runtime.account.add",
    { runtimeId: "claude-code" },
  ]);
  // A dropped connection and a re-read never repeat the owner's click.
  await rtl.act(async () => {
    h.state.connected = "backoff";
    for (const fn of h.state.listeners) fn();
    h.state.connected = "live";
    for (const fn of h.state.listeners) fn();
    window.dispatchEvent(new window.Event("provider-models-changed"));
  });
  expect(
    h.state.calls.filter(([m]) => m === "runtime.account.add"),
  ).toHaveLength(1);
  expect(h.state.calls.some(([m]) => m === "brain.default.set")).toBe(false);
});

test("Add a brain API path reuses the key form, clears its key, and never selects a default automatically", async () => {
  const h = hub();
  h.state.providers = [];
  const q = await h.open();
  await click(q, "Add a brain");
  await click(q, "API key");
  expect(q.getByRole("heading", { name: "Add an API brain" })).toBeTruthy();
  rtl.fireEvent.change(q.getByLabelText("Name"), {
    target: { value: "New API" },
  });
  rtl.fireEvent.change(q.getByLabelText("API key"), {
    target: { value: "fixture-new-key" },
  });
  await click(q, "Add provider");
  expect(row(q, "New API").getByText("API", { exact: true })).toBeTruthy();
  expect(q.queryByDisplayValue("fixture-new-key")).toBeNull();
  expect(h.state.calls.some(([m]) => m === "provider.add")).toBe(true);
  expect(h.state.calls.some(([m]) => m === "brain.default.set")).toBe(false);
});

// A real preset naming the DeepSeek provider, for the fixture's "Preset bot".
const preset = {
  id: "mp_0123456789ab",
  scope: "user",
  name: "Family preset",
  providerId: provider.id,
  model: "deepseek-chat",
  createdAt: 1,
  mine: true,
} as ModelPresetView;

for (const method of [
  "bot.list",
  "brain.approval.get",
  "runtime.list",
  "runtime.scan",
  "provider.list",
]) {
  test(`a failed ${method} read recovers on reconnect and clears the error`, async () => {
    const h = hub();
    h.state.fail.add(method);
    const q = await h.open();
    expect(q.getAllByRole("alert").length).toBeGreaterThan(0);
    await rtl.act(async () => {
      h.state.connected = "backoff";
      for (const fn of h.state.listeners) fn();
    });
    await rtl.act(async () => {
      h.state.fail.clear();
      h.state.connected = "live";
      for (const fn of h.state.listeners) fn();
    });
    expect(q.queryAllByRole("alert")).toHaveLength(0);
    expect(
      (await open(row(q, "Claude Code – Personal"))).getByText("Ready", {
        exact: true,
      }),
    ).toBeTruthy();
    expect(
      (await open(row(q, "DeepSeek"))).getByText("Ready", { exact: true }),
    ).toBeTruthy();
  });
}

test("old Providers and Runtimes routes and deep links redirect to Settings Brains", () => {
  for (const pathname of [
    "/",
    "/settings/providers",
    "/settings/runtimes",
    "/settings/brains",
  ]) {
    for (const hash of [
      "#providers",
      "#provider-models",
      "#runtimes",
      "#settings/providers",
      "#settings/runtimes",
      "#settings/brains",
    ]) {
      const urls: string[] = [];
      expect(
        redirectBrainRoute({ pathname, hash }, (url) => urls.push(url)),
      ).toBe(true);
      expect(urls).toEqual(["/#settings/brains"]);
      expect(fragmentTab((urls[0] ?? "").slice(1))).toBe("settings");
      expect(fragmentTab(hash)).toBe("settings");
    }
  }
});

test("following an old Providers or Runtimes link while the app is open opens Settings Brains", async () => {
  window.history.replaceState(null, "", "/#chats");
  const view = rtl.render(<App settings={<p>Brains page</p>} />);
  const q = rtl.within(view.container);
  expect(q.queryByText("Brains page")).toBeNull();
  for (const hash of ["#runtimes", "#provider-models"]) {
    await rtl.act(async () => {
      window.location.hash = hash;
      window.dispatchEvent(new window.Event("hashchange"));
    });
    expect(q.getByText("Brains page")).toBeTruthy();
    expect(window.location.hash).toBe("#settings/brains");
    await rtl.act(async () => {
      window.location.hash = "#chats";
      window.dispatchEvent(new window.Event("hashchange"));
    });
    expect(q.queryByText("Brains page")).toBeNull();
  }
});

test("straight harness (Sarel 2026-12-09): a signed-in Grok card offers no pool move and no pool chip", async () => {
  const h = hub();
  const q = await h.open();
  const card = await open(row(q, "Grok – default"));
  expect(card.queryByRole("button", { name: "Move to the pool" })).toBeNull();
  expect(card.queryByText("In the pool")).toBeNull();
});

/** A sign-in the Hub accepts, so a card's step-up prompt can retry its click. */
const passingApi = authApi({
  fetch: async () => new Response("{}", { status: 200 }),
});
/** The cards wearing the Approvals chip, by title: at most one, on the header itself. */
const approvalCards = (q: Query) =>
  q
    .getAllByRole("listitem")
    .filter((li: Element) =>
      Array.from(
        li.querySelectorAll("button[aria-expanded] span.rounded-full"),
      ).some((chip) => chip.textContent === "Approvals"),
    )
    .map(
      (li: Element) =>
        li.querySelector("button span.block.font-semibold")?.textContent,
    );
const approvalToggle = (r: Query) =>
  r.getByRole("button", { name: "Use for approvals" });

test("Use for approvals on a ready Claude Code card sets it, badges the closed card, and turns off back to Automatic", async () => {
  const h = hub();
  const q = await h.open();
  expect(q.queryByRole("region", { name: "Approval brain" })).toBeNull();
  expect(approvalCards(q)).toEqual([]);
  const work = await open(row(q, "Claude Code – Work"));
  expect(approvalToggle(work).getAttribute("aria-pressed")).toBe("false");
  // It sits in the action bar beside Rename, Enabled and Sign out.
  const bar = approvalToggle(work).parentElement as HTMLElement;
  for (const name of ["Rename", "Enabled", "Sign out"])
    expect(rtl.within(bar).getByRole("button", { name })).toBeTruthy();

  await click(work, "Use for approvals");
  expect(h.state.calls).toContainEqual([
    "brain.approval.set",
    {
      brain: { kind: "harness", runtimeId: "claude-code", accountId: "a-work" },
    },
  ]);
  expect(approvalToggle(work).getAttribute("aria-pressed")).toBe("true");
  expect(approvalCards(q)).toEqual(["Claude Code – Work"]);
  // The badge is on the header, so it shows with the card closed too.
  await rtl.act(async () =>
    rtl.fireEvent.click(work.getByRole("button", { expanded: true })),
  );
  const header = work.getByRole("button", { expanded: false });
  expect(header.textContent).toContain("Approvals");
  expect(header.closest("li")?.className).toContain("border-ok");
  // Personal is a different brain and does not wear the Approvals chip.
  expect(
    row(q, "Claude Code – Personal")
      .getByRole("button", { expanded: false })
      .textContent?.includes("Approvals"),
  ).toBe(false);

  await open(work);
  await click(work, "Use for approvals");
  expect(h.state.calls).toContainEqual(["brain.approval.set", { brain: null }]);
  expect(h.state.approval).toBeNull();
  expect(approvalToggle(work).getAttribute("aria-pressed")).toBe("false");
  expect(approvalCards(q)).toEqual([]);
});

test("only one brain judges approvals: picking another harness or an API brain moves the badge there", async () => {
  const h = hub();
  // Typed wide, so the later API brain checks are not narrowed to this harness.
  h.state.approval = {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
  } as BotBrain | null;
  const q = await h.open();
  expect(approvalCards(q)).toEqual(["Claude Code – Personal"]);

  const work = await open(row(q, "Claude Code – Work"));
  await click(work, "Use for approvals");
  expect(approvalCards(q)).toEqual(["Claude Code – Work"]);
  const personal = await open(row(q, "Claude Code – Personal"));
  expect(approvalToggle(personal).getAttribute("aria-pressed")).toBe("false");

  const api = await open(row(q, "DeepSeek"));
  await click(api, "Use for approvals");
  expect(h.state.approval).toEqual({
    kind: "api",
    providerId: provider.id,
    model: "deepseek-chat",
  });
  expect(approvalCards(q)).toEqual(["DeepSeek"]);
  expect(approvalToggle(work).getAttribute("aria-pressed")).toBe("false");
  expect(approvalToggle(api).getAttribute("aria-pressed")).toBe("true");
  expect(api.getByText("Approvals use deepseek-chat.")).toBeTruthy();

  await click(api, "Use for approvals");
  expect(h.state.approval).toBeNull();
  expect(approvalCards(q)).toEqual([]);
});

test("Antigravity explains the Terms of Service risk and never offers approval review", async () => {
  const h = hub();
  const grok = h.state.harnesses.find((x) => x.id === "grok");
  if (!grok) throw new Error("missing fixture");
  h.state.harnesses.push({ ...grok, id: "antigravity" });
  const card = await open(row(await h.open(), "Antigravity – default"));
  expect(
    card.getByText(
      "Antigravity can't be used as the Approval brain because automated approval checks risk breaching Google's Terms of Service. Pick Claude Code, Codex, Grok, or an API brain instead.",
    ),
  ).toBeTruthy();
  expect(card.queryByRole("button", { name: "Use for approvals" })).toBeNull();
});

test("Use for approvals is offered only on ready Claude Code, Grok and Codex accounts and enabled API brains", async () => {
  const h = hub();
  // Enable Codex so the uninstalled card stays visible and we can verify it cannot judge.
  (h.state.runtimes[1] as RuntimeView).enabled = true;
  const q = await h.open();
  for (const title of [
    "OpenCode – default",
    "Command Code – default",
    // Not installed, signed out, refused and broken accounts cannot judge either.
    "Codex – Codex",
    "Claude Code – Offline",
    "Claude Code – Refused login",
    "Claude Code – Broken",
    "Paused API",
  ]) {
    const card = await open(row(q, title));
    expect(
      card.queryByRole("button", { name: "Use for approvals" }),
    ).toBeNull();
  }
  for (const title of [
    "Grok – default",
    "Claude Code – Personal",
    "DeepSeek",
  ]) {
    const card = await open(row(q, title));
    expect(approvalToggle(card)).toBeTruthy();
  }
});

test("an API brain judges with the model picked on its card, and a new pick can replace the approvals model", async () => {
  const h = hub();
  const q = await h.open();
  const api = await open(row(q, "DeepSeek"));
  const select = api.getByLabelText("Model for DeepSeek") as HTMLSelectElement;
  await rtl.act(async () => {
    rtl.fireEvent.change(select, { target: { value: "deepseek-reasoner" } });
  });
  await click(api, "Use for approvals");
  expect(h.state.approval).toEqual({
    kind: "api",
    providerId: provider.id,
    model: "deepseek-reasoner",
  });
  expect(api.getByText("Approvals use deepseek-reasoner.")).toBeTruthy();
  expect(
    api.queryByRole("button", { name: "Use deepseek-reasoner for approvals" }),
  ).toBeNull();

  await rtl.act(async () => {
    rtl.fireEvent.change(select, { target: { value: "deepseek-chat" } });
  });
  // The switch stays on for the provider; a separate button moves approvals to the new pick.
  expect(approvalToggle(api).getAttribute("aria-pressed")).toBe("true");
  await click(api, "Use deepseek-chat for approvals");
  expect(h.state.approval).toEqual({
    kind: "api",
    providerId: provider.id,
    model: "deepseek-chat",
  });
  expect(api.getByText("Approvals use deepseek-chat.")).toBeTruthy();
  // Removing it warns that approvals need another brain.
  await click(api, "Remove DeepSeek");
  expect(
    api.getByText(
      "It is the Approval brain: pick another brain for approvals.",
    ),
  ).toBeTruthy();
});

test("a harness card's approval change asks to confirm it's you, then retries the same click", async () => {
  const h = hub();
  h.state.reauthApprovalOnce = true;
  const q = await h.open(passingApi);
  const work = await open(row(q, "Claude Code – Work"));
  await click(work, "Use for approvals");
  expect(h.state.approval).toBeNull();
  const dialog = rtl.within(q.getByRole("dialog"));
  expect(dialog.getByText("Confirm it's you")).toBeTruthy();
  await rtl.act(async () => {
    rtl.fireEvent.change(dialog.getByLabelText("Password"), {
      target: { value: "pw" },
    });
  });
  await click(dialog, "Confirm");
  await rtl.act(async () => {});
  expect(q.queryByRole("dialog")).toBeNull();
  expect(h.state.approval).toEqual({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "a-work",
  });
  expect(approvalCards(q)).toEqual(["Claude Code – Work"]);
});

test("an API card's approval change asks to confirm it's you, then retries the same click", async () => {
  const h = hub();
  h.state.reauthApprovalOnce = true;
  const q = await h.open(passingApi);
  await click(await open(row(q, "DeepSeek")), "Use for approvals");
  expect(h.state.approval).toBeNull();
  const dialog = rtl.within(q.getByRole("dialog"));
  await rtl.act(async () => {
    rtl.fireEvent.change(dialog.getByLabelText("Password"), {
      target: { value: "pw" },
    });
  });
  await click(dialog, "Confirm");
  await rtl.act(async () => {});
  expect(h.state.approval).toEqual({
    kind: "api",
    providerId: provider.id,
    model: "deepseek-chat",
  });
  expect(approvalCards(q)).toEqual(["DeepSeek"]);
});

test("a refused approval change says so in the card's own words, never the Hub's, and moves no badge", async () => {
  const h = hub();
  h.state.approvalFail = new RpcError(
    ErrorCode.Conflict,
    "private-detail-from-hub",
  );
  const q = await h.open();
  await click(await open(row(q, "Claude Code – Work")), "Use for approvals");
  expect(q.getByRole("alert").textContent).toBe(
    "That account isn't ready to judge approvals.",
  );
  // A Conflict is not a Forbidden: the harness cards stay.
  expect(row(q, "Claude Code – Work")).toBeTruthy();
  const api = await open(row(q, "DeepSeek"));
  await click(api, "Use for approvals");
  expect(
    api.getByText("That didn't work (using it for approvals)."),
  ).toBeTruthy();
  expect(document.body.textContent).not.toContain("private-detail-from-hub");
  expect(approvalCards(q)).toEqual([]);
});

test("OB-88: a deleted API Approval brain shows as unavailable until cleared", async () => {
  const h = hub();
  h.state.approval = {
    kind: "api",
    providerId: "prv_deleted00000" as ProviderView["id"],
    model: "judge-pro",
  };
  const q = await h.open();
  const card = row(q, "Removed API brain");
  expect(card.getByText("Approvals")).toBeTruthy();
  expect(card.getByText("Unavailable")).toBeTruthy();
  expect(
    card.getByText(
      "This Approval brain is unavailable. Auto will try your other eligible brains.",
    ),
  ).toBeTruthy();
  await click(card, "Clear approval brain");
  expect(h.state.approval).toBeNull();
  expect(approvalCards(q)).toEqual([]);
});

test("OB-88: a removed harness Approval brain account shows as unavailable until cleared", async () => {
  const h = hub();
  h.state.approval = {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "a-gone",
  };
  const q = await h.open();
  const card = row(q, "Claude Code – removed account");
  expect(card.getByText("Approvals")).toBeTruthy();
  expect(card.getByText("Unavailable")).toBeTruthy();
  await click(card, "Clear approval brain");
  expect(h.state.approval).toBeNull();
  expect(approvalCards(q)).toEqual([]);
});

test("OB-88: an unready harness Approval brain shows as unavailable on its card", async () => {
  const h = hub();
  h.state.approval = {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "a-out",
  };
  const q = await h.open();
  const card = await open(row(q, "Claude Code – Offline"));
  expect(card.getByText("Approvals")).toBeTruthy();
  expect(card.getByText("Unavailable")).toBeTruthy();
  expect(
    card.getByText(
      "This Approval brain is unavailable. Auto will try your other eligible brains.",
    ),
  ).toBeTruthy();
});

test("Use for computer use toggles any ready brain with accessible recommendation tooltip", async () => {
  const h = hub();
  const q = await h.open();

  // Summary row displays Automatic + accessible disclosure note mounted in DOM (no dangling aria-controls).
  expect(q.getByText("Automatic (each bot uses its own brain)")).toBeTruthy();
  const tipBtn = q.getAllByRole("button", {
    name: "About the Computer Use brain",
  })[0]!;
  expect(tipBtn.getAttribute("aria-expanded")).toBe("false");
  const tipId = tipBtn.getAttribute("aria-controls")!;
  const tipEl = document.getElementById(tipId);
  expect(tipEl).toBeTruthy();
  expect(tipEl?.getAttribute("role")).toBe("note");
  expect(tipEl?.hasAttribute("hidden")).toBe(true);
  rtl.fireEvent.click(tipBtn);
  expect(tipBtn.getAttribute("aria-expanded")).toBe("true");
  expect(tipEl?.hasAttribute("hidden")).toBe(false);
  expect(tipEl?.textContent).toContain("~typesafe/jev-latest");
  expect(tipEl?.textContent).toContain("~google/gemini-decision-latest");
  expect(tipEl?.textContent).toContain("Any vision-capable");

  // Assign an API brain to Computer Use.
  const api = await open(row(q, "DeepSeek"));
  await click(api, "Use for computer use");
  expect(h.state.computerUse).toEqual({
    kind: "api",
    providerId: provider.id,
    model: "deepseek-chat",
  });
  expect(api.getByText("Computer use")).toBeTruthy();

  // Assign a ready harness account without gatekeeping.
  const work = await open(row(q, "Claude Code – Work"));
  await click(work, "Use for computer use");
  expect(h.state.computerUse).toEqual({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "a-work",
  });
  expect(work.getByText("Computer use")).toBeTruthy();
});

test("Settings > Brains Computer Use parity: unavailable harness message, removal impact, default model, and Antigravity exclusion", async () => {
  const h = hub();
  const grok = h.state.harnesses.find((x) => x.id === "grok");
  if (!grok) throw new Error("missing fixture");
  h.state.harnesses.push({ ...grok, id: "antigravity" });
  h.state.computerUse = {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "a-out",
  };
  const q = await h.open();

  // Antigravity never offers Use for computer use.
  const agCard = await open(row(q, "Antigravity – default"));
  expect(
    agCard.queryByRole("button", { name: "Use for computer use" }),
  ).toBeNull();

  // Unavailable harness Computer Use brain renders the danger explanation.
  const offlineCard = await open(row(q, "Claude Code – Offline"));
  expect(offlineCard.getByText("Computer use")).toBeTruthy();
  expect(offlineCard.getByText("Unavailable")).toBeTruthy();
  expect(
    offlineCard.getByText(
      "This Computer Use brain is unavailable. Bots will use their own brain meanwhile.",
    ),
  ).toBeTruthy();

  // API provider assigned as Computer Use starts its select on the computerUse model
  // and warns on removal.
  await rtl.act(async () => rtl.cleanup());
  const h2 = hub();
  h2.state.computerUse = {
    kind: "api",
    providerId: provider.id,
    model: "deepseek-reasoner",
  };
  const q2 = await h2.open();
  const deepseek = await open(row(q2, "DeepSeek"));
  const select = deepseek.getByLabelText(
    "Model for DeepSeek",
  ) as HTMLSelectElement;
  expect(select.value).toBe("deepseek-reasoner");
  await click(deepseek, "Remove DeepSeek");
  expect(deepseek.getByText(/It is the Computer Use brain:/i)).toBeTruthy();
});

test("Allow swarm toggles per-brain swarm permission on harness and API cards, badges headers, and retries after reauth", async () => {
  const h = hub();
  const q = await h.open();

  const work = await open(row(q, "Claude Code – Work"));
  const harnessToggle = work.getByRole("button", { name: "Allow swarm" });
  expect(harnessToggle.getAttribute("aria-pressed")).toBe("false");
  expect(work.queryByText("Swarm", { exact: true })).toBeNull();

  await click(work, "Allow swarm");
  expect(h.state.calls).toContainEqual([
    "brain.swarm.set",
    {
      brain: { kind: "harness", runtimeId: "claude-code", accountId: "a-work" },
      allowSwarm: true,
    },
  ]);
  const workAfter = row(q, "Claude Code – Work");
  expect(workAfter.getByText("Swarm", { exact: true })).toBeTruthy();
  expect(
    workAfter
      .getByRole("button", { name: "Allow swarm" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(row(q, "Claude Code – Personal").queryByText("Swarm")).toBeNull();

  await click(workAfter, "Allow swarm");
  expect(h.state.calls).toContainEqual([
    "brain.swarm.set",
    {
      brain: { kind: "harness", runtimeId: "claude-code", accountId: "a-work" },
      allowSwarm: false,
    },
  ]);
  expect(row(q, "Claude Code – Work").queryByText("Swarm")).toBeNull();

  await rtl.act(async () => rtl.cleanup());
  h.state.reauthSwarmOnce = true;
  const q2 = await h.open(passingApi);
  const deepseek = await open(row(q2, "DeepSeek"));
  expect(
    deepseek
      .getByRole("button", { name: "Allow swarm" })
      .getAttribute("aria-pressed"),
  ).toBe("false");
  await click(deepseek, "Allow swarm");
  const dialog = rtl.within(q2.getByRole("dialog"));
  await rtl.act(async () => {
    rtl.fireEvent.change(dialog.getByLabelText("Password"), {
      target: { value: "pw" },
    });
  });
  await click(dialog, "Confirm");
  await rtl.act(async () => {});
  expect(h.state.calls).toContainEqual([
    "brain.swarm.set",
    {
      brain: { kind: "api", providerId: provider.id },
      allowSwarm: true,
    },
  ]);
  const deepseekAfter = row(q2, "DeepSeek");
  expect(deepseekAfter.getByText("Swarm", { exact: true })).toBeTruthy();
  expect(
    deepseekAfter
      .getByRole("button", { name: "Allow swarm" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
});

test("a sign-in already running for an account (another device, a reload) opens that card with its link, Copy link and paste box", async () => {
  const h = hub();
  h.state.activeLogin = {
    runtimeId: "claude-code",
    accountId: "a-out",
    state: "waiting",
    url: "https://claude.ai/oauth/authorize?code=true&state=elsewhere",
    paste: true,
  };
  const q = await h.open();
  await rtl.act(async () => {});
  const r = row(q, "Claude Code – Offline");
  expect(
    r
      .getByRole("button", { name: /^Claude Code – Offline/ })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(
    r
      .getByRole("link", { name: "Open the Claude Code sign-in page" })
      .getAttribute("href"),
  ).toBe("https://claude.ai/oauth/authorize?code=true&state=elsewhere");
  expect(r.getByRole("button", { name: "Copy link" })).toBeTruthy();
  expect(r.getByLabelText("Paste the code the page shows")).toBeTruthy();
  // Only that account's card follows it.
  const other = await open(row(q, "Claude Code – Refused login"));
  expect(other.queryByLabelText("Paste the code the page shows")).toBeNull();
  rtl.fireEvent.change(r.getByLabelText("Paste the code the page shows"), {
    target: { value: "fixture-code" },
  });
  await click(r, "Submit code");
  expect(h.state.calls).toContainEqual([
    "runtime.login.submit",
    { runtimeId: "claude-code", accountId: "a-out", code: "fixture-code" },
  ]);
  expect(h.state.calls.some(([m]) => m === "runtime.login.start")).toBe(false);
});

test("a sign-in refused because another one runs says so on the card and Restart sign-in replaces it", async () => {
  const h = hub();
  h.state.loginStartFail = new RpcError(
    ErrorCode.Conflict,
    "a sign-in is already running",
  );
  const q = await h.open();
  const r = await open(row(q, "Claude Code – Offline"));
  await click(r, "Sign in");
  const alert = r.getByRole("alert").textContent ?? "";
  expect(alert).toContain("Another sign-in is already in progress");
  expect(q.queryByText("Couldn't start account sign-in.")).toBeNull();
  h.state.loginStartFail = undefined;
  await click(r, "Restart sign-in");
  expect(h.state.calls.filter(([m]) => m === "runtime.login.start")).toEqual([
    ["runtime.login.start", { runtimeId: "claude-code", accountId: "a-out" }],
    [
      "runtime.login.start",
      { runtimeId: "claude-code", accountId: "a-out", replace: true },
    ],
  ]);
  expect(r.queryByRole("button", { name: "Restart sign-in" })).toBeNull();
  expect(r.queryByRole("alert")).toBeNull();
  expect(r.getByRole("status").textContent).toContain("Starting");
});

test("a sign-in start refused for a missing account says what to do, not the generic line", async () => {
  const h = hub();
  h.state.loginStartFail = new RpcError(
    ErrorCode.NotFound,
    "account not found",
  );
  const q = await h.open();
  const r = await open(row(q, "Claude Code – Offline"));
  await click(r, "Sign in");
  expect(q.getByRole("alert").textContent).toBe(
    "That account wasn't found. Refresh and try again.",
  );
  expect(q.queryByRole("button", { name: "Restart sign-in" })).toBeNull();
});

test("a fresh scan replaces an adopted attempt, clears its pasted code and retires the panel when none remains", async () => {
  const h = hub();
  h.state.activeLogin = {
    runtimeId: "claude-code",
    accountId: "a-out",
    attemptId: "first",
    state: "waiting",
    url: "https://claude.ai/first",
    paste: true,
  };
  const q = await h.open();
  const r = row(q, "Claude Code – Offline");
  const input = () =>
    r.getByLabelText("Paste the code the page shows") as HTMLInputElement;
  rtl.fireEvent.change(input(), { target: { value: "fixture-code" } });
  expect(input().value).toBe("fixture-code");
  h.state.activeLogin = {
    ...h.state.activeLogin,
    attemptId: "second",
    url: "https://claude.ai/second",
  };
  await click(q, "Check for updates");
  expect(
    r
      .getByRole("link", { name: "Open the Claude Code sign-in page" })
      .getAttribute("href"),
  ).toBe("https://claude.ai/second");
  expect(input().value).toBe("");
  h.state.activeLogin = undefined;
  await click(q, "Check for updates");
  expect(r.queryByRole("button", { name: "Cancel sign-in" })).toBeNull();
  expect(
    r.getByRole("button", { name: "Sign in" }).hasAttribute("disabled"),
  ).toBe(false);
});

test("adding a Settings account during another sign-in refreshes, surfaces the active sign-in, and offers finish or cancel without a restart", async () => {
  const h = hub();
  h.state.addFail = new RpcError(
    ErrorCode.Conflict,
    "a sign-in is already running",
  );
  const q = await h.open();
  h.state.activeLogin = {
    runtimeId: "claude-code",
    accountId: "a-out",
    attemptId: "other-device",
    state: "waiting",
    url: "https://claude.ai/other-device",
    paste: true,
  };
  await click(q, "Add a brain");
  await click(q, "Another Claude Code account");
  expect(q.getByRole("alert").textContent).toBe(
    "Finish or cancel the sign-in already in progress before adding another account.",
  );
  expect(q.queryByRole("button", { name: "Restart sign-in" })).toBeNull();
  expect(q.queryByText("Claude Code – New account")).toBeNull();
  const r = row(q, "Claude Code – Offline");
  expect(r.getByRole("button", { name: "Cancel sign-in" })).toBeTruthy();
  expect(
    h.state.calls.some(
      ([method, params]) => method === "runtime.scan" && params.fresh === true,
    ),
  ).toBe(true);
});

test("hides brains that are neither installed nor configured (like OpenCode – default) while keeping installed, configured, or bot-assigned ones", async () => {
  const h = hub();
  const opencodeIndex = h.state.harnesses.findIndex((x) => x.id === "opencode");
  const opencodeRuntimeIndex = h.state.runtimes.findIndex(
    (x) => x.id === "opencode",
  );
  h.state.harnesses[opencodeIndex] = {
    id: "opencode",
    found: "none",
    tooOld: false,
    adapter: "ready",
    signIn: "unknown",
    mode: "subscription",
    accounts: [
      account("default", "default", {
        ready: false,
        signIn: "unknown",
        reason: "Not installed",
      }),
    ],
  };
  h.state.runtimes[opencodeRuntimeIndex] = {
    id: "opencode",
    status: "missing",
    enabled: false,
    bots: [],
  };

  // Uninstalled + unconfigured OpenCode and Codex stay hidden from AI Accounts.
  const q = await h.open();
  expect(titles(q)).not.toContain("OpenCode – default");
  expect(titles(q)).not.toContain("Codex – Codex");
  expect(titles(q)).toContain("Grok – default");
  expect(titles(q)).toContain("Command Code – default");
  expect(titles(q)).toContain("DeepSeek");

  // Opening Add a brain still lets the owner surface and install OpenCode.
  await click(q, "Add a brain");
  expect(q.getByRole("button", { name: "Add OpenCode" })).toBeTruthy();
  expect(q.getByRole("button", { name: "Add Codex" })).toBeTruthy();
  await click(q, "Add OpenCode");
  const openCodeCard = row(q, "OpenCode – default");
  expect(openCodeCard.getByText("Not installed")).toBeTruthy();
  expect(openCodeCard.getByRole("button", { name: "Install" })).toBeTruthy();
  await rtl.act(async () => rtl.cleanup());

  // Keeping visibility when a bot is assigned to the uninstalled brain.
  h.state.bots.push({
    ...f.boss,
    id: "bot_opencode001" as Bot["id"],
    name: "OpenCode Bot",
    brain: { kind: "harness", runtimeId: "opencode", accountId: "default" },
    model: undefined,
  });
  const qBot = await h.open();
  expect(titles(qBot)).toContain("OpenCode – default");
  expect(titles(qBot)).not.toContain("Codex – Codex");
  await rtl.act(async () => rtl.cleanup());

  // Keeping visibility when the account was renamed/configured (even with 0 bots).
  h.state.bots.pop();
  h.state.harnesses[opencodeIndex] = {
    ...(h.state.harnesses[opencodeIndex] as HarnessView),
    accounts: [
      account("default", "Personal", {
        ready: false,
        signIn: "unknown",
        reason: "Not installed",
      }),
    ],
  };
  const qConfigured = await h.open();
  expect(titles(qConfigured)).toContain("OpenCode – Personal");
  await rtl.act(async () => rtl.cleanup());

  // Keeping visibility when the runtime is enabled or has a backup bot assigned.
  h.state.harnesses[opencodeIndex] = {
    ...(h.state.harnesses[opencodeIndex] as HarnessView),
    accounts: [
      account("default", "default", {
        ready: false,
        signIn: "unknown",
        reason: "Not installed",
      }),
    ],
  };
  h.state.bots.push({
    ...f.boss,
    id: "bot_backup00001" as Bot["id"],
    name: "Backup Bot",
    backupBrain: {
      kind: "harness",
      runtimeId: "opencode",
      accountId: "default",
    },
    model: undefined,
  });
  const qBackup = await h.open();
  expect(titles(qBackup)).toContain("OpenCode – default");
});

test("Approval model picker lets the owner pin, customize, or reset to Auto on both harness and API brain cards", async () => {
  const h = hub();
  // Add a decision model and a retired model to the API provider so we can verify filtering.
  h.state.providers[0] = {
    ...(h.state.providers[0] as ProviderView),
    models: [
      "deepseek-chat",
      "deepseek-reasoner",
      "~typesafe/jev-latest",
      "models/gemini-4-argon",
    ],
  };
  const q = await h.open();

  // 1. Harness card (Claude Code – Work): enable approvals, pick Haiku, custom ID, then Auto.
  const work = await open(row(q, "Claude Code – Work"));
  expect(work.queryByLabelText("Approval model")).toBeNull();

  await click(work, "Use for approvals");
  const harnessSelect = work.getByLabelText(
    "Approval model",
  ) as HTMLSelectElement;
  expect(harnessSelect.value).toBe("");
  expect(Array.from(harnessSelect.options).map((o) => o.textContent)).toContain(
    "Auto (recommended)",
  );
  expect(Array.from(harnessSelect.options).map((o) => o.textContent)).toContain(
    "Haiku",
  );
  expect(work.getByText("Approvals use Auto (recommended).")).toBeTruthy();

  await rtl.act(async () => {
    rtl.fireEvent.change(harnessSelect, { target: { value: "haiku" } });
  });
  expect(h.state.approval).toEqual({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "a-work",
    model: "haiku",
  });
  expect(work.getByText("Approvals use Haiku.")).toBeTruthy();

  // Custom model ID flow on harness card.
  await rtl.act(async () => {
    rtl.fireEvent.change(harnessSelect, {
      target: { value: "__boky_custom_approval_model__" },
    });
  });
  const customInput = work.getByLabelText(
    "Custom approval model ID",
  ) as HTMLInputElement;
  await rtl.act(async () => {
    rtl.fireEvent.change(customInput, {
      target: { value: "claude-haiku-4-5-20251001" },
    });
  });
  await click(work, "Save");
  expect(h.state.approval).toEqual({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "a-work",
    model: "claude-haiku-4-5-20251001",
  });
  expect(
    work.getByText("Approvals use claude-haiku-4-5-20251001."),
  ).toBeTruthy();

  // Reset back to Auto (recommended) keeps Use for approvals active.
  await rtl.act(async () => {
    rtl.fireEvent.change(work.getByLabelText("Approval model"), {
      target: { value: "" },
    });
  });
  expect(h.state.approval).toEqual({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "a-work",
  });
  expect(work.getByText("Approvals use Auto (recommended).")).toBeTruthy();

  // 2. API card (DeepSeek): decision & retired models are excluded from Approval model picker.
  const api = await open(row(q, "DeepSeek"));
  // Even if the shared card select is currently pointed at a Computer Use decision model,
  // toggling Use for approvals safely falls back to Auto instead of sending the decision model.
  await rtl.act(async () => {
    rtl.fireEvent.change(api.getByLabelText("Model for DeepSeek"), {
      target: { value: "~typesafe/jev-latest" },
    });
  });
  await click(api, "Use for approvals");
  expect(h.state.approval).toEqual({
    kind: "api",
    providerId: provider.id,
  });
  const apiApprovalSelect = api.getByLabelText(
    "Approval model",
  ) as HTMLSelectElement;
  const apiOptionValues = Array.from(apiApprovalSelect.options).map(
    (o) => o.value,
  );
  expect(apiOptionValues).toEqual(["", "deepseek-chat", "deepseek-reasoner"]);
  expect(apiOptionValues).not.toContain("~typesafe/jev-latest");
  expect(apiOptionValues).not.toContain("models/gemini-4-argon");
  expect(api.getByText("Approvals use Auto (recommended).")).toBeTruthy();

  // Pinning a specific API chat model updates Approval brain directly.
  await rtl.act(async () => {
    rtl.fireEvent.change(apiApprovalSelect, {
      target: { value: "deepseek-reasoner" },
    });
  });
  expect(h.state.approval).toEqual({
    kind: "api",
    providerId: provider.id,
    model: "deepseek-reasoner",
  });
  expect(api.getByText("Approvals use deepseek-reasoner.")).toBeTruthy();

  // Resetting API Approval model back to Auto (recommended).
  await rtl.act(async () => {
    rtl.fireEvent.change(apiApprovalSelect, { target: { value: "" } });
  });
  expect(h.state.approval).toEqual({
    kind: "api",
    providerId: provider.id,
  });
  expect(api.getByText("Approvals use Auto (recommended).")).toBeTruthy();
});
