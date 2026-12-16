/** DF-58: minimal account controls and Edit bot's per-account choices. */
import { afterEach, expect, test } from "bun:test";
import { createStore } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type BrainView,
  ErrorCode,
  type HarnessView,
  RpcError,
  type RuntimeAccountView,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { authApi } from "../settings/auth-api.ts";
import { BrainCards, type BrainClient } from "./BrainCards.tsx";
import { BrainPicker } from "./BrainPicker.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});
const account = (
  id: string,
  email: string,
  over: Partial<RuntimeAccountView> = {},
): RuntimeAccountView => ({
  id,
  label: email,
  email,
  createdAt: 1,
  signIn: "signed-in",
  refused: false,
  ready: true,
  ...over,
});
const api = authApi({
  fetch: async () => {
    throw new Error("no network");
  },
});
const state = (addError?: RpcError) => {
  const accounts = [
    account("default", "a@example.com"),
    account("a-second", "b@example.com"),
    account("a-denied", "denied@example.com", {
      signIn: "refused",
      refused: true,
      ready: false,
      reason: "This account can't be used here",
    }),
  ];
  const calls: [string, Record<string, unknown>][] = [];
  const store = createStore();
  const client = {
    store,
    request: async (method: string, p: Record<string, unknown>) => {
      calls.push([method, p]);
      if (method === "runtime.scan")
        return {
          harnesses: [
            {
              id: "claude-code",
              found: "managed",
              version: "2.1.300",
              tooOld: false,
              adapter: "ready",
              signIn: "signed-in",
              mode: "subscription",
              accounts,
            } satisfies HarnessView,
          ],
        };
      if (method === "runtime.account.rename") {
        const a = accounts.find((a) => a.id === p.accountId);
        if (a) a.label = String(p.label);
      }
      if (method === "runtime.account.add") {
        if (addError) throw addError;
        accounts.push(
          account("a-new", "New account", {
            email: null,
            ready: false,
            signIn: "signed-out",
          }),
        );
        return { accountId: "a-new" };
      }
      if (method === "runtime.account.remove") {
        if (p.confirm) {
          const at = accounts.findIndex((a) => a.id === p.accountId);
          accounts.splice(at, 1);
        }
        return {
          bots: [{ id: f.boss.id, name: "Helper on second account" }],
          removed: !!p.confirm,
        };
      }
      return { ok: true };
    },
  } as unknown as BrainClient;
  return { accounts, calls, client, store };
};

