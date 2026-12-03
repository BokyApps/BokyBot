/**
 * CN-04a/CN-09/CN-01a/CN-03/CN-01b: the Connectors section of Settings — email and calendar
 * tiles, the optional Composio tile, and the MCP tiles (BokyDo and add-by-address) in every
 * connected and signed-out state a still page can show (RF-17 scenario module).
 */
import type {
  ConnectorCatalogueEntry,
  ConnectorId,
  ConnectorView,
  McpCatalogueEntry,
  McpConnectorView,
} from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { ConnectorsSection } from "../../src/connectors/ConnectorsPanel.tsx";
import type { Screen } from "./harness.tsx";

/** CN-04a: the same tile data the Hub's `connector.list` returns. */
const proofConnectorCatalogue: ConnectorCatalogueEntry[] = [
  {
    kind: "email",
    name: "Email account",
    icon: "✉️",
    blurb:
      "Search, read and send mail from your own mailbox. Your bots only see mail from an account you connect.",
    help: "Use an app password, not your normal password.",
    providers: [
      {
        id: "gmail",
        name: "Gmail",
        domains: ["gmail.com", "googlemail.com"],
        help: "Make an app password at myaccount.google.com/apppasswords (needs 2-Step Verification). Use that app password, not your normal Google password.",
        helpUrl: "https://myaccount.google.com/apppasswords",
      },
      {
        id: "outlook",
        name: "Outlook",
        domains: ["outlook.com", "hotmail.com", "live.com"],
        unavailable:
          "Outlook, Hotmail and Live need Microsoft sign-in, which is coming later. Use another mailbox for now.",
      },
    ],
  },
  {
    kind: "calendar",
    name: "Calendar feed",
    icon: "📅",
    blurb:
      "Let your bots see what's on your calendar, read-only, from its secret iCal link.",
    help: "Google: Calendar settings → “Secret address in iCal format”.",
    helpUrl: "https://calendar.google.com/calendar/u/0/r/settings",
  },
];

const proofConnectors: ConnectorView[] = [
  {
    id: "con_0123456789abcdefghjkmnpqrs" as ConnectorId,
    kind: "email",
    account: "alex@gmail.com",
    label: "Gmail",
    status: "connected",
    detail: "imap.gmail.com · smtp.gmail.com",
    createdAt: 1_791_000_000_000,
    updatedAt: 1_791_000_000_000,
  },
  {
    id: "con_0123456789abcdefghjkmnpqrt" as ConnectorId,
    kind: "calendar",
    account: "calendar.google.com",
    label: "Family calendar",
    status: "connected",
    detail: "calendar.google.com",
    createdAt: 1_791_000_000_000,
    updatedAt: 1_791_000_000_000,
  },
];

const neverConnectors = () => new Promise<never>(() => {});
const proofConnectorsClient = {
  connectorList: neverConnectors,
  connectorConnect: neverConnectors,
  connectorDisconnect: neverConnectors,
  connectorTest: neverConnectors,
  composioStatus: neverConnectors,
  composioConnect: neverConnectors,
  composioDisconnect: neverConnectors,
  composioToolkits: neverConnectors,
  composioLink: neverConnectors,
  composioUnlink: neverConnectors,
  composioRisk: neverConnectors,
  mcpServerList: neverConnectors,
  mcpServerAdd: neverConnectors,
  mcpServerSignIn: neverConnectors,
  mcpServerRefresh: neverConnectors,
  mcpServerRemove: neverConnectors,
  mcpServerRisk: neverConnectors,
};

/** CN-09: the optional Composio tile, connected with Gmail linked. */
const proofComposio = {
  connected: true,
  status: "connected" as const,
  links: [
    {
      toolkit: "gmail",
      name: "Gmail",
      status: "connected" as const,
      connectedAt: 1_791_000_000_000,
      tools: [
        {
          slug: "GMAIL_FETCH_EMAILS",
          name: "Fetch emails",
          risk: "read" as const,
        },
        {
          slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
          name: "Fetch message",
          risk: "read" as const,
        },
        {
          slug: "GMAIL_SEND_EMAIL",
          name: "Send email",
          risk: "write" as const,
        },
      ],
    },
  ],
  updatedAt: 1_791_000_000_000,
};

/** CN-01a: the MCP tiles, before and after a BokyDo connection. */
const proofMcpCatalogue: McpCatalogueEntry[] = [
  {
    id: "bokydo",
    name: "BokyDo",
    icon: "✅",
    blurb:
      "Your BokyDo tasks: ask what's due, add, update and complete them, and read your habits.",
    addressLabel: "BokyDo address",
    addressHint: "https://todo.example.com",
    tokenLabel: "Personal access token",
    tokenHint:
      "BokyDo → Settings → API & MCP → Personal access tokens → Create token (you can limit it to some projects).",
    tokenRequired: true,
    signIn: true,
  },
  {
    id: "custom",
    name: "Add an MCP server by address",
    icon: "🔌",
    blurb:
      "Connect any MCP server that speaks Streamable HTTP. Its tools join this bot's Tools list.",
    addressLabel: "Server address",
    addressHint: "https://mcp.example.com",
    tokenLabel: "Token (optional)",
    tokenHint:
      "Only if the server asks for one. The Hub adds /mcp when the address has no path.",
    tokenRequired: false,
    signIn: true,
  },
];

