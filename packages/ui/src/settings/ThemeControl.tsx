/**
 * OB-44: the Light / Dark / System control, moved out of the old shell's "Theme" button and
 * into Settings > You & people, beside the profile.
 */
import { type Theme, useTheme } from "../theme.ts";

export const THEME_LABEL: Record<Theme, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

const ORDER: readonly Theme[] = ["light", "dark", "system"];

export function ThemeControl() {
  const { theme, setTheme } = useTheme();
  return (
    <section aria-label="Theme" className="flex flex-col gap-2">
      <h3 className="font-medium">Theme</h3>
      <fieldset className="flex w-fit overflow-hidden rounded-card border border-border">
        <legend className="sr-only">Theme</legend>
        {ORDER.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={theme === option}
            onClick={() => setTheme(option)}
            className={`min-h-11 px-3 text-sm ${
              theme === option
                ? "bg-accent text-accent-fg"
                : "text-muted hover:bg-surface-2"
            }`}
          >
            {THEME_LABEL[option]}
          </button>
        ))}
      </fieldset>
    </section>
  );
}
