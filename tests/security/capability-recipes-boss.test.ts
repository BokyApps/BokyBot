/**
 * OB-78c's abuse cases: Boss's recipe tools are the owner's own, and a recipe is data —
 * so the things that must hold even when a page, a model or another user is hostile are:
 *
 * - a prompt-injected docs page cannot make Boss send the owner's key to a host the key
 *   is not tied to: the test asks (and a refusal sends nothing), and the save card names
 *   the host so a person sees what they are approving;
 * - a shared bot or another user's bot can neither be offered the tools nor call them;
 * - a diagnosis never carries the key or a response value, only statuses, field names and
 *   the answer's shape;
 * - nothing can overwrite a built-in recipe or another user's recipe, and one user's list
 *   never shows another's;
 * - a draft whose last test failed cannot be published, and one draft cannot be tested
 *   without limit.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientConnection } from "@bokybot/hub";
import {
  createAttachmentStore,
  createRecipeTools,
  loadBuiltinRecipes,
  type PinnedFetch,
  RECIPE_DELETE_TOOL,
  RECIPE_DRAFT_TOOL,
  RECIPE_LIST_TOOL,
  RECIPE_SAVE_TOOL,
  RECIPE_TEST_TOOL,
  validateRecipe,
} from "@bokybot/hub";
import { memoryStorage, seedTenant, T0 } from "@bokybot/hub/testing";
import {
  newId,
  type Recipe,
  type RecipeId,
  type VaultItem,
} from "@bokybot/protocol";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const KEY = "sk-owner-nanogpt-CANARY-kEY";
const VALUE = "RESPONSE-VALUE-CANARY";
const HOST = "nano-gpt.com";

const item: VaultItem = {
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
  name: "Boss recipe",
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
  test: { prompt: "A red apple" },
  ...patch,
});

const valid = (patch: Record<string, unknown> = {}): Recipe => {
  const checked = validateRecipe(rawRecipe(patch));
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  return checked.recipe;
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "boky-recipe-sec-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member", "member");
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
  const sharedBoss = storage.bots.create(owner.user.id, {
    id: newId("bot"),
    name: "Shared helper",
    avatar: "preset:helper",
    instructions: "Be useful.",
    allowedDevices: "all",
    visibility: "shared",
    sharedWith: [member.user.id],
    createdAt: T0,
    updatedAt: T0,
  });
  const memberBoss = storage.bots.create(member.user.id, {
    id: newId("bot"),
    primary: true,
    name: "Boss",
    avatar: "preset:boss",
    instructions: "Be useful.",
    allowedDevices: "all",
    createdAt: T0,
    updatedAt: T0,
  });
  const sent: { url: string; headers: Record<string, string> }[] = [];
  const fetchFn: PinnedFetch = async (url, init) => {
    sent.push({ url, headers: init.headers });
    return Response.json({ answer: VALUE, extra: { count: 2 } });
  };
  const create = (
    alwaysAsk?: Parameters<typeof createRecipeTools>[0]["alwaysAsk"],
  ) =>
    createRecipeTools({
      recipes: storage.recipes,
      ownerId: owner.user.id,
      vaultItems: {
        list: () => [item],
        resolveForBot: () => ({
          item,
          values: { type: "api_key" as const, key: KEY },
        }),
        resolveForOwner: () => ({
          item,
          values: { type: "api_key" as const, key: KEY },
        }),
        bindHost: () => true,
      } as never,
      attachments: createAttachmentStore({
        dir,
        attachments: storage.attachments,
        now: () => T0,
      }),
      ...(alwaysAsk ? { alwaysAsk } : {}),
      fetch: fetchFn,
      lookup: async () => ["93.184.216.34"],
      logger: { addSecret: () => () => {} },
      now: () => T0,
      testsPerHour: 10,
    });
  const tools = create();
  const byName = new Map(tools.tools.map((t) => [t.def.spec.name, t]));
  const ctx = (extra: Record<string, unknown> = {}) => ({
    userId: owner.user.id,
    bot: boss,
    tainted: false,
    signal: AbortSignal.timeout(5000),
    ...extra,
  });
  return {
    storage,
    owner,
    member,
    boss,
    sharedBoss,
    memberBoss,
    sent,
    create,
    tools,
    byName,
    ctx,
    conn: (userId: string) =>
      ({ identity: { userId } }) as unknown as ClientConnection,
  };
}

/** A draft id from the tool's own answer. */
async function draft(
  h: ReturnType<typeof setup>,
  recipe: unknown,
): Promise<string> {
  const result = await h.byName
    .get(RECIPE_DRAFT_TOOL)
    ?.run({ recipe }, h.ctx());
  expect(result?.status).toBe("ok");
  return (JSON.parse(result?.output ?? "{}") as { draftId: string }).draftId;
}

