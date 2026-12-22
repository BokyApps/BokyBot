/**
 * Canonical window geometry (`arrangeWindow`) on Umbriel and Hyprland: idempotent toggles
 * driven by the compositor's own state, SEC-40 refusals before any IPC action.
 */
import { describe, expect, test } from "bun:test";
import { WaylandBackend } from "./wayland-backend.ts";

const OUTPUT = { width: 1734, height: 1084 };

/** An in-memory Umbriel: the toggles act on the active window, as the real IPC does. */
function fakeUmbriel(initial: {
  fullscreen?: boolean;
  maximized?: boolean;
  withVault?: boolean;
}) {
  const state = {
    active: "win-vault-not-yet" as string,
    fullscreen: initial.fullscreen === true,
    maximized: initial.maximized === true,
  };
  const actions: string[] = [];
  let now = 1_000;
  const geometry = () => {
    if (state.fullscreen)
      return { x: 0, y: 0, w: OUTPUT.width, h: OUTPUT.height };
    if (state.maximized) return { x: 0, y: 34, w: OUTPUT.width, h: 1050 };
    return { x: 100, y: 120, w: 900, h: 600 };
  };
  const backend = new WaylandBackend({
    connect: () => Promise.reject(new Error("no bus in this test")),
    env: { XDG_CURRENT_DESKTOP: "umbriel" },
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    umbrielQuery: async (cmd) => {
      if (cmd === "outputs") {
        return [
          {
            name: "eDP-1",
            enabled: true,
            focused: true,
            position: { x: 0, y: 0 },
            logical_size: OUTPUT,
          },
        ];
      }
      const g = geometry();
      const list: Record<string, unknown>[] = [
        {
          id: "win-app",
          app_id: "org.kde.krita",
          title: "Canvas",
          ...g,
          active: state.active === "win-app",
          visible: true,
          fullscreen: state.fullscreen,
        },
      ];
      if (initial.withVault === true) {
        list.push({
          id: "win-vault",
          app_id: "1password",
          title: "Vault",
          x: -3000,
          y: 44,
          w: 800,
          h: 600,
          active: false,
          visible: true,
        });
      }
      return list;
    },
    umbrielFocusWindow: async (id) => {
      actions.push(`focus:${id}`);
      state.active = id;
    },
    umbrielToggleWindow: async (action) => {
      actions.push(action);
      if (action === "window-toggle-fullscreen") {
        state.fullscreen = !state.fullscreen;
      } else {
        state.maximized = !state.maximized;
      }
    },
  });
  return { backend, actions, state };
}

describe("Umbriel arrangeWindow", () => {
  test("fullscreen toggles once, then is a no-op when already fullscreen", async () => {
    const u = fakeUmbriel({});
    const w = await u.backend.arrangeWindow("win-app", "fullscreen");
    expect(u.actions).toEqual(["focus:win-app", "window-toggle-fullscreen"]);
    expect(w).toMatchObject({
      id: "win-app",
      x: 0,
      y: 0,
      width: OUTPUT.width,
      height: OUTPUT.height,
      fullscreen: true,
    });

    u.actions.length = 0;
    await u.backend.arrangeWindow("win-app", "fullscreen");
    // Idempotent: focused again, never toggled back out of fullscreen.
    expect(u.actions).toEqual(["focus:win-app"]);
    expect(u.state.fullscreen).toBe(true);
  });

  test("maximize toggles only when the window does not already span its output", async () => {
    const u = fakeUmbriel({});
    const w = await u.backend.arrangeWindow("win-app", "maximize");
    expect(u.actions).toEqual(["focus:win-app", "window-toggle-maximize"]);
    expect(w).toMatchObject({ width: OUTPUT.width, height: 1050 });

    u.actions.length = 0;
    await u.backend.arrangeWindow("win-app", "maximize");
    expect(u.actions).toEqual(["focus:win-app"]);
    expect(u.state.maximized).toBe(true);
  });

  test("maximize from fullscreen leaves fullscreen first, and does not un-maximize", async () => {
    const u = fakeUmbriel({ fullscreen: true, maximized: true });
    const w = await u.backend.arrangeWindow("win-app", "maximize");
    expect(u.actions).toEqual(["focus:win-app", "window-toggle-fullscreen"]);
    expect(u.state).toMatchObject({ fullscreen: false, maximized: true });
    expect(w.fullscreen).toBe(false);
  });

  test("a protected target is refused before any IPC action", async () => {
    const u = fakeUmbriel({ withVault: true });
    await expect(
      u.backend.arrangeWindow("win-vault", "fullscreen"),
    ).rejects.toMatchObject({ code: "gui_protected_app" });
    expect(u.actions).toEqual([]);
  });
});

