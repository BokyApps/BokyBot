/**
 * "Recent blocked IDs" discovery card for a gateway.
 * Blocked messages are never executed or downloaded; this helper lets the owner allow a
 * sender, group, or approver with one tap.
 */
import type {
  GatewayBlockedAttemptView,
  GatewayBlockedReason,
  GatewayPlatform,
} from "@bokybot/protocol";
import { useState } from "react";
import { visible } from "../shared/text.ts";

const quietBtn =
  "min-h-11 rounded-card border border-border px-3 py-1.5 text-xs font-medium text-fg hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";
const accentBtn =
  "min-h-11 rounded-card bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

const REASON_LABEL: Record<GatewayBlockedReason, string> = {
  sender_not_allowed: "Sender not allowed",
  groups_disabled: "Groups disabled (DM-only)",
  group_not_allowed: "Group not allowed",
  approver_not_allowed: "Not in approvers",
};

export interface BlockedAttemptsCardProps {
  platform?: GatewayPlatform | undefined;
  blocked: readonly GatewayBlockedAttemptView[] | undefined;
  loading?: boolean;
  busy?: boolean;
  allowedSenders: readonly string[];
  approverSenders: readonly string[];
  allowedGroupIds: readonly string[];
  onRefresh: () => void;
  onClear: () => void;
  onAllowSender: (senderId: string) => void;
  onAllowGroup: (chatId: string, chatLabel: string | null) => void;
  onAllowApprover: (senderId: string) => void;
}

export function BlockedAttemptsCard({
  platform,
  blocked,
  loading = false,
  busy = false,
  allowedSenders,
  approverSenders,
  allowedGroupIds,
  onRefresh,
  onClear,
  onAllowSender,
  onAllowGroup,
  onAllowApprover,
}: BlockedAttemptsCardProps) {
  const [confirmApproverId, setConfirmApproverId] = useState<string | null>(
    null,
  );
  const canAllowApprover = platform !== "ntfy";
  return (
    <section
      aria-label="Recent blocked IDs"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface-2 p-3"
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h4 className="text-sm font-semibold text-fg">Recent blocked IDs</h4>
          <p className="text-xs text-muted">
            Rejected before reaching the bot — message bodies and files were
            never read or executed.
            {platform === "telegram"
              ? " Allowing a Telegram sender grants them direct-Hub (untainted) trust."
              : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={quietBtn}
            disabled={busy || loading}
            onClick={onRefresh}
          >
            {loading ? "Loading…" : "Refresh"}
          </button>
          {blocked && blocked.length > 0 ? (
            <button
              type="button"
              className={quietBtn}
              disabled={busy}
              onClick={onClear}
            >
              Clear
            </button>
          ) : null}
        </div>
      </div>

      {blocked === undefined ? (
        <p className="text-xs text-muted">Loading recent blocked IDs…</p>
      ) : blocked.length === 0 ? (
        <p className="text-xs text-muted">
          No blocked attempts recorded. Send yourself a test message from your
          phone to discover your sender ID here.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {blocked.map((item) => {
            const senderAllowed = allowedSenders.includes(item.senderId);
            const approverAllowed = approverSenders.includes(item.senderId);
            const groupAllowed = allowedGroupIds.includes(item.externalChatId);
            return (
              <li
                key={item.id}
                className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface p-3"
              >
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="min-w-0 wrap-anywhere text-xs font-medium text-fg">
                      Sender:{" "}
                      <code className="font-mono">
                        {visible(item.senderId)}
                      </code>
                      {item.senderLabel
                        ? ` (${visible(item.senderLabel)})`
                        : ""}
                    </span>
                    <span className="min-w-0 wrap-anywhere text-xs text-muted">
                      {item.chatKind === "group" ? "Group" : "DM"}:{" "}
                      <code className="font-mono">
                        {visible(item.externalChatId)}
                      </code>
                      {item.chatLabel ? ` (${visible(item.chatLabel)})` : ""}
                    </span>
                  </div>
                  <span className="rounded-full border border-border bg-surface-2 px-2 py-0.5 text-xs text-muted">
                    {REASON_LABEL[item.reason]} · {item.attemptCount}×
                  </span>
                </div>

                <div className="flex flex-wrap gap-2">
                  {!senderAllowed ? (
                    <button
                      type="button"
                      className={accentBtn}
                      disabled={busy}
                      onClick={() => onAllowSender(item.senderId)}
                    >
                      + Allow sender
                    </button>
                  ) : null}
                  {item.chatKind === "group" && !groupAllowed ? (
                    <button
                      type="button"
                      className={quietBtn}
                      disabled={busy}
                      onClick={() =>
                        onAllowGroup(item.externalChatId, item.chatLabel)
                      }
                    >
                      + Allow group
                    </button>
                  ) : null}
                  {canAllowApprover &&
                  item.reason === "approver_not_allowed" &&
                  !approverAllowed &&
                  confirmApproverId !== item.id ? (
                    <button
                      type="button"
                      className={accentBtn}
                      disabled={busy}
                      onClick={() => setConfirmApproverId(item.id)}
                    >
                      + Allow approver
                    </button>
                  ) : null}
                </div>

                {canAllowApprover &&
                item.reason === "approver_not_allowed" &&
                !approverAllowed &&
                confirmApproverId === item.id ? (
                  <fieldset
                    aria-label={`Confirm approver ${item.senderId}`}
                    className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface-2 p-3"
                  >
                    <p className="text-xs text-fg">
                      Grant remote approval authority to this immutable sender
                      ID? Display names can be spoofed — verify the exact ID
                      below before confirming:
                    </p>
                    <code className="min-w-0 wrap-anywhere rounded-card border border-border bg-bg px-2 py-1 font-mono text-xs font-semibold text-fg">
                      {visible(item.senderId)}
                    </code>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className={accentBtn}
                        disabled={busy}
                        onClick={() => {
                          setConfirmApproverId(null);
                          onAllowApprover(item.senderId);
                        }}
                      >
                        Grant approver rights
                      </button>
                      <button
                        type="button"
                        className={quietBtn}
                        disabled={busy}
                        onClick={() => setConfirmApproverId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </fieldset>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
