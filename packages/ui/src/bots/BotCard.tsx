/**
 * OB-40: one bot in Settings' bots list, as a card. The whole card is the button that opens
 * the bot's config: its owner reads who the bot is and what it runs on at a glance. A bot
 * someone else shares is the same card with nothing to open (the Hub refuses changes to it).
 *
 * Every line here is text off the Hub: the name, the instructions and the model id are
 * rendered as text children, never as markup.
 */
import type { Bot, Device, HarnessId, ProviderView } from "@bokybot/protocol";
import {
  classifyBotTosSharingRisk,
  isBotShared,
  modelEnabled,
} from "@bokybot/protocol";
import { HARNESS_NAMES } from "../brains/BrainCards.tsx";
import { DisabledModelWarning } from "../brains/ProviderModels";
import { ACCESS_LABEL, deviceNames } from "./BotAccess.tsx";
import { BotAvatar } from "./BotAvatar.tsx";
import { TosBanRiskBanner } from "./TosSharingWarning.tsx";

const wraps = "min-w-0 wrap-anywhere";

/** A reasoning level as the owner reads it: "high" → "High". */
const level = (s: string | undefined): string | undefined =>
  s === undefined ? undefined : s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The card's "Brain:" line: the harness and its model, or the API model, with the level the
 * bot runs at. A bot with nothing of its own has no brain (OB-89: there is no Hub default).
 */
export function brainCardLine(b: Bot): string {
  if (b.brain && b.brain.kind !== "api") {
    const name =
      HARNESS_NAMES[b.brain.runtimeId as HarnessId] ?? b.brain.runtimeId;
    const parts = [
      b.brain.model,
      level(b.brain.reasoning as string | undefined),
    ].filter((p): p is string => p !== undefined && p !== "");
    return parts.length > 0 ? `${name} (${parts.join(", ")})` : name;
  }
  if (b.model) {
    const reasoning = level(b.reasoningEffort);
    return reasoning ? `${b.model.model} (${reasoning})` : b.model.model;
  }
  return b.modelPresetId ? "Named model" : "No brain: pick one";
}

export interface BotCardProps {
  bot: Bot;
  /** The owner's own devices, so "Device Access:" names them. */
  devices: readonly Device[];
  /** The providers, so a disabled model can say so. */
  providers: readonly ProviderView[];
  /** The caller's own bot: the card is a button that opens the config. Otherwise read-only. */
  canEdit: boolean;
  onOpen: (opener: HTMLElement) => void;
  /**
   * Multi-user S3: a member's own bot that can be shared (not full access, not their
   * primary bot) gets a Share button that opens the sharing controls.
   */
  onShare?: ((opener: HTMLElement) => void) | undefined;
  /**
   * Owned, private, non-primary bots can be promoted to the caller's primary bot.
   */
  onSetPrimary?: ((opener: HTMLElement) => void) | undefined;
  settingPrimary?: boolean;
}

