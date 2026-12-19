// OB-78c: Boss capability recipe builder tools and owner-only RPC methods.
import {
  type Attachment,
  type Bot,
  defineTool,
  ErrorCode,
  newId,
  RECIPE_ERROR_CLASSES,
  type Recipe,
  type RecipeErrorClass,
  RecipeId,
  type RecipeView,
  RpcError,
  type ToolCallId,
  type ToolDef,
  type UserId,
  type VaultItem,
  vaultService,
} from "@bokybot/protocol";
import { z } from "zod";
import type { Authorization, CallToAuthorize } from "../../agent/loop.ts";
import type { AttachmentStore } from "../../attachments/store.ts";
import type { ClientConnection } from "../../connection.ts";
import type { ConnectionHandler } from "../../handler.ts";
import type { Logger } from "../../log.ts";
import type { PinnedFetch } from "../../net/egress.ts";
import type { Lookup } from "../../providers/hosts.ts";
import type { RecipesRepo, StoredRecipe } from "../../storage/recipes.ts";
import {
  clipOutput,
  type HubTool,
  type HubToolContext,
  type HubToolResult,
  stripInvisible,
  toolError,
} from "../../tools/types.ts";
import type { VaultItems } from "../../vault-items/index.ts";
import { audioAttachment } from "../http.ts";
import type { CapabilityResult } from "../registry.ts";
import type { RecipeEntry } from "./engine.ts";
import {
  recipeModels,
  runRecipe,
  untiedRecipeHosts,
  validateRecipe,
} from "./engine.ts";

export const RECIPE_DRAFT_TOOL = "recipe_draft";
export const RECIPE_TEST_TOOL = "recipe_test";
export const RECIPE_SAVE_TOOL = "recipe_save";
export const RECIPE_LIST_TOOL = "recipe_list";
export const RECIPE_DELETE_TOOL = "recipe_delete";

export const BOSS_RECIPE_TOOLS: ReadonlySet<string> = new Set([
  RECIPE_DRAFT_TOOL,
  RECIPE_TEST_TOOL,
  RECIPE_SAVE_TOOL,
  RECIPE_LIST_TOOL,
  RECIPE_DELETE_TOOL,
]);

export const RECIPE_TESTS_PER_HOUR = 10;
export const MAX_RECIPES = 64;

const HOUR = 60 * 60 * 1000;
const RECIPE_ID_RE = /^rcp_[A-Za-z0-9]{6,64}$/;
const recipeIdStr = z.string().regex(RECIPE_ID_RE, "a recipe id");

const SLOT_WORDS: Readonly<Record<Recipe["slot"], string>> = {
  stt: "transcribe audio",
  tts: "speak text",
  image: "make images",
  video: "make videos",
  x_search: "search X",
  web_search: "search the web",
};

class BossFail extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const plain = (text: string, max = 80) => {
  const clean = stripInvisible(text).replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
};

function classOfCode(code: string | undefined): RecipeErrorClass | undefined {
  if (!code?.startsWith("recipe_")) return undefined;
  const name = code.slice("recipe_".length);
  return (RECIPE_ERROR_CLASSES as readonly string[]).includes(name)
    ? (name as RecipeErrorClass)
    : undefined;
}

