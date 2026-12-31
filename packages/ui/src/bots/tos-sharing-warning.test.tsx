import { afterEach, describe, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  type BotBrain,
  type BotId,
  type BrainView,
  type ProviderView,
  TOS_BAN_RISK_ERROR_CODE,
  type TosBanRiskErrorData,
  type UserId,
} from "@bokybot/protocol";
import { useState } from "react";
import { authApi, type Member } from "../settings/auth-api.ts";
import { BotCard } from "./BotCard.tsx";
import { BotsPanel, type BotsPanelProps } from "./BotsPanel.tsx";
import {
  isTosBanRiskCancelled,
  TosBanRiskDialog,
  useGuardedBrainChange,
} from "./TosSharingWarning.tsx";

withDom();

afterEach(() => {
  rtl.cleanup();
});

const api = authApi({ fetch: () => new Promise<never>(() => {}) });
const OWNER_ID = "usr_owner00001" as UserId;
const MEMBER_ID = "usr_member0001" as UserId;
const SECOND_MEMBER_ID = "usr_member0002" as UserId;

const openrouterProvider: ProviderView = {
  id: "prv_openrouter1" as ProviderView["id"],
  scope: "user",
  kind: "openai-compatible",
  name: "OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  auth: "api_key",
  models: ["openai/gpt-5-mini"],
  enabled: true,
  createdAt: 1_791_000_000_000,
  mine: true,
  hasKey: true,
};

const chatgptSubProvider: ProviderView = {
  id: "prv_chatgptsub" as ProviderView["id"],
  scope: "user",
  kind: "openai-compatible",
  name: "ChatGPT",
  auth: "oauth",
  subscription: "openai",
  models: ["gpt-5"],
  enabled: true,
  createdAt: 1_791_000_000_000,
  mine: true,
  hasKey: true,
};

const defaultMembers: Member[] = [
  {
    userId: OWNER_ID,
    loginName: "owner",
    role: "owner",
    disabled: false,
    createdAt: 1,
  },
  {
    userId: MEMBER_ID,
    loginName: "alice",
    role: "member",
    disabled: false,
    createdAt: 2,
  },
  {
    userId: SECOND_MEMBER_ID,
    loginName: "bob",
    role: "member",
    disabled: false,
    createdAt: 3,
  },
];

const defaultBrains: BrainView[] = [
  {
    id: "harness:antigravity:default",
    ref: { kind: "harness", runtimeId: "antigravity", accountId: "default" },
    label: "Antigravity",
    ready: true,
    models: [{ id: "gemini-4-neon", reasoning: ["low", "high"] }],
  },
  {
    id: "harness:claude-code:default",
    ref: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
    label: "Claude Code",
    ready: true,
    authMode: "subscription",
    models: [{ id: "claude-sonnet-4-6", reasoning: ["medium", "high"] }],
  },
  {
    id: "harness:codex:default",
    ref: { kind: "harness", runtimeId: "codex", accountId: "default" },
    label: "Codex",
    ready: true,
    authMode: "subscription",
    models: [{ id: "gpt-5.3-codex", reasoning: ["medium", "high"] }],
  },
];

const makeBot = (over: Partial<Bot> = {}): Bot => ({
  id: "bot_0123456789ab" as BotId,
  userId: OWNER_ID,
  name: "Helper",
  avatar: "preset:default",
  instructions: "Help the household.",
  model: { providerId: openrouterProvider.id, model: "openai/gpt-5-mini" },
  tools: [],
  skills: [],
  allowedDevices: [],
  visibility: "personal",
  sharedWith: [],
  sandbox: { mode: "sandboxed" },
  createdAt: 1_791_000_000_000,
  updatedAt: 1_791_000_000_000,
  ...over,
});

