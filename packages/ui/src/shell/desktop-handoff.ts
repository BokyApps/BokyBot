/**
 * RD-05: the desktop hand-off card's container — the cookie mint that opens the box, the
 * Done that ends the wait, and the tab watcher that treats the person closing the box's
 * tab as Done.
 *
 * The watchers are deliberately independent of the open chat (Sol, PR #524 round 1): a
 * hand-off opened from conversation A keeps being watched while the person reads
 * conversation B, and only its own end — its id leaving the *global* waiting set —
 * retires one. Reading the selected conversation's list here instead made the switch
 * itself retire A's watcher, so closing the tab never answered and A's card came back
 * asking again.
 */

import {
  type HubClient,
  NO_DESKTOP_HELPS,
  openDesktop,
  selectChatDesktopHelps,
  selectWaitingDesktopHelpIds,
  selectWaitingDesktopHelps,
} from "@bokybot/client";
import { useHubSelector } from "@bokybot/client/react";
import type { DesktopHelp } from "@bokybot/protocol";
import { useCallback, useEffect, useRef, useState } from "react";

/** Why a failed open or Done says so. The Hub's own error text may quote the run. */
const FINISH_FAILED = "Could not hand the desktop back. Try again in a moment.";

export interface DesktopHandoffs {
  /** The open conversation's waiting hand-offs, oldest first: the chat's cards. */
  readonly helps: readonly DesktopHelp[];
  /** Which hand-off's box this client opened, so its card shows Done. */
  readonly openedId: DesktopHelp["id"] | undefined;
  /** Which hand-off's open or Done is in flight. */
  readonly busyId: DesktopHelp["id"] | undefined;
  /** Why the last open or Done failed, already safe to show. */
  readonly error: { id: DesktopHelp["id"]; message: string } | undefined;
  /** Opens the box the help names, in its own tab, and starts watching that tab. */
  open(help: DesktopHelp): void;
  /** Answers the hand-off: Done (or the closed tab) hands the desktop back. */
  finish(help: DesktopHelp, outcome: "done" | "cancel"): void;
}

export function useDesktopHandoffs(
  client: HubClient,
  conversationId: string | null | undefined,
  options: {
    pollMs?: number;
    includeRoutedTasks?: boolean;
    fallbackBotId?: string | null | undefined;
  } = {},
): DesktopHandoffs {
  // The chat's cards are the open conversation's (plus routed tasks when enabled in
  // ChatTab); the watchers below are global across all waiting hand-offs.
  const includeRouted = options.includeRoutedTasks === true;
  const fallbackBotId = options.fallbackBotId;
  const helps = useHubSelector((s) =>
    includeRouted
      ? selectChatDesktopHelps(s, conversationId, fallbackBotId)
      : conversationId
        ? selectWaitingDesktopHelps(s, conversationId)
        : NO_DESKTOP_HELPS,
  );
  const [openedId, setOpenedId] = useState<DesktopHelp["id"]>();
  const [busyId, setBusyId] = useState<DesktopHelp["id"] | undefined>();
  const [error, setError] = useState<
    { id: DesktopHelp["id"]; message: string } | undefined
  >();
  /** The tab each hand-off opened, and the poll that watches it close. */
  const tabs = useRef(
    new Map<string, { tab: Window; poll: ReturnType<typeof setInterval> }>(),
  );
  const pollMs = options.pollMs ?? 1000;

  const finish = useCallback(
    async (help: DesktopHelp, outcome: "done" | "cancel") => {
      setBusyId(help.id);
      setError(undefined);
      try {
        await client.desktopHelpFinish(help.id, outcome);
        setOpenedId((current) => (current === help.id ? undefined : current));
      } catch {
        setError({ id: help.id, message: FINISH_FAILED });
      } finally {
        setBusyId((current) => (current === help.id ? undefined : current));
      }
    },
    [client],
  );

  const open = useCallback(
    async (help: DesktopHelp) => {
      setBusyId(help.id);
      setError(undefined);
      try {
        const { url } = await openDesktop({
          ...(help.deviceId !== undefined ? { deviceId: help.deviceId } : {}),
          boxId: help.boxId,
        });
        // No "noopener" here, unlike Devices' Open desktop: the handle is the point
        // (RD-05) — the watcher polls it and treats the tab closing as Done. The page it
        // opens is the Hub's own origin either way, so keeping the opener link exposes
        // nothing new.
        const tab = window.open(url, "_blank");
        if (!tab) throw new Error("the browser blocked the window");
        setOpenedId(help.id);
        const key = help.id as string;
        const poll = setInterval(() => {
          const watched = tabs.current.get(key);
          if (watched?.tab.closed) {
            clearInterval(watched.poll);
            tabs.current.delete(key);
            void finish(help, "done");
          }
        }, pollMs);
        tabs.current.set(key, { tab, poll });
      } catch (e) {
        setError({
          id: help.id,
          // `openDesktop` throws fixed sentences of our own; anything else stays generic.
          message:
            e instanceof Error && e.message.length <= 200
              ? e.message
              : "the desktop could not be opened",
        });
      } finally {
        setBusyId((current) => (current === help.id ? undefined : current));
      }
    },
    [finish, pollMs],
  );

  // A hand-off retires only when its id leaves the *global* waiting set: answered in
  // another tab, its ten minutes out, or its run ended. A conversation switch does not
  // end a hand-off, so it must not end a watcher either (PR #524 round 1).
  const waitingIds = useHubSelector(selectWaitingDesktopHelpIds);
  useEffect(() => {
    for (const [key, watched] of tabs.current) {
      if (!waitingIds.has(key)) {
        clearInterval(watched.poll);
        tabs.current.delete(key);
      }
    }
    if (openedId !== undefined && !waitingIds.has(openedId as string)) {
      setOpenedId(undefined);
    }
  }, [waitingIds, openedId]);
  // The app closing stops every poll; the Hub's own window ends the card regardless.
  useEffect(
    () => () => {
      for (const watched of tabs.current.values()) {
        clearInterval(watched.poll);
      }
      tabs.current.clear();
    },
    [],
  );

  return {
    helps,
    openedId,
    busyId,
    error,
    open: (help) => {
      void open(help);
    },
    finish: (help, outcome) => {
      void finish(help, outcome);
    },
  };
}
