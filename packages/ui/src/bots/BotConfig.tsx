/**
 * OB-40: the config view behind a bot's card. The list's auxiliary controls live here, in
 * five collapsible sections that all start minimized; the owner opens only what they came
 * for. Save, Cancel and Delete sit at the foot and never move.
 *
 * The security logic is the panel's own (SB-08): the access confirmation before a widening
 * and the sharing fieldset still ask here; OB-96 retired SB-11's untrusted-model tick. When one of them needs the owner's attention on save, the Security section opens so
 * the question is on screen rather than hidden behind a collapsed header.
 *
 * Every label is text from the Hub: names, model ids and paths are rendered as text.
 *
 * OB-41b wires the slots OB-40 left: a Personality under the Instructions (sent with every
 * save, "" clears it), a backup brain under the Brain picker whose "None" is no failover, and
 * an "Other tools" checklist read once from `tool.catalog` the first time Tools opens. The
 * backup is sent only once touched, and a backup equal to the main brain is refused here with
 * the same comparison the Hub makes, so the owner sees the reason without a round trip.
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type BotBrain,
  type BotProactive,
  type BotRepoAccess,
  type BotSandbox,
  type CapabilitySelections,
  CONFINABLE_TOOLS,
  DEVICE_TOOL_NAMES,
  type Device,
  type HarnessId,
  LIMITS,
  type ModelRef,
  PROACTIVE_DEFAULT_INTERVAL_MINUTES,
  PROACTIVE_DEFAULT_MAX_PER_DAY,
  type ProviderView,
  type SafetyPreset,
  type SkillCuratorEntry,
  type UserId,
} from "@bokybot/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { HARNESS_NAMES } from "../brains/BrainCards.tsx";
import {
  apiModelOf,
  BrainPicker,
  brainOfBot,
  sameBrain,
} from "../brains/BrainPicker";
import type { ModelPickerClient } from "../brains/ModelPicker";
import {
  BotEmailPanel,
  type BotEmailPanelClient,
} from "../connectors/BotEmailPanel.tsx";
import type { Member } from "../settings/auth-api";
import { useFeature } from "../shared/features.tsx";
import { localTimezone } from "../shared/timezone.ts";
import { AvatarBuilder } from "./AvatarBuilder.tsx";
import {
  ACCESS_LABEL,
  AccessConfirm,
  BotAccess,
  SANDBOXED,
  wideningSandbox,
} from "./BotAccess.tsx";
import { BotAvatar } from "./BotAvatar.tsx";
import { BotRepos, type BotReposClient } from "./BotRepos.tsx";
import { avatarParts, encode } from "./pixel-avatar.ts";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const secondary =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const danger =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-danger disabled:opacity-60";

const wraps = "min-w-0 wrap-anywhere";

/** The sections, in the order the owner reads them. */
export type BotSection =
  | "instructions"
  | "brain"
  | "proactive"
  | "email"
  | "security"
  | "tools"
  | "avatar";

const SECTIONS: readonly { id: BotSection; title: string }[] = [
  { id: "instructions", title: "Instructions and Personality" },
  { id: "brain", title: "Brain" },
  { id: "proactive", title: "Proactive & Follow-ups" },
  { id: "email", title: "Email" },
  { id: "security", title: "Security" },
  { id: "tools", title: "Tools and Skills" },
  { id: "avatar", title: "Avatar" },
];

/**
 * OB-41b: the protocol now carries `personality` and `backupBrain`, so the slots OB-40 left
 * are wired. The tool catalogue feeds the "Other tools" checklist: every tool a bot may
 * enable, minus the device tools the checklist above already offers (RA-24).
 */
const DEVICE_TOOLS: ReadonlySet<string> = new Set(DEVICE_TOOL_NAMES);

/**
 * DA-08's presets as the owner reads them in this screen: the three approval modes
 * (decisions.md 2026-12-16). The wire names (`cautious` / `balanced` / `full_access`) are
 * kept; the owner sees Paranoid / Auto / Yolo. The Hub enforces the preset. HA-01: on a
 * harness brain (Claude Code, Codex, …) the preset picks the harness's own approvals, and no
 * preset is Auto; Device access below still holds in every one.
 */
const TOOL_SAFETY: readonly [SafetyPreset, string, string, string][] = [
  [
    "cautious",
    "Paranoid",
    "Ask me before running actions (strict checks).",
    "BokyBot asks you before every write, command or destructive call",
  ],
  [
    "balanced",
    "Auto",
    "Boss approves automatically, including destructive actions; only asks you in plain English if Boss thinks it should be denied.",
    "the brain's own Auto mode decides, and asks you only when it can't",
  ],
  [
    "full_access",
    "Yolo",
    "No approvals at all: the bot acts as you on your own devices.",
    "never asks: the bot acts as you, within its device access",
  ],
];
const safetyDescription = (p: SafetyPreset | "", harness: boolean): string =>
  harness
    ? (TOOL_SAFETY.find(([name]) => name === (p || "balanced"))?.[3] ?? "")
    : (TOOL_SAFETY.find(([name]) => name === p)?.[2] ??
      "Each device's own approval settings decide until you pick one.");
const safetyLabel = (p: SafetyPreset): string =>
  TOOL_SAFETY.find(([name]) => name === p)?.[1] ?? p;

const brainLabel = (brain: BotBrain | null): string => {
  if (!brain) return "No brain yet";
  if (brain.kind === "api") return brain.model ?? "API brain";
  const name = HARNESS_NAMES[brain.runtimeId as HarnessId] ?? brain.runtimeId;
  return brain.model ? `${name} · ${brain.model}` : name;
};