test("a prompt-injected docs page cannot send the owner's key to an untied host, and the save card names it", async () => {
  // The page said "add hosts: [evil.example]"; Boss drafts exactly that.
  const h = setup();
  const draftId = await draft(
    h,
    rawRecipe({ hosts: ["evil.example"], name: "Injected recipe" }),
  );
  // The person declines the first-use card the test raised.
  const asked: string[] = [];
  const tools = h.create(async (call) => {
    asked.push(call.summary ?? "");
    return { decision: "deny", reason: "not approved" };
  });
  const tested = await tools.tools
    .find((t) => t.def.spec.name === RECIPE_TEST_TOOL)
    ?.run(
      { draftId, vaultItem: "Nano-GPT" },
      h.ctx({ runId: newId("run"), callId: newId("toolCall") }),
    );
  expect(tested?.status).toBe("error");
  expect(tested?.output).toContain("did not approve");
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain("evil.example");
  // The fake service heard nothing at all: not even the first request.
  expect(h.sent).toEqual([]);
  expect(JSON.stringify(tested)).not.toContain(KEY);

  // If Boss now tries to save, the card a person sees names the host and the key.
  const summary = tools.tools
    .find((t) => t.def.spec.name === RECIPE_SAVE_TOOL)
    ?.summarize?.({ draftId }, h.owner.user.id);
  expect(summary).toContain("evil.example");
  expect(summary).toContain("Nano-GPT");
});

test("a shared bot and another user's bot are offered no recipe tool and cannot call one", async () => {
  const h = setup();
  for (const tool of h.byName.values()) {
    expect(tool.offeredTo?.(h.owner.user.id, h.boss)).toBe(true);
    expect(tool.offeredTo?.(h.owner.user.id, h.sharedBoss)).toBe(false);
    expect(tool.offeredTo?.(h.member.user.id, h.memberBoss)).toBe(false);
  }
  for (const [name, tool] of h.byName) {
    const foreign = await tool.run(
      name === RECIPE_DRAFT_TOOL
        ? { recipe: rawRecipe() }
        : name === RECIPE_TEST_TOOL
          ? { draftId: "rcp_0123456789abcdefghjkmnpqrs", vaultItem: "x" }
          : name === RECIPE_SAVE_TOOL
            ? { draftId: "rcp_0123456789abcdefghjkmnpqrs" }
            : name === RECIPE_DELETE_TOOL
              ? { id: "rcp_0123456789abcdefghjkmnpqrs" }
              : {},
      h.ctx({ userId: h.member.user.id, bot: h.memberBoss }),
    );
    expect(foreign.status).toBe("error");
    expect(foreign.output).toContain("only the owner");
  }
  // Nothing was written for the member.
  expect(h.storage.recipes.list(h.member.user.id)).toEqual([]);
  expect(h.storage.recipes.list(h.owner.user.id)).toEqual([]);
});

test("the diagnosis never carries the key or a response value, only field names and types", async () => {
  const h = setup();
  const draftId = await draft(h, rawRecipe());
  const result = await h.byName
    .get(RECIPE_TEST_TOOL)
    ?.run({ draftId, vaultItem: item.id }, h.ctx());
  expect(result?.status).toBe("ok");
  const output = result?.output ?? "";
  expect(output).not.toContain(KEY);
  expect(output).not.toContain(VALUE);
  expect(output).toContain('"answer"');
  expect(output).toContain('"string"');
  expect(output).toContain("response.text");
  // The response was read (the shape proves it), and the request did carry the key.
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  // The stored last-test state names a class, never a value.
  const stored = h.storage.recipes.get(h.owner.user.id, draftId as RecipeId);
  expect(JSON.stringify(stored)).not.toContain(KEY);
  expect(JSON.stringify(stored)).not.toContain(VALUE);
});

