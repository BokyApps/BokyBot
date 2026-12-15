import { afterEach, describe, expect, test } from "bun:test";
import { createStore, RpcError } from "@bokybot/client";
import { withDom } from "@bokybot/client/testing/rtl";
import { ErrorCode } from "@bokybot/protocol";
import { MobileApp, type MobileClient } from "../src/app.ts";
import { type SharedPayload, webBridge } from "../src/bridge.ts";
import {
  type Role,
  type SectionId,
  SettingsAuth,
  SettingsService,
} from "../src/settings.ts";
import { mountScreen } from "./main.ts";
import { mountSettings } from "./settings.ts";

withDom();
afterEach(() => {
  document.body.replaceChildren();
});

const TOKEN = "session-token-abcdefghijklmnop";
const HOSTILE = '<img src=x onerror="alert(1)">';

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(2);
  }
}
const $ = <T extends Element = HTMLElement>(sel: string) =>
  document.querySelector(sel) as T | null;
const byText = (sel: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(sel)].find(
    (n) => n.textContent?.trim() === text,
  );
function submit(form: HTMLFormElement | null | undefined): void {
  form?.dispatchEvent(
    new window.Event("submit", { bubbles: true, cancelable: true }),
  );
}
function field(form: HTMLFormElement, name: string): HTMLInputElement {
  return form.querySelector(`[name="${name}"]`) as HTMLInputElement;
}
const formNamed = (name: string) =>
  $<HTMLFormElement>(`form[aria-label="${name}"]`);

/** Answers every method the drawer calls, with a little hostile text mixed in. */
function fakeHub(overrides: Record<string, (params: unknown) => unknown> = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const answers: Record<string, (params: unknown) => unknown> = {
    "push.preferences.get": () => ({
      preferences: {
        messages: true,
        approvals: true,
        errors: false,
        routines: true,
        tasks: true,
      },
    }),
    "push.preferences.set": () => ({}),
    "bot.list": () => ({
      bots: [
        { id: "bot_a", name: HOSTILE, instructions: "be kind" },
        { id: "bot_b", name: "Helper" },
      ],
    }),
    "modelPreset.list": () => ({
      modelPresets: [{ id: "mp_1", name: "Fast", model: "m-1" }],
    }),
    "provider.list": () => ({
      providers: [
        {
          id: "prov_1",
          name: "OpenAI",
          kind: "openai-compatible",
          enabled: true,
          hasKey: true,
        },
      ],
    }),
    "runtime.list": () => ({
      runtimes: [{ id: "codex", status: "managed", version: "1.0" }],
    }),
    "capability.list": () => ({
      selections: { stt: { model: "whisper" } },
      offers: [],
    }),
    "usage.get": () => ({
      days: [
        { day: "2026-12-14", requests: 3, inputTokens: 10, outputTokens: 5 },
      ],
      dailyTokens: null,
    }),
    "vault.list": () => ({
      items: [
        { id: "sec_1", name: "Stripe", type: "api_key", status: "active" },
      ],
    }),
    "vault.reveal": () => ({
      values: { type: "api_key", key: "sk-revealed-value" },
    }),
    "bridge.list": () => ({
      apps: [
        {
          id: "app_1",
          name: "Zapier",
          slug: "zapier",
          enabled: true,
          botIds: ["bot_b"],
          tokenPrefix: "bbx_ab",
          webhookUrl: "https://hooks.example/x",
        },
      ],
    }),
    "bridge.create": () => ({
      app: {},
      token: "bbx_one-time-token-value",
      webhookSecret: "whsec_one-time",
    }),
    "mcpServer.list": () => ({ servers: [], catalogue: [] }),
    "git.account.list": () => ({ accounts: [] }),
    "composio.status": () => ({ status: { connected: false, links: [] } }),
    "connector.list": () => ({ connectors: [], catalogue: [] }),
    "wiki.list": () => ({
      pages: [{ slug: "home", title: "Home", summary: HOSTILE }],
    }),
    "wiki.pending": () => ({ writes: [] }),
    "recall.list": () => ({ provider: null, editable: false, memories: [] }),
    "registry.list": () => ({
      entries: [
        {
          name: "pdf",
          description: "PDF tools",
          kind: "skill",
          installed: false,
          updateAvailable: false,
        },
      ],
    }),
    "hub.settings.get": () => ({
      features: {
        sharing: true,
        routines: false,
        projects: true,
        devices: true,
      },
      runtimeSandbox: false,
    }),
    "hub.settings.set": () => ({}),
    "hub.update.status": () => ({
      state: "idle",
      canApply: false,
      currentVersion: "1.2.3",
      latestVersion: null,
    }),
    "hub.config.get": () => ({
      restartRequired: false,
      entries: [
        {
          key: "providerKey",
          source: "env",
          redacted: true,
          value: "should-not-show",
        },
      ],
    }),
    "skill.proposals": () => ({ proposals: [] }),
    ...overrides,
  };
  const request = async (method: string, params: unknown) => {
    calls.push({ method, params });
    const answer = answers[method];
    if (!answer) return {};
    return answer(params);
  };
  return { calls, request };
}

