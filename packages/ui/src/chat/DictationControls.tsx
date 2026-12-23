/**
 * Voice dictation (Phase 1): the composer's inline mic and the strip it morphs into.
 *
 * No `<svg>` and no inline style attributes: icons are CSS masks (the XSS corpus test rejects
 * every `<svg>` in the chat view) and the live waveform moves its bars through CSSOM from an
 * analyser subscription, ~30 times a second, without re-rendering React.
 */
import { useEffect, useId, useRef } from "react";
import {
  barScale,
  formatElapsed,
  MAX_RECORDING_SECONDS,
  WARN_RECORDING_SECONDS,
  WAVEFORM_BARS,
} from "./dictation.ts";
import type { Dictation } from "./useDictation.ts";

/** Opens Settings on the section that holds Capabilities, and scrolls to the panel. */
export function openCapabilitiesSettings(
  push?: (patch: { overlay: "settings"; section: string }) => void,
): void {
  if (push) push({ overlay: "settings", section: "brains" });
  else {
    try {
      window.location.hash = "#settings/brains";
    } catch {
      // An opaque origin: nothing to navigate.
    }
  }
  setTimeout(() => {
    try {
      document
        .getElementById("settings-capabilities")
        ?.scrollIntoView({ block: "start", behavior: "smooth" });
    } catch {
      // A test DOM without layout.
    }
  }, 150);
}

function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    return false;
  }
}

const MIC_BASE =
  "chat-composer-btn relative flex size-11 min-h-11 min-w-11 md:size-9 md:min-h-9 md:min-w-9 shrink-0 touch-none select-none items-center justify-center rounded-card border text-lg md:text-base transition-colors disabled:opacity-40";

export function MicButton({
  dictation,
  configured,
  disabled,
  setupOpen,
  onOpenSetup,
  setupId,
  shortcut,
}: {
  dictation: Dictation;
  /** Speech-to-text is configured for this bot. */
  configured: boolean;
  disabled: boolean;
  setupOpen: boolean;
  onOpenSetup: () => void;
  setupId: string;
  shortcut: string;
}) {
  const { phase } = dictation;
  if (!configured) {
    return (
      <button
        type="button"
        data-testid="composer-mic"
        aria-label="Set up voice dictation"
        aria-haspopup="dialog"
        aria-expanded={setupOpen}
        aria-controls={setupOpen ? setupId : undefined}
        title="Voice dictation isn't set up yet"
        disabled={disabled}
        onClick={onOpenSetup}
        className={`${MIC_BASE} border-transparent bg-transparent text-muted opacity-70 hover:bg-surface-2 hover:text-fg hover:opacity-100`}
      >
        <span aria-hidden="true" className="icon-mask icon-mic size-5" />
      </button>
    );
  }
  const recording = phase === "recording" || phase === "permission";
  const busy = phase === "transcribing";
  const label = busy
    ? "Transcribing"
    : recording
      ? "Stop recording"
      : "Record voice message";
  const hint = shortcut
    ? `Tap to dictate, or press and hold to talk (${shortcut})`
    : "Tap to dictate, or press and hold to talk";
  return (
    <button
      type="button"
      data-testid="composer-mic"
      data-phase={phase}
      aria-label={label}
      aria-pressed={recording}
      title={recording ? "Stop and transcribe" : hint}
      disabled={disabled || busy}
      {...dictation.micHandlers}
      onContextMenu={(event) => event.preventDefault()}
      className={`${MIC_BASE} ${
        recording
          ? "border-accent bg-accent text-accent-fg"
          : "border-transparent bg-transparent text-muted hover:bg-surface-2 hover:text-fg"
      }`}
    >
      <span
        aria-hidden="true"
        className={`icon-mask size-5 ${
          busy
            ? "icon-spinner dictation-spin"
            : recording
              ? "icon-check"
              : "icon-mic"
        }`}
      />
    </button>
  );
}

