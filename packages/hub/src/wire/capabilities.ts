/** RF-12: provider, memory, wiki, skill learner/curator, registry, recipes, and capability wiring. */
import type { Bot, UserId } from "@bokybot/protocol";
import type { Approvals } from "../approvals/service.ts";
import { resolveUtilityModelForBot } from "../approvals/utility-model.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { claudeCapabilityRun } from "../capabilities/claude.ts";
import { grokCapabilityRun, grokMediaRun } from "../capabilities/grok.ts";
import { openAiCapabilityAdapters } from "../capabilities/openai-compatible.ts";
import { createRecipeTools } from "../capabilities/recipes/boss.ts";
import { loadBuiltinRecipes } from "../capabilities/recipes/builtin/index.ts";
import {
  type CapabilityAdapter,
  effectiveCapability,
} from "../capabilities/registry.ts";
import { createCapabilities } from "../capabilities/service.ts";
import { xaiAdapters } from "../capabilities/xai.ts";
import {
  createProfileMemory,
  createRecall,
  recallProvider,
} from "../memory/index.ts";
import { migrateProfileMemory } from "../memory/wiki/profile-migration.ts";
import { createWikiStaging } from "../memory/wiki/staging.ts";
import { createWikiStore } from "../memory/wiki/store.ts";
import {
  createProviderService,
  type ProviderService,
} from "../providers/index.ts";
import { createRegistryService } from "../registry/service.ts";
import { createCurator, createLearner } from "../skills/index.ts";
import {
  searchBackendFor,
  vaultWebSearchTool,
  webSearchTool,
} from "../tools/index.ts";
import { EXTERNAL_REFRESH_MS, isExternalRef } from "../vault/external.ts";
import type { VaultItems } from "../vault-items/index.ts";
import type { ModelFor, WireContext } from "./common.ts";
import type { WireRuntimes } from "./runtimes.ts";
import type { WireApprovals } from "./security.ts";
import type { WireStorage } from "./storage.ts";

export interface WireProvidersDeps extends WireContext {
  boot: WireStorage;
  onHarnessChange: () => void;
}

export interface WireProviders {
  providers: ProviderService;
  refreshTimer: ReturnType<typeof setInterval> | undefined;
}

export async function wireProviders(
  deps: WireProvidersDeps,
): Promise<WireProviders> {
  const { config, logger } = deps;
  const { storage, stream, vault, external } = deps.boot;
  const providers = createProviderService({
    storage,
    stream,
    vault,
    logger,
    ...(config.subscriptions ? { subscriptions: config.subscriptions } : {}),
    isOwner: (userId: UserId) => userId === BOOTSTRAP_USER_ID,
    ...(external ? { external } : {}),
    onChange: deps.onHarnessChange,
  });
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  if (external) {
    for (const p of storage.providers.list(BOOTSTRAP_USER_ID)) {
      if (p.secretRef && isExternalRef(p.secretRef)) {
        await external.load(p.secretRef).catch(() => {
          logger.warn("a provider's external secret couldn't be read", {
            providerId: p.id,
          });
        });
      }
    }
    refreshTimer = setInterval(
      () => void external.refresh(),
      EXTERNAL_REFRESH_MS,
    );
    refreshTimer.unref?.();
  }
  return { providers, refreshTimer };
}

export interface WireCapabilitiesDeps extends WireContext {
  boot: WireStorage;
  capabilityAdapters?: readonly CapabilityAdapter[];
  modelFor: ModelFor;
  providers: ProviderService;
  quarantine: WireApprovals["quarantine"];
  approvals: Approvals;
  vaultItems: VaultItems;
  runtimes: () => WireRuntimes;
}

export interface WireCapabilities {
  memory: ReturnType<typeof createProfileMemory>;
  extraction: { provider: string; model: string } | undefined;
  wiki: ReturnType<typeof createWikiStore>;
  wikiStaging: ReturnType<typeof createWikiStaging>;
  memoryProvider: ReturnType<typeof recallProvider> | null;
  recall: ReturnType<typeof createRecall> | undefined;
  learner: ReturnType<typeof createLearner>;
  curator: ReturnType<typeof createCurator>;
  registry: Awaited<ReturnType<typeof createRegistryService>>;
  bossRecipes: ReturnType<typeof createRecipeTools>;
  capabilities: ReturnType<typeof createCapabilities>;
  capabilityTools: ReturnType<typeof createCapabilities>["tools"];
}

