import type { Database } from "bun:sqlite";
import {
  type BotId,
  type ClientToHub,
  type ConnectorCatalogueEntry,
  type ConnectorConnectParams,
  type ConnectorKind,
  ConnectorView,
  ErrorCode,
  newId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { PinnedFetch } from "../net/egress.ts";
import type { Lookup } from "../providers/hosts.ts";
import { scrubValues } from "../secrets/redact.ts";
import type { VaultItems } from "../vault-items/index.ts";
import {
  type CalendarReader,
  createCalendarReader,
  normalizeFeedUrl,
} from "./calendar.ts";
import {
  advanceEmail,
  inferEmail,
  type MxResolver,
  splitAddress,
} from "./infer.ts";
import {
  connectorCatalogue,
  type EmailSettings,
  EmailSettings as EmailSettingsSchema,
  presetForDomain,
} from "./settings.ts";
import { compactObj, resolveVaultSecret, rpcError } from "./shared.ts";
import {
  EmailTransportError,
  type EmailTransportFactory,
  imapTransportFactory,
} from "./transport.ts";

interface ConnectorRow {
  id: string;
  user_id: string;
  kind: ConnectorKind;
  account: string;
  label: string;
  config: string;
  vault_ref: string;
  status: "connected" | "error";
  last_error: string | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

export interface ServiceEmail {
  connector: ConnectorView;
  settings: EmailSettings;
  password: string;
}
export interface ServiceCalendar {
  connector: ConnectorView;
  url: string;
}
export interface ConnectorsOptions {
  db: Database;
  items: Pick<
    VaultItems,
    "add" | "removeOwned" | "resolveForBot" | "resolveForOwner"
  >;
  logger: Logger;
  now?: () => number;
  transport?: EmailTransportFactory;
  calendar?: CalendarReader;
  lookup?: Lookup;
  fetch?: PinnedFetch;
  mx?: MxResolver;
  ispdbBase?: string;
  onChange?: () => void;
}
export interface Connectors {
  list(userId: UserId): ConnectorView[];
  catalogue(): ConnectorCatalogueEntry[];
  connect(
    userId: UserId,
    params: ConnectorConnectParams,
  ): Promise<ConnectorView>;
  disconnect(userId: UserId, id: string): boolean;
  test(userId: UserId, id: string): Promise<ConnectorView>;
  has(userId: UserId, kind: ConnectorKind): boolean;
  emailFor(
    userId: UserId,
    bot: { id: BotId; userId: UserId },
  ): ServiceEmail | { error: string };
  calendarFor(
    userId: UserId,
    bot: { id: BotId; userId: UserId },
  ): ServiceCalendar | { error: string };
  markUsed(userId: UserId, id: string): void;
  handler: { client: PeerHandler<typeof ClientToHub, ClientConnection> };
}

const DAY_MS = 86_400_000;
const MISSING_SECRET_MSG =
  "the saved password is missing; connect the account again";

export function connectorsRepo(db: Database) {
  const qList = db.query<ConnectorRow, [string]>(
    "SELECT * FROM connector_connections WHERE user_id = ? ORDER BY created_at DESC",
  );
  const qGet = db.query<ConnectorRow, [string, string]>(
    "SELECT * FROM connector_connections WHERE user_id = ? AND id = ?",
  );
  const qByKind = db.query<ConnectorRow, [string, string]>(
    "SELECT * FROM connector_connections WHERE user_id = ? AND kind = ?",
  );
  const qInsert = db.query(
    "INSERT INTO connector_connections (id, user_id, kind, account, label, config, vault_ref, status, last_error, created_at, updated_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const qUpdate = db.query(
    "UPDATE connector_connections SET account = ?, label = ?, config = ?, vault_ref = ?, status = ?, last_error = ?, updated_at = ? WHERE user_id = ? AND id = ?",
  );
  const qTouch = db.query(
    "UPDATE connector_connections SET last_used_at = ? WHERE user_id = ? AND id = ?",
  );
  const qRemove = db.query(
    "DELETE FROM connector_connections WHERE user_id = ? AND id = ?",
  );
  return {
    list: (userId: UserId) => qList.all(userId),
    get: (userId: UserId, id: string) => qGet.get(userId, id) ?? null,
    byKind: (userId: UserId, kind: ConnectorKind) =>
      qByKind.get(userId, kind) ?? null,
    insert: (v: ConnectorRow) =>
      void qInsert.run(
        v.id,
        v.user_id,
        v.kind,
        v.account,
        v.label,
        v.config,
        v.vault_ref,
        v.status,
        v.last_error,
        v.created_at,
        v.updated_at,
        v.last_used_at,
      ),
    update: (v: ConnectorRow) =>
      qUpdate.run(
        v.account,
        v.label,
        v.config,
        v.vault_ref,
        v.status,
        v.last_error,
        v.updated_at,
        v.user_id,
        v.id,
      ).changes > 0,
    touchUse: (userId: UserId, id: string, at: number) =>
      void qTouch.run(at, userId, id),
    remove: (userId: UserId, id: string) => qRemove.run(userId, id).changes > 0,
  };
}

function view(row: ConnectorRow): ConnectorView {
  let detail: string | undefined;
  try {
    const c = JSON.parse(row.config) as {
      imap?: { host?: unknown };
      smtp?: { host?: unknown };
      host?: unknown;
    } | null;
    if (c && typeof c === "object") {
      if (
        row.kind === "email" &&
        typeof c.imap?.host === "string" &&
        typeof c.smtp?.host === "string"
      ) {
        detail = `${c.imap.host} · ${c.smtp.host}`;
      } else if (row.kind === "calendar" && typeof c.host === "string") {
        detail = c.host;
      }
    }
  } catch {
    // Unreadable config still lists without detail.
  }
  return ConnectorView.parse(
    compactObj({
      id: row.id,
      kind: row.kind,
      account: row.account,
      label: row.label,
      status: row.status,
      detail,
      lastError: row.last_error ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastUsedAt: row.last_used_at ?? undefined,
    }),
  );
}

export function createConnectors(options: ConnectorsOptions): Connectors {
  const repo = connectorsRepo(options.db);
  const now = options.now ?? Date.now;
  const transport = options.transport ?? imapTransportFactory;
  const calendar =
    options.calendar ??
    createCalendarReader(
      compactObj({ lookup: options.lookup, fetch: options.fetch, now }),
    );

  const verifyEmail = async (
    settings: EmailSettings,
    password: string,
    who: string,
  ): Promise<string | null> => {
    const release = options.logger.addSecret(password);
    const email = transport(settings, password);
    try {
      await email.verify();
      return null;
    } catch (error) {
      const msg =
        error instanceof EmailTransportError && error.kind === "auth"
          ? `${who} refused the app password. Check that it is an app password, not your normal password.`
          : error instanceof EmailTransportError
            ? error.message
            : "the mail server could not be reached";
      return scrubValues(options.logger, msg, password);
    } finally {
      await email.close();
      release();
    }
  };

  const save = (
    userId: UserId,
    v: {
      kind: ConnectorKind;
      account: string;
      label: string;
      config: string;
      vaultRef: string;
    },
  ): ConnectorView => {
    const at = now();
    const existing = repo.byKind(userId, v.kind);
    const row: ConnectorRow = {
      id: existing?.id ?? newId("connector"),
      user_id: userId,
      kind: v.kind,
      account: v.account.slice(0, 320),
      label: v.label.slice(0, 128),
      config: v.config,
      vault_ref: v.vaultRef,
      status: "connected",
      last_error: null,
      created_at: existing?.created_at ?? at,
      updated_at: at,
      last_used_at: existing?.last_used_at ?? null,
    };
    try {
      if (existing) {
        if (!repo.update(row)) throw new Error("update_failed");
        options.items.removeOwned(userId, existing.vault_ref);
      } else {
        repo.insert(row);
      }
    } catch {
      options.items.removeOwned(userId, v.vaultRef);
      throw new RpcError(
        ErrorCode.Internal,
        "the connection could not be saved",
      );
    }
    return view(row);
  };

  const connectEmail = async (
    userId: UserId,
    params: Extract<ConnectorConnectParams, { kind: "email" }>,
  ): Promise<ConnectorView> => {
    const split = splitAddress(params.email);
    if (!split) throw rpcError("That doesn't look like an email address.");
    let settings: EmailSettings;
    let provider = undefined as ReturnType<typeof presetForDomain>;
    if (params.advanced) {
      const adv = await advanceEmail(
        params.email,
        params.advanced,
        compactObj({ lookup: options.lookup }),
      );
      if ("error" in adv) throw rpcError(adv.error);
      settings = adv;
      provider = presetForDomain(split.domain);
    } else {
      const found = await inferEmail(
        params.email,
        compactObj({
          lookup: options.lookup,
          fetch: options.fetch,
          mx: options.mx,
          ispdbBase: options.ispdbBase,
        }),
      );
      if (!found.ok) {
        throw rpcError(
          found.hint.reason,
          ErrorCode.InvalidParams,
          compactObj({ needsAdvanced: true, provider: found.hint.provider }),
        );
      }
      settings = found.settings;
      provider = found.provider;
    }
    const named = provider ?? presetForDomain(split.domain);
    settings = compactObj({
      ...settings,
      username: split.address,
      providerId: named?.id,
      providerName: named?.name,
      gmail: named?.gmail === true || settings.imap.host === "imap.gmail.com",
    });
    const err = await verifyEmail(
      settings,
      params.appPassword,
      settings.providerName ?? "the mail server",
    );
    if (err !== null) throw rpcError(err);
    const item = options.items.add(userId, {
      type: "login",
      fields: {
        name: `Email: ${split.address}`.slice(0, 128),
        sites: [
          { host: settings.imap.host, match: "host" },
          { host: settings.smtp.host, match: "host" },
        ],
        bots: "all",
      },
      values: {
        type: "login",
        username: split.address,
        password: params.appPassword,
      },
      source: "settings",
    });
    return save(userId, {
      kind: "email",
      account: split.address,
      label: settings.providerName ?? "Email account",
      config: JSON.stringify(settings),
      vaultRef: item.id,
    });
  };

  const connectCalendar = async (
    userId: UserId,
    params: Extract<ConnectorConnectParams, { kind: "calendar" }>,
  ): Promise<ConnectorView> => {
    const normalized = normalizeFeedUrl(params.url);
    if ("error" in normalized) throw rpcError(normalized.error);
    const at = now();
    const checked = await calendar.events(normalized.url, at, at + DAY_MS, {
      force: true,
    });
    if ("error" in checked) throw rpcError(checked.error);
    const label = (params.name?.trim() || "Calendar feed").slice(0, 128);
    const item = options.items.add(userId, {
      type: "api_key",
      fields: {
        name: `Calendar: ${label}`.slice(0, 128),
        service: "custom",
        hosts: [normalized.host],
        bots: "all",
      },
      values: { type: "api_key", key: normalized.url },
      source: "settings",
    });
    return save(userId, {
      kind: "calendar",
      account: normalized.host,
      label,
      config: JSON.stringify({ host: normalized.host }),
      vaultRef: item.id,
    });
  };

  const forBot = (
    userId: UserId,
    bot: { id: BotId; userId: UserId },
    kind: ConnectorKind,
  ): { row: ConnectorRow; secret: string } | { error: string } => {
    if (bot.userId !== userId) {
      return {
        error: `this bot belongs to someone else, so it can't use your ${kind === "email" ? "mail" : "calendar"}`,
      };
    }
    const row = repo.byKind(userId, kind);
    if (!row) {
      return {
        error:
          kind === "email"
            ? "no email account is connected: Settings → Connectors → Email account"
            : "no calendar feed is connected: Settings → Connectors → Calendar feed",
      };
    }
    const secret = resolveVaultSecret(
      options.items,
      { userId, bot },
      row.vault_ref,
      kind === "email" ? "login" : "api_key",
      kind === "email" ? "email" : "calendar_events",
    );
    return "error" in secret ? secret : { row, secret: secret.value };
  };

  const service: Omit<Connectors, "handler"> = {
    list: (userId) => repo.list(userId).map(view),
    catalogue: connectorCatalogue,
    connect: (userId, p) =>
      p.kind === "email" ? connectEmail(userId, p) : connectCalendar(userId, p),
    disconnect(userId, id) {
      const row = repo.get(userId, id);
      if (!row) return false;
      const removed = repo.remove(userId, id);
      if (removed) options.items.removeOwned(userId, row.vault_ref);
      return removed;
    },
    async test(userId, id) {
      const row = repo.get(userId, id);
      if (!row) {
        throw new RpcError(ErrorCode.NotFound, "no connector by that id");
      }
      const found = resolveVaultSecret(
        options.items,
        { userId },
        row.vault_ref,
        row.kind === "email" ? "login" : "api_key",
        "connector.test",
        MISSING_SECRET_MSG,
      );
      let failure: string | null = null;
      if ("error" in found) {
        failure = found.error;
      } else if (row.kind === "email") {
        let settings: EmailSettings;
        try {
          settings = EmailSettingsSchema.parse(JSON.parse(row.config));
        } catch {
          throw rpcError(
            "the saved server settings are unreadable; connect again",
          );
        }
        failure = await verifyEmail(
          settings,
          found.value,
          settings.providerName ?? "The mail server",
        );
      } else {
        const at = now();
        const checked = await calendar.events(found.value, at, at + DAY_MS, {
          force: true,
        });
        if ("error" in checked) failure = checked.error;
      }
      const next: ConnectorRow = {
        ...row,
        status: failure === null ? "connected" : "error",
        last_error: failure === null ? null : failure.slice(0, 300),
        updated_at: now(),
      };
      repo.update(next);
      return view(next);
    },
    has: (userId, kind) => repo.byKind(userId, kind) !== null,
    emailFor(userId, bot) {
      const res = forBot(userId, bot, "email");
      if ("error" in res) return res;
      try {
        return {
          connector: view(res.row),
          settings: EmailSettingsSchema.parse(JSON.parse(res.row.config)),
          password: res.secret,
        };
      } catch {
        return {
          error: "the saved server settings are unreadable; connect again",
        };
      }
    },
    calendarFor(userId, bot) {
      const res = forBot(userId, bot, "calendar");
      return "error" in res
        ? res
        : { connector: view(res.row), url: res.secret };
    },
    markUsed: (userId, id) => repo.touchUse(userId, id, now()),
  };

  const methods: NonNullable<
    PeerHandler<typeof ClientToHub, ClientConnection>["methods"]
  > = {
    "connector.list": (conn) => ({
      connectors: service.list(conn.identity.userId),
      catalogue: service.catalogue(),
    }),
    "connector.connect": async (conn, p) => {
      const connector = await service.connect(conn.identity.userId, p);
      options.onChange?.();
      return { connector };
    },
    "connector.disconnect": (conn, p) => {
      const removed = service.disconnect(conn.identity.userId, p.id);
      if (removed) options.onChange?.();
      return { removed };
    },
    "connector.test": async (conn, p) => ({
      connector: await service.test(conn.identity.userId, p.id),
    }),
  };

  return {
    ...service,
    handler: { client: { methods } } as {
      client: PeerHandler<typeof ClientToHub, ClientConnection>;
    },
  };
}
