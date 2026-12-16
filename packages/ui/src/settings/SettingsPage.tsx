/**
 * OB-08b: Settings, laid out as prototype (A) that Sarel picked (2026-11-04): sections down
 * the side (across the top on a phone), and only that section's panels beside them, instead
 * of one long page of every panel. The panels are the working ones; this only arranges them.
 *
 * The open section is in the fragment (`#settings/brains`), so a refresh or a shared link
 * lands on it, and old `#settings/brains` links keep working.
 */
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useUiMode } from "../shared/ui-mode.tsx";
import { useNav } from "../shell/nav-history.ts";

export type SettingsSection =
  | "bots"
  | "brains"
  | "connectors"
  | "memory"
  | "devices"
  | "security"
  | "registry"
  | "vault"
  | "people"
  | "advanced";

export const SETTINGS_SECTIONS: readonly {
  id: SettingsSection;
  label: string;
  basicLabel?: string;
  icon: string;
  blurb: string;
  basicBlurb?: string;
  advancedOnly?: boolean;
}[] = [
  {
    id: "bots",
    label: "Bots",
    basicLabel: "Assistants",
    icon: "🤖",
    blurb: "Who your bots are and what they think with. Tap one to change it.",
    basicBlurb:
      "Your assistants and how they help you. Tap one to customize it.",
  },
  {
    id: "brains",
    label: "Brains",
    basicLabel: "AI Accounts",
    icon: "🧠",
    blurb:
      "What your bots think with: subscriptions and API keys, and what they can make.",
    basicBlurb: "AI subscriptions and accounts connected to BokyBot.",
  },
  {
    id: "connectors",
    label: "Connectors",
    basicLabel: "Email & Apps",
    icon: "🔌",
    blurb:
      "Mail, calendars and apps your bots can use, saved in your Secret Vault.",
    basicBlurb: "Connect your email, calendar, and everyday apps.",
  },
  {
    id: "memory",
    label: "Memory",
    icon: "📚",
    blurb: "What your bots remember about you and about working with you.",
    basicBlurb: "What your assistants remember about you and your preferences.",
  },
  {
    id: "devices",
    label: "Devices",
    icon: "🖥",
    blurb: "Where your bots can act.",
    basicBlurb: "Computers and phones connected to your account.",
  },
  {
    id: "security",
    label: "Security and Approvals",
    icon: "🛡️",
    blurb:
      "Your default approval mode, and each full-access bot's mode on each device.",
    basicBlurb:
      "How much your assistants ask before acting, for each bot and device.",
  },
  {
    id: "registry",
    label: "Registry",
    icon: "🧩",
    blurb:
      "Skills and instructions your bots can install from the signed index.",
    advancedOnly: true,
  },
  {
    id: "vault",
    label: "Secret Vault",
    basicLabel: "Privacy & Vault",
    icon: "🔐",
    blurb:
      "API keys, logins, passkeys and cards your bots can use without ever seeing them.",
    basicBlurb:
      "Saved passwords, keys, and approvals kept privately in your vault.",
  },
  {
    id: "people",
    label: "You & people",
    basicLabel: "Account",
    icon: "👤",
    blurb:
      "Your sign-in, this browser's notifications, and who else uses this Hub.",
    basicBlurb: "Your profile, theme, notifications, and sign-in settings.",
  },
  {
    id: "advanced",
    label: "Features & labs",
    icon: "⚙️",
    blurb: "Features you can switch on and skills your bots drafted.",
    advancedOnly: true,
  },
];

const isSection = (value: string | undefined): value is SettingsSection =>
  SETTINGS_SECTIONS.some((s) => s.id === value);

/** The section a fragment names: `#settings/brains` → `brains`. */
export function settingsSectionFromHash(
  hash: string,
): SettingsSection | undefined {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const m = /^settings\/([a-z]+)$/.exec(raw);
  // SV-03: "Safety" is the Secret Vault now. Its old links (and the section a stored
  // fragment opened) land on the Vault; the canonical `#settings/vault` is written below.
  if (m && m[1] === "safety") return "vault";
  if (m && isSection(m[1])) return m[1];
  // OB-44: Devices and Registry moved into Settings; their old links (`#devices`,
  // `#tab=devices`, the same for the registry, and the stored tab that went with them)
  // still open the same place. Read the way `fragmentTab` reads them (Sol, #440).
  if (raw === "") return undefined;
  const params = new URLSearchParams(raw);
  const bare = [...params.keys()].find((key) => params.get(key) === "");
  const named = params.get("tab") ?? bare;
  if (named === "devices" || named === "registry") return named;
  return undefined;
}

/** The browser's history, written to a fragment; a test renderer injects its own. */
const defaultReplaceUrl = (url: string) => history.replaceState(null, "", url);

