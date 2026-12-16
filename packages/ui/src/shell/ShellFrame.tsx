import type { ReactNode } from "react";
import { SettingsOverlay } from "../settings/SettingsOverlay.tsx";
import { BokyLogo } from "../shared/BokyLogo.tsx";
import { useIsDesktop } from "../shared/ResizableColumn.tsx";
import { SettingsNeedsAccount } from "./hub-notice.tsx";
import { usePowerUser } from "./power-user-context.tsx";
import type { Tab } from "./tabs";

/**
 * The app's one chrome (RF-17, out of `App`): exactly the viewport, clipped, with the
 * phone brand line, the tab's body, and Settings as a dialog over it.
 */
export function ShellFrame({
  tab,
  fills,
  off,
  body,
  splitPane,
  settingsOpen,
  settings,
  settingsFooter,
  hideBrandHeader = false,
  onCloseSettings,
}: {
  /** OB-44: the screen the bar is beside; a switched-off area's screen is not drawn. */
  tab: Tab;
  /** The chat screen fills the column (its message list scrolls, its composer stays put), so
   * it skips the padded, scrolling wrapper the other screens use. */
  fills: boolean;
  /** DF-65: the owner's switched-off areas have no screen: a link to one lands on the chats. */
  off: ReadonlySet<Tab>;
  body: ReactNode;
  /** Desktop (`lg+`) right-hand supervision / Needs You / worktree diff split pane. */
  splitPane?: ReactNode | undefined;
  /** OB-77: Settings is a dialog over the app. The chat below stays mounted (so closing
   * lands on the same conversation) but is inert while the dialog is up. */
  settingsOpen: boolean;
  /** What the Settings dialog shows: the account panel when signed in with a session (H-10). */
  settings?: ReactNode;
  /** Mobile overhaul: the phone tab bar under the Settings index (inside the dialog). */
  settingsFooter?: ReactNode | undefined;
  /**
   * Mobile overhaul: a phone conversation has its own header, so the brand line steps aside
   * and the chat gets the height. Desktop markup is unchanged (the line is `md:hidden`).
   */
  hideBrandHeader?: boolean;
  onCloseSettings: () => void;
}) {
  const powerUser = usePowerUser();
  const desktop = useIsDesktop();
  const brandHidden = hideBrandHeader && !desktop;
  return (
    // D-08: the shell is exactly the viewport and clips, so the page itself never scrolls; the
    // sidebar and the panes scroll inside it. A sidebar taller than a short window used to
    // stretch the document, and a wheel over it scrolled the page into empty space.
    // DF-14: `fixed inset-0`, not `h-dvh`. A fixed box is the containing block of its
    // absolutely positioned descendants (an `sr-only` label far down a long, scrolled pane), so
    // it clips them; they used to stretch the document, which then scrolled the tab bar
    // mid-screen over a blank void. It also tracks the window as a phone's address bar moves.
    // Mobile overhaul: landscape notches pad the sides; the Android shell's insets are 0.
    <div className="fixed inset-0 flex flex-col overflow-hidden bg-bg pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] text-fg">
      {/* `min-w-0`: a flex item is otherwise as wide as its widest unbreakable line, so a long
          bot name or title would widen the page (U-11). */}
      <main
        // OB-77: behind the Settings dialog nothing may be clicked, tabbed to or read.
        inert={settingsOpen}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        {/* A phone's brand line; the bar itself is the chat list under it. */}
        <header
          className={`${brandHidden ? "hidden" : "flex"} min-w-0 items-center gap-2 border-b border-border bg-surface px-3 py-1.5 pt-[max(0.375rem,env(safe-area-inset-top))] md:hidden`}
        >
          <BokyLogo className="size-7 shrink-0" />
          <span className="min-w-0 flex-1 truncate font-semibold">BokyBot</span>
          {powerUser ? (
            <div className="flex shrink-0 items-center gap-1">
              {powerUser.needsYouCount > 0 ? (
                <button
                  type="button"
                  onClick={powerUser.openNeedsYou}
                  aria-label={`Needs You (${powerUser.needsYouCount})`}
                  className="flex min-h-11 items-center whitespace-nowrap rounded-full px-1 text-xs font-medium text-amber-600 dark:text-amber-400"
                >
                  <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-1">
                    Needs You · {powerUser.needsYouCount}
                  </span>
                </button>
              ) : null}
              <button
                type="button"
                onClick={powerUser.openPalette}
                aria-label="Open command palette"
                className="flex min-h-11 min-w-11 items-center justify-center rounded-card text-muted hover:bg-surface-2 hover:text-fg"
              >
                <svg
                  aria-hidden="true"
                  className="size-5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                >
                  <circle cx="10" cy="10" r="7" />
                  <path d="m15 15 6 6" />
                </svg>
              </button>
            </div>
          ) : null}
        </header>
        <div className="flex min-h-0 min-w-0 flex-1 flex-row">
          <section
            className={
              fills
                ? "flex min-h-0 min-w-0 flex-1 flex-col"
                : "min-w-0 flex-1 overflow-y-auto p-4"
            }
          >
            {off.has(tab) ? null : body}
          </section>
          {splitPane}
        </div>
      </main>
      {settingsOpen ? (
        <SettingsOverlay onClose={onCloseSettings} footer={settingsFooter}>
          {/* A token-only tab has no account to show; the dialog says so (Sol, #440). */}
          {settings ?? <SettingsNeedsAccount />}
        </SettingsOverlay>
      ) : null}
    </div>
  );
}
