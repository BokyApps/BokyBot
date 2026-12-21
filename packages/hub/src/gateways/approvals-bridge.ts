/**
 * Gateway approvals bridge: HMAC callback MACs, Crockford Base32 short codes,
 * scrubbed card formatting, and 4-wall approval verification.
 */
import { createHmac, randomBytes as cryptoRandomBytes } from "node:crypto";
import { COMPUTER_USE_SESSION_TOOLS } from "@bokybot/node/tools";
import {
  type Approval,
  ApprovalId,
  type BotGatewayId,
  type BotId,
  type ConversationId,
  ErrorCode,
  type GatewayBlockedReason,
  type GatewayPlatform,
  RpcError,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import { digestsEqual } from "../bridge/tokens.ts";
import type { Logger } from "../log.ts";
import { isAuthorizedApprover } from "./security.ts";
import {
  type GatewayApprovalRow,
  type GatewayRow,
  type GatewayStore,
  parseGatewayStringList,
} from "./store.ts";
import type {
  GatewayInboundApprovalAction,
  GatewaySessionHandle,
} from "./types.ts";

export const GATEWAY_APPROVAL_CALLBACK_PREFIX = "boky_apr:";

const SHORT_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SHORT_CODE_LEN = 6;
const APPROVAL_CMD_RE = /^\s*(approve|deny)\s+([0-9A-Za-z]{6})\s*$/i;

/** Platforms that render interactive Approve/Deny buttons natively. */
export const INTERACTIVE_APPROVAL_PLATFORMS: ReadonlySet<GatewayPlatform> =
  new Set(["telegram", "discord", "slack"]);

export function computeApprovalCallbackMac(
  hmacKey: Uint8Array,
  gatewayId: BotGatewayId,
  approvalId: ApprovalId,
  argsHash: string,
): string {
  return createHmac("sha256", hmacKey)
    .update(`${gatewayId}:${approvalId}:${argsHash}`, "utf8")
    .digest()
    .subarray(0, 16)
    .toString("base64url");
}

export function normalizeShortCode(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replaceAll("O", "0")
    .replaceAll("I", "1")
    .replaceAll("L", "1");
  if (cleaned.length !== SHORT_CODE_LEN) return null;
  for (const ch of cleaned) {
    if (!SHORT_CODE_ALPHABET.includes(ch)) return null;
  }
  return cleaned;
}

export function generateShortCode(
  isTaken: (code: string) => boolean,
  random: (n: number) => Uint8Array = (n) => cryptoRandomBytes(n),
): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    const bytes = random(SHORT_CODE_LEN);
    let code = "";
    for (let i = 0; i < SHORT_CODE_LEN; i++) {
      code += SHORT_CODE_ALPHABET[(bytes[i] ?? 0) & 31] ?? "0";
    }
    if (!isTaken(code)) return code;
  }
  throw new Error("could not allocate unique approval short code");
}

export function parseApprovalCommandText(
  text: string,
): { decision: "approve" | "deny"; shortCode: string } | null {
  const m = APPROVAL_CMD_RE.exec(text);
  if (!m) return null;
  const rawDecision = m[1]?.toLowerCase();
  const rawCode = m[2];
  if (!rawCode || (rawDecision !== "approve" && rawDecision !== "deny")) {
    return null;
  }
  const shortCode = normalizeShortCode(rawCode);
  if (!shortCode) return null;
  return { decision: rawDecision, shortCode };
}

export function isApprovalCommandText(text: string): boolean {
  return parseApprovalCommandText(text) !== null;
}

export function formatApprovalPromptText(input: {
  approval: Approval;
  platform: GatewayPlatform;
  shortCode: string;
  nowMs: number;
  scrub: (text: string) => string;
}): string {
  const { approval, platform, shortCode, nowMs, scrub } = input;
  const ttlSec = Math.max(1, Math.ceil((approval.expiresAt - nowMs) / 1000));
  const ttlLabel = ttlSec >= 60 ? `${Math.ceil(ttlSec / 60)}m` : `${ttlSec}s`;
  const riskLabel = approval.risk.toUpperCase();
  const lines = [
    `Approval needed [${riskLabel}]: ${scrub(approval.tool)}`,
    `Summary: ${scrub(approval.summary)}`,
  ];
  if (approval.deviceId) {
    lines.push(`Device: ${scrub(approval.deviceId)}`);
  }
  if (approval.bossReason) {
    lines.push(`Reason: ${scrub(approval.bossReason)}`);
  }
  if (platform === "ntfy") {
    lines.push(
      `Approve or deny this request inside the BokyBot app. · Expires in ${ttlLabel}`,
    );
  } else {
    lines.push(`Code: ${shortCode} · Expires in ${ttlLabel}`);
    if (!INTERACTIVE_APPROVAL_PLATFORMS.has(platform)) {
      lines.push(`Reply "approve ${shortCode}" or "deny ${shortCode}"`);
    }
  }
  return scrub(lines.join("\n"));
}

