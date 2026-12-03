import type { ReactNode } from "react";
import { TABS, type Tab } from "./tabs";

/** What to say when there is no usable Hub yet. The token-in-query case is a warning. */
const HUB_NOTICE = {
  "token-in-query":
    "This page was opened with a token in the query string. That is written to server logs, browser history and Referer headers, so the token has already leaked: it has not been used, and it should be rotated. Open the URL with #token=… instead — a fragment is never sent anywhere.",
  "bad-origin":
    "This page cannot work out the Hub's address. Use http:// on localhost, or https:// anywhere else; a plain ws:// connection off loopback is refused rather than sending a token in the clear.",
  "no-token":
    "No Hub token for this tab yet. Open the URL once with #token=… (a fragment, so it is never sent to a server); the app keeps it for this tab only.",
} as const;

/** Why the app has no Hub to talk to. */
export type HubNoticeReason = keyof typeof HUB_NOTICE;

/**
 * OB-44: Devices and Registry are Settings sections now. Their old screens (`#devices`,
 * `#registry`, a stored tab) open Settings, and `SettingsPage` reads the section from the
 * fragment.
 */
export function screenTab(tab: Tab | undefined): Tab {
  return tab === "devices" || tab === "registry"
    ? "settings"
    : (tab ?? "chats");
}

/**
 * The heading-and-sentence pair a tab shows when there is no Hub to talk to: the tab's
 * own name, so the person knows where they asked to go, and the one reason the app has
 * for having nothing to show.
 */
export function hubNoticeFor(reason: HubNoticeReason, next: Tab): ReactNode {
  return (
    <>
      <h1 className="text-xl font-semibold">
        {TABS.find((t) => t.id === next)?.label ?? "Chats"}
      </h1>
      <p className="mt-2 text-muted">{HUB_NOTICE[reason]}</p>
    </>
  );
}

/**
 * OB-44: Settings is where the account lives, so a token-only tab (no signed-in session)
 * says so instead of drawing a shell around nothing.
 */
export function SettingsNeedsAccount() {
  return (
    <>
      <h1 className="text-xl font-semibold">Settings</h1>
      <p className="mt-2 text-muted">
        Settings belongs to a signed-in account. Open this Hub in a browser
        signed in to your account to manage it.
      </p>
    </>
  );
}
