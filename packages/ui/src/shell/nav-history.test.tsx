/**
 * OB-81: the address bar's controller. The pure part (the state a URL names, the state a patch
 * makes) is tested directly; the hook runs against a fake browser whose history the test can
 * inspect and walk, so a pushed entry, a replaced correction and a restored pop are all
 * observable without a real browser.
 */
import { describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  initialNavState,
  isNavState,
  leaveSettingsForChats,
  mergeNav,
  type NavController,
  type NavEnv,
  type NavState,
  navFromHash,
  navUrl,
  sameNav,
  useNavHistory,
} from "./nav-history.ts";

withDom();

function state(patch: Partial<NavState> = {}): NavState {
  return { v: 1, screen: "chats", index: 0, ...patch };
}

/** A browser in a variable: entries, a cursor, and the events a walk fires. */
class FakeBrowser implements NavEnv {
  entries: { state: unknown; url: string }[] = [{ state: null, url: "/" }];
  cursor = 0;
  pushes = 0;
  replaces = 0;
  backs = 0;
  private listeners = new Map<
    string,
    Set<(event: { state?: unknown }) => void>
  >();
  history: NavEnv["history"];

  constructor() {
    const win = this;
    this.history = {
      get state() {
        return win.entries[win.cursor]?.state ?? null;
      },
      pushState(next, _unused, url) {
        win.pushes += 1;
        win.entries.splice(win.cursor + 1);
        win.entries.push({
          state: next,
          url: String(url ?? win.entries[win.cursor]?.url ?? "/"),
        });
        win.cursor += 1;
      },
      replaceState(next, _unused, url) {
        win.replaces += 1;
        const at = win.entries[win.cursor];
        if (!at) return;
        at.state = next;
        if (url !== undefined && url !== null) at.url = String(url);
      },
      back() {
        win.go(-1);
      },
    };
  }

  get location(): { hash: string } {
    return { hash: this.hashAt(this.cursor) };
  }

  private hashAt(at: number): string {
    const url = this.entries[at]?.url ?? "/";
    return new URL(url, "http://localhost").hash;
  }

  /** A person typing a fragment in the address bar: the browser makes a new entry. */
  typeHash(hash: string): void {
    this.entries.splice(this.cursor + 1);
    this.entries.push({
      state: null,
      url: hash === "" ? "/" : `/${hash}`,
    });
    this.cursor += 1;
    this.dispatch("hashchange");
  }

  go(delta: number): void {
    const next = this.cursor + delta;
    if (next < 0 || next >= this.entries.length) return;
    const from = this.hashAt(this.cursor);
    this.cursor = next;
    this.dispatch("popstate");
    // A real browser fires hashchange only when the fragment actually changed.
    if (this.hashAt(next) !== from) this.dispatch("hashchange");
  }

  addEventListener(
    type: "popstate" | "hashchange",
    listener: (event: { state?: unknown }) => void,
  ): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(
    type: "popstate" | "hashchange",
    listener: (event: { state?: unknown }) => void,
  ): void {
    this.listeners.get(type)?.delete(listener);
  }