export function formatApprovalResolvedText(input: {
  approval: Approval;
  finalStatus: "approved" | "denied" | "expired" | "cancelled";
  scrub: (text: string) => string;
}): string {
  const { approval, finalStatus, scrub } = input;
  const label =
    finalStatus === "approved"
      ? "Approved"
      : finalStatus === "denied"
        ? "Denied"
        : finalStatus === "expired"
          ? "Expired"
          : "Cancelled";
  return scrub(
    `Approval ${label}: ${approval.tool}\nSummary: ${approval.summary}`,
  );
}

export type ApprovalVerifyResult =
  | { ok: true; row: GatewayApprovalRow; approval: Approval }
  | {
      ok: false;
      reason:
        | "approver_not_allowed"
        | "not_found"
        | "wrong_chat"
        | "bad_mac"
        | "expired"
        | "already_resolved";
      toast: string;
    };

/**
 * Verifies walls 1–3 before dispatching `approval.respond` (wall 4 executes atomically in manager).
 * - Wall 1: sender is in `approverSenders` (fail-closed if empty, '*' forbidden).
 * - Wall 2: pending `bot_gateway_approvals` row belongs to this binding, user, bot, and chat (or approver DM).
 * - Wall 3: timing-safe HMAC `callback_mac` (for buttons) or active `short_code` match + expiry check.
 */
export function verifyGatewayApprovalAction(input: {
  store: GatewayStore;
  getLiveApproval: (userId: UserId, id: ApprovalId) => Approval | null;
  hmacKey: Uint8Array;
  binding: {
    id: BotGatewayId;
    userId: UserId;
    botId: BotId;
    platform?: GatewayPlatform;
    approverSenders: readonly string[];
  };
  event: GatewayInboundApprovalAction;
  chatKind?: "dm" | "group";
  nowMs: number;
}): ApprovalVerifyResult {
  const { store, getLiveApproval, hmacKey, binding, event, chatKind, nowMs } =
    input;

  // ntfy cannot authenticate inbound publisher identities, and "anonymous" is never a valid approver.
  if (binding.platform === "ntfy" || event.senderId === "anonymous") {
    return {
      ok: false,
      reason: "approver_not_allowed",
      toast:
        "Approvals cannot be confirmed from ntfy or anonymous senders. Please approve inside BokyBot.",
    };
  }

  // Wall 1: strict approver allowlist (fail-closed if empty)
  if (
    !isAuthorizedApprover(
      binding.approverSenders,
      event.senderId,
      binding.platform,
    )
  ) {
    return {
      ok: false,
      reason: "approver_not_allowed",
      toast: "You are not authorized to approve actions on this gateway.",
    };
  }

  // Wall 2: lookup & ownership
  let row: GatewayApprovalRow | null = null;
  let viaCallback = false;
  if (event.approvalId !== undefined) {
    viaCallback = true;
    const parsedId = ApprovalId.safeParse(event.approvalId);
    row = parsedId.success ? store.getApproval(parsedId.data) : null;
  } else if (event.shortCode !== undefined) {
    const normalized = normalizeShortCode(event.shortCode);
    if (!normalized) {
      return {
        ok: false,
        reason: "not_found",
        toast: "Invalid approval code.",
      };
    }
    row = store.getPendingApprovalByCode(binding.id, normalized);
  }

  if (
    !row ||
    row.gateway_id !== binding.id ||
    row.user_id !== binding.userId ||
    row.bot_id !== binding.botId
  ) {
    return {
      ok: false,
      reason: "not_found",
      toast: "Approval request not found.",
    };
  }

  if (row.status !== "pending") {
    return {
      ok: false,
      reason: "already_resolved",
      toast: `This approval was already ${row.status}.`,
    };
  }

  const sameChat = event.externalChatId === row.external_chat_id;
  const approverDm = chatKind === "dm";
  if (!sameChat && !approverDm) {
    return {
      ok: false,
      reason: "wrong_chat",
      toast: "This approval belongs to another chat.",
    };
  }

  // Wall 3: expiry + cryptographic MAC / short-code match
  if (nowMs >= row.expires_at) {
    return {
      ok: false,
      reason: "expired",
      toast: "This approval request has expired.",
    };
  }

  const live = getLiveApproval(binding.userId, row.approval_id);
  if (live?.status !== "pending") {
    return {
      ok: false,
      reason: "already_resolved",
      toast: "This approval is no longer pending.",
    };
  }

  if (viaCallback) {
    if (
      !event.callbackMac ||
      !digestsEqual(row.callback_mac, event.callbackMac)
    ) {
      return {
        ok: false,
        reason: "bad_mac",
        toast: "Invalid approval token.",
      };
    }
    const expectedMac = computeApprovalCallbackMac(
      hmacKey,
      binding.id,
      row.approval_id,
      live.argsHash,
    );
    if (!digestsEqual(expectedMac, event.callbackMac)) {
      return {
        ok: false,
        reason: "bad_mac",
        toast: "Approval verification failed.",
      };
    }
  } else {
    const normalized = normalizeShortCode(event.shortCode ?? "");
    if (!normalized || !digestsEqual(row.short_code, normalized)) {
      return {
        ok: false,
        reason: "bad_mac",
        toast: "Invalid approval code.",
      };
    }
  }

  return { ok: true, row, approval: live };
}

