/**
 * External Bot Bridge, Settings → Connectors → External bot apps: the list, the create and
 * edit form with its per-bot allowlist, the one-time Quick setup card, the row actions
 * (enable, test webhook, rotate token or secret, delete) and the step-up retry.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  BotId,
  ErrorCode,
  type ExternalAppId,
  type ExternalAppSummary,
  UserId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { authApi } from "../settings/auth-api.ts";
import {
  curlEventsSnippet,
  curlMessageSnippet,
  type ExternalAppsClient,
  ExternalAppsPanel,
  hubHttpOrigin,
  mcpConfigSnippet,
  webhookTestLine,
} from "./ExternalAppsPanel.tsx";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const T0 = 1_791_000_000_000;
const ORIGIN = "https://hub.example.com";
/** Test fixtures in the token's shape; not credentials. */
const TOKEN = `boky_ext_${"A".repeat(43)}`;
const TOKEN_2 = `boky_ext_${"B".repeat(43)}`;
const SECRET = "S".repeat(43);

const api = authApi({ fetch: async () => new Response("{}", { status: 200 }) });
const reauthApi = authApi({
  fetch: async () =>
    new Response(JSON.stringify({ ok: true }), { status: 200 }),
});

const bot = (id: string, name: string, userId = f.ids.owner): Bot => ({
  ...f.boss,
  id: BotId.parse(id),
  name,
  userId,
  primary: undefined,
});
const alfred = bot("bot_alfred0001", "Alfred");
const chuck = bot("bot_chuck00001", "Chuck");
/** A bot shared with this user by someone else: it can't be linked, so it isn't offered. */
const dana = bot("bot_dana000001", "Dana", UserId.parse("usr_someone001"));

const app = (over: Partial<ExternalAppSummary> = {}): ExternalAppSummary => ({
  id: "ext_hermes01" as ExternalAppId,
  userId: f.ids.owner,
  name: "Hermes",
  slug: "hermes",
  enabled: true,
  botIds: [alfred.id],
  tokenPrefix: "boky_ext_AbCd",
  webhookUrl: "https://hermes.example.com/hook",
  hasWebhookSecret: true,
  allowPrivateWebhook: false,
  pendingOutboxCount: 3,
  createdAt: T0,
  updatedAt: T0,
  lastSeenAt: T0 - 5 * 60_000,
  ...over,
});

const reauthError = () =>
  Object.assign(new Error("reauth"), { code: ErrorCode.ReauthRequired });

function fakeClient(
  start: ExternalAppSummary[] = [],
  over: Partial<ExternalAppsClient> = {},
) {
  let apps = [...start];
  const calls: [string, unknown][] = [];
  const client: ExternalAppsClient = {
    url: "wss://hub.example.com/ws/client",
    user: { ...f.owner, id: f.ids.owner } as ExternalAppsClient["user"],
    botList: (async () => ({ bots: [alfred, chuck, dana] })) as never,
    bridgeList: async () => {
      calls.push(["list", {}]);
      return { apps };
    },
    bridgeCreate: async (input) => {
      calls.push(["create", input]);
      const made = app({
        id: "ext_grokbot1" as ExternalAppId,
        name: input.name,
        slug: input.name.toLowerCase(),
        botIds: input.botIds as BotId[],
        webhookUrl: input.webhookUrl ?? null,
        hasWebhookSecret: input.generateWebhookSecret === true,
        allowPrivateWebhook: input.allowPrivateWebhook === true,
        pendingOutboxCount: 0,
        lastSeenAt: null,
      });
      apps = [...apps, made];
      return {
        app: made,
        token: TOKEN,
        ...(input.generateWebhookSecret ? { webhookSecret: SECRET } : {}),
      };
    },
    bridgeUpdate: async (input) => {
      calls.push(["update", input]);
      const { id, ...rest } = input;
      const before = apps.find((a) => a.id === id);
      if (!before) throw new Error("not found");
      const after = { ...before, ...rest } as ExternalAppSummary;
      apps = apps.map((a) => (a.id === id ? after : a));
      return { app: after };
    },
    bridgeRotateToken: async (id) => {
      calls.push(["rotateToken", id]);
      const a = apps.find((x) => x.id === id) as ExternalAppSummary;
      return { app: { ...a, tokenPrefix: "boky_ext_BBBB" }, token: TOKEN_2 };
    },
    bridgeRotateWebhookSecret: async (id) => {
      calls.push(["rotateWebhookSecret", id]);
      const a = apps.find((x) => x.id === id) as ExternalAppSummary;
      return { app: { ...a, hasWebhookSecret: true }, webhookSecret: SECRET };
    },
    bridgeDelete: async (id) => {
      calls.push(["delete", id]);
      apps = apps.filter((a) => a.id !== id);
      return { ok: true as const };
    },
    bridgeTestWebhook: async (id) => {
      calls.push(["testWebhook", id]);
      return { ok: true, status: 204, latencyMs: 42 };
    },
    ...over,
  };
  return { client, calls };
}

