import { HubClient } from "@bokybot/client";
import { App } from "@capacitor/app";
import { MobileApp, type MobileAppOptions } from "../src/app.ts";
import type { NativeBridge } from "../src/bridge.ts";
import { parseDeepLink } from "../src/deeplink.ts";
import { validateHubBase } from "../src/login.ts";
import { currentBridge, nativeFetch, nativeSocket } from "../src/native.ts";
import { SettingsService } from "../src/settings.ts";
import { buildShareDraft } from "../src/share.ts";
import { mountSettings } from "./settings.ts";

/** The native shell and the Hub-served page use the same screen and client logic. */
export function mountScreen(
  bridge: NativeBridge = currentBridge(),
  createApp: (options: MobileAppOptions) => MobileApp = (options) =>
    new MobileApp(options),
  origin = location.origin,
): void {
  function el<T extends HTMLElement>(id: string): T {
    const node = document.getElementById(id);
    if (!node) throw new Error(`this page has no #${id}`);
    return node as T;
  }
  const hubInput = el<HTMLInputElement>("hub");
  const status = el<HTMLParagraphElement>("status");
  const conversations = el<HTMLElement>("conversations");
  const messages = el<HTMLDivElement>("messages");
  const draft = el<HTMLTextAreaElement>("draft");
  const signin = el<HTMLButtonElement>("signin");
  const signout = el<HTMLButtonElement>("signout");
  const voice = el<HTMLButtonElement>("voice");
  const push = el<HTMLButtonElement>("push");
  const send = el<HTMLButtonElement>("send");
  const settingsOpen = el<HTMLButtonElement>("settings-open");
  const settingsRoot = el<HTMLElement>("settings");
  const native = bridge.platform !== "web";
  let app: MobileApp | undefined;
  let offStore: (() => void) | undefined;
  let busy = false;

  function say(text: string): void {
    status.textContent = text;
  }
  function controls(): void {
    const connected = app?.client !== undefined;
    hubInput.disabled = busy || connected;
    signin.disabled = busy || connected;
    signout.disabled = busy || !connected;
    send.disabled = busy || !connected;
    voice.disabled = busy || !connected;
    push.disabled = busy || !connected;
    settingsOpen.disabled = busy || !connected;
  }
  function render(): void {
    conversations.replaceChildren(
      ...(app?.conversations() ?? []).map((c) => {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = c.title || "Chat";
        if (c.id === app?.conversationId)
          button.setAttribute("aria-current", "true");
        button.addEventListener("click", () => {
          app?.select(c.id);
          render();
        });
        return button;
      }),
    );
    messages.replaceChildren(
      ...(app?.messages() ?? []).map((m) => {
        const node = document.createElement("div");
        node.className = "message";
        node.dataset.role = m.role;
        node.textContent = m.text;
        return node;
      }),
    );
    messages.scrollTop = messages.scrollHeight;
    controls();
  }
  function build(): MobileApp {
    const hubBase = validateHubBase(hubInput.value.trim()).origin;
    if (!native && hubBase !== origin)
      throw new Error("Open this page on your Hub to sign in.");
    return createApp({
      bridge,
      hubBase,
      ...(native ? { fetch: nativeFetch } : {}),
      createClient: ({ url, credential }) =>
        new HubClient({
          url,
          ...(credential.kind === "cookie"
            ? { session: true }
            : {
                sessionToken: async () => (await credential.token()) ?? "",
                hubKeyStore: bridge.secureStore,
                webSocket: nativeSocket,
              }),
          clientInfo: { name: "mobile", version: "0.0.0" },
          cache: false,
        }),
      openHubPage: async () => {
        window.open(`${hubBase}/`, "_blank", "noopener");
      },
    });
  }
  async function action(
    work: () => Promise<void>,
    failure: string,
  ): Promise<void> {
    if (busy) return;
    busy = true;
    controls();
    try {
      await work();
    } catch {
      // Network/plugin exceptions can contain credentials. Only render our own messages.
      say(failure);
    } finally {
      busy = false;
      render();
    }
  }
  function watch(): void {
    offStore?.();
    offStore = app?.client?.store.subscribe(render);
    try {
      localStorage.setItem("boky.mobile.hub", app?.hubBase ?? "");
    } catch {}
    say("Signed in");
  }
  signin.addEventListener("click", () => {
    void action(async () => {
      app = build();
      say("Waiting for sign-in…");
      await app.signIn();
      watch();
    }, "Sign-in failed. Check the Hub address and try again. If its key changed, verify the Hub before resetting app storage.");
  });
  /** Local sign-out: the token, the connection, the draft and an open Settings all go. */
  async function signOutHere(): Promise<void> {
    settings.close();
    await app?.signOut();
    offStore?.();
    offStore = undefined;
    draft.value = "";
  }
  const settings = mountSettings({
    root: settingsRoot,
    opener: settingsOpen,
    service: (prompt) => {
      const client = app?.client;
      if (!app || !client) return undefined;
      return new SettingsService({
        client,
        auth: app.settingsAuth(),
        prompt,
      });
    },
    enablePush: async () => {
      await app?.enablePush();
    },
    // Sign out everywhere or a new password ended this session on the Hub too.
    onSignedOut: async () => {
      await signOutHere();
      render();
      say("Signed out. Sign in again.");
    },
  });
  signout.addEventListener("click", () => {
    void action(async () => {
      await signOutHere();
      say("Signed out");
    }, "Sign-out failed. Try again.");
  });
  el<HTMLFormElement>("composer").addEventListener("submit", (event) => {
    event.preventDefault();
    const text = draft.value;
    void action(async () => {
      if (!app) return;
      await app.send(text);
      if (draft.value === text) draft.value = "";
      say("Sent");
    }, "The message could not be sent. Your draft is still here.");
  });
  voice.addEventListener("click", () => {
    void action(async () => {
      say("Recording for up to 30 seconds…");
      await app?.sendVoiceNote();
      say("Voice note sent");
    }, "The voice note could not be sent. Check microphone permission and your Hub's voice provider.");
  });
  push.addEventListener("click", () => {
    void action(async () => {
      await app?.enablePush();
      say("Notifications enabled");
    }, "Notifications could not be enabled. Check permission and select a UnifiedPush distributor.");
  });
  bridge.onShared((payload) => {
    const text = buildShareDraft(payload);
    if (text === "") return;
    draft.value = text;
    say("Shared text is ready. Review it and press Send.");
  });
  if (native) {
    const prefill = (url: string) => {
      const link = parseDeepLink(url, app?.conversations());
      if (!link) return;
      if (link.conversationId) app?.select(link.conversationId);
      draft.value = link.text;
      say("Shared text is ready. Review it and press Send.");
      render();
    };
    void App.addListener("appUrlOpen", ({ url }) => prefill(url)).catch(
      () => {},
    );
    void App.getLaunchUrl()
      .then((link) => {
        if (link) prefill(link.url);
      })
      .catch(() => {});
    void App.addListener("appStateChange", ({ isActive }) => {
      const client = app?.client;
      if (!client) return;
      if (isActive)
        void client
          .connect()
          .catch(() => say("Reconnect failed. Sign in again."));
      else void client.close();
    }).catch(() => {});
  }
  let saved = "";
  try {
    saved = localStorage.getItem("boky.mobile.hub") ?? "";
  } catch {}
  hubInput.value = native ? saved : origin;
  say("Enter your Hub address to sign in");
  controls();
  if (native && saved) {
    void action(async () => {
      app = build();
      if (await app.restore()) watch();
    }, "Your session could not be restored. Sign in again.");
  }
}

if (typeof document !== "undefined" && document.getElementById("composer"))
  mountScreen();