function makePanelClient(initialBots: Bot[]) {
  const updates: Array<Parameters<HubClient["botUpdate"]>[0]> = [];
  const creates: Array<Parameters<HubClient["botCreate"]>[0]> = [];
  let bots = [...initialBots];

  const client: BotsPanelProps["client"] = {
    botList: async () => ({ bots }),
    botCreate: async (p) => {
      creates.push(p);
      const created = makeBot({
        id: "bot_created00001" as BotId,
        name: p.name,
        ...(p.brain ? { brain: p.brain as BotBrain } : {}),
        visibility: p.sharedWith?.length ? "shared" : "personal",
        sharedWith: (p.sharedWith ?? []) as UserId[],
      });
      bots = [...bots, created];
      return { bot: created };
    },
    botUpdate: async (p) => {
      updates.push(p);
      const idx = bots.findIndex((b) => b.id === p.botId);
      const prev = bots[idx] ?? makeBot({ id: p.botId as BotId });
      const next: Bot = {
        ...prev,
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.brain !== undefined
          ? { brain: (p.brain ?? undefined) as BotBrain | undefined }
          : {}),
        ...(p.backupBrain !== undefined
          ? {
              backupBrain: (p.backupBrain ?? undefined) as BotBrain | undefined,
            }
          : {}),
        ...(p.sharedWith !== undefined
          ? {
              sharedWith: p.sharedWith as UserId[],
              visibility: p.sharedWith.length > 0 ? "shared" : "personal",
            }
          : {}),
      };
      bots = bots.map((b) => (b.id === next.id ? next : b));
      return { bot: next };
    },
    botDelete: async () => ({ deleted: true }),
    skillCuratorStatus: async () => ({
      skills: [],
      config: {
        enabled: true,
        unusedDays: 90,
        reviewEnabled: false,
        includeInstalled: true,
        includeBundled: false,
      },
    }),
    providerList: async () => ({
      providers: [openrouterProvider, chatgptSubProvider],
    }),
    providerTest: async () => ({ ok: true, models: ["openai/gpt-5-mini"] }),
    request: (async (method: string) => {
      if (method === "brain.list") return { brains: defaultBrains };
      if (method === "modelPreset.list") return { modelPresets: [] };
      if (method === "tool.catalog") return { tools: [] };
      return {};
    }) as HubClient["request"],
  };

  return { client, updates, creates };
}

describe("TosBanRiskDialog accessibility and high-friction confirmation", () => {
  test("renders loud warning, focuses safe Cancel button, closes on Escape, and requires ticking checkbox before confirming", () => {
    let confirmed = 0;
    let cancelled = 0;
    const data: TosBanRiskErrorData = {
      code: TOS_BAN_RISK_ERROR_CODE,
      trigger: "share_bot",
      botName: "Family Gemini",
      sharedUserCount: 2,
      riskyBrains: [
        {
          slot: "primary",
          brainId: "harness:antigravity:default",
          label: "Antigravity",
          sourceKind: "harness",
          runtimeId: "antigravity",
        },
      ],
    };

    const view = rtl.render(
      <TosBanRiskDialog
        data={data}
        onConfirm={() => {
          confirmed++;
        }}
        onCancel={() => {
          cancelled++;
        }}
      />,
    );

    const dialog = view.getByRole("alertdialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain("High Risk of Account Ban");
    expect(dialog.textContent).toContain("Antigravity");
    expect(dialog.textContent).toContain("OpenRouter");
    expect(dialog.textContent).toContain("permanently banned");

    // Safe Cancel button receives initial focus.
    const cancelBtn = view.getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancelBtn);

    // Clicking confirm before ticking checkbox does NOT confirm and shows inline alert.
    const confirmBtn = view.getByRole("button", {
      name: /Share anyway \(accept ban risk\)/,
    });
    rtl.fireEvent.click(confirmBtn);
    expect(confirmed).toBe(0);
    expect(view.getByRole("alert").textContent).toContain("Tick the box above");

    // Ticking the acknowledgment checkbox allows confirming.
    const checkbox = view.getByRole("checkbox");
    rtl.fireEvent.click(checkbox);
    rtl.fireEvent.click(confirmBtn);
    expect(confirmed).toBe(1);

    // Pressing Escape cancels cleanly.
    rtl.fireEvent.keyDown(document, { key: "Escape" });
    expect(cancelled).toBe(1);
  });
});

