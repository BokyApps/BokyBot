/**
 * External Bot Bridge, Settings → Connectors → External bot apps.
 *
 * An owner links an external program (Hermes, GrokBot, a script, an MCP client) to some of
 * their own bots. The program authenticates with a bearer token the Hub shows exactly once,
 * on create and on rotate; this panel is where that happens, and where the owner picks which
 * bots each app may talk to (`docs/bridge.md`).
 *
 * Secrets: the raw token and webhook secret live only in the one-time Quick setup card's
 * state, and are dropped when it is closed. The list (`bridge.list`) never carries either;
 * a row shows only the token's display prefix.
 *
 * Step-up: `bridge.create`, `bridge.update` and `bridge.rotateToken` are strict step-up
 * methods and `bridge.rotateWebhookSecret` is step-up, so any of them may answer
 * `ReauthRequired`. The panel then shows the same "Confirm it's you" dialog other Settings
 * panels use (`Reauth`, H-10) over the panel — the form keeps what was typed — and retries
 * the call once after a successful sign-in.
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type BotId,
  BRIDGE_MAX_BOTS,
  type BridgeTestWebhookResult,
  BridgeWebhookUrl,
  ErrorCode,
  type ExternalAppId,
  type ExternalAppSummary,
} from "@bokybot/protocol";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { relativeActivity } from "../chat/topics.ts";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import { visible } from "../shared/text.ts";

const inputClass =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-2 text-base text-fg";
const labelClass = "flex flex-col gap-1 text-sm text-fg";
const primaryClass =
  "min-h-11 rounded-card bg-accent px-4 text-sm font-semibold text-accent-fg disabled:opacity-50";
const quietClass =
  "min-h-11 rounded-card border border-border px-4 text-sm text-fg disabled:opacity-50";
const dangerClass =
  "min-h-11 rounded-card border border-border px-4 text-sm text-danger disabled:opacity-50";
const codeClass =
  "block w-full min-w-0 max-w-full resize-none overflow-x-auto overscroll-x-contain whitespace-pre rounded-card border border-border bg-bg p-2 font-mono text-xs text-fg";

/** What the panel needs of the Hub client; `url` and `user` are read when present. */
export type ExternalAppsClient = Pick<
  HubClient,
  | "bridgeList"
  | "bridgeCreate"
  | "bridgeUpdate"
  | "bridgeRotateToken"
  | "bridgeRotateWebhookSecret"
  | "bridgeDelete"
  | "bridgeTestWebhook"
  | "botList"
> &
  Partial<Pick<HubClient, "url" | "user">>;

/** Where a clipboard write goes; injectable so a test can read what was copied. */
export interface ClipboardWriter {
  writeText(text: string): Promise<void>;
}

/** The one-time secrets a create or rotate handed back, with what they are for. */
export interface BridgeSetup {
  app: ExternalAppSummary;
  /** Present after create and token rotation. */
  token?: string;
  /** Present after create (when asked for) and webhook secret rotation. */
  webhookSecret?: string;
  why: "created" | "token" | "webhookSecret";
}

// ── Pure helpers (tested without a DOM) ────────────────────────────────────────

/**
 * The Hub's HTTP base from the client's WebSocket URL (`wss://hub/ws/client` →
 * `https://hub`), so the snippets point at the Hub even when the page is served elsewhere
 * (the phone app). A Hub behind a path prefix (`wss://proxy/boky/ws/client`) keeps it
 * (`https://proxy/boky`). Falls back to the page's origin.
 */
export function hubHttpOrigin(
  clientUrl: string | undefined,
  pageOrigin: string | undefined,
): string {
  if (clientUrl) {
    try {
      const url = new URL(clientUrl);
      const prefix = url.pathname.endsWith("/ws/client")
        ? url.pathname.slice(0, -"/ws/client".length)
        : "";
      if (url.protocol === "wss:" || url.protocol === "https:")
        return `https://${url.host}${prefix}`;
      if (url.protocol === "ws:" || url.protocol === "http:")
        return `http://${url.host}${prefix}`;
    } catch {
      // Not a URL: use the page's own origin below.
    }
  }
  return pageOrigin && pageOrigin !== "null" ? pageOrigin : "";
}

/** The bridge's base path on a Hub origin. */
export const bridgeBase = (origin: string) => `${origin}/api/bridge/v1`;

/**
 * A plug-and-play MCP client config: Streamable HTTP at the bridge's MCP endpoint, with the
 * bearer token as a header. The shape most MCP clients (Claude, Hermes, GrokBot) accept.
 */