export async function wireCapabilities(
  deps: WireCapabilitiesDeps,
): Promise<WireCapabilities> {
  const { config, logger, now, modelFor, quarantine, approvals, vaultItems } =
    deps;
  const { storage, stream, skillsDir, skills, reloadSkills, attachments } =
    deps.boot;
  const isOwner = (userId: UserId) => userId === BOOTSTRAP_USER_ID;
  const memory = createProfileMemory(storage, {
    nameOf: (userId) => storage.users.get(userId)?.displayName ?? "",
    ...(config.memoryWriteApproval ? { writeApproval: true } : {}),
    now,
  });
  const extraction =
    config.memory?.provider === "hindsight"
      ? { provider: config.memory.llmProvider, model: config.memory.llmModel }
      : undefined;
  const wiki = createWikiStore({ dataDir: config.dataDir });
  const wikiStaging = createWikiStaging({ db: storage.db, wiki, now });
  await migrateProfileMemory({
    storage,
    wiki,
    logger,
    ownerId: BOOTSTRAP_USER_ID,
    now,
  });
  const env = config.runtimeEnv ?? {};
  const memoryProvider = config.memory
    ? recallProvider(config.memory, storage.db, {
        dataDir: config.dataDir,
        env,
      })
    : null;
  const recall = memoryProvider
    ? createRecall({
        provider: memoryProvider,
        storage,
        logger,
        now,
        ...(extraction ? { extraction } : {}),
      })
    : undefined;
  if (config.memory?.provider === "hindsight" && config.memory.apiKey) {
    logger.addSecret(config.memory.apiKey);
  }
  const skillBase = {
    storage,
    provider: modelFor,
    skillsDir,
    skills,
    reload: reloadSkills,
    isOwner,
    logger,
    now,
  };
  const learnerProvider = resolveUtilityModelForBot({
    storage,
    modelFor,
    resolveRef: (userId, ref, botId) =>
      deps.providers.resolveRef(userId, ref, botId, undefined, userId),
  });
  const learner = createLearner({
    ...skillBase,
    provider: learnerProvider,
    stream,
    hold: quarantine.hold,
  });
  const curator = createCurator({
    ...skillBase,
    ownerUserId: BOOTSTRAP_USER_ID,
  });
  const registry = await createRegistryService({
    storage,
    skillsDir,
    skills,
    reload: reloadSkills,
    isOwner,
  });
  logger.info("the registry index verified", {
    entries: registry.entries().length,
  });
  const builtinRecipes = loadBuiltinRecipes();
  for (const bad of builtinRecipes.errors) {
    logger.warn("a built-in recipe did not load", { file: bad.file });
  }
  const bossRecipes = createRecipeTools({
    recipes: storage.recipes,
    ownerId: BOOTSTRAP_USER_ID,
    vaultItems,
    attachments,
    alwaysAsk: (call) => approvals.alwaysAskFor(call),
    changed: (userId, view) => {
      stream.commit((emit) => {
        emit(userId, { type: "recipe.changed", data: { recipe: view } });
      });
    },
    logger,
    now,
  });
  const capabilities = createCapabilities({
    storage,
    ownerId: BOOTSTRAP_USER_ID,
    adapters: deps.capabilityAdapters ?? [
      ...xaiAdapters({ fetch: deps.providers.capabilityFetch }),
      ...openAiCapabilityAdapters({
        providerFetch: deps.providers.capabilityFetch,
      }),
    ],
    attachments,
    sources: {
      brains: async () =>
        (await deps.runtimes().brains.summary(BOOTSTRAP_USER_ID)).brains,
      grokRun: grokCapabilityRun({
        dataDir: config.dataDir,
        env,
        detect: () => deps.runtimes().grok.detect(),
      }),
      grokMediaRun: grokMediaRun({
        dataDir: config.dataDir,
        env,
        detect: () => deps.runtimes().grok.detect(),
      }),
      claudeRun: claudeCapabilityRun({
        dataDir: config.dataDir,
        env,
        detect: () => deps.runtimes().claudeCode.detect(),
      }),
      vaultItems,
      recipes: () => [
        ...builtinRecipes.recipes,
        ...bossRecipes.entries(BOOTSTRAP_USER_ID),
      ],
      reportRecipeUse: (recipeId, result) =>
        bossRecipes.reportUse(BOOTSTRAP_USER_ID, recipeId, result),
      logger,
      now,
    },
  });
  const search = searchBackendFor(config.webSearch);
  const vaultSearch = vaultWebSearchTool({ items: vaultItems, logger });
  const capabilityTools = capabilities.tools.map((tool) => {
    if (tool.def.spec.name !== "web_search") return tool;
    const legacy = search ? webSearchTool(search) : vaultSearch;
    const selected = (bot?: Bot) =>
      effectiveCapability("web_search", capabilities.selections(), bot);
    return {
      ...tool,
      def: legacy.def,
      offeredTo: (userId: UserId, bot?: Bot) =>
        selected(bot)
          ? (tool.offeredTo?.(userId, bot) ?? true)
          : (bot?.tools.includes("web_search") ?? false),
      run: (args, ctx) =>
        selected(ctx.bot)
          ? tool.run({ text: args.query }, ctx)
          : legacy.run(args, ctx),
    } satisfies typeof tool;
  });
  return {
    memory,
    extraction,
    wiki,
    wikiStaging,
    memoryProvider,
    recall,
    learner,
    curator,
    registry,
    bossRecipes,
    capabilities,
    capabilityTools,
  };
}
