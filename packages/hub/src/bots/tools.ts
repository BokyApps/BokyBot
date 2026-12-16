/**
 * OB-01 (Sarel 2026-10-31): bots manage bots. "My main bot should be able to set up and
 * create more bots as I ask", on whatever brain fits ("Just create"). The OpenBot behaviour
 * (`create_agent`, `update_profile`, `list_models`, `read_agent`), in our own code:
 *
 * - `list_brains`: the brains this Hub has, as `brain.list` has them, with their models
 *   and reasoning levels. Never a key, an account email or a folder.
 * - `read_bot`: one of the user's own bots: profile, brain, tools and skills.
 * - `create_bot` / `update_bot`: a bot's profile (name, instructions, avatar, brain, model,
 *   reasoning), through `BotAuthoring` and so through `bot.create`'s own checks.
 *
 * INV-08's one exception: these may change a bot's profile, never its power. A bot made here
 * is personal and sandboxed, reaches at most its creator's devices, and holds only tools and
 * skills its creator has;
 * an update can't touch tools, devices, sandbox, sharing, trust or approvals. Writes are
 * `write` risk, so the user's approval mode decides as for any write, and a tainted run asks
 * (INV-10). Only the Hub owner's runs are offered them, as only the owner manages bots.
 *
 * OB-68 (Sarel 2026-11-13): on the owner's own primary bot, in the owner's own chat run, the
 * creates and profile updates are `config.change` calls: reading the owner's own
 * configuration does not turn that instruction into an approval card. Anything read from
 * outside still does, and a tainted one then asks a person, never Boss. A routine's run
 * changes nothing, and deleting stays destructive, so Auto sends it to Boss for review.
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
import type { HubTool, HubToolResult } from "../tools/types.ts";
import type { AuthoredProfile, BotAuthoring } from "./manage.ts";

export const LIST_BRAINS_TOOL = "list_brains";
export const READ_BOT_TOOL = "read_bot";
export const CREATE_BOT_TOOL = "create_bot";
export const UPDATE_BOT_TOOL = "update_bot";
export const DELETE_BOT_TOOL = "delete_bot";

/** The four, which the primary bot always gets and a new bot never inherits. */
export const BOT_AUTHORING_TOOLS: ReadonlySet<string> = new Set([
  LIST_BRAINS_TOOL,
  READ_BOT_TOOL,
  CREATE_BOT_TOOL,
  UPDATE_BOT_TOOL,
  DELETE_BOT_TOOL,
]);

/** Models listed per brain without a `query`; a provider like OpenRouter has hundreds. */
export const MODELS_PER_BRAIN = 25;
/** Models a `query` returns at most. */
export const MODELS_PER_QUERY = 40;

const brainParams = {
  brain: z
    .string()
    .min(1)
    .max(160)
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
    "List the brains this Hub can give a bot: each one's id, kind (a harness such as Claude Code or Codex, or an API provider), whether it is ready, its models and each model's reasoning levels. Pass `query` to search the models by name.",
  params: z.object({
    query: z.string().min(1).max(80).optional(),
  }),
  targetable: false,
  risk: "read",
});

export const readBotDef = defineTool({
  name: READ_BOT_TOOL,
  description:
    "Read one of the user's bots: its name, instructions, personality, avatar, brain, model, reasoning, tools and skills. Name it by id or by its name.",
  params: z.object({ bot: z.string().min(1).max(160) }),
  targetable: false,
  risk: "read",
});

export const createBotDef = defineTool({
  name: CREATE_BOT_TOOL,
  description:
    "Create a new bot for the user. Give it a name and instructions (its role and how it works), and optionally a personality (its voice and tone). Pick a brain, model and reasoning level from list_brains that suit the role; without one it gets your own brain. It gets your tools unless you list fewer, none of your devices, and a sandbox; the user can widen those in Settings.",
  params: z.object({
    name: BotFields.shape.name,
    ...profileParams,
    ...brainParams,
    tools: z
      .array(z.string().min(1).max(64))
      .max(64)
      .describe("A subset of your own tools; absent, all of them")
      .optional(),
    skills: z
      .array(z.string().min(1).max(64))
      .max(64)
      .describe("A subset of your own skills; absent, none")
      .optional(),
  }),
  targetable: false,
  risk: "write",
});

