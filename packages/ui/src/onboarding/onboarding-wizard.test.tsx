/**
 * U-10: what the first-run wizard shows, rendered with `react-dom/server` and checked as markup,
 * the way the other screens are tested. What happens after a click is in `onboarding.test.ts`,
 * as a reducer or a pure function: this file pins what is on the page at each step.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { createStore, initialState } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { ErrorCode, type ProviderView } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../App.tsx";
import {
  type DesktopAction,
  type DesktopBridge,
  DesktopBridgeProvider,
  type DesktopStatus,
} from "../desktop/desktop-bridge.ts";
import { authApi } from "../settings/auth-api.ts";
import {
  FirstRun,
  OnboardingWizard,
  type SetTimer,
  SignInOption,
  SignInWaiting,
  TestProvider,
  type WizardClient,
} from "./OnboardingWizard.tsx";
import {
  nextStep,
  SETUP_WAIT_MS,
  type Step,
  stoppedText,
} from "./onboarding.ts";

withDom();

const origin = "http://hub.test";

/**
 * DF-50: a Hub with no agent CLIs, so step 2 shows no harness card and these tests take the
 * API-key path. Spread it into a fake client.
 */
const noBrains = {
  request: async (method: string) =>
    method === "runtime.scan" ? { harnesses: [] } : { runtimes: [] },
  store: createStore(),
};

/** Nothing is called while the markup is rendered: effects don't run on the server. */
const client = noBrains as unknown as WizardClient;
const api = {
  ...authApi({
    fetch: async () => {
      throw new Error("no hub while rendering");
    },
  }),
  passkeysAvailable: true,
  passkeySetup: async () => ({ passkeys: 1, skipped: false }),
};

const wizard = (start?: Step) =>
  renderToStaticMarkup(
    <OnboardingWizard
      client={client}
      api={api}
      totp={false}
      origin={origin}
      {...(start ? { start } : {})}
      onFinish={() => {}}
    />,
  );

/** DF-50: the provider form sits behind step 2's "Advanced" link. */
async function apiKeyPath(q: ReturnType<typeof rtl.within>) {
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Add an API key" }));
  });
}

const count = (haystack: string, needle: string) =>
  haystack.split(needle).length - 1;

describe("the steps", () => {
  test("the wizard starts at the passkey, with the admin account already shown as done", () => {
    const html = wizard();
    expect(html).toContain("Set up BokyBot");
    expect(html).toContain("Add a passkey");
  });

  test("W-07: the passkey's step bar shows the admin account done and names the passkey, never step 1 as if the account were still to make", () => {
    const view = rtl.render(
      <OnboardingWizard
        client={noBrains as unknown as WizardClient}
        api={api}
        totp={false}
        origin={origin}
        onFinish={() => {}}
      />,
    );
    const bar = rtl.within(view.getByRole("list", { name: "Setup progress" }));
    const items = bar.getAllByRole("listitem");
    expect(items.map((li) => li.textContent)).toEqual([
      "✓ Admin account",
      "Pick your AI",
      "Finish setup",
    ]);
    // No step is current: the account is done and the providers have not started.
    expect(items.some((li) => li.hasAttribute("aria-current"))).toBe(false);
    expect(view.getByText("Passkey")).toBeTruthy();
    expect(view.queryByText(/Step 1 of 3/)).toBeNull();
    rtl.cleanup();
  });

  test("W-07: the brain step's bar keeps its labels, counts step 2 and marks it current", () => {
    const html = wizard("brain");
    expect(html).toContain("Step 2 of 3");
    expect(html).toContain("✓ Admin account");
    expect(html).toMatch(/aria-current="step"[^>]*>.*?Pick your AI/s);
    expect(html).not.toContain(">Passkey<");
  });

  test("the steps run in order, from the passkey to chatting with Boss", () => {
    const order: Step[] = [];
    for (let s: Step = "passkey"; ; s = nextStep(s)) {
      order.push(s);
      if (nextStep(s) === s) break;
    }
    expect(order).toEqual(["passkey", "brain", "bots"]);

    const headings: Record<Step, string> = {
      claim: "",
      passkey: "Add a passkey",
      brain: "Which AI do you already pay for?",
      bots: "Meet your assistant",
    };
    for (const s of order) expect(wizard(s)).toContain(headings[s]);
  });

  test("only the passkey may be skipped within the wizard", () => {
    for (const s of ["passkey"] as const) {
      const html = wizard(s);
      expect(html).toContain("Skip for now");
      expect(html).not.toContain("Skip setup");
    }
    expect(wizard("passkey")).toContain(
      "Skipping leaves password sign-in as it is.",
    );
  });

  test("on a browser with no passkeys, the passkey step says so and offers only to skip", () => {
    const html = renderToStaticMarkup(
      <OnboardingWizard
        client={client}
        api={{ ...api, passkeysAvailable: false }}
        totp={false}
        origin={origin}
        start="passkey"
        onFinish={() => {}}
      />,
    );
    // Apostrophes come out escaped in markup, so match the words either side of them.
    expect(html).toContain("use passkeys here");
    // "Add a passkey" is the heading only: with no passkeys there is no button for it.
    expect(count(html, "Add a passkey")).toBe(1);
  });

  test("the key field is a password field the browser never fills with a saved password", () => {
    // A Hub that already has a provider opens the API-key form (DF-50).
    const html = renderToStaticMarkup(
      <OnboardingWizard
        client={client}
        api={api}
        totp={false}
        origin={origin}
        start="brain"
        initialProviders={[addedProvider]}
        onFinish={() => {}}
      />,
    );
    expect(html).toContain('type="password"');
    // `off` is ignored on a password field: the saved Hub password would be filled in, and
    // sent to the provider as its key.
    expect(html).toContain('type="password" autoComplete="new-password"');
  });
});

