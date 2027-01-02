/**
 * H-10's screens, rendered from props: first-run setup (W-01), the sign-in form, and the
 * account panel.
 */
import { describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AndroidBridgeProvider,
  type AndroidNative,
  detectAndroidBridge,
} from "../android/android-bridge.ts";
import {
  type DesktopAction,
  type DesktopBridge,
  DesktopBridgeProvider,
  type DesktopStatus,
} from "../desktop/desktop-bridge.ts";
import { QrCode } from "../shared/QrCode.tsx";
import { AccountPanel, PASSKEY_NAG_KEY } from "./AccountPanel.tsx";
import { AuthScreen } from "./AuthScreen.tsx";
import { authApi } from "./auth-api.ts";

withDom();

/** A fake shell that answers `hello`. */
function android(features: readonly string[]) {
  const posted: Record<string, unknown>[] = [];
  const native: AndroidNative = {
    postMessage(message) {
      posted.push(JSON.parse(message) as Record<string, unknown>);
    },
    onmessage: null,
  };
  const bridge = detectAndroidBridge({ BokyAndroid: native });
  if (!bridge) throw new Error("bridge missing");
  native.onmessage?.({
    data: JSON.stringify({ type: "hello", version: 1, features }),
  });
  return { bridge, posted };
}

const offline = authApi({
  fetch: async () => new Response("{}", { status: 500 }),
});

