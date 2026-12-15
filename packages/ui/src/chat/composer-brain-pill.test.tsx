import { afterEach, describe, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Bot, BotBrain, BrainView } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  ComposerBrainPill,
  readThreadBrainOverride,
  writeThreadBrainOverride,
} from "./ComposerBrainPill.tsx";

withDom();

afterEach(() => {
  rtl.cleanup();
  window.localStorage.clear();
});

const sampleBrains: readonly BrainView[] = [
  {
    id: "harness:claude-code:default",
    ref: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
    label: "Claude Code",
    ready: true,
    models: [
      {
        id: "claude-opus-4-6",
        label: "Claude Opus 4.6",
        reasoning: ["low", "medium", "high", "xhigh"],
      },
      {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        reasoning: ["low", "medium", "high"],
      },
    ],
  },
];

const mockBrainClient = {
  providerList: async () => ({ providers: [] }),
  providerTest: () => new Promise<never>(() => {}),
  request: (async (method: string) => {
    if (method === "brain.list") return { brains: sampleBrains };
    throw new Error(`unexpected ${method}`);
  }) as HubClient["request"],
};

const sampleBot: Bot = {
  ...f.boss,
  brain: {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
    model: "claude-opus-4-6",
    reasoning: "medium",
  },
};

describe("<ComposerBrainPill /> instant inline switcher", () => {
  test("switches reasoning effort and model in 1 click without a Save/Cancel ceremony and records topical thread override", async () => {
    const saved: [Bot["id"], BotBrain | null][] = [];
    const view = rtl.render(
      <ComposerBrainPill
        bot={sampleBot}
        editable
        conversationId={f.conversation.id}
        isTopical
        initialBrains={sampleBrains}
        brainClient={mockBrainClient}
        onChangeBrain={async (botId, brain) => {
          saved.push([botId, brain]);
        }}
      />,
    );

    const pill = view.getByTestId("composer-brain-pill");
    expect(pill.textContent).toContain("claude-opus-4-6:medium");

    // Open popover
    rtl.fireEvent.click(pill);
    const popover = view.getByTestId("composer-brain-popover");
    expect(popover).toBeTruthy();
    expect(view.queryByRole("button", { name: "Save" })).toBeNull();
    expect(view.queryByRole("button", { name: "Cancel" })).toBeNull();

    // 1-click effort change applies immediately
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "high" }));
    });
    expect(saved[0]).toEqual([
      sampleBot.id,
      {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "claude-opus-4-6",
        reasoning: "high",
      },
    ]);

    // 1-click model switch applies immediately and closes popover
    await rtl.act(async () => {
      rtl.fireEvent.click(
        view.getByRole("button", { name: /Claude Sonnet 4\.6/ }),
      );
    });
    expect(saved[1]).toEqual([
      sampleBot.id,
      {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "claude-sonnet-4-6",
        reasoning: "high",
      },
    ]);
    expect(view.queryByTestId("composer-brain-popover")).toBeNull();
    expect(readThreadBrainOverride(f.conversation.id)).toMatchObject({
      model: "claude-sonnet-4-6",
      reasoning: "high",
    });

    // Quick Undo restores previous brain in 1 click
    const undoBtn = view.getByRole("button", { name: "Undo" });
    await rtl.act(async () => {
      rtl.fireEvent.click(undoBtn);
    });
    expect(saved[2]?.[1]).toMatchObject({
      model: "claude-opus-4-6",
      reasoning: "high",
    });
  });

  test("renders read-only pill when bot is shared by another user", () => {
    writeThreadBrainOverride("conv_test", null);
    const view = rtl.render(
      <ComposerBrainPill bot={sampleBot} editable={false} />,
    );
    const pill = view.getByTestId("composer-brain-pill");
    expect(pill.tagName.toLowerCase()).toBe("span");
    expect(pill.textContent).toContain("claude-opus-4-6:medium");
  });
});
