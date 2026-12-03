/**
 * U-14: an ask that is in no conversation of the decider's (OQ-01). A call on a device
 * shared with the run's user is decided by the device's owner, whose chat never shows the
 * sharee's conversation — so the card has no chat to sit in and, without a surface of
 * its own, the ask would sit unseen and expire to deny.
 *
 * Rendered through the real `App` and the real `HubClient` against the fake Hub (P-04),
 * so the whole path is exercised: the event, the surface, the decision on the wire.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Approval } from "@bokybot/protocol";
import { hashArgs } from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";

withDom();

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

/**
 * An ask on a device of the owner's, made by a run of somebody else: the approval names
 * the sharee's conversation, which this user's client has never seen.
 */
async function sharedAsk(): Promise<Approval> {
  const args = { path: "~/shared.txt", content: "hi\n" };
  return {
    ...f.approval,
    id: "apr_shared0001" as Approval["id"],
    userId: f.ids.member,
    deciderId: f.ids.owner,
    conversationId: "cnv_shared0001" as Approval["conversationId"],
    runId: "run_shared0001" as Approval["runId"],
    args,
    argsHash: await hashArgs(args),
    summary: "Write `~/shared.txt` on Sarel's PC",
    reason: "policy",
    status: "pending",
  };
}

/** A live client on a fake Hub, with the app open on a chat. */
async function app() {
  const hub = await FakeHub.start({
    bots: [f.boss],
    devices: [f.pc],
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
  await until(() => client.connection.state === "live", "a live connection");
  return { hub, client, view, q: rtl.within(view.container) };
}

describe("an ask in no conversation of the decider's", () => {
  test("it waits for the owner, and their decision goes to the Hub", async () => {
    const { hub, view, q } = await app();
    const ask = await sharedAsk();
    hub.emit({ type: "approval.requested", data: { approval: ask } });

    const waiting = await until(
      () => q.queryByRole("region", { name: "Waiting for you" }),
      "the waiting card",
    );
    expect(waiting.textContent).toContain(ask.summary);

    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(waiting).getByRole("button", { name: "Approve" }),
      );
    });

    const sent = await until(
      () => hub.received.find((r) => r.method === "approval.respond")?.params,
      "the decision",
    );
    expect(sent).toMatchObject({
      approvalId: ask.id,
      decision: "approve",
      // The approval's own hash: the decision applies to the arguments shown.
      argsHash: ask.argsHash,
      scope: "once",
    });
    // And the card leaves the waiting surface once it is decided.
    await until(
      () => q.queryByRole("region", { name: "Waiting for you" }) === null,
      "the decided card to leave",
    );
    expect(view.container.textContent).not.toContain(ask.summary);
  });

  test("an ask in a conversation of the user's own is not waiting: it is in that chat", async () => {
    const { hub, q } = await app();
    hub.emit({ type: "approval.requested", data: { approval: f.approval } });
    await until(
      () => q.queryByRole("region", { name: "Approval needed" }),
      "the chat's card",
    );
    expect(q.queryByRole("region", { name: "Waiting for you" })).toBeNull();
  });
});
