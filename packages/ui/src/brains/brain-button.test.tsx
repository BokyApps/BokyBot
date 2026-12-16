/**
 * OB-50 (Sarel 2026-11-11): "next to Restart and New, add a 'Brain' button ... a little
 * popout window. Changing a brain mid conversation should be seamless." The header's Brain
 * button opens the picker in a popout and saves through `onChangeBrain` (`bot.update`);
 * it shows only for a bot the caller may edit.
 */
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
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { ChatView } from "../chat/index.ts";

withDom();

afterEach(() => rtl.cleanup());

const never = () => new Promise<never>(() => {});

const harness = (
  runtimeId: "claude-code" | "codex",
  models: BrainView["models"],
): BrainView => ({
  id: `harness:${runtimeId}:default`,
  ref: { kind: "harness", runtimeId, accountId: "default" },
  label: runtimeId === "codex" ? "Codex" : "Claude Code",
  ready: true,
  models,
});

const brains = {
  brains: [
    harness("claude-code", [
      { id: "opus", label: "Opus", reasoning: ["low", "high"] },
    ]),
    harness("codex", [{ id: "gpt-5.5", reasoning: ["low", "high"] }]),
  ],
  default: null,
};

/** As much of the client as `BrainPicker` reads: the brain list and the providers. */
const brainClient = {
  providerList: async () => ({ providers: [] }),
  providerTest: never,
  request: (async (method: string) => {
    if (method === "brain.list") return brains;
    throw new Error(`unexpected ${method}`);
  }) as HubClient["request"],
};

const bot = (over: Partial<Bot> = {}): Bot => ({
  ...f.boss,
  brain: {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
    model: "opus",
  },
  ...over,
});

function view(over: Partial<Parameters<typeof ChatView>[0]> = {}) {
  return rtl.render(
    <ChatView
      conversations={[f.conversation]}
      selected={f.conversation}
      messages={[f.answer]}
      bots={[bot()]}
      activeBotId={f.boss.id}
      onSelect={() => {}}
      onSend={async () => {}}
      me={f.owner.id}
      brainClient={brainClient}
      onChangeBrain={async () => {}}
      {...over}
    />,
  );
}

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

