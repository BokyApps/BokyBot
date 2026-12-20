/**
 * Create / edit UI for a per-bot messaging gateway binding.
 * Uses `div` + `type="button"` (never `<form>`) so it embeds cleanly inside `BotConfig.tsx`.
 * Inputs use `text-base` (16px) so mobile browsers never auto-zoom, and stay 320px-clean.
 */
import type {
  Bot,
  BotGatewayView,
  BotId,
  BridgeReadScope,
  GatewayChatMode,
  GatewayCreateParams,
  GatewayCredentialsInput,
  GatewayGroupRule,
  GatewayGroupTriggerMode,
  GatewayPlatform,
  GatewayPlatformConfig,
  GatewayTestParams,
  GatewayTestResult,
  GatewayUpdateParams,
} from "@bokybot/protocol";
import type { KeyboardEvent } from "react";
import { useState } from "react";
import { visible } from "../shared/text.ts";
import { AllowlistEditor } from "./AllowlistEditor.tsx";

/** Blocks Enter inside non-button `<input>` fields from submitting an enclosing `<form>` (e.g. `BotConfig`). */
export function preventParentSubmitOnEnter(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== "Enter") return;
  const target = e.target;
  if (
    target !== null &&
    typeof target === "object" &&
    "tagName" in target &&
    target.tagName === "INPUT"
  ) {
    const type = "type" in target ? target.type : undefined;
    if (type !== "button" && type !== "submit" && type !== "reset") {
      e.preventDefault();
    }
  }
}

const inputClass =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-3 py-2 text-base text-fg placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
const primaryBtn =
  "min-h-11 rounded-card bg-accent px-4 py-2 text-sm font-semibold text-accent-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";
const quietBtn =
  "min-h-11 rounded-card border border-border px-4 py-2 text-sm font-medium text-fg hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

export const PLATFORM_INFO: Record<
  GatewayPlatform,
  { name: string; setupHint: string }
> = {
  telegram: {
    name: "Telegram",
    setupHint:
      "Create a bot with @BotFather on Telegram and paste its Bot Token below. Outbound long-polling only — no public URL needed.",
  },
  discord: {
    name: "Discord",
    setupHint:
      "Create an application in the Discord Developer Portal, enable Message Content Intent under Bot, and paste the Bot Token.",
  },
  slack: {
    name: "Slack",
    setupHint:
      "Enable Socket Mode on your Slack app. Paste both the App-Level Token (xapp-…) and Bot User OAuth Token (xoxb-…).",
  },
  whatsapp: {
    name: "WhatsApp",
    setupHint:
      "No token needed — click Save & Connect, then scan the live QR code from WhatsApp → Linked Devices on your phone.",
  },
  matrix: {
    name: "Matrix",
    setupHint:
      "Paste your Matrix Homeserver URL, bot account Access Token, and optional bot User ID (@bot:example.org).",
  },
  ntfy: {
    name: "ntfy",
    setupHint:
      "Point at ntfy.sh or your own ntfy server with an unguessable inbound topic and outbound topic (use server ACLs + an access token when self-hosting). ntfy has no per-sender identity verification, so remote approvals are disabled.",
  },
};

const PLATFORMS: readonly GatewayPlatform[] = [
  "telegram",
  "discord",
  "slack",
  "whatsapp",
  "matrix",
  "ntfy",
];

type GatewayEditTestParams = Extract<GatewayTestParams, { id: unknown }> & {
  config?: GatewayPlatformConfig;
  allowPrivateHost?: boolean;
};

export interface GatewayFormProps {
  mode: "create" | "edit";
  /** Fixed bot when opened inside `BotConfig.tsx`; undefined when opened in Connectors overview. */
  fixedBotId?: BotId | undefined;
  bots?: readonly Bot[] | undefined;
  initial?: BotGatewayView | undefined;
  owner?: boolean;
  busy?: boolean;
  onTest?:
    | ((params: GatewayTestParams) => Promise<GatewayTestResult>)
    | undefined;
  onCreate?: ((params: GatewayCreateParams) => Promise<void>) | undefined;
  onUpdate?: ((params: GatewayUpdateParams) => Promise<void>) | undefined;
  onCancel: () => void;
}

