/**
 * OB-08b: Settings, laid out as prototype (A) that Sarel picked (2026-11-04): sections down
 * the side (across the top on a phone), and only that section's panels beside them, instead
 * of one long page of every panel. The panels are the working ones; this only arranges them.
 *
 * The open section is in the fragment (`#settings/brains`), so a refresh or a shared link
 * lands on it, and old `#settings/brains` links keep working.
 */
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useNav } from "../shell/nav-history.ts";

export type SettingsSection =
  | "bots"
  | "brains"
  | "connectors"
  | "memory"
  | "devices"
  | "registry"
  | "vault"
  | "people"
  | "advanced";

export const SETTINGS_SECTIONS: readonly {
  id: SettingsSection;
  label: string;
  icon: string;
  blurb: string;
}[] = [
  {
    id: "bots",
    label: "Bots",
    icon: "🤖",
    blurb: "Who your bots are and what they think with. Tap one to change it.",
  },
  {
    id: "brains",
    label: "Brains",
    icon: "🧠",
    blurb:
      "What your bots think with: subscriptions and API keys, and what they can make.",
  },
  {
    id: "connectors",
    label: "Connectors",
    icon: "🔌",
    blurb:
      "Mail, calendars and apps your bots can use, saved in your Secret Vault.",
  },
  {
    id: "memory",
    label: "Memory",
    icon: "📚",
    blurb: "What your bots remember about you and about working with you.",
  },
  {
    id: "devices",
    label: "Devices",
    icon: "🖥",
    blurb: "Where your bots can act.",
  },
  {
    id: "registry",
    label: "Registry",
    icon: "🧩",
    blurb:
      "Skills and instructions your bots can install from the signed index.",
  },
  {
    id: "vault",
    label: "Secret Vault",
    icon: "🔐",
    blurb:
      "API keys, logins, passkeys and cards your bots can use without ever seeing them.",
  },
  {
    id: "people",
    label: "You & people",
    icon: "👤",
    blurb:
      "Your sign-in, this browser's notifications, and who else uses this Hub.",
  },
  {
    id: "advanced",
    label: "Advanced",
    icon: "🧩",
    blurb: "Features you can switch on and skills your bots drafted.",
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
  const shown = useMemo(
    () =>
      SETTINGS_SECTIONS.filter(
        (s) => sections[s.id] !== undefined && sections[s.id] !== null,
      ),
    [sections],
  );
  const fallback = shown[0]?.id ?? "bots";
  const [section, setSection] = useState<SettingsSection>(() => {
    const fromHash =
      typeof window === "undefined"
        ? undefined
        : settingsSectionFromHash(window.location.hash);
    return fromHash && shown.some((s) => s.id === fromHash)
      ? fromHash
      : fallback;
  });
  useEffect(() => {
    const follow = () => {
      const next = settingsSectionFromHash(window.location.hash);
      if (next) setSection(next);
    };
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  useEffect(() => {
    // OB-81: a restored entry (`popstate`) names its section in the state too, so following
    // it does not depend on a `hashchange` the browser may not send for a same-page entry.
    if (nav?.state.overlay !== "settings") return;
    const named = nav.state.section;
    if (named === undefined) return;
    if (shown.some((s) => s.id === named)) {
      if (section !== named) setSection(named as SettingsSection);
      return;
    }
    // A section this user cannot see (an old link, a member's `#settings/brains`): draw the
    // first one there is and correct the entry, so a refresh lands on what is shown.
    const first = shown[0]?.id;
    if (first === undefined) return;
    if (section !== first) setSection(first);
    nav.replace({ overlay: "settings", section: first });
  }, [nav, section, shown]);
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
    if (!shown.some((s) => s.id === from)) return;
    if (window.location.hash === `#settings/${from}`) return;
    if (nav) nav.replace({ overlay: "settings", section: from });
    else {
      try {
        replaceUrl(`#settings/${from}`);
      } catch {
        // An opaque origin keeps the old fragment; the section still opens.
      }
    }
  }, [nav, replaceUrl, shown]);
  const open = (id: SettingsSection) => {
    setSection(id);
    writeSection(id);
  };
  const current = shown.find((s) => s.id === section) ?? shown[0];
  return (
    <div className="min-w-0">
      {title ? <h1 className="mb-3 text-xl font-semibold">Settings</h1> : null}
      <div className="flex min-w-0 flex-col rounded-card border border-border md:flex-row">
        <nav
          aria-label="Settings sections"
          className="flex shrink-0 flex-row flex-wrap gap-1 rounded-t-card border-b border-border bg-surface p-2 md:w-48 md:flex-col md:rounded-tr-none md:rounded-l-card md:border-r md:border-b-0"
        >
          {shown.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-current={current?.id === s.id ? "page" : undefined}
              onClick={() => open(s.id)}
              className={`flex min-h-11 items-center gap-2 rounded-card px-3 py-2 text-left text-sm ${current?.id === s.id ? "bg-accent text-accent-fg" : "hover:bg-surface-2"}`}
            >
              <span aria-hidden="true">{s.icon}</span>
              {s.label}
            </button>
          ))}
        </nav>
        {current ? (
          <section
            aria-label={current.label}
            className="flex min-w-0 flex-1 flex-col gap-8 p-4"
          >
            <p className="text-sm text-muted">{current.blurb}</p>
            {sections[current.id]}
          </section>
        ) : null}
      </div>
    </div>
  );
}