/** The live waveform: real analyser levels, scrolling right to left. */
function Waveform({ dictation }: { dictation: Dictation }) {
  const bars = useRef<(HTMLSpanElement | null)[]>([]);
  const meter = useRef<HTMLSpanElement>(null);
  const reduced = prefersReducedMotion();
  const { subscribeLevels } = dictation;
  useEffect(
    () =>
      subscribeLevels((levels, level) => {
        if (reduced) {
          const el = meter.current;
          if (el) el.style.transform = `scaleX(${barScale(level)})`;
          return;
        }
        const offset = WAVEFORM_BARS - levels.length;
        for (let i = 0; i < WAVEFORM_BARS; i++) {
          const el = bars.current[i];
          if (!el) continue;
          const value = i < offset ? 0 : (levels[i - offset] ?? 0);
          el.style.transform = `scaleY(${barScale(value)})`;
        }
      }),
    [reduced, subscribeLevels],
  );
  if (!dictation.analyserActive || reduced) {
    return (
      <span
        aria-hidden="true"
        data-testid="dictation-meter"
        className="dictation-meter"
      >
        <span ref={meter} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      data-testid="dictation-waveform"
      className="dictation-wave"
    >
      {Array.from({ length: WAVEFORM_BARS }, (_, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed row of bars
          key={i}
          ref={(el) => {
            bars.current[i] = el;
          }}
        />
      ))}
    </span>
  );
}

/** Cancel · waveform · timer, shown in place of the composer's other controls. */
export function DictationStrip({ dictation }: { dictation: Dictation }) {
  const { phase, elapsedMs, cancelArmed, locked, mode } = dictation;
  const seconds = Math.floor(elapsedMs / 1000);
  const warning = seconds >= WARN_RECORDING_SECONDS;
  const holding = mode === "hold" && !locked && phase === "recording";
  return (
    <div
      data-testid="dictation-strip"
      className={`flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-card border px-1 ${
        cancelArmed
          ? "border-danger bg-danger/10"
          : "border-border/80 bg-surface"
      }`}
    >
      <button
        type="button"
        aria-label={
          phase === "transcribing" ? "Cancel transcription" : "Cancel recording"
        }
        title="Cancel (Esc)"
        onClick={dictation.cancel}
        className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-card text-muted hover:bg-surface-2 hover:text-danger"
      >
        <span aria-hidden="true" className="icon-mask icon-x size-5" />
      </button>
      {phase === "transcribing" ? (
        <span
          role="status"
          className="min-w-0 flex-1 truncate text-sm text-muted"
        >
          Transcribing…
        </span>
      ) : phase === "permission" ? (
        <span
          role="status"
          className="min-w-0 flex-1 truncate text-sm text-muted"
        >
          Allow microphone access…
        </span>
      ) : (
        <>
          <span className="sr-only" role="status">
            {cancelArmed ? "Release to cancel" : "Recording"}
          </span>
          <span className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
            <span
              aria-hidden="true"
              className="dictation-rec-dot size-2 shrink-0 rounded-full bg-danger"
            />
            {cancelArmed ? (
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-danger">
                Release to cancel
              </span>
            ) : (
              <Waveform dictation={dictation} />
            )}
          </span>
          {holding && !cancelArmed ? (
            <span
              aria-hidden="true"
              className="hidden shrink-0 text-xs text-muted sm:inline"
            >
              ← cancel · ↑ lock
            </span>
          ) : null}
          {locked ? (
            <span
              aria-hidden="true"
              data-testid="dictation-locked"
              className="flex shrink-0 items-center text-muted"
              title="Locked: hands-free"
            >
              <span className="icon-mask icon-lock size-4" />
            </span>
          ) : null}
          <span
            role="timer"
            data-testid="dictation-timer"
            aria-label={`Recording time ${formatElapsed(elapsedMs)} of ${formatElapsed(MAX_RECORDING_SECONDS * 1000)}`}
            className={`shrink-0 pr-2 font-mono text-sm tabular-nums ${
              warning ? "font-semibold text-warning" : "text-muted"
            }`}
          >
            {formatElapsed(elapsedMs)}
          </span>
        </>
      )}
    </div>
  );
}

/** Explains that dictation is not configured, with a one-tap way to set it up. */
export function DictationSetupPopover({
  id,
  onClose,
  onOpenSettings,
}: {
  id: string;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const title = useId();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    const onDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node | null;
      if (target && ref.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest('[data-testid="composer-mic"]')
      )
        return;
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown, true);
    ref.current
      ?.querySelector<HTMLButtonElement>("button[data-primary]")
      ?.focus();
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [onClose]);
  return (
    <div
      ref={ref}
      id={id}
      role="dialog"
      aria-labelledby={title}
      data-testid="dictation-setup"
      className="absolute right-3 bottom-full z-30 mb-2 w-[min(22rem,calc(100vw-1.5rem))] rounded-card border border-border bg-surface p-4 text-sm shadow-lg"
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <h3 id={title} className="font-semibold text-fg">
          Voice dictation isn't set up yet
        </h3>
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="-mt-2 -mr-2 flex min-h-11 min-w-11 items-center justify-center rounded-card text-muted hover:text-fg"
        >
          <span aria-hidden="true" className="icon-mask icon-x size-4" />
        </button>
      </div>
      <p className="text-muted">
        Pick a speech-to-text source to turn mic dictation into text (and as a
        fallback for audio files on brains without native audio support).
        Audio-capable brains like Antigravity and Gemini can already listen to
        attached audio files directly.
      </p>
      <ul className="mt-3 flex flex-col gap-2">
        <li className="rounded-card bg-surface-2 px-3 py-2">
          <span className="font-medium text-fg">Groq Whisper</span>
          <span className="block text-xs text-muted">
            Fast and cheap in the cloud. Add a Groq key to your Secret Vault.
          </span>
        </li>
        <li className="rounded-card bg-surface-2 px-3 py-2">
          <span className="font-medium text-fg">Local Whisper / Parakeet</span>
          <span className="block text-xs text-muted">
            100% private: runs on your own machine (Speaches, whisper.cpp).
          </span>
        </li>
      </ul>
      <button
        type="button"
        data-primary
        onClick={onOpenSettings}
        className="mt-3 min-h-11 w-full rounded-card bg-accent px-3 text-sm font-medium text-accent-fg"
      >
        Open Settings › Capabilities
      </button>
    </div>
  );
}

