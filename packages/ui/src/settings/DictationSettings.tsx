/**
 * Settings › You & people › Voice & Dictation. Every choice is stored on the Hub
 * (`user.preferences`, v129) and follows the person to their other devices; the mic in the
 * composer reads it from the same store. Session auth only, like the theme: no step-up.
 */
import {
  DEFAULT_DICTATION_SHORTCUT,
  DICTATION_VOCABULARY_MAX,
  hasControlChars,
} from "@bokybot/protocol";
import { type KeyboardEvent, useEffect, useId, useState } from "react";
import { openCapabilitiesSettings } from "../chat/DictationControls.tsx";
import { shortcutFromEvent } from "../chat/dictation.ts";
import {
  type DictationPatch,
  saveDictationPreferences,
  useDictationPreferences,
} from "../chat/dictation-preferences.ts";
import { useNav } from "../shell/nav-history.ts";

/** ISO-639-1 codes offered in the picker; any other synced code still shows as itself. */
export const DICTATION_LANGUAGES: readonly (readonly [string, string])[] = [
  ["en", "English"],
  ["af", "Afrikaans"],
  ["ar", "Arabic"],
  ["zh", "Chinese"],
  ["nl", "Dutch"],
  ["fr", "French"],
  ["de", "German"],
  ["hi", "Hindi"],
  ["id", "Indonesian"],
  ["it", "Italian"],
  ["ja", "Japanese"],
  ["km", "Khmer"],
  ["ko", "Korean"],
  ["pl", "Polish"],
  ["pt", "Portuguese"],
  ["ru", "Russian"],
  ["es", "Spanish"],
  ["th", "Thai"],
  ["tr", "Turkish"],
  ["uk", "Ukrainian"],
  ["vi", "Vietnamese"],
  ["zu", "Zulu"],
];

/** Lines, tabs and commas become one comma list, so a pasted list fits the vocabulary. */
export function normalizeVocabulary(raw: string): string {
  return raw
    .split(/[,\r\n\t]+/)
    .map((term) => term.replace(/\s+/g, " ").trim())
    .filter((term) => term !== "")
    .join(", ")
    .slice(0, DICTATION_VOCABULARY_MAX);
}

