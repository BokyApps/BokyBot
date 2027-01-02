import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  PROVIDER_PRESETS,
  ProviderId,
  type ProviderView,
  type SubscriptionUsage,
} from "@bokybot/protocol";
import { providerSource } from "../chat/brain-label.ts";
import { addParams, formFor } from "../onboarding/onboarding.ts";
import { authApi } from "../settings/auth-api.ts";
import { ApiBrainCard } from "./ApiBrains.tsx";
import { subscriptionMark } from "./brain-logos.tsx";
import type { ProvidersClient } from "./ProvidersPanel.tsx";
import { UsageBars } from "./SubscriptionUsage.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const NOW = Date.parse("2027-01-02T10:00:00Z");
const HOUR = 3_600_000;
const api = authApi({ fetch: () => new Promise<never>(() => {}) });
const never = () => new Promise<never>(() => {});

function makeProvider(overrides: Partial<ProviderView> = {}): ProviderView {
  return {
    id: ProviderId.parse("prv_vercel000001"),
    scope: "user",
    kind: "openai-compatible",
    name: "Vercel AI Gateway",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    auth: "api_key",
    models: [
      "amazon/ergo-1.0",
      "deepseek/deepseek-v4.1-flash",
      "moonshotai/kimi-k3",
      "zai/glm-5.3",
    ],
    enabled: true,
    createdAt: NOW,
    mine: true,
    hasKey: true,
    ...overrides,
  };
}

describe("Vercel Token Pass UI", () => {
  test("ApiBrainCard shows Token Pass toggle for Vercel AI Gateway and updates on click", async () => {
    const updates: Record<string, unknown>[] = [];
    const provider = makeProvider({ tokenPass: false });
    const client: ProvidersClient = {
      providerList: never,
      providerAdd: never,
      providerUpdate: async (params) => {
        updates.push(params as Record<string, unknown>);
        return {
          provider: makeProvider({ tokenPass: true }),
        };
      },
      providerRemove: never,
      providerTest: never,
      providerSubscriptions: never,
      providerSignIn: never,
      providerSignInPoll: never,
      botList: never,
    };

    const view = rtl.render(
      <ApiBrainCard
        client={client}
        api={api}
        totp={false}
        owner
        provider={provider}
        brains={{ bots: [], runtimes: [], presets: {} }}
        extraModels={[]}
        uses={[]}
        presetRefs={{}}
        usageReady
        defaultOpen
        onChanged={() => {}}
      />,
    );

    const toggle = view.getByRole("button", { name: "Token Pass: Off" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(view.getByText("API")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(toggle);
    });

    expect(updates).toEqual([
      {
        providerId: provider.id,
        tokenPass: true,
      },
    ]);
  });

  test("ApiBrainCard renders Token Pass chip and active toggle when tokenPass=true, and omits toggle on non-Vercel providers", () => {
    const client: ProvidersClient = {
      providerList: never,
      providerAdd: never,
      providerUpdate: never,
      providerRemove: never,
      providerTest: never,
      providerSubscriptions: never,
      providerSignIn: never,
      providerSignInPoll: never,
      botList: never,
    };

    const tpView = rtl.render(
      <ApiBrainCard
        client={client}
        api={api}
        totp={false}
        owner
        provider={makeProvider({ tokenPass: true })}
        brains={{ bots: [], runtimes: [], presets: {} }}
        extraModels={[]}
        uses={[]}
        presetRefs={{}}
        usageReady
        defaultOpen
        onChanged={() => {}}
      />,
    );
    expect(tpView.getByText("Token Pass")).toBeTruthy();
    expect(tpView.queryByText("API")).toBeNull();
    const activeToggle = tpView.getByRole("button", { name: "Token Pass: On" });
    expect(activeToggle.getAttribute("aria-pressed")).toBe("true");
    expect(
      tpView.getByText(/showing Token Pass featured models only/i),
    ).toBeTruthy();
    tpView.unmount();

    const orView = rtl.render(
      <ApiBrainCard
        client={client}
        api={api}
        totp={false}
        owner
        provider={makeProvider({
          id: ProviderId.parse("prv_openrouter01"),
          name: "OpenRouter",
          baseUrl: "https://openrouter.ai/api/v1",
        })}
        brains={{ bots: [], runtimes: [], presets: {} }}
        extraModels={[]}
        uses={[]}
        presetRefs={{}}
        usageReady
        defaultOpen
        onChanged={() => {}}
      />,
    );
    expect(orView.queryByRole("button", { name: /Token Pass/i })).toBeNull();
  });

  test("UsageBars renders Vercel Token Pass under Subscriptions with bars, reset times, and graceful unavailable fallback", () => {
    const vercelSub: SubscriptionUsage = {
      id: "vercel-token-pass",
      checkedAt: NOW,
      accounts: [
        {
          label: "Vercel AI Gateway",
          windows: [
            { name: "5-hour", usedPercent: 31, resetsAt: NOW + 3 * HOUR },
            { name: "Monthly", usedPercent: 38, resetsAt: NOW + 240 * HOUR },
          ],
        },
        {
          label: "Work Team",
          windows: [],
          unavailable: true,
        },
      ],
    };

    const view = rtl.render(
      <UsageBars subscriptions={[vercelSub]} now={NOW} />,
    );
    expect(view.getByText("Vercel Token Pass")).toBeTruthy();
    expect(view.getByText("Vercel Token Pass – Work Team")).toBeTruthy();
    expect(view.getByText("69% left")).toBeTruthy();
    expect(view.getByText("62% left")).toBeTruthy();
    expect(view.getByText("5-hour · resets in 3 h")).toBeTruthy();
    expect(view.getByText("Monthly · resets in 10 d")).toBeTruthy();
    expect(view.getByText("Usage unavailable")).toBeTruthy();
    expect(view.queryByText("API")).toBeNull();

    const bars = view.getAllByRole("progressbar");
    expect(bars).toHaveLength(2);
    expect(bars[0]?.getAttribute("aria-label")).toBe(
      "Vercel Token Pass 5-hour",
    );
    expect(bars[1]?.getAttribute("aria-label")).toBe(
      "Vercel Token Pass Monthly",
    );
  });

  test("addParams, providerSource, and subscriptionMark handle Vercel Token Pass cleanly", () => {
    const vercelPreset = PROVIDER_PRESETS.find(
      (p) => p.id === "vercel-ai-gateway",
    );
    expect(vercelPreset).toBeDefined();
    if (!vercelPreset) return;

    const baseForm = { ...formFor(vercelPreset), key: "vck_test_1234567890" };
    // Unchecked omits tokenPass so provider.test can auto-detect it.
    expect("tokenPass" in addParams(vercelPreset, baseForm)).toBe(false);
    // Checked passes tokenPass: true immediately.
    expect(
      addParams(vercelPreset, { ...baseForm, tokenPass: true }).tokenPass,
    ).toBe(true);

    expect(
      providerSource({
        id: ProviderId.parse("prv_vercel000001"),
        name: "Vercel AI Gateway",
        baseUrl: "https://ai-gateway.vercel.sh/v1",
        tokenPass: true,
      }),
    ).toBe("Vercel Token Pass");

    expect(
      providerSource({
        id: ProviderId.parse("prv_vercel000001"),
        name: "Vercel AI Gateway",
        baseUrl: "https://ai-gateway.vercel.sh/v1",
        tokenPass: false,
      }),
    ).toBe("Vercel AI Gateway API");

    expect(subscriptionMark("vercel-token-pass")).toEqual({
      icon: "vercel",
      name: "Vercel Token Pass",
    });
  });
});
