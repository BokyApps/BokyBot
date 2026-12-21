/**
 * Fail-closed allowlists & group trigger rules for a per-bot messaging gateway.
 * Never renders a nested `<form>` so it embeds safely inside `BotConfig.tsx`.
 */
import {
  BridgeReadScope,
  GATEWAY_MAX_GROUPS,
  GATEWAY_MAX_SENDERS,
  type GatewayChatMode,
  type GatewayGroupRule,
  type GatewayGroupTriggerMode,
  type GatewayPlatform,
} from "@bokybot/protocol";
import { useId, useState } from "react";
import { visible } from "../shared/text.ts";

const inputClass =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-3 py-2 text-base text-fg placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
const buttonClass =
  "min-h-11 shrink-0 rounded-card border border-border px-3 py-2 text-sm font-medium text-fg hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";
const chipRemoveClass =
  "inline-flex min-h-11 items-center gap-1 rounded-card border border-border bg-surface px-3 py-1 text-xs font-medium text-fg hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

const SENDER_HINTS: Record<GatewayPlatform, string> = {
  telegram: "Telegram numeric user ID (e.g. 123456789)",
  discord: "Discord user ID (e.g. 123456789012345678)",
  slack: "Slack member ID (e.g. U012ABCDEF)",
  whatsapp: "Phone number (e.g. +15551234567), @s.whatsapp.net, or @lid JID",
  matrix: "Matrix user ID (e.g. @alice:example.org)",
  ntfy: "ntfy topic publisher (use unguessable topic / server ACLs + access token)",
};

const GROUP_HINTS: Record<GatewayPlatform, string> = {
  telegram: "Group chat ID (e.g. -1001234567890)",
  discord: "Discord channel or thread ID",
  slack: "Slack channel ID (e.g. C012ABCDEF)",
  whatsapp: "WhatsApp group JID (e.g. 120363000000@g.us)",
  matrix: "Matrix room ID (e.g. !room:example.org)",
  ntfy: "Group topic or channel ID",
};

export interface AllowlistEditorProps {
  platform: GatewayPlatform;
  disabled?: boolean;
  chatMode: GatewayChatMode;
  groupTriggerMode: GatewayGroupTriggerMode;
  allowedSenders: readonly string[];
  approverSenders: readonly string[];
  allowedGroups: readonly GatewayGroupRule[];
  readScopes: readonly BridgeReadScope[];
  onChatModeChange: (mode: GatewayChatMode) => void;
  onGroupTriggerModeChange: (mode: GatewayGroupTriggerMode) => void;
  onAllowedSendersChange: (senders: string[]) => void;
  onApproverSendersChange: (senders: string[]) => void;
  onAllowedGroupsChange: (groups: GatewayGroupRule[]) => void;
  onReadScopesChange: (scopes: BridgeReadScope[]) => void;
}

const WHATSAPP_BARE_PHONE_RE = /^\+?[1-9]\d{5,19}$/;

function validateIdInput(
  raw: string,
  platform: GatewayPlatform,
  kind: "sender" | "group",
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "Enter a platform ID first." };
  if (trimmed === "*") {
    return {
      ok: false,
      error: "Wildcard '*' is not allowed — add specific platform IDs.",
    };
  }
  if (trimmed.length > 256) {
    return { ok: false, error: "ID must be 256 characters or fewer." };
  }
  if (
    platform === "whatsapp" &&
    kind === "sender" &&
    WHATSAPP_BARE_PHONE_RE.test(trimmed)
  ) {
    return {
      ok: true,
      value: `${trimmed.replace(/^\+/, "")}@s.whatsapp.net`,
    };
  }
  return { ok: true, value: trimmed };
}