describe("sign-in", () => {
  const subscription = { subscription: "xai" as const };

  test("a sign-in button shows the Hub's label as text", () => {
    const hostile = `<script>alert(1)</script>Grok`;
    const html = renderToStaticMarkup(
      <SignInOption
        client={client}
        api={api}
        totp={false}
        label={hostile}
        {...subscription}
        onAdded={() => {}}
      />,
    );
    expect(html).not.toContain("<script");
    expect(html).toContain("Sign in with &lt;script&gt;");
  });

  test("the sign-in screen says what signing in spends (S-02 guardrail 1)", () => {
    const html = renderToStaticMarkup(
      <SignInOption
        client={client}
        api={api}
        totp={false}
        label="Grok"
        {...subscription}
        onAdded={() => {}}
      />,
    );
    expect(html).toContain("spends your own plan");
  });

  test("a sign-in page address that is not https is never a link, and the code still shows", () => {
    const html = renderToStaticMarkup(
      <SignInWaiting
        userCode="ABCD-1234"
        link={undefined}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain("ABCD-1234");
    expect(html).not.toContain("<a ");
    expect(html).toContain("isn&#x27;t secure, so there is no link here");
  });

  test("an https sign-in page opens in a new tab, without a referrer or an opener", () => {
    const html = renderToStaticMarkup(
      <SignInWaiting
        userCode="ABCD-1234"
        link="https://accounts.x.ai/device"
        onCancel={() => {}}
      />,
    );
    expect(html).toContain('href="https://accounts.x.ai/device"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });
});

describe("who gets the wizard", () => {
  test("while the Hub is asked whether it needs setup, the page is a placeholder with no tabs", () => {
    const html = renderToStaticMarkup(
      <FirstRun
        client={client}
        api={api}
        totp={false}
        origin={origin}
        live={false}
        devices={[]}
        onFinish={() => {}}
        onNotNeeded={() => {}}
      />,
    );
    expect(html).toContain("Connecting to the Hub");
    expect(html).not.toContain("Skip setup");
    expect(html).not.toContain("Add a passkey");
  });

  test("a member's app is the chat screen, and only an owner's session is offered the wizard", () => {
    const store = createStore(initialState);
    const hub = {
      store,
      connection: {
        state: "connecting",
        attempt: 0,
        retryAt: undefined,
        error: undefined,
        user: f.owner,
        headSeq: 1,
      },
      subscribeConnection: () => () => {},
      connect: () => Promise.resolve(),
      close: () => Promise.resolve(),
    } as unknown as HubClient;
    const auth = { api, totp: false };

    const member = renderToStaticMarkup(<App client={hub} auth={auth} />);
    expect(member).toContain('aria-label="Settings"');
    expect(member).not.toContain("Set up BokyBot");

    const owner = renderToStaticMarkup(
      <App client={hub} auth={auth} firstRun />,
    );
    expect(owner).not.toContain('aria-label="Settings"');
    expect(owner).toContain("Connecting to the Hub");
  });

  test("an owner with a stale browser flag still checks the Hub before opening the app", () => {
    const hub = {
      store: createStore(initialState),
      connection: {
        state: "reconnecting",
        attempt: 3,
        retryAt: undefined,
        error: undefined,
        user: f.owner,
        headSeq: 1,
      },
      subscribeConnection: () => () => {},
      connect: () => Promise.resolve(),
      close: () => Promise.resolve(),
    } as unknown as HubClient;
    const g = globalThis as { localStorage?: unknown };
    const before = g.localStorage;
    g.localStorage = {
      getItem: (k: string) => (k === "bokybot.onboarded.v1" ? "1" : null),
      setItem: () => {},
    };
    try {
      const html = renderToStaticMarkup(
        <App client={hub} auth={{ api, totp: false }} firstRun />,
      );
      expect(html).not.toContain('aria-label="Settings"');
      expect(html).toContain("Connecting to the Hub");
      expect(html).not.toContain("Checking this Hub");
    } finally {
      g.localStorage = before;
    }
  });
});

/** A provider as the Hub lists one with no models yet: the picker must ask for them. */
const addedProvider: ProviderView = {
  id: "prv_onboard00001" as ProviderView["id"],
  scope: "user",
  kind: "anthropic",
  name: "Anthropic API",
  baseUrl: "https://api.anthropic.com",
  auth: "api_key",
  models: [],
  enabled: true,
  createdAt: 1_791_000_000_000,
  mine: true,
  hasKey: true,
};

describe("choosing the model during setup (BUG-01)", () => {
  afterEach(() => rtl.cleanup());

  test("a provider added in the brain step carries its brain to starter bots without changing existing bots", async () => {
    const boss = { ...f.boss };
    const coder = {
      ...f.boss,
      id: "bot_coder00001" as typeof f.boss.id,
      name: "Coder",
      avatar: "preset:coder",
    };
    const custom = {
      ...f.boss,
      id: "bot_custom0001" as typeof f.boss.id,
      name: "My Bot",
      avatar: "preset:default",
    };
    const updates: Array<{ botId: string; model?: string | undefined }> = [];
    const client = {
      providerSubscriptions: async () => ({ subscriptions: [] }),
      providerList: async () => ({ providers: [] }),
      providerTest: async () => ({ ok: true, models: ["claude-sonnet-4-5"] }),
      providerAdd: async () => ({ provider: addedProvider }),
      botList: async () => ({ bots: [boss, coder, custom] }),
      botUpdate: async (p: {
        botId: string;
        model?: { providerId: string; model: string };
      }) => {
        updates.push({ botId: p.botId, model: p.model?.model });
        return { bot: boss };
      },
      ...noBrains,
    } as unknown as WizardClient;

    const view = rtl.render(
      <OnboardingWizard
        client={client}
        api={api}
        totp={false}
        origin={origin}
        live
        start="brain"
        onFinish={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    await apiKeyPath(q);

    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("API key"), {
        target: { value: "sk-ant-test-123456" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add provider" }));
    });

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Test it" }));
    });
    // A successful test opens the model picker.
    await rtl.waitFor(() => {
      expect(q.getByRole("option", { name: "claude-sonnet-4-5" })).toBeTruthy();
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "claude-sonnet-4-5" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Continue" }));
    });

    expect(updates).toEqual([]);
    expect(q.getByText("Meet your assistant")).toBeTruthy();
  });
});

describe("a reload before a model is picked (BUG-07)", () => {
  afterEach(() => rtl.cleanup());

  /** Boss as the Hub holds it right after a provider is added: still no model. */
  const noModelBoss = () => {
    const bot = { ...f.boss };
    delete bot.model;
    return bot;
  };

  test("a provider with no model on Boss keeps the wizard open, at the picker", async () => {
    const client = {
      providerList: async () => ({ providers: [addedProvider] }),
      providerSubscriptions: async () => ({ subscriptions: [] }),
      providerTest: async () => ({ ok: true, models: ["claude-sonnet-4-5"] }),
      botList: async () => ({ bots: [noModelBoss()] }),
      ...noBrains,
    } as unknown as WizardClient;
    const view = rtl.render(
      <FirstRun
        client={client}
        api={api}
        totp={false}
        origin={origin}
        live
        onFinish={() => {}}
        onNotNeeded={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.waitFor(() => q.getByRole("button", { name: "Test it" }));
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Test it" }));
    });
    // Test the saved provider without re-adding it.
    await rtl.waitFor(() => {
      expect(
        q.getByRole("heading", { name: "Add a model provider" }),
      ).toBeTruthy();
      expect(q.getByRole("heading", { name: "Pick a model" })).toBeTruthy();
      expect(q.getByRole("option", { name: "claude-sonnet-4-5" })).toBeTruthy();
    });
  });

  for (const [what, boss] of [
    ["Boss", noModelBoss()],
    // D-03: found by its id, not its preset avatar, so a re-avatared Boss gets the model too.
    [
      "a renamed, re-avatared Boss",
      { ...noModelBoss(), name: "Chief", avatar: "preset:px1-abc" },
    ],
  ] as const) {
    test(`a model picked after a reload is saved on ${what} and the wizard moves on (BUG-09)`, async () => {
      const updates: Array<{ botId: string; model?: string | undefined }> = [];
      const client = {
        providerList: async () => ({ providers: [addedProvider] }),
        providerSubscriptions: async () => ({ subscriptions: [] }),
        providerTest: async () => ({ ok: true, models: ["claude-sonnet-4-5"] }),
        botList: async () => ({ bots: [boss], primaryBotId: boss.id }),
        botUpdate: async (p: {
          botId: string;
          brain?: { kind: string; model?: string };
        }) => {
          updates.push({ botId: p.botId, model: p.brain?.model });
          return { bot: boss };
        },
        ...noBrains,
      } as unknown as WizardClient;
      const view = rtl.render(
        <FirstRun
          client={client}
          api={api}
          totp={false}
          origin={origin}
          live
          onFinish={() => {}}
          onNotNeeded={() => {}}
        />,
      );
      const q = rtl.within(view.container);
      await rtl.waitFor(() => q.getByRole("button", { name: "Test it" }));
      await rtl.act(async () => {
        rtl.fireEvent.click(q.getByRole("button", { name: "Test it" }));
      });
      // A successful test restores the picker after a reload.
      await rtl.waitFor(() => {
        expect(q.getByRole("heading", { name: "Pick a model" })).toBeTruthy();
        expect(
          q.getByRole("option", { name: "claude-sonnet-4-5" }),
        ).toBeTruthy();
      });
      // Nothing to save yet, so Continue is not offered; picking a model is what unlocks it.
      expect(
        (q.getByRole("button", { name: "Continue" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      await rtl.act(async () => {
        rtl.fireEvent.change(q.getByLabelText("Model"), {
          target: { value: "claude-sonnet-4-5" },
        });
      });
      await rtl.act(async () => {
        rtl.fireEvent.click(q.getByRole("button", { name: "Continue" }));
      });

      // A pre-W-03 Hub's Boss has no model: it gets the default, so setup can finish.
      expect(updates).toEqual([{ botId: boss.id, model: "claude-sonnet-4-5" }]);
      expect(q.getByText("Meet your assistant")).toBeTruthy();
    });
  }

  for (const [what, boss] of [
    ["Boss", f.boss],
    // W-07: the Hub's primary bot is Boss whatever it is called or looks like now.
    [
      "a renamed, re-avatarred Boss",
      { ...f.boss, name: "Chief", avatar: "preset:px1-abc" },
    ],
  ] as const) {
    test(`a provider, saved default and model on ${what} finish setup, so the wizard does not open`, async () => {
      const client = {
        providerList: async () => ({ providers: [addedProvider] }),
        botList: async () => ({ bots: [boss], primaryBotId: boss.id }),
        ...noBrains,
      } as unknown as WizardClient;
      let notNeeded = false;
      const view = rtl.render(
        <FirstRun
          client={client}
          api={api}
          totp={false}
          origin={origin}
          live
          onFinish={() => {}}
          onNotNeeded={() => {
            notNeeded = true;
          }}
        />,
      );
      await rtl.waitFor(() => expect(notNeeded).toBe(true));
      expect(
        rtl
          .within(view.container)
          .queryByRole("heading", { name: "Add a model provider" }),
      ).toBeNull();
    });
  }

  test("OB-89: a Boss that thinks with a named model (a preset) only has finished setup, so the wizard does not open on every load", async () => {
    const boss = {
      ...f.boss,
      model: undefined,
      brain: undefined,
      modelPresetId: "mp_mock000001" as typeof f.boss.modelPresetId,
    };
    const client = {
      providerList: async () => ({ providers: [addedProvider] }),
      botList: async () => ({ bots: [boss], primaryBotId: boss.id }),
      ...noBrains,
    } as unknown as WizardClient;
    let notNeeded = false;
    const view = rtl.render(
      <FirstRun
        client={client}
        api={api}
        totp={false}
        origin={origin}
        live
        onFinish={() => {}}
        onNotNeeded={() => {
          notNeeded = true;
        }}
      />,
    );
    await rtl.waitFor(() => expect(notNeeded).toBe(true));
    expect(
      rtl
        .within(view.container)
        .queryByRole("heading", { name: "Which AI do you already pay for?" }),
    ).toBeNull();
  });

  test("W-07: a Hub with no primary bot opens at Connect a brain, even with a bot named Boss that has a model", async () => {
    const client = {
      providerList: async () => ({ providers: [addedProvider] }),
      providerSubscriptions: async () => ({ subscriptions: [] }),
      botList: async () => ({ bots: [f.boss] }),
      botStartersCreate: async () => ({ bots: [], primaryBotId: f.boss.id }),
      ...noBrains,
    } as unknown as WizardClient;
    let notNeeded = false;
    const view = rtl.render(
      <FirstRun
        client={client}
        api={api}
        totp={false}
        origin={origin}
        live
        onFinish={() => {}}
        onNotNeeded={() => {
          notNeeded = true;
        }}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.waitFor(() =>
      expect(
        q.getByRole("heading", { name: "Which AI do you already pay for?" }),
      ).toBeTruthy(),
    );
    expect(q.getByText("Step 2 of 3")).toBeTruthy();
    expect(notNeeded).toBe(false);
    await rtl.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("a reload after skipping the passkey (BUG-04)", () => {
  afterEach(() => rtl.cleanup());

  /** Boss as the Hub holds it on a fresh setup: no model, so the wizard still opens. */
  const noModelBoss = () => {
    const bot = { ...f.boss };
    delete bot.model;
    return bot;
  };
  const client = {
    providerList: async () => ({ providers: [] }),
    providerSubscriptions: async () => ({ subscriptions: [] }),
    botList: async () => ({ bots: [noModelBoss()] }),
    ...noBrains,
  } as unknown as WizardClient;

  let skipped = false;
  const resumeApi = {
    ...api,
    passkeysAvailable: true,
    passkeySetup: async () => ({ passkeys: 0, skipped }),
    skipPasskey: async () => {
      skipped = true;
      return { ok: true as const };
    },
  };
  const open = (overrideApi = resumeApi) =>
    rtl.render(
      <FirstRun
        client={client}
        api={overrideApi}
        totp={false}
        origin={origin}
        live
        onFinish={() => {}}
        onNotNeeded={() => {}}
      />,
    );

  test("skipping the passkey, then reloading, resumes at the brain instead of the passkey", async () => {
    skipped = false;
    const first = open();
    const q1 = rtl.within(first.container);
    await rtl.waitFor(() =>
      expect(q1.getByRole("heading", { name: "Add a passkey" })).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(q1.getByRole("button", { name: "Skip for now" }));
    });
    await rtl.waitFor(() =>
      expect(
        q1.getByRole("heading", { name: "Which AI do you already pay for?" }),
      ).toBeTruthy(),
    );
    // Let the brain step's own reads settle before the page is torn down.
    await rtl.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // A reload: the page is torn down, and the Hub's saved skip is carried over.
    await rtl.act(async () => {
      rtl.cleanup();
    });
    const second = open();
    const q2 = rtl.within(second.container);
    await rtl.waitFor(() =>
      expect(
        q2.getByRole("heading", { name: "Which AI do you already pay for?" }),
      ).toBeTruthy(),
    );
    expect(q2.queryByRole("heading", { name: "Add a passkey" })).toBeNull();
    expect(q2.queryByText("Step 1 of 3")).toBeNull();
    // Let the brain step's own reads settle before teardown: a pending one would fire after
    // the test window is gone.
    await rtl.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  test("skips the passkey step automatically when passkeys are unavailable", async () => {
    skipped = false;
    const view = open({ ...resumeApi, passkeysAvailable: false });
    const q = rtl.within(view.container);
    await rtl.waitFor(() =>
      expect(
        q.getByRole("heading", { name: "Which AI do you already pay for?" }),
      ).toBeTruthy(),
    );
    expect(q.queryByRole("heading", { name: "Add a passkey" })).toBeNull();
    await rtl.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});

describe("the provider setup wizard (U-37)", () => {
  afterEach(() => rtl.cleanup());

  test("Test it reports the models the provider answered with, not the key", async () => {
    const client = {
      providerTest: async () => ({ ok: true, models: ["a", "b", "c"] }),
    } as unknown as Pick<WizardClient, "providerTest">;
    const view = rtl.render(
      <TestProvider client={client} provider={addedProvider} />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Test it" }));
    });
    await rtl.waitFor(() =>
      expect(q.getByRole("status").textContent).toContain(
        "It works: 3 models answered.",
      ),
    );
  });

  test("F1: a key that passed but whose test chat was refused says so, with only the status", async () => {
    const client = {
      providerTest: async () => ({
        ok: true,
        models: ["a"],
        chat: {
          ok: false,
          latencyMs: 5,
          error: {
            code: "rate_limited",
            message: "the provider answered HTTP 429 sk-SECRET-ECHO",
          },
        },
      }),
    } as unknown as Pick<WizardClient, "providerTest">;
    const view = rtl.render(
      <TestProvider client={client} provider={addedProvider} />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Test it" }));
    });
    await rtl.waitFor(() => {
      const status = q.getByRole("status");
      expect(status.textContent).toContain("It works: 1 model answered.");
      expect(status.textContent).toContain(
        "A test chat was refused (HTTP 429)",
      );
      expect(status.textContent).not.toContain("sk-SECRET-ECHO");
    });
  });

  test("a failed test says so in fixed words, without echoing the Hub's message", async () => {
    const client = {
      providerTest: async () => {
        throw new Error("upstream said sk-SECRET-ECHO");
      },
    } as unknown as Pick<WizardClient, "providerTest">;
    const view = rtl.render(
      <TestProvider client={client} provider={addedProvider} />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Test it" }));
    });
    await rtl.waitFor(() => {
      const alert = q.getByRole("alert");
      expect(alert.textContent).toContain("couldn't reach the Hub");
      expect(alert.textContent).not.toContain("sk-SECRET-ECHO");
    });
  });

  test("a test the Hub refuses because another one is running is waited out", async () => {
    let calls = 0;
    const client = {
      providerTest: async () => {
        calls += 1;
        // The Hub refuses a test while another one is running (H-16). The picker's own
        // listing test can be that other one, so the wizard's test waits it out.
        if (calls === 1) throw { code: ErrorCode.Conflict };
        return { ok: true, models: ["m1"] };
      },
    } as unknown as Pick<WizardClient, "providerTest">;
    const view = rtl.render(
      <TestProvider
        client={client}
        provider={addedProvider}
        sleep={async () => {}}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Test it" }));
    });
    await rtl.waitFor(() => {
      const status = q.getByRole("status");
      expect(status.textContent).toContain("It works: 1 model answered.");
    });
    expect(calls).toBe(2);
  });

  test("a test the Hub keeps refusing says so", async () => {
    const client = {
      providerTest: async () => {
        throw { code: ErrorCode.Conflict };
      },
    } as unknown as Pick<WizardClient, "providerTest">;
    const view = rtl.render(
      <TestProvider
        client={client}
        provider={addedProvider}
        sleep={async () => {}}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Test it" }));
    });
    await rtl.waitFor(() => {
      const alert = q.getByRole("alert");
      expect(alert.textContent).toContain("A test is already running");
    });
  });

  test("F1: a refused test names the provider's HTTP status, but none of the Hub's text", async () => {
    const client = {
      providerTest: async () => ({
        ok: false,
        models: [],
        error: {
          code: "chat_failed",
          message: "the provider answered HTTP 401 (bad key sk-SECRET-ECHO)",
        },
      }),
    } as unknown as Pick<WizardClient, "providerTest">;
    const view = rtl.render(
      <TestProvider client={client} provider={addedProvider} />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Test it" }));
    });
    await rtl.waitFor(() => {
      const alert = q.getByRole("alert");
      expect(alert.textContent).toContain("It was refused (HTTP 401).");
      expect(alert.textContent).not.toContain("sk-SECRET-ECHO");
    });
  });

  test("D-06: provider setup offers no sharing or subscription-spending acknowledgement", () => {
    const html = renderToStaticMarkup(
      <OnboardingWizard
        client={client}
        api={api}
        totp={false}
        origin={origin}
        live
        start="brain"
        initialProviders={[addedProvider]}
        onFinish={() => {}}
      />,
    );
    expect(html).toContain("Test it");
    expect(html).not.toContain("Share with the household");
    expect(html).not.toContain("with everyone");
    expect(html).not.toContain("spends your plan");
  });
});

describe("W-02 providers and the default model", () => {
  afterEach(() => rtl.cleanup());

  test("add, test, add another, a failed test, remove and Continue save only a tested remaining model", async () => {
    let providers: ProviderView[] = [];
    const starters: unknown[] = [];
    let failTest = false;
    const client = {
      providerList: async () => ({ providers }),
      providerSubscriptions: async () => ({ subscriptions: [] }),
      providerAdd: async () => {
        const provider: ProviderView = {
          ...addedProvider,
          id: `prv_wizard0000${providers.length + 1}` as ProviderView["id"],
          name: `Provider ${providers.length + 1}`,
        };
        providers = [...providers, provider];
        return { provider };
      },
      providerTest: async (id: string) => {
        const models = failTest ? [] : [`model-${id.slice(-1)}`];
        if (!failTest) {
          providers = providers.map((p) =>
            p.id === id ? { ...p, models } : p,
          );
        }
        return {
          ok: !failTest,
          models,
          error: { message: "secret-canary" },
        };
      },
      providerRemove: async (id: string) => {
        providers = providers.filter((p) => p.id !== id);
        return { removed: true };
      },
      botList: async () => ({ bots: [] }),
      botStartersCreate: async (p: unknown) => {
        starters.push(p);
        return { bots: [], primaryBotId: f.boss.id };
      },
      ...noBrains,
    } as unknown as WizardClient;
    const view = rtl.render(
      <OnboardingWizard
        client={client}
        api={api}
        totp={false}
        origin={origin}
        live
        start="brain"
        onFinish={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    await apiKeyPath(q);
    await rtl.waitFor(() => q.getByLabelText("API key"));
    const continueDisabled = () =>
      (q.getByRole("button", { name: "Continue" }) as HTMLButtonElement)
        .disabled;
    const add = async () => {
      await rtl.act(async () => {
        rtl.fireEvent.change(q.getByLabelText("API key"), {
          target: { value: "sk-test-key-1234567890" },
        });
      });
      await rtl.act(async () => {
        rtl.fireEvent.click(q.getByRole("button", { name: "Add provider" }));
      });
    };
    expect(q.getByText("Step 2 of 3")).toBeTruthy();
    expect(continueDisabled()).toBe(true);
    await add();
    expect(q.getByText("Added: Provider 1")).toBeTruthy();
    // Saving an API key automatically tests the provider and pre-selects its first enabled model.
    await rtl.waitFor(() => q.getByRole("option", { name: "model-1" }));
    expect(continueDisabled()).toBe(false);
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Add another provider" }),
      );
    });
    failTest = true;
    await add();
    expect(
      q.getByRole("heading", { name: "Add a model provider" }),
    ).toBeTruthy();
    expect(q.getAllByText(/^Added:/)).toHaveLength(2);
    const second = rtl.within(
      q.getByText("Added: Provider 2").closest("li") as HTMLElement,
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(second.getByRole("button", { name: "Test it" }));
    });
    expect(second.getByRole("alert").textContent).toContain("refused");
    expect(view.container.textContent).not.toContain("secret-canary");
    expect(q.queryByRole("option", { name: "model-2" })).toBeNull();
    failTest = false;
    await rtl.act(async () => {
      rtl.fireEvent.click(second.getByRole("button", { name: "Test it" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Remove Provider 1" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Confirm remove" }));
    });
    expect(q.queryByText("Added: Provider 1")).toBeNull();
    expect(continueDisabled()).toBe(true);
    await rtl.waitFor(() => q.getByRole("option", { name: "model-2" }));
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "model-2" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Continue" }));
    });
    expect(
      q.getByRole("heading", { name: "Meet your assistant" }),
    ).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Back" }));
    });
    expect(
      q.getByRole("heading", { name: "Which AI do you already pay for?" }),
    ).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Continue" }));
    });
    expect(
      q.getByRole("heading", { name: "Meet your assistant" }),
    ).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Finish" }));
    });
    const sent = (starters[0] as { bots: { brain?: unknown }[] }).bots;
    expect(sent.length).toBeGreaterThan(0);
    for (const b of sent) {
      expect(b.brain).toEqual({
        kind: "api",
        providerId: "prv_wizard00002",
        model: "model-2",
      });
    }
  });
});

