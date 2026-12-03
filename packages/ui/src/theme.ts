import { useEffect, useState } from "react";

export type Theme = "system" | "light" | "dark";
const KEY = "boky.theme";

function load(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    if (v === "light" || v === "dark") return v;
  } catch {
    // storage unavailable: fall back to the OS setting
  }
  return "system";
}

function apply(theme: Theme) {
  const el = document.documentElement;
  if (theme === "system") el.removeAttribute("data-theme");
  else el.setAttribute("data-theme", theme);
}

/**
 * Applies the theme this browser saved, before the app renders (OB-44): Settings owns the
 * control now, but a saved choice must still be in force on a page that never opens it.
 */
export function applyStoredTheme(): void {
  apply(load());
}

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(load);
  useEffect(() => {
    apply(theme);
    try {
      if (theme === "system") localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, theme);
    } catch {
      // ignore
    }
  }, [theme]);
  return { theme, setTheme };
}
