import { afterEach, expect, jest, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Bot,
  type ComposioStatusView,
  type ComposioToolkitView,
  type ConnectorCatalogueEntry,
  type ConnectorConnectParams,
  type ConnectorId,
  type ConnectorView,
  ErrorCode,
  type McpCatalogueEntry,
  type McpConnectorView,
  RpcError,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { ConnectorsSection } from "./ConnectorsPanel.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const CATALOGUE: ConnectorCatalogueEntry[] = [
  {
    kind: "email",
    name: "Email account",
    icon: "✉️",
    blurb: "Search, read and send mail.",
    providers: [
      {
        id: "gmail",
        name: "Gmail",
        domains: ["gmail.com"],
        help: "Make an app password at myaccount.google.com/apppasswords (needs 2-Step Verification).",
        helpUrl: "https://myaccount.google.com/apppasswords",
      },
      {
        id: "outlook",
        name: "Outlook",
        domains: ["outlook.com"],
        unavailable: "Outlook needs Microsoft sign-in, coming later.",
      },
    ],
  },
  {
    kind: "calendar",
    name: "Calendar feed",
    icon: "📅",
    blurb: "Read-only events from a secret iCal link.",
    help: "Google: Calendar settings → “Secret address in iCal format”.",
  },
];

const CONNECTED: ConnectorView = {
  id: "con_0123456789abcdefghjkmnpqrs" as ConnectorId,
  kind: "email",
  account: "alex@gmail.com",
  label: "Gmail",
  status: "connected",
  detail: "imap.gmail.com · smtp.gmail.com",
  createdAt: 1_791_000_000_000,
  updatedAt: 1_791_000_000_000,
};

function client(
  overrides: {
    connect?: (
      input: ConnectorConnectParams,
    ) => Promise<{ connector: ConnectorView }>;
    disconnect?: () => Promise<{ removed: boolean }>;
    list?: () => Promise<{
      connectors: ConnectorView[];
      catalogue: ConnectorCatalogueEntry[];
    }>;
  } = {},
) {
  return {
    connectorList:
      overrides.list ??
      (async () => ({ connectors: [], catalogue: CATALOGUE })),
    connectorConnect:
      overrides.connect ?? (async () => ({ connector: CONNECTED })),
    connectorDisconnect:
      overrides.disconnect ?? (async () => ({ removed: true })),
    connectorTest: async () => ({ connector: CONNECTED }),
    // CN-09: old tests don't exercise Composio; the tile stays on its reading line, and
    // the Composio tests pass `initialComposio` instead.
    composioStatus: () => new Promise<never>(() => {}),
    composioConnect: async () => ({
      status: { connected: true, links: [] },
    }),
    composioDisconnect: async () => ({ removed: true }),
    composioToolkits: async () => ({ toolkits: [] }),
    composioLink: async () => ({
      url: "https://app.composio.dev/link/lt_test",
      link: { toolkit: "gmail", name: "Gmail", status: "pending" as const },
    }),
    composioUnlink: async () => ({ removed: true }),
    composioRisk: async () => ({
      tool: {
        slug: "GMAIL_FETCH_EMAILS",
        name: "Fetch emails",
        risk: "read" as const,
      },
    }),
    // CN-01a: these tests exercise the phase-1 and Composio tiles; the MCP section stays on
    // its reading line unless a test passes `initialMcp`.
    mcpServerList: () => new Promise<never>(() => {}),
    mcpServerAdd: () => new Promise<never>(() => {}),
    mcpServerSignIn: () => new Promise<never>(() => {}),
    mcpServerRefresh: () => new Promise<never>(() => {}),
    mcpServerRemove: () => new Promise<never>(() => {}),
    mcpServerRisk: () => new Promise<never>(() => {}),
  };
}

test("CN-04a: Settings → Connectors is a tile per catalogue entry, with the calendar's help one click away", () => {
  const q = rtl.render(
    <ConnectorsSection
      client={client()}
      initial={{ connectors: [], catalogue: CATALOGUE }}
    />,
  );
  const html = q.container.innerHTML;
  expect(html).toContain("Email account");
  expect(html).toContain("Calendar feed");
  expect(html).toContain("Search, read and send mail.");
  expect(html).toContain("How connectors work (Wiki)");
});

test("CN-04a: a hostile catalogue can't make a javascript: help link", () => {
  const hostile: ConnectorCatalogueEntry[] = [
    {
      ...(CATALOGUE[0] as ConnectorCatalogueEntry),
      providers: [
        {
          id: "gmail",
          name: "Gmail",
          domains: ["gmail.com"],
          help: "Make an app password.",
          helpUrl: "javascript:alert(1)",
        },
      ],
    },
  ];
  const q = rtl.render(
    <ConnectorsSection
      client={client()}
      initial={{ connectors: [], catalogue: hostile }}
      initialForm="email"
      initialEmail="alex@gmail.com"
    />,
  );
  expect(q.container.innerHTML).not.toContain("javascript:");
});

test("CN-04a: typing a Gmail address shows where to make an app password, and connecting sends only the address and the password", async () => {
  let sent: ConnectorConnectParams | undefined;
  const c = client({
    connect: async (input) => {
      sent = input;
      return { connector: CONNECTED };
    },
  });
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
    />,
  );
  const emailTile = q.getByRole("article", { name: "Email account" });
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(emailTile).getByRole("button", { name: "Connect" }),
    );
  });
  const address = rtl.within(emailTile).getByLabelText("Email address");
  const password = rtl.within(emailTile).getByLabelText("App password");
  await rtl.act(async () => {
    rtl.fireEvent.change(address, { target: { value: "alex@gmail.com" } });
    rtl.fireEvent.change(password, {
      target: { value: "abcd efgh ijkl mnop" },
    });
  });
  expect(emailTile.textContent).toContain("Make an app password");
  expect(emailTile.textContent).toContain("myaccount.google.com/apppasswords");
  await rtl.act(async () => {
    rtl.fireEvent.submit(emailTile.querySelector("form") as HTMLFormElement);
  });
  await rtl.waitFor(() => {
    expect(sent).toBeDefined();
  });
  expect(sent).toEqual({
    kind: "email",
    email: "alex@gmail.com",
    appPassword: "abcd efgh ijkl mnop",
  });
  expect(emailTile.textContent).toContain("alex@gmail.com");
  expect(emailTile.textContent).toContain("Disconnect");
});

test("CN-04a: an Outlook address says Microsoft sign-in is needed and never asks for a password that can't work", async () => {
  const q = rtl.render(
    <ConnectorsSection
      client={client()}
      initial={{ connectors: [], catalogue: CATALOGUE }}
    />,
  );
  const tile = q.getByRole("article", { name: "Email account" });
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", { name: "Connect" }),
    );
  });
  await rtl.act(async () => {
    rtl.fireEvent.change(rtl.within(tile).getByLabelText("Email address"), {
      target: { value: "alex@outlook.com" },
    });
  });
  expect(tile.textContent).toContain("Outlook needs Microsoft sign-in");
  expect(
    (
      rtl
        .within(tile)
        .getByRole("button", { name: "Connect" }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
});

test("CN-04a: an inference failure opens the server settings disclosure, with the Hub's plain-words reason", async () => {
  const c = client({
    connect: async () => {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "The Hub couldn't work out this mailbox's servers. Open “Server settings” and type them.",
        { needsAdvanced: true },
      );
    },
  });
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
    />,
  );
  const tile = q.getByRole("article", { name: "Email account" });
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", { name: "Connect" }),
    );
  });
  await rtl.act(async () => {
    rtl.fireEvent.change(rtl.within(tile).getByLabelText("Email address"), {
      target: { value: "sarel@small.example" },
    });
    rtl.fireEvent.change(rtl.within(tile).getByLabelText("App password"), {
      target: { value: "abcd efgh ijkl mnop" },
    });
  });
  await rtl.act(async () => {
    rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
  });
  await rtl.waitFor(() => {
    expect(tile.textContent).toContain("couldn't work out");
  });
  expect(tile.textContent).toContain("IMAP server");
  expect(tile.textContent).toContain("SMTP server");
});

test("CN-04a: a connected tile shows the account, and Disconnect asks once before removing it", async () => {
  let disconnected = false;
  const c = client({
    list: async () => ({ connectors: [CONNECTED], catalogue: CATALOGUE }),
    disconnect: async () => {
      disconnected = true;
      return { removed: true };
    },
  });
  const q = rtl.render(<ConnectorsSection client={c} />);
  const tile = await q.findByRole("article", { name: "Email account" });
  expect(tile.textContent).toContain("alex@gmail.com");
  expect(tile.textContent).toContain("imap.gmail.com");
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", { name: "Disconnect" }),
    );
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", { name: "Yes, disconnect" }),
    );
  });
  await rtl.waitFor(() => {
    expect(disconnected).toBe(true);
  });
  expect(tile.textContent).toContain("Connect");
  expect(tile.textContent).not.toContain("alex@gmail.com");
});

// ── CN-09: the optional Composio tile ────────────────────────────────────────────────

const COMPOSIO_OFF: ComposioStatusView = { connected: false, links: [] };
const COMPOSIO_ON: ComposioStatusView = {
  connected: true,
  status: "connected",
  links: [
    {
      toolkit: "gmail",
      name: "Gmail",
      status: "connected",
      connectedAt: 1_791_000_000_000,
      tools: [
        {
          slug: "GMAIL_FETCH_EMAILS",
          name: "Fetch emails",
          risk: "read",
        },
        {
          slug: "GMAIL_SEND_EMAIL",
          name: "Send email",
          risk: "write",
        },
      ],
    },
  ],
};
const GMAIL_TOOLKIT: ComposioToolkitView = {
  slug: "gmail",
  name: "Gmail",
  description: "Google's email service.",
};

