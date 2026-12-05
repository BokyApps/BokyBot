/**
 * RF-12: the Hub's capability wiring, extracted verbatim from `assemble.ts`, in two steps:
 * `wireProviders` opens the provider service (with its OB-58 harness invalidation hook) and
 * the owner's dev teams; `wireCapabilities` builds memory and the wiki (M-04/M-05, OB-59,
 * OB-64), the skill learner and curator and the signed registry (H-42, K-03, H-52), Boss's
 * recipes (OB-78), the capability service and its tools (OB-69).
 */

import type { Bot, UserId } from "@bokybot/protocol";
import type { Approvals } from "../approvals/service.ts";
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
import { createDevTeamService } from "../devteam/service.ts";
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
  /** OB-58: API-key harness readiness comes from these providers; the scanner wires later. */
  onHarnessChange: () => void;
}

export interface WireProviders {
  providers: ProviderService;
  devTeams: ReturnType<typeof createDevTeamService>;
  /** Providers pointing at OpenBao are kept fresh (H-19); cleared on close. */
  refreshTimer: ReturnType<typeof setInterval> | undefined;
}

export async function wireProviders(
  deps: WireProvidersDeps,
): Promise<WireProviders> {
  const { config, logger, now } = deps;
  const { storage, stream, vault, external } = deps.boot;
  // OB-58: the provider service is built before the harness scanner, so its change
  // callbacks reach it through this, wired by `assembleHub` once the runtimes exist.
  const providers = createProviderService({
    storage,
    stream,
    vault,
    logger,
    ...(config.subscriptions ? { subscriptions: config.subscriptions } : {}),
    // The owner is the claimed bootstrap user (H-10); members never are (H-11).
    isOwner: (userId: UserId) => userId === BOOTSTRAP_USER_ID,
    ...(external ? { external } : {}),
    // OB-58: API-key harness readiness comes from these providers (`claudeAuth`).
    onChange: deps.onHarnessChange,
  });
  // H-69: the owner's Project Mode dev team, every model checked against the providers (H-16).
  const devTeams = createDevTeamService({
    storage,
    isOwner: (userId: UserId) => userId === BOOTSTRAP_USER_ID,
    now,
  });
  // Providers already pointing at OpenBao: fetch their keys now, then keep them fresh.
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
  return { providers, devTeams, refreshTimer };
}

export interface WireCapabilitiesDeps extends WireContext {
  boot: WireStorage;
  /** The scripted capability adapters a test passes in place of the real ones. */
  capabilityAdapters?: readonly CapabilityAdapter[];
  /** H-13: the run user's own model, for the learner and the curator. */
  modelFor: ModelFor;
  providers: ProviderService;
  /** H-42: a drafted skill is held like any other credential a run found. */
  quarantine: WireApprovals["quarantine"];
  approvals: Approvals;
  vaultItems: VaultItems;
  /** OB-69: the managed runtimes wire after this; every source closure reads them lazily. */
  runtimes: () => WireRuntimes;
}

