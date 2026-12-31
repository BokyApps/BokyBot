/**
 * SV-03: the Secret Vault section, rendered against the real client and the fake Hub. The
 * section loads `vault.list` and the bots; add, show, edit, bulk actions and purge go over
 * the wire. What is checked is what each click sends and what the user sees after — and,
 * for a reveal, that the value is gone from the DOM once its 30 seconds are up and never
 * appears in the store.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { HubProvider } from "@bokybot/client/react";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  ErrorCode,
  RpcError,
  type VaultItem,
  type VaultValues,
} from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import type { AuthApi } from "../settings/auth-api.ts";
import { VaultSection } from "./VaultPanel.tsx";
import {
  VAULT_CARD_WARNING,
  VAULT_SSH_KEY_ERROR,
  VAULT_SSH_PASSPHRASE_REQUIRED_ERROR,
} from "./vault.ts";

withDom();

const NOW = f.vaultItem.createdAt + 60_000;
const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

async function until<T>(
  check: () => T | undefined | null | false,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${label}`);
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

interface OpenOptions {
  revealMs?: number;
  vaultStepUp?: boolean;
  items?: readonly VaultItem[];
  /** Full entries, when two items of a type need distinct values (SV-03 fix). */
  entries?: readonly { item: VaultItem; values: VaultValues }[];
  /** The clock both the fake Hub and the panel read; a function lets a test advance it. */
  now?: () => number;
}

async function open(options: OpenOptions = {}) {
  const clock = options.now ?? (() => NOW);
  const hub = await FakeHub.start({
    now: clock,
    ...(options.entries
      ? { vaultItems: [...options.entries] }
      : options.items
        ? {
            vaultItems: options.items.map((item) => ({
              item,
              values: valuesFor(item),
            })),
          }
        : {
            vaultItems: [
              {
                item: f.vaultItem,
                values: {
                  type: "login" as const,
                  username: "sarel@example.com",
                  password: "hunter2",
                  totp: "JBSWY3DPEHPK3PXP",
                },
              },
              {
                item: f.vaultApiKey,
                values: { type: "api_key" as const, key: "tvly-key" },
              },
              {
                item: f.vaultCard,
                values: {
                  type: "card" as const,
                  cardholderName: "Sarel Botha",
                  number: "4242 4242 4242 4242",
                  expMonth: "04",
                  expYear: "2030",
                  code: "123",
                },
              },
              {
                item: f.vaultPasskey,
                values: {
                  type: "passkey" as const,
                  credentialId: "Y3JlZGVudGlhbA",
                  keyValue: "MIIB-abc",
                  rpId: "github.com",
                  counter: 0,
                  discoverable: true,
                },
              },
            ],
          }),
  });
  hubs.push(hub);
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 2000,
  });
  clients.push(client);
  // Capture what each save actually sends (the fake Hub redacts values in `received`).
  const updates: Parameters<HubClient["vaultUpdate"]>[0][] = [];
  const update = client.vaultUpdate.bind(client);
  client.vaultUpdate = async (input) => {
    updates.push(structuredClone(input));
    return update(input);
  };
  client.botList = async () => ({ bots: [f.boss] });
  hub.vaultStepUp = options.vaultStepUp ?? false;
  let reauths = 0;
  const api = {
    passkeysAvailable: false,
    reauth: async () => {
      reauths++;
      hub.vaultStepUp = false;
      return { ok: true };
    },
  } as unknown as AuthApi;
  const view = rtl.render(
    <HubProvider client={client} autoConnect={false}>
      <VaultSection
        client={client}
        api={api}
        now={clock}
        revealMs={options.revealMs ?? 30}
      />
    </HubProvider>,
  );
  await client.connect();
  const q = rtl.within(view.container);
  await until(
    () => q.queryByRole("region", { name: "Secret Vault" }),
    "the vault section",
  );
  const act = (fn: () => void) => rtl.act(async () => fn());
  const click = (name: string | RegExp) =>
    act(() => rtl.fireEvent.click(q.getByRole("button", { name })));
  const input = (label: string | RegExp, value: string) =>
    act(() =>
      rtl.fireEvent.input(q.getByLabelText(label), { target: { value } }),
    );
  const change = (label: string | RegExp, value: string) =>
    act(() =>
      rtl.fireEvent.change(q.getByLabelText(label), { target: { value } }),
    );
  const row = (name: string) => {
    const li = [...view.container.querySelectorAll("li")].find((el) =>
      el.textContent?.includes(name),
    );
    if (!li) throw new Error(`no row for ${name}`);
    return rtl.within(li as HTMLElement);
  };
  const hasRow = (name: string) =>
    [...view.container.querySelectorAll("li")].some((el) =>
      el.textContent?.includes(name),
    );
  return {
    hub,
    client,
    view,
    q,
    act,
    click,
    input,
    change,
    row,
    hasRow,
    updates,
    reauths: () => reauths,
  };
}

function valuesFor(item: VaultItem): VaultValues {
  switch (item.type) {
    case "api_key":
      return { type: "api_key", key: "tvly-key" };
    case "login":
      return {
        type: "login",
        username: "sarel@example.com",
        password: "hunter2",
      };
    case "card":
      return {
        type: "card",
        number: "4242 4242 4242 4242",
        expMonth: "04",
        expYear: "2030",
      };
    case "sudo":
      return { type: "sudo", password: "pc-sudo-pw" };
    case "ssh_key":
      return {
        type: "ssh_key",
        privateKey:
          "-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----\n",
        publicKey: item.publicKey,
      };
    case "passkey":
      return {
        type: "passkey",
        credentialId: "Y3JlZGVudGlhbA",
        keyValue: "MIIB-abc",
        rpId: "github.com",
        counter: 0,
        discoverable: true,
      };
  }
}

describe("SV-03: the Secret Vault list", () => {
  test("each type has its row: service, sites, card digits, bots, expiry and the revoked badge", async () => {
    const s = await open();
    await until(() => s.hasRow("GitHub"), "the list");
    expect(s.hasRow("Tavily")).toBe(true);
    expect(s.view.container.textContent).toContain("facebook.com");
    expect(s.view.container.textContent).toContain("Visa •••• 4242");
    expect(s.view.container.textContent).toContain("expires in 8 min");
    expect(s.view.container.textContent).toContain("Revoked");
    expect(s.view.container.textContent).toContain("All bots");
    expect(s.view.container.textContent).toContain("Boss");
    // The value is masked in every row.
    expect(s.view.container.textContent).toContain("••••••••");
    expect(s.view.container.textContent).not.toContain("hunter2");
  });

  test("search matches a name, service or site, and never a value", async () => {
    const s = await open();
    await until(() => s.hasRow("GitHub"), "the list");
    await s.input("Search vault", "tav");
    expect(s.hasRow("Tavily")).toBe(true);
    expect(s.hasRow("Facebook")).toBe(false);
    await s.input("Search vault", "GitHub");
    expect(s.hasRow("GitHub")).toBe(true);
    expect(s.hasRow("Tavily")).toBe(false);
    await s.input("Search vault", "hunter2");
    expect(s.q.queryByText(/Nothing matches/)).toBeTruthy();
  });

  test("the type chips, the status filter and the bot filter narrow the list", async () => {
    const s = await open();
    await until(() => s.hasRow("GitHub"), "the list");
    await s.click("Logins");
    expect(s.hasRow("Tavily")).toBe(false);
    expect(s.hasRow("Facebook")).toBe(true);
    await s.click("All");
    await s.change("Status", "revoked");
    expect(s.hasRow("GitHub")).toBe(true);
    expect(s.hasRow("Facebook")).toBe(false);
    await s.change("Status", "expiring");
    expect(s.hasRow("Travel card")).toBe(true);
    expect(s.hasRow("GitHub")).toBe(false);
    await s.change("Status", "all");
    await s.change("Bot", f.boss.id);
    expect(s.hasRow("Travel card")).toBe(true);
    expect(s.hasRow("Tavily")).toBe(true);
  });
});

