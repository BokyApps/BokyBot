/**
 * DF-50: Connect a brain. Each card's one state and one button, the relayed sign-in, the
 * API-key fallback, when Continue opens, the starter bots' picked brain, and a non-owner
 * seeing no harness card. Driven against a fake Hub (`request`) and the client store (events).
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import { createStore } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  type BotBrain,
  ErrorCode,
  type HarnessBrain,
  type HarnessView,
  type ProviderView,
  RpcError,
  type RuntimeLogin,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  OnboardingWizard,
  type WizardClient,
} from "../onboarding/OnboardingWizard.tsx";
import { firstStep } from "../onboarding/onboarding.ts";
import { StarterBotsStep } from "../onboarding/StarterBotsStep.tsx";
import { authApi } from "../settings/auth-api.ts";
import {
  BrainCards,
  type BrainClient,
  cardState,
  SCAN_TIMEOUT_MS,
  shouldShowOnboardingHarness,
} from "./BrainCards.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const api = authApi({
  fetch: async () => {
    throw new Error("no hub in this test");
  },
});

const claude: HarnessView = {
  id: "claude-code",
  found: "managed",
  path: "/data/runtimes/claude-code/2.1.300/claude",
  version: "2.1.300",
  tooOld: false,
  signIn: "signed-in",
  account: "owner@example.com",
  mode: "subscription",
  adapter: "ready",
};
const parked: HarnessView[] = [
  {
    // DF-36: Codex has a real card now.
    id: "codex",
    found: "system",
    path: "/usr/local/bin/codex",
    version: "0.164.0",
    tooOld: false,
    signIn: "signed-out",
    mode: "subscription",
    adapter: "ready",
  },
  {
    id: "opencode",
    found: "none",
    tooOld: false,
    signIn: "unknown",
    adapter: "coming-soon",
  },
  {
    id: "gemini",
    found: "none",
    tooOld: false,
    signIn: "unknown",
    adapter: "coming-soon",
  },
  {
    id: "pi",
    found: "system",
    path: "/usr/bin/pi",
    version: "1.0.0",
    tooOld: false,
    signIn: "unknown",
    adapter: "unsupported",
  },
];

/** A fake Hub: `claude` is what the next scan reports; every call is recorded. */
function hub(start: Partial<HarnessView> = {}) {
  const state = {
    claude: { ...claude, ...start } as HarnessView,
    progress: undefined as string | undefined,
    /** The install's reason, once it has ended (DF-54). */
    error: undefined as string | undefined,
    calls: [] as [string, unknown][],
    fail: undefined as Error | undefined,
    /** Only this method fails with `fail`; unset, every call does. */
    failOnly: undefined as string | undefined,
    /** `runtime.install` waits for this, then throws `installFail` if set. */
    installGate: undefined as Promise<void> | undefined,
    installFail: undefined as RpcError | undefined,
    /** The owner's sign-in the scan says is running (another tab, a device, a reload). */
    activeLogin: undefined as RuntimeLogin | undefined,
    /** Events the Hub publishes while answering `runtime.login.start`, before its reply. */
    startEvents: [] as RuntimeLogin[],
    attemptId: undefined as string | undefined,
  };
  const store = createStore();
  let seq = 0;
  const client = {
    store,
    request: async (method: string, params: unknown) => {
      state.calls.push([method, params]);
      if (state.fail && (!state.failOnly || state.failOnly === method))
        throw state.fail;
      if (method === "runtime.login.start")
        store.applyEvents(
          state.startEvents.splice(0).map((login) => ({
            seq: ++seq,
            ts: 1,
            type: "runtime.login" as const,
            data: { login },
          })),
        );
      switch (method) {
        case "runtime.login.start":
          return { ok: true, attemptId: state.attemptId };
        case "runtime.scan":
          return {
            harnesses: [state.claude, ...parked],
            ...(state.activeLogin ? { activeLogin: state.activeLogin } : {}),
          };
        case "runtime.list":
          return {
            runtimes: [
              {
                id: "claude-code",
                status: "managed",
                bots: [],
                ...(state.progress ? { progress: state.progress } : {}),
                ...(state.error ? { error: state.error } : {}),
              },
            ],
          };
        case "runtime.install":
          await state.installGate;
          if (state.installFail) throw state.installFail;
          return { ok: true };
        default:
          return { ok: true };
      }
    },
  };
  /** A `runtime.login` event from the Hub, as the client applies it. */
  const login = (
    l: Omit<RuntimeLogin, "runtimeId"> & {
      runtimeId?: RuntimeLogin["runtimeId"];
    },
  ) =>
    rtl.act(async () =>
      store.applyEvents([
        {
          seq: ++seq,
          ts: 1,
          type: "runtime.login",
          data: { login: { runtimeId: "claude-code", ...l } },
        },
      ]),
    );
  const called = (m: string) => state.calls.filter(([c]) => c === m);
  return { state, client, login, called };
}

const cards = (
  client: BrainClient,
  opts: {
    chosen?: BotBrain | undefined;
    onChoose?: (brain: HarnessBrain) => void;
  } = {},
) => {
  const view = rtl.render(
    <BrainCards
      client={client}
      api={api}
      totp={false}
      {...(opts.chosen ? { chosen: opts.chosen } : {})}
      {...(opts.onChoose ? { onChoose: opts.onChoose } : {})}
    />,
  );
  return rtl.within(view.container);
};
const card = (q: ReturnType<typeof rtl.within>, name: string) =>
  rtl.within(q.getByRole("listitem", { name }));
const settle = () => rtl.act(async () => {});
const click = (el: HTMLElement) => rtl.act(async () => rtl.fireEvent.click(el));

