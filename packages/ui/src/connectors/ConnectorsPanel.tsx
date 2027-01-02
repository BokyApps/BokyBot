/**
 * CN-04a: Settings → Connectors. A small tile grid: "Email account" and "Calendar feed",
 * with room for more from the Hub's catalogue (the tiles are data, not markup).
 *
 * The product rule is dead simple: the email form asks for an address and an app password,
 * and the Hub infers the servers. Provider help (where to make an app password) comes from
 * the catalogue, matched by the address's domain; the "Server settings" disclosure appears
 * only after inference fails. The calendar form takes the secret iCal address and says
 * where to find it.
 *
 * Nothing here keeps a secret: the password and feed URL live in the two form fields until
 * Connect, go to the Hub over the socket, and the form is cleared on success. Whatever the
 * Hub sends back is untrusted text and is rendered as text (`visible`).
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  COMPOSIO_POPULAR_APPS,
  type ComposioAccountView,
  type ComposioApprovalPreset,
  type ComposioLinkView,
  type ComposioStatusView,
  type ComposioToolkitView,
  type ComposioToolView,
  type ConnectorCatalogueEntry,
  type ConnectorId,
  type ConnectorProviderView,
  type ConnectorView,
  GCP_PROJECT_ID_RE,
  type GoogleOAuthClientView,
  isGoogleMcpCatalogue,
  MCP_CATALOGUE_SLUGS,
  type McpCatalogueEntry,
  type McpCatalogueId,
  type McpConnectorView,
  mcpToolName,
  RpcError,
} from "@bokybot/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { visible } from "../shared/text.ts";
import { useUiMode } from "../shared/ui-mode.tsx";
import { openWiki } from "../wiki/open-wiki.ts";
import {
  type GitAccountsClient,
  GitAccountsSection,
} from "./GitAccountsSection.tsx";
import {
  GOOGLE_OAUTH_GUIDE_URLS,
  GoogleOAuthGuideDialog,
  GoogleOAuthSetupCard,
  googleApiEnableLink,
  RedirectUriCopyBox,
} from "./GoogleOAuthSection.tsx";

export type ConnectorsPanelClient = Pick<
  HubClient,
  | "connectorList"
  | "connectorConnect"
  | "connectorDisconnect"
  | "connectorTest"
  | "composioStatus"
  | "composioConnect"
  | "composioDisconnect"
  | "composioToolkits"
  | "composioLink"
  | "composioUnlink"
  | "composioRisk"
  | "mcpServerList"
  | "mcpServerAdd"
  | "mcpServerSignIn"
  | "mcpServerRefresh"
  | "mcpServerRemove"
  | "mcpServerRisk"
> &
  Partial<
    Pick<
      HubClient,
      | "botList"
      | "botUpdate"
      | "composioPreset"
      | "composioRenameAccount"
      | "mcpServerGoogleOAuthSet"
      | "mcpServerGoogleOAuthClear"
    >
  > &
  Partial<GitAccountsClient> & {
    /**
     * CN-01b: a finished sign-in arrives as `mcpServer.changed`, so the open Settings tab
     * updates without a reload. Optional, so a static render or a small test can omit it.
     */
    subscribeEvents?: HubClient["subscribeEvents"];
  };

export interface ConnectorsData {
  connectors: readonly ConnectorView[];
  catalogue: readonly ConnectorCatalogueEntry[];
}

/** CN-01a: remote MCP servers and the tiles under "MCP servers". */
export interface McpServersData {
  servers: readonly McpConnectorView[];
  catalogue: readonly McpCatalogueEntry[];
  /** Hub's OAuth callback URL (`<publicOrigin>/oauth/callback`), when configured. */
  redirectUri?: string;
  /** Caller's saved reusable Google OAuth client metadata (never its secret). */
  googleOAuth?: GoogleOAuthClientView;
}

/** CN-09: the optional tile's own state, with the last toolkit search on screen. */
export interface ComposioData {
  status: ComposioStatusView;
  toolkits: readonly ComposioToolkitView[];
  query: string;
}

const inputClass =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-2 text-base text-fg";
const labelClass = "flex flex-col gap-1 text-sm text-fg";
const primaryClass =
  "min-h-11 rounded-card bg-accent px-4 text-sm font-semibold text-accent-fg disabled:opacity-50";
const quietClass =
  "min-h-11 rounded-card border border-border px-4 text-sm text-fg disabled:opacity-50";

const EMAIL_CONNECTOR_TOOLS = [
  "email_search",
  "email_read",
  "email_send",
  "email_reply",
  "email_draft",
  "email_mark",
] as const;

const CALENDAR_CONNECTOR_TOOLS = ["calendar_events"] as const;

const COMPOSIO_CORE_TOOL_SLUGS = [
  "COMPOSIO_SEARCH_TOOLS",
  "COMPOSIO_GET_TOOL_SCHEMAS",
  "COMPOSIO_MULTI_EXECUTE_TOOL",
  "COMPOSIO_MANAGE_CONNECTIONS",
] as const;
const COMPOSIO_CORE_SLUG_SET: ReadonlySet<string> = new Set(
  COMPOSIO_CORE_TOOL_SLUGS,
);
const COMPOSIO_CORE_TOOL_NAMES = COMPOSIO_CORE_TOOL_SLUGS.map(
  (slug) => `composio_${slug.toLowerCase()}`,
);
const COMPOSIO_LOCKED_SLUGS: ReadonlySet<string> = new Set([
  "COMPOSIO_MULTI_EXECUTE_TOOL",
  "COMPOSIO_MANAGE_CONNECTIONS",
  "COMPOSIO_REMOTE_BASH_TOOL",
  "COMPOSIO_REMOTE_WORKBENCH",
  "COMPOSIO_PROXY_EXECUTE",
]);
const COMPOSIO_PER_ACTION_SLUGS: ReadonlySet<string> = new Set([
  "COMPOSIO_MULTI_EXECUTE_TOOL",
  "COMPOSIO_MANAGE_CONNECTIONS",
]);
const COMPOSIO_POPULAR_BY_SLUG = new Map(
  COMPOSIO_POPULAR_APPS.map((app) => [app.slug, app]),
);

const COMPOSIO_GOOGLE_WORKSPACE_SLUGS: ReadonlySet<string> = new Set([
  "gmail",
  "googlecalendar",
  "googledrive",
  "googledocs",
  "googlesheets",
  "googleslides",
  "googletasks",
  "googlechat",
]);

const GMAIL_IMAP_NOTICE =
  "Heads up: Gmail IMAP/SMTP App Passwords don't work with Google Advanced Protection or many Workspace organizations, and sit in a gray area vs Google's official AI-agent MCP policy. For AI agents, use the official Google Gmail MCP preset under MCP servers.";

function mcpServerSlug(catalogueId: McpCatalogueId, address: string): string {
  const fixed = MCP_CATALOGUE_SLUGS[catalogueId];
  if (fixed !== undefined) return fixed;
  let host: string;
  try {
    host = new URL(address).hostname;
  } catch {
    host = "server";
  }
  const cleaned = host.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const start = /^[a-z]/.test(cleaned) ? cleaned : `s${cleaned}`;
  return start.slice(0, 12) || "srv";
}

function mcpToolsForServer(server: McpConnectorView): string[] {
  const slug = mcpServerSlug(server.catalogueId, server.address);
  return (server.tools ?? [])
    .map((t) =>
      t.name.startsWith("mcp_") ? t.name : mcpToolName(slug, t.name),
    )
    .filter((n): n is string => n !== null);
}

function BotToolsRow({
  bots,
  tools,
  togglingKey,
  busy,
  onToggle,
}: {
  bots: readonly Bot[] | undefined;
  tools: readonly string[];
  togglingKey: string | undefined;
  busy: boolean;
  onToggle: (bot: Bot, tools: readonly string[], enable: boolean) => void;
}) {
  if (!bots || bots.length === 0 || tools.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      <span className="text-xs text-muted">Enabled on bots:</span>
      {bots.map((bot) => {
        const enabled = tools.some((t) => bot.tools.includes(t));
        const key = `${bot.id}:${tools[0] ?? ""}`;
        return (
          <button
            key={bot.id}
            type="button"
            aria-pressed={enabled}
            disabled={busy || togglingKey !== undefined}
            onClick={() => onToggle(bot, tools, !enabled)}
            className={`min-h-8 rounded-card border px-2.5 py-1 text-xs disabled:opacity-50 ${
              enabled
                ? "border-accent bg-accent/15 font-medium text-fg"
                : "border-border bg-bg text-muted hover:text-fg"
            }`}
          >
            {togglingKey === key ? `${bot.name}…` : bot.name}
          </button>
        );
      })}
    </div>
  );
}

function ErrorLine({ text }: { text: string | undefined }) {
  return text !== undefined ? (
    <p role="alert" className="text-sm text-danger">
      {text}
    </p>
  ) : null;
}

function Note({ text }: { text: string | undefined }) {
  return text !== undefined ? (
    <p className="text-xs text-muted">{text}</p>
  ) : null;
}

/** A link a Hub sent: https only, so a hostile catalogue can't make a javascript: link. */
function externalUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** The provider a typed address names, from the catalogue's own domain lists. */
function providerFor(
  catalogue: readonly ConnectorCatalogueEntry[],
  email: string,
): ConnectorProviderView | undefined {
  const at = email.lastIndexOf("@");
  if (at === -1) return undefined;
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase();
  if (domain === "") return undefined;
  const emailTile = catalogue.find((tile) => tile.kind === "email");
  return emailTile?.providers?.find((provider) =>
    provider.domains.includes(domain),
  );
}

/** The hint the Hub attaches when it couldn't infer servers, if this error has one. */
function advancedHint(
  error: unknown,
): { provider?: ConnectorProviderView } | null {
  if (!(error instanceof RpcError)) return null;
  const data = error.data;
  if (!data || typeof data !== "object") return null;
  if ((data as { needsAdvanced?: unknown }).needsAdvanced !== true) return null;
  const provider = (data as { provider?: unknown }).provider;
  if (!provider || typeof provider !== "object") return {};
  const p = provider as Partial<ConnectorProviderView>;
  if (
    typeof p.id === "string" &&
    typeof p.name === "string" &&
    Array.isArray(p.domains)
  ) {
    return { provider: p as ConnectorProviderView };
  }
  return {};
}

interface EmailDraft {
  email: string;
  password: string;
  advanced: boolean;
  imapHost: string;
  imapPort: string;
  smtpHost: string;
  smtpPort: string;
}

const EMPTY_EMAIL: EmailDraft = {
  email: "",
  password: "",
  advanced: false,
  imapHost: "",
  imapPort: "993",
  smtpHost: "",
  smtpPort: "465",
};

const EMAIL_PROVIDER_TILES = [
  {
    id: "gmail",
    label: "Gmail",
    hint: "Use a Google App Password (requires 2-Step Verification). We set up the mail server automatically.",
    helpUrl: "https://myaccount.google.com/apppasswords",
    placeholder: "you@gmail.com",
  },
  {
    id: "outlook",
    label: "Outlook",
    hint: "Outlook, Hotmail, or Microsoft 365 account. We set up the mail server automatically.",
    helpUrl: "https://account.live.com/proofs/AppPassword",
    placeholder: "you@outlook.com",
  },
  {
    id: "icloud",
    label: "iCloud",
    hint: "Create an app-specific password in your Apple Account settings. We set up the mail server automatically.",
    helpUrl: "https://account.apple.com/",
    placeholder: "you@icloud.com",
  },
  {
    id: "fastmail",
    label: "Fastmail",
    hint: "Generate an app password under Settings → Privacy & Security → Integrations.",
    helpUrl: "https://app.fastmail.com/settings/security/tokens",
    placeholder: "you@fastmail.com",
  },
  {
    id: "yahoo",
    label: "Yahoo",
    hint: "Create a Yahoo app password under Account Security. We set up the mail server automatically.",
    helpUrl: "https://login.yahoo.com/myaccount/security/",
    placeholder: "you@yahoo.com",
  },
  {
    id: "other",
    label: "Other",
    hint: "Any other email provider. We try to find the server automatically, or you can enter server settings below.",
    helpUrl: undefined,
    placeholder: "you@example.com",
  },
] as const;

type EmailTileId = (typeof EMAIL_PROVIDER_TILES)[number]["id"];

