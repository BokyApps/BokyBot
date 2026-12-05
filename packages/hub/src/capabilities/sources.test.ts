import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientConnection } from "@bokybot/hub";
import {
  type BrainView,
  type CapabilitySelection,
  CapabilitySlot,
  newId,
  type VaultItem,
} from "@bokybot/protocol";
import { createAttachmentStore } from "../attachments/store.ts";
import { createLogger } from "../log.ts";
import type { PinnedFetch } from "../net/egress.ts";
import { createQuarantine } from "../quarantine/index.ts";
import { GROK_NO_CREDITS } from "../runtimes/grok.ts";
import type { run } from "../runtimes/scan.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import { openVault } from "../vault/index.ts";
import { createVaultItems } from "../vault-items/index.ts";
import { grokCapabilityRun, grokMediaRun } from "./grok.ts";
import type { CapabilityAdapter } from "./registry.ts";
import { createCapabilities } from "./service.ts";
import { vaultProviderFetch } from "./sources.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfQAAAAASUVORK5CYII=",
  "base64",
);
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const fakeAdapters = (): CapabilityAdapter[] =>
  CapabilitySlot.options.map((slot) => ({
    slot,
    providerMatch: (p) => p.kind === "openai-compatible",
    models: () => [`fake-${slot}`, `alternate-${slot}`],
    run: async () => ({
      status: "ok",
      output: `fake ${slot} result`,
      truncated: false,
    }),
  }));