export function GatewayForm({
  mode,
  fixedBotId,
  bots,
  initial,
  owner = true,
  busy = false,
  onTest,
  onCreate,
  onUpdate,
  onCancel,
}: GatewayFormProps) {
  const initialPlatform: GatewayPlatform = initial?.platform ?? "telegram";
  const [botId, setBotId] = useState<string>(
    fixedBotId ?? initial?.botId ?? bots?.[0]?.id ?? "",
  );
  const [platform, setPlatform] = useState<GatewayPlatform>(initialPlatform);
  const [label, setLabel] = useState<string>(
    initial?.label ?? `${PLATFORM_INFO[initialPlatform].name} Gateway`,
  );
  const [labelTouched, setLabelTouched] = useState(mode === "edit");

  // Write-only credentials (create mode only; cleared immediately after submit)
  const [botToken, setBotToken] = useState("");
  const [appToken, setAppToken] = useState("");
  const [accessToken, setAccessToken] = useState("");

  // Platform-specific non-secret config
  const [pollTimeoutSec, setPollTimeoutSec] = useState<number>(
    initial?.config.platform === "telegram"
      ? (initial.config.pollTimeoutSec ?? 30)
      : 30,
  );
  const [dropPendingOnStart, setDropPendingOnStart] = useState<boolean>(
    initial?.config.platform === "telegram"
      ? (initial.config.dropPendingOnStart ?? false)
      : false,
  );
  const [applicationId, setApplicationId] = useState<string>(
    initial?.config.platform === "discord"
      ? (initial.config.applicationId ?? "")
      : "",
  );
  const [sendReadReceipts, setSendReadReceipts] = useState<boolean>(
    initial?.config.platform === "whatsapp"
      ? (initial.config.sendReadReceipts ?? false)
      : false,
  );
  const [homeserverUrl, setHomeserverUrl] = useState<string>(
    initial?.config.platform === "matrix"
      ? initial.config.homeserverUrl
      : "https://matrix.org",
  );
  const [matrixUserId, setMatrixUserId] = useState<string>(
    initial?.config.platform === "matrix" ? (initial.config.userId ?? "") : "",
  );
  const [ntfyServerUrl, setNtfyServerUrl] = useState<string>(
    initial?.config.platform === "ntfy"
      ? initial.config.serverUrl
      : "https://ntfy.sh",
  );
  const [ntfyInboundTopic, setNtfyInboundTopic] = useState<string>(
    initial?.config.platform === "ntfy" ? initial.config.inboundTopic : "",
  );
  const [ntfyOutboundTopic, setNtfyOutboundTopic] = useState<string>(
    initial?.config.platform === "ntfy" ? initial.config.outboundTopic : "",
  );

  // Security & routing settings
  const [enabled, setEnabled] = useState<boolean>(initial?.enabled ?? true);
  const [chatMode, setChatMode] = useState<GatewayChatMode>(
    initial?.chatMode ?? "dm_only",
  );
  const [groupTriggerMode, setGroupTriggerMode] =
    useState<GatewayGroupTriggerMode>(
      initial?.groupTriggerMode ?? "mention_or_reply",
    );
  const [allowedSenders, setAllowedSenders] = useState<string[]>(
    initial?.allowedSenders ? [...initial.allowedSenders] : [],
  );
  const [approverSenders, setApproverSenders] = useState<string[]>(
    initial?.approverSenders ? [...initial.approverSenders] : [],
  );
  const [allowedGroups, setAllowedGroups] = useState<GatewayGroupRule[]>(
    initial?.allowedGroups ? [...initial.allowedGroups] : [],
  );
  const [readScopes, setReadScopes] = useState<BridgeReadScope[]>(
    initial?.readScopes ? [...initial.readScopes] : [],
  );
  const [forwardOwnerReplies, setForwardOwnerReplies] = useState<boolean>(
    initial?.forwardOwnerReplies ?? false,
  );
  const [allowPrivateHost, setAllowPrivateHost] = useState<boolean>(
    initial?.allowPrivateHost ?? false,
  );

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<GatewayTestResult>();
  const [error, setError] = useState<string>();
  const selfHostedPlatform = platform === "matrix" || platform === "ntfy";

  const switchPlatform = (next: GatewayPlatform) => {
    setPlatform(next);
    setError(undefined);
    setTestResult(undefined);
    if (!labelTouched) {
      setLabel(`${PLATFORM_INFO[next].name} Gateway`);
    }
  };

  const buildConfig = ():
    | { ok: true; config: GatewayPlatformConfig }
    | { ok: false; error: string } => {
    switch (platform) {
      case "telegram":
        return {
          ok: true,
          config: {
            platform: "telegram",
            pollTimeoutSec: Math.min(
              50,
              Math.max(5, Math.round(pollTimeoutSec)),
            ),
            dropPendingOnStart,
          },
        };
      case "discord": {
        const appId = applicationId.trim();
        return {
          ok: true,
          config: {
            platform: "discord",
            ...(appId ? { applicationId: appId } : {}),
          },
        };
      }
      case "slack":
        return { ok: true, config: { platform: "slack" } };
      case "whatsapp":
        return {
          ok: true,
          config: { platform: "whatsapp", sendReadReceipts },
        };
      case "matrix": {
        const hs = homeserverUrl.trim();
        if (!hs) {
          return { ok: false, error: "Enter the Matrix Homeserver URL." };
        }
        const uid = matrixUserId.trim();
        return {
          ok: true,
          config: {
            platform: "matrix",
            homeserverUrl: hs,
            ...(uid ? { userId: uid } : {}),
          },
        };
      }
      case "ntfy": {
        const srv = ntfyServerUrl.trim();
        const inbound = ntfyInboundTopic.trim();
        const outbound = ntfyOutboundTopic.trim();
        if (!srv || !inbound || !outbound) {
          return {
            ok: false,
            error:
              "Enter the ntfy server URL, inbound topic, and outbound topic.",
          };
        }
        return {
          ok: true,
          config: {
            platform: "ntfy",
            serverUrl: srv,
            inboundTopic: inbound,
            outboundTopic: outbound,
          },
        };
      }
    }
  };

  const buildCredentials = ():
    | { ok: true; credentials: GatewayCredentialsInput }
    | { ok: false; error: string } => {
    switch (platform) {
      case "telegram":
      case "discord": {
        const token = botToken.trim();
        if (token.length < 20) {
          return {
            ok: false,
            error: `Paste a valid ${PLATFORM_INFO[platform].name} Bot Token.`,
          };
        }
        return { ok: true, credentials: { platform, botToken: token } };
      }
      case "slack": {
        const b = botToken.trim();
        const a = appToken.trim();
        if (!b || !a) {
          return {
            ok: false,
            error:
              "Paste both the Slack Bot Token (xoxb-) and App Token (xapp-).",
          };
        }
        return {
          ok: true,
          credentials: { platform: "slack", botToken: b, appToken: a },
        };
      }
      case "whatsapp":
        return { ok: true, credentials: { platform: "whatsapp" } };
      case "matrix": {
        const t = accessToken.trim();
        if (t.length < 8) {
          return {
            ok: false,
            error: "Paste the Matrix bot account Access Token.",
          };
        }
        return {
          ok: true,
          credentials: { platform: "matrix", accessToken: t },
        };
      }
      case "ntfy": {
        const t = accessToken.trim();
        return {
          ok: true,
          credentials: {
            platform: "ntfy",
            ...(t ? { accessToken: t } : {}),
          },
        };
      }
    }
  };

  const runDraftTest = async () => {
    if (!onTest) return;
    setError(undefined);
    setTestResult(undefined);
    const cfg = buildConfig();
    if (!cfg.ok) {
      setError(cfg.error);
      return;
    }
    setTesting(true);
    try {
      if (mode === "edit" && initial) {
        // Send draft config/allowPrivateHost alongside id; Worker 1 adds these optional overrides to GatewayTestParams.
        const params: GatewayEditTestParams = {
          id: initial.id,
          config: cfg.config,
          ...(selfHostedPlatform ? { allowPrivateHost } : {}),
        };
        setTestResult(await onTest(params));
      } else {
        if (!botId) {
          setError("Select a bot first.");
          return;
        }
        const creds = buildCredentials();
        if (!creds.ok) {
          setError(creds.error);
          return;
        }
        setTestResult(
          await onTest({
            botId: botId as BotId,
            config: cfg.config,
            credentials: creds.credentials,
            ...(selfHostedPlatform ? { allowPrivateHost } : {}),
          }),
        );
      }
    } catch (e) {
      setError(
        visible(e instanceof Error ? e.message : "Connection test failed."),
      );
    } finally {
      setTesting(false);
    }
  };

  const submit = async () => {
    setError(undefined);
    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setError("Enter a label for this gateway.");
      return;
    }
    const cfg = buildConfig();
    if (!cfg.ok) {
      setError(cfg.error);
      return;
    }
    if (mode === "create") {
      if (!onCreate) return;
      if (!botId) {
        setError("Select a bot first.");
        return;
      }
      const creds = buildCredentials();
      if (!creds.ok) {
        setError(creds.error);
        return;
      }
      await onCreate({
        botId: botId as BotId,
        label: trimmedLabel,
        config: cfg.config,
        credentials: creds.credentials,
        enabled,
        chatMode,
        groupTriggerMode,
        allowedSenders,
        approverSenders,
        allowedGroups,
        readScopes,
        forwardOwnerReplies,
        ...(selfHostedPlatform ? { allowPrivateHost } : {}),
      });
      setBotToken("");
      setAppToken("");
      setAccessToken("");
    } else if (initial && onUpdate) {
      await onUpdate({
        id: initial.id,
        label: trimmedLabel,
        config: cfg.config,
        enabled,
        chatMode,
        groupTriggerMode,
        allowedSenders,
        approverSenders,
        allowedGroups,
        readScopes,
        forwardOwnerReplies,
        ...(selfHostedPlatform ? { allowPrivateHost } : {}),
      });
    }
  };

  return (
    <section
      aria-label={mode === "create" ? "Add messaging gateway" : "Edit gateway"}
      className="flex min-w-0 flex-col gap-4 rounded-card border border-border bg-surface p-3"
      onKeyDown={preventParentSubmitOnEnter}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h4 className="text-base font-semibold text-fg">
          {mode === "create"
            ? "New messaging gateway"
            : `Edit ${visible(initial?.label ?? "")}`}
        </h4>
        <button
          type="button"
          className={quietBtn}
          disabled={busy || testing}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>

      {mode === "create" && !fixedBotId ? (
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Bot</span>
          <select
            aria-label="Target bot"
            className={inputClass}
            value={botId}
            disabled={busy}
            onChange={(e) => setBotId(e.currentTarget.value)}
          >
            {bots && bots.length > 0 ? (
              bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {visible(b.name)}
                </option>
              ))
            ) : (
              <option value="">No bots available</option>
            )}
          </select>
        </label>
      ) : null}

      {mode === "create" ? (
        <div className="flex min-w-0 flex-col gap-2">
          <span className="text-sm font-medium text-fg">Platform</span>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {PLATFORMS.map((p) => {
              const selected = platform === p;
              return (
                <button
                  key={p}
                  type="button"
                  aria-pressed={selected}
                  disabled={busy}
                  onClick={() => switchPlatform(p)}
                  className={`min-h-11 rounded-card border px-3 py-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    selected
                      ? "border-accent bg-accent/15 text-fg"
                      : "border-border bg-bg text-muted hover:text-fg"
                  }`}
                >
                  {PLATFORM_INFO[p].name}
                </button>
              );
            })}
          </div>
          <p className="text-xs text-muted">
            {PLATFORM_INFO[platform].setupHint}
          </p>
        </div>
      ) : null}

      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">Gateway label</span>
        <input
          type="text"
          aria-label="Gateway label"
          className={inputClass}
          value={label}
          maxLength={80}
          placeholder="Family Telegram"
          disabled={busy}
          onChange={(e) => {
            setLabel(e.currentTarget.value);
            setLabelTouched(true);
          }}
        />
      </label>

      {/* Platform-specific config + write-only credentials */}
      {platform === "telegram" ? (
        <div className="flex min-w-0 flex-col gap-3">
          {mode === "create" ? (
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Bot Token</span>
              <input
                type="password"
                aria-label="Telegram Bot Token"
                autoComplete="off"
                className={inputClass}
                value={botToken}
                placeholder="123456789:ABCdefGHIjklMNO..."
                disabled={busy}
                onChange={(e) => setBotToken(e.currentTarget.value)}
              />
            </label>
          ) : null}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Poll timeout (seconds)</span>
              <input
                type="number"
                aria-label="Poll timeout (seconds)"
                className={inputClass}
                min={5}
                max={50}
                value={pollTimeoutSec}
                disabled={busy}
                onChange={(e) =>
                  setPollTimeoutSec(Number(e.currentTarget.value) || 30)
                }
              />
            </label>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 self-end text-sm text-fg">
              <input
                type="checkbox"
                className="size-4 shrink-0"
                checked={dropPendingOnStart}
                disabled={busy}
                onChange={(e) => setDropPendingOnStart(e.currentTarget.checked)}
              />
              <span>Ignore backlog on start</span>
            </label>
          </div>
        </div>
      ) : null}

      {platform === "discord" ? (
        <div className="flex min-w-0 flex-col gap-3">
          {mode === "create" ? (
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Bot Token</span>
              <input
                type="password"
                aria-label="Discord Bot Token"
                autoComplete="off"
                className={inputClass}
                value={botToken}
                placeholder="MT..."
                disabled={busy}
                onChange={(e) => setBotToken(e.currentTarget.value)}
              />
            </label>
          ) : null}
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Application ID (optional)</span>
            <input
              type="text"
              aria-label="Discord Application ID"
              className={inputClass}
              value={applicationId}
              placeholder="123456789012345678"
              disabled={busy}
              onChange={(e) => setApplicationId(e.currentTarget.value)}
            />
          </label>
        </div>
      ) : null}

      {platform === "slack" && mode === "create" ? (
        <div className="flex min-w-0 flex-col gap-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">App Token (xapp-…)</span>
            <input
              type="password"
              aria-label="Slack App Token"
              autoComplete="off"
              className={inputClass}
              value={appToken}
              placeholder="xapp-1-..."
              disabled={busy}
              onChange={(e) => setAppToken(e.currentTarget.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Bot Token (xoxb-…)</span>
            <input
              type="password"
              aria-label="Slack Bot Token"
              autoComplete="off"
              className={inputClass}
              value={botToken}
              placeholder="xoxb-..."
              disabled={busy}
              onChange={(e) => setBotToken(e.currentTarget.value)}
            />
          </label>
        </div>
      ) : null}

      {platform === "whatsapp" ? (
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-fg">
          <input
            type="checkbox"
            className="size-4 shrink-0"
            checked={sendReadReceipts}
            disabled={busy}
            onChange={(e) => setSendReadReceipts(e.currentTarget.checked)}
          />
          <span>Send read receipts for allowed chats</span>
        </label>
      ) : null}

      {platform === "matrix" ? (
        <div className="flex min-w-0 flex-col gap-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Homeserver URL</span>
            <input
              type="url"
              aria-label="Matrix Homeserver URL"
              className={inputClass}
              value={homeserverUrl}
              placeholder="https://matrix.example.org"
              disabled={busy}
              onChange={(e) => setHomeserverUrl(e.currentTarget.value)}
            />
          </label>
          {mode === "create" ? (
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Access Token</span>
              <input
                type="password"
                aria-label="Matrix Access Token"
                autoComplete="off"
                className={inputClass}
                value={accessToken}
                placeholder="syt_..."
                disabled={busy}
                onChange={(e) => setAccessToken(e.currentTarget.value)}
              />
            </label>
          ) : null}
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Bot Matrix User ID (optional)</span>
            <input
              type="text"
              aria-label="Matrix Bot User ID"
              className={inputClass}
              value={matrixUserId}
              placeholder="@bokybot:example.org"
              disabled={busy}
              onChange={(e) => setMatrixUserId(e.currentTarget.value)}
            />
          </label>
        </div>
      ) : null}

      {platform === "ntfy" ? (
        <div className="flex min-w-0 flex-col gap-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Server URL</span>
            <input
              type="url"
              aria-label="ntfy Server URL"
              className={inputClass}
              value={ntfyServerUrl}
              placeholder="https://ntfy.sh"
              disabled={busy}
              onChange={(e) => setNtfyServerUrl(e.currentTarget.value)}
            />
          </label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Inbound Topic</span>
              <input
                type="text"
                aria-label="ntfy Inbound Topic"
                className={inputClass}
                value={ntfyInboundTopic}
                placeholder="boky-in"
                disabled={busy}
                onChange={(e) => setNtfyInboundTopic(e.currentTarget.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Outbound Topic</span>
              <input
                type="text"
                aria-label="ntfy Outbound Topic"
                className={inputClass}
                value={ntfyOutboundTopic}
                placeholder="boky-out"
                disabled={busy}
                onChange={(e) => setNtfyOutboundTopic(e.currentTarget.value)}
              />
            </label>
          </div>
          {mode === "create" ? (
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Access Token</span>
              <input
                type="password"
                aria-label="ntfy Auth Token"
                autoComplete="off"
                className={inputClass}
                value={accessToken}
                placeholder="tk_..."
                disabled={busy}
                onChange={(e) => setAccessToken(e.currentTarget.value)}
              />
            </label>
          ) : null}
        </div>
      ) : null}

      {selfHostedPlatform && owner ? (
        <label className="flex min-h-11 cursor-pointer items-start gap-2 text-sm text-fg">
          <input
            type="checkbox"
            className="mt-1 size-4 shrink-0"
            checked={allowPrivateHost}
            disabled={busy}
            onChange={(e) => setAllowPrivateHost(e.currentTarget.checked)}
          />
          <span className="min-w-0 flex-1">
            Allow private/local network host (owner only)
            <span className="block text-xs text-muted">
              Permits RFC 1918 / Tailscale / loopback addresses for self-hosted
              servers. Cloud metadata IPs stay blocked.
            </span>
          </span>
        </label>
      ) : null}

      <AllowlistEditor
        platform={platform}
        disabled={busy}
        chatMode={chatMode}
        groupTriggerMode={groupTriggerMode}
        allowedSenders={allowedSenders}
        approverSenders={approverSenders}
        allowedGroups={allowedGroups}
        readScopes={readScopes}
        onChatModeChange={setChatMode}
        onGroupTriggerModeChange={setGroupTriggerMode}
        onAllowedSendersChange={setAllowedSenders}
        onApproverSendersChange={setApproverSenders}
        onAllowedGroupsChange={setAllowedGroups}
        onReadScopesChange={setReadScopes}
      />

      <div className="flex flex-col gap-2">
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-fg">
          <input
            type="checkbox"
            className="size-4 shrink-0"
            checked={forwardOwnerReplies}
            disabled={busy}
            onChange={(e) => setForwardOwnerReplies(e.currentTarget.checked)}
          />
          <span>Forward your Hub chat replies back to this gateway</span>
        </label>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-fg">
          <input
            type="checkbox"
            className="size-4 shrink-0"
            checked={enabled}
            disabled={busy}
            onChange={(e) => setEnabled(e.currentTarget.checked)}
          />
          <span>
            {mode === "create"
              ? "Enable and connect immediately"
              : "Gateway enabled"}
          </span>
        </label>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}

      {testResult ? (
        <p
          role="status"
          className={`text-sm ${testResult.ok ? "text-ok" : "text-danger"}`}
        >
          {testResult.ok
            ? `Connection OK${testResult.accountLabel ? ` (${visible(testResult.accountLabel)})` : ""} · ${testResult.latencyMs} ms`
            : `Connection failed${testResult.error ? `: ${visible(testResult.error)}` : ""} · ${testResult.latencyMs} ms`}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {onTest && platform !== "whatsapp" ? (
          <button
            type="button"
            className={quietBtn}
            disabled={busy || testing}
            onClick={() => void runDraftTest()}
          >
            {testing ? "Testing…" : "Test connection"}
          </button>
        ) : null}
        <button
          type="button"
          className={primaryBtn}
          disabled={busy || testing}
          onClick={() => void submit()}
        >
          {busy
            ? "Saving…"
            : mode === "create"
              ? platform === "whatsapp" && enabled
                ? "Create & Generate QR"
                : enabled
                  ? "Create & Connect"
                  : "Create gateway"
              : "Save gateway"}
        </button>
      </div>
    </section>
  );
}
