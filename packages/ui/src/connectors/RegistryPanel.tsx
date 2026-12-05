/**
 * The registry's browse-and-install page (H-52), presentational by design: the container
 * in `App.tsx` fetches through the client SDK, so this renders from props and stays
 * testable with `renderToStaticMarkup`, like `DevicesView`.
 *
 * Everything an entry carries is project text from the signed index, but it is rendered
 * as text all the same (descriptions stay inert even if an index ever carries markup).
 */

import type { Bot, RegistryEntryView } from "@bokybot/protocol";

export interface RegistryPanelProps {
  entries: readonly RegistryEntryView[];
  /** The list is still loading. */
  loading: boolean;
  /** The entry an install is running for, if any. */
  installing?: string | undefined;
  /** The last install's outcome, announced as a status. */
  message?: string | undefined;
  /** The last failure, announced as an alert. Fixed text, never the entry's. */
  error?: string | undefined;
  /**
   * Called with the entry to install. Absent when the viewer may not install: a
   * token tab gets the sign-in note, a signed-in member the owner note.
   */
  onInstall?: ((entry: RegistryEntryView) => void) | undefined;
  /** Why there is no install button, when it is not the sign-in note. */
  note?: string | undefined;
  /** Bots for 1-click inline per-bot skill toggles on installed skills. */
  bots?: readonly Bot[] | undefined;
  /** Pending bot+skill key currently saving. */
  togglingBot?: string | undefined;
  /** Toggle an installed skill on or off for a bot. */
  onToggleBotSkill?:
    | ((bot: Bot, skillName: string, enabled: boolean) => void)
    | undefined;
}

const KIND_LABEL = { skill: "Skill", plugin: "Plugin" } as const;

function sourceLine(entry: RegistryEntryView): string {
  if (entry.source.kind === "bundled") return "Bundled with the Hub.";
  const hash =
    entry.hash === undefined
      ? "unpinned"
      : `pinned ${entry.hash.slice(0, 18)}…`;
  return `From ${entry.source.url} (${hash}).`;
}

export function RegistryPanel({
  entries,
  loading,
  installing,
  message,
  error,
  onInstall,
  note,
  bots,
  togglingBot,
  onToggleBotSkill,
}: RegistryPanelProps) {
  return (
    <>
      <h1 className="text-xl font-semibold">Registry</h1>
      <p className="mt-2 text-sm text-muted">
        A skill&apos;s words become instructions your bots read, so install only
        what you trust. Every entry below comes from the project&apos;s signed
        index, which this Hub verified when it started.
      </p>
      {loading ? (
        <p role="status" className="mt-3 text-sm">
          Loading the registry…
        </p>
      ) : entries.length === 0 ? (
        <p role="status" className="mt-3 text-sm">
          The registry is empty.
        </p>
      ) : (
        <ul className="mt-3 flex flex-col gap-3">
          {entries.map((entry) => (
            <li
              key={entry.name}
              className="rounded-card border border-border bg-surface p-3"
            >
              <div className="flex flex-wrap items-baseline gap-x-2">
                <strong>{entry.name}</strong>
                <span className="text-xs text-muted">
                  {KIND_LABEL[entry.kind]}
                  {entry.version !== undefined ? ` ${entry.version}` : ""}
                </span>
                {entry.installed ? (
                  <span className="text-xs text-ok">Installed</span>
                ) : null}
                {entry.updateAvailable ? (
                  <span className="text-xs text-accent">
                    Differs from the signed index
                  </span>
                ) : null}
              </div>
              <p className="mt-1 text-sm">{entry.description}</p>
              <p className="mt-1 text-xs text-muted">{sourceLine(entry)}</p>
              {entry.kind === "plugin" ? (
                <p className="mt-2 text-xs text-muted">
                  Plugins install with a future update; this lists what is
                  coming.
                </p>
              ) : entry.installed ? (
                bots && bots.length > 0 && onToggleBotSkill ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className="text-xs text-muted">Enabled on bots:</span>
                    {bots.map((bot) => {
                      const enabled = bot.skills.includes(entry.name);
                      const busy = togglingBot === `${bot.id}:${entry.name}`;
                      return (
                        <button
                          key={bot.id}
                          type="button"
                          aria-pressed={enabled}
                          disabled={togglingBot !== undefined}
                          onClick={() =>
                            onToggleBotSkill(bot, entry.name, !enabled)
                          }
                          className={`min-h-8 rounded-card border px-2.5 py-1 text-xs transition-colors disabled:opacity-60 ${
                            enabled
                              ? "border-accent bg-accent/15 text-fg font-medium"
                              : "border-border bg-bg text-muted hover:text-fg"
                          }`}
                        >
                          {busy ? `${bot.name}…` : bot.name}
                        </button>
                      );
                    })}
                  </div>
                ) : null
              ) : onInstall ? (
                <button
                  type="button"
                  onClick={() => onInstall(entry)}
                  disabled={installing !== undefined}
                  className="mt-2 min-h-11 rounded-card border border-border px-3 py-2 text-sm"
                >
                  {installing === entry.name ? "Installing…" : "Install"}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {!loading && entries.length > 0 && !onInstall ? (
        <p className="mt-3 text-sm text-muted">
          {note ?? "Sign in with a session to install entries."}
        </p>
      ) : null}
      {message ? (
        <p role="status" className="mt-3 text-sm">
          {message}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </>
  );
}
