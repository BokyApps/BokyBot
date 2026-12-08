import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { ConversationContext, MessageBoundary } from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import {
  ChatView,
  ContextDivider,
  ContextMeter,
  contextMeterTone,
  formatTokensCompact,
} from "./index.ts";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  window.history.replaceState(
    null,
    "",
    window.location.pathname + window.location.search,
  );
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

const baseContext: ConversationContext = {
  usedTokens: 42_000,
  windowTokens: 512_000,
  thresholdTokens: 409_600,
  percent: 8,
  strategy: "handoff_rotate",
  autoCompactEnabled: true,
  idleEnabled: true,
  idleMinutes: 50,
  idleMinTokens: 200_000,
  compacting: false,
  hasActiveHandoff: false,
  canCompact: true,
};

describe("ContextMeter & ContextDivider", () => {
  test("formats token counts and computes tone thresholds accurately", () => {
    expect(formatTokensCompact(42_000)).toBe("42k");
    expect(formatTokensCompact(512_000)).toBe("512k");
    expect(formatTokensCompact(1_000_000)).toBe("1M");
    expect(contextMeterTone(baseContext)).toBe("normal");
    expect(
      contextMeterTone({
        ...baseContext,
        usedTokens: 390_000,
        percent: 76,
      }),
    ).toBe("warn");
    expect(
      contextMeterTone({
        ...baseContext,
        usedTokens: 410_000,
        percent: 80,
      }),
    ).toBe("critical");
    expect(
      contextMeterTone({
        ...baseContext,
        usedTokens: 465_000,
        thresholdTokens: 500_000,
        percent: 91,
      }),
    ).toBe("critical");
  });

  test("renders pill, toggles popover on click/Escape, and triggers manual handoff refresh", async () => {
    let calls = 0;
    const view = rtl.render(
      <ContextMeter
        context={{
          ...baseContext,
          usedTokens: 390_000,
          percent: 76,
          lastCompactedAt: 1_791_000_000_000,
          lastCompactionKind: "threshold",
        }}
        running={false}
        onCompact={async () => {
          calls += 1;
        }}
      />,
    );

    const pill = view.getByTestId("context-meter-pill");
    expect(pill.textContent).toContain("390k / 512k · 76%");
    expect(pill.className).toContain("amber");
    expect(view.queryByTestId("context-meter-popover")).toBeNull();

    await rtl.act(async () => {
      rtl.fireEvent.click(pill);
    });
    const popover = view.getByTestId("context-meter-popover");
    expect(popover.textContent).toContain("390,000 / 512,000 · 76%");
    expect(popover.textContent).toContain("Handoff + fresh session at 410k");
    expect(popover.textContent).toContain("After 50m idle when ≥200k");
    expect(popover.textContent).toContain("Threshold");

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByTestId("context-compact-button"));
    });
    expect(calls).toBe(1);

    await rtl.act(async () => {
      rtl.fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(view.queryByTestId("context-meter-popover")).toBeNull();
  });

  test("disables manual refresh button while running or when canCompact is false", async () => {
    const view = rtl.render(
      <ContextMeter
        context={{ ...baseContext, canCompact: false }}
        running={true}
        onCompact={async () => {}}
      />,
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByTestId("context-meter-pill"));
    });
    const button = view.getByTestId(
      "context-compact-button",
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  test("ContextDivider renders handoff boundaries distinctly from restart and brain dividers without svgs", () => {
    const handoffBoundary: MessageBoundary = {
      kind: "handoff",
      label: "Context refreshed via handoff · 412k → fresh session",
    };
    const restartBoundary: MessageBoundary = {
      kind: "restart",
      label: "Boss restarted",
    };
    const brainBoundary: MessageBoundary = {
      kind: "brain",
      label: "Boss now uses claude-opus-4-6",
    };

    const view = rtl.render(
      <ul>
        <ContextDivider boundary={restartBoundary} at={1_791_000_000_000} />
        <ContextDivider boundary={brainBoundary} at={1_791_000_010_000} />
        <ContextDivider boundary={handoffBoundary} at={1_791_000_020_000} />
      </ul>,
    );

    const handoffNode = view.getByTestId("context-divider-handoff");
    expect(handoffNode.textContent).toContain(
      "Context refreshed via handoff · 412k → fresh session",
    );
    expect(handoffNode.innerHTML).toContain("border-dotted");
    expect(view.container.querySelectorAll("svg")).toHaveLength(0);
    expect(view.container.textContent).toContain(
      "Fresh context · Boss restarted",
    );
    expect(view.container.textContent).toContain(
      "Boss now uses claude-opus-4-6",
    );
  });

  test("ChatView shows live context meter and App fetches context & triggers conversation.compact", async () => {
    const staticChat = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        bots={[f.boss]}
        messages={[f.userMessage, f.answer]}
        conversationContext={baseContext}
        onSelect={() => {}}
        onSend={async () => {}}
        onCompact={async () => {}}
      />,
    );
    expect(staticChat.getByTestId("context-meter-pill").textContent).toContain(
      "42k / 512k · 8%",
    );
    rtl.cleanup();

    const hub = await FakeHub.start({
      bots: [f.boss],
      devices: [f.pc],
      user: f.owner,
      initialEvents: f.events.slice(0, 17) as never,
      conversationContexts: {
        [f.conversation.id]: {
          ...baseContext,
          usedTokens: 412_000,
          percent: 80,
        },
      },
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
    await until(() => client.connection.state === "live", "live connection");
    const pill = await until(
      () => view.queryByTestId("context-meter-pill"),
      "context meter pill",
    );
    await until(
      () => pill.textContent?.includes("412k / 512k · 80%"),
      "fetched context values",
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(pill);
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByTestId("context-compact-button"));
    });

    const compactCall = await until(
      () => hub.received.find((c) => c.method === "conversation.compact"),
      "conversation.compact RPC",
    );
    expect(compactCall.params).toEqual({
      conversationId: f.conversation.id,
      reason: "manual",
    });

    await until(
      () => pill.textContent?.includes("0 / 512k · 0%"),
      "reset context meter after handoff",
    );
    await until(
      () => view.queryByTestId("context-divider-handoff"),
      "handoff divider in transcript",
    );
  });
});
