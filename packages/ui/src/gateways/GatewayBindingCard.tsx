/**
 * Single messaging gateway binding card: semantic status badge (icon + text), masked
 * credential hint + rotate/clear controls, connect/disconnect/test, WhatsApp QR card, and
 * collapsible "Recent blocked IDs" discovery helper.
 */
import type {
  BotGatewayView,
  GatewayBlockedAttemptView,
  GatewayConnectionStatus,
  GatewayCredentialsInput,
  GatewayQrResult,
  GatewayTestResult,
} from "@bokybot/protocol";
import { useState } from "react";
import { visible } from "../shared/text.ts";
import { BlockedAttemptsCard } from "./BlockedAttemptsCard.tsx";
import { PLATFORM_INFO } from "./GatewayForm.tsx";
import { WhatsAppQrCard } from "./WhatsAppQrCard.tsx";

const quietBtn =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm font-medium text-fg hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";
const accentBtn =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-semibold text-accent-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";
const dangerBtn =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm font-medium text-danger hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";
const inputClass =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-3 py-2 text-base text-fg placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

const STATUS_META: Record<
  GatewayConnectionStatus,
  { label: string; icon: string; tone: string }
> = {
  connected: {
    label: "Connected",
    icon: "✓",
    tone: "border-ok/40 bg-ok/10 text-ok",
  },
  connecting: {
    label: "Connecting",
    icon: "◌",
    tone: "border-border bg-surface-2 text-fg",
  },
  qr_ready: {
    label: "Scan QR to link",
    icon: "⊞",
    tone: "border-accent/40 bg-accent/10 text-accent",
  },
  reconnecting: {
    label: "Reconnecting",
    icon: "↻",
    tone: "border-border bg-surface-2 text-fg",
  },
  disconnected: {
    label: "Disconnected",
    icon: "○",
    tone: "border-border bg-surface-2 text-muted",
  },
  error: {
    label: "Error",
    icon: "!",
    tone: "border-danger/40 bg-danger/10 text-danger",
  },
};

export interface GatewayBindingCardProps {
  gateway: BotGatewayView;
  botName?: string | undefined;
  qr?: GatewayQrResult | undefined;
  blocked?: readonly GatewayBlockedAttemptView[] | undefined;
  blockedLoading?: boolean;
  busy?: boolean;
  testResult?: GatewayTestResult | undefined;
  onEdit: () => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onTest: () => void;
  onRotateCredentials: (credentials: GatewayCredentialsInput) => Promise<void>;
  onClearCredentials: () => Promise<void>;
  onDelete: () => Promise<void>;
  onRefreshQr: () => void;
  onLoadBlocked: () => void;
  onClearBlocked: () => void;
  onAllowSender: (senderId: string) => void;
  onAllowGroup: (chatId: string, chatLabel: string | null) => void;
  onAllowApprover: (senderId: string) => void;
}

