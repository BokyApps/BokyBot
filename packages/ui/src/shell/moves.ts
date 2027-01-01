import type { SettingsSection } from "../settings/SettingsPage.tsx";
import { screenTab } from "./hub-notice.tsx";
import type { NavController, NavScreen } from "./nav-history.ts";
import type { Tab } from "./tabs";

/**
 * OB-81: the app's own moves, as closures over the one nav controller. `App` calls these
 * from its bar, panes and dialogs; they live here (RF-17) so the push/replace rules they
 * encode — a meaningful move pushes, a correction replaces — are one file's to keep.
 */
export interface ShellMoves {
  /**
   * OB-44/OB-81: a screen from the bar. Chats forgets the open chat (the list comes back);
   * any other screen keeps it behind the pane, so Back and Forward restore it.
   */
  show: (next: Tab) => void;
  /**
   * OB-44/OB-81: the app's own Back buttons (a pane's "‹ Chats", the chat header's back, the
   * drawer's "Back to bots") do what the device's Back does: leave for the previous state,
   * not stack a second list behind the one already in history. On the page's first entry
   * there is nothing to go back to, so the list is pushed instead.
   */
  backToChats: () => void;
  /**
   * OB-77/OB-81: Settings opens over the screen that was showing. Its own entry means ×,
   * Escape, the backdrop and Back all close it the same way and land on that screen again.
   * Pass a `section` to jump straight to that Settings section (e.g. `"advanced"`).
   */
  openSettings: (section?: SettingsSection) => void;
  /** ×, Escape, the backdrop and Back: the one way Settings closes, so no dead entry stays. */
  closeSettings: () => void;
  /**
   * Mobile overhaul: a tap on the phone's bottom tab bar. Another tab is `show`; the tab
   * already on screen pops to its root (the task list, the wiki tree, the Settings index).
   */
  tabTap: (tab: Tab, active: Tab) => void;
}

/** The moves for one nav controller. A plain function: it holds no state of its own. */
export function shellMoves(nav: NavController): ShellMoves {
  const openSettings = (section?: SettingsSection) => {
    if (nav.state.overlay === "settings") {
      if (section !== undefined && nav.state.section !== section) {
        nav.replace({ overlay: "settings", section });
      }
      return;
    }
    nav.push({ overlay: "settings", section });
  };

  const show = (next: Tab) => {
    const target = screenTab(next);
    if (target === "settings") {
      openSettings();
      return;
    }
    if (target === "chats") {
      nav.push({
        screen: "chats",
        botId: undefined,
        conversationId: undefined,
        overlay: undefined,
        page: undefined,
      });
      return;
    }
    nav.push({
      screen: target as NavScreen,
      overlay: undefined,
      page: undefined,
    });
  };

  const backToChats = () => {
    const list = {
      screen: "chats" as const,
      botId: undefined,
      conversationId: undefined,
      overlay: undefined,
      page: undefined,
    };
    // The drawer is a cover over the chat: choosing the bot list from it replaces the
    // cover's entry rather than stacking a second, identical list beneath it.
    if (nav.state.overlay === "chats") {
      nav.replace(list);
      return;
    }
    if (nav.back()) return;
    nav.push(list);
  };

  const closeSettings = () => {
    nav.closeOverlay();
  };

  const tabTap = (tab: Tab, active: Tab) => {
    if (tab !== active) {
      // From Settings to the screen already behind it: closing is the move, not a push.
      const chatOpen =
        nav.state.conversationId !== undefined || nav.state.botId !== undefined;
      if (
        active === "settings" &&
        screenTab(tab) === nav.state.screen &&
        !(tab === "chats" && chatOpen)
      ) {
        closeSettings();
        return;
      }
      show(tab);
      return;
    }
    if (tab === "tasks" && nav.state.taskId !== undefined) {
      nav.push({ taskId: undefined });
      return;
    }
    if (tab === "wiki" && nav.state.page !== undefined) {
      nav.push({ page: undefined });
      return;
    }
    if (tab === "settings" && nav.state.section !== undefined) {
      nav.push({ overlay: "settings", section: undefined });
      return;
    }
    if (
      tab === "chats" &&
      (nav.state.conversationId !== undefined ||
        nav.state.botId !== undefined ||
        nav.state.overlay !== undefined)
    ) {
      show("chats");
    }
  };

  return { show, backToChats, openSettings, closeSettings, tabTap };
}
