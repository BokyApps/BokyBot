/**
 * "New Room": a title, who to invite, which of YOUR OWN bots to bring, and the turn policy.
 * The policy options follow the ToS lock live as bots are ticked: a bot on a personal
 * subscription locks the room to human-gated before anything reaches the Hub.
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  evaluateRoomTosGovernance,
  type ProviderView,
  ROOM_DEFAULT_MAX_AUTONOMOUS_HOPS,
  type RoomDetail,
  type RoomTurnPolicy,
  type UserId,
} from "@bokybot/protocol";
import { useId, useMemo, useState } from "react";
import { BrainKindPill, SecurityBadge } from "./badges.tsx";
import { MemberPicker } from "./MemberPicker.tsx";
import {
  botRiskInput,
  type DirectoryEntry,
  displayName,
  errorText,
} from "./rooms-model.ts";
import { card, primaryButton, secondaryButton, textField } from "./styles.ts";
import { TurnPolicyPicker } from "./TurnPolicyPicker.tsx";

export type RoomCreatorClient = Pick<HubClient, "roomCreate">;

interface InvitedMember {
  userId: UserId;
  name: string;
}

export function RoomCreator({
  client,
  currentUserId,
  bots,
  providers,
  directory,
  onCreated,
  onCancel,
}: {
  client: RoomCreatorClient;
  currentUserId: string | undefined;
  /** The caller's own bots only; the panel filters before it passes them. */
  bots: readonly Bot[];
  providers: readonly ProviderView[];
  directory: readonly DirectoryEntry[] | undefined;
  onCreated: (detail: RoomDetail) => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const [title, setTitle] = useState("");
  const [botIds, setBotIds] = useState<readonly string[]>([]);
  const [invited, setInvited] = useState<readonly InvitedMember[]>([]);
  const [requested, setRequested] = useState<RoomTurnPolicy>("human_gated");
  const [hops, setHops] = useState(ROOM_DEFAULT_MAX_AUTONOMOUS_HOPS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const riskInputs = useMemo(
    () => bots.map((bot) => botRiskInput(bot, providers)),
    [bots, providers],
  );
  const governance = useMemo(
    () =>
      evaluateRoomTosGovernance(
        {
          turnPolicy: requested,
          maxAutonomousHops: hops,
          autonomousHopsUsed: 0,
        },
        riskInputs.filter((input) => botIds.includes(input.botId)),
      ),
    [requested, hops, riskInputs, botIds],
  );

  const excluded = new Set<string>(invited.map((m) => m.userId));
  if (currentUserId !== undefined) excluded.add(currentUserId);

  const toggleBot = (botId: string) => {
    setBotIds((prev) =>
      prev.includes(botId)
        ? prev.filter((id) => id !== botId)
        : [...prev, botId],
    );
  };

  const create = async () => {
    const trimmed = title.trim();
    if (trimmed === "" || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const { detail } = await client.roomCreate({
        title: trimmed,
        // The Hub refuses autonomous with a subscription bot, so send what really applies.
        turnPolicy: governance.effectiveTurnMode,
        maxAutonomousHops: hops,
        ...(invited.length > 0
          ? { memberUserIds: invited.map((m) => m.userId) }
          : {}),
        ...(botIds.length > 0
          ? {
              botIds: bots
                .filter((bot) => botIds.includes(bot.id))
                .map((bot) => bot.id),
            }
          : {}),
      });
      onCreated(detail);
    } catch (err) {
      setError(errorText(err, "Couldn't create the room. Try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      aria-label="New room"
      className="flex min-w-0 max-w-2xl flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <h2 className="text-lg font-semibold">New Room</h2>
      <SecurityBadge />

      <div className="flex flex-col gap-1">
        <label htmlFor={titleId} className="text-sm font-medium text-fg">
          Room title
        </label>
        <input
          id={titleId}
          className={textField}
          value={title}
          maxLength={120}
          required
          autoComplete="off"
          onChange={(e) => setTitle(e.currentTarget.value)}
        />
      </div>

      <fieldset className={`${card} flex flex-col gap-2`}>
        <legend className="px-1 text-sm font-medium text-fg">
          Your bots in this room
        </legend>
        {bots.length === 0 ? (
          <p className="text-sm text-muted">
            You have no bots to bring. You can still create the room and join
            the conversation yourself.
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {riskInputs.map((input, index) => {
              const bot = bots[index];
              if (!bot) return null;
              const subscription = input.riskyBrains.length > 0;
              return (
                <li key={bot.id}>
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-card px-2">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-[var(--color-accent)]"
                      checked={botIds.includes(bot.id)}
                      onChange={() => toggleBot(bot.id)}
                    />
                    <span className="min-w-0 flex-1 text-sm text-fg wrap-anywhere">
                      {displayName(bot.name)}
                    </span>
                    <BrainKindPill
                      kind={subscription ? "subscription" : "api"}
                      labels={input.riskyBrains.map((r) => r.label)}
                    />
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        <p className="text-xs text-muted">
          Only your own bots can be attached. Other people bring theirs once
          they join.
        </p>
      </fieldset>

      <div className={`${card} flex flex-col gap-2`}>
        <h3 className="text-sm font-medium text-fg">People</h3>
        {invited.length > 0 ? (
          <ul aria-label="Invited" className="flex flex-wrap gap-2">
            {invited.map((member) => (
              <li
                key={member.userId}
                className="flex min-h-8 items-center gap-1 rounded-full border border-border px-3 text-sm"
              >
                <span className="wrap-anywhere">
                  {displayName(member.name)}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${displayName(member.name)}`}
                  className="-my-1.5 -mr-2 flex min-h-11 min-w-11 items-center justify-center rounded-full text-muted hover:text-fg"
                  onClick={() =>
                    setInvited((prev) =>
                      prev.filter((m) => m.userId !== member.userId),
                    )
                  }
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <MemberPicker
          directory={directory}
          exclude={excluded}
          onPick={(userId, name) =>
            setInvited((prev) => [...prev, { userId, name }])
          }
        />
      </div>

      <TurnPolicyPicker
        governance={governance}
        maxHops={hops}
        onChange={setRequested}
        onMaxHopsChange={setHops}
      />

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          className={primaryButton}
          disabled={busy || title.trim() === ""}
        >
          {busy ? "Creating…" : "Create room"}
        </button>
        <button type="button" className={secondaryButton} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