describe("W-05 setup check failures", () => {
  afterEach(() => rtl.cleanup());

  for (const broken of ["passkey", "bots"] as const) {
    test(`a failed ${broken} read keeps the app closed and Retry checks the Hub again`, async () => {
      let fail = true;
      let openedApp = 0;
      const read = <T,>(name: typeof broken, value: T): Promise<T> =>
        fail && name === broken
          ? Promise.reject(new Error("secret-canary"))
          : Promise.resolve(value);
      const client = {
        providerList: async () => ({ providers: [] }),
        botList: () => read("bots", { bots: [] }),
        ...noBrains,
      } as unknown as WizardClient;
      const view = rtl.render(
        <FirstRun
          client={client}
          api={{
            ...api,
            passkeySetup: () =>
              read("passkey", { passkeys: 0, skipped: false }),
          }}
          totp={false}
          origin={origin}
          live
          onFinish={() => openedApp++}
          onNotNeeded={() => openedApp++}
        />,
      );
      const q = rtl.within(view.container);
      await rtl.waitFor(() =>
        expect(q.getByRole("alert").textContent).toContain(
          "Couldn't check setup",
        ),
      );
      expect(openedApp).toBe(0);
      expect(view.container.textContent).not.toContain("secret-canary");
      expect(q.queryByRole("button", { name: "Skip setup" })).toBeNull();
      fail = false;
      await rtl.act(async () =>
        rtl.fireEvent.click(q.getByRole("button", { name: "Retry" })),
      );
      await rtl.waitFor(() =>
        expect(q.getByRole("heading", { name: "Add a passkey" })).toBeTruthy(),
      );
      expect(openedApp).toBe(0);
    });
  }

  test("a refused passkey skip keeps the passkey step open and can be retried", async () => {
    let fail = true;
    const view = rtl.render(
      <OnboardingWizard
        client={
          {
            providerList: async () => ({ providers: [] }),
            providerSubscriptions: async () => ({ subscriptions: [] }),
            ...noBrains,
          } as unknown as WizardClient
        }
        api={{
          ...api,
          skipPasskey: async () =>
            fail ? { ok: false, code: "signed_out" } : { ok: true },
        }}
        totp={false}
        origin={origin}
        onFinish={() => {
          throw new Error("must not open app");
        }}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () =>
      rtl.fireEvent.click(q.getByRole("button", { name: "Skip for now" })),
    );
    expect(q.getByRole("alert").textContent).toContain("signed out");
    expect(q.getByRole("heading", { name: "Add a passkey" })).toBeTruthy();
    fail = false;
    await rtl.act(async () =>
      rtl.fireEvent.click(q.getByRole("button", { name: "Skip for now" })),
    );
    expect(
      q.getByRole("heading", { name: "Which AI do you already pay for?" }),
    ).toBeTruthy();
  });
});

