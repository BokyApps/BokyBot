/**
 * Sharing a bot (multi-user S3). Any bot owner, not only the Hub owner, chooses who may use
 * their own bot and which of its devices those people inherit through it. The summary says
 * plainly what a recipient gets: these devices, only inside the bot's sandbox; risky actions
 * there wait for the owner; and never the owner's keys, vault, connectors, Git accounts or
 * wiki. A bot with full access can't be shared at all.
 *
 * Device and people names came off a socket: they go in as text children and nothing else.
 */
import type { Bot, Device, DeviceId, UserId } from "@bokybot/protocol";
import { useState } from "react";
import { sandboxScopeSummary } from "./BotAccess.tsx";

const primary =
  "min-h-11 rounded-card bg-accent px-4 py-2 text-sm font-semibold text-accent-fg disabled:opacity-60";
const secondary =
  "min-h-11 rounded-card border border-border px-4 py-2 text-sm disabled:opacity-60";

/** Someone a bot can be shared with, as `bot.shareTargets` names them. */
export interface SharePerson {
  userId: UserId;
  displayName: string;
}

/** What a sharing save sends up. `sharedDevices: null` inherits every bot device. */
export interface SharingPatch {
  sharedWith: UserId[];
  sharedDevices: DeviceId[] | null;
}

type ScopeBot = Pick<Bot, "allowedDevices" | "sandbox">;

/** The owner's own live devices this bot may use: the only ones it can share. */
export function shareableDevices(
  bot: Pick<Bot, "allowedDevices">,
  devices: readonly Device[],
): Device[] {
  return devices.filter(
    (d) =>
      d.revokedAt === undefined &&
      (bot.allowedDevices === "all" || bot.allowedDevices.includes(d.id)),
  );
}

/** The devices recipients inherit for a `sharedDevices` choice. */
export function inheritedDevicesFor(
  bot: Pick<Bot, "allowedDevices">,
  devices: readonly Device[],
  sharedDevices: readonly DeviceId[] | null | undefined,
): Device[] {
  const usable = shareableDevices(bot, devices);
  if (sharedDevices === null || sharedDevices === undefined) return usable;
  return usable.filter((d) => sharedDevices.includes(d.id));
}

/** One plain sentence of what the people a bot is shared with can reach through it. */
export function sharingSummary(
  bot: ScopeBot,
  devices: readonly Device[],
  sharedDevices: readonly DeviceId[] | null | undefined,
): string {
  if (bot.sandbox.mode === "host") {
    return "A bot with full access can't be shared. Choose Sandboxed or Folders first.";
  }
  const inherited = inheritedDevicesFor(bot, devices, sharedDevices);
  if (inherited.length === 0) {
    return "People you share with can chat with this bot, but it can't reach any of your devices for them.";
  }
  const names = inherited.map((d) => d.name).join(", ");
  return `People you share with can use ${names} through this bot, ${sandboxScopeSummary(
    bot.sandbox,
    devices,
  )}. Risky actions there wait for your approval. They never see these devices in their own list, and never get your keys, vault, connectors, Git accounts or wiki.`;
}

export interface SharedDeviceScopeProps {
  bot: ScopeBot;
  /** The bot owner's own devices. */
  devices: readonly Device[];
  value: readonly DeviceId[] | null;
  onChange: (next: DeviceId[] | null) => void;
  disabled?: boolean;
  /** Keeps the radio group's name unique on a page. */
  idPrefix: string;
}