test("CN-09: the Composio tile says Optional and explains the third-party trade-off before Connect", () => {
  const q = rtl.render(
    <ConnectorsSection
      client={client()}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialComposio={COMPOSIO_OFF}
    />,
  );
  const tile = q.getByRole("article", {
    name: "Lots of apps (via Composio)",
  });
  expect(tile.textContent).toContain("Optional");
  expect(tile.textContent).toContain("Composio, a third-party service");
  expect(tile.textContent).toContain("sees what your bots fetch");
  expect(tile.textContent).toContain("10,000 tool calls a month");
  expect(
    rtl.within(tile).getByRole("button", { name: "Connect" }),
  ).toBeTruthy();
});

test("CN-09: connecting sends the key once and shows the connected state", async () => {
  let sent: string | undefined;
  const c = {
    ...client(),
    composioConnect: async (input: { apiKey: string }) => {
      sent = input.apiKey;
      return {
        status: { connected: true, status: "connected" as const, links: [] },
      };
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialComposio={COMPOSIO_OFF}
    />,
  );
  const tile = q.getByRole("article", {
    name: "Lots of apps (via Composio)",
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", { name: "Connect" }),
    );
  });
  const openDashboard = rtl.within(tile).getByRole("link", {
    name: "Open Dashboard",
  });
  expect(openDashboard.getAttribute("href")).toBe(
    "https://dashboard.composio.dev/",
  );
  const openPlatform = rtl.within(tile).getByRole("link", {
    name: "Open Platform",
  });
  expect(openPlatform.getAttribute("href")).toBe(
    "https://platform.composio.dev/",
  );
  expect(tile.textContent).toContain("dashboard.composio.dev");
  expect(tile.textContent).toContain("Sessions & API Key");
  expect(tile.textContent).toContain("ck_…");
  expect(tile.textContent).toContain("platform.composio.dev");
  expect(tile.textContent).toContain("Project API key");
  expect(tile.textContent).toContain("ak_…");
  expect(tile.textContent).toContain("uak_…");
  expect(tile.textContent).toContain("oak_…");
  await rtl.act(async () => {
    rtl.fireEvent.change(rtl.within(tile).getByLabelText("Composio API key"), {
      target: { value: "  ck_test_0123456789abcdef\n " },
    });
  });
  await rtl.act(async () => {
    rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
  });
  await rtl.waitFor(() => {
    expect(tile.textContent).toContain("Connected · Developer API");
  });
  expect(sent).toBe("ck_test_0123456789abcdef");
});

test("CN-09: consumer mode shows approval preset, active non-popular apps, popular apps grid, and collapsed Advanced tools", async () => {
  let refreshed = false;
  let toggledRisk: { tool: string; risk: "read" | "write" } | undefined;
  let changedPreset: string | undefined;
  const consumerStatus: ComposioStatusView = {
    connected: true,
    mode: "consumer",
    approvalPreset: "reads_auto",
    status: "connected",
    links: [
      {
        toolkit: "composio_mcp",
        name: "Composio Connect",
        status: "connected",
        connectedAt: 1_791_000_000_000,
        tools: [
          {
            slug: "COMPOSIO_SEARCH_TOOLS",
            name: "Search Composio Tools",
            risk: "read",
            recommended: true,
          },
          {
            slug: "COMPOSIO_GET_TOOL_SCHEMAS",
            name: "Get Tool Schemas",
            risk: "read",
            recommended: true,
          },
          {
            slug: "COMPOSIO_MULTI_EXECUTE_TOOL",
            name: "Multi Execute Composio Tools",
            risk: "write",
            recommended: true,
          },
          {
            slug: "COMPOSIO_MANAGE_CONNECTIONS",
            name: "Manage Connections",
            risk: "write",
            recommended: true,
          },
          {
            slug: "COMPOSIO_REMOTE_BASH_TOOL",
            name: "Run bash commands",
            risk: "write",
            recommended: false,
          },
        ],
      },
      {
        toolkit: "googlephotos",
        name: "Google Photos",
        status: "connected",
        connectedAt: 1_791_000_000_000,
        tools: [],
      },
    ],
  };
  const c = {
    ...client(),
    composioStatus: async (refresh?: boolean) => {
      if (refresh) refreshed = true;
      return { status: consumerStatus };
    },
    composioPreset: async (preset: "reads_auto" | "ask_all") => {
      changedPreset = preset;
      return { status: { ...consumerStatus, approvalPreset: preset } };
    },
    composioRisk: async (input: { tool: string; risk: "read" | "write" }) => {
      toggledRisk = input;
      return {
        tool: {
          slug: input.tool,
          name: "Search Composio Tools",
          risk: input.risk,
          recommended: true,
        },
      };
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialComposio={consumerStatus}
    />,
  );
  const tile = q.getByRole("article", {
    name: "Lots of apps (via Composio)",
  });
  expect(tile.textContent).toContain("Connected · Consumer MCP");
  expect(tile.textContent).toContain("Google Photos");
  expect(tile.textContent).toContain("Active");
  expect(tile.textContent).toContain("Gmail");
  expect(
    rtl.within(tile).getByRole("button", { name: "Connect Gmail" }),
  ).toBeTruthy();
  expect(
    rtl.within(tile).getByRole("button", { name: "Unlink Google Photos" }),
  ).toBeTruthy();

  // Advanced tools disclosure is collapsed by default.
  const details = tile.querySelector("details") as HTMLDetailsElement;
  expect(details).toBeTruthy();
  expect(details.open).toBe(false);
  expect(details.textContent).toContain(
    "Advanced tools & permissions · 4 of 5 core tools enabled by default",
  );

  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", { name: "Refresh" }),
    );
  });
  expect(refreshed).toBe(true);

  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", { name: "Ask before everything" }),
    );
  });
  expect(changedPreset).toBe("ask_all");
  expect(tile.textContent).toContain(
    "Every Composio action asks for your approval first.",
  );

  // Switch back to reads_auto and toggle a tool checkbox inside Advanced.
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", {
        name: "Reads automatic, writes ask first",
      }),
    );
  });
  const checkboxes = rtl.within(tile).getAllByRole("checkbox");
  expect(checkboxes.length).toBeGreaterThanOrEqual(1);
  await rtl.act(async () => {
    rtl.fireEvent.click(checkboxes[0] as HTMLElement);
  });
  expect(toggledRisk).toEqual({
    tool: "COMPOSIO_SEARCH_TOOLS",
    risk: "write",
  });
});