const proofBokydo: McpConnectorView = {
  id: "con_0123456789abcdefghjkmnpqrv" as ConnectorId,
  catalogueId: "bokydo",
  name: "BokyDo",
  address: "https://todo.example.com/mcp",
  toolCount: 16,
  status: "connected",
  tools: [
    {
      name: "mcp_bokydo_search_tasks",
      title: "Search tasks",
      risk: "read",
    },
    { name: "mcp_bokydo_get_report", title: "Overview", risk: "read" },
    { name: "mcp_bokydo_add_task", title: "Add a task", risk: "write" },
  ],
  createdAt: 1_791_000_000_000,
  updatedAt: 1_791_000_000_000,
};

const proofComposioToolkits = [
  { slug: "gmail", name: "Gmail", description: "Google's email service." },
  {
    slug: "googlecalendar",
    name: "Google Calendar",
    description: "Google's calendar.",
  },
  { slug: "notion", name: "Notion", description: "Notes and docs." },
];

export const connectorScreens: readonly Screen[] = [
  ...[
    { name: "settings-connectors-empty", form: undefined, email: undefined },
    {
      name: "settings-connectors-email-help",
      form: "email" as const,
      email: "alex@gmail.com",
    },
    {
      name: "settings-connectors-connected",
      form: undefined,
      email: undefined,
    },
  ].map(
    (state): Screen => ({
      name: state.name,
      tab: "settings",
      render: () =>
        renderToStaticMarkup(
          <App
            initialTab="settings"
            settings={
              <ConnectorsSection
                client={proofConnectorsClient}
                initial={{
                  catalogue: proofConnectorCatalogue,
                  connectors:
                    state.name === "settings-connectors-connected"
                      ? proofConnectors
                      : [],
                }}
                {...(state.form ? { initialForm: state.form } : {})}
                {...(state.email ? { initialEmail: state.email } : {})}
              />
            }
          />,
        ),
    }),
  ),
  // CN-09: the optional Composio tile, before connect, connected with Gmail linked, and
  // with the Link an app search open.
  ...[
    {
      name: "settings-connectors-composio",
      status: { connected: false, links: [] },
      toolkits: undefined,
    },
    {
      name: "settings-connectors-composio-connected",
      status: proofComposio,
      toolkits: undefined,
    },
    {
      name: "settings-connectors-composio-search",
      status: proofComposio,
      toolkits: proofComposioToolkits,
    },
  ].map(
    (state): Screen => ({
      name: state.name,
      tab: "settings",
      render: () =>
        renderToStaticMarkup(
          <App
            initialTab="settings"
            settings={
              <ConnectorsSection
                client={proofConnectorsClient}
                initial={{
                  catalogue: proofConnectorCatalogue,
                  connectors: proofConnectors,
                }}
                initialComposio={state.status}
                {...(state.toolkits !== undefined
                  ? { initialToolkits: state.toolkits }
                  : {})}
              />
            }
          />,
        ),
    }),
  ),
  // CN-01a/CN-03/CN-01b: the BokyDo tile before connect (address + Sign in), after
  // connect, after a dead grant (Sign in again), and the add-by-address form.
  ...[
    {
      name: "settings-connectors-bokydo",
      servers: [] as McpConnectorView[],
      form: "bokydo" as const,
    },
    {
      name: "settings-connectors-bokydo-connected",
      servers: [proofBokydo],
      form: undefined,
    },
    {
      name: "settings-connectors-bokydo-signed-out",
      servers: [
        {
          ...proofBokydo,
          status: "needs_sign_in" as const,
          toolCount: 0,
          tools: [],
          lastError: "Sign in again to reconnect.",
        },
      ],
      form: undefined,
    },
    {
      name: "settings-connectors-mcp-address",
      servers: [] as McpConnectorView[],
      form: "custom" as const,
    },
  ].map(
    (state): Screen => ({
      name: state.name,
      tab: "settings",
      render: () =>
        renderToStaticMarkup(
          <App
            initialTab="settings"
            settings={
              <ConnectorsSection
                client={proofConnectorsClient}
                initial={{
                  catalogue: proofConnectorCatalogue,
                  connectors: proofConnectors,
                }}
                initialMcp={{
                  catalogue: proofMcpCatalogue,
                  servers: state.servers,
                }}
                {...(state.form !== undefined
                  ? { initialMcpForm: state.form }
                  : {})}
              />
            }
          />,
        ),
    }),
  ),
];
