/**
 * RA-17 (Sarel 2026-11-07): "when installing, the user should be able to say which bots have
 * permissions to use the agent". Which bots may act on a device is each bot's own
 * `allowedDevices` ("all", or a list), so this edits those lists, one tick per bot: on the
 * approval page before a new device joins, and in the device's settings afterwards.
 *
 * A bot on "all" gets every device, this one included. Unticking it here moves it to an
 * explicit list of the user's other devices, so it keeps those but no longer picks up new
 * devices by itself; the screen says so before anything is saved.
 *
 * Bot names are the owner's own text, rendered as text children (INV-21). Everyone changes
 * only their own bots (`bot.update`), so a bot shared by someone else is never listed.
 */
import type { HubClient } from "@bokybot/client";
import type { Bot, BotId, DeviceId, UserId } from "@bokybot/protocol";
import { useEffect, useState } from "react";

const secondary =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";

export type BotsClient = Pick<HubClient, "botList" | "botUpdate">;

/** Whether this bot may act on the device now. */
export function botHasDevice(
  bot: Pick<Bot, "allowedDevices">,
  deviceId: DeviceId,
) {
  return bot.allowedDevices === "all" || bot.allowedDevices.includes(deviceId);
}

/**
 * The bot's device set after ticking (`on`) or unticking it for one device, or null when
 * nothing changes. `others` are the user's other devices, for a bot on "all" being unticked.
 */
export function nextAllowedDevices(
  bot: Pick<Bot, "allowedDevices">,
  deviceId: DeviceId,
  on: boolean,
  others: readonly DeviceId[],
): Bot["allowedDevices"] | null {
  if (on === botHasDevice(bot, deviceId)) return null;
  if (on) {
    // A list can't be "all" here: "all" already has the device.
    return [...(bot.allowedDevices as DeviceId[]), deviceId];
  }
  const kept =
    bot.allowedDevices === "all"
      ? others.filter((d) => d !== deviceId)
      : bot.allowedDevices.filter((d) => d !== deviceId);
  return [...new Set(kept)];
}

/** The owner's own live bots, read once. Undefined while loading or when it failed. */
export function useOwnBots(
  client: BotsClient | undefined,
  ownerId: UserId | undefined,
) {
  const [bots, setBots] = useState<Bot[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!client || !ownerId) return;
    let live = true;
    // A client without bot.list (or one that throws) fails closed to "couldn't read".
    Promise.resolve()
      .then(() => client.botList())
      .then(
        (r) => {
          if (live)
            setBots(
              r.bots.filter(
                (b) => b.userId === ownerId && b.archivedAt === undefined,
              ),
            );
        },
        () => {
          if (live) setFailed(true);
        },
      );
    return () => {
      live = false;
    };
  }, [client, ownerId]);
  return { bots, setBots, failed };
}

/** The ticks a device starts with: the bots that already reach it ("all", or listed). */
export function initialChoice(
  bots: readonly Bot[],
  deviceId: DeviceId | undefined,
): Set<BotId> {
  return new Set(
    bots
      .filter((b) =>
        deviceId ? botHasDevice(b, deviceId) : b.allowedDevices === "all",
      )
      .map((b) => b.id),
  );
}

/** The ticks the user changed from where they started: each bot's wanted on/off. */
export function changedTicks(
  initial: ReadonlySet<BotId>,
  chosen: ReadonlySet<BotId>,
): Map<BotId, boolean> {
  const changes = new Map<BotId, boolean>();
  for (const id of new Set([...initial, ...chosen])) {
    if (initial.has(id) !== chosen.has(id)) changes.set(id, chosen.has(id));
  }
  return changes;
}

/**
 * Saves the ticks the user changed, and only those. The bots are read again first and each
 * change is applied to the fresh device set, so a grant or removal made elsewhere since the
 * screen loaded (another session, the bot editor) is kept, not overwritten from a stale copy
 * (Sol's review of #416). One `bot.update` per bot whose set changes. Returns the fresh bots
 * as saved and how many saves failed (the rest still stand; the caller says so), or
 * `bots: null` when the bots couldn't be read again: nothing was written, and the caller
 * keeps the user's ticks so Save can be tried again.
 */
