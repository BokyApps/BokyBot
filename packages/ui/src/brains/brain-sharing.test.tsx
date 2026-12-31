/**
 * Shared brains on screen: the owner's share dialog (with the ban-risk stop in front of a
 * personal subscription) and spend breakdown, and what a recipient sees and picks.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type BotBrain,
  type BrainShareView,
  type BrainSpendSummary,
  type BrainView,
  ErrorCode,
  makeBrainBudget,
  type ProviderId,
  type ProviderView,
  RpcError,
  TOS_BAN_RISK_ERROR_CODE,
  type TosRiskyBrainEntry,
  type UserId,
} from "@bokybot/protocol";
import { useState } from "react";
import { authApi } from "../settings/auth-api.ts";
import { BrainPicker } from "./BrainPicker.tsx";
import {
  BrainShareModal,
  parseLimit,
  type ShareableBrain,
} from "./BrainShareModal.tsx";
import { BrainSpendBreakdown } from "./BrainSpendBreakdown.tsx";
import { BrainsPanel } from "./BrainsPanel.tsx";
import { budgetLeft, formatUsd, SharedWithYou } from "./SharedBrains.tsx";

withDom();
afterEach(() => rtl.cleanup());

const api = authApi({ fetch: () => new Promise<never>(() => {}) });
const never = () => new Promise<never>(() => {});
// The body of the DOM each test gets; `rtl.screen` keeps the one it was loaded with.
const screen = () => rtl.within(document.body);
const PROVIDER = "prv_vercel000001" as ProviderId;
const KIM = "usr_kim00000001" as UserId;

const vercel: ShareableBrain = {
  ref: { kind: "api", providerId: PROVIDER },
  label: "Vercel AI Gateway",
  models: ["openai/gpt-5", "anthropic/claude-sonnet-4"],
  risk: null,
};

const risk: TosRiskyBrainEntry = {
  slot: "primary",
  brainId: "harness:claude-code:default",
  label: "Claude Code",
  sourceKind: "harness",
};

const claude: ShareableBrain = {
  ref: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
  label: "Claude Code",
  models: null,
  risk,
};

const lent: BrainView = {
  id: `api:${PROVIDER}`,
  ref: { kind: "api", providerId: PROVIDER },
  label: "Vercel AI Gateway",
  ready: true,
  models: [
    {
      id: "openai/gpt-5",
      reasoning: ["low", "high"],
      pricing: { input: 1.25, output: 10 },
    },
  ],
  sharedBy: {
    ownerName: "Sam",
    budget: makeBrainBudget({
      dailyLimitUsd: 2,
      monthlyLimitUsd: 20,
      dailySpentUsd: 0.5,
      monthlySpentUsd: 8,
    }),
  },
};

type Sent = { method: string; params: Record<string, unknown> };

/** A Hub that keeps shares, and refuses a risky one until it is confirmed. */
function shareHub(risky = false) {
  const sent: Sent[] = [];
  let shares: BrainShareView[] = [];
  const request = async (method: string, params: Record<string, unknown>) => {
    if (method === "brain.share.list") {
      return { shares, recipients: [{ userId: KIM, displayName: "Kim" }] };
    }
    sent.push({ method, params });
    if (method === "brain.share.remove") {
      shares = shares.filter((s) => s.id !== params.shareId);
      return { removed: true };
    }
    if (method !== "brain.share.upsert") throw new Error(`no ${method}`);
    if (risky && params.confirmTosRisk !== true) {
      const data = {
        code: TOS_BAN_RISK_ERROR_CODE,
        trigger: "share_brain",
        sharedUserCount: 1,
        riskyBrains: [risk],
      };
      throw new RpcError(ErrorCode.Conflict, "ban risk", data);
    }
    const share = {
      id: "bsh_000000000001",
      brainId: "api:x",
      createdAt: 1,
      updatedAt: 1,
      ...params,
      ...(params.targetUserId ? { targetName: "Kim" } : {}),
    } as unknown as BrainShareView;
    shares = [share];
    return { share };
  };
  return { sent, client: { request: request as HubClient["request"] } };
}