describe("SV-03: showing and editing need a step-up", () => {
  test("Show asks to confirm it's you, then reveals; the value leaves the DOM when the timer ends", async () => {
    const s = await open({ vaultStepUp: true, revealMs: 40 });
    await until(() => s.q.queryByText("Facebook"), "the list");
    const showButton = s.row("Facebook").getByRole("button", { name: "Show" });
    await s.act(() => rtl.fireEvent.click(showButton));
    await until(
      () => s.q.queryByText(/Showing a value in your vault/),
      "the step-up",
    );
    await s.input("Password", "pw");
    await s.click("Confirm");
    await until(
      () => s.view.container.textContent?.includes("hunter2"),
      "the revealed password",
    );
    expect(s.reauths()).toBe(1);
    expect(s.view.container.textContent).toContain("sarel@example.com");
    expect(s.view.container.textContent).toContain("valid for");
    expect(JSON.stringify(s.client.store.getState())).not.toContain("hunter2");
    await until(
      () => !s.view.container.textContent?.includes("hunter2"),
      "the value to hide",
    );
  });

  test("Edit is prefilled from a reveal and saves through vaultUpdate", async () => {
    const s = await open({ vaultStepUp: true });
    await until(() => s.q.queryByText("Facebook"), "the list");
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Facebook").getByRole("button", { name: "Edit" }),
      ),
    );
    await until(
      () => s.q.queryByText(/Editing a vault item/),
      "the edit step-up",
    );
    // Both Show and Edit need step-up, with the edit's own reason.
    await s.input("Password", "pw");
    await s.click("Confirm");
    await until(() => s.q.queryByText("Edit Facebook"), "the edit form");
    expect((s.q.getByLabelText("Username") as HTMLInputElement).value).toBe(
      "sarel@example.com",
    );
    await s.input("Name", "Facebook (personal)");
    await s.click("Save changes");
    await until(() => s.q.queryByText("Facebook (personal)"), "the edited row");
    expect(s.hub.received.some((c) => c.method === "vault.update")).toBe(true);
  });

  test("a legacy item can't be edited, only deleted", async () => {
    const legacy: VaultItem = {
      ...f.vaultApiKey,
      id: "vlt_00000000000000000000000009",
      name: "Old saved key",
      source: "legacy",
    };
    const s = await open({ items: [legacy] });
    await until(() => s.q.queryByText("Old saved key"), "the legacy row");
    const row = s.row("Old saved key");
    expect(row.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(row.getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  test("switching Edit from one item to another saves the second item's own values", async () => {
    const a: VaultItem = {
      ...f.vaultItem,
      id: "vlt_0123456789abcdefghjkmnpqra",
      name: "Account A",
      sites: [{ host: "a.example.com", match: "domain" }],
    };
    const b: VaultItem = {
      ...f.vaultItem,
      id: "vlt_0123456789abcdefghjkmnpqrb",
      name: "Account B",
      sites: [{ host: "b.example.com", match: "domain" }],
    };
    const s = await open({
      revealMs: 5_000,
      entries: [
        {
          item: a,
          values: {
            type: "login",
            username: "a-user",
            password: "a-secret",
          },
        },
        {
          item: b,
          values: {
            type: "login",
            username: "b-user",
            password: "b-secret",
          },
        },
      ],
    });
    await until(() => s.hasRow("Account A"), "the list");
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Account A").getByRole("button", { name: "Edit" }),
      ),
    );
    await until(() => s.q.queryByText("Edit Account A"), "the first edit form");
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Account B").getByRole("button", { name: "Edit" }),
      ),
    );
    await until(
      () => s.q.queryByText("Edit Account B"),
      "the second edit form",
    );
    // The form is remounted for B, not still holding A's draft.
    expect((s.q.getByLabelText("Username") as HTMLInputElement).value).toBe(
      "b-user",
    );
    await s.click("Save changes");
    await until(() => s.updates.length === 1, "the update");
    expect(s.updates[0]?.id).toBe(b.id);
    expect(s.updates[0]?.values).toMatchObject({
      type: "login",
      username: "b-user",
      password: "b-secret",
    });
  });

  test("renaming a login keeps each site's own match rule", async () => {
    const item: VaultItem = {
      ...f.vaultItem,
      name: "Mixed login",
      sites: [
        { host: "a.example.com", match: "host" },
        { host: "b.example.com", match: "domain" },
      ],
    };
    const s = await open({ items: [item] });
    await until(() => s.hasRow("Mixed login"), "the list");
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Mixed login").getByRole("button", { name: "Edit" }),
      ),
    );
    await until(() => s.q.queryByText("Edit Mixed login"), "the edit form");
    // The per-site rules are shown, not collapsed into one picker.
    expect(
      (s.q.getByLabelText("Site 1 match") as HTMLSelectElement).value,
    ).toBe("host");
    expect(
      (s.q.getByLabelText("Site 2 match") as HTMLSelectElement).value,
    ).toBe("domain");
    await s.input("Name", "Mixed login renamed");
    await s.click("Save changes");
    await until(() => s.updates.length === 1, "the update");
    expect(s.updates[0]?.fields?.sites).toEqual([
      { host: "a.example.com", match: "host" },
      { host: "b.example.com", match: "domain" },
    ]);
  });

  test("renaming a short-lived item leaves its precise expiry alone", async () => {
    const s = await open();
    await until(() => s.hasRow("Travel card"), "the list");
    // The fixture expires in eight minutes; an unrelated edit must not stretch it to
    // midnight or replace its precise `expiresAt`.
    expect(s.view.container.textContent).toContain("expires in 8 min");
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Travel card").getByRole("button", { name: "Edit" }),
      ),
    );
    await until(() => s.q.queryByText("Edit Travel card"), "the edit form");
    await s.input("Name", "Travel card renamed");
    await s.click("Save changes");
    await until(() => s.updates.length === 1, "the update");
    expect(s.updates[0]?.fields?.name).toBe("Travel card renamed");
    expect(s.updates[0]?.expiresIn).toBeUndefined();
  });

  test("Save after the step-up expires asks to confirm it's you, then retries once", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Facebook").getByRole("button", { name: "Edit" }),
      ),
    );
    await until(() => s.q.queryByText("Edit Facebook"), "the edit form");
    // The step-up that reveal needed has expired by the time Save runs.
    s.hub.vaultStepUp = true;
    await s.input("Name", "Facebook renamed");
    await s.click("Save changes");
    const dialog = await until(
      () => s.q.queryByRole("dialog", { name: "Confirm it's you" }),
      "the save step-up",
    );
    // The draft is preserved while the sign-in is asked for.
    expect((s.q.getByLabelText("Name") as HTMLInputElement).value).toBe(
      "Facebook renamed",
    );
    await s.act(() =>
      rtl.fireEvent.input(rtl.within(dialog).getByLabelText("Password"), {
        target: { value: "pw" },
      }),
    );
    await s.act(() =>
      rtl.fireEvent.click(
        rtl.within(dialog).getByRole("button", { name: "Confirm" }),
      ),
    );
    await until(() => s.q.queryByText("Facebook renamed"), "the saved row");
    expect(s.reauths()).toBe(1);
    // One refused call and its one retry, with the same draft.
    expect(s.updates).toHaveLength(2);
    expect(s.updates[1]?.fields?.name).toBe("Facebook renamed");
  });

  test("an expired TOTP code is hidden and offers a new one", async () => {
    let clock = NOW;
    const s = await open({ revealMs: 5_000, now: () => clock });
    await until(() => s.q.queryByText("Facebook"), "the list");
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Facebook").getByRole("button", { name: "Show" }),
      ),
    );
    const code = await until(
      () =>
        [...s.view.container.querySelectorAll("dd")]
          .map((el) => el.textContent)
          .find((text) => /^\d{6}$/.test(text ?? "")),
      "the TOTP code",
    );
    expect(s.q.queryByText("Copy code")).not.toBeNull();
    // Cross the code's `validUntil`: the panel's own clock and tick see it expire.
    clock = NOW + 60_000;
    await until(
      () => s.q.queryByText("Show again for a new code") !== null,
      "the expired code",
    );
    expect(s.view.container.textContent).not.toContain(code);
    expect(s.q.queryByText("Copy code")).toBeNull();
    await s.act(() =>
      rtl.fireEvent.click(
        s.q.getByRole("button", { name: "Show again for a new code" }),
      ),
    );
    await until(() => s.q.queryByText("Copy code") !== null, "a new code");
  });
});

