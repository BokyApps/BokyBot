/**
 * Bot-collaborative Kanban: a project's Bot Team and its Project Lead Bot.
 *
 * **Bot Team.** The Planning Bot (breaks the goal into cards), the Project Lead Bot (assigns
 * and splits cards when the owner asks), the Worker Bot roster (none picked: every eligible
 * bot) and whether cards are auto-matched to the best-suited bot. Saved with
 * `project.setBotTeam`, which answers with the project it saved.
 *
 * **Project Lead command bar.** The owner asks the Lead Bot to do something (`project.leadAct`);
 * the Hub answers with a `runId` at once and the turn streams as ordinary run and trace events,
 * shown live here. Anything the Lead stages is a held card waiting for the owner's approval
 * (INV-14). Quick actions: Re-plan Board (`project.replan`) and Export Board
 * (`project.exportBoard`, as Markdown or JSON to copy or download).
 *
 * Every bot description and every line of the Lead's trace is rendered as text.
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type BotId,
  CARD_ANSWER_MAX,
  type Device,
  type Project,
  type ProjectBoardExport,
  type Run,
  TERMINAL_RUN_STATUSES,
  type TraceStep,
} from "@bokybot/protocol";
import { useState } from "react";
import { TraceStepList } from "../chat/TracePanel.tsx";
import { visible } from "../shared/text.ts";
import {
  boardExportMarkdown,
  botById,
  eligibleBots,
  workerRosterLabel,
} from "./bot-board.ts";
import { BotSelect, botHint, botTeamOf } from "./CreateProjectDialog.tsx";
import { CONTROL_FAILED } from "./projects.ts";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const secondary =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const panel =
  "flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-3 text-sm";
const wraps = "min-w-0 wrap-anywhere";

export type ProjectBotTeamClient = Pick<
  HubClient,
  | "projectSetBotTeam"
  | "projectReplan"
  | "projectLeadAct"
  | "projectExportBoard"
>;

export interface ProjectBotTeamPanelProps {
  client: ProjectBotTeamClient;
  /** Must be keyed on `project.id` by the host: the draft initializes once. */
  project: Project;
  bots: readonly Bot[];
  devices?: readonly Device[] | undefined;
  /** A run from the store, for the Lead's live status. */
  runOf?: ((runId: string) => Run | undefined) | undefined;
  /** A run's trace from the store, for the Lead's live steps. */
  traceOf?: ((runId: string) => readonly TraceStep[]) | undefined;
  /**
   * The Lead's current run, when the host keeps it (so the Live Room's Lead tile lights up
   * whichever composer asked). Absent: the panel keeps its own.
   */
  leadRunId?: string | undefined;
  /** Told of every Lead run this panel starts. */
  onLeadRun?: ((runId: string) => void) | undefined;
}