export interface GatewayApprovalBridgeDeps {
  store: GatewayStore;
  getLiveApproval: (userId: UserId, id: ApprovalId) => Approval | null;
  isGatewayRun?: (runId: RunId, conversationId?: ConversationId) => boolean;
  getSession: (
    gatewayId: BotGatewayId,
  ) => { handle: GatewaySessionHandle | null; signal: AbortSignal } | undefined;
  getDispatch: () =>
    | ((
        userId: UserId,
        method: string,
        params: Record<string, unknown>,
      ) => Promise<unknown>)
    | undefined;
  scrubForRow: (row: GatewayRow, text: string) => string;
  recordBlocked: (
    row: GatewayRow,
    input: {
      senderId: string;
      senderLabel?: string;
      externalChatId: string;
      chatKind: "dm" | "group";
      reason: GatewayBlockedReason;
    },
  ) => void;
  hmacKey: Uint8Array;
  logger: Logger;
  now: () => number;
  random: (n: number) => Uint8Array;
  sendTimeoutMs: number;
}

export function createGatewayApprovalBridge(deps: GatewayApprovalBridgeDeps) {
  const resolving = new Set<ApprovalId>();

  return {
    async onRequested(userId: UserId, approval: Approval): Promise<void> {
      const thread = deps.store.getThreadByConversation(
        approval.conversationId,
      );
      if (!thread || thread.user_id !== userId) return;
      const row = deps.store.get(userId, thread.gateway_id);
      if (row?.enabled !== 1) return;
      // Do not bridge owner in-app (untainted) approvals into external chats unless
      // the run originated from a gateway turn or owner-reply forwarding is enabled.
      if (
        deps.isGatewayRun &&
        !deps.isGatewayRun(approval.runId, approval.conversationId) &&
        row.forward_owner_replies !== 1
      ) {
        return;
      }
      const active = deps.getSession(row.id);
      if (!active?.handle) return;

      const shortCode = generateShortCode(
        (code) => deps.store.getPendingApprovalByCode(row.id, code) !== null,
        deps.random,
      );
      const callbackMac = computeApprovalCallbackMac(
        deps.hmacKey,
        row.id,
        approval.id,
        approval.argsHash,
      );
      const at = deps.now();
      deps.store.insertApproval({
        approval_id: approval.id,
        user_id: userId,
        gateway_id: row.id,
        bot_id: row.bot_id,
        conversation_id: approval.conversationId,
        run_id: approval.runId,
        external_chat_id: thread.external_chat_id,
        external_thread_id: thread.external_thread_id,
        external_message_id: null,
        short_code: shortCode,
        callback_mac: callbackMac,
        status: "pending",
        created_at: at,
        expires_at: approval.expiresAt,
        resolved_at: null,
      });

      const isNtfy = row.platform === "ntfy";
      const text = formatApprovalPromptText({
        approval,
        platform: row.platform,
        shortCode: isNtfy ? "" : shortCode,
        nowMs: at,
        scrub: (s) => deps.scrubForRow(row, s),
      });
      try {
        const sent = await active.handle.sendApprovalPrompt(
          {
            approvalId: approval.id,
            shortCode: isNtfy ? "" : shortCode,
            callbackMac: isNtfy ? "" : callbackMac,
            externalChatId: thread.external_chat_id,
            externalThreadId: thread.external_thread_id,
            text,
            expiresAt: approval.expiresAt,
          },
          AbortSignal.any([
            active.signal,
            AbortSignal.timeout(deps.sendTimeoutMs),
          ]),
        );
        if (sent.externalMessageId) {
          deps.store.setApprovalMessageId(approval.id, sent.externalMessageId);
        }
      } catch (err) {
        deps.logger.warn("gateway: failed to send approval prompt", {
          gatewayId: row.id,
          approvalId: approval.id,
          error: deps.scrubForRow(
            row,
            err instanceof Error ? err.message : String(err),
          ),
        });
      }
    },

    async onResolved(userId: UserId, approval: Approval): Promise<void> {
      const aprRow = deps.store.getApproval(approval.id);
      if (!aprRow || aprRow.user_id !== userId) return;
      const finalStatus =
        approval.status === "approved" ||
        approval.status === "denied" ||
        approval.status === "expired" ||
        approval.status === "cancelled"
          ? approval.status
          : "cancelled";
      deps.store.transitionApproval(approval.id, finalStatus, deps.now());

      const row = deps.store.get(userId, aprRow.gateway_id);
      if (!row) return;
      const active = deps.getSession(row.id);
      if (
        !aprRow.external_message_id ||
        !active?.handle?.updateApprovalPrompt
      ) {
        return;
      }

      const text = formatApprovalResolvedText({
        approval,
        finalStatus,
        scrub: (s) => deps.scrubForRow(row, s),
      });
      try {
        await active.handle.updateApprovalPrompt(
          {
            approvalId: approval.id,
            externalChatId: aprRow.external_chat_id,
            externalThreadId: aprRow.external_thread_id,
            externalMessageId: aprRow.external_message_id,
            text,
            finalStatus,
          },
          AbortSignal.any([
            active.signal,
            AbortSignal.timeout(deps.sendTimeoutMs),
          ]),
        );
      } catch (err) {
        deps.logger.warn("gateway: failed to update approval card", {
          gatewayId: row.id,
          approvalId: approval.id,
          error: deps.scrubForRow(
            row,
            err instanceof Error ? err.message : String(err),
          ),
        });
      }
    },

    async handleAction(
      row: GatewayRow,
      event: GatewayInboundApprovalAction,
      chatKind: "dm" | "group" | undefined,
    ): Promise<void> {
      const verified = verifyGatewayApprovalAction({
        store: deps.store,
        getLiveApproval: deps.getLiveApproval,
        hmacKey: deps.hmacKey,
        binding: {
          id: row.id,
          userId: row.user_id,
          botId: row.bot_id,
          platform: row.platform,
          approverSenders: parseGatewayStringList(row.approver_senders_json),
        },
        event,
        ...(chatKind !== undefined ? { chatKind } : {}),
        nowMs: deps.now(),
      });
      if (!verified.ok) {
        if (verified.reason === "approver_not_allowed") {
          deps.recordBlocked(row, {
            senderId: event.senderId,
            ...(event.senderLabel ? { senderLabel: event.senderLabel } : {}),
            externalChatId: event.externalChatId,
            chatKind: chatKind ?? "dm",
            reason: "approver_not_allowed",
          });
        }
        await event.ack?.(verified.toast).catch(() => {});
        return;
      }

      const dispatch = deps.getDispatch();
      if (!dispatch) {
        await event
          .ack?.("Approval dispatch is unavailable right now.")
          .catch(() => {});
        return;
      }
      const { approval } = verified;
      if (resolving.has(approval.id)) {
        await event
          .ack?.("Approval is already being processed.")
          .catch(() => {});
        return;
      }
      resolving.add(approval.id);
      const useScreenSession =
        event.decision === "approve" &&
        approval.permissionGrant === undefined &&
        approval.deviceId !== undefined &&
        approval.privileged !== true &&
        (COMPUTER_USE_SESSION_TOOLS as readonly string[]).includes(
          approval.tool,
        );
      const scope = useScreenSession ? "screen_session" : "once";
      try {
        await dispatch(row.user_id, "approval.respond", {
          approvalId: approval.id,
          argsHash: approval.argsHash,
          decision: event.decision,
          scope,
        });
        deps.store.transitionApproval(
          approval.id,
          event.decision === "approve" ? "approved" : "denied",
          deps.now(),
        );
        await event
          .ack?.(
            event.decision === "approve"
              ? useScreenSession
                ? "Approved — screen control for 10 minutes."
                : "Approved."
              : "Denied.",
          )
          .catch(() => {});
      } catch (err) {
        if (err instanceof RpcError && err.code === ErrorCode.ReauthRequired) {
          await event
            .ack?.(
              "This high-privilege action must be confirmed inside the BokyBot app.",
            )
            .catch(() => {});
        } else {
          const msg = deps.scrubForRow(
            row,
            err instanceof Error ? err.message : "Could not resolve approval.",
          );
          await event.ack?.(msg).catch(() => {});
        }
      } finally {
        resolving.delete(approval.id);
      }
    },
  };
}
