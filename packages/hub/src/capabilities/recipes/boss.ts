/**
 * OB-78c: Boss builds capability recipes on the fly (Sarel 2026-11-14).
 *
 * The five tools are the owner's own, offered only to their primary bot, and never to a
 * shared bot or another user's bot. They are the only writer of the `recipes` table and
 * the `recipe.*` client methods are its reader for the screen (OB-78d).
 *
 * - `recipe_draft` is the format gate: the protocol schema is the standard, and a document
 *   that does not validate never reaches the table or the network.
 * - `recipe_test` runs a draft once against one vault key and returns only a diagnosis:
 *   statuses, which response fields were found, the fixed error class and the answer's
 *   shape (keys and types). It never returns the key or a response value; media the service
 *   produced is stored as an attachment for the owner to look at (U-23), never as data.
 *   The engine's key-host rule applies unchanged: a host the key is not tied to is refused
 *   before anything is sent, unless a person approves it on the existing first-use card
 *   (`bindHost`, SV-11) — the test reuses that flow rather than inventing a second one.
 * - `recipe_save` publishes a draft only when its last test passed. The Hub's own policy
 *   asks a person whenever the run read outside content (the normal case: Boss read the
 *   provider's docs), and the card says the recipe's name, its capability, the key and
 *   every host: "Sends your key 'Nano-GPT' to nano-gpt.com only, to make videos". An
 *   untainted owner chat saves directly (OB-68's rule); a run nobody watched stages the
 *   save for the owner's decision (OB-64), approveable with `recipe.approve`.
 * - `recipe_list` / `recipe_delete` say what exists and remove one; delete is
 *   `destructive`, so it asks like any delete.
 *
 * Nothing here can overwrite a built-in (a file with its own id) or another user's recipe
 * (every query is scoped by the authenticated user).
 */
