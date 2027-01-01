/** RF-12: provider, memory, wiki, skill learner/curator, registry, recipes, and capability wiring. */
import type { Bot, RuntimeId, UserId } from "@bokybot/protocol";
import type { Approvals } from "../approvals/service.ts";
import { resolveUtilityModelForBot } from "../approvals/utility-model.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { antigravityMediaRun } from "../capabilities/antigravity.ts";
import { claudeCapabilityRun } from "../capabilities/claude.ts";
import { codexMediaRun } from "../capabilities/codex.ts";
import { grokCapabilityRun, grokMediaRun } from "../capabilities/grok.ts";
import { openAiCapabilityAdapters } from "../capabilities/openai-compatible.ts";
import { createRecipeTools } from "../capabilities/recipes/boss.ts";
import { loadBuiltinRecipes } from "../capabilities/recipes/builtin/index.ts";
import {
  type CapabilityAdapter,
  effectiveCapability,
} from "../capabilities/registry.ts";
import { createCapabilities } from "../capabilities/service.ts";
import {
  createFreeWebSearchBackend,
  FREE_WEB_SEARCH_LABEL,
} from "../capabilities/sources.ts";
import { xaiAdapters } from "../capabilities/xai.ts";
import { createProfileMemory } from "../memory/index.ts";
import { migrateProfileMemory } from "../memory/wiki/profile-migration.ts";
import { createWikiStaging } from "../memory/wiki/staging.ts";
import { createWikiStore } from "../memory/wiki/store.ts";
import {
  createProviderService,
  type ProviderService,
  resolveBotNativeWebSearch,
  shouldUseHubWebSearch,
} from "../providers/index.ts";
import { createRegistryService } from "../registry/service.ts";
import { codexSpawn } from "../runtimes/codex.ts";
import { createCurator, createLearner } from "../skills/index.ts";
import {
  type SearchBackend,
  searchBackendFor,
  toolError,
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
    ...(config.modelPrices ? { prices: config.modelPrices } : {}),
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
  freeWebSearchBackend?: SearchBackend;
  modelFor: ModelFor;
  providers: ProviderService;
  quarantine: WireApprovals["quarantine"];
  approvals: Approvals;
  vaultItems: VaultItems;
  runtimes: () => WireRuntimes;
}

export interface WireCapabilities {
  memory: ReturnType<typeof createProfileMemory>;
  wiki: ReturnType<typeof createWikiStore>;
  wikiStaging: ReturnType<typeof createWikiStaging>;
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
  const runtimeRegistry = () => {
    const rt = deps.runtimes();
    const map: Partial<Record<RuntimeId, { nativeWebSearch?: boolean }>> = {
      "claude-code": rt.claudeCode,
      codex: rt.codex,
      grok: rt.grok,
      antigravity: rt.antigravity,
      opencode: rt.opencode,
      commandcode: rt.commandcode,
    };
    return {
      get: (id: RuntimeId) => map[id],
    };
  };
  const search = searchBackendFor(config.webSearch);
  const freeFallback =
    deps.freeWebSearchBackend ?? createFreeWebSearchBackend();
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
      antigravityMediaRun: antigravityMediaRun({
        dataDir: config.dataDir,
        env,
        detect: () => deps.runtimes().antigravity.detect(),
      }),
      codexMediaRun: codexMediaRun({
        dataDir: config.dataDir,
        env,
        detect: () => deps.runtimes().codex.detect(),
        auth: () => deps.runtimes().codexAuth(),
        spawn: (argv, o) =>
          codexSpawn(deps.runtimes().isolation.wrap(argv, o.env, o.cwd), o),
      }),
      vaultItems,
      recipes: () => [
        ...builtinRecipes.recipes,
        ...bossRecipes.entries(BOOTSTRAP_USER_ID),
      ],
      reportRecipeUse: (recipeId, result) =>
        bossRecipes.reportUse(BOOTSTRAP_USER_ID, recipeId, result),
      nativeWebSearch: (bot) =>
        resolveBotNativeWebSearch(bot, runtimeRegistry()).supported,
      defaultWebSearchLabel: (bot) => {
        if (search && bot.userId === BOOTSTRAP_USER_ID) {
          return `${config.webSearch?.provider ?? "configured"} web search`;
        }
        if (vaultItems.webSearchItems(bot.userId).length > 0) {
          return "Secret Vault web search";
        }
        return FREE_WEB_SEARCH_LABEL;
      },
      freeWebSearchBackend: freeFallback,
      logger,
      now,
    },
  });
  const freeOnly = webSearchTool(freeFallback);
  const operatorSearch = search ? webSearchTool(search) : undefined;
  const vaultSearch = vaultWebSearchTool({
    items: vaultItems,
    logger,
    fallbackBackend: freeFallback,
  });
  const capabilityTools = capabilities.tools.map((tool) => {
    if (tool.def.spec.name !== "web_search") return tool;
    const selected = (bot?: Bot) =>
      effectiveCapability("web_search", capabilities.selections(), bot);
    const useHub = (bot?: Bot) =>
      shouldUseHubWebSearch({
        bot,
        runtimes: runtimeRegistry(),
        hubOverrideNative: capabilities.webSearchOverrideNative(),
      });
    const activeSelection = (bot?: Bot) => {
      const sel = selected(bot);
      if (!sel) return undefined;
      const resolved = capabilities.resolve("web_search", bot, sel);
      if ("error" in resolved) {
        // Explicit per-bot override fails closed when broken; stale Hub-level selections
        // fall back cleanly to legacy/free search so non-search API brains are never stranded.
        if (bot?.capabilities?.web_search !== undefined)
          return "broken" as const;
        return undefined;
      }
      return sel;
    };
    return {
      ...tool,
      def: freeOnly.def,
      offeredTo: (userId: UserId, bot?: Bot) => {
        if (!bot) return false;
        if (!useHub(bot)) return false;
        const active = activeSelection(bot);
        if (active === "broken") return false;
        if (active) return tool.offeredTo?.(userId, bot) ?? true;
        return true;
      },
      run: (args, ctx) => {
        if (ctx.bot && !useHub(ctx.bot)) {
          return Promise.resolve(
            toolError(
              "tool_unavailable",
              "web_search is handled natively by this bot's brain",
            ),
          );
        }
        const active = activeSelection(ctx.bot);
        if (active === "broken") {
          return tool.run({ text: args.query }, ctx);
        }
        if (active) {
          return tool.run({ text: args.query }, ctx);
        }
        // Tenant isolation: operator `config.webSearch` credentials serve only the Hub owner's
        // own bots; member bots use their own vault items + keyless free fallback; shared-bot
        // runs use keyless free search so neither owner nor caller keys cross user boundaries.
        const isOwnerBotRun =
          ctx.userId === BOOTSTRAP_USER_ID &&
          ctx.bot.userId === BOOTSTRAP_USER_ID;
        if (isOwnerBotRun) {
          return (operatorSearch ?? vaultSearch).run(args, ctx);
        }
        if (ctx.bot.userId === ctx.userId) {
          return vaultSearch.run(args, ctx);
        }
        return freeOnly.run(args, ctx);
      },
    } satisfies typeof tool;
  });
  return {
    memory,
    wiki,
    wikiStaging,
    learner,
    curator,
    registry,
    bossRecipes,
    capabilities,
    capabilityTools,
  };
}
