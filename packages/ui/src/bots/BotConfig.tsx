/**
 * OB-40: the config view behind a bot's card. The list's auxiliary controls live here, in
 * collapsible sections that start minimized; the owner opens only what they came for. Save,
 * Cancel and Delete sit at the foot and never move.
 *
 * Access level, folders, repository access, device access, and per-device approval modes
 * live in Settings → Security and Approvals so every bot's security settings are managed in
 * one unified place. Saving here never touches or wipes those fields.
 *
 * Every label is text from the Hub: names, model ids and paths are rendered as text.
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type BotBrain,
  type BotProactive,
  type BrainView,
  type CapabilitySelections,
  classifyBotTosSharingRisk,
  DEVICE_TOOL_NAMES,
  type Device,
  type DeviceId,
  evaluateBotTosSharingTransition,
  type HarnessId,
  isBotShared,
  LIMITS,
  type ModelPresetView,
  type ProviderView,
  resolveRecommendedBotTools,
  type SkillCuratorEntry,
  TOS_BAN_RISK_ERROR_CODE,
  type TosBanRiskErrorData,
  type UserId,
} from "@bokybot/protocol";
import { useEffect, useRef, useState } from "react";
import { HARNESS_NAMES } from "../brains/BrainCards.tsx";
import { BrainPicker, brainOfBot, sameBrainModel } from "../brains/BrainPicker";
import type { ModelPickerClient } from "../brains/ModelPicker";
import {
  BotEmailPanel,
  type BotEmailPanelClient,
} from "../connectors/BotEmailPanel.tsx";
import {
  BotGatewaysPanel,
  type BotGatewaysPanelClient,
} from "../gateways/BotGatewaysPanel.tsx";
import type { Member } from "../settings/auth-api";
import { useOpenSecuritySettings } from "../settings/SecurityApprovalsPanel.tsx";
import { requestSecurityBot } from "../settings/security-bot-request.ts";
import { useFeature } from "../shared/features.tsx";
import { AvatarBuilder } from "./AvatarBuilder.tsx";
import { BotAvatar } from "./BotAvatar.tsx";
import {
  BotProactiveSection,
  buildProactivePatch,
  initialProactiveDraft,
  type ProactiveDraft,
  proactiveSummary,
} from "./BotProactiveSection.tsx";
import { SharedDeviceScope } from "./BotSharing.tsx";
import { BotSubtaskRoutingSection } from "./BotSubtaskRoutingSection.tsx";
import { BotToolsSection } from "./BotToolsSection.tsx";
import { avatarParts, encode } from "./pixel-avatar.ts";
import {
  runtimeAuthModeFromBrains,
  TosBanRiskBanner,
  TosBanRiskDialog,
} from "./TosSharingWarning.tsx";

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
  | "gateways"
  | "sharing"
  | "tools"
  | "avatar";

const BASE_SECTIONS: readonly { id: BotSection; title: string }[] = [
  { id: "instructions", title: "Instructions and Personality" },
  { id: "brain", title: "Brain" },
  { id: "proactive", title: "Proactive & Follow-ups" },
  { id: "email", title: "Email" },
  { id: "gateways", title: "Messaging Gateways" },
  { id: "tools", title: "Tools and Skills" },
  { id: "avatar", title: "Avatar" },
];

/**
 * OB-41b: the protocol now carries `personality` and `backupBrain`, so the slots OB-40 left
 * are wired. The tool catalogue feeds the "Other tools" checklist: every tool a bot may
 * enable, minus the device tools the checklist above already offers (RA-24).
 */
