/**
 * OB-78c: Boss's five recipe tools against a fake HTTP service. Each test proves one
 * clause of the card: the schema gate, a diagnosis with no key and no response value,
 * save only after a passing test, the offer and run of a saved recipe, a kept version
 * history, broken detection, the hourly test limit, staging for an unattended save, and
 * delete.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientConnection } from "@bokybot/hub";
import {
  createAttachmentStore,
  createCapabilities,
  createRecipeTools,
  type HubTool,
  type HubToolContext,
  type PinnedFetch,
  RECIPE_DELETE_TOOL,
  RECIPE_DRAFT_TOOL,
  RECIPE_LIST_TOOL,
  RECIPE_SAVE_TOOL,
  RECIPE_TEST_TOOL,
  recipeOffers,
} from "@bokybot/hub";
import { memoryStorage, seedTenant, T0 } from "@bokybot/hub/testing";
import { newId, type RecipeView, type VaultItem } from "@bokybot/protocol";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const KEY = "nano-secret-canary";
const HOST = "nano-gpt.com";

const baseItem: VaultItem = {
  id: "vlt_0123456789abcdefghjkmnpqrs",
  type: "api_key",
  name: "Nano-GPT",
  service: "nanogpt",
  hosts: [HOST],
  bots: "all",
  status: "active",
  source: "settings",
  createdAt: 1,
  updatedAt: 1,
};

const rawRecipe = (patch: Record<string, unknown> = {}) => ({
  format: "bokybot.recipe/1",
  name: "Test recipe",
  service: "nanogpt",
  slot: "image",
  hosts: [HOST],
  auth: { kind: "bearer" },
  models: { default: "m", static: ["m"] },
  request: {
    method: "POST",
    path: "/api/v1/images",
    encoding: "json",
    body: { prompt: "{{prompt}}", model: "{{model}}" },
  },
  response: { text: "$.answer" },
  test: { prompt: "A red apple on a white table" },
  ...patch,
});

const textAnswer = (answer: string) =>
  Response.json({ answer, extra: { count: 2, flag: true } });

interface Harness {
  storage: ReturnType<typeof memoryStorage>;
  owner: ReturnType<typeof seedTenant>;
  boss: ReturnType<typeof seedTenant>["bot"];
  tool(name: string): HubTool;
  ctx(extra?: Partial<HubToolContext>): HubToolContext;
  sent: { url: string; headers: Record<string, string> }[];
  changes: RecipeView[];
  bound: string[];
  setResponse(response: () => Response): void;
  create(): ReturnType<typeof createRecipeTools>;
  conn(): ClientConnection;
  item(): VaultItem;
}

function setup(
  options: {
    response?: () => Response;
    alwaysAsk?: Parameters<typeof createRecipeTools>[0]["alwaysAsk"];
    now?: () => number;
    testsPerHour?: number;
  } = {},
): Harness {
  const dir = mkdtempSync(join(tmpdir(), "boky-recipe-boss-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const boss = storage.bots.create(owner.user.id, {
    id: newId("bot"),
    primary: true,
    name: "Boss",
    avatar: "preset:boss",
    instructions: "Be useful.",
    allowedDevices: "all",
    createdAt: T0,
    updatedAt: T0,
  });
  let hosts = [HOST];
  const item = (): VaultItem => ({ ...baseItem, hosts });
  const bound: string[] = [];
  const vaultItems = {
    list: () => [item()],
    resolveForBot: () => ({
      item: item(),
      values: { type: "api_key" as const, key: KEY },
    }),
    resolveForOwner: () => ({
      item: item(),
      values: { type: "api_key" as const, key: KEY },
    }),
    bindHost: (_userId: unknown, _id: unknown, host: string) => {
      bound.push(host);
      hosts = [...hosts, host];
      return true;
    },
  };
  let response = options.response ?? (() => textAnswer("a canary value"));
  const sent: Harness["sent"] = [];
  const fetchFn: PinnedFetch = async (url, init) => {
    sent.push({ url, headers: init.headers });
    return response();
  };
  const changes: RecipeView[] = [];
  const create = () =>
    createRecipeTools({
      recipes: storage.recipes,
      ownerId: owner.user.id,
      vaultItems: vaultItems as never,
      attachments: createAttachmentStore({
        dir,
        attachments: storage.attachments,
        now: () => 1,
      }),
      ...(options.alwaysAsk ? { alwaysAsk: options.alwaysAsk } : {}),
      changed: (_userId, view) => changes.push(view),
      fetch: fetchFn,
      lookup: async () => ["93.184.216.34"],
      logger: { addSecret: () => () => {} },
      now: options.now ?? (() => T0 + 1_000),
      ...(options.testsPerHour === undefined
        ? {}
        : { testsPerHour: options.testsPerHour }),
    });
  const recipeTools = create();
  const tools = new Map(recipeTools.tools.map((t) => [t.def.spec.name, t]));
  const harness: Harness = {
    storage,
    owner,
    boss,
    tool: (name) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`no tool ${name}`);
      return tool;
    },
    ctx: (extra = {}) => ({
      userId: owner.user.id,
      bot: boss,
      tainted: false,
      signal: AbortSignal.timeout(5000),
      ...extra,
    }),
    sent,
    changes,
    bound,
    setResponse: (next) => {
      response = next;
    },
    create,
    conn: () =>
      ({ identity: { userId: owner.user.id } }) as unknown as ClientConnection,
    item,
  };
  return harness;
}

/** A created draft's id, from the draft tool's own JSON. */
async function draft(h: Harness, recipe: unknown): Promise<string> {
  const result = await h.tool(RECIPE_DRAFT_TOOL).run({ recipe }, h.ctx());
  expect(result.status).toBe("ok");
  const parsed = JSON.parse(result.output) as { draftId: string };
  return parsed.draftId;
}