describe("each card has exactly one state and at most one button", () => {
  test("the state follows the scan: parked adapters first, then install, update, refused, ready, sign in", () => {
    expect(cardState(undefined)).toBe("checking");
    expect(cardState({ ...claude, adapter: "coming-soon" })).toBe("comingSoon");
    expect(cardState({ ...claude, adapter: "unsupported" })).toBe(
      "unsupported",
    );
    expect(cardState({ ...claude, found: "none" })).toBe("install");
    expect(cardState({ ...claude, tooOld: true })).toBe("update");
    expect(cardState({ ...claude, signIn: "refused" })).toBe("refused");
    expect(cardState(claude)).toBe("ready");
    expect(cardState({ ...claude, signIn: "signed-out" })).toBe("signIn");
    expect(cardState({ ...claude, signIn: "unknown" })).toBe("signIn");
  });

  test("before the scan answers every harness says Checking… with no button", async () => {
    const client = {
      store: createStore(),
      request: () => new Promise<never>(() => {}),
    } as unknown as BrainClient;
    const q = cards(client);
    const items = q.getAllByRole("listitem");
    expect(items).toHaveLength(8);
    for (const li of items) {
      expect(li.textContent).toContain("Checking…");
      expect(rtl.within(li).queryByRole("button")).toBeNull();
    }
  });

  test("parked harnesses (coming-soon and unsupported) are hidden once the scan arrives, and found ready ones say where", async () => {
    const h = hub();
    const q = cards(h.client as unknown as BrainClient);
    await settle();
    for (const name of ["OpenCode", "Gemini CLI", "Pi"]) {
      expect(q.queryByRole("listitem", { name })).toBeNull();
    }
    expect(
      card(q, "Codex").getByText("On this machine · 0.164.0"),
    ).toBeTruthy();
    expect(
      card(q, "Claude Code").getByText("Installed by BokyBot · 2.1.300"),
    ).toBeTruthy();
  });

  test("uninstalled, unconfigured harnesses stay hidden behind Add a brain; revealing them shows Install or Command Code snippet, and Antigravity/OpenCode hide Add account or Sign out", async () => {
    const rows: HarnessView[] = [
      claude,
      {
        id: "grok",
        found: "none",
        tooOld: false,
        signIn: "unknown",
        adapter: "ready",
      },
      {
        id: "opencode",
        found: "none",
        tooOld: false,
        signIn: "unknown",
        adapter: "ready",
        accounts: [
          {
            id: "default",
            label: "default",
            email: null,
            createdAt: 1,
            signIn: "unknown",
            ready: false,
            refused: false,
            reason: "Not installed",
          },
        ],
      },
      {
        id: "commandcode",
        found: "none",
        tooOld: false,
        signIn: "unknown",
        adapter: "ready",
      },
      {
        id: "antigravity",
        found: "managed",
        path: "/data/runtimes/antigravity/1.5.14/antigravity",
        version: "1.5.14",
        tooOld: false,
        signIn: "signed-in",
        adapter: "ready",
        accounts: [
          {
            id: "default",
            label: "Default",
            email: null,
            createdAt: 1,
            signIn: "signed-in",
            ready: true,
            refused: false,
          },
        ],
      },
    ];
    const h = hub();
    const customClient = {
      store: h.client.store,
      request: async (method: string, params: unknown) =>
        method === "runtime.scan"
          ? { harnesses: rows }
          : h.client.request(method, params),
    } as unknown as BrainClient;
    const q = cards(customClient, { onChoose: () => {} });
    await settle();
    // Installed/ready harnesses are visible; uninstalled unconfigured placeholders stay hidden.
    expect(q.queryByRole("listitem", { name: "Claude Code" })).toBeTruthy();
    expect(q.queryByRole("listitem", { name: "Antigravity" })).toBeTruthy();
    expect(q.queryByRole("listitem", { name: "Grok" })).toBeNull();
    expect(q.queryByRole("listitem", { name: "OpenCode" })).toBeNull();
    expect(q.queryByRole("listitem", { name: "Command Code" })).toBeNull();

    // Explicit "Add a brain" disclosure lets the owner reveal and install any hidden harness.
    await click(q.getByRole("button", { name: "Add a brain" }));
    await click(q.getByRole("button", { name: "Add Grok" }));
    expect(
      card(q, "Grok").getByRole("button", { name: "Install" }),
    ).toBeTruthy();

    await click(q.getByRole("button", { name: "Add a brain" }));
    await click(q.getByRole("button", { name: "Add OpenCode" }));
    expect(
      card(q, "OpenCode").getByRole("button", { name: "Install" }),
    ).toBeTruthy();

    await click(q.getByRole("button", { name: "Add a brain" }));
    await click(q.getByRole("button", { name: "Add Command Code" }));
    expect(
      card(q, "Command Code").getByText("npm install -g command-code"),
    ).toBeTruthy();
    expect(
      card(q, "Antigravity").queryByRole("button", { name: "Add account" }),
    ).toBeNull();

    rows[2] = {
      id: "opencode",
      found: "managed",
      path: "/data/runtimes/opencode/2.4.5/opencode",
      version: "2.4.5",
      tooOld: false,
      signIn: "signed-in",
      adapter: "ready",
      accounts: [
        {
          id: "default",
          label: "OpenCode",
          email: null,
          createdAt: 1,
          signIn: "signed-in",
          ready: true,
          refused: false,
        },
      ],
    };
    const q2 = cards(customClient, { onChoose: () => {} });
    await settle();
    const oc = card(q2, "OpenCode");
    expect(oc.queryByRole("button", { name: "Add account" })).toBeNull();
    expect(oc.queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  test("Codex is a full card (DF-36): signed out it offers Sign in; signed in, Use for my bots chooses Codex (OB-89)", async () => {
    const h = hub();
    const codex = parked[0] as HarnessView;
    const q = cards(h.client as unknown as BrainClient);
    await settle();
    expect(card(q, "Codex").getByText("Installed, not signed in")).toBeTruthy();
    expect(
      card(q, "Codex").getByRole("button", { name: "Sign in" }),
    ).toBeTruthy();
    codex.signIn = "signed-in";
    codex.account = "owner@example.com";
    try {
      const picked: HarnessBrain[] = [];
      const q2 = cards(h.client as unknown as BrainClient, {
        onChoose: (b) => picked.push(b),
      });
      await settle();
      const c = card(q2, "Codex");
      expect(
        c.getByText("Ready · Subscription (owner@example.com)"),
      ).toBeTruthy();
      await click(c.getByRole("button", { name: "Use for my bots" }));
      expect(picked.at(-1)).toEqual({
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
      });
    } finally {
      codex.signIn = "signed-out";
      delete codex.account;
    }
  });

  test("Not installed offers Install, shows the progress, then re-scans to the next state", async () => {
    const h = hub({ found: "none", signIn: "unknown" });
    delete h.state.claude.path;
    delete h.state.claude.version;
    const q = cards(h.client as unknown as BrainClient);
    await settle();
    const c = card(q, "Claude Code");
    expect(c.getByText("Not installed")).toBeTruthy();
    expect(c.getAllByRole("button")).toHaveLength(1);
    h.state.progress = "downloading";
    await click(c.getByRole("button", { name: "Install" }));
    expect(h.called("runtime.install")).toEqual([
      ["runtime.install", { runtimeId: "claude-code" }],
    ]);
    await rtl.waitFor(
      () => expect(c.getByRole("status").textContent).toBe("Downloading…"),
      { timeout: 2000 },
    );
    expect(c.queryByRole("button")).toBeNull();
    h.state.progress = undefined;
    h.state.claude = { ...claude, signIn: "signed-out" };
    delete h.state.claude.account;
    await rtl.waitFor(
      () => expect(c.getByText("Installed, not signed in")).toBeTruthy(),
      { timeout: 2000 },
    );
    expect(c.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  test("a version too old offers Update through the same install", async () => {
    const h = hub({ tooOld: true, version: "1.0.0" });
    const q = cards(h.client as unknown as BrainClient);
    await settle();
    const c = card(q, "Claude Code");
    expect(c.getByText("Version 1.0.0 is too old")).toBeTruthy();
    expect(c.getAllByRole("button")).toHaveLength(1);
    await click(c.getByRole("button", { name: "Update" }));
    expect(h.called("runtime.install")).toHaveLength(1);
  });

  describe("Update shows what it is doing and how it ended (DF-54)", () => {
    const old = { found: "system", version: "2.1.296", tooOld: true } as const;

    test("the progress line replaces the button on the click, before the Hub has answered", async () => {
      const h = hub(old);
      let answer = () => {};
      h.state.installGate = new Promise((resolve) => {
        answer = resolve;
      });
      const q = cards(h.client as unknown as BrainClient);
      await settle();
      const c = card(q, "Claude Code");
      expect(c.getByText("On this machine · 2.1.296")).toBeTruthy();
      await click(c.getByRole("button", { name: "Update" }));
      expect(c.getByRole("status").textContent).toBe("Waiting…");
      expect(c.queryByRole("button")).toBeNull();
      // Nothing is polled until the Hub has the install.
      expect(h.called("runtime.list")).toEqual([]);
      await rtl.act(async () => answer());
    });

    test("an install that fails keeps its reason on screen after the re-scan, and the card offers Update again", async () => {
      const h = hub(old);
      h.state.progress = "downloading";
      const q = cards(h.client as unknown as BrainClient);
      await settle();
      const c = card(q, "Claude Code");
      await click(c.getByRole("button", { name: "Update" }));
      await rtl.waitFor(
        () => expect(c.getByRole("status").textContent).toBe("Downloading…"),
        { timeout: 2000 },
      );
      const scans = h.called("runtime.scan").length;
      h.state.progress = undefined;
      h.state.error =
        "Integrity check failed for claude-code-linux-x64 2.1.312";
      await rtl.waitFor(
        () => expect(h.called("runtime.scan").length).toBe(scans + 1),
        { timeout: 2000 },
      );
      await settle();
      expect(q.getByRole("alert").textContent).toBe(
        "Integrity check failed for claude-code-linux-x64 2.1.312",
      );
      expect(c.getByRole("button", { name: "Update" })).toBeTruthy();
    });

    test("a successful Update re-scans to the managed copy, no longer too old", async () => {
      const h = hub({ ...old, signIn: "signed-out" });
      delete h.state.claude.account;
      h.state.progress = "verifying";
      const q = cards(h.client as unknown as BrainClient);
      await settle();
      const c = card(q, "Claude Code");
      await click(c.getByRole("button", { name: "Update" }));
      await rtl.waitFor(
        () => expect(c.getByRole("status").textContent).toBe("Verifying…"),
        { timeout: 2000 },
      );
      h.state.progress = undefined;
      h.state.claude = {
        ...h.state.claude,
        found: "managed",
        path: "/data/runtimes/claude-code/2.1.312/node_modules/.bin/claude",
        version: "2.1.312",
        tooOld: false,
      };
      await rtl.waitFor(
        () =>
          expect(c.getByText("Installed by BokyBot · 2.1.312")).toBeTruthy(),
        { timeout: 2000 },
      );
      expect(c.queryByText(/too old/)).toBeNull();
      expect(c.getByRole("button", { name: "Sign in" })).toBeTruthy();
      expect(q.queryByRole("alert")).toBeNull();
    });

    test("a refused or failed runtime.install says why, keeps the cards and brings the button back", async () => {
      for (const [error, text] of [
        [
          new RpcError(ErrorCode.Conflict, "busy"),
          "Claude Code is already being installed. Wait for it to finish.",
        ],
        [
          new RpcError(ErrorCode.Forbidden, "no"),
          "Only the Hub's owner can install Claude Code.",
        ],
        [
          new Error("socket closed"),
          "Couldn't start installing Claude Code. Check your connection and try again.",
        ],
      ] as const) {
        const h = hub(old);
        h.state.installFail = error as RpcError;
        const q = cards(h.client as unknown as BrainClient);
        await settle();
        const c = card(q, "Claude Code");
        await click(c.getByRole("button", { name: "Update" }));
        expect(q.getByRole("alert").textContent).toBe(text);
        expect(c.getByRole("button", { name: "Update" })).toBeTruthy();
        expect(c.queryByRole("status")).toBeNull();
        await rtl.act(async () => rtl.cleanup());
      }
    });
  });

  test("Sign in relays the CLI's link and paste box, sends the pasted code, and re-scans to Ready when the Hub reports signed in", async () => {
    const h = hub({ signIn: "signed-out" });
    // A login from before this click (another tab, a reload) is not this one.
    await h.login({
      state: "waiting",
      url: "https://claude.ai/oauth/old",
      paste: true,
    });
    const q = cards(h.client as unknown as BrainClient, { onChoose: () => {} });
    await settle();
    const c = card(q, "Claude Code");
    expect(c.getByText("Installed, not signed in")).toBeTruthy();
    await click(c.getByRole("button", { name: "Sign in" }));
    expect(h.called("runtime.login.start")).toHaveLength(1);
    expect(c.getByRole("status").textContent).toContain("Starting");
    expect(c.queryByRole("link")).toBeNull();

    await h.login({
      state: "waiting",
      url: "https://claude.ai/oauth/authorize?code=true&state=xyz",
      paste: true,
    });
    const link = c.getByRole("link", {
      name: "Open the Claude Code sign-in page",
    });
    expect(link.getAttribute("href")).toBe(
      "https://claude.ai/oauth/authorize?code=true&state=xyz",
    );
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer noopener");
    const submit = c.getByRole("button", {
      name: "Submit code",
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await rtl.act(async () =>
      rtl.fireEvent.change(c.getByLabelText("Paste the code the page shows"), {
        target: { value: "  pasted-code-1234#state " },
      }),
    );
    await click(submit);
    expect(h.called("runtime.login.submit")).toEqual([
      [
        "runtime.login.submit",
        { runtimeId: "claude-code", code: "pasted-code-1234#state" },
      ],
    ]);

    h.state.claude = claude;
    await h.login({ state: "signed-in", account: "owner@example.com" });
    await settle();
    const readyCard = card(q, "Claude Code");
    expect(
      readyCard.getByText("Ready · Subscription (owner@example.com)"),
    ).toBeTruthy();
    expect(readyCard.queryByRole("link")).toBeNull();
    expect(
      readyCard.getByRole("button", { name: "Use for my bots" }),
    ).toBeTruthy();
  });

  test("Command Code sign-in relays the CLI auth URL, masks the key input, and displays Hub-authored errors", async () => {
    const h = hub({
      id: "commandcode",
      found: "system",
      path: "/usr/local/bin/commandcode",
      version: "1.95.0",
      signIn: "signed-out",
      account: undefined,
      mode: undefined,
    });
    const q = cards(h.client as unknown as BrainClient, { onChoose: () => {} });
    await settle();
    const c = card(q, "Command Code");
    await click(c.getByRole("button", { name: "Sign in" }));

    const cliAuthUrl =
      "https://commandcode.ai/studio/auth/cli?callback=http%3A%2F%2F127.0.0.1%3A36355%2Fcallback&state=xyz";
    await h.login({
      runtimeId: "commandcode",
      state: "waiting",
      url: cliAuthUrl,
      paste: true,
    });
    const link = c.getByRole("link", { name: "Open Command Code sign-in" });
    expect(link.getAttribute("href")).toBe(cliAuthUrl);
    expect(
      c.getByText(
        "Sign in and click Authorize. If your browser shows the Manual Authentication page, copy the key and paste it below (local browsers finish automatically).",
      ),
    ).toBeTruthy();

    const input = c.getByLabelText(
      "Paste your Command Code key",
    ) as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.placeholder).toBe("Paste the key shown after authorizing");

    const submit = c.getByRole("button", {
      name: "Submit key",
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    await h.login({
      runtimeId: "commandcode",
      state: "waiting",
      url: cliAuthUrl,
      paste: true,
      error:
        "That Command Code key was invalid. Authorize again and copy the key shown on the fallback page.",
    });
    expect(c.getByRole("alert").textContent).toBe(
      "That Command Code key was invalid. Authorize again and copy the key shown on the fallback page.",
    );

    await rtl.act(async () =>
      rtl.fireEvent.change(input, { target: { value: "  user_abc123  " } }),
    );
    await click(submit);
    expect(h.called("runtime.login.submit")).toEqual([
      [
        "runtime.login.submit",
        { runtimeId: "commandcode", code: "user_abc123" },
      ],
    ]);
  });

  test("a device-code sign-in shows the code; a timed-out one says so and offers Sign in again; Cancel stops it", async () => {
    const h = hub({ signIn: "signed-out" });
    const q = cards(h.client as unknown as BrainClient);
    await settle();
    const c = card(q, "Claude Code");
    await click(c.getByRole("button", { name: "Sign in" }));
    await h.login({
      state: "waiting",
      url: "https://claude.ai/device",
      deviceCode: "ABCD-12345",
    });
    expect(c.getByText("ABCD-12345")).toBeTruthy();
    expect(c.queryByLabelText("Paste the code the page shows")).toBeNull();
    await h.login({ state: "timed-out" });
    await settle();
    expect(q.getByRole("alert").textContent).toBe(
      "Sign-in didn't finish. Try again.",
    );
    await click(c.getByRole("button", { name: "Sign in" }));
    await click(c.getByRole("button", { name: "Cancel sign-in" }));
    expect(h.called("runtime.login.cancel")).toHaveLength(1);
    expect(c.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  test("a sign-in the Hub refused (acct2) says so, though the re-scan shows the card signed out again", async () => {
    const h = hub({ signIn: "signed-out" });
    delete h.state.claude.account;
    const q = cards(h.client as unknown as BrainClient, { onChoose: () => {} });
    await settle();
    const c = card(q, "Claude Code");
    await click(c.getByRole("button", { name: "Sign in" }));
    await h.login({ state: "refused", account: "work@corp.example" });
    await settle();
    expect(q.getByRole("alert").textContent).toBe(
      "That account can't be used here. Sign in with another one.",
    );
    expect(c.getByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(c.queryByRole("button", { name: "Use for my bots" })).toBeNull();
  });

  test("an API-key login reads Ready · API key", async () => {
    const h = hub({ mode: "api-key" });
    delete h.state.claude.account;
    const q = cards(h.client as unknown as BrainClient);
    await settle();
    expect(card(q, "Claude Code").getByText("Ready · API key")).toBeTruthy();
  });

  test("Use for my bots reports the picked harness without a Hub RPC, and chosen marks the card with no button (OB-89)", async () => {
    const h = hub();
    const picked: HarnessBrain[] = [];
    const q = cards(h.client as unknown as BrainClient, {
      onChoose: (b) => picked.push(b),
    });
    await settle();
    const c = card(q, "Claude Code");
    expect(picked).toEqual([]);
    await click(c.getByRole("button", { name: "Use for my bots" }));
    expect(picked).toEqual([
      { kind: "harness", runtimeId: "claude-code", accountId: "default" },
    ]);
    expect(h.called("brain.default.set")).toEqual([]);
    const qChosen = cards(h.client as unknown as BrainClient, {
      chosen: picked[0],
      onChoose: (b) => picked.push(b),
    });
    await settle();
    const cChosen = card(qChosen, "Claude Code");
    expect(cChosen.getByText("✓ Selected for your assistant")).toBeTruthy();
    expect(cChosen.queryByRole("button")).toBeNull();
  });

  test("auto-picks a newly installed opencode runtime when no brain is chosen yet", async () => {
    let ocRow: HarnessView = {
      id: "opencode",
      found: "none",
      tooOld: false,
      signIn: "unknown",
      adapter: "ready",
    };
    const picked: HarnessBrain[] = [];
    const customClient = {
      store: createStore(),
      request: async (method: string) => {
        if (method === "runtime.scan") return { harnesses: [ocRow] };
        if (method === "runtime.install") {
          ocRow = {
            id: "opencode",
            found: "managed",
            path: "/data/runtimes/opencode/2.4.5/opencode",
            version: "2.4.5",
            tooOld: false,
            signIn: "signed-in",
            adapter: "ready",
          };
          return { ok: true };
        }
        if (method === "runtime.list") {
          return {
            runtimes: [
              { id: "opencode", status: "managed", version: "2.4.5", bots: [] },
            ],
          };
        }
        return { ok: true };
      },
    } as unknown as BrainClient;
    const q = cards(customClient, { onChoose: (b) => picked.push(b) });
    await settle();
    expect(q.queryByRole("listitem", { name: "OpenCode" })).toBeNull();
    expect(
      q.getByText(/No installed AI tools found on this Hub yet/),
    ).toBeTruthy();
    await click(q.getByRole("button", { name: "Add a brain" }));
    await click(q.getByRole("button", { name: "Add OpenCode" }));
    await click(card(q, "OpenCode").getByRole("button", { name: "Install" }));
    await rtl.waitFor(
      () =>
        expect(picked).toContainEqual({
          kind: "harness",
          runtimeId: "opencode",
          accountId: "default",
        }),
      { timeout: 2500 },
    );
  });

  test("a refused account says it can't be used, offers only Sign out, and is never marked chosen", async () => {
    const h = hub({ signIn: "refused", account: "work@corp.example" });
    const q = cards(h.client as unknown as BrainClient, {
      chosen: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
      onChoose: () => {},
    });
    await settle();
    const c = card(q, "Claude Code");
    expect(
      c.getByText("This account can't be used here (work@corp.example)"),
    ).toBeTruthy();
    expect(c.getAllByRole("button")).toHaveLength(1);
    expect(c.queryByText("✓ Your bots' brain")).toBeNull();
    h.state.claude = { ...claude, signIn: "signed-out" };
    delete h.state.claude.account;
    await click(c.getByRole("button", { name: "Sign out" }));
    expect(h.called("runtime.login.signOut")).toEqual([
      ["runtime.login.signOut", { runtimeId: "claude-code" }],
    ]);
    expect(c.getByText("Installed, not signed in")).toBeTruthy();
  });

  describe("a scan that fails or never answers leaves no card Checking… (DF-55)", () => {
    const noneChecking = (q: ReturnType<typeof rtl.within>) => {
      const items = q.getAllByRole("listitem");
      expect(items).toHaveLength(8);
      for (const li of items) {
        expect(li.textContent).not.toContain("Checking…");
        expect(li.textContent).toContain("Couldn't check");
      }
    };

    for (const [why, fail] of [
      [
        "a stale sign-in",
        new RpcError(ErrorCode.ReauthRequired, "confirm it's you"),
      ],
      ["a Hub error", new RpcError(ErrorCode.Internal, "boom")],
      ["a dropped connection", new Error("socket closed")],
    ] as const)
      test(`refused for ${why}: the cards show the error and Check again, with no sign-in prompt`, async () => {
        const h = hub();
        h.state.fail = fail;
        const view = rtl.render(
          <BrainCards
            client={h.client as unknown as BrainClient}
            api={api}
            totp={false}
          />,
        );
        const q = rtl.within(view.container);
        await settle();
        noneChecking(q);
        expect(q.getByRole("alert").textContent).toBe(
          "Couldn't check for brains on this Hub.",
        );
        // The scan only reads: it is not what waits on "Confirm it's you".
        expect(view.container.textContent).not.toContain(
          "Connecting a brain needs a recent sign-in.",
        );
        h.state.fail = undefined;
        await click(q.getByRole("button", { name: "Check again" }));
        expect(h.called("runtime.scan")).toHaveLength(2);
        expect(card(q, "Claude Code").getByText(/^Ready/)).toBeTruthy();
        expect(q.queryByRole("alert")).toBeNull();
        expect(q.queryByRole("button", { name: "Check again" })).toBeNull();
      });

    test("a scan with no answer after the time bound turns into the error and Check again", async () => {
      jest.useFakeTimers();
      try {
        const h = hub();
        // The Hub never answers until the test lets it.
        let answer = false;
        const client = {
          store: h.client.store,
          request: (method: string, params: unknown) =>
            answer
              ? h.client.request(method, params)
              : new Promise<never>(() => {}),
        };
        const q = cards(client as unknown as BrainClient);
        await settle();
        await rtl.act(async () =>
          jest.advanceTimersByTime(SCAN_TIMEOUT_MS - 1),
        );
        for (const li of q.getAllByRole("listitem"))
          expect(li.textContent).toContain("Checking…");
        expect(q.queryByRole("alert")).toBeNull();
        await rtl.act(async () => jest.advanceTimersByTime(1));
        noneChecking(q);
        expect(q.getByRole("alert").textContent).toBe(
          "Couldn't check for brains on this Hub.",
        );
        answer = true;
        await click(q.getByRole("button", { name: "Check again" }));
        expect(card(q, "Claude Code").getByText(/^Ready/)).toBeTruthy();
        expect(q.queryByRole("alert")).toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  test("an action on a stale session asks to confirm it's you, while the cards keep their states", async () => {
    const h = hub({ signIn: "signed-out" });
    delete h.state.claude.account;
    h.state.fail = new RpcError(ErrorCode.ReauthRequired, "confirm");
    h.state.failOnly = "runtime.login.start";
    const view = rtl.render(
      <BrainCards
        client={h.client as unknown as BrainClient}
        api={api}
        totp={false}
      />,
    );
    const q = rtl.within(view.container);
    await settle();
    const c = card(q, "Claude Code");
    await click(c.getByRole("button", { name: "Sign in" }));
    expect(view.container.textContent).toContain(
      "Connecting a brain needs a recent sign-in.",
    );
    expect(c.getByText("Installed, not signed in")).toBeTruthy();
    expect(view.container.textContent).not.toContain("Checking…");
  });

  test("a non-owner sees no harness card: the Hub refuses the scan and nothing is drawn", async () => {
    const h = hub();
    h.state.fail = new RpcError(ErrorCode.Forbidden, "not allowed");
    const view = rtl.render(
      <BrainCards
        client={h.client as unknown as BrainClient}
        api={api}
        totp={false}
      />,
    );
    await settle();
    expect(view.container.querySelectorAll("li")).toHaveLength(0);
    expect(view.container.textContent).toBe("");
  });
});

describe("step 2: Connect a brain", () => {
  const wizardClient = (h: ReturnType<typeof hub>, sent: unknown[] = []) =>
    ({
      ...h.client,
      providerList: async () => ({ providers: [] }),
      providerSubscriptions: async () => ({ subscriptions: [] }),
      botList: async () => ({ bots: [] }),
      botStartersCreate: async (p: unknown) => {
        sent.push(p);
        return { bots: [], primaryBotId: f.boss.id };
      },
    }) as unknown as WizardClient;
  const wizard = (client: WizardClient) => {
    const view = rtl.render(
      <OnboardingWizard
        client={client}
        api={api}
        totp={false}
        origin="http://hub.test"
        start="brain"
        onFinish={() => {}}
      />,
    );
    return rtl.within(view.container);
  };
  const continueDisabled = (q: ReturnType<typeof rtl.within>) =>
    (q.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled;

  test("Continue waits for a chosen ready brain, and the starter bots each send that brain (OB-89)", async () => {
    const h = hub({ signIn: "signed-out" });
    delete h.state.claude.account;
    const sent: unknown[] = [];
    const q = wizard(wizardClient(h, sent));
    await settle();
    expect(
      q.getByRole("heading", { name: "Which AI do you already pay for?" }),
    ).toBeTruthy();
    expect(q.queryByLabelText("API key")).toBeNull();
    expect(continueDisabled(q)).toBe(true);
    // Ready but not chosen is not enough.
    h.state.claude = claude;
    await click(
      card(q, "Claude Code").getByRole("button", { name: "Sign in" }),
    );
    await h.login({ state: "signed-in", account: "owner@example.com" });
    await settle();
    expect(continueDisabled(q)).toBe(false);
    expect(
      card(q, "Claude Code").getByText("✓ Selected for your assistant"),
    ).toBeTruthy();
    await click(q.getByRole("button", { name: "Continue" }));

    expect(
      q.getByRole("heading", { name: "Meet your assistant" }),
    ).toBeTruthy();
    expect(q.getByText("Powered by Claude Code.")).toBeTruthy();
    expect(q.queryByLabelText(/Model for/)).toBeNull();
    await click(q.getByRole("button", { name: "Finish" }));
    const bots = (sent[0] as { bots: Record<string, unknown>[] }).bots;
    expect(bots.length).toBeGreaterThan(0);
    for (const b of bots) {
      expect(b).not.toHaveProperty("model");
      expect(b.brain).toEqual({
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      });
    }
  });

  test("the Use an API key card opens today's provider form unchanged, and a tested provider is the other way to continue", async () => {
    const h = hub({ signIn: "signed-out" });
    const q = wizard(wizardClient(h));
    await settle();
    const advanced = q.getByRole("button", {
      name: "Add an API key",
    });
    expect(advanced.getAttribute("aria-expanded")).toBe("false");
    await click(advanced);
    expect(advanced.getAttribute("aria-expanded")).toBe("true");
    expect(
      q.getByRole("heading", { name: "Add a model provider" }),
    ).toBeTruthy();
    expect(q.getByLabelText("API key")).toBeTruthy();
    expect(q.getByRole("button", { name: "Add provider" })).toBeTruthy();
    expect(
      q.getByText(
        "Test a provider to see its models and choose one for your bots.",
      ),
    ).toBeTruthy();
    // No tested provider and no brain: Continue stays shut. The full API path is in
    // onboarding-wizard.test.tsx (W-02, BUG-01).
    expect(continueDisabled(q)).toBe(true);
  });

  test("an existing Boss with no model gets the chosen brain on Continue, so Finish's Conflict still lands in the app with Boss on that brain", async () => {
    const h = hub();
    const { model: _model, ...unconfigured } = f.boss;
    let boss: Bot = unconfigured;
    const updated: unknown[] = [];
    const finished: (string | undefined)[] = [];
    const client = {
      ...wizardClient(h),
      botList: async () => ({ bots: [boss], primaryBotId: boss.id }),
      botUpdate: async (p: { botId: string; brain?: BotBrain }) => {
        updated.push(p);
        if (p.brain) boss = { ...boss, brain: p.brain };
        return { bot: boss };
      },
      botStartersCreate: async () => {
        throw new RpcError(ErrorCode.Conflict, "bots exist");
      },
    } as unknown as WizardClient;
    const view = rtl.render(
      <OnboardingWizard
        client={client}
        api={api}
        totp={false}
        origin="http://hub.test"
        start="brain"
        onFinish={(_c, botId) => finished.push(botId)}
      />,
    );
    const q = rtl.within(view.container);
    await settle();
    await click(q.getByRole("button", { name: "Use for my bots" }));
    await click(q.getByRole("button", { name: "Continue" }));
    expect(updated).toEqual([
      {
        botId: boss.id,
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
      },
    ]);
    await click(q.getByRole("button", { name: "Finish" }));
    expect(finished).toEqual([f.boss.id]);
    expect(q.queryByRole("alert")).toBeNull();
    // A reload now lands in the app, not back in setup.
    expect(
      firstStep({
        passkeys: 1,
        passkeySkipped: false,
        bossHasModel: boss.model !== undefined,
        bossOnRuntime: boss.brain?.kind === "harness",
      }),
    ).toBeUndefined();
  });

  describe("the last completed choice wins", () => {
    const provider: ProviderView = {
      id: "prv_onboard00001" as ProviderView["id"],
      scope: "user",
      kind: "anthropic",
      name: "Anthropic API",
      baseUrl: "https://api.anthropic.com",
      auth: "api_key",
      models: ["claude-sonnet-4-5"],
      enabled: true,
      createdAt: 1,
      mine: true,
      hasKey: true,
    };
    const both = (h: ReturnType<typeof hub>, sent: unknown[]) =>
      ({
        ...wizardClient(h, sent),
        providerList: async () => ({ providers: [provider] }),
        providerTest: async () => ({ ok: true, models: provider.models }),
      }) as unknown as WizardClient;
    const pickModel = (q: ReturnType<typeof rtl.within>) =>
      rtl.act(async () => {
        rtl.fireEvent.change(q.getByLabelText("Model"), {
          target: { value: "claude-sonnet-4-5" },
        });
      });
    const bots = (sent: unknown[]) =>
      (sent[0] as { bots: Record<string, unknown>[] }).bots;

    test("a harness picked, then the API path completed, sends the starter bots with the API brain and hands no bot the harness", async () => {
      const h = hub();
      const sent: unknown[] = [];
      const q = wizard(both(h, sent));
      await settle();
      await click(q.getByRole("button", { name: "Use for my bots" }));
      await pickModel(q);
      await click(q.getByRole("button", { name: "Continue" }));
      expect(q.queryByText(/the brain you picked/)).toBeNull();
      await click(q.getByRole("button", { name: "Finish" }));
      expect(bots(sent).length).toBeGreaterThan(0);
      for (const b of bots(sent))
        expect(b.brain).toEqual({
          kind: "api",
          providerId: provider.id,
          model: "claude-sonnet-4-5",
        });
    });

    test("the API path completed, then a harness picked, sends the starter bots with that harness brain", async () => {
      const h = hub();
      const sent: unknown[] = [];
      const q = wizard(both(h, sent));
      await settle();
      await pickModel(q);
      await click(
        card(q, "Claude Code").getByRole("button", {
          name: "Use for my bots",
        }),
      );
      await click(q.getByRole("button", { name: "Continue" }));
      expect(q.getByText("Powered by Claude Code.")).toBeTruthy();
      await click(q.getByRole("button", { name: "Finish" }));
      expect(bots(sent).length).toBeGreaterThan(0);
      for (const b of bots(sent)) {
        expect(b).not.toHaveProperty("model");
        expect(b.brain).toEqual({
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        });
      }
    });

    test("OB-89: picking a tested provider's model replaces the harness choice and marks the API key card", async () => {
      const h = hub();
      const sent: unknown[] = [];
      const q = wizard(both(h, sent));
      await settle();
      // Claude Code was picked first.
      await click(
        card(q, "Claude Code").getByRole("button", {
          name: "Use for my bots",
        }),
      );
      expect(
        card(q, "Claude Code").getByText("✓ Selected for your assistant"),
      ).toBeTruthy();
      const apiCard = rtl.within(
        q.getByRole("region", { name: "More options · Use an API key" }),
      );
      expect(apiCard.getByText(/DeepSeek, OpenRouter, NanoGPT/)).toBeTruthy();
      // Picking a tested model replaces the harness choice and marks the API key card.
      await pickModel(q);
      await settle();
      expect(apiCard.getByText("✓ Selected for your assistant")).toBeTruthy();
      expect(
        card(q, "Claude Code").queryByText("✓ Selected for your assistant"),
      ).toBeNull();
      await click(q.getByRole("button", { name: "Continue" }));
      await click(q.getByRole("button", { name: "Finish" }));
      for (const b of bots(sent))
        expect(b.brain).toEqual({
          kind: "api",
          providerId: provider.id,
          model: "claude-sonnet-4-5",
        });
    });

    test("review 368 / OB-89: API, then a harness, then the same API model again via Use for my bots", async () => {
      const h = hub();
      const sent: unknown[] = [];
      const q = wizard(both(h, sent));
      await settle();
      await pickModel(q);
      const apiCard = rtl.within(
        q.getByRole("region", { name: "More options · Use an API key" }),
      );
      expect(apiCard.getByText("✓ Selected for your assistant")).toBeTruthy();
      const offered = () =>
        q
          .queryAllByRole("button", { name: "Use for my bots" })
          .filter((b) => !b.closest("li"))[0] as HTMLButtonElement | undefined;
      expect(offered()).toBeUndefined();
      await click(
        card(q, "Claude Code").getByRole("button", {
          name: "Use for my bots",
        }),
      );
      expect(
        card(q, "Claude Code").getByText("✓ Selected for your assistant"),
      ).toBeTruthy();
      // Switching to a harness opens the API section's Use for my bots button again.
      const apiButton = offered();
      if (!apiButton) throw new Error("no API Use for my bots button");
      await click(apiButton);
      await settle();
      expect(apiCard.getByText("✓ Selected for your assistant")).toBeTruthy();
      expect(
        card(q, "Claude Code").queryByText("✓ Selected for your assistant"),
      ).toBeNull();
      await click(q.getByRole("button", { name: "Continue" }));
      await click(q.getByRole("button", { name: "Finish" }));
      expect(bots(sent).length).toBeGreaterThan(0);
      for (const b of bots(sent))
        expect(b.brain).toEqual({
          kind: "api",
          providerId: provider.id,
          model: "claude-sonnet-4-5",
        });
    });
  });

  test("a non-owner's step shows no harness card, only the API-key link", async () => {
    const h = hub();
    h.state.fail = new RpcError(ErrorCode.Forbidden, "not allowed");
    const q = wizard(wizardClient(h));
    await settle();
    expect(q.queryByRole("list", { name: "Brains" })).toBeNull();
    expect(q.queryByText("Claude Code")).toBeNull();
    expect(q.getByRole("button", { name: "Add an API key" })).toBeTruthy();
  });
});

test("OB-89: a starter step without a picked brain disables Finish and asks to pick one", async () => {
  const sent: unknown[] = [];
  const view = rtl.render(
    <StarterBotsStep
      client={{
        providerList: async () => ({ providers: [] }),
        providerTest: async () => ({ ok: true, models: [] }),
        botList: async () => ({ bots: [] }),
        botStartersCreate: async (p) => {
          sent.push(p);
          return { bots: [], primaryBotId: f.boss.id };
        },
      }}
      onNext={() => {}}
    />,
  );
  await settle();
  const q = rtl.within(view.container);
  expect((q.getByText("Finish") as HTMLButtonElement).disabled).toBe(true);
  expect(q.getByRole("alert").textContent).toContain("Pick an AI");
});

test("a reload after setup on a runtime brain does not reopen the wizard, though the Hub has no provider", () => {
  const facts = {
    passkeys: 1,
    passkeySkipped: false,
    bossHasModel: false,
  };
  expect(firstStep({ ...facts, bossOnRuntime: true })).toBeUndefined();
  expect(firstStep(facts)).toBe("brain");
});

test("OB-89: a reload after setup with Boss on an API model does not reopen the wizard; with no brain on Boss it resumes on brain", () => {
  const facts = {
    passkeys: 1,
    passkeySkipped: false,
    bossHasModel: true,
    bossOnRuntime: false,
  };
  expect(firstStep(facts)).toBeUndefined();
  // With no brain on Boss (and no Hub default brain), setup returns to Connect a brain.
  expect(firstStep({ ...facts, bossHasModel: false })).toBe("brain");
});

describe("a sign-in left running elsewhere, and a refused start", () => {
  const AUTH =
    "https://claude.ai/oauth/authorize?z-TESTnYczPMV9D_sIXIg55Oy-xsSFjeSNO8hf3A_c8Vj000";

  for (const state of [
    "signed-in",
    "refused",
    "cancelled",
    "failed",
    "timed-out",
  ] as const) {
    test(`a ${state} event before scan hydration prevents reopening that attempt`, async () => {
      const h = hub({ signIn: "signed-out" });
      await h.login({ state, attemptId: "finished" });
      h.state.activeLogin = {
        runtimeId: "claude-code",
        state: "waiting",
        attemptId: "finished",
        url: AUTH,
        paste: true,
      };
      const q = cards(h.client as unknown as BrainClient);
      await settle();
      const c = card(q, "Claude Code");
      expect(c.queryByRole("button", { name: "Cancel sign-in" })).toBeNull();
      expect(
        c.getByRole("button", { name: "Sign in" }).hasAttribute("disabled"),
      ).toBe(false);
    });
  }

  test("an older attempt cannot close a scan's sign-in, even when its cancellation arrives later", async () => {
    const h = hub({ signIn: "signed-out" });
    await h.login({
      state: "waiting",
      attemptId: "old",
      url: "https://claude.ai/old",
    });
    h.state.activeLogin = {
      runtimeId: "claude-code",
      state: "starting",
      attemptId: "live",
    };
    const q = cards(h.client as unknown as BrainClient);
    await settle();
    const c = card(q, "Claude Code");
    expect(c.queryByRole("link")).toBeNull();
    await h.login({ state: "cancelled", attemptId: "old" });
    expect(c.getByRole("status").textContent).toContain("Starting");
    await h.login({ state: "waiting", attemptId: "live", url: AUTH });
    expect(c.getByRole("link").getAttribute("href")).toBe(AUTH);
    await h.login({ state: "cancelled", attemptId: "old" });
    expect(c.getByRole("link").getAttribute("href")).toBe(AUTH);
  });

  for (const attemptId of ["ordinary", undefined]) {
    test(`a cancellation during an ordinary start closes it ${attemptId ? "with" : "without"} an attempt id`, async () => {
      const h = hub({ signIn: "signed-out" });
      h.state.attemptId = attemptId;
      h.state.startEvents = [
        { runtimeId: "claude-code", state: "cancelled", attemptId },
      ];
      const q = cards(h.client as unknown as BrainClient);
      await settle();
      const c = card(q, "Claude Code");
      await click(c.getByRole("button", { name: "Sign in" }));
      expect(c.queryByRole("button", { name: "Cancel sign-in" })).toBeNull();
      expect(
        c.getByRole("button", { name: "Sign in" }).hasAttribute("disabled"),
      ).toBe(false);
    });
  }

  test("restart ignores the old cancellation but respects cancellation of the replacement before its reply", async () => {
    const h = hub({ signIn: "signed-out" });
    h.state.failOnly = "runtime.login.start";
    const q = cards(h.client as unknown as BrainClient);
    await settle();
    const c = card(q, "Claude Code");
    const restart = async (attemptId: string, cancelled: string) => {
      h.state.fail = new RpcError(
        ErrorCode.Conflict,
        "a sign-in is already running",
      );
      await click(c.getByRole("button", { name: "Sign in" }));
      h.state.fail = undefined;
      h.state.attemptId = attemptId;
      h.state.startEvents = [
        { runtimeId: "claude-code", state: "cancelled", attemptId: cancelled },
      ];
      await click(q.getByRole("button", { name: "Restart sign-in" }));
    };
    await restart("replacement", "old");
    expect(c.getByRole("status").textContent).toContain("Starting");
    await h.login({ state: "cancelled", attemptId: "replacement" });
    await restart("next", "next");
    expect(c.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  test("the sign-in panel offers the link, a Copy link button and the paste box", async () => {
    const prev = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text: string) => void writes.push(text) },
      configurable: true,
    });
    try {
      const h = hub({ signIn: "signed-out" });
      delete h.state.claude.account;
      const q = cards(h.client as unknown as BrainClient);
      await settle();
      const c = card(q, "Claude Code");
      await click(c.getByRole("button", { name: "Sign in" }));
      await h.login({ state: "waiting", url: AUTH, paste: true });
      const link = c.getByRole("link", {
        name: "Open the Claude Code sign-in page",
      });
      expect(link.getAttribute("href")).toBe(AUTH);
      expect(link.getAttribute("target")).toBe("_blank");
      expect(
        c.getByText(
          "Open the link (or copy it into the browser profile you want), sign in, and paste the code below.",
        ),
      ).toBeTruthy();
      await click(c.getByRole("button", { name: "Copy link" }));
      expect(writes).toEqual([AUTH]);
      expect(c.getByRole("button", { name: "Copied" })).toBeTruthy();
      expect(c.getByLabelText("Paste the code the page shows")).toBeTruthy();
      expect(c.getByRole("button", { name: "Submit code" })).toBeTruthy();
      expect(c.getByRole("button", { name: "Cancel sign-in" })).toBeTruthy();
    } finally {
      if (prev) Object.defineProperty(navigator, "clipboard", prev);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  test("Copy link without a clipboard says how to copy it instead of failing silently", async () => {
    const prev = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    try {
      const h = hub({ signIn: "signed-out" });
      delete h.state.claude.account;
      h.state.activeLogin = {
        runtimeId: "claude-code",
        state: "waiting",
        url: AUTH,
        paste: true,
      };
      const q = cards(h.client as unknown as BrainClient);
      await settle();
      const c = card(q, "Claude Code");
      await click(c.getByRole("button", { name: "Copy link" }));
      expect(c.getByText(/Couldn.t copy/)).toBeTruthy();
    } finally {
      if (prev) Object.defineProperty(navigator, "clipboard", prev);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  test("a sign-in the scan reports running (another device, a reload) shows its link and paste box, newer events win, and an older stored one never does", async () => {
    const h = hub({ signIn: "signed-out" });
    delete h.state.claude.account;
    // An event from an earlier sign-in, already in the store.
    await h.login({ state: "cancelled" });
    h.state.activeLogin = {
      runtimeId: "claude-code",
      state: "waiting",
      url: AUTH,
      paste: true,
    };
    const q = cards(h.client as unknown as BrainClient);
    await settle();
    const c = card(q, "Claude Code");
    expect(
      c
        .getByRole("link", { name: "Open the Claude Code sign-in page" })
        .getAttribute("href"),
    ).toBe(AUTH);
    expect(c.getByLabelText("Paste the code the page shows")).toBeTruthy();
    expect(c.queryByRole("button", { name: "Sign in" })).toBeNull();
    expect(h.called("runtime.login.start")).toHaveLength(0);

    // A live event after the scan replaces what the scan said.
    const next = "https://claude.ai/oauth/authorize?code=true&state=newer";
    await h.login({ state: "waiting", url: next, paste: true });
    expect(
      c
        .getByRole("link", { name: "Open the Claude Code sign-in page" })
        .getAttribute("href"),
    ).toBe(next);

    // Cancel works on the adopted sign-in.
    await click(c.getByRole("button", { name: "Cancel sign-in" }));
    expect(h.called("runtime.login.cancel")).toEqual([
      ["runtime.login.cancel", { runtimeId: "claude-code" }],
    ]);
  });

  test("a start refused because another sign-in runs says so and offers Restart sign-in, which replaces it", async () => {
    const h = hub({ signIn: "signed-out" });
    delete h.state.claude.account;
    h.state.fail = new RpcError(
      ErrorCode.Conflict,
      "a sign-in is already running",
    );
    h.state.failOnly = "runtime.login.start";
    const q = cards(h.client as unknown as BrainClient);
    await settle();
    await click(
      card(q, "Claude Code").getByRole("button", { name: "Sign in" }),
    );
    const alert = q.getByRole("alert").textContent ?? "";
    expect(alert).toContain("Another sign-in is already in progress");
    expect(alert).not.toContain("Couldn't start");
    h.state.fail = undefined;
    // The Hub stops the sign-in it replaces (its "cancelled" reaches every tab) first.
    // Only the "cancelled" so far: a render between it and "starting" must not end this one.
    h.state.startEvents = [{ runtimeId: "claude-code", state: "cancelled" }];
    await click(q.getByRole("button", { name: "Restart sign-in" }));
    expect(h.called("runtime.login.start")).toEqual([
      ["runtime.login.start", { runtimeId: "claude-code" }],
      ["runtime.login.start", { runtimeId: "claude-code", replace: true }],
    ]);
    expect(q.queryByRole("button", { name: "Restart sign-in" })).toBeNull();
    expect(q.queryByRole("alert")).toBeNull();
    // The replaced sign-in's "cancelled" was not this one's end.
    expect(card(q, "Claude Code").getByRole("status").textContent).toContain(
      "Starting",
    );
    await h.login({ state: "waiting", url: AUTH, paste: true });
    expect(
      card(q, "Claude Code").getByRole("link", {
        name: "Open the Claude Code sign-in page",
      }),
    ).toBeTruthy();
  });

  test("other refused starts are worded plainly, never the generic line", async () => {
    for (const [code, said, text] of [
      [
        ErrorCode.Conflict,
        "runtime is not installed",
        "Claude Code needs to be installed before you can sign in.",
      ],
      [
        ErrorCode.NotFound,
        "account not found",
        "That account wasn't found. Refresh and try again.",
      ],
      [
        ErrorCode.Internal,
        "Error: boom at /srv/hub/login.ts:12",
        "Couldn't start signing in to Claude Code. Check your connection and try again.",
      ],
    ] as const) {
      const h = hub({ signIn: "signed-out" });
      delete h.state.claude.account;
      h.state.fail = new RpcError(code, said);
      h.state.failOnly = "runtime.login.start";
      const q = cards(h.client as unknown as BrainClient);
      await settle();
      await click(
        card(q, "Claude Code").getByRole("button", { name: "Sign in" }),
      );
      expect(q.getByRole("alert").textContent).toBe(text);
      expect(q.queryByRole("button", { name: "Restart sign-in" })).toBeNull();
      await rtl.act(async () => rtl.cleanup());
    }
  });
});

test("shouldShowOnboardingHarness hides uninstalled unconfigured placeholders and keeps installed, configured, or chosen harnesses", () => {
  const defaultAccount = {
    id: "default",
    label: "default",
    email: null,
    createdAt: 1,
    signIn: "unknown" as const,
    ready: false,
    refused: false,
    reason: "Not installed",
  };
  const placeholder: HarnessView = {
    id: "opencode",
    found: "none",
    tooOld: false,
    signIn: "unknown",
    adapter: "ready",
    accounts: [defaultAccount],
  };
  expect(shouldShowOnboardingHarness({ harness: placeholder })).toBe(false);
  expect(
    shouldShowOnboardingHarness({ harness: placeholder, revealed: true }),
  ).toBe(true);
  expect(
    shouldShowOnboardingHarness({ harness: placeholder, chosen: true }),
  ).toBe(true);
  expect(
    shouldShowOnboardingHarness({
      harness: { ...placeholder, found: "system" },
    }),
  ).toBe(true);
  expect(
    shouldShowOnboardingHarness({
      harness: {
        ...placeholder,
        accounts: [{ ...defaultAccount, label: "Personal" }],
      },
    }),
  ).toBe(true);
});
