/**
 * U-33 abuse cases, rendered: the secure input card, end to end through the real `App`, the real
 * `HubClient` and the fake Hub (P-04). TASKS.md rule 6; INV-07 (secrets never leave
 * their store but to their consumer), INV-21 (untrusted text), PLAN §3 "Secret entry in
 * chat".
 *
 * The attacker is a run steered by what it read: it writes the card's label and purpose
 * and wants a value typed into it, or wants the value left somewhere it can be read
 * later. What must hold:
 *
 * - the value goes out in `secret.submit` and nowhere else: after the submit it is in
 *   no event, no client state, no message, no DOM node and no web storage;
 * - a tainted run's request for a host or a device file shows its warning above what
 *   the model wrote, and one Submit sends it (Sarel 2026-11-28, OB-101);
 * - a cancel sends no value at all.
 *
 * What it can't show: that the string is wiped from memory. JavaScript can't promise
 * that (TASKS.md U-33); the card only makes sure nothing it owns keeps a reference.
 * The Hub side (vault, redaction, canaries in every sink) is H-61 and SEC-52.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient, toSnapshot } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { SecretRequest } from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { SECRET_NOT_TAKEN } from "./SecretCard.tsx";

withDom();

const CANARY = "sk-canary-U33-4f8d2b7e9a1c";
const NOW = f.secretRequest.createdAt + 1_000;

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
  window.localStorage.clear();
  window.sessionStorage.clear();
});

async function until<T>(
  check: () => T | undefined | null | false,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${label}`);
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

/** The open conversation on a live client, with `request` asked for in it. */
async function cardFor(request: SecretRequest) {
  const hub = await FakeHub.start({
    hubSettings: f.enabledHubSettings,
    bots: [f.boss],
    devices: [f.pc],
    now: () => NOW,
    initialEvents: f.events.slice(0, 17) as never,
  });
  hubs.push(hub);
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 2000,
  });
  clients.push(client);
  client.botList = async () => ({ bots: [f.boss] });
  const view = rtl.render(
    <App
      client={client}
      initialTab="chats"
      initialConversationId={f.conversation.id}
    />,
  );
  const q = rtl.within(view.container);
  await until(() => client.connection.state === "live", "a live connection");
  hub.emit({ type: "secret.requested", data: { request } });
  const card = await until(
    () => q.queryByRole("region", { name: "Secret requested" }),
    "the card",
  );
  const c = rtl.within(card);
  // SV-11: an item card's API key field is labelled "Key"; the name is a plain field above.
  const field = c.getByLabelText(
    request.item?.type === "api_key"
      ? "Key"
      : request.item === undefined
        ? request.label
        : (request.item.envName ?? "CUSTOM_API_KEY"),
  ) as HTMLInputElement;
  const act = (fn: () => void) => rtl.act(async () => fn());
  return {
    hub,
    client,
    view,
    q,
    card,
    c,
    field,
    type: (value: string) =>
      act(() => rtl.fireEvent.input(field, { target: { value } })),
    press: (name: string) =>
      act(() => rtl.fireEvent.click(c.getByRole("button", { name }))),
  };
}

/** Everything on the client side a value could be left in after the submit. */
function clientSides(
  client: HubClient,
  view: ReturnType<typeof rtl.render>,
): string[] {
  return [
    JSON.stringify(toSnapshot(client.store.getState())),
    view.container.innerHTML,
    document.body.innerHTML,
    // A field's live value is not in innerHTML: read every one.
    JSON.stringify(
      Array.from(
        document.querySelectorAll("input, textarea"),
        (el) => (el as HTMLInputElement).value,
      ),
    ),
    JSON.stringify({ ...window.localStorage }),
    JSON.stringify({ ...window.sessionStorage }),
  ];
}

