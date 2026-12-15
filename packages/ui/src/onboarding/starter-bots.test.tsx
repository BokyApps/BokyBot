import { afterEach, expect, test } from "bun:test";
import { createStore, type HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type BotBrain,
  ErrorCode,
  type ModelRef,
  RpcError,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { avatarParts, encode } from "../bots/pixel-avatar.ts";
import { authApi } from "../settings/auth-api.ts";
import { localTimezone } from "../shared/timezone.ts";
import { FirstRun, type WizardClient } from "./OnboardingWizard.tsx";
import { StarterBotsStep } from "./StarterBotsStep.tsx";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

test("avatar edits stay with each starter, survive closing and deselecting, and are sent only for selected bots on Finish", async () => {
  const model: ModelRef = { providerId: f.provider.id, model: "first" };
  const brain: BotBrain = { kind: "api", ...model };
  const calls: unknown[] = [];
  const view = rtl.render(
    <StarterBotsStep
      client={{
        providerList: async () => ({ providers: [] }),
        providerTest: async () => ({ ok: true, models: [] }),
        botList: async () => ({ bots: [] }),
        botStartersCreate: async (params) => {
          calls.push(params);
          return { bots: [], primaryBotId: f.boss.id };
        },
      }}
      brain={brain}
      onNext={() => {}}
    />,
  );
  const q = rtl.within(view.container);
  expect((q.getByText("Finish") as HTMLButtonElement).disabled).toBe(false);
  const click = async (name: string) =>
    rtl.act(async () => rtl.fireEvent.click(q.getByRole("button", { name })));
  await click("Change avatar for Boss");
  expect(
    q
      .getByRole("button", { name: "Load preset Boss" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  await click("Head type: Robot");
  const bossCode = encode({ ...avatarParts("preset:boss"), robot: 1 });
  expect(
    view.container.querySelector(`[data-avatar="${bossCode}"]`),
  ).toBeTruthy();
  await click("Done with Boss's avatar");

  // Specialists start collapsed and unchecked; opt in to Coder and edit its avatar.
  const coder = q.getByRole("checkbox", { name: /^Coder/ });
  expect((coder as HTMLInputElement).checked).toBe(false);
  await rtl.act(async () => rtl.fireEvent.click(coder));
  expect((coder as HTMLInputElement).checked).toBe(true);
  await click("Change avatar for Coder");
  expect(
    q
      .getByRole("button", { name: "Load preset Coder" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  await click("Load preset Researcher");
  // Uncheck Coder (closes its avatar drawer), then re-check to confirm avatar state persists.
  await rtl.act(async () => rtl.fireEvent.click(coder));
  expect(q.queryByRole("button", { name: "Head type: Human" })).toBeNull();
  await rtl.act(async () => rtl.fireEvent.click(coder));
  expect(
    q
      .getByRole("button", { name: "Load preset Researcher" })
      .getAttribute("aria-pressed"),
  ).toBe("true");

  await click("Change avatar for Boss");
  expect(
    q
      .getByRole("button", { name: "Head type: Robot" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  await click("Done with Boss's avatar");

  const researcher = q.getByRole("checkbox", {
    name: /^Researcher/,
  });
  await rtl.act(async () => rtl.fireEvent.click(researcher));
  await click("Change avatar for Researcher");
  await click("Load preset SysAdmin");
  // Deselecting Researcher drops it from Finish.
  await rtl.act(async () => rtl.fireEvent.click(researcher));
  expect(calls).toEqual([]);
  await click("Finish");
  expect(calls).toEqual([
    {
      bots: [
        {
          preset: "boss",
          brain,
          avatar: `preset:${bossCode}`,
          proactive: { mode: "follow_ups", timezone: localTimezone() },
        },
        {
          preset: "coder",
          brain,
          avatar: `preset:${encode(avatarParts("preset:researcher"))}`,
        },
      ],
    },
  ]);
});

test("Boss is required and preselected alone with follow-up reminders ON; optional specialists can be added and given their own model", async () => {
  const model: ModelRef = { providerId: f.provider.id, model: "first" };
  const brain: BotBrain = { kind: "api", ...model };
  const calls: unknown[] = [];
  let fail = true;
  let finished = 0;
  let primary: string | undefined;
  const client = {
    providerList: async () => ({
      providers: [
        {
          ...f.provider,
          models: ["first", "second"],
          mine: true,
          hasKey: true,
        },
      ],
    }),
    providerTest: async () => ({ ok: true, models: ["first", "second"] }),
    botList: async () => ({ bots: [f.boss] }),
    botStartersCreate: async (params: unknown) => {
      calls.push(params);
      if (fail) throw new Error("secret-canary");
      return { bots: [], primaryBotId: f.boss.id };
    },
  } as Pick<
    HubClient,
    "providerList" | "providerTest" | "botStartersCreate" | "botList"
  >;
  const view = rtl.render(
    <StarterBotsStep
      client={client}
      brain={brain}
      onNext={(id) => {
        finished++;
        primary = id;
      }}
    />,
  );
  const q = rtl.within(view.container);
  const checkbox = (name: RegExp) =>
    q.getByRole("checkbox", { name }) as HTMLInputElement;
  expect(checkbox(/Boss/).checked).toBe(true);
  expect(checkbox(/Boss/).disabled).toBe(true);
  expect(checkbox(/Follow-up reminders/).checked).toBe(true);
  expect(checkbox(/Coder/).checked).toBe(false);
  expect(checkbox(/Researcher/).checked).toBe(false);
  expect(checkbox(/SysAdmin/).checked).toBe(false);
  expect(checkbox(/Personal assistant/).checked).toBe(false);
  // D-02: "first" is a model the Hub doesn't know, and the step no longer warns about it.
  expect(view.container.textContent).not.toContain("Untrusted");
  // Opt in to Coder and pick a custom model for it.
  await rtl.act(async () => rtl.fireEvent.click(checkbox(/Coder/)));
  await rtl.act(async () =>
    rtl.fireEvent.click(
      q.getByRole("button", { name: "Choose a different AI for Coder" }),
    ),
  );
  await rtl.waitFor(() =>
    expect(q.getByRole("group", { name: "Model for Coder" })).toBeTruthy(),
  );
  const coder = rtl.within(q.getByRole("group", { name: "Model for Coder" }));
  await rtl.act(async () =>
    rtl.fireEvent.change(coder.getByLabelText("Model"), {
      target: { value: "second" },
    }),
  );
  const expected = {
    bots: [
      {
        preset: "boss",
        brain,
        proactive: { mode: "follow_ups", timezone: localTimezone() },
      },
      { preset: "coder", model: { ...model, model: "second" } },
    ],
  };
  await rtl.act(async () =>
    rtl.fireEvent.click(q.getByRole("button", { name: "Finish" })),
  );
  expect(calls).toEqual([expected]);
  expect(finished).toBe(0);
  expect(q.getByRole("alert").textContent).toContain(
    "retry won't create duplicates",
  );
  expect(view.container.textContent).not.toContain("secret-canary");
  fail = false;
  await rtl.act(async () =>
    rtl.fireEvent.click(q.getByRole("button", { name: "Finish" })),
  );
  expect(calls).toEqual([expected, expected]);
  expect(finished).toBe(1);
  expect(primary).toBe(f.boss.id);
});

test("a Hub that already has its starter bots answers Conflict, and Finish still leaves the step, at the Hub's primary bot, instead of trapping the owner", async () => {
  let finished = 0;
  let primary: string | undefined;
  // W-07: Boss renamed since setup is still found by the Hub's primary id.
  const chief = { ...f.boss, name: "Chief" };
  const brain: BotBrain = {
    kind: "api",
    providerId: f.provider.id,
    model: "first",
  };
  const client = {
    providerList: async () => ({ providers: [] }),
    botList: async () => ({ bots: [chief], primaryBotId: chief.id }),
    botStartersCreate: async () => {
      throw { code: ErrorCode.Conflict };
    },
  } as unknown as Parameters<typeof StarterBotsStep>[0]["client"];
  const view = rtl.render(
    <StarterBotsStep
      client={client}
      brain={brain}
      onNext={(id) => {
        finished++;
        primary = id;
      }}
    />,
  );
  const q = rtl.within(view.container);
  expect(
    (q.getByRole("button", { name: "Finish" }) as HTMLButtonElement).disabled,
  ).toBe(false);
  await rtl.act(async () =>
    rtl.fireEvent.click(q.getByRole("button", { name: "Finish" })),
  );
  expect(finished).toBe(1);
  expect(primary).toBe(chief.id);
  expect(q.queryByRole("alert")).toBeNull();
});

test("a starter request the Hub answers with ReauthRequired asks the owner to confirm it's them, then retries the same request instead of failing every Finish", async () => {
  const brain = {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
  } as BotBrain;
  const calls: unknown[] = [];
  const reauths: unknown[] = [];
  let finished = 0;
  const client = {
    providerList: async () => ({ providers: [] }),
    botList: async () => ({ bots: [] }),
    botStartersCreate: async (params: unknown) => {
      calls.push(params);
      // A stale session: the Hub asks once, and the retry after confirming goes through.
      if (calls.length === 1)
        throw new RpcError(ErrorCode.ReauthRequired, "confirm it's you");
      return { bots: [], primaryBotId: f.boss.id };
    },
  } as unknown as Parameters<typeof StarterBotsStep>[0]["client"];
  const api = {
    ...authApi({
      fetch: async () => {
        throw new Error("no hub in this test");
      },
    }),
    reauth: async (password: string) => {
      reauths.push(password);
      return { ok: true as const };
    },
  };
  const view = rtl.render(
    <StarterBotsStep
      client={client}
      brain={brain}
      api={api}
      totp={false}
      onNext={() => {
        finished++;
      }}
    />,
  );
  const q = rtl.within(view.container);
  await rtl.act(async () =>
    rtl.fireEvent.click(q.getByRole("button", { name: "Finish" })),
  );
  // Not the generic retry line: the confirm-it's-you dialog.
  expect(q.getByRole("heading", { name: "Confirm it's you" })).toBeTruthy();
  expect(view.container.textContent).not.toContain("Try Finish again");
  expect(finished).toBe(0);
  await rtl.act(async () =>
    rtl.fireEvent.change(q.getByLabelText("Password"), {
      target: { value: "secret" },
    }),
  );
  await rtl.act(async () =>
    rtl.fireEvent.click(q.getByRole("button", { name: "Confirm" })),
  );
  expect(reauths).toEqual(["secret"]);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);
  expect(finished).toBe(1);
  expect(q.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
});

test("without a picked brain, Finish stays disabled and alerts the owner", async () => {
  let calls = 0;
  const client = {
    providerList: async () => ({ providers: [] }),
    botStartersCreate: async () => {
      calls++;
    },
  } as unknown as Parameters<typeof StarterBotsStep>[0]["client"];
  const view = rtl.render(
    <StarterBotsStep client={client} onNext={() => {}} />,
  );
  const q = rtl.within(view.container);
  expect(q.getByRole("alert").textContent).toContain("Pick an AI");
  expect(
    (
      q.getByRole("button", {
        name: "Finish",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  expect(calls).toBe(0);
});

test("OB-89: reloading with no Boss resumes on Connect a brain even with stale browser progress", async () => {
  const client = {
    store: createStore(),
    request: async (method: string) =>
      method === "runtime.scan" ? { harnesses: [] } : { runtimes: [] },
    providerSubscriptions: async () => ({ subscriptions: [] }),
    providerList: async () => ({ providers: [f.provider] }),
    botList: async () => ({ bots: [] }),
  } as unknown as WizardClient;
  const view = rtl.render(
    <FirstRun
      client={client}
      api={{
        ...authApi(),
        passkeySetup: async () => ({ passkeys: 0, skipped: true }),
      }}
      totp={false}
      live
      origin="http://hub.test"
      devices={[]}
      onFinish={() => {}}
      onNotNeeded={() => {}}
    />,
  );
  await rtl.waitFor(() =>
    expect(
      rtl
        .within(view.container)
        .getByRole("heading", { name: "Which AI do you already pay for?" }),
    ).toBeTruthy(),
  );
});

test("Antigravity starter selection displays the direct-chat-only limitation notice", () => {
  const view = rtl.render(
    <StarterBotsStep
      client={{
        providerList: async () => ({ providers: [] }),
        providerTest: async () => ({ ok: true, models: [] }),
        botList: async () => ({ bots: [] }),
        botStartersCreate: async () => ({ bots: [], primaryBotId: f.boss.id }),
      }}
      brain={{
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      }}
      onNext={() => {}}
    />,
  );
  expect(view.container.textContent).toContain("can't run background routines");
});

test("renders Back button when onBack is provided and per-bot BrainPicker when full client is given", async () => {
  let backClicks = 0;
  const view = rtl.render(
    <StarterBotsStep
      client={{
        request: (async (method: string) => {
          if (method === "brain.list") {
            return {
              brains: [
                {
                  id: `api:${f.provider.id}`,
                  ref: { kind: "api", providerId: f.provider.id },
                  label: f.provider.name,
                  ready: true,
                  models: [{ id: "first", reasoning: [] }],
                },
              ],
            };
          }
          return {
            providers: [
              { ...f.provider, mine: true, hasKey: true, models: ["first"] },
            ],
          };
        }) as never,
        providerList: async () => ({
          providers: [
            { ...f.provider, mine: true, hasKey: true, models: ["first"] },
          ],
        }),
        providerTest: async () => ({ ok: true, models: ["first"] }),
        botList: async () => ({ bots: [] }),
        botStartersCreate: async () => ({ bots: [], primaryBotId: f.boss.id }),
      }}
      brain={{
        kind: "api",
        providerId: f.provider.id,
        model: "first",
      }}
      onBack={() => {
        backClicks++;
      }}
      onNext={() => {}}
    />,
  );
  const q = rtl.within(view.container);
  rtl.fireEvent.click(q.getByRole("button", { name: "Back" }));
  expect(backClicks).toBe(1);
  await rtl.act(async () =>
    rtl.fireEvent.click(
      q.getByRole("button", { name: "Choose a different AI for Boss" }),
    ),
  );
  await rtl.waitFor(() =>
    expect(
      q.getAllByRole("combobox", { name: "Brain" }).length,
    ).toBeGreaterThan(0),
  );
});

test("starters hide raw skill slugs from non-technical onboarding cards", async () => {
  let view!: ReturnType<typeof rtl.render>;
  await rtl.act(async () => {
    view = rtl.render(
      <StarterBotsStep
        client={{
          providerList: async () => ({ providers: [] }),
          providerTest: async () => ({ ok: true, models: [] }),
          botList: async () => ({ bots: [] }),
          botStartersCreate: async () => ({
            bots: [],
            primaryBotId: f.boss.id,
          }),
        }}
        brain={{ kind: "api", providerId: f.provider.id, model: "first" }}
        onNext={() => {}}
      />,
    );
  });
  expect(view.container.textContent).not.toContain("grill-me");
  expect(view.container.textContent).not.toContain("deslop");
  expect(view.container.textContent).not.toContain("better-interface");
  expect(view.container.textContent).toContain(
    "Add specialist assistants (optional)",
  );
});