function hostWords(hosts: readonly string[]): string {
  const shown = hosts.slice(0, 4).map((h) => plain(h, 80));
  if (hosts.length > shown.length)
    shown.push(`${hosts.length - shown.length} more`);
  return shown.length <= 1
    ? (shown[0] ?? "")
    : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

export interface RecipeToolsOptions {
  recipes: RecipesRepo;
  ownerId: UserId;
  vaultItems: Pick<VaultItems, "list" | "resolveForBot" | "bindHost">;
  attachments: AttachmentStore;
  alwaysAsk?: (call: CallToAuthorize) => Promise<Authorization>;
  changed?: (userId: UserId, view: RecipeView) => void;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  logger?: Pick<Logger, "addSecret">;
  now?: () => number;
  testsPerHour?: number;
  maxRecipes?: number;
}

const draftParams = z
  .object({
    recipe: z
      .record(z.string(), z.unknown())
      .describe("The whole bokybot.recipe/1 document"),
    id: recipeIdStr
      .optional()
      .describe(
        "An existing recipe of yours to draft the next version of; omit for a new one",
      ),
  })
  .strict();

const testParams = z
  .object({
    draftId: recipeIdStr.describe("The draft from recipe_draft"),
    vaultItem: z
      .string()
      .min(1)
      .max(200)
      .describe("The key's name or its vlt_ handle"),
    input: z
      .object({
        text: z.string().min(1).max(16_000).optional(),
        attachmentId: z.string().min(1).max(64).optional(),
      })
      .strict()
      .optional()
      .describe(
        "Text to run with instead of the recipe's own test prompt, and/or an audio attachment id for a transcription",
      ),
  })
  .strict();

const saveParams = z.object({ draftId: recipeIdStr }).strict();
const listParams = z.object({}).strict();
const deleteParams = z.object({ id: recipeIdStr }).strict();

const draftDef = defineTool({
  name: RECIPE_DRAFT_TOOL,
  description:
    "Draft a capability recipe: the whole bokybot.recipe/1 JSON document, validated against the strict schema. Saves it as a draft and runs nothing. Read the read-only BokyBot page `bokybot-capability-recipes` first for the schema, three worked examples and the checklist. Fix every schema error it returns, then test the draft with recipe_test. Pass `id` to draft a new version of one of your existing recipes.",
  params: draftParams,
  targetable: false,
  risk: "read",
});

const testDef = defineTool({
  name: RECIPE_TEST_TOOL,
  description:
    "Run a recipe draft once against one of the user's vault keys and return only a diagnosis: each HTTP call's status, which configured response fields were found, the fixed error class, and the answer's JSON shape (keys and types, never values). It also says whether media was produced and its type and size, and attaches a produced image, audio or video to the chat for the user to see. It never returns the key or a response value. Pass `input.text` to override the recipe's test prompt, or `input.attachmentId` for a transcription. A host the key is not tied to needs the user's OK first; the tool asks on the existing card. At most 10 tests per draft an hour.",
  params: testParams,
  targetable: false,
  risk: "read",
  egress: true,
});

const saveDef = defineTool({
  name: RECIPE_SAVE_TOOL,
  description:
    "Save a tested recipe draft as a working recipe, so the Capabilities screen offers it under the key. Refused unless the draft's last test passed. When the run has read anything outside the user's own configuration (a provider's docs page, the normal case), a person is asked first on a card naming the recipe, its capability, the key and every host the key will go to. Never puts a key in the recipe.",
  params: saveParams,
  targetable: false,
  risk: "write",
});

const listDef = defineTool({
  name: RECIPE_LIST_TOOL,
  description:
    "List the recipes built on this Hub, with their capability, status, version and last test. A `broken` recipe stopped working; draft a new version and save it to fix it.",
  params: listParams,
  targetable: false,
  risk: "read",
});

const deleteDef = defineTool({
  name: RECIPE_DELETE_TOOL,
  description:
    "Delete one recipe built on this Hub, with its version history. Built-in recipes are files and cannot be deleted. This asks the user first, like any delete.",
  params: deleteParams,
  targetable: false,
  risk: "destructive",
});

const ok = (value: unknown): HubToolResult => ({
  status: "ok",
  output: JSON.stringify(value),
  truncated: false,
});

export function createRecipeTools(options: RecipeToolsOptions) {
  const { recipes, vaultItems } = options;
  const now = options.now ?? Date.now;
  const testsPerHour = options.testsPerHour ?? RECIPE_TESTS_PER_HOUR;
  const maxRecipes = options.maxRecipes ?? MAX_RECIPES;
  const testTimes = new Map<string, number[]>();

  const offeredTo = (userId: UserId, bot?: Bot) =>
    userId === options.ownerId &&
    bot !== undefined &&
    bot.primary === true &&
    bot.userId === userId &&
    bot.visibility === "personal" &&
    (bot.sharedWith?.length ?? 0) === 0;

  const changed = (userId: UserId, view: RecipeView) => {
    try {
      options.changed?.(userId, view);
    } catch {
      /* Ignore subscriber failure. */
    }
  };

  const entries = (userId: UserId): RecipeEntry[] =>
    recipes.list(userId).flatMap((s) =>
      !s.published || s.view.status === "draft"
        ? []
        : [
            {
              id: s.view.id,
              recipe: s.published,
              status: s.view.status === "broken" ? "broken" : "active",
            },
          ],
    );

  const lookupStored = (userId: UserId, rawId: unknown): StoredRecipe | null =>
    typeof rawId === "string" && RECIPE_ID_RE.test(rawId)
      ? recipes.get(userId, rawId as RecipeId)
      : null;

  const reportUse = (
    userId: UserId,
    recipeId: string,
    result: CapabilityResult,
  ): void => {
    const id = RecipeId.safeParse(recipeId);
    if (!id.success) return;
    const errorClass =
      result.status === "ok" ? undefined : classOfCode(result.error?.code);
    const updated = recipes.recordUse(
      userId,
      id.data,
      result.status === "ok",
      errorClass,
      now(),
    );
    if (!updated?.justBroke) return;
    changed(userId, updated.recipe.view);
    result.output =
      `${result.output}\n\n"${plain(updated.recipe.view.name, 60)}" stopped working — ask Boss to fix it.`.trim();
  };

  const takeTestSlot = (userId: UserId, id: RecipeId): boolean => {
    const at = now();
    if (testTimes.size > 256) {
      for (const [k, ts] of testTimes)
        if (ts.length === 0 || at - (ts[ts.length - 1] ?? 0) >= HOUR)
          testTimes.delete(k);
    }
    const key = `${userId}:${id}`;
    const recent = (testTimes.get(key) ?? []).filter((t) => at - t < HOUR);
    if (recent.length >= testsPerHour) {
      testTimes.set(key, recent);
      return false;
    }
    recent.push(at);
    testTimes.set(key, recent);
    return true;
  };

  async function authorizeUntiedHosts(
    args: z.infer<typeof testParams>,
    ctx: HubToolContext,
    current: VaultItem,
    untied: readonly string[],
  ): Promise<VaultItem> {
    const sentence = `Needs your OK to send "${plain(current.name)}" to ${hostWords(untied)}.`;
    if (ctx.unattended)
      throw new BossFail(
        "needs_approval",
        `${sentence} A routine can't ask; ask the user in a conversation first.`,
      );
    if (
      options.alwaysAsk === undefined ||
      ctx.runId === undefined ||
      ctx.callId === undefined
    )
      throw new BossFail(
        "needs_person",
        `${sentence} Ask the user in a conversation whether the key may go to ${hostWords(untied)}, then approve it in Settings.`,
      );
    let decision: Authorization;
    try {
      decision = await options.alwaysAsk({
        userId: ctx.userId,
        bot: ctx.bot,
        runId: ctx.runId,
        tool: testDef.spec,
        args: { draftId: args.draftId, vaultItem: plain(current.name) },
        deviceId: undefined,
        risk: "read",
        tainted: ctx.tainted,
        ...(ctx.emailRun && { emailRun: true }),
        ...(ctx.externalApp && { externalApp: true }),
        callId: ctx.callId,
        signal: ctx.signal,
        summary: `Let "${plain(current.name)}" be sent to ${hostWords(untied)}? BokyBot will remember ${untied.length === 1 ? "this site" : "these sites"} for this key.`,
      });
    } catch {
      throw new BossFail(
        "needs_person",
        `${sentence} The approval could not be asked; try again in a conversation.`,
      );
    }
    if (decision.decision !== "allow")
      throw new BossFail(
        "denied",
        `the user did not approve sending that key to ${hostWords(untied)}.`,
      );
    const fresh = vaultItems.list(ctx.userId).find((f) => f.id === current.id);
    if (fresh?.status !== "active" || fresh.type !== "api_key")
      throw new BossFail(
        "unknown_key",
        "the key changed while the card was waiting; ask again.",
      );
    for (const host of untied)
      if (!vaultItems.bindHost(ctx.userId, fresh.id, host, now()))
        throw new BossFail(
          "unknown_key",
          `that key could not be bound to ${plain(host, 80)}; nothing was sent.`,
        );
    return vaultItems.list(ctx.userId).find((f) => f.id === fresh.id) ?? fresh;
  }

  async function keyFor(
    args: z.infer<typeof testParams>,
    ctx: HubToolContext,
    recipe: Recipe,
    item: VaultItem,
  ) {
    let current =
      vaultItems.list(ctx.userId).find((f) => f.id === item.id) ?? item;
    const untied = untiedRecipeHosts(recipe, current.hosts ?? []);
    if (untied.length > 0)
      current = await authorizeUntiedHosts(args, ctx, current, untied);
    const use = vaultItems.resolveForBot(
      { userId: ctx.userId, bot: { id: ctx.bot.id, userId: ctx.bot.userId } },
      current.id,
      { type: "api_key", tool: RECIPE_TEST_TOOL },
    );
    if ("error" in use) throw new BossFail("unknown_key", use.error);
    options.logger?.addSecret(use.values.key);
    return { key: use.values.key, tiedHosts: current.hosts ?? [] };
  }

  async function modelFor(
    recipe: Recipe,
    key: string,
    tiedHosts: readonly string[],
    signal: AbortSignal,
  ): Promise<string> {
    if (recipe.models?.static)
      return recipe.models.default ?? recipe.models.static[0] ?? "";
    if (recipe.models?.default && !recipe.models.list)
      return recipe.models.default;
    if (!recipe.models?.list) return "";
    const models = await recipeModels(recipe, {
      key,
      tiedHosts,
      signal,
      ...(options.fetch && { fetch: options.fetch }),
      ...(options.lookup && { lookup: options.lookup }),
    });
    return recipe.models.default ?? models[0] ?? "";
  }

  function bossTool<T extends z.ZodType>(
    def: ToolDef,
    opts: {
      source: HubTool["source"];
      taints: boolean;
      schema: T;
      invalidMsg: string;
      summarize?: HubTool["summarize"];
      run: (args: z.infer<T>, ctx: HubToolContext) => Promise<HubToolResult>;
    },
  ): HubTool {
    const name = def.spec.name;
    return {
      def,
      source: opts.source,
      taints: opts.taints,
      offeredTo,
      ...(opts.summarize && { summarize: opts.summarize }),
      async run(rawArgs, ctx) {
        if (!offeredTo(ctx.userId, ctx.bot))
          return toolError(
            "not_allowed",
            `${name}: only the owner's own primary bot can do this`,
          );
        const parsed = opts.schema.safeParse(rawArgs);
        if (!parsed.success)
          return toolError("invalid_args", `${name}: ${opts.invalidMsg}`);
        try {
          return await opts.run(parsed.data, ctx);
        } catch (e) {
          if (e instanceof BossFail)
            return toolError(e.code, `${name}: ${e.message}`);
          throw e;
        }
      },
    };
  }

  const tools: HubTool[] = [
    bossTool(draftDef, {
      source: "hub",
      taints: false,
      schema: draftParams,
      invalidMsg: "give the whole recipe document",
      summarize: (args) =>
        `Draft the recipe "${plain(String((args.recipe as Record<string, unknown> | undefined)?.name ?? "a recipe"))}"`,
      async run(data, ctx) {
        const checked = validateRecipe(data.recipe);
        if (!checked.ok)
          throw new BossFail(
            "invalid_recipe",
            clipOutput(checked.errors.join("; "), 4000).output,
          );
        let stored: StoredRecipe | null;
        if (data.id !== undefined) {
          stored = recipes.draft(
            ctx.userId,
            data.id as RecipeId,
            checked.recipe,
            now(),
          );
          if (!stored)
            throw new BossFail("not_found", "no recipe of yours by that id");
        } else {
          if (recipes.list(ctx.userId).length >= maxRecipes)
            throw new BossFail(
              "too_many_recipes",
              "too many recipes are kept; delete one first",
            );
          stored = recipes.create(ctx.userId, checked.recipe, now());
        }
        changed(ctx.userId, stored.view);
        return ok({
          ok: true,
          draftId: stored.view.id,
          name: stored.view.name,
          slot: stored.view.slot,
          hosts: stored.view.hosts,
          version: stored.view.version,
          note: "Nothing has run yet. Test it with recipe_test against one of the user's keys.",
        });
      },
    }),

    bossTool(testDef, {
      source: "web",
      taints: true,
      schema: testParams,
      invalidMsg: "give the draft id and the key's name or handle",
      summarize: (args) =>
        `Test the recipe draft ${String(args.draftId ?? "")}`,
      async run(data, ctx) {
        const stored = recipes.get(ctx.userId, data.draftId as RecipeId);
        const recipe = stored ? (stored.draft ?? stored.published) : undefined;
        if (!stored || !recipe)
          throw new BossFail("not_found", "no draft of yours by that id");
        const items = vaultItems.list(ctx.userId);
        const wanted = data.vaultItem.trim();
        const item =
          items.find((i) => i.id === wanted) ??
          items.find((i) => i.name.trim() === wanted);
        if (item?.type !== "api_key" || item.status !== "active")
          throw new BossFail("unknown_key", "no active API key with that name");
        if (recipe.service !== "custom" && recipe.service !== item.service)
          throw new BossFail(
            "wrong_key",
            "that key belongs to a different service than this recipe",
          );
        let attachment: Blob | undefined;
        if (data.input?.attachmentId !== undefined) {
          const found = audioAttachment(
            options.attachments,
            ctx.userId,
            data.input.attachmentId,
          );
          if (!found)
            throw new BossFail("invalid_args", "no such audio attachment");
          attachment = found;
        }
        const prepared = await keyFor(data, ctx, recipe, item);
        if (!takeTestSlot(ctx.userId, stored.view.id))
          throw new BossFail(
            "rate_limited",
            `${testsPerHour} tests for one draft an hour is the limit; wait before trying again`,
          );
        let model = "";
        try {
          model = await modelFor(
            recipe,
            prepared.key,
            prepared.tiedHosts,
            ctx.signal,
          );
        } catch (e) {
          throw new BossFail(
            "recipe_models",
            `the recipe's model list could not be read (${e instanceof Error ? plain(e.message, 200) : "unknown"})`,
          );
        }
        const text = data.input?.text ?? recipe.test?.prompt;
        const result = await runRecipe(
          recipe,
          text === undefined ? {} : { text },
          {
            key: prepared.key,
            tiedHosts: prepared.tiedHosts,
            model,
            slot: recipe.slot,
            signal: ctx.signal,
            diagnose: true,
            ...(attachment && { attachment }),
            ...(options.fetch && { fetch: options.fetch }),
            ...(options.lookup && { lookup: options.lookup }),
            now,
          },
        );
        const errorClass =
          result.diagnosis?.errorClass ??
          (result.status === "ok"
            ? undefined
            : classOfCode(result.error?.code));
        const updated = stored.draftJson
          ? recipes.recordTest(
              ctx.userId,
              stored.view.id,
              stored.draftJson,
              now(),
              result.status === "ok",
              errorClass,
            )
          : null;
        if (!updated)
          throw new BossFail(
            "draft_changed",
            "the draft changed while it was being tested, so this result doesn't count; test the current draft",
          );
        changed(ctx.userId, updated.view);

        let attachments: Attachment[] | undefined;
        if (result.media) {
          try {
            attachments = [
              await options.attachments.save(
                ctx.userId,
                (ctx.callId ?? newId("toolCall")) as ToolCallId,
                result.media,
              ),
            ];
          } catch {
            /* Preview failure doesn't fail diagnosis. */
          }
        }
        const d = result.diagnosis;
        return {
          status: "ok",
          output: JSON.stringify({
            ok: result.status === "ok",
            ...(errorClass !== undefined && { errorClass }),
            ...(d !== undefined && {
              calls: d.calls.map((c) => ({
                method: c.method,
                path: c.path,
                status: c.status,
                ...(c.shape !== undefined && { shape: c.shape }),
              })),
              fields: d.fields,
              polls: d.polls,
            }),
            ...(result.media && {
              media: {
                type: result.media.mediaType,
                bytes: result.media.bytes.byteLength,
                attached: attachments !== undefined,
              },
            }),
            ...(result.status !== "ok" && { message: result.output }),
          }),
          truncated: false,
          ...(attachments && { attachments }),
        };
      },
    }),

    bossTool(saveDef, {
      source: "hub",
      taints: false,
      schema: saveParams,
      invalidMsg: "give the draft id",
      summarize: (args, userId) => {
        const stored = lookupStored(userId, args.draftId);
        const recipe = stored ? (stored.draft ?? stored.published) : undefined;
        if (!recipe) return "Save a capability recipe";
        const keys = vaultItems
          .list(userId)
          .filter(
            (i) =>
              i.type === "api_key" &&
              i.status === "active" &&
              (recipe.service === "custom" || i.service === recipe.service),
          );
        const svc = vaultService(recipe.service)?.name;
        const keyWords =
          keys.length === 0
            ? "a key you add later"
            : keys.length === 1
              ? `your key "${plain(keys[0]?.name ?? "")}"`
              : `your ${svc ? `${plain(svc)} ` : ""}keys (${keys
                  .slice(0, 3)
                  .map((k) => `"${plain(k.name, 40)}"`)
                  .join(", ")}${keys.length > 3 ? ", …" : ""})`;
        return `Save the recipe "${plain(recipe.name)}": it sends ${keyWords} to ${hostWords(recipe.hosts)} only, to ${SLOT_WORDS[recipe.slot]}.`;
      },
      async run(data, ctx) {
        const stored = recipes.get(ctx.userId, data.draftId as RecipeId);
        if (!stored?.draft)
          throw new BossFail("not_found", "no draft of yours by that id");
        if (stored.view.lastTest?.ok !== true)
          throw new BossFail(
            "not_tested",
            "this draft's last test did not pass, or it has none; test it with recipe_test and fix it first",
          );
        if (ctx.unattended) {
          const staged = recipes.stageSave(ctx.userId, stored.view.id, now());
          if (staged) changed(ctx.userId, staged.view);
          return ok({
            saved: false,
            pending: true,
            id: stored.view.id,
            message:
              "Saved for your review; it'll be offered once the owner approves it.",
          });
        }
        const saved = recipes.publish(ctx.userId, stored.view.id, now());
        if (!saved)
          throw new BossFail(
            "not_found",
            "the draft disappeared while saving; ask again",
          );
        changed(ctx.userId, saved.view);
        return ok({
          saved: true,
          id: saved.view.id,
          name: saved.view.name,
          slot: saved.view.slot,
          version: saved.view.version,
          hosts: saved.view.hosts,
        });
      },
    }),

    bossTool(listDef, {
      source: "hub",
      taints: false,
      schema: listParams,
      invalidMsg: "no parameters expected",
      async run(_data, ctx) {
        return ok({
          recipes: recipes.list(ctx.userId).map((s) => ({
            id: s.view.id,
            name: s.view.name,
            slot: s.view.slot,
            service: s.view.service,
            hosts: s.view.hosts,
            status: s.view.status,
            version: s.view.version,
            draft: s.view.draft,
            pending: s.view.pending === true,
            lastTest: s.view.lastTest ?? null,
          })),
        });
      },
    }),

    bossTool(deleteDef, {
      source: "hub",
      taints: false,
      schema: deleteParams,
      invalidMsg: "give the recipe id",
      summarize: (args, userId) => {
        const stored = lookupStored(userId, args.id);
        return stored
          ? `Delete the recipe "${plain(stored.view.name)}" and its saved versions`
          : "Delete a capability recipe";
      },
      async run(data, ctx) {
        return ok({ deleted: recipes.remove(ctx.userId, data.id as RecipeId) });
      },
    }),
  ];

  const ownerOnly = (conn: ClientConnection) => {
    if (conn.identity.userId !== options.ownerId)
      throw new RpcError(
        ErrorCode.Forbidden,
        "only the Hub owner builds capability recipes",
      );
  };

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "recipe.list": (conn) => {
          ownerOnly(conn);
          return {
            recipes: recipes
              .list(conn.identity.userId)
              .slice(0, maxRecipes)
              .map((s) => s.view),
          };
        },
        "recipe.get": (conn, params) => {
          ownerOnly(conn);
          const stored = recipes.get(conn.identity.userId, params.id);
          if (!stored) throw new RpcError(ErrorCode.NotFound, "not found");
          return {
            recipe: stored.view,
            ...(stored.published && { published: stored.published }),
            ...(stored.draft && { draft: stored.draft }),
          };
        },
        "recipe.delete": (conn, params) => {
          ownerOnly(conn);
          return { deleted: recipes.remove(conn.identity.userId, params.id) };
        },
        "recipe.approve": (conn, params) => {
          ownerOnly(conn);
          const stored = recipes.get(conn.identity.userId, params.id);
          if (!stored) throw new RpcError(ErrorCode.NotFound, "not found");
          if (stored.view.pending !== true)
            throw new RpcError(
              ErrorCode.Conflict,
              "this recipe is not waiting for review",
            );
          if (stored.view.lastTest?.ok !== true)
            throw new RpcError(
              ErrorCode.Conflict,
              "the waiting draft's last test did not pass",
            );
          const saved = recipes.publish(conn.identity.userId, params.id, now());
          if (!saved) throw new RpcError(ErrorCode.NotFound, "not found");
          changed(conn.identity.userId, saved.view);
          return { recipe: saved.view };
        },
      },
    },
  };

  return { tools, handler, entries, reportUse };
}

export type RecipeTools = ReturnType<typeof createRecipeTools>;
