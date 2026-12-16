import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createStore, type HubClient, initialState } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { DEFAULT_UI_PREFERENCES, type UiPreferences } from "@bokybot/protocol";
import {
  resetThemeStateForTests,
  useHubThemeSync,
  useTheme,
} from "../theme.ts";
import { THEME_CATALOG } from "../themes/catalog.ts";
import { ThemeControl } from "./ThemeControl.tsx";

withDom();

function clearThemeStorage(): void {
  window.localStorage.removeItem("boky.theme");
  window.localStorage.removeItem("boky.scheme");
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-scheme");
  for (const m of document.head.querySelectorAll('meta[name="theme-color"]')) {
    m.remove();
  }
  delete (window as unknown as { BokyAndroid?: unknown }).BokyAndroid;
  resetThemeStateForTests();
}

beforeEach(() => {
  clearThemeStorage();
});

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  clearThemeStorage();
});

describe("ThemeControl visual swatch picker & live preview", () => {
  test("renders Light/Dark/System + all 11 color schemes with zero SVG and zero inline styles (CSP-safe)", () => {
    const view = rtl.render(<ThemeControl />);
    const q = rtl.within(view.container);

    // Appearance mode segmented control
    for (const label of ["Light", "Dark", "System"]) {
      expect(q.getByRole("button", { name: label })).toBeTruthy();
    }

    // Radiogroup with all 11 schemes
    const group = q.getByRole("radiogroup", { name: "Color scheme" });
    const radios = rtl.within(group).getAllByRole("radio");
    expect(radios.length).toBe(THEME_CATALOG.length);
    expect(radios.length).toBe(11);

    // Default starts checked
    expect((radios[0] as HTMLInputElement | undefined)?.checked).toBe(true);
    expect((radios[1] as HTMLInputElement | undefined)?.checked).toBe(false);

    // Zero inline <svg> (INV-21) and zero inline style attributes (strict CSP style-src 'self')
    expect(view.container.querySelectorAll("svg").length).toBe(0);
    expect(view.container.querySelectorAll("[style]").length).toBe(0);
  });

  test("clicking a scheme applies it immediately, updates localStorage, <meta name=theme-color>, and posts to BokyAndroid", async () => {
    const posted: string[] = [];
    (
      window as unknown as {
        BokyAndroid?: { postMessage: (msg: string) => void };
      }
    ).BokyAndroid = {
      postMessage: (msg) => posted.push(msg),
    };

    const view = rtl.render(<ThemeControl />);
    const q = rtl.within(view.container);

    // Switch to Dark mode first
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Dark" }));
    });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(window.localStorage.getItem("boky.theme")).toBe("dark");

    // Click Catppuccin
    const catppuccinCard = view.container.querySelector(
      '[data-scheme-option="catppuccin"]',
    ) as HTMLLabelElement;
    expect(catppuccinCard).toBeTruthy();
    const catppuccinInput = catppuccinCard.querySelector(
      'input[type="radio"]',
    ) as HTMLInputElement;
    await rtl.act(async () => {
      rtl.fireEvent.click(catppuccinInput);
    });

    expect(catppuccinInput.checked).toBe(true);
    expect(document.documentElement.getAttribute("data-scheme")).toBe(
      "catppuccin",
    );
    expect(window.localStorage.getItem("boky.scheme")).toBe("catppuccin");

    // Dynamic <meta name="theme-color"> matches Catppuccin Mocha bg (#1e1e2e)
    const meta = document.head.querySelector('meta[name="theme-color"]');
    expect(meta?.getAttribute("content")).toBe("#1e1e2e");
    expect(meta?.hasAttribute("media")).toBe(false);

    // BokyAndroid bridge received theme.changed with exact bg, surface, and isDark
    const last = JSON.parse(posted[posted.length - 1] ?? "{}");
    expect(last).toEqual({
      type: "theme.changed",
      bg: "#1e1e2e",
      surface: "#181825",
      isDark: true,
    });
  });

  test("dark-only schemes note their dark palette while preserving the user's saved Light mode", async () => {
    const view = rtl.render(<ThemeControl />);
    const q = rtl.within(view.container);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Light" }));
    });
    const draculaCard = view.container.querySelector(
      '[data-scheme-option="dracula"] input[type="radio"]',
    ) as HTMLInputElement;
    await rtl.act(async () => {
      rtl.fireEvent.click(draculaCard);
    });

    expect(q.getByRole("note").textContent).toContain(
      "Dracula uses its dark palette",
    );
    expect(window.localStorage.getItem("boky.theme")).toBe("light");
    expect(
      document.head
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute("content"),
    ).toBe("#282a36");

    // Switching back to Gruvbox restores Light mode cleanly
    const gruvboxCard = view.container.querySelector(
      '[data-scheme-option="gruvbox"] input[type="radio"]',
    ) as HTMLInputElement;
    await rtl.act(async () => {
      rtl.fireEvent.click(gruvboxCard);
    });
    expect(q.queryByRole("note")).toBeNull();
    expect(
      document.head
        .querySelector('meta[name="theme-color"]')
        ?.getAttribute("content"),
    ).toBe("#fbf1c7");
  });

  test("keyboard arrows and Home/End navigate the radiogroup cleanly", async () => {
    const view = rtl.render(<ThemeControl />);
    const radios = rtl.within(view.container).getAllByRole("radio");

    const r0 = radios[0] as HTMLInputElement;
    const r1 = radios[1] as HTMLInputElement;
    const r10 = radios[10] as HTMLInputElement;
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(r0, { key: "ArrowRight" });
    });
    expect(document.documentElement.getAttribute("data-scheme")).toBe(
      "catppuccin",
    );
    expect(r1.checked).toBe(true);

    await rtl.act(async () => {
      rtl.fireEvent.keyDown(r1, { key: "End" });
    });
    expect(document.documentElement.getAttribute("data-scheme")).toBe(
      "monokai",
    );

    await rtl.act(async () => {
      rtl.fireEvent.keyDown(r10, { key: "Home" });
    });
    expect(document.documentElement.hasAttribute("data-scheme")).toBe(false);
  });

  test("useHubThemeSync persists debounced updates and applies live remote user.preferences.changed", async () => {
    const store = createStore(initialState);
    const saved: Array<Partial<UiPreferences>> = [];
    const client = {
      store,
      connection: { state: "live" },
      subscribeConnection: () => () => {},
      userPreferencesGet: async () => ({
        preferences: {
          themeScheme: "nord" as const,
          themeMode: "dark" as const,
        },
      }),
      userPreferencesSet: async (patch: Partial<UiPreferences>) => {
        saved.push(patch);
        const prefs: UiPreferences = {
          ...DEFAULT_UI_PREFERENCES,
          themeScheme: patch.themeScheme ?? "nord",
          themeMode: patch.themeMode ?? "dark",
        };
        store.setUiPreferences(prefs);
        return { preferences: prefs };
      },
    } as unknown as HubClient;

    function Harness() {
      useHubThemeSync(client);
      const { scheme, mode } = useTheme();
      return (
        <div>
          <span data-testid="state">{`${scheme}:${mode}`}</span>
          <ThemeControl />
        </div>
      );
    }

    const view = rtl.render(<Harness />);
    // Initial Hub reconciliation loads Nord / Dark
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(rtl.within(view.container).getByTestId("state").textContent).toBe(
      "nord:dark",
    );

    // Local click debounces and saves to Hub
    const everforestCard = view.container.querySelector(
      '[data-scheme-option="everforest"] input[type="radio"]',
    ) as HTMLInputElement;
    await rtl.act(async () => {
      rtl.fireEvent.click(everforestCard);
    });
    expect(rtl.within(view.container).getByTestId("state").textContent).toBe(
      "everforest:dark",
    );
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(saved).toEqual([{ themeScheme: "everforest", themeMode: "dark" }]);

    // Remote change from another device updates immediately via store event
    await rtl.act(async () => {
      store.applyEvents([
        {
          seq: 1,
          ts: Date.now(),
          type: "user.preferences.changed",
          data: {
            preferences: {
              ...DEFAULT_UI_PREFERENCES,
              themeScheme: "rose-pine",
              themeMode: "light",
            },
          },
        },
      ]);
    });
    expect(rtl.within(view.container).getByTestId("state").textContent).toBe(
      "rose-pine:light",
    );
    expect(document.documentElement.getAttribute("data-scheme")).toBe(
      "rose-pine",
    );
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });
});
