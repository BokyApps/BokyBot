/**
 * Reusable per-user Google OAuth setup card ("save once, connect any app") and interactive
 * `?` step-by-step setup guide dialog for official Google Workspace & Colab MCP servers.
 *
 * Security invariants:
 * - Client Secret is sent only on save/update, sealed in the Hub Secret Vault, and never
 *   returned in plaintext or retained in component state after saving.
 * - All external links are verified HTTPS Google Cloud / Workspace URLs opened safely with
 *   `target="_blank" rel="noopener noreferrer"`.
 */
import type { GoogleOAuthClientView, McpCatalogueId } from "@bokybot/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { visible } from "../shared/text.ts";
import { useBackDismiss } from "../shell/nav-layer.ts";

export const GOOGLE_OAUTH_GUIDE_URLS = {
  createProject: "https://console.cloud.google.com/projectcreate",
  authOverview: "https://console.cloud.google.com/auth/overview",
  authAudience: "https://console.cloud.google.com/auth/audience",
  oauthConsentDocs:
    "https://developers.google.com/workspace/guides/configure-oauth-consent",
  authClients: "https://console.cloud.google.com/auth/clients",
  authClientsCreate: "https://console.cloud.google.com/auth/clients/create",
  apiLibrary: "https://console.cloud.google.com/apis/library",
} as const;

export interface GoogleMcpServiceLink {
  readonly id: McpCatalogueId;
  readonly label: string;
  readonly service: string;
  readonly enableUrl: string;
}

export const GOOGLE_MCP_SERVICE_LINKS: readonly GoogleMcpServiceLink[] = [
  {
    id: "google_colab",
    label: "Google Colab",
    service: "colaboratory.googleapis.com",
    enableUrl:
      "https://console.cloud.google.com/apis/library/colaboratory.googleapis.com",
  },
  {
    id: "google_gmail",
    label: "Gmail",
    service: "gmailmcp.googleapis.com",
    enableUrl:
      "https://console.cloud.google.com/apis/library/gmailmcp.googleapis.com",
  },
  {
    id: "google_calendar",
    label: "Google Calendar",
    service: "calendarmcp.googleapis.com",
    enableUrl:
      "https://console.cloud.google.com/apis/library/calendarmcp.googleapis.com",
  },
  {
    id: "google_drive",
    label: "Google Drive",
    service: "drivemcp.googleapis.com",
    enableUrl:
      "https://console.cloud.google.com/apis/library/drivemcp.googleapis.com",
  },
  {
    id: "google_docs",
    label: "Google Docs",
    service: "docsmcp.googleapis.com",
    enableUrl:
      "https://console.cloud.google.com/apis/library/docsmcp.googleapis.com",
  },
  {
    id: "google_sheets",
    label: "Google Sheets",
    service: "sheetsmcp.googleapis.com",
    enableUrl:
      "https://console.cloud.google.com/apis/library/sheetsmcp.googleapis.com",
  },
  {
    id: "google_slides",
    label: "Google Slides",
    service: "slidesmcp.googleapis.com",
    enableUrl:
      "https://console.cloud.google.com/apis/library/slidesmcp.googleapis.com",
  },
  {
    id: "google_chat",
    label: "Google Chat",
    service: "chatmcp.googleapis.com",
    enableUrl:
      "https://console.cloud.google.com/apis/library/chatmcp.googleapis.com",
  },
  {
    id: "google_tasks",
    label: "Google Tasks",
    service: "tasksmcp.googleapis.com",
    enableUrl:
      "https://console.cloud.google.com/apis/library/tasksmcp.googleapis.com",
  },
  {
    id: "google_contacts",
    label: "Google Contacts",
    service: "people.googleapis.com",
    enableUrl:
      "https://console.cloud.google.com/apis/library/people.googleapis.com",
  },
] as const;

export function googleApiEnableLink(
  catalogueId: McpCatalogueId,
): GoogleMcpServiceLink | undefined {
  return GOOGLE_MCP_SERVICE_LINKS.find((item) => item.id === catalogueId);
}

const inputClass =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-2 text-base text-fg";
const labelClass = "flex flex-col gap-1 text-sm text-fg";
const primaryClass =
  "min-h-11 rounded-card bg-accent px-4 text-sm font-semibold text-accent-fg disabled:opacity-50";
const quietClass =
  "min-h-11 rounded-card border border-border px-4 text-sm text-fg disabled:opacity-50";