async function renderPanel(
  client: ExternalAppsClient,
  extra: Partial<Parameters<typeof ExternalAppsPanel>[0]> = {},
) {
  const copied: string[] = [];
  const view = rtl.render(
    <ExternalAppsPanel
      client={client}
      api={api}
      totp={false}
      origin={ORIGIN}
      clock={() => T0}
      clipboard={{
        writeText: async (text) => {
          copied.push(text);
        },
      }}
      {...extra}
    />,
  );
  const q = rtl.within(view.container);
  await q.findByRole("button", { name: "Add external app" });
  return { q, view, copied };
}

const click = async (el: HTMLElement) => {
  await rtl.act(async () => {
    rtl.fireEvent.click(el);
  });
};
const type = async (el: HTMLElement, value: string) => {
  await rtl.act(async () => {
    rtl.fireEvent.change(el, { target: { value } });
  });
};

describe("the snippets and lines the panel builds", () => {
  test("the Hub's HTTP origin comes from the client's WebSocket URL", () => {
    expect(hubHttpOrigin("wss://hub.example.com/ws/client", "x")).toBe(
      "https://hub.example.com",
    );
    expect(hubHttpOrigin("ws://127.0.0.1:8080/ws/client", "x")).toBe(
      "http://127.0.0.1:8080",
    );
    expect(hubHttpOrigin(undefined, "https://page.example")).toBe(
      "https://page.example",
    );
    expect(hubHttpOrigin("not a url", "https://page.example")).toBe(
      "https://page.example",
    );
    // A Hub behind a path prefix keeps it, so the snippets reach it through the proxy.
    expect(hubHttpOrigin("wss://proxy.example.com/boky/ws/client", "x")).toBe(
      "https://proxy.example.com/boky",
    );
  });

  test("the MCP config points at the bridge's MCP endpoint with the bearer header", () => {
    const config = JSON.parse(mcpConfigSnippet(ORIGIN, "hermes", TOKEN));
    expect(config).toEqual({
      mcpServers: {
        "bokybot-hermes": {
          type: "http",
          url: "https://hub.example.com/api/bridge/v1/mcp",
          headers: { Authorization: `Bearer ${TOKEN}` },
        },
      },
    });
  });

  test("the curl snippets post to a bot's messages and stream the events", () => {
    const post = curlMessageSnippet(ORIGIN, alfred.id, TOKEN, "Hermes");
    expect(post).toContain(
      `'https://hub.example.com/api/bridge/v1/bots/${alfred.id}/messages'`,
    );
    // Without a bot, the placeholder is left as typed for the person to replace.
    expect(curlMessageSnippet(ORIGIN, undefined, TOKEN, "Hermes")).toContain(
      "/api/bridge/v1/bots/<bot>/messages'",
    );
    expect(post).toContain(`'Authorization: Bearer ${TOKEN}'`);
    expect(post).toContain(`'{"text":"Hello from Hermes","wait":true}'`);
    // A quote in the app's name can't break out of the shell word.
    expect(curlMessageSnippet(ORIGIN, alfred.id, TOKEN, "O'Neil")).toContain(
      `'{"text":"Hello from O'\\''Neil","wait":true}'`,
    );
    expect(curlEventsSnippet(ORIGIN, TOKEN)).toBe(
      `curl -N -H 'Authorization: Bearer ${TOKEN}' 'https://hub.example.com/api/bridge/v1/events'`,
    );
  });

  test("a webhook test reads as status and latency, or the error", () => {
    expect(webhookTestLine({ ok: true, status: 200, latencyMs: 12 })).toBe(
      "Webhook answered HTTP 200 in 12 ms.",
    );
    expect(webhookTestLine({ ok: false, status: 500, latencyMs: 30 })).toBe(
      "Webhook failed (HTTP 500) after 30 ms.",
    );
    expect(
      webhookTestLine({ ok: false, latencyMs: 10_000, error: "timed out" }),
    ).toBe("Webhook failed (timed out) after 10000 ms.");
  });
});