function EmailForm({
  catalogue,
  busy,
  advancedNeeded,
  hintProvider,
  initialEmail,
  onConnect,
  onCancel,
}: {
  catalogue: readonly ConnectorCatalogueEntry[];
  busy: boolean;
  advancedNeeded: boolean;
  hintProvider: ConnectorProviderView | undefined;
  /** A static render (proof) starts with an address typed, to show the provider's help. */
  initialEmail?: string;
  onConnect: (draft: EmailDraft) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<EmailDraft>({
    ...EMPTY_EMAIL,
    advanced: false,
    ...(initialEmail !== undefined ? { email: initialEmail } : {}),
  });
  const [selectedTile, setSelectedTile] = useState<EmailTileId | undefined>(
    undefined,
  );
  const provider = hintProvider ?? providerFor(catalogue, draft.email);
  const unavailable = provider?.unavailable;
  const tileMeta = EMAIL_PROVIDER_TILES.find((t) => t.id === selectedTile);
  const helpUrl = externalUrl(provider?.helpUrl ?? tileMeta?.helpUrl);
  const providerNotice =
    provider?.notice ??
    (selectedTile === "gmail" ? GMAIL_IMAP_NOTICE : undefined);
  const advanced = draft.advanced || advancedNeeded || selectedTile === "other";

  return (
    <form
      className="mt-3 flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (unavailable === undefined) onConnect(draft);
      }}
    >
      <fieldset className="flex flex-col gap-1.5">
        <legend className="text-xs font-medium text-muted">
          1. Which email do you use?
        </legend>
        <div className="flex flex-wrap gap-1.5">
          {EMAIL_PROVIDER_TILES.map((tile) => {
            const active = selectedTile === tile.id;
            return (
              <button
                key={tile.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setSelectedTile(tile.id);
                  setDraft((d) => ({
                    ...d,
                    advanced: tile.id === "other",
                  }));
                }}
                className={`min-h-10 rounded-card border px-3 py-1.5 text-xs font-medium ${
                  active
                    ? "border-accent bg-accent/15 text-accent"
                    : "border-border bg-bg text-fg hover:bg-surface-2"
                }`}
              >
                {tile.label}
              </button>
            );
          })}
        </div>
      </fieldset>
      <p className="text-xs text-muted">
        2. Enter your email and an app password — we configure the mail server
        automatically.
      </p>
      <label className={labelClass}>
        <span className="text-xs text-muted">Email address</span>
        <input
          type="email"
          required
          value={draft.email}
          placeholder={tileMeta?.placeholder ?? "you@example.com"}
          autoComplete="username"
          onChange={(e) => {
            const value = e.currentTarget.value;
            setDraft((d) => ({ ...d, email: value }));
          }}
          className={inputClass}
        />
      </label>
      <label className={labelClass}>
        <span className="text-xs text-muted">App password</span>
        <input
          type="password"
          required
          value={draft.password}
          autoComplete="new-password"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore=""
          onChange={(e) => {
            const value = e.currentTarget.value;
            setDraft((d) => ({ ...d, password: value }));
          }}
          className={inputClass}
        />
      </label>
      {provider?.unavailable !== undefined ? (
        <p role="alert" className="text-sm text-danger">
          {visible(provider.unavailable)}
        </p>
      ) : provider?.help !== undefined || tileMeta !== undefined ? (
        <p className="text-xs text-muted">
          {provider?.help !== undefined
            ? visible(provider.help)
            : tileMeta?.hint}{" "}
          {helpUrl !== undefined ? (
            <a
              href={helpUrl}
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              Open the page
            </a>
          ) : null}
        </p>
      ) : null}
      {unavailable === undefined && providerNotice !== undefined ? (
        <p className="rounded-card border border-border bg-surface-2/40 p-2 text-xs text-muted">
          {visible(providerNotice)}
        </p>
      ) : null}
      <button
        type="button"
        className="self-start text-xs text-muted underline"
        aria-expanded={advanced}
        onClick={() => setDraft((d) => ({ ...d, advanced: !advanced }))}
      >
        {advanced
          ? "Hide advanced server settings"
          : "Server settings (advanced)"}
      </button>
      {advanced ? (
        <div className="grid gap-2 rounded-card border border-border p-3 sm:grid-cols-2">
          <Note
            text={
              advancedNeeded
                ? "The Hub couldn't work out this mailbox's servers. Type them here."
                : "Only needed when the Hub guesses wrong. IMAP 993, SMTP 465 or 587."
            }
          />
          <label className={labelClass}>
            <span className="text-xs text-muted">IMAP server</span>
            <input
              type="text"
              required
              value={draft.imapHost}
              placeholder="imap.example.com"
              onChange={(e) => {
                const value = e.currentTarget.value;
                setDraft((d) => ({ ...d, imapHost: value }));
              }}
              className={inputClass}
            />
          </label>
          <label className={labelClass}>
            <span className="text-xs text-muted">IMAP port</span>
            <input
              type="number"
              required
              min={1}
              max={65535}
              value={draft.imapPort}
              onChange={(e) => {
                const value = e.currentTarget.value;
                setDraft((d) => ({ ...d, imapPort: value }));
              }}
              className={inputClass}
            />
          </label>
          <label className={labelClass}>
            <span className="text-xs text-muted">SMTP server</span>
            <input
              type="text"
              required
              value={draft.smtpHost}
              placeholder="smtp.example.com"
              onChange={(e) => {
                const value = e.currentTarget.value;
                setDraft((d) => ({ ...d, smtpHost: value }));
              }}
              className={inputClass}
            />
          </label>
          <label className={labelClass}>
            <span className="text-xs text-muted">SMTP port</span>
            <input
              type="number"
              required
              min={1}
              max={65535}
              value={draft.smtpPort}
              onChange={(e) => {
                const value = e.currentTarget.value;
                setDraft((d) => ({ ...d, smtpPort: value }));
              }}
              className={inputClass}
            />
          </label>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={busy || unavailable !== undefined}
          className={primaryClass}
        >
          {busy ? "Connecting…" : "Connect"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className={quietClass}
        >
          Cancel
        </button>
      </div>
      <Note text="The password is saved in your Secret Vault. Bots never see it." />
    </form>
  );
}

function CalendarForm({
  tile,
  busy,
  onConnect,
  onCancel,
}: {
  tile: ConnectorCatalogueEntry;
  busy: boolean;
  onConnect: (url: string, name: string) => void;
  onCancel: () => void;
}) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const helpUrl = externalUrl(tile.helpUrl);
  return (
    <form
      className="mt-3 flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        onConnect(url, name);
      }}
    >
      <label className={labelClass}>
        <span className="text-xs text-muted">Secret calendar address</span>
        <input
          type="url"
          required
          value={url}
          placeholder="https://calendar.google.com/calendar/ical/…/basic.ics"
          onChange={(e) => setUrl(e.currentTarget.value)}
          className={inputClass}
        />
      </label>
      <label className={labelClass}>
        <span className="text-xs text-muted">Name (optional)</span>
        <input
          type="text"
          value={name}
          placeholder="Family calendar"
          onChange={(e) => setName(e.currentTarget.value)}
          className={inputClass}
        />
      </label>
      <Note text={tile.help} />
      {helpUrl !== undefined ? (
        <a
          href={helpUrl}
          target="_blank"
          rel="noreferrer"
          className="self-start text-xs text-muted underline"
        >
          Open your calendar settings
        </a>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={primaryClass}>
          {busy ? "Connecting…" : "Connect"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className={quietClass}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * CN-09: the optional "Lots of apps (via Composio)" tile. It is its own small screen state
 * because Composio has many linked apps and its own search; the phase-1 tiles stay a flat
 * one-connection-each.
 *
 * The privacy trade-off is stated before the connect form, not in small print: Composio
 * holds the app sign-ins and sees what bots fetch. The key is a password field and goes
 * straight to the vault. A pending link shows the hosted sign-in as a link (never a
 * `javascript:` URL) and polls the Hub for the active account.
 */
function hasPendingComposio(links: readonly ComposioLinkView[]): boolean {
  return links.some(
    (link) =>
      link.status === "pending" ||
      (link.accounts?.some((account) => account.status === "pending") ?? false),
  );
}

function summarizeComposioAccountStatus(
  accounts: readonly ComposioAccountView[],
): "connected" | "pending" | "error" {
  if (accounts.some((a) => a.status === "connected")) return "connected";
  if (accounts.some((a) => a.status === "pending")) return "pending";
  return "error";
}

function ComposioTile({
  client,
  initial,
  initialToolkits,
  bots,
  togglingKey,
  onToggleBotTools,
  onSetBotsTools,
}: {
  client: ConnectorsPanelClient;
  initial?: ComposioStatusView;
  initialToolkits?: readonly ComposioToolkitView[];
  bots?: readonly Bot[] | undefined;
  togglingKey?: string | undefined;
  onToggleBotTools?: (
    bot: Bot,
    tools: readonly string[],
    enable: boolean,
  ) => void;
  onSetBotsTools?: (
    targetBots: readonly Bot[],
    tools: readonly string[],
    enable: boolean,
    removePrefix?: string,
  ) => void;
}) {
  const [status, setStatus] = useState<ComposioStatusView | null>(
    initial ?? null,
  );
  const [loadError, setLoadError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [key, setKey] = useState("");
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [query, setQuery] = useState("");
  const [toolkits, setToolkits] = useState<readonly ComposioToolkitView[]>(
    initialToolkits ?? [],
  );
  const [searched, setSearched] = useState(initialToolkits !== undefined);
  const [pendingUrl, setPendingUrl] = useState<string>();
  const [pendingUrls, setPendingUrls] = useState<Record<string, string>>({});
  const [confirmingUnlink, setConfirmingUnlink] = useState<string>();
  const [renamingKey, setRenamingKey] = useState<string>();
  const [renameDraft, setRenameDraft] = useState("");

  useEffect(() => {
    if (initial) return;
    let live = true;
    client.composioStatus().then(
      (result) => {
        if (live) setStatus(result.status);
      },
      (reason: unknown) => {
        if (!live) return;
        setLoadError(
          reason instanceof Error
            ? visible(reason.message)
            : "Composio's status couldn't be read",
        );
      },
    );
    return () => {
      live = false;
    };
  }, [client, initial]);

  // A sign-in happens in another tab, so the only way to see it finish is to ask again.
  const hasPending = status ? hasPendingComposio(status.links) : false;
  useEffect(() => {
    if (!hasPending) return;
    let live = true;
    const timer = setInterval(() => {
      void client.composioStatus(true).then(
        (result) => {
          if (!live) return;
          setStatus(result.status);
          if (!hasPendingComposio(result.status.links)) {
            setPendingUrl(undefined);
            setPendingUrls({});
          }
        },
        () => {},
      );
    }, 3000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [client, hasPending]);

  const apply = (next: ComposioStatusView) => setStatus(next);
  const replaceLink = (link: ComposioLinkView) => {
    setStatus((current) =>
      current
        ? {
            ...current,
            links: current.links.some((l) => l.toolkit === link.toolkit)
              ? current.links.map((l) =>
                  l.toolkit === link.toolkit ? link : l,
                )
              : [...current.links, link],
          }
        : current,
    );
  };

  const connect = async () => {
    const trimmed = key.trim();
    if (trimmed === "") {
      setError(
        "Paste a Composio Consumer API key (ck_…) from dashboard.composio.dev or a Project API key (ak_…) from platform.composio.dev.",
      );
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.composioConnect({ apiKey: trimmed });
      apply(result.status);
      setKey("");
      setEditing(false);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "Composio couldn't be connected",
      );
    } finally {
      setBusy(false);
    }
  };

  const check = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.composioStatus(true);
      apply(result.status);
      if (!hasPendingComposio(result.status.links)) {
        setPendingUrl(undefined);
        setPendingUrls({});
      }
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "Composio couldn't be checked",
      );
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await client.composioDisconnect();
      apply({ connected: false, links: [] });
      setConfirming(false);
      setToolkits([]);
      setSearched(false);
      setPendingUrl(undefined);
      setPendingUrls({});
      setRenamingKey(undefined);
      setRenameDraft("");
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "Composio couldn't be disconnected",
      );
    } finally {
      setBusy(false);
    }
  };

  const search = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.composioToolkits(query.trim());
      setToolkits(result.toolkits);
      setSearched(true);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "Composio's apps couldn't be searched",
      );
    } finally {
      setBusy(false);
    }
  };

  const openValidatedUrl = (rawUrl: string): string | undefined => {
    const url = externalUrl(rawUrl);
    if (url === undefined) {
      setError("Composio returned a sign-in link the browser won't open.");
      return undefined;
    }
    try {
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      // A browser that refuses the tab still gets the clickable fallback banner below.
    }
    setPendingUrl(url);
    return url;
  };

  const link = async (toolkit: string, cachedUrlKey?: string) => {
    if (cachedUrlKey && pendingUrls[cachedUrlKey] !== undefined) {
      setError(undefined);
      openValidatedUrl(pendingUrls[cachedUrlKey] as string);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.composioLink(toolkit);
      replaceLink(result.link);
      if (result.url === "") {
        setPendingUrl(undefined);
        return;
      }
      const url = openValidatedUrl(result.url);
      if (url !== undefined) {
        const slotId =
          result.accountId ??
          result.link.accounts?.findLast((a) => a.status === "pending")
            ?.accountId;
        if (slotId) {
          setPendingUrls((prev) => ({
            ...prev,
            [`${toolkit}:${slotId}`]: url,
          }));
        }
      }
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "that app's sign-in couldn't be started",
      );
    } finally {
      setBusy(false);
    }
  };

  const unlink = async (toolkit: string, accountId?: string) => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.composioUnlink(toolkit, accountId);
      if (result.removed) {
        let stillHasPending = false;
        setStatus((current) => {
          if (!current) return current;
          const nextLinks =
            accountId === undefined
              ? current.links.filter((l) => l.toolkit !== toolkit)
              : current.links.flatMap((l) => {
                  if (l.toolkit !== toolkit) return [l];
                  const nextAccounts = (l.accounts ?? []).filter(
                    (a) => a.accountId !== accountId,
                  );
                  if (nextAccounts.length === 0) return [];
                  return [
                    {
                      ...l,
                      status: summarizeComposioAccountStatus(nextAccounts),
                      accounts: nextAccounts,
                    },
                  ];
                });
          stillHasPending = hasPendingComposio(nextLinks);
          return { ...current, links: nextLinks };
        });
        if (accountId !== undefined) {
          setPendingUrls((prev) => {
            const next = { ...prev };
            delete next[`${toolkit}:${accountId}`];
            return next;
          });
        } else {
          setPendingUrls((prev) => {
            const next: Record<string, string> = {};
            for (const [k, v] of Object.entries(prev)) {
              if (!k.startsWith(`${toolkit}:`)) next[k] = v;
            }
            return next;
          });
        }
        if (!stillHasPending) setPendingUrl(undefined);
      }
      setConfirmingUnlink(undefined);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "that app couldn't be unlinked",
      );
    } finally {
      setBusy(false);
    }
  };

  const renameAccount = async (toolkit: string, accountId: string) => {
    if (!client.composioRenameAccount) return;
    const trimmed = renameDraft.trim();
    if (trimmed === "") {
      setError("Enter a label for this account.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.composioRenameAccount({
        toolkit,
        accountId,
        alias: trimmed,
      });
      replaceLink(result.link);
      setRenamingKey(undefined);
      setRenameDraft("");
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "that account's label couldn't be updated",
      );
    } finally {
      setBusy(false);
    }
  };

  const risk = async (linkRow: ComposioLinkView, tool: ComposioToolView) => {
    setError(undefined);
    try {
      const result = await client.composioRisk({
        tool: tool.slug,
        risk: tool.risk === "read" ? "write" : "read",
      });
      replaceLink({
        ...linkRow,
        tools: (linkRow.tools ?? []).map((t) =>
          t.slug === result.tool.slug ? result.tool : t,
        ),
      });
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "that tool's setting couldn't be saved",
      );
    }
  };

  const changePreset = async (preset: ComposioApprovalPreset) => {
    if (!client.composioPreset) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.composioPreset(preset);
      apply(result.status);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "that approval preset couldn't be saved",
      );
    } finally {
      setBusy(false);
    }
  };

  if (status === null) {
    return (
      <article
        aria-label="Lots of apps (via Composio)"
        className="flex min-w-0 flex-col rounded-card border border-border bg-card p-4"
      >
        <div className="flex items-center gap-2">
          <span aria-hidden="true" className="text-xl">
            🔗
          </span>
          <h3 className="text-sm font-semibold">Lots of apps (via Composio)</h3>
          <span className="rounded-card border border-border px-1 text-[10px] uppercase text-muted">
            Optional
          </span>
        </div>
        <ErrorLine text={loadError} />
        {loadError === undefined ? (
          <p className="mt-1 text-xs text-muted">Reading Composio…</p>
        ) : null}
      </article>
    );
  }

  if (!status.connected) {
    return (
      <article
        aria-label="Lots of apps (via Composio)"
        className="flex min-w-0 flex-col rounded-card border border-border bg-card p-4"
      >
        <div className="flex items-center gap-2">
          <span aria-hidden="true" className="text-xl">
            🔗
          </span>
          <h3 className="text-sm font-semibold">Lots of apps (via Composio)</h3>
          <span className="rounded-card border border-border px-1 text-[10px] uppercase text-muted">
            Optional
          </span>
        </div>
        <p className="mt-1 text-xs text-muted">
          Sign in to Gmail, Calendar, Drive, Notion, Slack and about a thousand
          more apps with one key — including multiple accounts per app, managed
          directly inside BokyBot.
        </p>
        <p className="mt-2 rounded-card border border-border p-2 text-xs text-muted">
          Uses Composio, a third-party service: it holds the sign-ins for the
          apps you link and sees what your bots fetch. Google's sign-in screen
          says “Composio”. Free for personal use: 10,000 tool calls a month and
          10 linked accounts per app. Once you enter your key, you can connect,
          label, and remove accounts here without visiting
          dashboard.composio.dev.
        </p>
        <ErrorLine text={error} />
        {editing ? (
          <form
            className="mt-3 flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void connect();
            }}
          >
            <label className={labelClass}>
              <span className="text-xs text-muted">Composio API key</span>
              <input
                type="password"
                required
                value={key}
                autoComplete="new-password"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                data-1p-ignore=""
                data-lpignore="true"
                data-bwignore=""
                onChange={(event) => setKey(event.currentTarget.value)}
                className={inputClass}
              />
            </label>
            <p className="text-xs text-muted">
              Two key types work:
              <br />• <span className="font-medium">Consumer API key</span> (
              <code>ck_…</code>):{" "}
              <span className="font-medium">dashboard.composio.dev</span> →
              Sessions &amp; API Key.{" "}
              <a
                href="https://dashboard.composio.dev/"
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                Open Dashboard
              </a>
              <br />•{" "}
              <span className="font-medium">Developer Project API key</span> (
              <code>ak_…</code>):{" "}
              <span className="font-medium">platform.composio.dev</span> →
              Project Settings → API Keys.{" "}
              <a
                href="https://platform.composio.dev/"
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                Open Platform
              </a>
              <br />
              User (<code>uak_…</code>) and Organization (<code>oak_…</code>)
              keys are not supported.
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={busy} className={primaryClass}>
                {busy ? "Checking the key…" : "Connect"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setEditing(false);
                  setKey("");
                  setError(undefined);
                }}
                className={quietClass}
              >
                Cancel
              </button>
            </div>
            <Note text="The key is saved in your Secret Vault, bound to Composio's host. Bots never see it." />
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setEditing(true)}
            className={`${primaryClass} mt-3 self-start`}
          >
            Connect
          </button>
        )}
      </article>
    );
  }

  const consumerMode = status.mode === "consumer";
  const activePreset: ComposioApprovalPreset =
    status.approvalPreset ?? "reads_auto";
  const mcpLink = status.links.find((l) => l.toolkit === "composio_mcp");
  const appLinks = status.links.filter((l) => l.toolkit !== "composio_mcp");
  const linkByToolkit = new Map(appLinks.map((l) => [l.toolkit, l]));

  const consumerTools = mcpLink?.tools ?? [];
  const isRecommendedTool = (tool: ComposioToolView) =>
    tool.recommended !== undefined
      ? tool.recommended
      : COMPOSIO_CORE_SLUG_SET.has(tool.slug);
  const coreConsumerTools = consumerTools.filter(isRecommendedTool);
  const advancedConsumerTools = consumerTools.filter(
    (t) => !isRecommendedTool(t),
  );

  const devToolsList = appLinks.flatMap((l) =>
    (l.tools ?? []).map((t) => `composio_${t.slug.toLowerCase()}`),
  );
  const toolsToEnableOnBot = consumerMode
    ? coreConsumerTools.length > 0
      ? coreConsumerTools.map((t) => `composio_${t.slug.toLowerCase()}`)
      : COMPOSIO_CORE_TOOL_NAMES
    : devToolsList;

  const personalBots = (bots ?? []).filter((b) => b.visibility !== "shared");
  const hasAnyComposioTool = (bot: Bot) =>
    bot.tools.some((t) => t.startsWith("composio_"));
  const allPersonalEnabled =
    personalBots.length > 0 && personalBots.every(hasAnyComposioTool);

  const trimmedQuery = query.trim().toLowerCase();
  const appCards: {
    slug: string;
    name: string;
    description?: string;
    link?: ComposioLinkView;
  }[] = [];
  const seenSlugs = new Set<string>();
  const pushAppCard = (
    slug: string,
    name: string,
    description: string | undefined,
    linkedRow: ComposioLinkView | undefined,
  ) => {
    if (slug === "composio_mcp" || seenSlugs.has(slug)) return;
    seenSlugs.add(slug);
    appCards.push({
      slug,
      name,
      ...(description !== undefined ? { description } : {}),
      ...(linkedRow !== undefined ? { link: linkedRow } : {}),
    });
  };

  if (trimmedQuery === "") {
    for (const linkedRow of appLinks) {
      const popular = COMPOSIO_POPULAR_BY_SLUG.get(linkedRow.toolkit);
      pushAppCard(
        linkedRow.toolkit,
        popular?.name ?? linkedRow.name,
        popular?.description,
        linkedRow,
      );
    }
    for (const app of COMPOSIO_POPULAR_APPS) {
      if (!app.featured) continue;
      pushAppCard(
        app.slug,
        app.name,
        app.description,
        linkByToolkit.get(app.slug),
      );
    }
  } else {
    for (const linkedRow of appLinks) {
      const popular = COMPOSIO_POPULAR_BY_SLUG.get(linkedRow.toolkit);
      const name = popular?.name ?? linkedRow.name;
      const description = popular?.description;
      if (
        linkedRow.toolkit.includes(trimmedQuery) ||
        name.toLowerCase().includes(trimmedQuery) ||
        (description ?? "").toLowerCase().includes(trimmedQuery)
      ) {
        pushAppCard(linkedRow.toolkit, name, description, linkedRow);
      }
    }
    for (const app of COMPOSIO_POPULAR_APPS) {
      if (
        app.slug.includes(trimmedQuery) ||
        app.name.toLowerCase().includes(trimmedQuery) ||
        app.description.toLowerCase().includes(trimmedQuery)
      ) {
        pushAppCard(
          app.slug,
          app.name,
          app.description,
          linkByToolkit.get(app.slug),
        );
      }
    }
    for (const found of toolkits) {
      const popular = COMPOSIO_POPULAR_BY_SLUG.get(found.slug);
      pushAppCard(
        found.slug,
        popular?.name ?? found.name,
        found.description ?? popular?.description,
        linkByToolkit.get(found.slug),
      );
    }
  }

  return (
    <article
      aria-label="Lots of apps (via Composio)"
      className="flex min-w-0 flex-col rounded-card border border-border bg-card p-4 sm:col-span-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span aria-hidden="true" className="text-xl">
            🔗
          </span>
          <h3 className="text-sm font-semibold">Lots of apps (via Composio)</h3>
          <span className="rounded-card border border-border px-1 text-[10px] uppercase text-muted">
            Optional
          </span>
          <span className="rounded-card border border-border bg-bg px-2 py-0.5 text-xs text-fg">
            {consumerMode
              ? "Connected · Consumer MCP"
              : "Connected · Developer API"}
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void check()}
            className={quietClass}
          >
            {busy ? "Checking…" : "Refresh"}
          </button>
          {confirming ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void disconnect()}
                className={primaryClass}
              >
                Yes, disconnect
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirming(false)}
                className={quietClass}
              >
                Keep it
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirming(true)}
              className={quietClass}
            >
              Disconnect
            </button>
          )}
        </div>
      </div>

      <p className="mt-1 text-xs text-muted">
        Composio holds your app sign-ins and sees what bots fetch. Connect apps,
        add multiple accounts per app, label them (e.g. Personal or School), and
        remove accounts right here without visiting dashboard.composio.dev.
      </p>
      <ErrorLine text={error} />
      {status.status === "error" && status.lastError !== undefined ? (
        <p role="alert" className="mt-1 text-xs text-danger">
          {visible(status.lastError)}
        </p>
      ) : null}

      <div className="mt-3 flex flex-col gap-2 rounded-card border border-border p-3">
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-fg">
            Approval permissions
          </span>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              aria-pressed={activePreset === "reads_auto"}
              disabled={busy || !client.composioPreset}
              onClick={() => void changePreset("reads_auto")}
              className={`min-h-8 rounded-card border px-2.5 py-1 text-xs disabled:opacity-50 ${
                activePreset === "reads_auto"
                  ? "border-accent bg-accent/15 font-medium text-fg"
                  : "border-border bg-bg text-muted hover:text-fg"
              }`}
            >
              Reads automatic, writes ask first
            </button>
            <button
              type="button"
              aria-pressed={activePreset === "ask_all"}
              disabled={busy || !client.composioPreset}
              onClick={() => void changePreset("ask_all")}
              className={`min-h-8 rounded-card border px-2.5 py-1 text-xs disabled:opacity-50 ${
                activePreset === "ask_all"
                  ? "border-accent bg-accent/15 font-medium text-fg"
                  : "border-border bg-bg text-muted hover:text-fg"
              }`}
            >
              Ask before everything
            </button>
          </div>
          <p className="text-xs text-muted">
            {activePreset === "ask_all"
              ? "Every Composio action asks for your approval first."
              : "Bots can search and read connected apps automatically. Sending, creating, editing, or deleting always asks first."}
          </p>
        </div>

        {personalBots.length > 0 && (onSetBotsTools || onToggleBotTools) ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
            <span className="text-xs text-muted">Enabled on bots:</span>
            {personalBots.map((bot) => {
              const enabled = hasAnyComposioTool(bot);
              const disabledForEmptyDev =
                !consumerMode && !enabled && toolsToEnableOnBot.length === 0;
              return (
                <button
                  key={bot.id}
                  type="button"
                  aria-pressed={enabled}
                  disabled={
                    busy || togglingKey !== undefined || disabledForEmptyDev
                  }
                  onClick={() => {
                    if (onSetBotsTools) {
                      onSetBotsTools(
                        [bot],
                        toolsToEnableOnBot,
                        !enabled,
                        "composio_",
                      );
                    } else if (onToggleBotTools) {
                      onToggleBotTools(
                        bot,
                        enabled
                          ? bot.tools.filter((t) => t.startsWith("composio_"))
                          : toolsToEnableOnBot,
                        !enabled,
                      );
                    }
                  }}
                  className={`min-h-8 rounded-card border px-2.5 py-1 text-xs disabled:opacity-50 ${
                    enabled
                      ? "border-accent bg-accent/15 font-medium text-fg"
                      : "border-border bg-bg text-muted hover:text-fg"
                  }`}
                >
                  {togglingKey === `${bot.id}:composio`
                    ? `${bot.name}…`
                    : bot.name}
                </button>
              );
            })}
            {onSetBotsTools ? (
              <button
                type="button"
                disabled={
                  busy ||
                  togglingKey !== undefined ||
                  (!allPersonalEnabled && toolsToEnableOnBot.length === 0)
                }
                onClick={() =>
                  onSetBotsTools(
                    personalBots,
                    toolsToEnableOnBot,
                    !allPersonalEnabled,
                    "composio_",
                  )
                }
                className="min-h-8 rounded-card border border-border px-2.5 py-1 text-xs text-fg disabled:opacity-50"
              >
                {allPersonalEnabled ? "Disable all" : "Enable all"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <form
        className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-end"
        onSubmit={(event) => {
          event.preventDefault();
          void search();
        }}
      >
        <label className={`${labelClass} min-w-0 flex-1`}>
          <span className="text-xs text-muted">Search apps</span>
          <input
            type="search"
            value={query}
            placeholder="Search apps (Gmail, Slack, Jira, Linear…)"
            onChange={(event) => setQuery(event.currentTarget.value)}
            className={inputClass}
          />
        </label>
        <button
          type="submit"
          disabled={busy}
          className={`${primaryClass} self-start sm:self-auto`}
        >
          {busy ? "Searching…" : "Search"}
        </button>
      </form>

      {pendingUrl !== undefined ? (
        <p className="mt-2 rounded-card border border-border p-2 text-xs text-fg">
          Finish signing in on Composio, then come back.{" "}
          <a
            href={pendingUrl}
            target="_blank"
            rel="noreferrer"
            className="underline"
          >
            Open sign-in link
          </a>
        </p>
      ) : null}

      {appCards.some((app) => COMPOSIO_GOOGLE_WORKSPACE_SLUGS.has(app.slug)) ||
      appLinks.some((l) => COMPOSIO_GOOGLE_WORKSPACE_SLUGS.has(l.toolkit)) ? (
        <p className="mt-3 rounded-card border border-border bg-surface-2/40 p-2 text-xs text-muted">
          Heads up for Google Workspace apps: starting February 1, 2027, Google
          requires AI agents to use official Google Workspace MCP servers. For
          long-term compliance, use BokyBot's official Google Workspace MCP
          presets under MCP servers.
        </p>
      ) : null}

      <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {appCards.map((app) => {
          const linkState = app.link;
          const isConnected = linkState?.status === "connected";
          const isPending = linkState?.status === "pending";
          const isError = linkState?.status === "error";
          const isGoogleWorkspaceApp = COMPOSIO_GOOGLE_WORKSPACE_SLUGS.has(
            app.slug,
          );
          const accounts = linkState?.accounts ?? [];
          const connectedAccountsCount = accounts.filter(
            (a) => a.status === "connected",
          ).length;
          return (
            <div
              key={app.slug}
              className="flex flex-col justify-between gap-2 rounded-card border border-border p-2.5"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="truncate text-sm font-medium">
                    {visible(app.name)}
                  </span>
                  {isConnected ? (
                    <span className="rounded-card border border-accent bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-fg">
                      Active
                    </span>
                  ) : isPending ? (
                    <span className="rounded-card border border-border px-1.5 py-0.5 text-[11px] text-muted">
                      Waiting for sign-in…
                    </span>
                  ) : isError ? (
                    <span className="rounded-card border border-border px-1.5 py-0.5 text-[11px] text-danger">
                      Needs attention
                    </span>
                  ) : null}
                </div>
                {app.description !== undefined ? (
                  <p className="mt-1 text-xs text-muted">
                    {visible(app.description)}
                  </p>
                ) : null}
                {isGoogleWorkspaceApp ? (
                  <p className="mt-1 text-[11px] text-muted">
                    Official Google MCP preset available under MCP servers (Feb
                    1, 2027 requirement for AI agents).
                  </p>
                ) : null}
                {isError && linkState?.lastError !== undefined ? (
                  <p role="alert" className="mt-1 text-xs text-danger">
                    {visible(linkState.lastError)}
                  </p>
                ) : null}

                {isConnected && accounts.length > 0 ? (
                  <ul className="mt-2 flex flex-col gap-1.5">
                    {accounts.map((acc, idx) => {
                      const accKey = `${app.slug}:${acc.accountId}`;
                      const confirmKey = `acc:${accKey}`;
                      const isRenaming = renamingKey === accKey;
                      const isSynthetic = acc.accountId.startsWith("pending_");
                      const secondaryText = acc.label ?? acc.email ?? undefined;
                      const displayIdentifier =
                        acc.alias ??
                        secondaryText ??
                        (accounts.length > 1
                          ? `Account ${idx + 1}`
                          : "Connected account");

                      if (acc.status === "pending") {
                        return (
                          <li
                            key={acc.accountId}
                            className="flex flex-col gap-1.5 rounded-card border border-border bg-bg/60 p-1.5 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1">
                              <span className="font-medium text-fg">
                                {acc.alias ? visible(acc.alias) : "New account"}
                              </span>
                              <span className="text-[11px] text-muted">
                                Waiting for sign-in…
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                aria-label={`Sign in to ${app.name} account`}
                                disabled={busy}
                                onClick={() => void link(app.slug, accKey)}
                                className="min-h-7 rounded-card border border-accent bg-accent/15 px-2 text-xs font-medium text-fg disabled:opacity-50"
                              >
                                Sign in
                              </button>
                              <button
                                type="button"
                                aria-label={`Cancel pending ${app.name} account`}
                                disabled={busy}
                                onClick={() =>
                                  void unlink(app.slug, acc.accountId)
                                }
                                className="min-h-7 rounded-card border border-border px-2 text-xs text-muted hover:text-fg disabled:opacity-50"
                              >
                                Cancel
                              </button>
                            </div>
                          </li>
                        );
                      }

                      return (
                        <li
                          key={acc.accountId}
                          className="flex flex-col gap-1.5 rounded-card border border-border bg-bg/60 p-1.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="truncate font-medium text-fg">
                                  {visible(displayIdentifier)}
                                </span>
                                {connectedAccountsCount > 1 &&
                                acc.isDefault === true ? (
                                  <span className="rounded-card border border-accent bg-accent/15 px-1 py-0.5 text-[10px] font-medium text-fg">
                                    Default
                                  </span>
                                ) : null}
                                {acc.status === "error" ? (
                                  <span className="rounded-card border border-border px-1 py-0.5 text-[10px] text-danger">
                                    Needs attention
                                  </span>
                                ) : null}
                              </div>
                              {acc.alias !== undefined &&
                              secondaryText !== undefined &&
                              secondaryText !== acc.alias ? (
                                <p className="truncate text-[11px] text-muted">
                                  {visible(secondaryText)}
                                </p>
                              ) : null}
                            </div>
                          </div>

                          {isRenaming ? (
                            <form
                              className="flex flex-wrap items-center gap-1"
                              onSubmit={(event) => {
                                event.preventDefault();
                                void renameAccount(app.slug, acc.accountId);
                              }}
                            >
                              <input
                                type="text"
                                aria-label={`Label for ${displayIdentifier} (${app.name})`}
                                value={renameDraft}
                                maxLength={100}
                                placeholder="e.g. Personal, School"
                                onChange={(event) =>
                                  setRenameDraft(event.currentTarget.value)
                                }
                                className="min-h-7 min-w-0 flex-1 rounded-card border border-border bg-bg px-2 text-xs text-fg"
                              />
                              <button
                                type="submit"
                                disabled={busy}
                                className="min-h-7 rounded-card bg-accent px-2 text-xs font-semibold text-accent-fg disabled:opacity-50"
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setRenamingKey(undefined);
                                  setRenameDraft("");
                                }}
                                className="min-h-7 rounded-card border border-border px-2 text-xs text-muted hover:text-fg disabled:opacity-50"
                              >
                                Cancel
                              </button>
                            </form>
                          ) : (
                            <div className="flex flex-wrap items-center gap-1">
                              {client.composioRenameAccount && !isSynthetic ? (
                                <button
                                  type="button"
                                  aria-label={`Rename ${displayIdentifier} (${app.name})`}
                                  disabled={busy}
                                  onClick={() => {
                                    setRenamingKey(accKey);
                                    setRenameDraft(acc.alias ?? "");
                                    setConfirmingUnlink(undefined);
                                  }}
                                  className="min-h-7 rounded-card border border-border px-2 text-[11px] text-muted hover:text-fg disabled:opacity-50"
                                >
                                  Rename
                                </button>
                              ) : null}
                              {confirmingUnlink === confirmKey ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() =>
                                      void unlink(app.slug, acc.accountId)
                                    }
                                    className="min-h-7 rounded-card bg-accent px-2 text-[11px] font-semibold text-accent-fg disabled:opacity-50"
                                  >
                                    Yes, unlink
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() =>
                                      setConfirmingUnlink(undefined)
                                    }
                                    className="min-h-7 rounded-card border border-border px-2 text-[11px] text-fg disabled:opacity-50"
                                  >
                                    Keep it
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  aria-label={`Unlink ${displayIdentifier} (${app.name})`}
                                  disabled={busy}
                                  onClick={() => {
                                    setConfirmingUnlink(confirmKey);
                                    setRenamingKey(undefined);
                                  }}
                                  className="min-h-7 rounded-card border border-border px-2 text-[11px] text-muted hover:text-fg disabled:opacity-50"
                                >
                                  Unlink
                                </button>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {isConnected ? (
                  <>
                    <button
                      type="button"
                      aria-label={`+ Add account (${app.name})`}
                      disabled={busy}
                      onClick={() => void link(app.slug)}
                      className="min-h-8 rounded-card border border-border px-2.5 text-xs font-medium text-fg disabled:opacity-50"
                    >
                      + Add account
                    </button>
                    {accounts.length === 0 ? (
                      confirmingUnlink === app.slug ? (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void unlink(app.slug)}
                            className="min-h-8 rounded-card bg-accent px-2.5 text-xs font-semibold text-accent-fg disabled:opacity-50"
                          >
                            Yes, unlink
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmingUnlink(undefined)}
                            className="min-h-8 rounded-card border border-border px-2.5 text-xs text-fg disabled:opacity-50"
                          >
                            Keep it
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          aria-label={`Unlink ${app.name}`}
                          disabled={busy}
                          onClick={() => setConfirmingUnlink(app.slug)}
                          className="min-h-8 rounded-card border border-border px-2.5 text-xs text-muted hover:text-fg disabled:opacity-50"
                        >
                          Unlink
                        </button>
                      )
                    ) : null}
                  </>
                ) : isPending ? (
                  <>
                    <button
                      type="button"
                      aria-label={`Sign in to ${app.name}`}
                      disabled={busy}
                      onClick={() =>
                        void link(
                          app.slug,
                          accounts[0]
                            ? `${app.slug}:${accounts[0].accountId}`
                            : undefined,
                        )
                      }
                      className="min-h-8 rounded-card border border-accent bg-accent/15 px-2.5 text-xs font-medium text-fg disabled:opacity-50"
                    >
                      Sign in
                    </button>
                    <button
                      type="button"
                      aria-label={`Cancel ${app.name} sign-in`}
                      disabled={busy}
                      onClick={() =>
                        void unlink(
                          app.slug,
                          accounts.length === 1
                            ? accounts[0]?.accountId
                            : undefined,
                        )
                      }
                      className="min-h-8 rounded-card border border-border px-2.5 text-xs text-muted hover:text-fg disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </>
                ) : isError ? (
                  <>
                    <button
                      type="button"
                      aria-label={`Reconnect ${app.name}`}
                      disabled={busy}
                      onClick={() => void link(app.slug)}
                      className="min-h-8 rounded-card border border-accent bg-accent/15 px-2.5 text-xs font-medium text-fg disabled:opacity-50"
                    >
                      Reconnect
                    </button>
                    <button
                      type="button"
                      aria-label={`Unlink ${app.name}`}
                      disabled={busy}
                      onClick={() => void unlink(app.slug)}
                      className="min-h-8 rounded-card border border-border px-2.5 text-xs text-muted hover:text-fg disabled:opacity-50"
                    >
                      Unlink
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    aria-label={`Connect ${app.name}`}
                    disabled={busy}
                    onClick={() => void link(app.slug)}
                    className="min-h-8 rounded-card border border-border px-2.5 text-xs font-medium text-fg disabled:opacity-50"
                  >
                    Connect
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {appCards.length === 0 && trimmedQuery !== "" ? (
        <p className="mt-2 text-xs text-muted">
          {searched
            ? "No apps match that search."
            : "Press Search to check all 500+ Composio apps."}
        </p>
      ) : null}

      <details className="mt-4 rounded-card border border-border p-2.5">
        <summary className="cursor-pointer text-xs font-medium text-muted">
          {consumerMode
            ? `Advanced tools & permissions · ${coreConsumerTools.length} of ${consumerTools.length} core tools enabled by default`
            : `Advanced tools & permissions · ${devToolsList.length} tools`}
        </summary>

        {consumerMode ? (
          <div className="mt-3 flex flex-col gap-3">
            {mcpLink === undefined || consumerTools.length === 0 ? (
              <p className="text-xs text-muted">
                No MCP tools loaded yet. Press Refresh to fetch them.
              </p>
            ) : (
              <>
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-fg">
                    Core tools (enabled by default)
                  </span>
                  {coreConsumerTools.map((tool) => {
                    const locked = COMPOSIO_LOCKED_SLUGS.has(tool.slug);
                    const perAction = COMPOSIO_PER_ACTION_SLUGS.has(tool.slug);
                    return locked ? (
                      <div
                        key={tool.slug}
                        className="flex flex-col gap-0.5 rounded-card border border-border p-2 text-xs"
                      >
                        <span className="font-medium">
                          {visible(tool.name)}
                        </span>
                        <span className="text-muted">
                          {perAction
                            ? activePreset === "ask_all"
                              ? "Asks before every call (Ask before everything preset)"
                              : "Writes and account changes always ask first; verified reads follow your preset"
                            : "High-risk tool: always asks first"}
                        </span>
                      </div>
                    ) : (
                      <label
                        key={tool.slug}
                        className="flex min-h-9 items-start gap-2 text-xs"
                      >
                        <input
                          type="checkbox"
                          className="mt-1 size-3.5"
                          checked={tool.risk === "read"}
                          disabled={busy || activePreset === "ask_all"}
                          onChange={() => void risk(mcpLink, tool)}
                        />
                        <span className="flex min-w-0 flex-col">
                          <span>{visible(tool.name)}</span>
                          <span className="text-muted">
                            {tool.risk === "read"
                              ? "Runs without asking"
                              : "Asks first"}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>

                {advancedConsumerTools.length > 0 ? (
                  <div className="flex flex-col gap-1.5 border-t border-border pt-2">
                    <span className="text-xs font-medium text-fg">
                      Advanced / high-risk tools (off by default)
                    </span>
                    <p className="text-xs text-muted">
                      Turn these on per bot in Bot settings → Tools only if you
                      explicitly need remote bash, workbench code execution, or
                      skills.
                    </p>
                    {advancedConsumerTools.map((tool) => {
                      const locked = COMPOSIO_LOCKED_SLUGS.has(tool.slug);
                      return locked ? (
                        <div
                          key={tool.slug}
                          className="flex flex-col gap-0.5 rounded-card border border-border p-2 text-xs"
                        >
                          <span className="font-medium">
                            {visible(tool.name)}
                          </span>
                          <span className="text-muted">
                            High-risk tool: always asks first
                          </span>
                        </div>
                      ) : (
                        <label
                          key={tool.slug}
                          className="flex min-h-9 items-start gap-2 text-xs"
                        >
                          <input
                            type="checkbox"
                            className="mt-1 size-3.5"
                            checked={tool.risk === "read"}
                            disabled={busy || activePreset === "ask_all"}
                            onChange={() => void risk(mcpLink, tool)}
                          />
                          <span className="flex min-w-0 flex-col">
                            <span>{visible(tool.name)}</span>
                            <span className="text-muted">
                              {tool.risk === "read"
                                ? "Runs without asking (you marked it read)"
                                : "Asks first"}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : (
          <div className="mt-3 flex flex-col gap-2">
            {appLinks.length === 0 ? (
              <p className="text-xs text-muted">
                No apps connected yet. Connect an app above to inspect its
                tools.
              </p>
            ) : (
              appLinks.map((appLink) => (
                <div
                  key={appLink.toolkit}
                  className="flex flex-col gap-1 rounded-card border border-border p-2"
                >
                  <span className="text-xs font-medium">
                    {visible(appLink.name)}
                  </span>
                  {appLink.tools !== undefined && appLink.tools.length > 0 ? (
                    <div className="mt-1 flex flex-col gap-1">
                      {appLink.tools.slice(0, 40).map((tool) => (
                        <label
                          key={tool.slug}
                          className="flex min-h-9 items-start gap-2 text-xs"
                        >
                          <input
                            type="checkbox"
                            className="mt-1 size-3.5"
                            checked={tool.risk === "read"}
                            disabled={busy || activePreset === "ask_all"}
                            onChange={() => void risk(appLink, tool)}
                          />
                          <span className="flex min-w-0 flex-col">
                            <span>{visible(tool.name)}</span>
                            <span className="text-muted">
                              {tool.risk === "read"
                                ? "Reads without asking"
                                : "Asks first, like every write"}
                            </span>
                          </span>
                        </label>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-muted">No tools synced yet.</p>
                  )}
                  {appLink.status === "connected" &&
                  onToggleBotTools &&
                  appLink.tools !== undefined &&
                  appLink.tools.length > 0 ? (
                    <BotToolsRow
                      bots={bots}
                      tools={appLink.tools.map(
                        (t) => `composio_${t.slug.toLowerCase()}`,
                      )}
                      togglingKey={togglingKey}
                      busy={busy}
                      onToggle={onToggleBotTools}
                    />
                  ) : null}
                </div>
              ))
            )}
          </div>
        )}
      </details>
    </article>
  );
}

/** BokyDo's own mark (its favicon: a white check on #db4c3f), inlined as SVG. */
function BokyDoMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" className="size-5 shrink-0">
      <rect width="32" height="32" rx="8" fill="#db4c3f" />
      <path
        d="M9 16.5l4.5 4.5L23 11.5"
        fill="none"
        stroke="#fff"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Crisp Google Colab-inspired CO ribbon mark, inlined as SVG for light/dark themes. */
function ColabMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" className="size-5 shrink-0">
      <rect width="32" height="32" rx="8" fill="#f9ab00" />
      <path
        d="M14.5 11.5a4.5 4.5 0 1 0 0 9"
        fill="none"
        stroke="#fff"
        strokeWidth="2.8"
        strokeLinecap="round"
      />
      <circle
        cx="19.5"
        cy="16"
        r="4.5"
        fill="none"
        stroke="#e37400"
        strokeWidth="2.8"
      />
      <path
        d="M19.5 11.5a4.5 4.5 0 0 1 0 9"
        fill="none"
        stroke="#fff"
        strokeWidth="2.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function McpPresetMark({
  catalogueId,
  icon,
}: {
  catalogueId: McpCatalogueId;
  icon: string;
}) {
  if (catalogueId === "bokydo") return <BokyDoMark />;
  if (catalogueId === "google_colab") return <ColabMark />;
  return (
    <span aria-hidden="true" className="text-xl">
      {icon}
    </span>
  );
}

const QUOTA_PROJECT_ERROR =
  "Google Cloud Project ID must be 6–30 lowercase letters, digits, or hyphens, starting with a letter and ending with a letter or digit.";

/**
 * CN-01a/CN-03: the MCP servers under Connectors. BokyDo is one tile; "Add an MCP server
 * by address" is the power-user one. Both ask only what a person knows (the address, and
 * a token when the server wants one), and the Hub works out the `/mcp` endpoint.
 *
 * A connected tile shows the address, its tool count, "Refresh tools" and Disconnect. The
 * tool list marks each tool read or write; ticking one is the owner's deliberate
 * loosening, and every server tool is off for every bot until the bot's Tools checklist
 * names it.
 */
/**
 * CN-01a/CN-03/CN-01b: the MCP servers under Connectors. BokyDo is one tile; "Add an MCP
 * server by address" is the power-user one. The product rule is dead simple: BokyDo asks
 * for its address and then **Sign in** — the browser goes to BokyDo's own consent page and
 * comes back by itself. A personal access token stays as a small link for headless setups.
 * The generic tile tries a sign-in first and only asks for a token when the server doesn't
 * offer one.
 *
 * A connected tile shows the address, its tool count, "Refresh tools" and Disconnect; a
 * server whose sign-in ended (a revoked or expired grant) shows **Sign in again**. The
 * tool list marks each tool read or write; ticking one is the owner's deliberate
 * loosening, and every server tool is off for every bot until the bot's Tools checklist
 * names it.
 */
function shortScopeLabel(scope: string): string {
  const prefix = "https://www.googleapis.com/auth/";
  return scope.startsWith(prefix) ? scope.slice(prefix.length) : scope;
}

function McpServers({
  client,
  initial,
  initialForm,
  bots,
  togglingKey,
  onToggleBotTools,
}: {
  client: ConnectorsPanelClient;
  initial?: McpServersData;
  /** A static render (proof) opens this tile's form. */
  initialForm?: McpCatalogueId;
  bots?: readonly Bot[] | undefined;
  togglingKey?: string | undefined;
  onToggleBotTools?: (
    bot: Bot,
    tools: readonly string[],
    enable: boolean,
  ) => void;
}) {
  const [data, setData] = useState<McpServersData | null>(initial ?? null);
  const [loadError, setLoadError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [form, setForm] = useState<McpCatalogueId | null>(initialForm ?? null);
  const [address, setAddress] = useState(() => {
    if (initialForm === undefined) return "";
    return (
      initial?.catalogue.find((c) => c.id === initialForm)?.defaultAddress ?? ""
    );
  });
  const [token, setToken] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [quotaProject, setQuotaProject] = useState("");
  /** CN-01b: the form wants a token or a client id because the server said so. */
  const [wants, setWants] = useState<"none" | "token" | "client_id">("none");
  const [wantsClientSecret, setWantsClientSecret] = useState(false);
  const [showCustomOauth, setShowCustomOauth] = useState(false);
  const [copiedRedirect, setCopiedRedirect] = useState(false);
  const [googleGuideOpen, setGoogleGuideOpen] = useState(false);
  const [googleGuideFocus, setGoogleGuideFocus] =
    useState<McpCatalogueId | null>(null);
  const [editingCredsId, setEditingCredsId] = useState<ConnectorId | null>(
    null,
  );
  const [editClientId, setEditClientId] = useState("");
  const [editClientSecret, setEditClientSecret] = useState("");
  const [editQuotaProject, setEditQuotaProject] = useState("");
  const [editNeedsSecret, setEditNeedsSecret] = useState(false);
  /** CN-01b: a sign-in is open in another tab; the event clears this. */
  const [waiting, setWaiting] = useState(false);
  const [confirming, setConfirming] = useState<ConnectorId | null>(null);

  const read = useCallback(() => {
    void client.mcpServerList().then(
      (result) => {
        setData({
          servers: result.servers,
          catalogue: result.catalogue,
          ...(result.redirectUri !== undefined
            ? { redirectUri: result.redirectUri }
            : {}),
          ...(result.googleOAuth !== undefined
            ? { googleOAuth: result.googleOAuth }
            : {}),
        });
        setLoadError(undefined);
      },
      (reason: unknown) => {
        setLoadError(
          reason instanceof Error
            ? visible(reason.message)
            : "the MCP servers couldn't be read",
        );
      },
    );
  }, [client]);

  useEffect(() => {
    if (initial) return;
    let live = true;
    client.mcpServerList().then(
      (result) => {
        if (!live) return;
        setData({
          servers: result.servers,
          catalogue: result.catalogue,
          ...(result.redirectUri !== undefined
            ? { redirectUri: result.redirectUri }
            : {}),
          ...(result.googleOAuth !== undefined
            ? { googleOAuth: result.googleOAuth }
            : {}),
        });
      },
      (reason: unknown) => {
        if (!live) return;
        setLoadError(
          reason instanceof Error
            ? visible(reason.message)
            : "the MCP servers couldn't be read",
        );
      },
    );
    return () => {
      live = false;
    };
  }, [client, initial]);

  // CN-01b: the browser finishes a sign-in in another tab, so the Hub says so with an
  // event; the open Settings tab then re-reads its tiles without a reload.
  useEffect(() => {
    if (initial) return;
    const stop = client.subscribeEvents?.((event) => {
      if (event.type !== "mcpServer.changed") return;
      setWaiting(false);
      setEditingCredsId(null);
      setEditClientId("");
      setEditClientSecret("");
      setEditQuotaProject("");
      read();
    });
    return () => stop?.();
  }, [client, initial, read]);

  const replace = (server: McpConnectorView) => {
    setData((current) => {
      if (!current) return current;
      const others = current.servers.filter(
        (s) =>
          s.id !== server.id &&
          !(
            server.catalogueId !== "custom" &&
            s.catalogueId === server.catalogueId
          ),
      );
      return { ...current, servers: [server, ...others] };
    });
  };

  /** Opens an authorize URL the Hub produced; only https, never a `javascript:` link. */
  const openSignIn = (url: string): boolean => {
    const href = externalUrl(url);
    if (href === undefined) {
      setError("The Hub returned a sign-in link the browser won't open.");
      return false;
    }
    try {
      window.open(href, "_blank", "noopener,noreferrer");
    } catch {
      // A browser that refuses the tab can still show the link; nothing is lost.
    }
    setWaiting(true);
    return true;
  };

  const readProblem = (reason: unknown, fallback: string): string => {
    if (reason instanceof RpcError) {
      const errData =
        reason.data && typeof reason.data === "object"
          ? (reason.data as {
              needsToken?: unknown;
              needsClientId?: unknown;
              needsClientSecret?: unknown;
            })
          : {};
      if (errData.needsToken === true) setWants("token");
      if (errData.needsClientId === true) setWants("client_id");
      if (errData.needsClientSecret === true) {
        setWants("client_id");
        setWantsClientSecret(true);
      }
    }
    return reason instanceof Error ? visible(reason.message) : fallback;
  };

  const closeForm = () => {
    setForm(null);
    setAddress("");
    setToken("");
    setClientId("");
    setClientSecret("");
    setQuotaProject("");
    setWants("none");
    setWantsClientSecret(false);
    setShowCustomOauth(false);
    setError(undefined);
  };

  const copyRedirectUri = async () => {
    const uri = data?.redirectUri;
    if (!uri) return;
    try {
      await navigator.clipboard?.writeText(uri);
      setCopiedRedirect(true);
      setTimeout(() => setCopiedRedirect(false), 2000);
    } catch {
      // Clipboard API may be unavailable; the URI remains selectable.
    }
  };

  const saveGoogleOAuth = async (input: {
    clientId: string;
    clientSecret?: string;
  }) => {
    if (!client.mcpServerGoogleOAuthSet) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.mcpServerGoogleOAuthSet(input);
      setData((current) =>
        current ? { ...current, googleOAuth: result.googleOAuth } : current,
      );
    } finally {
      setBusy(false);
    }
  };

  const clearGoogleOAuth = async () => {
    if (!client.mcpServerGoogleOAuthClear) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.mcpServerGoogleOAuthClear();
      setData((current) =>
        current ? { ...current, googleOAuth: result.googleOAuth } : current,
      );
    } finally {
      setBusy(false);
    }
  };

  /** 1-click Google preset connect using the caller's saved reusable Google OAuth client. */
  const quickConnectGoogle = async (entry: McpCatalogueEntry) => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.mcpServerSignIn({
        catalogue: entry.id,
        ...(entry.defaultAddress !== undefined
          ? { address: entry.defaultAddress }
          : {}),
      });
      openSignIn(result.authorizeUrl);
    } catch (reason) {
      setForm(entry.id);
      setAddress(entry.defaultAddress ?? "");
      setClientId(data?.googleOAuth?.clientId ?? "");
      setClientSecret("");
      setQuotaProject("");
      setError(readProblem(reason, "the sign-in couldn't be started"));
    } finally {
      setBusy(false);
    }
  };

  /** OAuth sign-in flow (BokyDo, official Google presets, or custom static OAuth). */
  const signIn = async (entry: McpCatalogueEntry) => {
    const trimmedQuota = quotaProject.trim();
    if (
      entry.quotaProject === true &&
      trimmedQuota !== "" &&
      !GCP_PROJECT_ID_RE.test(trimmedQuota)
    ) {
      setError(QUOTA_PROJECT_ERROR);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const trimmedAddress = (entry.defaultAddress ?? address).trim();
      const trimmedClientId = clientId.trim();
      const includeClientCreds =
        entry.confidentialClient === true ||
        wants === "client_id" ||
        showCustomOauth;
      const result = await client.mcpServerSignIn({
        catalogue: entry.id,
        address: trimmedAddress,
        ...(includeClientCreds && trimmedClientId !== ""
          ? { clientId: trimmedClientId }
          : {}),
        ...(includeClientCreds && clientSecret !== "" ? { clientSecret } : {}),
        ...(entry.quotaProject === true && trimmedQuota !== ""
          ? { quotaProject: trimmedQuota }
          : {}),
      });
      if (openSignIn(result.authorizeUrl)) closeForm();
    } catch (reason) {
      setError(readProblem(reason, "the sign-in couldn't be started"));
    } finally {
      setBusy(false);
    }
  };

  /**
   * The generic tile: connect as it is, let the Hub start a sign-in when the server asks
   * for one, or send the token / static OAuth credentials the person pasted.
   */
  const add = async (entry: McpCatalogueEntry) => {
    setBusy(true);
    setError(undefined);
    try {
      if (
        entry.oauthOnly === true ||
        wants === "client_id" ||
        showCustomOauth
      ) {
        await signIn(entry);
        return;
      }
      if (wants === "token" && token === "") {
        setError("Type the token this server gave you.");
        return;
      }
      const result = await client.mcpServerAdd({
        catalogue: entry.id,
        address: address.trim(),
        ...(token !== "" ? { token } : {}),
      });
      if (result.server !== undefined) {
        replace(result.server);
        closeForm();
        return;
      }
      if (
        result.authorizeUrl !== undefined &&
        openSignIn(result.authorizeUrl)
      ) {
        closeForm();
        return;
      }
      setError("The Hub didn't answer with a server or a sign-in.");
    } catch (reason) {
      setError(readProblem(reason, "the server couldn't be connected"));
    } finally {
      setBusy(false);
    }
  };

  /** The connected tile's "Sign in again" / "Sign in with OAuth": reuses saved OAuth credentials unless updated. */
  const reconnect = async (
    id: ConnectorId,
    creds?: {
      clientId?: string;
      clientSecret?: string;
      quotaProject?: string | null;
    },
  ) => {
    const rawQuota = creds?.quotaProject;
    const trimmedQuota =
      typeof rawQuota === "string" ? rawQuota.trim() : rawQuota;
    if (
      typeof trimmedQuota === "string" &&
      trimmedQuota !== "" &&
      !GCP_PROJECT_ID_RE.test(trimmedQuota)
    ) {
      setError(QUOTA_PROJECT_ERROR);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const trimmedId = creds?.clientId?.trim();
      const result = await client.mcpServerSignIn({
        id,
        ...(trimmedId !== undefined && trimmedId !== ""
          ? { clientId: trimmedId }
          : {}),
        ...(creds?.clientSecret !== undefined && creds.clientSecret !== ""
          ? { clientSecret: creds.clientSecret }
          : {}),
        ...(trimmedQuota === null
          ? { quotaProject: null }
          : typeof trimmedQuota === "string" && trimmedQuota !== ""
            ? { quotaProject: trimmedQuota }
            : {}),
      });
      if (openSignIn(result.authorizeUrl)) {
        setEditingCredsId(null);
        setEditClientId("");
        setEditClientSecret("");
        setEditQuotaProject("");
        setEditNeedsSecret(false);
      }
    } catch (reason) {
      if (reason instanceof RpcError) {
        const errData =
          reason.data && typeof reason.data === "object"
            ? (reason.data as {
                needsClientId?: unknown;
                needsClientSecret?: unknown;
              })
            : {};
        if (
          errData.needsClientId === true ||
          errData.needsClientSecret === true
        ) {
          const target = data?.servers.find((s) => s.id === id);
          setEditingCredsId(id);
          setEditClientId(
            creds?.clientId ??
              target?.clientId ??
              data?.googleOAuth?.clientId ??
              "",
          );
          setEditClientSecret("");
          setEditQuotaProject(target?.quotaProject ?? "");
          setEditNeedsSecret(errData.needsClientSecret === true);
        }
      }
      setError(readProblem(reason, "the sign-in couldn't be started"));
    } finally {
      setBusy(false);
    }
  };

  const refresh = async (id: ConnectorId) => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.mcpServerRefresh(id);
      replace(result.server);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "the server couldn't be checked",
      );
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: ConnectorId) => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.mcpServerRemove(id);
      if (result.removed) {
        setData((current) =>
          current
            ? {
                ...current,
                servers: current.servers.filter((s) => s.id !== id),
              }
            : current,
        );
      }
      setConfirming(null);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "the server couldn't be removed",
      );
    } finally {
      setBusy(false);
    }
  };

  const risk = async (
    server: McpConnectorView,
    toolName: string,
    current: "read" | "write",
  ) => {
    setError(undefined);
    try {
      const result = await client.mcpServerRisk({
        id: server.id,
        tool: toolName,
        risk: current === "read" ? "write" : "read",
      });
      replace({
        ...server,
        tools: (server.tools ?? []).map((t) =>
          t.name === result.tool.name ? result.tool : t,
        ),
      });
    } catch (reason) {
      setError(
        reason instanceof Error
          ? visible(reason.message)
          : "that tool's setting couldn't be saved",
      );
    }
  };

  const redirectUriBox = () => (
    <RedirectUriCopyBox
      redirectUri={data?.redirectUri}
      copied={copiedRedirect}
      onCopy={() => void copyRedirectUri()}
    />
  );

  const connectedTile = (server: McpConnectorView) => {
    const entry = data?.catalogue.find((c) => c.id === server.catalogueId);
    const signedOut = server.status === "needs_sign_in";
    const isCustom = server.catalogueId === "custom";
    const isGoogleServer = isGoogleMcpCatalogue(server.catalogueId);
    const isConfidential =
      server.hasClientSecret === true || entry?.confidentialClient === true;
    const canConfigureOAuth =
      isConfidential || isCustom || server.authKind === "oauth";
    const supportsQuota =
      entry?.quotaProject === true || server.quotaProject !== undefined;
    const isEditingCreds = editingCredsId === server.id;
    const editCanReuseSavedGoogle =
      isGoogleServer &&
      data?.googleOAuth?.configured === true &&
      data.googleOAuth.clientId === editClientId.trim();
    const editSecretRequired =
      (isConfidential || editNeedsSecret) &&
      !server.hasClientSecret &&
      !editCanReuseSavedGoogle;
    return (
      <article
        key={server.id}
        aria-label={server.name}
        className="flex min-w-0 flex-col rounded-card border border-border bg-card p-4"
      >
        <div className="flex flex-wrap items-center gap-2">
          <McpPresetMark
            catalogueId={server.catalogueId}
            icon={entry?.icon ?? "🔌"}
          />
          <h3 className="min-w-0 text-sm font-semibold">
            {visible(server.name)}
          </h3>
          {entry?.badge !== undefined ? (
            <span className="rounded-card border border-border px-1.5 py-0.5 text-[10px] uppercase text-muted">
              {visible(entry.badge)}
            </span>
          ) : null}
        </div>
        <p className="mt-1 break-all text-xs text-muted">
          {signedOut ? "Signed out of " : "Connected to "}
          <span dir="ltr">{visible(server.address)}</span>
        </p>
        {server.quotaProject !== undefined ? (
          <p className="break-all text-xs text-muted">
            Quota project: <code dir="ltr">{visible(server.quotaProject)}</code>
          </p>
        ) : null}
        {signedOut ? (
          <p className="text-xs text-danger">
            {visible(
              server.lastError ?? "The sign-in has ended. Sign in again.",
            )}
          </p>
        ) : (
          <p className="text-xs text-muted">
            {server.toolCount} {server.toolCount === 1 ? "tool" : "tools"} · off
            for every bot until ticked in its Tools
            {isCustom && server.authKind === "none"
              ? " · connected without sign-in"
              : ""}
          </p>
        )}
        {!signedOut && server.status === "error" ? (
          <p role="alert" className="text-xs text-danger">
            {visible(server.lastError ?? "the last check failed")}
          </p>
        ) : null}
        {confirming === server.id && entry?.disconnectWarning !== undefined ? (
          <p
            role="note"
            className="mt-2 rounded-card border border-border bg-bg/60 p-2.5 text-xs text-muted"
          >
            {visible(entry.disconnectWarning)}
          </p>
        ) : null}
        <div className="mt-2 flex flex-wrap gap-2">
          {signedOut ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void reconnect(server.id)}
              className={primaryClass}
            >
              {busy ? "Opening…" : "Sign in again"}
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void refresh(server.id)}
                className={quietClass}
              >
                {busy ? "Checking…" : "Refresh tools"}
              </button>
              {isCustom ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void reconnect(server.id)}
                  className={
                    server.authKind === "none" ? primaryClass : quietClass
                  }
                >
                  {busy
                    ? "Opening…"
                    : server.authKind === "oauth"
                      ? "Sign in again"
                      : "Sign in with OAuth"}
                </button>
              ) : null}
            </>
          )}
          {confirming === server.id ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void remove(server.id)}
                className={primaryClass}
              >
                Yes, disconnect
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirming(null)}
                className={quietClass}
              >
                Keep it
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirming(server.id)}
              className={quietClass}
            >
              Disconnect
            </button>
          )}
        </div>
        {canConfigureOAuth ? (
          isEditingCreds ? (
            <form
              className="mt-3 flex flex-col gap-2 rounded-card border border-border bg-bg/60 p-3"
              onSubmit={(event) => {
                event.preventDefault();
                const trimmedEditQuota = editQuotaProject.trim();
                const quotaUpdate = supportsQuota
                  ? trimmedEditQuota !== ""
                    ? trimmedEditQuota
                    : server.quotaProject !== undefined
                      ? null
                      : undefined
                  : undefined;
                void reconnect(server.id, {
                  clientId: editClientId,
                  ...(editClientSecret !== ""
                    ? { clientSecret: editClientSecret }
                    : {}),
                  ...(quotaUpdate !== undefined
                    ? { quotaProject: quotaUpdate }
                    : {}),
                });
              }}
            >
              {isCustom ? redirectUriBox() : null}
              <label className={labelClass}>
                <span className="text-xs text-muted">
                  OAuth Client ID
                  {isCustom && !editNeedsSecret
                    ? " (optional for auto-registration)"
                    : ""}
                </span>
                <input
                  type="text"
                  dir="ltr"
                  required={!isCustom || editNeedsSecret}
                  value={editClientId}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setEditClientId(e.currentTarget.value)}
                  className={inputClass}
                />
              </label>
              {isGoogleServer &&
              data?.googleOAuth?.configured === true &&
              data.googleOAuth.clientId !== undefined &&
              data.googleOAuth.clientId !== editClientId.trim() ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditClientId(data.googleOAuth?.clientId ?? "");
                    setEditClientSecret("");
                  }}
                  className="self-start text-xs text-muted underline"
                >
                  Use saved Google OAuth client
                </button>
              ) : null}
              <label className={labelClass}>
                <span className="text-xs text-muted">
                  OAuth Client Secret
                  {server.hasClientSecret || editCanReuseSavedGoogle
                    ? " (leave blank to keep saved)"
                    : !editSecretRequired
                      ? " (optional)"
                      : ""}
                </span>
                <input
                  type="password"
                  required={editSecretRequired}
                  value={editClientSecret}
                  placeholder={
                    server.hasClientSecret || editCanReuseSavedGoogle
                      ? "Saved in Secret Vault"
                      : "Sealed in Secret Vault"
                  }
                  autoComplete="new-password"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  data-1p-ignore=""
                  data-lpignore="true"
                  data-bwignore=""
                  onChange={(e) => setEditClientSecret(e.currentTarget.value)}
                  className={inputClass}
                />
              </label>
              {supportsQuota ? (
                <details
                  open={server.quotaProject !== undefined ? true : undefined}
                  className="rounded-card border border-border bg-bg/40 p-2.5"
                >
                  <summary className="cursor-pointer text-xs text-muted">
                    Advanced: Google Cloud Quota Project ID (optional)
                  </summary>
                  <label className={`${labelClass} mt-2`}>
                    <span className="text-xs text-muted">
                      Google Cloud Quota Project ID (optional)
                    </span>
                    <input
                      type="text"
                      dir="ltr"
                      value={editQuotaProject}
                      placeholder="my-gcp-project-id"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      onChange={(e) =>
                        setEditQuotaProject(e.currentTarget.value)
                      }
                      className={inputClass}
                    />
                    <span className="text-[11px] text-muted">
                      Usually leave blank — your OAuth Client ID already
                      identifies your project. Only set this to override the{" "}
                      <code dir="ltr">x-goog-user-project</code> header.
                    </span>
                  </label>
                </details>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <button type="submit" disabled={busy} className={primaryClass}>
                  {busy ? "Opening…" : "Save & Sign in"}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditingCredsId(null);
                    setEditClientId("");
                    setEditClientSecret("");
                    setEditQuotaProject("");
                    setEditNeedsSecret(false);
                  }}
                  className={quietClass}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setEditingCredsId(server.id);
                setEditClientId(server.clientId ?? "");
                setEditClientSecret("");
                setEditQuotaProject(server.quotaProject ?? "");
                setEditNeedsSecret(false);
              }}
              className="mt-2 self-start text-xs text-muted underline"
            >
              {isCustom && server.authKind !== "oauth"
                ? "Configure OAuth credentials"
                : "Update OAuth credentials"}
            </button>
          )
        ) : null}
        {entry?.retentionNote !== undefined ? (
          <p className="mt-2 text-[11px] text-muted">
            {visible(entry.retentionNote)}
          </p>
        ) : null}
        {!signedOut && server.tools !== undefined && server.tools.length > 0 ? (
          <details className="mt-2">
            <summary className="cursor-pointer text-xs text-muted">
              What each of the {server.tools.length} tools may do
            </summary>
            <div className="mt-2 flex flex-col gap-1">
              {server.tools.slice(0, 64).map((tool) => (
                <label
                  key={tool.name}
                  className="flex min-h-9 items-start gap-2 text-xs"
                >
                  <input
                    type="checkbox"
                    className="mt-1 size-3.5"
                    checked={tool.risk === "read"}
                    disabled={busy || tool.locked === true}
                    onChange={() => void risk(server, tool.name, tool.risk)}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span>{visible(tool.title)}</span>
                    <span className="text-muted">
                      {tool.locked === true
                        ? server.catalogueId === "google_colab" &&
                          tool.name === "mcp_gcolab_create_runtime"
                          ? "Always asks once before starting a Colab runtime"
                          : server.catalogueId === "google_colab"
                            ? "Locked as write (follows your approval mode)"
                            : "Always asks: the server says it changes things"
                        : tool.risk === "read"
                          ? "Reads without asking (you marked it read)"
                          : "Asks first, like every write"}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </details>
        ) : null}
        {!signedOut &&
        onToggleBotTools &&
        server.tools !== undefined &&
        server.tools.length > 0 ? (
          <BotToolsRow
            bots={bots}
            tools={mcpToolsForServer(server)}
            togglingKey={togglingKey}
            busy={busy}
            onToggle={onToggleBotTools}
          />
        ) : null}
      </article>
    );
  };

  const savedGoogleClient = data?.servers.find(
    (s) =>
      isGoogleMcpCatalogue(s.catalogueId) &&
      s.hasClientSecret === true &&
      s.clientId !== undefined,
  );
  const googleOAuthConfigured = data?.googleOAuth?.configured === true;

  const formTile = (entry: McpCatalogueEntry) => {
    const open = form === entry.id;
    const isGoogle = isGoogleMcpCatalogue(entry.id);
    const isConfidentialPreset = entry.confidentialClient === true;
    const tokenPath = wants === "token" && entry.oauthOnly !== true;
    const showClientCreds =
      isConfidentialPreset ||
      wants === "client_id" ||
      (entry.id === "custom" && showCustomOauth);
    const canReuseGoogleSecret =
      isGoogle &&
      clientId.trim() !== "" &&
      ((data?.googleOAuth?.configured === true &&
        data.googleOAuth.clientId === clientId.trim()) ||
        data?.servers.some(
          (s) =>
            isGoogleMcpCatalogue(s.catalogueId) &&
            s.hasClientSecret === true &&
            s.clientId === clientId.trim(),
        ) === true);
    const setupHref = externalUrl(entry.setupUrl);
    return (
      <article
        key={entry.id}
        aria-label={entry.name}
        className="flex min-w-0 flex-col rounded-card border border-border bg-card p-4"
      >
        <div className="flex flex-wrap items-center gap-2">
          <McpPresetMark catalogueId={entry.id} icon={entry.icon} />
          <h3 className="min-w-0 text-sm font-semibold">
            {visible(entry.name)}
          </h3>
          {entry.badge !== undefined ? (
            <span className="rounded-card border border-border px-1.5 py-0.5 text-[10px] uppercase text-muted">
              {visible(entry.badge)}
            </span>
          ) : null}
        </div>
        <p className="mt-1 text-xs text-muted">{visible(entry.blurb)}</p>
        {open ? <ErrorLine text={error} /> : null}
        {open ? (
          <form
            className="mt-3 flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void (entry.oauthOnly === true ||
              (entry.id === "bokydo" && wants !== "token")
                ? signIn(entry)
                : add(entry));
            }}
          >
            {isGoogle ? (
              <div className="flex flex-col gap-2 rounded-card border border-border bg-bg/60 p-3 text-xs text-muted">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-fg">
                    {entry.id === "google_colab"
                      ? "Google Colab setup"
                      : "Personal Mode setup"}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setGoogleGuideFocus(entry.id);
                      setGoogleGuideOpen(true);
                    }}
                    className="font-medium text-fg underline underline-offset-2 hover:text-accent"
                  >
                    Step-by-step setup guide
                  </button>
                </div>
                <p>
                  {entry.id === "google_colab"
                    ? "Never created a Google OAuth client before? Open the 5-step click-by-click guide above — it takes ~2 minutes, needs no credit card, and reuses your personal Colab Free, Pro, or Pro+ plan."
                    : "Save your Google OAuth Client ID and Secret once in the card above, or follow our 5-step click-by-click guide to create them."}
                </p>
                <div className="flex flex-wrap gap-2">
                  {(() => {
                    const apiLink = googleApiEnableLink(entry.id);
                    if (!apiLink) return null;
                    return (
                      <a
                        href={apiLink.enableUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center rounded-card border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-fg hover:bg-surface-2"
                      >
                        Enable {apiLink.label} API
                      </a>
                    );
                  })()}
                  <a
                    href={GOOGLE_OAUTH_GUIDE_URLS.authClientsCreate}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center rounded-card border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-fg hover:bg-surface-2"
                  >
                    Create OAuth Client
                  </a>
                </div>
              </div>
            ) : entry.setupSteps !== undefined &&
              entry.setupSteps.length > 0 ? (
              <div className="flex flex-col gap-1.5 rounded-card border border-border bg-bg/60 p-3 text-xs text-muted">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-fg">Setup</span>
                  {setupHref !== undefined ? (
                    <a
                      href={setupHref}
                      target="_blank"
                      rel="noreferrer"
                      className="text-xs underline"
                    >
                      Open setup page
                    </a>
                  ) : null}
                </div>
                <ol className="list-decimal space-y-1 pl-4">
                  {entry.setupSteps.map((step) => (
                    <li key={step}>{visible(step)}</li>
                  ))}
                </ol>
              </div>
            ) : null}

            {isConfidentialPreset || showClientCreds ? redirectUriBox() : null}

            {entry.defaultAddress !== undefined ? (
              <p className="break-all text-xs text-muted">
                Endpoint: <code dir="ltr">{visible(entry.defaultAddress)}</code>
              </p>
            ) : (
              <label className={labelClass}>
                <span className="text-xs text-muted">{entry.addressLabel}</span>
                <input
                  type="url"
                  dir="ltr"
                  required
                  value={address}
                  placeholder={entry.addressHint}
                  onChange={(event) => setAddress(event.currentTarget.value)}
                  className={inputClass}
                />
              </label>
            )}
            {tokenPath ? (
              <>
                <label className={labelClass}>
                  <span className="text-xs text-muted">{entry.tokenLabel}</span>
                  <input
                    type="password"
                    required
                    value={token}
                    autoComplete="new-password"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    data-1p-ignore=""
                    data-lpignore="true"
                    data-bwignore=""
                    onChange={(event) => setToken(event.currentTarget.value)}
                    className={inputClass}
                  />
                </label>
                {entry.tokenHint !== undefined ? (
                  <p className="text-xs text-muted">
                    {visible(entry.tokenHint)}
                  </p>
                ) : null}
                <Note text="The token is saved in your Secret Vault, bound to this server's address. Bots never see it." />
              </>
            ) : null}
            {showClientCreds ? (
              <>
                {wants === "client_id" && !isConfidentialPreset ? (
                  <p role="alert" className="text-sm text-danger">
                    {wantsClientSecret
                      ? "This server needs an OAuth Client ID and Client Secret."
                      : "This server needs a client id. Ask it for one, or use a personal access token instead."}
                  </p>
                ) : null}
                <label className={labelClass}>
                  <span className="text-xs text-muted">
                    Client ID
                    {entry.id === "custom" &&
                    showCustomOauth &&
                    wants !== "client_id"
                      ? " (optional for auto-registration)"
                      : ""}
                  </span>
                  <input
                    type="text"
                    dir="ltr"
                    required={
                      isConfidentialPreset ||
                      wants === "client_id" ||
                      clientSecret !== ""
                    }
                    value={clientId}
                    placeholder={
                      isGoogle
                        ? "1234567890-xxxx.apps.googleusercontent.com"
                        : "OAuth client ID"
                    }
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setClientId(event.currentTarget.value)}
                    className={inputClass}
                  />
                </label>
                <label className={labelClass}>
                  <span className="text-xs text-muted">
                    Client Secret
                    {canReuseGoogleSecret
                      ? " (leave blank to reuse saved)"
                      : isConfidentialPreset || wantsClientSecret
                        ? ""
                        : " (optional)"}
                  </span>
                  <input
                    type="password"
                    required={
                      (isConfidentialPreset || wantsClientSecret) &&
                      !canReuseGoogleSecret
                    }
                    value={clientSecret}
                    placeholder={
                      canReuseGoogleSecret
                        ? "Leave blank to reuse saved Google OAuth secret"
                        : "Sealed in Secret Vault"
                    }
                    autoComplete="new-password"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    data-1p-ignore=""
                    data-lpignore="true"
                    data-bwignore=""
                    onChange={(event) =>
                      setClientSecret(event.currentTarget.value)
                    }
                    className={inputClass}
                  />
                </label>
                {entry.quotaProject === true ? (
                  <details className="rounded-card border border-border bg-bg/40 p-2.5">
                    <summary className="cursor-pointer text-xs text-muted">
                      Advanced: Google Cloud Quota Project ID (optional)
                    </summary>
                    <label className={`${labelClass} mt-2`}>
                      <span className="text-xs text-muted">
                        Google Cloud Quota Project ID (optional)
                      </span>
                      <input
                        type="text"
                        dir="ltr"
                        value={quotaProject}
                        placeholder="my-gcp-project-id"
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        onChange={(event) =>
                          setQuotaProject(event.currentTarget.value)
                        }
                        className={inputClass}
                      />
                      <span className="text-[11px] text-muted">
                        Usually leave blank — your OAuth Client ID already
                        identifies your project. Only set this to override the{" "}
                        <code dir="ltr">x-goog-user-project</code> header.
                      </span>
                    </label>
                  </details>
                ) : null}
                <Note text="Your Client Secret and OAuth tokens are encrypted in your Secret Vault and never shown again." />
              </>
            ) : null}
            {entry.defaultScopes !== undefined &&
            entry.defaultScopes.length > 0 ? (
              <div className="flex flex-col gap-1 text-xs text-muted">
                <span className="font-medium text-fg">Requested scopes</span>
                <div className="flex flex-wrap gap-1">
                  {entry.defaultScopes.map((scope) => (
                    <code
                      key={scope}
                      title={scope}
                      className="rounded-card border border-border bg-bg px-1.5 py-0.5 text-[11px]"
                    >
                      {shortScopeLabel(scope)}
                    </code>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={busy} className={primaryClass}>
                {busy
                  ? "Connecting…"
                  : isGoogle
                    ? "Sign in with Google"
                    : wants === "client_id" || showClientCreds
                      ? "Continue to sign in"
                      : tokenPath
                        ? "Connect with token"
                        : entry.signIn === true
                          ? "Continue to sign in"
                          : "Connect"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={closeForm}
                className={quietClass}
              >
                Cancel
              </button>
            </div>
            {entry.oauthOnly !== true &&
            entry.signIn === true &&
            !tokenPath &&
            wants !== "client_id" ? (
              <button
                type="button"
                className="self-start text-xs text-muted underline"
                onClick={() => {
                  setWants("token");
                  setShowCustomOauth(false);
                }}
              >
                Use a personal access token instead
              </button>
            ) : null}
            {entry.oauthOnly !== true && entry.signIn === true && tokenPath ? (
              <button
                type="button"
                className="self-start text-xs text-muted underline"
                onClick={() => {
                  setWants("none");
                  setToken("");
                }}
              >
                Sign in instead
              </button>
            ) : null}
            {entry.id === "custom" && !tokenPath && wants !== "client_id" ? (
              <button
                type="button"
                className="self-start text-xs text-muted underline"
                onClick={() => setShowCustomOauth((v) => !v)}
              >
                {showCustomOauth
                  ? "Hide OAuth Client ID / Secret"
                  : "Use static OAuth Client ID / Secret"}
              </button>
            ) : null}
            {entry.oauthOnly !== true &&
            entry.signIn !== true &&
            wants === "none" ? (
              <button
                type="button"
                className="self-start text-xs text-muted underline"
                onClick={() => setWants("token")}
              >
                Use a personal access token
              </button>
            ) : null}
            {wants === "none" && entry.id === "bokydo" ? (
              <Note text="You'll sign in on BokyDo's own page. BokyBot keeps the result in your Secret Vault, and bots never see it." />
            ) : null}
            {entry.retentionNote !== undefined ? (
              <Note text={entry.retentionNote} />
            ) : null}
          </form>
        ) : isGoogle && googleOAuthConfigured ? (
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void quickConnectGoogle(entry)}
              className={primaryClass}
            >
              {busy ? "Connecting…" : "Connect"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setForm(entry.id);
                setAddress(entry.defaultAddress ?? "");
                setToken("");
                setClientId(
                  data?.googleOAuth?.clientId ??
                    savedGoogleClient?.clientId ??
                    "",
                );
                setClientSecret("");
                setQuotaProject("");
                setWants("none");
                setWantsClientSecret(false);
                setShowCustomOauth(false);
                setError(undefined);
              }}
              className={quietClass}
            >
              Options
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setForm(entry.id);
              setAddress(entry.defaultAddress ?? "");
              setToken("");
              setClientId(
                isGoogle
                  ? (data?.googleOAuth?.clientId ??
                      savedGoogleClient?.clientId ??
                      "")
                  : "",
              );
              setClientSecret("");
              setQuotaProject("");
              setWants("none");
              setWantsClientSecret(false);
              setShowCustomOauth(false);
              setError(undefined);
            }}
            className={`${primaryClass} mt-3 self-start`}
          >
            {isGoogle ? "Set up & Sign in" : "Connect"}
          </button>
        )}
        {waiting && form === null ? (
          <p className="mt-2 text-xs text-muted">
            Finish signing in in the new tab. This screen updates when you come
            back.
          </p>
        ) : null}
      </article>
    );
  };

  if (!data) {
    return (
      <section aria-label="MCP servers" className="flex flex-col gap-3">
        <h2 className="text-base font-semibold">MCP servers</h2>
        <ErrorLine text={loadError} />
        {loadError === undefined ? (
          <p className="text-sm text-muted">Reading MCP servers…</p>
        ) : null}
      </section>
    );
  }

  const bokydo = data.catalogue.find((entry) => entry.id === "bokydo");
  const custom = data.catalogue.find((entry) => entry.id === "custom");
  const googleEntries = data.catalogue.filter((entry) =>
    isGoogleMcpCatalogue(entry.id),
  );
  const bokydoServer = data.servers.find(
    (server) => server.catalogueId === "bokydo",
  );
  const customServers = data.servers.filter(
    (server) => server.catalogueId === "custom",
  );
  const googleServerById = new Map(
    data.servers
      .filter((server) => isGoogleMcpCatalogue(server.catalogueId))
      .map((server) => [server.catalogueId, server]),
  );
  return (
    <section aria-label="MCP servers" className="flex min-w-0 flex-col gap-3">
      <h2 className="text-base font-semibold">MCP servers</h2>
      <p className="text-xs text-muted">
        Official Google MCP presets, BokyDo, and any MCP server you add. Each
        server's tools stay off until you turn them on in a bot's Tools.
      </p>
      {form === null ? <ErrorLine text={error} /> : null}
      {waiting ? (
        <p className="text-xs text-muted">
          Waiting for the sign-in to finish. Keep this tab open.
        </p>
      ) : null}
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        {bokydoServer
          ? connectedTile(bokydoServer)
          : bokydo
            ? formTile(bokydo)
            : null}
        {customServers.map((server) => connectedTile(server))}
        {custom ? formTile(custom) : null}
      </div>
      {googleEntries.length > 0 ? (
        <div className="mt-2 flex min-w-0 flex-col gap-3">
          <div>
            <h3 className="text-sm font-semibold">
              Google Workspace &amp; Colab (Official MCP)
            </h3>
            <p className="text-xs text-muted">
              Connect Gmail, Calendar, Drive, Docs, Sheets, Slides, Chat, Tasks,
              Contacts, and Google Colab directly through Google&apos;s official
              MCP servers.
            </p>
          </div>
          <GoogleOAuthSetupCard
            googleOAuth={data.googleOAuth}
            redirectUri={data.redirectUri}
            copiedRedirect={copiedRedirect}
            onCopyRedirect={() => void copyRedirectUri()}
            guideOpen={googleGuideOpen}
            onOpenGuide={() => {
              setGoogleGuideFocus(null);
              setGoogleGuideOpen(true);
            }}
            busy={busy}
            canSave={client.mcpServerGoogleOAuthSet !== undefined}
            onSave={saveGoogleOAuth}
            onClear={clearGoogleOAuth}
          />
          <div className="grid min-w-0 gap-4 sm:grid-cols-2">
            {googleEntries.map((entry) => {
              const connected = googleServerById.get(entry.id);
              return connected ? connectedTile(connected) : formTile(entry);
            })}
          </div>
          <GoogleOAuthGuideDialog
            open={googleGuideOpen}
            onClose={() => {
              setGoogleGuideOpen(false);
              setGoogleGuideFocus(null);
            }}
            redirectUri={data.redirectUri}
            copiedRedirect={copiedRedirect}
            onCopyRedirect={() => void copyRedirectUri()}
            focusCatalogueId={googleGuideFocus}
          />
        </div>
      ) : null}
    </section>
  );
}
export function ConnectorsSection({
  client,
  initial,
  initialForm,
  initialEmail,
  initialComposio,
  initialToolkits,
  initialMcp,
  initialMcpForm,
}: {
  client: ConnectorsPanelClient;
  /** A static render (proof or a test) starts with this instead of asking the Hub. */
  initial?: ConnectorsData;
  /** A static render opens this tile's form (a click can't happen without JS). */
  initialForm?: "email" | "calendar";
  /** A static render types this address, so the provider's help is on screen. */
  initialEmail?: string;
  /** CN-09: a static render starts the Composio tile in this state. */
  initialComposio?: ComposioStatusView;
  /** CN-09: a static render shows these toolkit search results. */
  initialToolkits?: readonly ComposioToolkitView[];
  /** CN-01a: a static render starts the MCP tiles in this state. */
  initialMcp?: McpServersData;
  /** CN-01a: a static render opens this MCP form. */
  initialMcpForm?: McpCatalogueId;
}) {
  const { isAdvanced, setMode } = useUiMode();
  const [data, setData] = useState<ConnectorsData | null>(initial ?? null);
  const [loadError, setLoadError] = useState<string>();
  const [bots, setBots] = useState<readonly Bot[]>();
  const [togglingBot, setTogglingBot] = useState<string>();
  const [form, setForm] = useState<"email" | "calendar" | null>(
    initialForm ?? null,
  );
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [advancedNeeded, setAdvancedNeeded] = useState(false);
  const [hintProvider, setHintProvider] = useState<ConnectorProviderView>();
  const [confirming, setConfirming] = useState<ConnectorId | null>(null);
  const [testing, setTesting] = useState<ConnectorId | null>(null);

  useEffect(() => {
    let live = true;
    if (!initial) {
      client.connectorList().then(
        (result) => {
          if (!live) return;
          setData({
            connectors: result.connectors,
            catalogue: result.catalogue,
          });
        },
        (error: unknown) => {
          if (!live) return;
          setLoadError(
            error instanceof Error
              ? visible(error.message)
              : "the connectors couldn't be read",
          );
        },
      );
    }
    if (client.botList && client.botUpdate) {
      client.botList().then(
        (r) => {
          if (live) setBots(r.bots.filter((b) => b.archivedAt === undefined));
        },
        () => {},
      );
    }
    return () => {
      live = false;
    };
  }, [client, initial]);

  const setBotsTools = async (
    targetBots: readonly Bot[],
    tools: readonly string[],
    enable: boolean,
    removePrefix?: string,
  ) => {
    if (!client.botUpdate || targetBots.length === 0) return;
    const key =
      targetBots.length === 1
        ? `${targetBots[0]?.id ?? ""}:composio`
        : "all:composio";
    setTogglingBot(key);
    setActionError(undefined);
    const removeSet = new Set(tools);
    try {
      for (const bot of targetBots) {
        const nextTools = enable
          ? [...new Set([...bot.tools, ...tools])]
          : bot.tools.filter((t) =>
              removePrefix ? !t.startsWith(removePrefix) : !removeSet.has(t),
            );
        const r = await client.botUpdate({ botId: bot.id, tools: nextTools });
        setBots((prev) => prev?.map((b) => (b.id === r.bot.id ? r.bot : b)));
      }
    } catch {
      setActionError("Couldn't update bot tools. Try again.");
    } finally {
      setTogglingBot(undefined);
    }
  };

  const toggleBotTools = async (
    bot: Bot,
    tools: readonly string[],
    enable: boolean,
  ) => {
    if (!client.botUpdate) return;
    const key = `${bot.id}:${tools[0] ?? ""}`;
    setTogglingBot(key);
    setActionError(undefined);
    const removeSet = new Set(tools);
    const nextTools = enable
      ? [...new Set([...bot.tools, ...tools])]
      : bot.tools.filter((t) => !removeSet.has(t));
    try {
      const r = await client.botUpdate({ botId: bot.id, tools: nextTools });
      setBots((prev) => prev?.map((b) => (b.id === r.bot.id ? r.bot : b)));
    } catch {
      setActionError(`Couldn't update ${bot.name}'s tools. Try again.`);
    } finally {
      setTogglingBot(undefined);
    }
  };

  const replace = (connector: ConnectorView) => {
    setData((current) => {
      if (!current) return current;
      const others = current.connectors.filter(
        (c) => c.kind !== connector.kind,
      );
      return { ...current, connectors: [connector, ...others] };
    });
  };

  const remove = (id: ConnectorId) => {
    setData((current) =>
      current
        ? {
            ...current,
            connectors: current.connectors.filter((c) => c.id !== id),
          }
        : current,
    );
  };

  const connectEmail = async (draft: EmailDraft) => {
    setBusy(true);
    setActionError(undefined);
    try {
      const result = await client.connectorConnect({
        kind: "email",
        email: draft.email.trim(),
        appPassword: draft.password,
        ...(draft.advanced || advancedNeeded
          ? {
              advanced: {
                imapHost: draft.imapHost.trim().toLowerCase(),
                imapPort: Number(draft.imapPort),
                smtpHost: draft.smtpHost.trim().toLowerCase(),
                smtpPort: Number(draft.smtpPort),
              },
            }
          : {}),
      });
      replace(result.connector);
      setForm(null);
      setAdvancedNeeded(false);
      setHintProvider(undefined);
    } catch (error) {
      const hint = advancedHint(error);
      setAdvancedNeeded(hint !== null);
      setHintProvider(hint?.provider);
      setActionError(
        error instanceof Error
          ? visible(error.message)
          : "the account couldn't be connected",
      );
    } finally {
      setBusy(false);
    }
  };

  const connectCalendar = async (url: string, name: string) => {
    setBusy(true);
    setActionError(undefined);
    try {
      const result = await client.connectorConnect({
        kind: "calendar",
        url: url.trim(),
        ...(name.trim() !== "" ? { name: name.trim() } : {}),
      });
      replace(result.connector);
      setForm(null);
    } catch (error) {
      setActionError(
        error instanceof Error
          ? visible(error.message)
          : "the calendar couldn't be connected",
      );
    } finally {
      setBusy(false);
    }
  };

  const test = async (id: ConnectorId) => {
    setTesting(id);
    setActionError(undefined);
    try {
      const result = await client.connectorTest(id);
      replace(result.connector);
    } catch (error) {
      setActionError(
        error instanceof Error
          ? visible(error.message)
          : "the connection couldn't be checked",
      );
    } finally {
      setTesting(null);
    }
  };

  const disconnect = async (id: ConnectorId) => {
    setBusy(true);
    setActionError(undefined);
    try {
      const result = await client.connectorDisconnect(id);
      if (result.removed) remove(id);
      setConfirming(null);
    } catch (error) {
      setActionError(
        error instanceof Error
          ? visible(error.message)
          : "the connection couldn't be removed",
      );
    } finally {
      setBusy(false);
    }
  };

  const gitClient = useMemo<GitAccountsClient | undefined>(() => {
    if (
      !client.gitAccountList ||
      !client.gitAccountAdd ||
      !client.gitAccountUpdate ||
      !client.gitAccountRemove ||
      !client.gitAccountTest
    ) {
      return undefined;
    }
    return {
      gitAccountList: client.gitAccountList.bind(client),
      gitAccountAdd: client.gitAccountAdd.bind(client),
      gitAccountUpdate: client.gitAccountUpdate.bind(client),
      gitAccountRemove: client.gitAccountRemove.bind(client),
      gitAccountTest: client.gitAccountTest.bind(client),
    };
  }, [client]);

  if (!data) {
    return (
      <section aria-label="Connectors" className="flex flex-col gap-3">
        <h2 className="text-base font-semibold">Connectors</h2>
        <ErrorLine text={loadError} />
        {loadError === undefined ? (
          <p className="text-sm text-muted">Reading connectors…</p>
        ) : null}
      </section>
    );
  }

  return (
    <section aria-label="Connectors" className="flex min-w-0 flex-col gap-3">
      <h2 className="text-base font-semibold">Connectors</h2>
      <p className="text-xs text-muted">
        Accounts and feeds your bots can use. Each one is saved in your Secret
        Vault, and you can turn it on for a bot in that bot's Tools.
      </p>
      <ErrorLine text={actionError} />
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        {data.catalogue.map((tile) => {
          const connected = data.connectors.find((c) => c.kind === tile.kind);
          const open = form === tile.kind;
          return (
            <article
              key={tile.kind}
              aria-label={tile.name}
              className="flex min-w-0 flex-col rounded-card border border-border bg-card p-4"
            >
              <div className="flex items-center gap-2">
                <span aria-hidden="true" className="text-xl">
                  {tile.icon}
                </span>
                <h3 className="text-sm font-semibold">{visible(tile.name)}</h3>
              </div>
              <p className="mt-1 text-xs text-muted">{visible(tile.blurb)}</p>
              {connected ? (
                <div className="mt-3 flex min-w-0 flex-col gap-1">
                  <p className="text-sm text-fg">
                    <span className="text-xs text-muted">Connected as </span>
                    {visible(connected.account)}
                  </p>
                  {connected.detail !== undefined ? (
                    <p className="break-all text-xs text-muted">
                      {visible(connected.detail)}
                    </p>
                  ) : null}
                  <p className="text-xs text-muted">
                    {visible(connected.label)}
                  </p>
                  {connected.status === "error" ? (
                    <p role="alert" className="text-xs text-danger">
                      {visible(connected.lastError ?? "the last check failed")}
                    </p>
                  ) : null}
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={testing !== null}
                      onClick={() => void test(connected.id)}
                      className={quietClass}
                    >
                      {testing === connected.id ? "Checking…" : "Test"}
                    </button>
                    {confirming === connected.id ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void disconnect(connected.id)}
                          className={primaryClass}
                        >
                          Yes, disconnect
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirming(null)}
                          className={quietClass}
                        >
                          Keep it
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirming(connected.id)}
                        className={quietClass}
                      >
                        Disconnect
                      </button>
                    )}
                  </div>
                  {client.botUpdate ? (
                    <BotToolsRow
                      bots={bots}
                      tools={
                        tile.kind === "email"
                          ? EMAIL_CONNECTOR_TOOLS
                          : CALENDAR_CONNECTOR_TOOLS
                      }
                      togglingKey={togglingBot}
                      busy={busy}
                      onToggle={(b, t, en) => void toggleBotTools(b, t, en)}
                    />
                  ) : null}
                </div>
              ) : open ? (
                tile.kind === "email" ? (
                  <EmailForm
                    catalogue={data.catalogue}
                    busy={busy}
                    advancedNeeded={advancedNeeded}
                    hintProvider={hintProvider}
                    {...(initialEmail !== undefined ? { initialEmail } : {})}
                    onConnect={(draft) => void connectEmail(draft)}
                    onCancel={() => {
                      setForm(null);
                      setActionError(undefined);
                    }}
                  />
                ) : (
                  <CalendarForm
                    tile={tile}
                    busy={busy}
                    onConnect={(url, name) => void connectCalendar(url, name)}
                    onCancel={() => {
                      setForm(null);
                      setActionError(undefined);
                    }}
                  />
                )
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setForm(tile.kind);
                    setActionError(undefined);
                    setAdvancedNeeded(false);
                    setHintProvider(undefined);
                  }}
                  className={`${primaryClass} mt-3 self-start`}
                >
                  Connect
                </button>
              )}
            </article>
          );
        })}
      </div>
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <ComposioTile
          client={client}
          {...(initialComposio !== undefined
            ? { initial: initialComposio }
            : {})}
          {...(initialToolkits !== undefined ? { initialToolkits } : {})}
          {...(bots !== undefined ? { bots } : {})}
          {...(togglingBot !== undefined ? { togglingKey: togglingBot } : {})}
          {...(client.botUpdate
            ? {
                onToggleBotTools: (b: Bot, t: readonly string[], en: boolean) =>
                  void toggleBotTools(b, t, en),
                onSetBotsTools: (
                  bs: readonly Bot[],
                  t: readonly string[],
                  en: boolean,
                  prefix?: string,
                ) => void setBotsTools(bs, t, en, prefix),
              }
            : {})}
        />
      </div>
      {isAdvanced ||
      initialMcp !== undefined ||
      initialMcpForm !== undefined ? (
        <>
          {gitClient ? <GitAccountsSection client={gitClient} /> : null}
          <McpServers
            client={client}
            {...(initialMcp !== undefined ? { initial: initialMcp } : {})}
            {...(initialMcpForm !== undefined
              ? { initialForm: initialMcpForm }
              : {})}
            {...(bots !== undefined ? { bots } : {})}
            {...(togglingBot !== undefined ? { togglingKey: togglingBot } : {})}
            {...(client.botUpdate
              ? {
                  onToggleBotTools: (
                    b: Bot,
                    t: readonly string[],
                    en: boolean,
                  ) => void toggleBotTools(b, t, en),
                }
              : {})}
          />
        </>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-surface-2/40 px-3 py-2 text-xs text-muted">
          <span>
            Developer tools (MCP servers, Git accounts, External Bot Bridge) are
            hidden in Basic mode.
          </span>
          <button
            type="button"
            onClick={() => setMode("advanced")}
            className="font-medium text-accent underline"
          >
            Show Advanced
          </button>
        </div>
      )}
      <button
        type="button"
        onClick={() => openWiki()}
        className="self-start text-xs text-muted underline"
      >
        How connectors work (Wiki)
      </button>
    </section>
  );
}