describe("SV-03, SV-11: adding each type", () => {
  test("an API key form asks for a name and a key only, and sends no service", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");
    await s.click("Add");
    await s.click("API key");
    // SV-11: nothing else is asked; the Hub works it out.
    expect(s.q.queryByLabelText("Name")).toBeTruthy();
    expect(s.q.queryByLabelText("Key")).toBeTruthy();
    expect(s.q.queryByLabelText("Service")).toBeNull();
    expect(s.q.queryByLabelText("Hosts")).toBeNull();
    expect(s.q.queryByLabelText("Env name")).toBeNull();
    expect(s.q.queryByLabelText("Use for")).toBeNull();
    expect(s.q.queryByLabelText("Note")).toBeNull();

    await s.input("Name", "My Tavily key");
    await s.input("Key", "tvly-123");
    await s.click("Add item");
    await until(() => s.q.queryByText("My Tavily key"), "the new key");
    const sent = s.hub.received.find((c) => c.method === "vault.add");
    expect(sent?.params).toMatchObject({
      fields: { name: "My Tavily key", bots: "all" },
      values: "[redacted]",
    });
    const fields = (sent?.params as { fields?: Record<string, unknown> })
      ?.fields;
    expect(fields?.service).toBeUndefined();
    expect(fields?.hosts).toBeUndefined();
    expect(fields?.envName).toBeUndefined();
    expect(fields?.useFor).toBeUndefined();
    expect(JSON.stringify(s.hub.received)).not.toContain("tvly-123");
    expect(JSON.stringify(s.client.store.getState())).not.toContain("tvly-123");
  });

  test("an API key's edit form asks for a name and a key only", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Tavily"), "the list");
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Tavily").getByRole("button", { name: "Edit" }),
      ),
    );
    await until(() => s.q.queryByText("Edit Tavily"), "the edit form");
    expect(s.q.queryByLabelText("Service")).toBeNull();
    expect(s.q.queryByLabelText("Hosts")).toBeNull();
    expect(s.q.queryByLabelText("Env name")).toBeNull();
    expect(s.q.queryByLabelText("Use for")).toBeNull();
    expect(s.q.queryByLabelText("Note")).toBeNull();
    expect((s.q.getByLabelText("Key") as HTMLInputElement).value).toBe(
      "tvly-key",
    );
    await s.input("Name", "Tavily (personal)");
    await s.click("Save changes");
    await until(() => s.q.queryByText("Tavily (personal)"), "the renamed row");
    const sent = s.updates.find((u) => u.fields?.name === "Tavily (personal)");
    expect(sent?.fields).toMatchObject({
      name: "Tavily (personal)",
      bots: "all",
    });
    expect(sent?.fields?.service).toBeUndefined();
    expect(sent?.fields?.envName).toBeUndefined();
  });

  test("a login form sends sites, user name and password", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");
    await s.click("Add");
    await s.click("Login");
    await s.input("Name", "Work account");
    await s.input("Sites", "work.example.com");
    await s.input("Username", "sarel");
    await s.input("Password", "work-pass");
    await s.click("Add item");
    await until(() => s.q.queryByText("Work account"), "the new login");
  });

  test("a card shows its warning above the form and is added", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");
    await s.click("Add");
    await s.click("Card");
    expect(s.q.getByText(VAULT_CARD_WARNING)).toBeTruthy();
    await s.input("Name", "Virtual card");
    await s.input("Card number", "4000 0000 0000 0002");
    await s.input("Expiry year", "2031");
    await s.input("CVC", "999");
    await s.click("Add item");
    await until(() => s.q.queryByText("Virtual card"), "the new card");
    expect(s.view.container.textContent).toContain("Visa •••• 0002");
  });

  test("a sudo password is added for one of the user's own devices, and its row names the device (SV-12)", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");
    // The store learns devices from the event stream, as the app does.
    s.hub.emit({ type: "device.updated", data: { device: f.pc } });
    s.hub.emit({
      type: "device.updated",
      data: { device: { ...f.vm, userId: f.member.id } },
    });
    await until(
      () => s.client.store.getState().devices[f.pc.id],
      "the device in the store",
    );
    await s.click("Add");
    await s.click("Sudo password");
    await s.input("Name", "PC sudo");
    const select = s.q.getByLabelText("Device") as HTMLSelectElement;
    const offered = [...select.options].map((o) => o.value);
    // Only the user's own devices: a device someone else owns is not offered.
    // The one own device is preselected.
    expect(offered).toEqual([f.pc.id]);
    await s.change("Device", f.pc.id);
    await s.input(/^Sudo password$/, "pc-sudo-pw");
    await s.click("Add item");
    await until(() => s.q.queryByText("PC sudo"), "the new sudo item");
    expect(s.view.container.textContent).toContain(`Sudo on ${f.pc.name}`);
    expect(s.view.container.textContent).not.toContain("pc-sudo-pw");
    const sent = s.hub.received.find((m) => m.method === "vault.add");
    expect(sent?.params).toMatchObject({
      type: "sudo",
      fields: { name: "PC sudo", device: f.pc.id },
    });
  });

  test("switching the add type clears the abandoned type's secret fields", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");
    await s.click("Add");
    await s.click("API key");
    await s.input("Key", "abandoned-key");
    await s.click("Add");
    await s.click("Login");
    await s.click("Add");
    await s.click("API key");
    expect((s.q.getByLabelText("Key") as HTMLInputElement).value).toBe("");
    expect(s.view.container.textContent).not.toContain("abandoned-key");
  });

  test("a passkey import adds each ECDSA credential from the file", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");
    await s.click("Add");
    await s.click("Passkey");
    const file = new File(
      [
        JSON.stringify({
          items: [
            {
              name: "GitLab",
              type: 1,
              login: {
                fido2Credentials: [
                  {
                    credentialId: "Y3JlZA",
                    keyAlgorithm: "ECDSA",
                    keyCurve: "P-256",
                    keyValue: "MIIBabc",
                    rpId: "gitlab.com",
                  },
                ],
              },
            },
          ],
        }),
      ],
      "bitwarden.json",
      { type: "application/json" },
    );
    await s.act(() =>
      rtl.fireEvent.change(s.q.getByLabelText("Bitwarden JSON export"), {
        target: { files: [file] },
      }),
    );
    await until(() => s.q.queryByText("GitLab"), "the imported passkey");
    expect(s.view.container.textContent).toContain("Imported 1 passkey");
  });
});