/** Records `/api/auth/*` calls; answers like a Hub that knows this owner or member. */
function fakeAuth(role: Role) {
  const calls: { path: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    calls.push({ path, init });
    if (path === "/api/auth/state")
      return Response.json({
        claimed: true,
        signedIn: true,
        loginName: "sarel",
        totp: false,
        role,
      });
    if (path === "/api/auth/passkeys")
      return Response.json({
        passkeys: [{ id: "pk_1", label: HOSTILE, createdAt: 1 }],
      });
    if (path === "/api/auth/members")
      return Response.json({
        members: [
          {
            userId: "usr_o",
            loginName: "sarel",
            role: "owner",
            disabled: false,
            createdAt: 1,
          },
          {
            userId: "usr_a",
            loginName: "anna",
            role: "member",
            disabled: false,
            createdAt: 2,
          },
        ],
      });
    if (path === "/api/auth/invites") {
      if (init.method === "POST")
        return Response.json(
          {
            inviteId: "inv_1",
            link: "https://hub.example/invite#token=abcdefghijklmnopqrstu",
            expiresAt: 9,
          },
          { status: 201 },
        );
      return Response.json({ invites: [] });
    }
    return Response.json({ ok: true });
  };
  return { calls, fetch };
}

function setup(
  role: Role,
  options: {
    hub?: ReturnType<typeof fakeHub>;
    confirm?: boolean;
    revealMs?: number;
  } = {},
) {
  const root = document.createElement("section");
  root.id = "settings";
  const opener = document.createElement("button");
  opener.id = "settings-open";
  document.body.append(opener, root);
  const hub = options.hub ?? fakeHub();
  const auth = fakeAuth(role);
  let signedOut = 0;
  let pushEnabled = 0;
  const screen = mountSettings({
    root,
    opener,
    service: (prompt) =>
      new SettingsService({
        client: {
          store: createStore(),
          user: { id: "usr_o", role },
          request: hub.request,
        },
        auth: new SettingsAuth({
          hubBase: "https://hub.example",
          fetch: auth.fetch,
          credential: { kind: "token", token: async () => TOKEN },
        }),
        prompt,
      }),
    enablePush: async () => {
      pushEnabled++;
    },
    onSignedOut: async () => {
      signedOut++;
    },
    confirm: () => options.confirm ?? true,
    revealMs: options.revealMs ?? 30_000,
  });
  return {
    root,
    opener,
    hub,
    auth,
    screen,
    signedOut: () => signedOut,
    pushEnabled: () => pushEnabled,
  };
}

async function openAt(s: ReturnType<typeof setup>, id: SectionId) {
  await s.screen.open(id);
  await until(() => $("#settings-panel")?.dataset.section === id);
}