describe("BotsPanel & BotConfig multi-user ToS warning flows", () => {
  test("sharing a bot on Antigravity triggers the loud dialog, keeps unshared on Cancel, and sends acknowledgeTosBanRisk: true on Confirm", async () => {
    const agyBot = makeBot({
      name: "Agy Helper",
      model: undefined,
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
      },
    });
    const { client, updates } = makePanelClient([agyBot]);

    const view = rtl.render(
      <BotsPanel
        client={client}
        api={api}
        owner
        initialBots={[agyBot]}
        initialMembers={defaultMembers}
        initialProviders={[openrouterProvider, chatgptSubProvider]}
        initialSkills={[]}
        initialEditing={agyBot.id}
        initialOpenSections={["sharing"]}
      />,
    );

    // Persistent warning banner is already visible in Sharing section for a risky bot.
    expect(
      view.getByTestId("tos-ban-risk-banner-sharing").textContent,
    ).toContain("Antigravity");

    // Tick Alice to share the bot and press Save.
    rtl.fireEvent.click(view.getByLabelText("alice"));
    rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));

    // Big loud modal pops up BEFORE calling botUpdate!
    expect(updates).toHaveLength(0);
    const dialog = view.getByRole("alertdialog");
    expect(dialog.textContent).toContain("High Risk of Account Ban");
    expect(dialog.textContent).toContain("Antigravity");

    // Cancel keeps the bot unshared and makes no RPC write.
    rtl.fireEvent.click(
      rtl.within(dialog).getByRole("button", { name: "Cancel" }),
    );
    expect(view.queryByRole("alertdialog")).toBeNull();
    expect(updates).toHaveLength(0);

    // Save again, tick acknowledgment, and confirm -> sends acknowledgeTosBanRisk: true!
    rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));
    const confirmDialog = view.getByRole("alertdialog");
    rtl.fireEvent.click(rtl.within(confirmDialog).getByRole("checkbox"));
    rtl.fireEvent.click(
      rtl
        .within(confirmDialog)
        .getByRole("button", { name: /Share anyway \(accept ban risk\)/ }),
    );

    await rtl.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]?.sharedWith).toEqual([MEMBER_ID]);
    expect(updates[0]?.acknowledgeTosBanRisk).toBe(true);
  });

  test("sharing a bot on OpenRouter proceeds immediately with no ToS dialog", async () => {
    const safeBot = makeBot({ name: "Safe API Bot" });
    const { client, updates } = makePanelClient([safeBot]);

    const view = rtl.render(
      <BotsPanel
        client={client}
        api={api}
        owner
        initialBots={[safeBot]}
        initialMembers={defaultMembers}
        initialProviders={[openrouterProvider, chatgptSubProvider]}
        initialSkills={[]}
        initialEditing={safeBot.id}
        initialOpenSections={["sharing"]}
      />,
    );

    expect(view.queryByTestId("tos-ban-risk-banner-sharing")).toBeNull();
    rtl.fireEvent.click(view.getByLabelText("alice"));
    rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));

    expect(view.queryByRole("alertdialog")).toBeNull();
    await rtl.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]?.sharedWith).toEqual([MEMBER_ID]);
    expect(updates[0]?.acknowledgeTosBanRisk).toBeUndefined();
  });

  test("switching an already-shared bot from OpenRouter to Claude Code (primary or backup) pops loud warning and reverts on Cancel", async () => {
    const sharedSafeBot = makeBot({
      name: "Shared Family Bot",
      visibility: "shared",
      sharedWith: [MEMBER_ID, SECOND_MEMBER_ID],
    });
    const { client, updates } = makePanelClient([sharedSafeBot]);

    const view = rtl.render(
      <BotsPanel
        client={client}
        api={api}
        owner
        initialBots={[sharedSafeBot]}
        initialMembers={defaultMembers}
        initialProviders={[openrouterProvider, chatgptSubProvider]}
        initialSkills={[]}
        initialEditing={sharedSafeBot.id}
        initialOpenSections={["brain"]}
      />,
    );

    // Wait for brain.list to populate the Brain select options.
    await rtl.waitFor(() =>
      expect(
        view
          .getByRole("combobox", { name: "Brain" })
          .querySelector('option[value="harness:claude-code:default"]'),
      ).not.toBeNull(),
    );

    // Switch primary brain to Claude Code -> persistent Brain banner appears!
    rtl.fireEvent.change(view.getByRole("combobox", { name: "Brain" }), {
      target: { value: "harness:claude-code:default" },
    });
    expect(view.getByTestId("tos-ban-risk-banner-brain").textContent).toContain(
      "Claude Code",
    );

    // Save -> pops loud dialog naming the bot & 2 people!
    rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));
    expect(updates).toHaveLength(0);
    const dialog = view.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Shared Family Bot");
    expect(dialog.textContent).toContain("2 people");
    expect(dialog.textContent).toContain("Claude Code");

    // Cancel -> no save!
    rtl.fireEvent.click(
      rtl.within(dialog).getByRole("button", { name: "Keep previous brain" }),
    );
    expect(updates).toHaveLength(0);

    // Confirm -> saves with acknowledgeTosBanRisk: true!
    rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));
    const d2 = view.getByRole("alertdialog");
    rtl.fireEvent.click(rtl.within(d2).getByRole("checkbox"));
    rtl.fireEvent.click(
      rtl.within(d2).getByRole("button", {
        name: /Switch brain anyway \(accept ban risk\)/,
      }),
    );
    await rtl.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]?.acknowledgeTosBanRisk).toBe(true);
    expect(updates[0]?.brain).toMatchObject({
      kind: "harness",
      runtimeId: "claude-code",
    });
  });

  test("switching an unshared bot from OpenRouter to Antigravity does NOT pop a ToS warning", async () => {
    const personalBot = makeBot({
      name: "My Personal Bot",
      visibility: "personal",
      sharedWith: [],
    });
    const { client, updates } = makePanelClient([personalBot]);

    const view = rtl.render(
      <BotsPanel
        client={client}
        api={api}
        owner
        initialBots={[personalBot]}
        initialMembers={defaultMembers}
        initialProviders={[openrouterProvider]}
        initialSkills={[]}
        initialEditing={personalBot.id}
        initialOpenSections={["brain"]}
      />,
    );

    await rtl.waitFor(() =>
      expect(
        view
          .getByRole("combobox", { name: "Brain" })
          .querySelector('option[value="harness:antigravity:default"]'),
      ).not.toBeNull(),
    );

    rtl.fireEvent.change(view.getByRole("combobox", { name: "Brain" }), {
      target: { value: "harness:antigravity:default" },
    });
    rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));

    expect(view.queryByRole("alertdialog")).toBeNull();
    await rtl.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]?.acknowledgeTosBanRisk).toBeUndefined();
  });

  test("BotCard displays a persistent account-ban risk badge on already-shared risky bots and hides it on safe or personal bots", () => {
    const sharedRisky = makeBot({
      name: "Shared Claude",
      visibility: "shared",
      sharedWith: [MEMBER_ID],
      model: undefined,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
    });
    const safeShared = makeBot({
      name: "Shared OpenRouter",
      visibility: "shared",
      sharedWith: [MEMBER_ID],
    });
    const personalRisky = makeBot({
      name: "Personal Claude",
      visibility: "personal",
      sharedWith: [],
      model: undefined,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
    });

    const v1 = rtl.render(
      <BotCard
        bot={sharedRisky}
        devices={[]}
        providers={[openrouterProvider]}
        canEdit
        onOpen={() => {}}
      />,
    );
    expect(v1.getByTestId("tos-ban-risk-badge").textContent).toContain(
      "Claude Code",
    );
    rtl.cleanup();

    const v2 = rtl.render(
      <BotCard
        bot={safeShared}
        devices={[]}
        providers={[openrouterProvider]}
        canEdit
        onOpen={() => {}}
      />,
    );
    expect(v2.queryByTestId("tos-ban-risk-badge")).toBeNull();
    rtl.cleanup();

    const v3 = rtl.render(
      <BotCard
        bot={personalRisky}
        devices={[]}
        providers={[openrouterProvider]}
        canEdit
        onOpen={() => {}}
      />,
    );
    expect(v3.queryByTestId("tos-ban-risk-badge")).toBeNull();
  });
});