describe("SV-03: bulk actions, purge and the danger zone", () => {
  test("a confirmation takes focus when it opens and Escape cancels it, deleting nothing (OB-77)", async () => {
    const s = await open();
    await until(() => s.q.queryByText("GitHub"), "the list");
    await s.click("Select");
    await s.act(() =>
      rtl.fireEvent.click(
        s.q.getByRole("checkbox", { name: "Select all shown" }),
      ),
    );
    await s.click("Delete selected");
    const dialog = await until(
      () => s.q.queryByRole("dialog", { name: "Delete items" }),
      "the confirmation",
    );
    expect(dialog.contains(document.activeElement)).toBe(true);
    await s.act(() =>
      rtl.fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      }),
    );
    expect(s.q.queryByRole("dialog", { name: "Delete items" })).toBeNull();
    expect(s.view.container.textContent).toContain("GitHub");
  });

  test("select mode's Delete confirms once, names how many, and deletes", async () => {
    const s = await open();
    await until(() => s.q.queryByText("GitHub"), "the list");
    await s.click("Select");
    await s.act(() =>
      rtl.fireEvent.click(
        s.q.getByRole("checkbox", { name: "Select all shown" }),
      ),
    );
    await s.click("Delete selected");
    const dialog = await until(
      () => s.q.queryByRole("dialog", { name: "Delete items" }),
      "the confirmation",
    );
    expect(dialog.textContent).toContain("4 items");
    expect(dialog.textContent).toContain("Facebook");
    await s.act(() =>
      rtl.fireEvent.click(
        rtl.within(dialog).getByRole("button", { name: "Delete" }),
      ),
    );
    await until(
      () => !s.view.container.textContent?.includes("Facebook"),
      "the deleted rows",
    );
    expect(s.client.store.getState().vaultItems).toEqual({});
  });

  test("Revoke confirms once and marks the selection revoked, and Restore brings it back", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");
    await s.click("Select");
    await until(
      () => s.q.queryByRole("checkbox", { name: "Select Facebook" }),
      "select mode",
    );
    await s.act(() =>
      rtl.fireEvent.click(
        s.q.getByRole("checkbox", { name: "Select Facebook" }),
      ),
    );
    await s.click("Revoke");
    const dialog = await until(
      () => s.q.queryByRole("dialog", { name: "Revoke items" }),
      "the revoke confirmation",
    );
    expect(dialog.textContent).toContain("this item");
    await s.act(() =>
      rtl.fireEvent.click(
        rtl.within(dialog).getByRole("button", { name: "Revoke" }),
      ),
    );
    await until(
      () => s.row("Facebook").queryByText("Revoked") !== null,
      "the revoked badge",
    );
    // A confirmed action leaves select mode; start it again for the restore.
    await s.click("Select");
    await until(
      () => s.q.queryByRole("checkbox", { name: "Select Facebook" }),
      "select mode again",
    );
    await s.act(() =>
      rtl.fireEvent.click(
        s.q.getByRole("checkbox", { name: "Select Facebook" }),
      ),
    );
    await s.click("Restore");
    await s.act(() =>
      rtl.fireEvent.click(
        rtl
          .within(s.q.getByRole("dialog", { name: "Restore items" }))
          .getByRole("button", { name: "Restore" }),
      ),
    );
    await until(
      () => s.row("Facebook").queryByText("Revoked") === null,
      "the restored row",
    );
  });

  test("Emergency Purge needs PURGE typed before its button enables", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");
    await s.click("Emergency Purge…");
    const dialog = await until(
      () => s.q.queryByRole("dialog", { name: "Emergency Purge" }),
      "the purge dialog",
    );
    expect(dialog.textContent).toContain(
      "Brains' keys and sign-ins are not touched",
    );
    const button = rtl
      .within(dialog)
      .getByRole("button", { name: "Purge everything" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await s.act(() =>
      rtl.fireEvent.input(
        rtl.within(dialog).getByLabelText("Type PURGE to confirm"),
        { target: { value: "purge" } },
      ),
    );
    expect(button.disabled).toBe(true);
    await s.act(() =>
      rtl.fireEvent.input(
        rtl.within(dialog).getByLabelText("Type PURGE to confirm"),
        { target: { value: "PURGE" } },
      ),
    );
    expect(button.disabled).toBe(false);
    await s.act(() => rtl.fireEvent.click(button));
    await until(
      () => s.view.container.textContent?.includes("Your vault is empty"),
      "the purged vault",
    );
    expect(s.hub.received.some((c) => c.method === "vault.purge")).toBe(true);
  });
});