describe("the Settings drawer", () => {
  test("is a closed, labelled dialog until opened; Escape closes it and returns focus", async () => {
    const s = setup("member");
    expect(s.root.hidden).toBe(true);
    expect(s.opener.getAttribute("aria-expanded")).toBe("false");
    expect(s.root.getAttribute("role")).toBe("dialog");
    expect(s.root.getAttribute("aria-labelledby")).toBe("settings-title");
    await openAt(s, "account");
    expect(s.root.hidden).toBe(false);
    expect(s.opener.getAttribute("aria-expanded")).toBe("true");
    s.root.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(s.root.hidden).toBe(true);
    expect(s.screen.isOpen).toBe(false);
    expect($("#settings-panel")?.childElementCount).toBe(0);
  });

  test("a member sees seven sections and can't open an owner-only one", async () => {
    const s = setup("member");
    await openAt(s, "account");
    const nav = [...document.querySelectorAll("#settings-nav button")].map(
      (b) => (b as HTMLElement).dataset.section,
    );
    expect(nav).toEqual([
      "account",
      "notifications",
      "bots",
      "devices",
      "vault",
      "connectors",
      "memory",
    ]);
    await s.screen.open("people");
    await until(() => $("#settings-panel")?.dataset.section === "account");
    expect(s.auth.calls.some((c) => c.path === "/api/auth/members")).toBe(
      false,
    );
  });

  test("the owner opens all ten sections; each renders with no error and no parsed HTML", async () => {
    const s = setup("owner");
    await openAt(s, "account");
    const ids = [...document.querySelectorAll("#settings-nav button")].map(
      (b) => (b as HTMLElement).dataset.section as SectionId,
    );
    expect(ids).toHaveLength(10);
    for (const id of ids) {
      ($(`#settings-nav button[data-section="${id}"]`) as HTMLElement).click();
      await until(() => $("#settings-panel")?.dataset.section === id);
      await until(() => !$("#settings-panel")?.hasAttribute("aria-busy"));
      expect([id, $("#settings-panel .error")?.textContent]).toEqual([
        id,
        undefined,
      ]);
      expect(
        $(`#settings-nav button[data-section="${id}"]`)?.getAttribute(
          "aria-current",
        ),
      ).toBe("page");
      // Hostile names stay text.
      expect(document.querySelector("img")).toBeNull();
    }
    // The redacted config value never reached the page.
    expect(document.body.textContent).not.toContain("should-not-show");
    expect(document.body.textContent).toContain("hidden");
  });

  test("a hostile bot name is shown as text, not markup", async () => {
    const s = setup("member");
    await openAt(s, "bots");
    expect($("#settings-panel")?.textContent).toContain(HOSTILE);
    expect(document.querySelector("img")).toBeNull();
    expect(s.root.querySelector("script")).toBeNull();
  });
});

describe("step-up and secrets", () => {
  test("reveal asks to confirm it's you, re-authenticates with Bearer, shows the value, then hides it", async () => {
    let reveals = 0;
    const hub = fakeHub({
      "vault.reveal": () => {
        reveals++;
        if (reveals === 1)
          throw new RpcError(ErrorCode.ReauthRequired, "reauth");
        return { values: { type: "api_key", key: "sk-revealed-value" } };
      },
    });
    const s = setup("member", { hub, revealMs: 40 });
    await openAt(s, "vault");
    (
      s.root.querySelector('[data-action="reveal"]') as HTMLButtonElement
    ).click();
    await until(() => $("#settings-reauth")?.hidden === false);
    const password = $<HTMLInputElement>("#settings-reauth-password");
    if (!password) throw new Error("no password field");
    password.value = "my password";
    submit($<HTMLFormElement>("#settings-reauth"));
    await until(() => $("[data-revealed]") !== null);
    expect($("[data-revealed]")?.textContent).toContain("sk-revealed-value");
    expect(password.value).toBe("");
    expect($("#settings-reauth")?.hidden).toBe(true);
    const reauth = s.auth.calls.find((c) => c.path === "/api/auth/reauth");
    expect(reauth?.init.method).toBe("POST");
    expect(
      (reauth?.init.headers as Record<string, string> | undefined)
        ?.authorization,
    ).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(reauth?.init.body))).toEqual({
      password: "my password",
    });
    expect(reveals).toBe(2);
    // Gone on its own.
    await until(() => $("[data-revealed]") === null);
    expect(document.body.textContent).not.toContain("sk-revealed-value");
  });

  test("cancelling the prompt reveals nothing and says so", async () => {
    const hub = fakeHub({
      "vault.reveal": () => {
        throw new RpcError(ErrorCode.ReauthRequired, "reauth");
      },
    });
    const s = setup("member", { hub });
    await openAt(s, "vault");
    (
      s.root.querySelector('[data-action="reveal"]') as HTMLButtonElement
    ).click();
    await until(() => $("#settings-reauth")?.hidden === false);
    ($("#settings-reauth-cancel") as HTMLButtonElement).click();
    await until(() => $("#settings-status")?.textContent === "Cancelled.");
    expect($("[data-revealed]")).toBeNull();
  });

  test("linking an app shows its token once, with the chosen bots, until Done or close", async () => {
    const s = setup("member");
    await openAt(s, "connectors");
    const f = formNamed("Link an app");
    if (!f) throw new Error("no form");
    field(f, "name").value = "Make";
    field(f, "webhookUrl").value = "https://hooks.example/make";
    field(f, "bot:bot_b").checked = true;
    submit(f);
    await until(() => $("[data-secret]") !== null);
    const create = s.hub.calls.find((c) => c.method === "bridge.create");
    expect(create?.params).toEqual({
      name: "Make",
      botIds: ["bot_b"],
      webhookUrl: "https://hooks.example/make",
      generateWebhookSecret: true,
    });
    expect($("#settings-notice")?.textContent).toContain(
      "bbx_one-time-token-value",
    );
    expect($("#settings-notice")?.textContent).toContain("whsec_one-time");
    (s.root.querySelector('[data-action="dismiss"]') as HTMLElement).click();
    expect($("[data-secret]")).toBeNull();

    // Again, then close the drawer: the token goes with it.
    submit(formNamed("Link an app"));
    await until(() => $("[data-secret]") !== null);
    s.screen.close();
    expect(document.body.textContent).not.toContain("bbx_one-time-token-value");
  });

  test("a new invite link is shown once and created over Bearer", async () => {
    const s = setup("owner");
    await openAt(s, "people");
    await until(() => $("#settings-invite-create") !== null);
    ($("#settings-invite-create") as HTMLButtonElement).click();
    await until(() => $("[data-secret]") !== null);
    expect($("[data-secret]")?.textContent).toBe(
      "https://hub.example/invite#token=abcdefghijklmnopqrstu",
    );
    const post = s.auth.calls.find(
      (c) => c.path === "/api/auth/invites" && c.init.method === "POST",
    );
    expect(
      (post?.init.headers as Record<string, string> | undefined)?.authorization,
    ).toBe(`Bearer ${TOKEN}`);
  });
});