async function openModal(
  hub: ReturnType<typeof shareHub>,
  brain: ShareableBrain,
) {
  let changes = 0;
  await rtl.act(async () => {
    rtl.render(
      <BrainShareModal
        client={hub.client}
        api={api}
        totp={false}
        brain={brain}
        onClose={() => {}}
        onChanged={() => {
          changes++;
        }}
      />,
    );
  });
  return { changes: () => changes };
}

const change = (label: string, value: string) =>
  rtl.act(async () => {
    rtl.fireEvent.change(screen().getByLabelText(label), {
      target: { value },
    });
  });

const click = (role: "button" | "radio" | "checkbox", name: string | RegExp) =>
  rtl.act(async () => {
    rtl.fireEvent.click(screen().getByRole(role, { name }));
  });

describe("the share dialog", () => {
  test("shares an API brain with one person, some models and both limits, and lists it", async () => {
    const hub = shareHub();
    const { changes } = await openModal(hub, vercel);
    await change("Share with", KIM);
    await click("radio", "Only the models you pick");
    await click("checkbox", "openai/gpt-5");
    await change("Daily limit (USD)", "2.50");
    await change("Monthly limit (USD)", "$20");
    await click("button", "Share brain");
    expect(hub.sent).toEqual([
      {
        method: "brain.share.upsert",
        params: {
          brain: vercel.ref,
          targetKind: "user",
          targetUserId: KIM,
          allowedModels: ["openai/gpt-5"],
          dailyLimitUsd: 2.5,
          monthlyLimitUsd: 20,
        },
      },
    ]);
    expect(changes()).toBe(1);
    const list = screen().getByRole("list", { name: "Shared with" });
    expect(list.textContent).toContain("Kim");
    expect(list.textContent).toContain("1 model");
    expect(list.textContent).toContain("$2.50 a day, $20.00 a month");
    expect(screen().queryByRole("alertdialog")).toBeNull();

    await click("button", "Stop sharing with Kim");
    expect(hub.sent.at(-1)).toEqual({
      method: "brain.share.remove",
      params: { shareId: "bsh_000000000001" },
    });
    expect(screen().queryByRole("list", { name: "Shared with" })).toBeNull();
  });

  test("asks for a person, a model and real amounts before anything is sent", async () => {
    const hub = shareHub();
    await openModal(hub, vercel);
    const problem = async () => {
      await click("button", "Share brain");
      return screen().getByRole("alert").textContent;
    };
    expect(await problem()).toContain("Pick who to share it with");
    await change("Share with", "all_members");
    await click("radio", "Only the models you pick");
    expect(await problem()).toContain("Pick at least one model");
    await click("radio", "Every model you have turned on");
    await change("Daily limit (USD)", "lots");
    expect(await problem()).toContain("Write each limit as dollars");
    expect(hub.sent).toEqual([]);
  });

  test("a personal subscription warns loudly and is shared only after the ban risk is accepted", async () => {
    const hub = shareHub(true);
    await openModal(hub, claude);
    // No price per token, so there is no limit to offer.
    expect(screen().queryByLabelText("Daily limit (USD)")).toBeNull();
    await change("Share with", KIM);
    await click("button", "Share brain");
    const dialog = rtl.within(screen().getByRole("alertdialog"));
    expect(dialog.getByText("High Risk of Account Ban")).toBeDefined();
    expect(hub.sent[0]?.params).not.toHaveProperty("confirmTosRisk");

    // Confirming without ticking the box sends nothing more.
    await click("button", /accept ban risk/);
    expect(hub.sent).toHaveLength(1);
    await click("checkbox", /permanent account ban/);
    await click("button", /accept ban risk/);
    expect(hub.sent).toHaveLength(2);
    expect(hub.sent[1]?.params).toMatchObject({
      brain: claude.ref,
      targetUserId: KIM,
      confirmTosRisk: true,
    });
    expect(screen().queryByRole("alertdialog")).toBeNull();
  });

  test("cancelling the ban warning shares nothing", async () => {
    const hub = shareHub(true);
    const { changes } = await openModal(hub, claude);
    await change("Share with", KIM);
    await click("button", "Share brain");
    await click("button", "Cancel");
    expect(screen().queryByRole("alertdialog")).toBeNull();
    expect(hub.sent).toHaveLength(1);
    expect(changes()).toBe(0);
  });

  test("a limit is empty for none, dollars with up to four decimals, or refused", () => {
    expect(["", " $5 ", "0", "0.0025"].map(parseLimit)).toEqual([
      null,
      5,
      0,
      0.0025,
    ]);
    for (const bad of ["-1", "1,5", "1e9", "five", "99999999"]) {
      expect(parseLimit(bad)).toBeUndefined();
    }
  });
});