async function setup(
  options: {
    xai?: boolean;
    providers?: boolean;
    claudeReady?: boolean;
    /** Skip the vault keys, so a slot with no source at all gets its hint. */
    keys?: boolean;
    /** OB-73: the real CLI runner answers this, as a fake `grok -p` would. */
    grokOut?: Awaited<ReturnType<typeof run>>;
    /** OB-69c: the real media runner's CLI answer, for its own failure sentences. */
    grokMediaOut?: Awaited<ReturnType<typeof run>>;
    /** OB-69d: the runtime reports two pooled accounts, one Grok and one Codex. */
    pinned?: () => boolean;
    /** OB-69d: a brain marked as pooled, for the grouped offer. */
    pooledBrains?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "boky-cap-sources-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const logger = createLogger({ level: "silent" });
  const stream = createEventStream({ storage, logger, now: () => T0 });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now: () => T0,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now: () => T0,
  });
  const vaultItems = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now: () => T0,
  });
  // biome-ignore lint/suspicious/noExplicitAny: test-only dispatch across method types
  type Dispatch = (conn: ClientConnection, params: unknown) => any;
  const vaultMethods = (vaultItems.handler.client.methods ?? {}) as Record<
    string,
    Dispatch
  >;
  const addKey = async (fields: Record<string, unknown>, key: string) => {
    const result = (await vaultMethods["vault.add"]?.(
      { identity: { userId: owner.user.id } } as unknown as ClientConnection,
      {
        type: "api_key",
        fields: { bots: "all", ...fields },
        values: { type: "api_key", key },
      },
    )) as { item: VaultItem };
    return result.item;
  };
  const withKeys = options.keys !== false;
  const tavily = withKeys
    ? await addKey(
        { name: "Research", service: "tavily", useFor: ["web_search"] },
        "tvly-secret",
      )
    : null;
  const xai =
    !withKeys || options.xai === false
      ? null
      : await addKey({ name: "Grok key", service: "xai" }, "xai-secret");
  const openai = withKeys
    ? await addKey({ name: "Office", service: "openai" }, "sk-openai-secret")
    : null;

  const brains: BrainView[] = [
    {
      id: "harness:codex:default",
      ref: { kind: "harness", runtimeId: "codex", accountId: "default" },
      label: "Codex",
      ready: true,
      models: [{ id: "gpt-6-luna", reasoning: [] }],
    },
    {
      id: "harness:grok:default",
      ref: { kind: "harness", runtimeId: "grok", accountId: "default" },
      label: "Grok",
      ready: true,
      ...(options.pooledBrains ? { pooled: true } : {}),
      models: [],
    },
    {
      id: "harness:claude-code:default",
      ref: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
      label: "Claude Code",
      ...(options.claudeReady === false
        ? { ready: false, reason: "Not signed in" }
        : { ready: true }),
      models: [],
    },
  ];
  const grokCalls: {
    accountId: string;
    pinAccountId?: string;
    query: string;
    slot: string;
  }[] = [];
  const grokMediaCalls: {
    accountId: string;
    pinAccountId?: string;
    prompt: string;
    slot: string;
  }[] = [];
  const claudeCalls: {
    accountId: string;
    pinAccountId?: string;
    query: string;
  }[] = [];
  const pinnedCalls: { url: string; headers: Record<string, string> }[] = [];
  const pinned: PinnedFetch = async (url, init) => {
    pinnedCalls.push({ url, headers: init.headers });
    if (url === "https://api.tavily.com/search")
      return Response.json({
        results: [
          {
            title: "A result",
            url: "https://example.com/a",
            content: "A snippet",
          },
        ],
      });
    if (url === "https://api.openai.com/v1/images/generations")
      return Response.json({ data: [{ b64_json: png.toString("base64") }] });
    if (url === "https://api.x.ai/v1/responses")
      return Response.json({
        output: [
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "A post says hello.",
                annotations: [
                  { type: "url_citation", url: "https://x.com/a/status/1" },
                ],
              },
            ],
          },
        ],
        citations: ["https://x.com/a/status/1"],
      });
    return new Response("unexpected host", { status: 404 });
  };
  const poolRequests: { url: string; auth: string | null; body: unknown }[] =
    [];
  const pool = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = req.method === "POST" ? await req.json() : null;
      poolRequests.push({
        url: new URL(req.url).pathname,
        auth: req.headers.get("authorization"),
        body,
      });
      return Response.json({ data: [{ b64_json: png.toString("base64") }] });
    },
  });
  cleanups.push(() => pool.stop(true));
  const secretsSeen: string[] = [];
  const capabilities = createCapabilities({
    storage,
    ownerId: owner.user.id,
    adapters: options.providers === false ? [] : fakeAdapters(),
    attachments: createAttachmentStore({
      dir,
      attachments: storage.attachments,
      now: () => T0,
    }),
    sources: {
      brains: async () => brains,
      pool: () => ({ url: pool.url.origin, accessKey: "pool-access-key" }),
      // OB-69d: a pinned pooled account's model prefix; absent means "not pooled".
      pin: async (runtimeId, accountId) =>
        options.pinned?.() &&
        ((runtimeId === "grok" && accountId === "a-grok") ||
          (runtimeId === "codex" && accountId === "a-codex"))
          ? `${runtimeId === "grok" ? "g-abc123def456" : "x-abc123def456"}`
          : null,
      poolCodexReady: async () => true,
      grokRun: options.grokOut
        ? grokCapabilityRun({
            dataDir: join(dir, "grok-capability"),
            env: {},
            detect: async () => ({
              status: "system" as const,
              path: "/usr/bin/grok",
            }),
            run: async () => options.grokOut ?? null,
          })
        : async (input) => {
            grokCalls.push({
              accountId: input.accountId,
              ...(input.pinAccountId
                ? { pinAccountId: input.pinAccountId }
                : {}),
              query: input.query,
              slot: input.slot,
            });
            return "Grok found a few posts.";
          },
      grokMediaRun:
        options.grokMediaOut !== undefined
          ? grokMediaRun({
              dataDir: join(dir, "grok-media"),
              env: {},
              detect: async () => ({
                status: "system" as const,
                path: "/usr/bin/grok",
                version: "1.0.77",
              }),
              run: async () => options.grokMediaOut ?? null,
              sessionId: () => "capability-test",
            })
          : async (input) => {
              grokMediaCalls.push({
                accountId: input.accountId,
                ...(input.pinAccountId
                  ? { pinAccountId: input.pinAccountId }
                  : {}),
                prompt: input.prompt,
                slot: input.slot,
              });
              return { bytes: new Uint8Array(png), mediaType: "image/png" };
            },
      claudeRun: async (input) => {
        claudeCalls.push({
          accountId: input.accountId,
          ...(input.pinAccountId ? { pinAccountId: input.pinAccountId } : {}),
          query: input.query,
        });
        return '[{"title":"A hit","url":"https://example.com/hit","snippet":"A snippet"}]';
      },
      vaultItems,
      fetch: pinned,
      lookup: async () => ["93.184.216.34"],
      logger: {
        addSecret: (value) => {
          secretsSeen.push(value);
          return () => {};
        },
      },
      now: () => T0,
    },
  });
  const conn = (userId = owner.user.id) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const methods = capabilities.handler.client.methods;
  const list = async (userId = owner.user.id) =>
    methods?.["capability.list"]?.(conn(userId), {});
  const set = (
    slot: CapabilitySlot,
    selection: CapabilitySelection | null,
    userId = owner.user.id,
  ) => methods?.["capability.set"]?.(conn(userId), { slot, selection });
  const runTest = (
    slot: CapabilitySlot,
    selection: CapabilitySelection,
    text: string,
    userId = owner.user.id,
  ) =>
    methods?.["capability.test"]?.(conn(userId), {
      slot,
      selection,
      input: { text },
    });
  const brain = (brainId: string, model: string): CapabilitySelection => ({
    source: { kind: "brain", brainId },
    model,
  });
  const vaultSelection = (
    itemId: string,
    model: string,
  ): CapabilitySelection => ({ source: { kind: "vault", itemId }, model });
  return {
    storage,
    owner,
    member,
    tavily,
    xai,
    openai,
    capabilities,
    list,
    set,
    runTest,
    addKey,
    brain,
    vaultSelection,
    grokCalls,
    grokMediaCalls,
    claudeCalls,
    pinnedCalls,
    poolRequests,
    secretsSeen,
    logger,
  };
}

