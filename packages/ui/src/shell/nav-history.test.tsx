/**
 * OB-81: the address bar's controller. The pure part (the state a URL names, the state a patch
 * makes) is tested directly; the hook runs against a fake browser whose history the test can
 * inspect and walk, so a pushed entry, a replaced correction and a restored pop are all
 * observable without a real browser.
 */
import { describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { StrictMode, useState } from "react";
import {
  initialNavState,
  isNavState,
  leaveSettingsForChats,
  MAX_LAYER_KEY,
  MAX_LAYERS,
  mergeNav,
  NavContext,
  type NavController,
  type NavEnv,
  type NavState,
  navFromHash,
  navUrl,
  sameNav,
  useNavHistory,
} from "./nav-history.ts";
import { useBackDismiss } from "./nav-layer.ts";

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
  private asyncBack: boolean;
  private listeners = new Map<
    string,
    Set<(event: { state?: unknown }) => void>
  >();
  history: NavEnv["history"];

  constructor(options: { asyncBack?: boolean } = {}) {
    this.asyncBack = options.asyncBack ?? false;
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
        win.backs += 1;
        if (win.asyncBack) {
          setTimeout(() => {
            win.go(-1);
          }, 0);
        } else {
          win.go(-1);
        }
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

async function flushTimers(): Promise<void> {
  await rtl.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

describe("stacked overlay layers & async traversal lock", () => {
  test("1. openLayer pushes a layer off-URL and go(-1) closes it", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    const urlBefore = env.location.hash;

    rtl.act(() => controller().openLayer({ kind: "needs_you" }));
    expect(env.pushes).toBe(1);
    expect(env.location.hash).toBe(urlBefore);
    expect(controller().topLayer).toEqual({ kind: "needs_you" });
    expect(controller().state.layers).toEqual([{ kind: "needs_you" }]);
    expect(controller().state.index).toBe(1);

    rtl.act(() => env.go(-1));
    expect(controller().topLayer).toBeUndefined();
    expect(controller().state.layers).toBeUndefined();
    expect(controller().state.conversationId).toBe("cnv_1");
    expect(controller().state.index).toBe(0);
    view.unmount();
  });

  test("2. 5x replaceTopLayer (and split-tab openLayer switches) still close in 1 go(-1)", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    rtl.act(() => controller().openLayer({ kind: "needs_you" }));
    const pushesAfterOpen = env.pushes;

    rtl.act(() => controller().replaceTopLayer({ kind: "supervision" }));
    rtl.act(() => controller().replaceTopLayer({ kind: "worktree_diff" }));
    rtl.act(() => controller().replaceTopLayer({ kind: "needs_you" }));
    rtl.act(() => controller().openLayer({ kind: "supervision" }));
    rtl.act(() => controller().replaceTopLayer({ kind: "worktree_diff" }));

    expect(env.pushes).toBe(pushesAfterOpen);
    expect(env.entries).toHaveLength(2);
    expect(controller().topLayer).toEqual({ kind: "worktree_diff" });

    rtl.act(() => env.go(-1));
    expect(controller().topLayer).toBeUndefined();
    expect(controller().state.layers).toBeUndefined();
    expect(controller().state.index).toBe(0);
    view.unmount();
  });

  test("3. closeLayer pops via back() at index >= 1, replaces at index 0, and removes below-top in place", () => {
    // At index >= 1
    const env1 = new FakeBrowser();
    const h1 = harness(env1, state({ conversationId: "cnv_1" }));
    rtl.act(() => h1.controller().openLayer({ kind: "trace", key: "run_1" }));
    rtl.act(() => {
      expect(h1.controller().closeLayer("trace", "run_1")).toBe(true);
    });
    expect(env1.backs).toBe(1);
    expect(h1.controller().topLayer).toBeUndefined();
    expect(h1.controller().state.index).toBe(0);
    // Absent layer is a no-op
    rtl.act(() => {
      expect(h1.controller().closeLayer("trace")).toBe(false);
    });
    expect(env1.backs).toBe(1);
    h1.view.unmount();

    // At index === 0
    const env0 = new FakeBrowser();
    const h0 = harness(
      env0,
      state({
        conversationId: "cnv_1",
        layers: [{ kind: "dialog", key: "reauth" }],
        index: 0,
      }),
    );
    rtl.act(() => {
      expect(h0.controller().closeLayer("dialog", "reauth")).toBe(false);
    });
    expect(env0.backs).toBe(0);
    expect(env0.entries).toHaveLength(1);
    expect(h0.controller().topLayer).toBeUndefined();
    h0.view.unmount();

    // Below top: removes in place without traversal
    const envBelow = new FakeBrowser();
    const hBelow = harness(envBelow, state({ conversationId: "cnv_1" }));
    rtl.act(() => hBelow.controller().openLayer({ kind: "needs_you" }));
    rtl.act(() =>
      hBelow.controller().openLayer({ kind: "dialog", key: "reauth" }),
    );
    const backsBefore = envBelow.backs;
    rtl.act(() => {
      expect(hBelow.controller().closeLayer("needs_you")).toBe(false);
    });
    expect(envBelow.backs).toBe(backsBefore);
    expect(hBelow.controller().state.layers).toEqual([
      { kind: "dialog", key: "reauth" },
    ]);
    hBelow.view.unmount();
  });

  test("4. async closeLayer + immediate push race queues push until popstate finishes", async () => {
    const env = new FakeBrowser({ asyncBack: true });
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    rtl.act(() => controller().openLayer({ kind: "needs_you" }));
    expect(env.entries).toHaveLength(2);
    expect(controller().state.index).toBe(1);

    // Close drawer (async back) and immediately push a new screen before popstate fires.
    rtl.act(() => {
      expect(controller().closeLayer("needs_you")).toBe(true);
      controller().push({ screen: "tasks", overlay: undefined });
    });
    // Back has been requested, push has not yet clobbered the drawer entry.
    expect(env.backs).toBe(1);

    await flushTimers();
    expect(controller().state.screen).toBe("tasks");
    expect(controller().state.layers).toBeUndefined();
    expect(controller().state.index).toBe(1);
    expect(env.entries).toHaveLength(2);

    // One Back from tasks returns cleanly to cnv_1, never reopening needs_you.
    rtl.act(() => env.go(-1));
    expect(controller().state.screen).toBe("chats");
    expect(controller().state.conversationId).toBe("cnv_1");
    expect(controller().state.layers).toBeUndefined();
    view.unmount();
  });

  test("5. double closeLayer / rapid double back dedupes to a single history.back()", async () => {
    const env = new FakeBrowser({ asyncBack: true });
    const { view, controller } = harness(env, state({ botId: "bot_1" }));
    rtl.act(() => controller().push({ botId: "bot_2" }));
    rtl.act(() => controller().openLayer({ kind: "needs_you" }));
    expect(controller().state.index).toBe(2);

    rtl.act(() => {
      expect(controller().closeLayer("needs_you")).toBe(true);
      // Rapid second click / Escape while popstate is still pending.
      controller().closeLayer("needs_you");
      expect(controller().back()).toBe(true);
    });
    expect(env.backs).toBe(1);

    await flushTimers();
    // Only the drawer was popped — bot_2 is still open, NOT bot_1!
    expect(env.backs).toBe(1);
    expect(controller().state.botId).toBe("bot_2");
    expect(controller().state.layers).toBeUndefined();
    expect(controller().state.index).toBe(1);
    view.unmount();
  });

  test("6. push drops stacked layers by default, while replace preserves them", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    rtl.act(() => controller().openLayer({ kind: "needs_you" }));
    expect(controller().state.layers).toEqual([{ kind: "needs_you" }]);

    // replace preserves layers unless explicitly cleared
    rtl.act(() => controller().replace({ botId: "bot_1" }));
    expect(controller().state.layers).toEqual([{ kind: "needs_you" }]);

    // push drops layers automatically
    rtl.act(() => controller().push({ overlay: "settings", section: "vault" }));
    expect(controller().state.overlay).toBe("settings");
    expect(controller().state.section).toBe("vault");
    expect(controller().state.layers).toBeUndefined();

    // replace fallback in closeOverlay at index 0 also clears layers
    const env0 = new FakeBrowser();
    const h0 = harness(
      env0,
      state({
        overlay: "settings",
        layers: [{ kind: "dialog", key: "vault-confirm" }],
        index: 0,
      }),
    );
    rtl.act(() => {
      expect(h0.controller().closeOverlay()).toBe(false);
    });
    expect(h0.controller().state.overlay).toBeUndefined();
    expect(h0.controller().state.layers).toBeUndefined();
    h0.view.unmount();
    view.unmount();
  });

  test("7. consumeLayer with push replaces chooser entry directly (0 traversals)", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    rtl.act(() => controller().openLayer({ kind: "palette" }));
    expect(env.entries).toHaveLength(2);

    rtl.act(() => {
      controller().consumeLayer("palette", () => {
        controller().push({
          screen: "wiki",
          overlay: undefined,
          page: undefined,
        });
      });
    });

    expect(env.backs).toBe(0);
    expect(env.entries).toHaveLength(2);
    expect(controller().state.screen).toBe("wiki");
    expect(controller().state.layers).toBeUndefined();
    expect(controller().state.index).toBe(1);

    // Back returns directly to cnv_1 and never reopens the Command Palette.
    rtl.act(() => env.go(-1));
    expect(controller().state.screen).toBe("chats");
    expect(controller().state.conversationId).toBe("cnv_1");
    expect(controller().state.layers).toBeUndefined();
    view.unmount();
  });

  test("8. consumeLayer with openLayer replaces palette with the new layer (0 traversals)", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    rtl.act(() => controller().openLayer({ kind: "palette" }));
    expect(env.entries).toHaveLength(2);

    rtl.act(() => {
      controller().consumeLayer("palette", () => {
        controller().openLayer({ kind: "needs_you" });
      });
    });

    expect(env.backs).toBe(0);
    expect(env.entries).toHaveLength(2);
    expect(controller().state.layers).toEqual([{ kind: "needs_you" }]);
    expect(controller().state.index).toBe(1);

    // One Back closes Needs You and lands on cnv_1 (never reopens palette).
    rtl.act(() => env.go(-1));
    expect(controller().state.layers).toBeUndefined();
    expect(controller().state.conversationId).toBe("cnv_1");
    view.unmount();
  });

  test("9. consumeLayer with no-op closes the chooser cleanly", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    rtl.act(() => controller().openLayer({ kind: "palette" }));
    expect(controller().topLayer).toEqual({ kind: "palette" });

    let ran = false;
    rtl.act(() => {
      controller().consumeLayer("palette", () => {
        ran = true;
      });
    });

    expect(ran).toBe(true);
    expect(env.backs).toBe(1);
    expect(controller().topLayer).toBeUndefined();
    expect(controller().state.index).toBe(0);
    view.unmount();
  });

  test("10. layer over overlay: 'settings' takes 2 Backs (dialog then Settings)", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    rtl.act(() => controller().push({ overlay: "settings", section: "vault" }));
    rtl.act(() =>
      controller().openLayer({ kind: "dialog", key: "vault-purge" }),
    );
    expect(controller().state.overlay).toBe("settings");
    expect(controller().topLayer).toEqual({
      kind: "dialog",
      key: "vault-purge",
    });

    // 1st Back closes only the nested dialog
    rtl.act(() => env.go(-1));
    expect(controller().topLayer).toBeUndefined();
    expect(controller().state.overlay).toBe("settings");
    expect(controller().state.section).toBe("vault");

    // 2nd Back closes Settings and lands on cnv_1
    rtl.act(() => env.go(-1));
    expect(controller().state.overlay).toBeUndefined();
    expect(controller().state.conversationId).toBe("cnv_1");
    view.unmount();
  });

  test("11. isNavState validates layers and stays backward-compatible with old states", () => {
    // Old state without `layers`
    expect(isNavState({ v: 1, screen: "chats", index: 0 })).toBe(true);
    // Valid layers
    expect(
      isNavState({
        v: 1,
        screen: "chats",
        index: 1,
        layers: [{ kind: "needs_you" }, { kind: "dialog", key: "reauth" }],
      }),
    ).toBe(true);
    // Exact upper bounds (MAX_LAYERS entries, MAX_LAYER_KEY chars)
    expect(
      isNavState({
        v: 1,
        screen: "chats",
        index: 1,
        layers: Array.from({ length: MAX_LAYERS }, (_, i) => ({
          kind: "dialog",
          key: `${"k".repeat(MAX_LAYER_KEY - 1)}${i}`,
        })),
      }),
    ).toBe(true);
    // Too many layers (> 8)
    expect(
      isNavState({
        v: 1,
        screen: "chats",
        index: 1,
        layers: Array.from({ length: MAX_LAYERS + 1 }, () => ({
          kind: "dialog",
        })),
      }),
    ).toBe(false);
    // Unknown kind
    expect(
      isNavState({
        v: 1,
        screen: "chats",
        index: 1,
        layers: [{ kind: "unknown" }],
      }),
    ).toBe(false);
    // Key too long (> 200 chars)
    expect(
      isNavState({
        v: 1,
        screen: "chats",
        index: 1,
        layers: [{ kind: "dialog", key: "x".repeat(MAX_LAYER_KEY + 1) }],
      }),
    ).toBe(false);
    // Non-string key or non-array layers
    expect(
      isNavState({
        v: 1,
        screen: "chats",
        index: 1,
        layers: [{ kind: "dialog", key: 42 }],
      }),
    ).toBe(false);
    expect(
      isNavState({
        v: 1,
        screen: "chats",
        index: 1,
        layers: "palette",
      }),
    ).toBe(false);
  });

  test("12. refresh adopts durable stacked layers without adding a new history entry and strips transient dialog/palette/takeover layers", () => {
    const env = new FakeBrowser();
    const first = harness(env, state({ conversationId: "cnv_1" }));
    rtl.act(() => first.controller().openLayer({ kind: "needs_you" }));
    rtl.act(() =>
      first.controller().openLayer({ kind: "trace", key: "run_1" }),
    );
    rtl.act(() => first.controller().openLayer({ kind: "palette" }));
    rtl.act(() =>
      first.controller().openLayer({ kind: "takeover", key: "hlp_1" }),
    );
    rtl.act(() =>
      first.controller().openLayer({ kind: "dialog", key: "reauth" }),
    );
    expect(env.entries).toHaveLength(6);
    first.view.unmount();

    const again = harness(env, state());
    expect(env.pushes).toBe(5);
    expect(env.entries).toHaveLength(6);
    // Durable layers survive refresh; transient dialog, palette, and takeover layers are stripped on load.
    expect(again.controller().state.layers).toEqual([
      { kind: "needs_you" },
      { kind: "trace", key: "run_1" },
    ]);
    expect(again.controller().state.index).toBe(5);
    again.view.unmount();
  });

  test("13. sameNav distinguishes layers even when screen and URL hash are identical", () => {
    const a = state({ conversationId: "cnv_1" });
    const b = state({
      conversationId: "cnv_1",
      layers: [{ kind: "needs_you" }],
    });
    const c = state({
      conversationId: "cnv_1",
      layers: [{ kind: "supervision" }],
    });
    const d = state({
      conversationId: "cnv_1",
      layers: [{ kind: "trace", key: "run_1" }],
    });
    const e = state({
      conversationId: "cnv_1",
      layers: [{ kind: "trace", key: "run_2" }],
    });
    expect(navUrl(a)).toBe(navUrl(b));
    expect(sameNav(a, b)).toBe(false);
    expect(sameNav(b, c)).toBe(false);
    expect(sameNav(d, e)).toBe(false);
    expect(sameNav(d, { ...d, index: 9 })).toBe(true);
  });

  test("MEDIUM 6a: rapid double closeOverlay triggers only 1 traversal even over stacked overlay entries", async () => {
    const env = new FakeBrowser({ asyncBack: true });
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    // Simulate phone Settings index (index 1) -> Settings Vault detail (index 2).
    rtl.act(() => controller().push({ overlay: "settings" }));
    rtl.act(() => controller().push({ overlay: "settings", section: "vault" }));
    expect(controller().state.index).toBe(2);

    rtl.act(() => {
      expect(controller().closeOverlay()).toBe(true);
      // Rapid second click on the same close button before popstate resolves.
      expect(controller().closeOverlay()).toBe(false);
    });
    expect(env.backs).toBe(1);

    await flushTimers();
    // Only 1 traversal occurred: Settings index (index 1) stays open, NOT closed twice.
    expect(env.backs).toBe(1);
    expect(controller().state.overlay).toBe("settings");
    expect(controller().state.section).toBeUndefined();
    expect(controller().state.index).toBe(1);
    view.unmount();
  });

  test("MEDIUM 6b: stale queued consumeLayer('palette', run) is discarded after palette closes", async () => {
    const env = new FakeBrowser({ asyncBack: true });
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    rtl.act(() => controller().openLayer({ kind: "palette" }));
    expect(controller().state.index).toBe(1);

    let ran = false;
    rtl.act(() => {
      // Back starts closing palette asynchronously; a late click queues consumeLayer.
      expect(controller().closeLayer("palette")).toBe(true);
      controller().consumeLayer("palette", () => {
        ran = true;
        controller().push({ screen: "wiki", overlay: undefined });
      });
    });

    await flushTimers();
    // Palette was already closed by popstate -> stale queued command MUST NOT run.
    expect(ran).toBe(false);
    expect(controller().state.screen).toBe("chats");
    expect(controller().state.conversationId).toBe("cnv_1");
    expect(controller().state.layers).toBeUndefined();
    expect(controller().state.index).toBe(0);
    view.unmount();
  });

  test("MEDIUM 7a: consumeLayer collapses identical destinations and closes drawers without resurrection", () => {
    // 1) Selecting already-open Needs You from palette collapses back to index 1 (no duplicate).
    const env1 = new FakeBrowser();
    const h1 = harness(env1, state({ conversationId: "cnv_1" }));
    rtl.act(() => h1.controller().openLayer({ kind: "needs_you" }));
    rtl.act(() => h1.controller().openLayer({ kind: "palette" }));
    expect(h1.controller().state.index).toBe(2);

    rtl.act(() => {
      h1.controller().consumeLayer("palette", () => {
        h1.controller().openLayer({ kind: "needs_you" });
      });
    });
    expect(h1.controller().state.layers).toEqual([{ kind: "needs_you" }]);
    expect(h1.controller().state.index).toBe(1);
    // One Back closes Needs You directly (zero dead duplicate entry).
    rtl.act(() => env1.go(-1));
    expect(h1.controller().state.layers).toBeUndefined();
    expect(h1.controller().state.index).toBe(0);
    h1.view.unmount();

    // 2) Selecting the already-open chat via push from palette collapses back to index 0.
    const env2 = new FakeBrowser();
    const h2 = harness(env2, state({ conversationId: "cnv_1" }));
    rtl.act(() => h2.controller().openLayer({ kind: "palette" }));
    rtl.act(() => {
      h2.controller().consumeLayer("palette", () => {
        h2.controller().push({
          screen: "chats",
          conversationId: "cnv_1",
          overlay: undefined,
        });
      });
    });
    expect(h2.controller().state.index).toBe(0);
    expect(h2.controller().state.layers).toBeUndefined();
    h2.view.unmount();

    // 3) Closing an open drawer from palette closes BOTH palette and drawer (never resurrects drawer).
    const env3 = new FakeBrowser();
    const h3 = harness(env3, state({ conversationId: "cnv_1" }));
    rtl.act(() => h3.controller().openLayer({ kind: "needs_you" }));
    rtl.act(() => h3.controller().openLayer({ kind: "palette" }));
    rtl.act(() => {
      h3.controller().consumeLayer("palette", () => {
        h3.controller().closeLayer("needs_you");
      });
    });
    expect(h3.controller().state.layers).toBeUndefined();
    expect(h3.controller().topLayer).toBeUndefined();
    h3.view.unmount();
  });

  test("MEDIUM 7b: restore() adopts the browser entry's index even when sameNav is true", () => {
    const env = new FakeBrowser();
    const { view, controller } = harness(
      env,
      state({ conversationId: "cnv_1" }),
    );
    // Manually seed a second history entry with the same visual NavState but index: 1.
    env.history.pushState(
      state({ conversationId: "cnv_1", index: 1 }),
      "",
      navUrl(state({ conversationId: "cnv_1" })),
    );
    expect(controller().state.index).toBe(0);

    // Pop back to index 0, then forward to index 1: controller must adopt index 1, then index 0.
    rtl.act(() => env.go(-1));
    expect(controller().state.index).toBe(0);
    rtl.act(() => env.go(1));
    expect(controller().state.index).toBe(1);
    rtl.act(() => env.go(-1));
    expect(controller().state.index).toBe(0);
    view.unmount();
  });

  test("MEDIUM 8a: useBackDismiss handles React StrictMode double-mount without popping or dismissing", async () => {
    const env = new FakeBrowser({ asyncBack: true });
    const seen: { controller?: NavController; dismissed: number } = {
      dismissed: 0,
    };

    function DialogChild({
      open,
      onClose,
    }: {
      open: boolean;
      onClose: () => void;
    }) {
      useBackDismiss(open, onClose, "strict-dialog");
      return open ? <div role="dialog">Strict Dialog</div> : null;
    }

    function StrictHarness() {
      const controller = useNavHistory(state({ conversationId: "cnv_1" }), env);
      seen.controller = controller;
      const [open, setOpen] = useState(true);
      return (
        <NavContext.Provider value={controller}>
          <DialogChild
            open={open}
            onClose={() => {
              seen.dismissed += 1;
              setOpen(false);
            }}
          />
        </NavContext.Provider>
      );
    }

    const view = rtl.render(
      <StrictMode>
        <StrictHarness />
      </StrictMode>,
    );
    await flushTimers();

    // StrictMode mount -> cleanup -> remount must leave 1 entry, 0 backs, 0 false dismissals.
    expect(env.pushes).toBe(1);
    expect(env.backs).toBe(0);
    expect(seen.dismissed).toBe(0);
    expect(view.getByRole("dialog")).toBeTruthy();
    expect(seen.controller?.state.layers).toEqual([
      { kind: "dialog", key: "strict-dialog" },
    ]);

    // Real Back dismisses the dialog once cleanly.
    rtl.act(() => env.go(-1));
    await flushTimers();
    expect(seen.dismissed).toBe(1);
    expect(view.queryByRole("dialog")).toBeNull();
    expect(seen.controller?.state.layers).toBeUndefined();
    view.unmount();
  });

  test("MEDIUM 8b: Back then Forward on a closed useBackDismiss dialog strips the orphaned dialog layer", async () => {
    const env = new FakeBrowser();
    const seen: { controller?: NavController; setOpen?: (v: boolean) => void } =
      {};

    function DialogChild({
      open,
      onClose,
    }: {
      open: boolean;
      onClose: () => void;
    }) {
      useBackDismiss(open, onClose, "ephemeral-dialog");
      return open ? <div role="dialog">Ephemeral</div> : null;
    }

    function Harness() {
      const controller = useNavHistory(state({ conversationId: "cnv_1" }), env);
      seen.controller = controller;
      const [open, setOpen] = useState(false);
      seen.setOpen = setOpen;
      return (
        <NavContext.Provider value={controller}>
          <DialogChild open={open} onClose={() => setOpen(false)} />
        </NavContext.Provider>
      );
    }

    const view = rtl.render(<Harness />);
    await rtl.act(async () => {
      seen.setOpen?.(true);
    });
    expect(view.getByRole("dialog")).toBeTruthy();
    expect(seen.controller?.state.layers).toEqual([
      { kind: "dialog", key: "ephemeral-dialog" },
    ]);

    // Back closes the dialog cleanly.
    await rtl.act(async () => {
      env.go(-1);
    });
    expect(view.queryByRole("dialog")).toBeNull();
    expect(seen.controller?.state.layers).toBeUndefined();

    // Forward onto the old dialog entry MUST strip the orphaned dialog layer (no ghost layer).
    await rtl.act(async () => {
      env.go(1);
    });
    expect(view.queryByRole("dialog")).toBeNull();
    expect(seen.controller?.state.layers).toBeUndefined();
    expect(seen.controller?.state.index).toBe(1);
    expect((env.history.state as NavState).layers).toBeUndefined();
    view.unmount();
  });
});