const DEVICE_TOOLS: ReadonlySet<string> = new Set(DEVICE_TOOL_NAMES);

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
  /**
   * Multi-user S3: which of the bot's devices the people it is shared with inherit; null
   * inherits them all. Sent only for a saved bot that is shared.
   */
  sharedDevices?: DeviceId[] | null;
  ownerCanRead: boolean;
  sharedMemory: boolean;
  avatar?: string;
  instructions: string;
  /** OB-41: the bot's voice and tone; an empty string clears it. */
  personality: string;
  /** DF-57: sent when chosen; a new bot always sends one (OB-89: no Hub default). */
  brain?: BotBrain | null;
  /** OB-41: sent only when the owner touched it; null clears the backup brain. */
  backupBrain?: BotBrain | null;
  /**
   * OB-40: per-bot image/x-search overrides are gone; the Hub-wide capabilities under
   * Brains apply. `{}` replaces whatever an older bot carried.
   */
  capabilities: CapabilitySelections;
  skills: string[];
  /**
   * RA-24/OB-41b: every tool the bot enables, device and other alike. A full-access bot's
   * device tools are the preset's union at run time; its stored ones are sent unchanged so
   * the "Other tools" checklist can still be turned on and off.
   */
  tools: string[];
  /** Per-bot proactive follow-up / check-in settings; sent once touched or enabled on create. */
  proactive?: BotProactive | null;
  /** Per-bot subtask routing guardrails; sent once touched or enabled on create. */
  allowSubtaskModels?: boolean;
  allowOtherBrains?: boolean;
  /** Explicit owner confirmation of ToS account-ban risk for multi-user sharing. */
  acknowledgeTosBanRisk?: boolean;
}

