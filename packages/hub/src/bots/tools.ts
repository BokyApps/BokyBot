/**
 * OB-01/OB-68: owner-only bot authoring tools (`list_brains`, `read_bot`, `create_bot`,
 * `update_bot`, `delete_bot`). Profile changes only; never widens sandbox/sharing (INV-08).
 */
import {
  type Bot,
  type BotBrain,
  BotFields,
  type BotId,
  type BrainView,
  defineTool,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { BrainList } from "../runtimes/brains.ts";
import type { HubTool, HubToolContext, HubToolResult } from "../tools/types.ts";
import type { AuthoredProfile, BotAuthoring } from "./manage.ts";

export const LIST_BRAINS_TOOL = "list_brains";
export const READ_BOT_TOOL = "read_bot";
export const CREATE_BOT_TOOL = "create_bot";
export const UPDATE_BOT_TOOL = "update_bot";
export const DELETE_BOT_TOOL = "delete_bot";

export const BOT_AUTHORING_TOOLS: ReadonlySet<string> = new Set([
  LIST_BRAINS_TOOL,
  READ_BOT_TOOL,
  CREATE_BOT_TOOL,
  UPDATE_BOT_TOOL,
  DELETE_BOT_TOOL,
]);

export const MODELS_PER_BRAIN = 25;
export const MODELS_PER_QUERY = 40;

const botRef = z.string().min(1).max(160);
const brainParams = {
  brain: botRef
    .describe(
      'A brain id from list_brains, e.g. "harness:claude-code:default" or "api:openrouter"',
    )
    .optional(),
  model: z
    .string()
    .min(1)
    .max(200)
    .describe("One of that brain's models, from list_brains")
    .optional(),
  reasoning: z
    .string()
    .min(1)
    .max(32)
    .describe("One of that model's reasoning levels, from list_brains")
    .optional(),
  backupBrain: botRef
    .nullable()
    .describe("Optional backup brain id from list_brains (null clears it)")
    .optional(),
  backupModel: z
    .string()
    .min(1)
    .max(200)
    .describe("Model for backupBrain, from list_brains")
    .optional(),
  backupReasoning: z
    .string()
    .min(1)
    .max(32)
    .describe("Reasoning level for backupBrain, from list_brains")
    .optional(),
};
const profileParams = {
  instructions: BotFields.shape.instructions.describe(
    "Who the bot is and how it works: its system prompt",
  ),
  personality: BotFields.shape.personality.describe(
    "The bot's voice and tone, separate from its instructions",
  ),
  avatar: BotFields.shape.avatar,
};

export const listBrainsDef = defineTool({
  name: LIST_BRAINS_TOOL,
  description:
    "List the brains this Hub can give a bot: id, kind (harness or api), ready state, models and reasoning levels. Pass `query` to filter models by name.",
  params: z.object({ query: z.string().min(1).max(80).optional() }),
  targetable: false,
  risk: "read",
});

export const readBotDef = defineTool({
  name: READ_BOT_TOOL,
  description:
    "Read one of the user's bots (profile, brain, model, reasoning, tools, skills) by id or name.",
  params: z.object({ bot: botRef }),
  targetable: false,
  risk: "read",
});

export const createBotDef = defineTool({
  name: CREATE_BOT_TOOL,
  description:
    "Create a new personal sandboxed bot for the user. Without a brain it inherits yours; without tools it inherits yours minus authoring tools; no devices widened.",
  params: z.object({
    name: BotFields.shape.name,
    ...profileParams,
    ...brainParams,
    tools: z
      .array(z.string().min(1).max(64))
      .max(64)
      .describe("Subset of your own tools; absent, all of them")
      .optional(),
    skills: z
      .array(z.string().min(1).max(64))
      .max(64)
      .describe("Subset of your own skills; absent, none")
      .optional(),
  }),
  targetable: false,
  risk: "write",
});

export const updateBotDef = defineTool({
  name: UPDATE_BOT_TOOL,
  description:
    "Update profile fields (name, instructions, personality, avatar, brain, model, reasoning) on one of the user's bots. Cannot change tools, devices, sandbox or sharing.",
  params: z.object({
    bot: botRef,
    name: BotFields.shape.name.optional(),
    ...profileParams,
    ...brainParams,
  }),
  targetable: false,
  risk: "write",
});

export const deleteBotDef = defineTool({
  name: DELETE_BOT_TOOL,
  description:
    "Delete one of the user's personal bots and all its chats outright. Cannot delete your primary bot, yourself, or a shared bot.",
  params: z.object({ bot: botRef }),
  targetable: false,
  risk: "destructive",
});

export interface BotToolsOptions {
  isOwner: (userId: UserId) => boolean;
  brains: (userId: UserId) => Promise<BrainList>;
  authoring: () => BotAuthoring;
}

const ok = (value: unknown): HubToolResult => ({
  status: "ok",
  output: JSON.stringify(value),
  truncated: false,
});
const fail = (message: string): HubToolResult => ({
  status: "error",
  output: message,
  truncated: false,
  error: { code: "invalid_args", message },
});

const HARNESS_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  opencode: "OpenCode",
};
const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+/g;
const noEmail = (text: string) => text.replace(EMAIL, "[account]");

