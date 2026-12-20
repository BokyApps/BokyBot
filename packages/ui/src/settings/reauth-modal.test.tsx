import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { useState } from "react";
import {
  AndroidBridgeProvider,
  type AndroidNative,
  detectAndroidBridge,
} from "../android/android-bridge.ts";
import { Reauth } from "./AccountPanel.tsx";
import { authApi } from "./auth-api";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const api = authApi({
  fetch: async () => new Response("{}", { status: 200 }),
});

function Prompt({
  done,
  onAttempt = () => {},
}: {
  done: (ok: boolean) => void | Promise<void>;
  onAttempt?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          onAttempt();
          setOpen(true);
        }}
      >
        Change setting
      </button>
      {open ? (
        <Reauth
          api={api}
          totp={false}
          onDone={async (ok) => {
            setOpen(false);
            await done(ok);
          }}
        />
      ) : null}
    </>
  );
}

test("the step-up prompt is a labelled modal dialog", () => {
  const view = rtl.render(<Prompt done={() => {}} />);
  const q = rtl.within(view.container);
  rtl.fireEvent.click(q.getByRole("button", { name: "Change setting" }));

  const dialog = q.getByRole("dialog", { name: "Confirm it's you" });
  expect(dialog.getAttribute("aria-modal")).toBe("true");
});

test("Escape cancels the prompt and returns focus to its trigger", async () => {
  let accepted: boolean | undefined;
  const view = rtl.render(
    <Prompt
      done={(ok) => {
        accepted = ok;
      }}
    />,
  );

  const q = rtl.within(view.container);
  const trigger = q.getByRole("button", { name: "Change setting" });
  trigger.focus();
  rtl.fireEvent.click(trigger);
  const dialog = q.getByRole("dialog", { name: "Confirm it's you" });
  await rtl.act(async () => {
    rtl.fireEvent.keyDown(dialog, { key: "Escape" });
  });

  expect(accepted).toBe(false);
  expect(q.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("confirming the prompt retries the action that requested step-up", async () => {
  let attempts = 0;
  const view = rtl.render(
    <Prompt
      onAttempt={() => attempts++}
      done={async (ok) => {
        if (ok) attempts++;
      }}
    />,
  );
  const q = rtl.within(view.container);
  rtl.fireEvent.click(q.getByRole("button", { name: "Change setting" }));
  rtl.fireEvent.change(q.getByLabelText("Password"), {
    target: { value: "correct horse battery staple" },
  });

  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Confirm" }));
  });

  expect(attempts).toBe(2);
  expect(q.queryByRole("dialog")).toBeNull();
});

test("a sign-in that answers after Escape or Cancel never retries the cancelled action (Sol, OB-U2)", async () => {
  for (const close of ["escape", "cancel"] as const) {
    let answer: (r: Response) => void = () => {};
    const slow = authApi({
      fetch: () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    });
    const calls: boolean[] = [];
    const view = rtl.render(
      <Reauth api={slow} totp={false} onDone={(ok) => void calls.push(ok)} />,
    );
    const q = rtl.within(view.container);
    rtl.fireEvent.change(q.getByLabelText("Password"), {
      target: { value: "pw" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(
        q.getByLabelText("Password").closest("form") as HTMLFormElement,
      );
    });
    await rtl.act(async () => {
      if (close === "escape")
        rtl.fireEvent.keyDown(q.getByRole("dialog"), { key: "Escape" });
      else rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    });
    // The Hub accepts the password only now, after the owner walked away.
    await rtl.act(async () => {
      answer(new Response("{}", { status: 200 }));
      await Bun.sleep(10);
    });
    expect(calls).toEqual([false]);
    view.unmount();
  }
});

test("passkey step-up surfaces clear plain-English errors for server, security, and unrecognized passkey failures", async () => {
  const failingServer = authApi({
    fetch: async () =>
      new Response(JSON.stringify({ error: "internal_error" }), {
        status: 500,
      }),
    webAuthn: { create: async () => ({}), get: async () => ({}) },
  });
  const view = rtl.render(
    <Reauth api={failingServer} totp={false} onDone={() => {}} />,
  );
  const q = rtl.within(view.container);
  await rtl.act(async () => {
    rtl.fireEvent.click(
      q.getByRole("button", { name: "Use a passkey instead" }),
    );
  });
  expect(q.getByRole("alert").textContent).toContain("server error");
  view.unmount();

  const securityBlocked = authApi({
    fetch: async () =>
      new Response(
        JSON.stringify({ ceremony: "c1", options: { challenge: "abc" } }),
        { status: 200 },
      ),
    webAuthn: {
      create: async () => ({}),
      get: async () => {
        throw new DOMException("origin blocked", "SecurityError");
      },
    },
  });
  const view2 = rtl.render(
    <Reauth api={securityBlocked} totp={false} onDone={() => {}} />,
  );
  const q2 = rtl.within(view2.container);
  await rtl.act(async () => {
    rtl.fireEvent.click(
      q2.getByRole("button", { name: "Use a passkey instead" }),
    );
  });
  expect(q2.getByRole("alert").textContent).toContain(
    "Passkeys aren't allowed",
  );
  view2.unmount();
});

test("on Android with the reauth feature, Confirm it's you uses the Custom Tab bridge", async () => {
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
    data: JSON.stringify({
      type: "hello",
      version: 1,
      features: ["signin", "reauth"],
    }),
  });
  await bridge.hello();
  posted.length = 0;

  const done: boolean[] = [];
  // Even when WebView WebAuthn is absent, Android's reauth bridge exposes the passkey button.
  const view = rtl.render(
    <AndroidBridgeProvider value={bridge}>
      <Reauth api={api} totp={false} onDone={(ok) => void done.push(ok)} />
    </AndroidBridgeProvider>,
  );
  const q = rtl.within(view.container);
  const btn = q.getByRole("button", {
    name: "Use a passkey instead (opens your browser)",
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(btn);
  });
  expect(posted).toEqual([{ type: "reauth" }]);
  expect(q.getByRole("status").textContent).toContain("browser");

  await rtl.act(async () => {
    native.onmessage?.({
      data: JSON.stringify({ type: "reauth.result", ok: true }),
    });
    await Bun.sleep(0);
  });
  expect(done).toEqual([true]);
  view.unmount();
});

