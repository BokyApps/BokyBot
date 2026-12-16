import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type {
  AgentMailStatusView,
  BotEmailPurelymailConnectParams,
  BotEmailPurelymailTestParams,
  BotEmailPurelymailUpdateParams,
  BotEmailView,
  BotId,
  SecretHandle,
  VaultItem,
} from "@bokybot/protocol";
import { BotEmailPanel, type BotEmailPanelClient } from "./BotEmailPanel.tsx";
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

const PURELYMAIL_INBOX: BotEmailView = {
  botId: BOT,
  provider: "purelymail",
  address: "boss@yourdomain.com",
  status: "connected",
  protocol: "pop3",
  deleteAfterFetch: true,
  pollIntervalSec: 60,
  smtpHost: "smtp.purelymail.com",
  smtpPort: 465,
  inboundHost: "pop3.purelymail.com",
  inboundPort: 995,
  username: "boss@yourdomain.com",
  lastCheckedAt: 1_791_000_060_000,
  createdAt: 1_791_000_000_000,
  updatedAt: 1_791_000_060_000,
};

function botClient(
  overrides: {
    status?: AgentMailStatusView;
    connect?: (key: string) => void;
    create?: (name: string) => void;
    attach?: (address: string | undefined) => void;
    available?: string[];
    remove?: () => void;
    purelymailTest?: (params: BotEmailPurelymailTestParams) => void;
    purelymailConnect?: (params: BotEmailPurelymailConnectParams) => void;
    purelymailUpdate?: (params: BotEmailPurelymailUpdateParams) => void;
    purelymailRemove?: () => void;
    purelymailSync?: () => {
      ingested?: number;
      fetched?: number;
      deleted?: number;
    };
    vaultItems?: VaultItem[];
  } = {},
) {
  let currentStatus = overrides.status ?? CONNECTED;
  return {
    agentMailStatus: async () => ({ status: currentStatus }),
    agentMailConnect: async ({ apiKey }: { apiKey: string }) => {
      overrides.connect?.(apiKey);
      currentStatus = {
        connected: true,
        status: "connected" as const,
        inboxes: [],
        addresses: [],
      };
      return { status: currentStatus };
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
    botEmailPurelymailTest: async (params: BotEmailPurelymailTestParams) => {
      overrides.purelymailTest?.(params);
      return { ok: true as const, messageCount: 3 };
    },
    botEmailPurelymailConnect: async (
      params: BotEmailPurelymailConnectParams,
    ) => {
      overrides.purelymailConnect?.(params);
      const nextInbox: BotEmailView = {
        ...PURELYMAIL_INBOX,
        address: params.address,
        protocol: params.protocol ?? "pop3",
        deleteAfterFetch:
          params.deleteAfterFetch ?? (params.protocol ?? "pop3") === "pop3",
        pollIntervalSec: params.pollIntervalSec ?? 60,
        smtpHost: params.smtpHost ?? "smtp.purelymail.com",
        smtpPort: params.smtpPort ?? 465,
        inboundHost: params.inboundHost ?? "pop3.purelymail.com",
        inboundPort: params.inboundPort ?? 995,
        username: params.username ?? params.address,
      };
      currentStatus = {
        connected: false,
        inboxes: [nextInbox],
        addresses: [],
      };
      return { inbox: nextInbox };
    },
    botEmailPurelymailUpdate: async (
      params: BotEmailPurelymailUpdateParams,
    ) => {
      overrides.purelymailUpdate?.(params);
      const nextInbox: BotEmailView = {
        ...PURELYMAIL_INBOX,
        ...(params.address ? { address: params.address } : {}),
        ...(params.protocol ? { protocol: params.protocol } : {}),
        ...(params.deleteAfterFetch !== undefined
          ? { deleteAfterFetch: params.deleteAfterFetch }
          : {}),
        ...(params.pollIntervalSec !== undefined
          ? { pollIntervalSec: params.pollIntervalSec }
          : {}),
      };
      currentStatus = {
        connected: false,
        inboxes: [nextInbox],
        addresses: [],
      };
      return { inbox: nextInbox };
    },
    botEmailPurelymailRemove: async () => {
      overrides.purelymailRemove?.();
      currentStatus = { connected: false, inboxes: [], addresses: [] };
      return { removed: true };
    },
    ...(overrides.vaultItems !== undefined
      ? {
          vaultList: async () => ({ items: overrides.vaultItems ?? [] }),
        }
      : {}),
    botEmailPurelymailSync: async () => {
      const counts = overrides.purelymailSync?.() ?? {
        fetched: 1,
        ingested: 1,
        deleted: 1,
      };
      return {
        inbox: PURELYMAIL_INBOX,
        fetched: counts.fetched ?? 0,
        ingested: counts.ingested ?? 0,
        deleted: counts.deleted ?? 0,
      };
    },
  };
}

test("BE-01: without a key, the section explains AgentMail once and links to its console", async () => {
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
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("radio", { name: "AgentMail" }));
  });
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
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("radio", { name: "AgentMail" }));
  });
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

