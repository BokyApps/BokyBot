import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { type AuthApi, authApi } from "./auth-api.ts";
import { UsersPanel } from "./UsersPanel.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

async function settle() {
  await rtl.act(async () => {
    await new Promise((r) => setTimeout(r, 15));
  });
}

function makeApi(
  routes: Record<string, (body?: Record<string, unknown>) => Response>,
): { api: AuthApi; calls: Array<{ url: string; body?: unknown }> } {
  const calls: Array<{ url: string; body?: unknown }> = [];
  const api = authApi({
    fetch: async (url, init) => {
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      calls.push({ url, ...(body !== undefined ? { body } : {}) });
      const key = `${init?.method ?? "GET"} ${url}`;
      const handler = routes[key] ?? routes[url];
      if (!handler) throw new Error(`unexpected ${key}`);
      return handler(body);
    },
  });
  return { api, calls };
}

describe("UsersPanel", () => {
  test("lists users with clear status badges and protects owner from destructive actions", async () => {
    const { api } = makeApi({
      "GET /api/auth/members": () =>
        json({
          members: [
            {
              userId: "usr_owner",
              loginName: "sarel",
              displayName: "Sarel",
              role: "owner",
              disabled: false,
              mustChangePassword: false,
              createdAt: 1,
            },
            {
              userId: "usr_pending",
              loginName: "alex",
              displayName: "Alex Rivera",
              role: "member",
              disabled: false,
              mustChangePassword: true,
              createdAt: 2,
            },
            {
              userId: "usr_disabled",
              loginName: "sam",
              displayName: "sam",
              role: "member",
              disabled: true,
              mustChangePassword: false,
              createdAt: 3,
            },
          ],
        }),
      "GET /api/auth/invites": () => json({ invites: [] }),
    });

    const view = rtl.render(<UsersPanel api={api} totp={false} />);
    await settle();
    const q = rtl.within(view.container);

    const list = q.getByRole("list", { name: "Hub users" });
    const items = rtl.within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);

    // Owner row has Owner + Active and no Disable/Delete/Reset buttons.
    const ownerRow = items[0] as HTMLElement;
    expect(ownerRow.textContent).toContain("Sarel");
    expect(ownerRow.textContent).toContain("@sarel");
    expect(ownerRow.textContent).toContain("Owner");
    expect(ownerRow.textContent).toContain("Active");
    expect(rtl.within(ownerRow).queryByRole("button")).toBeNull();

    // Pending first sign-in member.
    const pendingRow = items[1] as HTMLElement;
    expect(pendingRow.textContent).toContain("Alex Rivera");
    expect(pendingRow.textContent).toContain("Waiting for first sign-in");
    expect(
      rtl.within(pendingRow).getByRole("button", { name: "Reset password" }),
    ).toBeTruthy();
    expect(
      rtl.within(pendingRow).getByRole("button", { name: "Disable" }),
    ).toBeTruthy();
    expect(
      rtl.within(pendingRow).getByRole("button", { name: "Delete" }),
    ).toBeTruthy();

    // Disabled member.
    const disabledRow = items[2] as HTMLElement;
    expect(disabledRow.textContent).toContain("Disabled");
    expect(
      rtl.within(disabledRow).getByRole("button", { name: "Enable" }),
    ).toBeTruthy();
  });

  test("creates a user, displays temporary 3-word passphrase once with Copy button, and wipes it on Done", async () => {
    const members = [
      {
        userId: "usr_owner",
        loginName: "sarel",
        displayName: "Sarel",
        role: "owner",
        disabled: false,
        mustChangePassword: false,
        createdAt: 1,
      },
    ];
    let copiedText = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedText = text;
        },
      },
    });

    const { api, calls } = makeApi({
      "GET /api/auth/members": () => json({ members }),
      "GET /api/auth/invites": () => json({ invites: [] }),
      "POST /api/auth/members": (body) => {
        const created = {
          userId: "usr_new",
          loginName: String(body?.loginName ?? ""),
          displayName: String(body?.displayName ?? body?.loginName ?? ""),
          role: "member",
          disabled: false,
          mustChangePassword: true,
          createdAt: 2,
        };
        members.push(created);
        return json(
          { member: created, temporaryPassphrase: "maple-river-cloud" },
          201,
        );
      },
    });

    const view = rtl.render(<UsersPanel api={api} totp={false} />);
    await settle();
    const q = rtl.within(view.container);

    rtl.fireEvent.change(q.getByLabelText("Login name"), {
      target: { value: "alex" },
    });
    rtl.fireEvent.change(q.getByLabelText("Display name (optional)"), {
      target: { value: "Alex Rivera" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(
        q.getByLabelText("Login name").closest("form") as HTMLFormElement,
      );
    });
    await settle();

    expect(
      calls.find((c) => c.url === "/api/auth/members" && c.body !== undefined)
        ?.body,
    ).toEqual({ loginName: "alex", displayName: "Alex Rivera" });
    expect(q.getByTestId("temporary-passphrase").textContent).toBe(
      "maple-river-cloud",
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Copy passphrase" }));
    });
    expect(copiedText).toBe("maple-river-cloud");
    expect(q.getByRole("button", { name: "Copied" })).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Done" }));
    });
    expect(q.queryByTestId("temporary-passphrase")).toBeNull();
  });

  test("confirms before resetting password or deleting a member", async () => {
    let members = [
      {
        userId: "usr_owner",
        loginName: "sarel",
        displayName: "Sarel",
        role: "owner",
        disabled: false,
        mustChangePassword: false,
        createdAt: 1,
      },
      {
        userId: "usr_mem",
        loginName: "alex",
        displayName: "Alex",
        role: "member",
        disabled: false,
        mustChangePassword: false,
        createdAt: 2,
      },
    ];
    const { api, calls } = makeApi({
      "GET /api/auth/members": () => json({ members }),
      "GET /api/auth/invites": () => json({ invites: [] }),
      "POST /api/auth/members/reset-password": () => {
        members = members.map((m) =>
          m.userId === "usr_mem" ? { ...m, mustChangePassword: true } : m,
        );
        return json({ temporaryPassphrase: "cedar-brook-lantern" });
      },
      "POST /api/auth/members/delete": () => {
        members = members.filter((m) => m.userId !== "usr_mem");
        return json({ ok: true });
      },
    });

    const view = rtl.render(<UsersPanel api={api} totp={false} />);
    await settle();
    const q = rtl.within(view.container);

    // Reset password requires confirmation first.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Reset password" }));
    });
    const resetDialog = q.getByRole("alertdialog", {
      name: "Confirm reset password",
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(resetDialog).getByRole("button", { name: "Reset password" }),
      );
    });
    await settle();
    expect(q.getByTestId("temporary-passphrase").textContent).toBe(
      "cedar-brook-lantern",
    );

    // Delete requires confirmation first.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Delete" }));
    });
    const deleteDialog = q.getByRole("alertdialog", {
      name: "Confirm delete user",
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(deleteDialog).getByRole("button", { name: "Delete user" }),
      );
    });
    await settle();

    expect(calls.some((c) => c.url === "/api/auth/members/delete")).toBe(true);
    expect(q.queryByTestId("temporary-passphrase")).toBeNull();
    expect(
      rtl
        .within(q.getByRole("list", { name: "Hub users" }))
        .getAllByRole("listitem"),
    ).toHaveLength(1);
  });
});