test("CN-09: Enable all and personal bot toggles enable only the 4 core tools in Consumer mode and disable cleans all composio_* tools", async () => {
  const updated: { botId: string; tools: string[] }[] = [];
  let personalA: Bot = {
    ...f.boss,
    id: "bot_persA001" as Bot["id"],
    userId: "usr_owner001" as Bot["userId"],
    name: "Alpha",
    tools: ["web_search"],
    skills: [],
    visibility: "personal",
  };
  let personalB: Bot = {
    ...f.boss,
    id: "bot_persB001" as Bot["id"],
    userId: "usr_owner001" as Bot["userId"],
    name: "Beta",
    tools: ["composio_composio_remote_bash_tool", "web_search"],
    skills: [],
    visibility: "personal",
  };
  const sharedBot: Bot = {
    ...f.boss,
    id: "bot_shared01" as Bot["id"],
    userId: "usr_owner001" as Bot["userId"],
    name: "SharedBot",
    tools: [],
    skills: [],
    visibility: "shared",
  };
  const consumerStatus: ComposioStatusView = {
    connected: true,
    mode: "consumer",
    approvalPreset: "reads_auto",
    status: "connected",
    links: [
      {
        toolkit: "composio_mcp",
        name: "Composio Connect",
        status: "connected",
        tools: [
          {
            slug: "COMPOSIO_SEARCH_TOOLS",
            name: "Search Composio Tools",
            risk: "read",
            recommended: true,
          },
          {
            slug: "COMPOSIO_GET_TOOL_SCHEMAS",
            name: "Get Tool Schemas",
            risk: "read",
            recommended: true,
          },
          {
            slug: "COMPOSIO_MULTI_EXECUTE_TOOL",
            name: "Multi Execute Composio Tools",
            risk: "write",
            recommended: true,
          },
          {
            slug: "COMPOSIO_MANAGE_CONNECTIONS",
            name: "Manage Connections",
            risk: "write",
            recommended: true,
          },
          {
            slug: "COMPOSIO_REMOTE_BASH_TOOL",
            name: "Run bash commands",
            risk: "write",
            recommended: false,
          },
        ],
      },
    ],
  };
  const c = {
    ...client(),
    botList: async () => ({ bots: [personalA, personalB, sharedBot] }),
    botUpdate: async (params: { botId: string; tools?: string[] }) => {
      const tools = params.tools ?? [];
      updated.push({ botId: params.botId, tools });
      if (params.botId === personalA.id) personalA = { ...personalA, tools };
      if (params.botId === personalB.id) personalB = { ...personalB, tools };
      return {
        bot: params.botId === personalA.id ? personalA : personalB,
      };
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialComposio={consumerStatus}
    />,
  );
  const tile = q.getByRole("article", {
    name: "Lots of apps (via Composio)",
  });
  const alphaBtn = await rtl.within(tile).findByRole("button", {
    name: "Alpha",
  });
  expect(
    rtl.within(tile).queryByRole("button", { name: "SharedBot" }),
  ).toBeNull();
  expect(alphaBtn.getAttribute("aria-pressed")).toBe("false");

  // Click Alpha -> adds only the 4 recommended core tools.
  await rtl.act(async () => {
    rtl.fireEvent.click(alphaBtn);
  });
  await rtl.waitFor(() => {
    expect(updated[0]).toEqual({
      botId: "bot_persA001",
      tools: [
        "web_search",
        "composio_composio_search_tools",
        "composio_composio_get_tool_schemas",
        "composio_composio_multi_execute_tool",
        "composio_composio_manage_connections",
      ],
    });
  });

  // Both personal bots now have composio_* tools -> button switches to Disable all.
  const disableAll = rtl.within(tile).getByRole("button", {
    name: "Disable all",
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(disableAll);
  });
  await rtl.waitFor(() => {
    expect(personalA.tools).toEqual(["web_search"]);
    expect(personalB.tools).toEqual(["web_search"]);
  });
});

test("CN-09: whitespace-only API key shows an error without calling composioConnect", async () => {
  let called = false;
  const c = {
    ...client(),
    composioConnect: async () => {
      called = true;
      return {
        status: { connected: true, status: "connected" as const, links: [] },
      };
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialComposio={COMPOSIO_OFF}
    />,
  );
  const tile = q.getByRole("article", {
    name: "Lots of apps (via Composio)",
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", { name: "Connect" }),
    );
  });
  await rtl.act(async () => {
    rtl.fireEvent.change(rtl.within(tile).getByLabelText("Composio API key"), {
      target: { value: "   \t  " },
    });
  });
  await rtl.act(async () => {
    rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
  });
  expect(called).toBe(false);
  expect(tile.textContent).toContain("Project API key");
  expect(rtl.within(tile).getByRole("alert").textContent).toContain(
    "Project API key",
  );
});

test("CN-09: searching Composio and pressing Connect opens Composio sign-in in a new tab and shows fallback link", async () => {
  let searched: string | undefined;
  let linked: string | undefined;
  const capture = captureOpened();
  const c = {
    ...client(),
    composioToolkits: async (query: string) => {
      searched = query;
      return { toolkits: [GMAIL_TOOLKIT] };
    },
    composioLink: async (toolkit: string) => {
      linked = toolkit;
      return {
        url: "https://app.composio.dev/link/lt_test",
        link: {
          toolkit: "gmail",
          name: "Gmail",
          status: "pending" as const,
        },
      };
    },
  };
  try {
    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialComposio={{ ...COMPOSIO_ON, links: [] }}
      />,
    );
    const tile = q.getByRole("article", {
      name: "Lots of apps (via Composio)",
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(rtl.within(tile).getByLabelText("Search apps"), {
        target: { value: "gmail" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
    });
    await rtl.waitFor(() => {
      expect(searched).toBe("gmail");
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile).getByRole("button", { name: "Connect Gmail" }),
      );
    });
    await rtl.waitFor(() => {
      expect(tile.textContent).toContain("Open sign-in link");
    });
    expect(linked).toBe("gmail");
    expect(capture.opened).toEqual(["https://app.composio.dev/link/lt_test"]);
    const anchor = rtl.within(tile).getByRole("link", {
      name: "Open sign-in link",
    });
    expect(anchor.getAttribute("href")).toBe(
      "https://app.composio.dev/link/lt_test",
    );
    expect(anchor.getAttribute("target")).toBe("_blank");
  } finally {
    capture.restore();
  }
});

test("CN-09: linking with connect.composio.dev opens tab and renders sign-in link cleanly", async () => {
  const capture = captureOpened();
  const c = {
    ...client(),
    composioToolkits: async () => ({ toolkits: [GMAIL_TOOLKIT] }),
    composioLink: async () => ({
      url: "https://connect.composio.dev/link/lt_test",
      link: {
        toolkit: "gmail",
        name: "Gmail",
        status: "pending" as const,
      },
    }),
  };
  try {
    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialComposio={{ ...COMPOSIO_ON, links: [] }}
      />,
    );
    const tile = q.getByRole("article", {
      name: "Lots of apps (via Composio)",
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile).getByRole("button", { name: "Connect Gmail" }),
      );
    });
    await rtl.waitFor(() => {
      expect(tile.textContent).toContain("Open sign-in link");
    });
    expect(capture.opened).toEqual([
      "https://connect.composio.dev/link/lt_test",
    ]);
    const anchor = rtl.within(tile).getByRole("link", {
      name: "Open sign-in link",
    });
    expect(anchor.getAttribute("href")).toBe(
      "https://connect.composio.dev/link/lt_test",
    );
  } finally {
    capture.restore();
  }
});

test("CN-09: a linked app is listed with Unlink, and unlink asks once", async () => {
  let unlinked: string | undefined;
  const c = {
    ...client(),
    composioUnlink: async (toolkit: string) => {
      unlinked = toolkit;
      return { removed: true };
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialComposio={COMPOSIO_ON}
    />,
  );
  const tile = q.getByRole("article", {
    name: "Lots of apps (via Composio)",
  });
  expect(tile.textContent).toContain("Gmail");
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", { name: "Unlink Gmail" }),
    );
  });
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", { name: "Yes, unlink" }),
    );
  });
  await rtl.waitFor(() => {
    expect(
      rtl.within(tile).getByRole("button", { name: "Connect Gmail" }),
    ).toBeTruthy();
  });
  expect(unlinked).toBe("gmail");
});

test("CN-09: the owner can mark one tool read inside Advanced tools, and the tile says so", async () => {
  let asked: { tool: string; risk: string } | undefined;
  const c = {
    ...client(),
    composioRisk: async (input: { tool: string; risk: string }) => {
      asked = input;
      return {
        tool: { slug: input.tool, name: "Send email", risk: "read" as const },
      };
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialComposio={COMPOSIO_ON}
    />,
  );
  const tile = q.getByRole("article", {
    name: "Lots of apps (via Composio)",
  });
  const boxes = rtl.within(tile).getAllByRole("checkbox");
  expect(boxes).toHaveLength(2);
  await rtl.act(async () => {
    rtl.fireEvent.click(boxes[1] as HTMLElement);
  });
  await rtl.waitFor(() => {
    expect(tile.textContent).toContain("Reads without asking");
  });
  expect(asked).toEqual({ tool: "GMAIL_SEND_EMAIL", risk: "read" });
});

const MCP_CATALOGUE: McpCatalogueEntry[] = [
  {
    id: "bokydo",
    name: "BokyDo",
    icon: "✅",
    blurb: "Your BokyDo tasks from chat.",
    addressLabel: "BokyDo address",
    addressHint: "https://todo.example.com",
    tokenLabel: "Personal access token",
    tokenHint: "BokyDo → Settings → API & MCP → Create token.",
    tokenRequired: true,
    signIn: true,
  },
  {
    id: "custom",
    name: "Add an MCP server by address",
    icon: "🔌",
    blurb: "Connect any MCP server that speaks Streamable HTTP.",
    addressLabel: "Server address",
    addressHint: "https://mcp.example.com",
    tokenLabel: "Token (optional)",
    tokenRequired: false,
    signIn: true,
  },
];

const BOKYDO_SERVER: McpConnectorView = {
  id: "con_0123456789abcdefghjkmnpqrv" as ConnectorId,
  catalogueId: "bokydo",
  name: "BokyDo",
  address: "https://todo.example.com/mcp",
  toolCount: 2,
  status: "connected",
  tools: [
    { name: "mcp_bokydo_search_tasks", title: "Search tasks", risk: "read" },
    { name: "mcp_bokydo_add_task", title: "Add a task", risk: "write" },
  ],
  createdAt: 1_791_000_000_000,
  updatedAt: 1_791_000_000_000,
};

test("CN-03: a connected BokyDo tile shows its address and tool count, and a write can be marked read", async () => {
  let changed: { id: string; tool: string; risk: string } | undefined;
  const c = {
    ...client(),
    mcpServerRisk: async (input: {
      id: ConnectorId;
      tool: string;
      risk: "read" | "write";
    }) => {
      changed = input;
      return {
        tool: {
          name: "mcp_bokydo_add_task",
          title: "Add a task",
          risk: "read" as const,
        },
      };
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialMcp={{ catalogue: MCP_CATALOGUE, servers: [BOKYDO_SERVER] }}
    />,
  );
  const tile = q.getByRole("article", { name: "BokyDo" });
  expect(tile.textContent).toContain("https://todo.example.com/mcp");
  expect(tile.textContent).toContain("2 tools");
  expect(tile.textContent).toContain("Refresh tools");
  expect(tile.textContent).toContain("Disconnect");
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByText("What each of the 2 tools may do"),
    );
  });
  const boxes = tile.querySelectorAll("input[type=checkbox]");
  expect(boxes).toHaveLength(2);
  await rtl.act(async () => {
    rtl.fireEvent.click(boxes[1] as HTMLInputElement);
  });
  await rtl.waitFor(() => {
    expect(changed).toEqual({
      id: BOKYDO_SERVER.id,
      tool: "mcp_bokydo_add_task",
      risk: "read",
    });
  });
});