export interface WireCapabilities {
  memory: ReturnType<typeof createProfileMemory>;
  /** M-06: Hindsight's own extraction model, when the provider is Hindsight. */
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
  const memory = createProfileMemory(storage, {
    nameOf: (userId) => storage.users.get(userId)?.displayName ?? "",
    ...(config.memoryWriteApproval ? { writeApproval: true } : {}),
    now,
  });
  // M-06: Hindsight's own extraction model, disclosed in the log and in the memory screen.
  const extraction =
    config.memory?.provider === "hindsight"
      ? {
          provider: config.memory.llmProvider,
          model: config.memory.llmModel,
        }
      : undefined;
  // M-04/M-05: recall through the configured memory provider (Hindsight by default, or
  // the local SQLite one for a Hub with no extra service).
  // OB-21/OB-30: one wiki store, for the bots' tools and the Memory screen alike, so its
  // per-user write queue covers both.
  const wiki = createWikiStore({ dataDir: config.dataDir });
  // OB-64: a wiki change from a tainted or unattended run waits for its user here, beside
  // the store whose pages it will write once they approve it.
  const wikiStaging = createWikiStaging({ db: storage.db, wiki, now });
  // OB-59: profile memory moved into the wiki. Once per user; the memory rows stay for
  // rollback and a second start writes nothing. A failure is logged and retried next start.
  await migrateProfileMemory({
    storage,
    wiki,
    logger,
    ownerId: BOOTSTRAP_USER_ID,
    now,
  });
  const memoryProvider = config.memory
    ? recallProvider(config.memory, storage.db, {
        dataDir: config.dataDir,
        env: config.runtimeEnv ?? {},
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

  // H-42: the owner's complex runs draft skills, installed only once approved.
  const learner = createLearner({
    storage,
    stream,
    provider: modelFor,
    skillsDir,
    skills,
    reload: reloadSkills,
    isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
    logger,
    hold: quarantine.hold,
    now,
  });

  // K-03: the curator counts skill use, disables what goes stale, and drafts the merges and
  // removals that keep the library from growing without bound. It is the owner's library.
  const curator = createCurator({
    storage,
    skillsDir,
    skills,
    reload: reloadSkills,
    provider: modelFor,
    isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
    ownerUserId: BOOTSTRAP_USER_ID,
    logger,
    now,
  });

  // H-52: the signed skill and plugin registry. An unusable bundled index fails
  // startup loudly rather than offering unsigned entries.
  const registry = await createRegistryService({
    storage,
    skillsDir,
    skills,
    reload: reloadSkills,
    isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
  });
  logger.info("the registry index verified", {
    entries: registry.entries().length,
  });

  // OB-78b: the recipes the repository ships, read once and validated. A bad file is
  // skipped here (a test is what keeps a release clean), so it never takes the Hub down.
  const builtinRecipes = loadBuiltinRecipes();
  for (const bad of builtinRecipes.errors)
    logger.warn("a built-in recipe did not load", { file: bad.file });
  // OB-78c: Boss builds capability recipes on the fly. The tools are the owner's own
  // primary bot's (the loop offers them there and nowhere else), write the per-user table,
  // and reuse the vault's first-use card and the OB-64 staging rule rather than inventing a
  // second consent flow. A status change is an event so the screen and the owner's phone
  // hear about a recipe that stopped working.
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
    // OB-69: the other three sources. Each closure runs after this object is built; the
    // pool, the harness scan and the Grok adapter are declared further down.
    sources: {
      brains: async () =>
        (await deps.runtimes().brains.summary(BOOTSTRAP_USER_ID)).brains,
      pool: () => deps.runtimes().cliProxy?.endpoint() ?? null,
      // OB-69d: the pooled account's model prefix, for a pinned source.
      pin: (runtimeId, accountId) =>
        deps.runtimes().poolable(runtimeId)
          ? deps.runtimes().pinFor(runtimeId, accountId)
          : Promise.resolve(null),
      poolCodexReady: async () => {
        const management = deps.runtimes().cliProxy?.management();
        if (!management) return false;
        try {
          return (await management.credentials()).some(
            (c) => c.provider === "codex" && !c.disabled && !c.unavailable,
          );
        } catch {
          return false;
        }
      },
      grokRun: grokCapabilityRun({
        dataDir: config.dataDir,
        env: config.runtimeEnv ?? {},
        detect: () => deps.runtimes().grok.detect(),
        // Deferred like `detect`: the pool and pin live in the runtimes' wiring.
        pool: (accountId) => deps.runtimes().poolRoute("grok")(accountId),
        pin: (accountId) => deps.runtimes().pinFor("grok", accountId),
      }),
      // OB-69c: Grok's own image tool, in the same account home.
      grokMediaRun: grokMediaRun({
        dataDir: config.dataDir,
        env: config.runtimeEnv ?? {},
        detect: () => deps.runtimes().grok.detect(),
        pool: (accountId) => deps.runtimes().poolRoute("grok")(accountId),
        pin: (accountId) => deps.runtimes().pinFor("grok", accountId),
      }),
      // OB-69b: Claude Code's own WebSearch, in the account's own home. `claudeCode` is
      // wired after this; this closure runs only after the whole assembly is built.
      claudeRun: claudeCapabilityRun({
        dataDir: config.dataDir,
        env: config.runtimeEnv ?? {},
        detect: () => deps.runtimes().claudeCode.detect(),
        // Deferred like `detect`: the pool lives in the runtimes' wiring.
        pool: (accountId) =>
          deps.runtimes().poolRoute("claude-code")(accountId),
      }),
      vaultItems,
      // OB-78c: the built-ins plus the owner's saved recipes; a function so a save is
      // offered without a restart. A pending or draft recipe is never in this list.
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
  // H-22: the operator's search backend, if one is configured (config.ts).
  const search = searchBackendFor(config.webSearch);
  // SV-05: with no operator backend, `web_search` takes the run user's own Tavily, Brave
  // or Exa key from the Secret Vault, resolved per call (the item's bots apply).
  const vaultSearch = vaultWebSearchTool({ items: vaultItems, logger });
  const capabilityTools = capabilities.tools.map((tool) => {
    if (tool.def.spec.name !== "web_search") return tool;
    const legacy = search ? webSearchTool(search) : vaultSearch;
    const selected = (bot?: Bot) =>
      effectiveCapability("web_search", capabilities.selections(), bot);
    // H-22: keep the existing query schema and backend until a slot is selected. Without
    // an operator backend the same slot is the Vault's, and a bot that enables
    // `web_search` still sees it when no key is there: the tool says how to add one (SV-05).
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
