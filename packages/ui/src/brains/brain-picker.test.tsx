/**
 * DF-57: Edit bot picks a Brain, then a Model from that brain's list, then a Reasoning level
 * from that model's levels, and Save writes `bots.brain`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type {
  Bot,
  BotBrain,
  BotId,
  BrainView,
  ProviderView,
} from "@bokybot/protocol";
import { useState } from "react";
import { BotsPanel } from "../bots/BotsPanel.tsx";
import { authApi } from "../settings/auth-api.ts";
import { BrainPicker } from "./BrainPicker.tsx";

withDom();
afterEach(() => rtl.cleanup());

const api = authApi({ fetch: () => new Promise<never>(() => {}) });
const never = () => new Promise<never>(() => {});

const bot = (over: Partial<Bot> = {}): Bot => ({
  id: "bot_0123456789ab" as BotId,
  userId: "usr_owner00001" as Bot["userId"],
  name: "Coder",
  avatar: "preset:coder",
  instructions: "",
  tools: [],
  skills: [],
  allowedDevices: "all",
  visibility: "personal",
  sandbox: { mode: "sandboxed" },
  createdAt: 1_791_000_000_000,
  updatedAt: 1_791_000_000_000,
  ...over,
});

const deepseek: ProviderView = {
  id: "prv_deepseek0001" as ProviderView["id"],
  scope: "user",
  kind: "openai-compatible",
  name: "DeepSeek",
  baseUrl: "https://api.deepseek.com/v1",
  auth: "api_key",
  models: ["deepseek-chat", "deepseek-reasoner"],
  enabled: true,
  createdAt: 1_791_000_000_000,
  mine: true,
  hasKey: true,
  reasoning: { "deepseek-reasoner": { levels: ["low", "high"] } },
};

const harness = (
  runtimeId: "claude-code" | "codex",
  over: Partial<BrainView> = {},
): BrainView => ({
  id: `harness:${runtimeId}:default`,
  ref: { kind: "harness", runtimeId, accountId: "default" },
  label: runtimeId === "codex" ? "Codex" : "Claude Code",
  ready: true,
  models:
    runtimeId === "codex"
      ? [{ id: "gpt-5.5", reasoning: ["low", "medium", "high"] }]
      : [
          { id: "opus", label: "Opus", reasoning: ["low", "high", "max"] },
          { id: "haiku", label: "Haiku", reasoning: [] },
        ],
  ...over,
});

const brains = {
  brains: [
    harness("claude-code", { account: "me@example.com" }),
    harness("codex", { ready: false, reason: "Not signed in", models: [] }),
  ],
};

/** A Hub that stores what Save sends, as `bot.update` does (API brains as model + effort). */
function hub(initial: Bot) {
  let saved = initial;
  const writes: Parameters<HubClient["botUpdate"]>[0][] = [];
  const client = {
    botList: async () => ({ bots: [saved] }),
    botCreate: never,
    botDelete: never,
    skillCuratorStatus: never,
    providerList: async () => ({ providers: [deepseek] }),
    providerTest: never,
    request: (async (method: string) => {
      if (method === "brain.list") return brains;
      throw new Error(`unexpected ${method}`);
    }) as HubClient["request"],
    botUpdate: async (patch: Parameters<HubClient["botUpdate"]>[0]) => {
      writes.push(patch);
      const brain = patch.brain;
      const { model: _m, reasoningEffort: _r, brain: _b, ...rest } = saved;
      // The params' ids are unbranded; the Hub's answer is a parsed `Bot`.
      saved = (
        brain === null
          ? { ...rest, brain: { kind: "api" } }
          : brain?.kind === "api" && brain.providerId && brain.model
            ? {
                ...rest,
                model: { providerId: brain.providerId, model: brain.model },
                ...(brain.reasoning
                  ? { reasoningEffort: brain.reasoning }
                  : {}),
                brain,
              }
            : brain
              ? { ...rest, brain }
              : saved
      ) as Bot;
      return { bot: saved };
    },
  };
  const open = async () => {
    const view = rtl.render(
      <BotsPanel
        client={client}
        api={api}
        owner
        initialBots={[saved]}
        initialEditing={saved.id}
        initialProviders={[deepseek]}
        initialOpenSections={["brain"]}
      />,
    );
    // The brain list arrives after the first render.
    await rtl.act(async () => {
      await Promise.resolve();
    });
    return rtl.within(view.container);
  };
  const save = async (q: ReturnType<typeof rtl.within>) => {
    await rtl.act(async () => {
      rtl.fireEvent.submit(
        q
          .getByRole("button", { name: "Save" })
          .closest("form") as HTMLFormElement,
      );
    });
  };
  return { client, writes, open, save, saved: () => saved };
}