export function brainLabel(b: BrainView): string {
  if (b.ref.kind !== "harness") return noEmail(b.label);
  const name = HARNESS_NAMES[b.ref.runtimeId] ?? b.ref.runtimeId;
  return b.ref.accountId === "default"
    ? name
    : `${name} (${noEmail(b.ref.accountId)})`;
}

function brainEntry(
  b: BrainView,
  query: string | undefined,
): Record<string, unknown> {
  const words = query?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  const matching = words.length
    ? b.models.filter((m) =>
        words.every((w) =>
          `${m.id} ${m.label ?? ""}`.toLowerCase().includes(w),
        ),
      )
    : b.models;
  const shown = matching.slice(
    0,
    words.length ? MODELS_PER_QUERY : MODELS_PER_BRAIN,
  );
  return {
    id: b.id,
    kind: b.ref.kind,
    label: brainLabel(b),
    ready: b.ready,
    ...(b.reason ? { reason: noEmail(b.reason) } : {}),
    models: shown.map((m) => ({
      id: m.id,
      ...(m.label && m.label !== m.id ? { label: noEmail(m.label) } : {}),
      ...(m.reasoning.length ? { reasoning: m.reasoning } : {}),
    })),
    ...(matching.length > shown.length
      ? { moreModels: matching.length - shown.length }
      : {}),
  };
}

function brainOf(bot: Bot): Record<string, unknown> {
  if (bot.brain?.kind === "harness" || bot.brain?.kind === "runtime") {
    const accountId =
      "accountId" in bot.brain && bot.brain.accountId
        ? bot.brain.accountId
        : "default";
    return {
      brain: `harness:${bot.brain.runtimeId}:${accountId}`,
      ...(bot.brain.model ? { model: bot.brain.model } : {}),
      ...(bot.brain.reasoning ? { reasoning: bot.brain.reasoning } : {}),
    };
  }
  if (bot.model) {
    return {
      brain: `api:${bot.model.providerId}`,
      model: bot.model.model,
      ...(bot.reasoningEffort ? { reasoning: bot.reasoningEffort } : {}),
    };
  }
  return { brain: "none" };
}

function resolveBot(
  authoring: BotAuthoring,
  userId: UserId,
  ref: string,
): Bot | string {
  const byId = authoring.get(userId, ref as BotId);
  if (byId) return byId;
  const lower = ref.trim().toLowerCase();
  const named = authoring
    .list(userId)
    .filter((b) => b.name.toLowerCase() === lower);
  if (named.length === 1 && named[0]) return named[0];
  return named.length > 1
    ? "bot: more than one bot has that name; name it by id"
    : "bot: no bot of yours by that id or name";
}

async function resolveBrain(
  options: BotToolsOptions,
  userId: UserId,
  args: { brain?: string; model?: string; reasoning?: string },
): Promise<BotBrain | undefined | string> {
  if (args.brain === undefined) {
    return args.model || args.reasoning
      ? "brain: name the brain the model belongs to"
      : undefined;
  }
  const { brains } = await options.brains(userId);
  const ready = brains.filter((b) => b.ready);
  const brain = ready.find((b) => b.id === args.brain);
  if (!brain) {
    return `brain: not a ready brain on this Hub; ready: ${ready.map((b) => b.id).join(", ") || "none"}`;
  }
  const model = brain.models.find((m) => m.id === args.model);
  if (args.model && !model) {
    const some = brain.models
      .slice(0, 12)
      .map((m) => m.id)
      .join(", ");
    return `model: not one of ${brainLabel(brain)}'s models; for example: ${some}`;
  }
  if (brain.ref.kind === "api" && !args.model) {
    return `model: choose one of ${brainLabel(brain)}'s models (list_brains)`;
  }
  if (args.reasoning) {
    const levels = model?.reasoning ?? [];
    if (!levels.includes(args.reasoning)) {
      return levels.length
        ? `reasoning: one of ${levels.join(", ")}`
        : "reasoning: that model has no reasoning levels";
    }
  }
  const extras = {
    ...(args.model ? { model: args.model } : {}),
    ...(args.reasoning ? { reasoning: args.reasoning } : {}),
  };
  return (
    brain.ref.kind === "harness"
      ? {
          kind: "harness",
          runtimeId: brain.ref.runtimeId,
          accountId: brain.ref.accountId,
          ...extras,
        }
      : { kind: "api", providerId: brain.ref.providerId, ...extras }
  ) as BotBrain;
}