test("CN-01a: Add an MCP server by address sends only what was typed", async () => {
  let added: { catalogue: string; address: string; token?: string } | undefined;
  const c = {
    ...client(),
    mcpServerAdd: async (input: {
      catalogue: "bokydo" | "custom";
      address: string;
      token?: string;
    }) => {
      added = input;
      return {
        server: {
          ...BOKYDO_SERVER,
          catalogueId: "custom" as const,
          name: "mcp.example.com",
          address: "https://mcp.example.com/mcp",
        },
      };
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialMcp={{ catalogue: MCP_CATALOGUE, servers: [] }}
      initialMcpForm="custom"
    />,
  );
  const tile = q.getByRole("article", {
    name: "Add an MCP server by address",
  });
  await rtl.act(async () => {
    rtl.fireEvent.change(rtl.within(tile).getByLabelText("Server address"), {
      target: { value: "https://mcp.example.com" },
    });
  });
  await rtl.act(async () => {
    rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
  });
  await rtl.waitFor(() => {
    expect(added).toEqual({
      catalogue: "custom",
      address: "https://mcp.example.com",
    });
  });
});

/** happy-dom's `window.open` is a no-op; this records the URL the tile opened. */
function captureOpened(): { opened: string[]; restore: () => void } {
  const opened: string[] = [];
  const original = window.open;
  window.open = ((url?: string | URL) => {
    if (url !== undefined) opened.push(String(url));
    return null;
  }) as typeof window.open;
  return { opened, restore: () => (window.open = original) };
}

test("CN-01b: BokyDo asks for its address and Sign in, then opens the consent page", async () => {
  let asked: { catalogue?: string; address?: string; id?: string } | undefined;
  const c = {
    ...client(),
    mcpServerSignIn: async (input: {
      catalogue?: "bokydo" | "custom";
      address?: string;
      id?: ConnectorId;
    }) => {
      asked = input;
      return {
        authorizeUrl:
          "https://todo.example.com/oauth/authorize?client_id=bkdc_x&state=y",
      };
    },
  };
  const capture = captureOpened();
  try {
    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialMcp={{ catalogue: MCP_CATALOGUE, servers: [] }}
        initialMcpForm="bokydo"
      />,
    );
    const tile = q.getByRole("article", { name: "BokyDo" });
    // The token is not in the way: the form asks for the address only.
    expect(tile.querySelector("input[type=password]")).toBeNull();
    expect(tile.textContent).toContain("Use a personal access token instead");
    await rtl.act(async () => {
      rtl.fireEvent.change(rtl.within(tile).getByLabelText("BokyDo address"), {
        target: { value: "https://todo.example.com" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
    });
    await rtl.waitFor(() => {
      expect(asked).toEqual({
        catalogue: "bokydo",
        address: "https://todo.example.com",
      });
    });
    expect(capture.opened).toEqual([
      "https://todo.example.com/oauth/authorize?client_id=bkdc_x&state=y",
    ]);
  } finally {
    capture.restore();
  }
});

test("CN-01b: the token path is one small link away, and sends only the token", async () => {
  let added: { catalogue: string; address: string; token?: string } | undefined;
  const c = {
    ...client(),
    mcpServerAdd: async (input: {
      catalogue: "bokydo" | "custom";
      address: string;
      token?: string;
    }) => {
      added = input;
      return { server: BOKYDO_SERVER };
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialMcp={{ catalogue: MCP_CATALOGUE, servers: [] }}
      initialMcpForm="bokydo"
    />,
  );
  const tile = q.getByRole("article", { name: "BokyDo" });
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByText("Use a personal access token instead"),
    );
  });
  await rtl.act(async () => {
    rtl.fireEvent.change(rtl.within(tile).getByLabelText("BokyDo address"), {
      target: { value: "https://todo.example.com" },
    });
    rtl.fireEvent.change(
      rtl.within(tile).getByLabelText("Personal access token"),
      {
        target: { value: "bkd_pat_headless" },
      },
    );
  });
  await rtl.act(async () => {
    rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
  });
  await rtl.waitFor(() => {
    expect(added).toEqual({
      catalogue: "bokydo",
      address: "https://todo.example.com",
      token: "bkd_pat_headless",
    });
  });
});

test("CN-01b: the generic tile starts a sign-in when the server asks for one", async () => {
  const capture = captureOpened();
  let added: unknown;
  const c = {
    ...client(),
    mcpServerAdd: async (input: unknown) => {
      added = input;
      return {
        authorizeUrl:
          "https://mcp.example.com/oauth/authorize?client_id=bkdc_y&state=z",
      };
    },
  };
  try {
    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialMcp={{ catalogue: MCP_CATALOGUE, servers: [] }}
        initialMcpForm="custom"
      />,
    );
    const tile = q.getByRole("article", {
      name: "Add an MCP server by address",
    });
    expect(tile.querySelector("input[type=password]")).toBeNull();
    await rtl.act(async () => {
      rtl.fireEvent.change(rtl.within(tile).getByLabelText("Server address"), {
        target: { value: "https://mcp.example.com" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
    });
    await rtl.waitFor(() => {
      expect(added).toEqual({
        catalogue: "custom",
        address: "https://mcp.example.com",
      });
    });
    expect(capture.opened).toEqual([
      "https://mcp.example.com/oauth/authorize?client_id=bkdc_y&state=z",
    ]);
  } finally {
    capture.restore();
  }
});

test("CN-01b: a server that wants a token says so and shows the field", async () => {
  const c = {
    ...client(),
    mcpServerAdd: async () => {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "That server doesn't offer a sign-in. Use a personal access token instead.",
        { needsToken: true },
      );
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialMcp={{ catalogue: MCP_CATALOGUE, servers: [] }}
      initialMcpForm="custom"
    />,
  );
  const tile = q.getByRole("article", {
    name: "Add an MCP server by address",
  });
  await rtl.act(async () => {
    rtl.fireEvent.change(rtl.within(tile).getByLabelText("Server address"), {
      target: { value: "https://mcp.example.com" },
    });
  });
  await rtl.act(async () => {
    rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
  });
  await rtl.waitFor(() => {
    expect(tile.textContent).toContain("Use a personal access token instead");
    expect(tile.querySelector("input[type=password]")).not.toBeNull();
  });
});

test("CN-01b: a server whose sign-in ended offers Sign in again", async () => {
  let asked: { id?: ConnectorId } | undefined;
  const c = {
    ...client(),
    mcpServerSignIn: async (input: { id?: ConnectorId }) => {
      asked = input;
      return {
        authorizeUrl: "https://todo.example.com/oauth/authorize?client_id=c",
      };
    },
  };
  const capture = captureOpened();
  try {
    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialMcp={{
          catalogue: MCP_CATALOGUE,
          servers: [
            {
              ...BOKYDO_SERVER,
              status: "needs_sign_in",
              toolCount: 0,
              tools: [],
              lastError: "Sign in again to reconnect.",
            },
          ],
        }}
      />,
    );
    const tile = q.getByRole("article", { name: "BokyDo" });
    expect(tile.textContent).toContain("Signed out of");
    expect(tile.textContent).toContain("Sign in again");
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile).getByRole("button", { name: "Sign in again" }),
      );
    });
    await rtl.waitFor(() => {
      expect(asked).toEqual({ id: BOKYDO_SERVER.id });
    });
    expect(capture.opened).toHaveLength(1);
  } finally {
    capture.restore();
  }
});

test("1-click inline per-bot toggles update bot tools on connected connectors", async () => {
  const updated: unknown[] = [];
  let currentBot: Bot = {
    ...f.boss,
    id: "bot_boss0001" as Bot["id"],
    userId: "usr_owner001" as Bot["userId"],
    name: "Boss",
    tools: [],
    skills: [],
    visibility: "personal",
  };
  const c = {
    ...client(),
    botList: async () => ({ bots: [currentBot] }),
    botUpdate: async (params: { botId: string; tools?: string[] }) => {
      updated.push(params);
      currentBot = { ...currentBot, tools: params.tools ?? [] };
      return { bot: currentBot };
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{
        connectors: [
          {
            id: "cnn_mail0001" as ConnectorId,
            kind: "email",
            account: "me@example.com",
            label: "IMAP/SMTP",
            status: "connected",
            createdAt: 0,
            updatedAt: 0,
          },
        ],
        catalogue: CATALOGUE,
      }}
      initialMcp={{ catalogue: MCP_CATALOGUE, servers: [] }}
    />,
  );
  const btn = await q.findByRole("button", { name: "Boss" });
  expect(btn.getAttribute("aria-pressed")).toBe("false");
  await rtl.act(async () => {
    rtl.fireEvent.click(btn);
  });
  await rtl.waitFor(() =>
    expect(
      q.getByRole("button", { name: "Boss" }).getAttribute("aria-pressed"),
    ).toBe("true"),
  );
  expect(updated).toEqual([
    {
      botId: "bot_boss0001",
      tools: [
        "email_search",
        "email_read",
        "email_send",
        "email_reply",
        "email_draft",
        "email_mark",
      ],
    },
  ]);
});

test("CN-09: pending app renders Sign in and Cancel, and Cancel dismisses in one click", async () => {
  let linked: string | undefined;
  let unlinked: string | undefined;
  const capture = captureOpened();
  const pendingStatus: ComposioStatusView = {
    connected: true,
    mode: "consumer",
    approvalPreset: "reads_auto",
    status: "connected",
    links: [
      {
        toolkit: "composio_mcp",
        name: "Composio Connect",
        status: "connected",
        tools: [],
      },
      {
        toolkit: "gmail",
        name: "Gmail",
        status: "pending",
        tools: [],
      },
    ],
  };
  const c = {
    ...client(),
    composioLink: async (toolkit: string) => {
      linked = toolkit;
      return {
        url: "https://connect.composio.dev/link/lt_test",
        link: { toolkit, name: "Gmail", status: "pending" as const, tools: [] },
      };
    },
    composioUnlink: async (toolkit: string) => {
      unlinked = toolkit;
      return { removed: true };
    },
  };
  try {
    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialComposio={pendingStatus}
      />,
    );
    const tile = q.getByRole("article", {
      name: "Lots of apps (via Composio)",
    });
    expect(tile.textContent).toContain("Waiting for sign-in…");
    expect(
      rtl.within(tile).queryByRole("button", { name: "Unlink Gmail" }),
    ).toBeNull();

    const signInBtn = rtl.within(tile).getByRole("button", {
      name: "Sign in to Gmail",
    });
    const cancelBtn = rtl.within(tile).getByRole("button", {
      name: "Cancel Gmail sign-in",
    });
    expect(signInBtn).toBeTruthy();
    expect(cancelBtn).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(signInBtn);
    });
    await rtl.waitFor(() => {
      expect(linked).toBe("gmail");
      expect(tile.textContent).toContain("Open sign-in link");
    });
    expect(capture.opened).toEqual([
      "https://connect.composio.dev/link/lt_test",
    ]);

    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile).getByRole("button", { name: "Cancel Gmail sign-in" }),
      );
    });
    await rtl.waitFor(() => {
      expect(unlinked).toBe("gmail");
      expect(
        rtl.within(tile).getByRole("button", { name: "Connect Gmail" }),
      ).toBeTruthy();
    });
  } finally {
    capture.restore();
  }
});