const value = (q: ReturnType<typeof rtl.within>, label: string) =>
  (q.getByRole("combobox", { name: label }) as HTMLSelectElement).value;

describe("Edit bot's Brain, Model and Reasoning (DF-57, OB-89)", () => {
  test("the Brain select lists each harness with its account, a brain that isn't ready disabled with why, and each API provider (no Hub default)", async () => {
    const h = hub(bot());
    const q = await h.open();
    const options = [
      ...(q.getByRole("combobox", { name: "Brain" }) as HTMLSelectElement)
        .options,
    ].map((o) => [o.value, o.textContent, o.disabled]);
    expect(options).toEqual([
      ["", "Pick a brain", false],
      ["harness:claude-code:default", "Claude Code – me@example.com", false],
      ["harness:codex:default", "Codex (Not signed in)", true],
      [`api:${deepseek.id}`, "DeepSeek (API)", false],
    ]);
    // The old provider picker is gone from the form.
    expect(q.queryByLabelText("Provider")).toBeNull();
  });

  test("picking Claude Code offers its models, then the picked model's levels, and Save writes the brain; a reload shows it again", async () => {
    const h = hub(bot());
    const q = await h.open();
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByRole("combobox", { name: "Brain" }), {
        target: { value: "harness:claude-code:default" },
      });
    });
    const models = [
      ...(q.getByLabelText("Model") as HTMLSelectElement).options,
    ].map((o) => o.textContent);
    expect(models).toEqual(["Brain's default", "Opus", "Haiku"]);
    // No model picked: no reasoning to pick either.
    expect(q.queryByLabelText("Reasoning")).toBeNull();
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "opus" },
      });
    });
    expect(
      [...(q.getByLabelText("Reasoning") as HTMLSelectElement).options].map(
        (o) => o.value,
      ),
    ).toEqual(["low", "high", "max"]);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Reasoning"), {
        target: { value: "max" },
      });
    });
    // A model with no levels hides the control, and drops the level it doesn't take.
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "haiku" },
      });
    });
    expect(q.queryByLabelText("Reasoning")).toBeNull();
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "opus" },
      });
    });
    expect(value(q, "Reasoning")).toBe("high");
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Reasoning"), {
        target: { value: "high" },
      });
    });
    await h.save(q);
    expect(h.writes[0]?.brain).toEqual({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "opus",
      reasoning: "high",
    });
    rtl.cleanup();
    const again = await h.open();
    expect(value(again, "Brain")).toBe("harness:claude-code:default");
    expect(value(again, "Model")).toBe("opus");
    expect(value(again, "Reasoning")).toBe("high");
  });

  test("picking the DeepSeek API brain offers its models and the model's efforts, and a reload shows them again", async () => {
    const h = hub(
      bot({
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
      }),
    );
    const q = await h.open();
    expect(value(q, "Brain")).toBe("harness:claude-code:default");
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByRole("combobox", { name: "Brain" }), {
        target: { value: `api:${deepseek.id}` },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "deepseek-reasoner" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Reasoning effort"), {
        target: { value: "high" },
      });
    });
    await h.save(q);
    expect(h.writes[0]?.brain).toEqual({
      kind: "api",
      providerId: deepseek.id,
      model: "deepseek-reasoner",
      reasoning: "high",
    });
    expect(h.writes[0]).not.toHaveProperty("model");
    rtl.cleanup();
    const again = await h.open();
    expect(value(again, "Brain")).toBe(`api:${deepseek.id}`);
    expect(value(again, "Model")).toBe("deepseek-reasoner");
    expect(value(again, "Reasoning effort")).toBe("high");
  });

  test("a save that didn't touch the brain sends none, and switching brains saves the new one", async () => {
    const h = hub(
      bot({
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
      }),
    );
    const q = await h.open();
    // OB-89: no Hub default choice in the Brain select; Pick a brain is disabled when a brain is already set.
    const opts = [
      ...(q.getByRole("combobox", { name: "Brain" }) as HTMLSelectElement)
        .options,
    ];
    expect(opts.find((o) => o.value === "")?.disabled).toBe(true);
    expect(opts.some((o) => /Hub default/i.test(o.textContent ?? ""))).toBe(
      false,
    );
    await h.save(q);
    expect(h.writes[0]).not.toHaveProperty("brain");
  });
});