import {
  type Attachment,
  AttachmentId,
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

/** The five, offered together and never enableable on another bot. */
export const BOSS_RECIPE_TOOLS: ReadonlySet<string> = new Set([
  RECIPE_DRAFT_TOOL,
  RECIPE_TEST_TOOL,
  RECIPE_SAVE_TOOL,
  RECIPE_LIST_TOOL,
  RECIPE_DELETE_TOOL,
]);

/** Tests one draft may run in an hour (the card's limit). */
export const RECIPE_TESTS_PER_HOUR = 10;
/** Drafts one owner may keep, so a steered run cannot fill the table. */
export const MAX_RECIPES = 64;

const HOUR = 60 * 60 * 1000;

/** Plain words for a capability slot, as a card finishes its sentence with. */
const SLOT_WORDS: Readonly<Record<Recipe["slot"], string>> = {
  stt: "transcribe audio",
  tts: "speak text",
  image: "make images",
  video: "make videos",
  x_search: "search X",
  web_search: "search the web",
};

/** A name, the way a card or a tool can show it: cleaned, one line, capped. */
function plain(text: string, max = 80): string {
  const clean = stripInvisible(text).replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/** The fixed class a capability result's error code names, when it is a recipe class. */
function classOfCode(code: string | undefined): RecipeErrorClass | undefined {
  if (!code?.startsWith("recipe_")) return undefined;
  const name = code.slice("recipe_".length);
  return (RECIPE_ERROR_CLASSES as readonly string[]).includes(name)
    ? (name as RecipeErrorClass)
    : undefined;
}

/** Hosts joined for a sentence: "a, b and c", with the rest counted. */
function hostWords(hosts: readonly string[]): string {
  const shown = hosts.slice(0, 4).map((host) => plain(host, 80));
  if (hosts.length > shown.length)
    shown.push(`${hosts.length - shown.length} more`);
  return shown.length <= 1
    ? (shown[0] ?? "")
    : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

/** A key looked up by handle or by the name a person gave it. */
function findItem(
  items: readonly VaultItem[],
  wanted: string,
): VaultItem | null {
  const text = wanted.trim();
  const byId = items.find((item) => item.id === text);
  if (byId) return byId;
  const matches = items.filter((item) => item.name.trim() === text);
  return matches[0] ?? null;
}

/** The owner's active API keys a recipe could run with. Never reads a value. */
function keysFor(
  items: readonly VaultItem[],
  recipe: Pick<Recipe, "service">,
): VaultItem[] {
  return items.filter(
    (item) =>
      item.type === "api_key" &&
      item.status === "active" &&
      (recipe.service === "custom" || item.service === recipe.service),
  );
}

export interface RecipeToolsOptions {
  recipes: RecipesRepo;
  ownerId: UserId;
  /** The owner's keys, with the bot rules and the SV-11 host binding. */
  vaultItems: Pick<VaultItems, "list" | "resolveForBot" | "bindHost">;
  attachments: AttachmentStore;
  /** Asks a person before a key is sent to a host it is not tied to (SV-11). */
  alwaysAsk?: (call: CallToAuthorize) => Promise<Authorization>;
  /** Tells open clients a recipe changed; the event is also the broken notification. */
  changed?: (userId: UserId, view: RecipeView) => void;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  logger?: Pick<Logger, "addSecret">;
  now?: () => number;
  /** Default {@link RECIPE_TESTS_PER_HOUR}; tests inject a smaller one. */
  testsPerHour?: number;
  /** Default {@link MAX_RECIPES}. */
  maxRecipes?: number;
}

const draftParams = z
  .object({
    recipe: z
      .record(z.string(), z.unknown())
      .describe("The whole bokybot.recipe/1 document"),
    id: z
      .string()
      .regex(/^rcp_[A-Za-z0-9]{6,64}$/, "a recipe id")
      .optional()
      .describe(
        "An existing recipe of yours to draft the next version of; omit for a new one",
      ),
  })
  .strict();

const testParams = z
  .object({
    draftId: z
      .string()
      .regex(/^rcp_[A-Za-z0-9]{6,64}$/, "a recipe id")
      .describe("The draft from recipe_draft"),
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

const saveParams = z
  .object({
    draftId: z.string().regex(/^rcp_[A-Za-z0-9]{6,64}$/, "a recipe id"),
  })
  .strict();

const listParams = z.object({}).strict();

const deleteParams = z
  .object({
    id: z.string().regex(/^rcp_[A-Za-z0-9]{6,64}$/, "a recipe id"),
  })
  .strict();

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
  /** Sliding windows per (user, recipe); in memory, so a restart only forgets a limit. */
  const testTimes = new Map<string, number[]>();

  /** The owner's primary bot, on a run of the owner's own; nothing else. */
  const offeredTo = (userId: UserId, bot?: Bot) =>
    userId === options.ownerId &&
    bot !== undefined &&
    bot.primary === true &&
    bot.userId === userId &&
    bot.visibility === "personal" &&
    (bot.sharedWith?.length ?? 0) === 0;

  const notYours = (tool: string) =>
    toolError(
      "not_allowed",
      `${tool}: only the owner's own primary bot can do this`,
    );

  const changed = (userId: UserId, view: RecipeView) => {
    try {
      options.changed?.(userId, view);
    } catch {
      // A subscriber's failure must not undo a saved draft or recipe.
    }
  };

  /** The published, offerable recipes; drafts (including a pending save) never are. */
  const entries = (userId: UserId): RecipeEntry[] =>
    recipes.list(userId).flatMap((stored) => {
      if (!stored.published || stored.view.status === "draft") return [];
      return [
        {
          id: stored.view.id,
          recipe: stored.published,
          status: stored.view.status === "broken" ? "broken" : "active",
        },
      ];
    });

  const documentOf = (stored: StoredRecipe): Recipe | undefined =>
    stored.draft ?? stored.published;

  /**
   * Real use from a capability call (the service reports it): three `shape`/`not_found`
   * failures in a row mark the recipe broken and tell its owner once. A tool result that
   * just crossed that line also says so, so the bot answers with the news.
   */
  const reportUse = (
    userId: UserId,
    recipeId: string,
    result: CapabilityResult,
  ): void => {
    const id = RecipeId.safeParse(recipeId);
    if (!id.success) return;
    const errorClass =
      result.status === "ok" ? undefined : classOfCode(result.error?.code);
    const changedUse = recipes.recordUse(
      userId,
      id.data,
      result.status === "ok",
      errorClass,
      now(),
    );
    if (!changedUse?.justBroke) return;
    changed(userId, changedUse.recipe.view);
    const name = plain(changedUse.recipe.view.name, 60);
    result.output =
      `${result.output}\n\n"${name}" stopped working — ask Boss to fix it.`.trim();
  };

  /** Takes one of the hour's test slots, or false when the draft is over its limit. */
  const takeTestSlot = (userId: UserId, id: RecipeId): boolean => {
    const at = now();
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

  /** Reads the key for a test, asking a person first for any host it is not tied to. */
  const keyFor = async (
    args: z.infer<typeof testParams>,
    ctx: HubToolContext,
    recipe: Recipe,
    item: VaultItem,
  ): Promise<{ key: string; tiedHosts: string[] } | HubToolResult> => {
    let current =
      vaultItems.list(ctx.userId).find((found) => found.id === item.id) ?? item;
    const untied = untiedRecipeHosts(recipe, current.hosts ?? []);
    if (untied.length > 0) {
      const sentence = `Needs your OK to send "${plain(current.name)}" to ${hostWords(untied)}.`;
      if (ctx.unattended) {
        return toolError(
          "needs_approval",
          `${RECIPE_TEST_TOOL}: ${sentence} A routine can't ask; ask the user in a conversation first.`,
        );
      }
      if (
        options.alwaysAsk === undefined ||
        ctx.runId === undefined ||
        ctx.callId === undefined
      ) {
        return toolError(
          "needs_person",
          `${RECIPE_TEST_TOOL}: ${sentence} Ask the user in a conversation whether the key may go to ${hostWords(untied)}, then approve it in Settings.`,
        );
      }
      const { runId, callId } = ctx;
      let decision: Authorization;
      try {
        decision = await options.alwaysAsk({
          userId: ctx.userId,
          bot: ctx.bot,
          runId,
          tool: testDef.spec,
          // The card shows these; they never hold the value.
          args: { draftId: args.draftId, vaultItem: plain(current.name) },
          deviceId: undefined,
          risk: "read",
          tainted: ctx.tainted,
          ...(ctx.emailRun ? { emailRun: true } : {}),
          ...(ctx.externalApp ? { externalApp: true } : {}),
          callId,
          signal: ctx.signal,
          summary: `Let "${plain(current.name)}" be sent to ${hostWords(untied)}? BokyBot will remember ${untied.length === 1 ? "this site" : "these sites"} for this key.`,
        });
      } catch {
        return toolError(
          "needs_person",
          `${RECIPE_TEST_TOOL}: ${sentence} The approval could not be asked; try again in a conversation.`,
        );
      }
      if (decision.decision !== "allow") {
        return toolError(
          "denied",
          `${RECIPE_TEST_TOOL}: the user did not approve sending that key to ${hostWords(untied)}.`,
        );
      }
      // The person approved the key they saw, for those sites. Re-read the item so a
      // revoked or replaced key binds nothing, then remember exactly those hosts (SV-11).
      const fresh = vaultItems
        .list(ctx.userId)
        .find((found) => found.id === current.id);
      if (fresh?.status !== "active" || fresh.type !== "api_key") {
        return toolError(
          "unknown_key",
          `${RECIPE_TEST_TOOL}: the key changed while the card was waiting; ask again.`,
        );
      }
      for (const host of untied) {
        if (!vaultItems.bindHost(ctx.userId, fresh.id, host, now())) {
          return toolError(
            "unknown_key",
            `${RECIPE_TEST_TOOL}: that key could not be bound to ${plain(host, 80)}; nothing was sent.`,
          );
        }
      }
      current =
        vaultItems.list(ctx.userId).find((found) => found.id === fresh.id) ??
        fresh;
    }
    // The engine checks every host again; this is the read that only happens after it.
    const use = vaultItems.resolveForBot(
      { userId: ctx.userId, bot: { id: ctx.bot.id, userId: ctx.bot.userId } },
      current.id,
      { type: "api_key", tool: RECIPE_TEST_TOOL },
    );
    if ("error" in use)
      return toolError("unknown_key", `${RECIPE_TEST_TOOL}: ${use.error}`);
    options.logger?.addSecret(use.values.key);
    return { key: use.values.key, tiedHosts: current.hosts ?? [] };
  };

  /** The model a test runs with, reading a live list when the recipe only has one. */
  const modelFor = async (
    recipe: Recipe,
    key: string,
    tiedHosts: readonly string[],
    signal: AbortSignal,
  ): Promise<string> => {
    if (recipe.models?.static)
      return recipe.models.default ?? recipe.models.static[0] ?? "";
    if (recipe.models?.default && !recipe.models.list)
      return recipe.models.default;
    if (recipe.models?.list) {
      const models = await recipeModels(recipe, {
        key,
        tiedHosts,
        signal,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.lookup ? { lookup: options.lookup } : {}),
      });
      return recipe.models.default ?? models[0] ?? "";
    }
    return "";
  };

  const draftTool: HubTool = {
    def: draftDef,
    source: "hub",
    taints: false,
    offeredTo,
    summarize: (args) =>
      `Draft the recipe "${plain(String((args.recipe as Record<string, unknown> | undefined)?.name ?? "a recipe"))}"`,
    async run(args, ctx) {
      if (!offeredTo(ctx.userId, ctx.bot)) return notYours(RECIPE_DRAFT_TOOL);
      const parsed = draftParams.safeParse(args);
      if (!parsed.success)
        return toolError(
          "invalid_args",
          `${RECIPE_DRAFT_TOOL}: give the whole recipe document`,
        );
      const checked = validateRecipe(parsed.data.recipe);
      if (!checked.ok) {
        return toolError(
          "invalid_recipe",
          `${RECIPE_DRAFT_TOOL}: ${clipOutput(checked.errors.join("; "), 4000).output}`,
        );
      }
      let stored: StoredRecipe | null;
      if (parsed.data.id !== undefined) {
        stored = recipes.draft(
          ctx.userId,
          parsed.data.id as RecipeId,
          checked.recipe,
          now(),
        );
        if (!stored)
          return toolError(
            "not_found",
            `${RECIPE_DRAFT_TOOL}: no recipe of yours by that id`,
          );
      } else {
        if (recipes.list(ctx.userId).length >= maxRecipes)
          return toolError(
            "too_many_recipes",
            `${RECIPE_DRAFT_TOOL}: too many recipes are kept; delete one first`,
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
  };

  const testTool: HubTool = {
    def: testDef,
    // The diagnosis carries the far end's key names and its own field names; that is
    // outside text, so the run is tainted and a later save asks a person (INV-10/INV-15).
    source: "web",
    taints: true,
    offeredTo,
    summarize: (args) => `Test the recipe draft ${String(args.draftId ?? "")}`,
    async run(args, ctx) {
      if (!offeredTo(ctx.userId, ctx.bot)) return notYours(RECIPE_TEST_TOOL);
      const parsed = testParams.safeParse(args);
      if (!parsed.success)
        return toolError(
          "invalid_args",
          `${RECIPE_TEST_TOOL}: give the draft id and the key's name or handle`,
        );
      const stored = recipes.get(ctx.userId, parsed.data.draftId as RecipeId);
      const recipe = stored ? documentOf(stored) : undefined;
      if (!stored || !recipe)
        return toolError(
          "not_found",
          `${RECIPE_TEST_TOOL}: no draft of yours by that id`,
        );
      const item = findItem(vaultItems.list(ctx.userId), parsed.data.vaultItem);
      if (item?.type !== "api_key" || item.status !== "active")
        return toolError(
          "unknown_key",
          `${RECIPE_TEST_TOOL}: no active API key with that name`,
        );
      if (recipe.service !== "custom" && recipe.service !== item.service)
        return toolError(
          "wrong_key",
          `${RECIPE_TEST_TOOL}: that key belongs to a different service than this recipe`,
        );
      // A transcription recipe's `{{audio}}` is one uploaded part, as a bot's own call
      // would get it (U-23): the attachment must be the caller's and must be audio.
      let attachment: Blob | undefined;
      if (parsed.data.input?.attachmentId !== undefined) {
        const id = AttachmentId.safeParse(parsed.data.input.attachmentId);
        const row = id.success
          ? options.attachments.get(ctx.userId, id.data)
          : null;
        if (!row?.mediaType.startsWith("audio/"))
          return toolError(
            "invalid_args",
            `${RECIPE_TEST_TOOL}: no such audio attachment`,
          );
        attachment = Bun.file(options.attachments.fileFor(row.id), {
          type: row.mediaType,
        });
      }
      const prepared = await keyFor(parsed.data, ctx, recipe, item);
      if ("status" in prepared && prepared.status === "error") return prepared;
      const { key, tiedHosts } = prepared as {
        key: string;
        tiedHosts: string[];
      };
      if (!takeTestSlot(ctx.userId, stored.view.id))
        return toolError(
          "rate_limited",
          `${RECIPE_TEST_TOOL}: ${testsPerHour} tests for one draft an hour is the limit; wait before trying again`,
        );
      let model = "";
      try {
        model = await modelFor(recipe, key, tiedHosts, ctx.signal);
      } catch (e) {
        return toolError(
          "recipe_models",
          `${RECIPE_TEST_TOOL}: the recipe's model list could not be read (${e instanceof Error ? plain(e.message, 200) : "unknown"})`,
        );
      }
      const text = parsed.data.input?.text ?? recipe.test?.prompt;
      const result = await runRecipe(
        recipe,
        text === undefined ? {} : { text },
        {
          key,
          tiedHosts,
          model,
          slot: recipe.slot,
          signal: ctx.signal,
          diagnose: true,
          ...(attachment ? { attachment } : {}),
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.lookup ? { lookup: options.lookup } : {}),
          now,
        },
      );
      const errorClass =
        result.diagnosis?.errorClass ??
        (result.status === "ok" ? undefined : classOfCode(result.error?.code));
      // Sol's review of #496: the result belongs to the draft that ran, not to whatever
      // draft carries this id now; a replaced draft gets no result and must be tested.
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
      if (updated) changed(ctx.userId, updated.view);
      else
        return toolError(
          "draft_changed",
          `${RECIPE_TEST_TOOL}: the draft changed while it was being tested, so this result doesn't count; test the current draft`,
        );

      let attachments: Attachment[] | undefined;
      if (result.media) {
        try {
          const savedAttachment = await options.attachments.save(
            ctx.userId,
            (ctx.callId ?? newId("toolCall")) as ToolCallId,
            result.media,
          );
          attachments = [savedAttachment];
        } catch {
          // The diagnosis still says media was produced; only the preview is lost.
        }
      }
      const diagnosis = result.diagnosis;
      const output = {
        ok: result.status === "ok",
        ...(errorClass === undefined ? {} : { errorClass }),
        ...(diagnosis === undefined
          ? {}
          : {
              calls: diagnosis.calls.map((call) => ({
                method: call.method,
                path: call.path,
                status: call.status,
                ...(call.shape === undefined ? {} : { shape: call.shape }),
              })),
              fields: diagnosis.fields,
              polls: diagnosis.polls,
            }),
        ...(result.media
          ? {
              media: {
                type: result.media.mediaType,
                bytes: result.media.bytes.byteLength,
                attached: attachments !== undefined,
              },
            }
          : {}),
        ...(result.status === "ok" ? {} : { message: result.output }),
      };
      return {
        status: "ok",
        output: JSON.stringify(output),
        truncated: false,
        ...(attachments ? { attachments } : {}),
      };
    },
  };

  /** The card's plain sentence: the recipe, its capability, the key and every host. */
  const saveSummary = (
    args: Record<string, unknown>,
    userId: UserId,
  ): string => {
    const id = typeof args.draftId === "string" ? args.draftId : "";
    const stored = /^rcp_[A-Za-z0-9]{6,64}$/.test(id)
      ? recipes.get(userId, id as RecipeId)
      : null;
    const recipe = stored ? documentOf(stored) : undefined;
    if (!recipe) return "Save a capability recipe";
    const keys = keysFor(vaultItems.list(userId), recipe);
    const serviceName = vaultService(recipe.service)?.name;
    const keyWords =
      keys.length === 0
        ? "a key you add later"
        : keys.length === 1
          ? `your key "${plain(keys[0]?.name ?? "")}"`
          : `your ${serviceName ? `${plain(serviceName)} ` : ""}keys (${keys
              .slice(0, 3)
              .map((key) => `"${plain(key.name, 40)}"`)
              .join(", ")}${keys.length > 3 ? ", …" : ""})`;
    return `Save the recipe "${plain(recipe.name)}": it sends ${keyWords} to ${hostWords(recipe.hosts)} only, to ${SLOT_WORDS[recipe.slot]}.`;
  };

  const saveTool: HubTool = {
    def: saveDef,
    source: "hub",
    taints: false,
    offeredTo,
    summarize: saveSummary,
    async run(args, ctx) {
      if (!offeredTo(ctx.userId, ctx.bot)) return notYours(RECIPE_SAVE_TOOL);
      const parsed = saveParams.safeParse(args);
      if (!parsed.success)
        return toolError(
          "invalid_args",
          `${RECIPE_SAVE_TOOL}: give the draft id`,
        );
      const stored = recipes.get(ctx.userId, parsed.data.draftId as RecipeId);
      if (!stored?.draft)
        return toolError(
          "not_found",
          `${RECIPE_SAVE_TOOL}: no draft of yours by that id`,
        );
      if (stored.view.lastTest?.ok !== true) {
        return toolError(
          "not_tested",
          `${RECIPE_SAVE_TOOL}: this draft's last test did not pass, or it has none; test it with recipe_test and fix it first`,
        );
      }
      // OB-64/OB-78c: a run nobody watched never publishes; the owner approves it later.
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
        return toolError(
          "not_found",
          `${RECIPE_SAVE_TOOL}: the draft disappeared while saving; ask again`,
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
  };

  const listTool: HubTool = {
    def: listDef,
    source: "hub",
    taints: false,
    offeredTo,
    async run(_args, ctx) {
      if (!offeredTo(ctx.userId, ctx.bot)) return notYours(RECIPE_LIST_TOOL);
      return ok({
        recipes: recipes.list(ctx.userId).map((stored) => ({
          id: stored.view.id,
          name: stored.view.name,
          slot: stored.view.slot,
          service: stored.view.service,
          hosts: stored.view.hosts,
          status: stored.view.status,
          version: stored.view.version,
          draft: stored.view.draft,
          pending: stored.view.pending === true,
          lastTest: stored.view.lastTest ?? null,
        })),
      });
    },
  };

  const deleteTool: HubTool = {
    def: deleteDef,
    source: "hub",
    taints: false,
    offeredTo,
    summarize: (args, userId) => {
      const id = typeof args.id === "string" ? args.id : "";
      const stored = /^rcp_[A-Za-z0-9]{6,64}$/.test(id)
        ? recipes.get(userId, id as RecipeId)
        : null;
      return stored
        ? `Delete the recipe "${plain(stored.view.name)}" and its saved versions`
        : "Delete a capability recipe";
    },
    async run(args, ctx) {
      if (!offeredTo(ctx.userId, ctx.bot)) return notYours(RECIPE_DELETE_TOOL);
      const parsed = deleteParams.safeParse(args);
      if (!parsed.success)
        return toolError(
          "invalid_args",
          `${RECIPE_DELETE_TOOL}: give the recipe id`,
        );
      const deleted = recipes.remove(ctx.userId, parsed.data.id as RecipeId);
      return ok({ deleted });
    },
  };

  const tools = [draftTool, testTool, saveTool, listTool, deleteTool];

  /** The four owner-only client methods the Capabilities screen (OB-78d) reads. */
  const handler: ConnectionHandler = {
    client: {
      methods: {
        "recipe.list": (conn: ClientConnection) => {
          if (conn.identity.userId !== options.ownerId)
            throw new RpcError(
              ErrorCode.Forbidden,
              "only the Hub owner builds capability recipes",
            );
          return {
            recipes: recipes
              .list(conn.identity.userId)
              .slice(0, maxRecipes)
              .map((stored) => stored.view),
          };
        },
        "recipe.get": (conn: ClientConnection, params) => {
          if (conn.identity.userId !== options.ownerId)
            throw new RpcError(
              ErrorCode.Forbidden,
              "only the Hub owner builds capability recipes",
            );
          const stored = recipes.get(conn.identity.userId, params.id);
          if (!stored) throw new RpcError(ErrorCode.NotFound, "not found");
          return {
            recipe: stored.view,
            ...(stored.published ? { published: stored.published } : {}),
            ...(stored.draft ? { draft: stored.draft } : {}),
          };
        },
        "recipe.delete": (conn: ClientConnection, params) => {
          if (conn.identity.userId !== options.ownerId)
            throw new RpcError(
              ErrorCode.Forbidden,
              "only the Hub owner builds capability recipes",
            );
          return {
            deleted: recipes.remove(conn.identity.userId, params.id),
          };
        },
        "recipe.approve": (conn: ClientConnection, params) => {
          if (conn.identity.userId !== options.ownerId)
            throw new RpcError(
              ErrorCode.Forbidden,
              "only the Hub owner builds capability recipes",
            );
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
