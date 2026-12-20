import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type BotBrain,
  ErrorCode,
  type HarnessId,
  type ModelRef,
  STARTER_BOT_PRESETS,
} from "@bokybot/protocol";
import { useState } from "react";
import { AvatarBuilder } from "../bots/AvatarBuilder.tsx";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import { avatarParts, encode, type Parts } from "../bots/pixel-avatar.ts";
import { HARNESS_NAMES } from "../brains/BrainCards.tsx";
import { apiModelOf, BrainPicker } from "../brains/BrainPicker.tsx";
import { ModelPicker } from "../brains/ModelPicker.tsx";
import { Reauth } from "../settings/AccountPanel.tsx";
import type { AuthApi } from "../settings/auth-api.ts";
import { localTimezone } from "../shared/timezone.ts";
import { needsReauth, primaryBot } from "./onboarding.ts";

export function StarterBotsStep({
  client,
  onNext,
  onBack,
  initialEditing,
  brain,
  api,
  totp = false,
}: {
  client: Pick<
    HubClient,
    "providerList" | "providerTest" | "botStartersCreate" | "botList"
  > &
    Partial<Pick<HubClient, "request">>;
  onNext: (primaryBotId?: Bot["id"]) => void;
  onBack?: (() => void) | undefined;
  /** The preset whose avatar builder starts open (the visual proof can't click). */
  initialEditing?: string;
  /**
   * OB-89: the brain picked in step 2, sent with every starter (there is no Hub default to
   * fall back on). An API brain is each bot's starting model, which it can change here.
   */
  brain?: BotBrain | undefined;
  /**
   * The confirm-it's-you prompt for a `ReauthRequired` (H-10 step-up): a harness brain the
   * Hub has turned off needs a recent sign-in, and a plain retry would fail every time.
   */
  api?: AuthApi | undefined;
  /** Whether the owner has an authenticator app: the prompt asks for its code. */
  totp?: boolean;
}) {
  // Default to 1 capable starter assistant (Boss). Extra specialists are opt-in below.
  const [picked, setPicked] = useState<ReadonlySet<string>>(
    () =>
      new Set(STARTER_BOT_PRESETS.filter((p) => p.required).map((p) => p.id)),
  );
  const [followUpsOn, setFollowUpsOn] = useState(true);
  const [showSpecialists, setShowSpecialists] = useState(
    () =>
      initialEditing !== undefined &&
      initialEditing !== "boss" &&
      STARTER_BOT_PRESETS.some((p) => p.id === initialEditing),
  );
  const [customAiOpen, setCustomAiOpen] = useState<Record<string, boolean>>({});
  const detectedTimezone = localTimezone();
  const [models, setModels] = useState<Record<string, ModelRef | undefined>>(
    {},
  );
  const [botBrains, setBotBrains] = useState<
    Record<string, BotBrain | undefined>
  >({});
  // D-05: only a look the owner changed is sent; the rest keep their preset's avatar.
  const [avatars, setAvatars] = useState<Record<string, Parts | undefined>>({});
  const [editing, setEditing] = useState(initialEditing);
  const harness = brain?.kind === "harness" ? brain : undefined;
  const defaultModel = apiModelOf(brain) ?? undefined;
  const hasBrainPicker = typeof client.request === "function";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // The exact request the Hub asked to re-confirm, retried once the owner confirms.
  const [confirm, setConfirm] = useState<() => Promise<void>>();
  const ready = [...picked].every((id) => {
    const override = botBrains[id];
    if (override) {
      return override.kind === "harness" || apiModelOf(override) !== null;
    }
    if (harness !== undefined) return true;
    return (id in models ? models[id] : defaultModel) !== undefined;
  });
  const finish = () => {
    if (!ready || busy) return;
    return send({
      bots: STARTER_BOT_PRESETS.filter((p) => picked.has(p.id)).map((p) => {
        const parts = avatars[p.id];
        const customBrain = botBrains[p.id];
        const own = p.id in models ? models[p.id] : undefined;
        return {
          preset: p.id,
          // A per-bot brain/model changed here wins; otherwise the step-2 brain, with its effort.
          ...(customBrain
            ? { brain: customBrain }
            : own
              ? { model: own }
              : harness
                ? { brain: harness }
                : brain
                  ? { brain }
                  : { model: defaultModel as ModelRef }),
          ...(parts ? { avatar: `preset:${encode(parts)}` } : {}),
          ...(p.required
            ? {
                proactive: {
                  mode: followUpsOn
                    ? ("follow_ups" as const)
                    : ("off" as const),
                  timezone: detectedTimezone,
                },
              }
            : {}),
        };
      }),
    });
  };
  const send = async (
    request: Parameters<typeof client.botStartersCreate>[0],
  ) => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.botStartersCreate(request);
      onNext(result.primaryBotId);
    } catch (e) {
      if (api && needsReauth(e)) {
        setConfirm(() => () => send(request));
        return;
      }
      // A Hub that already has bots (pre-W-03 defaults, or a finished setup) has nothing to add.
      if ((e as { code?: unknown } | null)?.code === ErrorCode.Conflict) {
        try {
          onNext(primaryBot(await client.botList())?.id);
        } catch {
          setError("Couldn't load Boss. Try Finish again.");
        }
        return;
      }
      setError(
        "Couldn't create your starter bots. Try Finish again; a retry won't create duplicates.",
      );
    } finally {
      setBusy(false);
    }
  };
  const primaryPreset = STARTER_BOT_PRESETS.find((p) => p.required);
  const specialistPresets = STARTER_BOT_PRESETS.filter((p) => !p.required);

  const renderPresetCard = (preset: (typeof STARTER_BOT_PRESETS)[number]) => {
    const selected = picked.has(preset.id);
    const parts = avatars[preset.id];
    const open = selected && editing === preset.id;
    const aiPickerOpen = customAiOpen[preset.id] === true;
    return (
      <div
        key={preset.id}
        // The builder needs the whole width; a half-width card would squeeze its drawers.
        className={`min-w-0 rounded-card border p-4 ${
          preset.required ? "border-accent/40 bg-accent/5" : "border-border"
        } ${open ? "sm:col-span-2" : ""}`}
      >
        <label className="flex min-h-11 items-center gap-3">
          <input
            type="checkbox"
            checked={selected}
            disabled={preset.required || busy}
            onChange={() => {
              setPicked((previous) => {
                const next = new Set(previous);
                if (next.has(preset.id)) next.delete(preset.id);
                else next.add(preset.id);
                return next;
              });
            }}
          />
          <BotAvatar
            avatar={parts ? `preset:${encode(parts)}` : preset.avatar}
          />
          <span className="text-sm font-medium">
            {preset.name}
            {preset.required ? " · Your main assistant" : ""}
          </span>
        </label>
        <p className="mt-2 text-sm text-muted">{preset.description}</p>
        {preset.required ? (
          <label className="mt-3 flex min-h-11 items-center gap-2 rounded-card border border-border bg-bg px-3 py-2 text-sm">
            <input
              type="checkbox"
              checked={followUpsOn}
              disabled={busy}
              onChange={(e) => setFollowUpsOn(e.currentTarget.checked)}
            />
            <span>
              Follow-up reminders{" "}
              <span className="text-xs text-muted">({detectedTimezone})</span>
            </span>
          </label>
        ) : null}
        {selected ? (
          <div className="mt-2 flex flex-wrap gap-4">
            <button
              type="button"
              className="min-h-11 text-sm underline disabled:opacity-60"
              aria-expanded={open}
              disabled={busy}
              onClick={() => setEditing(open ? undefined : preset.id)}
            >
              {open ? "Done" : "Change avatar"}
              <span className="sr-only">
                {open ? ` with ${preset.name}'s avatar` : ` for ${preset.name}`}
              </span>
            </button>
            {(hasBrainPicker && brain) || defaultModel ? (
              <button
                type="button"
                className="min-h-11 text-sm text-muted underline disabled:opacity-60"
                aria-expanded={aiPickerOpen}
                disabled={busy}
                onClick={() =>
                  setCustomAiOpen((prev) => ({
                    ...prev,
                    [preset.id]: !prev[preset.id],
                  }))
                }
              >
                {aiPickerOpen
                  ? "Hide AI override"
                  : `Choose a different AI for ${preset.name}`}
              </button>
            ) : null}
          </div>
        ) : null}
        {open ? (
          <fieldset className="mt-2 min-w-0" disabled={busy}>
            <AvatarBuilder
              parts={parts ?? avatarParts(preset.avatar)}
              onChange={(next) =>
                setAvatars((previous) => ({
                  ...previous,
                  [preset.id]: next,
                }))
              }
            />
          </fieldset>
        ) : null}
        {selected && aiPickerOpen && hasBrainPicker && brain ? (
          <fieldset className="mt-3 min-w-0" disabled={busy}>
            <legend className="mb-2 text-xs text-muted">
              AI for {preset.name}
            </legend>
            <BrainPicker
              client={client}
              value={botBrains[preset.id] ?? brain ?? null}
              disabled={busy}
              onChange={(next) =>
                setBotBrains((previous) => ({
                  ...previous,
                  [preset.id]: next ?? undefined,
                }))
              }
            />
          </fieldset>
        ) : selected && aiPickerOpen && defaultModel ? (
          <fieldset className="mt-3 min-w-0" disabled={busy}>
            <legend className="mb-2 text-xs text-muted">
              Model for {preset.name}
            </legend>
            <ModelPicker
              client={client}
              value={preset.id in models ? models[preset.id] : defaultModel}
              disabled={busy}
              onChange={(model) =>
                setModels((previous) => ({
                  ...previous,
                  [preset.id]: model,
                }))
              }
            />
          </fieldset>
        ) : null}
      </div>
    );
  };

  return (
    <section aria-labelledby="starter-bots-heading">
      <h2 id="starter-bots-heading" className="text-lg font-semibold">
        Meet your assistant
      </h2>
      <p className="mt-2 text-sm text-muted">
        Start with Boss — your everyday personal assistant. You can add more
        specialists now or anytime later.
      </p>
      {harness ? (
        <p className="mt-2 text-sm">
          Powered by{" "}
          {HARNESS_NAMES[harness.runtimeId as HarnessId] ?? harness.runtimeId}.
        </p>
      ) : null}
      {harness?.runtimeId === "antigravity" ? (
        <p className="mt-2 rounded-card border border-border bg-surface-2 px-3 py-2 text-xs text-muted">
          Note: Antigravity works great for direct chat, but can&apos;t run
          background routines or delegate to other assistants yet. Add Claude,
          ChatGPT, or an API key anytime to unlock those.
        </p>
      ) : null}
      {!brain ? (
        <p role="alert" className="mt-3 text-sm text-danger">
          Pick an AI in the previous step first.
        </p>
      ) : null}
      {primaryPreset ? (
        <div className="mt-4">{renderPresetCard(primaryPreset)}</div>
      ) : null}
      {specialistPresets.length > 0 ? (
        <details
          open={showSpecialists}
          onToggle={(e) => setShowSpecialists(e.currentTarget.open)}
          className="mt-4 rounded-card border border-border bg-surface-2/30 p-3"
        >
          <summary className="min-h-11 cursor-pointer py-2 text-sm font-medium">
            Add specialist assistants (optional)
            {picked.size > 1 ? ` · ${picked.size - 1} selected` : ""}
          </summary>
          <p className="mb-3 text-xs text-muted">
            Extra assistants for coding, research, writing, or planning.
          </p>
          <div className="grid items-start gap-3 sm:grid-cols-2">
            {specialistPresets.map(renderPresetCard)}
          </div>
        </details>
      ) : null}
      {error ? (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {confirm && api ? (
        <Reauth
          api={api}
          totp={totp}
          reason="Creating your assistant with this AI needs a recent sign-in."
          onDone={async (ok) => {
            const retry = confirm;
            setConfirm(undefined);
            if (ok) await retry();
            else setError("Confirm it's you to finish setup, then try again.");
          }}
        />
      ) : null}
      <div className="sticky bottom-0 z-10 -mx-5 mt-6 flex flex-col gap-2 border-t border-border bg-surface px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:bg-surface/95 md:backdrop-blur sm:flex-row sm:justify-end">
        {onBack ? (
          <button
            type="button"
            className="min-h-11 w-full rounded-card border border-border px-4 py-2 text-sm text-fg disabled:opacity-60 sm:w-auto"
            disabled={busy}
            onClick={onBack}
          >
            Back
          </button>
        ) : null}
        <button
          type="button"
          className="min-h-11 w-full rounded-card bg-accent px-4 py-2 text-sm font-medium text-accent-fg disabled:opacity-60 sm:w-auto"
          disabled={!ready || busy}
          onClick={() => void finish()}
        >
          {busy ? "Setting up…" : "Finish"}
        </button>
      </div>
    </section>
  );
}