test("Purelymail: default view shows Purelymail setup, POP3/IMAP toggles delete-after-fetch and defaults, test and connect work", async () => {
  let tested: BotEmailPurelymailTestParams | undefined;
  let connected: BotEmailPurelymailConnectParams | undefined;
  const q = rtl.render(
    <BotEmailPanel
      botId={BOT}
      botName="Boss"
      client={botClient({
        status: { connected: false, inboxes: [], addresses: [] },
        purelymailTest: (p) => {
          tested = p;
        },
        purelymailConnect: (p) => {
          connected = p;
        },
      })}
      initial={{ connected: false, inboxes: [], addresses: [] }}
    />,
  );

  const link = q.getByRole("link", { name: "purelymail.com/manage/login" });
  expect(link.getAttribute("href")).toBe("https://purelymail.com/manage/login");

  const pop3Btn = q.getByRole("radio", { name: "POP3 (recommended)" });
  const imapBtn = q.getByRole("radio", { name: "IMAP" });
  expect(pop3Btn.getAttribute("aria-checked")).toBe("true");
  const deleteCheckbox = q.getByRole("checkbox") as HTMLInputElement;
  expect(deleteCheckbox.checked).toBe(true);

  await rtl.act(async () => {
    rtl.fireEvent.click(
      q.getByRole("button", {
        name: "Advanced server settings (SMTP / IMAP / POP3)",
      }),
    );
  });
  expect((q.getByLabelText("Inbound host") as HTMLInputElement).value).toBe(
    "pop3.purelymail.com",
  );
  expect((q.getByLabelText("Inbound port") as HTMLInputElement).value).toBe(
    "995",
  );

  // Switch to IMAP -> updates default deleteAfterFetch=false and host/port=imap.purelymail.com:993
  await rtl.act(async () => {
    rtl.fireEvent.click(imapBtn);
  });
  expect(deleteCheckbox.checked).toBe(false);
  expect((q.getByLabelText("Inbound host") as HTMLInputElement).value).toBe(
    "imap.purelymail.com",
  );
  expect((q.getByLabelText("Inbound port") as HTMLInputElement).value).toBe(
    "993",
  );

  // Switch back to POP3 -> restores defaults.
  await rtl.act(async () => {
    rtl.fireEvent.click(pop3Btn);
  });
  expect(deleteCheckbox.checked).toBe(true);

  await rtl.act(async () => {
    rtl.fireEvent.change(q.getByLabelText("Bot email address"), {
      target: { value: "boss@yourdomain.com" },
    });
    rtl.fireEvent.change(q.getByLabelText("Purelymail app password"), {
      target: { value: "pm-app-pass-1" },
    });
  });

  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Test connection" }));
  });
  await rtl.waitFor(() => expect(tested?.address).toBe("boss@yourdomain.com"));
  expect(q.container.textContent).toContain(
    "Connection succeeded — 3 messages",
  );

  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Save & Connect" }));
  });
  await rtl.waitFor(() =>
    expect(connected?.address).toBe("boss@yourdomain.com"),
  );
  expect(connected?.protocol).toBe("pop3");
  expect(connected?.deleteAfterFetch).toBe(true);
  expect(q.container.textContent).toContain("Purelymail · POP3");
  expect(q.container.textContent).toContain("Deletes after fetch");
});

test("Purelymail: connected card supports Check now, Settings edit without re-typing password, and Remove", async () => {
  let synced = 0;
  let tested: BotEmailPurelymailTestParams | undefined;
  let updated: BotEmailPurelymailUpdateParams | undefined;
  let removed = 0;
  const q = rtl.render(
    <BotEmailPanel
      botId={BOT}
      botName="Boss"
      client={botClient({
        status: {
          connected: false,
          inboxes: [PURELYMAIL_INBOX],
          addresses: [],
        },
        purelymailSync: () => {
          synced += 1;
          return { fetched: 1, ingested: 1, deleted: 1 };
        },
        purelymailTest: (p) => {
          tested = p;
        },
        purelymailUpdate: (p) => {
          updated = p;
        },
        purelymailRemove: () => {
          removed += 1;
        },
      })}
      initial={{ connected: false, inboxes: [PURELYMAIL_INBOX], addresses: [] }}
    />,
  );

  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Check now" }));
  });
  await rtl.waitFor(() => expect(synced).toBe(1));
  expect(q.container.textContent).toContain("Checked — 1 new email.");

  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Settings" }));
  });
  await rtl.act(async () => {
    rtl.fireEvent.change(q.getByLabelText("Check interval"), {
      target: { value: "120" },
    });
    rtl.fireEvent.click(q.getByRole("radio", { name: "IMAP" }));
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Test connection" }));
  });
  await rtl.waitFor(() => expect(tested?.botId).toBe(BOT));
  expect(tested?.password).toBeUndefined();

  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Save changes" }));
  });
  await rtl.waitFor(() => expect(updated?.pollIntervalSec).toBe(120));
  expect(updated?.protocol).toBe("imap");

  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Remove address" }));
  });
  expect(q.container.textContent).toContain("Your Purelymail mailbox");
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Yes, remove it" }));
  });
  await rtl.waitFor(() => expect(removed).toBe(1));
});

