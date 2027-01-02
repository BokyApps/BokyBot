import type { HubClient } from "@bokybot/client";
import { uploadFile } from "@bokybot/client";
import {
  type Attachment,
  type CapabilityHint,
  type CapabilityOffer,
  type CapabilitySelection,
  type CapabilitySelections,
  CapabilitySlot,
  type CapabilityVaultKey,
  capabilitySelectionSource,
  capabilitySourceKey,
  enabledModels,
  LIMITS,
  modelEnabled,
  type RecipeErrorClass,
  type RecipeView,
  vaultService,
} from "@bokybot/protocol";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { requestBossChat } from "../bots/boss-chat-request.ts";
import { DisabledModelWarning } from "../brains/ProviderModels";
import {
  type ProviderConnection,
  useProviderRead,
} from "../brains/useProviderRead.ts";
import { AttachmentList } from "../chat/AttachmentList.tsx";
import { useBackDismiss } from "../shell/nav-layer.ts";

export type CapabilitiesClient = Pick<
  HubClient,
  | "capabilityList"
  | "capabilitySet"
  | "capabilityTest"
  | "recipeList"
  | "recipeDelete"
  | "recipeApprove"
  | "subscribeEvents"
> &
  Partial<
    Pick<HubClient, "capabilityWebSearchOverrideSet" | "botList" | "store">
  >;

/**
 * OB-75: one row's Test, shown under that row. The person asked "I clicked one and it
 * didn't do anything": the result used to be a single line at the top of the screen, and a
 * generated image was never shown.
 */
export type CapabilityTestState =
  | { phase: "testing" }
  | { phase: "ok"; output: string; attachments?: readonly Attachment[] }
  | { phase: "error"; message: string };

/** OB-75: what a row's Test sends besides its selection. */
export interface CapabilityTestInput {
  text?: string;
  file?: File;
}

/**
 * OB-75: a sensible default per slot, so Test needs no shared input box. Speech to text has
 * no text of its own: it either transcribes a speech test's audio or the file the person
 * picks.
 */
export const CAPABILITY_TEST_TEXT: Record<CapabilitySlot, string> = {
  stt: "Hello from BokyBot.",
  tts: "Hello from BokyBot.",
  image: "A red apple on a white table, studio light",
  video: "A red apple rolling across a white table, studio light",
  x_search: "BokyBot test: today's top tech news",
  web_search: "BokyBot test: today's top tech news",
};

/** OB-75: how a speech-to-text row sends a chosen file; the chat's own upload route. */
export type CapabilityTestUpload = (
  file: File,
) => Promise<Pick<Attachment, "id">>;

const defaultUpload: CapabilityTestUpload = (file) =>
  uploadFile(file, file.name);

/** OB-75: one sentence under the row, never a provider's raw text. */
function testErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : "";
  const cleaned = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the Hub's sentence is displayed, not parsed.
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 300);
  return cleaned || "The capability test failed. Check its source and model.";
}

export const CAPABILITY_LABELS: Record<CapabilitySlot, string> = {
  stt: "Speech to text",
  tts: "Text to speech",
  image: "Image generation",
  video: "Video generation",
  x_search: "X search",
  web_search: "Web search",
};

type Catalogue = Awaited<ReturnType<HubClient["capabilityList"]>>;

/** A source's stable select value, including a pre-OB-69 provider-only selection. */
function selectionKey(value: CapabilitySelection | undefined): string {
  if (!value) return "";
  const source = capabilitySelectionSource(value);
  return source ? capabilitySourceKey(source) : "";
}

/** An offer's stable select value; an old provider offer has no `source` field. */
function offerKey(offer: CapabilityOffer): string {
  const source =
    offer.source ??
    (offer.providerId
      ? { kind: "provider" as const, providerId: offer.providerId }
      : undefined);
  return source ? capabilitySourceKey(source) : "";
}

const labelOf = (offer: CapabilityOffer): string =>
  offer.label ?? offer.providerName ?? "Source";

const GROUPS = {
  builtin: "Built-in (free)",
  brain: "Your brains",
  vault: "Vault keys",
  provider: "Providers",
} as const;

/** Select value for choosing a Vault API key in the dedicated Vault picker. */
const API_VAULT_VALUE = "api:vault";

/** OB-78d: the select value that asks Boss instead of choosing a source. Never saved. */
const SETUP_PREFIX = "setup:";
const setupValue = (itemId: string): string => `${SETUP_PREFIX}${itemId}`;
const isSetupValue = (value: string): boolean => value.startsWith(SETUP_PREFIX);

/** The vault key an offer belongs to (a recipe runs with one). */
function offerVaultKey(offer: CapabilityOffer): string | undefined {
  if (offer.source?.kind === "vault") return offer.source.itemId;
  if (offer.source?.kind === "recipe") return offer.source.vaultItemId;
  return undefined;
}

function isVaultCapabilitySelection(
  value: CapabilitySelection | undefined,
): boolean {
  if (!value) return false;
  const source = capabilitySelectionSource(value);
  return source?.kind === "vault" || source?.kind === "recipe";
}

interface OfferGroup {
  kind: "builtin" | "brain" | "provider";
  label: string;
  offers: CapabilityOffer[];
}

/**
 * Main capability dropdown groups: built-ins, signed-in brains, and configured providers.
 * Vault API keys and custom-key setup live behind the single "API (from Vault)" picker so
 * unrelated Vault items never clutter the main capability dropdown.
 */
function primaryOfferGroups(offers: readonly CapabilityOffer[]): OfferGroup[] {
  const builtin = offers.filter((o) => o.source?.kind === "builtin");
  const brain = offers.filter((o) => o.source?.kind === "brain");
  const provider = offers.filter(
    (o) => o.source === undefined || o.source.kind === "provider",
  );
  const groups: OfferGroup[] = [];
  if (builtin.length > 0)
    groups.push({ kind: "builtin", label: GROUPS.builtin, offers: builtin });
  if (brain.length > 0)
    groups.push({ kind: "brain", label: GROUPS.brain, offers: brain });
  if (provider.length > 0)
    groups.push({ kind: "provider", label: GROUPS.provider, offers: provider });
  return groups;
}