function backupBrainOf(bot: Bot): Record<string, unknown> {
  if (!bot.backupBrain) return {};
  if (
    bot.backupBrain.kind === "harness" ||
    bot.backupBrain.kind === "runtime"
  ) {
    const accountId =
      "accountId" in bot.backupBrain && bot.backupBrain.accountId
        ? bot.backupBrain.accountId
        : "default";
    return {
      backupBrain: `harness:${bot.backupBrain.runtimeId}:${accountId}`,
      ...(bot.backupBrain.model ? { backupModel: bot.backupBrain.model } : {}),
      ...(bot.backupBrain.reasoning
        ? { backupReasoning: bot.backupBrain.reasoning }
        : {}),
    };
  }
  if (bot.backupBrain.kind === "api" && bot.backupBrain.providerId) {
    return {
      backupBrain: `api:${bot.backupBrain.providerId}`,
      ...(bot.backupBrain.model ? { backupModel: bot.backupBrain.model } : {}),
      ...(bot.backupBrain.reasoning
        ? { backupReasoning: bot.backupBrain.reasoning }
        : {}),
    };
  }
  return {};
}

async function resolveBackupBrainArg(
  options: BotToolsOptions,
  userId: UserId,
  args: {
    backupBrain?: string | null;
    backupModel?: string;
    backupReasoning?: string;
  },
): Promise<BotBrain | null | undefined | string> {
  if (args.backupBrain === undefined) {
    return args.backupModel || args.backupReasoning
      ? "backupBrain: name the backup brain the model belongs to"
      : undefined;
  }
  if (args.backupBrain === null) return null;
  return resolveBrain(options, userId, {
    brain: args.backupBrain,
    ...(args.backupModel !== undefined ? { model: args.backupModel } : {}),
    ...(args.backupReasoning !== undefined
      ? { reasoning: args.backupReasoning }
      : {}),
  });
}

const summary = (bot: Bot) => ({
  id: bot.id,
  name: bot.name,
  ...brainOf(bot),
  ...backupBrainOf(bot),
});

function pickStrings<
  K extends "name" | "instructions" | "personality" | "avatar",
>(
  args: Record<string, unknown>,
  keys: readonly K[],
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const k of keys) {
    if (typeof args[k] === "string") out[k] = args[k];
  }
  return out;
}

const isPrivatePrimary = (userId: UserId, bot?: Bot): boolean =>
  bot !== undefined &&
  bot.primary === true &&
  bot.userId === userId &&
  bot.visibility === "personal" &&
  (bot.sharedWith?.length ?? 0) === 0;

