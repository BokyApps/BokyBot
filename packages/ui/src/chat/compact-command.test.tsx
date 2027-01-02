import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { fixtures as f } from "@bokybot/protocol/testing";
import { ChatView } from "./index.ts";

withDom();

afterEach(() => {
  rtl.cleanup();
});

async function submitCommand(
  view: ReturnType<typeof rtl.render>,
  text: string,
) {
  const box = view.getByRole("textbox") as HTMLTextAreaElement;
  await rtl.act(async () => {
    rtl.fireEvent.change(box, { target: { value: text } });
  });
  await rtl.act(async () => {
    rtl.fireEvent.submit(box.closest("form") as HTMLFormElement);
  });
}

describe("/compact slash command in chat composer", () => {
  test("calls onCompact for the selected conversation, shows status banner, and never sends /compact as a message", async () => {
    const compactedIds: string[] = [];
    const sentTexts: string[] = [];
    const view = rtl.render(
      <ChatView
        bots={[f.boss]}
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[f.userMessage, f.answer]}
        onSelect={() => {}}
        onSend={async (text) => {
          sentTexts.push(text);
        }}
        onCompact={async (id) => {
          compactedIds.push(id);
          return {
            compacted: true,
            reason: "compacted",
            compactedMessages: 4,
            message: "Compacted earlier context into a summary.",
          };
        }}
      />,
    );

    await submitCommand(view, "/compact");

    await rtl.waitFor(() => {
      expect(compactedIds).toEqual([f.conversation.id]);
    });
    expect(sentTexts).toEqual([]);
    expect(
      await view.findByText("Compacted earlier context into a summary."),
    ).toBeTruthy();

    rtl.fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
    expect(
      view.queryByText("Compacted earlier context into a summary."),
    ).toBeNull();
  });

  test("refuses /compact gracefully while a turn is running without calling onCompact", async () => {
    let compactCalls = 0;
    const view = rtl.render(
      <ChatView
        bots={[f.boss]}
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[f.userMessage]}
        activeRun={{ ...f.run, status: "running" }}
        onSelect={() => {}}
        onSend={async () => {}}
        onCompact={async () => {
          compactCalls++;
          return { compacted: true };
        }}
      />,
    );

    await submitCommand(view, "/compact");

    expect(
      await view.findByText(
        "Wait for the current turn to finish before compacting.",
      ),
    ).toBeTruthy();
    expect(compactCalls).toBe(0);
  });
});