test("a slot offers its signed-in brains, matching vault keys and providers, with labels and no secrets", async () => {
  const h = await setup();
  const listed = await h.list();
  expect(listed?.sourceOffers?.some((o) => o.source?.kind === "brain")).toBe(
    true,
  );
  expect(listed?.sourceOffers?.some((o) => o.source?.kind === "vault")).toBe(
    true,
  );
  expect(listed?.offers.some((o) => o.source?.kind === "provider")).toBe(true);
  expect(
    listed?.sourceOffers?.find(
      (o) => o.slot === "image" && o.source?.kind === "brain",
    )?.label,
  ).toContain("ChatGPT sub");
  const grokImage = listed?.sourceOffers?.find(
    (o) =>
      o.slot === "image" &&
      o.source?.kind === "brain" &&
      o.source.brainId === "harness:grok:default",
  );
  expect(grokImage?.label).toContain("SuperGrok sub");
  // OB-69c: 1.0.77 has no text-to-video tool, so Grok is never offered for video.
  expect(
    listed?.sourceOffers?.some(
      (o) =>
        o.slot === "video" &&
        o.source?.kind === "brain" &&
        o.source.brainId === "harness:grok:default",
    ),
  ).toBe(false);
  expect(
    listed?.sourceOffers?.find(
      (o) => o.slot === "x_search" && o.source?.kind === "brain",
    )?.label,
  ).toContain("SuperGrok sub");
  expect(
    listed?.sourceOffers?.find(
      (o) =>
        o.slot === "web_search" &&
        o.source?.kind === "brain" &&
        o.source.brainId === "harness:claude-code:default",
    )?.label,
  ).toContain("Claude sub");
  expect(
    listed?.sourceOffers?.some(
      (o) =>
        o.slot === "web_search" &&
        o.source?.kind === "vault" &&
        o.label?.includes("Tavily key"),
    ),
  ).toBe(true);
  const text = JSON.stringify(listed);
  expect(text).not.toContain("tvly-secret");
  expect(text).not.toContain("xai-secret");
  expect(text).not.toContain("sk-openai-secret");
  expect(text).not.toContain("pool-access-key");
  expect(
    new Set(
      [...(listed?.sourceOffers ?? []), ...(listed?.offers ?? [])].map(
        (o) => o.slot,
      ),
    ),
  ).toEqual(new Set(CapabilitySlot.options));
});

