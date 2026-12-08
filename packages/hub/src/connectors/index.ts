/**
 * CN-04a: settings-tile connectors, phase 1: an email account over IMAP/SMTP with an app
 * password, and a read-only calendar feed. Design: `docs/design/connectors.md` §2.
 */

export {
  type AgentMail,
  type AgentMailOptions,
  type AgentMailServiceEmail,
  type AgentMailStatusViewish,
  authenticatedSender,
  autoSubmitted,
  createAgentMail,
  DEFAULT_DAILY_SEND_CAP,
  parseMailbox,
  type WakeRun,
} from "./agentmail.ts";
export {
  AGENTMAIL_API_HOST,
  AGENTMAIL_WS_HOST,
  type AgentMailAbility,
  type AgentMailApi,
  AgentMailApiError,
  type AgentMailApiOptions,
  type AgentMailAttachment,
  type AgentMailAuthResults,
  type AgentMailErrorKind,
  type AgentMailIdentity,
  type AgentMailInbox,
  type AgentMailMessage,
  type AgentMailScopeType,
  type AgentMailSend,
  type AgentMailSent,
  type AgentMailSocket,
  type AgentMailSocketFactory,
  type AgentMailSocketOptions,
  agentMailSocketUrl,
  createAgentMailApi,
  defaultSocketFactory,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGES_PAGE,
} from "./agentmail-api.ts";
export {
  CALENDAR_CACHE_MS,
  type CalendarEvent,
  type CalendarReader,
  createCalendarReader,
  MAX_ICS_BYTES,
  normalizeFeedUrl,
  parseIcs,
} from "./calendar.ts";
export {
  COMPOSIO_READ_SLUGS,
  type Composio,
  type ComposioOptions,
  composioRepo,
  composioToolName,
  createComposio,
  MAX_COMPOSIO_TOOLS_PER_APP,
  MAX_COMPOSIO_TOOLS_PER_BOT,
} from "./composio.ts";
export {
  COMPOSIO_HOST,
  type ComposioAccount,
  type ComposioApi,
  ComposioApiError,
  type ComposioApiOptions,
  type ComposioErrorKind,
  type ComposioExecuteResult,
  type ComposioLink,
  type ComposioTool,
  type ComposioToolkit,
  createComposioApi,
} from "./composio-api.ts";
export {
  type AdvancedHint,
  advanceEmail,
  type InferOutcome,
  inferEmail,
} from "./infer.ts";
export {
  createRemoteMcp,
  MAX_MCP_TOOL_NAMES,
  MAX_MCP_TOOLS_PER_BOT,
  MCP_CATALOGUE,
  MCP_SIGN_IN_TTL_MS,
  type McpAddResult,
  mcpConnectorSlug,
  mcpServerRepo,
  mcpToolViewName,
  type RemoteMcp,
  type RemoteMcpOptions,
} from "./mcp.ts";
export {
  createMcpClient,
  MAX_MCP_BODY,
  MAX_MCP_RESULT,
  MCP_OFFERED_VERSION,
  MCP_PROTOCOL_VERSIONS,
  type McpAuthProbe,
  type McpCallResult,
  type McpClient,
  McpClientError,
  type McpClientErrorKind,
  type McpClientOptions,
  type McpProtocolVersion,
  type McpRemoteTool,
  type McpSession,
  normalizeMcpUrl,
  resourceMetadataOf,
  sseAnswer,
} from "./mcp-client.ts";
export {
  authorizationUrl,
  createMcpAuthClient,
  MAX_OAUTH_BODY,
  type McpAuthClient,
  type McpAuthDiscovery,
  McpAuthError,
  type McpAuthFailure,
  type McpAuthOptions,
  type McpOAuthTokens,
  newPkce,
  stateHash,
} from "./mcp-oauth.ts";
export {
  type Connectors,
  connectorsRepo,
  createConnectors,
  type ServiceCalendar,
  type ServiceEmail,
} from "./service.ts";
export {
  connectorCatalogue,
  EMAIL_PRESETS,
  type EmailPreset,
  type EmailSettings,
  presetForDomain,
  presetForMx,
} from "./settings.ts";
export {
  CALENDAR_TOOL_NAMES,
  type ConnectorToolsOptions,
  connectorTools,
  EMAIL_TOOL_NAMES,
} from "./tools.ts";
export {
  createImapTransport,
  type EmailMessage,
  type EmailSummary,
  type EmailTransport,
  EmailTransportError,
  type EmailTransportFactory,
  emailBodyText,
  imapTransportFactory,
  MAX_MESSAGE_BYTES,
  MAX_SEARCH_RESULTS,
  pinnedMailAddress,
} from "./transport.ts";
