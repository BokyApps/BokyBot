/**
 * OB-08b: Settings, laid out as prototype (A) that Sarel picked (2026-11-04): sections down
 * the side (an index on a phone), and only that section's panels beside them, instead
 * of one long page of every panel. The panels are the working ones; this only arranges them.
 *
 * The open section is in the fragment (`#settings/brains`), so a refresh or a shared link
 * lands on it, and old `#settings/brains` links keep working.
 */
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { PhoneControlsEntry } from "../android/PhoneControlsEntry.tsx";
import { useIsDesktop } from "../shared/ResizableColumn.tsx";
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
  | "account"
  | "users"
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
      "Your default approval mode, Approval brain, and each bot's access, folders, repositories, devices, and per-device approval modes.",
    basicBlurb:
      "What your assistants can reach and how much they ask before acting.",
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
    id: "account",
    label: "My account",
    icon: "👤",
    blurb: "Your profile, theme, sign-in, and notifications.",
  },
  {
    id: "users",
    label: "Users",
    icon: "👥",
    blurb:
      "Create accounts, issue temporary passphrases, and manage Hub users.",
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
  // "You & people" was renamed to "My account" (`#settings/account`).
  if (m && m[1] === "people") return "account";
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
  const nav = useNav();
  const desktop = useIsDesktop();
  const [drilled, setDrilled] = useState(
    () =>
      typeof window !== "undefined" &&
      settingsSectionFromHash(window.location.hash) !== undefined,
  );
  const atIndex =
    !desktop && (nav ? nav.state.section === undefined : !drilled);
  const enteredFromIndex = useRef(false);
  const backButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (atIndex) enteredFromIndex.current = false;
    else if (!desktop) backButton.current?.focus();
  }, [atIndex, desktop]);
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
      setDrilled(next !== undefined);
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
  const writeSection = (id: SettingsSection | undefined) => {
    if (nav) {
      const patch = { overlay: "settings" as const, section: id };
      if (atIndex && id !== undefined) {
        enteredFromIndex.current = true;
        nav.push(patch);
      } else nav.replace(patch);
      return;
    }
    setDrilled(id !== undefined);
    try {
      replaceUrl(id ? `#settings/${id}` : "#settings");
    } catch {
      // A sandbox may disallow history writes.
    }
  };
  const backToIndex = () => {
    if (enteredFromIndex.current && nav?.back()) return;
    writeSection(undefined);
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
  const modeToggle = (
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
          className={`min-h-11 md:min-h-9 rounded-card px-3 py-1 font-medium ${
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
          className={`min-h-11 md:min-h-9 rounded-card px-3 py-1 font-medium ${
            mode === "advanced"
              ? "bg-accent text-accent-fg"
              : "text-muted hover:text-fg"
          }`}
        >
          Advanced
        </button>
      </fieldset>
    </div>
  );
  const panel = current ? (
    <section
      aria-label={labelOf(current)}
      className="flex min-w-0 flex-1 flex-col gap-8 md:p-4"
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
  ) : null;

  if (atIndex) {
    return (
      <div className="min-w-0">
        {modeToggle}
        <PhoneControlsEntry />
        <nav
          aria-label="Settings sections"
          className="mt-3 rounded-card border border-border bg-surface"
        >
          <ul className="divide-y divide-border">
            {shown.map((s, i) => (
              <li key={s.id}>
                <button
                  type="button"
                  aria-label={labelOf(s)}
                  aria-describedby={`settings-description-${s.id}`}
                  className={`flex min-h-14 w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-surface-2 focus-visible:relative focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    i === 0 ? "rounded-t-[calc(var(--radius)-1px)]" : ""
                  } ${
                    i === shown.length - 1
                      ? "rounded-b-[calc(var(--radius)-1px)]"
                      : ""
                  }`}
                  onClick={() => open(s.id)}
                >
                  <span aria-hidden="true" className="w-6 text-center">
                    {s.icon}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium">
                      {labelOf(s)}
                    </span>
                    <span
                      id={`settings-description-${s.id}`}
                      className="block truncate text-xs text-muted"
                    >
                      {blurbOf(s)}
                    </span>
                  </span>
                  <span aria-hidden="true" className="text-xl text-muted">
                    ›
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    );
  }
  if (!desktop) {
    return (
      <div className="min-w-0">
        <div className="sticky -top-3 z-10 mb-3 flex items-center gap-3 border-b border-border bg-bg py-1">
          <button
            ref={backButton}
            type="button"
            aria-label="Back to Settings"
            className="min-h-11 shrink-0 rounded-card px-2 text-sm text-accent"
            onClick={backToIndex}
          >
            ‹ Settings
          </button>
          <h2 className="min-w-0 font-semibold">
            {current && labelOf(current)}
          </h2>
        </div>
        {panel}
      </div>
    );
  }
  return (
    <div className="min-w-0">
      {modeToggle}
      <div className="flex min-w-0 flex-col rounded-card border border-border md:flex-row">
        <nav
          aria-label="Settings sections"
          className="flex w-56 shrink-0 flex-col gap-1 rounded-l-card border-r border-border bg-surface p-2"
        >
          {shown.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-current={current?.id === s.id ? "page" : undefined}
              onClick={() => open(s.id)}
              className={`flex min-h-11 shrink-0 items-center gap-2 whitespace-nowrap rounded-card px-3 py-2 text-left text-sm ${current?.id === s.id ? "bg-accent text-accent-fg" : "hover:bg-surface-2"}`}
            >
              <span aria-hidden="true">{s.icon}</span>
              {labelOf(s)}
            </button>
          ))}
          <PhoneControlsEntry />
        </nav>
        {panel}
      </div>
    </div>
  );
}