test("Purelymail: EmailAddressesPanel enables owner verification when only a Purelymail bot inbox exists", () => {
  const q = rtl.render(
    <EmailAddressesPanel
      initial={{ connected: false, inboxes: [PURELYMAIL_INBOX], addresses: [] }}
      client={
        {
          agentMailStatus: async () => ({
            status: {
              connected: false,
              inboxes: [PURELYMAIL_INBOX],
              addresses: [],
            },
          }),
          agentMailAddressAdd: async () => {
            throw new Error("unused");
          },
          agentMailAddressVerify: async () => {
            throw new Error("unused");
          },
          agentMailAddressRemove: async () => ({ removed: false }),
        } as never
      }
    />,
  );
  expect(q.queryByText("Give a bot an address first")).toBeNull();
  const inputEl = q.getByLabelText("Add your address") as HTMLInputElement;
  expect(inputEl.disabled).toBe(false);
});

test("Purelymail: vault API key picker filters strictly to active purelymail.com keys and keeps manual entry intact", async () => {
  const VAULT_PM = "vlt_4ahwr0pt3cpf48av16vxj62w91" as SecretHandle;
  const VAULT_OTHER = "vlt_m3m5b55ef9ry9vqt6bw6f6g7ts" as SecretHandle;
  const VAULT_REVOKED = "vlt_er8p3sx9sjcykxgh1m69rh79qm" as SecretHandle;
  const VAULT_MAIL_ONLY = "vlt_dmt35zzdy8xahs7w5z6mxn730h" as SecretHandle;

  const vaultItems: VaultItem[] = [
    {
      id: VAULT_PM,
      type: "api_key",
      name: "PurelyMail",
      service: "custom",
      hosts: ["purelymail.com"],
      bots: "all",
      status: "active",
      source: "settings",
      hasUsername: false,
      hasPassword: false,
      hasTotp: false,
      hasNote: false,
      createdAt: 1_791_000_000_000,
      updatedAt: 1_791_000_000_000,
    },
    {
      id: VAULT_OTHER,
      type: "api_key",
      name: "AgentMail",
      service: "agentmail",
      hosts: ["api.agentmail.to"],
      bots: "all",
      status: "active",
      source: "settings",
      hasUsername: false,
      hasPassword: false,
      hasTotp: false,
      hasNote: false,
      createdAt: 1_791_000_000_000,
      updatedAt: 1_791_000_000_000,
    },
    {
      id: VAULT_REVOKED,
      type: "api_key",
      name: "Revoked PurelyMail",
      service: "custom",
      hosts: ["purelymail.com"],
      bots: "all",
      status: "revoked",
      source: "settings",
      hasUsername: false,
      hasPassword: false,
      hasTotp: false,
      hasNote: false,
      createdAt: 1_791_000_000_000,
      updatedAt: 1_791_000_000_000,
    },
    {
      id: VAULT_MAIL_ONLY,
      type: "api_key",
      name: "Purelymail: other@myburgh.rocks",
      service: "purelymail",
      hosts: ["pop3.purelymail.com", "smtp.purelymail.com"],
      bots: [BOT],
      status: "active",
      source: "settings",
      hasUsername: false,
      hasPassword: false,
      hasTotp: false,
      hasNote: false,
      createdAt: 1_791_000_000_000,
      updatedAt: 1_791_000_000_000,
    },
  ];

  let connected: BotEmailPurelymailConnectParams | undefined;
  const q = rtl.render(
    <BotEmailPanel
      botId={BOT}
      botName="Alfred"
      client={botClient({
        status: { connected: false, inboxes: [], addresses: [] },
        vaultItems,
        purelymailConnect: (p) => {
          connected = p;
        },
      })}
      initial={{ connected: false, inboxes: [], addresses: [] }}
    />,
  );

  // Vault picker loads and defaults to "Generate with vault key" with only PurelyMail eligible.
  const select = (await rtl.waitFor(() =>
    q.getByLabelText("Purelymail API key"),
  )) as HTMLSelectElement;
  expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
    "PurelyMail",
  ]);
  expect(q.queryByRole("button", { name: "Test connection" })).toBeNull();

  // Switching to "Paste manually" shows the password field & Test connection button.
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("radio", { name: "Paste manually" }));
  });
  expect(q.getByLabelText("Purelymail app password")).toBeDefined();
  expect(q.getByRole("button", { name: "Test connection" })).toBeDefined();

  // Switch back to vault key, enter address, and click "Generate & Connect".
  await rtl.act(async () => {
    rtl.fireEvent.click(
      q.getByRole("radio", { name: "Generate with vault key" }),
    );
    rtl.fireEvent.change(q.getByLabelText("Bot email address"), {
      target: { value: "alfred@myburgh.rocks" },
    });
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Generate & Connect" }));
  });

  await rtl.waitFor(() =>
    expect(connected?.address).toBe("alfred@myburgh.rocks"),
  );
  expect(connected?.apiKeyVaultItemId).toBe(VAULT_PM);
  expect(connected?.password).toBeUndefined();
  expect(connected?.protocol).toBe("pop3");
  expect(connected?.deleteAfterFetch).toBe(true);
});

