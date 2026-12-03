import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { AgentMailStatusView, BotId } from "@bokybot/protocol";
import { BotEmailPanel } from "./BotEmailPanel.tsx";
import { EmailAddressesPanel } from "./EmailAddressesPanel.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const BOT = "bot_0123456789abcdefghjkmnpqrs" as BotId;

const CONNECTED: AgentMailStatusView = {
  connected: true,
  status: "connected",
  inboxes: [
    {
      botId: BOT,
      address: "boss@agentmail.to",
      status: "connected",
      createdAt: 1_791_000_000_000,
      updatedAt: 1_791_000_000_000,
    },
  ],
  addresses: [],
  updatedAt: 1_791_000_000_000,
};

function botClient(
  overrides: {
    status?: AgentMailStatusView;
    connect?: (key: string) => void;
    create?: (name: string) => void;
    attach?: (address: string | undefined) => void;
    available?: string[];
    remove?: () => void;
  } = {},
) {
  return {
    agentMailStatus: async () => ({ status: overrides.status ?? CONNECTED }),
    agentMailConnect: async ({ apiKey }: { apiKey: string }) => {
      overrides.connect?.(apiKey);
      return {
        status: {
          connected: true,
          status: "connected" as const,
          inboxes: [],
          addresses: [],
        },
      };
    },
    agentMailInboxCreate: async ({ name }: { botId: BotId; name?: string }) => {
      overrides.create?.(name ?? "");
      return {
        inbox: CONNECTED.inboxes[0] as AgentMailStatusView["inboxes"][number],
      };
    },
    agentMailInboxAttach: async ({
      address,
    }: {
      address?: string | undefined;
    }) => {
      overrides.attach?.(address);
      return {
        inbox: CONNECTED.inboxes[0] as AgentMailStatusView["inboxes"][number],
      };
    },
    agentMailInboxAvailable: async () => ({
      addresses: overrides.available ?? ["bokybot@agentmail.to"],
    }),
    agentMailInboxRemove: async () => {
      overrides.remove?.();
      return { removed: true };
    },
  };
}

test("BE-01: without a key, the section explains AgentMail once and links to its console", () => {
  const q = rtl.render(
    <BotEmailPanel
      botId={BOT}
      botName="Boss"
      client={botClient({
        status: { connected: false, inboxes: [], addresses: [] },
      })}
      initial={{ connected: false, inboxes: [], addresses: [] }}
    />,
  );
  const text = q.container.textContent ?? "";
  expect(text).toContain("3,000 emails a month");
  expect(text).toContain("100 sends a day");
  const link = q.getByRole("link", { name: "Get a free AgentMail key" });
  expect(link.getAttribute("href")).toBe("https://console.agentmail.to");
  expect(q.getByLabelText("AgentMail API key")).toBeDefined();
});

test("BE-01: a pasted key is checked, and the name part prefills from the bot's name", async () => {
  let sent: string | undefined;
  const q = rtl.render(
    <BotEmailPanel
      botId={BOT}
      botName="SysAdmin"
      client={botClient({
        status: { connected: false, inboxes: [], addresses: [] },
        connect: (key) => {
          sent = key;
        },
      })}
      initial={{ connected: false, inboxes: [], addresses: [] }}
    />,
  );
  const key = q.getByLabelText("AgentMail API key");
  await rtl.act(async () => {
    rtl.fireEvent.change(key, { target: { value: "am_test_0123456789" } });
  });
  const connect = q.getByRole("button", { name: "Connect AgentMail" });
  await rtl.act(async () => {
    rtl.fireEvent.click(connect);
  });
  await rtl.waitFor(() => expect(sent).toBe("am_test_0123456789"));
  expect(q.container.textContent).toContain("sysadmin");
  expect(q.container.textContent).toContain("@agentmail.to");
});

test("BE-01: with an address, the section shows it with Copy and a confirmed Remove", async () => {
  let removed = 0;
  const q = rtl.render(
    <BotEmailPanel
      botId={BOT}
      botName="Boss"
      client={botClient({
        remove: () => {
          removed += 1;
        },
      })}
      initial={CONNECTED}
    />,
  );
  expect(q.container.textContent).toContain("boss@agentmail.to");
  expect(q.getByRole("button", { name: "Copy" })).toBeDefined();
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Remove address" }));
  });
  expect(q.container.textContent).toContain(
    "mail sent to boss@agentmail.to bounces",
  );
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Yes, remove it" }));
  });
  await rtl.waitFor(() => expect(removed).toBe(1));
});

