/**
 * U-20: the approval page in the desktop app, where the joining device is the app's own
 * sidecar. The shell hands over its check code and key, so the user types nothing — but the
 * page still refuses a request for another key (T1.03) and still asks for a fresh sign-in when
 * the Hub wants one (T2.15).
 */
import { describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { ErrorCode } from "@bokybot/protocol";
import { authApi } from "../settings/auth-api.ts";
import { DeviceApprove } from "./DeviceApprove.tsx";

withDom();

const OURS = `sha256:${"ab".repeat(32)}`;
const local = { checkCode: "0123-4567", fingerprint: OURS };
const api = authApi({ fetch: () => new Promise<never>(() => {}) });

function page(
  requestKey: string,
  approve: () => Promise<{ deviceId: string }> = () =>
    Promise.resolve({ deviceId: "dev_1" }),
) {
  const approved: Array<{ userCode: string; checkCode: string }> = [];
  const view = rtl.render(
    <DeviceApprove
      client={{
        deviceLookup: () =>
          Promise.resolve({
            request: {
              name: "Sarel's PC",
              keyFingerprint: requestKey,
              expiresAt: 0,
            },
          }) as never,
        deviceApprove: ((input: { userCode: string; checkCode: string }) => {
          approved.push(input);
          return approve();
        }) as never,
        deviceDeny: () => Promise.resolve({}) as never,
      }}
      api={api}
      totp={false}
      initialCode="BDFG-HJKL"
      local={local}
      showCommand={false}
      onDone={() => {}}
    />,
  );
  const q = rtl.within(view.container);
  const add = async () => {
    await q.findByText("Add this computer");
    await q.findByRole("button", { name: "Add device" });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add device" }));
    });
  };
  return { q, add, approved, view };
}

describe("approving the desktop app's own node", () => {
  test("approves with the sidecar's check code, without asking the user to type it", async () => {
    const { q, add, approved, view } = page(OURS);
    await add();
    expect(view.container.innerHTML).not.toContain("Check code shown");
    expect(approved).toEqual([
      expect.objectContaining({
        userCode: "BDFG-HJKL",
        checkCode: "0123-4567",
        name: "Sarel's PC",
      }),
    ]);
    await q.findByText("Device added");
    view.unmount();
  });

  test("a request for a different key is refused and never sent for approval", async () => {
    const { q, add, approved, view } = page(`sha256:${"ef".repeat(32)}`);
    await add();
    expect(approved).toEqual([]);
    expect((await q.findByRole("alert")).textContent).toContain(
      "isn't from this computer's node",
    );
    view.unmount();
  });

  test("a stale sign-in asks the user to confirm it's them instead of approving", async () => {
    const { q, add, view } = page(OURS, () =>
      Promise.reject(
        Object.assign(new Error("reauth"), {
          code: ErrorCode.ReauthRequired,
        }),
      ),
    );
    await add();
    await q.findByText("Confirm it's you");
    expect(view.container.innerHTML).not.toContain("Device added");
    view.unmount();
  });
});