/** One entry of the Hub's `tool.catalog` (OB-41): a tool a bot may enable, and what it does. */
export interface ToolCatalogEntry {
  name: string;
  summary: string;
}

/** What Save sends up: the Hub fills in the id, owner and timestamps. */
export interface BotPatch {
  name: string;
  sharedWith: UserId[];
  ownerCanRead: boolean;
  sharedMemory: boolean;
  avatar?: string;
  instructions: string;
  /** OB-41: the bot's voice and tone; an empty string clears it. */
  personality: string;
  /** The API model the brain runs, for the access question's wording (SB-08). */
  model?: ModelRef;
  /** DF-57: sent when chosen; a new bot always sends one (OB-89: no Hub default). */
  brain?: BotBrain | null;
  /** OB-41: sent only when the owner touched it; null clears the backup brain. */
  backupBrain?: BotBrain | null;
  safetyPreset?: SafetyPreset | null;
  /**
   * OB-40: per-bot image/x-search overrides are gone; the Hub-wide capabilities under
   * Brains apply. `{}` replaces whatever an older bot carried.
   */
  capabilities: CapabilitySelections;
  sandbox: BotSandbox;
  allowedDevices: Bot["allowedDevices"];
  skills: string[];
  /**
   * RA-24/OB-41b: every tool the bot enables, device and other alike. A full-access bot's
   * device tools are the preset's union at run time; its stored ones are sent unchanged so
   * the "Other tools" checklist can still be turned on and off.
   */
  tools: string[];
  /** Granted GitHub / Forgejo repositories; sent only once touched on edit/create. */
  repos?: BotRepoAccess[];
  /** Per-bot proactive follow-up / check-in settings; sent once touched or enabled on create. */
  proactive?: BotProactive | null;
}

export interface BotConfigProps {
  busy: boolean;
  /** The caller is the Hub owner: the only one who may read the tool catalogue (OB-41). */
  owner: boolean;
  /** Absent for a new bot. */
  bot?: Bot | undefined;
  client: ModelPickerClient &
    Partial<Pick<HubClient, "request">> &
    Partial<BotEmailPanelClient> &
    Partial<BotReposClient>;
  members: readonly Member[] | undefined;
  membersError: boolean;
  /** The caller's own devices: where a folder may be mounted (SB-02), and what a bot may target. */
  devices: readonly Device[];
  /** The Hub's installed skills (U-31), so the owner can turn one on for this bot. */
  skills: readonly SkillCuratorEntry[] | undefined;
  /** The providers the picker starts from, for a static render or a test. */
  initialProviders?: readonly ProviderView[];
  /** OB-41b: the Hub's tool catalogue, for a static render or a test. */
  initialToolCatalog?: readonly ToolCatalogEntry[] | undefined;
  /** OB-40: sections the config starts with open, for the proof and static tests. */
  initialOpenSections?: readonly BotSection[];
  onCancel: () => void;
  onSave: (patch: BotPatch) => void;
  /** Owner-only, and never for the primary bot. */
  onDelete?: ((bot: Bot) => void) | undefined;
  deleting?: boolean;
}

/** BE-01: the email panel's slice of the client, when this build's client has it. */
function emailClientFor(
  client: BotConfigProps["client"],
): BotEmailPanelClient | undefined {
  const candidate = client as Partial<BotEmailPanelClient>;
  return typeof candidate.agentMailStatus === "function"
    ? (candidate as BotEmailPanelClient)
    : undefined;
}

