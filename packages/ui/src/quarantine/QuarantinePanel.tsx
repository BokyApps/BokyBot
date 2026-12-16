/**
 * U-34: the Settings list of held secrets and of the places that held one, plus the Keep /
 * Discard actions the chat shares.
 *
 * `QuarantinePanel` is presentational, like `DevicesView`; `QuarantineSection` reads the
 * store and `secret.sources` and runs the calls. Two things it keeps honest (P-09, H-66):
 * - detection is heuristic, so an empty list never means "no secret got through";
 * - the place list is what makes a repeat read ask. "Allow again" only forgets the place
 *   (`secret.forgetSource`); it never keeps or discards a value.
 */
import type { HubClient } from "@bokybot/client";
import { useDevices, useQuarantines } from "@bokybot/client/react";
import {
  type Bot,
  type Device,
  ErrorCode,
  type SecretQuarantine,
  type SecretSourceRecord,
  type SecretUse,
} from "@bokybot/protocol";
import { type ReactElement, useEffect, useState } from "react";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import { QuarantineCard } from "./QuarantineCard.tsx";
import {
  isPending,
  QUARANTINE_NOT_TAKEN,
  quarantineAgeText,
  quarantineErrorText,
  quarantineSourceText,
} from "./quarantine.ts";

/** The calls the card and the list make: a narrow slice, so a test can stub it. */
export type QuarantineClient = Pick<
  HubClient,
  | "secretKeep"
  | "secretDiscard"
  | "secretSources"
  | "secretForgetSource"
  | "botList"
>;

/** Why Keep asks for a sign-in: the value becomes one of the user's secrets. */
export const KEEP_REAUTH_REASON =
  "Keeping a found secret makes it one of yours, so the Hub asks again.";

interface KeepArgs {
  quarantine: SecretQuarantine;
  label: string;
  use: SecretUse;
}

/**
 * Keep and Discard, one card at a time. A Keep the Hub answers with `ReauthRequired`
 * parks until the user confirms it's them (`stepUp`), then is retried once; without a
 * signed-in session there is no step-up to give, and the card says so (U-34).
 */
export function useQuarantineActions(
  client: QuarantineClient,
  canStepUp: boolean,
  /** Read when a Keep is pressed, not at render: an idle tab's clock has moved on. */
  clock: () => number = Date.now,
) {
  const [busyId, setBusyId] = useState<string>();
  const [error, setError] = useState<{ id: string; message: string }>();
  const [stepUp, setStepUp] = useState<KeepArgs>();

  const run = async (
    quarantine: SecretQuarantine,
    call: () => Promise<{ status: string }>,
    wanted: string,
    onStepUp?: () => void,
  ) => {
    setBusyId(quarantine.id);
    setError(undefined);
    try {
      // A hold that was already resolved takes nothing and doesn't throw (P-09).
      const { status } = await call();
      if (status !== wanted) {
        setError({ id: quarantine.id, message: QUARANTINE_NOT_TAKEN });
      }
    } catch (e) {
      if (
        (e as { code?: unknown }).code === ErrorCode.ReauthRequired &&
        onStepUp
      )
        onStepUp();
      else setError({ id: quarantine.id, message: quarantineErrorText(e) });
    } finally {
      setBusyId((busy) => (busy === quarantine.id ? undefined : busy));
    }
  };

  const keep = async (args: KeepArgs, retried = false) => {
    // U-34 review #1: a hold whose expiry has passed is no longer the user's to keep, so a
    // press after it (an idle Settings tab, a step-up that took too long) says so instead of
    // spending a step-up to get QUARANTINE_NOT_TAKEN. This also covers the chat card, so no
    // tick is needed there (U-34 review #4).
    if (!isPending(args.quarantine, clock())) {
      setError({ id: args.quarantine.id, message: QUARANTINE_NOT_TAKEN });
      return;
    }
    await run(
      args.quarantine,
      () =>
        client.secretKeep({
          quarantineId: args.quarantine.id,
          use: args.use,
          label: args.label,
        }),
      "kept",
      canStepUp && !retried ? () => setStepUp(args) : undefined,
    );
  };

  return {
    busyId,
    error,
    /** The Keep waiting for "confirm it's you", if any. */
    stepUp,
    keep: (quarantine: SecretQuarantine, label: string, use: SecretUse) =>
      keep({ quarantine, label, use }),
    discard: (quarantine: SecretQuarantine) =>
      run(quarantine, () => client.secretDiscard(quarantine.id), "discarded"),
    /** The step-up's answer: retry the parked Keep once, or drop it. */
    confirmed: async (ok: boolean) => {
      const parked = stepUp;
      setStepUp(undefined);
      if (ok && parked) await keep(parked, true);
    },
  };
}

