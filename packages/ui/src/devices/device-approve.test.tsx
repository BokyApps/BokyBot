/** H-12 / OB-104 approval page and revoke button tests. */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { ErrorCode } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { authApi } from "../settings/auth-api.ts";
import {
  DeviceApprove,
  fragmentDeviceCheckCode,
  fragmentDeviceCode,
} from "./DeviceApprove.tsx";
import { DevicesView } from "./DevicesView.tsx";
import {
  clearPendingDeviceLink,
  type DeviceLinkStorage,
  PENDING_DEVICE_LINK_KEY,
  PENDING_DEVICE_LINK_MAX_AGE_MS,
  resolveInitialDeviceLink,
  scrubDeviceFragment,
} from "./device-link.ts";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const never = () => new Promise<never>(() => {});
const client = {
  deviceLookup: never,
  deviceApprove: never,
  deviceDeny: never,
};
const api = authApi({ fetch: never });

function memoryStorage(): DeviceLinkStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
  };
}

describe("device approval", () => {
  test("without a code from the link, it asks for the one the device shows", () => {
    const html = renderToStaticMarkup(
      <DeviceApprove
        client={client}
        api={api}
        totp={false}
        onDone={() => {}}
      />,
    );
    expect(html).toContain("Add a device");
    expect(html).toContain("bokybot-node login");
    expect(html).toContain('aria-label="Device code"');
  });

  test("the codes come from the fragment, normalized, and malformed ones are ignored", () => {
    expect(fragmentDeviceCode("#code=bdfg-hjkl")).toBe("BDFG-HJKL");
    expect(fragmentDeviceCode("#code=bdfg-hjkl&check=7k2m-9qxd")).toBe(
      "BDFG-HJKL",
    );
    expect(fragmentDeviceCode("#code=<script>")).toBeUndefined();
    expect(fragmentDeviceCode("#devices")).toBeUndefined();

    expect(fragmentDeviceCheckCode("#code=BDFG-HJKL&check=7k2m-9qxd")).toBe(
      "7K2M-9QXD",
    );
    expect(
      fragmentDeviceCheckCode("#code=BDFG-HJKL&check=bad"),
    ).toBeUndefined();
    expect(fragmentDeviceCheckCode("#code=BDFG-HJKL")).toBeUndefined();
  });

  test("OB-104: with a valid check code in the link, the input is hidden and one tap on 'Add this device' approves and scrubs the URL fragment", async () => {
    const approved: Array<{
      userCode: string;
      checkCode: string;
      name?: string;
    }> = [];
    const fp = `sha256:${"ab".repeat(32)}`;
    // Set a fragment on the test window so we can assert it is scrubbed on approve.
    window.history.replaceState(
      null,
      "",
      "/device#code=BDFG-HJKL&check=7K2M-9QXD",
    );
    const view = rtl.render(
      <DeviceApprove
        client={{
          deviceLookup: async () =>
            ({
              request: {
                name: "<script>alert(1)</script>Laptop",
                keyFingerprint: fp,
                expiresAt: Date.now() + 60_000,
              },
            }) as never,
          deviceApprove: (async (input: {
            userCode: string;
            checkCode: string;
            name?: string;
          }) => {
            approved.push(input);
            return { deviceId: "dev_oneclick" };
          }) as never,
          deviceDeny: never,
        }}
        api={api}
        totp={false}
        initialCode="BDFG-HJKL"
        initialCheckCode="7K2M-9QXD"
        onDone={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    const addBtn = await q.findByRole("button", { name: "Add this device" });
    // Check-code input is hidden, untrusted name is rendered as text, warning is exact, and
    // Refuse stays available, so a link someone else sent is still easy to turn down.
    expect(q.queryByPlaceholderText("7K2M-9QXD")).toBeNull();
    expect(q.getByRole("button", { name: "Refuse" })).toBeTruthy();
    expect(view.container.querySelector("script")).toBeNull();
    expect(view.container.textContent).toContain(
      "<script>alert(1)</script>Laptop",
    );
    expect(view.container.textContent).toContain(fp);
    expect(view.container.textContent).toContain(
      "Only add it if you just ran the installer on this device.",
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(addBtn);
    });
    await q.findByText("Device added");
    expect(approved).toEqual([
      {
        userCode: "BDFG-HJKL",
        checkCode: "7K2M-9QXD",
        name: "<script>alert(1)</script>Laptop",
      },
    ]);
    // Fragment carrying the check code is scrubbed from the address bar immediately.
    expect(window.location.hash).toBe("");
  });

  test("OB-104: if the Hub refuses the link's check code, an error is shown and the page falls back to the manual input", async () => {
    let calls = 0;
    const received: string[] = [];
    const view = rtl.render(
      <DeviceApprove
        client={{
          deviceLookup: async () =>
            ({
              request: {
                name: "Desk PC",
                keyFingerprint: `sha256:${"cd".repeat(32)}`,
                expiresAt: Date.now() + 60_000,
              },
            }) as never,
          deviceApprove: (async (input: { checkCode: string }) => {
            calls += 1;
            received.push(input.checkCode);
            if (calls === 1) {
              throw Object.assign(new Error("wrong check code"), {
                code: ErrorCode.InvalidParams,
              });
            }
            return { deviceId: "dev_fallback" };
          }) as never,
          deviceDeny: never,
        }}
        api={api}
        totp={false}
        initialCode="BDFG-HJKL"
        initialCheckCode="0000-0000"
        onDone={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    const addBtn = await q.findByRole("button", { name: "Add this device" });
    await rtl.act(async () => {
      rtl.fireEvent.click(addBtn);
    });
    expect((await q.findByRole("alert")).textContent).toContain(
      "doesn't match the device",
    );
    // Input is now visible so the user can type the check code off the device's screen.
    const checkInput = q.getByPlaceholderText("7K2M-9QXD") as HTMLInputElement;
    expect(checkInput.value).toBe("");
    await rtl.act(async () => {
      rtl.fireEvent.change(checkInput, { target: { value: "7K2M-9QXD" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add device" }));
    });
    await q.findByText("Device added");
    expect(received).toEqual(["0000-0000", "7K2M-9QXD"]);
  });

  test("OB-104: a stale sign-in triggers step-up Reauth and then retries the one-click approve automatically", async () => {
    let attempts = 0;
    const reauthApi = authApi({
      fetch: async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    const view = rtl.render(
      <DeviceApprove
        client={{
          deviceLookup: async () =>
            ({
              request: {
                name: "Laptop",
                keyFingerprint: `sha256:${"ef".repeat(32)}`,
                expiresAt: Date.now() + 60_000,
              },
            }) as never,
          deviceApprove: (async () => {
            attempts += 1;
            if (attempts === 1) {
              throw Object.assign(new Error("reauth"), {
                code: ErrorCode.ReauthRequired,
              });
            }
            return { deviceId: "dev_reauth" };
          }) as never,
          deviceDeny: never,
        }}
        api={reauthApi}
        totp={false}
        initialCode="BDFG-HJKL"
        initialCheckCode="7K2M-9QXD"
        onDone={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    const addBtn = await q.findByRole("button", { name: "Add this device" });
    await rtl.act(async () => {
      rtl.fireEvent.click(addBtn);
    });
    await q.findByText("Confirm it's you");
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Password"), {
        target: { value: "correct horse battery staple" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Confirm" }));
    });
    await q.findByText("Device added");
    expect(attempts).toBe(2);
  });

  test("OB-104: without a check code in the link (old node / manual entry), the original check-code input and buttons stay", async () => {
    const view = rtl.render(
      <DeviceApprove
        client={{
          deviceLookup: async () =>
            ({
              request: {
                name: "Old Node",
                keyFingerprint: `sha256:${"11".repeat(32)}`,
                expiresAt: Date.now() + 60_000,
              },
            }) as never,
          deviceApprove: never,
          deviceDeny: never,
        }}
        api={api}
        totp={false}
        initialCode="BDFG-HJKL"
        onDone={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    await q.findByPlaceholderText("7K2M-9QXD");
    expect(q.getByRole("button", { name: "Add device" })).toBeTruthy();
    expect(q.getByRole("button", { name: "Refuse" })).toBeTruthy();
  });

  test("OB-104: sign-in persistence stashes {code, check} before sign-in, restores it if the hash is lost, and deletes it once consumed", () => {
    const store = memoryStorage();
    // Unauthenticated visit to /device#code=…&check=… stashes both codes.
    const first = resolveInitialDeviceLink(
      { pathname: "/device", hash: "#code=BDFG-HJKL&check=7K2M-9QXD" },
      store,
    );
    expect(first).toEqual({
      onDevicePage: true,
      code: "BDFG-HJKL",
      checkCode: "7K2M-9QXD",
    });
    expect(store.data.has(PENDING_DEVICE_LINK_KEY)).toBe(true);

    // Sign-in reloads onto `/` without the hash: both codes are restored.
    const afterSignIn = resolveInitialDeviceLink(
      { pathname: "/", hash: "" },
      store,
    );
    expect(afterSignIn).toEqual({
      onDevicePage: true,
      code: "BDFG-HJKL",
      checkCode: "7K2M-9QXD",
    });

    // An invite link is never hijacked by a stashed device link.
    expect(
      resolveInitialDeviceLink(
        { pathname: "/invite", hash: "#token=abc" },
        store,
      ),
    ).toEqual({ onDevicePage: false });

    // Once the signed-in app consumes it, the key is deleted and later loads stay on /.
    clearPendingDeviceLink(store);
    expect(store.data.has(PENDING_DEVICE_LINK_KEY)).toBe(false);
    expect(
      resolveInitialDeviceLink({ pathname: "/", hash: "" }, store),
    ).toEqual({ onDevicePage: false });
  });

  test("OB-104: an abandoned or stale device link never takes over an unrelated page load, and is dropped", () => {
    const at = 1_000_000;
    const fresh = () => {
      const store = memoryStorage();
      resolveInitialDeviceLink(
        { pathname: "/device", hash: "#code=BDFG-HJKL&check=7K2M-9QXD" },
        store,
        at,
      );
      return store;
    };
    // Ordinary routes in the same tab: not a sign-in coming back.
    for (const loc of [
      { pathname: "/settings", hash: "#brains" },
      { pathname: "/", hash: "#chats" },
      { pathname: "/invite", hash: "#token=abc" },
    ]) {
      const store = fresh();
      expect(resolveInitialDeviceLink(loc, store, at + 1000)).toEqual({
        onDevicePage: loc.pathname === "/device",
      });
      expect(store.data.has(PENDING_DEVICE_LINK_KEY)).toBe(false);
    }
    // A stash older than a join request's life is dropped, even on `/`.
    const stale = fresh();
    expect(
      resolveInitialDeviceLink(
        { pathname: "/", hash: "" },
        stale,
        at + PENDING_DEVICE_LINK_MAX_AGE_MS + 1,
      ),
    ).toEqual({ onDevicePage: false });
    expect(stale.data.has(PENDING_DEVICE_LINK_KEY)).toBe(false);
    // A stash from the future (clock games) or without a time is not trusted either.
    const undated = memoryStorage();
    undated.setItem(
      PENDING_DEVICE_LINK_KEY,
      JSON.stringify({ code: "BDFG-HJKL", check: "7K2M-9QXD" }),
    );
    expect(
      resolveInitialDeviceLink({ pathname: "/", hash: "" }, undated, at),
    ).toEqual({ onDevicePage: false });
    // The sign-in returning in time still gets both codes back.
    expect(
      resolveInitialDeviceLink(
        { pathname: "/", hash: "" },
        fresh(),
        at + 60_000,
      ),
    ).toEqual({
      onDevicePage: true,
      code: "BDFG-HJKL",
      checkCode: "7K2M-9QXD",
    });
  });

  test("OB-104: scrubDeviceFragment clears code/check hashes via replaceState and leaves other fragments alone", () => {
    const calls: string[] = [];
    const hist = {
      replaceState: (_d: unknown, _t: string, url?: string | URL | null) => {
        calls.push(String(url));
      },
    };
    scrubDeviceFragment(
      {
        pathname: "/device",
        search: "",
        hash: "#code=BDFG-HJKL&check=7K2M-9QXD",
      },
      hist,
    );
    expect(calls).toEqual(["/device"]);

    scrubDeviceFragment({ pathname: "/", search: "", hash: "#devices" }, hist);
    expect(calls).toEqual(["/device"]);
  });

  test("devices get a revoke button only when revoking is possible, and a revoked one says so", () => {
    const device = { ...f.pc, status: "offline" as const };
    const without = renderToStaticMarkup(<DevicesView devices={[device]} />);
    expect(without).not.toContain("Revoke");
    const withButton = renderToStaticMarkup(
      <DevicesView
        devices={[device]}
        onRevoke={() => {}}
        addHint="bokybot-node login"
      />,
    );
    expect(withButton).toContain("Revoke");
    expect(withButton).toContain("bokybot-node login");
    const revoked = renderToStaticMarkup(
      <DevicesView
        devices={[{ ...device, revokedAt: 1 }]}
        onRevoke={() => {}}
      />,
    );
    expect(revoked).toContain("Revoked");
    expect(revoked).not.toContain(">Revoke<");
  });

  test("expired or disabled code lookup offers Cancel to exit and distinguishes disabled devices", async () => {
    let closed = 0;
    const view = rtl.render(
      <DeviceApprove
        client={{
          deviceLookup: async () => {
            throw Object.assign(new Error("forbidden"), {
              code: ErrorCode.Forbidden,
            });
          },
          deviceApprove: never,
          deviceDeny: never,
        }}
        api={api}
        totp={false}
        initialCode="BDFG-HJKL"
        onDone={() => {
          closed += 1;
        }}
      />,
    );
    const q = rtl.within(view.container);
    expect((await q.findByRole("alert")).textContent).toContain(
      "Devices are turned off in Hub settings.",
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    });
    expect(closed).toBe(1);
  });
});
