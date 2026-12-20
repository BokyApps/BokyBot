/**
 * OB-44 + BokyBot Color Schemes: Appearance Mode (Light / Dark / System) + 11 visual
 * color-scheme swatch cards (BokyBot Default + 10 GNU/Linux themes) in Settings > You & people.
 *
 * Strictly CSP-compliant (`style-src 'self'`, zero inline `style` attributes, zero `<svg>`):
 * every swatch card renders its live palette via `.theme-swatch[data-scheme="..."]` CSS tokens.
 */
import { type KeyboardEvent, useRef } from "react";
import { type Theme, type ThemeSchemeId, useTheme } from "../theme.ts";
import { THEME_CATALOG } from "../themes/catalog.ts";

export const THEME_LABEL: Record<Theme, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

const ORDER: readonly Theme[] = ["light", "dark", "system"];

export function ThemeControl() {
  const { mode, setMode, scheme, setScheme, resolved } = useTheme();
  const radioRefs = useRef<Array<HTMLInputElement | null>>([]);
  const previewPolarity = resolved.polarity;
  const activeScheme = resolved.scheme;

  const onRadioKeyDown = (
    event: KeyboardEvent<HTMLInputElement>,
    index: number,
  ) => {
    const count = THEME_CATALOG.length;
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % count;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + count) % count;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = count - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const target = THEME_CATALOG[nextIndex];
    if (!target) return;
    setScheme(target.id);
    radioRefs.current[nextIndex]?.focus();
  };

  return (
    <section aria-label="Theme" className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 className="font-medium">Appearance</h3>
        <p className="text-xs text-muted">
          Changes apply immediately and sync across your devices.
        </p>
      </div>

      <fieldset className="grid w-full grid-cols-3 overflow-hidden rounded-card border border-border sm:inline-flex sm:w-fit">
        <legend className="sr-only">Theme</legend>
        {ORDER.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={mode === option}
            onClick={() => setMode(option)}
            className={`min-h-11 px-3 text-sm font-medium transition-colors ${
              mode === option
                ? "bg-accent text-accent-fg"
                : "text-muted hover:bg-surface-2"
            }`}
          >
            {THEME_LABEL[option]}
          </button>
        ))}
      </fieldset>

      {activeScheme.darkOnly && mode !== "dark" ? (
        <p role="note" className="text-xs text-muted">
          {activeScheme.name} uses its dark palette. Your {THEME_LABEL[mode]}{" "}
          preference stays saved if you switch back.
        </p>
      ) : null}

      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="text-xs font-medium text-muted">Color scheme</legend>
        <div
          role="radiogroup"
          aria-label="Color scheme"
          className="grid min-w-0 grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3 lg:grid-cols-4"
        >
          {THEME_CATALOG.map((item, index) => {
            const active = scheme === item.id;
            const swatchPolarity = item.darkOnly ? "dark" : previewPolarity;
            return (
              <label
                key={item.id}
                data-scheme-option={item.id}
                className={`group relative flex min-h-11 min-w-0 cursor-pointer flex-col overflow-hidden rounded-card border text-left transition-shadow has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent ${
                  active
                    ? "border-accent bg-surface ring-2 ring-accent"
                    : "border-border bg-surface hover:border-muted/60"
                }`}
              >
                <input
                  ref={(el) => {
                    radioRefs.current[index] = el;
                  }}
                  type="radio"
                  name="boky-color-scheme"
                  value={item.id}
                  checked={active}
                  onChange={() => setScheme(item.id as ThemeSchemeId)}
                  onKeyDown={(e) => onRadioKeyDown(e, index)}
                  className="sr-only"
                />
                {/* Live mini-UI preview using the scheme's real CSS tokens (zero inline style, zero SVG). */}
                <div
                  aria-hidden="true"
                  className="theme-swatch flex h-12 w-full flex-col justify-between bg-bg p-2"
                  data-scheme={item.id}
                  data-theme={swatchPolarity}
                >
                  <div className="flex items-center justify-between gap-1.5 rounded-md border border-border bg-surface px-1.5 py-1">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="block h-1.5 w-3/4 rounded-full bg-fg" />
                      <span className="block h-1 w-1/2 rounded-full bg-muted" />
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <span className="block size-2 rounded-full bg-accent" />
                      <span className="block size-2 rounded-full bg-ok" />
                      <span className="block size-2 rounded-full bg-danger" />
                    </div>
                  </div>
                </div>

                <div className="flex min-w-0 items-start justify-between gap-1.5 border-t border-border px-2.5 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold text-fg">
                      {item.name}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1">
                      {item.darkOnly ? (
                        <span className="inline-block rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-muted">
                          Dark
                        </span>
                      ) : (
                        <span className="truncate text-[11px] text-muted">
                          {item.subtitle}
                        </span>
                      )}
                    </div>
                  </div>
                  {active ? (
                    <span
                      aria-hidden="true"
                      className="grid size-4 shrink-0 place-items-center rounded-full bg-accent text-[10px] font-bold text-accent-fg"
                    >
                      ✓
                    </span>
                  ) : null}
                </div>
              </label>
            );
          })}
        </div>
      </fieldset>
    </section>
  );
}