export function botTools(options: BotToolsOptions): HubTool[] {
  const offeredTo = (userId: UserId, bot?: Bot) =>
    isPrivatePrimary(userId, bot);
  const base = { source: "hub", taints: false, offeredTo } as const;
  const runGuarded = async (
    ctx: HubToolContext,
    write: boolean,
    work: () => Promise<HubToolResult>,
  ): Promise<HubToolResult> => {
    try {
      if (!isPrivatePrimary(ctx.userId, ctx.bot)) return fail("not allowed");
      if (write && ctx.unattended) {
        return fail("a routine's run can't change the user's bots");
      }
      return await work();
    } catch (e) {
      if (e instanceof RpcError) return fail(e.message);
      throw e;
    }
  };
  const ownChange = (ctx: Pick<HubToolContext, "userId" | "bot">) =>
    isPrivatePrimary(ctx.userId, ctx.bot);

  return [
    {
      ...base,
      source: "web",
      taints: true,
      config: { read: true },
      def: listBrainsDef,
      run: (args, ctx) =>
        runGuarded(ctx, false, async () => {
          const query = typeof args.query === "string" ? args.query : undefined;
          const { brains } = await options.brains(ctx.userId);
          return ok({ brains: brains.map((b) => brainEntry(b, query)) });
        }),
    },
    {
      ...base,
      source: "model",
      taints: true,
      config: { read: true },
      def: readBotDef,
      run: (args, ctx) =>
        runGuarded(ctx, false, async () => {
          const bot = resolveBot(
            options.authoring(),
            ctx.userId,
            String(args.bot),
          );
          if (typeof bot === "string") return fail(bot);
          return ok({
            id: bot.id,
            name: bot.name,
            avatar: bot.avatar,
            instructions: bot.instructions,
            ...(bot.personality !== undefined
              ? { personality: bot.personality }
              : {}),
            ...brainOf(bot),
            ...backupBrainOf(bot),
            tools: bot.tools,
            skills: bot.skills,
            ...(bot.primary ? { primary: true } : {}),
            ...(bot.id === ctx.bot.id ? { you: true } : {}),
            ...(bot.visibility === "shared" ? { shared: true } : {}),
          });
        }),
    },
    {
      ...base,
      config: { change: (_args, ctx) => ownChange(ctx) },
      def: createBotDef,
      summarize: (args) =>
        `Create the bot "${String(args.name)}"${args.brain ? ` on ${String(args.brain)}${args.model ? ` · ${String(args.model)}` : ""}` : ""}`,
      run: (args, ctx) =>
        runGuarded(ctx, true, async () => {
          const brain = await resolveBrain(options, ctx.userId, args);
          if (typeof brain === "string") return fail(brain);
          const backupBrain = await resolveBackupBrainArg(
            options,
            ctx.userId,
            args,
          );
          if (typeof backupBrain === "string") return fail(backupBrain);
          const profile: Parameters<BotAuthoring["create"]>[2] = {
            name: String(args.name),
            ...pickStrings(args, ["instructions", "personality", "avatar"]),
            ...(brain !== undefined ? { brain } : {}),
            ...(backupBrain !== undefined ? { backupBrain } : {}),
            ...(Array.isArray(args.tools)
              ? { tools: args.tools.map(String) }
              : {}),
            ...(Array.isArray(args.skills)
              ? { skills: args.skills.map(String) }
              : {}),
          };
          const { bot } = await options
            .authoring()
            .create(ctx.userId, ctx.bot, profile, {
              botId: ctx.bot.id,
              runId: ctx.runId,
            });
          return ok({ created: summary(bot) });
        }),
    },
    {
      ...base,
      config: {
        change: (args, ctx) =>
          ownChange(ctx) &&
          typeof resolveBot(
            options.authoring(),
            ctx.userId,
            String(args.bot ?? ""),
          ) !== "string",
      },
      def: updateBotDef,
      summarize: (args) => {
        const fields = [
          "name",
          "instructions",
          "personality",
          "avatar",
          "brain",
          "backupBrain",
        ].filter((f) => args[f] !== undefined);
        return `Change the bot "${String(args.bot)}": ${fields.join(", ") || "nothing"}`;
      },
      run: (args, ctx) =>
        runGuarded(ctx, true, async () => {
          const target = resolveBot(
            options.authoring(),
            ctx.userId,
            String(args.bot),
          );
          if (typeof target === "string") return fail(target);
          const brain = await resolveBrain(options, ctx.userId, args);
          if (typeof brain === "string") return fail(brain);
          const backupBrain = await resolveBackupBrainArg(
            options,
            ctx.userId,
            args,
          );
          if (typeof backupBrain === "string") return fail(backupBrain);
          const profile: AuthoredProfile = {
            ...pickStrings(args, [
              "name",
              "instructions",
              "personality",
              "avatar",
            ]),
            ...(brain !== undefined ? { brain } : {}),
            ...(backupBrain !== undefined ? { backupBrain } : {}),
          };
          const { bot } = await options
            .authoring()
            .update(ctx.userId, target.id, profile, {
              botId: ctx.bot.id,
              runId: ctx.runId,
            });
          return ok({ updated: summary(bot) });
        }),
    },
    {
      ...base,
      def: deleteBotDef,
      summarize: (args) => `Delete the bot "${String(args.bot)}"`,
      run: (args, ctx) =>
        runGuarded(ctx, true, async () => {
          const target = resolveBot(
            options.authoring(),
            ctx.userId,
            String(args.bot),
          );
          if (typeof target === "string") return fail(target);
          const bot = options.authoring().delete(ctx.userId, target.id, {
            botId: ctx.bot.id,
            runId: ctx.runId,
          });
          return ok({ deleted: { id: bot.id, name: bot.name } });
        }),
    },
  ];
}