test("a slot with no source says what would enable it, in plain words, and speech names the CLI's gap", async () => {
  const h = await setup({ keys: false, providers: false });
  const listed = await h.list();
  const hints = new Map(listed?.hints?.map((hint) => [hint.slot, hint.hint]));
  expect(hints.get("stt")).toContain(
    "Speech needs an xAI API key in the vault (your Grok subscription doesn't include speech in the CLI).",
  );
  expect(hints.get("tts")).toContain("doesn't include speech in the CLI");
  // Image is served by the signed-in Grok and Codex brains, so it gets no hint.
  expect(hints.has("image")).toBe(false);
  // Video has no Grok source: 1.0.77 has no text-to-video tool.
  expect(hints.get("video")).toContain("text-to-video");
});

test("Codex image is chosen, saved and tested through the pool, and never becomes a provider", async () => {
  const h = await setup();
  const selection = h.brain("harness:codex:default", "gpt-image-2.5");
  await h.set("image", selection);
  expect(h.capabilities.selections().image).toEqual(selection);
  const result = await h.runTest("image", selection, "a red fox");
  expect(result?.ok).toBe(true);
  expect(result?.output).toBe("Image generated.");
  expect(result?.attachments?.[0]?.mediaType).toBe("image/png");
  expect(h.poolRequests[0]).toEqual({
    url: "/v1/images/generations",
    auth: "Bearer pool-access-key",
    body: {
      model: "gpt-image-2.5",
      prompt: "a red fox",
      n: 1,
      response_format: "b64_json",
    },
  });
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "generate_image",
  );
  const generated = await tool?.run(
    { text: "a blue heron" },
    {
      bot: h.owner.bot,
      userId: h.owner.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(5000),
    },
  );
  expect(generated?.status).toBe("ok");
  expect(generated?.attachments?.[0]?.mediaType).toBe("image/png");
});

test("Grok X and web search are chosen, saved and tested through the account's CLI", async () => {
  const h = await setup();
  const x = h.brain("harness:grok:default", "default");
  await h.set("x_search", x);
  const result = await h.runTest("x_search", x, "the newest launch");
  expect(result).toEqual({ ok: true, output: "Grok found a few posts." });
  expect(h.grokCalls).toEqual([
    { accountId: "default", query: "the newest launch", slot: "x_search" },
  ]);
  const web = h.brain("harness:grok:default", "default");
  await h.set("web_search", web);
  await h.runTest("web_search", web, "weather tomorrow");
  expect(h.grokCalls[1]?.slot).toBe("web_search");
});

test("OB-69c: Grok image is chosen, saved and tested through the account's CLI", async () => {
  const h = await setup();
  const selection = h.brain("harness:grok:default", "default");
  await h.set("image", selection);
  expect(h.capabilities.selections().image).toEqual(selection);
  const image = await h.runTest("image", selection, "a red fox");
  expect(image?.ok).toBe(true);
  expect(image?.output).toBe("Image generated.");
  expect(image?.attachments?.[0]?.mediaType).toBe("image/png");
  expect(h.grokMediaCalls).toEqual([
    { accountId: "default", prompt: "a red fox", slot: "image" },
  ]);
  // The bot tool writes the same attachment a Test does.
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "generate_image",
  );
  const generated = await tool?.run(
    { text: "a blue heron" },
    {
      bot: h.owner.bot,
      userId: h.owner.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(5000),
    },
  );
  expect(generated?.status).toBe("ok");
  expect(generated?.attachments?.[0]?.mediaType).toBe("image/png");
});

test("OB-73: a Grok capability Test on an account out of credits says so, never that it just failed", async () => {
  const stdout = JSON.stringify({
    type: "error",
    message:
      'Internal error: {\n  "message": "API error (status 402 Payment Required): personal-team-blocked:spending-limit: You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok.",\n  "http_status": 402\n}',
    cwd: "/tmp/x",
  });
  const h = await setup({ grokOut: { code: 1, stdout } });
  const selection = h.brain("harness:grok:default", "default");
  await h.set("x_search", selection);
  const result = await h.runTest("x_search", selection, "the newest launch");
  expect(result).toEqual({ ok: false, output: GROK_NO_CREDITS });
  expect(JSON.stringify(result)).not.toContain("personal-team-blocked");
  expect(JSON.stringify(result)).not.toContain("grok.com/?");
});

