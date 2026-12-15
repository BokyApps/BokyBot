/**
 * BE-01/BE-05: Bot settings → Email. Supports Purelymail (SMTP + configurable POP3/IMAP,
 * including custom domains and shared/catch-all mailboxes) and AgentMail (mutually
 * exclusive per bot).
 *
 * Rendered inside `BotConfig`'s `<form>`: never render a nested `<form>` and always use
 * `type="button"` on every button. Nothing here keeps secrets in views: credentials are
 * passed once over RPC into the Hub's Secret Vault and cleared immediately on success.
 */
import type { HubClient } from "@bokybot/client";
import type {
  AgentMailStatusView,
  BotEmailInboundProtocol,
  BotEmailPurelymailConnectParams,
  BotEmailPurelymailTestParams,
  BotEmailPurelymailUpdateParams,
  BotEmailView,
  BotId,
  SecretHandle,
  VaultItem,
} from "@bokybot/protocol";
import { useEffect, useRef, useState } from "react";
import { visible } from "../shared/text.ts";

export type BotEmailPanelClient = Pick<
  HubClient,
  | "agentMailStatus"
  | "agentMailConnect"
  | "agentMailInboxCreate"
  | "agentMailInboxAttach"
  | "agentMailInboxAvailable"
  | "agentMailInboxRemove"
> &
  Partial<
    Pick<
      HubClient,
      | "botEmailPurelymailTest"
      | "botEmailPurelymailConnect"
      | "botEmailPurelymailUpdate"
      | "botEmailPurelymailRemove"
      | "botEmailPurelymailSync"
      | "vaultList"
    >
  >;

function isPurelymailAdminVaultKey(item: VaultItem): boolean {
  return (
    item.type === "api_key" &&
    item.status === "active" &&
    (item.hosts ?? []).some((h) => h.toLowerCase() === "purelymail.com")
  );
}

const input =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const quiet =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const danger =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-danger disabled:opacity-60";

export const AGENTMAIL_CONSOLE = "https://console.agentmail.to";
export const PURELYMAIL_MANAGE_URL = "https://purelymail.com/manage/login";

const DEFAULT_SMTP_HOST = "smtp.purelymail.com";
const DEFAULT_POP3_HOST = "pop3.purelymail.com";
const DEFAULT_IMAP_HOST = "imap.purelymail.com";

const POLL_INTERVAL_OPTIONS = [
  { value: 30, label: "Every 30 seconds" },
  { value: 60, label: "Every 1 minute" },
  { value: 120, label: "Every 2 minutes" },
  { value: 300, label: "Every 5 minutes" },
  { value: 600, label: "Every 10 minutes" },
  { value: 1800, label: "Every 30 minutes" },
  { value: 3600, label: "Every 1 hour" },
] as const;

/** The bot's name as an address's name part: `SysAdmin` → `sysadmin`. */
export function addressName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug.replace(/^[^a-z0-9]+/, "") || "bot";
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString();
}

interface PurelymailFormProps {
  mode: "connect" | "edit";
  botId: BotId;
  botName: string;
  client: BotEmailPanelClient;
  initialInbox?: BotEmailView | undefined;
  initialAdvanced?: boolean | undefined;
  onSaved: (next: AgentMailStatusView) => void;
  onCancel?: (() => void) | undefined;
}

