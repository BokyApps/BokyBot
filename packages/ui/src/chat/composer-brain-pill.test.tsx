import { afterEach, describe, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type {
  Bot,
  BotBrain,
  BotId,
  BrainView,
  ModelPresetId,
  ProviderView,
  UserId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import {
  composerBrainPillLabel,
  supportedEffortsForBrain,
} from "./ComposerBrainPill.tsx";
import { ChatView } from "./index.ts";

withDom();

afterEach(() => rtl.cleanup());

const never = () => new Promise<never>(() => {});

const claudeBrain: BrainView = {
  id: "harness:claude-code:default",
  ref: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
  label: "Claude Code",
  ready: true,
  models: [
    { id: "opus", label: "Opus", reasoning: ["low", "medium", "high"] },
    { id: "sonnet", label: "Sonnet", reasoning: ["low", "high"] },
  ],
};

const codexBrain: BrainView = {
  id: "harness:codex:default",
  ref: { kind: "harness", runtimeId: "codex", accountId: "default" },
  label: "Codex",
  ready: true,
  models: [
    {
      id: "gpt-5.6-luna",
      label: "gpt-5.6-luna",
      reasoning: ["low", "medium", "high", "xhigh"],
    },
  ],
};

const apiProvider: ProviderView = {
  ...f.provider,
  name: "DeepSeek",
  enabled: true,
  mine: true,
  hasKey: true,
  models: ["deepseek-chat", "deepseek-reasoner"],
  reasoning: {
    "deepseek-reasoner": { levels: ["low", "high"] },
  },
};

function makeClient(
  brains: readonly BrainView[] = [claudeBrain, codexBrain],
  providers: readonly ProviderView[] = [apiProvider],
) {
  return {
    providerList: async () => ({ providers: [...providers] }),
    providerTest: never,
    request: (async (method: string) => {
      if (method === "brain.list")
        return { brains: [...brains], default: null };
      throw new Error(`unexpected ${method}`);
    }) as HubClient["request"],
  };
}

const makeBot = (over: Partial<Bot> = {}): Bot => ({
  ...f.boss,
  brain: {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
    model: "opus",
    reasoning: "medium",
  },
  ...over,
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

describe("ComposerBrainPill pure helpers", () => {
  test("composerBrainPillLabel resolves friendly harness labels, API models, and presets", () => {
    expect(composerBrainPillLabel(makeBot(), undefined, [claudeBrain])).toEqual(
      {
        model: "Opus",
        effort: "medium",
      },
    );

    const apiBot: Bot = {
      ...f.boss,
      brain: undefined,
      model: { providerId: apiProvider.id, model: "deepseek-reasoner" },
      reasoningEffort: "high",
    };
    expect(composerBrainPillLabel(apiBot, undefined, [])).toEqual({
      model: "deepseek-reasoner",
      effort: "high",
    });

    const presetBot: Bot = {
      ...f.boss,
      brain: undefined,
      model: undefined,
      modelPresetId: "mpr_0000000000000000000001" as ModelPresetId,
    };
    expect(composerBrainPillLabel(presetBot, undefined, [])).toEqual({
      model: "Named model",
    });
  });

  test("supportedEffortsForBrain returns exact model levels for harness and API providers", () => {
    expect(
      supportedEffortsForBrain(
        {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
          model: "sonnet",
        },
        [claudeBrain],
        [],
      ),
    ).toEqual(["low", "high"]);

    expect(
      supportedEffortsForBrain(
        {
          kind: "api",
          providerId: apiProvider.id,
          model: "deepseek-reasoner",
        },
        [],
        [apiProvider],
      ),
    ).toEqual(["low", "high"]);

    expect(
      supportedEffortsForBrain(
        {
          kind: "api",
          providerId: apiProvider.id,
          model: "deepseek-chat",
        },
        [],
        [apiProvider],
      ),
    ).toEqual([]);
  });
});

describe("ComposerBrainPill in ChatView", () => {
  test("renders inside the composer with zero SVG elements and switches effort & model immediately without Save", async () => {
    const calls: [BotId, BotBrain | null][] = [];
    let currentBot = makeBot();
    const client = makeClient();
    const renderView = (bot: Bot) => (
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[f.answer]}
        bots={[bot]}
        activeBotId={bot.id}
        onSelect={() => {}}
        onSend={async () => {}}
        me={f.owner.id}
        brainClient={client}
        providers={[apiProvider]}
        onChangeBrain={async (botId, brain) => {
          calls.push([botId, brain]);
          if (brain && brain.kind !== "api") {
            currentBot = { ...currentBot, brain };
          } else if (brain?.kind === "api" && brain.providerId && brain.model) {
            currentBot = {
              ...currentBot,
              brain: undefined,
              model: {
                providerId: brain.providerId,
                model: brain.model,
              },
              reasoningEffort: brain.reasoning,
            };
          }
        }}
      />
    );

    // Static markup check: no <svg> introduced in composer.
    const html = renderToStaticMarkup(renderView(currentBot));
    expect(html).toContain('data-testid="composer-brain-pill"');
    expect(html).not.toMatch(/data-testid="composer-card"[\s\S]*<svg\b/i);

    const rendered = rtl.render(renderView(currentBot));
    const pill = rendered.getByTestId("composer-brain-pill");
    expect(pill.textContent).toContain("opus");
    expect(pill.textContent).toContain("med");

    // Open inline popover.
    await rtl.act(async () => {
      rtl.fireEvent.click(pill);
    });
    const popover = await until(
      () => rendered.queryByTestId("composer-brain-popover"),
      "composer brain popover",
    );
    await until(
      () => rtl.within(popover).queryByRole("button", { name: "High" }),
      "effort buttons",
    );

    // 1-click reasoning effort switch (no Save button).
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(popover).getByRole("button", { name: "High" }),
      );
    });
    await until(() => calls[0], "effort update");
    expect(calls[0]).toEqual([
      f.boss.id,
      {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "opus",
        reasoning: "high",
      },
    ]);

    // Syncing updated bot (same path as Cmd+K / botsVersion refresh) updates pill immediately.
    rendered.rerender(renderView(currentBot));
    expect(rendered.getByTestId("composer-brain-pill").textContent).toContain(
      "high",
    );

    // 1-click model switch applies immediately and closes the popover.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(popover).getByRole("button", { name: /gpt-5\.6-luna/ }),
      );
    });
    await until(() => calls[1], "model update");
    expect(calls[1]).toEqual([
      f.boss.id,
      {
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
        model: "gpt-5.6-luna",
        reasoning: "high",
      },
    ]);
    await until(
      () => rendered.queryByTestId("composer-brain-popover") === null,
      "popover to close after model pick",
    );

    rendered.rerender(renderView(currentBot));
    const updatedPill = rendered.getByTestId("composer-brain-pill");
    expect(updatedPill.textContent).toContain("gpt-5.6-luna");
    expect(updatedPill.textContent).toContain("high");
  });

  test("Escape closes the popover without cancelling an active run", async () => {
    const stopped: string[] = [];
    const activeRun = {
      ...f.run,
      status: "running" as const,
      finishedAt: undefined,
    };
    const rendered = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[f.answer]}
        bots={[makeBot()]}
        activeBotId={f.boss.id}
        activeRun={activeRun}
        onStopRun={(id) => stopped.push(id)}
        onSelect={() => {}}
        onSend={async () => {}}
        me={f.owner.id}
        brainClient={makeClient()}
        providers={[apiProvider]}
        onChangeBrain={async () => {}}
      />,
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByTestId("composer-brain-pill"));
    });
    await until(
      () => rendered.queryByTestId("composer-brain-popover"),
      "popover to open",
    );

    await rtl.act(async () => {
      rtl.fireEvent.keyDown(document, { key: "Escape" });
    });
    await until(
      () => rendered.queryByTestId("composer-brain-popover") === null,
      "popover to close on Escape",
    );
    expect(stopped).toEqual([]);
  });

  test("failed switch shows an inline alert and keeps the popover open", async () => {
    const rendered = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[f.answer]}
        bots={[makeBot()]}
        activeBotId={f.boss.id}
        onSelect={() => {}}
        onSend={async () => {}}
        me={f.owner.id}
        brainClient={makeClient()}
        providers={[apiProvider]}
        onChangeBrain={async () => {
          throw new Error("boom");
        }}
      />,
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByTestId("composer-brain-pill"));
    });
    const popover = await until(
      () => rendered.queryByTestId("composer-brain-popover"),
      "popover",
    );
    await until(
      () => rtl.within(popover).queryByRole("button", { name: "High" }),
      "effort button",
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(popover).getByRole("button", { name: "High" }),
      );
    });
    await until(() => rtl.within(popover).queryByRole("alert"), "error alert");
    expect(rendered.queryByTestId("composer-brain-popover")).not.toBeNull();
  });

  test("does not render for a shared bot owned by someone else", () => {
    const rendered = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[f.answer]}
        bots={[makeBot({ userId: "usr_other00001" as UserId })]}
        activeBotId={f.boss.id}
        onSelect={() => {}}
        onSend={async () => {}}
        me={f.owner.id}
        brainClient={makeClient()}
        providers={[apiProvider]}
        onChangeBrain={async () => {}}
      />,
    );
    expect(rendered.queryByTestId("composer-brain-pill")).toBeNull();
  });
});
