/**
 * RD-05 (PR #524 round 1, Sol's finding 4): the tab watcher outlives the open chat. The
 * hand-off's watcher used to be fed the *selected conversation's* help list, so
 * switching chats retired a live hand-off from the chat the person just left: closing
 * the box's tab then never answered it, and chat A asked again. Here the person opens
 * the desktop from chat A, switches to chat B, and closes the tab — the hand-off must
 * still be answered.
 */
import { afterEach, expect, test } from "bun:test";
import {
  createStore,
  type HubClient,
  initialState,
  reduce,
} from "@bokybot/client";
import { HubProvider } from "@bokybot/client/react";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { DesktopHelp } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { useDesktopHandoffs } from "./desktop-handoff.ts";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

/** A minimal consumer of the hook: one Open desktop button per waiting card. */
function Probe({
  client,
  conversationId,
}: {
  client: HubClient;
  conversationId: string;
}) {
  const handoffs = useDesktopHandoffs(client, conversationId, { pollMs: 40 });
  return (
    <div>
      {handoffs.helps.map((help) => (
        <button key={help.id} type="button" onClick={() => handoffs.open(help)}>
          open {help.reason}
        </button>
      ))}
      <p>{handoffs.openedId !== undefined ? "opened" : ""}</p>
    </div>
  );
}

test("closing the box's tab still answers the hand-off after the person switched chats", async () => {
  const help: DesktopHelp = {
    ...fixtures.desktopHelp,
    createdAt: Date.now() - 1_000,
    expiresAt: Date.now() + 10 * 60_000,
  };
  const state = reduce(initialState, {
    seq: 1,
    ts: help.createdAt,
    type: "desktop.help",
    data: { help },
  });
  const finished: { helpId: string; outcome: string }[] = [];
  const client = {
    store: createStore(state),
    desktopHelpFinish: async (helpId: string, outcome: "done" | "cancel") => {
      finished.push({ helpId, outcome });
      return { ok: true as const };
    },
  } as unknown as HubClient;

  const openedUrls: string[] = [];
  const tab = { closed: false };
  const originalOpen = window.open;
  const originalFetch = globalThis.fetch;
  window.open = ((url: string | URL) => {
    openedUrls.push(String(url));
    return tab as unknown as Window;
  }) as typeof window.open;
  globalThis.fetch = (async () =>
    ({
      ok: true,
      json: async () => ({ path: "/desktop/dsb_x00000001/" }),
    }) as unknown as Response) as unknown as typeof fetch;
  try {
    // Chat A: the card is there; open the box in its own tab.
    const view = rtl.render(
      <HubProvider client={client} autoConnect={false}>
        <Probe
          client={client}
          conversationId={fixtures.conversation.id as string}
        />
      </HubProvider>,
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(view.container).getByRole("button", { name: /open/i }),
      );
      await Bun.sleep(20);
    });
    expect(openedUrls[0]).toContain("/desktop/dsb_x00000001/");

    // Switch to chat B: the hand-off from A keeps being watched.
    view.rerender(
      <HubProvider client={client} autoConnect={false}>
        <Probe client={client} conversationId="cnv_other0001" />
      </HubProvider>,
    );

    // The person closes the box's tab: that answers the hand-off, wherever they are.
    tab.closed = true;
    await rtl.act(async () => {
      await Bun.sleep(200);
    });
    expect(finished).toEqual([{ helpId: help.id as string, outcome: "done" }]);
  } finally {
    window.open = originalOpen;
    globalThis.fetch = originalFetch;
  }
});