describe("useGuardedBrainChange inline chat brain switching", () => {
  test("pops ToS dialog when switching a shared bot to Antigravity, cancels cleanly, and saves with acknowledgeTosBanRisk: true on Confirm", async () => {
    const sharedBot = makeBot({
      name: "Chat Shared Bot",
      visibility: "shared",
      sharedWith: [MEMBER_ID],
    });
    const calls: Array<Parameters<HubClient["botUpdate"]>[0]> = [];
    const client: Pick<HubClient, "botUpdate"> = {
      botUpdate: async (p) => {
        calls.push(p);
        return {
          bot: {
            ...sharedBot,
            ...(p.brain ? { brain: p.brain as BotBrain } : {}),
          },
        };
      },
    };

    let lastError: unknown;
    function Harness() {
      const [bots, setBots] = useState<readonly Bot[]>([sharedBot]);
      const { changeBrain, dialog } = useGuardedBrainChange({
        client,
        bots,
        providers: [openrouterProvider],
        brains: defaultBrains,
        onUpdated: (b) => setBots([b]),
      });
      const agy: BotBrain = {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      };
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void changeBrain(sharedBot.id, agy).catch((e) => {
                lastError = e;
              });
            }}
          >
            Switch to Agy
          </button>
          {dialog}
        </div>
      );
    }

    const view = rtl.render(<Harness />);
    rtl.fireEvent.click(view.getByRole("button", { name: "Switch to Agy" }));

    const dialog = view.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Chat Shared Bot");
    expect(dialog.textContent).toContain("Antigravity");
    expect(calls).toHaveLength(0);

    // Cancel resolves cleanly with sentinel error and no save.
    rtl.fireEvent.click(
      rtl.within(dialog).getByRole("button", { name: "Keep previous brain" }),
    );
    await rtl.waitFor(() =>
      expect(isTosBanRiskCancelled(lastError)).toBe(true),
    );
    expect(calls).toHaveLength(0);

    // Trigger again, tick box, and confirm -> calls botUpdate with acknowledgeTosBanRisk: true.
    rtl.fireEvent.click(view.getByRole("button", { name: "Switch to Agy" }));
    const d2 = view.getByRole("alertdialog");
    rtl.fireEvent.click(rtl.within(d2).getByRole("checkbox"));
    rtl.fireEvent.click(
      rtl.within(d2).getByRole("button", {
        name: /Switch brain anyway \(accept ban risk\)/,
      }),
    );
    await rtl.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.acknowledgeTosBanRisk).toBe(true);
    expect(calls[0]?.brain).toMatchObject({
      kind: "harness",
      runtimeId: "antigravity",
    });
  });
});
