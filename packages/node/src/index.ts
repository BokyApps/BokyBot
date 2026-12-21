export * from "./android/index.ts";
export {
  AUDIT_FILE,
  type AuditEntry,
  AuditError,
  type AuditSink,
  type NodeAuditLog,
  openAuditLog,
} from "./audit.ts";
export {
  Backoff,
  DEFAULT_RECONNECT,
  type ReconnectOptions,
} from "./backoff.ts";
export * from "./browser/index.ts";
export {
  type BuiltinToolsHandle,
  type BuiltinToolsOptions,
  registerBuiltinTools,
} from "./builtins.ts";
export {
  type CallLink,
  type CallsOptions,
  type CancelReason,
  DEFAULT_CALLS,
} from "./calls.ts";
export * from "./coding-cli/index.ts";
export * from "./desktop/index.ts";
export * from "./desktop-box/index.ts";
export { collectDeviceInfo, NODE_VERSION } from "./device.ts";
export * from "./diagnostics/index.ts";
export { echoHandler, echoTool, registerEcho } from "./echo.ts";
export * from "./files/index.ts";
export * from "./gui/index.ts";
export {
  type DeviceIdentity,
  IDENTITY_FILE,
  IdentityError,
  loadIdentity,
  saveIdentity,
} from "./identity.ts";
export {
  type EnrollOptions,
  enrollHub,
  enrollLocalHub,
  hubInfo,
  JoinError,
  type JoinErrorCode,
  type JoinOptions,
  type JoinPromptInfo,
  joinHub,
  LOCAL_BOOTSTRAP_BOOT_ID_ENV,
  LOCAL_BOOTSTRAP_HEADER,
  LOCAL_BOOTSTRAP_PATH,
  LOCAL_BOOTSTRAP_SECRET_ENV,
  type LocalBootstrapOptions,
} from "./join.ts";
export { consoleLogger, type Logger, silentLogger } from "./log.ts";
export {
  loadMcpConfig,
  MCP_CONFIG_FILE,
  McpClient,
  McpConfig,
  McpConfigError,
  type McpServerConfig,
  type McpTools,
  startMcpServers,
} from "./mcp.ts";
export {
  type AuthParams,
  type AuthProvider,
  type FatalReason,
  Node,
  type NodeEvents,
  type NodeExit,
  NodeFatalError,
  type NodeIdentity,
  type NodeOptions,
  type NodeState,
} from "./node.ts";
export {
  checkPolicy,
  DEFAULT_POLICY,
  elevationDecision,
  loadNodePolicy,
  NodePolicy,
  POLICY_FILE,
  type PolicyDecision,
  PolicyError,
  SANDBOX_MODE_ORDER,
  type SandboxCeiling,
} from "./policy.ts";
export {
  DEFAULT_PROXY_TOKEN_TTL_MS,
  mintProxyToken,
} from "./proxy-token.ts";
export {
  createRedactor,
  holdBackLength,
  type MergedRedactor,
  REDACTED,
  type Redactor,
  type StreamPart,
  type StreamRelease,
  secretForms,
} from "./redact.ts";
export {
  type ProgressStream,
  type RegisterOptions,
  type ToolArgs,
  type ToolContext,
  type ToolHandler,
  type ToolOutput,
  ToolRegistry,
} from "./registry.ts";
export * from "./sandbox/index.ts";
export * from "./shell/index.ts";
export * from "./terminal/index.ts";
export {
  HubUrlError,
  isLoopbackHost,
  NODE_PATH,
  resolveHubUrl,
} from "./url.ts";

export const name = "@bokybot/node";
