import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type {
  Bot,
  BotId,
  BrainView,
  ProviderId,
  ProviderView,
} from "@bokybot/protocol";
import { ComposerBrainPill } from "../chat/ComposerBrainPill.tsx";
import {
  buildPaletteCommands,
  buildQuickBrainOptions,
} from "../palette/commands.ts";
import type { AuthApi } from "../settings/auth-api.ts";
import { ApiBrainCard } from "./ApiBrains.tsx";
import { BrainPicker, type BrainPickerClient } from "./BrainPicker.tsx";
import { ModelPicker, type ModelPickerClient } from "./ModelPicker.tsx";
import { ModelPriceBadge } from "./ModelPricing.tsx";
import { ProviderModels } from "./ProviderModels.tsx";
import type { ProvidersClient } from "./ProvidersPanel.tsx";

withDom();
afterEach(() => rtl.cleanup());

const OPENROUTER_ID = "prv_openrouter0001" as ProviderId;
const NANOGPT_ID = "prv_nanogpt0000001" as ProviderId;
const OAUTH_ID = "prv_chatgpt0000001" as ProviderId;

const openRouterProvider: ProviderView = {
  id: OPENROUTER_ID,
  name: "OpenRouter",
  kind: "openai-compatible",
  baseUrl: "https://openrouter.ai/api/v1",
  scope: "user",
  auth: "api_key",
  models: [
    "moonshotai/kimi-k3.2-flash",
    "anthropic/claude-opus-5.6",
    "prime-intellect/intellect-4:free",
    "openrouter/auto",
  ],
  pricing: {
    "moonshotai/kimi-k3.2-flash": { input: 0.3, output: 1.2, cached: 0.006 },
    "anthropic/claude-opus-5.6": { input: 4, output: 20 },
    "prime-intellect/intellect-4:free": { input: 0, output: 0 },
  },
  enabled: true,
  createdAt: 1,
  mine: true,
  hasKey: true,
};

const largeNanoGptModels = Array.from(
  { length: 24 },
  (_, i) => `vendor/model-${String(i + 1).padStart(2, "0")}`,
);
const nanoGptProvider: ProviderView = {
  id: NANOGPT_ID,
  name: "NanoGPT",
  kind: "openai-compatible",
  baseUrl: "https://nano-gpt.com/api/v1",
  scope: "user",
  auth: "api_key",
  models: largeNanoGptModels,
  pricing: {
    "vendor/model-01": { input: 0.25, output: 1, cached: 0.03 },
    "vendor/model-02": { input: 0, output: 0 },
  },
  enabled: true,
  createdAt: 2,
  mine: true,
  hasKey: true,
};

const claudeHarness: BrainView = {
  id: "harness:claude-code:default",
  ref: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
  label: "Claude Code",
  account: "me@example.com",
  ready: true,
  models: [{ id: "claude-opus-5-6", label: "Opus 5.6", reasoning: ["high"] }],
};

const authApiStub = {} as AuthApi;

describe("ModelPriceBadge", () => {
  test("renders paid (with & without cache), Free badge, omits when undefined, and emits zero SVGs", () => {
    const paid = rtl.render(
      <ModelPriceBadge
        pricing={{ input: 0.3, output: 1.2, cached: 0.006 }}
        showLabel
      />,
    );
    expect(paid.container.textContent).toContain("Token cost:");
    expect(paid.container.textContent).toContain(
      "In $0.30 · Out $1.20 · Cache $0.006 /1M",
    );
    expect(paid.container.textContent).toContain(
      "Token cost per 1M tokens: Input $0.30, Output $1.20, Cached input $0.006",
    );
    expect(paid.container.querySelector(".tabular-nums")).toBeTruthy();
    expect(paid.container.querySelector("bdi")).toBeTruthy();
    expect(paid.container.querySelector("svg")).toBeNull();

    const noCache = rtl.render(
      <ModelPriceBadge pricing={{ input: 0.15, output: 2.5 }} />,
    );
    expect(noCache.container.textContent).toContain("In $0.15 · Out $2.50 /1M");
    expect(noCache.container.textContent).not.toContain("Cache");

    const free = rtl.render(
      <ModelPriceBadge pricing={{ input: 0, output: 0 }} />,
    );
    expect(free.container.textContent).toContain("Free");
    expect(free.container.textContent).toContain("Free (no per-token charge)");
    expect(free.container.querySelector("svg")).toBeNull();

    const empty = rtl.render(<ModelPriceBadge pricing={undefined} />);
    expect(empty.container.innerHTML).toBe("");
  });
});