test("on Android with the reauth feature, bridge failures show plain-English feedback", async () => {
  const native: AndroidNative = {
    postMessage() {},
    onmessage: null,
  };
  const bridge = detectAndroidBridge({ BokyAndroid: native });
  if (!bridge) throw new Error("bridge missing");
  native.onmessage?.({
    data: JSON.stringify({ type: "hello", version: 1, features: ["reauth"] }),
  });
  await bridge.hello();

  const view = rtl.render(
    <AndroidBridgeProvider value={bridge}>
      <Reauth api={api} totp={false} onDone={() => {}} />
    </AndroidBridgeProvider>,
  );
  const q = rtl.within(view.container);
  await rtl.act(async () => {
    rtl.fireEvent.click(
      q.getByRole("button", {
        name: "Use a passkey instead (opens your browser)",
      }),
    );
  });
  await rtl.act(async () => {
    native.onmessage?.({
      data: JSON.stringify({
        type: "reauth.result",
        ok: false,
        reason: "unavailable",
      }),
    });
    await Bun.sleep(0);
  });
  expect(q.getByRole("alert").textContent).toContain("open your browser");
  view.unmount();
});

test("on an older Android APK without the reauth bridge, WebView WebAuthn failures prompt an app update", async () => {
  const native: AndroidNative = {
    postMessage() {},
    onmessage: null,
  };
  const bridge = detectAndroidBridge({ BokyAndroid: native });
  if (!bridge) throw new Error("bridge missing");
  native.onmessage?.({
    data: JSON.stringify({ type: "hello", version: 1, features: ["signin"] }),
  });
  await bridge.hello();

  const blockedApi = authApi({
    fetch: async () =>
      new Response(
        JSON.stringify({ ceremony: "c1", options: { challenge: "abc" } }),
        { status: 200 },
      ),
    webAuthn: {
      create: async () => ({}),
      get: async () => {
        throw new DOMException("missing asset links", "SecurityError");
      },
    },
  });
  const view = rtl.render(
    <AndroidBridgeProvider value={bridge}>
      <Reauth api={blockedApi} totp={false} onDone={() => {}} />
    </AndroidBridgeProvider>,
  );
  const q = rtl.within(view.container);
  await rtl.act(async () => {
    rtl.fireEvent.click(
      q.getByRole("button", { name: "Use a passkey instead" }),
    );
  });
  expect(q.getByRole("alert").textContent).toContain(
    "latest BokyBot Android app",
  );
  view.unmount();
});