export interface BotConfigProps {
  busy: boolean;
  /** The caller is the Hub owner (controls Hub-wide skill picking; any bot owner may share their own bot). */
  owner: boolean;
  /** Absent for a new bot. */
  bot?: Bot | undefined;
  client: ModelPickerClient &
    Partial<Pick<HubClient, "request">> &
    Partial<BotEmailPanelClient> &
    Partial<BotGatewaysPanelClient>;
  members: readonly Member[] | undefined;
  membersError: boolean;
  /** The owner's own devices, so the sharing summary names the ones recipients inherit. */
  devices?: readonly Device[];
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
  /** Never offered for the primary bot. */
  onDelete?: ((bot: Bot) => void) | undefined;
  deleting?: boolean;
  /** Promotes this saved private bot to the caller's primary bot. */
  onSetPrimary?: ((bot: Bot) => void) | undefined;
  settingPrimary?: boolean;
  /** Name of the caller's current primary bot, for confirmation copy. */
  currentPrimaryName?: string | undefined;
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

function gatewaysClientFor(
  client: BotConfigProps["client"],
): BotGatewaysPanelClient | undefined {
  const candidate = client as Partial<BotGatewaysPanelClient>;
  return typeof candidate.gatewayList === "function"
    ? (candidate as BotGatewaysPanelClient)
    : undefined;
}

export function BotConfig({
  busy,
  owner,
  bot,
  client,
  members,
  membersError,
  devices = [],
  skills,
  initialProviders,
  initialToolCatalog,
  initialOpenSections = [],
  onCancel,
  onSave,
  onDelete,
  deleting = false,
  onSetPrimary,
  settingPrimary = false,
  currentPrimaryName,
}: BotConfigProps) {
  const sharing = useFeature("sharing");
  const openSecuritySettings = useOpenSecuritySettings();
  const sections =
    sharing && owner
      ? [
          ...BASE_SECTIONS.slice(0, 5),
          { id: "sharing" as const, title: "Sharing" },
          ...BASE_SECTIONS.slice(5),
        ]
      : BASE_SECTIONS;
  const [open, setOpen] = useState<ReadonlySet<BotSection>>(
    () => new Set(initialOpenSections),
  );
  const [name, setName] = useState(bot?.name ?? "");
  const [sharedWith, setSharedWith] = useState<UserId[]>(bot?.sharedWith ?? []);
  const [ownerCanRead, setOwnerCanRead] = useState(
    bot?.ownerReadSince !== undefined,
  );
  const [sharedMemory, setSharedMemory] = useState(bot?.sharedMemory === true);
  const [sharedDevices, setSharedDevices] = useState<DeviceId[] | null>(
    bot?.sharedDevices ? [...bot.sharedDevices] : null,
  );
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
  const [allowSubtaskModels, setAllowSubtaskModels] = useState(
    bot?.allowSubtaskModels === true,
  );
  const [subtaskModelsTouched, setSubtaskModelsTouched] = useState(false);
  const [allowOtherBrains, setAllowOtherBrains] = useState(
    bot?.allowOtherBrains === true,
  );
  const [otherBrainsTouched, setOtherBrainsTouched] = useState(false);
  // OB-41b: the Hub's tool catalogue, read once when the Tools section first opens.
  const [toolCatalog, setToolCatalog] = useState<
    readonly ToolCatalogEntry[] | undefined
  >(initialToolCatalog);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const catalogAsked = useRef(initialToolCatalog !== undefined);
  // OB-89: there is no Hub default to start from, so a new bot is saved only once a brain is
  // picked: a harness account, or a provider and one of its models.
  const picked =
    brain !== null &&
    (brain.kind !== "api" || (brain.providerId !== undefined && !!brain.model));
  const [brainMissing, setBrainMissing] = useState(false);
  // RA-24: a legacy full-access bot is offered every device tool and cannot be narrowed here,
  // so the picker shows the union and saves nothing for it; the Hub computes that union
  // per run and the stored list stays as it was.
  const [tools, setTools] = useState<string[]>(() =>
    bot
      ? bot.tools
      : initialToolCatalog
        ? resolveRecommendedBotTools(initialToolCatalog.map((t) => t.name))
        : [],
  );
  const toolsTouched = useRef(false);
  const fullAccess = bot?.safetyPreset === "full_access";
  const sandboxMode = bot?.sandbox.mode ?? "sandboxed";
  // U-31: the skills stay local until Save now, so turning one on never writes on its own.
  const [chosenSkills, setChosenSkills] = useState<string[]>(
    () => bot?.skills ?? [],
  );
  const [proactiveTouched, setProactiveTouched] = useState(false);
  const [proactiveDraft, setProactiveDraft] = useState<ProactiveDraft>(() =>
    initialProactiveDraft(bot?.proactive),
  );
  const [proactiveError, setProactiveError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [confirmingPrimary, setConfirmingPrimary] = useState(false);
  const [tosConfirm, setTosConfirm] = useState<{
    data: TosBanRiskErrorData;
    patch: BotPatch;
  } | null>(null);
  const [providers, setProviders] = useState<
    readonly ProviderView[] | undefined
  >(initialProviders);
  const [brains, setBrains] = useState<readonly BrainView[] | undefined>(
    undefined,
  );
  const [modelPresets, setModelPresets] = useState<
    readonly ModelPresetView[] | undefined
  >(undefined);

  useEffect(() => {
    if (initialProviders !== undefined) setProviders(initialProviders);
  }, [initialProviders]);

  // Load providers, harness auth modes, and model presets when available so
  // ToS account-ban risk banners and confirmation prompts stay accurate.
  useEffect(() => {
    let alive = true;
    if (
      initialProviders === undefined &&
      typeof client.providerList === "function"
    ) {
      void client
        .providerList()
        .then((r) => {
          if (alive && Array.isArray(r?.providers)) setProviders(r.providers);
        })
        .catch(() => {});
    }
    if (typeof client.request === "function") {
      void client
        .request("brain.list", {})
        .then((r) => {
          if (alive && Array.isArray(r?.brains)) setBrains(r.brains);
        })
        .catch(() => {});
      void client
        .request("modelPreset.list", {})
        .then((r) => {
          if (alive && Array.isArray(r?.modelPresets)) {
            setModelPresets(r.modelPresets);
          }
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [client, initialProviders]);

  // OB-41b: the Tools checklist's catalogue, read once, the first time the section opens.
  // The Hub answers with what the caller's bots may use. Never for a static render handed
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
    if ((bot && !open.has("tools")) || catalogAsked.current) return;
    if (client.request === undefined) return;
    catalogAsked.current = true;
    client.request("tool.catalog", {}).then(
      (r) => {
        if (!mounted.current) return;
        setToolCatalog(r.tools);
        if (!bot && !toolsTouched.current) {
          setTools(resolveRecommendedBotTools(r.tools.map((t) => t.name)));
        }
      },
      () => {
        if (mounted.current) setCatalogFailed(true);
      },
    );
  }, [bot, open, client]);

  // OB-41: the Hub refuses a backup targeting the exact same `(brain, model)` as the main brain
  // (a no-op failover loop), while allowing a different model on the same brain.
  const backupClash =
    backupBrain !== null &&
    sameBrainModel(backupBrain, brain ?? { kind: "api" });
  const backupError = backupClash
    ? "Same brain and model as the main brain — pick a different model or another brain."
    : undefined;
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

  const patch = (): BotPatch => ({
    name,
    sharedWith,
    ownerCanRead: sharedWith.length > 0 && ownerCanRead,
    sharedMemory: sharedWith.length > 0 && sharedMemory,
    ...(bot && sharedWith.length > 0 ? { sharedDevices } : {}),
    ...(touched ? { avatar: `preset:${encode(parts)}` } : {}),
    instructions,
    personality,
    ...(!bot || brainTouched ? { brain } : {}),
    ...(backupTouched ? { backupBrain } : {}),
    ...(subtaskModelsTouched || (!bot && allowSubtaskModels)
      ? { allowSubtaskModels }
      : {}),
    ...(otherBrainsTouched || (!bot && allowOtherBrains)
      ? { allowOtherBrains }
      : {}),
    // OB-40: no per-bot capability overrides; the Hub-wide selection under Brains applies.
    capabilities: {},
    skills: chosenSkills,
    // RA-24/OB-41b: a full-access bot's device tools are the Hub's union at run time, so the
    // ones it stores are sent unchanged; the "Other tools" checklist still turns on and off.
    tools,
    ...(proactiveTouched || (!bot && proactiveDraft.mode !== "off")
      ? { proactive: buildProactivePatch(proactiveDraft) }
      : {}),
  });

  const tosRiskContext = {
    providers,
    modelPresets,
    runtimeAuthMode: runtimeAuthModeFromBrains(brains),
  };

  const draftBotForRisk = {
    brain: !bot || brainTouched ? brain : bot.brain,
    backupBrain: backupTouched ? backupBrain : bot?.backupBrain,
    model: !bot || brainTouched ? undefined : bot.model,
    modelPresetId: !bot || brainTouched ? undefined : bot.modelPresetId,
    visibility: (sharing
      ? sharedWith.length > 0
        ? "shared"
        : "personal"
      : (bot?.visibility ?? "personal")) as "personal" | "shared",
    sharedWith: sharing ? sharedWith : (bot?.sharedWith ?? []),
  };

  const draftRiskyBrains = classifyBotTosSharingRisk(
    draftBotForRisk,
    tosRiskContext,
  );
  const persistedRiskyBrains =
    bot && isBotShared(bot)
      ? classifyBotTosSharingRisk(bot, tosRiskContext)
      : [];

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
      proactiveDraft.mode === "proactive" &&
      Boolean(proactiveDraft.quietStart) !== Boolean(proactiveDraft.quietEnd)
    ) {
      openOnly("proactive");
      setProactiveError(
        "Set both quiet hours start and end, or leave both empty.",
      );
      return;
    }
    setProactiveError(undefined);
    const nextPatch = patch();
    const transition = evaluateBotTosSharingTransition(
      bot ?? null,
      draftBotForRisk,
      tosRiskContext,
    );
    if (transition) {
      setTosConfirm({
        data: {
          code: TOS_BAN_RISK_ERROR_CODE,
          trigger: transition.trigger,
          botName: name.trim() || bot?.name || "this bot",
          sharedUserCount: transition.sharedUserCount,
          riskyBrains: transition.riskyBrains,
        },
        patch: nextPatch,
      });
      return;
    }
    onSave(nextPatch);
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
      case "proactive":
        return proactiveSummary(proactiveDraft);
      case "email":
        return bot ? "An email address of its own." : "Save the bot first.";
      case "gateways":
        return bot
          ? "Telegram, Discord, Slack, WhatsApp, Matrix, ntfy."
          : "Save the bot first.";
      case "sharing":
        return sharedWith.length > 0
          ? `Shared with ${sharedWith.length} ${sharedWith.length === 1 ? "person" : "people"}`
          : "Only you";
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
          <div className="flex flex-wrap items-center gap-2">
            <h3 className={`text-lg font-semibold ${wraps}`} dir="auto">
              {bot ? `Edit ${bot.name}` : "New bot"}
            </h3>
            {bot?.primary ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/40 bg-accent/15 px-2.5 py-0.5 text-xs font-semibold text-accent">
                <span aria-hidden="true">★</span>
                Primary
              </span>
            ) : null}
          </div>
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

      {bot && persistedRiskyBrains.length > 0 ? (
        <TosBanRiskBanner
          riskyBrains={persistedRiskyBrains}
          context="sharing"
          sharedUserCount={bot.sharedWith?.length ?? 1}
        />
      ) : null}
      {brain && brain.kind !== "api" ? (
        <p className="text-sm text-muted">
          <strong>Experimental</strong>: a harness brain runs only for your own
          bots, not shared ones.
        </p>
      ) : null}

      {sections.map(({ id, title }) => {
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
              className={`flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm font-medium text-fg transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                expanded
                  ? "rounded-t-[calc(var(--radius)-1px)]"
                  : "rounded-[calc(var(--radius)-1px)]"
              }`}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                <span className="shrink-0">{title}</span>
                {expanded ? null : (
                  <span
                    aria-hidden="true"
                    className="min-w-0 truncate text-xs font-normal text-muted sm:text-right"
                  >
                    {summary(id)}
                  </span>
                )}
              </span>
              <span
                aria-hidden="true"
                className="shrink-0 text-xs font-normal text-muted"
              >
                {expanded ? "▴" : "▾"}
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
                    {(draftBotForRisk.visibility === "shared" ||
                      (bot && isBotShared(bot))) &&
                    draftRiskyBrains.length > 0 ? (
                      <TosBanRiskBanner
                        riskyBrains={draftRiskyBrains}
                        context="brain"
                        sharedUserCount={
                          draftBotForRisk.sharedWith.length ||
                          bot?.sharedWith?.length ||
                          1
                        }
                      />
                    ) : null}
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
                        Used when the main brain is unavailable. You can also
                        pick a different model on the same brain.
                      </p>
                      <BrainPicker
                        client={client}
                        value={backupBrain}
                        label="Backup brain"
                        nullLabel="None"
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
                    <BotSubtaskRoutingSection
                      allowSubtaskModels={allowSubtaskModels}
                      allowOtherBrains={allowOtherBrains}
                      disabled={busy}
                      onToggleModels={(next) => {
                        setAllowSubtaskModels(next);
                        setSubtaskModelsTouched(true);
                      }}
                      onToggleOtherBrains={(next) => {
                        setAllowOtherBrains(next);
                        setOtherBrainsTouched(true);
                      }}
                    />
                  </>
                ) : null}
                {id === "proactive" ? (
                  <BotProactiveSection
                    busy={busy}
                    draft={proactiveDraft}
                    error={proactiveError}
                    onChange={(next) => {
                      setProactiveDraft(next);
                      setProactiveTouched(true);
                      setProactiveError(undefined);
                    }}
                  />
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
                {id === "gateways" ? (
                  bot ? (
                    <BotGatewaysPanel
                      botId={bot.id}
                      botName={name.trim() || bot.name}
                      owner={owner}
                      client={gatewaysClientFor(client)}
                      tosRiskyBrains={draftRiskyBrains}
                    />
                  ) : (
                    <p className="text-sm text-muted">
                      Save this bot first, then connect messaging gateways.
                    </p>
                  )
                ) : null}
                {id === "sharing" && sharing ? (
                  <fieldset
                    className="flex flex-col gap-2 rounded-card border border-border p-3"
                    disabled={busy}
                  >
                    <legend className="text-sm font-medium">
                      Share this bot
                    </legend>
                    {draftRiskyBrains.length > 0 ? (
                      <TosBanRiskBanner
                        riskyBrains={draftRiskyBrains}
                        context="sharing"
                        sharedUserCount={sharedWith.length || undefined}
                      />
                    ) : null}
                    <p className="text-sm text-muted">
                      Chosen people get their own chats. This bot uses your
                      provider and model; you pay, including subscription usage.
                      They cannot edit the bot or see your keys or other chats.
                      Removing access keeps their history but stops further
                      messages.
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
                            checked={sharedWith.includes(m.userId as UserId)}
                            disabled={
                              bot?.primary === true ||
                              sandboxMode === "host" ||
                              (m.disabled &&
                                !sharedWith.includes(m.userId as UserId))
                            }
                            onChange={(e) =>
                              setSharedWith(
                                e.currentTarget.checked
                                  ? [...sharedWith, m.userId as UserId]
                                  : sharedWith.filter((id) => id !== m.userId),
                              )
                            }
                          />
                          {m.avatar ? (
                            <BotAvatar avatar={m.avatar} className="size-8" />
                          ) : null}
                          {m.loginName}
                          {m.disabled ? " (disabled)" : ""}
                        </label>
                      ))}
                    {bot?.primary === true ? (
                      <p className="text-sm text-muted">
                        Your primary bot can't be shared. Set another bot as
                        primary first.
                      </p>
                    ) : sandboxMode === "host" ? (
                      <p className="text-sm text-muted">
                        Choose Sandboxed or Folders in Security and Approvals
                        before sharing.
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
                        {bot && sandboxMode !== "host" ? (
                          <SharedDeviceScope
                            bot={{
                              allowedDevices: bot.allowedDevices,
                              sandbox: bot.sandbox,
                            }}
                            devices={devices}
                            value={sharedDevices}
                            onChange={setSharedDevices}
                            disabled={busy}
                            idPrefix={`bot-${bot.id}`}
                          />
                        ) : null}
                      </>
                    ) : null}
                  </fieldset>
                ) : null}
                {id === "tools" ? (
                  <BotToolsSection
                    busy={busy}
                    canPickSkills={owner}
                    skills={skills}
                    chosenSkills={chosenSkills}
                    onToggleSkill={(skillName, on) =>
                      setChosenSkills((prev) =>
                        on
                          ? [...new Set([...prev, skillName])]
                          : prev.filter((n) => n !== skillName),
                      )
                    }
                    fullAccess={fullAccess}
                    sandboxMode={sandboxMode}
                    tools={tools}
                    onToggleTool={(toolName, on) => {
                      toolsTouched.current = true;
                      setTools((prev) =>
                        on
                          ? [...new Set([...prev, toolName])]
                          : prev.filter((t) => t !== toolName),
                      );
                    }}
                    onAddRecommendedTools={() => {
                      if (!toolCatalog) return;
                      toolsTouched.current = true;
                      const rec = resolveRecommendedBotTools(
                        toolCatalog.map((t) => t.name),
                      );
                      setTools((prev) => [...new Set([...prev, ...rec])]);
                    }}
                    catalogFailed={catalogFailed}
                    toolCatalog={toolCatalog}
                    otherTools={otherTools}
                  />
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

      {!owner ? (
        <p className="text-xs text-muted">
          Only you can use this bot. It runs Sandboxed.
        </p>
      ) : bot ? (
        <button
          type="button"
          onClick={() => {
            requestSecurityBot(bot.id);
            openSecuritySettings();
          }}
          className="flex min-h-11 w-full items-center justify-between gap-2 rounded-card border border-border bg-surface px-3 py-2 text-left text-sm text-fg hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <span className={wraps}>
            Manage access &amp; approvals in Security and Approvals
          </span>
          <span aria-hidden="true" className="shrink-0 text-muted">
            →
          </span>
        </button>
      ) : (
        <p className="text-xs text-muted">
          New bots start Sandboxed. Manage access, folders, devices, repos, and
          approvals in Security and Approvals after saving.
        </p>
      )}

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
            Your primary bot can't be deleted. Set another bot as primary first.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {onSetPrimary
              ? (() => {
                  const isSharedNow =
                    bot.visibility === "shared" ||
                    (bot.sharedWith?.length ?? 0) > 0 ||
                    sharedWith.length > 0;
                  return (
                    <div className="flex flex-col gap-1">
                      <button
                        type="button"
                        className={`${secondary} self-start`}
                        disabled={busy || isSharedNow}
                        onClick={() => setConfirmingPrimary(true)}
                      >
                        {settingPrimary ? "Updating…" : "Set as primary bot"}
                      </button>
                      {isSharedNow ? (
                        <p className="text-xs text-muted">
                          Unshare this bot before setting it as your primary
                          bot.
                        </p>
                      ) : null}
                    </div>
                  );
                })()
              : null}
            {onDelete ? (
              <button
                type="button"
                className={`${danger} self-start`}
                disabled={busy}
                onClick={() => setConfirming(true)}
              >
                Delete
              </button>
            ) : null}
          </div>
        )
      ) : null}
      {confirmingPrimary && bot && onSetPrimary ? (
        <SetPrimaryConfirm
          bot={bot}
          owner={owner}
          currentPrimaryName={currentPrimaryName}
          settingPrimary={settingPrimary}
          busy={busy}
          onConfirm={() => {
            setConfirmingPrimary(false);
            onSetPrimary(bot);
          }}
          onCancel={() => setConfirmingPrimary(false)}
        />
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
      {tosConfirm ? (
        <TosBanRiskDialog
          data={tosConfirm.data}
          busy={busy}
          onCancel={() => setTosConfirm(null)}
          onConfirm={() => {
            const approved = tosConfirm.patch;
            setTosConfirm(null);
            onSave({ ...approved, acknowledgeTosBanRisk: true });
          }}
        />
      ) : null}
    </form>
  );
}

export function SetPrimaryConfirm({
  bot,
  owner,
  currentPrimaryName,
  settingPrimary,
  busy,
  onConfirm,
  onCancel,
}: {
  bot: Bot;
  owner: boolean;
  currentPrimaryName?: string | undefined;
  settingPrimary: boolean;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const prevNote =
    currentPrimaryName && currentPrimaryName !== bot.name
      ? `, and "${currentPrimaryName}" will become a regular bot`
      : "";
  return (
    <fieldset
      aria-label={`Set ${bot.name} as primary bot`}
      className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface-2 p-3"
    >
      <h4 className={`font-medium ${wraps}`} dir="auto">
        Make "{bot.name}" your primary bot?
      </h4>
      <p className="text-sm text-muted">
        {owner
          ? `"${bot.name}" will take over managing your bots and BokyBot Hub settings${prevNote}. Both bots keep their chat history, instructions, and settings.`
          : `"${bot.name}" will take over managing your own bots and personal settings${prevNote}. Both bots keep their chat history, instructions, and settings.`}
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={primary}
          disabled={busy}
          onClick={onConfirm}
        >
          {settingPrimary ? "Updating…" : "Make primary"}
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
    </fieldset>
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