describe("OB-50 the chat header's Brain button", () => {
  test("opens the picker, and Save sends the picked brain through onChangeBrain", async () => {
    const calls: [BotId, BotBrain | null][] = [];
    const rendered = view({
      onChangeBrain: async (botId, brain) => {
        calls.push([botId, brain]);
      },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByRole("button", { name: "Brain" }));
    });
    await until(
      () => rendered.queryByRole("dialog", { name: /Boss's brain/ }),
      "the Brain popout",
    );
    await until(
      () => rendered.queryByRole("option", { name: /Codex/ }),
      "the brain list",
    );
    await rtl.act(async () => {
      rtl.fireEvent.change(rendered.getByRole("combobox", { name: "Brain" }), {
        target: { value: "harness:codex:default" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByRole("button", { name: "Save" }));
    });
    const sent = await until(() => calls[0], "the save");
    expect(sent).toEqual([
      f.boss.id,
      { kind: "harness", runtimeId: "codex", accountId: "default" },
    ]);
    await until(
      () => rendered.queryByRole("dialog") === null,
      "the popout to close",
    );
  });

  test("a failed save says so and keeps the popout open", async () => {
    const rendered = view({
      onChangeBrain: async () => {
        throw new Error("the Hub said no");
      },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByRole("button", { name: "Brain" }));
    });
    await until(() => rendered.queryByRole("dialog"), "the Brain popout");
    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByRole("button", { name: "Save" }));
    });
    await until(
      () => rendered.queryByText("Couldn't change the brain. Try again."),
      "the failure note",
    );
    expect(rendered.queryByRole("dialog")).not.toBeNull();
  });

  test("Esc and Cancel close the popout without saving", async () => {
    let saved = false;
    const rendered = view({
      onChangeBrain: async () => {
        saved = true;
      },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByRole("button", { name: "Brain" }));
    });
    await until(() => rendered.queryByRole("dialog"), "the Brain popout");
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(document, { key: "Escape" });
    });
    await until(
      () => rendered.queryByRole("dialog") === null,
      "Esc to close it",
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByRole("button", { name: "Brain" }));
    });
    await until(() => rendered.queryByRole("dialog"), "the popout again");
    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByRole("button", { name: "Cancel" }));
    });
    await until(
      () => rendered.queryByRole("dialog") === null,
      "Cancel to close it",
    );
    expect(saved).toBe(false);
  });

  test("an unchanged Save on a named-model bot closes without clearing its preset", async () => {
    const calls: unknown[][] = [];
    const preset = bot({
      model: undefined,
      modelPresetId: "mdl_abcdef" as ModelPresetId,
      brain: { kind: "api" },
    });
    const rendered = view({
      bots: [preset],
      onChangeBrain: async (...args) => {
        calls.push(args);
      },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByRole("button", { name: "Brain" }));
    });
    await until(() => rendered.queryByRole("dialog"), "the Brain popout");
    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByRole("button", { name: "Save" }));
    });
    await until(
      () => rendered.queryByRole("dialog") === null,
      "Save to close the popout",
    );
    // A named model has no inline model to send: the Hub would clear the preset.
    expect(calls).toHaveLength(0);
  });

  test("OB-96 a full-access bot moves to any model in one save, with no tick", async () => {
    const provider: ProviderView = {
      id: "prv_host000001" as ProviderView["id"],
      scope: "user",
      kind: "openai-compatible",
      name: "Host API",
      baseUrl: "https://api.example.com/v1",
      auth: "api_key",
      models: ["gpt-4o", "untrusted-xyz"],
      enabled: true,
      createdAt: 1_791_000_000_000,
      mine: true,
      hasKey: true,
    };
    const hostClient = {
      ...brainClient,
      providerList: async () => ({ providers: [provider] }),
    };
    const sent: (BotBrain | null)[] = [];
    const rendered = view({
      bots: [
        bot({
          sandbox: { mode: "host" },
          brain: { kind: "api", providerId: provider.id, model: "gpt-4o" },
          model: { providerId: provider.id, model: "gpt-4o" },
        }),
      ],
      brainClient: hostClient,
      onChangeBrain: async (_botId, brain) => {
        sent.push(brain);
      },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByRole("button", { name: "Brain" }));
    });
    await until(() => rendered.queryByRole("dialog"), "the Brain popout");
    await until(
      () => rendered.queryByRole("option", { name: "untrusted-xyz" }),
      "the provider's models",
    );
    await rtl.act(async () => {
      rtl.fireEvent.change(rendered.getByRole("combobox", { name: "Model" }), {
        target: { value: "untrusted-xyz" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(rendered.getByRole("button", { name: "Save" }));
    });
    await until(() => sent.length === 1, "the save");
    expect(sent[0]).toEqual({
      kind: "api",
      providerId: provider.id,
      model: "untrusted-xyz",
    });
    expect(rendered.queryByText("Use it anyway")).toBeNull();
    await until(
      () => rendered.queryByRole("dialog") === null,
      "the popout to close",
    );
  });

  test("there is no Brain button without a save handler", () => {
    const rendered = view({ onChangeBrain: undefined });
    expect(rendered.queryByRole("button", { name: "Brain" })).toBeNull();
  });

  test("a bot shared with me is the owner's to edit, so it has no Brain button", () => {
    const rendered = view({
      bots: [bot({ userId: f.member.id })],
    });
    expect(rendered.queryByRole("button", { name: "Brain" })).toBeNull();
  });

  test("the top-bar Brain button is the single brain switcher with the two-hemisphere icon and no ComposerBrainPill", () => {
    const rendered = view();
    const brainBtn = rendered.getByRole("button", { name: "Brain" });
    const svg = brainBtn.querySelector("svg");
    expect(svg).not.toBeNull();
    const paths = [...(svg?.querySelectorAll("path") ?? [])].map((p) =>
      p.getAttribute("d"),
    );
    expect(paths).toContain("M8 3.9v9.6");
    expect(rendered.queryByTestId("composer-brain-pill")).toBeNull();
  });
});