export function DictationSettings() {
  const prefs = useDictationPreferences();
  const nav = useNav();
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<string>();
  const [vocabulary, setVocabulary] = useState(prefs.dictationVocabulary);
  const [recording, setRecording] = useState(false);
  const languageId = useId();
  const vocabularyId = useId();
  const vocabularyHint = useId();

  // Another device (or the Hub's answer) changed the vocabulary: show it.
  useEffect(() => {
    setVocabulary(prefs.dictationVocabulary);
  }, [prefs.dictationVocabulary]);

  const save = (patch: DictationPatch, what: string) => {
    setError(undefined);
    setSaved(undefined);
    void saveDictationPreferences(patch).then(
      () => setSaved(what),
      () => setError("Couldn't save. Check your connection and try again."),
    );
  };

  const saveVocabulary = () => {
    const next = normalizeVocabulary(vocabulary);
    setVocabulary(next);
    if (hasControlChars(next)) {
      setError("The vocabulary can't contain control characters.");
      return;
    }
    if (next !== prefs.dictationVocabulary)
      save({ dictationVocabulary: next }, "Vocabulary saved.");
  };

  const onShortcutKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      setRecording(false);
      return;
    }
    if (event.key === "Tab") return;
    event.preventDefault();
    const next = shortcutFromEvent(event);
    if (!next) return;
    setRecording(false);
    if (next !== prefs.dictationShortcut)
      save({ dictationShortcut: next }, "Shortcut saved.");
  };

  const language = prefs.dictationLanguage;
  const known = DICTATION_LANGUAGES.some(([code]) => code === language);

  return (
    <section
      aria-label="Voice & Dictation"
      data-testid="dictation-settings"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-col gap-0.5">
        <h3 className="font-medium">Voice &amp; Dictation</h3>
        <p className="text-xs text-muted">
          Tap the mic in the chat box to talk instead of type, or hold it and
          let go to finish. Saved to your account, on every device.
        </p>
      </div>

      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 text-sm font-medium">After transcribing</legend>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input
            type="radio"
            name="dictation-behavior"
            checked={!prefs.dictationAutoSend}
            onChange={() =>
              save({ dictationAutoSend: false }, "Dictation behavior saved.")
            }
          />
          <span>
            Insert into the chat box{" "}
            <span className="text-muted">(review, then send)</span>
          </span>
        </label>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input
            type="radio"
            name="dictation-behavior"
            checked={prefs.dictationAutoSend}
            onChange={() =>
              save({ dictationAutoSend: true }, "Dictation behavior saved.")
            }
          />
          <span>Send right away</span>
        </label>
      </fieldset>

      <div className="flex flex-col gap-1">
        <label htmlFor={languageId} className="text-sm font-medium">
          Language
        </label>
        <select
          id={languageId}
          value={language}
          onChange={(event) =>
            save({ dictationLanguage: event.target.value }, "Language saved.")
          }
          className="min-h-11 w-fit rounded-card border border-border bg-bg px-2 text-sm"
        >
          <option value="auto">Auto-detect</option>
          {known || language === "auto" ? null : (
            <option value={language}>{language}</option>
          )}
          {DICTATION_LANGUAGES.map(([code, name]) => (
            <option key={code} value={code}>
              {name} ({code})
            </option>
          ))}
        </select>
        <p className="text-xs text-muted">
          Picking your language makes short clips more accurate than
          auto-detect.
        </p>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={vocabularyId} className="text-sm font-medium">
          Vocabulary
        </label>
        <textarea
          id={vocabularyId}
          rows={2}
          maxLength={DICTATION_VOCABULARY_MAX}
          value={vocabulary}
          aria-describedby={vocabularyHint}
          placeholder="BokyBot, Hilda, Kubernetes"
          onChange={(event) => setVocabulary(event.target.value)}
          onBlur={saveVocabulary}
          className="min-h-11 w-full max-w-md resize-y rounded-card border border-border bg-bg px-3 py-2 text-sm"
        />
        <p id={vocabularyHint} className="text-xs text-muted">
          Names and terms to spell right, separated by commas (
          {vocabulary.length}/{DICTATION_VOCABULARY_MAX}). Sent as a hint to
          Whisper-style services.
        </p>
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-sm font-medium">Keyboard shortcut</span>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="dictation-shortcut"
            aria-label={
              recording
                ? "Press the new shortcut, or Escape to keep the old one"
                : `Change shortcut, now ${prefs.dictationShortcut || "off"}`
            }
            onClick={() => setRecording((on) => !on)}
            onKeyDown={onShortcutKey}
            onBlur={() => setRecording(false)}
            className={`min-h-11 rounded-card border px-3 font-mono text-sm ${
              recording
                ? "border-accent text-accent"
                : "border-border bg-bg text-fg"
            }`}
          >
            {recording ? "Press keys…" : prefs.dictationShortcut || "Off"}
          </button>
          {prefs.dictationShortcut !== DEFAULT_DICTATION_SHORTCUT ? (
            <button
              type="button"
              onClick={() =>
                save(
                  { dictationShortcut: DEFAULT_DICTATION_SHORTCUT },
                  "Shortcut reset.",
                )
              }
              className="min-h-11 rounded-card border border-border px-3 text-sm text-muted hover:text-fg"
            >
              Reset
            </button>
          ) : null}
          {prefs.dictationShortcut !== "" ? (
            <button
              type="button"
              onClick={() =>
                save({ dictationShortcut: "" }, "Shortcut turned off.")
              }
              className="min-h-11 rounded-card border border-border px-3 text-sm text-muted hover:text-fg"
            >
              Turn off
            </button>
          ) : null}
        </div>
        <p className="text-xs text-muted">
          Starts and stops dictation on a computer. Escape cancels.
        </p>
      </div>

      <div className="flex flex-col gap-1 text-sm">
        <button
          type="button"
          onClick={() => openCapabilitiesSettings(nav?.push)}
          className="min-h-11 w-fit text-accent underline underline-offset-2"
        >
          Speech-to-text service: Settings › Capabilities
        </button>
        <p className="text-xs text-muted">
          Only used when the active model doesn&apos;t support native audio
          (such as Claude or text-only models). Audio-capable models
          (Antigravity, Gemini, and audio-capable OpenRouter or Codex models)
          receive mic voice notes and audio files directly without Whisper.
        </p>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : saved ? (
        <p role="status" className="text-xs text-muted">
          {saved}
        </p>
      ) : null}
    </section>
  );
}