export function AllowlistEditor({
  platform,
  disabled = false,
  chatMode,
  groupTriggerMode,
  allowedSenders,
  approverSenders,
  allowedGroups,
  readScopes,
  onChatModeChange,
  onGroupTriggerModeChange,
  onAllowedSendersChange,
  onApproverSendersChange,
  onAllowedGroupsChange,
  onReadScopesChange,
}: AllowlistEditorProps) {
  const chatModeName = useId();
  const [senderInput, setSenderInput] = useState("");
  const [senderError, setSenderError] = useState<string>();
  const [approverInput, setApproverInput] = useState("");
  const [approverError, setApproverError] = useState<string>();
  const [groupIdInput, setGroupIdInput] = useState("");
  const [groupLabelInput, setGroupLabelInput] = useState("");
  const [groupTriggerInput, setGroupTriggerInput] = useState<
    "default" | GatewayGroupTriggerMode
  >("default");
  const [groupError, setGroupError] = useState<string>();

  const addSender = () => {
    const check = validateIdInput(senderInput, platform, "sender");
    if (!check.ok) {
      setSenderError(check.error);
      return;
    }
    if (allowedSenders.includes(check.value)) {
      setSenderError("That sender ID is already in the allowlist.");
      return;
    }
    if (allowedSenders.length >= GATEWAY_MAX_SENDERS) {
      setSenderError(`At most ${GATEWAY_MAX_SENDERS} allowed senders.`);
      return;
    }
    setSenderError(undefined);
    setSenderInput("");
    onAllowedSendersChange([...allowedSenders, check.value]);
  };

  const addApprover = () => {
    const check = validateIdInput(approverInput, platform, "sender");
    if (!check.ok) {
      setApproverError(check.error);
      return;
    }
    if (approverSenders.includes(check.value)) {
      setApproverError("That approver ID is already in the list.");
      return;
    }
    if (approverSenders.length >= GATEWAY_MAX_SENDERS) {
      setApproverError(`At most ${GATEWAY_MAX_SENDERS} approver senders.`);
      return;
    }
    setApproverError(undefined);
    setApproverInput("");
    onApproverSendersChange([...approverSenders, check.value]);
  };

  const addGroup = () => {
    const check = validateIdInput(groupIdInput, platform, "group");
    if (!check.ok) {
      setGroupError(check.error);
      return;
    }
    if (allowedGroups.some((g) => g.chatId === check.value)) {
      setGroupError("That group ID is already allowed.");
      return;
    }
    if (allowedGroups.length >= GATEWAY_MAX_GROUPS) {
      setGroupError(`At most ${GATEWAY_MAX_GROUPS} allowed groups.`);
      return;
    }
    const label = groupLabelInput.trim();
    const rule: GatewayGroupRule = {
      chatId: check.value,
      ...(label ? { label: label.slice(0, 120) } : {}),
      ...(groupTriggerInput !== "default"
        ? { triggerMode: groupTriggerInput }
        : {}),
    };
    setGroupError(undefined);
    setGroupIdInput("");
    setGroupLabelInput("");
    setGroupTriggerInput("default");
    onAllowedGroupsChange([...allowedGroups, rule]);
  };

  return (
    <div className="flex min-w-0 flex-col gap-4 rounded-card border border-border bg-surface-2 p-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h4 className="text-sm font-semibold text-fg">
          Access control (fail-closed)
        </h4>
        <p className="text-xs text-muted">
          Only allowed senders can message this bot; only approver senders can
          click Approve/Deny. Empty lists block everyone by default.
        </p>
      </div>

      {/* Allowed Senders */}
      <fieldset
        aria-label="Allowed senders"
        className="flex min-w-0 flex-col gap-2"
        disabled={disabled}
      >
        <legend className="text-sm font-medium text-fg">Allowed senders</legend>
        <p className="text-xs text-muted">{SENDER_HINTS[platform]}</p>
        {platform === "telegram" ? (
          <p className="rounded-card border border-border bg-surface p-2 text-xs text-fg">
            Messages from allowed Telegram user IDs carry the same direct-Hub
            trust as chatting in BokyBot (untainted, with normal private read
            access) — only add user IDs you fully trust. Group messages that
            include context from non-allowed participants are still tainted.
          </p>
        ) : null}
        {platform === "ntfy" ? (
          <p className="rounded-card border border-border bg-surface p-2 text-xs text-fg">
            ntfy topics have no authenticated per-sender identity — anyone who
            can publish to the inbound topic is trusted. Use an unguessable
            topic name or server-side ACLs with an access token.
          </p>
        ) : null}
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
          <input
            type="text"
            aria-label="Add allowed sender ID"
            className={inputClass}
            value={senderInput}
            placeholder={SENDER_HINTS[platform]}
            onChange={(e) => {
              setSenderInput(e.currentTarget.value);
              setSenderError(undefined);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addSender();
              }
            }}
          />
          <button type="button" className={buttonClass} onClick={addSender}>
            Add sender
          </button>
        </div>
        {senderError ? (
          <p role="alert" className="text-xs text-danger">
            {senderError}
          </p>
        ) : null}
        {allowedSenders.length === 0 ? (
          <p className="text-xs text-muted">
            No allowed senders yet — all inbound messages are rejected and
            logged under Recent blocked IDs.
          </p>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {allowedSenders.map((id) => (
              <li key={id} className="min-w-0 max-w-full">
                <button
                  type="button"
                  className={chipRemoveClass}
                  aria-label={`Remove allowed sender ${id}`}
                  onClick={() =>
                    onAllowedSendersChange(
                      allowedSenders.filter((x) => x !== id),
                    )
                  }
                >
                  <span className="min-w-0 wrap-anywhere font-mono">
                    {visible(id)}
                  </span>
                  <span aria-hidden="true" className="text-muted">
                    ×
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </fieldset>

      {/* Approver Senders */}
      <fieldset
        aria-label="Approver senders"
        className="flex min-w-0 flex-col gap-2"
        disabled={disabled || platform === "ntfy"}
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <legend className="text-sm font-medium text-fg">
            Approver senders
          </legend>
          {platform !== "ntfy" && allowedSenders.length > 0 ? (
            <button
              type="button"
              className="min-h-11 rounded-card border border-border px-2.5 py-1 text-xs text-fg hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              onClick={() =>
                onApproverSendersChange([
                  ...new Set([...approverSenders, ...allowedSenders]),
                ])
              }
            >
              Allow all senders to approve
            </button>
          ) : null}
        </div>
        {platform === "ntfy" ? (
          <p className="rounded-card border border-border bg-surface p-2 text-xs text-muted">
            Remote approvals are disabled for ntfy because ntfy does not verify
            sender identities — approve actions inside BokyBot instead.
          </p>
        ) : (
          <>
            <p className="text-xs text-muted">
              Only these IDs can tap Approve/Deny or reply{" "}
              <code className="font-mono">approve &lt;code&gt;</code>. Keep
              separate in shared groups.
            </p>
            <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
              <input
                type="text"
                aria-label="Add approver sender ID"
                className={inputClass}
                value={approverInput}
                placeholder={SENDER_HINTS[platform]}
                onChange={(e) => {
                  setApproverInput(e.currentTarget.value);
                  setApproverError(undefined);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addApprover();
                  }
                }}
              />
              <button
                type="button"
                className={buttonClass}
                onClick={addApprover}
              >
                Add approver
              </button>
            </div>
            {approverError ? (
              <p role="alert" className="text-xs text-danger">
                {approverError}
              </p>
            ) : null}
            {approverSenders.length === 0 ? (
              <p className="text-xs text-muted">
                No approver senders set — approvals must be confirmed in the
                BokyBot app.
              </p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {approverSenders.map((id) => (
                  <li key={id} className="min-w-0 max-w-full">
                    <button
                      type="button"
                      className={chipRemoveClass}
                      aria-label={`Remove approver sender ${id}`}
                      onClick={() =>
                        onApproverSendersChange(
                          approverSenders.filter((x) => x !== id),
                        )
                      }
                    >
                      <span className="min-w-0 wrap-anywhere font-mono">
                        {visible(id)}
                      </span>
                      <span aria-hidden="true" className="text-muted">
                        ×
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </fieldset>

      {/* Chat mode & groups */}
      <fieldset
        aria-label="Chat mode"
        className="flex min-w-0 flex-col gap-2"
        disabled={disabled}
      >
        <legend className="text-sm font-medium text-fg">
          Group chat policy
        </legend>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-card border border-border bg-surface px-3 py-2 text-sm text-fg">
            <input
              type="radio"
              name={chatModeName}
              checked={chatMode === "dm_only"}
              onChange={() => onChatModeChange("dm_only")}
            />
            <span>Direct messages only</span>
          </label>
          <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-card border border-border bg-surface px-3 py-2 text-sm text-fg">
            <input
              type="radio"
              name={chatModeName}
              checked={chatMode === "allowed_groups"}
              onChange={() => onChatModeChange("allowed_groups")}
            />
            <span>DMs + Allowed groups</span>
          </label>
        </div>

        {chatMode === "allowed_groups" ? (
          <div className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-3">
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Default group trigger</span>
              <select
                aria-label="Default group trigger"
                className={inputClass}
                value={groupTriggerMode}
                onChange={(e) =>
                  onGroupTriggerModeChange(
                    e.currentTarget.value as GatewayGroupTriggerMode,
                  )
                }
              >
                <option value="mention_or_reply">
                  Only when @mentioned or replied to
                </option>
                <option value="all_messages">
                  Every message from an allowed sender
                </option>
              </select>
            </label>

            <div className="flex min-w-0 flex-col gap-2">
              <span className="text-xs font-medium text-fg">
                Allowed groups
              </span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  type="text"
                  aria-label="Allowed group ID"
                  className={inputClass}
                  value={groupIdInput}
                  placeholder={GROUP_HINTS[platform]}
                  onChange={(e) => {
                    setGroupIdInput(e.currentTarget.value);
                    setGroupError(undefined);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addGroup();
                    }
                  }}
                />
                <input
                  type="text"
                  aria-label="Group label (optional)"
                  className={inputClass}
                  value={groupLabelInput}
                  placeholder="Label (optional)"
                  maxLength={120}
                  onChange={(e) => setGroupLabelInput(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addGroup();
                    }
                  }}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
                <select
                  aria-label="Group trigger override"
                  className={inputClass}
                  value={groupTriggerInput}
                  onChange={(e) =>
                    setGroupTriggerInput(
                      e.currentTarget.value as
                        | "default"
                        | GatewayGroupTriggerMode,
                    )
                  }
                >
                  <option value="default">Use default group trigger</option>
                  <option value="mention_or_reply">
                    Only when @mentioned or replied to
                  </option>
                  <option value="all_messages">
                    Every message from an allowed sender
                  </option>
                </select>
                <button
                  type="button"
                  className={buttonClass}
                  onClick={addGroup}
                >
                  Add group
                </button>
              </div>
              {groupError ? (
                <p role="alert" className="text-xs text-danger">
                  {groupError}
                </p>
              ) : null}
              {allowedGroups.length === 0 ? (
                <p className="text-xs text-muted">
                  No groups added yet — group messages are blocked until you
                  allow a group ID.
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {allowedGroups.map((g) => (
                    <li
                      key={g.chatId}
                      className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-surface-2 px-3 py-2 text-xs"
                    >
                      <div className="flex min-w-0 flex-col">
                        <span className="min-w-0 wrap-anywhere font-medium text-fg">
                          {g.label ? visible(g.label) : visible(g.chatId)}
                        </span>
                        {g.label ? (
                          <span className="min-w-0 wrap-anywhere font-mono text-muted">
                            {visible(g.chatId)}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <select
                          aria-label={`Trigger mode for ${g.label ?? g.chatId}`}
                          className="min-h-11 rounded-card border border-border bg-bg px-2 py-1 text-base text-fg sm:text-xs"
                          value={g.triggerMode ?? "default"}
                          onChange={(e) => {
                            const next = e.currentTarget.value as
                              | "default"
                              | GatewayGroupTriggerMode;
                            onAllowedGroupsChange(
                              allowedGroups.map((item) => {
                                if (item.chatId !== g.chatId) return item;
                                if (next === "default") {
                                  const { triggerMode: _drop, ...rest } = item;
                                  return rest;
                                }
                                return { ...item, triggerMode: next };
                              }),
                            );
                          }}
                        >
                          <option value="default">Default trigger</option>
                          <option value="mention_or_reply">
                            Mention or reply
                          </option>
                          <option value="all_messages">All messages</option>
                        </select>
                        <button
                          type="button"
                          className={buttonClass}
                          aria-label={`Remove group ${g.label ?? g.chatId}`}
                          onClick={() =>
                            onAllowedGroupsChange(
                              allowedGroups.filter(
                                (item) => item.chatId !== g.chatId,
                              ),
                            )
                          }
                        >
                          Remove
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : null}
      </fieldset>

      {/* Private read scopes */}
      <fieldset
        aria-label="Private read scopes"
        className="flex min-w-0 flex-col gap-2"
        disabled={disabled}
      >
        <legend className="text-sm font-medium text-fg">
          Allowed private reads
        </legend>
        <p className="text-xs text-muted">
          {platform === "telegram"
            ? "Approved Telegram user IDs run untainted with direct-Hub access. These read scopes still apply when a Telegram group turn includes untrusted third-party context."
            : "Gateway turns run tainted. Leave all unchecked to block private data reads unless approved on a card."}
        </p>
        <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
          {BridgeReadScope.options.map((scope) => (
            <label
              key={scope}
              className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-fg"
            >
              <input
                type="checkbox"
                className="size-4 shrink-0"
                checked={readScopes.includes(scope)}
                onChange={(e) => {
                  const checked = e.currentTarget.checked;
                  onReadScopesChange(
                    checked
                      ? [...new Set([...readScopes, scope])]
                      : readScopes.filter((s) => s !== scope),
                  );
                }}
              />
              <span className="min-w-0 wrap-anywhere">{scope}</span>
            </label>
          ))}
        </div>
      </fieldset>
    </div>
  );
}