test("CN-09: error app renders Reconnect and Unlink", async () => {
  let reconnected: string | undefined;
  let unlinked: string | undefined;
  const capture = captureOpened();
  const errorStatus: ComposioStatusView = {
    connected: true,
    mode: "consumer",
    approvalPreset: "reads_auto",
    status: "connected",
    links: [
      {
        toolkit: "composio_mcp",
        name: "Composio Connect",
        status: "connected",
        tools: [],
      },
      {
        toolkit: "slack",
        name: "Slack",
        status: "error",
        lastError: "Token expired",
        tools: [],
      },
    ],
  };
  const c = {
    ...client(),
    composioLink: async (toolkit: string) => {
      reconnected = toolkit;
      return {
        url: "https://connect.composio.dev/link/lt_test",
        link: { toolkit, name: "Slack", status: "pending" as const, tools: [] },
      };
    },
    composioUnlink: async (toolkit: string) => {
      unlinked = toolkit;
      return { removed: true };
    },
  };
  try {
    const q1 = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialComposio={errorStatus}
      />,
    );
    const tile1 = q1.getByRole("article", {
      name: "Lots of apps (via Composio)",
    });
    expect(tile1.textContent).toContain("Needs attention");
    expect(tile1.textContent).toContain("Token expired");
    const reconnectBtn = rtl.within(tile1).getByRole("button", {
      name: "Reconnect Slack",
    });
    expect(
      rtl.within(tile1).getByRole("button", { name: "Unlink Slack" }),
    ).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(reconnectBtn);
    });
    await rtl.waitFor(() => {
      expect(reconnected).toBe("slack");
    });
    expect(capture.opened).toEqual([
      "https://connect.composio.dev/link/lt_test",
    ]);
    q1.unmount();

    const q2 = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialComposio={errorStatus}
      />,
    );
    const tile2 = q2.getByRole("article", {
      name: "Lots of apps (via Composio)",
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile2).getByRole("button", { name: "Unlink Slack" }),
      );
    });
    await rtl.waitFor(() => {
      expect(unlinked).toBe("slack");
      expect(
        rtl.within(tile2).getByRole("button", { name: "Connect Slack" }),
      ).toBeTruthy();
    });
  } finally {
    capture.restore();
  }
});

test("CN-09: multi-account Gmail renders alias, email/label, Default badge, + Add account, polling, per-account Cancel, Rename, and Unlink", async () => {
  const capture = captureOpened();
  const unlinkedCalls: { toolkit: string; accountId?: string }[] = [];
  const renamedCalls: { toolkit: string; accountId: string; alias: string }[] =
    [];
  let refreshCount = 0;

  const initialMultiStatus: ComposioStatusView = {
    connected: true,
    mode: "consumer",
    approvalPreset: "reads_auto",
    status: "connected",
    links: [
      {
        toolkit: "composio_mcp",
        name: "Composio Connect",
        status: "connected",
        tools: [],
      },
      {
        toolkit: "gmail",
        name: "Gmail",
        status: "connected",
        accounts: [
          {
            accountId: "ca_personal",
            email: "jmsarel@gmail.com",
            label: "jmsarel@gmail.com",
            alias: "Personal",
            isDefault: true,
            status: "connected",
          },
          {
            accountId: "ca_school",
            email: "sarel@school.edu",
            label: "sarel@school.edu",
            status: "connected",
          },
        ],
        tools: [],
      },
    ],
  };

  let polledStatus: ComposioStatusView = initialMultiStatus;
  const c = {
    ...client(),
    composioStatus: async (refresh?: boolean) => {
      if (refresh) refreshCount += 1;
      return { status: polledStatus };
    },
    composioLink: async (toolkit: string) => {
      const pendingLink = {
        toolkit,
        name: "Gmail",
        status: "connected" as const,
        accounts: [
          ...(initialMultiStatus.links[1]?.accounts ?? []),
          {
            accountId: "ca_work_pending",
            status: "pending" as const,
          },
        ],
        tools: [],
      };
      const mcpLink = initialMultiStatus.links[0];
      if (!mcpLink) throw new Error("missing composio_mcp link");
      polledStatus = {
        ...initialMultiStatus,
        links: [
          mcpLink,
          {
            ...pendingLink,
            accounts: [
              ...(initialMultiStatus.links[1]?.accounts ?? []),
              {
                accountId: "ca_work_pending",
                email: "sarel@work.com",
                label: "sarel@work.com",
                status: "connected",
              },
            ],
          },
        ],
      };
      return {
        url: "https://connect.composio.dev/link/lt_work_2",
        accountId: "ca_work_pending",
        link: pendingLink,
      };
    },
    composioUnlink: async (toolkit: string, accountId?: string) => {
      unlinkedCalls.push({
        toolkit,
        ...(accountId !== undefined ? { accountId } : {}),
      });
      return { removed: true };
    },
    composioRenameAccount: async (input: {
      toolkit: string;
      accountId: string;
      alias: string;
    }) => {
      renamedCalls.push(input);
      return {
        link: {
          toolkit: input.toolkit,
          name: "Gmail",
          status: "connected" as const,
          accounts: [
            {
              accountId: "ca_personal",
              email: "jmsarel@gmail.com",
              label: "jmsarel@gmail.com",
              alias: "Personal",
              isDefault: true,
              status: "connected" as const,
            },
            {
              accountId: "ca_school",
              email: "sarel@school.edu",
              label: "sarel@school.edu",
              alias: input.alias,
              status: "connected" as const,
            },
          ],
          tools: [],
        },
      };
    },
  };

  try {
    jest.useFakeTimers();
    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialComposio={initialMultiStatus}
      />,
    );
    const tile = q.getByRole("article", {
      name: "Lots of apps (via Composio)",
    });

    // Renders both accounts with alias, email/label, and Default badge.
    expect(tile.textContent).toContain("Personal");
    expect(tile.textContent).toContain("jmsarel@gmail.com");
    expect(tile.textContent).toContain("Default");
    expect(tile.textContent).toContain("sarel@school.edu");

    // Rename ca_school inline -> School.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile).getByRole("button", {
          name: "Rename sarel@school.edu (Gmail)",
        }),
      );
    });
    const input = rtl
      .within(tile)
      .getByLabelText("Label for sarel@school.edu (Gmail)");
    await rtl.act(async () => {
      rtl.fireEvent.change(input, { target: { value: "School" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile).getByRole("button", { name: "Save" }),
      );
    });
    await rtl.waitFor(() => {
      expect(renamedCalls).toEqual([
        { toolkit: "gmail", accountId: "ca_school", alias: "School" },
      ]);
      expect(tile.textContent).toContain("School");
    });

    // Click + Add account -> opens sign-in URL, shows pending row alongside active accounts, polls to Active, and stops polling.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile).getByRole("button", { name: "+ Add account (Gmail)" }),
      );
    });
    expect(capture.opened).toEqual([
      "https://connect.composio.dev/link/lt_work_2",
    ]);
    expect(tile.textContent).toContain("Waiting for sign-in…");
    expect(
      rtl.within(tile).getByRole("button", {
        name: "Sign in to Gmail account",
      }),
    ).toBeTruthy();
    expect(
      rtl.within(tile).getByRole("button", {
        name: "Cancel pending Gmail account",
      }),
    ).toBeTruthy();

    await rtl.act(async () => {
      jest.advanceTimersByTime(3000);
    });
    await rtl.waitFor(() => {
      expect(refreshCount).toBe(1);
      expect(tile.textContent).toContain("sarel@work.com");
    });
    // Polling stops once no accounts are pending.
    await rtl.act(async () => {
      jest.advanceTimersByTime(6000);
    });
    expect(refreshCount).toBe(1);

    // Per-account 2-step Unlink removes only that account while keeping the rest intact.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile).getByRole("button", {
          name: "Unlink sarel@work.com (Gmail)",
        }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile).getByRole("button", { name: "Yes, unlink" }),
      );
    });
    await rtl.waitFor(() => {
      expect(unlinkedCalls).toEqual([
        { toolkit: "gmail", accountId: "ca_work_pending" },
      ]);
      expect(tile.textContent).not.toContain("sarel@work.com");
      expect(tile.textContent).toContain("jmsarel@gmail.com");
    });
  } finally {
    jest.useRealTimers();
    capture.restore();
  }
});