export async function saveDeviceBots(
  client: BotsClient,
  ownerId: UserId,
  deviceId: DeviceId,
  changes: ReadonlyMap<BotId, boolean>,
  others: readonly DeviceId[],
): Promise<{ bots: Bot[] | null; failed: number }> {
  let fresh: Bot[];
  try {
    fresh = (await client.botList()).bots.filter(
      (b) => b.userId === ownerId && b.archivedAt === undefined,
    );
  } catch {
    return { bots: null, failed: changes.size };
  }
  let failed = 0;
  const saved: Bot[] = [];
  for (const bot of fresh) {
    const on = changes.get(bot.id);
    const next =
      on === undefined ? null : nextAllowedDevices(bot, deviceId, on, others);
    if (next === null) {
      saved.push(bot);
      continue;
    }
    try {
      const r = await client.botUpdate({ botId: bot.id, allowedDevices: next });
      saved.push(r.bot);
    } catch {
      failed++;
      saved.push(bot);
    }
  }
  return { bots: saved, failed };
}

/** The ticks themselves. Presentational: the parent holds the choice and saves it. */
export function DeviceBotsPicker({
  bots,
  chosen,
  onChange,
  disabled,
}: {
  bots: readonly Bot[];
  chosen: ReadonlySet<BotId>;
  onChange: (next: Set<BotId>) => void;
  disabled?: boolean;
}) {
  if (bots.length === 0) return null;
  const leavingAll = bots.filter(
    (b) => b.allowedDevices === "all" && !chosen.has(b.id),
  );
  return (
    <fieldset className="flex min-w-0 flex-col gap-1 text-sm">
      <legend className="font-medium">Bots that may use this device</legend>
      <p className="text-xs text-muted">
        A ticked bot can run commands and change files here, still asking you
        first as this device's approval mode says. Other bots can ask a ticked
        one to do it for them.
      </p>
      {bots.map((b) => (
        <label key={b.id} className="flex min-h-11 items-center gap-2">
          <input
            type="checkbox"
            checked={chosen.has(b.id)}
            disabled={disabled}
            onChange={(e) => {
              const next = new Set(chosen);
              if (e.target.checked) next.add(b.id);
              else next.delete(b.id);
              onChange(next);
            }}
          />
          <span className="min-w-0 truncate">{b.name}</span>
        </label>
      ))}
      {leavingAll.length > 0 ? (
        <p role="status" className="text-xs">
          {leavingAll.map((b) => b.name).join(", ")}{" "}
          {leavingAll.length === 1 ? "uses" : "use"} every device now. Unticked,{" "}
          {leavingAll.length === 1 ? "it keeps" : "they keep"} your other
          devices but won't get new ones by{" "}
          {leavingAll.length === 1 ? "itself" : "themselves"}.
        </p>
      ) : null}
    </fieldset>
  );
}

/** The device settings' editor: the ticks for an existing device, and Save. */
export function DeviceBotsEditor({
  client,
  ownerId,
  deviceId,
  otherDevices,
}: {
  client: BotsClient;
  ownerId: UserId;
  deviceId: DeviceId;
  /** The owner's other devices, for a bot on "all" being unticked. */
  otherDevices: readonly DeviceId[];
}) {
  const { bots, setBots, failed } = useOwnBots(client, ownerId);
  const [initial, setInitial] = useState<Set<BotId>>();
  const [chosen, setChosen] = useState<Set<BotId>>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  useEffect(() => {
    if (bots && !chosen) {
      const start = initialChoice(bots, deviceId);
      setInitial(start);
      setChosen(start);
    }
  }, [bots, chosen, deviceId]);
  if (failed)
    return (
      <p className="text-sm text-muted">
        The bots couldn't be read, so who may use this device can't be changed
        here right now.
      </p>
    );
  if (!bots || !chosen || !initial) return null;
  const changes = changedTicks(initial, chosen);
  return (
    <section aria-label="Bots on this device" className="flex flex-col gap-2">
      <DeviceBotsPicker
        bots={bots}
        chosen={chosen}
        onChange={(next) => {
          setChosen(next);
          setMessage(undefined);
        }}
        disabled={busy}
      />
      <button
        type="button"
        className={`${secondary} self-start`}
        disabled={busy || changes.size === 0}
        onClick={() => {
          setBusy(true);
          void saveDeviceBots(client, ownerId, deviceId, changes, otherDevices)
            .then((r) => {
              if (!r.bots) {
                // Nothing was written; the ticks stay as the user left them.
                setMessage("The bots couldn't be read. Try again.");
                return;
              }
              const start = initialChoice(r.bots, deviceId);
              setBots(r.bots);
              setInitial(start);
              setChosen(start);
              setMessage(
                r.failed > 0
                  ? "Some bots couldn't be changed. Try again."
                  : "Saved.",
              );
            })
            .finally(() => setBusy(false));
        }}
      >
        Save bots
      </button>
      {message ? (
        <p role="status" className="text-sm">
          {message}
        </p>
      ) : null}
    </section>
  );
}
