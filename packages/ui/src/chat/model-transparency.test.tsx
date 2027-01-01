import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Bot, ProviderView, Run } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { ChatView } from "./index.ts";

withDom();
afterEach(() => rtl.cleanup());

const openrouter: ProviderView = {
  ...f.provider,
  id: "prv_openrouter1" as ProviderView["id"],
  name: "OpenRouter",
  mine: true,
  hasKey: true,
};

const agyBot: Bot = {
  ...f.boss,
  brain: {
    kind: "harness",
    runtimeId: "antigravity",
    accountId: "default",
    model: "gemini-4-neon",
    reasoning: "high",
  },
};

describe("ChatView upstream model transparency", () => {
  test("chat header reflects Backup Brain failover on a harness bot", () => {
    const failoverRun: Run = {
      ...f.run,
      botId: agyBot.id,
      brain: {
        kind: "api",
        providerId: openrouter.id,
        model: "openrouter/auto",
      },
      model: { providerId: openrouter.id, model: "openrouter/auto" },
      resolvedModel: "anthropic/claude-sonnet-5-6",
      reasoningEffort: "high",
    };

    const view = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[f.answer]}
        bots={[agyBot]}
        activeBotId={agyBot.id}
        providers={[openrouter]}
        lastRun={failoverRun}
        runs={{ [failoverRun.id]: failoverRun }}
        onSelect={() => {}}
        onSend={async () => {}}
      />,
    );

    expect(view.getByTestId("chat-model-meta").textContent).toBe(
      "anthropic/claude-sonnet-5-6:high · OpenRouter API",
    );
    expect(view.queryByTestId("chat-header-model-mismatch")).toBeNull();
    expect(view.queryByTestId("message-model-mismatch")).toBeNull();
  });

  test("shows inline mismatch chip on reply and header indicator on unexpected upstream swap, opening trace on click", () => {
    const swappedRun: Run = {
      ...f.run,
      botId: agyBot.id,
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
        reasoning: "high",
      },
      reasoningEffort: "high",
      resolvedModel: "gemini-helium",
      modelMismatch: true,
    };
    const opened: (string | undefined)[] = [];
    const view = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[f.answer]}
        bots={[agyBot]}
        activeBotId={agyBot.id}
        lastRun={swappedRun}
        runs={{ [swappedRun.id]: swappedRun }}
        onOpenTrace={(runId) => opened.push(runId)}
        onSelect={() => {}}
        onSend={async () => {}}
      />,
    );

    expect(view.getByTestId("chat-model-meta").textContent).toBe(
      "gemini-helium:high · Antigravity sub",
    );
    const headerChip = view.getByTestId("chat-header-model-mismatch");
    expect(headerChip.getAttribute("title")).toBe(
      "Requested gemini-4-neon · Answered gemini-helium",
    );

    const msgChip = view.getByTestId("message-model-mismatch");
    expect(msgChip.textContent).toContain(
      "Requested gemini-4-neon · Answered gemini-helium",
    );
    rtl.fireEvent.click(msgChip);
    expect(opened).toEqual([swappedRun.id]);
  });
});