  private dispatch(type: "popstate" | "hashchange"): void {
    const event =
      type === "popstate"
        ? { state: this.entries[this.cursor]?.state ?? null }
        : {};
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

/** Renders the real hook against the fake browser and hands the controller back. */
function harness(env: FakeBrowser, initial: NavState) {
  const seen: { controller?: NavController } = {};
  function Probe() {
    const controller = useNavHistory(initial, env);
    seen.controller = controller;
    return <p data-testid="state">{JSON.stringify(controller.state)}</p>;
  }
  const view = rtl.render(<Probe />);
  const controller = () => {
    if (!seen.controller) throw new Error("no controller");
    return seen.controller;
  };
  return { view, controller };
}

describe("what a fragment names (OB-81)", () => {
  test("an old deep link reads as the screen it always meant", () => {
    expect(navFromHash("#chats&conversation=cnv_conv0001")).toEqual(
      state({ conversationId: "cnv_conv0001" }),
    );
    expect(navFromHash("#chats&bot=bot_boss0001")).toEqual(
      state({ botId: "bot_boss0001" }),
    );
    expect(navFromHash("#wiki&page=cars%2Fnotes")).toEqual(
      state({ screen: "wiki", page: "cars/notes" }),
    );
    expect(navFromHash("#routines")).toEqual(state({ screen: "routines" }));
    expect(navFromHash("#tasks")).toEqual(state({ screen: "tasks" }));
    expect(navFromHash("#tasks&task=tsk_task0001")).toEqual(
      state({ screen: "tasks", taskId: "tsk_task0001" }),
    );
    expect(navFromHash("#projects")).toEqual(state({ screen: "tasks" }));
    // The old Brains routes are Settings, not a screen of their own.
    expect(navFromHash("#runtimes")).toEqual(
      state({ overlay: "settings", section: "brains" }),
    );
    expect(navFromHash("#settings/safety")).toEqual(
      state({ overlay: "settings", section: "vault" }),
    );
    // A fragment the app does not know names nothing, so a pop to it changes nothing.
    expect(navFromHash("#token=abc123")).toBeUndefined();
    expect(navFromHash("")).toBeUndefined();
  });

  test("every state the app writes reads back the same from its URL", () => {
    for (const next of [
      state(),
      state({ botId: "bot_boss0001" }),
      state({ conversationId: "cnv_conv0001" }),
      state({ screen: "wiki" }),
      state({ screen: "wiki", page: "notes/car" }),
      state({ screen: "routines" }),
      state({ screen: "tasks" }),
      state({ screen: "tasks", taskId: "tsk_task0001" }),
      state({ overlay: "settings" }),
      state({ overlay: "settings", section: "devices" }),
    ]) {
      expect(navFromHash(navUrl(next))).toEqual(next);
    }
  });

  test("a state from another build is not ours", () => {
    expect(isNavState({ v: 2, screen: "chats", index: 0 })).toBe(false);
    expect(isNavState({ v: 1, screen: "elsewhere", index: 0 })).toBe(false);
    expect(isNavState({ v: 1, screen: "chats", index: -1 })).toBe(false);
    expect(isNavState({ v: 1, screen: "chats" })).toBe(false);
    expect(isNavState(null)).toBe(false);
    expect(isNavState(state())).toBe(true);
  });

  test("a patch clears a field only when it says so", () => {
    const base = state({
      botId: "bot_boss0001",
      conversationId: "cnv_conv0001",
    });
    expect(mergeNav(base, { botId: undefined })).toEqual(
      state({ conversationId: "cnv_conv0001" }),
    );
    expect(mergeNav(base, {})).toEqual(base);
    // The index is bookkeeping, not identity: two states a person cannot tell apart match.
    expect(sameNav(state({ index: 0 }), state({ index: 7 }))).toBe(true);
    expect(sameNav(state(), state({ page: "x" }))).toBe(false);
  });

  test("the props seed the first entry, and the address can name the overlay", () => {
    expect(
      initialNavState({
        initialTab: "chats",
        initialConversationId: "cnv_conv0001",
        hash: "",
      }),
    ).toEqual(state({ conversationId: "cnv_conv0001" }));
    expect(
      initialNavState({
        overlay: "chats",
        initialConversationId: "cnv_conv0001",
      }),
    ).toEqual(state({ conversationId: "cnv_conv0001", overlay: "chats" }));
    expect(initialNavState({ hash: "#settings/devices" })).toEqual(
      state({ overlay: "settings", section: "devices" }),
    );
    // OB-81: a chat link is the first entry's own state, not a push on an empty one.
    expect(
      initialNavState({ hash: "#chats&conversation=cnv_conv0001" }),
    ).toEqual(state({ conversationId: "cnv_conv0001" }));
    expect(initialNavState({ hash: "#chats&bot=bot_boss0001" })).toEqual(
      state({ botId: "bot_boss0001" }),
    );
    expect(initialNavState({ hash: "#tasks&task=tsk_task0001" })).toEqual(
      state({ screen: "tasks", taskId: "tsk_task0001" }),
    );
    expect(
      initialNavState({
        initialTab: "tasks",
        initialTaskId: "tsk_prop0001",
        hash: "#tasks&task=tsk_task0001",
      }),
    ).toEqual(state({ screen: "tasks", taskId: "tsk_prop0001" }));
    // An explicit prop (the visual proof) wins over the address.
    expect(
      initialNavState({
        hash: "#chats&conversation=cnv_conv0001",
        initialConversationId: "cnv_proof0001",
      }),
    ).toEqual(state({ conversationId: "cnv_proof0001" }));
  });
});

describe("the controller against a browser (OB-81)", () => {
  test("the first entry is replaced, never pushed, so Back leaves on the first press", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    expect(env.entries).toHaveLength(1);
    expect(env.pushes).toBe(0);
    expect(env.replaces).toBe(1);
    expect(env.history.state).toEqual(state({ conversationId: "cnv_1" }));
    expect(env.location.hash).toBe("#chats&conversation=cnv_1");
    expect(controller().state.index).toBe(0);
    view.unmount();
  });

  test("a move pushes one entry, and the same screen picked twice makes no dead step", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(env, state());
    rtl.act(() => controller().push({ botId: "bot_boss0001" }));
    expect(env.pushes).toBe(1);
    expect(env.entries).toHaveLength(2);
    expect(controller().state).toEqual(
      state({ botId: "bot_boss0001", index: 1 }),
    );
    expect(env.location.hash).toBe("#chats&bot=bot_boss0001");
    // Asking for the screen already showing is not a move.
    rtl.act(() => controller().push({ botId: "bot_boss0001" }));
    expect(env.pushes).toBe(1);
    expect(env.entries).toHaveLength(2);
    view.unmount();
  });

  test("Back restores the entry it lands on without pushing, and Forward re-applies", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(env, state());
    rtl.act(() => controller().push({ botId: "bot_boss0001" }));
    rtl.act(() => controller().push({ botId: "bot_research1" }));
    expect(env.pushes).toBe(2);

    rtl.act(() => env.go(-1));
    expect(controller().state).toEqual(
      state({ botId: "bot_boss0001", index: 1 }),
    );
    expect(env.pushes).toBe(2);
    expect(env.entries).toHaveLength(3);

    rtl.act(() => env.go(1));
    expect(controller().state).toEqual(
      state({ botId: "bot_research1", index: 2 }),
    );
    expect(env.pushes).toBe(2);
    view.unmount();
  });

