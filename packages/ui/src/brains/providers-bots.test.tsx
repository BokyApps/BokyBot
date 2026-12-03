import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Bot, BotId, ProviderView } from "@bokybot/protocol";
import { BotsPanel } from "../bots/BotsPanel.tsx";
import { authApi } from "../settings/auth-api.ts";
import { type ProvidersClient, ProvidersPanel } from "./ProvidersPanel.tsx";

withDom();

const api = authApi({ fetch: () => new Promise<never>(() => {}) });
const never = () => new Promise<never>(() => {});

const provider: ProviderView = {
  id: "prv_0123456789ab" as ProviderView["id"],
  scope: "user",
  kind: "openai-compatible",
  name: "My OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  auth: "api_key",
  models: ["m1", "m2"],
  enabled: true,
  createdAt: 1_791_000_000_000,
  mine: true,
  hasKey: true,
};

const bot: Bot = {
  id: "bot_0123456789ab" as BotId,
  userId: "usr_owner00001" as Bot["userId"],
  name: "Boss",
  avatar: "preset:boss",
  instructions: "Run the household.",
  model: undefined,
  tools: [],
  skills: [],
  allowedDevices: "all",
  visibility: "personal",
  sandbox: { mode: "sandboxed" },
  createdAt: 1_791_000_000_000,
  updatedAt: 1_791_000_000_000,
};

describe("the bot model summary (DF-23)", () => {
  afterEach(() => rtl.cleanup());

  test("the summary has no editable controls and its link opens the bot's single Edit form", async () => {
    const current = {
      ...bot,
      model: { providerId: provider.id, model: "m1" },
      reasoningEffort: "high" as const,
    };
    const client = {
      providerList: async () => ({ providers: [provider] }),
      providerAdd: never,
      providerUpdate: never,
      providerRemove: never,
      providerTest: never,
      providerSubscriptions: never,
      providerSignIn: never,
      providerSignInPoll: never,
      botList: async () => ({ bots: [current] }),
      botCreate: never,
      botUpdate: never,
      botDelete: never,
      skillCuratorStatus: never,
    };
    const view = rtl.render(
      <>
        <ProvidersPanel
          client={client}
          api={api}
          totp={false}
          owner
          initialProviders={[provider]}
          initialBots={[current]}
        />
        <BotsPanel
          client={client}
          api={api}
          owner
          initialBots={[current]}
          initialProviders={[provider]}
        />
      </>,
    );
    const q = rtl.within(view.container);
    const summary = q.getByLabelText("Bot model summary");
    expect(
      summary.querySelector(
        "input, select, textarea, button, [contenteditable]",
      ),
    ).toBeNull();
    expect(summary.textContent).toContain("My OpenRouter");
    expect(summary.textContent).toContain("m1");
    expect(summary.textContent).toContain("high");
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(summary).getByRole("link", { name: "Edit Boss" }),
      );
    });
    const form = q.getByRole("heading", { name: "Edit Boss" }).closest("form");
    expect(form).toBeTruthy();
    expect(form?.parentElement?.contains(document.activeElement)).toBe(true);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Brain" }));
    });
    expect(
      // DF-57: one Brain group holds the brain, its model and its reasoning.
      rtl.within(form as HTMLFormElement).getByRole("group", { name: "Brain" }),
    ).toBeTruthy();
    expect(view.container.querySelectorAll("form")).toHaveLength(1);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    });
    // Repeated visits use the same link and the same editor.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(summary).getByRole("link", { name: "Edit Boss" }),
      );
    });
    expect(q.getByRole("heading", { name: "Edit Boss" })).toBeTruthy();
  });
});

describe("adding a provider from the providers screen (D-07)", () => {
  afterEach(() => rtl.cleanup());

  const client: ProvidersClient = {
    providerList: never,
    providerAdd: never,
    providerUpdate: never,
    providerRemove: never,
    providerTest: never,
    providerSubscriptions: never,
    providerSignIn: never,
    providerSignInPoll: never,
    botList: never,
  };

  /** Whether `a` comes before `b` in the page, as a reader or a screen reader meets them. */
  const before = (a: Node, b: Node) =>
    (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  test("the form opens where its button is, above the bots, with focus in it; Cancel closes it in place", async () => {
    const view = rtl.render(
      <ProvidersPanel
        client={client}
        api={api}
        totp={false}
        owner
        initialProviders={[provider]}
        initialBots={[bot]}
      />,
    );
    const q = rtl.within(view.container);
    const bots = q.getByText("Which model each bot runs on");

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add provider" }));
    });
    const heading = q.getByRole("heading", { name: "Add a provider" });
    // Above the providers and the bots, not under them where nobody scrolls to.
    expect(
      before(heading, q.getByRole("heading", { name: "My OpenRouter" })),
    ).toBe(true);
    expect(before(heading, bots)).toBe(true);
    const form = heading.closest("div.rounded-card");
    expect(form?.parentElement?.contains(document.activeElement)).toBe(true);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    });
    expect(q.queryByRole("heading", { name: "Add a provider" })).toBeNull();
    // Back on the button that opened it, and nothing else on the screen moved.
    const add = q.getByRole("button", { name: "Add provider" });
    expect(document.activeElement).toBe(add);
    expect(before(add, q.getByRole("heading", { name: "My OpenRouter" }))).toBe(
      true,
    );
    expect(q.getByText("Which model each bot runs on")).toBe(bots);
  });
});