describe("Settings -> AI Accounts model selectors", () => {
  test("ProviderModels displays in/out/cached and Free badges per model, omits unknown, and hides on oauth subscriptions", () => {
    const view = rtl.render(
      <ProviderModels
        provider={openRouterProvider}
        busy={false}
        inUse={{}}
        onFilter={() => {}}
        open
      />,
    );
    const items = view.container.querySelectorAll("li");
    expect(items).toHaveLength(4);
    expect(items[0]?.textContent).toContain(
      "In $0.30 · Out $1.20 · Cache $0.006 /1M",
    );
    expect(items[1]?.textContent).toContain("In $4 · Out $20 /1M");
    expect(items[1]?.textContent).not.toContain("Cache");
    expect(items[2]?.textContent).toContain("Free");
    // Unknown pricing model (openrouter/auto) renders no cost indicator or "$0".
    expect(items[3]?.textContent).not.toContain("$0");
    expect(items[3]?.textContent).not.toContain("/1M");
    expect(items[3]?.textContent).not.toContain("Free");
    // Checkbox stays shrink-0 so narrow phones never squash it.
    const checkbox = items[0]?.querySelector('input[type="checkbox"]');
    expect(checkbox?.className).toContain("shrink-0");

    // OAuth subscription providers never render per-token pricing badges.
    const oauthView = rtl.render(
      <ProviderModels
        provider={{
          ...openRouterProvider,
          id: OAUTH_ID,
          auth: "oauth",
          subscription: "openai",
        }}
        busy={false}
        inUse={{}}
        onFilter={() => {}}
        open
      />,
    );
    expect(oauthView.container.textContent).not.toContain("/1M");
    expect(oauthView.container.textContent).not.toContain("Free");
  });

  test("ApiBrainCard shows pricing in model selector, approval model selector, and selected cost line", () => {
    const client = {
      providerList: async () => ({ providers: [openRouterProvider] }),
      providerTest: async () => ({
        ok: true,
        models: openRouterProvider.models,
        pricing: openRouterProvider.pricing,
      }),
    } as unknown as ProvidersClient;

    const view = rtl.render(
      <ApiBrainCard
        client={client}
        api={authApiStub}
        totp={false}
        owner
        provider={openRouterProvider}
        brains={{
          runtimes: [],
          bots: [],
          presets: {},
          approval: {
            kind: "api",
            providerId: OPENROUTER_ID,
            model: "moonshotai/kimi-k3.2-flash",
          },
          computerUse: null,
          backup: null,
        }}
        extraModels={[]}
        uses={[]}
        presetRefs={{}}
        usageReady
        defaultOpen
        onChanged={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    const modelSelect = q.getByLabelText(
      /Model for OpenRouter/,
    ) as HTMLSelectElement;
    const optionTexts = [...modelSelect.options].map((o) => o.textContent);
    expect(optionTexts).toContain(
      "moonshotai/kimi-k3.2-flash — In $0.30 · Out $1.20 · Cache $0.006 /1M",
    );
    expect(optionTexts).toContain("prime-intellect/intellect-4:free — Free");
    expect(optionTexts).toContain("openrouter/auto");

    const approvalSelect = q.getByLabelText(
      "Approval model",
    ) as HTMLSelectElement;
    const approvalTexts = [...approvalSelect.options].map((o) => o.textContent);
    expect(approvalTexts).toContain(
      "moonshotai/kimi-k3.2-flash — In $0.30 · Out $1.20 · Cache $0.006 /1M",
    );
    expect(view.container.textContent).toContain("Token cost:");
  });
});

describe("Brain / Model selectors (ModelPicker, BrainPicker, ComposerBrainPill, Cmd+K)", () => {
  test("ModelPicker native select and searchable combobox show token pricing and preserve it across providerTest", async () => {
    const pickerClient: ModelPickerClient = {
      providerList: async () => ({
        providers: [openRouterProvider, nanoGptProvider],
      }),
      providerTest: async () => ({
        ok: true,
        models: openRouterProvider.models,
        pricing: openRouterProvider.pricing,
      }),
    };

    // Native <select> (< 20 models)
    const small = rtl.render(
      <ModelPicker
        client={pickerClient}
        lockedProviderId={OPENROUTER_ID}
        value={{
          providerId: OPENROUTER_ID,
          model: "moonshotai/kimi-k3.2-flash",
        }}
        initialProviders={[openRouterProvider]}
        onChange={() => {}}
      />,
    );
    await rtl.waitFor(() => {
      const select = rtl
        .within(small.container)
        .getByLabelText("Model") as HTMLSelectElement;
      expect([...select.options].map((o) => o.textContent)).toContain(
        "moonshotai/kimi-k3.2-flash — In $0.30 · Out $1.20 · Cache $0.006 /1M",
      );
    });
    expect(small.container.textContent).toContain(
      "In $0.30 · Out $1.20 · Cache $0.006 /1M",
    );

    // Searchable combobox (>= 20 models, e.g. NanoGPT / OpenRouter full catalog)
    const large = rtl.render(
      <ModelPicker
        client={pickerClient}
        lockedProviderId={NANOGPT_ID}
        value={{ providerId: NANOGPT_ID, model: "vendor/model-01" }}
        initialProviders={[nanoGptProvider]}
        onChange={() => {}}
      />,
    );
    await rtl.waitFor(() => {
      expect(large.container.textContent).toContain(
        "In $0.25 · Out $1 · Cache $0.03 /1M",
      );
    });
    const input = rtl.within(large.container).getByRole("combobox", {
      name: "Model",
    });
    rtl.fireEvent.click(input);
    const options = rtl.within(large.container).getAllByRole("option");
    expect(options[0]?.textContent).toContain("vendor/model-01");
    expect(options[0]?.textContent).toContain(
      "In $0.25 · Out $1 · Cache $0.03 /1M",
    );
    expect(options[0]?.className).toContain("flex-wrap");
    expect(options[1]?.textContent).toContain("Free");
    expect(options[2]?.textContent).not.toContain("/1M");
    expect(options[2]?.textContent).not.toContain("$0");
  });

  test("BrainPicker omits pricing for subscription harnesses while showing pricing for API brains", async () => {
    const client = {
      providerList: async () => ({ providers: [openRouterProvider] }),
      providerTest: async () => ({
        ok: true,
        models: openRouterProvider.models,
      }),
      request: async () => ({ brains: [claudeHarness] }),
    } as unknown as BrainPickerClient;

    const harnessView = rtl.render(
      <BrainPicker
        client={client}
        value={{
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
          model: "claude-opus-5-6",
        }}
        initialBrains={{ brains: [claudeHarness] }}
        initialProviders={[openRouterProvider]}
        onChange={() => {}}
      />,
    );
    await rtl.waitFor(() => {
      expect(harnessView.container.textContent).toContain("Opus 5.6");
    });
    expect(harnessView.container.textContent).not.toContain("/1M");
    expect(harnessView.container.textContent).not.toContain("Token cost:");
  });

  test("ComposerBrainPill and CommandPalette show pricing for API models only (never harnesses) with zero SVGs", async () => {
    const bot = {
      id: "bot_0123456789ab" as BotId,
      name: "Boss",
      instructions: "Help the user.",
      brain: {
        kind: "api",
        providerId: OPENROUTER_ID,
        model: "moonshotai/kimi-k3.2-flash",
      },
    } as unknown as Bot;
    const client = {
      providerList: async () => ({ providers: [openRouterProvider] }),
      providerTest: async () => ({
        ok: true,
        models: openRouterProvider.models,
      }),
      request: async () => ({ brains: [claudeHarness] }),
    } as unknown as BrainPickerClient;

    const options = buildQuickBrainOptions(
      [claudeHarness],
      [openRouterProvider],
    );
    const harnessOpt = options.find((o) => o.brain.kind === "harness");
    const apiOpt = options.find(
      (o) =>
        o.brain.kind === "api" &&
        o.brain.model === "moonshotai/kimi-k3.2-flash",
    );
    expect(harnessOpt?.pricing).toBeUndefined();
    expect(apiOpt?.pricing).toEqual({ input: 0.3, output: 1.2, cached: 0.006 });

    const cmds = buildPaletteCommands({
      bots: [bot],
      activeBot: bot,
      canEditActiveBot: true,
      conversations: [],
      brains: [claudeHarness],
      providers: [openRouterProvider],
      uiMode: "advanced",
      onSelectBot: () => {},
      onSelectConversation: () => {},
      onChangeBrain: () => {},
      onOpenNeedsYou: () => {},
      onToggleSplitPane: () => {},
      onOpenWorktreeDiff: () => {},
      onOpenSupervision: () => {},
      onOpenWiki: () => {},
      onOpenSettingsSection: () => {},
      onToggleUiMode: () => {},
    });
    const apiCmd = cmds.find(
      (c) => c.id === `model:api:${OPENROUTER_ID}:moonshotai/kimi-k3.2-flash`,
    );
    const harnessCmd = cmds.find(
      (c) => c.id === "model:harness:claude-code:default:claude-opus-5-6",
    );
    expect(apiCmd?.subtitle).toContain(
      "In $0.30 · Out $1.20 · Cache $0.006 /1M",
    );
    expect(harnessCmd?.subtitle).not.toContain("/1M");

    const view = rtl.render(
      <ComposerBrainPill
        bot={bot}
        lastRun={undefined}
        client={client}
        providers={[openRouterProvider]}
        onChangeBrain={async () => {}}
      />,
    );
    const trigger = rtl.within(view.container).getByRole("button");
    rtl.fireEvent.click(trigger);
    await rtl.waitFor(() => {
      expect(view.container.textContent).toContain(
        "In $0.30 · Out $1.20 · Cache $0.006 /1M",
      );
    });
    expect(view.container.textContent).toContain("Free");
    // Chat composer XSS corpus invariant: zero <svg> tags.
    expect(view.container.querySelector("svg")).toBeNull();
  });
});