test("OB-69c: a shared bot never spends the owner's Grok subscription on an image", async () => {
  const h = await setup();
  const selection = h.brain("harness:grok:default", "default");
  await h.set("image", selection);
  const shared = h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    visibility: "shared",
    sharedWith: [h.member.user.id],
  });
  if (!shared) throw new Error("shared bot missing");
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "generate_image",
  );
  const refused = await tool?.run(
    { text: "a fox" },
    {
      bot: shared,
      userId: h.owner.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(5000),
    },
  );
  expect(refused?.status).toBe("error");
  expect(refused?.error?.message).toContain("subscription brain");
  expect(h.grokMediaCalls).toEqual([]);
});

test("OB-69c: a Grok media Test on a rate-limited account says so in one plain sentence", async () => {
  const h = await setup({
    grokMediaOut: {
      code: 0,
      stdout: JSON.stringify({
        type: "error",
        message: "API error (status 429 Too Many Requests)",
        http_status: 429,
      }),
    },
  });
  const selection = h.brain("harness:grok:default", "default");
  await h.set("image", selection);
  const result = await h.runTest("image", selection, "a fox");
  expect(result).toEqual({
    ok: false,
    output: "Grok's image limit was reached; try again later.",
  });
  expect(JSON.stringify(result)).not.toContain("Too Many Requests");
});

test("Claude Code web search is chosen, saved and tested through the account's CLI", async () => {
  const h = await setup();
  const selection = h.brain("harness:claude-code:default", "default");
  await h.set("web_search", selection);
  expect(h.capabilities.selections().web_search).toEqual(selection);
  const result = await h.runTest("web_search", selection, "the newest release");
  expect(result).toEqual({
    ok: true,
    output: "1. [A hit](https://example.com/hit)\n   A snippet",
  });
  expect(h.claudeCalls).toEqual([
    { accountId: "default", query: "the newest release" },
  ]);
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "web_search",
  );
  const found = await tool?.run(
    { text: "the newest release" },
    {
      bot: h.owner.bot,
      userId: h.owner.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(5000),
    },
  );
  expect(found?.status).toBe("ok");
  expect(found?.output).toBe(
    "1. [A hit](https://example.com/hit)\n   A snippet",
  );
});

test("a signed-out Claude Code brain is not offered and cannot be selected", async () => {
  const h = await setup({ claudeReady: false });
  const listed = await h.list();
  expect(
    listed?.sourceOffers?.some(
      (o) =>
        o.source?.kind === "brain" &&
        o.source.brainId === "harness:claude-code:default",
    ),
  ).toBe(false);
  await expect(
    h.set("web_search", h.brain("harness:claude-code:default", "default")),
  ).rejects.toThrow("not signed in");
  // The same brain can't serve X search even when it is ready.
  await expect(
    h.set("x_search", h.brain("harness:claude-code:default", "default")),
  ).rejects.toThrow("does not offer this capability");
});

test("a vault Tavily key searches only its catalogue host and the key never reaches the UI or a label", async () => {
  const h = await setup();
  const selection = h.vaultSelection(h.tavily?.id ?? "", "default");
  await h.set("web_search", selection);
  expect(h.pinnedCalls).toHaveLength(0);
  const result = await h.runTest("web_search", selection, "the news");
  expect(result).toEqual({
    ok: true,
    output: "1. [A result](https://example.com/a)\n   A snippet",
  });
  expect(h.pinnedCalls[0]?.url).toBe("https://api.tavily.com/search");
  expect(h.pinnedCalls[0]?.headers.authorization).toBe("Bearer tvly-secret");
  expect(h.secretsSeen).toContain("tvly-secret");
  expect(JSON.stringify(await h.list())).not.toContain("tvly-secret");
});