describe("SSH keys in Vault panel", () => {
  test("adds via paste/file, generates Ed25519 with prefilled install one-liner, filters by SSH chip, copies without step-up, reveals and edits/clears", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");

    // 1. Add pasted SSH key with username and hosts
    await s.click("Add");
    await s.click("SSH credential");
    await s.input("Name", "Prod Bastion");
    await s.input(
      "Private key",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----\n",
    );
    await s.input("Default username (optional)", "deploy");
    await s.input(
      "Allowed hosts (optional)",
      "10.0.0.10, bastion.example:2222",
    );
    await s.click("Add item");
    await until(() => s.hasRow("Prod Bastion"), "the pasted ssh key");
    const bastionRow = s.row("Prod Bastion");
    expect(bastionRow.getByText("ED25519")).toBeTruthy();
    expect(s.view.container.textContent).not.toContain("deploy@10.0.0.10");
    expect(s.view.container.textContent).not.toContain("SHA256:");
    expect(s.view.container.textContent).not.toContain("Passphrase");
    expect(s.view.container.textContent).not.toContain("abc123");

    // 2. Generate Ed25519 key via hub RPC and render prefilled install one-liner immediately
    await s.click("Add");
    await s.click("SSH credential");
    await s.click("Generate Ed25519 key");
    await s.input("Name", "Prod Deploy");
    await s.input("Default username (optional)", "deploy");
    await s.input("Allowed hosts (optional)", "203.0.113.10");
    await s.click("Generate key");
    await until(() => s.hasRow("Prod Deploy"), "the generated ssh key");
    const genReq = s.hub.received.find(
      (c) => c.method === "vault.ssh.generate",
    );
    expect(genReq?.params).toMatchObject({
      name: "Prod Deploy",
      sshUsername: "deploy",
      hosts: ["203.0.113.10"],
      bots: "all",
    });

    const installRegion = await until(
      () => s.q.queryByRole("region", { name: "Install SSH public key" }),
      "post-generate install SSH command banner",
    );
    expect(installRegion.textContent).toContain("Prod Deploy");
    expect(installRegion.textContent).toContain(
      "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo 'ssh-ed25519 ",
    );
    expect(installRegion.textContent).toContain(
      "' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys",
    );

    // 3. Filter chip shows only SSH credentials
    await s.click("SSH");
    expect(s.hasRow("Prod Bastion")).toBe(true);
    expect(s.hasRow("Prod Deploy")).toBe(true);
    expect(s.hasRow("Facebook")).toBe(false);

    // 4. Copy install command (banner & row) and Copy public key work with zero step-up
    const prevDesc = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          writes.push(text);
        },
      },
      configurable: true,
    });
    try {
      await s.act(() =>
        rtl.fireEvent.click(
          rtl
            .within(installRegion)
            .getByRole("button", { name: "Copy install command" }),
        ),
      );
      await until(
        () => s.q.queryByText("Copied install command."),
        "copied install command status from banner",
      );
      expect(writes.at(-1)).toMatch(
        /^mkdir -p ~\/\.ssh && chmod 700 ~\/\.ssh && echo 'ssh-ed25519 .+?' >> ~\/\.ssh\/authorized_keys && chmod 600 ~\/\.ssh\/authorized_keys$/,
      );
      expect(s.reauths()).toBe(0);

      await s.act(() =>
        rtl.fireEvent.click(
          rtl.within(installRegion).getByRole("button", { name: "Done" }),
        ),
      );
      expect(
        s.q.queryByRole("region", { name: "Install SSH public key" }),
      ).toBeNull();

      await s.act(() =>
        rtl.fireEvent.click(
          s
            .row("Prod Deploy")
            .getByRole("button", { name: "Copy install command" }),
        ),
      );
      await until(
        () => s.q.queryByText("Copied install command."),
        "copied install command status from row",
      );
      expect(writes.at(-1)).toMatch(
        /^mkdir -p ~\/\.ssh && chmod 700 ~\/\.ssh && echo 'ssh-ed25519 .+?' >> ~\/\.ssh\/authorized_keys && chmod 600 ~\/\.ssh\/authorized_keys$/,
      );

      await s.act(() =>
        rtl.fireEvent.click(
          s.row("Prod Deploy").getByRole("button", { name: "Copy public key" }),
        ),
      );
      await until(
        () => s.q.queryByText("Copied public key."),
        "copied public key status",
      );
      expect(writes.at(-1)).toMatch(/^ssh-ed25519 /);
      expect(s.reauths()).toBe(0);
    } finally {
      if (prevDesc) Object.defineProperty(navigator, "clipboard", prevDesc);
    }

    // 5. Reveal shows private key, public key, and prefilled install command
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Prod Deploy").getByRole("button", { name: "Show" }),
      ),
    );
    await until(
      () => s.row("Prod Deploy").queryByLabelText("Revealed values"),
      "revealed ssh values",
    );
    const revealedBox = s.row("Prod Deploy").getByLabelText("Revealed values");
    expect(revealedBox.textContent).toContain(
      "-----BEGIN OPENSSH PRIVATE KEY-----",
    );
    expect(revealedBox.textContent).toContain("mkdir -p ~/.ssh && chmod 700");

    // 6. Edit clears optional sshUsername & hosts cleanly
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Prod Deploy").getByRole("button", { name: "Edit" }),
      ),
    );
    await until(() => s.q.queryByText("Edit Prod Deploy"), "edit ssh key form");
    await s.input("Default username (optional)", "");
    await s.input("Allowed hosts (optional)", "");
    await s.click("Save changes");
    await until(
      () => s.q.queryByText("Edit Prod Deploy") === null,
      "edit form closed",
    );
    const updateReq = s.updates.at(-1);
    expect(updateReq?.fields).toMatchObject({
      name: "Prod Deploy",
      sshUsername: null,
      hosts: null,
    });
  });

  test("adds, filters, reveals, and edits SSH username & password credentials", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");

    await s.click("Add");
    await s.click("SSH credential");
    await s.click("Username & password");
    await s.input("Name", "Router Console");
    await s.input("Username", "admin");
    await s.input("Password", "s3cr3t-ssh-pw ");
    await s.input("Allowed hosts (optional)", "192.0.2.1:22");
    await s.click("Add item");

    await until(() => s.hasRow("Router Console"), "the SSH password row");
    const rowScope = s.row("Router Console");
    expect(rowScope.getByText("Password")).toBeTruthy();
    expect(
      rowScope.queryByRole("button", { name: "Copy public key" }),
    ).toBeNull();
    expect(
      rowScope.queryByRole("button", { name: "Copy install command" }),
    ).toBeNull();
    expect(s.view.container.textContent).not.toContain("s3cr3t-ssh-pw");

    await s.click("SSH");
    expect(s.hasRow("Router Console")).toBe(true);
    expect(s.hasRow("Facebook")).toBe(false);

    // Reveal shows Username and Password
    await s.act(() =>
      rtl.fireEvent.click(rowScope.getByRole("button", { name: "Show" })),
    );
    const revealed = await until(
      () => rowScope.queryByLabelText("Revealed values"),
      "revealed SSH password values",
    );
    expect(revealed.textContent).toContain("admin");
    expect(revealed.textContent).toContain("s3cr3t-ssh-pw");

    // Edit pre-selects Username & password and updates credentials
    await s.act(() =>
      rtl.fireEvent.click(rowScope.getByRole("button", { name: "Edit" })),
    );
    const editHeading = await until(
      () => s.q.queryByText("Edit Router Console"),
      "edit SSH password form",
    );
    const editForm = rtl.within(editHeading.closest("form") as HTMLFormElement);
    expect(
      (editForm.getByLabelText("Username") as HTMLInputElement).value,
    ).toBe("admin");
    expect(
      (editForm.getByLabelText("Password") as HTMLInputElement).value,
    ).toBe("s3cr3t-ssh-pw ");
    await s.act(() =>
      rtl.fireEvent.input(editForm.getByLabelText("Password"), {
        target: { value: "updated-ssh-pw" },
      }),
    );
    await s.click("Save changes");
    await until(
      () => s.q.queryByText("Edit Router Console") === null,
      "SSH password edit saved",
    );
    const lastUpdate = s.updates.at(-1);
    expect(lastUpdate?.fields).toMatchObject({
      name: "Router Console",
      sshUsername: "admin",
      hosts: ["192.0.2.1:22"],
    });
    expect(lastUpdate?.values).toEqual({
      type: "ssh_key",
      password: "updated-ssh-pw",
    });
  });

  test("clears stale client validation errors and surfaces field-specific Hub rejections", async () => {
    const s = await open({
      items: [f.vaultItem],
    });
    await until(() => s.q.queryByText("Facebook"), "the list");

    await s.click("Add");
    await s.click("SSH credential");
    await s.input("Name", "Prod Server");
    await s.input(
      "Private key",
      "-----BEGIN OPENSSH PRIVATE KEY-----\ntruncated",
    );
    await s.click("Add item");

    const clientAlert = await until(
      () => s.q.queryByRole("alert"),
      "client SSH validation alert",
    );
    expect(clientAlert.textContent).toBe(VAULT_SSH_KEY_ERROR);

    s.client.vaultAdd = async () => {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "values.passphrase: this private key requires a passphrase",
      );
    };
    await s.input(
      "Private key",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----",
    );
    await s.click("Add item");

    await until(
      () =>
        s.q.queryByRole("alert")?.textContent ===
        VAULT_SSH_PASSPHRASE_REQUIRED_ERROR,
      "Hub passphrase-required alert",
    );
  });

  test("mobile layout renders responsive SSH rows, full-width revealed keys, and touch-friendly SSH forms", async () => {
    const sshItem: VaultItem = {
      ...f.vaultSshKey,
      name: "VeryLongProductionBastionKeyNameForMobileWrappingCheck",
      sshUsername: "very_long_deploy_username",
      hosts: ["bastion-01.production.internal.example.com:2222", "10.20.30.40"],
      fingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
      hasPassphrase: true,
    };
    const s = await open({
      revealMs: 5_000,
      entries: [
        {
          item: sshItem,
          values: {
            type: "ssh_key",
            privateKey:
              "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n-----END OPENSSH PRIVATE KEY-----\n",
            publicKey: sshItem.publicKey,
            passphrase: "super-secret-passphrase",
          },
        },
      ],
    });
    await until(() => s.hasRow(sshItem.name), "the SSH row");

    const rowScope = s.row(sshItem.name);
    const li = rowScope.getByRole("button", { name: "Show" }).closest("li");
    expect(li).toBeTruthy();
    const rowGrid = li?.firstElementChild as HTMLElement;
    expect(rowGrid.className).toContain("flex-col");
    expect(rowGrid.className).toContain("sm:flex-row");

    // Action group must not use shrink-0 so buttons wrap cleanly without squeezing metadata.
    const showBtn = rowScope.getByRole("button", { name: "Show" });
    const actionsDiv = showBtn.parentElement as HTMLElement;
    expect(actionsDiv.className).not.toContain("shrink-0");
    expect(actionsDiv.className).toContain("flex-wrap");
    for (const label of [
      "Copy install command",
      "Copy public key",
      "Show",
      "Edit",
      "Delete",
    ]) {
      const btn = rowScope.getByRole("button", { name: label });
      expect(btn.className).toContain("min-h-10");
    }

    // Reveal SSH values and check stacked full-width layout (no w-28 crushing keys).
    await s.act(() => rtl.fireEvent.click(showBtn));
    const revealed = await until(
      () => rowScope.queryByLabelText("Revealed values"),
      "revealed SSH values",
    );
    expect(revealed.innerHTML).not.toContain("w-28");
    const pre = revealed.querySelector("pre");
    expect(pre).toBeTruthy();
    expect(pre?.className).toContain("w-full");
    expect(pre?.className).toContain("overflow-x-auto");
    expect(pre?.className).toContain("whitespace-pre-wrap");
    expect(pre?.className).toContain("break-all");
    for (const copyLabel of [
      "Copy public key",
      "Copy install command",
      "Copy private key",
      "Copy passphrase",
    ]) {
      const btn = rtl.within(revealed).getByRole("button", { name: copyLabel });
      expect(btn.className).toContain("min-h-10");
    }

    // Add SSH form: responsive source selector, touch-sized file/show controls, text-base textarea.
    await s.click("Add");
    await s.click("SSH credential");
    const sourceFieldset = s.q.getByRole("group", {
      name: "SSH authentication method",
    });
    expect(sourceFieldset.className).toContain("grid-cols-1");
    expect(sourceFieldset.className).toContain("sm:grid-cols-3");
    expect(
      s.q.getByRole("button", { name: "Paste / upload key" }).className,
    ).toContain("min-h-11");
    expect(
      s.q.getByRole("button", { name: "Generate Ed25519 key" }).className,
    ).toContain("min-h-11");
    expect(
      s.q.getByRole("button", { name: "Username & password" }).className,
    ).toContain("min-h-11");

    const textarea = s.q.getByLabelText("Private key") as HTMLTextAreaElement;
    expect(textarea.className).toContain("text-base");
    expect(textarea.className).toContain("sm:text-xs");

    const loadLabel = s.q.getByText("Load from file").closest("label");
    expect(loadLabel?.className).toContain("min-h-10");
    const formShowBtn = rtl
      .within(loadLabel?.parentElement as HTMLElement)
      .getByRole("button", { name: "Show" });
    expect(formShowBtn.className).toContain("min-h-10");

    // Loading a private key file populates the textarea cleanly.
    const fileInput = loadLabel?.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const keyFile = new File(
      [
        "-----BEGIN OPENSSH PRIVATE KEY-----\nloaded-from-file\n-----END OPENSSH PRIVATE KEY-----\n",
      ],
      "id_ed25519",
    );
    Object.defineProperty(fileInput, "files", {
      value: [keyFile],
      configurable: true,
    });
    await s.act(() => rtl.fireEvent.change(fileInput));
    await until(
      () => textarea.value.includes("loaded-from-file"),
      "private key populated from file",
    );

    // Edit SSH form also renders responsive SshKeyFields and break-words title.
    await s.click("Cancel");
    await s.act(() =>
      rtl.fireEvent.click(rowScope.getByRole("button", { name: "Edit" })),
    );
    const editHeading = await until(
      () => s.q.queryByText(`Edit ${sshItem.name}`),
      "edit ssh form heading",
    );
    expect(editHeading.className).toContain("break-words");
    const editForm = editHeading.closest("form") as HTMLFormElement;
    const editTextarea = rtl
      .within(editForm)
      .getByLabelText("Private key") as HTMLTextAreaElement;
    expect(editTextarea.className).toContain("text-base");
    expect(editTextarea.className).toContain("sm:text-xs");
  });

  test("adds, reveals, and edits SSH-targeted sudo items and SSH credentials with remote sudo", async () => {
    const s = await open({
      entries: [
        {
          item: {
            ...f.vaultSshKey,
            name: "Bastion Key",
            sshUsername: "deploy",
            hosts: ["198.51.100.10"],
          },
          values: {
            type: "ssh_key",
            privateKey:
              "-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----\n",
            publicKey: f.vaultSshKey.publicKey,
          },
        },
      ],
    });
    await until(() => s.hasRow("Bastion Key"), "existing SSH row");
    s.hub.emit({ type: "device.updated", data: { device: f.pc } });
    await until(
      () => s.client.store.getState().devices[f.pc.id],
      "device loaded",
    );

    // 1. Add SSH-targeted sudo item (hosts + optional SSH username)
    await s.click("Add");
    await s.click("Sudo password");
    await s.input("Name", "Prod SSH Sudo");
    await s.click("SSH host / credential");
    await s.input("SSH hosts", "198.51.100.10");
    await s.input("SSH username (optional)", "ubuntu");
    await s.input(/^Sudo password$/, "ssh-sudo-pw ");
    await s.click("Add item");

    await until(() => s.hasRow("Prod SSH Sudo"), "SSH sudo row");
    const sudoRow = s.row("Prod SSH Sudo");
    expect(sudoRow.getByText("SSH & sudo · ubuntu@198.51.100.10")).toBeTruthy();

    // Reveal shows SSH username + Sudo password
    await s.act(() =>
      rtl.fireEvent.click(sudoRow.getByRole("button", { name: "Show" })),
    );
    const sudoRevealed = await until(
      () => sudoRow.queryByLabelText("Revealed values"),
      "revealed SSH sudo values",
    );
    expect(sudoRevealed.textContent).toContain("SSH username");
    expect(sudoRevealed.textContent).toContain("ubuntu");
    expect(sudoRevealed.textContent).toContain("ssh-sudo-pw");

    // Edit and switch to Paired device + Also use for SSH linked to Bastion Key
    await s.act(() =>
      rtl.fireEvent.click(sudoRow.getByRole("button", { name: "Edit" })),
    );
    const editHeading = await until(
      () => s.q.queryByText("Edit Prod SSH Sudo"),
      "edit SSH sudo form",
    );
    const editForm = rtl.within(editHeading.closest("form") as HTMLFormElement);
    await s.act(() =>
      rtl.fireEvent.click(
        editForm.getByRole("button", { name: "Paired device" }),
      ),
    );
    await s.act(() =>
      rtl.fireEvent.change(editForm.getByLabelText("Device"), {
        target: { value: f.pc.id },
      }),
    );
    await s.act(() =>
      rtl.fireEvent.click(editForm.getByLabelText("Also use for SSH")),
    );
    await s.act(() =>
      rtl.fireEvent.change(
        editForm.getByLabelText("SSH credential (optional)"),
        { target: { value: f.vaultSshKey.id } },
      ),
    );
    await s.act(() =>
      rtl.fireEvent.click(
        editForm.getByRole("button", { name: "Save changes" }),
      ),
    );
    await until(
      () => s.q.queryByText("Edit Prod SSH Sudo") === null,
      "sudo edit closed",
    );
    const updatedSudo = s.updates.at(-1);
    expect(updatedSudo?.fields).toMatchObject({
      device: f.pc.id,
      sshItem: f.vaultSshKey.id,
      hosts: ["198.51.100.10"],
      sshUsername: "ubuntu",
    });

    // 2. Add SSH generated key with optional sudo password -> Sudo pill badge + Reveal
    await s.click("Add");
    await s.click("SSH credential");
    await s.click("Generate Ed25519 key");
    await s.input("Name", "Gen Key With Sudo");
    await s.input("Default username (optional)", "deploy");
    await s.input("Sudo password (optional)", "gen-sudo-secret");
    await s.click("Generate key");

    await until(() => s.hasRow("Gen Key With Sudo"), "generated SSH row");
    const genRow = s.row("Gen Key With Sudo");
    expect(genRow.getByText("Sudo")).toBeTruthy();
    await s.act(() =>
      rtl.fireEvent.click(genRow.getByRole("button", { name: "Show" })),
    );
    const genRevealed = await until(
      () => genRow.queryByLabelText("Revealed values"),
      "revealed generated SSH + sudo",
    );
    expect(genRevealed.textContent).toContain("gen-sudo-secret");

    // 3. Add SSH username & password with separate sudo password (unchecking reuse)
    await s.click("Add");
    await s.click("SSH credential");
    await s.click("Username & password");
    await s.input("Name", "Pass + Separate Sudo");
    await s.input("Username", "ops");
    await s.act(() =>
      rtl.fireEvent.input(s.q.getByLabelText(/^Password$/), {
        target: { value: "ssh-pw-only" },
      }),
    );
    const reuseBox = s.q.getByLabelText(
      "Also use this password for sudo",
    ) as HTMLInputElement;
    expect(reuseBox.checked).toBe(true);
    await s.act(() => rtl.fireEvent.click(reuseBox));
    expect(reuseBox.checked).toBe(false);
    await s.input("Sudo password (optional)", "sep-sudo-secret");
    await s.click("Add item");

    await until(
      () => s.hasRow("Pass + Separate Sudo"),
      "SSH password + separate sudo row",
    );
    const sepRow = s.row("Pass + Separate Sudo");
    expect(sepRow.getByText("Sudo")).toBeTruthy();
    await s.act(() =>
      rtl.fireEvent.click(sepRow.getByRole("button", { name: "Show" })),
    );
    const sepRevealed = await until(
      () => sepRow.queryByLabelText("Revealed values"),
      "revealed separate sudo values",
    );
    expect(sepRevealed.textContent).toContain("ssh-pw-only");
    expect(sepRevealed.textContent).toContain("sep-sudo-secret");

    // Edit that password item back to "Also use this password for sudo"
    await s.act(() =>
      rtl.fireEvent.click(sepRow.getByRole("button", { name: "Edit" })),
    );
    const sepEditHeading = await until(
      () => s.q.queryByText("Edit Pass + Separate Sudo"),
      "edit separate sudo form",
    );
    const sepEditForm = rtl.within(
      sepEditHeading.closest("form") as HTMLFormElement,
    );
    await s.act(() =>
      rtl.fireEvent.click(
        sepEditForm.getByLabelText("Also use this password for sudo"),
      ),
    );
    await s.act(() =>
      rtl.fireEvent.click(
        sepEditForm.getByRole("button", { name: "Save changes" }),
      ),
    );
    await until(
      () => s.q.queryByText("Edit Pass + Separate Sudo") === null,
      "separate sudo edit saved",
    );
    expect(s.updates.at(-1)?.fields).toMatchObject({
      sudoUsesSshPassword: true,
    });
    expect(s.updates.at(-1)?.values).toEqual({
      type: "ssh_key",
      password: "ssh-pw-only",
    });
  });
});