test("Purelymail: preserves HubClient prototype `this` binding for vaultList and botEmailPurelymailSync", async () => {
  const VAULT_PM = "vlt_4ahwr0pt3cpf48av16vxj62w91" as SecretHandle;
  const pmItem: VaultItem = {
    id: VAULT_PM,
    type: "api_key",
    name: "PurelyMail",
    service: "custom",
    hosts: ["purelymail.com"],
    bots: "all",
    status: "active",
    source: "settings",
    hasUsername: false,
    hasPassword: false,
    hasTotp: false,
    hasNote: false,
    createdAt: 1_791_000_000_000,
    updatedAt: 1_791_000_000_000,
  };

  let syncCalls = 0;
  class ClassBasedClient {
    #items: VaultItem[];
    #status: AgentMailStatusView;

    constructor(items: VaultItem[], status: AgentMailStatusView) {
      this.#items = items;
      this.#status = status;
    }

    async agentMailStatus() {
      return { status: this.#status };
    }
    async agentMailConnect() {
      return { status: this.#status };
    }
    async agentMailInboxCreate() {
      return { inbox: PURELYMAIL_INBOX };
    }
    async agentMailInboxAttach() {
      return { inbox: PURELYMAIL_INBOX };
    }
    async agentMailInboxAvailable() {
      return { addresses: [] };
    }
    async agentMailInboxRemove() {
      return { removed: true };
    }
    async vaultList() {
      return { items: this.#items };
    }
    async botEmailPurelymailConnect() {
      return { inbox: PURELYMAIL_INBOX };
    }
    async botEmailPurelymailSync() {
      // Accessing private field fails with TypeError if method is detached.
      if (!this.#status) throw new Error("missing this");
      syncCalls += 1;
      return {
        inbox: PURELYMAIL_INBOX,
        fetched: 0,
        ingested: 0,
        deleted: 0,
      };
    }
  }

  const connectClient = new ClassBasedClient([pmItem], {
    connected: false,
    inboxes: [],
    addresses: [],
  });
  const q1 = rtl.render(
    <BotEmailPanel
      botId={BOT}
      botName="Alfred"
      client={connectClient as unknown as BotEmailPanelClient}
      initial={{ connected: false, inboxes: [], addresses: [] }}
    />,
  );
  const select = (await rtl.waitFor(() =>
    q1.getByLabelText("Purelymail API key"),
  )) as HTMLSelectElement;
  expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
    "PurelyMail",
  ]);
  expect(
    q1.getByRole("radio", { name: "Generate with vault key" }),
  ).toBeDefined();
  q1.unmount();

  const connectedStatus: AgentMailStatusView = {
    connected: false,
    inboxes: [PURELYMAIL_INBOX],
    addresses: [],
  };
  const syncClient = new ClassBasedClient([pmItem], connectedStatus);
  const q2 = rtl.render(
    <BotEmailPanel
      botId={BOT}
      botName="Alfred"
      client={syncClient as unknown as BotEmailPanelClient}
      initial={connectedStatus}
    />,
  );
  await rtl.act(async () => {
    rtl.fireEvent.click(q2.getByRole("button", { name: "Check now" }));
  });
  await rtl.waitFor(() => expect(syncCalls).toBe(1));
  expect(q2.container.textContent).toContain("Checked — no new mail.");
});
