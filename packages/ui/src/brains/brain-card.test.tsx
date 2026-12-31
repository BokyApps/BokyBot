import { afterEach, expect, test } from "bun:test";
import { createStore } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  ErrorCode,
  type HarnessView,
  type ProviderView,
  RpcError,
  type RuntimeAccountView,
  type RuntimeView,
} from "@bokybot/protocol";
import { useState } from "react";
import { authApi } from "../settings/auth-api.ts";
import { ApiBrainCard } from "./ApiBrains.tsx";
import type { BrainClient, BrainSettings } from "./BrainCards.tsx";
import {
  ApprovalModelPicker,
  BrainCard,
  BrainChip,
  SwarmToggle,
} from "./brain-card.tsx";
import { HarnessBrainCard, useHarnessBrains } from "./HarnessBrains.tsx";
import type { ProvidersClient } from "./ProvidersPanel.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const api = authApi({
  fetch: async () => new Response("{}", { status: 200 }),
});

test("BrainChip renders swarm tone and SwarmToggle reflects aria-pressed, disabled, and onToggle", async () => {
  let toggles = 0;
  const view = rtl.render(
    <ul>
      <BrainCard
        id="test-brain"
        logo={<span>logo</span>}
        title="Test Brain"
        defaultOpen
        chips={<BrainChip tone="swarm">Swarm</BrainChip>}
      >
        <SwarmToggle
          active={false}
          disabled={false}
          className="btn"
          onToggle={() => {
            toggles++;
          }}
        />
      </BrainCard>
    </ul>,
  );
  const q = rtl.within(view.container);
  const chip = q.getByText("Swarm");
  expect(chip.className).toContain("text-accent");
  const btn = q.getByRole("button", { name: "Allow swarm" });
  expect(btn.getAttribute("aria-pressed")).toBe("false");
  await rtl.act(async () => rtl.fireEvent.click(btn));
  expect(toggles).toBe(1);

  view.rerender(
    <ul>
      <BrainCard
        id="test-brain"
        logo={<span>logo</span>}
        title="Test Brain"
        defaultOpen
        chips={<BrainChip tone="swarm">Swarm</BrainChip>}
      >
        <SwarmToggle
          active={true}
          disabled={true}
          className="btn"
          onToggle={() => {
            toggles++;
          }}
        />
      </BrainCard>
    </ul>,
  );
  const activeBtn = q.getByRole("button", {
    name: "Allow swarm",
  }) as HTMLButtonElement;
  expect(activeBtn.getAttribute("aria-pressed")).toBe("true");
  expect(activeBtn.disabled).toBe(true);
  expect(activeBtn.className).toContain("text-accent");
});

test("HarnessBrainCard shows Swarm chip and toggles brain.swarm.set with refresh", async () => {
  const account: RuntimeAccountView = {
    id: "a-work",
    label: "Work",
    email: null,
    createdAt: 1,
    signIn: "signed-in",
    refused: false,
    ready: true,
  };
  const harness: HarnessView = {
    id: "claude-code",
    found: "managed",
    version: "2.1.300",
    tooOld: false,
    adapter: "ready",
    signIn: "signed-in",
    mode: "subscription",
    accounts: [account],
  };
  const settings: BrainSettings = {
    bots: [],
    presets: {},
    runtimes: [
      {
        id: "claude-code",
        status: "managed",
        version: "2.1.300",
        enabled: true,
        bots: [],
      } satisfies RuntimeView,
    ],
  };
  const calls: [string, unknown][] = [];
  const store = createStore();
  const client = {
    store,
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params]);
      if (method === "runtime.scan") {
        return { harnesses: [structuredClone(harness)] };
      }
      if (method === "brain.swarm.set") {
        const allowSwarm = params.allowSwarm === true;
        account.allowSwarm = allowSwarm;
        return { brain: params.brain, allowSwarm };
      }
      return { ok: true };
    },
  } as unknown as BrainClient;

  function HarnessFixture() {
    const brains = useHarnessBrains({
      client,
      settings,
      initialHarnesses: [structuredClone(harness)],
    });
    const current = brains.harnesses?.[0] ?? harness;
    const acct = current.accounts?.[0] ?? account;
    return (
      <ul>
        <HarnessBrainCard
          brains={brains}
          runtimeId="claude-code"
          harness={current}
          account={acct}
          defaultOpen
        />
      </ul>
    );
  }

  const view = rtl.render(<HarnessFixture />);
  await rtl.act(async () => {});
  const q = rtl.within(view.container);
  expect(q.queryByText("Swarm")).toBeNull();
  const toggle = q.getByRole("button", { name: "Allow swarm" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");

  await rtl.act(async () => rtl.fireEvent.click(toggle));
  expect(calls).toContainEqual([
    "brain.swarm.set",
    {
      brain: { kind: "harness", runtimeId: "claude-code", accountId: "a-work" },
      allowSwarm: true,
    },
  ]);
  expect(q.getByText("Swarm")).toBeTruthy();
  expect(
    q.getByRole("button", { name: "Allow swarm" }).getAttribute("aria-pressed"),
  ).toBe("true");

  await rtl.act(async () =>
    rtl.fireEvent.click(q.getByRole("button", { name: "Allow swarm" })),
  );
  expect(calls).toContainEqual([
    "brain.swarm.set",
    {
      brain: { kind: "harness", runtimeId: "claude-code", accountId: "a-work" },
      allowSwarm: false,
    },
  ]);
  expect(q.queryByText("Swarm")).toBeNull();
});