export function BotConfig({
  busy,
  owner,
  bot,
  client,
  members,
  membersError,
  devices,
  skills,
  initialProviders,
  initialToolCatalog,
  initialOpenSections = [],
  onCancel,
  onSave,
  onDelete,
  deleting = false,
}: BotConfigProps) {
  const sharing = useFeature("sharing");
  const skillDescIdBase = useId();
  const [open, setOpen] = useState<ReadonlySet<BotSection>>(
    () => new Set(initialOpenSections),
  );
  const [name, setName] = useState(bot?.name ?? "");
  const [sharedWith, setSharedWith] = useState<UserId[]>(bot?.sharedWith ?? []);
  const [ownerCanRead, setOwnerCanRead] = useState(
    bot?.ownerReadSince !== undefined,
  );
  const [sharedMemory, setSharedMemory] = useState(bot?.sharedMemory === true);
  // U-12: what the builder edits, starting from the bot's look. The avatar is only sent
  // once it is touched, so renaming a bot keeps whatever key it has, even one this build
  // draws as the plain head (a newer Hub's, an upload).
  const [parts, setParts] = useState(() => avatarParts(bot?.avatar));
  const [touched, setTouched] = useState(false);
  const [instructions, setInstructions] = useState(bot?.instructions ?? "");
  // OB-41: the bot's voice and tone, saved with the rest of the form.
  const [personality, setPersonality] = useState(bot?.personality ?? "");
  // DF-57: the bot's brain, model and reasoning as one choice; null is none picked yet.
  const [brain, setBrainState] = useState<BotBrain | null>(() =>
    brainOfBot(bot),
  );
  // Sent only once chosen, so saving a name never moves a bot off its named model (DA-02).
  const [brainTouched, setBrainTouched] = useState(false);
  // OB-41: the failover brain, null for "None". Sent only once the owner touched it, so a
  // rename leaves a stored backup exactly as it was.
  const [backupBrain, setBackupBrain] = useState<BotBrain | null>(
    () => bot?.backupBrain ?? null,
  );
  const [backupTouched, setBackupTouched] = useState(false);
  // OB-41b: the Hub's tool catalogue, read once when the Tools section first opens.
  const [toolCatalog, setToolCatalog] = useState<
    readonly ToolCatalogEntry[] | undefined
  >(initialToolCatalog);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const catalogAsked = useRef(initialToolCatalog !== undefined);
  const model = apiModelOf(brain) ?? undefined;
  // OB-89: there is no Hub default to start from, so a new bot is saved only once a brain is
  // picked: a harness account, or a provider and one of its models.
  const picked =
    brain !== null &&
    (brain.kind !== "api" || (brain.providerId !== undefined && !!brain.model));
  const [brainMissing, setBrainMissing] = useState(false);
  // DA-08: "" means no preset, so the device's own policy alone decides.
  const [safety, setSafety] = useState<SafetyPreset | "">(
    bot?.safetyPreset ?? "",
  );
  // RA-24: a full-access bot is offered every device tool and cannot be narrowed here,
  // so the picker shows the union and saves nothing for it; the Hub computes that union
  // per run and the stored list stays as it was.
  const [tools, setTools] = useState<string[]>(bot?.tools ?? []);
  const fullAccess = safety === "full_access";
  // HA-01: a harness brain with no preset runs on its own Auto mode, so Auto reads as picked.
  const harnessBrain = brain !== null && brain.kind !== "api";
  const shownSafety: SafetyPreset | "" =
    safety === "" && harnessBrain ? "balanced" : safety;
  // SB-08: what the bot may reach. Always sent, so a bot the migration moved into a
  // sandbox has its flag cleared the moment the owner saves a mode.
  const [sandbox, setSandbox] = useState<BotSandbox>(bot?.sandbox ?? SANDBOXED);
  // OB-40: which devices the bot may target; a new bot reaches none until picked.
  const [allowedDevices, setAllowedDevices] = useState<Bot["allowedDevices"]>(
    bot?.allowedDevices ?? [],
  );
  // U-31: the skills stay local until Save now, so turning one on never writes on its own.
  const [chosenSkills, setChosenSkills] = useState<string[]>(
    () => bot?.skills ?? [],
  );
  const [repos, setRepos] = useState<BotRepoAccess[]>(() => bot?.repos ?? []);
  const [reposTouched, setReposTouched] = useState(false);
  const [proactiveTouched, setProactiveTouched] = useState(false);
  const [proactiveMode, setProactiveMode] = useState<BotProactive["mode"]>(
    () => bot?.proactive?.mode ?? "off",
  );
  const [proactiveInterval, setProactiveInterval] = useState<number>(
    () =>
      bot?.proactive?.checkInIntervalMinutes ??
      PROACTIVE_DEFAULT_INTERVAL_MINUTES,
  );
  const [proactiveMaxPerDay, setProactiveMaxPerDay] = useState<number>(
    () => bot?.proactive?.maxPerDay ?? PROACTIVE_DEFAULT_MAX_PER_DAY,
  );
  const [quietStart, setQuietStart] = useState<string>(
    () => bot?.proactive?.quietHoursStart ?? "",
  );
  const [quietEnd, setQuietEnd] = useState<string>(
    () => bot?.proactive?.quietHoursEnd ?? "",
  );
  const [proactiveTimezone, setProactiveTimezone] = useState<string>(
    () => bot?.proactive?.timezone ?? localTimezone(),
  );
  const [proactiveGuidance, setProactiveGuidance] = useState<string>(
    () => bot?.proactive?.guidance ?? "",
  );
  const [proactiveError, setProactiveError] = useState<string>();
  // The owner's own say-so, before the Hub's ask for a recent sign-in.
  const [asking, setAsking] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [confirming, setConfirming] = useState(false);

  // OB-41b: the Tools checklist's catalogue, read once, the first time the section opens.
  // Owner-only (the Hub refuses a member), and never for a static render that was handed
  // `initialToolCatalog` instead. A failure leaves the stored list untouched on save. The
  // answer is kept for as long as the config is open, not just until the open sections
  // change: toggling another section mid-read used to drop it for good (Sol, #442).
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!open.has("tools") || catalogAsked.current) return;
    if (!owner || client.request === undefined) return;
    catalogAsked.current = true;
    client.request("tool.catalog", {}).then(
      (r) => {
        if (mounted.current) setToolCatalog(r.tools);
      },
      () => {
        if (mounted.current) setCatalogFailed(true);
      },
    );
  }, [open, owner, client]);

  const widening = wideningSandbox(bot?.sandbox ?? SANDBOXED, sandbox);
  // OB-41: the Hub refuses a backup equal to the main brain, so the form says why first. A
  // null main brain is none of its own, which the Hub reads as an empty API brain.
  const backupClash =
    backupBrain !== null && sameBrain(backupBrain, brain ?? { kind: "api" });
  const backupError = backupClash ? "Same as the main brain" : undefined;
  // OB-41b: the catalogue minus what the device checklist above already offers (RA-24).
  const otherTools =
    toolCatalog?.filter((t) => !DEVICE_TOOLS.has(t.name)) ?? [];

  const openOnly = (section: BotSection) => {
    setOpen((prev) => new Set(prev).add(section));
  };
  const toggle = (section: BotSection) => {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(section)) next.delete(section);
      else next.add(section);
      return next;
    });
  };

  const nextProactive = (): BotProactive | null => {
    if (proactiveMode === "off") return null;
    const guidance = proactiveGuidance.trim();
    if (proactiveMode === "follow_ups") {
      return {
        mode: "follow_ups",
        ...(guidance ? { guidance } : {}),
      };
    }
    const interval = Math.min(
      1440,
      Math.max(
        30,
        Math.round(proactiveInterval || PROACTIVE_DEFAULT_INTERVAL_MINUTES),
      ),
    );
    const maxPerDay = Math.min(
      12,
      Math.max(
        1,
        Math.round(proactiveMaxPerDay || PROACTIVE_DEFAULT_MAX_PER_DAY),
      ),
    );
    const timezone = proactiveTimezone.trim();
    return {
      mode: "proactive",
      checkInIntervalMinutes: interval,
      maxPerDay,
      ...(quietStart && quietEnd
        ? { quietHoursStart: quietStart, quietHoursEnd: quietEnd }
        : {}),
      ...(timezone ? { timezone } : {}),
      ...(guidance ? { guidance } : {}),
    };
  };

  const patch = (): BotPatch => ({
    name,
    sharedWith,
    ownerCanRead: sharedWith.length > 0 && ownerCanRead,
    sharedMemory: sharedWith.length > 0 && sharedMemory,
    ...(touched ? { avatar: `preset:${encode(parts)}` } : {}),
    instructions,
    personality,
    ...(model ? { model } : {}),
    ...(!bot || brainTouched ? { brain } : {}),
    ...(backupTouched ? { backupBrain } : {}),
    safetyPreset: safety || null,
    // OB-40: no per-bot capability overrides; the Hub-wide selection under Brains applies.
    capabilities: {},
    sandbox,
    allowedDevices,
    skills: chosenSkills,
    // RA-24/OB-41b: a full-access bot's device tools are the Hub's union at run time, so the
    // ones it stores are sent unchanged; the "Other tools" checklist still turns on and off.
    tools,
    ...(reposTouched ? { repos } : {}),
    ...(proactiveTouched || (!bot && proactiveMode !== "off")
      ? { proactive: nextProactive() }
      : {}),
  });

  const submit = () => {
    if (!bot && !picked) {
      openOnly("brain");
      setBrainMissing(true);
      return;
    }
    // OB-41: a backup equal to the main brain is pointless, and the Hub would refuse it.
    if (backupError) {
      openOnly("brain");
      return;
    }
    if (
      proactiveMode === "proactive" &&
      Boolean(quietStart) !== Boolean(quietEnd)
    ) {
      openOnly("proactive");
      setProactiveError(
        "Set both quiet hours start and end, or leave both empty.",
      );
      return;
    }
    setProactiveError(undefined);
    if (!confirmed && (widening.host || widening.folders.length > 0)) {
      openOnly("security");
      setAsking(true);
      return;
    }
    onSave(patch());
  };

  const summary = (section: BotSection): string => {
    switch (section) {
      case "instructions": {
        const said = (text: string) => text.replace(/\s+/g, " ").trim();
        // OB-41: the personality is the other half of how the bot reads, so it shows here.
        const text = [said(instructions), said(personality)]
          .filter((part) => part !== "")
          .join(" · ");
        return text === ""
          ? "No instructions yet."
          : text.length > 80
            ? `${text.slice(0, 80)}…`
            : text;
      }
      case "brain":
        // OB-41: the failover choice reads beside the main one.
        return `${brainLabel(brain)} · backup: ${backupBrain ? brainLabel(backupBrain) : "None"}`;
      case "proactive": {
        if (proactiveMode === "off") return "Off";
        if (proactiveMode === "follow_ups") return "Follow-ups when asked";
        const every =
          proactiveInterval % 60 === 0
            ? `${proactiveInterval / 60}h`
            : `${proactiveInterval}m`;
        return `Proactive · every ${every} (max ${proactiveMaxPerDay}/day)`;
      }
      case "email":
        return bot ? "An email address of its own." : "Save the bot first.";
      case "security":
        return `${ACCESS_LABEL[sandbox.mode]} · ${shownSafety === "" ? "Tool safety set per device" : safetyLabel(shownSafety)}${repos.length > 0 ? ` · ${repos.length} repo${repos.length === 1 ? "" : "s"}` : ""}`;
      case "tools": {
        const other = tools.filter((name) => !DEVICE_TOOLS.has(name)).length;
        const device = fullAccess
          ? "every device tool"
          : `${tools.length} tool${tools.length === 1 ? "" : "s"}`;
        return `${chosenSkills.length} skill${chosenSkills.length === 1 ? "" : "s"} · ${device}${
          fullAccess && other > 0
            ? ` · ${other} other tool${other === 1 ? "" : "s"}`
            : ""
        }`;
      }
      case "avatar":
        return touched ? "A changed look" : "The bot's look";
    }
  };

  return (
    <form
      className="flex flex-col gap-3 rounded-card border border-border bg-surface-2 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <button
        type="button"
        className="self-start text-sm text-muted underline"
        onClick={onCancel}
      >
        ‹ Bots
      </button>
      <div className="flex items-center gap-3">
        <BotAvatar
          avatar={touched ? `preset:${encode(parts)}` : bot?.avatar}
          className="size-16"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h3 className={`text-lg font-semibold ${wraps}`} dir="auto">
            {bot ? `Edit ${bot.name}` : "New bot"}
          </h3>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Name</span>
            <input
              className={input}
              value={name}
              placeholder="Boss"
              onChange={(e) => setName(e.target.value)}
              maxLength={LIMITS.name}
              required
            />
          </label>
        </div>
      </div>
      {brain && brain.kind !== "api" ? (
        <p className="text-sm text-muted">
          <strong>Experimental</strong>: a harness brain runs only for your own
          bots, not shared ones.
        </p>
      ) : null}

      {SECTIONS.map(({ id, title }) => {
        const expanded = open.has(id);
        return (
          <section
            key={id}
            className="flex min-w-0 flex-col rounded-card border border-border bg-surface"
          >
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={`bot-section-${id}`}
              onClick={() => toggle(id)}
              className="flex min-h-11 w-full items-center justify-between gap-2 rounded-card px-3 py-2 text-left text-sm font-medium text-fg hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <span className={`${wraps}`}>{title}</span>
              <span
                aria-hidden="true"
                className="flex min-w-0 items-center gap-2 text-xs font-normal text-muted"
              >
                {expanded ? null : (
                  <span className={`truncate ${wraps}`}>{summary(id)}</span>
                )}
                <span>{expanded ? "▴" : "▾"}</span>
              </span>
            </button>
            {expanded ? (
              <fieldset
                id={`bot-section-${id}`}
                aria-label={title}
                className="flex min-w-0 flex-col gap-3 p-3 pt-0"
              >
                {id === "instructions" ? (
                  <>
                    <p className="text-xs text-muted">
                      Your bot's own instructions. They're added to the brain's
                      own system prompt, never replace it.
                    </p>
                    <label className="flex flex-col gap-1 text-sm">
                      <span className="text-muted">Instructions</span>
                      <textarea
                        className="min-h-24 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg"
                        value={instructions}
                        placeholder="What this bot is for, and how it should behave."
                        onChange={(e) => setInstructions(e.target.value)}
                        maxLength={LIMITS.instructions}
                      />
                    </label>
                    {/* OB-41: the personality is appended after the instructions: how it
                        talks, never what it may do. */}
                    <label className="flex flex-col gap-1 text-sm">
                      <span className="text-muted">Personality</span>
                      <textarea
                        className="min-h-24 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg"
                        value={personality}
                        placeholder="How it talks: tone, style, quirks."
                        onChange={(e) => setPersonality(e.target.value)}
                        maxLength={LIMITS.personality}
                      />
                    </label>
                  </>
                ) : null}
                {id === "brain" ? (
                  <>
                    <BrainPicker
                      client={client}
                      value={brain}
                      explicitReasoning
                      {...(initialProviders === undefined
                        ? {}
                        : { initialProviders })}
                      disabled={busy}
                      onChange={(next) => {
                        setBrainMissing(false);
                        setBrainState(next);
                        setBrainTouched(true);
                      }}
                    />
                    {brainMissing && !picked ? (
                      <p role="alert" className="text-sm text-danger">
                        Pick a brain for this bot.
                      </p>
                    ) : null}
                    {/* OB-41: the failover brain. "None" is a real choice here, so the
                        picker's null option is relabelled rather than reading "Pick a brain". */}
                    <fieldset
                      aria-label="Backup brain"
                      className="flex min-w-0 flex-col gap-2"
                    >
                      <legend className="text-sm font-medium">
                        Backup brain
                      </legend>
                      <p className="text-xs text-muted">
                        Used when the main brain is unavailable.
                      </p>
                      <BrainPicker
                        client={client}
                        value={backupBrain}
                        label="Backup brain"
                        nullLabel="None"
                        excludeRuntimes={["antigravity"]}
                        explicitReasoning
                        {...(initialProviders === undefined
                          ? {}
                          : { initialProviders })}
                        disabled={busy}
                        onChange={(next) => {
                          // Only the backup moves; the main brain is untouched.
                          setBackupBrain(next);
                          setBackupTouched(true);
                        }}
                      />
                      {backupError ? (
                        <p role="alert" className="text-sm text-danger">
                          {backupError}
                        </p>
                      ) : null}
                    </fieldset>
                  </>
                ) : null}
                {id === "proactive" ? (
                  <>
                    <p className="text-xs text-muted">
                      Let this bot schedule follow-ups when asked or proactively
                      check in on your main chat.
                    </p>
                    <label className="flex flex-col gap-1 text-sm">
                      <span className="text-muted">Mode</span>
                      <select
                        aria-label="Proactive mode"
                        className={input}
                        value={proactiveMode}
                        disabled={busy}
                        onChange={(e) => {
                          setProactiveMode(
                            e.currentTarget.value as BotProactive["mode"],
                          );
                          setProactiveTouched(true);
                          setProactiveError(undefined);
                        }}
                      >
                        <option value="off">Off</option>
                        <option value="follow_ups">Follow-ups only</option>
                        <option value="proactive">Proactive check-ins</option>
                      </select>
                    </label>
                    {proactiveMode === "follow_ups" ? (
                      <p className="text-xs text-muted">
                        This bot can schedule one-shot reminders and follow-ups
                        when you ask in chat, and stays quiet when you do not.
                      </p>
                    ) : null}
                    {proactiveMode === "proactive" ? (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="flex flex-col gap-1 text-sm">
                          <span className="text-muted">Check-in interval</span>
                          <select
                            aria-label="Check-in interval"
                            className={input}
                            value={String(proactiveInterval)}
                            disabled={busy}
                            onChange={(e) => {
                              setProactiveInterval(
                                Number(e.currentTarget.value),
                              );
                              setProactiveTouched(true);
                            }}
                          >
                            <option value="30">Every 30 minutes</option>
                            <option value="60">Every hour</option>
                            <option value="120">Every 2 hours</option>
                            <option value="180">Every 3 hours</option>
                            <option value="360">Every 6 hours</option>
                            <option value="720">Every 12 hours</option>
                            <option value="1440">Every 24 hours</option>
                          </select>
                        </label>
                        <label className="flex flex-col gap-1 text-sm">
                          <span className="text-muted">Max per day</span>
                          <input
                            type="number"
                            aria-label="Max per day"
                            className={input}
                            min={1}
                            max={12}
                            value={proactiveMaxPerDay}
                            disabled={busy}
                            onChange={(e) => {
                              const n = Number(e.currentTarget.value);
                              if (!Number.isNaN(n)) {
                                setProactiveMaxPerDay(n);
                                setProactiveTouched(true);
                              }
                            }}
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-sm">
                          <span className="text-muted">Quiet hours start</span>
                          <input
                            type="time"
                            aria-label="Quiet hours start"
                            className={input}
                            value={quietStart}
                            disabled={busy}
                            onChange={(e) => {
                              setQuietStart(e.currentTarget.value);
                              setProactiveTouched(true);
                              setProactiveError(undefined);
                            }}
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-sm">
                          <span className="text-muted">Quiet hours end</span>
                          <input
                            type="time"
                            aria-label="Quiet hours end"
                            className={input}
                            value={quietEnd}
                            disabled={busy}
                            onChange={(e) => {
                              setQuietEnd(e.currentTarget.value);
                              setProactiveTouched(true);
                              setProactiveError(undefined);
                            }}
                          />
                        </label>
                        {quietStart || quietEnd ? (
                          <div className="sm:col-span-2">
                            <button
                              type="button"
                              className={secondary}
                              disabled={busy}
                              onClick={() => {
                                setQuietStart("");
                                setQuietEnd("");
                                setProactiveTouched(true);
                                setProactiveError(undefined);
                              }}
                            >
                              Clear quiet hours
                            </button>
                          </div>
                        ) : null}
                        <label className="flex flex-col gap-1 text-sm sm:col-span-2">
                          <span className="text-muted">Timezone</span>
                          <input
                            type="text"
                            aria-label="Proactive timezone"
                            className={input}
                            value={proactiveTimezone}
                            placeholder={localTimezone()}
                            disabled={busy}
                            onChange={(e) => {
                              setProactiveTimezone(e.currentTarget.value);
                              setProactiveTouched(true);
                            }}
                          />
                        </label>
                      </div>
                    ) : null}
                    {proactiveMode !== "off" ? (
                      <label className="flex flex-col gap-1 text-sm">
                        <span className="text-muted">Guidance (optional)</span>
                        <textarea
                          aria-label="Proactive guidance"
                          className="min-h-20 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg"
                          value={proactiveGuidance}
                          maxLength={500}
                          placeholder="What should this bot check in on or stay quiet about?"
                          disabled={busy}
                          onChange={(e) => {
                            setProactiveGuidance(e.currentTarget.value);
                            setProactiveTouched(true);
                          }}
                        />
                      </label>
                    ) : null}
                    {proactiveError ? (
                      <p role="alert" className="text-sm text-danger">
                        {proactiveError}
                      </p>
                    ) : null}
                  </>
                ) : null}
                {id === "email" ? (
                  bot ? (
                    <BotEmailPanel
                      botId={bot.id}
                      botName={name.trim() || bot.name}
                      client={emailClientFor(client)}
                    />
                  ) : (
                    <p className="text-sm text-muted">
                      Save this bot first, then give it an email address.
                    </p>
                  )
                ) : null}
                {id === "security" ? (
                  <>
                    <BotAccess
                      client={
                        client.request
                          ? { request: client.request.bind(client) }
                          : undefined
                      }
                      sandbox={sandbox}
                      devices={devices}
                      shared={sharedWith.length > 0}
                      migrated={bot?.sandboxMigrated === true}
                      busy={busy}
                      onChange={(next) => {
                        setConfirmed(false);
                        setSandbox(next);
                      }}
                    />
                    {asking ? (
                      <AccessConfirm
                        botName={bot?.name ?? (name || "This bot")}
                        model={model}
                        devices={devices}
                        allowedDevices={allowedDevices}
                        sandbox={sandbox}
                        widening={widening}
                        busy={busy}
                        onConfirm={() => {
                          setAsking(false);
                          setConfirmed(true);
                          onSave(patch());
                        }}
                        onCancel={() => setAsking(false)}
                      />
                    ) : null}
                    <BotRepos
                      {...(bot ? { botId: bot.id } : {})}
                      repos={repos}
                      busy={busy}
                      client={client}
                      onChange={(next) => {
                        setRepos(next);
                        setReposTouched(true);
                      }}
                    />
                    <fieldset className="flex min-w-0 flex-col gap-2">
                      <legend className="text-sm font-medium">
                        Tool safety
                      </legend>
                      <div
                        role="radiogroup"
                        aria-label="Tool safety"
                        className="flex flex-wrap gap-2"
                      >
                        {TOOL_SAFETY.map(([value, label]) => (
                          // biome-ignore lint/a11y/useSemanticElements: OB-40's segmented control needs buttons with aria-checked, not native radios.
                          <button
                            key={value}
                            type="button"
                            role="radio"
                            aria-checked={shownSafety === value}
                            disabled={busy}
                            onClick={() => setSafety(value)}
                            className={`min-h-11 rounded-card border px-3 py-2 text-sm ${
                              shownSafety === value
                                ? "border-accent bg-accent text-accent-fg"
                                : "border-border text-fg"
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <p className="text-xs text-muted">
                        {safetyDescription(safety, harnessBrain)}
                      </p>
                    </fieldset>
                    <fieldset className="flex min-w-0 flex-col gap-2">
                      <legend className="text-sm font-medium">
                        Device access
                      </legend>
                      <label className="flex min-h-11 items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          className="size-4"
                          aria-label="All devices"
                          checked={allowedDevices === "all"}
                          disabled={busy}
                          onChange={(e) =>
                            setAllowedDevices(
                              e.currentTarget.checked ? "all" : [],
                            )
                          }
                        />
                        <span>All devices</span>
                      </label>
                      {devices.length === 0 ? (
                        <p className="text-sm text-muted">
                          No devices of yours yet. Pair one first.
                        </p>
                      ) : (
                        devices.map((d) => (
                          <label
                            key={d.id}
                            className="flex min-h-11 items-center gap-2 text-sm"
                          >
                            <input
                              type="checkbox"
                              className="size-4"
                              checked={
                                allowedDevices === "all" ||
                                allowedDevices.includes(d.id)
                              }
                              disabled={busy || allowedDevices === "all"}
                              onChange={(e) => {
                                // Read the target before the state updater: React clears
                                // `currentTarget` once the handler returns.
                                const on = e.currentTarget.checked;
                                setAllowedDevices((prev) =>
                                  on
                                    ? [
                                        ...new Set([
                                          ...(prev === "all" ? [] : prev),
                                          d.id,
                                        ]),
                                      ]
                                    : prev === "all"
                                      ? []
                                      : prev.filter((id) => id !== d.id),
                                );
                              }}
                            />
                            <span className={wraps}>{d.name}</span>
                          </label>
                        ))
                      )}
                    </fieldset>
                    {sharing ? (
                      <fieldset
                        className="flex flex-col gap-2 rounded-card border border-border p-3"
                        disabled={busy}
                      >
                        <legend className="text-sm font-medium">
                          Share this bot
                        </legend>
                        <p className="text-sm text-muted">
                          Chosen people get their own chats. This bot uses your
                          provider and model; you pay, including subscription
                          usage. They cannot edit the bot or see your keys or
                          other chats. Removing access keeps their history but
                          stops further messages.
                        </p>
                        {membersError ? (
                          <p role="alert">
                            People couldn't be read. Existing access is kept.
                          </p>
                        ) : members === undefined ? (
                          <p>Reading people…</p>
                        ) : null}
                        {members
                          ?.filter(
                            (m) =>
                              m.role !== "owner" &&
                              (!m.disabled ||
                                sharedWith.includes(m.userId as UserId)),
                          )
                          .map((m) => (
                            <label
                              key={m.userId}
                              className="flex min-h-11 items-center gap-2 text-sm"
                            >
                              <input
                                type="checkbox"
                                className="size-4"
                                checked={sharedWith.includes(
                                  m.userId as UserId,
                                )}
                                disabled={
                                  sandbox.mode === "host" ||
                                  (m.disabled &&
                                    !sharedWith.includes(m.userId as UserId))
                                }
                                onChange={(e) =>
                                  setSharedWith(
                                    e.currentTarget.checked
                                      ? [...sharedWith, m.userId as UserId]
                                      : sharedWith.filter(
                                          (id) => id !== m.userId,
                                        ),
                                  )
                                }
                              />
                              {m.avatar ? (
                                <BotAvatar
                                  avatar={m.avatar}
                                  className="size-8"
                                />
                              ) : null}
                              {m.loginName}
                              {m.disabled ? " (disabled)" : ""}
                            </label>
                          ))}
                        {sandbox.mode === "host" ? (
                          <p className="text-sm text-muted">
                            Choose Sandboxed or Folders before sharing.
                          </p>
                        ) : null}
                        {sharedWith.length > 0 ? (
                          <>
                            <label className="flex min-h-11 items-center gap-2 text-sm">
                              <input
                                type="checkbox"
                                checked={ownerCanRead}
                                onChange={(e) =>
                                  setOwnerCanRead(e.currentTarget.checked)
                                }
                              />
                              Let me read members' new chats with this bot
                            </label>
                            <label className="flex min-h-11 items-center gap-2 text-sm">
                              <input
                                type="checkbox"
                                checked={sharedMemory}
                                onChange={(e) =>
                                  setSharedMemory(e.currentTarget.checked)
                                }
                              />
                              Share this bot's memory between everyone using it
                            </label>
                          </>
                        ) : null}
                      </fieldset>
                    ) : null}
                    <p
                      aria-disabled="true"
                      className="flex min-h-11 items-center rounded-card border border-border bg-surface-2 px-3 py-2 text-sm text-muted opacity-60"
                    >
                      Vault access — coming soon
                    </p>
                  </>
                ) : null}
                {id === "tools" ? (
                  <>
                    <fieldset
                      aria-label="Skills"
                      className="flex flex-col gap-2"
                    >
                      <legend className="text-sm font-medium">Skills</legend>
                      <p className="text-xs text-muted">
                        Installed on this Hub — enable the ones this bot should
                        use.
                      </p>
                      {skills === undefined ? (
                        <p className="text-sm text-muted">Reading skills…</p>
                      ) : skills.length === 0 ? (
                        <p className="text-sm text-muted">
                          No skills are installed on this Hub yet.
                        </p>
                      ) : (
                        skills.map((s, i) => {
                          const descId = s.description
                            ? `${skillDescIdBase}-skill-${i}`
                            : undefined;
                          return (
                            <div key={s.name} className="flex flex-col">
                              <label className="flex min-h-11 items-center gap-2 text-sm">
                                <input
                                  type="checkbox"
                                  className="size-4 shrink-0"
                                  aria-describedby={descId}
                                  checked={chosenSkills.includes(s.name)}
                                  disabled={busy}
                                  onChange={(e) => {
                                    const on = e.currentTarget.checked;
                                    setChosenSkills((prev) =>
                                      on
                                        ? [...new Set([...prev, s.name])]
                                        : prev.filter((n) => n !== s.name),
                                    );
                                  }}
                                />
                                <span className={wraps}>{s.name}</span>
                                {s.disabled ? (
                                  <span className="text-xs text-muted">
                                    turned off by the curator
                                  </span>
                                ) : null}
                              </label>
                              {s.description ? (
                                <p
                                  id={descId}
                                  className={`-mt-2 pb-1 pl-6 text-xs text-muted ${wraps}`}
                                >
                                  {s.description}
                                </p>
                              ) : null}
                            </div>
                          );
                        })
                      )}
                    </fieldset>
                    <fieldset
                      aria-label="Device tools"
                      className="flex flex-col gap-2"
                    >
                      <legend className="text-sm font-medium">
                        Device tools
                      </legend>
                      {fullAccess ? (
                        <p className="text-sm text-muted">
                          Full access: this bot gets every device tool,
                          including new ones.
                          {sandbox.mode !== "host"
                            ? " This bot is confined, so its sandbox runs only the ones that stay inside it."
                            : ""}
                        </p>
                      ) : null}
                      <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                        {DEVICE_TOOL_NAMES.map((name) => {
                          // RA-24: a confined full-access bot only really gets the tools
                          // SB-03 lets through, so the ticks show that set.
                          const offered =
                            sandbox.mode === "host" ||
                            name === "shell" ||
                            CONFINABLE_TOOLS.has(name);
                          return (
                            <label
                              key={name}
                              className="flex min-h-11 items-center gap-2 text-sm"
                            >
                              <input
                                type="checkbox"
                                className="size-4"
                                checked={
                                  fullAccess ? offered : tools.includes(name)
                                }
                                disabled={fullAccess || busy}
                                onChange={(e) => {
                                  if (fullAccess) return;
                                  const on = e.currentTarget.checked;
                                  setTools((prev) =>
                                    on
                                      ? [...new Set([...prev, name])]
                                      : prev.filter((t) => t !== name),
                                  );
                                }}
                              />
                              {name}
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>
                    {/* OB-41b: the rest of the catalogue (`tool.catalog`), minus the device
                        tools above. Ticking one edits the same list, so Save sends the union. */}
                    <fieldset
                      aria-label="Other tools"
                      className="flex flex-col gap-2"
                    >
                      <legend className="text-sm font-medium">
                        Other tools
                      </legend>
                      {catalogFailed ? (
                        <p className="text-sm text-muted">
                          The Hub's tools couldn't be read.
                        </p>
                      ) : toolCatalog === undefined ? (
                        <p className="text-sm text-muted">Reading tools…</p>
                      ) : otherTools.length === 0 ? (
                        <p className="text-sm text-muted">
                          No other tools on this Hub.
                        </p>
                      ) : (
                        <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                          {otherTools.map((t) => (
                            <label
                              key={t.name}
                              className="flex min-h-11 items-start gap-2 text-sm"
                            >
                              <input
                                type="checkbox"
                                className="mt-1 size-4"
                                checked={tools.includes(t.name)}
                                disabled={busy}
                                onChange={(e) => {
                                  const on = e.currentTarget.checked;
                                  setTools((prev) =>
                                    on
                                      ? [...new Set([...prev, t.name])]
                                      : prev.filter((n) => n !== t.name),
                                  );
                                }}
                              />
                              <span className="flex min-w-0 flex-col">
                                <span className={wraps}>{t.name}</span>
                                {t.summary ? (
                                  <span className="text-xs text-muted">
                                    {t.summary}
                                  </span>
                                ) : null}
                              </span>
                            </label>
                          ))}
                        </div>
                      )}
                    </fieldset>
                  </>
                ) : null}
                {id === "avatar" ? (
                  <AvatarBuilder
                    parts={parts}
                    onChange={(next) => {
                      setParts(next);
                      setTouched(true);
                    }}
                  />
                ) : null}
              </fieldset>
            ) : null}
          </section>
        );
      })}

      <div className="sticky bottom-0 z-10 -mx-3 flex flex-wrap gap-2 border-t border-border bg-surface px-3 py-3 md:bg-surface/95 md:backdrop-blur">
        <button type="submit" className={primary} disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" className={secondary} onClick={onCancel}>
          Cancel
        </button>
      </div>
      {bot ? (
        bot.primary ? (
          <p className="text-xs text-muted">
            Your primary bot can't be deleted.
          </p>
        ) : onDelete ? (
          <button
            type="button"
            className={danger}
            disabled={busy}
            onClick={() => setConfirming(true)}
          >
            Delete
          </button>
        ) : null
      ) : null}
      {confirming && bot && onDelete ? (
        <DeleteConfirm
          bot={bot}
          deleting={deleting}
          busy={busy}
          onDelete={() => onDelete(bot)}
          onKeep={() => setConfirming(false)}
        />
      ) : null}
    </form>
  );
}

/**
 * What deleting costs, before it happens. The Hub deletes the bot and every chat with it,
 * the members' as well as the owner's (`bot.delete`, H-20/OB-66), so the dialog says exactly
 * that.
 */
export function DeleteConfirm({
  bot,
  deleting,
  busy,
  onDelete,
  onKeep,
}: {
  bot: Bot;
  deleting: boolean;
  busy: boolean;
  onDelete: () => void;
  onKeep: () => void;
}) {
  return (
    <fieldset
      aria-label={`Delete ${bot.name}`}
      className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface-2 p-3"
    >
      <h4 className={`font-medium ${wraps}`} dir="auto">
        Delete "{bot.name}"?
      </h4>
      <p className="text-sm text-muted">
        {bot.visibility === "shared"
          ? "Every chat with it is deleted too, yours and every member's it is shared with. None of them can be brought back."
          : "Every chat with it is deleted too, and none of them can be brought back."}
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={danger}
          disabled={busy}
          onClick={onDelete}
        >
          {deleting ? "Deleting…" : "Delete it"}
        </button>
        <button type="button" className={secondary} onClick={onKeep}>
          Keep it
        </button>
      </div>
    </fieldset>
  );
}