export function GatewayBindingCard({
  gateway,
  botName,
  qr,
  blocked,
  blockedLoading = false,
  busy = false,
  testResult,
  onEdit,
  onConnect,
  onDisconnect,
  onTest,
  onRotateCredentials,
  onClearCredentials,
  onDelete,
  onRefreshQr,
  onLoadBlocked,
  onClearBlocked,
  onAllowSender,
  onAllowGroup,
  onAllowApprover,
}: GatewayBindingCardProps) {
  const [rotating, setRotating] = useState(false);
  const [rotBotToken, setRotBotToken] = useState("");
  const [rotAppToken, setRotAppToken] = useState("");
  const [rotAccessToken, setRotAccessToken] = useState("");
  const [rotError, setRotError] = useState<string>();
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showBlocked, setShowBlocked] = useState(gateway.blockedCount > 0);

  const meta = STATUS_META[gateway.status];
  const isActive =
    gateway.status === "connected" ||
    gateway.status === "connecting" ||
    gateway.status === "qr_ready" ||
    gateway.status === "reconnecting";

  const showQrCard =
    gateway.platform === "whatsapp" &&
    (gateway.status === "qr_ready" ||
      gateway.status === "connecting" ||
      gateway.qrAvailable ||
      Boolean(qr?.qrSvgDataUrl));

  const submitRotate = async () => {
    setRotError(undefined);
    let credentials: GatewayCredentialsInput;
    switch (gateway.platform) {
      case "telegram":
      case "discord": {
        const t = rotBotToken.trim();
        if (t.length < 20) {
          setRotError("Paste a valid Bot Token.");
          return;
        }
        credentials = { platform: gateway.platform, botToken: t };
        break;
      }
      case "slack": {
        const b = rotBotToken.trim();
        const a = rotAppToken.trim();
        if (!b || !a) {
          setRotError("Paste both Bot Token (xoxb-) and App Token (xapp-).");
          return;
        }
        credentials = { platform: "slack", botToken: b, appToken: a };
        break;
      }
      case "matrix": {
        const t = rotAccessToken.trim();
        if (t.length < 8) {
          setRotError("Paste a valid Matrix Access Token.");
          return;
        }
        credentials = { platform: "matrix", accessToken: t };
        break;
      }
      case "ntfy": {
        const t = rotAccessToken.trim();
        credentials = {
          platform: "ntfy",
          ...(t ? { accessToken: t } : {}),
        };
        break;
      }
      case "whatsapp":
        credentials = { platform: "whatsapp" };
        break;
    }
    await onRotateCredentials(credentials);
    setRotBotToken("");
    setRotAppToken("");
    setRotAccessToken("");
    setRotating(false);
  };

  const onRotateKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submitRotate();
    }
  };

  return (
    <article
      aria-label={`${PLATFORM_INFO[gateway.platform].name} gateway ${gateway.label}`}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-3"
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="rounded-full border border-border bg-surface-2 px-2 py-0.5 text-xs font-medium text-muted">
              {PLATFORM_INFO[gateway.platform].name}
            </span>
            {botName ? (
              <span className="rounded-full border border-border bg-surface-2 px-2 py-0.5 text-xs text-muted">
                Bot: {visible(botName)}
              </span>
            ) : null}
            <h4 className="min-w-0 wrap-anywhere text-base font-semibold text-fg">
              {visible(gateway.label)}
            </h4>
          </div>
          <p className="min-w-0 wrap-anywhere text-xs text-muted">
            {gateway.accountLabel
              ? `Account: ${visible(gateway.accountLabel)} · `
              : ""}
            {gateway.chatMode === "dm_only"
              ? "DM only"
              : `${gateway.allowedGroups.length} group${gateway.allowedGroups.length === 1 ? "" : "s"}`}{" "}
            · {gateway.allowedSenders.length} allowed sender
            {gateway.allowedSenders.length === 1 ? "" : "s"} ·{" "}
            {gateway.platform === "ntfy"
              ? "remote approvals disabled"
              : `${gateway.approverSenders.length} approver${gateway.approverSenders.length === 1 ? "" : "s"}`}
          </p>
          <p className="min-w-0 wrap-anywhere text-xs text-muted">
            Credentials:{" "}
            {gateway.hasCredentials
              ? gateway.platform === "whatsapp"
                ? "Linked device session stored in Vault"
                : gateway.authHint
                  ? `Vault (${visible(gateway.authHint)})`
                  : "Saved in Vault"
              : gateway.platform === "whatsapp"
                ? "Not paired yet"
                : "Not set"}
          </p>
        </div>

        <span
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${meta.tone}`}
        >
          <span aria-hidden="true">{meta.icon}</span>
          <span>{meta.label}</span>
        </span>
      </div>

      {gateway.lastError ? (
        <p role="alert" className="min-w-0 wrap-anywhere text-xs text-danger">
          {visible(gateway.lastError)}
        </p>
      ) : null}

      {testResult ? (
        <p
          role="status"
          className={`text-xs ${testResult.ok ? "text-ok" : "text-danger"}`}
        >
          {testResult.ok
            ? `Test OK${testResult.accountLabel ? ` (${visible(testResult.accountLabel)})` : ""} · ${testResult.latencyMs} ms`
            : `Test failed${testResult.error ? `: ${visible(testResult.error)}` : ""} · ${testResult.latencyMs} ms`}
        </p>
      ) : null}

      {showQrCard ? (
        <WhatsAppQrCard
          status={gateway.status}
          accountLabel={gateway.accountLabel}
          qr={qr}
          busy={busy}
          onRefreshQr={onRefreshQr}
        />
      ) : null}

      <div className="flex flex-wrap gap-2">
        {isActive ? (
          <button
            type="button"
            className={quietBtn}
            disabled={busy}
            onClick={onDisconnect}
          >
            Disconnect
          </button>
        ) : (
          <button
            type="button"
            className={accentBtn}
            disabled={busy}
            onClick={onConnect}
          >
            Connect
          </button>
        )}
        <button
          type="button"
          className={quietBtn}
          disabled={busy}
          onClick={onTest}
        >
          Test
        </button>
        <button
          type="button"
          className={quietBtn}
          disabled={busy}
          onClick={onEdit}
        >
          Edit
        </button>
        {gateway.platform !== "whatsapp" ? (
          <button
            type="button"
            className={quietBtn}
            disabled={busy}
            onClick={() => {
              setRotating((v) => !v);
              setRotError(undefined);
            }}
          >
            {rotating ? "Close rotation" : "Rotate credentials"}
          </button>
        ) : null}
        {gateway.hasCredentials ? (
          <button
            type="button"
            className={quietBtn}
            disabled={busy}
            onClick={() => setConfirmClear(true)}
          >
            {gateway.platform === "whatsapp"
              ? "Unpair session"
              : "Clear credentials"}
          </button>
        ) : null}
        <button
          type="button"
          className={quietBtn}
          aria-expanded={showBlocked}
          disabled={busy}
          onClick={() => {
            const next = !showBlocked;
            setShowBlocked(next);
            if (next) onLoadBlocked();
          }}
        >
          Recent blocked IDs
          {gateway.blockedCount > 0 ? ` (${gateway.blockedCount})` : ""}
        </button>
        <button
          type="button"
          className={dangerBtn}
          disabled={busy}
          onClick={() => setConfirmDelete(true)}
        >
          Delete
        </button>
      </div>

      {rotating ? (
        <div className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface-2 p-3">
          <h5 className="text-sm font-medium text-fg">
            Rotate credentials (write-only)
          </h5>
          {(gateway.platform === "telegram" ||
            gateway.platform === "discord") && (
            <input
              type="password"
              aria-label={`New ${PLATFORM_INFO[gateway.platform].name} Bot Token`}
              autoComplete="off"
              className={inputClass}
              value={rotBotToken}
              placeholder="Paste new Bot Token"
              disabled={busy}
              onChange={(e) => setRotBotToken(e.currentTarget.value)}
              onKeyDown={onRotateKeyDown}
            />
          )}
          {gateway.platform === "slack" && (
            <>
              <input
                type="password"
                aria-label="New Slack App Token"
                autoComplete="off"
                className={inputClass}
                value={rotAppToken}
                placeholder="Paste new App Token (xapp-…)"
                disabled={busy}
                onChange={(e) => setRotAppToken(e.currentTarget.value)}
                onKeyDown={onRotateKeyDown}
              />
              <input
                type="password"
                aria-label="New Slack Bot Token"
                autoComplete="off"
                className={inputClass}
                value={rotBotToken}
                placeholder="Paste new Bot Token (xoxb-…)"
                disabled={busy}
                onChange={(e) => setRotBotToken(e.currentTarget.value)}
                onKeyDown={onRotateKeyDown}
              />
            </>
          )}
          {(gateway.platform === "matrix" || gateway.platform === "ntfy") && (
            <input
              type="password"
              aria-label={`New ${PLATFORM_INFO[gateway.platform].name} Access Token`}
              autoComplete="off"
              className={inputClass}
              value={rotAccessToken}
              placeholder={
                gateway.platform === "ntfy"
                  ? "New Auth Token (leave empty to remove)"
                  : "Paste new Access Token"
              }
              disabled={busy}
              onChange={(e) => setRotAccessToken(e.currentTarget.value)}
              onKeyDown={onRotateKeyDown}
            />
          )}
          {rotError ? (
            <p role="alert" className="text-xs text-danger">
              {rotError}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={accentBtn}
              disabled={busy}
              onClick={() => void submitRotate()}
            >
              Save new credentials
            </button>
            <button
              type="button"
              className={quietBtn}
              disabled={busy}
              onClick={() => setRotating(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {confirmClear ? (
        <fieldset
          aria-label="Confirm clear credentials"
          className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface-2 p-3"
        >
          <p className="text-sm text-fg">
            {gateway.platform === "whatsapp"
              ? "Unpair this WhatsApp session and shred its Signal keys from Vault? You will need to scan a new QR code to reconnect."
              : "Clear the saved credentials for this gateway and disconnect it?"}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={dangerBtn}
              disabled={busy}
              onClick={() => {
                setConfirmClear(false);
                void onClearCredentials();
              }}
            >
              {gateway.platform === "whatsapp"
                ? "Unpair session"
                : "Clear credentials"}
            </button>
            <button
              type="button"
              className={quietBtn}
              disabled={busy}
              onClick={() => setConfirmClear(false)}
            >
              Keep it
            </button>
          </div>
        </fieldset>
      ) : null}

      {confirmDelete ? (
        <fieldset
          aria-label={`Confirm delete ${gateway.label}`}
          className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface-2 p-3"
        >
          <h5 className="text-sm font-semibold text-fg">
            Delete "{visible(gateway.label)}"?
          </h5>
          <p className="text-xs text-muted">
            Removes this gateway binding and shreds its credentials from Vault.
            Existing BokyBot chat history stays intact.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={dangerBtn}
              disabled={busy}
              onClick={() => {
                setConfirmDelete(false);
                void onDelete();
              }}
            >
              Delete gateway
            </button>
            <button
              type="button"
              className={quietBtn}
              disabled={busy}
              onClick={() => setConfirmDelete(false)}
            >
              Keep it
            </button>
          </div>
        </fieldset>
      ) : null}

      {showBlocked ? (
        <BlockedAttemptsCard
          platform={gateway.platform}
          blocked={blocked}
          loading={blockedLoading}
          busy={busy}
          allowedSenders={gateway.allowedSenders}
          approverSenders={gateway.approverSenders}
          allowedGroupIds={gateway.allowedGroups.map((g) => g.chatId)}
          onRefresh={onLoadBlocked}
          onClear={onClearBlocked}
          onAllowSender={onAllowSender}
          onAllowGroup={onAllowGroup}
          onAllowApprover={onAllowApprover}
        />
      ) : null}
    </article>
  );
}