export const updateBotDef = defineTool({
  name: UPDATE_BOT_TOOL,
  description:
    "Change one of the user's bots (yourself too): its name, instructions, personality, avatar, or its brain, model and reasoning (from list_brains). Only the fields you pass change. It can't change a bot's tools, devices, sandbox or sharing: the user does that in Settings.",
  params: z.object({
    bot: z.string().min(1).max(160),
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
    "Delete one of the user's bots when they ask you to: the bot and every chat with it are deleted outright, as Settings' Delete does. It can't delete you (Boss), the bot asking, or a bot shared with other people (the user does that in Settings).",
  params: z.object({ bot: z.string().min(1).max(160) }),
  targetable: false,
  // OB-68: archiving a bot and its conversations is destructive, so Paranoid asks a person
  // and Auto has Boss review it (it used to be `write`, which ran unasked on a clean run).
  risk: "destructive",
});

export interface BotToolsOptions {
  isOwner: (userId: UserId) => boolean;
  /** `brain.list`'s answer for the user. */
  brains: (userId: UserId) => Promise<BrainList>;
  /** Read at call time: the bot manager is assembled after the tool list. */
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

/** Model-facing text: no email address, whatever a label was built from. */
const noEmail = (text: string) => text.replace(EMAIL, "[account]");

/**
 * The name a bot sees for a brain. A harness label is the scan's `<name> – <label or email>`
 * (OB-01 review: the email reached the model), so it is rebuilt from the runtime and the
 * account id; an API brain keeps the owner's provider name, scrubbed all the same.
 */
export function brainLabel(b: BrainView): string {
  if (b.ref.kind !== "harness") return noEmail(b.label);
  const name = HARNESS_NAMES[b.ref.runtimeId] ?? b.ref.runtimeId;
  return b.ref.accountId === "default"
    ? name
    : `${name} (${noEmail(b.ref.accountId)})`;
}

/** `brain.list`'s brain, for a bot to read: no account email (`brains.md`: status only). */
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
  const cap = words.length ? MODELS_PER_QUERY : MODELS_PER_BRAIN;
  const shown = matching.slice(0, cap);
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

/** A bot's brain as a bot reads it back: the id `list_brains` uses, plus model and effort. */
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
  // OB-89: no Hub default to name; the bot answers "pick a brain" until it gets one.
  return { brain: "none" };
}

/** One of the user's own bots, by id, or by a name only one of them has. */
function resolveBot(
  authoring: BotAuthoring,
  userId: UserId,
  ref: string,
): Bot | string {
  const byId = authoring.get(userId, ref as BotId);
  if (byId) return byId;
  const named = authoring
    .list(userId)
    .filter((b) => b.name.toLowerCase() === ref.trim().toLowerCase());
  if (named.length === 1 && named[0]) return named[0];
  return named.length > 1
    ? "bot: more than one bot has that name; name it by id"
    : "bot: no bot of yours by that id or name";
}

/**
 * The `brain`/`model`/`reasoning` a bot sent, as the `BotBrain` `bot.create` takes, checked
 * against the very list `list_brains` showed: only a ready brain, one of its models, one of
 * that model's levels. A refusal names the valid values, so the model can retry.
 */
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
    const ids = ready.map((b) => b.id).join(", ");
    return `brain: not a ready brain on this Hub; ready: ${ids || "none"}`;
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
  if (brain.ref.kind === "harness") {
    return {
      kind: "harness",
      runtimeId: brain.ref.runtimeId,
      accountId: brain.ref.accountId,
      ...(args.model ? { model: args.model } : {}),
      ...(args.reasoning ? { reasoning: args.reasoning } : {}),
    } as BotBrain;
  }
  return {
    kind: "api",
    providerId: brain.ref.providerId,
    ...(args.model ? { model: args.model } : {}),
    ...(args.reasoning ? { reasoning: args.reasoning } : {}),
  } as BotBrain;
}

/** An `RpcError` from the bot manager is written for the caller; anything else is not. */
async function guarded(
  work: () => Promise<HubToolResult>,
): Promise<HubToolResult> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof RpcError) return fail(e.message);
    throw e;
  }
}

/** A bot as the write tools report it: who it is now, never its instructions. */
const summary = (bot: Bot) => ({
  id: bot.id,
  name: bot.name,
  ...brainOf(bot),
});

