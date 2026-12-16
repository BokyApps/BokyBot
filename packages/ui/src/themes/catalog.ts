/**
 * Single source of truth for BokyBot's 11 color schemes (BokyBot Default + 10 GNU/Linux themes).
 * Every palette variant is verified by `catalog.test.ts` for WCAG 2.1 AA contrast (>= 4.5:1)
 * and exact parity with `packages/ui/src/styles.css`.
 */

export const THEME_SCHEME_IDS = [
  "default",
  "catppuccin",
  "gruvbox",
  "tokyo-night",
  "solarized",
  "rose-pine",
  "everforest",
  "dracula",
  "nord",
  "one-dark",
  "monokai",
] as const;

export type ThemeSchemeId = (typeof THEME_SCHEME_IDS)[number];

export const THEME_MODES = ["system", "light", "dark"] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

export type ResolvedPolarity = "light" | "dark";

export interface ThemeTokens {
  readonly bg: string;
  readonly surface: string;
  readonly surface2: string;
  readonly border: string;
  readonly text: string;
  readonly textMuted: string;
  readonly accent: string;
  readonly accentFg: string;
  readonly link: string;
  readonly danger: string;
  readonly ok: string;
  readonly warning: string;
  readonly warningFg: string;
  readonly codeBg: string;
  readonly bubbleShadow: string;
}

export interface ThemeSchemeDef {
  readonly id: ThemeSchemeId;
  readonly name: string;
  /** Compact subtitle shown under the scheme title on swatch cards. */
  readonly subtitle: string;
  /** Extra search keywords for the Cmd+K command palette. */
  readonly keywords: readonly string[];
  /** True when the scheme has no light variant and always renders dark. */
  readonly darkOnly: boolean;
  /** Present on dual-polarity schemes (7 total); omitted on dark-only schemes (4 total). */
  readonly light?: ThemeTokens;
  /** Present on all 11 schemes. */
  readonly dark: ThemeTokens;
}

const DEFAULT_SCHEME: ThemeSchemeDef = {
  id: "default",
  name: "BokyBot Default",
  subtitle: "Light / Dark",
  keywords: ["default", "bokybot", "indigo", "neutral", "classic"],
  darkOnly: false,
  light: {
    bg: "#fafaf9",
    surface: "#ffffff",
    surface2: "#f3f3f1",
    border: "#e4e4e0",
    text: "#1c1c1a",
    textMuted: "#6b6b66",
    accent: "#5b5bd6",
    accentFg: "#ffffff",
    link: "#1d4ed8",
    danger: "#d1403a",
    ok: "#1e824c",
    warning: "#b45309",
    warningFg: "#ffffff",
    codeBg: "#f3f3f1",
    bubbleShadow: "#c6ccd6",
  },
  dark: {
    bg: "#111110",
    surface: "#1a1a18",
    surface2: "#242421",
    border: "#33332f",
    text: "#ededea",
    textMuted: "#9a9a93",
    accent: "#8b8bf0",
    accentFg: "#111110",
    link: "#7ab8ff",
    danger: "#f0716b",
    ok: "#4cc084",
    warning: "#f59e0b",
    warningFg: "#111110",
    codeBg: "#242421",
    bubbleShadow: "#34363e",
  },
};

