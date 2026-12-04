/**
 * U-42: a project's own team, and where its work went. Two pieces of the project screen
 * (U-39), which is where they belong; neither needs the board around it.
 *
 * **The project's team.** A project's cards run on its own `team`, a whole `DevTeam` copied
 * from the owner's (U-35's Settings screen) when the project was created (P-11), so changing
 * your own team later does not move a project. Each row says whether its slot still matches
 * your team or is this project's own choice. Saved with `project.setTeam` (P-12), which overrides
 * one project's team and leaves the owner's own team (`devTeam.set`) alone.
 *
 * **Tier usage.** Each tier's share of the project's cards, counted from the board's own
 * `Card.tier`, and each tier's model turns (H-91), counted by the Hub's scheduler as the runs
 * settled. The counts are in words beside each bar, so the bars are decoration and never the
 * only place a number lives (a screen reader reads the words).
 *
 * Project Mode is owner-only in V1 (Sarel, 2026-10-13): the screen hosting this is the
 * owner's, and the Hub refuses every `project.*` call from anyone else before any lookup
 * (H-60, SEC-54).
 */
import type { HubClient } from "@bokybot/client";
import {
  type Card,
  type DevTeam,
  ErrorCode,
  type ModelRef,
  type ProjectTurnsByTier,
  type ProviderView,
} from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { ModelPicker } from "../brains/ModelPicker";
import { useInlineEditor } from "../shared/inline-editor.ts";
import { visible } from "../shared/text.ts";
import { teamProblem, toTeam } from "./DevTeamPanel";
import {
  barWidth,
  modelLabel,
  type ProjectTeam,
  SLOT_LABEL,
  sameModel,
  TEAM_SLOTS,
  type TeamSlot,
  type TeamSlots,
  TIERS_HIGH_FIRST,
  teamSlots,
  tierCards,
  tierShares,
  tierTurnShares,
} from "./projects.ts";

const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const secondary =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const row =
  "rounded-card border border-border bg-surface p-3 flex flex-col gap-2 text-sm";
const wraps = "min-w-0 wrap-anywhere";

/**
 * The one Project Mode call this panel makes, and the two it borrows from the model picker.
 *
 * `project.setTeam` (P-12) takes a whole `DevTeam`, which the Hub validates like `devTeam.set`
 * (H-75) and routes the project's cards on, and answers with the project it saved, so the rows
 * show what was saved rather than what was typed. Client role only, and the Hub owner's
 * (INV-03, INV-04).
 */
export type ProjectTeamClient = Pick<
  HubClient,
  "providerList" | "providerTest" | "projectSetTeam"
>;

export interface ProjectTeamPanelProps {
  /**
   * The Hub client. Must be a stable reference (from context, not rebuilt per render): the
   * provider effect keys on it, so a new object each render would refetch the list forever.
   */
  client: ProjectTeamClient;
  /**
   * The project whose team this is. The draft and `saved` state initialize once from
   * `project.team` and are not resynced on a prop change (review #120 nit 1), so the
   * host (the U-39 mount) must key this panel on `project.id`; a different project in the
   * same slot would otherwise show the previous project's rows.
   */
  project: ProjectTeam;
  /** The owner's dev team (`devTeam.get`, U-35). Absent: they have not set one. */
  team?: DevTeam | undefined;
  /** The providers to start on, like `ModelPicker`'s own. */
  initialProviders?: readonly ProviderView[];
}