describe("the list", () => {
  test("shows each app's name, slug, status, allowed bots, token prefix, webhook, waiting count and last seen", async () => {
    const { client } = fakeClient([
      app(),
      app({
        id: "ext_script01" as ExternalAppId,
        name: "Nightly script",
        slug: "nightly-script",
        enabled: false,
        botIds: [],
        webhookUrl: null,
        hasWebhookSecret: false,
        pendingOutboxCount: 0,
        lastSeenAt: null,
      }),
    ]);
    const { q } = await renderPanel(client);

    const hermes = q.getByRole("article", { name: "Hermes" });
    const h = rtl.within(hermes);
    expect(h.getByText("hermes")).toBeTruthy();
    expect(h.getByText("Active", { selector: "span" })).toBeTruthy();
    expect(
      (h.getByRole("switch", { name: "Hermes active" }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    const pills = h.getByRole("list", { name: "Bots Hermes can talk to" });
    expect(
      rtl
        .within(pills)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["Alfred"]);
    expect(h.getByText("boky_ext_AbCd…")).toBeTruthy();
    expect(h.getByText("hermes.example.com")).toBeTruthy();
    expect(h.getByText(/signed/)).toBeTruthy();
    expect(h.getByText("3 waiting")).toBeTruthy();
    expect(h.getByText("5 min ago")).toBeTruthy();
    expect(
      h.getByRole("button", { name: "Test webhook of Hermes" }),
    ).toBeTruthy();
    expect(
      h.getByRole("button", { name: "Rotate webhook secret of Hermes" }),
    ).toBeTruthy();

    const script = rtl.within(
      q.getByRole("article", { name: "Nightly script" }),
    );
    expect(script.getByText("Disabled")).toBeTruthy();
    expect(
      script.getByText("No bots yet: edit the app to pick some."),
    ).toBeTruthy();
    expect(script.getByText("None (reads by SSE, inbox or MCP)")).toBeTruthy();
    expect(script.getByText("Never")).toBeTruthy();
    expect(script.queryByText(/waiting/)).toBeNull();
    // Without a webhook there is nothing to test or sign.
    expect(script.queryByRole("button", { name: /Test webhook/ })).toBeNull();
    expect(script.queryByRole("button", { name: /webhook secret/ })).toBeNull();
  });

  test("an empty Hub says so, and a failed read says why", async () => {
    const { client } = fakeClient([]);
    const { q } = await renderPanel(client);
    expect(q.getByText(/No external apps yet/)).toBeTruthy();

    rtl.cleanup();
    const broken = fakeClient([], {
      bridgeList: async () => {
        throw new Error("the Hub is restarting");
      },
    });
    const view = rtl.render(
      <ExternalAppsPanel client={broken.client} api={api} totp={false} />,
    );
    expect(
      (await rtl.within(view.container).findByRole("alert")).textContent,
    ).toBe("the Hub is restarting");
  });
});

describe("creating an app", () => {
  test("only the checked bots are linked, and the one-time setup card shows the token, MCP config and curl snippets", async () => {
    const { client, calls } = fakeClient([]);
    const { q, copied } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Add external app" }));

    const form = rtl.within(q.getByRole("form", { name: "New external app" }));
    // The user's own bots are offered; a bot shared by someone else is not.
    expect(form.getByRole("checkbox", { name: "Alfred" })).toBeTruthy();
    expect(form.getByRole("checkbox", { name: "Chuck" })).toBeTruthy();
    expect(form.queryByRole("checkbox", { name: "Dana" })).toBeNull();
    expect(form.getByText(/use MCP instead/)).toBeTruthy();

    await type(form.getByLabelText("App name"), "GrokBot");
    await click(form.getByRole("checkbox", { name: "Alfred" }));
    await type(
      form.getByLabelText("Outbound webhook URL (optional)"),
      "http://100.64.0.7:9000/hook",
    );
    // A typed webhook URL turns signing on by default.
    const sign = form.getByRole("checkbox", {
      name: "Sign webhooks with a secret (HMAC-SHA256)",
    }) as HTMLInputElement;
    expect(sign.checked).toBe(true);
    await click(
      form.getByRole("checkbox", {
        name: "Allow local / Tailscale webhook URL",
      }),
    );
    await click(form.getByRole("button", { name: "Create app" }));

    expect(calls.filter(([m]) => m === "create")).toEqual([
      [
        "create",
        {
          name: "GrokBot",
          botIds: [alfred.id],
          webhookUrl: "http://100.64.0.7:9000/hook",
          generateWebhookSecret: true,
          allowPrivateWebhook: true,
        },
      ],
    ]);

    const card = rtl.within(
      await q.findByRole("region", { name: "Quick setup for GrokBot" }),
    );
    expect(card.getByText(/Shown once/)).toBeTruthy();
    expect(
      (card.getByLabelText("Bearer token") as HTMLInputElement).value,
    ).toBe(TOKEN);
    const mcp = (card.getByLabelText("MCP config") as HTMLTextAreaElement)
      .value;
    expect(JSON.parse(mcp).mcpServers["bokybot-grokbot"].url).toBe(
      `${ORIGIN}/api/bridge/v1/mcp`,
    );
    const curl = (card.getByLabelText("HTTP quick test") as HTMLTextAreaElement)
      .value;
    expect(curl).toContain(
      `${ORIGIN}/api/bridge/v1/bots/${alfred.id}/messages`,
    );
    expect(card.getByText(/Sends one message to Alfred/)).toBeTruthy();
    expect(
      (card.getByLabelText("SSE events") as HTMLTextAreaElement).value,
    ).toContain(`${ORIGIN}/api/bridge/v1/events`);
    expect(
      (card.getByLabelText("Webhook signing secret") as HTMLInputElement).value,
    ).toBe(SECRET);

    await click(card.getByRole("button", { name: "Copy bearer token" }));
    await click(card.getByRole("button", { name: "Copy mcp config" }));
    expect(copied).toEqual([TOKEN, mcp]);
    expect(card.getAllByText("Copied")).toHaveLength(2);

    // The new app is in the list, and closing the card drops the secrets from the page.
    expect(q.getByRole("article", { name: "GrokBot" })).toBeTruthy();
    await click(card.getByRole("button", { name: "Done, I've saved it" }));
    expect(q.queryByRole("region", { name: /Quick setup/ })).toBeNull();
    expect(q.queryByDisplayValue(TOKEN)).toBeNull();
  });

  test("without a webhook nothing about signing is sent, and a bad URL is refused before the Hub", async () => {
    const { client, calls } = fakeClient([]);
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Add external app" }));
    const form = rtl.within(q.getByRole("form", { name: "New external app" }));

    await click(form.getByRole("button", { name: "Create app" }));
    expect(form.getByRole("alert").textContent).toContain(
      "Give the app a name",
    );

    await type(form.getByLabelText("App name"), "Hermes");
    await type(
      form.getByLabelText("Outbound webhook URL (optional)"),
      "ftp://user:pw@example.com",
    );
    await click(form.getByRole("button", { name: "Create app" }));
    expect(form.getByRole("alert").textContent).toContain(
      "http:// or https://",
    );
    expect(calls.some(([m]) => m === "create")).toBe(false);

    await type(form.getByLabelText("Outbound webhook URL (optional)"), "");
    expect(form.queryByRole("checkbox", { name: /Sign webhooks/ })).toBeNull();
    await click(form.getByRole("checkbox", { name: "Chuck" }));
    await click(form.getByRole("button", { name: "Create app" }));
    expect(calls.filter(([m]) => m === "create")).toEqual([
      ["create", { name: "Hermes", botIds: [chuck.id] }],
    ]);
    const card = rtl.within(
      await q.findByRole("region", { name: "Quick setup for Hermes" }),
    );
    expect(card.queryByLabelText("Webhook signing secret")).toBeNull();
    expect(
      (card.getByLabelText("HTTP quick test") as HTMLTextAreaElement).value,
    ).toContain(`/bots/${chuck.id}/messages`);
  });

  test("a step-up answer asks the person to confirm it's them, then creates the app without retyping", async () => {
    let attempts = 0;
    const base = fakeClient([]);
    const { client } = fakeClient([], {
      bridgeCreate: async (input) => {
        attempts += 1;
        if (attempts === 1) throw reauthError();
        return base.client.bridgeCreate(input);
      },
    });
    const { q } = await renderPanel(client, { api: reauthApi });
    await click(q.getByRole("button", { name: "Add external app" }));
    const form = rtl.within(q.getByRole("form", { name: "New external app" }));
    await type(form.getByLabelText("App name"), "Hermes");
    await click(form.getByRole("checkbox", { name: "Alfred" }));
    await click(form.getByRole("button", { name: "Create app" }));

    const dialog = rtl.within(
      await q.findByRole("dialog", { name: "Confirm it's you" }),
    );
    expect(dialog.getByText(/lasting access to your bots/)).toBeTruthy();
    // The form is still there behind the dialog, with what was typed.
    expect((form.getByLabelText("App name") as HTMLInputElement).value).toBe(
      "Hermes",
    );
    await type(dialog.getByLabelText("Password"), "correct horse battery");
    await click(dialog.getByRole("button", { name: "Confirm" }));

    await q.findByRole("region", { name: "Quick setup for Hermes" });
    expect(attempts).toBe(2);
    expect(q.queryByRole("dialog")).toBeNull();
  });

  test("cancelling the step-up leaves the app uncreated and says why", async () => {
    const { client, calls } = fakeClient([], {
      bridgeCreate: async () => {
        throw reauthError();
      },
    });
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Add external app" }));
    const form = rtl.within(q.getByRole("form", { name: "New external app" }));
    await type(form.getByLabelText("App name"), "Hermes");
    await click(form.getByRole("button", { name: "Create app" }));
    const dialog = rtl.within(
      await q.findByRole("dialog", { name: "Confirm it's you" }),
    );
    await click(dialog.getByRole("button", { name: "Cancel" }));
    expect(q.getByRole("alert").textContent).toContain("confirm it's you");
    expect(calls.some(([m]) => m === "create")).toBe(false);
    expect(q.queryByRole("region", { name: /Quick setup/ })).toBeNull();
    // The form keeps what was typed, ready to try again.
    expect((form.getByLabelText("App name") as HTMLInputElement).value).toBe(
      "Hermes",
    );
  });
});

describe("a row's actions", () => {
  test("Edit sends only what changed: the allowlist and the webhook", async () => {
    const { client, calls } = fakeClient([app()]);
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Edit Hermes" }));
    const form = rtl.within(q.getByRole("form", { name: "Edit Hermes" }));
    const alfredBox = form.getByRole("checkbox", {
      name: "Alfred",
    }) as HTMLInputElement;
    expect(alfredBox.checked).toBe(true);
    // Editing never offers a new signing secret: that is the row's Rotate secret.
    expect(form.queryByRole("checkbox", { name: /Sign webhooks/ })).toBeNull();

    await click(form.getByRole("checkbox", { name: "Chuck" }));
    await click(alfredBox);
    await type(form.getByLabelText("Outbound webhook URL (optional)"), "");
    await click(form.getByRole("button", { name: "Save" }));

    expect(calls.filter(([m]) => m === "update")).toEqual([
      ["update", { id: "ext_hermes01", botIds: [chuck.id], webhookUrl: null }],
    ]);
    const card = rtl.within(q.getByRole("article", { name: "Hermes" }));
    expect(
      rtl
        .within(card.getByRole("list", { name: "Bots Hermes can talk to" }))
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["Chuck"]);
    expect(q.getByRole("status").textContent).toBe("Saved Hermes.");
  });

  test("Save without a change closes the form without calling the Hub", async () => {
    const { client, calls } = fakeClient([app()]);
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Edit Hermes" }));
    await click(q.getByRole("button", { name: "Save" }));
    expect(calls.some(([m]) => m === "update")).toBe(false);
    expect(q.queryByRole("form", { name: "Edit Hermes" })).toBeNull();
  });

  test("the switch turns an app off and on", async () => {
    const { client, calls } = fakeClient([app()]);
    const { q } = await renderPanel(client);
    const toggle = q.getByRole("switch", { name: "Hermes active" });
    await click(toggle);
    expect(calls.filter(([m]) => m === "update")).toEqual([
      ["update", { id: "ext_hermes01", enabled: false }],
    ]);
    const card = rtl.within(q.getByRole("article", { name: "Hermes" }));
    expect(card.getByText("Disabled")).toBeTruthy();
    expect((toggle as HTMLInputElement).checked).toBe(false);
    await click(q.getByRole("switch", { name: "Hermes active" }));
    expect(calls.filter(([m]) => m === "update").at(-1)).toEqual([
      "update",
      { id: "ext_hermes01", enabled: true },
    ]);
  });

  test("Test webhook shows the HTTP status and latency, or the error", async () => {
    let answer = { ok: true, status: 204, latencyMs: 42 } as {
      ok: boolean;
      status?: number;
      latencyMs: number;
      error?: string;
    };
    const { client } = fakeClient([app()], {
      bridgeTestWebhook: async () => answer,
    });
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Test webhook of Hermes" }));
    const card = rtl.within(q.getByRole("article", { name: "Hermes" }));
    expect(card.getByRole("status").textContent).toBe(
      "Webhook answered HTTP 204 in 42 ms.",
    );

    answer = { ok: false, latencyMs: 15, error: "address not allowed" };
    await click(q.getByRole("button", { name: "Test webhook of Hermes" }));
    expect(card.getByRole("status").textContent).toBe(
      "Webhook failed (address not allowed) after 15 ms.",
    );
  });

  test("Rotate token asks first, then shows the new token once", async () => {
    const { client, calls } = fakeClient([app()]);
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Rotate token of Hermes" }));
    expect(q.getByText(/The old one stops working at once/)).toBeTruthy();
    expect(calls.some(([m]) => m === "rotateToken")).toBe(false);
    await click(q.getByRole("button", { name: "Yes, new token" }));

    expect(calls.filter(([m]) => m === "rotateToken")).toEqual([
      ["rotateToken", "ext_hermes01"],
    ]);
    const card = rtl.within(
      q.getByRole("region", { name: "Quick setup for Hermes" }),
    );
    expect(card.getByText("New token for Hermes")).toBeTruthy();
    expect(
      (card.getByLabelText("Bearer token") as HTMLInputElement).value,
    ).toBe(TOKEN_2);
    expect(
      (card.getByLabelText("MCP config") as HTMLTextAreaElement).value,
    ).toContain(`Bearer ${TOKEN_2}`);
    // A token rotation hands back no signing secret.
    expect(card.queryByLabelText("Webhook signing secret")).toBeNull();
    expect(q.getByText("boky_ext_BBBB…")).toBeTruthy();
  });

  test("Rotate secret shows only the new signing secret", async () => {
    const { client, calls } = fakeClient([app()]);
    const { q } = await renderPanel(client);
    await click(
      q.getByRole("button", { name: "Rotate webhook secret of Hermes" }),
    );
    // It asks first: the receiver's signature check breaks at once.
    expect(q.getByText(/Make a new signing secret for Hermes\?/)).toBeTruthy();
    expect(calls.some(([m]) => m === "rotateWebhookSecret")).toBe(false);
    await click(q.getByRole("button", { name: "Yes, new secret" }));
    expect(calls.filter(([m]) => m === "rotateWebhookSecret")).toEqual([
      ["rotateWebhookSecret", "ext_hermes01"],
    ]);
    const card = rtl.within(
      q.getByRole("region", { name: "Quick setup for Hermes" }),
    );
    expect(
      (card.getByLabelText("Webhook signing secret") as HTMLInputElement).value,
    ).toBe(SECRET);
    expect(card.queryByLabelText("Bearer token")).toBeNull();
  });

  test("a step-up on Rotate token retries once after the sign-in", async () => {
    let attempts = 0;
    const { client } = fakeClient([app()], {
      bridgeRotateToken: async () => {
        attempts += 1;
        if (attempts === 1) throw reauthError();
        return { app: app(), token: TOKEN_2 };
      },
    });
    const { q } = await renderPanel(client, { api: reauthApi });
    await click(q.getByRole("button", { name: "Rotate token of Hermes" }));
    await click(q.getByRole("button", { name: "Yes, new token" }));
    const dialog = rtl.within(
      await q.findByRole("dialog", { name: "Confirm it's you" }),
    );
    await type(dialog.getByLabelText("Password"), "correct horse battery");
    await click(dialog.getByRole("button", { name: "Confirm" }));
    await q.findByRole("region", { name: "Quick setup for Hermes" });
    expect(attempts).toBe(2);
  });

  test("Delete asks first, and Keep it keeps the app", async () => {
    const { client, calls } = fakeClient([app()]);
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Delete Hermes" }));
    expect(q.getByText(/Delete Hermes\?/)).toBeTruthy();
    await click(q.getByRole("button", { name: "Keep it" }));
    expect(calls.some(([m]) => m === "delete")).toBe(false);
    expect(q.getByRole("article", { name: "Hermes" })).toBeTruthy();

    await click(q.getByRole("button", { name: "Delete Hermes" }));
    await click(q.getByRole("button", { name: "Yes, delete" }));
    expect(calls.filter(([m]) => m === "delete")).toEqual([
      ["delete", "ext_hermes01"],
    ]);
    expect(q.queryByRole("article", { name: "Hermes" })).toBeNull();
    expect(q.getByRole("status").textContent).toContain(
      "Its threads stay in your chats.",
    );
  });

  test("a NotFound reloads the list", async () => {
    let lists = 0;
    const { client } = fakeClient([app()], {
      bridgeList: async () => {
        lists += 1;
        return { apps: lists === 1 ? [app()] : [] };
      },
      bridgeTestWebhook: async () => {
        throw Object.assign(new Error("no such app"), {
          code: ErrorCode.NotFound,
        });
      },
    });
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Test webhook of Hermes" }));
    expect(q.getByRole("alert").textContent).toBe("no such app");
    expect(lists).toBe(2);
    expect(q.queryByRole("article", { name: "Hermes" })).toBeNull();
  });
});

describe("the review's fixes", () => {
  test("while a Quick setup card is open, nothing can replace its secrets", async () => {
    const { client } = fakeClient([app()]);
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Rotate token of Hermes" }));
    await click(q.getByRole("button", { name: "Yes, new token" }));
    q.getByRole("region", { name: "Quick setup for Hermes" });

    for (const name of [
      "Add external app",
      "Rotate token of Hermes",
      "Rotate webhook secret of Hermes",
    ]) {
      const button = q.getByRole("button", { name }) as HTMLButtonElement;
      expect(`${name}: ${button.disabled}`).toBe(`${name}: true`);
      expect(button.title).toContain("Close the Quick setup card first");
    }
    await click(q.getByRole("button", { name: "Done, I've saved it" }));
    expect(
      (q.getByRole("button", { name: "Add external app" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  test("a linked bot that was archived is unlinked on save, and the form says so", async () => {
    const archived = "bot_gone000001" as typeof alfred.id;
    const { client, calls } = fakeClient([
      app({ botIds: [alfred.id, archived] }),
    ]);
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Edit Hermes" }));
    const form = rtl.within(q.getByRole("form", { name: "Edit Hermes" }));
    expect(form.getByRole("note").textContent).toContain(
      "1 linked bot was archived",
    );
    await click(form.getByRole("checkbox", { name: "Chuck" }));
    await click(form.getByRole("button", { name: "Save" }));
    expect(calls.filter(([m]) => m === "update")).toEqual([
      ["update", { id: "ext_hermes01", botIds: [alfred.id, chuck.id] }],
    ]);
  });

  test("a bot list that can't be read says so, and leaves the allowlist alone", async () => {
    const { client, calls } = fakeClient([app()], {
      botList: (async () => {
        throw new Error("offline");
      }) as never,
    });
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Edit Hermes" }));
    const form = rtl.within(q.getByRole("form", { name: "Edit Hermes" }));
    expect(form.getByRole("alert").textContent).toContain(
      "Your bots couldn't be read",
    );
    expect(form.queryByText(/no bots of your own/)).toBeNull();
    await type(form.getByLabelText("App name"), "Hermes 2");
    await click(form.getByRole("button", { name: "Save" }));
    expect(calls.filter(([m]) => m === "update")).toEqual([
      ["update", { id: "ext_hermes01", name: "Hermes 2" }],
    ]);
  });

  test("a webhook test result goes when the webhook changes", async () => {
    const { client } = fakeClient([app()]);
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Test webhook of Hermes" }));
    expect(q.getByText("Webhook answered HTTP 204 in 42 ms.")).toBeTruthy();
    await click(q.getByRole("button", { name: "Edit Hermes" }));
    await type(
      q.getByLabelText("Outbound webhook URL (optional)"),
      "https://other.example.com/hook",
    );
    await click(q.getByRole("button", { name: "Save" }));
    expect(q.queryByText(/Webhook answered/)).toBeNull();
  });

  test("adding a webhook to an unsigned app points at Rotate secret", async () => {
    const { client } = fakeClient([
      app({ webhookUrl: null, hasWebhookSecret: false }),
    ]);
    const { q } = await renderPanel(client);
    await click(q.getByRole("button", { name: "Edit Hermes" }));
    const form = rtl.within(q.getByRole("form", { name: "Edit Hermes" }));
    expect(form.queryByText(/unsigned/)).toBeNull();
    await type(
      form.getByLabelText("Outbound webhook URL (optional)"),
      "https://hermes.example.com/hook",
    );
    expect(form.getByText(/Webhooks to this app are unsigned/)).toBeTruthy();
  });

  test("turning an app off explains the step-up as a change, not as giving access", async () => {
    const { client } = fakeClient([app()], {
      bridgeUpdate: async () => {
        throw reauthError();
      },
    });
    const { q } = await renderPanel(client);
    await click(q.getByRole("switch", { name: "Hermes active" }));
    const dialog = rtl.within(
      await q.findByRole("dialog", { name: "Confirm it's you" }),
    );
    expect(dialog.getByText(/Turning an external app off/)).toBeTruthy();
  });
});
