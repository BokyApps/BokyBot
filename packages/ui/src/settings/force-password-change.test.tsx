import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { authApi } from "./auth-api.ts";
import { ForcePasswordChangeScreen } from "./ForcePasswordChangeScreen.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("ForcePasswordChangeScreen", () => {
  test("blocks identical or mismatched passwords locally before calling Hub", async () => {
    const calls: string[] = [];
    const api = authApi({
      fetch: async (url) => {
        calls.push(url);
        return json({ ok: true, sessionRotated: true });
      },
    });
    let changed = 0;
    const view = rtl.render(
      <ForcePasswordChangeScreen
        api={api}
        loginName="alex"
        onChanged={() => {
          changed++;
        }}
        onSignedOut={() => {}}
      />,
    );
    const q = rtl.within(view.container);

    // Same as temporary passphrase.
    rtl.fireEvent.change(q.getByLabelText("Temporary passphrase"), {
      target: { value: "maple-river-cloud" },
    });
    rtl.fireEvent.change(q.getByLabelText("New password"), {
      target: { value: "maple-river-cloud" },
    });
    rtl.fireEvent.change(q.getByLabelText("Confirm new password"), {
      target: { value: "maple-river-cloud" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(
        q
          .getByLabelText("Temporary passphrase")
          .closest("form") as HTMLFormElement,
      );
    });
    expect(q.getByRole("alert").textContent).toContain("different");
    expect(calls).toHaveLength(0);

    // Mismatched confirmation.
    rtl.fireEvent.change(q.getByLabelText("New password"), {
      target: { value: "a brand new strong passphrase" },
    });
    rtl.fireEvent.change(q.getByLabelText("Confirm new password"), {
      target: { value: "different confirmation text" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(
        q
          .getByLabelText("Temporary passphrase")
          .closest("form") as HTMLFormElement,
      );
    });
    expect(q.getByRole("alert").textContent).toContain("don't match");
    expect(calls).toHaveLength(0);
    expect(changed).toBe(0);
  });

  test("submits valid password change and invokes onChanged, and supports Sign out", async () => {
    const sent: Array<{ url: string; body?: unknown }> = [];
    const api = authApi({
      fetch: async (url, init) => {
        sent.push({
          url,
          ...(typeof init?.body === "string"
            ? { body: JSON.parse(init.body) }
            : {}),
        });
        return json({ ok: true, sessionRotated: true });
      },
    });
    let changed = 0;
    let signedOut = 0;
    const view = rtl.render(
      <ForcePasswordChangeScreen
        api={api}
        loginName="alex"
        onChanged={() => {
          changed++;
        }}
        onSignedOut={() => {
          signedOut++;
        }}
      />,
    );
    const q = rtl.within(view.container);

    // Toggle Show/Hide password visibility.
    const tempInput = q.getByLabelText(
      "Temporary passphrase",
    ) as HTMLInputElement;
    expect(tempInput.type).toBe("password");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Show" }));
    });
    expect(tempInput.type).toBe("text");

    rtl.fireEvent.change(tempInput, {
      target: { value: "maple-river-cloud" },
    });
    rtl.fireEvent.change(q.getByLabelText("New password"), {
      target: { value: "my brand new secure passphrase" },
    });
    rtl.fireEvent.change(q.getByLabelText("Confirm new password"), {
      target: { value: "my brand new secure passphrase" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(tempInput.closest("form") as HTMLFormElement);
    });

    expect(sent[0]).toEqual({
      url: "/api/auth/password",
      body: {
        current: "maple-river-cloud",
        next: "my brand new secure passphrase",
      },
    });
    expect(changed).toBe(1);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Sign out" }));
    });
    expect(signedOut).toBe(1);
    expect(sent.some((s) => s.url === "/api/auth/logout")).toBe(true);
  });
});