export function ProjectBotTeamPanel({
  client,
  project,
  bots,
  devices = [],
  runOf,
  traceOf,
  leadRunId,
  onLeadRun,
}: ProjectBotTeamPanelProps) {
  const team = project.botTeam;
  const [editing, setEditing] = useState(false);
  const [planner, setPlanner] = useState<string>(team?.plannerBotId ?? "");
  const [lead, setLead] = useState<string>(team?.leadBotId ?? "");
  const [workers, setWorkers] = useState<string[]>(() => [
    ...(team?.workerBotIds ?? []),
  ]);
  const [autoMatch, setAutoMatch] = useState(team?.autoMatch ?? true);
  const [peerReview, setPeerReview] = useState(team?.peerReview === true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>(undefined);

  const live = bots.filter((b) => b.archivedAt === undefined);
  const eligible = eligibleBots(bots);

  const reset = () => {
    setPlanner(team?.plannerBotId ?? "");
    setLead(team?.leadBotId ?? "");
    setWorkers([...(team?.workerBotIds ?? [])]);
    setAutoMatch(team?.autoMatch ?? true);
    setPeerReview(team?.peerReview === true);
  };

  const save = async () => {
    setBusy(true);
    setMessage(undefined);
    try {
      await client.projectSetBotTeam(
        project.id,
        botTeamOf({
          plannerBotId: planner,
          leadBotId: lead,
          workerBotIds: workers,
          autoMatch,
          peerReview,
        }),
      );
      setEditing(false);
      setMessage("Saved.");
    } catch {
      setMessage(CONTROL_FAILED);
    } finally {
      setBusy(false);
    }
  };

  const name = (id: BotId | undefined) =>
    id === undefined ? "None" : visible(botById(bots, id)?.name ?? "A bot");

  return (
    <section aria-label="Bot team" className="flex min-w-0 flex-col gap-3">
      <div className={panel}>
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="font-medium">Bot team</h3>
          {!editing ? (
            <button
              type="button"
              className={secondary}
              onClick={() => {
                reset();
                setMessage(undefined);
                setEditing(true);
              }}
            >
              Edit team
            </button>
          ) : null}
        </div>
        {editing ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <BotSelect
              label="Planning Bot"
              hint="Breaks the goal into cards."
              bots={live}
              value={planner}
              onChange={setPlanner}
              disabled={busy}
            />
            <BotSelect
              label="Project Lead Bot"
              hint="Assigns and splits cards when you ask it to."
              bots={live}
              value={lead}
              onChange={setLead}
              disabled={busy}
            />
            <fieldset className="flex flex-col gap-1">
              <legend className="text-sm text-muted">Worker Bots</legend>
              <p className="text-xs text-muted">
                {workers.length === 0
                  ? "None picked: all eligible bots can take cards."
                  : `${workers.length} picked.`}
              </p>
              <ul className="flex flex-col gap-1">
                {live.map((b) => {
                  const ok = eligible.includes(b);
                  return (
                    <li key={b.id}>
                      <label
                        className={`flex items-start gap-2 ${ok ? "" : "text-muted"}`}
                      >
                        <input
                          type="checkbox"
                          className="mt-1"
                          disabled={busy || (!ok && !workers.includes(b.id))}
                          checked={workers.includes(b.id)}
                          onChange={() =>
                            setWorkers((prev) =>
                              prev.includes(b.id)
                                ? prev.filter((x) => x !== b.id)
                                : [...prev, b.id],
                            )
                          }
                        />
                        <span className="flex min-w-0 flex-col">
                          <span className={wraps}>{visible(b.name)}</span>
                          {botHint(b) !== "" ? (
                            <span className={`text-xs text-muted ${wraps}`}>
                              {visible(botHint(b))}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </fieldset>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={autoMatch}
                disabled={busy}
                onChange={(e) => setAutoMatch(e.target.checked)}
              />
              Auto-match bots to cards
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={peerReview}
                disabled={busy}
                onChange={(e) => setPeerReview(e.target.checked)}
              />
              Require peer review before cards complete
            </label>
            <div className="flex gap-2">
              <button type="submit" className={primary} disabled={busy}>
                {busy ? "Saving…" : "Save team"}
              </button>
              <button
                type="button"
                className={secondary}
                disabled={busy}
                onClick={() => {
                  reset();
                  setEditing(false);
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt className="text-muted">Planning Bot</dt>
            <dd className={wraps}>{name(team?.plannerBotId)}</dd>
            <dt className="text-muted">Project Lead Bot</dt>
            <dd className={wraps}>{name(team?.leadBotId)}</dd>
            <dt className="text-muted">Worker Bots</dt>
            <dd className={wraps}>{visible(workerRosterLabel(team, bots))}</dd>
            <dt className="text-muted">Auto-match</dt>
            <dd>{(team?.autoMatch ?? true) ? "On" : "Off"}</dd>
            <dt className="text-muted">Peer review</dt>
            <dd>{team?.peerReview === true ? "On" : "Off"}</dd>
          </dl>
        )}
        {message ? (
          <p role="status" className="text-xs text-muted">
            {message}
          </p>
        ) : null}
      </div>

      <LeadCommandBar
        client={client}
        project={project}
        bots={bots}
        devices={devices}
        runOf={runOf}
        traceOf={traceOf}
        leadRunId={leadRunId}
        onLeadRun={onLeadRun}
      />
    </section>
  );
}

/** The Project Lead command bar, Re-plan and Export. */
function LeadCommandBar({
  client,
  project,
  bots,
  devices,
  runOf,
  traceOf,
  leadRunId,
  onLeadRun,
}: {
  client: ProjectBotTeamClient;
  project: Project;
  bots: readonly Bot[];
  devices: readonly Device[];
  runOf: ((runId: string) => Run | undefined) | undefined;
  traceOf: ((runId: string) => readonly TraceStep[]) | undefined;
  leadRunId: string | undefined;
  onLeadRun: ((runId: string) => void) | undefined;
}) {
  const [instruction, setInstruction] = useState("");
  const [ownRunId, setRunId] = useState<string | undefined>(undefined);
  const runId = leadRunId ?? ownRunId;
  const [busy, setBusy] = useState<"lead" | "replan" | "export" | undefined>(
    undefined,
  );
  const [message, setMessage] = useState<string | undefined>(undefined);
  const [exported, setExported] = useState<ProjectBoardExport | undefined>(
    undefined,
  );
  const [format, setFormat] = useState<"markdown" | "json">("markdown");

  const leadId = project.botTeam?.leadBotId;
  const run = runId !== undefined ? runOf?.(runId) : undefined;
  const steps = runId !== undefined ? (traceOf?.(runId) ?? []) : [];
  const leadRunning =
    runId !== undefined &&
    (run === undefined || !TERMINAL_RUN_STATUSES.includes(run.status));
  const isBoard = project.workspace.kind === "board";

  const ask = async () => {
    const text = instruction.replace(/\s+/g, " ").trim();
    if (text === "" || busy) return;
    setBusy("lead");
    setMessage(undefined);
    try {
      const r = await client.projectLeadAct(project.id, text);
      setRunId(r.runId);
      onLeadRun?.(r.runId);
      setInstruction("");
    } catch {
      setMessage(CONTROL_FAILED);
    } finally {
      setBusy(undefined);
    }
  };

  const replan = async () => {
    if (busy) return;
    setBusy("replan");
    setMessage(undefined);
    const text = instruction.replace(/\s+/g, " ").trim();
    try {
      await client.projectReplan(project.id, text === "" ? undefined : text);
      setMessage(
        "Re-planned. New or changed cards wait for your approval before they run.",
      );
    } catch {
      setMessage(CONTROL_FAILED);
    } finally {
      setBusy(undefined);
    }
  };

  const exportBoard = async () => {
    if (busy) return;
    setBusy("export");
    setMessage(undefined);
    try {
      const r = await client.projectExportBoard(project.id);
      setExported(r.export);
    } catch {
      setMessage(CONTROL_FAILED);
    } finally {
      setBusy(undefined);
    }
  };

  const exportText =
    exported === undefined
      ? ""
      : format === "markdown"
        ? boardExportMarkdown(exported, bots)
        : `${JSON.stringify(exported, null, 2)}\n`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(exportText);
      setMessage("Copied.");
    } catch {
      setMessage("Couldn't copy. Select the text and copy it instead.");
    }
  };

  const download = () => {
    const blob = new Blob([exportText], {
      type: format === "markdown" ? "text/markdown" : "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `board-${project.id}.${format === "markdown" ? "md" : "json"}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className={panel}>
      <h3 className="font-medium">Project Lead</h3>
      {leadId === undefined ? (
        <p className="text-xs text-muted">
          Pick a Project Lead Bot in the team above to ask it for help.
        </p>
      ) : null}
      <form
        className="flex flex-col gap-2 sm:flex-row"
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        <input
          className={input}
          aria-label="Ask the Project Lead"
          value={instruction}
          maxLength={CARD_ANSWER_MAX}
          placeholder="e.g. Split the research card and give writing to Ada"
          onChange={(e) => setInstruction(e.target.value)}
        />
        <button
          type="submit"
          className={primary}
          disabled={
            busy !== undefined ||
            leadId === undefined ||
            instruction.trim() === "" ||
            leadRunning
          }
        >
          {busy === "lead" ? "Asking…" : "Ask Lead"}
        </button>
      </form>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={secondary}
          disabled={busy !== undefined}
          onClick={() => void replan()}
        >
          {busy === "replan" ? "Re-planning…" : "Re-plan Board"}
        </button>
        {isBoard ? (
          <button
            type="button"
            className={secondary}
            disabled={busy !== undefined}
            onClick={() => void exportBoard()}
          >
            {busy === "export" ? "Exporting…" : "Export Board"}
          </button>
        ) : null}
      </div>
      {message ? (
        <p role="status" className="text-xs text-muted">
          {message}
        </p>
      ) : null}

      {runId !== undefined ? (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted">
            {run === undefined
              ? "The Lead is starting…"
              : `Lead run ${run.status.replaceAll("_", " ")}`}
          </p>
          <div className="max-h-72 overflow-y-auto">
            <TraceStepList steps={steps} devices={devices} />
          </div>
        </div>
      ) : null}

      {exported !== undefined ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted">
              {exported.completedCount} of {exported.totalCount} cards complete
            </span>
            <select
              aria-label="Export format"
              className="min-h-9 rounded-card border border-border bg-bg px-2 text-xs"
              value={format}
              onChange={(e) =>
                setFormat(e.target.value === "json" ? "json" : "markdown")
              }
            >
              <option value="markdown">Markdown</option>
              <option value="json">JSON</option>
            </select>
            <button
              type="button"
              className={secondary}
              onClick={() => void copy()}
            >
              Copy
            </button>
            <button type="button" className={secondary} onClick={download}>
              Download
            </button>
            <button
              type="button"
              className={secondary}
              onClick={() => setExported(undefined)}
            >
              Hide
            </button>
          </div>
          <section aria-label="Board export">
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-card bg-bg p-2 text-xs">
              {visibleKeepingLines(exportText)}
            </pre>
          </section>
        </div>
      ) : null}
    </div>
  );
}

/** Model text with line breaks and tabs kept, every other hidden character made visible. */
function visibleKeepingLines(text: string): string {
  return text
    .split("\n")
    .map((line) => line.split("\t").map(visible).join("\t"))
    .join("\n");
}
