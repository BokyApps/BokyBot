/**
 * OB-78a/OB-78b at the capability boundary: a built-in recipe is offered under a vault key
 * whose service it belongs to, `capability.set`/`capability.test` run it, and a recipe's
 * untied host is a shown-but-not-approved offer whose run reads no key.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientConnection } from "@bokybot/hub";
import {
  type CapabilitySourcesOptions,
  createAttachmentStore,
  createCapabilities,
  loadBuiltinRecipes,
  type PinnedFetch,
  type RecipeEntry,
  runRecipe,
  validateRecipe,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type CapabilitySelection,
  type CapabilitySource,
  newId,
  type VaultItem,
} from "@bokybot/protocol";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfQAAAAASUVORK5CYII=",
  "base64",
);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const nanogpt: VaultItem = {
  id: "vlt_0123456789abcdefghjkmnpqrs",
  type: "api_key",
  name: "Nano-GPT",
  service: "nanogpt",
  hosts: ["nano-gpt.com"],
  bots: "all",
  status: "active",
  source: "settings",
  createdAt: 1,
  updatedAt: 1,
};

function untiedRecipe(): RecipeEntry {
  return entryFrom({
    format: "bokybot.recipe/1",
    name: "Untied images",
    service: "nanogpt",
    slot: "image",
    hosts: ["api.untied.test"],
    auth: { kind: "bearer" },
    models: { default: "m", static: ["m"] },
    request: {
      method: "POST",
      path: "/images",
      encoding: "json",
      body: { prompt: "{{prompt}}" },
    },
    response: { image_base64: "$.data[0].b64_json" },
  });
}

function entryFrom(raw: unknown, id = "untied-images"): RecipeEntry {
  const checked = validateRecipe(raw);
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  return { id, recipe: checked.recipe };
}

function customRecipe(host: string): RecipeEntry {
  return entryFrom(
    {
      format: "bokybot.recipe/1",
      name: "Custom images",
      service: "custom",
      slot: "image",
      hosts: [host],
      auth: { kind: "bearer" },
      models: { default: "m", static: ["m"] },
      request: {
        method: "POST",
        path: "/images",
        encoding: "json",
        body: { prompt: "{{prompt}}" },
      },
      response: { image_base64: "$.data[0].b64_json" },
    },
    "custom-images",
  );
}

function setup(
  options: { service?: string; hosts?: string[]; entries?: RecipeEntry[] } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "boky-recipes-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const item: VaultItem = {
    ...nanogpt,
    ...(options.service ? { service: options.service } : {}),
    ...(options.hosts ? { hosts: options.hosts } : {}),
  };
  const resolved = { item, values: { type: "api_key", key: "nano-secret" } };
  let reads = 0;
  let binds = 0;
  const vaultItems = {
    list: () => [item],
    resolveForOwner: () => {
      reads += 1;
      return resolved;
    },
    resolveForBot: () => {
      reads += 1;
      return resolved;
    },
    bindHost: () => {
      binds += 1;
      return true;
    },
  };
  const sent: { url: string; headers: Record<string, string> }[] = [];
  const fetchFn: PinnedFetch = async (url, init) => {
    sent.push({ url, headers: init.headers });
    return Response.json({ data: [{ b64_json: png.toString("base64") }] });
  };
  const capabilities = createCapabilities({
    storage,
    ownerId: owner.user.id,
    adapters: [],
    attachments: createAttachmentStore({
      dir,
      attachments: storage.attachments,
      now: () => 1,
    }),
    sources: {
      vaultItems: vaultItems as unknown as NonNullable<
        CapabilitySourcesOptions["vaultItems"]
      >,
      recipes: options.entries ?? loadBuiltinRecipes().recipes,
      fetch: fetchFn,
      lookup: async () => ["93.184.216.34"],
      logger: { addSecret: () => () => {} },
      now: () => 1,
    },
  });
  const conn = () =>
    ({ identity: { userId: owner.user.id } }) as unknown as ClientConnection;
  const methods = capabilities.handler.client.methods;
  return {
    storage,
    owner,
    item,
    capabilities,
    conn,
    methods,
    sent,
    reads: () => reads,
    binds: () => binds,
  };
}

const selection = (
  itemId: string,
  model = "gpt-image-1.5",
): CapabilitySelection => ({
  source: { kind: "recipe", recipeId: "nanogpt-images", vaultItemId: itemId },
  model,
});

test("a NanoGPT vault key is offered for image generation with its built-in recipe", async () => {
  const h = setup();
  const listed = await h.methods?.["capability.list"]?.(h.conn(), {});
  const offer = listed?.sourceOffers?.find(
    (o) =>
      o.source?.kind === "recipe" &&
      (o.source as Extract<CapabilitySource, { kind: "recipe" }>).recipeId ===
        "nanogpt-images",
  );
  expect(offer?.slot).toBe("image");
  expect(offer?.label).toBe("NanoGPT images");
  expect(offer?.models).toContain("gpt-image-1.5");
  expect(offer?.available).not.toBe(false);
  expect(JSON.stringify(listed)).not.toContain("nano-secret");
});

test("OB-78d: capability.list names each active API key with its service for the grouped select", async () => {
  const h = setup();
  const listed = await h.methods?.["capability.list"]?.(h.conn(), {});
  expect(listed?.vaultKeys).toEqual([
    {
      itemId: h.item.id,
      label: 'NanoGPT key "Nano-GPT"',
      serviceName: "NanoGPT",
      service: "nanogpt",
    },
  ]);
  expect(JSON.stringify(listed?.vaultKeys)).not.toContain("nano-secret");
});

test("OB-78d: a custom key uses its own name in the setup sentence", async () => {
  const h = setup({
    service: "custom",
    hosts: ["api.custom.test"],
    entries: [],
  });
  const listed = await h.methods?.["capability.list"]?.(h.conn(), {});
  expect(listed?.vaultKeys?.[0]).toEqual({
    itemId: h.item.id,
    label: 'Other key "Nano-GPT"',
    serviceName: "Nano-GPT",
    service: "custom",
  });
});

test("a recipe Test runs through the engine and returns the generated image as an attachment", async () => {
  const h = setup();
  const result = await h.methods?.["capability.test"]?.(h.conn(), {
    slot: "image",
    selection: selection(h.item.id),
    input: { text: "A red apple" },
  });
  expect(result?.ok).toBe(true);
  expect(result?.output).toBe("Image generated.");
  expect(result?.attachments).toHaveLength(1);
  expect(result?.attachments?.[0]?.mediaType).toBe("image/png");
  expect(h.sent[0]?.url).toBe("https://nano-gpt.com/api/v1/images/generations");
  expect(h.sent[0]?.headers.authorization).toBe("Bearer nano-secret");
  expect(JSON.stringify(result)).not.toContain("nano-secret");
});

test("a capability tool runs the selected recipe and stores its media", async () => {
  const h = setup();
  await h.methods?.["capability.set"]?.(h.conn(), {
    slot: "image",
    selection: selection(h.item.id),
  });
  const tool = h.capabilities.tools.find(
    (t) => t.def.spec.name === "generate_image",
  );
  const result = await tool?.run(
    { text: "A red apple" },
    {
      userId: h.owner.user.id,
      bot: h.owner.bot,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(5000),
    },
  );
  expect(result?.status).toBe("ok");
  expect(result?.attachments).toHaveLength(1);
  expect(result?.output).toBe("Image generated.");
});

test("a recipe whose hosts are not tied to the key is offered as needing approval and reads no key", async () => {
  const h = setup({ entries: [untiedRecipe()] });
  const listed = await h.methods?.["capability.list"]?.(h.conn(), {});
  const offer = listed?.sourceOffers?.find((o) => o.source?.kind === "recipe");
  expect(offer?.needsApproval).toBe(true);
  expect(offer?.available).toBe(false);
  expect(offer?.note).toContain("needs your OK");
  await expect(
    h.methods?.["capability.test"]?.(h.conn(), {
      slot: "image",
      selection: {
        source: {
          kind: "recipe",
          recipeId: "untied-images",
          vaultItemId: h.item.id,
        },
        model: "m",
      },
      input: { text: "A red apple" },
    }),
  ).rejects.toThrow("needs your OK");
  expect(h.reads()).toBe(0);
  expect(h.sent).toEqual([]);
});

test("a recipe belongs only to a key of its service; a custom recipe needs matching hosts", async () => {
  const h = setup({ service: "openai", hosts: ["api.openai.com"] });
  const listed = await h.methods?.["capability.list"]?.(h.conn(), {});
  expect(
    listed?.sourceOffers?.some(
      (o) =>
        o.source?.kind === "recipe" &&
        (o.source as Extract<CapabilitySource, { kind: "recipe" }>).recipeId ===
          "nanogpt-images",
    ),
  ).toBe(false);
  expect(
    listed?.sourceOffers?.some(
      (o) =>
        o.source?.kind === "recipe" &&
        (o.source as Extract<CapabilitySource, { kind: "recipe" }>).recipeId ===
          "openai-images",
    ),
  ).toBe(true);

  const custom = setup({
    service: "custom",
    hosts: ["api.custom.test"],
    entries: [customRecipe("api.custom.test")],
  });
  expect(
    (
      await custom.methods?.["capability.list"]?.(custom.conn(), {})
    )?.sourceOffers?.some((o) => o.source?.kind === "recipe"),
  ).toBe(true);
  const elsewhere = setup({
    service: "custom",
    hosts: ["api.custom.test"],
    entries: [customRecipe("api.other.test")],
  });
  expect(
    (
      await elsewhere.methods?.["capability.list"]?.(elsewhere.conn(), {})
    )?.sourceOffers?.some((o) => o.source?.kind === "recipe"),
  ).toBe(false);
});

test("the engine refuses an untied host even when called directly", async () => {
  const entry = untiedRecipe();
  const result = await runRecipe(
    entry.recipe,
    { text: "hello" },
    {
      key: "nano-secret",
      tiedHosts: ["nano-gpt.com"],
      model: "m",
      slot: "image",
      signal: AbortSignal.timeout(1000),
      fetch: async () => {
        throw new Error("the key must not be sent");
      },
      lookup: async () => ["93.184.216.34"],
    },
  );
  expect(result.status).toBe("error");
  expect(result.error?.code).toBe("recipe_needs_approval");
  expect(JSON.stringify(result)).not.toContain("nano-secret");
});