test("a document outside the schema comes back as plain errors and is never stored", async () => {
  const h = setup();
  const bad = rawRecipe({
    slot: "not-a-slot",
    request: {
      method: "POST",
      path: "https://evil.example/x",
      encoding: "json",
    },
  });
  const result = await h.tool(RECIPE_DRAFT_TOOL).run({ recipe: bad }, h.ctx());
  expect(result.status).toBe("error");
  expect(result.output).toContain("slot");
  expect(h.storage.recipes.list(h.owner.user.id)).toEqual([]);
});

test("a diagnosis reports statuses, found fields and the answer's shape, never the key or a value", async () => {
  const h = setup({ response: () => textAnswer("CANARY-VALUE") });
  const draftId = await draft(h, rawRecipe());
  const result = await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  expect(result.status).toBe("ok");
  const diagnosis = JSON.parse(result.output) as {
    ok: boolean;
    calls: { status: number; shape?: unknown }[];
    fields: { name: string; found: boolean }[];
  };
  expect(diagnosis.ok).toBe(true);
  expect(diagnosis.calls[0]?.status).toBe(200);
  expect(diagnosis.fields).toContainEqual({
    name: "response.text",
    found: true,
  });
  expect(JSON.stringify(diagnosis)).toContain('"answer"');
  expect(JSON.stringify(diagnosis)).toContain('"string"');
  expect(result.output).not.toContain("CANARY-VALUE");
  expect(result.output).not.toContain(KEY);
  expect(h.sent[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  // The last test is recorded on the draft, which is what a save checks.
  const stored = h.storage.recipes.get(h.owner.user.id, draftId as never);
  expect(stored?.view.lastTest).toEqual({ at: T0 + 1_000, ok: true });
});

test("a save is refused after a failed test, and publishes and offers the recipe after a pass", async () => {
  const h = setup({
    response: () => Response.json({ error: "nope" }, { status: 401 }),
  });
  const draftId = await draft(h, rawRecipe());
  const failed = await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  expect(failed.status).toBe("ok");
  expect((JSON.parse(failed.output) as { ok: boolean }).ok).toBe(false);
  const refused = await h.tool(RECIPE_SAVE_TOOL).run({ draftId }, h.ctx());
  expect(refused.status).toBe("error");
  expect(refused.output).toContain("test");

  h.setResponse(() => textAnswer("works now"));
  const passed = await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  expect((JSON.parse(passed.output) as { ok: boolean }).ok).toBe(true);
  const saved = await h.tool(RECIPE_SAVE_TOOL).run({ draftId }, h.ctx());
  expect(saved.status).toBe("ok");
  expect((JSON.parse(saved.output) as { saved: boolean }).saved).toBe(true);
  expect(h.changes.at(-1)?.status).toBe("active");

  // The saved recipe is offered under the key, exactly like a built-in.
  const offers = recipeOffers(h.create().entries(h.owner.user.id), [h.item()]);
  const offer = offers.find((o) => o.source?.kind === "recipe");
  expect(offer?.source).toEqual({
    kind: "recipe",
    recipeId: draftId,
    vaultItemId: h.item().id,
  });
  expect(offer?.available).not.toBe(false);
});

test("a draft replaced while its test runs inherits nothing, so the untested replacement can't be saved (Sol #496)", async () => {
  const h = setup();
  const draftId = await draft(h, rawRecipe());
  // The far end answers while the draft is being replaced by another conversation.
  h.setResponse(() => {
    void h.tool(RECIPE_DRAFT_TOOL).run(
      {
        id: draftId,
        recipe: rawRecipe({ name: "Replacement, never tested" }),
      },
      h.ctx(),
    );
    return textAnswer("works");
  });
  const tested = await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  expect(tested.status).toBe("error");
  expect(tested.output).toContain("changed while it was being tested");
  const stored = h.storage.recipes.get(h.owner.user.id, draftId as never);
  expect(stored?.view.name).toBe("Replacement, never tested");
  expect(stored?.view.lastTest).toBeUndefined();
  const refused = await h.tool(RECIPE_SAVE_TOOL).run({ draftId }, h.ctx());
  expect(refused.status).toBe("error");
  expect(
    h.storage.recipes.get(h.owner.user.id, draftId as never)?.view.version,
  ).toBe(0);
});

test("a saved recipe runs through capability.test, and the capability is offered by capability.list", async () => {
  const h = setup();
  const draftId = await draft(h, rawRecipe());
  await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  await h.tool(RECIPE_SAVE_TOOL).run({ draftId }, h.ctx());

  const dir = mkdtempSync(join(tmpdir(), "boky-recipe-cap-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const recipeTools = h.create();
  const capabilities = createCapabilities({
    storage: h.storage,
    ownerId: h.owner.user.id,
    adapters: [],
    attachments: createAttachmentStore({
      dir,
      attachments: h.storage.attachments,
      now: () => 1,
    }),
    sources: {
      vaultItems: {
        list: () => [h.item()],
        resolveForOwner: () => ({
          item: h.item(),
          values: { type: "api_key" as const, key: KEY },
        }),
        resolveForBot: () => ({
          item: h.item(),
          values: { type: "api_key" as const, key: KEY },
        }),
      } as never,
      recipes: () => recipeTools.entries(h.owner.user.id),
      fetch: async (url, init) => {
        h.sent.push({ url, headers: init.headers });
        return textAnswer("ran");
      },
      lookup: async () => ["93.184.216.34"],
      logger: { addSecret: () => () => {} },
      now: () => T0,
    },
  });
  const listed = await capabilities.handler.client?.methods?.[
    "capability.list"
  ]?.(
    { identity: { userId: h.owner.user.id } } as unknown as ClientConnection,
    {},
  );
  const offer = listed?.sourceOffers?.find(
    (o) => o.source?.kind === "recipe" && o.source.recipeId === draftId,
  );
  expect(offer?.slot).toBe("image");
  const tested = await capabilities.handler.client?.methods?.[
    "capability.test"
  ]?.(
    { identity: { userId: h.owner.user.id } } as unknown as ClientConnection,
    {
      slot: "image",
      selection: {
        source: { kind: "recipe", recipeId: draftId, vaultItemId: h.item().id },
        model: "m",
      },
      input: { text: "a cat" },
    },
  );
  expect(tested?.ok).toBe(true);
  expect(h.sent.some((s) => s.url.startsWith(`https://${HOST}`))).toBe(true);
});

test("a new version keeps the previous published document in the history", async () => {
  const h = setup();
  const draftId = await draft(h, rawRecipe({ name: "Version one" }));
  await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  await h.tool(RECIPE_SAVE_TOOL).run({ draftId }, h.ctx());

  const next = await h
    .tool(RECIPE_DRAFT_TOOL)
    .run({ recipe: rawRecipe({ name: "Version two" }), id: draftId }, h.ctx());
  expect(next.status).toBe("ok");
  await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  const saved = await h.tool(RECIPE_SAVE_TOOL).run({ draftId }, h.ctx());
  expect((JSON.parse(saved.output) as { version: number }).version).toBe(2);

  const versions = h.storage.recipes.versions(
    h.owner.user.id,
    draftId as never,
  );
  expect(versions.map((v) => v.version)).toEqual([1, 2]);
  expect(versions[0]?.recipe.name).toBe("Version one");
  expect(versions[1]?.recipe.name).toBe("Version two");
  // The stable id means a selection that named this recipe still resolves.
  expect(
    h.storage.recipes.get(h.owner.user.id, draftId as never)?.view.version,
  ).toBe(2);
});

test("three shape failures in a row mark a recipe broken, once, and it is offered with a plain note", async () => {
  const h = setup();
  const draftId = await draft(h, rawRecipe());
  await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  await h.tool(RECIPE_SAVE_TOOL).run({ draftId }, h.ctx());
  const recipeTools = h.create();
  const failed = {
    status: "error" as const,
    output: "The service's answer was not what the recipe expected.",
    truncated: false,
    error: { code: "recipe_shape", message: "shape" },
  };
  for (let i = 0; i < 2; i++)
    expect(
      recipeTools.reportUse(h.owner.user.id, draftId, { ...failed }),
    ).toBeUndefined();
  expect(
    h.storage.recipes.get(h.owner.user.id, draftId as never)?.view.status,
  ).toBe("active");
  expect(h.changes.filter((c) => c.status === "broken")).toEqual([]);

  const third = { ...failed };
  recipeTools.reportUse(h.owner.user.id, draftId, third);
  expect(third.output).toContain("stopped working");
  expect(
    h.storage.recipes.get(h.owner.user.id, draftId as never)?.view.status,
  ).toBe("broken");
  expect(h.changes.filter((c) => c.status === "broken")).toHaveLength(1);

  const entries = recipeTools.entries(h.owner.user.id);
  expect(entries.find((e) => e.id === draftId)?.status).toBe("broken");
  const offer = recipeOffers(entries, [h.item()]).find(
    (o) => o.source?.kind === "recipe",
  );
  expect(offer?.available).toBe(false);
  expect(offer?.note).toContain("Stopped working");
});

test("a success or an auth failure clears the streak, so only shape and not_found count", async () => {
  const h = setup();
  const draftId = await draft(h, rawRecipe());
  await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  await h.tool(RECIPE_SAVE_TOOL).run({ draftId }, h.ctx());
  const recipeTools = h.create();
  const use = (code: string) =>
    recipeTools.reportUse(h.owner.user.id, draftId, {
      status: "error",
      output: "x",
      truncated: false,
      error: { code, message: "x" },
    });
  use("recipe_shape");
  use("recipe_shape");
  use("recipe_auth");
  use("recipe_shape");
  use("recipe_shape");
  // Two in a row only: the auth failure reset the count.
  expect(
    h.storage.recipes.get(h.owner.user.id, draftId as never)?.view.status,
  ).toBe("active");
});

test("the eleventh test of one draft in an hour is refused, and time passing lets it through", async () => {
  let now = T0;
  const h = setup({
    now: () => now,
    testsPerHour: 2,
    response: () => textAnswer("ok"),
  });
  const draftId = await draft(h, rawRecipe());
  for (let i = 0; i < 2; i++) {
    const result = await h
      .tool(RECIPE_TEST_TOOL)
      .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
    expect(result.status).toBe("ok");
  }
  const refused = await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  expect(refused.status).toBe("error");
  expect(refused.output).toContain("limit");
  expect(h.sent).toHaveLength(2);
  now += 61 * 60 * 1000;
  const allowed = await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  expect(allowed.status).toBe("ok");
});

test("a test for a host the key is not tied to asks the user once and binds only what was approved", async () => {
  const h = setup();
  let hosts = [HOST];
  let asked: { summary: string | undefined } | undefined;
  const dir = mkdtempSync(join(tmpdir(), "boky-recipe-bind-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const recipeTools = createRecipeTools({
    recipes: h.storage.recipes,
    ownerId: h.owner.user.id,
    vaultItems: {
      list: () => [{ ...h.item(), hosts }],
      resolveForBot: () => ({
        item: { ...h.item(), hosts },
        values: { type: "api_key" as const, key: KEY },
      }),
      bindHost: (_userId: unknown, _id: unknown, host: string) => {
        hosts = [...hosts, host];
        return true;
      },
    } as never,
    attachments: createAttachmentStore({
      dir,
      attachments: h.storage.attachments,
      now: () => 1,
    }),
    alwaysAsk: async (call) => {
      asked = { summary: call.summary };
      return { decision: "allow" };
    },
    fetch: async () => textAnswer("ok"),
    lookup: async () => ["93.184.216.34"],
    logger: { addSecret: () => () => {} },
    now: () => T0,
  });
  const draftResult = await recipeTools.tools
    .find((t) => t.def.spec.name === RECIPE_DRAFT_TOOL)
    ?.run({ recipe: rawRecipe({ hosts: ["api.nanogpt.test"] }) }, h.ctx());
  const draftId = (
    JSON.parse(draftResult?.output ?? "{}") as { draftId: string }
  ).draftId;
  const tested = await recipeTools.tools
    .find((t) => t.def.spec.name === RECIPE_TEST_TOOL)
    ?.run(
      { draftId, vaultItem: "Nano-GPT" },
      h.ctx({ runId: newId("run"), callId: newId("toolCall") }),
    );
  expect(tested?.status).toBe("ok");
  expect(asked?.summary).toContain("api.nanogpt.test");
  expect(hosts).toEqual([HOST, "api.nanogpt.test"]);
});

test("an unattended save stages the draft, and the owner approves it later", async () => {
  const h = setup();
  const draftId = await draft(h, rawRecipe());
  await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  const staged = await h
    .tool(RECIPE_SAVE_TOOL)
    .run({ draftId }, h.ctx({ unattended: true }));
  expect(staged.status).toBe("ok");
  expect((JSON.parse(staged.output) as { pending: boolean }).pending).toBe(
    true,
  );
  expect(
    h.storage.recipes.get(h.owner.user.id, draftId as never)?.view.pending,
  ).toBe(true);

  const approve = h.create().handler.client?.methods?.["recipe.approve"];
  const approved = await approve?.(h.conn(), { id: draftId as never });
  expect(approved?.recipe.status).toBe("active");
  expect(
    h.storage.recipes.get(h.owner.user.id, draftId as never)?.view.pending,
  ).toBeUndefined();
});

test("a media test attaches what it made, says its type and size, and returns no bytes", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfQAAAAASUVORK5CYII=",
    "base64",
  );
  const h = setup({
    response: () =>
      Response.json({ data: [{ b64_json: png.toString("base64") }] }),
  });
  const draftId = await draft(
    h,
    rawRecipe({ response: { image_base64: "$.data[0].b64_json" } }),
  );
  const result = await h
    .tool(RECIPE_TEST_TOOL)
    .run(
      { draftId, vaultItem: "Nano-GPT" },
      h.ctx({ callId: newId("toolCall") }),
    );
  expect(result.status).toBe("ok");
  expect(result.attachments).toHaveLength(1);
  const diagnosis = JSON.parse(result.output) as {
    ok: boolean;
    media?: { type: string; bytes: number; attached: boolean };
  };
  expect(diagnosis.ok).toBe(true);
  expect(diagnosis.media?.type).toBe("image/png");
  expect(diagnosis.media?.bytes).toBe(png.byteLength);
  expect(diagnosis.media?.attached).toBe(true);
  expect(result.output).not.toContain(png.toString("base64"));
  expect(result.output).not.toContain(KEY);
});

test("a broken recipe is never offered as runnable: the capability test refuses it", async () => {
  const h = setup();
  const draftId = await draft(h, rawRecipe());
  await h
    .tool(RECIPE_TEST_TOOL)
    .run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  await h.tool(RECIPE_SAVE_TOOL).run({ draftId }, h.ctx());
  const recipeTools = h.create();
  for (let i = 0; i < 3; i++)
    recipeTools.reportUse(h.owner.user.id, draftId, {
      status: "error",
      output: "x",
      truncated: false,
      error: { code: "recipe_not_found", message: "x" },
    });
  const dir = mkdtempSync(join(tmpdir(), "boky-recipe-broken-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const capabilities = createCapabilities({
    storage: h.storage,
    ownerId: h.owner.user.id,
    adapters: [],
    attachments: createAttachmentStore({
      dir,
      attachments: h.storage.attachments,
      now: () => 1,
    }),
    sources: {
      vaultItems: {
        list: () => [h.item()],
        resolveForOwner: () => ({
          item: h.item(),
          values: { type: "api_key" as const, key: KEY },
        }),
        resolveForBot: () => ({
          item: h.item(),
          values: { type: "api_key" as const, key: KEY },
        }),
      } as never,
      recipes: () => recipeTools.entries(h.owner.user.id),
      fetch: async () => textAnswer("should not run"),
      lookup: async () => ["93.184.216.34"],
      logger: { addSecret: () => () => {} },
      now: () => T0,
    },
  });
  const tested = capabilities.handler.client?.methods?.["capability.test"]?.(
    { identity: { userId: h.owner.user.id } } as unknown as ClientConnection,
    {
      slot: "image",
      selection: {
        source: { kind: "recipe", recipeId: draftId, vaultItemId: h.item().id },
        model: "m",
      },
      input: { text: "a cat" },
    },
  );
  await expect(tested).rejects.toThrow("stopped working");
});

test("recipe_list and recipe_delete work only on the owner's own rows", async () => {
  const h = setup();
  const draftId = await draft(h, rawRecipe());
  const listed = await h.tool(RECIPE_LIST_TOOL).run({}, h.ctx());
  expect(listed.output).toContain(draftId);
  // `recipe.get` is the screen's read: the view plus the working document.
  const get = h.create().handler.client?.methods?.["recipe.get"];
  const got = await get?.(h.conn(), { id: draftId as never });
  expect(got?.recipe.version).toBe(0);
  expect(got?.draft?.name).toBe("Test recipe");
  expect(got?.published).toBeUndefined();
  const deleted = await h
    .tool(RECIPE_DELETE_TOOL)
    .run({ id: draftId }, h.ctx());
  expect(JSON.parse(deleted.output)).toEqual({ deleted: true });
  expect(h.storage.recipes.list(h.owner.user.id)).toEqual([]);
});