test("ApiBrainCard shows Swarm chip and toggles brain.swarm.set through reauth retry", async () => {
  const provider: ProviderView = {
    id: "prv_0123456789ab" as ProviderView["id"],
    scope: "user",
    kind: "openai-compatible",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    auth: "api_key",
    models: ["deepseek-chat"],
    enabled: true,
    createdAt: 1,
    mine: true,
    hasKey: true,
  };
  let reauthOnce = true;
  const calls: [string, unknown][] = [];
  const client = {
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params]);
      if (method === "brain.swarm.set") {
        if (reauthOnce) {
          reauthOnce = false;
          throw new RpcError(ErrorCode.ReauthRequired, "Reauth required");
        }
        provider.allowSwarm = params.allowSwarm === true;
        return { brain: params.brain, allowSwarm: provider.allowSwarm };
      }
      return { ok: true };
    },
  } as unknown as ProvidersClient;

  function ApiFixture() {
    const [, setTick] = useState(0);
    return (
      <ul>
        <ApiBrainCard
          client={client}
          api={api}
          totp={false}
          owner={true}
          provider={{ ...provider }}
          brains={{ bots: [], runtimes: [], presets: {} }}
          extraModels={[]}
          uses={[]}
          presetRefs={{}}
          usageReady={true}
          defaultOpen
          onChanged={() => setTick((n) => n + 1)}
        />
      </ul>
    );
  }

  const view = rtl.render(<ApiFixture />);
  const q = rtl.within(view.container);
  expect(q.queryByText("Swarm")).toBeNull();
  const toggle = q.getByRole("button", { name: "Allow swarm" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");

  await rtl.act(async () => rtl.fireEvent.click(toggle));
  rtl.fireEvent.change(q.getByLabelText("Password"), {
    target: { value: "pw" },
  });
  await rtl.act(async () =>
    rtl.fireEvent.click(q.getByRole("button", { name: "Confirm" })),
  );
  await rtl.act(async () => {});

  expect(calls).toContainEqual([
    "brain.swarm.set",
    { brain: { kind: "api", providerId: provider.id }, allowSwarm: true },
  ]);
  expect(q.getByText("Swarm")).toBeTruthy();
  expect(
    q.getByRole("button", { name: "Allow swarm" }).getAttribute("aria-pressed"),
  ).toBe("true");
});

test("a card opens when defaultOpen turns true after its first render, and can still be closed", async () => {
  const card = (defaultOpen: boolean) => (
    <ul>
      <BrainCard
        id="late"
        logo={<span>logo</span>}
        title="Late Brain"
        defaultOpen={defaultOpen}
      >
        <p>Actions</p>
      </BrainCard>
    </ul>
  );
  const view = rtl.render(card(false));
  const header = () =>
    rtl.within(view.container).getByRole("button", { name: /Late Brain/ });
  expect(header().getAttribute("aria-expanded")).toBe("false");
  await rtl.act(async () => view.rerender(card(true)));
  expect(header().getAttribute("aria-expanded")).toBe("true");
  await rtl.act(async () => rtl.fireEvent.click(header()));
  expect(header().getAttribute("aria-expanded")).toBe("false");
});

test("BrainCard clips hover corners inside its rounded border without clipping focus rings", async () => {
  const view = rtl.render(
    <ul>
      <BrainCard
        id="hover-test"
        logo={<span>logo</span>}
        title="Claude Code – Claude Work"
        accent
      >
        <p>Actions</p>
      </BrainCard>
    </ul>,
  );
  const q = rtl.within(view.container);
  const header = q.getByRole("button", { name: /Claude Code – Claude Work/ });
  const card = header.closest("li") as HTMLElement;

  // Wrapper avoids overflow-hidden so focus-visible rings stay crisp and unclipped.
  expect(card.className).not.toContain("overflow-hidden");
  expect(header.className).toContain("focus-visible:ring-2");
  expect(header.className).toContain("rounded-[calc(var(--radius)-1px)]");
  expect(header.className).not.toContain("rounded-t-[calc(var(--radius)-1px)]");

  // Expanded header rounds only top corners so bottom meets the divider flush.
  await rtl.act(async () => rtl.fireEvent.click(header));
  expect(header.className).toContain("rounded-t-[calc(var(--radius)-1px)]");
  expect(header.className).not.toContain("rounded-[calc(var(--radius)-1px)]");
});

