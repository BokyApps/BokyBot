/**
 * Bot-collaborative Kanban: start a project from the Projects screen itself, not only from a
 * chat's Start project card.
 *
 * The default is a **Bot Board**: no workspace, no Docker, no git repo — the owner's bots plan
 * the goal into cards and work them, each card producing a written deliverable. A git
 * workspace (the sandbox, or a plain folder on a device) is still offered for code.
 *
 * The owner may pick a Planning Bot, a Project Lead Bot and the Worker Bots (none picked: every
 * eligible bot), and whether cards are auto-matched to the best-suited bot. API-brain and
 * subscription (harness) bots can both work cards; a bot with no brain says why it can't. A
 * sensible Planning Bot and Project Lead Bot are preselected, so a goal and Start is enough. The
 * plan still waits for the owner's approval (`project.approvePlan`, INV-14): creating a project
 * never runs a card by itself.
 *
 * Bot names and descriptions are owner text, but render as plain text all the same.
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type BotId,
  type Device,
  type DeviceId,
  PROJECT_BOT_TEAM_MAX,
  PROJECT_GOAL_MAX,
  type ProjectBotTeam,
} from "@bokybot/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { PROJECT_ROLE_LABEL } from "../bots/BotProjectFields.tsx";
import { visible } from "../shared/text.ts";
import {
  botBrainLabel,
  botIneligibleReason,
  defaultBotTeam,
  eligibleBots,
  isEligibleProjectBot,
} from "./bot-board.ts";
import { CONTROL_FAILED } from "./projects.ts";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const secondary =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const wraps = "min-w-0 wrap-anywhere";

export type CreateMode = "board" | "sandbox" | "device-folder";

export const CREATE_MODES: readonly {
  value: CreateMode;
  label: string;
  hint: string;
}[] = [
  {
    value: "board",
    label: "Bot Board (no workspace required)",
    hint: "Your bots plan the goal into cards, share a project folder with native tools, and return deliverables directly.",
  },
  {
    value: "sandbox",
    label: "Git Workspace (Sandbox)",
    hint: "A git repo in a sandbox on the Hub or one of your devices, for code.",
  },
  {
    value: "device-folder",
    label: "Device Folder",
    hint: "A plain folder on one of your devices. Writes there ask you first.",
  },
];

export type CreateProjectClient = Pick<HubClient, "projectCreate">;

/** What `project.create` is sent for the owner's choices (exported for tests). */
export function createParams(input: {
  goal: string;
  mode: CreateMode;
  deviceId: DeviceId | undefined;
  useDevTeam: boolean;
  botTeam: ProjectBotTeam;
}): Parameters<CreateProjectClient["projectCreate"]>[0] {
  const goal = input.goal.replace(/\s+/g, " ").trim();
  const bots = { mode: "bots" as const, botTeam: input.botTeam };
  if (input.mode === "board") {
    return { goal, workspace: { kind: "board" }, ...bots };
  }
  const workspace = {
    kind: input.mode,
    ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
  };
  return input.useDevTeam ? { goal, workspace } : { goal, workspace, ...bots };
}

/** The Bot Team as the form holds it, with only the fields the owner set. */
export function botTeamOf(input: {
  plannerBotId: string;
  leadBotId: string;
  workerBotIds: readonly string[];
  autoMatch: boolean;
  peerReview?: boolean;
}): ProjectBotTeam {
  return {
    ...(input.plannerBotId !== ""
      ? { plannerBotId: input.plannerBotId as BotId }
      : {}),
    ...(input.leadBotId !== "" ? { leadBotId: input.leadBotId as BotId } : {}),
    workerBotIds: input.workerBotIds.slice(0, PROJECT_BOT_TEAM_MAX) as BotId[],
    autoMatch: input.autoMatch,
    ...(input.peerReview ? { peerReview: true } : {}),
  };
}

/** "API · Worker · research, writing" — what the selector says about a bot. */
export function botHint(bot: Bot): string {
  return [
    botBrainLabel(bot),
    bot.projectRole ? PROJECT_ROLE_LABEL[bot.projectRole] : undefined,
    bot.specialties && bot.specialties.length > 0
      ? bot.specialties.join(", ")
      : undefined,
    isEligibleProjectBot(bot) ? undefined : botIneligibleReason(bot),
  ]
    .filter((p): p is string => p !== undefined)
    .join(" · ");
}

