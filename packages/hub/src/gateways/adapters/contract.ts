/**
 * Shared adapter contract helpers & canonical type re-exports for outbound gateway adapters.
 */
export type {
  GatewayConnectionStatus,
  GatewayCredentialsInput,
  GatewayPlatform,
  GatewayPlatformConfig,
} from "@bokybot/protocol";
export {
  type GatewayAdapter,
  type GatewayAdapterRegistry,
  type GatewayApprovalCardUpdate,
  type GatewayEncryptedKvStore,
  type GatewayInboundApprovalAction,
  type GatewayInboundAttachment,
  type GatewayInboundEvent,
  type GatewayInboundMessage,
  type GatewayOutboundApprovalPrompt,
  type GatewayOutboundAttachment,
  type GatewayOutboundMessage,
  type GatewayRuntimeContext,
  type GatewaySessionHandle,
  MAX_GATEWAY_ATTACHMENT_BYTES,
  MAX_GATEWAY_ATTACHMENTS_PER_MESSAGE,
  MAX_GATEWAY_TEXT_CHARS,
} from "../types.ts";

export const APPROVAL_CALLBACK_PREFIX = "boky_apr:";

/** Formats an interactive button callback payload (`boky_apr:<approvalId>:<callbackMac>`). */
export function formatApprovalCallback(
  approvalId: string,
  callbackMac: string,
  decision?: "approve" | "deny",
): string {
  const base = `${APPROVAL_CALLBACK_PREFIX}${approvalId}:${callbackMac}`;
  return decision ? `${base}:${decision}` : base;
}

/**
 * Parses an interactive button callback payload.
 * Accepts both:
 * - `boky_apr:<approvalId>:<callbackMac>` (decision supplied by button action/id)
 * - `boky_apr:<approvalId>:<callbackMac>:<approve|deny>` (decision embedded, e.g. Telegram 64-byte button)
 */
export function parseApprovalCallback(raw: string): {
  approvalId: string;
  callbackMac: string;
  decision?: "approve" | "deny";
} | null {
  if (!raw.startsWith(APPROVAL_CALLBACK_PREFIX)) return null;
  const rest = raw.slice(APPROVAL_CALLBACK_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 2 && parts.length !== 3) return null;
  const [approvalId, callbackMac, decision] = parts;
  if (!approvalId || !callbackMac) return null;
  if (parts.length === 3) {
    if (decision !== "approve" && decision !== "deny") return null;
    return { approvalId, callbackMac, decision };
  }
  return { approvalId, callbackMac };
}