describe("auth screens", () => {
  test("an unclaimed Hub opens on step 1, creating the admin: a username and the password twice, no claim code", () => {
    const html = renderToStaticMarkup(
      <AuthScreen api={offline} mode="setup" onSignedIn={() => {}} />,
    );
    expect(html).toContain("Create your admin account");
    expect(html).toContain("Username");
    expect(html).toContain("Confirm password");
    expect(html.match(/autoComplete="new-password"/g)).toHaveLength(2);
    expect(html).not.toMatch(/claim code/i);
  });

  test("setup sends nothing while the two passwords differ, then creates the admin and signs in", async () => {
    const sent: unknown[] = [];
    const api = authApi({
      fetch: async (url, init) => {
        sent.push({ url, body: JSON.parse(String(init?.body)) });
        return new Response("{}", { status: 201 });
      },
    });
    let signedIn = 0;
    const view = rtl.render(
      <AuthScreen api={api} mode="setup" onSignedIn={() => signedIn++} />,
    );
    const q = rtl.within(view.container);
    const fill = (label: string, value: string) =>
      rtl.fireEvent.change(q.getByLabelText(label), { target: { value } });
    fill("Username", "sarel");
    fill("Password", "correct horse battery staple");
    fill("Confirm password", "correct horse battery stapel");
    await rtl.act(async () => {
      rtl.fireEvent.submit(view.container.querySelector("form") as Element);
    });
    expect((await q.findByRole("alert")).textContent).toContain("don't match");
    expect(sent).toEqual([]);
    fill("Confirm password", "correct horse battery staple");
    await rtl.act(async () => {
      rtl.fireEvent.submit(view.container.querySelector("form") as Element);
    });
    expect(sent).toEqual([
      {
        url: "/api/setup/admin",
        body: { username: "sarel", password: "correct horse battery staple" },
      },
    ]);
    expect(signedIn).toBe(1);
    view.unmount();
  });

  test("the sign-in screen offers a passkey only where the browser can use one", () => {
    const without = renderToStaticMarkup(
      <AuthScreen api={offline} mode="signin" onSignedIn={() => {}} />,
    );
    expect(without).not.toContain("passkey</button>");
    const withKeys = authApi({
      fetch: offline as never,
      webAuthn: { create: async () => ({}), get: async () => ({}) },
    });
    const html = renderToStaticMarkup(
      <AuthScreen api={withKeys} mode="signin" onSignedIn={() => {}} />,
    );
    expect(html).toContain("Sign in with a passkey");
    expect(html).toContain("current-password");
  });

  test("the Android shell's passkey button asks native instead of calling WebAuthn", async () => {
    const a = android(["signin"]);
    let passkeys = 0;
    const api = {
      ...authApi({ fetch: async () => new Response("{}") }),
      passkeysAvailable: false,
      loginWithPasskey: async () => {
        passkeys++;
        return { ok: true } as const;
      },
    };
    const view = rtl.render(
      <AndroidBridgeProvider value={a.bridge}>
        <AuthScreen api={api} mode="signin" onSignedIn={() => {}} />
      </AndroidBridgeProvider>,
    );
    const q = rtl.within(view.container);
    const button = await q.findByRole("button", {
      name: "Sign in with passkey (opens your browser)",
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(button);
    });
    expect(a.posted).toContainEqual({ type: "signin" });
    expect(passkeys).toBe(0);
    expect(view.container.textContent).toContain(
      "Finish signing in in your browser",
    );
  });

  test("without the signin feature the passkey button keeps its browser label", () => {
    const a = android(["open"]);
    const api = authApi({
      fetch: async () => new Response("{}"),
      webAuthn: { create: async () => ({}), get: async () => ({}) },
    });
    const html = renderToStaticMarkup(
      <AndroidBridgeProvider value={a.bridge}>
        <AuthScreen api={api} mode="signin" onSignedIn={() => {}} />
      </AndroidBridgeProvider>,
    );
    expect(html).toContain("Sign in with a passkey");
    expect(html).not.toContain("opens your browser");
    expect(a.posted).toEqual([{ type: "hello" }]);
  });

  test("the account panel renders before the Hub answers", () => {
    const html = renderToStaticMarkup(
      <AccountPanel api={offline} onSignedOut={() => {}} />,
    );
    expect(html).toContain("Passkeys");
    expect(html).toContain("Sign out everywhere");
  });

  test("with no passkey, Settings nags until one exists, and Dismiss hides it for this browser", async () => {
    const answers = (passkeys: unknown[]) =>
      authApi({
        fetch: async (url) =>
          Response.json(
            url === "/api/auth/state"
              ? { claimed: true, signedIn: true, loginName: "sarel" }
              : { passkeys },
          ),
      });
    const flags = new Map<string, string>();
    const storage = {
      getItem: (k: string) => flags.get(k) ?? null,
      setItem: (k: string, v: string) => void flags.set(k, v),
    };
    const nagged = rtl.render(
      <AccountPanel
        api={answers([])}
        onSignedOut={() => {}}
        storage={storage}
      />,
    );
    const q = rtl.within(nagged.container);
    expect((await q.findByRole("note")).textContent).toContain(
      "don't have a passkey yet",
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Dismiss" }));
    });
    expect(q.queryByRole("note")).toBeNull();
    expect(flags.get(PASSKEY_NAG_KEY)).toBe("1");
    nagged.unmount();
    // Dismissed here stays dismissed.
    const again = rtl.render(
      <AccountPanel
        api={answers([])}
        onSignedOut={() => {}}
        storage={storage}
      />,
    );
    await rtl.within(again.container).findByText("No passkeys yet.");
    expect(rtl.within(again.container).queryByRole("note")).toBeNull();
    again.unmount();
    // With a passkey there is nothing to nag about.
    const withKey = rtl.render(
      <AccountPanel
        api={answers([
          { id: "k1", label: "Phone", createdAt: 1, lastUsedAt: null },
        ])}
        onSignedOut={() => {}}
        storage={{ getItem: () => null, setItem: () => {} }}
      />,
    );
    await rtl.within(withKey.container).findByText("Phone");
    expect(rtl.within(withKey.container).queryByRole("note")).toBeNull();
    withKey.unmount();
  });

  test("a QR is drawn from data as rectangles, so a hostile value can't inject markup", () => {
    const html = renderToStaticMarkup(
      <QrCode value={'otpauth://x"><script>alert(1)</script>'} label="qr" />,
    );
    expect(html).not.toContain("<script");
    expect(html).toContain("<rect");
  });

  test("desktop Local Hub setup screen shows Back button that cancels uncommitted local setup", () => {
    const triggered: DesktopAction[] = [];
    const status: DesktopStatus = {
      version: "0.1.0",
      os: "linux",
      arch: "x64",
      mode: "local",
      hubId: "local",
      hubOrigin: "http://127.0.0.1:18080",
      node: { state: "not_installed", serviceMode: "none" },
    };
    const bridge: DesktopBridge = {
      subscribe: () => () => {},
      getSnapshot: () => status,
      trigger: (action) => {
        triggered.push(action);
        return true;
      },
      destroy: () => {},
    };

    const view = rtl.render(
      <DesktopBridgeProvider value={bridge}>
        <AuthScreen api={offline} mode="setup" onSignedIn={() => {}} />
      </DesktopBridgeProvider>,
    );
    const q = rtl.within(view.container);
    const backBtn = q.getByRole("button", { name: "Back to setup choices" });
    expect(backBtn.textContent).toContain("Back");
    rtl.fireEvent.click(backBtn);
    expect(triggered).toEqual(["desktop.cancelLocalSetup"]);
    view.unmount();
  });

  test("desktop sign-in screen shows Back button that opens Hub Manager, while web browsers hide it", () => {
    const triggered: DesktopAction[] = [];
    const status: DesktopStatus = {
      version: "0.1.0",
      os: "linux",
      arch: "x64",
      mode: "remote",
      hubId: "hub_1",
      hubOrigin: "https://hub.example.com",
      node: { state: "not_installed", serviceMode: "none" },
    };
    const bridge: DesktopBridge = {
      subscribe: () => () => {},
      getSnapshot: () => status,
      trigger: (action) => {
        triggered.push(action);
        return true;
      },
      destroy: () => {},
    };

    const webHtml = renderToStaticMarkup(
      <AuthScreen api={offline} mode="signin" onSignedIn={() => {}} />,
    );
    expect(webHtml).not.toContain("Back to Hub selection");
    expect(webHtml).not.toContain("Back to setup choices");

    const view = rtl.render(
      <DesktopBridgeProvider value={bridge}>
        <AuthScreen api={offline} mode="signin" onSignedIn={() => {}} />
      </DesktopBridgeProvider>,
    );
    const q = rtl.within(view.container);
    const backBtn = q.getByRole("button", { name: "Back to Hub selection" });
    rtl.fireEvent.click(backBtn);
    expect(triggered).toEqual(["desktop.openHubManager"]);
    view.unmount();
  });

  test("sign-in password toggle reveals/hides without submitting and resets on submit", async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    const api = authApi({
      fetch: async (url, init) => {
        sent.push({ url, body: JSON.parse(String(init?.body)) });
        return new Response("{}", { status: 200 });
      },
    });
    let signedIn = 0;
    const view = rtl.render(
      <AuthScreen api={api} mode="signin" onSignedIn={() => signedIn++} />,
    );
    const q = rtl.within(view.container);
    const loginInput = q.getByLabelText("Login name") as HTMLInputElement;
    const passwordInput = q.getByLabelText("Password") as HTMLInputElement;
    const toggleBtn = q.getByRole("button", {
      name: "Show password",
    }) as HTMLButtonElement;

    expect(passwordInput.type).toBe("password");
    expect(passwordInput.autocomplete).toBe("current-password");
    expect(toggleBtn.type).toBe("button");
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");

    rtl.fireEvent.change(loginInput, { target: { value: "sarel" } });
    rtl.fireEvent.change(passwordInput, {
      target: { value: "maple-river-cloud" },
    });

    await rtl.act(async () => {
      rtl.fireEvent.click(toggleBtn);
    });
    expect(passwordInput.type).toBe("text");
    expect(toggleBtn.getAttribute("aria-label")).toBe("Hide password");
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(sent).toHaveLength(0);

    await rtl.act(async () => {
      rtl.fireEvent.submit(passwordInput.closest("form") as HTMLFormElement);
    });
    expect(passwordInput.type).toBe("password");
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
    expect(sent).toEqual([
      {
        url: "/api/auth/login",
        body: { loginName: "sarel", password: "maple-river-cloud" },
      },
    ]);
    expect(signedIn).toBe(1);
    view.unmount();
  });

  test("setup and invite screens include cohesive inline show/hide password toggles", async () => {
    const setupView = rtl.render(
      <AuthScreen api={offline} mode="setup" onSignedIn={() => {}} />,
    );
    const sq = rtl.within(setupView.container);
    const setupPw = sq.getByLabelText("Password") as HTMLInputElement;
    const setupConfirm = sq.getByLabelText(
      "Confirm password",
    ) as HTMLInputElement;
    const pwToggle = sq.getByRole("button", {
      name: "Show password",
    }) as HTMLButtonElement;
    const confirmToggle = sq.getByRole("button", {
      name: "Show confirm password",
    }) as HTMLButtonElement;

    expect(pwToggle.type).toBe("button");
    expect(confirmToggle.type).toBe("button");
    await rtl.act(async () => {
      rtl.fireEvent.click(pwToggle);
    });
    expect(setupPw.type).toBe("text");
    expect(setupConfirm.type).toBe("password");
    await rtl.act(async () => {
      rtl.fireEvent.click(confirmToggle);
    });
    expect(setupConfirm.type).toBe("text");
    setupView.unmount();

    const inviteView = rtl.render(
      <AuthScreen
        api={offline}
        mode="invite"
        initialCode="tok_123"
        onSignedIn={() => {}}
      />,
    );
    const iq = rtl.within(inviteView.container);
    const invitePw = iq.getByLabelText("Password") as HTMLInputElement;
    const inviteToggle = iq.getByRole("button", {
      name: "Show password",
    }) as HTMLButtonElement;
    expect(invitePw.type).toBe("password");
    await rtl.act(async () => {
      rtl.fireEvent.click(inviteToggle);
    });
    expect(invitePw.type).toBe("text");
    expect(inviteToggle.getAttribute("aria-pressed")).toBe("true");
    inviteView.unmount();
  });
});
