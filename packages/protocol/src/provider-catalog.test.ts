import { describe, expect, test } from "bun:test";
import { ProviderAddParams, SubscriptionName } from "./index.ts";
import { PROVIDER_PRESETS } from "./provider-catalog.ts";

const KEY = "sk-test-0123456789abcdef";

describe("the provider catalog (H-46)", () => {
  test("has Sarel's list, each once, with Custom last", () => {
    const ids = PROVIDER_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of [
      "grok",
      "chatgpt",
      "opencode-go",
      "opencode-zen",
      "commandcode",
      "nanogpt",
      "openrouter",
      "vercel-ai-gateway",
      "ollama-local",
      "speaches-local",
      "ollama-cloud",
      "anthropic",
      "google",
    ]) {
      expect(ids).toContain(id);
    }
    expect(ids.at(-1)).toBe("custom");
  });

  test("Vercel AI Gateway is a one-key preset at its own address", () => {
    const preset = PROVIDER_PRESETS.find((p) => p.id === "vercel-ai-gateway");
    expect(preset).toEqual({
      id: "vercel-ai-gateway",
      label: "Vercel AI Gateway",
      description:
        "Unified API gateway for hundreds of models, or your Vercel Token Pass subscription.",
      auth: "api_key",
      kind: "openai-compatible",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      keyUrl: "https://vercel.com/dashboard/ai-gateway",
    });
  });

  test("every key or keyless preset is something provider.add accepts as it is", () => {
    for (const p of PROVIDER_PRESETS) {
      if (p.auth === "subscription") continue;
      const params = {
        name: p.label,
        kind: p.kind,
        ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
        ...(p.auth === "api_key" ? { apiKey: KEY } : {}),
        ...(p.privateHost ? { allowPrivateHost: true } : {}),
      };
      if (p.id === "custom") {
        // The user types the address.
        expect(p.baseUrlEditable).toBe(true);
        expect(p.baseUrl).toBeUndefined();
        continue;
      }
      expect({
        id: p.id,
        ok: ProviderAddParams.safeParse(params).success,
      }).toEqual({ id: p.id, ok: true });
    }
  });

  test("addresses beyond your own network are HTTPS, and only a local one asks for the private-network confirmation", () => {
    for (const p of PROVIDER_PRESETS) {
      if (!p.baseUrl) continue;
      const url = new URL(p.baseUrl);
      if (p.privateHost) expect(p.baseUrlEditable).toBe(true);
      else
        expect({ id: p.id, protocol: url.protocol }).toEqual({
          id: p.id,
          protocol: "https:",
        });
    }
  });

  test("a sign-in preset names a subscription the Hub knows", () => {
    const subs = PROVIDER_PRESETS.filter((p) => p.auth === "subscription");
    expect(subs.map((p) => p.subscription).sort()).toEqual(["openai", "xai"]);
    for (const p of subs) {
      expect(SubscriptionName.safeParse(p.subscription).success).toBe(true);
    }
  });

  test("the local speech-to-text preset is keyless, private and editable (voice dictation)", () => {
    const local = PROVIDER_PRESETS.find((p) => p.id === "speaches-local");
    expect(local).toMatchObject({
      auth: "none",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      baseUrlEditable: true,
      privateHost: true,
    });
    expect(local?.label).toContain("Private");
    expect(local?.note).toContain("unload");
    expect(
      ProviderAddParams.safeParse({
        name: local?.label,
        kind: local?.kind,
        baseUrl: local?.baseUrl,
        allowPrivateHost: true,
      }).success,
    ).toBe(true);
  });
});