test("a vault xAI key reaches api.x.ai with its own key and returns the search text", async () => {
  const h = await setup();
  const selection = h.vaultSelection(h.xai?.id ?? "", "grok-4.7");
  await h.set("x_search", selection);
  const result = await h.runTest("x_search", selection, "what happened");
  expect(result).toEqual({
    ok: true,
    output: "A post says hello.\n\nhttps://x.com/a/status/1",
  });
  expect(h.pinnedCalls[0]?.url).toBe("https://api.x.ai/v1/responses");
  expect(h.pinnedCalls[0]?.headers.authorization).toBe("Bearer xai-secret");
  expect(h.secretsSeen).toContain("xai-secret");
});

test("a vault OpenAI key generates an image through the OpenAI adapter, with its key", async () => {
  const h = await setup();
  const selection = h.vaultSelection(h.openai?.id ?? "", "gpt-image-1.5");
  await h.set("image", selection);
  const result = await h.runTest("image", selection, "a red fox");
  expect(result?.ok).toBe(true);
  expect(result?.output).toBe("Image generated.");
  expect(result?.attachments?.[0]?.mediaType).toBe("image/png");
  expect(h.pinnedCalls[0]?.url).toBe(
    "https://api.openai.com/v1/images/generations",
  );
  expect(h.pinnedCalls[0]?.headers.authorization).toBe(
    "Bearer sk-openai-secret",
  );
});

test("a vault key restricted to some bots is refused for another of the owner's bots", async () => {
  const h = await setup();
  const restricted = await h.addKey(
    { name: "One bot", service: "tavily", bots: [h.owner.bot.id] },
    "tvly-restricted",
  );
  const selection = h.vaultSelection(restricted.id, "default");
  await h.set("web_search", selection);
  const other = h.storage.bots.create(h.owner.user.id, {
    id: newId("bot"),
    name: "Other",
    avatar: "preset:boss",
    instructions: "Be concise.",
    allowedDevices: "all",
    createdAt: T0,
    updatedAt: T0,
  });
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "web_search",
  );
  const result = await tool?.run(
    { text: "query" },
    {
      bot: other,
      userId: h.owner.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(1000),
    },
  );
  expect(result?.status).toBe("error");
  expect(result?.error?.message).toContain("vault item's list");
});

test("a pre-OB-69 provider-only selection still saves, resolves and tests", async () => {
  const h = await setup();
  const selection = {
    providerId: h.owner.provider.id,
    model: "fake-image",
  };
  await h.set("image", selection);
  expect(h.capabilities.selections().image).toEqual(selection);
  const result = await h.runTest("image", selection, "a cat");
  expect(result?.ok).toBe(true);
});

test("a shared bot cannot use the owner's subscription brain, and a member's bot cannot use the owner's vault key", async () => {
  const h = await setup();
  const shared = h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    visibility: "shared",
    sharedWith: [h.member.user.id],
  });
  if (!shared) throw new Error("shared bot missing");
  const brain = h.brain("harness:grok:default", "default");
  await h.set("x_search", brain);
  const tool = h.capabilities.tools.find((t) => t.def.spec.name === "x_search");
  const refused = await tool?.run(
    { text: "query" },
    {
      bot: shared,
      userId: h.owner.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(1000),
    },
  );
  expect(refused?.status).toBe("error");
  expect(refused?.error?.message).toContain("subscription brain");

  const vault = h.vaultSelection(h.tavily?.id ?? "", "default");
  await h.set("web_search", vault);
  const memberTool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "web_search",
  );
  const memberResult = await memberTool?.run(
    { text: "query" },
    {
      bot: h.member.bot,
      userId: h.member.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(1000),
    },
  );
  expect(memberResult?.status).toBe("error");
  expect(memberResult?.error?.code).toBe("capability_unavailable");
});

test("a vault key's transport refuses another host before it sends the key", async () => {
  const pinned: PinnedFetch = async () => Response.json({ ok: true });
  const fetch = vaultProviderFetch({
    origin: "https://api.x.ai",
    service: "xai",
    key: "xai-secret",
    fetch: pinned,
    lookup: async () => ["93.184.216.34"],
  });
  await expect(
    fetch("https://evil.example/v1/responses", { method: "POST" }),
  ).rejects.toThrow("destination was refused");
});