describe("OB-40: a bot's own reasoning level", () => {
  const never = () => new Promise<never>(() => {});

  /** A controlled picker, as Edit bot drives it. */
  function Picker({
    start,
    provider,
  }: {
    start: BotBrain;
    provider?: ProviderView | undefined;
  }) {
    const [brain, setBrain] = useState<BotBrain | null>(start);
    return (
      <BrainPicker
        client={{
          providerList: async () => ({ providers: provider ? [provider] : [] }),
          providerTest: never,
        }}
        value={brain}
        onChange={setBrain}
        initialBrains={brains}
        {...(provider === undefined ? {} : { initialProviders: [provider] })}
        explicitReasoning
      />
    );
  }

  test("the harness picker offers no default level and keeps one selected, then drops it for a model with none", async () => {
    const view = rtl.render(
      <Picker
        start={{
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
          model: "opus",
        }}
      />,
    );
    const q = rtl.within(view.container);
    const reasoning = q.getByLabelText("Reasoning") as HTMLSelectElement;
    // No "Model's default": a bot always carries a level of its own.
    expect([...reasoning.options].map((o) => o.value)).toEqual([
      "low",
      "high",
      "max",
    ]);
    expect(reasoning.value).toBe("high");
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Model"), {
        target: { value: "haiku" },
      });
    });
    expect(q.queryByLabelText("Reasoning")).toBeNull();
  });

  test("the API picker takes the model's own default and offers no Hub default", () => {
    const p: ProviderView = {
      ...deepseek,
      models: ["reasoner"],
      reasoning: {
        reasoner: { levels: ["low", "medium", "high"], default: "low" },
      },
    };
    const view = rtl.render(
      <Picker
        provider={p}
        start={{
          kind: "api",
          providerId: p.id,
          model: "reasoner",
        }}
      />,
    );
    const q = rtl.within(view.container);
    const effort = q.getByLabelText("Reasoning effort") as HTMLSelectElement;
    expect([...effort.options].map((o) => o.value)).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(effort.value).toBe("low");
  });
});

describe("OB-40: a saved level survives metadata that arrives late (Sol, #437)", () => {
  /** A Hub whose brain and provider lists answer only when `release` is called. */
  function slowHub(saved: Bot) {
    const writes: Parameters<HubClient["botUpdate"]>[0][] = [];
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const client = {
      botList: async () => ({ bots: [saved] }),
      botCreate: never,
      botDelete: never,
      skillCuratorStatus: never,
      providerList: async () => {
        await gate;
        return { providers: [deepseek] };
      },
      providerTest: never,
      request: (async (method: string) => {
        if (method === "brain.list") {
          await gate;
          return brains;
        }
        throw new Error(`unexpected ${method}`);
      }) as HubClient["request"],
      botUpdate: async (patch: Parameters<HubClient["botUpdate"]>[0]) => {
        writes.push(patch);
        return { bot: saved };
      },
    };
    const open = async () => {
      const view = rtl.render(
        <BotsPanel
          client={client}
          api={api}
          owner
          initialBots={[saved]}
          initialEditing={saved.id}
          initialOpenSections={["brain"]}
        />,
      );
      await rtl.act(async () => {
        await Promise.resolve();
      });
      return rtl.within(view.container);
    };
    const load = async () => {
      await rtl.act(async () => {
        release();
        await gate;
        await new Promise((r) => setTimeout(r, 0));
      });
    };
    const renameAndSave = async (q: ReturnType<typeof rtl.within>) => {
      await rtl.act(async () => {
        rtl.fireEvent.change(q.getByLabelText("Name"), {
          target: { value: "Renamed" },
        });
      });
      await rtl.act(async () => {
        rtl.fireEvent.submit(
          q
            .getByRole("button", { name: "Save" })
            .closest("form") as HTMLFormElement,
        );
      });
    };
    return { writes, open, load, renameAndSave };
  }

  test("a harness bot saved on max keeps max when the brain list loads after the form opens, and a rename sends no brain", async () => {
    const h = slowHub(
      bot({
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
          model: "opus",
          reasoning: "max",
        },
      }),
    );
    const q = await h.open();
    await h.load();
    expect((q.getByLabelText("Reasoning") as HTMLSelectElement).value).toBe(
      "max",
    );
    await h.renameAndSave(q);
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0]?.name).toBe("Renamed");
    expect(h.writes[0]?.brain).toBeUndefined();
  });

  test("an API bot saved on high keeps high when the provider list loads after the form opens, and a rename sends no brain", async () => {
    const h = slowHub(
      bot({
        model: {
          providerId: deepseek.id,
          model: "deepseek-reasoner",
        },
        reasoningEffort: "high",
      }),
    );
    const q = await h.open();
    await h.load();
    expect(
      (q.getByLabelText("Reasoning effort") as HTMLSelectElement).value,
    ).toBe("high");
    await h.renameAndSave(q);
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0]?.brain).toBeUndefined();
  });
});