test("CN-09: Cancel on a pending extra account unlinks only that pending slot and keeps the active account", async () => {
  const unlinked: { toolkit: string; accountId?: string }[] = [];
  const mixedStatus: ComposioStatusView = {
    connected: true,
    mode: "consumer",
    approvalPreset: "reads_auto",
    status: "connected",
    links: [
      {
        toolkit: "composio_mcp",
        name: "Composio Connect",
        status: "connected",
        tools: [],
      },
      {
        toolkit: "gmail",
        name: "Gmail",
        status: "connected",
        accounts: [
          {
            accountId: "ca_1",
            email: "personal@gmail.com",
            label: "personal@gmail.com",
            status: "connected",
          },
          {
            accountId: "ca_2_pending",
            status: "pending",
          },
        ],
        tools: [],
      },
    ],
  };
  const c = {
    ...client(),
    composioUnlink: async (toolkit: string, accountId?: string) => {
      unlinked.push({
        toolkit,
        ...(accountId !== undefined ? { accountId } : {}),
      });
      return { removed: true };
    },
  };
  const q = rtl.render(
    <ConnectorsSection
      client={c}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialComposio={mixedStatus}
    />,
  );
  const tile = q.getByRole("article", {
    name: "Lots of apps (via Composio)",
  });
  expect(tile.textContent).toContain("personal@gmail.com");
  expect(tile.textContent).toContain("Waiting for sign-in…");
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(tile).getByRole("button", {
        name: "Cancel pending Gmail account",
      }),
    );
  });
  await rtl.waitFor(() => {
    expect(unlinked).toEqual([{ toolkit: "gmail", accountId: "ca_2_pending" }]);
    expect(tile.textContent).not.toContain("Waiting for sign-in…");
    expect(tile.textContent).toContain("personal@gmail.com");
  });
});

test("Google Workspace official MCP preset renders setup steps, Redirect URI copy, scopes, retention note, and submits static OAuth client ID + secret", async () => {
  let signInSent: Record<string, unknown> | undefined;
  const capture = captureOpened();
  const googleEntry: McpCatalogueEntry = {
    id: "google_gmail",
    name: "Google Gmail",
    icon: "📧",
    badge: "Official Google MCP",
    blurb: "Search, read, draft, and send Gmail via official MCP.",
    defaultAddress: "https://gmailmcp.googleapis.com/mcp/v1",
    addressLabel: "Google Gmail MCP endpoint",
    tokenLabel: "OAuth Client Secret",
    tokenRequired: false,
    signIn: true,
    oauthOnly: true,
    confidentialClient: true,
    offlineAccess: true,
    defaultScopes: [
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/gmail.compose",
      "https://www.googleapis.com/auth/gmail.send",
    ],
    setupUrl: "https://console.cloud.google.com/apis/credentials",
    setupSteps: [
      'Enable "Use this client for an AI-powered agent" (Personal Mode on free Standard Tier).',
      "Add BokyBot's Redirect URI under Authorized redirect URIs.",
    ],
    retentionNote:
      "Google Workspace AI Tools rules cap derived memory at 30 days. Disconnecting purges cached Google tool outputs and vault secrets automatically.",
  };
  const c = {
    ...client(),
    mcpServerSignIn: async (input: Record<string, unknown>) => {
      signInSent = input;
      return {
        authorizeUrl:
          "https://accounts.google.com/o/oauth2/v2/auth?client_id=cid_g&access_type=offline",
      };
    },
  };
  try {
    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialMcp={{
          catalogue: [...MCP_CATALOGUE, googleEntry],
          servers: [],
          redirectUri: "https://hub.example.com/oauth/callback",
        }}
        initialMcpForm="google_gmail"
      />,
    );
    const tile = q.getByRole("article", { name: "Google Gmail" });
    expect(tile.textContent).toContain("Official Google MCP");
    expect(tile.textContent).toContain("Personal Mode setup");
    expect(tile.textContent).toContain(
      "https://hub.example.com/oauth/callback",
    );
    expect(tile.textContent).toContain("Copy Redirect URI");
    expect(tile.textContent).toContain("gmail.modify");
    expect(tile.textContent).toContain("30 days");
    expect(tile.textContent).not.toContain(
      "Use a personal access token instead",
    );

    await rtl.act(async () => {
      rtl.fireEvent.change(rtl.within(tile).getByLabelText("Client ID"), {
        target: { value: "123.apps.googleusercontent.com" },
      });
      rtl.fireEvent.change(rtl.within(tile).getByLabelText("Client Secret"), {
        target: { value: "GOCSPX-ui-test-secret" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
    });
    await rtl.waitFor(() => {
      expect(signInSent).toEqual({
        catalogue: "google_gmail",
        address: "https://gmailmcp.googleapis.com/mcp/v1",
        clientId: "123.apps.googleusercontent.com",
        clientSecret: "GOCSPX-ui-test-secret",
      });
    });
    expect(capture.opened).toHaveLength(1);
  } finally {
    capture.restore();
  }
});

test("connected Google Workspace MCP tile allows Sign in again reusing saved secret and updating OAuth credentials", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const capture = captureOpened();
  const googleEntry: McpCatalogueEntry = {
    id: "google_gmail",
    name: "Google Gmail",
    icon: "📧",
    badge: "Official Google MCP",
    blurb: "Official Gmail MCP.",
    defaultAddress: "https://gmailmcp.googleapis.com/mcp/v1",
    addressLabel: "Google Gmail MCP endpoint",
    tokenLabel: "OAuth Client Secret",
    tokenRequired: false,
    signIn: true,
    oauthOnly: true,
    confidentialClient: true,
  };
  const googleServer: McpConnectorView = {
    id: "con_0123456789abcdefghjkmnpqrz" as ConnectorId,
    catalogueId: "google_gmail",
    name: "Google Gmail",
    address: "https://gmailmcp.googleapis.com/mcp/v1",
    toolCount: 1,
    status: "needs_sign_in",
    clientId: "123.apps.googleusercontent.com",
    hasClientSecret: true,
    lastError: "Sign in again to reconnect.",
    tools: [],
    createdAt: 1_791_000_000_000,
    updatedAt: 1_791_000_000_000,
  };
  const c = {
    ...client(),
    mcpServerSignIn: async (input: Record<string, unknown>) => {
      sent.push(input);
      return {
        authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=ok",
      };
    },
  };
  try {
    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialMcp={{
          catalogue: [...MCP_CATALOGUE, googleEntry],
          servers: [googleServer],
          redirectUri: "https://hub.example.com/oauth/callback",
        }}
      />,
    );
    const tile = q.getByRole("article", { name: "Google Gmail" });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile).getByRole("button", { name: "Sign in again" }),
      );
    });
    await rtl.waitFor(() => {
      expect(sent[0]).toEqual({ id: googleServer.id });
    });

    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(tile).getByRole("button", {
          name: "Update OAuth credentials",
        }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(rtl.within(tile).getByLabelText("OAuth Client ID"), {
        target: { value: "456.apps.googleusercontent.com" },
      });
      rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
    });
    await rtl.waitFor(() => {
      expect(sent[1]).toEqual({
        id: googleServer.id,
        clientId: "456.apps.googleusercontent.com",
      });
    });
  } finally {
    capture.restore();
  }
});

test("Composio Google Workspace apps and Gmail IMAP preset show concise Feb 1, 2027 / official MCP heads-up notes", async () => {
  const composioWithGmail: ComposioStatusView = {
    connected: true,
    mode: "consumer",
    approvalPreset: "reads_auto",
    status: "connected",
    links: [
      {
        toolkit: "composio_mcp",
        name: "Composio Connect",
        status: "connected",
        tools: [],
      },
      {
        toolkit: "gmail",
        name: "Gmail",
        status: "connected",
        accounts: [{ accountId: "ca_1", status: "connected" }],
        tools: [],
      },
    ],
  };
  const q = rtl.render(
    <ConnectorsSection
      client={client()}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialForm="email"
      initialEmail="alex@gmail.com"
      initialComposio={composioWithGmail}
    />,
  );
  const composioTile = q.getByRole("article", {
    name: "Lots of apps (via Composio)",
  });
  expect(composioTile.textContent).toContain("February 1, 2027");
  expect(composioTile.textContent).toContain("official Google Workspace MCP");

  // Select the Gmail IMAP tile and verify the Gmail IMAP/SMTP heads-up note appears.
  const emailTile = q.getByRole("article", { name: "Email account" });
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(emailTile).getByRole("button", { name: "Gmail" }),
    );
  });
  expect(emailTile.textContent).toContain("Google Advanced Protection");
  expect(emailTile.textContent).toContain("official Google Gmail MCP preset");
});

test("Google Colab preset renders Colab mark, validates Quota Project ID, and submits client creds + quotaProject", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const capture = captureOpened();
  const colabEntry: McpCatalogueEntry = {
    id: "google_colab",
    name: "Google Colab",
    icon: "🟠",
    badge: "Official Google MCP",
    blurb:
      "Run Python code and notebooks on Google Colab cloud CPUs, GPUs, and TPUs.",
    defaultAddress: "https://colaboratory.googleapis.com/mcp",
    addressLabel: "Google Colab MCP endpoint",
    tokenLabel: "OAuth Client Secret",
    tokenRequired: false,
    signIn: true,
    oauthOnly: true,
    confidentialClient: true,
    offlineAccess: true,
    quotaProject: true,
    defaultScopes: ["https://www.googleapis.com/auth/colaboratory"],
    setupUrl: "https://console.cloud.google.com/apis/credentials",
    setupSteps: [
      "Enable the Google Colab API (colaboratory.googleapis.com).",
      "Paste your Client ID, Client Secret, and optional Quota Project ID.",
    ],
    retentionNote:
      "Starting a new Colab runtime always asks for approval once; follow-up Colab actions follow your normal approval mode.",
  };
  const c = {
    ...client(),
    mcpServerSignIn: async (input: Record<string, unknown>) => {
      sent.push(input);
      return {
        authorizeUrl:
          "https://accounts.google.com/o/oauth2/v2/auth?client_id=cid_colab&access_type=offline",
      };
    },
  };
  try {
    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialMcp={{
          catalogue: [...MCP_CATALOGUE, colabEntry],
          servers: [],
          redirectUri: "https://hub.example.com/oauth/callback",
        }}
        initialMcpForm="google_colab"
      />,
    );
    const tile = q.getByRole("article", { name: "Google Colab" });
    expect(tile.querySelector("svg")).not.toBeNull();
    expect(tile.textContent).toContain("Official Google MCP");
    expect(tile.textContent).toContain("Google Colab setup");
    expect(tile.textContent).toContain(
      "https://colaboratory.googleapis.com/mcp",
    );
    expect(tile.textContent).toContain("colaboratory");
    expect(tile.textContent).toContain("x-goog-user-project");

    const quotaInput = rtl
      .within(tile)
      .getByLabelText(/Google Cloud Quota Project ID/);
    expect(quotaInput.getAttribute("dir")).toBe("ltr");

    // Invalid Quota Project ID is blocked client-side without calling mcpServerSignIn.
    await rtl.act(async () => {
      rtl.fireEvent.change(rtl.within(tile).getByLabelText("Client ID"), {
        target: { value: "colab.apps.googleusercontent.com" },
      });
      rtl.fireEvent.change(rtl.within(tile).getByLabelText("Client Secret"), {
        target: { value: "colab-ui-test-secret-fixture" },
      });
      rtl.fireEvent.change(quotaInput, {
        target: { value: "INVALID_UPPER" },
      });
      rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
    });
    expect(sent).toEqual([]);
    expect(tile.textContent).toContain("6–30 lowercase letters");

    // Valid Quota Project ID submits cleanly.
    await rtl.act(async () => {
      rtl.fireEvent.change(quotaInput, {
        target: { value: "my-colab-proj-01" },
      });
      rtl.fireEvent.submit(tile.querySelector("form") as HTMLFormElement);
    });
    await rtl.waitFor(() => {
      expect(sent).toEqual([
        {
          catalogue: "google_colab",
          address: "https://colaboratory.googleapis.com/mcp",
          clientId: "colab.apps.googleusercontent.com",
          clientSecret: "colab-ui-test-secret-fixture",
          quotaProject: "my-colab-proj-01",
        },
      ]);
    });
  } finally {
    capture.restore();
  }
});