/** A kept recording that failed to transcribe, or a short notice (no speech, permission). */
export function DictationNotices({ dictation }: { dictation: Dictation }) {
  const { failure, error } = dictation;
  if (failure) {
    return (
      <div
        role="alert"
        data-testid="dictation-failure"
        className="mb-2 flex flex-wrap items-center gap-2 rounded-card border border-danger/40 bg-danger/10 px-3 py-1.5 text-sm text-danger"
      >
        <span className="min-w-0 flex-1">{failure.message}</span>
        <button
          type="button"
          onClick={dictation.retry}
          disabled={dictation.phase !== "idle"}
          className="min-h-11 rounded-card bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-40"
        >
          Retry
        </button>
        <button
          type="button"
          onClick={dictation.dismissFailure}
          className="min-h-11 rounded-card border border-border bg-bg px-3 text-sm text-muted hover:text-fg"
        >
          Dismiss
        </button>
      </div>
    );
  }
  if (error) {
    return (
      <div
        role="alert"
        data-testid="dictation-error"
        className="mb-2 flex items-center gap-2 text-sm text-danger"
      >
        <span className="min-w-0 flex-1">{error}</span>
        <button
          type="button"
          aria-label="Dismiss"
          onClick={dictation.clearError}
          className="flex min-h-11 min-w-11 items-center justify-center rounded-card text-muted hover:text-fg"
        >
          <span aria-hidden="true" className="icon-mask icon-x size-4" />
        </button>
      </div>
    );
  }
  return null;
}