export function RedirectUriCopyBox({
  redirectUri,
  copied,
  onCopy,
}: {
  redirectUri?: string | undefined;
  copied: boolean;
  onCopy: () => void;
}) {
  if (redirectUri === undefined) {
    return (
      <p className="rounded-card border border-border bg-bg/60 p-2.5 text-xs text-muted">
        Hub public URL is not configured yet. Set{" "}
        <code>BOKY_ALLOWED_ORIGINS</code> to your Hub&apos;s HTTPS origin before
        signing in.
      </p>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-card border border-border bg-bg/60 p-2.5 text-xs">
      <span className="font-medium text-fg">Hub Redirect URI</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <code
          dir="ltr"
          className="min-w-0 flex-1 break-all text-[11px] text-fg/85"
        >
          {visible(redirectUri)}
        </code>
        <button
          type="button"
          onClick={onCopy}
          className="min-h-9 shrink-0 rounded-card border border-border px-3 text-xs font-medium text-fg hover:bg-surface-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          {copied ? "Copied" : "Copy Redirect URI"}
        </button>
      </div>
      <span role="status" aria-live="polite" className="sr-only">
        {copied ? "Redirect URI copied to clipboard" : ""}
      </span>
    </div>
  );
}

export function GoogleOAuthHelpButton({
  open,
  onClick,
}: {
  open: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="How to set up Google OAuth for Workspace MCP"
      aria-haspopup="dialog"
      aria-expanded={open}
      title="Google OAuth step-by-step setup guide"
      className="inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-bg text-xs font-semibold text-fg hover:bg-surface-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <span aria-hidden="true">?</span>
    </button>
  );
}

export function GoogleOAuthGuideDialog({
  open,
  onClose,
  redirectUri,
  copiedRedirect,
  onCopyRedirect,
  focusCatalogueId,
}: {
  open: boolean;
  onClose: () => void;
  redirectUri?: string | undefined;
  copiedRedirect: boolean;
  onCopyRedirect: () => void;
  focusCatalogueId?: McpCatalogueId | null | undefined;
}) {
  const headingId = useId();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useBackDismiss(open, onClose, "google-oauth-guide");

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement;
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, [open]);

  if (!open) return null;

  const orderedServices =
    focusCatalogueId !== undefined && focusCatalogueId !== null
      ? [
          ...GOOGLE_MCP_SERVICE_LINKS.filter((s) => s.id === focusCatalogueId),
          ...GOOGLE_MCP_SERVICE_LINKS.filter((s) => s.id !== focusCatalogueId),
        ]
      : GOOGLE_MCP_SERVICE_LINKS;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4">
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close setup guide"
        onClick={onClose}
        className="fixed inset-0 bg-black/50"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        className="relative z-10 flex max-h-[85vh] w-full max-w-xl min-w-0 flex-col overflow-hidden rounded-card border border-border bg-bg shadow-lg"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h2 id={headingId} className="text-base font-semibold text-fg">
              Set up Google OAuth (once for all apps)
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              Never done this before? Follow these 5 click-by-click steps (~2
              minutes, free, no credit card). One client works for Google Colab,
              Gmail, Calendar, Drive, Docs, Sheets, Slides, Chat, Tasks, and
              Contacts.
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Close setup guide"
            className="inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-card border border-border text-sm text-fg hover:bg-surface-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <span aria-hidden="true">&times;</span>
          </button>
        </div>

        <div className="flex min-w-0 flex-col gap-3 overflow-y-auto p-4 text-xs text-fg">
          <ol className="list-decimal space-y-4 pl-5">
            <li className="space-y-1.5">
              <p className="font-semibold text-fg">
                Create a free Google Cloud project
              </p>
              <p className="text-muted">
                Open{" "}
                <a
                  href={GOOGLE_OAUTH_GUIDE_URLS.createProject}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium text-fg underline underline-offset-2"
                >
                  Create a Google Cloud Project
                </a>
                , type a name like <strong className="text-fg">BokyBot</strong>,
                and click <strong className="text-fg">Create</strong>. No
                billing account or credit card is needed.
              </p>
              <p className="text-muted">
                Wait a few seconds, then check the{" "}
                <strong className="text-fg">
                  project dropdown in the top-left corner
                </strong>{" "}
                of Google Cloud Console to confirm{" "}
                <strong className="text-fg">BokyBot</strong> is selected.
              </p>
            </li>

            <li className="space-y-1.5">
              <p className="font-semibold text-fg">
                Set up the OAuth consent screen (Google Auth Platform)
              </p>
              <p className="text-muted">
                Open{" "}
                <a
                  href={GOOGLE_OAUTH_GUIDE_URLS.authOverview}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium text-fg underline underline-offset-2"
                >
                  Google Auth Platform &rarr; Overview
                </a>{" "}
                and click <strong className="text-fg">Get started</strong> (if
                already configured, jump straight to{" "}
                <a
                  href={GOOGLE_OAUTH_GUIDE_URLS.authAudience}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium text-fg underline underline-offset-2"
                >
                  Audience
                </a>
                ).
              </p>
              <ul className="list-disc space-y-1 pl-4 text-muted">
                <li>
                  <strong className="text-fg">App Information:</strong> type{" "}
                  <strong className="text-fg">BokyBot</strong> as App name, pick
                  your <strong className="text-fg">User support email</strong>,
                  and click <strong className="text-fg">Next</strong>.
                </li>
                <li>
                  <strong className="text-fg">
                    Audience (Personal @gmail.com):
                  </strong>{" "}
                  choose <strong className="text-fg">Personal Mode</strong> when
                  shown (free Standard Tier up to 5,000 requests/day per app, no
                  billing card, no app verification, no 7-day expiry). If Google
                  only shows <strong className="text-fg">External</strong>, pick{" "}
                  <strong className="text-fg">External</strong>, then add your
                  email under <strong className="text-fg">Test users</strong>{" "}
                  (note: Testing mode expires sign-ins every 7 days) or click{" "}
                  <strong className="text-fg">Publish app</strong> under{" "}
                  <strong className="text-fg">Audience</strong> so tokens stay
                  active.
                </li>
                <li>
                  <strong className="text-fg">
                    Audience (Company Google Workspace):
                  </strong>{" "}
                  choose <strong className="text-fg">Internal</strong> (one
                  project works for everyone in your organization; admins may
                  restrict unverified apps).
                </li>
                <li>
                  Click <strong className="text-fg">Next</strong>, enter your
                  email under{" "}
                  <strong className="text-fg">Contact Information</strong>,
                  agree to the User Data Policy, and click{" "}
                  <strong className="text-fg">Create</strong>.{" "}
                  <a
                    href={GOOGLE_OAUTH_GUIDE_URLS.oauthConsentDocs}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline underline-offset-2"
                  >
                    Google consent docs
                  </a>
                </li>
              </ul>
            </li>

            <li className="space-y-2">
              <p className="font-semibold text-fg">
                Create an OAuth Client ID and Client Secret
              </p>
              <p className="text-muted">
                Open{" "}
                <a
                  href={GOOGLE_OAUTH_GUIDE_URLS.authClientsCreate}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium text-fg underline underline-offset-2"
                >
                  Create OAuth Client
                </a>{" "}
                (or open{" "}
                <a
                  href={GOOGLE_OAUTH_GUIDE_URLS.authClients}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline underline-offset-2"
                >
                  Clients
                </a>{" "}
                and click <strong className="text-fg">+ Create client</strong>):
              </p>
              <ul className="list-disc space-y-1 pl-4 text-muted">
                <li>
                  Set <strong className="text-fg">Application type</strong> to{" "}
                  <strong className="text-fg">Web application</strong> and{" "}
                  <strong className="text-fg">Name</strong> to{" "}
                  <strong className="text-fg">BokyBot</strong>.
                </li>
                <li>
                  If shown, tick{" "}
                  <strong className="text-fg">
                    &ldquo;Use this client for an AI-powered agent&rdquo;
                  </strong>
                  .
                </li>
                <li>
                  Under{" "}
                  <strong className="text-fg">Authorized redirect URIs</strong>,
                  click <strong className="text-fg">+ Add URI</strong> and paste
                  this exact URL:
                </li>
              </ul>
              <RedirectUriCopyBox
                redirectUri={redirectUri}
                copied={copiedRedirect}
                onCopy={onCopyRedirect}
              />
              <p className="text-muted">
                Click <strong className="text-fg">Create</strong>, then copy
                both the <strong className="text-fg">Client ID</strong> and{" "}
                <strong className="text-fg">Client secret</strong> from the
                popup (Google only shows the full secret once).
              </p>
            </li>

            <li className="space-y-1.5">
              <p className="font-semibold text-fg">
                Enable the Google API(s) you want
              </p>
              <p className="text-muted">
                Click each app below to open its exact page in{" "}
                <a
                  href={GOOGLE_OAUTH_GUIDE_URLS.apiLibrary}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline underline-offset-2"
                >
                  Google Cloud API Library
                </a>
                . Confirm <strong className="text-fg">BokyBot</strong> is
                selected in the{" "}
                <strong className="text-fg">top-left project dropdown</strong>,
                then click <strong className="text-fg">Enable</strong>:
              </p>
              <div className="flex flex-wrap gap-1.5">
                {orderedServices.map((item) => {
                  const focused = focusCatalogueId === item.id;
                  return (
                    <a
                      key={item.service}
                      href={item.enableUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`inline-flex items-center gap-1 rounded-card border px-2 py-1 text-[11px] font-medium transition-colors hover:bg-surface-2 ${
                        focused
                          ? "border-accent bg-accent/10 text-fg"
                          : "border-border bg-card text-fg"
                      }`}
                    >
                      <span>{item.label}</span>
                      <code dir="ltr" className="text-[10px] text-muted">
                        {item.service}
                      </code>
                    </a>
                  );
                })}
              </div>
              <p className="text-[11px] text-muted">
                Google Colab uses your personal Colab Free, Pro, or Pro+ plan
                and does not require Cloud IAM roles like{" "}
                <code dir="ltr">roles/mcp.toolUser</code>.
              </p>
            </li>

            <li className="space-y-1">
              <p className="font-semibold text-fg">
                Paste once in BokyBot &amp; click Sign in with Google
              </p>
              <p className="text-muted">
                Paste your <strong className="text-fg">Client ID</strong> and{" "}
                <strong className="text-fg">Client Secret</strong> into the{" "}
                <strong className="text-fg">Google OAuth</strong> card in
                BokyBot, click{" "}
                <strong className="text-fg">Save Google OAuth</strong>, then
                click <strong className="text-fg">Connect</strong> (or{" "}
                <strong className="text-fg">Sign in with Google</strong>) on any
                Google app below. The same saved client is reused automatically
                across every Google app.
              </p>
              <p className="text-[11px] text-muted">
                Prefer zero Google Cloud setup for Colab? Google also publishes
                the separate local <code dir="ltr">googlecolab/colab-mcp</code>{" "}
                browser bridge, which connects to an open Colab tab on a desktop
                device.
              </p>
            </li>
          </ol>
        </div>

        <div className="flex justify-end border-t border-border px-4 py-3">
          <button type="button" onClick={onClose} className={primaryClass}>
            Got it
          </button>
        </div>
      </div>
    </div>
  );
}