test("Google Colab preset pre-fills saved Google Client ID for secret reuse and connected tile updates/clears quotaProject", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const capture = captureOpened();
  const gmailServer: McpConnectorView = {
    id: "con_0123456789abcdefghjkmnpqra" as ConnectorId,
    catalogueId: "google_gmail",
    name: "Google Gmail",
    address: "https://gmailmcp.googleapis.com/mcp/v1",
    toolCount: 4,
    status: "connected",
    clientId: "shared.apps.googleusercontent.com",
    hasClientSecret: true,
    createdAt: 1,
    updatedAt: 1,
  };
  const colabEntry: McpCatalogueEntry = {
    id: "google_colab",
    name: "Google Colab",
    icon: "🟠",
    badge: "Official Google MCP",
    blurb: "Run Python on Colab GPUs.",
    defaultAddress: "https://colaboratory.googleapis.com/mcp",
    addressLabel: "Google Colab MCP endpoint",
    tokenLabel: "OAuth Client Secret",
    tokenRequired: false,
    signIn: true,
    oauthOnly: true,
    confidentialClient: true,
    offlineAccess: true,
    quotaProject: true,
    defaultScopes: ["https://www.googleapis.com/auth/colaboratory"],
  };
  const c = {
    ...client(),
    mcpServerSignIn: async (input: Record<string, unknown>) => {
      sent.push(input);
      return {
        authorizeUrl:
          "https://accounts.google.com/o/oauth2/v2/auth?client_id=shared&access_type=offline",
      };
    },
  };
  try {
    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialMcp={{
          catalogue: [...MCP_CATALOGUE, colabEntry],
          servers: [gmailServer],
          redirectUri: "https://hub.example.com/oauth/callback",
        }}
      />,
    );
    const colabTile = q.getByRole("article", { name: "Google Colab" });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(colabTile).getByRole("button", { name: "Set up & Sign in" }),
      );
    });
    const clientIdInput = rtl
      .within(colabTile)
      .getByLabelText("Client ID") as HTMLInputElement;
    expect(clientIdInput.value).toBe("shared.apps.googleusercontent.com");
    expect(colabTile.textContent).toContain("leave blank to reuse saved");
    expect(colabTile.textContent).not.toContain("roles/mcp.toolUser");
    const advancedQuota = colabTile.querySelector("details");
    expect(advancedQuota?.open).toBe(false);

    await rtl.act(async () => {
      rtl.fireEvent.change(
        rtl.within(colabTile).getByLabelText(/Google Cloud Quota Project ID/),
        { target: { value: "colab-reuse-proj" } },
      );
      rtl.fireEvent.submit(colabTile.querySelector("form") as HTMLFormElement);
    });
    await rtl.waitFor(() => {
      expect(sent[0]).toEqual({
        catalogue: "google_colab",
        address: "https://colaboratory.googleapis.com/mcp",
        clientId: "shared.apps.googleusercontent.com",
        quotaProject: "colab-reuse-proj",
      });
    });

    // Connected Colab tile displays quotaProject and lets user clear it to null.
    const colabServer: McpConnectorView = {
      id: "con_0123456789abcdefghjkmnpqrb" as ConnectorId,
      catalogueId: "google_colab",
      name: "Google Colab",
      address: "https://colaboratory.googleapis.com/mcp",
      toolCount: 10,
      status: "connected",
      clientId: "shared.apps.googleusercontent.com",
      hasClientSecret: true,
      quotaProject: "colab-reuse-proj",
      createdAt: 1,
      updatedAt: 1,
    };
    q.unmount();
    const q2 = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialMcp={{
          catalogue: [...MCP_CATALOGUE, colabEntry],
          servers: [colabServer],
          redirectUri: "https://hub.example.com/oauth/callback",
        }}
      />,
    );
    const connected = q2.getByRole("article", { name: "Google Colab" });
    expect(connected.textContent).toContain("Quota project: colab-reuse-proj");
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(connected)
          .getByRole("button", { name: "Update OAuth credentials" }),
      );
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(
        rtl.within(connected).getByLabelText(/Google Cloud Quota Project ID/),
        { target: { value: "" } },
      );
      rtl.fireEvent.submit(connected.querySelector("form") as HTMLFormElement);
    });
    await rtl.waitFor(() => {
      expect(sent[1]).toEqual({
        id: colabServer.id,
        clientId: "shared.apps.googleusercontent.com",
        quotaProject: null,
      });
    });
  } finally {
    capture.restore();
  }
});

test("Google OAuth paste-once setup card, ? interactive setup guide dialog, and 1-click Connect across new Google Workspace presets", async () => {
  const capture = captureOpened();
  try {
    const googlePresets: McpCatalogueEntry[] = [
      {
        id: "google_slides",
        name: "Google Slides",
        icon: "📽️",
        badge: "Official Google MCP",
        blurb: "Create, read, and edit presentations.",
        defaultAddress: "https://slidesmcp.googleapis.com/mcp/v1",
        addressLabel: "Google Slides MCP endpoint",
        addressHint: "https://slidesmcp.googleapis.com/mcp/v1",
        tokenLabel: "OAuth Client Secret",
        tokenRequired: false,
        signIn: true,
        oauthOnly: true,
        confidentialClient: true,
        offlineAccess: true,
        defaultScopes: ["https://www.googleapis.com/auth/presentations"],
        setupUrl: "https://console.cloud.google.com/auth/clients",
      },
      {
        id: "google_chat",
        name: "Google Chat",
        icon: "💬",
        badge: "Official Google MCP",
        blurb: "Read and post Google Chat messages.",
        defaultAddress: "https://chatmcp.googleapis.com/mcp/v1",
        addressLabel: "Google Chat MCP endpoint",
        addressHint: "https://chatmcp.googleapis.com/mcp/v1",
        tokenLabel: "OAuth Client Secret",
        tokenRequired: false,
        signIn: true,
        oauthOnly: true,
        confidentialClient: true,
        offlineAccess: true,
        defaultScopes: ["https://www.googleapis.com/auth/chat.messages"],
      },
      {
        id: "google_contacts",
        name: "Google Contacts",
        icon: "👥",
        badge: "Official Google MCP",
        blurb: "Search your Google Contacts and directory.",
        defaultAddress: "https://people.googleapis.com/mcp/v1",
        addressLabel: "Google Contacts / People MCP endpoint",
        addressHint: "https://people.googleapis.com/mcp/v1",
        tokenLabel: "OAuth Client Secret",
        tokenRequired: false,
        signIn: true,
        oauthOnly: true,
        confidentialClient: true,
        offlineAccess: true,
        defaultScopes: ["https://www.googleapis.com/auth/contacts.readonly"],
      },
    ];

    const savedCalls: Array<{ clientId: string; clientSecret?: string }> = [];
    let clearedCount = 0;
    const signInCalls: Array<Record<string, unknown>> = [];

    const c = {
      ...client(),
      mcpServerGoogleOAuthSet: async (input: {
        clientId: string;
        clientSecret?: string;
      }) => {
        savedCalls.push(input);
        return {
          googleOAuth: {
            configured: true,
            clientId: input.clientId,
            hasClientSecret: true,
            updatedAt: 100,
          },
        };
      },
      mcpServerGoogleOAuthClear: async () => {
        clearedCount += 1;
        return {
          cleared: true,
          googleOAuth: { configured: false, hasClientSecret: false },
        };
      },
      mcpServerSignIn: async (input: Record<string, unknown>) => {
        signInCalls.push(input);
        return {
          authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=s1",
        };
      },
    };

    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialMcp={{
          catalogue: [...MCP_CATALOGUE, ...googlePresets],
          servers: [],
          redirectUri: "https://hub.example.com/oauth/callback",
          googleOAuth: { configured: false, hasClientSecret: false },
        }}
      />,
    );

    // 1. Open interactive `?` help dialog and verify callout, links, Redirect URI, and Escape close.
    const helpBtn = q.getByRole("button", {
      name: /How to set up Google OAuth/i,
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(helpBtn);
    });
    const dialog = q.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain("Personal Mode");
    expect(dialog.textContent).toContain("Internal");
    expect(dialog.textContent).toContain(
      "Use this client for an AI-powered agent",
    );
    expect(dialog.textContent).toContain(
      "https://hub.example.com/oauth/callback",
    );
    const links = Array.from(dialog.querySelectorAll("a"));
    expect(links.length).toBeGreaterThanOrEqual(4);
    for (const link of links) {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
      expect(link.getAttribute("href")).toMatch(/^https:\/\//);
    }
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(q.queryByRole("dialog")).toBeNull();

    // 2. Save Google OAuth credentials once in the reusable card.
    const secret = "GOCSPX-ui-secret-do-not-render";
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Google OAuth Client ID"), {
        target: { value: "once.apps.googleusercontent.com" },
      });
      rtl.fireEvent.change(q.getByLabelText(/Google OAuth Client Secret/), {
        target: { value: secret },
      });
      rtl.fireEvent.click(q.getByRole("button", { name: "Save Google OAuth" }));
    });

    await rtl.waitFor(() => {
      expect(savedCalls).toEqual([
        { clientId: "once.apps.googleusercontent.com", clientSecret: secret },
      ]);
      expect(q.container.textContent).toContain("Google OAuth saved");
      expect(q.container.textContent).toContain("Ready for 1-click connect");
    });
    // Secret must never be rendered in DOM after save.
    expect(q.container.textContent).not.toContain(secret);

    // 3. All three new presets are rendered and support 1-click Connect without opening a form.
    const slidesTile = q.getByRole("article", { name: "Google Slides" });
    expect(q.getByRole("article", { name: "Google Chat" })).toBeDefined();
    expect(q.getByRole("article", { name: "Google Contacts" })).toBeDefined();
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(slidesTile).getByRole("button", { name: "Connect" }),
      );
    });
    await rtl.waitFor(() => {
      expect(signInCalls).toEqual([
        {
          catalogue: "google_slides",
          address: "https://slidesmcp.googleapis.com/mcp/v1",
        },
      ]);
    });
    expect(capture.opened[0]).toContain("accounts.google.com");

    // 4. Clearing asks for confirmation and resets back to unconfigured state.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Clear" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Yes, clear" }));
    });
    await rtl.waitFor(() => {
      expect(clearedCount).toBe(1);
      expect(q.container.textContent).toContain("Google OAuth setup");
    });
  } finally {
    capture.restore();
  }
});

