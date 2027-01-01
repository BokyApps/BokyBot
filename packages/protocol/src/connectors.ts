import { z } from "zod";
import { Timestamp } from "./common.ts";
import { BotId, ConnectorId, EmailAddressId } from "./ids.ts";
import { SecretHandle, SecretHost } from "./secret-primitives.ts";
import { ToolName } from "./tools.ts";

/*
 * Connectors (CN-04a, docs/design/connectors.md §2): one tile per service, connected by
 * the owner from Settings, whose secrets live in the Secret Vault and never cross the wire
 * again.
 *
 * The catalogue is data: a Hub build can add a provider preset without a protocol change,
 * so the tile's name, blurb and per-provider help all arrive in `connector.list` rather
 * than being compiled into the UI. A connected connector's view carries the account it was
 * connected as and where it goes, never the app password or a calendar feed's secret URL.
 */

export const ConnectorKind = z.enum(["email", "calendar"]);
export type ConnectorKind = z.infer<typeof ConnectorKind>;

/**
 * Help for one mailbox provider: where to make an app password, and what to say when the
 * provider can't be used this way yet (`unavailable`). `domains` are lower-case and are
 * matched against the address's domain exactly.
 */
export const ConnectorProviderView = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/),
  name: z.string().min(1).max(64),
  domains: z.array(z.string().min(1).max(255)).min(0).max(64),
  /** Plain words, shown under the form's password field. */
  help: z.string().min(1).max(400).optional(),
  helpUrl: z.string().max(2048).optional(),
  /** Optional non-blocking heads-up note shown when this provider is selected. */
  notice: z.string().min(1).max(500).optional(),
  /** Present when this provider needs a different sign-in; connecting is refused. */
  unavailable: z.string().min(1).max(400).optional(),
});
export type ConnectorProviderView = z.infer<typeof ConnectorProviderView>;

/** One tile in Settings → Connectors. */
export const ConnectorCatalogueEntry = z.object({
  kind: ConnectorKind,
  name: z.string().min(1).max(64),
  /** One emoji, so the grid reads without an icon font. */
  icon: z.string().min(1).max(16),
  /** One line on what it gives the user's bots. */
  blurb: z.string().min(1).max(300),
  /** Where this kind of secret is found, for the whole tile. */
  help: z.string().min(1).max(600).optional(),
  helpUrl: z.string().max(2048).optional(),
  /** Mailbox providers with their own app-password page. */
  providers: z.array(ConnectorProviderView).max(64).optional(),
});
export type ConnectorCatalogueEntry = z.infer<typeof ConnectorCatalogueEntry>;

/** A connection as the list shows it. Never a secret value. */
export const ConnectorView = z.object({
  id: ConnectorId,
  kind: ConnectorKind,
  /** The mailbox address, or a calendar feed's host. */
  account: z.string().min(1).max(320),
  /** A person-facing name ("Gmail", "Family calendar"). */
  label: z.string().min(1).max(128),
  status: z.enum(["connected", "error"]),
  /**
   * Where it goes, for the tile's second line: `imap.gmail.com · smtp.gmail.com` or a
   * feed's host. A calendar feed's path is its secret, so only the host is shown.
   */
  detail: z.string().min(1).max(300).optional(),
  /** Why the last test failed, in plain words; never a secret. */
  lastError: z.string().min(1).max(300).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  lastUsedAt: Timestamp.optional(),
});
export type ConnectorView = z.infer<typeof ConnectorView>;

/**
 * Mail server settings the person typed under "Advanced", used only when the Hub could not
 * infer them. Ports decide the transport: IMAP 993 is implicit TLS, SMTP 465 implicit TLS
 * and 587 STARTTLS; anything else is refused, so a plaintext server can't be configured.
 */
export const EmailServerSettings = z.object({
  imapHost: SecretHost,
  imapPort: z.number().int().min(1).max(65_535),
  smtpHost: SecretHost,
  smtpPort: z.number().int().min(1).max(65_535),
});
export type EmailServerSettings = z.infer<typeof EmailServerSettings>;