test("OB-69d: a pinned Codex image names that account's prefix in the proxy request; the pool's choice names none", async () => {
  const h = await setup({ pinned: () => true });
  const pinned = {
    ...h.brain("harness:codex:default", "gpt-image-2.5"),
    accountId: "a-codex",
  };
  await h.set("image", pinned);
  await h.runTest("image", pinned, "a red fox");
  expect(h.poolRequests[0]?.body).toMatchObject({
    model: "x-abc123def456/gpt-image-2.5",
  });
  const pool = h.brain("harness:codex:default", "gpt-image-2.5");
  await h.set("image", pool);
  await h.runTest("image", pool, "a blue heron");
  expect(h.poolRequests[1]?.body).toMatchObject({ model: "gpt-image-2.5" });
});

test("OB-69d: a pinned Grok search names the account the runner must use, and the pool's choice names none", async () => {
  const h = await setup({ pinned: () => true });
  const pinned = {
    ...h.brain("harness:grok:default", "default"),
    accountId: "a-grok",
  };
  await h.set("x_search", pinned);
  await h.runTest("x_search", pinned, "the newest launch");
  expect(h.grokCalls[0]).toEqual({
    accountId: "default",
    pinAccountId: "a-grok",
    query: "the newest launch",
    slot: "x_search",
  });
  const pool = h.brain("harness:grok:default", "default");
  await h.set("web_search", pool);
  await h.runTest("web_search", pool, "weather tomorrow");
  expect(h.grokCalls[1]).not.toHaveProperty("pinAccountId");
});

test("OB-69d: a pin that is not a pooled account of that runtime is refused, and a Claude search cannot be pinned", async () => {
  const h = await setup({ pinned: () => true });
  await expect(
    h.set("x_search", {
      ...h.brain("harness:grok:default", "default"),
      accountId: "a-other",
    }),
  ).rejects.toThrow("not available");
  await expect(
    h.set("web_search", {
      ...h.brain("harness:claude-code:default", "default"),
      accountId: "a-codex",
    }),
  ).rejects.toThrow("can't be pinned");
  expect(h.capabilities.selections().x_search).toBeUndefined();
});

test("OB-69d: a pooled Grok runtime is offered once, so the Account select is what names an account", async () => {
  const h = await setup({ pooledBrains: true, pinned: () => true });
  const list = (await h.list()) as {
    sourceOffers?: {
      slot: string;
      label?: string;
      available?: boolean;
      source?: { kind: string; brainId?: string };
    }[];
  };
  const grok = (list.sourceOffers ?? []).filter(
    (o) =>
      o.source?.kind === "brain" &&
      o.source.brainId?.startsWith("harness:grok:"),
  );
  expect(grok.map((o) => o.slot).sort()).toEqual([
    "image",
    "web_search",
    "x_search",
  ]);
  expect(grok.every((o) => o.label === "Grok · SuperGrok sub")).toBe(true);
  expect(grok.every((o) => o.available === true)).toBe(true);
});

test("autoWireForBrain fills unset slots for signed-in harnesses and never overwrites owner choices", async () => {
  const h = await setup({ pooledBrains: true });
  await h.capabilities.autoWireForBrain("claude-code", "default");
  expect(h.capabilities.selections().web_search).toEqual({
    source: { kind: "brain", brainId: "harness:claude-code:default" },
    model: "default",
  });
  // Existing web_search must NOT be overwritten when Grok signs in afterwards;
  // only the unset slots (x_search, image) are populated.
  await h.capabilities.autoWireForBrain("grok", "default");
  expect(h.capabilities.selections().web_search).toEqual({
    source: { kind: "brain", brainId: "harness:claude-code:default" },
    model: "default",
  });
  expect(h.capabilities.selections().x_search).toEqual({
    source: { kind: "brain", brainId: "harness:grok:default" },
    model: "default",
  });
  expect(h.capabilities.selections().image).toEqual({
    source: { kind: "brain", brainId: "harness:grok:default" },
    model: "default",
  });
});