describe("the owner's spending breakdown", () => {
  const summary: BrainSpendSummary = {
    received: [],
    owned: [
      {
        brainId: `api:${PROVIDER}`,
        label: "Vercel AI Gateway",
        dailySpentUsd: 1.5,
        monthlySpentUsd: 12,
        totalSpentUsd: 40,
        recipients: [
          {
            ...makeBrainBudget({
              dailyLimitUsd: 2,
              monthlyLimitUsd: null,
              dailySpentUsd: 1.5,
              monthlySpentUsd: 12,
            }),
            userId: KIM,
            displayName: "Kim",
            active: true,
            totalSpentUsd: 38,
            inputTokens: 1_200_000,
            outputTokens: 300_000,
            cachedInputTokens: 0,
            runCount: 14,
          },
          {
            ...makeBrainBudget({
              dailyLimitUsd: null,
              monthlyLimitUsd: null,
              dailySpentUsd: 0,
              monthlySpentUsd: 0,
            }),
            userId: "usr_old00000001" as UserId,
            displayName: "Alex",
            active: false,
            totalSpentUsd: 2,
            inputTokens: 10,
            outputTokens: 5,
            cachedInputTokens: 0,
            runCount: 1,
          },
        ],
      },
    ],
  };

  test("shows each person's day and month against their limit, and past spend without access", () => {
    rtl.render(<BrainSpendBreakdown client={{}} initialSummary={summary} />);
    const brain = rtl.within(
      screen().getByRole("region", {
        name: "Spending on Vercel AI Gateway",
      }),
    );
    const [kim, alex] = brain.getAllByRole("listitem");
    expect(kim?.textContent).toContain("$1.50 of $2.00");
    expect(kim?.textContent).toContain("$38.00 in total · 14 runs · 1.5M");
    expect(kim?.textContent).not.toContain("No access now");
    expect(
      brain.getByRole("progressbar", { name: "Kim: today" }),
    ).toBeDefined();
    expect(alex?.textContent).toContain("No access now");
    expect(alex?.textContent).toContain("$2.00 in total · 1 run ·");
  });

  test("stays out of the way when nothing is shared", () => {
    const { container } = rtl.render(
      <BrainSpendBreakdown
        client={{}}
        initialSummary={{ owned: [], received: [] }}
      />,
    );
    expect(container.textContent).toBe("");
  });

  test("real spend under a cent never reads as nothing", () => {
    expect([0, 0.004, 1234.5].map(formatUsd)).toEqual([
      "$0.00",
      "<$0.01",
      "$1,234.50",
    ]);
  });
});