export function mcpConfigSnippet(
  origin: string,
  slug: string,
  token: string,
): string {
  return JSON.stringify(
    {
      mcpServers: {
        [`bokybot-${slug}`]: {
          type: "http",
          url: `${bridgeBase(origin)}/mcp`,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );
}

/** A shell-safe single-quoted word (the token and URLs never hold a quote, but be sure). */
const sq = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * A `curl` that sends one message to a bot and waits for its reply. `bot` is the bot's id
 * (unambiguous even when two bots share a name); without one, a `<bot>` placeholder.
 */
export function curlMessageSnippet(
  origin: string,
  bot: BotId | undefined,
  token: string,
  appName: string,
): string {
  const body = JSON.stringify({ text: `Hello from ${appName}`, wait: true });
  const path = bot === undefined ? "<bot>" : encodeURIComponent(bot);
  return [
    `curl -sS -X POST ${sq(`${bridgeBase(origin)}/bots/${path}/messages`)} \\`,
    `  -H ${sq(`Authorization: Bearer ${token}`)} \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -d ${sq(body)}`,
  ].join("\n");
}

/** A `curl` that streams the app's events (replies and bot-initiated messages) over SSE. */
export function curlEventsSnippet(origin: string, token: string): string {
  return `curl -N -H ${sq(`Authorization: Bearer ${token}`)} ${sq(`${bridgeBase(origin)}/events`)}`;
}

/** One line for a webhook test's outcome. */
export function webhookTestLine(result: BridgeTestWebhookResult): string {
  const status =
    result.status !== undefined ? `HTTP ${result.status}` : undefined;
  if (result.ok)
    return `Webhook answered ${status ?? "OK"} in ${result.latencyMs} ms.`;
  const why = [status, result.error ? visible(result.error) : undefined]
    .filter(Boolean)
    .join(": ");
  return `Webhook failed${why ? ` (${why})` : ""} after ${result.latencyMs} ms.`;
}

/** The error code of a failed call, so a step-up is answered differently from a conflict. */
const codeOf = (e: unknown) =>
  typeof (e as { code?: unknown })?.code === "number"
    ? (e as { code: number }).code
    : undefined;

const messageOf = (e: unknown, fallback: string) =>
  e instanceof Error && e.message ? visible(e.message) : fallback;

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x) => b.includes(x));

/** The webhook URL's host, for a row that has no room for the whole address. */
const hostOf = (raw: string) => {
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
};

// ── The panel ──────────────────────────────────────────────────────────────────

type FormState = { mode: "create" } | { mode: "edit"; id: ExternalAppId };

/** The row actions that ask before they act. */
type Confirm = "delete" | "token" | "secret";

/** Why a create or rotate button waits: one secret on screen at a time. */
const SETUP_OPEN =
  "Close the Quick setup card first, once its secrets are saved.";

type Pending = {
  /** Why the Hub asks, shown in the dialog. */
  reason: string;
  /** The call to make again once the person has confirmed it's them. */
  retry: () => Promise<void>;
};

export function ExternalAppsPanel({
  client,
  api,
  totp,
  initialApps,
  initialBots,
  initialSetup,
  origin,
  clipboard,
  clock = Date.now,
}: {
  client: ExternalAppsClient;
  api: AuthApi;
  /** Whether the user has TOTP on, for the re-auth prompt. */
  totp: boolean;
  /** A static render (proof or a test) starts with these instead of asking the Hub. */
  initialApps?: readonly ExternalAppSummary[];
  initialBots?: readonly Bot[];
  /** A static render shows this Quick setup card. */
  initialSetup?: BridgeSetup;
  /** The Hub origin the snippets use; derived from the client's URL when absent. */
  origin?: string;
  /** Injectable: a test reads what was copied. */
  clipboard?: ClipboardWriter;
  clock?: () => number;
}) {
  const [apps, setApps] = useState<ExternalAppSummary[] | undefined>(
    initialApps ? [...initialApps] : undefined,
  );
  const [bots, setBots] = useState<readonly Bot[] | undefined>(initialBots);
  const [botsError, setBotsError] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [form, setForm] = useState<FormState | null>(null);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [setup, setSetup] = useState<BridgeSetup | undefined>(initialSetup);
  const [tests, setTests] = useState<
    Partial<Record<ExternalAppId, BridgeTestWebhookResult>>
  >({});
  const [confirming, setConfirming] = useState<{
    id: ExternalAppId;
    what: Confirm;
  }>();
  const [pending, setPending] = useState<Pending>();

  const hubOrigin =
    origin ??
    hubHttpOrigin(
      client.url,
      typeof window === "undefined" ? undefined : window.location.origin,
    );

  const load = useCallback(async () => {
    try {
      const r = await client.bridgeList();
      setApps(r.apps);
      setLoadError(undefined);
    } catch (e) {
      setLoadError(messageOf(e, "The external apps couldn't be read."));
    }
  }, [client]);

  useEffect(() => {
    if (!initialApps) void load();
  }, [initialApps, load]);

  useEffect(() => {
    if (initialBots) return;
    let live = true;
    client.botList().then(
      (r) => {
        if (!live) return;
        // The Hub links only the caller's own live bots: a shared bot someone else owns
        // can't be picked, so it isn't offered.
        const me = client.user?.id;
        setBots(
          r.bots.filter(
            (b) =>
              b.archivedAt === undefined &&
              (me === undefined || b.userId === me),
          ),
        );
      },
      () => {
        if (live) setBotsError(true);
      },
    );
    return () => {
      live = false;
    };
  }, [client, initialBots]);

  const put = (app: ExternalAppSummary) => {
    // A webhook test speaks of the URL it reached; a new or removed URL makes it stale.
    const before = apps?.find((x) => x.id === app.id);
    if (before && before.webhookUrl !== app.webhookUrl)
      setTests((t) => {
        const { [app.id]: _gone, ...rest } = t;
        return rest;
      });
    setApps((xs) => {
      const list = xs ?? [];
      return list.some((x) => x.id === app.id)
        ? list.map((x) => (x.id === app.id ? app : x))
        : [...list, app];
    });
  };

  /**
   * Runs one call; a `ReauthRequired` parks it behind the sign-in dialog and runs it once
   * more after. Any other failure is said in the panel; a NotFound reloads the list.
   */
  const run = async (
    key: string,
    reason: string,
    call: () => Promise<void>,
    fallback: string,
    retried = false,
  ): Promise<void> => {
    setBusy(key);
    setError(undefined);
    setNotice(undefined);
    try {
      await call();
    } catch (e) {
      const code = codeOf(e);
      if (code === ErrorCode.ReauthRequired && !retried) {
        setPending({
          reason,
          retry: () => run(key, reason, call, fallback, true),
        });
        return;
      }
      if (code === ErrorCode.ReauthRequired) {
        setError("The Hub still asks you to confirm it's you. Try again.");
        return;
      }
      setError(messageOf(e, fallback));
      if (code === ErrorCode.NotFound) await load();
    } finally {
      setBusy(undefined);
    }
  };

  const botName = (id: BotId) => bots?.find((b) => b.id === id)?.name;

  const submit = async (draft: AppDraft) => {
    if (form?.mode === "edit") {
      const before = apps?.find((a) => a.id === form.id);
      if (!before) return;
      const change: Parameters<ExternalAppsClient["bridgeUpdate"]>[0] = {
        id: before.id,
      };
      if (draft.name !== before.name) change.name = draft.name;
      if (!sameSet(draft.botIds, before.botIds)) change.botIds = draft.botIds;
      if ((draft.webhookUrl ?? null) !== before.webhookUrl)
        change.webhookUrl = draft.webhookUrl;
      if (draft.allowPrivateWebhook !== before.allowPrivateWebhook)
        change.allowPrivateWebhook = draft.allowPrivateWebhook;
      if (Object.keys(change).length === 1) {
        setForm(null);
        return;
      }
      await run(
        `edit:${before.id}`,
        "Changing which bots an app can reach, or where its webhook sends, widens access, so the Hub asks again.",
        async () => {
          const r = await client.bridgeUpdate(change);
          put(r.app);
          setForm(null);
          setNotice(`Saved ${visible(r.app.name)}.`);
        },
        `${visible(before.name)} couldn't be saved.`,
      );
      return;
    }
    await run(
      "create",
      "An external app gets lasting access to your bots, so the Hub asks again.",
      async () => {
        const r = await client.bridgeCreate({
          name: draft.name,
          botIds: draft.botIds,
          ...(draft.webhookUrl ? { webhookUrl: draft.webhookUrl } : {}),
          ...(draft.webhookUrl && draft.generateWebhookSecret
            ? { generateWebhookSecret: true }
            : {}),
          ...(draft.allowPrivateWebhook ? { allowPrivateWebhook: true } : {}),
        });
        put(r.app);
        setForm(null);
        setSetup({
          app: r.app,
          token: r.token,
          ...(r.webhookSecret ? { webhookSecret: r.webhookSecret } : {}),
          why: "created",
        });
      },
      "The app couldn't be created.",
    );
  };

  const toggle = (app: ExternalAppSummary) =>
    run(
      `toggle:${app.id}`,
      app.enabled
        ? "Turning an external app off changes its access, so the Hub asks again."
        : "Turning an external app on gives it access to your bots again, so the Hub asks again.",
      async () => {
        const r = await client.bridgeUpdate({
          id: app.id,
          enabled: !app.enabled,
        });
        put(r.app);
        setNotice(
          r.app.enabled
            ? `${visible(r.app.name)} is active.`
            : `${visible(r.app.name)} is turned off: its token is refused until you turn it back on.`,
        );
      },
      `${visible(app.name)} couldn't be changed.`,
    );

  const rotateToken = (app: ExternalAppSummary) =>
    run(
      `token:${app.id}`,
      "A new token is lasting access to your bots, so the Hub asks again.",
      async () => {
        const r = await client.bridgeRotateToken(app.id);
        put(r.app);
        setConfirming(undefined);
        setSetup({ app: r.app, token: r.token, why: "token" });
      },
      `A new token for ${visible(app.name)} couldn't be made.`,
    );

  const rotateSecret = (app: ExternalAppSummary) =>
    run(
      `secret:${app.id}`,
      "A new signing secret changes how your bots' messages are signed, so the Hub asks again.",
      async () => {
        const r = await client.bridgeRotateWebhookSecret(app.id);
        put(r.app);
        setConfirming(undefined);
        setSetup({
          app: r.app,
          webhookSecret: r.webhookSecret,
          why: "webhookSecret",
        });
      },
      `A new signing secret for ${visible(app.name)} couldn't be made.`,
    );

  const remove = (app: ExternalAppSummary) =>
    run(
      `delete:${app.id}`,
      "Deleting an external app needs you to confirm it's you.",
      async () => {
        await client.bridgeDelete(app.id);
        setApps((xs) => xs?.filter((x) => x.id !== app.id));
        setConfirming(undefined);
        if (setup?.app.id === app.id) setSetup(undefined);
        setNotice(
          `Deleted ${visible(app.name)}. Its threads stay in your chats.`,
        );
      },
      `${visible(app.name)} couldn't be deleted.`,
    );

  const testWebhook = (app: ExternalAppSummary) =>
    run(
      `test:${app.id}`,
      "Testing a webhook needs you to confirm it's you.",
      async () => {
        const r = await client.bridgeTestWebhook(app.id);
        setTests((t) => ({ ...t, [app.id]: r }));
      },
      `The webhook of ${visible(app.name)} couldn't be tested.`,
    );

  const editing =
    form?.mode === "edit" ? apps?.find((a) => a.id === form.id) : undefined;

  return (
    <section
      aria-label="External bot apps"
      className="flex min-w-0 flex-col gap-3"
    >
      <h2 className="text-base font-semibold">External bot apps</h2>
      <p className="text-xs text-muted">
        Let another bot or program (Hermes, GrokBot, a script, any MCP client)
        talk to the bots you pick. Each app gets its own token and its own chat
        thread with each bot, marked <strong>Bridge</strong> in your chats, so
        you can watch or step in.
      </p>

      {setup ? (
        <QuickSetup
          setup={setup}
          origin={hubOrigin}
          firstBot={setup.app.botIds[0]}
          firstBotName={
            setup.app.botIds[0] !== undefined
              ? botName(setup.app.botIds[0])
              : undefined
          }
          {...(clipboard ? { clipboard } : {})}
          onClose={() => setSetup(undefined)}
        />
      ) : null}

      {error !== undefined ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {notice !== undefined ? (
        <p role="status" className="text-sm text-fg">
          {notice}
        </p>
      ) : null}

      {apps === undefined ? (
        loadError !== undefined ? (
          <p role="alert" className="text-sm text-danger">
            {loadError}
          </p>
        ) : (
          <p className="text-sm text-muted">Reading external apps…</p>
        )
      ) : (
        <>
          {apps.length === 0 && form === null ? (
            <p className="text-sm text-muted">
              No external apps yet. Add one to give it a token for your bots.
            </p>
          ) : null}
          <ul className="flex min-w-0 flex-col gap-3">
            {apps.map((app) =>
              editing?.id === app.id ? (
                <li key={app.id}>
                  <AppForm
                    mode="edit"
                    app={app}
                    bots={bots}
                    botsError={botsError}
                    busy={busy === `edit:${app.id}`}
                    onSubmit={(d) => void submit(d)}
                    onCancel={() => {
                      setForm(null);
                      setError(undefined);
                    }}
                  />
                </li>
              ) : (
                <li key={app.id}>
                  <AppCard
                    app={app}
                    botName={botName}
                    busy={busy}
                    now={clock()}
                    test={tests[app.id]}
                    setupOpen={setup !== undefined}
                    confirming={
                      confirming?.id === app.id ? confirming.what : undefined
                    }
                    onEdit={() => {
                      setForm({ mode: "edit", id: app.id });
                      setError(undefined);
                      setNotice(undefined);
                    }}
                    onToggle={() => void toggle(app)}
                    onTest={() => void testWebhook(app)}
                    onAskToken={() =>
                      setConfirming({ id: app.id, what: "token" })
                    }
                    onRotateToken={() => void rotateToken(app)}
                    onAskSecret={() =>
                      setConfirming({ id: app.id, what: "secret" })
                    }
                    onRotateSecret={() => void rotateSecret(app)}
                    onAskDelete={() =>
                      setConfirming({ id: app.id, what: "delete" })
                    }
                    onDelete={() => void remove(app)}
                    onKeep={() => setConfirming(undefined)}
                  />
                </li>
              ),
            )}
          </ul>
          {form?.mode === "create" ? (
            <AppForm
              mode="create"
              bots={bots}
              botsError={botsError}
              busy={busy === "create"}
              onSubmit={(d) => void submit(d)}
              onCancel={() => {
                setForm(null);
                setError(undefined);
              }}
            />
          ) : (
            <button
              type="button"
              className={`${primaryClass} self-start`}
              disabled={busy !== undefined || setup !== undefined}
              title={setup !== undefined ? SETUP_OPEN : undefined}
              onClick={() => {
                setForm({ mode: "create" });
                setError(undefined);
                setNotice(undefined);
              }}
            >
              Add external app
            </button>
          )}
        </>
      )}

      {pending ? (
        <Reauth
          api={api}
          totp={totp}
          reason={pending.reason}
          onDone={async (ok) => {
            const parked = pending;
            setPending(undefined);
            if (!ok) {
              setError("That change needs you to confirm it's you.");
              return;
            }
            await parked.retry();
          }}
        />
      ) : null}
    </section>
  );
}

// ── One app's card ─────────────────────────────────────────────────────────────

function AppCard({
  app,
  botName,
  busy,
  now,
  test,
  setupOpen,
  confirming,
  onEdit,
  onToggle,
  onTest,
  onAskToken,
  onRotateToken,
  onAskSecret,
  onRotateSecret,
  onAskDelete,
  onDelete,
  onKeep,
}: {
  app: ExternalAppSummary;
  botName: (id: BotId) => string | undefined;
  busy: string | undefined;
  now: number;
  test: BridgeTestWebhookResult | undefined;
  /** A Quick setup card is on screen: no new secret may replace it yet. */
  setupOpen: boolean;
  confirming: Confirm | undefined;
  onEdit: () => void;
  onToggle: () => void;
  onTest: () => void;
  onAskToken: () => void;
  onRotateToken: () => void;
  onAskSecret: () => void;
  onRotateSecret: () => void;
  onAskDelete: () => void;
  onDelete: () => void;
  onKeep: () => void;
}) {
  const name = visible(app.name);
  const anyBusy = busy !== undefined;
  return (
    <article
      aria-label={name}
      className={`flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-4 ${app.enabled ? "" : "opacity-80"}`}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="truncate text-sm font-semibold" dir="auto">
              {name}
            </h3>
            <span
              className={`rounded-full border px-2 py-px text-[11px] font-medium ${app.enabled ? "border-ok text-ok" : "border-border text-muted"}`}
            >
              {app.enabled ? "Active" : "Disabled"}
            </span>
            {app.pendingOutboxCount > 0 ? (
              <span className="rounded-full border border-border bg-surface-2 px-2 py-px text-[11px] text-fg">
                {app.pendingOutboxCount} waiting
              </span>
            ) : null}
          </div>
          <p className="font-mono text-xs text-muted">{app.slug}</p>
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm text-fg">
          <input
            type="checkbox"
            role="switch"
            aria-label={`${name} active`}
            aria-checked={app.enabled}
            checked={app.enabled}
            disabled={anyBusy}
            onChange={onToggle}
            className="size-5 accent-[var(--accent)]"
          />
          {busy === `toggle:${app.id}` ? "Saving…" : "Active"}
        </label>
      </div>

      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs text-muted">Can talk to</span>
        {app.botIds.length > 0 ? (
          <ul
            aria-label={`Bots ${name} can talk to`}
            className="flex flex-wrap gap-1"
          >
            {app.botIds.map((id) => (
              <li
                key={id}
                className="rounded-full border border-border bg-bg px-2 py-0.5 text-xs text-fg"
              >
                {visible(botName(id) ?? "Unknown bot")}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted">
            No bots yet: edit the app to pick some.
          </p>
        )}
      </div>

      <dl className="grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted">Token</dt>
        <dd className="min-w-0 truncate font-mono text-fg">
          {app.tokenPrefix}…
        </dd>
        <dt className="text-muted">Webhook</dt>
        <dd className="min-w-0 break-all text-fg">
          {app.webhookUrl ? (
            <>
              <span title={app.webhookUrl}>{hostOf(app.webhookUrl)}</span>
              <span className="text-muted">
                {app.hasWebhookSecret ? " · signed" : " · unsigned"}
                {app.allowPrivateWebhook ? " · local allowed" : ""}
              </span>
            </>
          ) : (
            <span className="text-muted">
              None (reads by SSE, inbox or MCP)
            </span>
          )}
        </dd>
        <dt className="text-muted">Last seen</dt>
        <dd className="text-fg">
          {app.lastSeenAt === null
            ? "Never"
            : relativeActivity(app.lastSeenAt, now)}
        </dd>
      </dl>

      {test ? (
        <p
          role="status"
          className={`text-xs ${test.ok ? "text-ok" : "text-danger"}`}
        >
          {webhookTestLine(test)}
        </p>
      ) : null}

      {confirming === "delete" ? (
        <div className="flex flex-col gap-2 rounded-card border border-border bg-bg p-3">
          <p className="text-sm text-fg">
            Delete {name}? Its token stops working and its waiting messages are
            dropped. The chat threads stay.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={dangerClass}
              disabled={anyBusy}
              onClick={onDelete}
            >
              {busy === `delete:${app.id}` ? "Deleting…" : "Yes, delete"}
            </button>
            <button
              type="button"
              className={quietClass}
              disabled={anyBusy}
              onClick={onKeep}
            >
              Keep it
            </button>
          </div>
        </div>
      ) : confirming === "token" ? (
        <div className="flex flex-col gap-2 rounded-card border border-border bg-bg p-3">
          <p className="text-sm text-fg">
            Make a new token for {name}? The old one stops working at once, so
            the app needs the new one.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={primaryClass}
              disabled={anyBusy}
              onClick={onRotateToken}
            >
              {busy === `token:${app.id}` ? "Making…" : "Yes, new token"}
            </button>
            <button
              type="button"
              className={quietClass}
              disabled={anyBusy}
              onClick={onKeep}
            >
              Keep the old one
            </button>
          </div>
        </div>
      ) : confirming === "secret" ? (
        <div className="flex flex-col gap-2 rounded-card border border-border bg-bg p-3">
          <p className="text-sm text-fg">
            Make a new signing secret for {name}? Webhooks are signed with the
            new one at once, so the app must check with it.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={primaryClass}
              disabled={anyBusy}
              onClick={onRotateSecret}
            >
              {busy === `secret:${app.id}` ? "Making…" : "Yes, new secret"}
            </button>
            <button
              type="button"
              className={quietClass}
              disabled={anyBusy}
              onClick={onKeep}
            >
              Keep the old one
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={quietClass}
            aria-label={`Edit ${name}`}
            disabled={anyBusy}
            onClick={onEdit}
          >
            Edit
          </button>
          {app.webhookUrl ? (
            <button
              type="button"
              className={quietClass}
              aria-label={`Test webhook of ${name}`}
              disabled={anyBusy}
              onClick={onTest}
            >
              {busy === `test:${app.id}` ? "Testing…" : "Test webhook"}
            </button>
          ) : null}
          <button
            type="button"
            className={quietClass}
            aria-label={`Rotate token of ${name}`}
            disabled={anyBusy || setupOpen}
            title={setupOpen ? SETUP_OPEN : undefined}
            onClick={onAskToken}
          >
            Rotate token
          </button>
          {app.webhookUrl ? (
            <button
              type="button"
              className={quietClass}
              aria-label={`Rotate webhook secret of ${name}`}
              disabled={anyBusy || setupOpen}
              title={setupOpen ? SETUP_OPEN : undefined}
              onClick={onAskSecret}
            >
              Rotate secret
            </button>
          ) : null}
          <button
            type="button"
            className={dangerClass}
            aria-label={`Delete ${name}`}
            disabled={anyBusy}
            onClick={onAskDelete}
          >
            Delete
          </button>
        </div>
      )}
    </article>
  );
}

// ── Create / edit form ─────────────────────────────────────────────────────────

interface AppDraft {
  name: string;
  botIds: BotId[];
  webhookUrl: string | null;
  allowPrivateWebhook: boolean;
  generateWebhookSecret: boolean;
}

function AppForm({
  mode,
  app,
  bots,
  botsError,
  busy,
  onSubmit,
  onCancel,
}: {
  mode: "create" | "edit";
  app?: ExternalAppSummary;
  bots: readonly Bot[] | undefined;
  /** The bot list couldn't be read: the allowlist is left as it is. */
  botsError: boolean;
  busy: boolean;
  onSubmit: (draft: AppDraft) => void;
  onCancel: () => void;
}) {
  const ids = useId();
  const [name, setName] = useState(app?.name ?? "");
  const [botIds, setBotIds] = useState<BotId[]>(app ? [...app.botIds] : []);
  const [webhookUrl, setWebhookUrl] = useState(app?.webhookUrl ?? "");
  const [allowPrivate, setAllowPrivate] = useState(
    app?.allowPrivateWebhook ?? false,
  );
  // Checked by default once a webhook URL is typed, until the person decides.
  const [secretChoice, setSecretChoice] = useState<boolean>();
  const [problem, setProblem] = useState<string>();
  const hasUrl = webhookUrl.trim() !== "";
  const generateSecret = secretChoice ?? hasUrl;
  // A linked bot that is no longer offered (archived, or no longer the user's) can't be
  // linked again: the Hub would refuse the whole save. It is dropped on save, and said so.
  const known = bots !== undefined && !botsError;
  const gone = known
    ? botIds.filter((id) => !bots.some((b) => b.id === id))
    : [];

  const save = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "") {
      setProblem("Give the app a name, such as Hermes.");
      return;
    }
    let url: string | null = null;
    if (hasUrl) {
      const parsed = BridgeWebhookUrl.safeParse(webhookUrl);
      if (!parsed.success) {
        setProblem(
          "The webhook URL must start with http:// or https:// and have no user or password in it.",
        );
        return;
      }
      url = parsed.data;
    }
    setProblem(undefined);
    onSubmit({
      name: trimmed,
      botIds: known ? botIds.filter((id) => !gone.includes(id)) : botIds,
      webhookUrl: url,
      allowPrivateWebhook: hasUrl ? allowPrivate : false,
      generateWebhookSecret: hasUrl && generateSecret,
    });
  };

  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    formRef.current?.scrollIntoView?.({ block: "nearest" });
  }, []);

  const title = mode === "create" ? "New external app" : `Edit ${app?.name}`;
  return (
    <form
      ref={formRef}
      aria-label={visible(title)}
      onSubmit={save}
      className="flex min-w-0 flex-col gap-4 rounded-card border border-border bg-surface p-4"
    >
      <h3 className="text-sm font-semibold">{visible(title)}</h3>
      <label className={labelClass}>
        App name
        <input
          className={inputClass}
          value={name}
          maxLength={200}
          placeholder="Hermes"
          autoComplete="off"
          onChange={(e) => setName(e.target.value)}
        />
      </label>

      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="text-sm text-fg">Which bots can it talk to?</legend>
        <p className="text-xs text-muted">
          Only the bots you check. Any other bot is invisible to the app.
        </p>
        {botsError ? (
          <p role="alert" className="text-xs text-danger">
            Your bots couldn't be read, so the bots it can talk to stay as they
            are. Reopen Settings to try again.
          </p>
        ) : bots === undefined ? (
          <p className="text-xs text-muted">Reading your bots…</p>
        ) : bots.length === 0 ? (
          <p className="text-xs text-muted">
            You have no bots of your own yet.
          </p>
        ) : (
          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            {bots.map((b) => {
              const checked = botIds.includes(b.id);
              return (
                <label
                  key={b.id}
                  className={`flex min-h-11 min-w-0 items-center gap-3 rounded-card border px-3 py-2 text-sm ${checked ? "border-accent bg-bg" : "border-border"}`}
                >
                  <input
                    type="checkbox"
                    className="size-5 shrink-0 accent-[var(--accent)]"
                    checked={checked}
                    disabled={!checked && botIds.length >= BRIDGE_MAX_BOTS}
                    onChange={(e) =>
                      setBotIds((xs) =>
                        e.target.checked
                          ? [...xs, b.id]
                          : xs.filter((x) => x !== b.id),
                      )
                    }
                  />
                  <span className="min-w-0 truncate" dir="auto">
                    {visible(b.name)}
                  </span>
                </label>
              );
            })}
          </div>
        )}
        {gone.length > 0 ? (
          <p role="note" className="text-xs text-muted">
            {gone.length === 1
              ? "1 linked bot was archived or is no longer yours. It is unlinked when you save."
              : `${gone.length} linked bots were archived or are no longer yours. They are unlinked when you save.`}
          </p>
        ) : null}
      </fieldset>

      <div className="flex min-w-0 flex-col gap-2">
        <label className={labelClass} htmlFor={`${ids}-hook`}>
          Outbound webhook URL (optional)
        </label>
        <input
          id={`${ids}-hook`}
          className={inputClass}
          type="url"
          inputMode="url"
          value={webhookUrl}
          placeholder="https://hermes.example.com/bokybot"
          autoComplete="off"
          aria-describedby={`${ids}-hook-help`}
          onChange={(e) => setWebhookUrl(e.target.value)}
        />
        <p id={`${ids}-hook-help`} className="text-xs text-muted">
          Where your bots' replies and messages are POSTed as they happen. Leave
          it empty if the app can't be reached (behind a router or NAT): it can
          stream events over SSE, read its inbox, or use MCP instead.
        </p>
        {hasUrl ? (
          <>
            <label className="flex min-h-11 items-center gap-3 text-sm text-fg">
              <input
                type="checkbox"
                className="size-5 shrink-0 accent-[var(--accent)]"
                checked={allowPrivate}
                onChange={(e) => setAllowPrivate(e.target.checked)}
              />
              Allow local / Tailscale webhook URL
            </label>
            <p className="-mt-2 text-xs text-muted">
              Lets the URL point at your own network (192.168…, 10…, Tailscale
              100.x, localhost). Leave off for an app on the internet.
            </p>
            {mode === "create" ? (
              <label className="flex min-h-11 items-center gap-3 text-sm text-fg">
                <input
                  type="checkbox"
                  className="size-5 shrink-0 accent-[var(--accent)]"
                  checked={generateSecret}
                  onChange={(e) => setSecretChoice(e.target.checked)}
                />
                Sign webhooks with a secret (HMAC-SHA256)
              </label>
            ) : app && !app.hasWebhookSecret ? (
              <p role="note" className="text-xs text-muted">
                Webhooks to this app are unsigned. After saving, use Rotate
                secret on its card to sign them.
              </p>
            ) : null}
          </>
        ) : null}
      </div>

      {problem !== undefined ? (
        <p role="alert" className="text-sm text-danger">
          {problem}
        </p>
      ) : null}
      <div className="sticky bottom-0 z-10 -mx-4 flex flex-wrap gap-2 border-t border-border bg-surface px-4 py-3 md:bg-surface/95 md:backdrop-blur">
        <button type="submit" className={primaryClass} disabled={busy}>
          {busy
            ? mode === "create"
              ? "Creating…"
              : "Saving…"
            : mode === "create"
              ? "Create app"
              : "Save"}
        </button>
        <button
          type="button"
          className={quietClass}
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

// ── The one-time Quick setup card ──────────────────────────────────────────────

function QuickSetup({
  setup,
  origin,
  firstBot,
  firstBotName,
  clipboard,
  onClose,
}: {
  setup: BridgeSetup;
  origin: string;
  /** The first allow-listed bot's id, which the curl test addresses. */
  firstBot: BotId | undefined;
  firstBotName: string | undefined;
  clipboard?: ClipboardWriter;
  onClose: () => void;
}) {
  const name = visible(setup.app.name);
  const heading =
    setup.why === "created"
      ? `${name} is ready`
      : setup.why === "token"
        ? `New token for ${name}`
        : `New signing secret for ${name}`;
  return (
    <section
      aria-label={`Quick setup for ${name}`}
      className="flex min-w-0 flex-col gap-3 rounded-card border-2 border-accent bg-surface p-4"
    >
      <h3 className="text-sm font-semibold">{heading}</h3>
      <p role="note" className="text-sm text-danger">
        Shown once. Copy it now: BokyBot keeps only a fingerprint and can't show
        it again. If it's lost, rotate it.
      </p>
      {setup.token ? (
        <>
          <CopyField
            label="Bearer token"
            value={setup.token}
            {...(clipboard ? { clipboard } : {})}
          />
          <CopyField
            label="MCP config"
            hint="Paste into Hermes, GrokBot, Claude or any MCP client's server config."
            value={mcpConfigSnippet(origin, setup.app.slug, setup.token)}
            block
            {...(clipboard ? { clipboard } : {})}
          />
          <CopyField
            label="HTTP quick test"
            hint={
              firstBot
                ? `Sends one message to ${visible(firstBotName ?? "the first bot")} and waits for the reply.`
                : "Replace <bot> with the id or name of one of the app's bots."
            }
            value={curlMessageSnippet(
              origin,
              firstBot,
              setup.token,
              setup.app.name,
            )}
            block
            {...(clipboard ? { clipboard } : {})}
          />
          <CopyField
            label="SSE events"
            hint={`Live replies and bot messages stream from ${bridgeBase(origin)}/events.`}
            value={curlEventsSnippet(origin, setup.token)}
            block
            {...(clipboard ? { clipboard } : {})}
          />
        </>
      ) : null}
      {setup.webhookSecret ? (
        <CopyField
          label="Webhook signing secret"
          hint="Verify X-BokyBot-Signature: sha256= HMAC of “timestamp.body” with this secret."
          value={setup.webhookSecret}
          {...(clipboard ? { clipboard } : {})}
        />
      ) : null}
      <button
        type="button"
        className={`${primaryClass} self-start`}
        onClick={onClose}
      >
        Done, I've saved it
      </button>
    </section>
  );
}

function CopyField({
  label,
  hint,
  value,
  block = false,
  clipboard,
}: {
  label: string;
  hint?: string;
  value: string;
  block?: boolean;
  clipboard?: ClipboardWriter;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    const target =
      clipboard ??
      (typeof navigator !== "undefined" ? navigator.clipboard : undefined);
    if (!target) {
      setState("failed");
      return;
    }
    try {
      await target.writeText(value);
      setState("copied");
    } catch {
      setState("failed");
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 text-sm font-medium text-fg">{label}</span>
        <button
          type="button"
          className="min-h-11 shrink-0 rounded-card border border-border px-3 text-sm text-fg"
          aria-label={`Copy ${label.toLowerCase()}`}
          onClick={() => void copy()}
        >
          {state === "copied" ? "Copied" : "Copy"}
        </button>
      </div>
      {block ? (
        <textarea
          readOnly
          aria-label={label}
          value={value}
          rows={Math.min(12, value.split("\n").length)}
          spellCheck={false}
          onFocus={(e) => e.currentTarget.select()}
          className={codeClass}
        />
      ) : (
        <input
          readOnly
          aria-label={label}
          value={value}
          onFocus={(e) => e.currentTarget.select()}
          className={`${inputClass} font-mono text-xs`}
        />
      )}
      {hint ? <p className="text-xs text-muted">{hint}</p> : null}
      {state === "failed" ? (
        <p role="alert" className="text-xs text-danger">
          Couldn't copy: this browser didn't allow it. Select the text and copy
          it by hand.
        </p>
      ) : null}
    </div>
  );
}