export const THEME_CATALOG: readonly ThemeSchemeDef[] = [
  DEFAULT_SCHEME,
  {
    id: "catppuccin",
    name: "Catppuccin",
    subtitle: "Latte / Mocha",
    keywords: ["catppuccin", "latte", "mocha", "pastel", "mauve"],
    darkOnly: false,
    light: {
      bg: "#eff1f5",
      surface: "#ffffff",
      surface2: "#e6e9ef",
      border: "#ccd0da",
      text: "#4c4f69",
      textMuted: "#5c5f77",
      accent: "#8839ef",
      accentFg: "#ffffff",
      link: "#1e66f5",
      danger: "#d20f39",
      ok: "#2c7a3b",
      warning: "#a85700",
      warningFg: "#ffffff",
      codeBg: "#e6e9ef",
      bubbleShadow: "#bcc0cc",
    },
    dark: {
      bg: "#1e1e2e",
      surface: "#181825",
      surface2: "#313244",
      border: "#45475a",
      text: "#cdd6f4",
      textMuted: "#a6adc8",
      accent: "#cba6f7",
      accentFg: "#11111b",
      link: "#89b4fa",
      danger: "#f38ba8",
      ok: "#a6e3a1",
      warning: "#f9e2af",
      warningFg: "#11111b",
      codeBg: "#313244",
      bubbleShadow: "#11111b",
    },
  },
  {
    id: "gruvbox",
    name: "Gruvbox",
    subtitle: "Light / Dark",
    keywords: ["gruvbox", "retro", "warm", "amber", "vim"],
    darkOnly: false,
    light: {
      bg: "#fbf1c7",
      surface: "#f9f5d7",
      surface2: "#ebdbb2",
      border: "#d5c4a1",
      text: "#282828",
      textMuted: "#504945",
      accent: "#af3a03",
      accentFg: "#fbf1c7",
      link: "#076678",
      danger: "#9d0006",
      ok: "#427b58",
      warning: "#9d5b08",
      warningFg: "#fbf1c7",
      codeBg: "#ebdbb2",
      bubbleShadow: "#bdae93",
    },
    dark: {
      bg: "#282828",
      surface: "#1d2021",
      surface2: "#3c3836",
      border: "#504945",
      text: "#ebdbb2",
      textMuted: "#bdae93",
      accent: "#fabd2f",
      accentFg: "#1d2021",
      link: "#83a598",
      danger: "#fb4934",
      ok: "#b8bb26",
      warning: "#fe8019",
      warningFg: "#1d2021",
      codeBg: "#3c3836",
      bubbleShadow: "#141617",
    },
  },
  {
    id: "tokyo-night",
    name: "Tokyo Night",
    subtitle: "Day / Night",
    keywords: ["tokyo", "night", "day", "neon", "neovim"],
    darkOnly: false,
    light: {
      bg: "#e1e2e7",
      surface: "#f5f5f7",
      surface2: "#d5d6db",
      border: "#b4b5b9",
      text: "#2b3b75",
      textMuted: "#4f5878",
      accent: "#2959aa",
      accentFg: "#ffffff",
      link: "#006a83",
      danger: "#c64343",
      ok: "#387068",
      warning: "#8c5c19",
      warningFg: "#ffffff",
      codeBg: "#d5d6db",
      bubbleShadow: "#a8aecb",
    },
    dark: {
      bg: "#1a1b26",
      surface: "#16161e",
      surface2: "#24283b",
      border: "#3b4261",
      text: "#c0caf5",
      textMuted: "#9aa5ce",
      accent: "#7aa2f7",
      accentFg: "#15161e",
      link: "#7dcfff",
      danger: "#f7768e",
      ok: "#9ece6a",
      warning: "#e0af68",
      warningFg: "#15161e",
      codeBg: "#24283b",
      bubbleShadow: "#101018",
    },
  },
  {
    id: "solarized",
    name: "Solarized",
    subtitle: "Light / Dark",
    keywords: ["solarized", "ethanschoonover", "teal", "cream"],
    darkOnly: false,
    light: {
      bg: "#fdf6e3",
      surface: "#fffdf5",
      surface2: "#eee8d5",
      border: "#d6ceb8",
      text: "#073642",
      textMuted: "#586e75",
      accent: "#1e74b5",
      accentFg: "#ffffff",
      link: "#1a6fb0",
      danger: "#c42b29",
      ok: "#4b6900",
      warning: "#916300",
      warningFg: "#ffffff",
      codeBg: "#eee8d5",
      bubbleShadow: "#c8c0aa",
    },
    dark: {
      bg: "#002b36",
      surface: "#073642",
      surface2: "#0e4351",
      border: "#2a5d69",
      text: "#eee8d5",
      textMuted: "#a1b0b0",
      accent: "#2aa198",
      accentFg: "#002b36",
      link: "#4ba3e3",
      danger: "#f67573",
      ok: "#9bb314",
      warning: "#d89c16",
      warningFg: "#002b36",
      codeBg: "#0e4351",
      bubbleShadow: "#001b22",
    },
  },
  {
    id: "rose-pine",
    name: "Rosé Pine",
    subtitle: "Dawn / Main",
    keywords: ["rose", "pine", "dawn", "main", "soho", "pastel"],
    darkOnly: false,
    light: {
      bg: "#faf4ed",
      surface: "#fffaf3",
      surface2: "#f2e9e1",
      border: "#dfdad9",
      text: "#575279",
      textMuted: "#66627e",
      accent: "#795d9c",
      accentFg: "#ffffff",
      link: "#286983",
      danger: "#b44362",
      ok: "#286983",
      warning: "#a35e0d",
      warningFg: "#ffffff",
      codeBg: "#f2e9e1",
      bubbleShadow: "#d4c8c0",
    },
    dark: {
      bg: "#191724",
      surface: "#1f1d2e",
      surface2: "#26233a",
      border: "#403d52",
      text: "#e0def4",
      textMuted: "#9d99b8",
      accent: "#c4a7e7",
      accentFg: "#191724",
      link: "#9ccfd8",
      danger: "#eb6f92",
      ok: "#9ccfd8",
      warning: "#f6c177",
      warningFg: "#191724",
      codeBg: "#26233a",
      bubbleShadow: "#110f1a",
    },
  },
  {
    id: "everforest",
    name: "Everforest",
    subtitle: "Light / Dark",
    keywords: ["everforest", "forest", "green", "sage", "nature"],
    darkOnly: false,
    light: {
      bg: "#fdf6e3",
      surface: "#fffbef",
      surface2: "#f4f0d9",
      border: "#d8d3ba",
      text: "#3c474d",
      textMuted: "#5c6a72",
      accent: "#557232",
      accentFg: "#ffffff",
      link: "#2d7091",
      danger: "#c44549",
      ok: "#557232",
      warning: "#946512",
      warningFg: "#ffffff",
      codeBg: "#f4f0d9",
      bubbleShadow: "#c9c3a8",
    },
    dark: {
      bg: "#2d353b",
      surface: "#232a2e",
      surface2: "#343f44",
      border: "#4f585e",
      text: "#d3c6aa",
      textMuted: "#a7b0a0",
      accent: "#a7c080",
      accentFg: "#232a2e",
      link: "#7fbbb3",
      danger: "#e67e80",
      ok: "#a7c080",
      warning: "#dbbc7f",
      warningFg: "#232a2e",
      codeBg: "#343f44",
      bubbleShadow: "#1a2024",
    },
  },
  {
    id: "dracula",
    name: "Dracula",
    subtitle: "Dark",
    keywords: ["dracula", "vampire", "purple", "dark"],
    darkOnly: true,
    dark: {
      bg: "#282a36",
      surface: "#21222c",
      surface2: "#343746",
      border: "#44475a",
      text: "#f8f8f2",
      textMuted: "#a4b0d6",
      accent: "#bd93f9",
      accentFg: "#191a21",
      link: "#8be9fd",
      danger: "#ff6e6e",
      ok: "#50fa7b",
      warning: "#f1fa8c",
      warningFg: "#191a21",
      codeBg: "#343746",
      bubbleShadow: "#191a21",
    },
  },
  {
    id: "nord",
    name: "Nord",
    subtitle: "Dark",
    keywords: ["nord", "arctic", "frost", "blue", "dark"],
    darkOnly: true,
    dark: {
      bg: "#2e3440",
      surface: "#242933",
      surface2: "#3b4252",
      border: "#4c566a",
      text: "#eceff4",
      textMuted: "#b8c2d4",
      accent: "#88c0d0",
      accentFg: "#242933",
      link: "#88c0d0",
      danger: "#ea7b84",
      ok: "#a3be8c",
      warning: "#ebcb8b",
      warningFg: "#242933",
      codeBg: "#3b4252",
      bubbleShadow: "#1b1f27",
    },
  },
  {
    id: "one-dark",
    name: "One Dark",
    subtitle: "Dark",
    keywords: ["one dark", "onedark", "atom", "dark"],
    darkOnly: true,
    dark: {
      bg: "#282c34",
      surface: "#21252b",
      surface2: "#323842",
      border: "#454c59",
      text: "#dcdfe4",
      textMuted: "#9da5b4",
      accent: "#61afef",
      accentFg: "#181a1f",
      link: "#56b6c2",
      danger: "#e06c75",
      ok: "#98c379",
      warning: "#e5c07b",
      warningFg: "#181a1f",
      codeBg: "#323842",
      bubbleShadow: "#181a1f",
    },
  },
  {
    id: "monokai",
    name: "Monokai",
    subtitle: "Dark",
    keywords: ["monokai", "sublime", "classic", "pro", "dark"],
    darkOnly: true,
    dark: {
      bg: "#272822",
      surface: "#1e1f1c",
      surface2: "#36372f",
      border: "#4d4e44",
      text: "#f8f8f2",
      textMuted: "#b0ad9e",
      accent: "#a6e22e",
      accentFg: "#1e1f1c",
      link: "#66d9ef",
      danger: "#ff4f8b",
      ok: "#a6e22e",
      warning: "#e6db74",
      warningFg: "#1e1f1c",
      codeBg: "#36372f",
      bubbleShadow: "#161714",
    },
  },
];