export function SettingsPage({
  sections,
  replaceUrl = defaultReplaceUrl,
  title = true,
}: {
  /** Each section's panels; a section with nothing for this user isn't shown. */
  sections: Partial<Record<SettingsSection, ReactNode>>;
  /** Injectable: a test renderer has no `history`. */
  replaceUrl?: (url: string) => void;
  /** OB-77: off inside the Settings overlay, whose header carries the title beside its ×. */
  title?: boolean;
}) {
  // OB-81: inside the app the nav controller owns the address, so a section change updates
  // the Settings entry itself (replace, not push: sections are tabs inside one screen, and
  // Back closes Settings instead of walking through every tab). Bare in a test, the injected
  // writer does the same job.
  const nav = useNav();
  const { mode, isAdvanced, setMode } = useUiMode();
  const available = useMemo(
    () =>
      SETTINGS_SECTIONS.filter(
        (s) => sections[s.id] !== undefined && sections[s.id] !== null,
      ),
    [sections],
  );
  const shown = useMemo(
    () => available.filter((s) => isAdvanced || !s.advancedOnly),
    [available, isAdvanced],
  );
  const fallback = shown[0]?.id ?? available[0]?.id ?? "bots";
  const [section, setSection] = useState<SettingsSection>(() => {
    const fromHash =
      typeof window === "undefined"
        ? undefined
        : settingsSectionFromHash(window.location.hash);
    return fromHash && available.some((s) => s.id === fromHash)
      ? fromHash
      : fallback;
  });
  useEffect(() => {
    const follow = () => {
      const next = settingsSectionFromHash(window.location.hash);
      if (next && available.some((s) => s.id === next)) setSection(next);
    };
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, [available]);
  useEffect(() => {
    // OB-81: a restored entry (`popstate`) names its section in the state too, so following
    // it does not depend on a `hashchange` the browser may not send for a same-page entry.
    if (nav?.state.overlay !== "settings") return;
    const named = nav.state.section;
    if (named === undefined) return;
    if (available.some((s) => s.id === named)) {
      if (section !== named) setSection(named as SettingsSection);
      return;
    }
    // A section this user cannot see (an old link, a member's `#settings/brains`): draw the
    // first one there is and correct the entry, so a refresh lands on what is shown.
    const first = shown[0]?.id ?? available[0]?.id;
    if (first === undefined) return;
    if (section !== first) setSection(first);
    nav.replace({ overlay: "settings", section: first });
  }, [nav, section, shown, available]);
  const writeSection = (id: SettingsSection) => {
    if (nav) {
      nav.replace({ overlay: "settings", section: id });
      return;
    }
    try {
      replaceUrl(`#settings/${id}`);
    } catch {
      // No history to write to; the section still opens.
    }
  };
  useEffect(() => {
    // OB-44: an old `#devices`/`#registry` link is a Settings section now, so the address is
    // rewritten to the canonical `#settings/devices` once the section is on screen. OB-81:
    // through the nav controller the typed state is rewritten with it, or a push made from
    // this entry would write the old address again.
    if (typeof window === "undefined") return;
    const from = settingsSectionFromHash(window.location.hash);
    if (from === undefined) return;
    if (!available.some((s) => s.id === from)) return;
    if (window.location.hash === `#settings/${from}`) return;
    if (nav) nav.replace({ overlay: "settings", section: from });
    else {
      try {
        replaceUrl(`#settings/${from}`);
      } catch {
        // An opaque origin keeps the old fragment; the section still opens.
      }
    }
  }, [nav, replaceUrl, available]);
  const open = (id: SettingsSection) => {
    setSection(id);
    writeSection(id);
  };
  const current =
    available.find((s) => s.id === section) ?? shown[0] ?? available[0];
  const labelOf = (s: (typeof SETTINGS_SECTIONS)[number]) =>
    isAdvanced ? s.label : (s.basicLabel ?? s.label);
  const blurbOf = (s: (typeof SETTINGS_SECTIONS)[number]) =>
    isAdvanced ? s.blurb : (s.basicBlurb ?? s.blurb);
  return (
    <div className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        {title ? <h1 className="text-xl font-semibold">Settings</h1> : <span />}
        <fieldset
          aria-label="Settings mode"
          className="inline-flex rounded-card border border-border bg-surface p-0.5 text-xs"
        >
          <button
            type="button"
            aria-pressed={mode === "basic"}
            onClick={() => setMode("basic")}
            className={`min-h-9 rounded-card px-3 py-1 font-medium ${
              mode === "basic"
                ? "bg-accent text-accent-fg"
                : "text-muted hover:text-fg"
            }`}
          >
            Basic
          </button>
          <button
            type="button"
            aria-pressed={mode === "advanced"}
            onClick={() => setMode("advanced")}
            className={`min-h-9 rounded-card px-3 py-1 font-medium ${
              mode === "advanced"
                ? "bg-accent text-accent-fg"
                : "text-muted hover:text-fg"
            }`}
          >
            Advanced
          </button>
        </fieldset>
      </div>
      <div className="flex min-w-0 flex-col rounded-card border border-border md:flex-row">
        <nav
          aria-label="Settings sections"
          className="flex shrink-0 snap-x flex-row flex-nowrap gap-1 overflow-x-auto rounded-t-card border-b border-border bg-surface p-2 md:w-48 md:flex-col md:overflow-x-visible md:rounded-tr-none md:rounded-l-card md:border-r md:border-b-0"
        >
          {shown.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-current={current?.id === s.id ? "page" : undefined}
              onClick={() => open(s.id)}
              className={`flex min-h-11 shrink-0 snap-start items-center gap-2 whitespace-nowrap rounded-card px-3 py-2 text-left text-sm ${current?.id === s.id ? "bg-accent text-accent-fg" : "hover:bg-surface-2"}`}
            >
              <span aria-hidden="true">{s.icon}</span>
              {labelOf(s)}
            </button>
          ))}
        </nav>
        {current ? (
          <section
            aria-label={labelOf(current)}
            className="flex min-w-0 flex-1 flex-col gap-8 p-4"
          >
            {current.advancedOnly && !isAdvanced ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-surface-2 px-3 py-2 text-xs text-muted">
                <span>This is an Advanced setting, hidden in Basic mode.</span>
                <button
                  type="button"
                  onClick={() => setMode("advanced")}
                  className="font-medium text-accent underline"
                >
                  Switch to Advanced
                </button>
              </div>
            ) : null}
            <p className="text-sm text-muted">{blurbOf(current)}</p>
            {sections[current.id]}
          </section>
        ) : null}
      </div>
    </div>
  );
}