/** Inherit every bot device (the default), pick some, or none; and what that grants. */
export function SharedDeviceScope({
  bot,
  devices,
  value,
  onChange,
  disabled = false,
  idPrefix,
}: SharedDeviceScopeProps) {
  const usable = shareableDevices(bot, devices);
  const choice =
    value === null ? "inherit" : value.length === 0 ? "none" : "some";
  const name = `${idPrefix}-shared-devices`;
  const toggle = (id: DeviceId, on: boolean) => {
    const current = value ?? [];
    onChange(
      on ? [...new Set([...current, id])] : current.filter((d) => d !== id),
    );
  };
  return (
    <fieldset
      className="flex flex-col gap-1"
      disabled={disabled || bot.sandbox.mode === "host"}
    >
      <legend className="text-sm font-medium">
        Devices they can use through this bot
      </legend>
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input
          type="radio"
          name={name}
          className="size-4"
          checked={choice === "inherit"}
          onChange={() => onChange(null)}
        />
        All of this bot's devices
      </label>
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input
          type="radio"
          name={name}
          className="size-4"
          checked={choice === "some"}
          disabled={usable.length === 0}
          onChange={() => onChange(usable.map((d) => d.id))}
        />
        Only the ones I pick
      </label>
      {choice === "some" ? (
        <div className="ms-6 flex flex-col">
          {usable.map((d) => (
            <label
              key={d.id}
              className="flex min-h-11 items-center gap-2 text-sm"
            >
              <input
                type="checkbox"
                className="size-4"
                checked={value?.includes(d.id) ?? false}
                onChange={(e) => toggle(d.id, e.currentTarget.checked)}
              />
              {d.name}
            </label>
          ))}
        </div>
      ) : null}
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input
          type="radio"
          name={name}
          className="size-4"
          checked={choice === "none"}
          onChange={() => onChange([])}
        />
        None
      </label>
      <p className="text-sm text-muted">
        {sharingSummary(bot, devices, value)}
      </p>
    </fieldset>
  );
}

export interface BotSharingPanelProps {
  bot: Bot;
  /** The bot owner's own devices. */
  devices: readonly Device[];
  /** Undefined while they are read. */
  people: readonly SharePerson[] | undefined;
  peopleError?: boolean;
  busy: boolean;
  onCancel: () => void;
  onSave: (patch: SharingPatch) => void;
}

/** A member sharing a bot they own: who may use it, and what it can reach for them. */
export function BotSharingPanel({
  bot,
  devices,
  people,
  peopleError = false,
  busy,
  onCancel,
  onSave,
}: BotSharingPanelProps) {
  const [sharedWith, setSharedWith] = useState<UserId[]>(bot.sharedWith ?? []);
  const [sharedDevices, setSharedDevices] = useState<DeviceId[] | null>(
    bot.sharedDevices ? [...bot.sharedDevices] : null,
  );
  const host = bot.sandbox.mode === "host";
  const toggle = (id: UserId, on: boolean) =>
    setSharedWith((prev) =>
      on ? [...new Set([...prev, id])] : prev.filter((u) => u !== id),
    );
  return (
    <section
      aria-labelledby={`share-${bot.id}`}
      className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4"
    >
      <h3 id={`share-${bot.id}`} className="text-base font-semibold">
        Share {bot.name}
      </h3>
      <p className="text-sm text-muted">
        The people you choose get their own chats with this bot. It uses your
        brain and you pay for it. They can't change the bot or see your other
        chats.
      </p>
      {host ? (
        <p className="text-sm text-muted">
          This bot has full access, so it can't be shared. Ask the Hub owner to
          switch it to Sandboxed or Folders first.
        </p>
      ) : null}
      <fieldset className="flex flex-col" disabled={busy || host}>
        <legend className="text-sm font-medium">Who can use it</legend>
        {peopleError ? (
          <p role="alert" className="text-sm">
            People couldn't be read. Existing access is kept.
          </p>
        ) : people === undefined ? (
          <p className="text-sm text-muted">Reading people…</p>
        ) : people.length === 0 ? (
          <p className="text-sm text-muted">
            There's nobody else on this Hub yet.
          </p>
        ) : (
          people.map((p) => (
            <label
              key={p.userId}
              className="flex min-h-11 items-center gap-2 text-sm"
            >
              <input
                type="checkbox"
                className="size-4"
                checked={sharedWith.includes(p.userId)}
                onChange={(e) => toggle(p.userId, e.currentTarget.checked)}
              />
              {p.displayName}
            </label>
          ))
        )}
      </fieldset>
      {sharedWith.length > 0 ? (
        <SharedDeviceScope
          bot={bot}
          devices={devices}
          value={sharedDevices}
          onChange={setSharedDevices}
          disabled={busy}
          idPrefix={`share-${bot.id}`}
        />
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={primary}
          disabled={busy || host}
          onClick={() => onSave({ sharedWith, sharedDevices })}
        >
          Save sharing
        </button>
        <button
          type="button"
          className={secondary}
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </section>
  );
}