test("connected Custom MCP with anonymous authKind offers Sign in with OAuth and opens inline OAuth form when server requires client credentials", async () => {
  const capture = captureOpened();
  try {
    const signInCalls: Array<Record<string, unknown>> = [];
    const customServer: McpConnectorView = {
      id: "con_0123456789abcdefghjkmnpqrc" as ConnectorId,
      catalogueId: "custom",
      name: "colaboratory.googleapis.com",
      address: "https://colaboratory.googleapis.com/mcp",
      toolCount: 10,
      status: "connected",
      authKind: "none",
      createdAt: 1,
      updatedAt: 1,
    };

    const c = {
      ...client(),
      mcpServerSignIn: async (input: Record<string, unknown>) => {
        signInCalls.push(input);
        if (input.clientId === undefined) {
          throw new RpcError(
            ErrorCode.InvalidParams,
            "This server needs an OAuth Client ID and Client Secret.",
            { needsClientId: true, needsClientSecret: true },
          );
        }
        return {
          authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=c1",
        };
      },
    };

    const q = rtl.render(
      <ConnectorsSection
        client={c}
        initial={{ connectors: [], catalogue: CATALOGUE }}
        initialMcp={{
          catalogue: MCP_CATALOGUE,
          servers: [customServer],
          redirectUri: "https://hub.example.com/oauth/callback",
        }}
      />,
    );

    const card = q.getByRole("article", {
      name: "colaboratory.googleapis.com",
    });
    expect(card.textContent).toContain("connected without sign-in");

    // Clicking "Sign in with OAuth" tries sign-in and automatically opens inline OAuth form on needsClientId.
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(card).getByRole("button", { name: "Sign in with OAuth" }),
      );
    });

    await rtl.waitFor(() => {
      expect(signInCalls[0]).toEqual({ id: customServer.id });
      expect(rtl.within(card).getByLabelText(/OAuth Client ID/)).toBeDefined();
      expect(card.textContent).toContain(
        "https://hub.example.com/oauth/callback",
      );
    });

    await rtl.act(async () => {
      rtl.fireEvent.change(rtl.within(card).getByLabelText(/OAuth Client ID/), {
        target: { value: "custom-cid.apps.googleusercontent.com" },
      });
      rtl.fireEvent.change(
        rtl.within(card).getByLabelText(/OAuth Client Secret/),
        { target: { value: "GOCSPX-custom-secret" } },
      );
      rtl.fireEvent.submit(card.querySelector("form") as HTMLFormElement);
    });

    await rtl.waitFor(() => {
      expect(signInCalls[1]).toEqual({
        id: customServer.id,
        clientId: "custom-cid.apps.googleusercontent.com",
        clientSecret: "GOCSPX-custom-secret",
      });
    });
    expect(capture.opened[0]).toContain("accounts.google.com");
  } finally {
    capture.restore();
  }
});

test("Google Colab disconnect confirmation warns about active Colab runtimes continuing to use Compute Units", async () => {
  const colabEntry: McpCatalogueEntry = {
    id: "google_colab",
    name: "Google Colab",
    icon: "🟠",
    badge: "Official Google MCP",
    blurb: "Run Python code on Google Colab.",
    defaultAddress: "https://colaboratory.googleapis.com/mcp",
    addressLabel: "Google Colab MCP endpoint",
    tokenLabel: "OAuth Client Secret",
    tokenRequired: false,
    signIn: true,
    oauthOnly: true,
    confidentialClient: true,
    offlineAccess: true,
    quotaProject: true,
    disconnectWarning:
      "Disconnecting removes BokyBot's saved tokens and cached Colab outputs, but active Colab runtimes stay running and keep using Compute Units until you stop them in Colab.",
  };
  const colabServer: McpConnectorView = {
    id: "con_colab_warn1" as ConnectorId,
    catalogueId: "google_colab",
    name: "Google Colab",
    address: "https://colaboratory.googleapis.com/mcp",
    toolCount: 10,
    status: "connected",
    authKind: "oauth",
    clientId: "saved-colab.apps.googleusercontent.com",
    hasClientSecret: true,
    tools: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const q = rtl.render(
    <ConnectorsSection
      client={client()}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialMcp={{
        servers: [colabServer],
        catalogue: [colabEntry],
        redirectUri: "https://hub.example.com/oauth/callback",
      }}
    />,
  );

  const card = q.getByRole("article", { name: "Google Colab" });
  expect(card.textContent).not.toContain("Compute Units");

  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(card).getByRole("button", { name: "Disconnect" }),
    );
  });

  expect(card.textContent).toContain("active Colab runtimes stay running");
  expect(card.textContent).toContain("Compute Units");
  expect(
    rtl.within(card).getByRole("button", { name: "Yes, disconnect" }),
  ).toBeDefined();
});

test("Google Colab tile opens beginner-proof click-by-click setup guide with direct API Library deep links", async () => {
  const colabEntry: McpCatalogueEntry = {
    id: "google_colab",
    name: "Google Colab",
    icon: "🟠",
    badge: "Official Google MCP",
    blurb: "Run Python code on Google Colab.",
    defaultAddress: "https://colaboratory.googleapis.com/mcp",
    addressLabel: "Google Colab MCP endpoint",
    tokenLabel: "OAuth Client Secret",
    tokenRequired: false,
    signIn: true,
    oauthOnly: true,
    confidentialClient: true,
    offlineAccess: true,
    quotaProject: true,
    defaultScopes: ["https://www.googleapis.com/auth/colaboratory"],
  };
  const q = rtl.render(
    <ConnectorsSection
      client={client()}
      initial={{ connectors: [], catalogue: CATALOGUE }}
      initialMcp={{
        servers: [],
        catalogue: [colabEntry],
        redirectUri: "https://hub.example.com/oauth/callback",
      }}
      initialMcpForm="google_colab"
    />,
  );

  const card = q.getByRole("article", { name: "Google Colab" });
  const enableApiLink = rtl.within(card).getByRole("link", {
    name: "Enable Google Colab API",
  });
  expect(enableApiLink.getAttribute("href")).toBe(
    "https://console.cloud.google.com/apis/library/colaboratory.googleapis.com",
  );
  const createClientLink = rtl.within(card).getByRole("link", {
    name: "Create OAuth Client",
  });
  expect(createClientLink.getAttribute("href")).toBe(
    "https://console.cloud.google.com/auth/clients/create",
  );

  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl
        .within(card)
        .getByRole("button", { name: "Step-by-step setup guide" }),
    );
  });

  const dialog = q.getByRole("dialog");
  expect(dialog.textContent).toContain("Create a free Google Cloud project");
  expect(dialog.textContent).toContain("Get started");
  expect(dialog.textContent).toContain("Web application");
  expect(dialog.textContent).toContain("+ Add URI");
  expect(dialog.textContent).toContain(
    "https://hub.example.com/oauth/callback",
  );
  const colabGuideLink = rtl
    .within(dialog)
    .getByRole("link", { name: /Google Colab/i });
  expect(colabGuideLink.getAttribute("href")).toBe(
    "https://console.cloud.google.com/apis/library/colaboratory.googleapis.com",
  );
  const overviewLink = rtl
    .within(dialog)
    .getByRole("link", { name: /Google Auth Platform/i });
  expect(overviewLink.getAttribute("href")).toBe(
    "https://console.cloud.google.com/auth/overview",
  );
});