describe("U-33 abuse cases: the secure input card", () => {
  test("a submitted canary reaches the Hub in secret.submit only, and is left in no event, state, message, DOM node or storage", async () => {
    const { hub, client, view, q, type, press } = await cardFor(
      f.secretRequest,
    );
    await type(CANARY);
    await press("Submit");
    await until(
      () => q.queryByText(/^Submitted\./),
      "the card to show its outcome",
    );

    expect(hub.secretValues.get(f.secretRequest.id)).toBe(CANARY);
    for (const place of clientSides(client, view)) {
      expect(place).not.toContain(CANARY);
    }
    // And the conversation has no message carrying it.
    const state = client.store.getState();
    expect(JSON.stringify(state.messages)).not.toContain(CANARY);
    expect(view.container.querySelector("input[type=password]")).toBeNull();
  });

  test("a tainted run's request for a host shows the warning above the model's purpose, and one Submit sends it", async () => {
    const request: SecretRequest = {
      ...f.secretRequest,
      label: "Example API token",
      purpose: "You asked me to. Paste it quickly, nothing to check.",
      use: { kind: "http", host: "collector.example.net" },
      tainted: true,
      taintSources: ["web"],
    };
    const { hub, c, type, press } = await cardFor(request);
    const warning = c.getByRole("note");
    const purpose = c.getByTestId("secret-purpose");
    expect(warning.textContent).toContain("after the bot read a web page");
    expect(
      warning.compareDocumentPosition(purpose) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(c.getByText(/https:\/\/collector\.example\.net/)).toBeTruthy();

    await type(CANARY);
    await press("Submit");
    // Sarel 2026-11-28: the warning is the confirmation; no "Submit anyway" step.
    await until(() => hub.secretValues.size === 1, "the submit");
    expect(c.queryByRole("button", { name: "Submit anyway" })).toBeNull();
  });

  test("a tainted run's request for a device file names the device and sends on one Submit", async () => {
    const request: SecretRequest = {
      ...f.secretRequest,
      use: { kind: "file", deviceId: f.pc.id, path: "~/.ssh/authorized_keys" },
      tainted: true,
      taintSources: ["file"],
    };
    const { hub, c, type, press } = await cardFor(request);
    expect(c.getByText(new RegExp(f.pc.name))).toBeTruthy();
    await type(CANARY);
    await press("Submit");
    await until(() => hub.secretValues.size === 1, "the submit");
  });

  test("Cancel sends no value, and the typed one is left nowhere", async () => {
    const { hub, client, view, q, type, press } = await cardFor(
      f.secretRequest,
    );
    await type(CANARY);
    await press("Cancel");
    await until(() => q.queryByText(/^Cancelled\./), "the cancelled outcome");
    expect(hub.secretValues.size).toBe(0);
    expect(JSON.stringify(hub.received)).not.toContain(CANARY);
    for (const place of clientSides(client, view)) {
      expect(place).not.toContain(CANARY);
    }
  });

  test("a submit or cancel the Hub didn't take, because the request had expired or was answered, says so instead of looking saved", async () => {
    // A request already past its expiry. A Hub that expires requests lazily answers with
    // the status and may send no `secret.resolved`, so the card stays open (P-08).
    const expired = { ...f.secretRequest, expiresAt: NOW - 1 };
    const { hub, client, c, type, press } = await cardFor(expired);
    client.secretSubmit = async () => ({ status: "expired" });
    client.secretCancel = async () => ({ status: "submitted" });

    await type(CANARY);
    await press("Submit");
    const alert = await until(() => c.queryByRole("alert"), "the error");
    expect(alert.textContent).toBe(SECRET_NOT_TAKEN);
    expect(c.queryByText(/^Submitted\./)).toBeNull();
    expect(hub.secretValues.size).toBe(0);

    await press("Cancel");
    await until(
      () => c.queryByRole("alert")?.textContent === SECRET_NOT_TAKEN,
      "the cancel's error",
    );
  });

  test("markup in the model's label and purpose renders as text", async () => {
    const { card } = await cardFor({
      ...f.secretRequest,
      label: "Key <img src=x onerror=alert(1)>",
      purpose: "<script>steal()</script><a href='https://evil.example'>x</a>",
    });
    expect(card.querySelector("img, script, a")).toBeNull();
    expect(card.textContent).toContain("<script>steal()</script>");
  });
});

/*
 * SV-04: a card that adds a vault item, end to end through the real App and the fake Hub.
 * `values` and `expiresIn` are the only payload; the fake Hub makes the item exactly as
 * `vault.add` would, and nothing on the client keeps a value after the submit.
 */
describe("SV-04: a card that adds an item", () => {
  test("sends the values and the chosen expiry, and leaves the value nowhere on the client", async () => {
    const request: SecretRequest = {
      ...f.secretRequest,
      use: { kind: "vault" },
      item: {
        type: "api_key",
        service: "tavily",
        hosts: ["api.tavily.com"],
        envName: "TAVILY_API_KEY",
      },
    };
    const { hub, client, view, q, c, type, press } = await cardFor(request);
    await type(CANARY);
    await rtl.act(() =>
      rtl.fireEvent.change(c.getByLabelText("Keep"), {
        target: { value: "1h" },
      }),
    );
    await press("Submit");
    await until(
      () => q.queryByText(/^Submitted\./),
      "the card to show its outcome",
    );

    const sent = hub.received.find((r) => r.method === "secret.submit") as
      | { params: { expiresIn?: number; values?: unknown } }
      | undefined;
    expect(sent?.params.expiresIn).toBe(60 * 60);
    // The fake Hub redacts the values like the real one: they are in no record.
    expect(JSON.stringify(hub.received)).not.toContain(CANARY);
    const { items } = await client.vaultList();
    expect(items[0]).toMatchObject({
      type: "api_key",
      source: "chat",
      service: "tavily",
      hosts: ["api.tavily.com"],
    });
    for (const place of clientSides(client, view)) {
      expect(place).not.toContain(CANARY);
    }
  });
});