test("HarnessBrainCard and ApiBrainCard no longer render subtask routing switches (moved to Bot Settings)", async () => {
  const account: RuntimeAccountView = {
    id: "default",
    label: "Antigravity",
    email: null,
    createdAt: 1,
    signIn: "signed-in",
    refused: false,
    ready: true,
  };
  const harness: HarnessView = {
    id: "antigravity",
    found: "managed",
    version: "1.6.0",
    tooOld: false,
    adapter: "ready",
    signIn: "signed-in",
    mode: "subscription",
    accounts: [account],
  };
  const settings: BrainSettings = {
    bots: [],
    presets: {},
    runtimes: [
      {
        id: "antigravity",
        status: "managed",
        version: "1.6.0",
        enabled: true,
        bots: [],
      } satisfies RuntimeView,
    ],
  };
  const store = createStore();
  const brainClient = {
    store,
    request: async (method: string) => {
      if (method === "runtime.scan") {
        return { harnesses: [structuredClone(harness)] };
      }
      return { ok: true };
    },
  } as unknown as BrainClient;

  function Fixture() {
    const brains = useHarnessBrains({
      client: brainClient,
      settings,
      initialHarnesses: [structuredClone(harness)],
    });
    const current = brains.harnesses?.[0] ?? harness;
    const acct = current.accounts?.[0] ?? account;
    return (
      <ul>
        <HarnessBrainCard
          brains={brains}
          runtimeId="antigravity"
          harness={current}
          account={acct}
          defaultOpen
        />
      </ul>
    );
  }

  const harnessView = rtl.render(<Fixture />);
  await rtl.act(async () => {});
  expect(
    rtl.within(harnessView.container).queryByRole("switch", {
      name: /subtask|other brains/i,
    }),
  ).toBeNull();

  const provider: ProviderView = {
    id: "prv_0123456789cd" as ProviderView["id"],
    scope: "user",
    name: "OpenRouter",
    kind: "openai-compatible",
    auth: "api_key",
    baseUrl: "https://openrouter.ai/api/v1",
    enabled: true,
    models: ["deepseek/deepseek-r1"],
    createdAt: 1,
    mine: true,
    hasKey: true,
  };
  const providerClient = {
    request: async () => ({ ok: true }),
  } as unknown as ProvidersClient;
  const apiView = rtl.render(
    <ul>
      <ApiBrainCard
        client={providerClient}
        api={api}
        totp={false}
        owner
        provider={provider}
        brains={{ bots: [], runtimes: [], presets: {} }}
        extraModels={[]}
        uses={[]}
        presetRefs={{}}
        usageReady
        defaultOpen
        onChanged={() => undefined}
      />
    </ul>,
  );
  expect(
    rtl.within(apiView.container).queryByRole("switch", {
      name: /subtask|other brains/i,
    }),
  ).toBeNull();
});

test("ApprovalModelPicker hides redundant Default (recommended) duplicate while listing live Claude 5.6 models", () => {
  const options = [
    { id: "default", label: "Default (recommended)" },
    { id: "opus", label: "Opus 5.6" },
    { id: "sonnet", label: "Sonnet 5.6" },
    { id: "fable", label: "Fable 5.2" },
    { id: "haiku", label: "Haiku 5.5" },
  ];
  const view = rtl.render(
    <ApprovalModelPicker
      id="approval-model-claude"
      value={undefined}
      options={options}
      disabled={false}
      allowCustom
      onSelect={() => undefined}
    />,
  );
  const select = rtl
    .within(view.container)
    .getByLabelText("Approval model") as HTMLSelectElement;
  const labels = Array.from(select.options).map((o) => o.textContent);
  expect(labels).toEqual([
    "Auto (recommended)",
    "Opus 5.6",
    "Sonnet 5.6",
    "Fable 5.2",
    "Haiku 5.5",
    "Custom model ID…",
  ]);
  expect(labels).not.toContain("Default (recommended)");

  // A previously saved "default" value stays visible so the user can see and change it.
  const legacyView = rtl.render(
    <ApprovalModelPicker
      id="approval-model-claude-legacy"
      value="default"
      options={options}
      disabled={false}
      onSelect={() => undefined}
    />,
  );
  const legacySelect = rtl
    .within(legacyView.container)
    .getByLabelText("Approval model") as HTMLSelectElement;
  expect(legacySelect.value).toBe("default");
  expect(Array.from(legacySelect.options).map((o) => o.textContent)).toContain(
    "Default (recommended)",
  );
});
