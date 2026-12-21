/** Per-Bot Messaging Gateways public barrel. */
export {
  computeApprovalCallbackMac,
  formatApprovalPromptText,
  formatApprovalResolvedText,
  GATEWAY_APPROVAL_CALLBACK_PREFIX,
  generateShortCode,
  INTERACTIVE_APPROVAL_PLATFORMS,
  isApprovalCommandText,
  normalizeShortCode,
  parseApprovalCommandText,
  verifyGatewayApprovalAction,
} from "./approvals-bridge.ts";
export {
  createWhatsAppAuthKv,
  extractGatewaySecrets,
  formatAuthHint,
  GATEWAY_CREDENTIAL_KIND,
  GATEWAY_WHATSAPP_DEK_KIND,
  openGatewayCredentials,
  sealGatewayCredentials,
  shredGatewayVaultRef,
} from "./credentials.ts";
export {
  createGatewayManager,
  type GatewayDispatch,
  type GatewayManager,
  type GatewayManagerOptions,
} from "./manager.ts";
export { type GatewayRoutesOptions, gatewayRoutes } from "./routes.ts";
export {
  type AccessDecision,
  type AccessPolicy,
  cleanOneLine,
  createGatewayRateLimiter,
  evaluateInboundAccess,
  evaluateInboundTrust,
  formatInboundGatewayText,
  type InboundTrustDecision,
  isApprovedSender,
  isAuthorizedApprover,
  scrubGatewayOutbound,
} from "./security.ts";
export {
  type GatewayApprovalRow,
  type GatewayApprovalStatus,
  type GatewayBlockedRow,
  type GatewayRow,
  type GatewayStore,
  type GatewayThreadRow,
  gatewayStore,
} from "./store.ts";
export {
  BOT_GATEWAY_SEND_TOOL,
  BOT_GATEWAYS_LIST_TOOL,
  gatewayTools,
} from "./tools.ts";
export * from "./types.ts";
