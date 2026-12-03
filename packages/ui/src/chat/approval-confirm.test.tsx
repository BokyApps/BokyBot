/**
 * SEC-30 (T3.09): a destructive approval is only sent after the person confirmed it's
 * them.
 *
 * The app is the only place that can ask the operating system whether the person in front
 * of it is the owner, so the gate lives here: a lost phone that is unlocked must not be
 * able to approve `rm` with one thumb. The confirmation is the Hub's own "confirm it's you"
 * screen, whose passkey path is the OS's check (`userVerification: "required"`).
 *
 * The refusal side matters as much: a *denial* is never held back, or a broken
 * confirmation would leave the call running until it expired.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { type Approval, ErrorCode, RpcError } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderAppWithApproval } from "../../testing/app-fixture.tsx";

withDom();
afterEach(async () => {
  rtl.cleanup();
  // React schedules its work on a macrotask: let it settle before the DOM is taken away,
  // or a pending callback finds no `window` and the file ends with an unhandled error.
  await new Promise((resolve) => setTimeout(resolve, 0));
});

const destructive = (over: Partial<Approval> = {}): Approval => ({
  ...f.approval,
  risk: "destructive",
  reason: "policy",
  summary: "Delete `~/important` on Sarel's PC",
  ...over,
});

const approve = (view: ReturnType<typeof rtl.render>) =>
  rtl.fireEvent.click(
    rtl.within(view.container).getByRole("button", { name: "Approve" }),
  );

describe("a destructive approval (SEC-30, T3.09)", () => {
  test("is not sent before the person confirmed it's them", async () => {
    const { view, sent } = renderAppWithApproval({ approval: destructive() });

    approve(view);

    // Nothing went out: the decision is waiting for the confirmation.
    expect(sent).toEqual([]);
    expect(view.container.textContent ?? "").toContain("Confirm it's you");
  });

  test("goes out once the person confirmed", async () => {
    const { view, sent } = renderAppWithApproval({ approval: destructive() });

    approve(view);
    rtl.fireEvent.click(
      rtl.within(view.container).getByRole("button", {
        name: "Use a passkey instead",
      }),
    );

    await rtl.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      approvalId: f.approval.id,
      decision: "approve",
      argsHash: f.approval.argsHash,
      scope: "once",
    });
  });

  test("sends nothing when the confirmation is refused", async () => {
    const { view, sent } = renderAppWithApproval({
      approval: destructive(),
      reauth: () => Promise.resolve({ ok: false, code: "cancelled" }),
    });

    approve(view);
    rtl.fireEvent.click(
      rtl.within(view.container).getByRole("button", {
        name: "Use a passkey instead",
      }),
    );

    // The confirmation failed, so the decision is still not sent and the app still asks.
    await rtl.waitFor(() =>
      expect(view.container.textContent ?? "").toContain("Cancelled."),
    );
    expect(sent).toEqual([]);
  });

  test("sends nothing when the person backs out of the confirmation", async () => {
    const { view, sent } = renderAppWithApproval({ approval: destructive() });

    approve(view);
    rtl.fireEvent.click(
      rtl.within(view.container).getByRole("button", { name: "Cancel" }),
    );

    await rtl.waitFor(() =>
      expect(view.container.textContent ?? "").toContain("Nothing was sent"),
    );
    expect(sent).toEqual([]);
  });

  test("says on the card that it will ask", () => {
    const { view } = renderAppWithApproval({ approval: destructive() });
    expect(view.container.textContent ?? "").toContain(
      "asks you to confirm it's you first",
    );
  });

  test("is not sent at all when the app has no way to ask", async () => {
    // No session means no "confirm it's you": the app cannot prove who is in front of it,
    // so it fails closed rather than sending the decision (SEC-30, T3.09).
    const { view, sent } = renderAppWithApproval({
      approval: destructive(),
      signedIn: false,
    });

    approve(view);

    await rtl.waitFor(() =>
      expect(view.container.textContent ?? "").toContain(
        "This app can't confirm it's you",
      ),
    );
    expect(sent).toEqual([]);
  });
});

describe("the approvals that are not destructive", () => {
  test("a write is decided with one click, as before", async () => {
    const { view, sent } = renderAppWithApproval({
      approval: destructive({ risk: "write" }),
    });

    approve(view);

    await rtl.waitFor(() => expect(sent).toHaveLength(1));
    expect(view.container.textContent ?? "").not.toContain("Confirm it's you");
  });

  test("a denial is never held back by the confirmation", async () => {
    const { view, sent } = renderAppWithApproval({ approval: destructive() });

    rtl.fireEvent.click(
      rtl.within(view.container).getByRole("button", { name: "Deny" }),
    );

    await rtl.waitFor(() => expect(sent).toHaveLength(1));
    expect((sent[0] as { decision: string }).decision).toBe("deny");
  });

  test("a step-up card asks, then sends the same decision once more (OB-52)", async () => {
    // The Hub's answer to a step-up approval is `reauth_required`: the app must open the
    // "Confirm it's you" screen and retry the exact same decision after it.
    let attempts = 0;
    const { view, sent } = renderAppWithApproval({
      approval: destructive({ risk: "write" }),
      respond: () => {
        attempts++;
        return attempts === 1
          ? Promise.reject(
              new RpcError(ErrorCode.ReauthRequired, "reauth_required"),
            )
          : Promise.resolve({ status: "approved" });
      },
    });

    approve(view);

    await rtl.waitFor(() =>
      expect(view.container.textContent ?? "").toContain("Confirm it's you"),
    );
    rtl.fireEvent.click(
      rtl.within(view.container).getByRole("button", {
        name: "Use a passkey instead",
      }),
    );

    await rtl.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual(sent[0]);
  });
});