describe("actions", () => {
  test("disabling a member posts to the Hub; the owner has no disable button", async () => {
    const s = setup("owner");
    await openAt(s, "people");
    await until(() => byText("button", "Disable") !== undefined);
    expect(
      [...document.querySelectorAll("button")].filter(
        (b) => b.textContent === "Disable",
      ),
    ).toHaveLength(1);
    byText("button", "Disable")?.click();
    await until(() =>
      s.auth.calls.some((c) => c.path === "/api/auth/members/disable"),
    );
    const call = s.auth.calls.find(
      (c) => c.path === "/api/auth/members/disable",
    );
    expect(JSON.parse(String(call?.init.body))).toEqual({
      userId: "usr_a",
      disabled: true,
    });
  });

  test("sign out everywhere needs a confirm, then signs this app out", async () => {
    const no = setup("member", { confirm: false });
    await openAt(no, "account");
    ($("#settings-logout-everywhere") as HTMLButtonElement).click();
    await Bun.sleep(5);
    expect(
      no.auth.calls.some((c) => c.path === "/api/auth/logout-everywhere"),
    ).toBe(false);
    no.screen.close();
    document.body.replaceChildren();

    const yes = setup("member");
    await openAt(yes, "account");
    ($("#settings-logout-everywhere") as HTMLButtonElement).click();
    await until(() => yes.signedOut() === 1);
    expect(
      yes.auth.calls.some((c) => c.path === "/api/auth/logout-everywhere"),
    ).toBe(true);
  });

  test("a password change clears the fields and signs this app out", async () => {
    const s = setup("member");
    await openAt(s, "account");
    const f = formNamed("Change password");
    if (!f) throw new Error("no form");
    field(f, "current").value = "old password";
    field(f, "next").value = "a brand new passphrase";
    submit(f);
    expect(field(f, "current").value).toBe("");
    expect(field(f, "next").value).toBe("");
    await until(() => s.signedOut() === 1);
    const call = s.auth.calls.find((c) => c.path === "/api/auth/password");
    expect(JSON.parse(String(call?.init.body))).toEqual({
      current: "old password",
      next: "a brand new passphrase",
    });
  });

  test("notification categories and feature switches save as they change", async () => {
    const s = setup("owner");
    await openAt(s, "notifications");
    const messages = $<HTMLInputElement>('input[name="messages"]');
    if (!messages) throw new Error("no checkbox");
    expect(messages.checked).toBe(true);
    messages.checked = false;
    messages.dispatchEvent(new window.Event("change"));
    await until(() =>
      s.hub.calls.some((c) => c.method === "push.preferences.set"),
    );
    expect(
      s.hub.calls.find((c) => c.method === "push.preferences.set")?.params,
    ).toEqual({ messages: false });
    // One change at a time: wait for the save (and its re-render) to finish.
    await until(() => $("#settings-status")?.textContent === "Saved");
    await until(() => !$("#settings-panel")?.hasAttribute("aria-busy"));
    ($("#settings-push-enable") as HTMLButtonElement).click();
    await until(() => s.pushEnabled() === 1);

    ($('#settings-nav button[data-section="advanced"]') as HTMLElement).click();
    await until(() => $("#settings-panel")?.dataset.section === "advanced");
    const routines = $<HTMLInputElement>('input[name="routines"]');
    if (!routines) throw new Error("no switch");
    routines.checked = true;
    routines.dispatchEvent(new window.Event("change"));
    await until(() => s.hub.calls.some((c) => c.method === "hub.settings.set"));
    expect(
      s.hub.calls.find((c) => c.method === "hub.settings.set")?.params,
    ).toEqual({ key: "routines", value: true });
  });

  test("editing a bot sends its fields; a chosen model preset goes too", async () => {
    const s = setup("member");
    await openAt(s, "bots");
    const f = formNamed("Edit Helper");
    if (!f) throw new Error("no form");
    field(f, "instructions").value = "answer briefly";
    (f.querySelector('[name="modelPresetId"]') as HTMLSelectElement).value =
      "mp_1";
    submit(f);
    await until(() => s.hub.calls.some((c) => c.method === "bot.update"));
    expect(s.hub.calls.find((c) => c.method === "bot.update")?.params).toEqual({
      botId: "bot_b",
      name: "Helper",
      instructions: "answer briefly",
      personality: "",
      visibility: "personal",
      modelPresetId: "mp_1",
    });
  });
});