function PurelymailForm({
  mode,
  botId,
  botName,
  client,
  initialInbox,
  initialAdvanced = false,
  onSaved,
  onCancel,
}: PurelymailFormProps) {
  const startProtocol: BotEmailInboundProtocol =
    initialInbox?.protocol ?? "pop3";
  const [address, setAddress] = useState(initialInbox?.address ?? "");
  const [password, setPassword] = useState("");
  const [vaultKeys, setVaultKeys] = useState<VaultItem[]>([]);
  const [credentialSource, setCredentialSource] = useState<"vault" | "manual">(
    "manual",
  );
  const [selectedVaultKeyId, setSelectedVaultKeyId] = useState<
    SecretHandle | ""
  >("");
  const sourceTouchedRef = useRef(false);
  const passwordEnteredRef = useRef(false);
  const [protocol, setProtocol] =
    useState<BotEmailInboundProtocol>(startProtocol);
  const [deleteAfterFetch, setDeleteAfterFetch] = useState<boolean>(
    initialInbox?.deleteAfterFetch ?? startProtocol === "pop3",
  );
  const [deleteTouched, setDeleteTouched] = useState(mode === "edit");
  const [pollIntervalSec, setPollIntervalSec] = useState<number>(
    initialInbox?.pollIntervalSec ?? 60,
  );
  const [advanced, setAdvanced] = useState(initialAdvanced);
  const [smtpHost, setSmtpHost] = useState(
    initialInbox?.smtpHost ?? DEFAULT_SMTP_HOST,
  );
  const [smtpPort, setSmtpPort] = useState<string>(
    String(initialInbox?.smtpPort ?? 465),
  );
  const [inboundHost, setInboundHost] = useState(
    initialInbox?.inboundHost ??
      (startProtocol === "imap" ? DEFAULT_IMAP_HOST : DEFAULT_POP3_HOST),
  );
  const [inboundPort, setInboundPort] = useState<string>(
    String(initialInbox?.inboundPort ?? (startProtocol === "imap" ? 993 : 995)),
  );
  const [username, setUsername] = useState(
    initialInbox?.username && initialInbox.username !== initialInbox.address
      ? initialInbox.username
      : "",
  );
  const [imapFolder, setImapFolder] = useState(
    initialInbox?.imapFolder ?? "INBOX",
  );
  const [busy, setBusy] = useState<"test" | "save" | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [testOk, setTestOk] = useState<string | undefined>();

  useEffect(() => {
    if (typeof client.vaultList !== "function") return;
    let cancelled = false;
    void client
      .vaultList()
      .then((res) => {
        if (cancelled) return;
        const eligible = res.items.filter(isPurelymailAdminVaultKey);
        setVaultKeys(eligible);
        if (eligible.length > 0) {
          setSelectedVaultKeyId((cur) => cur || (eligible[0]?.id ?? ""));
          if (
            mode === "connect" &&
            !sourceTouchedRef.current &&
            !passwordEnteredRef.current
          ) {
            setCredentialSource("vault");
          }
        }
      })
      .catch(() => {
        // Vault list is optional here; manual app-password entry remains available.
      });
    return () => {
      cancelled = true;
    };
  }, [client, mode]);

  const usingVaultKey = credentialSource === "vault" && vaultKeys.length > 0;
  const effectiveSmtpHost = (
    smtpHost.trim() || DEFAULT_SMTP_HOST
  ).toLowerCase();
  const expectedInboundHost =
    protocol === "imap" ? DEFAULT_IMAP_HOST : DEFAULT_POP3_HOST;
  const effectiveInboundHost = (
    inboundHost.trim() || expectedInboundHost
  ).toLowerCase();
  const usingStandardPurelymailHosts =
    effectiveSmtpHost === DEFAULT_SMTP_HOST &&
    effectiveInboundHost === expectedInboundHost;

  const switchProtocol = (next: BotEmailInboundProtocol) => {
    setProtocol(next);
    setTestOk(undefined);
    if (!deleteTouched) {
      setDeleteAfterFetch(next === "pop3");
    }
    if (
      next === "imap" &&
      (inboundHost === DEFAULT_POP3_HOST || inboundHost.trim() === "")
    ) {
      setInboundHost(DEFAULT_IMAP_HOST);
      if (inboundPort === "995") setInboundPort("993");
    } else if (
      next === "pop3" &&
      (inboundHost === DEFAULT_IMAP_HOST || inboundHost.trim() === "")
    ) {
      setInboundHost(DEFAULT_POP3_HOST);
      if (inboundPort === "993") setInboundPort("995");
    }
  };

  const parsedPort = (raw: string, fallback: number): number => {
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isInteger(n) && n >= 1 && n <= 65_535 ? n : fallback;
  };

  const canTest =
    !usingVaultKey &&
    address.trim().length >= 3 &&
    (mode === "edit" || password.length > 0) &&
    busy === undefined &&
    typeof client.botEmailPurelymailTest === "function";

  const canSave =
    address.trim().length >= 3 &&
    (usingVaultKey
      ? selectedVaultKeyId !== "" && usingStandardPurelymailHosts
      : mode === "edit" || password.length > 0) &&
    busy === undefined &&
    (mode === "connect"
      ? typeof client.botEmailPurelymailConnect === "function"
      : typeof client.botEmailPurelymailUpdate === "function");

  const runTest = async () => {
    if (!client.botEmailPurelymailTest) return;
    setBusy("test");
    setError(undefined);
    setTestOk(undefined);
    try {
      const payload: BotEmailPurelymailTestParams = {
        ...(mode === "edit" ? { botId } : {}),
        address: address.trim(),
        ...(password.length > 0 ? { password } : {}),
        ...(username.trim() !== "" ? { username: username.trim() } : {}),
        protocol,
        ...(protocol === "imap" && imapFolder.trim() !== ""
          ? { imapFolder: imapFolder.trim() }
          : {}),
        smtpHost: smtpHost.trim() || DEFAULT_SMTP_HOST,
        smtpPort: parsedPort(smtpPort, 465),
        inboundHost:
          inboundHost.trim() ||
          (protocol === "imap" ? DEFAULT_IMAP_HOST : DEFAULT_POP3_HOST),
        inboundPort: parsedPort(inboundPort, protocol === "imap" ? 993 : 995),
      };
      const res = await client.botEmailPurelymailTest(payload);
      setTestOk(
        res.messageCount !== undefined
          ? `Connection succeeded — ${res.messageCount} message${res.messageCount === 1 ? "" : "s"} in mailbox.`
          : "Connection succeeded.",
      );
    } catch (e) {
      setError(
        visible(e instanceof Error ? e.message : "Connection test failed."),
      );
    } finally {
      setBusy(undefined);
    }
  };

  const runSave = async () => {
    setBusy("save");
    setError(undefined);
    setTestOk(undefined);
    try {
      if (mode === "connect") {
        if (!client.botEmailPurelymailConnect) {
          throw new Error("Purelymail is unavailable in this Hub build.");
        }
        const payload: BotEmailPurelymailConnectParams = {
          botId,
          address: address.trim(),
          ...(usingVaultKey
            ? { apiKeyVaultItemId: selectedVaultKeyId as SecretHandle }
            : { password }),
          ...(username.trim() !== "" ? { username: username.trim() } : {}),
          ...(botName.trim() !== "" ? { displayName: botName.trim() } : {}),
          protocol,
          deleteAfterFetch,
          ...(protocol === "imap" && imapFolder.trim() !== ""
            ? { imapFolder: imapFolder.trim() }
            : {}),
          pollIntervalSec,
          smtpHost: smtpHost.trim() || DEFAULT_SMTP_HOST,
          smtpPort: parsedPort(smtpPort, 465),
          inboundHost:
            inboundHost.trim() ||
            (protocol === "imap" ? DEFAULT_IMAP_HOST : DEFAULT_POP3_HOST),
          inboundPort: parsedPort(inboundPort, protocol === "imap" ? 993 : 995),
        };
        await client.botEmailPurelymailConnect(payload);
      } else {
        if (!client.botEmailPurelymailUpdate) {
          throw new Error("Purelymail is unavailable in this Hub build.");
        }
        const payload: BotEmailPurelymailUpdateParams = {
          botId,
          address: address.trim(),
          ...(usingVaultKey
            ? { apiKeyVaultItemId: selectedVaultKeyId as SecretHandle }
            : password.length > 0
              ? { password }
              : {}),
          username: username.trim() === "" ? null : username.trim(),
          protocol,
          deleteAfterFetch,
          ...(protocol === "imap" && imapFolder.trim() !== ""
            ? { imapFolder: imapFolder.trim() }
            : {}),
          pollIntervalSec,
          smtpHost: smtpHost.trim() || DEFAULT_SMTP_HOST,
          smtpPort: parsedPort(smtpPort, 465),
          inboundHost:
            inboundHost.trim() ||
            (protocol === "imap" ? DEFAULT_IMAP_HOST : DEFAULT_POP3_HOST),
          inboundPort: parsedPort(inboundPort, protocol === "imap" ? 993 : 995),
        };
        await client.botEmailPurelymailUpdate(payload);
      }
      setPassword("");
      const next = await client.agentMailStatus();
      onSaved(next.status);
    } catch (e) {
      setError(
        visible(
          e instanceof Error
            ? e.message
            : "Could not save Purelymail settings.",
        ),
      );
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {mode === "connect" ? (
        <div className="flex flex-col gap-1">
          <p className="text-sm text-fg">
            Use a Purelymail mailbox or custom domain with an app password.
          </p>
          <p className="text-xs text-muted">
            Create one under Account Admin → Users → App Passwords at{" "}
            <a
              className="text-accent underline"
              href={PURELYMAIL_MANAGE_URL}
              target="_blank"
              rel="noreferrer"
            >
              purelymail.com/manage/login
            </a>
            .
          </p>
        </div>
      ) : null}

      {error !== undefined ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {testOk !== undefined ? (
        <p className="text-sm text-ok">{testOk}</p>
      ) : null}

      <label className="flex min-w-0 flex-col gap-1 text-sm text-fg">
        Bot email address
        <input
          className={input}
          type="email"
          autoComplete="email"
          value={address}
          onChange={(e) => setAddress(e.currentTarget.value)}
          placeholder="boss@yourdomain.com"
          aria-label="Bot email address"
        />
      </label>

      {vaultKeys.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-2">
          <span className="text-sm text-fg">App password</span>
          <div
            role="radiogroup"
            aria-label="App password source"
            className="flex flex-wrap gap-2"
          >
            {/* biome-ignore lint/a11y/useSemanticElements: segmented credential source toggle uses radio semantics inside BotConfig's form */}
            <button
              type="button"
              role="radio"
              aria-checked={usingVaultKey}
              className={`min-h-11 rounded-card border px-3 py-2 text-sm ${
                usingVaultKey
                  ? "border-accent bg-accent font-medium text-accent-fg"
                  : "border-border text-fg"
              }`}
              onClick={() => {
                sourceTouchedRef.current = true;
                setCredentialSource("vault");
                setPassword("");
                setError(undefined);
                setTestOk(undefined);
              }}
            >
              {mode === "connect"
                ? "Generate with vault key"
                : "Rotate with vault key"}
            </button>
            {/* biome-ignore lint/a11y/useSemanticElements: segmented credential source toggle uses radio semantics inside BotConfig's form */}
            <button
              type="button"
              role="radio"
              aria-checked={!usingVaultKey}
              className={`min-h-11 rounded-card border px-3 py-2 text-sm ${
                !usingVaultKey
                  ? "border-accent bg-accent font-medium text-accent-fg"
                  : "border-border text-fg"
              }`}
              onClick={() => {
                sourceTouchedRef.current = true;
                setCredentialSource("manual");
                setError(undefined);
                setTestOk(undefined);
              }}
            >
              {mode === "connect" ? "Paste manually" : "Keep or paste manually"}
            </button>
          </div>
        </div>
      ) : null}

      {usingVaultKey ? (
        <div className="flex min-w-0 flex-col gap-1">
          <label className="flex min-w-0 flex-col gap-1 text-sm text-fg">
            Purelymail API key (Secret Vault)
            <select
              className={input}
              value={selectedVaultKeyId}
              onChange={(e) =>
                setSelectedVaultKeyId(e.currentTarget.value as SecretHandle)
              }
              aria-label="Purelymail API key"
            >
              {vaultKeys.map((item) => (
                <option key={item.id} value={item.id}>
                  {visible(item.name)}
                </option>
              ))}
            </select>
          </label>
          <p className="text-xs text-muted">
            The Hub mints a dedicated app password via Purelymail's API, tests
            POP3/IMAP and SMTP, and seals it straight into your Secret Vault. If
            the connection test fails, the temporary app password is deleted
            automatically.
          </p>
          {!usingStandardPurelymailHosts ? (
            <p role="alert" className="text-xs text-danger">
              Automatic app password generation only works with Purelymail's
              standard servers (smtp.purelymail.com and{" "}
              {protocol === "imap"
                ? "imap.purelymail.com"
                : "pop3.purelymail.com"}
              ).
            </p>
          ) : null}
        </div>
      ) : (
        <label className="flex min-w-0 flex-col gap-1 text-sm text-fg">
          Purelymail app password
          <input
            className={input}
            type="password"
            autoComplete="new-password"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-1p-ignore=""
            data-lpignore="true"
            data-bwignore=""
            value={password}
            onChange={(e) => {
              passwordEnteredRef.current = e.currentTarget.value.length > 0;
              setPassword(e.currentTarget.value);
            }}
            placeholder={
              mode === "edit"
                ? "Leave blank to keep saved password"
                : "Paste app password"
            }
            aria-label="Purelymail app password"
          />
        </label>
      )}

      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-sm text-fg">Inbound protocol</span>
        <div
          role="radiogroup"
          aria-label="Inbound protocol"
          className="flex flex-wrap gap-2"
        >
          {/* biome-ignore lint/a11y/useSemanticElements: segmented protocol toggle uses radio semantics inside BotConfig's form */}
          <button
            type="button"
            role="radio"
            aria-checked={protocol === "pop3"}
            className={`min-h-11 rounded-card border px-3 py-2 text-sm ${
              protocol === "pop3"
                ? "border-accent bg-accent font-medium text-accent-fg"
                : "border-border text-fg"
            }`}
            onClick={() => switchProtocol("pop3")}
          >
            POP3 (recommended)
          </button>
          {/* biome-ignore lint/a11y/useSemanticElements: segmented protocol toggle uses radio semantics inside BotConfig's form */}
          <button
            type="button"
            role="radio"
            aria-checked={protocol === "imap"}
            className={`min-h-11 rounded-card border px-3 py-2 text-sm ${
              protocol === "imap"
                ? "border-accent bg-accent font-medium text-accent-fg"
                : "border-border text-fg"
            }`}
            onClick={() => switchProtocol("imap")}
          >
            IMAP
          </button>
        </div>
        <p className="text-xs text-muted">
          {protocol === "pop3"
            ? "POP3 fetches new mail and clears server copies so Purelymail storage stays lean."
            : "IMAP keeps mail in folders and tracks unread/UID state across polls."}
        </p>
      </div>

      <label className="flex min-w-0 items-start gap-2 text-sm text-fg">
        <input
          type="checkbox"
          className="mt-1 h-4 w-4 shrink-0"
          checked={deleteAfterFetch}
          onChange={(e) => {
            setDeleteTouched(true);
            setDeleteAfterFetch(e.currentTarget.checked);
          }}
        />
        <span className="flex min-w-0 flex-col">
          <span>Delete emails from server after fetching</span>
          <span className="text-xs text-muted">
            Messages stay saved in BokyBot. On a shared login, unrelated mail
            for other addresses is never deleted.
          </span>
        </span>
      </label>

      <label className="flex min-w-0 flex-col gap-1 text-sm text-fg">
        Check interval
        <select
          className={input}
          value={String(pollIntervalSec)}
          onChange={(e) =>
            setPollIntervalSec(Number.parseInt(e.currentTarget.value, 10) || 60)
          }
          aria-label="Check interval"
        >
          {POLL_INTERVAL_OPTIONS.map((opt) => (
            <option key={opt.value} value={String(opt.value)}>
              {opt.label}
            </option>
          ))}
        </select>
      </label>

      <button
        type="button"
        className="self-start text-xs text-muted underline"
        aria-expanded={advanced}
        onClick={() => setAdvanced((v) => !v)}
      >
        {advanced
          ? "Hide advanced server settings"
          : "Advanced server settings (SMTP / IMAP / POP3)"}
      </button>

      {advanced ? (
        <div className="grid gap-2 rounded-card border border-border p-3 sm:grid-cols-2">
          <label className="flex min-w-0 flex-col gap-1 text-xs text-fg">
            SMTP host
            <input
              className={input}
              value={smtpHost}
              onChange={(e) => setSmtpHost(e.currentTarget.value)}
              aria-label="SMTP host"
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-fg">
            SMTP port
            <select
              className={input}
              value={smtpPort}
              onChange={(e) => setSmtpPort(e.currentTarget.value)}
              aria-label="SMTP port"
            >
              <option value="465">465 (TLS)</option>
              <option value="587">587 (STARTTLS)</option>
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-fg">
            Inbound host
            <input
              className={input}
              value={inboundHost}
              onChange={(e) => setInboundHost(e.currentTarget.value)}
              aria-label="Inbound host"
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-fg">
            Inbound port
            <input
              className={input}
              inputMode="numeric"
              value={inboundPort}
              onChange={(e) =>
                setInboundPort(e.currentTarget.value.replace(/\D/g, ""))
              }
              aria-label="Inbound port"
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-fg sm:col-span-2">
            Login username (optional)
            <input
              className={input}
              value={username}
              onChange={(e) => setUsername(e.currentTarget.value)}
              placeholder="Same as email address"
              aria-label="Login username"
            />
            <span className="text-xs text-muted">
              Set this only if multiple bot addresses or subaddresses share one
              Purelymail login.
            </span>
          </label>
          {protocol === "imap" ? (
            <label className="flex min-w-0 flex-col gap-1 text-xs text-fg sm:col-span-2">
              IMAP folder
              <input
                className={input}
                value={imapFolder}
                onChange={(e) => setImapFolder(e.currentTarget.value)}
                aria-label="IMAP folder"
              />
            </label>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {!usingVaultKey ? (
          <button
            type="button"
            className={quiet}
            disabled={!canTest}
            onClick={() => void runTest()}
          >
            {busy === "test" ? "Testing…" : "Test connection"}
          </button>
        ) : null}
        <button
          type="button"
          className={primary}
          disabled={!canSave}
          onClick={() => void runSave()}
        >
          {busy === "save"
            ? usingVaultKey
              ? mode === "connect"
                ? "Generating & connecting…"
                : "Generating & saving…"
              : mode === "connect"
                ? "Connecting…"
                : "Saving…"
            : usingVaultKey
              ? mode === "connect"
                ? "Generate & Connect"
                : "Generate & Save"
              : mode === "connect"
                ? "Save & Connect"
                : "Save changes"}
        </button>
        {mode === "edit" && onCancel ? (
          <button
            type="button"
            className={quiet}
            disabled={busy !== undefined}
            onClick={onCancel}
          >
            Cancel
          </button>
        ) : null}
      </div>
    </div>
  );
}

export interface BotEmailPanelProps {
  botId: BotId;
  botName: string;
  /** Absent in a static render that has no Hub connection. */
  client?: BotEmailPanelClient | undefined;
  /** A static status, for the proof. */
  initial?: AgentMailStatusView | undefined;
  /** Initial provider tab when unconfigured (for static proof scenarios/tests). */
  initialProvider?: "purelymail" | "agentmail" | undefined;
}

export function BotEmailPanel({
  botId,
  botName,
  client,
  initial,
  initialProvider,
}: BotEmailPanelProps) {
  const [status, setStatus] = useState<AgentMailStatusView | undefined>(
    initial,
  );
  const [selectedProvider, setSelectedProvider] = useState<
    "purelymail" | "agentmail" | undefined
  >(initialProvider);
  const [key, setKey] = useState("");
  const [name, setName] = useState(() => addressName(botName));
  const [busy, setBusy] = useState<
    "connect" | "create" | "attach" | "list" | "remove" | "sync" | undefined
  >();
  const [error, setError] = useState<string | undefined>();
  const [syncNote, setSyncNote] = useState<string | undefined>();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [editingPurelymail, setEditingPurelymail] = useState(false);
  const [copied, setCopied] = useState(false);
  /** BE-05: AgentMail's existing addresses, once the person asks for them. */
  const [available, setAvailable] = useState<string[] | undefined>();

  useEffect(() => {
    if (!client || initial) return;
    let live = true;
    client.agentMailStatus().then(
      (r) => {
        if (live) setStatus(r.status);
      },
      () => {
        if (live) setError("The Hub couldn't read your email settings.");
      },
    );
    return () => {
      live = false;
    };
  }, [client, initial]);

  const inbox: BotEmailView | undefined = status?.inboxes.find(
    (one) => one.botId === botId,
  );
  const connected = status?.connected === true;
  const scope = status?.keyScope;
  // An older Hub (or a static fixture) that predates BE-05 saved organization keys, so an
  // absent scope is read as one rather than hiding the address form.
  const scopeType = scope?.type ?? "organization";
  const inboxKey = scope?.type === "inbox" ? scope : undefined;
  const provider = selectedProvider ?? (connected ? "agentmail" : "purelymail");

  const run = async (
    what: "connect" | "create" | "attach" | "remove" | "sync",
    work: () => Promise<AgentMailStatusView>,
  ) => {
    setBusy(what);
    setError(undefined);
    try {
      setStatus(await work());
    } catch (e) {
      setError(
        visible(
          e instanceof Error ? e.message : "That didn't work. Try again.",
        ),
      );
    } finally {
      setBusy(undefined);
    }
  };

  if (!client) {
    return (
      <p className="text-sm text-muted">Email is unavailable in this build.</p>
    );
  }

  // BE-05: use an inbox that already exists — an inbox key's own, or a chosen one from an
  // organization key's list.
  const attachExisting = async (address?: string) => {
    await run("attach", async () => {
      const attached = await client.agentMailInboxAttach({
        botId,
        ...(address !== undefined ? { address } : {}),
      });
      const all = await client.agentMailStatus();
      return {
        ...all.status,
        inboxes: [
          attached.inbox,
          ...all.status.inboxes.filter((one) => one.botId !== botId),
        ],
      };
    });
  };

  const showAvailable = async () => {
    setBusy("list");
    setError(undefined);
    try {
      setAvailable((await client.agentMailInboxAvailable()).addresses);
    } catch (e) {
      setError(
        visible(
          e instanceof Error ? e.message : "That didn't work. Try again.",
        ),
      );
    } finally {
      setBusy(undefined);
    }
  };

  const isPurelymailInbox = inbox?.provider === "purelymail";

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div>
        <h3 className="text-sm font-semibold text-fg">Email</h3>
        <p className="text-xs text-muted">
          Give this bot an email address of its own. Mail to it opens a chat
          here; the bot replies from the same address when you ask it to.
        </p>
      </div>

      {error !== undefined ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}

      {inbox !== undefined ? (
        <div className="flex min-w-0 flex-col gap-2 rounded-card border border-border p-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-muted">This bot's address</p>
            {isPurelymailInbox ? (
              <div className="flex flex-wrap gap-1">
                <span className="rounded-full bg-accent/15 px-2 py-0.5 text-xs text-accent">
                  Purelymail · {inbox.protocol === "imap" ? "IMAP" : "POP3"}
                </span>
                <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs text-muted">
                  {inbox.deleteAfterFetch
                    ? "Deletes after fetch"
                    : "Keeps on server"}
                </span>
              </div>
            ) : null}
          </div>
          <p className="min-w-0 wrap-anywhere text-base font-medium text-fg">
            {visible(inbox.address)}
          </p>
          {inbox.status === "error" && inbox.lastError ? (
            <p role="alert" className="text-sm text-danger">
              {visible(inbox.lastError)}
            </p>
          ) : null}
          {isPurelymailInbox ? (
            <p className="text-xs text-muted">
              {inbox.lastCheckedAt !== undefined
                ? `Last checked: ${formatTime(inbox.lastCheckedAt)}`
                : "Polling enabled"}
              {inbox.lastSeenAt !== undefined
                ? ` · Last mail: ${formatTime(inbox.lastSeenAt)}`
                : ""}
            </p>
          ) : null}
          {syncNote !== undefined ? (
            <p className="text-xs text-ok">{syncNote}</p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={primary}
              onClick={() => {
                void navigator.clipboard?.writeText(inbox.address).then(
                  () => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  },
                  () => setError("Copy it by hand: the browser refused."),
                );
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            {isPurelymailInbox &&
            typeof client.botEmailPurelymailSync === "function" ? (
              <button
                type="button"
                className={quiet}
                disabled={busy !== undefined}
                onClick={() => {
                  setSyncNote(undefined);
                  void run("sync", async () => {
                    if (typeof client.botEmailPurelymailSync !== "function") {
                      throw new Error("Sync is unavailable.");
                    }
                    const res = await client.botEmailPurelymailSync(botId);
                    setSyncNote(
                      res.ingested > 0
                        ? `Checked — ${res.ingested} new email${res.ingested === 1 ? "" : "s"}.`
                        : "Checked — no new mail.",
                    );
                    const all = await client.agentMailStatus();
                    return {
                      ...all.status,
                      inboxes: [
                        res.inbox,
                        ...all.status.inboxes.filter(
                          (one) => one.botId !== botId,
                        ),
                      ],
                    };
                  });
                }}
              >
                {busy === "sync" ? "Checking…" : "Check now"}
              </button>
            ) : null}
            {isPurelymailInbox ? (
              <button
                type="button"
                className={quiet}
                disabled={busy !== undefined}
                onClick={() => {
                  setEditingPurelymail((v) => !v);
                  setConfirmRemove(false);
                }}
              >
                Settings
              </button>
            ) : null}
            {confirmRemove ? (
              <>
                <button
                  type="button"
                  className={danger}
                  disabled={busy !== undefined}
                  onClick={() => {
                    void run("remove", async () => {
                      if (isPurelymailInbox) {
                        if (!client.botEmailPurelymailRemove) {
                          throw new Error("Purelymail remove is unavailable.");
                        }
                        await client.botEmailPurelymailRemove(botId);
                      } else {
                        await client.agentMailInboxRemove(botId);
                      }
                      const next = await client.agentMailStatus();
                      return next.status;
                    }).then(() => {
                      setConfirmRemove(false);
                      setEditingPurelymail(false);
                      setSyncNote(undefined);
                    });
                  }}
                >
                  {busy === "remove" ? "Removing…" : "Yes, remove it"}
                </button>
                <button
                  type="button"
                  className={quiet}
                  onClick={() => setConfirmRemove(false)}
                >
                  Keep it
                </button>
              </>
            ) : (
              <button
                type="button"
                className={quiet}
                onClick={() => {
                  setConfirmRemove(true);
                  setEditingPurelymail(false);
                }}
              >
                Remove address
              </button>
            )}
          </div>
          {confirmRemove ? (
            <p className="text-xs text-muted">
              {isPurelymailInbox ? (
                <>
                  Removing disconnects {visible(inbox.address)} and deletes its
                  saved password from BokyBot. Your Purelymail mailbox and the
                  chats it already made stay.
                </>
              ) : inboxKey !== undefined || inbox.attached === true ? (
                <>
                  Removing only forgets {visible(inbox.address)} here. The inbox
                  stays at AgentMail and keeps receiving mail; this bot just
                  stops listening. The chats it already made stay.
                </>
              ) : (
                <>
                  Removing deletes the inbox at AgentMail, so mail sent to{" "}
                  {visible(inbox.address)} bounces. The chats it already made
                  stay.
                </>
              )}
            </p>
          ) : null}
          {isPurelymailInbox && editingPurelymail ? (
            <div className="border-t border-border pt-3">
              <PurelymailForm
                mode="edit"
                botId={botId}
                botName={botName}
                client={client}
                initialInbox={inbox}
                onSaved={(nextStatus) => {
                  setStatus(nextStatus);
                  setEditingPurelymail(false);
                }}
                onCancel={() => setEditingPurelymail(false)}
              />
            </div>
          ) : null}
        </div>
      ) : (
        <>
          <div
            role="radiogroup"
            aria-label="Email provider"
            className="flex flex-wrap gap-2"
          >
            {/* biome-ignore lint/a11y/useSemanticElements: segmented provider toggle uses radio semantics inside BotConfig's form */}
            <button
              type="button"
              role="radio"
              aria-checked={provider === "purelymail"}
              className={`min-h-11 rounded-card border px-3 py-2 text-sm ${
                provider === "purelymail"
                  ? "border-accent bg-accent font-medium text-accent-fg"
                  : "border-border text-fg"
              }`}
              onClick={() => {
                setSelectedProvider("purelymail");
                setError(undefined);
              }}
            >
              Purelymail
            </button>
            {/* biome-ignore lint/a11y/useSemanticElements: segmented provider toggle uses radio semantics inside BotConfig's form */}
            <button
              type="button"
              role="radio"
              aria-checked={provider === "agentmail"}
              className={`min-h-11 rounded-card border px-3 py-2 text-sm ${
                provider === "agentmail"
                  ? "border-accent bg-accent font-medium text-accent-fg"
                  : "border-border text-fg"
              }`}
              onClick={() => {
                setSelectedProvider("agentmail");
                setError(undefined);
              }}
            >
              AgentMail
            </button>
          </div>

          {provider === "purelymail" ? (
            <PurelymailForm
              mode="connect"
              botId={botId}
              botName={botName}
              client={client}
              onSaved={(nextStatus) => {
                setStatus(nextStatus);
              }}
            />
          ) : !connected ? (
            <div className="flex min-w-0 flex-col gap-2">
              <p className="text-sm text-fg">
                Paste a free AgentMail API key. It holds the bot's mail, and
                gives you 3 addresses, 3,000 emails a month and 100 sends a day.
              </p>
              <a
                className="text-sm text-accent underline"
                href={AGENTMAIL_CONSOLE}
                target="_blank"
                rel="noreferrer"
              >
                Get a free AgentMail key
              </a>
              <p className="text-xs text-muted">
                Already made an inbox in AgentMail's console? Its key works too
                — you'll be offered that address.
              </p>
              <label className="flex flex-col gap-1 text-sm text-fg">
                AgentMail API key
                <input
                  className={input}
                  type="password"
                  autoComplete="off"
                  value={key}
                  onChange={(e) => setKey(e.currentTarget.value)}
                  placeholder="Paste the key"
                />
              </label>
              <button
                type="button"
                className={primary}
                disabled={key.trim().length < 8 || busy !== undefined}
                onClick={() => {
                  void run("connect", async () => {
                    const next = await client.agentMailConnect({
                      apiKey: key.trim(),
                    });
                    setKey("");
                    return next.status;
                  });
                }}
              >
                {busy === "connect" ? "Checking…" : "Connect AgentMail"}
              </button>
            </div>
          ) : inboxKey !== undefined ? (
            // BE-05: the key already names its inbox, so there is nothing to choose.
            <div className="flex min-w-0 flex-col gap-2">
              <p className="text-sm text-fg">
                This key belongs to{" "}
                <span className="font-medium wrap-anywhere">
                  {inboxKey.address ?? "one inbox"}
                </span>
              </p>
              <button
                type="button"
                className={primary}
                disabled={busy !== undefined || inboxKey.address === undefined}
                onClick={() => void attachExisting()}
              >
                {busy === "attach" ? "Using it…" : `Use it for ${botName}`}
              </button>
              <p className="text-xs text-muted">
                That address was made in AgentMail's console. This bot can use
                it, and removing it here won't delete it there.
              </p>
            </div>
          ) : (
            <div className="flex min-w-0 flex-col gap-2">
              <p className="text-sm font-medium text-fg">Make a new address</p>
              <label className="flex flex-col gap-1 text-sm text-fg">
                The name part
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <input
                    className={`${input} max-w-[12rem]`}
                    value={name}
                    onChange={(e) =>
                      setName(addressName(e.currentTarget.value))
                    }
                    aria-label="Address name"
                  />
                  {scopeType === "organization" ? (
                    <span className="text-sm text-muted">@agentmail.to</span>
                  ) : null}
                </div>
              </label>
              <p className="text-xs text-muted">
                {scopeType === "organization"
                  ? `${name}@agentmail.to — the bot can change nothing about the address after this, except by making another bot.`
                  : "The address is made inside this key's pod; it shows here once it exists."}
              </p>
              <button
                type="button"
                className={primary}
                disabled={name.length === 0 || busy !== undefined}
                onClick={() => {
                  void run("create", async () => {
                    const next = await client.agentMailInboxCreate({
                      botId,
                      name,
                    });
                    const all = await client.agentMailStatus();
                    return {
                      ...all.status,
                      inboxes: [
                        next.inbox,
                        ...all.status.inboxes.filter(
                          (one) => one.botId !== botId,
                        ),
                      ],
                    };
                  });
                }}
              >
                {busy === "create"
                  ? "Creating…"
                  : scopeType === "organization"
                    ? `Create ${name}@agentmail.to`
                    : "Create the address"}
              </button>
              {scopeType === "organization" ? (
                <div className="flex min-w-0 flex-col gap-2 border-t border-border pt-2">
                  <button
                    type="button"
                    className={quiet}
                    disabled={busy !== undefined}
                    onClick={() => void showAvailable()}
                  >
                    {busy === "list"
                      ? "Looking…"
                      : "Use an inbox you already made"}
                  </button>
                  {available !== undefined ? (
                    available.length === 0 ? (
                      <p className="text-xs text-muted">
                        AgentMail doesn't have another address yet.
                      </p>
                    ) : (
                      <ul className="flex min-w-0 flex-col gap-1">
                        {available.map((address) => (
                          <li key={address}>
                            <button
                              type="button"
                              className={`${quiet} w-full text-left wrap-anywhere`}
                              disabled={busy !== undefined}
                              onClick={() => void attachExisting(address)}
                            >
                              {busy === "attach" ? "Using it…" : address}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </>
      )}
    </div>
  );
}