export function botTools(options: BotToolsOptions): HubTool[] {
  // The owner's own runs only (INV-03: the run's user, never a parameter).
  const offeredTo = (userId: UserId, bot?: Bot) =>
    options.isOwner(userId) && (bot === undefined || bot.userId === userId);
  // Writes report only the Hub's own summary. The reads hand back text from outside the run:
  // model ids and labels from a provider's catalogue or a harness CLI, and instructions a
  // bot may have written. Both taint, so a write after them asks (INV-10, OB-01 review) —
  // except the owner's own bot changes OB-68 lets through, which `config` marks.
  const base = { source: "hub", taints: false, offeredTo } as const;

  const listBrains: HubTool = {
    ...base,
    source: "web",
    taints: true,
    config: { read: true },
    def: listBrainsDef,
    run: (args, ctx) =>
      guarded(async () => {
        if (!options.isOwner(ctx.userId)) return fail("not allowed");
        const query = typeof args.query === "string" ? args.query : undefined;
        const { brains } = await options.brains(ctx.userId);
        return ok({ brains: brains.map((b) => brainEntry(b, query)) });
      }),
  };

  const readBot: HubTool = {
    ...base,
    source: "model",
    taints: true,
    config: { read: true },
    def: readBotDef,
    run: (args, ctx) =>
      guarded(async () => {
        if (!options.isOwner(ctx.userId)) return fail("not allowed");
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
          tools: bot.tools,
          skills: bot.skills,
          ...(bot.primary ? { primary: true } : {}),
          ...(bot.id === ctx.bot.id ? { you: true } : {}),
          ...(bot.visibility === "shared" ? { shared: true } : {}),
        });
      }),
  };

  const createBot: HubTool = {
    ...base,
    config: {
      // OB-68: a new bot is the owner's own, personal and sandboxed (INV-08), so creating
      // one is the same kind of change as updating one. The loop adds the run conditions.
      change: (_args, ctx) =>
        options.isOwner(ctx.userId) && ctx.bot.userId === ctx.userId,
    },
    def: createBotDef,
    summarize: (args) =>
      `Create the bot "${String(args.name)}"${args.brain ? ` on ${String(args.brain)}${args.model ? ` · ${String(args.model)}` : ""}` : ""}`,
    run: (args, ctx) =>
      guarded(async () => {
        if (!options.isOwner(ctx.userId)) return fail("not allowed");
        // SEC-33/OB-68: a routine's run has nobody to ask, and it changes nothing here.
        if (ctx.unattended) {
          return fail("a routine's run can't change the user's bots");
        }
        const brain = await resolveBrain(options, ctx.userId, args);
        if (typeof brain === "string") return fail(brain);
        const profile: Parameters<BotAuthoring["create"]>[2] = {
          name: String(args.name),
          ...(typeof args.instructions === "string"
            ? { instructions: args.instructions }
            : {}),
          ...(typeof args.personality === "string"
            ? { personality: args.personality }
            : {}),
          ...(typeof args.avatar === "string" ? { avatar: args.avatar } : {}),
          ...(brain !== undefined ? { brain } : {}),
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
  };

  const updateBot: HubTool = {
    ...base,
    config: {
      // OB-68: a profile change on one of the owner's own bots. The target is resolved
      // again here, so an id the run can't see is never treated as the owner's own.
      change: (args, ctx) =>
        options.isOwner(ctx.userId) &&
        ctx.bot.userId === ctx.userId &&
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
      ].filter((f) => args[f] !== undefined);
      return `Change the bot "${String(args.bot)}": ${fields.join(", ") || "nothing"}`;
    },
    run: (args, ctx) =>
      guarded(async () => {
        if (!options.isOwner(ctx.userId)) return fail("not allowed");
        // SEC-33/OB-68: a routine's run has nobody to ask, and it changes nothing here.
        if (ctx.unattended) {
          return fail("a routine's run can't change the user's bots");
        }
        const target = resolveBot(
          options.authoring(),
          ctx.userId,
          String(args.bot),
        );
        if (typeof target === "string") return fail(target);
        const brain = await resolveBrain(options, ctx.userId, args);
        if (typeof brain === "string") return fail(brain);
        const profile: AuthoredProfile = {
          ...(typeof args.name === "string" ? { name: args.name } : {}),
          ...(typeof args.instructions === "string"
            ? { instructions: args.instructions }
            : {}),
          ...(typeof args.personality === "string"
            ? { personality: args.personality }
            : {}),
          ...(typeof args.avatar === "string" ? { avatar: args.avatar } : {}),
          ...(brain !== undefined ? { brain } : {}),
        };
        const { bot } = await options
          .authoring()
          .update(ctx.userId, target.id, profile, {
            botId: ctx.bot.id,
            runId: ctx.runId,
          });
        return ok({ updated: summary(bot) });
      }),
  };

  const deleteBot: HubTool = {
    ...base,
    def: deleteBotDef,
    summarize: (args) => `Delete the bot "${String(args.bot)}"`,
    run: (args, ctx) =>
      guarded(async () => {
        if (!options.isOwner(ctx.userId)) return fail("not allowed");
        // SEC-33/OB-68: a routine's run has nobody to ask, and deleting is destructive.
        if (ctx.unattended) {
          return fail("a routine's run can't change the user's bots");
        }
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
  };

  return [listBrains, readBot, createBot, updateBot, deleteBot];
}
