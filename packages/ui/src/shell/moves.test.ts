import { describe, expect, test } from "bun:test";
import { shellMoves } from "./moves.ts";
import type {
  NavController,
  NavOverlay,
  NavPatch,
  NavScreen,
  NavState,
} from "./nav-history.ts";

/** A nav controller that records what was asked of it, so the rules are testable without a browser. */
interface RecordedNav extends NavController {
  pushed: NavPatch[];
  replaced: NavPatch[];
  /** How many times a close went through the overlay, the one way Settings closes. */
  closed: number;
}

/**
 * `back` answers a scripted value, so the "nothing to go back to" branch (OB-81: the
 * page's first entry) is reachable without a history.
 */
function fakeNav(
  overlay: NavOverlay | undefined = undefined,
  backReturns = false,
): RecordedNav {
  const nav = {
    state: {
      v: 1,
      screen: "chats" as NavScreen,
      index: 0,
      ...(overlay !== undefined ? { overlay } : {}),
    } satisfies NavState,
    topLayer: undefined,
    pushed: [] as NavPatch[],
    replaced: [] as NavPatch[],
    closed: 0,
    push: (patch: NavPatch) => {
      nav.pushed.push(patch);
    },
    replace: (patch: NavPatch) => {
      nav.replaced.push(patch);
    },
    back: () => backReturns,
    closeOverlay: () => {
      nav.closed += 1;
      return true;
    },
    openLayer: () => {},
    replaceTopLayer: () => {},
    closeLayer: () => false,
    consumeLayer: (_kind: unknown, run: () => void) => {
      run();
    },
  };
  return nav;
}

describe("shellMoves (OB-44/OB-81)", () => {
  test("a screen from the bar pushes it, and the chats forget the open chat", () => {
    const nav = fakeNav();
    shellMoves(nav).show("routines");
    expect(nav.pushed).toEqual([
      { screen: "routines", overlay: undefined, page: undefined },
    ]);
    shellMoves(nav).show("chats");
    expect(nav.pushed.at(-1)).toEqual({
      screen: "chats",
      botId: undefined,
      conversationId: undefined,
      overlay: undefined,
      page: undefined,
    });
  });

  test("the old Devices and Registry screens open Settings, not a screen of their own", () => {
    const nav = fakeNav();
    shellMoves(nav).show("devices");
    shellMoves(nav).show("registry");
    expect(nav.pushed).toEqual([
      { overlay: "settings", section: undefined },
      { overlay: "settings", section: undefined },
    ]);
  });

  test("opening Settings twice pushes one entry, and closing goes through the overlay", () => {
    const nav = fakeNav("settings");
    const moves = shellMoves(nav);
    moves.openSettings();
    expect(nav.pushed).toEqual([]);
    moves.closeSettings();
    expect(nav.closed).toBe(1);
  });

  test("openSettings can target a specific Settings section directly", () => {
    const nav = fakeNav();
    const moves = shellMoves(nav);
    moves.openSettings("advanced");
    expect(nav.pushed).toEqual([{ overlay: "settings", section: "advanced" }]);

    const alreadyOpen = fakeNav("settings");
    alreadyOpen.state = { ...alreadyOpen.state, section: "bots" };
    shellMoves(alreadyOpen).openSettings("advanced");
    expect(alreadyOpen.pushed).toEqual([]);
    expect(alreadyOpen.replaced).toEqual([
      { overlay: "settings", section: "advanced" },
    ]);
  });

  test("the app's own Back replaces a drawer entry instead of stacking a second list", () => {
    const nav = fakeNav("chats");
    shellMoves(nav).backToChats();
    expect(nav.pushed).toEqual([]);
    expect(nav.replaced).toEqual([
      {
        screen: "chats",
        botId: undefined,
        conversationId: undefined,
        overlay: undefined,
        page: undefined,
      },
    ]);
  });

  test("with nothing to go back to, the app's own Back pushes the list", () => {
    const nav = fakeNav(undefined, false);
    shellMoves(nav).backToChats();
    expect(nav.replaced).toEqual([]);
    expect(nav.pushed).toEqual([
      {
        screen: "chats",
        botId: undefined,
        conversationId: undefined,
        overlay: undefined,
        page: undefined,
      },
    ]);
  });

  test("with an entry to go back to, the app's own Back only goes back", () => {
    const nav = fakeNav(undefined, true);
    shellMoves(nav).backToChats();
    expect(nav.pushed).toEqual([]);
    expect(nav.replaced).toEqual([]);
  });
});

describe("tabTap: the phone's bottom tab bar (mobile overhaul)", () => {
  const navAt = (state: Partial<NavState>): RecordedNav => {
    const nav = fakeNav();
    nav.state = { ...nav.state, ...state };
    return nav;
  };

  test("another tab is a screen move", () => {
    const nav = navAt({ screen: "chats" });
    shellMoves(nav).tabTap("wiki", "chats");
    expect(nav.pushed).toEqual([
      { screen: "wiki", overlay: undefined, page: undefined },
    ]);
    const settings = navAt({ screen: "wiki" });
    shellMoves(settings).tabTap("settings", "wiki");
    expect(settings.pushed).toEqual([
      { overlay: "settings", section: undefined },
    ]);
  });

  test("the screen already behind Settings is reached by closing Settings", () => {
    const nav = navAt({ screen: "tasks", overlay: "settings" });
    shellMoves(nav).tabTap("tasks", "settings");
    expect(nav.closed).toBe(1);
    expect(nav.pushed).toEqual([]);
  });

  test("Chats from Settings over an open chat goes to the list, not back into the chat", () => {
    const nav = navAt({
      screen: "chats",
      overlay: "settings",
      conversationId: "cnv_1",
    });
    shellMoves(nav).tabTap("chats", "settings");
    expect(nav.closed).toBe(0);
    expect(nav.pushed.at(-1)).toMatchObject({
      screen: "chats",
      conversationId: undefined,
      overlay: undefined,
    });
  });

  test("re-tapping the active tab pops to its root", () => {
    const tasks = navAt({ screen: "tasks", taskId: "tsk_1" });
    shellMoves(tasks).tabTap("tasks", "tasks");
    expect(tasks.pushed).toEqual([{ taskId: undefined }]);

    const wiki = navAt({ screen: "wiki", page: "Home" });
    shellMoves(wiki).tabTap("wiki", "wiki");
    expect(wiki.pushed).toEqual([{ page: undefined }]);

    const settings = navAt({ overlay: "settings", section: "brains" });
    shellMoves(settings).tabTap("settings", "settings");
    expect(settings.pushed).toEqual([
      { overlay: "settings", section: undefined },
    ]);
  });

  test("re-tapping a tab already at its root does nothing", () => {
    for (const [tab, screen] of [
      ["tasks", "tasks"],
      ["wiki", "wiki"],
      ["chats", "chats"],
    ] as const) {
      const nav = navAt({ screen });
      shellMoves(nav).tabTap(tab, tab);
      expect(nav.pushed).toEqual([]);
      expect(nav.replaced).toEqual([]);
    }
    const settings = navAt({ overlay: "settings" });
    shellMoves(settings).tabTap("settings", "settings");
    expect(settings.pushed).toEqual([]);
  });
});