test("BE-05: an inbox-scoped key offers its own address with one button", async () => {
  let attached: string | undefined = "not called";
  const q = rtl.render(
    <BotEmailPanel
      botId={BOT}
      botName="Boss"
      client={botClient({
        status: {
          connected: true,
          status: "connected",
          keyScope: { type: "inbox", address: "bokybot@agentmail.to" },
          inboxes: [],
          addresses: [],
        },
        attach: (address) => {
          attached = address;
        },
      })}
      initial={{
        connected: true,
        status: "connected",
        keyScope: { type: "inbox", address: "bokybot@agentmail.to" },
        inboxes: [],
        addresses: [],
      }}
    />,
  );
  expect(q.container.textContent).toContain("This key belongs to");
  expect(q.container.textContent).toContain("bokybot@agentmail.to");
  expect(q.queryByLabelText("Address name")).toBeNull();
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Use it for Boss" }));
  });
  await rtl.waitFor(() => expect(attached).toBeUndefined());
  expect(q.container.textContent).toContain("boss@agentmail.to");
});

test("BE-05: an organization key can use an inbox already made in the console", async () => {
  let attached: string | undefined;
  const q = rtl.render(
    <BotEmailPanel
      botId={BOT}
      botName="Boss"
      client={botClient({
        status: {
          connected: true,
          status: "connected",
          keyScope: { type: "organization" },
          inboxes: [],
          addresses: [],
        },
        available: ["bokybot@agentmail.to"],
        attach: (address) => {
          attached = address;
        },
      })}
      initial={{
        connected: true,
        status: "connected",
        keyScope: { type: "organization" },
        inboxes: [],
        addresses: [],
      }}
    />,
  );
  await rtl.act(async () => {
    rtl.fireEvent.click(
      q.getByRole("button", { name: "Use an inbox you already made" }),
    );
  });
  const pick = await q.findByRole("button", {
    name: "bokybot@agentmail.to",
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(pick);
  });
  await rtl.waitFor(() => expect(attached).toBe("bokybot@agentmail.to"));
});

test("BE-05: removing an inbox key's address says the inbox stays at AgentMail", async () => {
  let removed = 0;
  const q = rtl.render(
    <BotEmailPanel
      botId={BOT}
      botName="Boss"
      client={botClient({
        status: {
          ...CONNECTED,
          keyScope: { type: "inbox", address: "boss@agentmail.to" },
        },
        remove: () => {
          removed += 1;
        },
      })}
      initial={{
        ...CONNECTED,
        keyScope: { type: "inbox", address: "boss@agentmail.to" },
      }}
    />,
  );
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Remove address" }));
  });
  expect(q.container.textContent).toContain("stays at AgentMail");
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Yes, remove it" }));
  });
  await rtl.waitFor(() => expect(removed).toBe(1));
});

test("BE-01: the owner's addresses say a code is needed, and a verified one counts", async () => {
  let code: { id: string; code: string } | undefined;
  const q = rtl.render(
    <EmailAddressesPanel
      client={
        {
          agentMailStatus: async () => ({ status: CONNECTED }),
          agentMailAddressAdd: async () => ({
            address: {
              id: "ema_0123456789abcdefghjkmnpqrs" as never,
              address: "sarel@example.com",
              verified: false,
              createdAt: 1_791_000_000_000,
            },
          }),
          agentMailAddressVerify: async (id: never, value: string) => {
            code = { id, code: value };
            return {
              address: {
                id,
                address: "sarel@example.com",
                verified: true,
                createdAt: 1_791_000_000_000,
                verifiedAt: 1_791_000_000_000,
              },
            };
          },
          agentMailAddressRemove: async () => ({ removed: true }),
        } as never
      }
      initial={{
        ...CONNECTED,
        addresses: [
          {
            id: "ema_0123456789abcdefghjkmnpqrs" as never,
            address: "sarel@example.com",
            verified: false,
            createdAt: 1_791_000_000_000,
          },
        ],
      }}
    />,
  );
  expect(q.container.textContent).toContain("waiting for its code");
  const input = q.getByLabelText("The 6-digit code from its email");
  await rtl.act(async () => {
    rtl.fireEvent.change(input, { target: { value: "123456" } });
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Verify" }));
  });
  expect(code?.code).toBe("123456");
});

test("BE-01: the addresses panel says to give a bot an address first", () => {
  const q = rtl.render(
    <EmailAddressesPanel
      initial={{ connected: true, inboxes: [], addresses: [] }}
      client={
        {
          agentMailStatus: async () => ({
            status: { connected: true, inboxes: [], addresses: [] },
          }),
          agentMailAddressAdd: async () => {
            throw new Error("no");
          },
          agentMailAddressVerify: async () => {
            throw new Error("no");
          },
          agentMailAddressRemove: async () => ({ removed: false }),
        } as never
      }
    />,
  );
  expect(q.container.textContent).toContain("Give a bot an address first");
  expect(
    q.getByRole("button", { name: "Send a code" }).hasAttribute("disabled"),
  ).toBe(true);
});