describe("what a recipient sees", () => {
  test("a shared brain says whose it is and what is left, with nothing to edit", () => {
    rtl.render(<SharedWithYou brains={[lent]} initialExpanded={lent.id} />);
    const list = screen().getByRole("list", { name: "Shared with you" });
    expect(list.textContent).toContain("Shared by Sam");
    expect(list.textContent).toContain(
      "$1.50 left today · $12.00 left this month",
    );
    expect(list.textContent).toContain("openai/gpt-5");
    expect(rtl.within(list).queryByRole("textbox")).toBeNull();
    for (const name of [/share brain/i, /remove/i, /key/i, /edit/i]) {
      expect(rtl.within(list).queryByRole("button", { name })).toBeNull();
    }
    const open = makeBrainBudget({
      dailyLimitUsd: null,
      monthlyLimitUsd: null,
      dailySpentUsd: 3,
      monthlySpentUsd: 3,
    });
    expect(budgetLeft(open)).toBe("No spending limit");
  });

  function Picker({ start }: { start: BotBrain }) {
    const [brain, setBrain] = useState<BotBrain | null>(start);
    return (
      <>
        <BrainPicker
          client={{
            providerList: async () => ({ providers: [] }),
            providerTest: never,
          }}
          value={brain}
          onChange={setBrain}
          initialBrains={{ brains: [lent] }}
          initialProviders={[]}
          explicitReasoning
        />
        <output>{JSON.stringify(brain)}</output>
      </>
    );
  }

  test("the brain picker offers it with its badge, budget and only the shared models", async () => {
    rtl.render(<Picker start={{ kind: "api" }} />);
    const brain = screen().getByRole("combobox", { name: "Brain" });
    expect(brain.textContent).toContain("Vercel AI Gateway");
    expect(brain.textContent).toContain("from Sam");
    await rtl.act(async () => {
      rtl.fireEvent.change(brain, { target: { value: lent.id } });
    });
    expect(screen().getByText("Shared by Sam")).toBeDefined();
    expect(
      screen().getByText("$1.50 left today · $12.00 left this month"),
    ).toBeDefined();
    const model = screen().getByRole("combobox", {
      name: "Model",
    }) as HTMLSelectElement;
    expect([...model.options].map((o) => o.value)).toEqual([
      "",
      "openai/gpt-5",
    ]);
    await rtl.act(async () => {
      rtl.fireEvent.change(model, { target: { value: "openai/gpt-5" } });
    });
    const picked = JSON.parse(screen().getByRole("status").textContent ?? "");
    expect(picked).toMatchObject({
      kind: "api",
      providerId: PROVIDER,
      model: "openai/gpt-5",
    });
  });

  test("a brain that is no longer shared says so instead of offering a test", async () => {
    await rtl.act(async () => {
      rtl.render(
        <Picker
          start={{
            kind: "api",
            providerId: "prv_gone00000001" as ProviderId,
            model: "m1",
          }}
        />,
      );
    });
    expect(screen().getByRole("alert").textContent).toContain(
      "You can't use this brain any more",
    );
    expect(screen().queryByRole("button", { name: /test/i })).toBeNull();
  });

  test("a member's Brains page has their own API brains and the shared ones", async () => {
    const own: ProviderView = {
      id: "prv_own000000001" as ProviderId,
      scope: "user",
      kind: "openai-compatible",
      name: "My OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      auth: "api_key",
      models: ["openai/gpt-5"],
      enabled: true,
      createdAt: 1,
      mine: true,
      hasKey: true,
    };
    const storeState = { runtimeLogins: {}, runtimeInstalls: {} };
    const client = {
      botList: never,
      providerList: never,
      providerTest: never,
      request: never,
      store: {
        subscribe: () => () => {},
        getState: () => storeState,
      },
    } as unknown as HubClient;
    rtl.render(
      <BrainsPanel
        client={client}
        api={api}
        totp={false}
        owner={false}
        initialSettings={{
          bots: [],
          runtimes: [],
          presets: {},
        }}
        initialHarnesses={[]}
        initialProviders={[own]}
        initialReceived={[lent]}
        initialSpend={{ owned: [], received: [] }}
      />,
    );
    expect(
      screen().getByRole("list", { name: "Shared with you" }).textContent,
    ).toContain("Shared by Sam");
    expect(
      screen().getByRole("region", { name: "Brains" }).textContent,
    ).toContain("My OpenRouter");
    await click("button", "Add a brain");
    const page = screen().getByRole("region", { name: "Brains" });
    expect(page.textContent).toContain("Vercel AI Gateway");
  });
});