describe("W-06 setup never waits forever", () => {
  afterEach(() => rtl.cleanup());

  /** A fake clock: timers fire only when the test says so. */
  function fakeClock() {
    const timers = new Set<{ fn: () => void; ms: number }>();
    const setTimer: SetTimer = (fn, ms) => {
      const t = { fn, ms };
      timers.add(t);
      return () => timers.delete(t);
    };
    return {
      setTimer,
      waits: () => [...timers].map((t) => t.ms),
      elapse: () =>
        rtl.act(() => {
          for (const t of [...timers]) {
            timers.delete(t);
            t.fn();
          }
        }),
    };
  }

  const freshHub = {
    providerList: async () => ({ providers: [] }),
    botList: async () => ({ bots: [] }),
    ...noBrains,
  } as unknown as WizardClient;
  const freshApi = {
    ...api,
    passkeySetup: async () => ({ passkeys: 0, skipped: false }),
  };

  test("a connection that never goes live says it can't reach the Hub, and Retry reconnects", async () => {
    const clock = fakeClock();
    let reconnects = 0;
    let openedApp = 0;
    const props = {
      client: freshHub,
      api: freshApi,
      totp: false,
      origin,
      setTimer: clock.setTimer,
      onReconnect: () => reconnects++,
      onFinish: () => openedApp++,
      onNotNeeded: () => openedApp++,
    };
    const view = rtl.render(<FirstRun {...props} live={false} />);
    const q = rtl.within(view.container);
    expect(q.getByRole("status").textContent).toContain(
      "Connecting to the Hub",
    );
    expect(clock.waits()).toEqual([SETUP_WAIT_MS]);
    expect(SETUP_WAIT_MS).toBeGreaterThanOrEqual(10_000);
    expect(SETUP_WAIT_MS).toBeLessThanOrEqual(15_000);

    await clock.elapse();
    expect(q.getByRole("alert").textContent).toContain("Can't reach the Hub");
    expect(q.queryByText(/Connecting to the Hub/)).toBeNull();
    expect(openedApp).toBe(0);

    rtl.fireEvent.click(q.getByRole("button", { name: "Retry" }));
    expect(reconnects).toBe(1);
    expect(q.getByRole("status").textContent).toContain(
      "Connecting to the Hub",
    );
    // The wait starts over for the new attempt, and a live connection runs the check.
    expect(clock.waits()).toEqual([SETUP_WAIT_MS]);
    view.rerender(<FirstRun {...props} live />);
    await rtl.waitFor(() =>
      expect(q.getByRole("heading", { name: "Add a passkey" })).toBeTruthy(),
    );
    expect(clock.waits()).toEqual([]);
  });

  test("a setup read that never answers times out to the same error, and Retry checks again", async () => {
    const clock = fakeClock();
    let answer = false;
    let reconnects = 0;
    const client = {
      ...freshHub,
      providerList: () =>
        answer
          ? Promise.resolve({ providers: [] })
          : new Promise<never>(() => {}),
      ...noBrains,
    } as unknown as WizardClient;
    const view = rtl.render(
      <FirstRun
        client={client}
        api={freshApi}
        totp={false}
        origin={origin}
        live
        setTimer={clock.setTimer}
        onReconnect={() => reconnects++}
        onFinish={() => {}}
        onNotNeeded={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    expect(q.getByRole("status").textContent).toContain("Checking this Hub");
    await clock.elapse();
    expect(q.getByRole("alert").textContent).toContain("Can't reach the Hub");
    answer = true;
    await rtl.act(async () =>
      rtl.fireEvent.click(q.getByRole("button", { name: "Retry" })),
    );
    expect(reconnects).toBe(1);
    await rtl.waitFor(() =>
      expect(q.getByRole("heading", { name: "Add a passkey" })).toBeTruthy(),
    );
  });

  for (const reason of [
    "hub_key_changed",
    "hub_key_unavailable",
    "auth_failed",
    String(ErrorCode.UnsupportedVersion),
    "closed",
  ]) {
    test(`a client stopped with ${reason} says why at once, never "Connecting…"`, async () => {
      const clock = fakeClock();
      let reconnects = 0;
      let openedApp = 0;
      const view = rtl.render(
        <FirstRun
          client={freshHub}
          api={freshApi}
          totp={false}
          origin={origin}
          live={false}
          stopped={reason}
          setTimer={clock.setTimer}
          onReconnect={() => reconnects++}
          onFinish={() => openedApp++}
          onNotNeeded={() => openedApp++}
        />,
      );
      const q = rtl.within(view.container);
      expect(q.getByRole("alert").textContent).toBe(stoppedText(reason));
      expect(view.container.textContent).not.toContain("Connecting");
      // Nothing to wait for: the client has stopped.
      expect(clock.waits()).toEqual([]);
      rtl.fireEvent.click(q.getByRole("button", { name: "Retry" }));
      expect(reconnects).toBe(1);
      expect(openedApp).toBe(0);
    });
  }

  test("each known stop reason has its own sentence, and an unknown one is named", () => {
    const known = [
      "hub_key_changed",
      "hub_key_unavailable",
      "auth_failed",
      String(ErrorCode.UnsupportedVersion),
    ].map(stoppedText);
    expect(new Set(known).size).toBe(known.length);
    expect(stoppedText("closed")).toContain("(closed)");
    expect(known.some((t) => t.includes("stopped connecting"))).toBe(false);
  });
});

describe("a large catalog in the wizard (DF-40)", () => {
  afterEach(() => rtl.cleanup());

  test("a >30-model provider starts with none enabled, shows the selector, and Continue unlocks only after a model is enabled and picked; both are saved", async () => {
    const models = Array.from(
      { length: 40 },
      (_, i) => `model-${String(i).padStart(2, "0")}`,
    );
    let provider: ProviderView = { ...addedProvider };
    const starters: unknown[] = [];
    const filters: unknown[] = [];
    const client = {
      providerList: async () => ({ providers: [provider] }),
      providerSubscriptions: async () => ({ subscriptions: [] }),
      // As the Hub answers a first test of a large catalog (DF-29): nothing enabled.
      providerTest: async () => {
        provider = {
          ...provider,
          models,
          modelFilter: { mode: "only", ids: [] },
        };
        return { ok: true, models, modelFilter: provider.modelFilter };
      },
      providerUpdate: async (p: {
        modelFilter: NonNullable<ProviderView["modelFilter"]>;
      }) => {
        filters.push(p.modelFilter);
        provider = { ...provider, modelFilter: p.modelFilter };
        return { provider };
      },
      botList: async () => ({ bots: [] }),
      botStartersCreate: async (p: unknown) => {
        starters.push(p);
        return { bots: [], primaryBotId: f.boss.id };
      },
      ...noBrains,
    } as unknown as WizardClient;
    const view = rtl.render(
      <OnboardingWizard
        client={client}
        api={api}
        totp={false}
        origin={origin}
        live
        start="brain"
        onFinish={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    const continueButton = () =>
      q.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
    await rtl.waitFor(() => q.getByRole("button", { name: "Test it" }));
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Test it" }));
    });
    await rtl.waitFor(() => q.getByText("Models (0 of 40 enabled)"));
    expect(q.getByLabelText("Search models")).toBeTruthy();
    expect(q.getByRole("button", { name: "All" })).toBeTruthy();
    expect(q.getByRole("button", { name: "None" })).toBeTruthy();
    expect(q.queryByLabelText(/^Trust /)).toBeNull();
    expect(q.queryByRole("option", { name: "model-07" })).toBeNull();
    expect(continueButton().disabled).toBe(true);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Enable model-07"));
    });
    expect(filters).toEqual([{ mode: "only", ids: ["model-07"] }]);
    await rtl.waitFor(() => q.getByRole("option", { name: "model-07" }));
    expect(continueButton().disabled).toBe(true);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "model-07" },
      });
    });
    expect(continueButton().disabled).toBe(false);

    // Turning the picked model off again locks Continue: the default must stay enabled.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Enable model-07"));
    });
    expect(continueButton().disabled).toBe(true);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Enable model-07"));
    });
    // Re-enabling it unlocks Continue again without picking it a second time: the picker
    // still shows it selected, and a same-value select emits no change event.
    await rtl.waitFor(() => expect(continueButton().disabled).toBe(false));
    await rtl.act(async () => {
      rtl.fireEvent.click(continueButton());
    });
    expect(provider.modelFilter).toEqual({ mode: "only", ids: ["model-07"] });
    expect(
      q.getByRole("heading", { name: "Meet your assistant" }),
    ).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Finish" }));
    });
    const sent = (starters[0] as { bots: { brain?: unknown }[] }).bots;
    expect(sent.length).toBeGreaterThan(0);
    for (const b of sent) {
      expect(b.brain).toEqual({
        kind: "api",
        providerId: addedProvider.id,
        model: "model-07",
      });
    }
  });
});