const BY_ID: ReadonlyMap<ThemeSchemeId, ThemeSchemeDef> = new Map(
  THEME_CATALOG.map((scheme) => [scheme.id, scheme]),
);

const SCHEME_SET: ReadonlySet<string> = new Set(THEME_SCHEME_IDS);
const MODE_SET: ReadonlySet<string> = new Set(THEME_MODES);

export function isThemeSchemeId(value: unknown): value is ThemeSchemeId {
  return typeof value === "string" && SCHEME_SET.has(value);
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return typeof value === "string" && MODE_SET.has(value);
}

export function getThemeScheme(id: ThemeSchemeId): ThemeSchemeDef {
  return BY_ID.get(id) ?? DEFAULT_SCHEME;
}

export interface ResolvedTheme {
  readonly scheme: ThemeSchemeDef;
  readonly polarity: ResolvedPolarity;
  readonly isDark: boolean;
  readonly tokens: ThemeTokens;
}

/**
 * Resolves the concrete palette tokens and polarity for a (scheme, mode, OS preference) triple.
 * Dark-only schemes always resolve to dark while leaving the caller's saved mode intact.
 */
export function resolveTheme(
  schemeId: ThemeSchemeId,
  mode: ThemeMode,
  prefersDark: boolean,
): ResolvedTheme {
  const scheme = getThemeScheme(schemeId);
  if (scheme.darkOnly || !scheme.light) {
    return {
      scheme,
      polarity: "dark",
      isDark: true,
      tokens: scheme.dark,
    };
  }
  const isDark = mode === "dark" || (mode === "system" && prefersDark);
  return {
    scheme,
    polarity: isDark ? "dark" : "light",
    isDark,
    tokens: isDark ? scheme.dark : scheme.light,
  };
}