export interface CreateProjectDialogProps {
  client: CreateProjectClient;
  bots: readonly Bot[];
  /** The owner's devices, for a workspace on a device. */
  devices?: readonly Device[] | undefined;
  onCreated: (projectId: string) => void;
  onClose: () => void;
}

export function CreateProjectDialog({
  client,
  bots,
  devices = [],
  onCreated,
  onClose,
}: CreateProjectDialogProps) {
  const titleId = useId();
  const goalRef = useRef<HTMLTextAreaElement>(null);
  const [goal, setGoal] = useState("");
  const [mode, setMode] = useState<CreateMode>("board");
  const [deviceId, setDeviceId] = useState<string>("");
  const [useDevTeam, setUseDevTeam] = useState(false);
  const defaults = defaultBotTeam(bots);
  const [plannerBotId, setPlannerId] = useState(defaults.plannerBotId);
  const [leadBotId, setLeadId] = useState(defaults.leadBotId);
  // The owner's own pick (even "None") is never replaced by a default arriving later.
  const picked = useRef({ planner: false, lead: false, device: false });
  const setPlanner = (id: string) => {
    picked.current.planner = true;
    setPlannerId(id);
  };
  const setLead = (id: string) => {
    picked.current.lead = true;
    setLeadId(id);
  };
  const [workerBotIds, setWorkers] = useState<string[]>([]);
  const [autoMatch, setAutoMatch] = useState(true);
  const [peerReview, setPeerReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const live = bots.filter((b) => b.archivedAt === undefined);
  const eligible = eligibleBots(bots);
  const availableDevices = devices.filter((d) => d.revokedAt === undefined);
  const onlineDevices = availableDevices.filter((d) => d.status === "online");

  // Auto-select the sole online device (typically "Hub (this server)") for Device Folder
  // mode so owners do not have to pick it manually unless they want another device.
  useEffect(() => {
    if (
      mode === "device-folder" &&
      !picked.current.device &&
      deviceId === "" &&
      onlineDevices.length === 1 &&
      onlineDevices[0]
    ) {
      setDeviceId(onlineDevices[0].id);
    }
  }, [mode, deviceId, onlineDevices]);

  // The roster may load after the dialog opened: fill in the defaults once it does.
  useEffect(() => {
    if (!picked.current.planner && defaults.plannerBotId !== "") {
      setPlannerId((cur) => (cur === "" ? defaults.plannerBotId : cur));
    }
    if (!picked.current.lead && defaults.leadBotId !== "") {
      setLeadId((cur) => (cur === "" ? defaults.leadBotId : cur));
    }
  }, [defaults.plannerBotId, defaults.leadBotId]);

  useEffect(() => {
    goalRef.current?.focus();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const trimmed = goal.trim();
  const needsDevice = mode === "device-folder" && deviceId === "";
  const canSubmit = trimmed !== "" && !needsDevice && !busy;
  const botsMode = mode === "board" || !useDevTeam;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(undefined);
    try {
      const { project } = await client.projectCreate(
        createParams({
          goal,
          mode,
          deviceId: deviceId === "" ? undefined : (deviceId as DeviceId),
          useDevTeam,
          botTeam: botTeamOf({
            plannerBotId,
            leadBotId,
            workerBotIds,
            autoMatch,
            peerReview,
          }),
        }),
      );
      onCreated(project.id);
    } catch {
      setError(CONTROL_FAILED);
    } finally {
      setBusy(false);
    }
  };

  const toggleWorker = (id: string) =>
    setWorkers((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center md:items-center">
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 bg-black/40"
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative flex max-h-[90dvh] w-full flex-col rounded-t-card border border-border bg-bg md:max-w-xl md:rounded-card"
      >
        <header className="flex items-center justify-between gap-3 border-b border-border bg-surface px-4 py-3">
          <h2 id={titleId} className="text-base font-semibold">
            New project
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 rounded-card px-3 text-sm text-accent"
          >
            Close
          </button>
        </header>
        <form
          className="flex flex-1 flex-col gap-4 overflow-y-auto p-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">Goal</span>
            <textarea
              ref={goalRef}
              className={`${input} min-h-20`}
              value={goal}
              maxLength={PROJECT_GOAL_MAX}
              placeholder="What should the bots get done?"
              onChange={(e) => setGoal(e.target.value.replace(/\n/g, " "))}
              required
            />
          </label>

          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-medium">Where it works</legend>
            {CREATE_MODES.map((m) => (
              <label
                key={m.value}
                className="flex items-start gap-2 rounded-card border border-border p-2 text-sm"
              >
                <input
                  type="radio"
                  name="project-mode"
                  className="mt-1"
                  value={m.value}
                  checked={mode === m.value}
                  onChange={() => setMode(m.value)}
                />
                <span className="flex flex-col">
                  <span>{m.label}</span>
                  <span className="text-xs text-muted">{m.hint}</span>
                </span>
              </label>
            ))}
            {mode !== "board" ? (
              <>
                <label className="flex flex-col gap-1 text-sm">
                  <span className="text-muted">
                    {mode === "device-folder"
                      ? "Device that holds the folder"
                      : "Device whose sandbox runs it"}
                  </span>
                  <select
                    className={input}
                    value={deviceId}
                    onChange={(e) => {
                      picked.current.device = true;
                      setDeviceId(e.target.value);
                    }}
                  >
                    <option value="">
                      {mode === "device-folder"
                        ? "Pick a device"
                        : "The Hub's own host"}
                    </option>
                    {availableDevices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                        {d.status === "online" ? "" : " (offline)"}
                      </option>
                    ))}
                  </select>
                </label>
                {onlineDevices.length === 0 ? (
                  <p className="rounded-card border border-border bg-surface px-3 py-2 text-xs text-muted">
                    No device is online right now. Connect a device to run in a{" "}
                    {mode === "device-folder"
                      ? "local folder"
                      : "device sandbox"}
                    , or choose <strong className="text-fg">Bot Board</strong>{" "}
                    to run directly on the Hub.
                  </p>
                ) : null}
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={useDevTeam}
                    onChange={(e) => setUseDevTeam(e.target.checked)}
                  />
                  Use my dev team from Settings → Advanced instead of bots
                </label>
              </>
            ) : null}
          </fieldset>

          {botsMode ? (
            <fieldset className="flex flex-col gap-3">
              <legend className="text-sm font-medium">Bot team</legend>
              {live.length === 0 ? (
                <p className="text-xs text-muted">
                  You have no bots yet. Make one under Bots first.
                </p>
              ) : null}
              <BotSelect
                label="Planning Bot"
                hint="Breaks the goal into cards."
                bots={live}
                value={plannerBotId}
                onChange={setPlanner}
              />
              <BotSelect
                label="Project Lead Bot"
                hint="Assigns cards and answers when you ask it to."
                bots={live}
                value={leadBotId}
                onChange={setLead}
              />
              <fieldset className="flex flex-col gap-1">
                <legend className="text-sm text-muted">Worker Bots</legend>
                <p className="text-xs text-muted">
                  {workerBotIds.length === 0
                    ? "None picked: all eligible bots can take cards."
                    : `${workerBotIds.length} picked.`}
                </p>
                <ul className="flex flex-col gap-1">
                  {live.map((b) => {
                    const ok = eligible.includes(b);
                    return (
                      <li key={b.id}>
                        <label
                          className={`flex items-start gap-2 text-sm ${ok ? "" : "text-muted"}`}
                        >
                          <input
                            type="checkbox"
                            className="mt-1"
                            disabled={!ok}
                            checked={workerBotIds.includes(b.id)}
                            onChange={() => toggleWorker(b.id)}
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
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={autoMatch}
                  onChange={(e) => setAutoMatch(e.target.checked)}
                />
                Auto-match bots to cards
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={peerReview}
                  onChange={(e) => setPeerReview(e.target.checked)}
                />
                Require peer review before cards complete
              </label>
            </fieldset>
          ) : null}

          <p className="text-xs text-muted">
            The plan waits for your approval before any card runs.
          </p>
          {error ? (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <button type="button" className={secondary} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className={primary} disabled={!canSubmit}>
              {busy ? "Starting…" : "Start project"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

/** One optional bot choice, each option saying whether the bot can work and what it's for. */
export function BotSelect({
  label,
  hint,
  bots,
  value,
  onChange,
  disabled = false,
  noneLabel = "None",
}: {
  label: string;
  hint?: string;
  bots: readonly Bot[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  noneLabel?: string;
}) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="text-muted">{label}</span>
      <select
        className={input}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{noneLabel}</option>
        {bots.map((b) => {
          const extra = botHint(b);
          return (
            <option key={b.id} value={b.id} disabled={!isEligibleProjectBot(b)}>
              {visible(extra === "" ? b.name : `${b.name} — ${extra}`)}
            </option>
          );
        })}
      </select>
      {hint ? <span className="text-xs text-muted">{hint}</span> : null}
    </label>
  );
}