export function ProjectTeamPanel({
  client,
  project,
  team,
  initialProviders,
}: ProjectTeamPanelProps) {
  /** What the Hub last answered with, so Cancel goes back to it and not to a stale prop. */
  const [saved, setSaved] = useState<DevTeam>(project.team);
  const [draft, setDraft] = useState<TeamSlots>(() => teamSlots(project.team));
  const editor = useInlineEditor<TeamSlot>();
  const editing = editor.editing;
  const [providers, setProviders] = useState<
    readonly ProviderView[] | undefined
  >(initialProviders);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();

  /**
   * The provider list, for the rows: "claude-opus" alone does not say which provider a tier
   * runs on, and an owner with two can send themselves to the wrong one. The picker keeps its
   * own copy; this one is only for labelling.
   */
  useEffect(() => {
    let alive = true;
    client.providerList().then(
      (r) => {
        if (alive) setProviders(r.providers);
      },
      () => {
        if (alive) setProviders([]);
      },
    );
    return () => {
      alive = false;
    };
  }, [client]);

  const own = team === undefined ? undefined : teamSlots(team);
  // H-69/H-75: the same rule `devTeam.set` enforces, so Save never sends a team the Hub
  // must refuse; the sentence says which part is missing.
  const problem = teamProblem(draft, draft.orchestrator);

  const setSlot = (slot: TeamSlot, model: ModelRef | undefined) => {
    // A "Saved." left on screen after a later edit would claim the edit was saved.
    setMessage(undefined);
    setDraft((current) => {
      const next = { ...current };
      if (model === undefined) delete next[slot];
      else next[slot] = model;
      return next;
    });
  };

  const save = async () => {
    const next = toTeam(draft, draft.orchestrator);
    if (next === undefined || problem !== undefined) return;
    setBusy(true);
    setMessage(undefined);
    try {
      const { project: answered } = await client.projectSetTeam({
        projectId: project.id,
        team: next,
      });
      // A Hub answer without a team (a Bot Board project) keeps what was sent.
      const savedTeam = answered.team ?? next;
      setSaved(savedTeam);
      setDraft(teamSlots(savedTeam));
      editor.close();
      setMessage("Saved. This project's cards run on the models above.");
    } catch (e) {
      setMessage(why(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="This project's team" className="flex flex-col gap-3">
      <div>
        <h3 className="font-medium">This project's team</h3>
        {/* `goal` is model output (INV-21), so `visible()` turns any bidi override or
            zero-width character into an escape before it can reorder the sentence. No `dir`:
            a legitimate RTL goal then flips only its own line, not the "Team for" label. */}
        <p className={`mt-1 text-sm text-muted ${wraps}`}>
          Team for “{visible(project.goal)}”. It was copied from your team when
          the project started; changing your team later does not change it.
        </p>
      </div>

      {team === undefined ? (
        <p className="text-xs text-muted">
          You have not set a dev team yet, so there is no team model to go back
          to. Pick one in Settings → Project Mode.
        </p>
      ) : null}

      <ul className="flex flex-col gap-2">
        {TEAM_SLOTS.map((slot) => {
          const model = draft[slot];
          // Compared with the owner's team as it is now: a match is "Your team" even though
          // the project holds its own copy.
          const overridden = own === undefined || !sameModel(model, own[slot]);
          return (
            <li key={slot} className={row}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium">
                  {SLOT_LABEL[slot]}
                  {slot === "orchestrator" ? " (plans and reviews)" : " tier"}
                </span>
                <span className="rounded-card bg-surface-2 px-2 py-0.5 text-xs text-muted">
                  {overridden ? "This project" : "Your team"}
                </span>
              </div>

              {/* The provider and model names come off the Hub socket too, so they get the
                  same `visible()` treatment as the goal: a name carrying a bidi override or
                  a zero-width character shows as an escape instead of reordering the row.
                  `dir="auto"` stays so a legitimate RTL name still reads right-to-left. */}
              <p className={wraps} dir="auto">
                {visible(modelLabel(providers, model))}
              </p>

              <div className="flex flex-wrap gap-2">
                {/* Each row's buttons name their slot: five rows of bare "Override" is a
                    screen-reader user tabbing through five identical controls. */}
                <button
                  type="button"
                  className={secondary}
                  disabled={busy}
                  aria-label={`${overridden ? "Change" : "Override"} the ${slotName(slot)}`}
                  onClick={(e) =>
                    editing === slot
                      ? editor.close()
                      : editor.open(slot, e.currentTarget)
                  }
                >
                  {overridden ? "Change" : "Override"}
                </button>
                {overridden && own !== undefined ? (
                  <button
                    type="button"
                    className={secondary}
                    disabled={busy}
                    aria-label={`Use your team's model for the ${slotName(slot)}`}
                    onClick={() => setSlot(slot, own[slot])}
                  >
                    Use your team's model
                  </button>
                ) : null}
              </div>

              {/* Right under the button that asked, and only ever one at a time. */}
              {editing === slot ? (
                <div ref={editor.ref} tabIndex={-1}>
                  <ModelPicker
                    client={client}
                    value={model}
                    {...(providers === undefined
                      ? {}
                      : { initialProviders: providers })}
                    disabled={busy}
                    onChange={(next) => setSlot(slot, next)}
                  />
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>

      {problem === undefined ? null : (
        <p className="text-sm text-muted">{problem}</p>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={primary}
          disabled={busy || problem !== undefined}
          onClick={() => void save()}
        >
          {busy ? "Saving…" : "Save team"}
        </button>
        <button
          type="button"
          className={secondary}
          disabled={busy}
          onClick={() => {
            setDraft(teamSlots(saved));
            editor.close();
            setMessage(undefined);
          }}
        >
          Cancel
        </button>
      </div>

      <p role="status" aria-live="polite" className="text-sm">
        {message}
      </p>
    </section>
  );
}

/**
 * Each tier's share of the project's cards, and of its model turns (H-91). The counts are
 * words; the bar only makes the share visible at a glance, so a colour is never the only thing
 * carrying a number.
 */
export function TierUsageBars({
  cards,
  turnsByTier,
}: {
  cards: readonly Card[];
  /** The project's model turns per tier (H-91). Absent: nothing was tracked yet. */
  turnsByTier?: ProjectTurnsByTier | undefined;
}) {
  const cardRows = tierShares(tierCards(cards));
  const turnRows = tierTurnShares(turnsByTier);
  const rows = TIERS_HIGH_FIRST.map((tier) => ({
    tier,
    cards: cardRows.find((r) => r.tier === tier),
    turns: turnRows.find((r) => r.tier === tier),
  })).filter((r) => r.cards !== undefined || r.turns !== undefined);
  return (
    <section aria-label="Work by tier" className="flex flex-col gap-2">
      <h3 className="font-medium">Where the work went</h3>
      {rows.length === 0 ? (
        <p className="text-sm text-muted">No cards yet.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {rows.map((r) => (
            <li key={r.tier} className="flex flex-col gap-1">
              <span className="text-sm font-medium">{SLOT_LABEL[r.tier]}</span>
              {r.cards ? (
                <>
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                    <span className="text-muted">Cards</span>
                    <span className="text-muted">
                      {`${r.cards.cards} card${r.cards.cards === 1 ? "" : "s"} (${r.cards.cardShare}%)`}
                    </span>
                  </div>
                  <TierBar percent={r.cards.cardShare} />
                </>
              ) : null}
              {r.turns ? (
                <>
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                    <span className="text-muted">Model turns</span>
                    <span className="text-muted">
                      {`${r.turns.turns} turn${r.turns.turns === 1 ? "" : "s"} (${r.turns.turnShare}%)`}
                    </span>
                  </div>
                  <TierBar percent={r.turns.turnShare} />
                </>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * One share's bar. Its width is a class, not an inline style: the Hub's CSP is
 * `style-src 'self'`, so an inline width is dropped by the browser and the bar draws empty.
 */
function TierBar({ percent }: { percent: number }) {
  return (
    <div
      className="h-1.5 w-full overflow-hidden rounded-full bg-border"
      aria-hidden="true"
    >
      <div className={`h-1.5 rounded-full bg-accent ${barWidth(percent)}`} />
    </div>
  );
}

/** "the low tier", "the orchestrator slot": a row's buttons say which row they are on. */
const slotName = (slot: TeamSlot) =>
  `${SLOT_LABEL[slot].toLowerCase()} ${slot === "orchestrator" ? "slot" : "tier"}`;

/**
 * A refused save, in one sentence that never quotes the Hub: its wording is untrusted text
 * and may describe its own internals (INV-21).
 */
function why(e: unknown): string {
  const code = (e as { code?: unknown })?.code;
  if (code === ErrorCode.Forbidden)
    return "Only the Hub's owner can change a project's team.";
  if (code === ErrorCode.InvalidParams)
    return "The Hub refused that: every slot needs a model from a provider you can use.";
  if (code === ErrorCode.NotFound) return "That project is gone. Refresh.";
  return "That didn't work. Try again.";
}
