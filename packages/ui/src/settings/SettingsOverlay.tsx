/**
 * OB-77: Settings is a dialog over the app, not a pane beside the bot bar. Sarel
 * (2026-11-14, with a screenshot of Settings beside the still-visible bot list and chats
 * column, crossed out): "Settings can open in a popover window that can be closed with a
 * little X in the corner."
 *
 * The app behind it stays mounted — closing lands back on the chat that was open — but it is
 * `inert` (so no click, tab or screen reader reaches it) and dimmed by the backdrop. On a
 * phone the same dialog fills the screen; the × takes the place the old "‹ Chats" back bar
 * had. A deep link (`#settings/brains`) and the Settings nav keep working because they are
 * still `SettingsPage`'s own fragment routing.
 */
import { type ReactNode, useEffect, useId, useRef } from "react";

/** Everything a Tab can land on inside the dialog; `dialog` itself is `tabIndex={-1}`. */
const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** What a person can reach with Tab: not a `display:none` control, and not a hidden input. */
const reachable = (element: HTMLElement): boolean => {
  if (element.tabIndex === -1) return false;
  const style = getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
};

/** A keyboard Tab from the last control comes back here, and Shift+Tab from the first. */
function wrapFocus(dialog: HTMLElement | null, event: KeyboardEvent): void {
  const focusable = dialog
    ? [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(reachable)
    : [];
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!first || !last || !dialog) {
    event.preventDefault();
    dialog?.focus();
    return;
  }
  const active = document.activeElement;
  const inside = active instanceof Node && dialog.contains(active);
  if (event.shiftKey && (active === first || !inside)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !inside)) {
    event.preventDefault();
    first.focus();
  }
}

export function SettingsOverlay({
  children,
  onClose,
  footer,
}: {
  /** The Settings page: `SettingsPage`, or the notice a token-only tab gets. */
  children: ReactNode;
  onClose: () => void;
  /**
   * Mobile overhaul: the phone tab bar on the Settings index. Inside the dialog box, after
   * the scrolling body, so the focus trap and `aria-modal` still cover it.
   */
  footer?: ReactNode | undefined;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  // The parent passes a fresh callback each render; the key listener below subscribes once.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // The button that opened Settings has focus before this mounts. Remember it before the
  // close button takes focus, and give it back when the dialog goes away.
  useEffect(() => {
    const opener = document.activeElement;
    close.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  // The app behind is a fixed shell, but a browser still lets the page under a fixed sheet
  // scroll on a phone. Lock it while the dialog is up.
  useEffect(() => {
    const body = document.body;
    const before = body.style.overflow;
    body.style.overflow = "hidden";
    return () => {
      body.style.overflow = before;
    };
  }, []);

  // Escape and the Tab trap listen on the document: Settings' panels move focus around, and
  // a click on a non-focusable corner can leave it on `body` with the dialog still open.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A panel inside Settings can open its own dialog (the vault's add form, a brain's
      // sign-in). Its Escape and Tab belong to it: only the topmost dialog reacts.
      const target = event.target;
      const owner =
        target instanceof Element
          ? target.closest('[role="dialog"], [role="alertdialog"]')
          : null;
      if (owner !== null && owner !== dialog.current) return;
      // Sol's review of #492: a nested dialog can open without taking focus (the vault's
      // confirmations did), so the target alone can't tell. While any other modal dialog
      // (ARIA or native `<dialog open>` like FolderPicker / ProfileCard) is up, its keys
      // are its own and Settings stays open.
      if (document.querySelector("dialog[open]") !== null) return;
      const nested = Array.from(
        document.querySelectorAll(
          '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
        ),
      ).some((d) => d !== dialog.current);
      if (nested) return;
      if (event.key === "Escape") {
        if (event.defaultPrevented) return;
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key === "Tab") wrapFocus(dialog.current, event);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="settings-overlay-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/50 md:p-8">
      {/* A tap outside the sheet closes it. `tabIndex={-1}`: the trap and the reader stay
          in the dialog, so this is a mouse convenience, not a second control. */}
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close"
        onClick={() => onCloseRef.current()}
        className="absolute inset-0 h-full w-full"
      />
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        className="settings-overlay-dialog relative flex h-full w-full max-w-[1200px] flex-col overflow-hidden bg-bg pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] text-fg shadow-xl md:h-[calc(100dvh-4rem)] md:rounded-card md:border md:border-border"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border bg-surface py-1 pt-[max(0.25rem,env(safe-area-inset-top))] pr-2 pl-4 md:pt-1">
          {/* The dialog's one visible title, beside its × (Sol's review of #492: one line,
              not an empty bar above a second heading). It also names the dialog when the
              content is the token-tab notice, which has no SettingsPage. */}
          <h2 id={headingId} className="text-lg font-semibold">
            Settings
          </h2>
          <button
            ref={close}
            type="button"
            onClick={() => onCloseRef.current()}
            aria-label="Close settings"
            title="Close settings"
            className="settings-overlay-close flex h-11 w-11 items-center justify-center rounded-card text-xl leading-none text-muted hover:bg-surface-2 hover:text-fg"
          >
            ×
          </button>
        </div>
        <div
          className={`min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain p-3 md:p-4 ${
            footer
              ? ""
              : "pb-[max(0.75rem,env(safe-area-inset-bottom))] md:pb-4"
          }`}
        >
          {children}
        </div>
        {footer}
      </div>
    </div>
  );
}