test("the runtime card lists accounts, renames one, previews affected bots before removal, and starts the new account's guided sign-in", async () => {
  const h = state();
  const view = rtl.render(
    <BrainCards client={h.client} api={api} totp={false} />,
  );
  await rtl.act(async () => {});
  const list = rtl.within(view.container).getByRole("list", {
    name: "Claude Code accounts",
  });
  expect(rtl.within(list).getByText("a@example.com")).toBeTruthy();
  expect(rtl.within(list).getByText("b@example.com")).toBeTruthy();
  const row = rtl.within(list).getByText("b@example.com").closest("li");
  if (!row) throw new Error("missing account row");
  await rtl.act(async () =>
    rtl.fireEvent.click(
      rtl.within(row).getByRole("button", { name: "Rename" }),
    ),
  );
  rtl.fireEvent.change(rtl.within(row).getByLabelText("Account label"), {
    target: { value: "Personal" },
  });
  await rtl.act(async () =>
    rtl.fireEvent.click(
      rtl.within(row).getByRole("button", { name: "Save label" }),
    ),
  );
  expect(h.calls).toContainEqual([
    "runtime.account.rename",
    { runtimeId: "claude-code", accountId: "a-second", label: "Personal" },
  ]);
  expect(rtl.within(row).getByText("Personal")).toBeTruthy();
  await rtl.act(async () =>
    rtl.fireEvent.click(
      rtl.within(row).getByRole("button", { name: "Remove" }),
    ),
  );
  expect(
    rtl.within(view.container).getByRole("dialog", { name: "Remove account" })
      .textContent,
  ).toContain("Helper on second account");
  expect(
    h.calls.filter(([m, p]) => m === "runtime.account.remove" && p.confirm),
  ).toHaveLength(0);
  await rtl.act(async () =>
    rtl.fireEvent.click(
      rtl
        .within(view.container)
        .getByRole("button", { name: "Confirm removal" }),
    ),
  );
  expect(h.calls).toContainEqual([
    "runtime.account.remove",
    { runtimeId: "claude-code", accountId: "a-second", confirm: true },
  ]);
  expect(rtl.within(view.container).queryByText("Personal")).toBeNull();
  await rtl.act(async () =>
    rtl.fireEvent.click(
      rtl.within(view.container).getByRole("button", { name: "Add account" }),
    ),
  );
  expect(h.calls).toContainEqual([
    "runtime.account.add",
    { runtimeId: "claude-code" },
  ]);
  expect(
    rtl.within(view.container).getByText("Starting Claude Code sign-in…"),
  ).toBeTruthy();
  await rtl.act(async () =>
    h.store.applyEvents([
      {
        seq: 1,
        ts: 1,
        type: "runtime.login",
        data: {
          login: {
            runtimeId: "claude-code",
            accountId: "a-new",
            state: "waiting",
            paste: true,
            url: "https://claude.ai/oauth/authorize",
          },
        },
      },
    ]),
  );
  expect(
    rtl
      .within(view.container)
      .getByRole("link", { name: "Open the Claude Code sign-in page" }),
  ).toBeTruthy();
  rtl.fireEvent.change(
    rtl.within(view.container).getByLabelText("Paste the code the page shows"),
    { target: { value: "fixture-code" } },
  );
  await rtl.act(async () =>
    rtl.fireEvent.click(
      rtl.within(view.container).getByRole("button", { name: "Submit code" }),
    ),
  );
  expect(h.calls).toContainEqual([
    "runtime.login.submit",
    { runtimeId: "claude-code", accountId: "a-new", code: "fixture-code" },
  ]);
});

test("a refused account offers Sign out and cannot be chosen as default, and the first account has no Remove button", async () => {
  const h = state();
  const view = rtl.render(
    <BrainCards client={h.client} api={api} totp={false} />,
  );
  await rtl.act(async () => {});
  const list = rtl.within(view.container).getByRole("list", {
    name: "Claude Code accounts",
  });
  const refused = rtl
    .within(list)
    .getByText("denied@example.com")
    .closest("li");
  if (!refused) throw new Error("missing refused row");
  expect(rtl.within(refused).getByText(/Refused/)).toBeTruthy();
  expect(
    rtl.within(refused).queryByRole("button", { name: "Use as default brain" }),
  ).toBeNull();
  await rtl.act(async () =>
    rtl.fireEvent.click(
      rtl.within(refused).getByRole("button", { name: "Sign out" }),
    ),
  );
  expect(h.calls).toContainEqual([
    "runtime.login.signOut",
    { runtimeId: "claude-code", accountId: "a-denied" },
  ]);
  const first = rtl.within(list).getByText("a@example.com").closest("li");
  if (!first) throw new Error("missing first row");
  expect(
    rtl.within(first).queryByRole("button", { name: "Remove" }),
  ).toBeNull();
});