/** An in-memory Hyprland with the `fullscreen` internal-mode bitmask (>= 0.42). */
function fakeHyprland(initialMode: 0 | 1 | 2) {
  const state = { mode: initialMode as number, active: "" };
  const dispatched: string[] = [];
  let now = 1_000;
  const geometry = (): { at: [number, number]; size: [number, number] } => {
    if (state.mode === 2) return { at: [0, 0], size: [1920, 1080] };
    if (state.mode === 1) return { at: [0, 30], size: [1920, 1050] };
    return { at: [200, 200], size: [800, 600] };
  };
  const backend = new WaylandBackend({
    connect: () => Promise.reject(new Error("no bus in this test")),
    env: {
      XDG_CURRENT_DESKTOP: "Hyprland",
      HYPRLAND_INSTANCE_SIGNATURE: "sig-1",
    },
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    hyprlandQuery: async (cmd) => {
      if (cmd === "j/monitors") {
        return [
          {
            name: "DP-1",
            width: 1920,
            height: 1080,
            x: 0,
            y: 0,
            scale: 1,
            focused: true,
            activeWorkspace: { id: 1, name: "1" },
          },
        ];
      }
      if (cmd === "j/activewindow") return { address: state.active };
      return [
        {
          address: "0xabc123",
          class: "Alacritty",
          title: "Shell",
          ...geometry(),
          workspace: { id: 1, name: "1" },
          fullscreen: state.mode,
        },
      ];
    },
    hyprlandFocusWindow: async (addr) => {
      dispatched.push(`focuswindow ${addr}`);
      state.active = addr;
    },
    hyprlandFullscreen: async (mode) => {
      dispatched.push(`fullscreen ${mode}`);
      // Hyprland: `fullscreen 0` toggles real fullscreen, `fullscreen 1` toggles maximize.
      const bit = mode === 0 ? 2 : 1;
      state.mode = state.mode & bit ? 0 : bit;
    },
  });
  return { backend, dispatched, state };
}

describe("Hyprland arrangeWindow", () => {
  test("maximize dispatches `fullscreen 1` once and is idempotent", async () => {
    const h = fakeHyprland(0);
    const w = await h.backend.arrangeWindow("0xabc123", "maximize");
    expect(h.dispatched).toEqual(["focuswindow 0xabc123", "fullscreen 1"]);
    expect(w).toMatchObject({ width: 1920, height: 1050, fullscreen: false });
    h.dispatched.length = 0;
    await h.backend.arrangeWindow("0xabc123", "maximize");
    expect(h.dispatched).toEqual(["focuswindow 0xabc123"]);
  });

  test("fullscreen from maximized leaves maximize, then enters fullscreen", async () => {
    const h = fakeHyprland(1);
    const w = await h.backend.arrangeWindow("0xabc123", "fullscreen");
    expect(h.dispatched).toEqual([
      "focuswindow 0xabc123",
      "fullscreen 1",
      "fullscreen 0",
    ]);
    expect(h.state.mode).toBe(2);
    expect(w.fullscreen).toBe(true);
    h.dispatched.length = 0;
    await h.backend.arrangeWindow("0xabc123", "fullscreen");
    expect(h.dispatched).toEqual(["focuswindow 0xabc123"]);
  });

  test("maximize from fullscreen dispatches `fullscreen 0` and then maximizes", async () => {
    const h = fakeHyprland(2);
    await h.backend.arrangeWindow("0xabc123", "maximize");
    expect(h.dispatched).toEqual([
      "focuswindow 0xabc123",
      "fullscreen 0",
      "fullscreen 1",
    ]);
    expect(h.state.mode).toBe(1);
  });
});

describe("arrangeWindow elsewhere", () => {
  test("GNOME/KDE answer unsupported rather than guessing", async () => {
    const backend = new WaylandBackend({
      connect: () => Promise.reject(new Error("no bus in this test")),
      env: { XDG_CURRENT_DESKTOP: "GNOME" },
    });
    await expect(backend.arrangeWindow("w1", "maximize")).rejects.toMatchObject(
      { code: "unsupported" },
    );
  });
});
