import { describe, expect, test } from "bun:test";
import {
  type ProviderAddParams,
  type ProviderId,
  type ProviderTestResult,
  type ProviderView,
  VERCEL_TOKEN_PASS_MODELS,
} from "@bokybot/protocol";
import type { z } from "zod";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { listApiBrainUsage } from "../runtimes/usage.ts";
import { createProviderService } from "./manage.ts";

const VERCEL_CATALOG = {
  object: "list",
  data: [
    {
      id: "openai/gpt-5",
      pricing: { input: "0.00000125", output: "0.00001" },
    },
    {
      id: "anthropic/claude-opus-4.5",
      pricing: { input: "0.000005", output: "0.000025" },
    },
    {
      id: "moonshotai/kimi-k3",
      pricing: { input: "0.000003", output: "0.000015" },
    },
    {
      id: "moonshotai/kimi-k3-fast",
      pricing: { input: "0.000006", output: "0.00003" },
    },
    {
      id: "zai/glm-5.3",
      pricing: { input: "0.000001", output: "0.000004" },
    },
    {
      id: "deepseek/deepseek-v4.1-flash",
      pricing: { input: "0.00000015", output: "0.0000006" },
    },
    {
      id: "amazon/ergo-1.0",
      pricing: { input: "0.000001", output: "0.000005" },
    },
  ],
};