  test("a pushed overlay closes with the × by going back, and Back closes it too", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    rtl.act(() => controller().push({ overlay: "lightbox" }));
    expect(env.entries).toHaveLength(2);

    rtl.act(() => {
      expect(controller().closeOverlay()).toBe(true);
    });
    // One entry, not two: the overlay's entry was left, not replaced by a dead one.
    expect(env.entries).toHaveLength(2);
    expect(controller().state).toEqual(state({ conversationId: "cnv_1" }));
    expect(controller().state.overlay).toBeUndefined();

    rtl.act(() => controller().push({ overlay: "more" }));
    rtl.act(() => env.go(-1));
    expect(controller().state.overlay).toBeUndefined();
    view.unmount();
  });

  test("Ask Boss from Settings → Capabilities comes back to that section on Back (OB-82)", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(env, state());
    rtl.act(() =>
      controller().push({ overlay: "settings", section: "capabilities" }),
    );
    // The move App.tsx's askBoss makes: Settings closes, the chats screen opens.
    rtl.act(() => leaveSettingsForChats(controller()));
    expect(controller().state.overlay).toBeUndefined();

    rtl.act(() => env.go(-1));
    expect(controller().state.overlay).toBe("settings");
    expect(controller().state.section).toBe("capabilities");
    view.unmount();
  });

  test("an overlay on the first entry closes by replacing it, not by leaving the page", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(env, state({ overlay: "settings" }));
    expect(env.pushes).toBe(0);
    rtl.act(() => {
      expect(controller().closeOverlay()).toBe(false);
    });
    // Nothing to go back to, so the entry is corrected in place.
    expect(env.backs).toBe(0);
    expect(env.entries).toHaveLength(1);
    expect(controller().state.overlay).toBeUndefined();
    expect(env.location.hash).toBe("#chats");
    view.unmount();
  });

  test("a refresh keeps the entry it was on, depth and all, without a new one", () => {
    const env = new FakeBrowser();
    const first = harness(env, state());
    rtl.act(() => first.controller().push({ conversationId: "cnv_1" }));
    rtl.act(() => first.controller().push({ overlay: "settings" }));
    expect(env.entries).toHaveLength(3);
    first.view.unmount();

    // A reload: the same window history, a new mount with no props of its own.
    const again = harness(env, state());
    expect(env.pushes).toBe(2);
    expect(again.controller().state).toEqual(
      state({ conversationId: "cnv_1", overlay: "settings", index: 2 }),
    );
    expect(env.entries).toHaveLength(3);
    again.view.unmount();
  });

  test("an old Brains fragment typed while the app is open replaces its entry, adding none", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(env, state());
    const before = env.entries.length;
    rtl.act(() => env.typeHash("#runtimes"));
    expect(env.pushes).toBe(0);
    expect(env.entries).toHaveLength(before + 1);
    // Canonicalised in place: the entry the browser made now says where the app is.
    expect(env.location.hash).toBe("#settings/brains");
    expect(controller().state.overlay).toBe("settings");
    expect(controller().state.section).toBe("brains");
    expect(controller().state.index).toBe(1);
    view.unmount();
  });
});