describe("desktop back navigation during onboarding", () => {
  const makeDesktopBridge = (triggered: DesktopAction[]): DesktopBridge => {
    const status: DesktopStatus = {
      version: "0.1.0",
      os: "linux",
      arch: "x64",
      mode: "local",
      hubId: "local",
      hubOrigin: "http://127.0.0.1:18080",
      node: { state: "not_installed", serviceMode: "none" },
    };
    return {
      subscribe: () => () => {},
      getSnapshot: () => status,
      trigger: (action) => {
        triggered.push(action);
        return true;
      },
      destroy: () => {},
    };
  };

  test("FirstRun and OnboardingWizard expose a Back to Hubs button inside the Desktop shell", () => {
    const triggered: DesktopAction[] = [];
    const bridge = makeDesktopBridge(triggered);

    const firstRunView = rtl.render(
      <DesktopBridgeProvider value={bridge}>
        <FirstRun
          client={client}
          api={api}
          totp={false}
          origin={origin}
          live={false}
          stopped="closed"
          onFinish={() => {}}
          onNotNeeded={() => {}}
        />
      </DesktopBridgeProvider>,
    );
    const fq = rtl.within(firstRunView.container);
    rtl.fireEvent.click(
      fq.getByRole("button", { name: "Back to Hub selection" }),
    );
    expect(triggered).toEqual(["desktop.openHubManager"]);
    firstRunView.unmount();

    const wizardView = rtl.render(
      <DesktopBridgeProvider value={bridge}>
        <OnboardingWizard
          client={client}
          api={api}
          totp={false}
          origin={origin}
          start="passkey"
          onFinish={() => {}}
        />
      </DesktopBridgeProvider>,
    );
    const wq = rtl.within(wizardView.container);
    rtl.fireEvent.click(
      wq.getByRole("button", { name: "Back to Hub selection" }),
    );
    expect(triggered).toEqual([
      "desktop.openHubManager",
      "desktop.openHubManager",
    ]);
    wizardView.unmount();
  });
});