function setup(options: {
  creditsResponse?: () => Response;
  chatHandler?: (model: string) => Response;
}) {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "Owner", "owner");
  const vaultMap = new Map<string, string>();
  let seq = 0;
  let onChangeCalls = 0;
  const probedModels: string[] = [];

  const svc = createProviderService({
    storage,
    vault: {
      put: (_u, _kind, value) => {
        const ref = `vlt_${++seq}`;
        vaultMap.set(ref, value);
        return ref;
      },
      get: (_u, ref) => vaultMap.get(ref) ?? null,
      delete: (_u, ref) => vaultMap.delete(ref),
    },
    logger: captureLogs().logger,
    lookup: async () => ["198.51.100.10"],
    now: () => 1_800_000_000_000,
    isOwner: (u) => u === owner.user.id,
    onChange: () => {
      onChangeCalls += 1;
    },
    fetch: async (url, init) => {
      const target = String(url);
      if (target.endsWith("/models")) {
        return new Response(JSON.stringify(VERCEL_CATALOG), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.endsWith("/credits")) {
        return (
          options.creditsResponse?.() ??
          new Response(
            JSON.stringify({
              balance: "0.00",
              token_pass: {
                remaining: "12.00",
                resets_at: "2027-02-01T00:00:00.000Z",
                window: {
                  limit: "4.00",
                  used: "1.00",
                  started_at: "2027-01-02T00:00:00.000Z",
                  resets_at: "2027-01-02T05:00:00.000Z",
                },
              },
              total_used: "0.00",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        );
      }
      if (target.endsWith("/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          model?: string;
        };
        const model = body.model ?? "";
        probedModels.push(model);
        if (options.chatHandler) return options.chatHandler(model);
        return new Response(
          JSON.stringify({
            id: "gen_1",
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });

  const conn = { identity: { userId: owner.user.id } } as ClientConnection;
  const methods = svc.handler.client?.methods as Record<
    string,
    (c: ClientConnection, p: unknown) => Promise<unknown>
  >;

  const call = <T>(name: string, params: unknown): Promise<T> => {
    const fn = methods[name];
    if (!fn) throw new Error(`missing RPC method: ${name}`);
    return fn(conn, params) as Promise<T>;
  };

  const add = (p: Partial<z.input<typeof ProviderAddParams>>) =>
    call<{ provider: ProviderView }>("provider.add", {
      name: "Vercel AI Gateway",
      kind: "openai-compatible",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      apiKey: "vck_test_token_pass_key_12345",
      allowPrivateHost: false,
      ...p,
    });

  const testProvider = (providerId: ProviderId) =>
    call<z.infer<typeof ProviderTestResult>>("provider.test", {
      providerId,
    });

  const update = (p: Record<string, unknown>) =>
    call<{ provider: ProviderView }>("provider.update", p);

  return {
    storage,
    owner,
    svc,
    add,
    testProvider,
    update,
    probedModels,
    onChangeCount: () => onChangeCalls,
  };
}

describe("Vercel Token Pass provider lifecycle", () => {
  test("auto-detects active Token Pass on provider.test, filters models, probes a Token Pass model, hides API pricing, and reports subscription usage", async () => {
    const h = setup({
      // Simulate a strict Token Pass-scoped key that returns 403 for non-featured models.
      chatHandler: (model) => {
        if (!VERCEL_TOKEN_PASS_MODELS.includes(model)) {
          return new Response(
            JSON.stringify({ error: { code: "no_providers_available" } }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "gen_tp",
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const { provider } = await h.add({});
    expect(provider.tokenPass).toBeUndefined();

    const tested = await h.testProvider(provider.id);
    expect(tested.ok).toBe(true);
    expect(tested.tokenPass).toBe(true);
    expect(tested.models).toEqual([
      "amazon/ergo-1.0",
      "deepseek/deepseek-v4.1-flash",
      "moonshotai/kimi-k3",
      "zai/glm-5.3",
    ]);
    // Must never include non-featured or fast models.
    expect(tested.models).not.toContain("openai/gpt-5");
    expect(tested.models).not.toContain("moonshotai/kimi-k3-fast");
    // Pricing is omitted for subscription-billed Token Pass.
    expect(tested.pricing).toBeUndefined();
    // Probe chat selected a Token Pass featured model and succeeded.
    expect(h.probedModels).toHaveLength(1);
    const probed = h.probedModels[0];
    expect(probed).toBeDefined();
    if (probed) expect(VERCEL_TOKEN_PASS_MODELS).toContain(probed);

    // Excluded from API brain usage grid.
    expect(
      listApiBrainUsage(h.storage, h.owner.user.id, 1_800_000_000_000).map(
        (b) => b.providerId,
      ),
    ).not.toContain(provider.id);

    // Reported under Subscription usage with 5-hour and Monthly bars.
    const subUsage = await h.svc.vercelTokenPassUsage([h.owner.user.id]);
    expect(subUsage).toEqual({
      id: "vercel-token-pass",
      checkedAt: 1_800_000_000_000,
      accounts: [
        {
          label: "Vercel AI Gateway",
          windows: [
            {
              name: "5-hour",
              usedPercent: 25,
              resetsAt: Date.parse("2027-01-02T05:00:00.000Z"),
            },
            {
              name: "Monthly",
              usedPercent: 40,
              resetsAt: Date.parse("2027-02-01T00:00:00.000Z"),
            },
          ],
        },
      ],
    });
  });

  test("toggling Token Pass off restores pay-as-you-go models, API usage classification, and respects opt-out on later tests", async () => {
    const h = setup({});
    const { provider } = await h.add({ tokenPass: true });
    await h.testProvider(provider.id);

    const toggledOff = await h.update({
      providerId: provider.id,
      tokenPass: false,
    });
    expect(toggledOff.provider.tokenPass).toBe(false);
    expect(toggledOff.provider.models).toContain("openai/gpt-5");
    expect(toggledOff.provider.pricing?.["openai/gpt-5"]).toEqual({
      input: 1.25,
      output: 10,
    });

    // Now classified as an API brain, not a subscription.
    expect(
      listApiBrainUsage(h.storage, h.owner.user.id, 1_800_000_000_000).map(
        (b) => b.providerId,
      ),
    ).toContain(provider.id);
    expect(await h.svc.vercelTokenPassUsage([h.owner.user.id])).toBeNull();

    // Re-running provider.test does NOT flip an explicit tokenPass=false back on.
    const retested = await h.testProvider(provider.id);
    expect(retested.ok).toBe(true);
    expect(retested.tokenPass).toBe(false);
    expect(retested.models).toContain("openai/gpt-5");

    // Toggling back ON filters models to Token Pass featured models and resets payg-only filter.
    const toggledOn = await h.update({
      providerId: provider.id,
      tokenPass: true,
    });
    expect(toggledOn.provider.tokenPass).toBe(true);
    expect(toggledOn.provider.models).toEqual([
      "amazon/ergo-1.0",
      "deepseek/deepseek-v4.1-flash",
      "moonshotai/kimi-k3",
      "zai/glm-5.3",
    ]);
    expect(toggledOn.provider.modelFilter).toEqual({
      mode: "all_except",
      ids: [],
    });
  });

  test("handles exhausted Token Pass key (remaining=0 + 403 probe) and graceful usage failure", async () => {
    let failCredits = false;
    const h = setup({
      creditsResponse: () =>
        failCredits
          ? new Response("upstream down", { status: 503 })
          : new Response(
              JSON.stringify({
                balance: "0",
                token_pass: {
                  remaining: "0",
                  resets_at: "2027-02-01T00:00:00.000Z",
                  window: null,
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
      chatHandler: () =>
        new Response(
          JSON.stringify({ error: { code: "no_providers_available" } }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
    });

    const { provider } = await h.add({});
    const tested = await h.testProvider(provider.id);
    expect(tested.ok).toBe(true);
    expect(tested.tokenPass).toBe(true);
    expect(tested.chat?.ok).toBe(false);

    failCredits = true;
    const usage = await h.svc.vercelTokenPassUsage([h.owner.user.id]);
    expect(usage).toEqual({
      id: "vercel-token-pass",
      checkedAt: 1_800_000_000_000,
      accounts: [
        {
          label: "Vercel AI Gateway",
          windows: [],
          unavailable: true,
        },
      ],
    });
  });

  test("auto-detects Token Pass-scoped API keys (403 on /v1/credits and non-featured models, 200 on featured model)", async () => {
    const probedModels: string[] = [];
    const h = setup({
      creditsResponse: () => new Response("forbidden", { status: 403 }),
      chatHandler: (model) => {
        probedModels.push(model);
        if (
          model === "amazon/ergo-1.0" ||
          model === "deepseek/deepseek-v4.1-flash" ||
          model === "moonshotai/kimi-k3" ||
          model === "zai/glm-5.3"
        ) {
          return new Response(
            JSON.stringify({
              id: "chatcmpl_tp",
              choices: [{ message: { role: "assistant", content: "ok" } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            error: { code: "forbidden", message: "Token Pass scoped key" },
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      },
    });

    const { provider } = await h.add({});
    // Seed a legacy pay-as-you-go `only` filter that partially overlaps Token Pass models
    // to verify auto-detection resets it so all featured models are enabled.
    await h.update({
      providerId: provider.id,
      modelFilter: {
        mode: "only",
        ids: ["openai/gpt-5", "zai/glm-5.3"],
      },
    });

    const tested = await h.testProvider(provider.id);
    expect(tested.ok).toBe(true);
    expect(tested.tokenPass).toBe(true);
    expect(probedModels.length).toBe(2);
    expect(tested.models).toEqual([
      "amazon/ergo-1.0",
      "deepseek/deepseek-v4.1-flash",
      "moonshotai/kimi-k3",
      "zai/glm-5.3",
    ]);
    expect(tested.modelFilter).toEqual({ mode: "all_except", ids: [] });
  });

  test("rejects tokenPass=true on non-Vercel providers", async () => {
    const h = setup({});
    await expect(
      h.add({
        name: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
        tokenPass: true,
      }),
    ).rejects.toThrow("Vercel AI Gateway");

    const { provider } = await h.add({
      name: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
    });
    await expect(
      h.update({ providerId: provider.id, tokenPass: true }),
    ).rejects.toThrow("Vercel AI Gateway");
  });
});
