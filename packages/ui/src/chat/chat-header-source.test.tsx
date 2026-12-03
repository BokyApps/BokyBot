/**
 * OB-67: the chat header's second line names the subscription or provider a brain runs on.
 * `chat-view.test.tsx` pins the pure labels; this mounts the view to prove the live path
 * reads `provider.list` and feeds its answer into that line, once for the whole screen.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { ConversationId, type ProviderView } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { ChatView, type ChatViewProps } from "./index.ts";

withDom();
afterEach(() => rtl.cleanup());

const deepseek: ProviderView = { ...f.provider, mine: true, hasKey: true };

function screen(client: NonNullable<ChatViewProps["brainClient"]>) {
  return rtl.render(
    <ChatView
      conversations={[f.conversation]}
      selected={f.conversation}
      messages={[f.answer]}
      bots={[f.boss]}
      activeBotId={f.boss.id}
      onSelect={() => {}}
      onSend={async () => {}}
      brainClient={client}
    />,
  );
}

describe("OB-67 the header names where the brain runs", () => {
  test("the live header reads the provider list and shows the provider on its second line", async () => {
    let reads = 0;
    const client = {
      providerList: async () => {
        reads += 1;
        return { providers: [deepseek] };
      },
      providerTest: () => new Promise<never>(() => {}),
    } as unknown as NonNullable<ChatViewProps["brainClient"]>;
    const rendered = screen(client);
    await rtl.waitFor(() => {
      expect(rendered.getByTestId("chat-model-meta").textContent).toBe(
        "deepseek-chat · DeepSeek API",
      );
    });
    expect(reads).toBe(1);
  });

  test("switching chats does not read the provider list again", async () => {
    let reads = 0;
    const client = {
      providerList: async () => {
        reads += 1;
        return { providers: [deepseek] };
      },
      providerTest: () => new Promise<never>(() => {}),
    } as unknown as NonNullable<ChatViewProps["brainClient"]>;
    const rendered = screen(client);
    await rtl.waitFor(() => {
      expect(rendered.getByTestId("chat-model-meta")).toBeDefined();
    });
    rendered.rerender(
      <ChatView
        conversations={[f.conversation]}
        selected={{
          ...f.conversation,
          id: ConversationId.parse("cnv_other0001"),
        }}
        messages={[f.answer]}
        bots={[f.boss]}
        activeBotId={f.boss.id}
        onSelect={() => {}}
        onSend={async () => {}}
        brainClient={client}
      />,
    );
    await rtl.act(async () => {});
    expect(reads).toBe(1);
  });
});
