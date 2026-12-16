/**
 * Settings › Voice & Dictation: every choice goes to the Hub as `user.preferences.set`
 * (session auth, no step-up), the card follows another device's change live, and a failed
 * save rolls back and says so.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createStore, type HubClient, initialState } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  DEFAULT_UI_PREFERENCES,
  mergeUiPreferences,
  type UiPreferences,
  type UiPreferencesPatch,
} from "@bokybot/protocol";
import {
  resetDictationPreferencesForTests,
  useDictationPreferences,
  useHubDictationSync,
} from "../chat/dictation-preferences.ts";
import {
  DictationSettings,
  normalizeVocabulary,
} from "./DictationSettings.tsx";

withDom();

function hub(options: { fail?: boolean } = {}) {
  const store = createStore(initialState);
  store.setUiPreferences({ ...DEFAULT_UI_PREFERENCES });
  const saved: UiPreferencesPatch[] = [];
  const client = {
    store,
    userPreferencesSet: async (patch: UiPreferencesPatch) => {
      saved.push(patch);
      if (options.fail) throw new Error("offline");
      const current = store.getState().uiPreferences ?? DEFAULT_UI_PREFERENCES;
      const next = mergeUiPreferences(current, patch);
      store.setUiPreferences(next);
      return { preferences: next };
    },
  } as unknown as HubClient;
  return { client, store, saved };
}

function Harness({ client }: { client: HubClient }) {
  useHubDictationSync(client);
  const prefs = useDictationPreferences();
  return (
    <div>
      <span data-testid="prefs">{JSON.stringify(prefs)}</span>
      <DictationSettings />
    </div>
  );
}

function renderCard(client: HubClient) {
  const view = rtl.render(<Harness client={client} />);
  const q = rtl.within(view.container);
  const prefs = () =>
    JSON.parse(q.getByTestId("prefs").textContent ?? "{}") as Pick<
      UiPreferences,
      | "dictationAutoSend"
      | "dictationLanguage"
      | "dictationVocabulary"
      | "dictationShortcut"
    >;
  return { view, q, prefs };
}

async function flush() {
  await rtl.act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => resetDictationPreferencesForTests());
afterEach(() => {
  rtl.cleanup();
  window.location.hash = "";
});

describe("Settings › Voice & Dictation", () => {
  test("behavior: Insert is the default; choosing Auto-send saves it to the Hub", async () => {
    const h = hub();
    const s = renderCard(h.client);
    const insert = s.q.getByLabelText(
      /Insert into the chat box/,
    ) as HTMLInputElement;
    const send = s.q.getByLabelText("Send right away") as HTMLInputElement;
    expect(insert.checked).toBe(true);
    await rtl.act(async () => {
      rtl.fireEvent.click(send);
    });
    await flush();
    expect(h.saved).toEqual([{ dictationAutoSend: true }]);
    expect(s.prefs().dictationAutoSend).toBe(true);
    expect(send.checked).toBe(true);
  });

  test("language: Auto-detect or an ISO-639-1 code", async () => {
    const h = hub();
    const s = renderCard(h.client);
    const select = s.q.getByLabelText("Language") as HTMLSelectElement;
    expect(select.value).toBe("auto");
    expect(
      Array.from(select.options).every(
        (o) => o.value === "auto" || /^[a-z]{2}$/.test(o.value),
      ),
    ).toBe(true);
    await rtl.act(async () => {
      rtl.fireEvent.change(select, { target: { value: "af" } });
    });
    await flush();
    expect(h.saved).toEqual([{ dictationLanguage: "af" }]);
    expect(select.value).toBe("af");
  });

  test("vocabulary: saved on blur, with pasted lines turned into commas", async () => {
    const h = hub();
    const s = renderCard(h.client);
    const box = s.q.getByLabelText("Vocabulary") as HTMLTextAreaElement;
    expect(box.maxLength).toBe(500);
    await rtl.act(async () => {
      rtl.fireEvent.change(box, {
        target: { value: "BokyBot\nHilda\n\n Kubernetes ," },
      });
    });
    expect(h.saved).toEqual([]);
    await rtl.act(async () => {
      rtl.fireEvent.blur(box);
    });
    await flush();
    expect(h.saved).toEqual([
      { dictationVocabulary: "BokyBot, Hilda, Kubernetes" },
    ]);
    expect(box.value).toBe("BokyBot, Hilda, Kubernetes");
    // Unchanged on the next blur: nothing more is sent.
    await rtl.act(async () => {
      rtl.fireEvent.blur(box);
    });
    await flush();
    expect(h.saved).toHaveLength(1);
  });

  test("shortcut: record a new one, Escape keeps the old, Reset and Turn off", async () => {
    const h = hub();
    const s = renderCard(h.client);
    const button = () => s.q.getByTestId("dictation-shortcut");
    expect(button().textContent).toBe("Ctrl+Shift+Space");
    expect(s.q.queryByRole("button", { name: "Reset" })).toBeNull();

    await rtl.act(async () => {
      rtl.fireEvent.click(button());
    });
    expect(button().textContent).toBe("Press keys…");
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(button(), { key: "Escape", code: "Escape" });
    });
    expect(button().textContent).toBe("Ctrl+Shift+Space");
    expect(h.saved).toEqual([]);

    await rtl.act(async () => {
      rtl.fireEvent.click(button());
    });
    // A bare key is not a shortcut: still listening.
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(button(), { key: "d", code: "KeyD" });
    });
    expect(button().textContent).toBe("Press keys…");
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(button(), {
        key: "d",
        code: "KeyD",
        ctrlKey: true,
        altKey: true,
      });
    });
    await flush();
    expect(h.saved).toEqual([{ dictationShortcut: "Ctrl+Alt+D" }]);
    expect(button().textContent).toBe("Ctrl+Alt+D");

    await rtl.act(async () => {
      rtl.fireEvent.click(s.q.getByRole("button", { name: "Turn off" }));
    });
    await flush();
    expect(button().textContent).toBe("Off");
    await rtl.act(async () => {
      rtl.fireEvent.click(s.q.getByRole("button", { name: "Reset" }));
    });
    await flush();
    expect(h.saved.slice(1)).toEqual([
      { dictationShortcut: "" },
      { dictationShortcut: "Ctrl+Shift+Space" },
    ]);
    expect(button().textContent).toBe("Ctrl+Shift+Space");
  });

  test("follows a change made on another device", async () => {
    const h = hub();
    const s = renderCard(h.client);
    await rtl.act(async () => {
      h.store.applyEvents([
        {
          seq: 1,
          ts: Date.now(),
          type: "user.preferences.changed",
          data: {
            preferences: {
              ...DEFAULT_UI_PREFERENCES,
              dictationAutoSend: true,
              dictationLanguage: "km",
              dictationVocabulary: "Phnom Penh",
              dictationShortcut: "Alt+M",
            },
          },
        },
      ]);
    });
    expect(s.prefs()).toEqual({
      dictationAutoSend: true,
      dictationLanguage: "km",
      dictationVocabulary: "Phnom Penh",
      dictationShortcut: "Alt+M",
    });
    expect((s.q.getByLabelText("Language") as HTMLSelectElement).value).toBe(
      "km",
    );
    expect(
      (s.q.getByLabelText("Vocabulary") as HTMLTextAreaElement).value,
    ).toBe("Phnom Penh");
    expect(s.q.getByTestId("dictation-shortcut").textContent).toBe("Alt+M");
  });

  test("a failed save rolls back and says so", async () => {
    const h = hub({ fail: true });
    const s = renderCard(h.client);
    await rtl.act(async () => {
      rtl.fireEvent.click(s.q.getByLabelText("Send right away"));
    });
    await flush();
    expect(s.prefs().dictationAutoSend).toBe(false);
    expect(s.q.getByRole("alert").textContent).toContain("Couldn't save");
  });

  test("links to Capabilities for the speech-to-text service", async () => {
    const s = renderCard(hub().client);
    await rtl.act(async () => {
      rtl.fireEvent.click(
        s.q.getByRole("button", { name: /Settings › Capabilities/ }),
      );
    });
    expect(window.location.hash).toBe("#settings/brains");
  });
});

describe("normalizeVocabulary", () => {
  test("commas, trimmed, within the 500-character limit", () => {
    expect(normalizeVocabulary("a\r\nb\tc")).toBe("a, b, c");
    expect(normalizeVocabulary(" , a ,, b , ")).toBe("a, b");
    expect(normalizeVocabulary("x".repeat(600))).toHaveLength(500);
  });
});
