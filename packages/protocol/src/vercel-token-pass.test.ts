import { describe, expect, test } from "bun:test";
import { ProviderId } from "./ids.ts";
import { SubscriptionId } from "./runtimes.ts";
import {
  classifyProviderTosRisk,
  formatMeteredApiAlternatives,
  formatTosBanRiskMessage,
  TOS_BAN_RISK_ERROR_CODE,
} from "./sharing-risk.ts";
import {
  filterVercelTokenPassModels,
  isVercelAiGatewayUrl,
  isVercelTokenPassProvider,
  VERCEL_TOKEN_PASS_MODELS,
} from "./vercel-token-pass.ts";

describe("vercel-token-pass protocol helpers", () => {
  test("detects Vercel AI Gateway URLs accurately", () => {
    expect(isVercelAiGatewayUrl("https://ai-gateway.vercel.sh/v1")).toBe(true);
    expect(isVercelAiGatewayUrl("https://sub.ai-gateway.vercel.sh/v1")).toBe(
      true,
    );
    expect(isVercelAiGatewayUrl("https://openrouter.ai/api/v1")).toBe(false);
    expect(isVercelAiGatewayUrl("https://evil-ai-gateway.vercel.sh.x/v1")).toBe(
      false,
    );
    expect(isVercelAiGatewayUrl(undefined)).toBe(false);
    expect(isVercelAiGatewayUrl("not a url")).toBe(false);
  });

  test("identifies Vercel Token Pass providers only when both Vercel URL and tokenPass=true", () => {
    expect(
      isVercelTokenPassProvider({
        baseUrl: "https://ai-gateway.vercel.sh/v1",
        tokenPass: true,
      }),
    ).toBe(true);
    expect(
      isVercelTokenPassProvider({
        baseUrl: "https://ai-gateway.vercel.sh/v1",
        tokenPass: false,
      }),
    ).toBe(false);
    expect(
      isVercelTokenPassProvider({
        baseUrl: "https://ai-gateway.vercel.sh/v1",
      }),
    ).toBe(false);
    expect(
      isVercelTokenPassProvider({
        baseUrl: "https://openrouter.ai/api/v1",
        tokenPass: true,
      }),
    ).toBe(false);
  });

  test("falls back to the verified Token Pass featured allowlist when catalog lacks tags", () => {
    const allModels = [
      "anthropic/claude-opus-4.5",
      "openai/gpt-5",
      "moonshotai/kimi-k3",
      "moonshotai/kimi-k3-fast",
      "zai/glm-5.3",
      "zai/glm-5.4",
      "deepseek/deepseek-v4.1-flash",
      "amazon/ergo-1.0",
    ];
    const filtered = filterVercelTokenPassModels(allModels, [
      { id: "openai/gpt-5", tags: ["reasoning"] },
      { id: "moonshotai/kimi-k3", tags: ["open-weights"] },
    ]);
    expect(filtered).toEqual([
      "moonshotai/kimi-k3",
      "zai/glm-5.3",
      "zai/glm-5.4",
      "deepseek/deepseek-v4.1-flash",
      "amazon/ergo-1.0",
    ]);
    expect(VERCEL_TOKEN_PASS_MODELS).toHaveLength(9);
  });

  test("prefers dynamic API Token Pass markers when present on raw catalog entries", () => {
    const models = [
      "custom/dynamic-a",
      "custom/dynamic-b",
      "custom/dynamic-c",
      "zai/glm-5.3",
    ];
    const rawCatalog = [
      { id: "custom/dynamic-a", token_pass: true },
      { id: "custom/dynamic-b", tags: ["open-weights", "token-pass"] },
      { id: "custom/dynamic-c", providers: ["token-pass", "wafer"] },
      { id: "zai/glm-5.3", tags: ["open-weights"] },
    ];
    expect(filterVercelTokenPassModels(models, rawCatalog)).toEqual([
      "custom/dynamic-a",
      "custom/dynamic-b",
      "custom/dynamic-c",
    ]);
  });

  test("SubscriptionId includes vercel-token-pass and sharing-risk classifies it as subscription_api", () => {
    expect(SubscriptionId.safeParse("vercel-token-pass").success).toBe(true);
    const id = ProviderId.parse("prv_0123456789ab");
    const payg = classifyProviderTosRisk({
      id,
      name: "Vercel AI Gateway",
      auth: "api_key",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      tokenPass: false,
    });
    expect(payg).toBeNull();

    const tp = classifyProviderTosRisk({
      id,
      name: "Vercel AI Gateway",
      auth: "api_key",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      tokenPass: true,
    });
    expect(tp).toEqual({
      slot: "primary",
      brainId: `api:${id}`,
      label: "Vercel Token Pass",
      sourceKind: "subscription_api",
      providerId: id,
    });

    const customNamedTp = classifyProviderTosRisk({
      id,
      name: "Work Vercel",
      auth: "api_key",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      tokenPass: true,
    });
    expect(customNamedTp?.label).toBe("Work Vercel (Vercel Token Pass)");

    const alreadyNamedTp = classifyProviderTosRisk({
      id,
      name: "My Token Pass",
      auth: "api_key",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      tokenPass: true,
    });
    expect(alreadyNamedTp?.label).toBe("My Token Pass");

    if (!tp) throw new Error("expected Vercel Token Pass risk entry");
    const msg = formatTosBanRiskMessage({
      code: TOS_BAN_RISK_ERROR_CODE,
      trigger: "share_brain",
      sharedUserCount: 1,
      riskyBrains: [tp],
    });
    expect(msg).toContain("Vercel Token Pass");
    expect(msg).not.toContain("(Vercel AI Gateway,");
    expect(msg).toContain("turn off Token Pass on Vercel AI Gateway");
    expect(formatMeteredApiAlternatives([tp])).not.toContain(
      "Vercel AI Gateway",
    );
    expect(
      formatMeteredApiAlternatives([
        {
          slot: "primary",
          brainId: "harness:claude-code:default",
          label: "Claude Code",
          sourceKind: "harness",
          runtimeId: "claude-code",
        },
      ]),
    ).toContain("Vercel AI Gateway (pay-as-you-go)");
  });
});