/**
 * Whether a key offers Boss-assisted recipe setup. Known services already provide built-in
 * adapters/recipes; only custom/unknown keys need Boss to build one.
 */
function offersSetup(key: CapabilityVaultKey): boolean {
  return key.service === undefined || key.service === "custom";
}

function vaultOfferLabel(
  offer: CapabilityOffer,
  vaultKeys: readonly CapabilityVaultKey[] | undefined,
): string {
  const base = labelOf(offer);
  const source = offer.source;
  if (source?.kind !== "recipe") return base;
  const key = vaultKeys?.find((k) => k.itemId === source.vaultItemId);
  if (!key) return base;
  return base.toLowerCase().includes(key.serviceName.toLowerCase())
    ? base
    : `${base} (${key.label})`;
}

/** Shared by Settings and the bot editor; bot changes use the form's single Save. */
export function CapabilityFields({
  offers,
  vaultKeys,
  hints,
  value,
  onChange,
  onSetup,
  onTest,
  testResults,
  ttsConfigured = false,
  inherit = false,
  disabled = false,
  showOptions = false,
  bossName = "Boss",
  webSearchOverrideNative = false,
  onWebSearchOverrideChange,
}: {
  offers: readonly CapabilityOffer[];
  /** OB-78d: each key names its own group and a "Set up…" entry for a missing recipe. */
  vaultKeys?: readonly CapabilityVaultKey[];
  hints?: readonly CapabilityHint[];
  value: CapabilitySelections;
  onChange: (next: CapabilitySelections) => void;
  /** OB-78d: the "Set up…" entry: open Boss instead of saving a selection. */
  onSetup?: (slot: CapabilitySlot, key: CapabilityVaultKey) => void;
  onTest?: (slot: CapabilitySlot, input: CapabilityTestInput) => void;
  /** OB-75: the per-row Test state Settings owns; the bot editor shows none. */
  testResults?: Partial<Record<CapabilitySlot, CapabilityTestState>>;
  /** OB-75: a speech-to-text Test synthesizes its sample when TTS is configured. */
  ttsConfigured?: boolean;
  inherit?: boolean;
  disabled?: boolean;
  /** OB-78d proof: a listbox (`size`) so a still screenshot can show every option. */
  showOptions?: boolean;
  bossName?: string;
  webSearchOverrideNative?: boolean;
  onWebSearchOverrideChange?: (next: boolean) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {CapabilitySlot.options.map((slot) => {
        const hint = hints?.find((h) => h.slot === slot)?.hint;
        return (
          <CapabilityRow
            key={slot}
            slot={slot}
            offers={offers.filter((o) => o.slot === slot)}
            {...(vaultKeys ? { vaultKeys } : {})}
            {...(hint ? { hint } : {})}
            value={value[slot]}
            inherit={inherit}
            disabled={disabled}
            ttsConfigured={ttsConfigured}
            showOptions={showOptions}
            bossName={bossName}
            {...(slot === "web_search"
              ? {
                  webSearchOverrideNative,
                  ...(onWebSearchOverrideChange
                    ? { onWebSearchOverrideChange }
                    : {}),
                }
              : {})}
            {...(testResults ? { testResults } : {})}
            {...(onSetup
              ? { onSetup: (key: CapabilityVaultKey) => onSetup(slot, key) }
              : {})}
            {...(onTest
              ? { onTest: (input: CapabilityTestInput) => onTest(slot, input) }
              : {})}
            onChange={(selection) => {
              const next = { ...value };
              if (selection) next[slot] = selection;
              else delete next[slot];
              onChange(next);
            }}
          />
        );
      })}
    </div>
  );
}