describe("API key allowed sites in Vault Add & Edit forms", () => {
  test("edits a Tavily key to remove remembered extra hosts, add a host via URL, clear all hosts, and restore defaults", async () => {
    const tavilyWithExtras: VaultItem = {
      ...f.vaultApiKey,
      name: "Tavily",
      hosts: ["api.tavily.com", "oceanofpdf.com", "annas-archive.org"],
    };
    const s = await open({ items: [tavilyWithExtras] });
    await until(() => s.q.queryByText("Tavily"), "the Tavily row");
    expect(s.row("Tavily").getByText(/oceanofpdf\.com/)).toBeTruthy();
    expect(s.row("Tavily").getByText(/annas-archive\.org/)).toBeTruthy();

    // 1. Open Edit and verify pills + Default badge + accessible remove buttons.
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Tavily").getByRole("button", { name: "Edit" }),
      ),
    );
    const editHeading = await until(
      () => s.q.queryByText("Edit Tavily"),
      "the edit form",
    );
    const form = rtl.within(editHeading.closest("form") as HTMLFormElement);
    expect(form.getByText("Default")).toBeTruthy();
    expect(
      form.getByRole("button", { name: "Remove oceanofpdf.com" }),
    ).toBeTruthy();
    expect(
      form.getByRole("button", { name: "Remove annas-archive.org" }),
    ).toBeTruthy();

    // 2. Inline validation rejects unsafe hosts without modifying chips.
    await s.act(() =>
      rtl.fireEvent.input(form.getByLabelText("Add site"), {
        target: { value: "http://evil.example" },
      }),
    );
    await s.act(() =>
      rtl.fireEvent.click(form.getByRole("button", { name: "Add site" })),
    );
    expect(form.getByRole("alert").textContent).toContain("https://");

    await s.act(() =>
      rtl.fireEvent.input(form.getByLabelText("Add site"), {
        target: { value: "127.0.0.1" },
      }),
    );
    await s.act(() =>
      rtl.fireEvent.keyDown(form.getByLabelText("Add site"), {
        key: "Enter",
      }),
    );
    expect(form.getByRole("alert").textContent).toContain("IP addresses");

    // 3. Remove the two extra hosts and add a new normalized https URL via Enter.
    await s.act(() =>
      rtl.fireEvent.click(
        form.getByRole("button", { name: "Remove oceanofpdf.com" }),
      ),
    );
    await s.act(() =>
      rtl.fireEvent.click(
        form.getByRole("button", { name: "Remove annas-archive.org" }),
      ),
    );
    expect(
      form.queryByRole("button", { name: "Remove oceanofpdf.com" }),
    ).toBeNull();

    await s.act(() =>
      rtl.fireEvent.input(form.getByLabelText("Add site"), {
        target: { value: "https://Search.Custom.Org/v1?q=test" },
      }),
    );
    await s.act(() =>
      rtl.fireEvent.keyDown(form.getByLabelText("Add site"), {
        key: "Enter",
      }),
    );
    expect(
      form.getByRole("button", { name: "Remove search.custom.org" }),
    ).toBeTruthy();

    // Duplicate detection on normalized host.
    await s.act(() =>
      rtl.fireEvent.input(form.getByLabelText("Add site"), {
        target: { value: "API.TAVILY.COM:443" },
      }),
    );
    await s.act(() =>
      rtl.fireEvent.click(form.getByRole("button", { name: "Add site" })),
    );
    expect(form.getByRole("alert").textContent).toContain(
      "already in the list",
    );
    await s.act(() =>
      rtl.fireEvent.input(form.getByLabelText("Add site"), {
        target: { value: "" },
      }),
    );

    // Save changes and verify payload + updated row subtitle.
    await s.act(() =>
      rtl.fireEvent.click(form.getByRole("button", { name: "Save changes" })),
    );
    await until(() => s.q.queryByText("Edit Tavily") === null, "edit closed");
    expect(s.updates.at(-1)?.fields?.hosts).toEqual([
      "api.tavily.com",
      "search.custom.org",
    ]);
    await until(
      () => s.row("Tavily").queryByText(/search\.custom\.org/) !== null,
      "updated subtitle",
    );
    expect(s.row("Tavily").queryByText(/oceanofpdf\.com/)).toBeNull();

    // 4. Re-open Edit, remove ALL hosts (including default), see Restore default, then clear and save.
    await s.act(() =>
      rtl.fireEvent.click(
        s.row("Tavily").getByRole("button", { name: "Edit" }),
      ),
    );
    const editHeading2 = await until(
      () => s.q.queryByText("Edit Tavily"),
      "the edit form again",
    );
    const form2 = rtl.within(editHeading2.closest("form") as HTMLFormElement);
    await s.act(() =>
      rtl.fireEvent.click(
        form2.getByRole("button", { name: "Remove api.tavily.com" }),
      ),
    );
    await s.act(() =>
      rtl.fireEvent.click(
        form2.getByRole("button", { name: "Remove search.custom.org" }),
      ),
    );
    const restoreBtn = form2.getByRole("button", {
      name: /Restore Tavily default/,
    });
    expect(restoreBtn).toBeTruthy();

    // Test Restore default button puts api.tavily.com back, then remove again and save empty (null).
    await s.act(() => rtl.fireEvent.click(restoreBtn));
    expect(
      form2.getByRole("button", { name: "Remove api.tavily.com" }),
    ).toBeTruthy();
    await s.act(() =>
      rtl.fireEvent.click(
        form2.getByRole("button", { name: "Remove api.tavily.com" }),
      ),
    );
    await s.act(() =>
      rtl.fireEvent.click(form2.getByRole("button", { name: "Save changes" })),
    );
    await until(
      () => s.q.queryByText("Edit Tavily") === null,
      "cleared edit closed",
    );
    expect(s.updates.at(-1)?.fields?.hosts).toBeNull();
  });

  test("adds a custom API key with pre-bound allowed sites right from the Add form", async () => {
    const s = await open();
    await until(() => s.q.queryByText("Facebook"), "the list");
    await s.click("Add");
    await s.click("API key");

    await s.input("Name", "Custom Books API");
    await s.input("Key", "custom-token-xyz");
    await s.input("Add site", "https://API.Books.Example/v2");
    await s.click("Add site");
    expect(
      s.q.getByRole("button", { name: "Remove api.books.example" }),
    ).toBeTruthy();

    await s.click("Add item");
    await until(
      () => s.q.queryByText("Custom Books API"),
      "the new custom key",
    );
    const sent = s.hub.received.find((c) => c.method === "vault.add");
    expect(sent?.params).toMatchObject({
      type: "api_key",
      fields: {
        name: "Custom Books API",
        bots: "all",
        hosts: ["api.books.example"],
      },
    });
  });
});