/**
 * What `connector.connect` takes. Email asks for the two things a person knows; its server
 * settings are inferred (presets, Mozilla's ISPDB, then the MX record). Calendar takes the
 * calendar's secret iCal address, which becomes a vault item.
 */
export const ConnectorConnectParams = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("email"),
    /** Taken trimmed; the password never is, since one may end in a space. */
    email: z.string().trim().min(3).max(320),
    appPassword: z.string().min(1).max(4096),
    advanced: EmailServerSettings.optional(),
  }),
  z.object({
    kind: z.literal("calendar"),
    /** `https://` or `webcal://`; the Hub normalizes `webcal://` to `https://`. */
    url: z.string().trim().min(1).max(2048),
    name: z.string().trim().min(1).max(128).optional(),
  }),
]);
export type ConnectorConnectParams = z.infer<typeof ConnectorConnectParams>;

/*
 * CN-09: Composio, the optional "lots of apps" connector. It is not one of the
 * `connector.*` kinds: Composio holds its own session, many linked apps and per-app tool
 * lists, so its own small set of methods and views keeps the one-mailbox/one-feed shape of
 * the phase-1 connectors intact.
 */

/** A Composio toolkit (one third-party app, e.g. Gmail) from their catalogue search. */
export const ComposioToolkitView = z.object({
  slug: z.string().regex(/^[a-z0-9_][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(120),
  description: z.string().max(300).optional(),
});
export type ComposioToolkitView = z.infer<typeof ComposioToolkitView>;

/** One tool of a linked toolkit, as the Connectors screen lists it. */
export const ComposioToolView = z.object({
  slug: z.string().regex(/^[A-Z0-9_]{1,120}$/),
  name: z.string().min(1).max(160),
  description: z.string().max(300).optional(),
  /** BokyBot's classification: `write` asks, `read` does not. Never Composio's. */
  risk: z.enum(["read", "write"]),
  /**
   * True for core tools recommended by default when enabling a bot (the 4 core Consumer
   * MCP tools and normal Developer mode app tools); false for advanced/noisy MCP tools.
   */
  recommended: z.boolean().optional(),
});
export type ComposioToolView = z.infer<typeof ComposioToolView>;

/**
 * Owner-level approval preset for Composio actions:
 * - `reads_auto` (default): search and verified reads run without asking; writes/unknowns ask.
 * - `ask_all`: every Composio tool call asks for owner approval first.
 */
export const ComposioApprovalPreset = z.enum(["reads_auto", "ask_all"]);
export type ComposioApprovalPreset = z.infer<typeof ComposioApprovalPreset>;

export interface ComposioPopularApp {
  slug: string;
  name: string;
  description: string;
  featured?: boolean;
}

/** Curated popular apps catalog shared between the Hub and Connectors UI. */
export const COMPOSIO_POPULAR_APPS: readonly ComposioPopularApp[] = [
  {
    slug: "gmail",
    name: "Gmail",
    description: "Search, read, draft, and send emails.",
    featured: true,
  },
  {
    slug: "googlecalendar",
    name: "Google Calendar",
    description: "Check schedules, list events, and book meetings.",
    featured: true,
  },
  {
    slug: "googledrive",
    name: "Google Drive",
    description: "Find, read, and manage files and folders.",
    featured: true,
  },
  {
    slug: "googlesheets",
    name: "Google Sheets",
    description: "Read and update spreadsheet rows and ranges.",
    featured: true,
  },
  {
    slug: "notion",
    name: "Notion",
    description: "Search pages, query databases, and add notes.",
    featured: true,
  },
  {
    slug: "slack",
    name: "Slack",
    description: "Search messages, read channels, and post updates.",
    featured: true,
  },
  {
    slug: "github",
    name: "GitHub",
    description: "Read repos, issues, pull requests, and code.",
    featured: true,
  },
  {
    slug: "outlook",
    name: "Outlook",
    description: "Search and manage Microsoft mail and calendars.",
    featured: true,
  },
  {
    slug: "googledocs",
    name: "Google Docs",
    description: "Read, create, and edit documents.",
    featured: true,
  },
  {
    slug: "linear",
    name: "Linear",
    description: "Track issues, projects, and team workflows.",
    featured: true,
  },
  {
    slug: "jira",
    name: "Jira",
    description: "Search tickets, track sprints, and update issues.",
    featured: true,
  },
  {
    slug: "discord",
    name: "Discord",
    description: "Read channels and send messages in servers.",
    featured: true,
  },
  {
    slug: "googlephotos",
    name: "Google Photos",
    description: "Browse albums and search media items.",
  },
  {
    slug: "youtube",
    name: "YouTube",
    description: "Search videos, channels, playlists, and captions.",
  },
  {
    slug: "trello",
    name: "Trello",
    description: "View and organize boards, lists, and cards.",
  },
  {
    slug: "hubspot",
    name: "HubSpot",
    description: "Look up CRM contacts, deals, and tickets.",
  },
  {
    slug: "asana",
    name: "Asana",
    description: "Track tasks, projects, and assignments.",
  },
  {
    slug: "dropbox",
    name: "Dropbox",
    description: "Search, download, and manage cloud files.",
  },
  {
    slug: "airtable",
    name: "Airtable",
    description: "Query bases, tables, and records.",
  },
  {
    slug: "figma",
    name: "Figma",
    description: "Inspect design files, comments, and components.",
  },
  {
    slug: "spotify",
    name: "Spotify",
    description: "Search tracks, albums, and manage playlists.",
  },
  {
    slug: "twitter",
    name: "X / Twitter",
    description: "Search posts, profiles, and timelines.",
  },
  {
    slug: "reddit",
    name: "Reddit",
    description: "Browse subreddits, posts, and comments.",
  },
  {
    slug: "whatsapp",
    name: "WhatsApp",
    description: "Read chats and send WhatsApp messages.",
  },
];

/** One connected or pending account for a linked Composio toolkit. */
export const ComposioAccountView = z.object({
  accountId: z.string().min(1).max(200),
  email: z.string().min(1).max(320).optional(),
  label: z.string().min(1).max(160).optional(),
  alias: z.string().min(1).max(100).optional(),
  isDefault: z.boolean().optional(),
  status: z.enum(["connected", "pending", "error"]),
  connectedAt: Timestamp.optional(),
});
export type ComposioAccountView = z.infer<typeof ComposioAccountView>;

/** One app linked through the user's Composio account. */
export const ComposioLinkView = z.object({
  toolkit: z.string().regex(/^[a-z0-9_][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(120),
  status: z.enum(["pending", "connected", "error"]),
  /** Present once Composio has an active connected account for this toolkit. */
  connectedAt: Timestamp.optional(),
  /** Why the last check failed, in plain words; never a secret. */
  lastError: z.string().min(1).max(300).optional(),
  /** The accounts connected or pending for this app (always populated by the Hub). */
  accounts: z.array(ComposioAccountView).max(20).optional(),
  /** The tools this app offers, common ones first, at most 40. */
  tools: z.array(ComposioToolView).max(40).optional(),
});
export type ComposioLinkView = z.infer<typeof ComposioLinkView>;

/**
 * How the user's Composio account is connected:
 * - `developer`: a Developer Platform Project API key (`ak_…` on `backend.composio.dev`)
 * - `consumer`: a Consumer / Personal MCP API key (`ck_…` on `connect.composio.dev/mcp`)
 */
export const ComposioMode = z.enum(["developer", "consumer"]);
export type ComposioMode = z.infer<typeof ComposioMode>;

/**
 * The Composio tile's state. `connected` means a verified API key is saved; `links` names
 * only apps this user linked (or Composio Connect in consumer mode). Per-app `accounts`
 * carries opaque caller-scoped Composio `accountId`s for multi-account management; API
 * keys, tokens, and `router_session` never cross the wire.
 */
export const ComposioStatusView = z.object({
  connected: z.boolean(),
  mode: ComposioMode.optional(),
  approvalPreset: ComposioApprovalPreset.optional(),
  status: z.enum(["connected", "error"]).optional(),
  lastError: z.string().min(1).max(300).optional(),
  links: z.array(ComposioLinkView).max(100),
  updatedAt: Timestamp.optional(),
});
export type ComposioStatusView = z.infer<typeof ComposioStatusView>;

/** What `composio.link` returns: the Composio-hosted sign-in to open in a new tab. */
export const ComposioLinkResult = z.object({
  /** `https:` only, on a Composio host (the Hub refuses anything else). */
  url: z.string().max(2048),
  link: ComposioLinkView,
  /** Newly created pending (or active) account id when returned, for slot tracking. */
  accountId: z.string().min(1).max(200).optional(),
});
export type ComposioLinkResult = z.infer<typeof ComposioLinkResult>;

/*
 * CN-01a: remote MCP servers the owner added themselves, by address (the Hub's MCP client
 * over Streamable HTTP). BokyDo is the first catalogue entry; "Add an MCP server by
 * address" is the generic one. A token, when the server wants one, is a vault API key
 * bound to exactly that server's host, never a view field.
 *
 * Every tool is `write` unless the catalogue entry for that server lists it as a read
 * (CN-03's BokyDo) or the owner marks it read; the server's own annotations can only make
 * a tool stricter (Sol's review of #487). A shared bot never gets a write, and gets a read
 * only after the owner ticks it.
 */

/** One tool of a connected remote server, as the Connectors screen lists it. */
export const McpConnectorToolView = z.object({
  /** BokyBot's name: `mcp_<connector>_<tool>`. */
  name: ToolName,
  /** The server's own title, cleaned and clipped; untrusted text, shown as text. */
  title: z.string().min(1).max(160),
  /** BokyBot's classification: `write` asks, `read` does not. Never the server's. */
  risk: z.enum(["read", "write"]),
  /**
   * The server itself says this tool changes things (`readOnlyHint: false` or
   * `destructiveHint: true`), so it always asks and can't be marked read (CN-01a).
   */
  locked: z.boolean().optional(),
});
export type McpConnectorToolView = z.infer<typeof McpConnectorToolView>;

export const McpCatalogueId = z.enum([
  "bokydo",
  "custom",
  "google_gmail",
  "google_calendar",
  "google_drive",
  "google_docs",
  "google_sheets",
  "google_slides",
  "google_chat",
  "google_tasks",
  "google_contacts",
  "google_colab",
]);
export type McpCatalogueId = z.infer<typeof McpCatalogueId>;

/**
 * Official Google Cloud Project ID format (`x-goog-user-project` header):
 * 6–30 lowercase ASCII letters, digits, or hyphens, starting with a letter and ending with
 * a letter or digit. Rejects whitespace, control characters, CRLF, and header injection.
 */
export const GCP_PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
export const GcpProjectId = z
  .string()
  .trim()
  .regex(
    GCP_PROJECT_ID_RE,
    "Google Cloud Project ID must be 6–30 lowercase letters, digits, or hyphens, starting with a letter and ending with a letter or digit.",
  );
export type GcpProjectId = z.infer<typeof GcpProjectId>;

/**
 * Fixed `McpServerName`-compatible slugs (`^[a-z][a-z0-9]{0,15}$`) for built-in MCP
 * presets, shared between the Hub and UI so `mcp_<slug>_<tool>` names stay in exact
 * agreement and within the 64-character tool-name limit.
 */
export const MCP_CATALOGUE_SLUGS: Readonly<
  Partial<Record<McpCatalogueId, string>>
> = {
  bokydo: "bokydo",
  google_gmail: "ggmail",
  google_calendar: "gcalendar",
  google_drive: "gdrive",
  google_docs: "gdocs",
  google_sheets: "gsheets",
  google_slides: "gslides",
  google_chat: "gchat",
  google_tasks: "gtasks",
  google_contacts: "gcontacts",
  google_colab: "gcolab",
};

/** True for official Google MCP catalogue presets (Workspace and Colab). */
export function isGoogleMcpCatalogue(id: McpCatalogueId): boolean {
  return id.startsWith("google_");
}

/** One connected remote MCP server. Never its token or client secret. */
export const McpConnectorView = z.object({
  id: ConnectorId,
  /** The catalogue entry it came from, or `custom` for "Add an MCP server by address". */
  catalogueId: McpCatalogueId,
  /** A person-facing name: "BokyDo", "Google Gmail", or the server's host. */
  name: z.string().min(1).max(120),
  /** The endpoint the Hub calls, `https:` only, without a user, query or fragment. */
  address: z.string().min(1).max(2048),
  toolCount: z.number().int().min(0).max(128),
  /**
   * CN-01b: `needs_sign_in` means the OAuth sign-in ended (the refresh token expired or was
   * revoked), so the tile shows "Sign in again" and nothing is called until it is done.
   */
  status: z.enum(["connected", "error", "needs_sign_in"]),
  /** How this server is authenticated (`oauth`, `token`, or anonymous `none`). */
  authKind: z.enum(["none", "token", "oauth"]).optional(),
  /** Non-secret OAuth client id saved for this connector, when present (helps re-auth UX). */
  clientId: z.string().min(1).max(256).optional(),
  /** True when a confidential OAuth client secret is sealed in the Secret Vault. */
  hasClientSecret: z.boolean().optional(),
  /** Optional Google Cloud Quota Project ID sent via `x-goog-user-project` (non-secret). */
  quotaProject: GcpProjectId.optional(),
  /** Why the last refresh failed, in plain words; never a token. */
  lastError: z.string().min(1).max(300).optional(),
  /** The tools a bot may be offered, at most 128. */
  tools: z.array(McpConnectorToolView).max(128).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  lastUsedAt: Timestamp.optional(),
});
export type McpConnectorView = z.infer<typeof McpConnectorView>;

/** One tile under "MCP servers": BokyDo, official Google Workspace presets, and custom. */
export const McpCatalogueEntry = z.object({
  id: McpCatalogueId,
  name: z.string().min(1).max(64),
  /** One emoji, so the grid reads without an icon font. */
  icon: z.string().min(1).max(16),
  /** One line on what it gives the user's bots. */
  blurb: z.string().min(1).max(300),
  /** Optional short badge shown next to the preset name (e.g. "Official Google MCP"). */
  badge: z.string().min(1).max(48).optional(),
  /** Fixed or pre-filled official endpoint URL for this preset, when applicable. */
  defaultAddress: z.string().min(1).max(2048).optional(),
  /** What the address field asks for, in a person's words. */
  addressLabel: z.string().min(1).max(80),
  addressHint: z.string().max(300).optional(),
  tokenLabel: z.string().min(1).max(80),
  /** Where the token is made; one line, plain words. */
  tokenHint: z.string().max(600).optional(),
  tokenRequired: z.boolean(),
  /**
   * CN-01b: the tile offers "Sign in" (the MCP authorization flow) as its primary action,
   * with "Use a personal access token instead" as the small print. A server without this
   * flag is still asked for its metadata when it answers 401 (the generic tile), so a
   * server that supports sign-in works without a catalogue change.
   */
  signIn: z.boolean().optional(),
  /** True when this preset uses OAuth exclusively (no PAT fallback, never anonymous). */
  oauthOnly: z.boolean().optional(),
  /** True when this preset requires a static confidential OAuth client ID + client secret. */
  confidentialClient: z.boolean().optional(),
  /** True when authorization should request offline refresh tokens (`access_type=offline`). */
  offlineAccess: z.boolean().optional(),
  /** True when this preset supports a Google Cloud Quota Project ID (`x-goog-user-project`). */
  quotaProject: z.boolean().optional(),
  /** Curated default OAuth scopes preferred over requesting every `scopes_supported` entry. */
  defaultScopes: z.array(z.string().min(1).max(160)).max(32).optional(),
  /** Plain-English setup instructions shown in the preset's connect form. */
  setupSteps: z.array(z.string().min(1).max(400)).max(12).optional(),
  /** Optional HTTPS link to the provider's OAuth client setup console. */
  setupUrl: z.string().max(2048).optional(),
  /** Optional concise data-retention / disconnect-cleanup note for this preset. */
  retentionNote: z.string().min(1).max(400).optional(),
  /** Optional warning shown when confirming disconnect (for example, active cloud runtimes). */
  disconnectWarning: z.string().min(1).max(500).optional(),
  /**
   * CN-01b: a client id registered once for this server, for a server whose authorization
   * server has no dynamic registration (RFC 7591). A public client: not a secret.
   */
  clientId: z.string().min(1).max(256).optional(),
});
export type McpCatalogueEntry = z.infer<typeof McpCatalogueEntry>;

/**
 * What `mcp.add` takes. The address is the one a person knows ("https://todo.example.com");
 * the Hub works out the MCP endpoint (`/mcp` when there is no path). A token is optional
 * for a server that needs none. `clientId` / `clientSecret` are used for OAuth servers
 * without dynamic registration or that require a confidential client (such as Google
 * Workspace MCP servers); `clientSecret` is sealed in the Secret Vault and never returned.
 */
export const McpConnectorAddParams = z.object({
  catalogue: McpCatalogueId,
  address: z.string().trim().min(1).max(2048),
  token: z.string().min(1).max(4096).optional(),
  clientId: z.string().trim().min(1).max(256).optional(),
  clientSecret: z.string().min(1).max(4096).optional(),
  quotaProject: GcpProjectId.optional(),
});
export type McpConnectorAddParams = z.infer<typeof McpConnectorAddParams>;

/**
 * CN-01b: start signing in to a remote MCP server. Either a new server (`catalogue` and
 * `address`, exactly as the tile asked) or a saved one (`id`, from its "Sign in again"
 * button). `clientId` and `clientSecret` supply static OAuth credentials for servers
 * without dynamic registration or requiring confidential clients. `quotaProject` sets or
 * clears (`null`) the optional Google Cloud Quota Project ID (`x-goog-user-project`).
 */
export const McpSignInParams = z.object({
  id: ConnectorId.optional(),
  catalogue: McpCatalogueId.optional(),
  address: z.string().trim().min(1).max(2048).optional(),
  clientId: z.string().trim().min(1).max(256).optional(),
  clientSecret: z.string().min(1).max(4096).optional(),
  quotaProject: GcpProjectId.nullable().optional(),
});
export type McpSignInParams = z.infer<typeof McpSignInParams>;

/**
 * CN-01b: the authorization URL to open in a new tab. It carries the client id, state and
 * PKCE challenge; no token. `https:` only, and the Hub refuses anything else.
 */
export const McpSignInResult = z.object({
  authorizeUrl: z.string().min(1).max(4096),
});
export type McpSignInResult = z.infer<typeof McpSignInResult>;

/**
 * Per-user saved Google OAuth client configuration (paste-once, reuse across all official
 * Google Workspace & Colab MCP presets). Never contains the client secret.
 */
export const GoogleOAuthClientView = z.object({
  configured: z.boolean(),
  clientId: z.string().min(1).max(256).optional(),
  hasClientSecret: z.boolean(),
  updatedAt: Timestamp.optional(),
});
export type GoogleOAuthClientView = z.infer<typeof GoogleOAuthClientView>;

/**
 * Save or update the caller's reusable Google OAuth client credentials.
 * `clientSecret` is sealed in the Secret Vault and never returned on views or events.
 * When updating an existing saved client with the same `clientId`, `clientSecret` may be
 * omitted to retain the sealed secret.
 */
export const GoogleOAuthSetParams = z.object({
  clientId: z.string().trim().min(1).max(256),
  clientSecret: z.string().min(1).max(4096).optional(),
});
export type GoogleOAuthSetParams = z.infer<typeof GoogleOAuthSetParams>;

/*
 * BE-01/BE-02: bot email through AgentMail or Purelymail (SMTP + configurable POP3/IMAP).
 * Credentials live in the Secret Vault, never in a view, result or event.
 */

export const BotEmailProvider = z.enum(["agentmail", "purelymail"]);
export type BotEmailProvider = z.infer<typeof BotEmailProvider>;

export const BotEmailInboundProtocol = z.enum(["pop3", "imap"]);
export type BotEmailInboundProtocol = z.infer<typeof BotEmailInboundProtocol>;

/** One bot's address, as Bot settings → Email shows it. */
export const BotEmailView = z.object({
  botId: BotId,
  /** Which bot-email provider powers this address (`agentmail` when absent on older rows). */
  provider: BotEmailProvider.optional(),
  /** The full address, e.g. `boss@agentmail.to` or `boss@yourdomain.com`. */
  address: z.string().min(3).max(320),
  status: z.enum(["connected", "error"]),
  /** Why the last check failed, in plain words; never the key or password. */
  lastError: z.string().min(1).max(300).optional(),
  /** The last mail the Hub saw for this inbox, for the topic's "waiting" line. */
  lastSeenAt: Timestamp.optional(),
  /**
   * BE-05: the inbox was made elsewhere (AgentMail's console) and only attached here, so
   * removing it here never deletes it at AgentMail.
   */
  attached: z.boolean().optional(),
  /** Purelymail inbound protocol (`pop3` or `imap`). */
  protocol: BotEmailInboundProtocol.optional(),
  /** Whether fetched emails are deleted from the Purelymail server after durable local ingestion. */
  deleteAfterFetch: z.boolean().optional(),
  /** IMAP folder polled when `protocol` is `imap`. */
  imapFolder: z.string().min(1).max(128).optional(),
  /** Poll interval in seconds for Purelymail inboxes. */
  pollIntervalSec: z.number().int().min(30).max(3600).optional(),
  smtpHost: SecretHost.optional(),
  smtpPort: z.number().int().min(1).max(65_535).optional(),
  inboundHost: SecretHost.optional(),
  inboundPort: z.number().int().min(1).max(65_535).optional(),
  /** Login username when distinct from or explicit alongside `address` (never a secret). */
  username: z.string().min(1).max(320).optional(),
  /** Last time Purelymail polling checked this inbox. */
  lastCheckedAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type BotEmailView = z.infer<typeof BotEmailView>;

export const BotEmailPurelymailTestParams = z.object({
  /** When set without `password`, tests the saved vault password for this bot's inbox. */
  botId: BotId.optional(),
  address: z.string().trim().min(3).max(320),
  /** Untrimmed: an app password may end in a space. */
  password: z.string().min(1).max(4096).optional(),
  username: z.string().trim().min(1).max(320).optional(),
  protocol: BotEmailInboundProtocol.optional(),
  imapFolder: z.string().trim().min(1).max(128).optional(),
  smtpHost: SecretHost.optional(),
  smtpPort: z.number().int().min(1).max(65_535).optional(),
  inboundHost: SecretHost.optional(),
  inboundPort: z.number().int().min(1).max(65_535).optional(),
});
export type BotEmailPurelymailTestParams = z.infer<
  typeof BotEmailPurelymailTestParams
>;

export const BotEmailPurelymailConnectParams = z
  .object({
    botId: BotId,
    address: z.string().trim().min(3).max(320),
    /** Untrimmed: an app password may end in a space. Mutually exclusive with `apiKeyVaultItemId`. */
    password: z.string().min(1).max(4096).optional(),
    /**
     * Secret Vault handle (`vlt_…`) for an active Purelymail Admin API key bound to
     * `purelymail.com`. When set, the Hub calls Purelymail's `createAppPassword` API
     * server-side, tests POP3/IMAP + SMTP, and seals the minted app password straight
     * into the Secret Vault without ever returning it to the browser.
     */
    apiKeyVaultItemId: SecretHandle.optional(),
    username: z.string().trim().min(1).max(320).optional(),
    displayName: z.string().trim().min(1).max(200).optional(),
    protocol: BotEmailInboundProtocol.optional(),
    deleteAfterFetch: z.boolean().optional(),
    imapFolder: z.string().trim().min(1).max(128).optional(),
    pollIntervalSec: z.number().int().min(30).max(3600).optional(),
    smtpHost: SecretHost.optional(),
    smtpPort: z.number().int().min(1).max(65_535).optional(),
    inboundHost: SecretHost.optional(),
    inboundPort: z.number().int().min(1).max(65_535).optional(),
  })
  .superRefine((val, ctx) => {
    const hasPassword = val.password !== undefined;
    const hasVaultKey = val.apiKeyVaultItemId !== undefined;
    if (!hasPassword && !hasVaultKey) {
      ctx.addIssue({
        code: "custom",
        path: ["password"],
        message:
          "Provide an app password or select a Purelymail API key from the Secret Vault.",
      });
    } else if (hasPassword && hasVaultKey) {
      ctx.addIssue({
        code: "custom",
        path: ["apiKeyVaultItemId"],
        message:
          "Provide either an app password or a Secret Vault API key, not both.",
      });
    }
  });
export type BotEmailPurelymailConnectParams = z.infer<
  typeof BotEmailPurelymailConnectParams
>;

export const BotEmailPurelymailUpdateParams = z
  .object({
    botId: BotId,
    address: z.string().trim().min(3).max(320).optional(),
    /** Untrimmed: an app password may end in a space. Mutually exclusive with `apiKeyVaultItemId`. */
    password: z.string().min(1).max(4096).optional(),
    /**
     * Secret Vault handle (`vlt_…`) for an active Purelymail Admin API key bound to
     * `purelymail.com`. When set, the Hub mints and rotates to a fresh app password
     * server-side without ever returning it to the browser.
     */
    apiKeyVaultItemId: SecretHandle.optional(),
    /** `null` resets login username back to `address`. */
    username: z.string().trim().min(1).max(320).nullable().optional(),
    displayName: z.string().trim().min(1).max(200).optional(),
    protocol: BotEmailInboundProtocol.optional(),
    deleteAfterFetch: z.boolean().optional(),
    imapFolder: z.string().trim().min(1).max(128).optional(),
    pollIntervalSec: z.number().int().min(30).max(3600).optional(),
    smtpHost: SecretHost.optional(),
    smtpPort: z.number().int().min(1).max(65_535).optional(),
    inboundHost: SecretHost.optional(),
    inboundPort: z.number().int().min(1).max(65_535).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.password !== undefined && val.apiKeyVaultItemId !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["apiKeyVaultItemId"],
        message:
          "Provide either an app password or a Secret Vault API key, not both.",
      });
    }
  });
export type BotEmailPurelymailUpdateParams = z.infer<
  typeof BotEmailPurelymailUpdateParams
>;

export const BotEmailPurelymailSyncResult = z.object({
  inbox: BotEmailView,
  fetched: z.number().int().min(0),
  ingested: z.number().int().min(0),
  deleted: z.number().int().min(0),
});
export type BotEmailPurelymailSyncResult = z.infer<
  typeof BotEmailPurelymailSyncResult
>;

/** One of the owner's own addresses: only a verified one may instruct a bot by mail. */
export const OwnerEmailAddressView = z.object({
  id: EmailAddressId,
  address: z.string().min(3).max(320),
  verified: z.boolean(),
  createdAt: Timestamp,
  verifiedAt: Timestamp.optional(),
});
export type OwnerEmailAddressView = z.infer<typeof OwnerEmailAddressView>;

/**
 * BE-05: what the saved key can reach at AgentMail. An organization key reaches every
 * inbox in the account; a pod key only its pod's inboxes; an inbox key only its one inbox,
 * whose address is shown so Bot → Email can offer it for the bot. No AgentMail id is in
 * this view.
 */
export const AgentMailKeyScopeView = z.object({
  type: z.enum(["organization", "pod", "inbox"]),
  /** For an inbox key: the address it belongs to. */
  address: z.string().min(3).max(320).optional(),
});
export type AgentMailKeyScopeView = z.infer<typeof AgentMailKeyScopeView>;

/**
 * The bot-email section's whole state. `connected` means a verified AgentMail key is
 * saved; without one the section asks for a key, and `inboxes` is empty.
 */
export const AgentMailStatusView = z.object({
  connected: z.boolean(),
  status: z.enum(["connected", "error"]).optional(),
  lastError: z.string().min(1).max(300).optional(),
  /** BE-05: the reach of the saved key, absent when none is saved. */
  keyScope: AgentMailKeyScopeView.optional(),
  inboxes: z.array(BotEmailView).max(100),
  addresses: z.array(OwnerEmailAddressView).max(50),
  updatedAt: Timestamp.optional(),
});
export type AgentMailStatusView = z.infer<typeof AgentMailStatusView>;