function CapabilityRow({
  slot,
  offers,
  vaultKeys,
  hint,
  value,
  onChange,
  onSetup,
  onTest,
  testResults,
  ttsConfigured,
  inherit,
  disabled,
  showOptions,
  bossName = "Boss",
  webSearchOverrideNative = false,
  onWebSearchOverrideChange,
}: {
  slot: CapabilitySlot;
  offers: readonly CapabilityOffer[];
  vaultKeys?: readonly CapabilityVaultKey[];
  hint?: string;
  value: CapabilitySelection | undefined;
  onChange: (value: CapabilitySelection | undefined) => void;
  /** OB-78d: "Set up…" opens Boss; it never calls `onChange`. */
  onSetup?: (key: CapabilityVaultKey) => void;
  /** OB-75: Settings' Test; the bot editor has none, so it shows no test UI. */
  onTest?: (input: CapabilityTestInput) => void;
  testResults?: Partial<Record<CapabilitySlot, CapabilityTestState>>;
  ttsConfigured: boolean;
  inherit: boolean;
  disabled: boolean;
  showOptions: boolean;
  bossName?: string;
  webSearchOverrideNative?: boolean;
  onWebSearchOverrideChange?: (next: boolean) => void;
}) {
  const label = CAPABILITY_LABELS[slot];
  const [showText, setShowText] = useState(false);
  const [text, setText] = useState(CAPABILITY_TEST_TEXT[slot]);
  const [file, setFile] = useState<File | null>(null);
  const [apiOpen, setApiOpen] = useState(false);
  const [pendingSetupKeyId, setPendingSetupKeyId] = useState("");
  const defaultBuiltin =
    slot === "web_search" && !inherit
      ? offers.find((o) => o.source?.kind === "builtin")
      : undefined;
  const isVaultSelection = isVaultCapabilitySelection(value);
  const vaultOffers = offers.filter((o) => offerVaultKey(o) !== undefined);
  const setupKeys =
    onSetup !== undefined && vaultKeys !== undefined
      ? vaultKeys.filter(
          (key) =>
            offersSetup(key) &&
            !vaultOffers.some(
              (offer) =>
                offer.source?.kind === "recipe" &&
                offer.source.vaultItemId === key.itemId,
            ),
        )
      : [];
  const hasVaultChoices = vaultOffers.length > 0 || setupKeys.length > 0;
  const showApiOption = hasVaultChoices || isVaultSelection;
  const showVaultPicker =
    isVaultSelection ||
    (apiOpen && hasVaultChoices) ||
    (showOptions && hasVaultChoices);
  const pendingSetupKey = setupKeys.find((k) => k.itemId === pendingSetupKeyId);
  const selected = offers.find((o) => offerKey(o) === selectionKey(value));
  const models = enabledModels(selected?.models ?? [], selected?.modelFilter);
  const missing = value !== undefined && !selected;
  const unavailable =
    missing ||
    (selected !== undefined &&
      (selected.available === false || models.length === 0));
  const modelDisabled =
    value !== undefined &&
    selected !== undefined &&
    !modelEnabled(value.model, selected.modelFilter);
  const modelMissing =
    value !== undefined &&
    selected !== undefined &&
    !selected.models.includes(value.model);
  const showModel =
    selected !== undefined &&
    (models.length > 1 || modelDisabled || modelMissing);
  const test = testResults?.[slot];
  const testing = test?.phase === "testing";
  // OB-75: a speech-to-text Test needs audio: the TTS sample when that slot is set, else
  // the file the person picks here.
  const sttNeedsAudio = slot === "stt" && !ttsConfigured;
  const ready =
    (value !== undefined && !unavailable) ||
    (value === undefined && defaultBuiltin !== undefined);
  const canTest = ready && (!sttNeedsAudio || file !== null);
  const reason =
    onTest && value === undefined && defaultBuiltin === undefined
      ? "Choose a source first."
      : onTest && ready && sttNeedsAudio && file === null
        ? "Choose an audio file first."
        : undefined;
  const groups = primaryOfferGroups(offers);
  const shownNotes = offers.flatMap((offer) => {
    if (!offer.note) return [];
    const isCurrent = offerKey(offer) === selectionKey(value);
    if (!isCurrent && offer.available !== false) return [];
    return [{ key: offerKey(offer), label: labelOf(offer), note: offer.note }];
  });
  const optionCount =
    1 +
    (showApiOption ? 1 : 0) +
    groups.reduce((count, group) => count + group.offers.length + 1, 0);
  const vaultOptionCount =
    1 +
    vaultOffers.length +
    (vaultOffers.length > 0 ? 1 : 0) +
    setupKeys.length +
    (setupKeys.length > 0 ? 1 : 0);
  const primarySelectValue =
    isVaultSelection || (apiOpen && hasVaultChoices)
      ? API_VAULT_VALUE
      : selectionKey(value);
  const vaultSelectValue = isVaultSelection
    ? selectionKey(value)
    : pendingSetupKey
      ? setupValue(pendingSetupKey.itemId)
      : "";
  const selectOffer = (offer: CapabilityOffer) => {
    const model = enabledModels(offer.models, offer.modelFilter)[0];
    const source =
      offer.source ??
      (offer.providerId
        ? { kind: "provider" as const, providerId: offer.providerId }
        : undefined);
    if (!source || !model) return;
    onChange(
      source.kind === "provider"
        ? { providerId: source.providerId, model }
        : { source, model },
    );
  };
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" disabled={disabled}>
      <legend className="text-sm font-semibold">{label}</legend>
      {slot === "stt" ? (
        <p className="text-xs text-muted">
          Brains with native audio support (Antigravity, Google Gemini, and
          audio-capable OpenRouter or Codex models) receive mic voice notes and
          audio attachments directly with zero Whisper call. Speech to text is
          only used when the active model doesn&apos;t accept audio natively
          (such as Claude and text-only models).
        </p>
      ) : null}
      {slot === "web_search" ? (
        <p className="text-xs text-muted">
          {inherit
            ? "Leave on Hub default so brains with built-in web search (Antigravity, Claude Code, Codex, Grok) use their own search. Pick a source here only to force this bot onto that Hub search provider."
            : "Brains with built-in web search (Antigravity, Claude Code, Codex, and Grok) use their own native search automatically. The source here is used for API brains and models without native search — defaulting to free keyless web search unless you pick Tavily, Exa, Brave, or another provider."}
        </p>
      ) : null}
      <div className="flex min-w-0 flex-col gap-2 md:flex-row md:items-start">
        <select
          className="min-w-0 flex-1 rounded border border-line bg-surface p-2"
          aria-label={`${label} source`}
          value={primarySelectValue}
          size={
            showOptions ? Math.min(10, Math.max(4, optionCount)) : undefined
          }
          onChange={(e) => {
            if (e.target.value === API_VAULT_VALUE) {
              setApiOpen(true);
              setPendingSetupKeyId("");
              return;
            }
            setApiOpen(false);
            setPendingSetupKeyId("");
            const offer = offers.find(
              (o) =>
                offerVaultKey(o) === undefined &&
                offerKey(o) === e.target.value,
            );
            if (!offer) {
              onChange(undefined);
              return;
            }
            selectOffer(offer);
          }}
        >
          <option value="">
            {inherit
              ? "Hub default"
              : defaultBuiltin
                ? "Default (Free web search — no API key)"
                : "Not configured"}
          </option>
          {missing && !isVaultSelection ? (
            <option value={selectionKey(value)}>
              Selected source unavailable
            </option>
          ) : null}
          {groups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.offers.map((offer) => {
                const available =
                  offer.available !== false &&
                  enabledModels(offer.models, offer.modelFilter).length > 0;
                return (
                  <option
                    key={offerKey(offer)}
                    value={offerKey(offer)}
                    disabled={!available}
                  >
                    {labelOf(offer)}
                  </option>
                );
              })}
            </optgroup>
          ))}
          {showApiOption ? (
            <option value={API_VAULT_VALUE}>API (from Vault)</option>
          ) : null}
        </select>
        {showVaultPicker ? (
          <select
            className="min-w-0 flex-1 rounded border border-line bg-surface p-2"
            aria-label={`${label} vault API key`}
            value={vaultSelectValue}
            size={
              showOptions
                ? Math.min(10, Math.max(4, vaultOptionCount))
                : undefined
            }
            onChange={(e) => {
              if (e.target.value === "") {
                setPendingSetupKeyId("");
                if (isVaultSelection) onChange(undefined);
                return;
              }
              if (isSetupValue(e.target.value)) {
                const key = setupKeys.find(
                  (k) => setupValue(k.itemId) === e.target.value,
                );
                if (key) setPendingSetupKeyId(key.itemId);
                return;
              }
              setPendingSetupKeyId("");
              const offer = vaultOffers.find(
                (o) => offerKey(o) === e.target.value,
              );
              if (offer) selectOffer(offer);
            }}
          >
            <option value="">Choose a key from the Vault…</option>
            {missing && isVaultSelection ? (
              <option value={selectionKey(value)}>
                Selected key unavailable
              </option>
            ) : null}
            {vaultOffers.length > 0 ? (
              <optgroup label={GROUPS.vault}>
                {vaultOffers.map((offer) => {
                  const available =
                    offer.available !== false &&
                    enabledModels(offer.models, offer.modelFilter).length > 0;
                  return (
                    <option
                      key={offerKey(offer)}
                      value={offerKey(offer)}
                      disabled={!available}
                    >
                      {vaultOfferLabel(offer, vaultKeys)}
                    </option>
                  );
                })}
              </optgroup>
            ) : null}
            {setupKeys.length > 0 ? (
              <optgroup label={`Set up another vault key with ${bossName}`}>
                {setupKeys.map((key) => (
                  <option key={key.itemId} value={setupValue(key.itemId)}>
                    {key.serviceName}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </select>
        ) : null}
        {showModel ? (
          <select
            className="min-w-0 rounded border border-line bg-surface p-2"
            aria-label={`${label} model`}
            value={value?.model ?? ""}
            onChange={(e) => {
              if (value) onChange({ ...value, model: e.target.value });
            }}
          >
            {modelMissing && value ? (
              <option value={value.model}>{value.model} (unavailable)</option>
            ) : null}
            {modelDisabled && value ? (
              <option value={value.model} disabled>
                {value.model} (disabled)
              </option>
            ) : null}
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        ) : null}
        {onTest ? (
          <button
            type="button"
            className="shrink-0 justify-self-start rounded border border-line px-3 py-2"
            disabled={!canTest || testing}
            onClick={() =>
              onTest({
                ...(slot === "stt"
                  ? {}
                  : {
                      text: text.trim() || CAPABILITY_TEST_TEXT[slot],
                    }),
                ...(file ? { file } : {}),
              })
            }
          >
            {testing ? "Testing…" : `Test ${label}`}
          </button>
        ) : null}
      </div>
      {pendingSetupKey && onSetup ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-line bg-surface p-2 text-sm">
          <span className="min-w-0 break-words text-muted">
            {pendingSetupKey.serviceName} isn&apos;t set up for{" "}
            {capabilityNoun(slot)} yet.
          </span>
          <button
            type="button"
            className="shrink-0 rounded border border-line px-3 py-1.5 text-sm font-medium"
            onClick={() => {
              onSetup(pendingSetupKey);
              setPendingSetupKeyId("");
            }}
          >
            Set up {pendingSetupKey.serviceName} with {bossName}…
          </button>
        </div>
      ) : null}
      {shownNotes.map((note) => (
        <p key={note.key} className="text-sm text-muted">
          {note.label}: {note.note}
        </p>
      ))}
      {offers.length === 0 && hint ? (
        <p className="text-sm text-muted">{hint}</p>
      ) : null}
      {modelDisabled ? <DisabledModelWarning /> : null}
      {unavailable ? (
        <p role="status" className="text-sm text-danger">
          The selected source is unavailable. Choose another explicitly to use
          this capability.
        </p>
      ) : null}
      {modelMissing && !unavailable ? (
        <p role="status" className="text-sm text-danger">
          The saved model is unavailable. Choose the source again.
        </p>
      ) : null}
      {reason ? <p className="text-sm text-muted">{reason}</p> : null}
      {onTest && slot !== "stt" && ready ? (
        showText ? (
          <label className="flex min-w-0 flex-col gap-1 text-sm">
            Test text
            <input
              aria-label={`${label} test text`}
              maxLength={16000}
              className="min-w-0 rounded border border-line bg-surface p-2"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
        ) : (
          <button
            type="button"
            aria-label={`Change test text for ${label}`}
            className="self-start text-sm underline"
            onClick={() => setShowText(true)}
          >
            Change test text
          </button>
        )
      ) : null}
      {onTest && sttNeedsAudio && ready ? (
        <label className="flex min-w-0 flex-col gap-1 text-sm">
          Audio file to test
          <input
            type="file"
            accept="audio/*"
            aria-label="Speech to text test audio"
            className="min-w-0 text-sm"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </label>
      ) : null}
      {slot === "web_search" && !inherit && onWebSearchOverrideChange ? (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            disabled={disabled}
            checked={webSearchOverrideNative}
            onChange={(e) => onWebSearchOverrideChange(e.target.checked)}
          />
          <span className="flex flex-col gap-0.5">
            <span>Use Hub web search even for brains with native search</span>
            <span className="text-xs text-muted">
              Leave off so Antigravity, Claude Code, Codex, and Grok use their
              own built-in search instead of your Hub search provider or
              subscriptions.
            </span>
          </span>
        </label>
      ) : null}
      {slot === "tts" && value ? (
        <label className="flex min-w-0 flex-col gap-1 text-sm">
          Voice (optional)
          <input
            aria-label="Text to speech voice"
            maxLength={LIMITS.name}
            className="min-w-0 rounded border border-line bg-surface p-2"
            value={value.options?.voice ?? ""}
            onChange={(e) => {
              const options = { ...value.options };
              if (e.target.value) options.voice = e.target.value;
              else delete options.voice;
              onChange({ ...value, options });
            }}
          />
        </label>
      ) : null}
      {test ? <CapabilityTestView label={label} test={test} /> : null}
    </fieldset>
  );
}

/** OB-75: one row's Test, in place under the row it belongs to. */
function CapabilityTestView({
  label,
  test,
}: {
  label: string;
  test: CapabilityTestState;
}) {
  if (test.phase === "testing")
    return (
      <p role="status" className="text-sm text-muted">
        Testing…
      </p>
    );
  if (test.phase === "error")
    return (
      <p role="alert" className="text-sm text-danger">
        {test.message}
      </p>
    );
  return (
    <div
      role="status"
      aria-label={`${label} test result`}
      className="flex min-w-0 flex-col gap-2"
    >
      {test.attachments?.length ? (
        <AttachmentList attachments={test.attachments} />
      ) : null}
      <p className="whitespace-pre-wrap break-words text-sm">{test.output}</p>
    </div>
  );
}

export function CapabilitiesPanel({
  client,
  initial,
  initialTests,
  initialRecipes,
  upload = defaultUpload,
  askBoss = requestBossChat,
  showOptions = false,
  primaryBotName,
}: {
  client: CapabilitiesClient;
  initial?: Catalogue;
  /** OB-75: proof and tests seed a finished row; a live panel starts idle. */
  initialTests?: Partial<Record<CapabilitySlot, CapabilityTestState>>;
  /** OB-78d: proof and tests seed the saved recipes; a live panel reads them. */
  initialRecipes?: readonly RecipeView[];
  /** OB-75: the speech-to-text file upload; the chat's route unless injected. */
  upload?: CapabilityTestUpload;
  /** OB-78d: opens the primary bot with a drafted message; injected in tests, real in the app. */
  askBoss?: (text: string) => void;
  /** OB-78d proof: render each source select as a listbox so all options are visible. */
  showOptions?: boolean;
  /** Optional explicit primary bot name override; defaults to the live primary bot or "Boss". */
  primaryBotName?: string;
}) {
  const [resolvedPrimaryName, setResolvedPrimaryName] = useState<string>(
    primaryBotName?.trim() || "Boss",
  );
  useEffect(() => {
    if (primaryBotName?.trim()) {
      setResolvedPrimaryName(primaryBotName.trim());
      return;
    }
    if (typeof client.botList !== "function") return;
    let alive = true;
    const readPrimary = () => {
      void client.botList?.().then(
        (r) => {
          if (!alive) return;
          const primary =
            r.bots.find((b) => b.id === r.primaryBotId) ??
            r.bots.find((b) => b.primary);
          if (primary?.name?.trim()) {
            setResolvedPrimaryName(primary.name.trim());
          }
        },
        () => {},
      );
    };
    readPrimary();
    const unsub = client.store?.subscribe(readPrimary);
    return () => {
      alive = false;
      unsub?.();
    };
  }, [client, primaryBotName]);
  const bossName = primaryBotName?.trim() || resolvedPrimaryName || "Boss";
  const [catalogue, setCatalogue] = useState(initial);
  const [value, setValue] = useState<CapabilitySelections>(
    initial?.allSelections ?? initial?.selections ?? {},
  );
  const [webSearchOverrideNative, setWebSearchOverrideNative] = useState(
    initial?.webSearchOverrideNative ?? false,
  );
  const overrideDirtyRef = useRef(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [recipes, setRecipes] = useState<readonly RecipeView[] | undefined>(
    initialRecipes,
  );
  const [recipesError, setRecipesError] = useState("");
  const [tests, setTests] = useState<
    Partial<Record<CapabilitySlot, CapabilityTestState>>
  >(initialTests ?? {});
  /** OB-75: a Test that finishes after its row changed must not write under the new source. */
  const testRuns = useRef<Partial<Record<CapabilitySlot, number>>>({});
  useEffect(() => {
    let alive = true;
    // DF-40: a source's models changing refreshes what is offered only; the person's
    // unsaved selections stay, and a now-unavailable one shows its warning.
    const read = (draft: boolean) => {
      void client.capabilityList().then(
        (r) => {
          if (alive) {
            setCatalogue(r);
            if (!draft) {
              setValue(r.allSelections ?? r.selections);
              if (!overrideDirtyRef.current) {
                setWebSearchOverrideNative(r.webSearchOverrideNative ?? false);
              }
            }
          }
        },
        () => {
          if (alive) setMessage("Capabilities could not be read.");
        },
      );
    };
    const refresh = () => read(true);
    read(false);
    window.addEventListener("provider-models-changed", refresh);
    return () => {
      alive = false;
      window.removeEventListener("provider-models-changed", refresh);
    };
  }, [client]);
  // OB-78d: the recipes Boss built. `recipe.changed` is an upsert: a save, a broken vote
  // or an approval refreshes the list without a reload.
  useEffect(() => {
    let alive = true;
    const read = () => {
      void client.recipeList().then(
        (r) => {
          if (!alive) return;
          setRecipes(r.recipes);
          setRecipesError("");
        },
        () => {
          if (alive) setRecipesError("Recipes could not be read.");
        },
      );
    };
    read();
    const stop = client.subscribeEvents?.((event) => {
      if (event.type === "recipe.changed") read();
    });
    return () => {
      alive = false;
      stop?.();
    };
  }, [client]);
  async function save() {
    setBusy(true);
    setMessage("");
    try {
      for (const slot of CapabilitySlot.options) {
        if (
          JSON.stringify(value[slot]) ===
          JSON.stringify(
            catalogue?.allSelections?.[slot] ?? catalogue?.selections[slot],
          )
        )
          continue;
        const result = await client.capabilitySet({
          slot,
          selection: value[slot] ?? null,
        });
        setCatalogue((current) =>
          current
            ? {
                ...current,
                selections: result.selections,
                ...(result.allSelections
                  ? { allSelections: result.allSelections }
                  : {}),
              }
            : current,
        );
      }
      if (
        webSearchOverrideNative !==
          (catalogue?.webSearchOverrideNative ?? false) &&
        client.capabilityWebSearchOverrideSet
      ) {
        const res = await client.capabilityWebSearchOverrideSet(
          webSearchOverrideNative,
        );
        overrideDirtyRef.current = false;
        setCatalogue((current) =>
          current
            ? {
                ...current,
                webSearchOverrideNative: res.webSearchOverrideNative,
              }
            : current,
        );
      }
      setMessage("Capabilities saved.");
    } catch {
      setMessage(
        "Capabilities could not all be saved. Check the selected sources.",
      );
    } finally {
      setBusy(false);
    }
  }
  const invalidate = (slot: CapabilitySlot) => {
    testRuns.current[slot] = (testRuns.current[slot] ?? 0) + 1;
  };
  const live = (slot: CapabilitySlot, run: number) =>
    testRuns.current[slot] === run;
  function setOutcome(
    slot: CapabilitySlot,
    run: number,
    state: CapabilityTestState,
  ) {
    if (live(slot, run)) setTests((current) => ({ ...current, [slot]: state }));
  }
  /** OB-75: changing a row's source drops the stale result under it. */
  function change(next: CapabilitySelections) {
    const changed = CapabilitySlot.options.filter(
      (slot) => JSON.stringify(next[slot]) !== JSON.stringify(value[slot]),
    );
    for (const slot of changed) invalidate(slot);
    if (changed.length > 0)
      setTests((current) => {
        const kept = { ...current };
        for (const slot of changed) delete kept[slot];
        return kept;
      });
    setValue(next);
  }

  function acceptTest(
    slot: CapabilitySlot,
    run: number,
    result: Awaited<ReturnType<CapabilitiesClient["capabilityTest"]>>,
  ) {
    if (result.ok) {
      setOutcome(slot, run, {
        phase: "ok",
        output: result.output,
        ...(result.attachments?.length
          ? { attachments: result.attachments }
          : {}),
      });
    } else {
      setOutcome(slot, run, { phase: "error", message: result.output });
    }
  }

  async function test(slot: CapabilitySlot, input: CapabilityTestInput) {
    const defaultBuiltin =
      slot === "web_search"
        ? [
            ...(catalogue?.sourceOffers ?? []),
            ...(catalogue?.offers ?? []),
          ].find((o) => o.slot === "web_search" && o.source?.kind === "builtin")
        : undefined;
    const selection =
      value[slot] ??
      (defaultBuiltin?.source && defaultBuiltin.models[0]
        ? {
            source: defaultBuiltin.source,
            model: defaultBuiltin.models[0],
          }
        : undefined);
    if (!selection) return;
    const run = (testRuns.current[slot] ?? 0) + 1;
    testRuns.current[slot] = run;
    setTests((current) => ({ ...current, [slot]: { phase: "testing" } }));
    try {
      if (slot === "stt") {
        // OB-75: a speech sample made by the TTS slot is what gets transcribed. With no
        // TTS source, the person's own audio file is uploaded first.
        if (value.tts) {
          const speech = await client.capabilityTest({
            slot: "tts",
            selection: value.tts,
            input: { text: CAPABILITY_TEST_TEXT.tts },
          });
          if (!speech.ok) {
            setOutcome(slot, run, {
              phase: "error",
              message: speech.output,
            });
            return;
          }
          const audio = speech.attachments?.find((a) =>
            a.mediaType.startsWith("audio/"),
          );
          if (!audio) {
            setOutcome(slot, run, {
              phase: "error",
              message: "The speech sample could not be made.",
            });
            return;
          }
          acceptTest(
            slot,
            run,
            await client.capabilityTest({
              slot,
              selection,
              input: { attachmentId: audio.id },
            }),
          );
          return;
        }
        if (!input.file) {
          setOutcome(slot, run, {
            phase: "error",
            message: "Choose an audio file first.",
          });
          return;
        }
        const uploaded = await upload(input.file);
        acceptTest(
          slot,
          run,
          await client.capabilityTest({
            slot,
            selection,
            input: { attachmentId: uploaded.id },
          }),
        );
        return;
      }
      acceptTest(
        slot,
        run,
        await client.capabilityTest({
          slot,
          selection,
          input: { text: input.text ?? CAPABILITY_TEST_TEXT[slot] },
        }),
      );
    } catch (e) {
      setOutcome(slot, run, {
        phase: "error",
        message: testErrorText(e),
      });
    }
  }
  return (
    <section
      id="settings-capabilities"
      aria-label="Capabilities"
      className="flex min-w-0 scroll-mt-4 flex-col gap-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Capabilities</h2>
        <button
          type="button"
          className="rounded border border-line px-3 py-2 text-sm"
          onClick={() => askBoss("Set up a new service for a capability: ")}
        >
          Ask {bossName} to add a service…
        </button>
      </div>
      <p className="text-sm text-muted">
        Choose where each capability comes from. Your signed-in brains, your
        subscriptions and your vault keys are ready to use; the Hub works out
        the endpoint and key. Bots use these defaults unless you override them
        in Edit.
      </p>
      {message ? (
        <p role="status" className="text-sm">
          {message}
        </p>
      ) : null}
      {catalogue ? (
        <>
          <CapabilityFields
            offers={[...(catalogue.sourceOffers ?? []), ...catalogue.offers]}
            {...(catalogue.vaultKeys ? { vaultKeys: catalogue.vaultKeys } : {})}
            {...(catalogue.hints ? { hints: catalogue.hints } : {})}
            value={value}
            onChange={change}
            disabled={busy}
            testResults={tests}
            ttsConfigured={value.tts !== undefined}
            showOptions={showOptions}
            bossName={bossName}
            webSearchOverrideNative={webSearchOverrideNative}
            {...(client.capabilityWebSearchOverrideSet
              ? {
                  onWebSearchOverrideChange: (next: boolean) => {
                    overrideDirtyRef.current = true;
                    setMessage("");
                    setWebSearchOverrideNative(next);
                  },
                }
              : {})}
            onSetup={(_slot, key) => {
              // OB-78d: plain words about the key and the capability; no endpoint, no
              // value. The person can edit it before sending.
              askBoss(
                `Set up my ${key.serviceName} key for ${capabilityNoun(_slot)}.`,
              );
            }}
            onTest={(slot, input) => void test(slot, input)}
          />
          <button
            type="button"
            disabled={busy}
            className="self-start rounded border border-line px-3 py-2"
            onClick={() => void save()}
          >
            Save capabilities
          </button>
          <p className="text-xs text-muted">
            Built-in services work out of the box; {bossName} can add more.
          </p>
          {recipesError ? (
            <p role="alert" className="text-sm text-danger">
              {recipesError}
            </p>
          ) : null}
          {recipes && recipes.length > 0 ? (
            <RecipesList
              recipes={recipes}
              vaultKeys={catalogue.vaultKeys ?? []}
              client={client}
              askBoss={askBoss}
              bossName={bossName}
              onUpdated={(recipe) =>
                setRecipes((current) =>
                  current?.map((r) => (r.id === recipe.id ? recipe : r)),
                )
              }
              onRemoved={(id) =>
                setRecipes((current) => current?.filter((r) => r.id !== id))
              }
            />
          ) : null}
        </>
      ) : (
        <p className="text-sm text-muted">Reading capabilities…</p>
      )}
    </section>
  );
}

/** The phrase a sentence uses: "for video generation", and "for X search" with its X. */
const CAPABILITY_NOUNS: Record<CapabilitySlot, string> = {
  stt: "speech to text",
  tts: "text to speech",
  image: "image generation",
  video: "video generation",
  x_search: "X search",
  web_search: "web search",
};
function capabilityNoun(slot: CapabilitySlot): string {
  return CAPABILITY_NOUNS[slot];
}

/** A Hub refusal as one plain sentence; never the value in it, which may be a credential. */
function sentence(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : "";
  const cleaned = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the Hub's sentence is displayed, not parsed.
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 300);
  return cleaned || fallback;
}

/** OB-78d: the fixed class a failed test ended in, in words a person can act on. */
const RECIPE_FAILURE_WORDS: Record<RecipeErrorClass, string> = {
  auth: "the key was refused",
  quota: "the account is out of credit",
  bad_request: "the service could not use the request",
  not_found: "the service could not find what it asked for",
  server: "the service had a problem",
  timeout: "the service took too long",
  shape: "the answer was not what the recipe expected",
};

function statusChip(recipe: RecipeView): { label: string; className: string } {
  if (recipe.status === "broken")
    return { label: "Stopped working", className: "text-danger" };
  if (recipe.pending)
    return { label: "Waiting for you", className: "text-accent" };
  if (recipe.status === "draft")
    return { label: "Draft", className: "text-muted" };
  return { label: "Active", className: "text-accent" };
}

/** The key a recipe runs with, in the person's own name for it where that is unambiguous. */
function recipeKeyName(
  recipe: RecipeView,
  vaultKeys: readonly CapabilityVaultKey[],
): string {
  const matches = vaultKeys.filter((key) => key.service === recipe.service);
  if (matches.length === 1) return matches[0]?.label ?? "A vault key";
  if (recipe.service === "custom") return "A custom key";
  const service = vaultService(recipe.service)?.name;
  return service ? `${service} key` : "A vault key";
}

/** OB-78d: the saved-recipes list. Built-ins are files and never listed here. */
function RecipesList({
  recipes,
  vaultKeys,
  client,
  askBoss,
  bossName = "Boss",
  onUpdated,
  onRemoved,
}: {
  recipes: readonly RecipeView[];
  vaultKeys: readonly CapabilityVaultKey[];
  client: Pick<CapabilitiesClient, "recipeDelete" | "recipeApprove">;
  askBoss: (text: string) => void;
  bossName?: string;
  onUpdated: (recipe: RecipeView) => void;
  onRemoved: (id: string) => void;
}) {
  const [busyId, setBusyId] = useState<string>();
  const [error, setError] = useState<{ id: string; message: string }>();
  const [confirming, setConfirming] = useState<RecipeView>();
  async function approve(recipe: RecipeView) {
    setBusyId(recipe.id);
    setError(undefined);
    try {
      const result = await client.recipeApprove(recipe.id);
      onUpdated(result.recipe);
    } catch (e) {
      setError({
        id: recipe.id,
        message: sentence(e, "The recipe could not be approved."),
      });
    } finally {
      setBusyId(undefined);
    }
  }
  async function remove(recipe: RecipeView) {
    setBusyId(recipe.id);
    setError(undefined);
    try {
      const result = await client.recipeDelete(recipe.id);
      if (result.deleted) onRemoved(recipe.id);
      else
        setError({
          id: recipe.id,
          message: "That recipe is already gone. Reload to refresh the list.",
        });
    } catch (e) {
      setError({
        id: recipe.id,
        message: sentence(e, "The recipe could not be deleted."),
      });
    } finally {
      setBusyId(undefined);
      setConfirming(undefined);
    }
  }
  return (
    <details open className="flex min-w-0 flex-col gap-2">
      <summary className="cursor-pointer text-sm font-semibold">
        Recipes {bossName} made
      </summary>
      <p className="text-xs text-muted">
        These run with your vault keys and appear under API (from Vault) above.
        A built-in service is always there.
      </p>
      <ul className="flex min-w-0 flex-col gap-2">
        {recipes.map((recipe) => {
          const chip = statusChip(recipe);
          return (
            <li
              key={recipe.id}
              className="flex min-w-0 flex-col gap-2 rounded border border-line p-3"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 break-words font-semibold">
                  {recipe.name}
                </span>
                <span
                  className={`rounded-full border border-line px-2 py-0.5 text-xs ${chip.className}`}
                >
                  {chip.label}
                </span>
                <span className="text-xs text-muted">v{recipe.version}</span>
              </div>
              <p className="text-xs text-muted">
                {CAPABILITY_LABELS[recipe.slot]} ·{" "}
                {recipeKeyName(recipe, vaultKeys)}
              </p>
              <p className="text-xs text-muted">
                {recipe.lastTest
                  ? recipe.lastTest.ok
                    ? `Last test passed ${new Date(recipe.lastTest.at).toLocaleString()}`
                    : `Last test failed (${
                        recipe.lastTest.error
                          ? RECIPE_FAILURE_WORDS[recipe.lastTest.error]
                          : "failed"
                      }) ${new Date(recipe.lastTest.at).toLocaleString()}`
                  : "Not tested yet."}
              </p>
              {error?.id === recipe.id ? (
                <p role="alert" className="text-sm text-danger">
                  {error.message}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {recipe.pending ? (
                  <button
                    type="button"
                    disabled={busyId === recipe.id}
                    aria-label={`Approve ${recipe.name}`}
                    className="rounded border border-line px-3 py-1 text-sm"
                    onClick={() => void approve(recipe)}
                  >
                    Approve
                  </button>
                ) : null}
                {recipe.status === "broken" ? (
                  <button
                    type="button"
                    aria-label={`Ask ${bossName} to fix ${recipe.name}`}
                    className="rounded border border-line px-3 py-1 text-sm"
                    onClick={() =>
                      askBoss(
                        `Fix my ${recipe.name} recipe; it stopped working.`,
                      )
                    }
                  >
                    Ask {bossName} to fix
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={busyId === recipe.id}
                  aria-label={`Delete ${recipe.name}`}
                  className="rounded border border-line px-3 py-1 text-sm"
                  onClick={() => setConfirming(recipe)}
                >
                  Delete
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {confirming ? (
        <DeleteRecipeDialog
          recipe={confirming}
          busy={busyId === confirming.id}
          onCancel={() => setConfirming(undefined)}
          onConfirm={() => void remove(confirming)}
        />
      ) : null}
    </details>
  );
}

/** A confirmation, because deleting a recipe also throws away its saved versions. */
function DeleteRecipeDialog({
  recipe,
  busy,
  onCancel,
  onConfirm,
}: {
  recipe: RecipeView;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const heading = useId();
  const cancelButton = useRef<HTMLButtonElement>(null);
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  useBackDismiss(true, onCancel, "delete-recipe");
  useEffect(() => {
    const opener = document.activeElement;
    cancelButton.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cancel.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={heading}
        className="flex w-full max-w-md flex-col gap-3 rounded-card border border-border bg-bg p-4"
      >
        <h2 id={heading} className="text-base font-semibold">
          Delete &ldquo;{recipe.name}&rdquo;?
        </h2>
        <p className="text-sm text-fg">
          This removes the recipe and its saved versions. Your key stays in the
          Secret Vault.
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <button
            ref={cancelButton}
            type="button"
            className="min-h-11 rounded-card border border-border px-4 text-sm text-fg"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            className="min-h-11 rounded-card bg-danger px-4 text-sm font-semibold text-accent-fg disabled:opacity-50"
            onClick={onConfirm}
          >
            {busy ? "Deleting…" : "Delete recipe"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function BotCapabilityFields({
  client,
  value,
  onChange,
}: {
  client: Partial<Pick<HubClient, "capabilityList">> & ProviderConnection;
  value: CapabilitySelections;
  onChange: (next: CapabilitySelections) => void;
}) {
  const [offers, setOffers] = useState<CapabilityOffer[]>([]);
  const [vaultKeys, setVaultKeys] = useState<CapabilityVaultKey[]>([]);
  const [hints, setHints] = useState<CapabilityHint[]>([]);
  const loadOffers = useCallback(() => client.capabilityList?.(), [client]);
  const acceptOffers = useCallback((r: Catalogue) => {
    setOffers([...(r.sourceOffers ?? []), ...r.offers]);
    setVaultKeys(r.vaultKeys ?? []);
    setHints(r.hints ?? []);
  }, []);
  const providerRead = useProviderRead(client, loadOffers, acceptOffers);
  return (
    <fieldset className="flex min-w-0 flex-col gap-3">
      <legend className="text-sm font-semibold">Capabilities</legend>
      {providerRead.failed ? (
        <p role="alert">
          Capability sources could not be read. Saved selections are kept.{" "}
          <button
            type="button"
            className="underline"
            onClick={providerRead.retry}
          >
            Retry
          </button>
        </p>
      ) : null}
      <CapabilityFields
        offers={offers}
        vaultKeys={vaultKeys}
        hints={hints}
        value={value}
        onChange={onChange}
        inherit
      />
    </fieldset>
  );
}
