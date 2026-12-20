/**
 * U-34, rendered: the held-secret card in the real chat, through the real `App`, the real
 * `HubClient` and the fake Hub (P-04). TASKS.md rule 6; INV-07, INV-21.
 *
 * What must hold:
 * - a hold found by a run of the open conversation asks there, as a card; one with no run
 *   (a sweep) or from another conversation doesn't (it is Settings' to show);
 * - the placeholder left in a message renders as a chip, never as text a user could read
 *   as the value, and a hostile label stays text;
 * - Keep needs a recent sign-in: the step-up asks, and the same Keep is sent once more.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  ErrorCode,
  MessageId,
  QuarantineId,
  quarantinePlaceholder,
  RpcError,
  type SecretQuarantine,
} from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import type { AuthApi } from "../settings/auth-api.ts";
import { KEEP_REAUTH_REASON } from "./QuarantinePanel.tsx";

withDom();

const NOW = f.quarantine.createdAt + 1_000;
// The card reads the injected clock: a live hold needs an expiry ahead of NOW.
const held: SecretQuarantine = {
  ...f.quarantine,
  expiresAt: NOW + 3_600_000,
};
const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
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

async function open(clock: () => number = () => NOW) {
  const hub = await FakeHub.start({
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
  let reauths = 0;
  const api = {
    passkeysAvailable: false,
    reauth: async () => {
      reauths++;
      return { ok: true };
    },
  } as unknown as AuthApi;
  const view = rtl.render(
    <App
      client={client}
      initialTab="chats"
      initialConversationId={f.conversation.id}
      clock={clock}
      auth={{ api, totp: false }}
    />,
  );
  const q = rtl.within(view.container);
  await until(() => client.connection.state === "live", "a live connection");
  const act = (fn: () => void) => rtl.act(async () => fn());
  return {
    hub,
    client,
    view,
    q,
    reauths: () => reauths,
    hold: (quarantine: SecretQuarantine) =>
      hub.emit({ type: "secret.quarantined", data: { quarantine } }),
    click: (name: string | RegExp) =>
      act(() => rtl.fireEvent.click(q.getByRole("button", { name }))),
    act,
  };
}

describe("U-34: the held-secret card in the chat", () => {
  test("a hold from this conversation's run asks here; a sweep's doesn't", async () => {
    const s = await open();
    const { runId: _, ...swept } = {
      ...held,
      id: QuarantineId.parse("q_swept0001"),
      label: "Swept token",
      placeholder: quarantinePlaceholder("Swept token", "q_swept0001"),
    };
    s.hold(swept as SecretQuarantine);
    s.hold(held);
    const card = await until(
      () => s.q.queryByRole("region", { name: "Held secret" }),
      "the card",
    );
    expect(card.textContent).toContain("API key");
    expect(card.textContent).toContain("OpenAI-style key");
    expect(card.textContent).toContain("in ~/projects/app/.env on");
    expect(s.q.queryAllByRole("region", { name: "Held secret" })).toHaveLength(
      1,
    );
    expect(s.view.container.textContent).not.toContain("Swept token");
  });

  test("the placeholder in a message is a chip, and a hostile label stays text", async () => {
    const s = await open();
    const label = '<img src=x onerror="alert(1)">';
    s.hub.emit({
      type: "message.created",
      data: {
        message: {
          ...f.answer,
          id: MessageId.parse("msg_held00001"),
          text: `Your key is ${quarantinePlaceholder(label, f.quarantine.id)} now.`,
          createdAt: f.answer.createdAt + 5_000,
        },
      },
    });
    const chip = await until(
      () => s.view.container.querySelector("[data-quarantine]"),
      "the chip",
    );
    expect(chip.textContent).toContain(`Secret held: ${label}`);
    expect(chip.className).toContain("select-none");
    expect(s.view.container.querySelector("img[src=x]")).toBeNull();
    // The bracketed placeholder text itself is not left in the message.
    expect(s.view.container.textContent).not.toContain("[secret held:");
  });

  test("Keep asks to confirm it's you, then sends the same Keep once more", async () => {
    const s = await open();
    const sent: unknown[] = [];
    s.client.secretKeep = async (input) => {
      sent.push(input);
      if (sent.length === 1)
        throw new RpcError(ErrorCode.ReauthRequired, "reauth required");
      return { status: "kept" };
    };
    s.hold(held);
    await until(
      () => s.q.queryByRole("region", { name: "Held secret" }),
      "the card",
    );
    await s.click("Keep…");
    await s.act(() =>
      rtl.fireEvent.change(s.q.getByLabelText("Where it may be sent"), {
        target: { value: "store" },
      }),
    );
    await s.act(() =>
      rtl.fireEvent.input(s.q.getByLabelText("Saved as"), {
        target: { value: "app/openai" },
      }),
    );
    await s.click("Keep it");
    await until(() => s.q.queryByText(KEEP_REAUTH_REASON), "the step-up");
    await s.act(() =>
      rtl.fireEvent.input(s.q.getByLabelText("Password"), {
        target: { value: "pw" },
      }),
    );
    await s.click("Confirm");
    await until(
      () => s.q.queryByRole("region", { name: "Held secret" }),
      "the chat again",
    );
    expect(s.reauths()).toBe(1);
    const keep = {
      quarantineId: f.quarantine.id,
      use: { kind: "store", backend: "bitwarden", name: "app/openai" },
      label: f.quarantine.label,
    };
    expect(sent).toEqual([keep, keep]);
  });

  test("a hold that expires while the chat is open drops its Keep on the next event", async () => {
    let clock = NOW;
    const s = await open(() => clock);
    s.hold(held);
    const card = await until(
      () => s.q.queryByRole("region", { name: "Held secret" }),
      "the card",
    );
    expect(card.textContent).toContain("Keep…");
    // The tab sits idle past the expiry, then any event re-renders it. The card must read
    // the expiry from the clock at render, not a value `App` froze when it mounted.
    clock = held.expiresAt + 1;
    s.hub.emit({
      type: "message.created",
      data: {
        message: {
          ...f.answer,
          id: MessageId.parse("msg_expired001"),
          createdAt: f.answer.createdAt + 9_000,
        },
      },
    });
    await until(
      () =>
        s.view.container.textContent?.includes(
          "expired and the value was deleted",
        ),
      "the expired outcome",
    );
    expect(s.q.queryByRole("button", { name: /Keep/ })).toBeNull();
  });
});