describe("the screen", () => {
  test("Settings is disabled until signed in, then opens the drawer", async () => {
    document.documentElement.innerHTML = await Bun.file(
      new URL("./index.html", import.meta.url),
    ).text();
    const client: MobileClient = {
      store: createStore(),
      state: "live",
      connect: async () => {},
      close: async () => {},
      request: async (method) =>
        method === "push.preferences.get" ? { preferences: {} } : { bots: [] },
      chatSend: async () => ({ conversationId: "conv_one" }),
    };
    const bridge = {
      ...webBridge(),
      platform: "android" as const,
      onShared: (_handler: (payload: SharedPayload) => void) => () => {},
      openAuthSession: async (url: string) =>
        `bokybot://auth?state=${new URL(url).searchParams.get("state")}&code=ABCDEFGHIJKLMNOP`,
    };
    mountScreen(
      bridge,
      (options) =>
        new MobileApp({
          ...options,
          createClient: () => client,
          fetch: async () => Response.json({ token: TOKEN }),
        }),
      "https://localhost",
    );
    const open = $<HTMLButtonElement>("#settings-open");
    expect(open?.disabled).toBe(true);
    ($("#hub") as HTMLInputElement).value = "https://entered.example";
    ($("#signin") as HTMLButtonElement).click();
    await until(() => $("#status")?.textContent === "Signed in");
    expect(open?.disabled).toBe(false);
    open?.click();
    await until(() => $("#settings-panel")?.dataset.section === "account");
    expect($("#settings")?.hidden).toBe(false);
    // Signing out closes it.
    ($("#signout") as HTMLButtonElement).click();
    await until(() => $("#status")?.textContent === "Signed out");
    expect($("#settings")?.hidden).toBe(true);
    expect(open?.disabled).toBe(true);
  });

  test("late vault.reveal response after closing Settings does not render the secret", async () => {
    let releaseReveal!: (value: unknown) => void;
    const pendingReveal = new Promise((resolve) => {
      releaseReveal = resolve;
    });
    const s = setup({
      rpc: (method) => {
        if (method === "vault.list") {
          return {
            items: [
              {
                id: "vlt_late",
                name: "Late key",
                kind: "api_key",
                createdAt: 1,
                updatedAt: 1,
              },
            ],
          };
        }
        if (method === "secret.list") return { secrets: [] };
        if (method === "vault.reveal") return pendingReveal;
        return {};
      },
    });
    await s.drawer.open("vault");
    await until(() => Boolean($('[data-action="reveal"]')));
    ($('[data-action="reveal"]') as HTMLButtonElement).click();
    s.drawer.close();
    releaseReveal({ values: { key: "never-render-after-close" } });
    await Bun.sleep(20);
    expect($("#settings")?.textContent ?? "").not.toContain(
      "never-render-after-close",
    );
    expect($('[data-secret=""]')).toBeNull();
  });
});