export interface QuarantinePanelProps {
  quarantines: readonly SecretQuarantine[];
  /** Undefined while the list is loading. */
  sources?: readonly SecretSourceRecord[] | undefined;
  devices?: readonly Device[] | undefined;
  /** The user's bots, so a card can name the one whose run found the hold. */
  bots?: readonly Bot[] | undefined;
  /** The clock the cards and places read their age against. */
  now?: number | undefined;
  /** The held secret whose Keep or Discard is in flight. */
  busyId?: string | undefined;
  error?: { id: string; message: string } | undefined;
  /** The place whose "allow again" is in flight. */
  busySourceId?: string | undefined;
  sourceMessage?: string | undefined;
  onKeep?:
    | ((quarantine: SecretQuarantine, label: string, use: SecretUse) => void)
    | undefined;
  onDiscard?: ((quarantine: SecretQuarantine) => void) | undefined;
  onAllowAgain?: ((source: SecretSourceRecord) => void) | undefined;
}

function deviceNameFor(
  devices: readonly Device[],
  source: SecretSourceRecord["source"],
): string | undefined {
  return source.kind === "file" || source.kind === "tool"
    ? devices.find((d) => d.id === source.deviceId)?.name
    : undefined;
}

export function QuarantinePanel({
  quarantines,
  sources,
  devices = [],
  bots = [],
  now = Date.now(),
  busyId,
  error,
  busySourceId,
  sourceMessage,
  onKeep,
  onDiscard,
  onAllowAgain,
}: QuarantinePanelProps): ReactElement {
  // U-34 review #3: Settings is actionable, so it lists only the holds still waiting. A
  // kept, discarded or expired one is history, and its outcome line can't say which secret
  // it was about; the chat keeps that history, this list does not.
  const held = quarantines.filter((q) => isPending(q, now));
  return (
    <section aria-label="Held secrets" className="flex flex-col gap-3">
      <div>
        <h2 className="text-base font-semibold">Held secrets</h2>
        <p className="mt-1 text-xs text-muted">
          When a run comes across a key or a password, it is held here and the
          bot gets a placeholder instead. You decide whether to keep it.
          Detection is a set of patterns, so an empty list is not a promise that
          nothing got through.
        </p>
      </div>

      {held.length === 0 ? (
        <p className="text-sm text-muted">Nothing is held right now.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {held.map((quarantine) => (
            <li key={quarantine.id} className="min-w-0">
              <QuarantineCard
                quarantine={quarantine}
                botName={bots.find((b) => b.id === quarantine.botId)?.name}
                devices={devices}
                now={now}
                busy={quarantine.id === busyId}
                error={error?.id === quarantine.id ? error.message : undefined}
                onKeep={onKeep}
                onDiscard={onDiscard}
              />
            </li>
          ))}
        </ul>
      )}

      <div>
        <h3 className="text-sm font-semibold">Places that held a secret</h3>
        <p className="mt-1 text-xs text-muted">
          Reading one of these again asks you first in Paranoid; in Auto, Boss
          reviews it knowing the place held a secret; Yolo doesn&apos;t ask.
          “Allow again” only forgets the place; it never keeps or discards a
          value.
        </p>
        {sources === undefined ? (
          <p className="mt-1 text-sm text-muted">Loading…</p>
        ) : sources.length === 0 ? (
          <p className="mt-1 text-sm text-muted">
            No place is remembered as having held a secret.
          </p>
        ) : (
          <ul className="mt-1 flex flex-col gap-2">
            {sources.map((record) => (
              <li
                key={record.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-surface px-3 py-2"
              >
                <span className="min-w-0 break-words text-sm text-fg">
                  {quarantineAgeText(record.foundAt, now)}{" "}
                  {quarantineSourceText(
                    record.source,
                    deviceNameFor(devices, record.source),
                  )}
                </span>
                <button
                  type="button"
                  disabled={busySourceId !== undefined || !onAllowAgain}
                  onClick={() => {
                    if (busySourceId === undefined && onAllowAgain)
                      onAllowAgain(record);
                  }}
                  className="min-h-11 shrink-0 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
                >
                  Allow again
                </button>
              </li>
            ))}
          </ul>
        )}
        {sourceMessage ? (
          <p role="status" className="mt-1 text-sm">
            {sourceMessage}
          </p>
        ) : null}
      </div>
    </section>
  );
}

const SOURCES_FAILED = "Couldn't load the places. Try again later.";

/**
 * The Settings section: the held secrets from the event stream (only their owner gets the
 * events, P-09), and the places from `secret.sources`. Needs a `HubProvider` above it.
 */
export function QuarantineSection({
  client,
  api,
  totp,
  initialSources,
  initialBots,
  now,
}: {
  client: QuarantineClient;
  api?: AuthApi | undefined;
  totp?: boolean;
  /** Skips the first load: the visual proof's static render has no effects. */
  initialSources?: readonly SecretSourceRecord[];
  /** The bots to name a hold's finder, when the caller already has them. */
  initialBots?: readonly Bot[];
  now?: number;
}): ReactElement {
  const quarantines = useQuarantines();
  const devices = useDevices();
  // A fixed `now` (the proof, a test) is the clock the Keep guard reads too; otherwise
  // each press reads the wall clock (AGENTS §4).
  const actions = useQuarantineActions(
    client,
    api !== undefined,
    () => now ?? Date.now(),
  );
  const [sources, setSources] = useState(initialSources);
  const [bots, setBots] = useState<readonly Bot[]>(initialBots ?? []);
  const [busySourceId, setBusySourceId] = useState<string>();
  const [sourceMessage, setSourceMessage] = useState<string>();

  useEffect(() => {
    if (initialSources) return;
    let live = true;
    client
      .secretSources()
      .then((r) => {
        if (live) setSources(r.sources);
      })
      .catch(() => {
        if (live) {
          setSources([]);
          setSourceMessage(SOURCES_FAILED);
        }
      });
    return () => {
      live = false;
    };
  }, [client, initialSources]);

  // U-34 review #4: name the bot whose run found a hold, as the chat does. Best-effort: a
  // failure only drops the names, never the cards.
  useEffect(() => {
    if (initialBots) return;
    let live = true;
    void client
      .botList()
      .then((r) => {
        if (live) setBots(r.bots);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [client, initialBots]);

  const allowAgain = async (record: SecretSourceRecord) => {
    setBusySourceId(record.id);
    setSourceMessage(undefined);
    try {
      const { forgotten } = await client.secretForgetSource(record.id);
      // False means it was already gone (or never this user's): either way it isn't listed.
      setSources((list) => list?.filter((s) => s.id !== record.id));
      setSourceMessage(
        forgotten
          ? "Allowed again: reading there no longer asks first."
          : "That place was no longer remembered.",
      );
    } catch {
      setSourceMessage("Couldn't allow that place again. Try again.");
    } finally {
      setBusySourceId(undefined);
    }
  };

  if (actions.stepUp && api) {
    return (
      <Reauth
        api={api}
        totp={totp ?? false}
        reason={KEEP_REAUTH_REASON}
        onDone={actions.confirmed}
      />
    );
  }
  return (
    <QuarantinePanel
      quarantines={quarantines}
      sources={sources}
      devices={devices}
      bots={bots}
      {...(now !== undefined ? { now } : {})}
      busyId={actions.busyId}
      error={actions.error}
      busySourceId={busySourceId}
      sourceMessage={sourceMessage}
      onKeep={actions.keep}
      onDiscard={actions.discard}
      onAllowAgain={allowAgain}
    />
  );
}
