/**
 * Lightweight optional context linking the global `Cmd+K` Command Palette, "Needs You"
 * Inbox badge, and Desktop Split-Pane Supervision Drawer across `ShellFrame` and `ChatView`.
 *
 * Undefined when `<ChatView />` renders standalone in isolated component unit tests, so
 * existing static markup tests stay untouched.
 */
import { createContext, useContext } from "react";

export type SplitPaneTab = "supervision" | "needs_you" | "worktree_diff";

export interface PowerUserController {
  readonly paletteOpen: boolean;
  readonly splitOpen: boolean;
  readonly splitTab: SplitPaneTab;
  readonly needsYouCount: number;
  openPalette: () => void;
  closePalette: () => void;
  openNeedsYou: () => void;
  openSupervision: () => void;
  openWorktreeDiff: () => void;
  toggleSplitPane: () => void;
  closeSplitPane: () => void;
  setSplitTab: (tab: SplitPaneTab) => void;
}

export const PowerUserContext = createContext<PowerUserController | undefined>(
  undefined,
);

export function usePowerUser(): PowerUserController | undefined {
  return useContext(PowerUserContext);
}