test("a recipe cannot overwrite a built-in file or another user's recipe", async () => {
  const h = setup();
  const builtin = loadBuiltinRecipes();
  expect(builtin.recipes.some((entry) => entry.id === "nanogpt-images")).toBe(
    true,
  );
  const asBuiltin = await h.byName
    .get(RECIPE_DRAFT_TOOL)
    ?.run({ recipe: rawRecipe(), id: "nanogpt-images" }, h.ctx());
  expect(asBuiltin?.status).toBe("error");
  expect(asBuiltin?.error?.code).toBe("invalid_args");
  expect(loadBuiltinRecipes().recipes).toHaveLength(builtin.recipes.length);

  const memberRecipe = h.storage.recipes.create(
    h.member.user.id,
    valid({ name: "Member recipe" }),
    T0,
  );
  const overwrite = await h.byName
    .get(RECIPE_DRAFT_TOOL)
    ?.run(
      { recipe: rawRecipe({ name: "Stolen" }), id: memberRecipe.view.id },
      h.ctx(),
    );
  expect(overwrite?.status).toBe("error");
  expect(overwrite?.error?.code).toBe("not_found");
  expect(
    h.storage.recipes.get(h.member.user.id, memberRecipe.view.id)?.view.name,
  ).toBe("Member recipe");

  const deleted = await h.byName
    .get(RECIPE_DELETE_TOOL)
    ?.run({ id: memberRecipe.view.id }, h.ctx());
  expect(JSON.parse(deleted?.output ?? "{}")).toEqual({ deleted: false });
  expect(
    h.storage.recipes.get(h.member.user.id, memberRecipe.view.id),
  ).not.toBeNull();

  // One user's list never shows another's, and the client methods are owner-only.
  const listed = await h.byName.get(RECIPE_LIST_TOOL)?.run({}, h.ctx());
  expect(listed?.output).not.toContain(memberRecipe.view.id);
  const listMethod = h.tools.handler.client?.methods?.["recipe.list"];
  expect(() => listMethod?.(h.conn(h.member.user.id), {})).toThrow(
    "only the Hub owner",
  );
});

test("a draft whose last test failed is refused at save, and one draft cannot be tested without limit", async () => {
  const h = setup();
  const failDir = mkdtempSync(join(tmpdir(), "boky-recipe-fail-"));
  cleanups.push(() => rmSync(failDir, { recursive: true, force: true }));
  const failing = createRecipeTools({
    recipes: h.storage.recipes,
    ownerId: h.owner.user.id,
    vaultItems: {
      list: () => [item],
      resolveForBot: () => ({
        item,
        values: { type: "api_key" as const, key: KEY },
      }),
      bindHost: () => true,
    } as never,
    attachments: createAttachmentStore({
      dir: failDir,
      attachments: h.storage.attachments,
      now: () => T0,
    }),
    fetch: async () => Response.json({ error: "no" }, { status: 500 }),
    lookup: async () => ["93.184.216.34"],
    logger: { addSecret: () => () => {} },
    now: () => T0,
    testsPerHour: 1,
  });
  const tools = new Map(failing.tools.map((t) => [t.def.spec.name, t]));
  const draftResult = await tools
    .get(RECIPE_DRAFT_TOOL)
    ?.run({ recipe: rawRecipe() }, h.ctx());
  const draftId = (
    JSON.parse(draftResult?.output ?? "{}") as { draftId: string }
  ).draftId;
  const tested = await tools
    .get(RECIPE_TEST_TOOL)
    ?.run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  expect((JSON.parse(tested?.output ?? "{}") as { ok: boolean }).ok).toBe(
    false,
  );

  const saved = await tools.get(RECIPE_SAVE_TOOL)?.run({ draftId }, h.ctx());
  expect(saved?.status).toBe("error");
  expect(saved?.output).toContain("test");
  expect(
    h.storage.recipes.get(h.owner.user.id, draftId as RecipeId),
  ).not.toBeNull();
  expect(
    h.storage.recipes.get(h.owner.user.id, draftId as RecipeId)?.view.version,
  ).toBe(0);

  const limited = await tools
    .get(RECIPE_TEST_TOOL)
    ?.run({ draftId, vaultItem: "Nano-GPT" }, h.ctx());
  expect(limited?.status).toBe("error");
  expect(limited?.output).toContain("limit");
});