export function GoogleOAuthSetupCard({
  googleOAuth,
  redirectUri,
  copiedRedirect,
  onCopyRedirect,
  guideOpen,
  onOpenGuide,
  busy,
  canSave,
  onSave,
  onClear,
}: {
  googleOAuth?: GoogleOAuthClientView | undefined;
  redirectUri?: string | undefined;
  copiedRedirect: boolean;
  onCopyRedirect: () => void;
  guideOpen: boolean;
  onOpenGuide: () => void;
  busy: boolean;
  canSave: boolean;
  onSave: (input: { clientId: string; clientSecret?: string }) => Promise<void>;
  onClear: () => Promise<void>;
}) {
  const configured = googleOAuth?.configured === true;
  const [editing, setEditing] = useState(false);
  const [clientId, setClientId] = useState(googleOAuth?.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [localError, setLocalError] = useState<string>();

  const sameClientId =
    configured &&
    googleOAuth?.clientId !== undefined &&
    clientId.trim() === googleOAuth.clientId;
  const secretRequired = !configured || !sameClientId;

  const startEdit = () => {
    setClientId(googleOAuth?.clientId ?? "");
    setClientSecret("");
    setLocalError(undefined);
    setConfirmClear(false);
    setEditing(true);
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedId = clientId.trim();
    if (!trimmedId) {
      setLocalError("Enter your Google OAuth Client ID.");
      return;
    }
    if (secretRequired && clientSecret.trim() === "") {
      setLocalError("Enter your Google OAuth Client Secret.");
      return;
    }
    setLocalError(undefined);
    try {
      await onSave({
        clientId: trimmedId,
        ...(clientSecret !== "" ? { clientSecret } : {}),
      });
      setClientSecret("");
      setEditing(false);
      setConfirmClear(false);
    } catch (reason) {
      setLocalError(
        reason instanceof Error
          ? visible(reason.message)
          : "Google OAuth credentials couldn't be saved.",
      );
    }
  };

  const handleClear = async () => {
    setLocalError(undefined);
    try {
      await onClear();
      setClientId("");
      setClientSecret("");
      setEditing(false);
      setConfirmClear(false);
    } catch (reason) {
      setLocalError(
        reason instanceof Error
          ? visible(reason.message)
          : "Saved Google OAuth credentials couldn't be cleared.",
      );
    }
  };

  if (configured && !editing) {
    return (
      <div className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-card p-4">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h4 className="text-sm font-semibold text-fg">
              Google OAuth saved
            </h4>
            <span className="inline-flex items-center gap-1.5 rounded-card border border-border bg-bg px-2 py-0.5 text-[11px] font-medium text-fg">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-accent"
              />
              Ready for 1-click connect
            </span>
          </div>
          <GoogleOAuthHelpButton open={guideOpen} onClick={onOpenGuide} />
        </div>

        <div className="flex min-w-0 flex-col gap-1 text-xs text-muted">
          {googleOAuth.clientId !== undefined ? (
            <p className="break-all">
              Client ID:{" "}
              <code dir="ltr" className="text-fg">
                {visible(googleOAuth.clientId)}
              </code>
            </p>
          ) : null}
          <p>
            Client Secret:{" "}
            <span className="text-fg">Saved in Secret Vault</span>
          </p>
        </div>

        {localError !== undefined ? (
          <p role="alert" className="text-xs text-danger">
            {localError}
          </p>
        ) : null}

        {canSave ? (
          <div className="mt-1 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={startEdit}
              className={quietClass}
            >
              Edit / Replace
            </button>
            {confirmClear ? (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleClear()}
                  className={primaryClass}
                >
                  Yes, clear
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmClear(false)}
                  className={quietClass}
                >
                  Keep it
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmClear(true)}
                className={quietClass}
              >
                Clear
              </button>
            )}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-card p-4"
    >
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-fg">
            {editing
              ? "Update saved Google OAuth credentials"
              : "Google OAuth setup (paste once, connect any app)"}
          </h4>
          <p className="mt-0.5 text-xs text-muted">
            Save your Google OAuth Client ID and Client Secret once to unlock
            1-click Connect across every Google app below.
          </p>
        </div>
        <GoogleOAuthHelpButton open={guideOpen} onClick={onOpenGuide} />
      </div>

      <RedirectUriCopyBox
        redirectUri={redirectUri}
        copied={copiedRedirect}
        onCopy={onCopyRedirect}
      />

      {localError !== undefined ? (
        <p role="alert" className="text-xs text-danger">
          {localError}
        </p>
      ) : null}

      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <label className={labelClass}>
          <span className="text-xs text-muted">Google OAuth Client ID</span>
          <input
            type="text"
            dir="ltr"
            required
            value={clientId}
            placeholder="1234567890-xxxx.apps.googleusercontent.com"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setClientId(event.currentTarget.value)}
            className={inputClass}
          />
        </label>
        <label className={labelClass}>
          <span className="text-xs text-muted">
            Google OAuth Client Secret
            {!secretRequired ? " (leave blank to keep saved)" : ""}
          </span>
          <input
            type="password"
            required={secretRequired}
            value={clientSecret}
            placeholder={
              !secretRequired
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
            onChange={(event) => setClientSecret(event.currentTarget.value)}
            className={inputClass}
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={busy || !canSave}
          className={primaryClass}
        >
          {busy ? "Saving…" : editing ? "Save changes" : "Save Google OAuth"}
        </button>
        {editing ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setEditing(false);
              setClientSecret("");
              setLocalError(undefined);
            }}
            className={quietClass}
          >
            Cancel
          </button>
        ) : null}
        <button
          type="button"
          onClick={onOpenGuide}
          className="text-xs text-muted underline underline-offset-2 hover:text-fg"
        >
          Need a Client ID? Open setup guide
        </button>
      </div>

      <p className="text-[11px] text-muted">
        Saved privately for your account and encrypted in your Secret Vault.
        Never shown again after save.
      </p>
    </form>
  );
}