export function BotCard({
  bot,
  devices,
  providers,
  canEdit,
  onOpen,
  onShare,
  onSetPrimary,
  settingPrimary = false,
}: BotCardProps) {
  const personality = bot.personality;
  const disabled =
    bot.model !== undefined &&
    !modelEnabled(
      bot.model.model,
      providers.find((p) => p.id === bot.model?.providerId)?.modelFilter,
    );
  const tosRiskyBrains =
    canEdit && isBotShared(bot)
      ? classifyBotTosSharingRisk(bot, { providers })
      : [];

  const body = (
    <>
      {disabled ? <DisabledModelWarning /> : null}
      {tosRiskyBrains.length > 0 ? (
        <span className="mb-2 block">
          <TosBanRiskBanner
            riskyBrains={tosRiskyBrains}
            context="bot_card"
            compact
          />
        </span>
      ) : null}
      {/* Avatar | details | chevron on every width, as the owner's reference card;
          the details split into two columns from md up. */}
      <span className="flex items-start gap-3 md:gap-4">
        {/* U-12: the bot's face, as the chat shows it beside its answers. */}
        <BotAvatar
          avatar={bot.avatar}
          className="size-16 shrink-0 md:size-20"
        />
        <span className="flex min-w-0 flex-1 flex-col gap-2 md:flex-row md:gap-6">
          <span className="flex min-w-0 flex-col gap-1 md:flex-1">
            <span className="flex flex-wrap items-center gap-2">
              <span
                className={`text-lg font-semibold text-fg ${wraps}`}
                dir="auto"
              >
                {bot.name}
              </span>
              {bot.primary === true && canEdit ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/40 bg-accent/15 px-2.5 py-0.5 text-xs font-semibold text-accent">
                  <span aria-hidden="true">★</span>
                  Primary
                </span>
              ) : null}
            </span>
            <span className="flex min-w-0 flex-col gap-0.5 text-sm text-muted">
              <span className={wraps}>
                <strong className="font-semibold text-fg">Brain:</strong>{" "}
                {brainCardLine(bot)}
              </span>
              <span>
                <strong className="font-semibold text-fg">Security:</strong>{" "}
                {ACCESS_LABEL[bot.sandbox.mode]}
              </span>
              <span className={wraps}>
                <strong className="font-semibold text-fg">
                  Device Access:
                </strong>{" "}
                {deviceNames(devices, bot.allowedDevices)}
              </span>
              {(bot.repos?.length ?? 0) > 0 ? (
                <span className={wraps}>
                  <strong className="font-semibold text-fg">
                    Repositories:
                  </strong>{" "}
                  {(bot.repos ?? [])
                    .slice(0, 3)
                    .map((r) => `${r.owner}/${r.name}`)
                    .join(", ")}
                  {(bot.repos?.length ?? 0) > 3
                    ? ` +${(bot.repos?.length ?? 0) - 3} more`
                    : ""}
                </span>
              ) : null}
            </span>
          </span>
          <span className="flex min-w-0 flex-col gap-1 text-sm text-muted md:flex-1">
            <span className={`line-clamp-3 ${wraps}`} dir="auto">
              <strong className="font-semibold text-fg">Instructions:</strong>{" "}
              {bot.instructions || "No instructions yet."}
            </span>
            {/* OB-41: the personality line, when the bot has one. */}
            {personality !== undefined && personality !== "" ? (
              <span className={`line-clamp-3 ${wraps}`} dir="auto">
                <strong className="font-semibold text-fg">Personality:</strong>{" "}
                {personality}
              </span>
            ) : null}
          </span>
        </span>
        {canEdit ? (
          <span aria-hidden="true" className="shrink-0 self-center text-muted">
            <svg
              viewBox="0 0 20 20"
              className="size-5 shrink-0"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
            >
              <title>Open</title>
              <path
                d="M7 4l6 6-6 6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
        ) : null}
      </span>
    </>
  );

  if (!canEdit)
    return (
      <div className="flex flex-col gap-2 rounded-card border border-border bg-surface p-4">
        {body}
        {onShare ? (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              id={`bot-share-${bot.id}`}
              className="min-h-11 rounded-card border border-border px-4 py-2 text-sm font-medium text-fg hover:bg-surface-2"
              onClick={(e) => onShare(e.currentTarget)}
            >
              Share
            </button>
            <span className="text-sm text-muted">
              {isBotShared(bot)
                ? `Shared with ${bot.sharedWith?.length ?? 0} ${
                    bot.sharedWith?.length === 1 ? "person" : "people"
                  }`
                : "Only you use this bot"}
            </span>
          </div>
        ) : null}
      </div>
    );

  if (onSetPrimary || onShare) {
    return (
      <div className="flex flex-col rounded-card border border-border bg-surface transition-colors hover:border-accent/60">
        <button
          type="button"
          id={`bot-edit-${bot.id}`}
          aria-label={`Configure ${bot.name}`}
          onClick={(e) => onOpen(e.currentTarget)}
          className="flex w-full cursor-pointer flex-col gap-2 rounded-t-card p-4 text-left transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {body}
        </button>
        <div className="flex flex-wrap items-center gap-2 border-t border-border/70 px-4 py-2.5">
          {onSetPrimary ? (
            <button
              type="button"
              id={`bot-set-primary-${bot.id}`}
              disabled={settingPrimary}
              onClick={(e) => onSetPrimary(e.currentTarget)}
              className="min-h-10 rounded-card border border-border bg-bg px-3 py-1.5 text-sm font-medium text-fg transition-colors hover:border-accent hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
            >
              {settingPrimary ? "Updating…" : "Set as primary bot"}
            </button>
          ) : null}
          {onShare ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                id={`bot-share-${bot.id}`}
                className="min-h-10 rounded-card border border-border bg-bg px-3 py-1.5 text-sm font-medium text-fg transition-colors hover:border-accent hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                onClick={(e) => onShare(e.currentTarget)}
              >
                Share
              </button>
              <span className="text-sm text-muted">
                {isBotShared(bot)
                  ? `Shared with ${bot.sharedWith?.length ?? 0} ${
                      bot.sharedWith?.length === 1 ? "person" : "people"
                    }`
                  : "Only you use this bot"}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <button
      type="button"
      id={`bot-edit-${bot.id}`}
      aria-label={`Configure ${bot.name}`}
      onClick={(e) => onOpen(e.currentTarget)}
      className="flex w-full cursor-pointer flex-col gap-2 rounded-card border border-border bg-surface p-4 text-left transition-colors hover:border-accent hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      {body}
    </button>
  );
}