test("Edit bot lists each harness account as a separate brain and disables refused accounts with their reason", async () => {
  const h = state();
  const changed: unknown[] = [];
  const brains: BrainView[] = h.accounts.map((a) => ({
    id: `harness:claude-code:${a.id}`,
    ref: { kind: "harness", runtimeId: "claude-code", accountId: a.id },
    label: `Claude Code – ${a.label}`,
    ready: a.ready,
    ...(a.reason ? { reason: a.reason } : {}),
    models: [],
  }));
  const view = rtl.render(
    <BrainPicker
      client={{
        providerList: async () => ({ providers: [] }),
        providerTest: async () => {
          throw new Error("no network");
        },
      }}
      value={null}
      onChange={(b) => changed.push(b)}
      initialBrains={{ brains }}
    />,
  );
  const select = rtl
    .within(view.container)
    .getByRole("combobox", { name: "Brain" });
  expect(
    rtl
      .within(select)
      .getByRole("option", { name: "Claude Code – a@example.com" }),
  ).toBeTruthy();
  const second = rtl.within(select).getByRole("option", {
    name: "Claude Code – b@example.com",
  }) as HTMLOptionElement;
  expect(second.value).toBe("harness:claude-code:a-second");
  expect(
    (
      rtl.within(select).getByRole("option", {
        name: /denied@example.com.*can't be used/,
      }) as HTMLOptionElement
    ).disabled,
  ).toBe(true);
  await rtl.act(async () =>
    rtl.fireEvent.change(select, { target: { value: second.value } }),
  );
  expect(changed.at(-1)).toEqual({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "a-second",
  });
});

test("an account's sign-in already running on the Hub shows on that account's row only, with its link and paste box", async () => {
  const h = state();
  const offline = h.accounts.find((a) => a.id === "a-second");
  if (offline) Object.assign(offline, { ready: false, signIn: "signed-out" });
  const request = h.client.request;
  (h.client as { request: unknown }).request = async (
    method: string,
    p: Record<string, unknown>,
  ) => {
    const r = await (request as (m: string, p: unknown) => Promise<unknown>)(
      method,
      p,
    );
    return method === "runtime.scan"
      ? {
          ...(r as object),
          activeLogin: {
            runtimeId: "claude-code",
            accountId: "a-second",
            state: "waiting",
            url: "https://claude.ai/oauth/authorize?code=true&state=row",
            paste: true,
          },
        }
      : r;
  };
  const view = rtl.render(
    <BrainCards client={h.client} api={api} totp={false} />,
  );
  await rtl.act(async () => {});
  const list = rtl.within(view.container).getByRole("list", {
    name: "Claude Code accounts",
  });
  const row = rtl.within(list).getByText("b@example.com").closest("li");
  const first = rtl.within(list).getByText("a@example.com").closest("li");
  if (!row || !first) throw new Error("missing account row");
  expect(
    rtl
      .within(row)
      .getByRole("link", { name: "Open the Claude Code sign-in page" })
      .getAttribute("href"),
  ).toBe("https://claude.ai/oauth/authorize?code=true&state=row");
  expect(
    rtl.within(row).getByRole("button", { name: "Copy link" }),
  ).toBeTruthy();
  expect(
    rtl.within(row).getByLabelText("Paste the code the page shows"),
  ).toBeTruthy();
  expect(rtl.within(first).queryByRole("link")).toBeNull();
  expect(h.calls.some(([m]) => m === "runtime.login.start")).toBe(false);
});

test("a blocked Add account refreshes and explains how to free the slot without offering Restart", async () => {
  const h = state(
    new RpcError(ErrorCode.Conflict, "a sign-in is already running"),
  );
  const view = rtl.render(
    <BrainCards client={h.client} api={api} totp={false} />,
  );
  await rtl.act(async () => {});
  const q = rtl.within(view.container);
  await rtl.act(async () =>
    rtl.fireEvent.click(q.getByRole("button", { name: "Add account" })),
  );
  expect(q.getByRole("alert").textContent).toBe(
    "Finish or cancel the sign-in already in progress before adding another account.",
  );
  expect(q.queryByRole("button", { name: "Restart sign-in" })).toBeNull();
  expect(q.queryByText("New account")).toBeNull();
  expect(h.calls.some(([method]) => method === "runtime.login.start")).toBe(
    false,
  );
  expect(
    h.calls.some(
      ([method, params]) =>
        method === "runtime.scan" &&
        (params as { fresh?: boolean } | undefined)?.fresh === true,
    ),
  ).toBe(true);
});