describe("OB-58: a brain list that hasn't arrived is loading, not missing", () => {
  const pending = (async () =>
    new Promise<never>(() => {})) as HubClient["request"];
  const client = {
    providerList: async () => ({ providers: [] }),
    providerTest: never,
    request: pending,
  };
  const codex: BotBrain = {
    kind: "harness",
    runtimeId: "codex",
    accountId: "default",
  };

  test("the bot's own harness reads as loading and stays selected", () => {
    const view = rtl.render(
      <BrainPicker client={client} value={codex} onChange={() => {}} />,
    );
    const q = rtl.within(view.container);
    const brain = q.getByRole("combobox", {
      name: "Brain",
    }) as HTMLSelectElement;
    expect(brain.value).toBe("harness:codex:default");
    expect([...brain.options].map((o) => o.textContent)).toEqual([
      "Pick a brain",
      "Codex (loading…)",
    ]);
  });

  test("a loaded list without that harness reads as not available now", () => {
    const view = rtl.render(
      <BrainPicker
        client={client}
        value={codex}
        onChange={() => {}}
        initialBrains={{ brains: [harness("claude-code")] }}
      />,
    );
    const q = rtl.within(view.container);
    const brain = q.getByRole("combobox", {
      name: "Brain",
    }) as HTMLSelectElement;
    expect([...brain.options].map((o) => o.textContent)).toContain(
      "Codex (not available now)",
    );
  });
});

describe("Backup brain picker and Antigravity selection", () => {
  const agy: BrainView = {
    id: "harness:antigravity:default",
    ref: { kind: "harness", runtimeId: "antigravity", accountId: "default" },
    label: "Antigravity",
    account: "Personal",
    ready: true,
    models: [
      { id: "gemini-4-neon", reasoning: ["low", "high"] },
      { id: "claude-opus-5-5", reasoning: ["low", "high"] },
    ],
  };
  const list = { brains: [...brains.brains, agy] };
  const client = {
    providerList: async () => ({ providers: [deepseek] }),
    providerTest: never,
    request: (async () => list) as HubClient["request"],
  };
  const offered = (excludeRuntimes?: readonly string[]) => {
    const view = rtl.render(
      <BrainPicker
        client={client}
        value={null}
        onChange={() => {}}
        initialBrains={list}
        initialProviders={[deepseek]}
        label="Backup brain"
        nullLabel="None"
        {...(excludeRuntimes ? { excludeRuntimes } : {})}
      />,
    );
    const select = rtl
      .within(view.container)
      .getByRole("combobox", { name: "Backup brain" }) as HTMLSelectElement;
    const values = [...select.options].map((o) => o.value);
    rtl.cleanup();
    return values;
  };

  test("lists Antigravity by default, and excludeRuntimes still filters when explicitly passed", () => {
    expect(offered()).toContain("harness:antigravity:default");
    const filtered = offered(["antigravity"]);
    expect(filtered).not.toContain("harness:antigravity:default");
    expect(filtered).toEqual([
      "",
      "harness:claude-code:default",
      "harness:codex:default",
      `api:${deepseek.id}`,
    ]);
  });

  test("Edit bot's Backup brain select offers Antigravity alongside Brain", async () => {
    const saved = brains.brains.splice(0, brains.brains.length, ...list.brains);
    try {
      const h = hub(bot());
      const q = await h.open();
      const opts = (name: string) =>
        [
          ...(q.getByRole("combobox", { name }) as HTMLSelectElement).options,
        ].map((o) => o.value);
      expect(opts("Brain")).toContain("harness:antigravity:default");
      expect(opts("Backup brain")).toContain("harness:antigravity:default");
    } finally {
      brains.brains.splice(0, brains.brains.length, ...saved);
    }
  });
});
