/**
 * CN-04a: the connector service. One mailbox and one calendar feed per user; both secrets
 * live in the Secret Vault; both are usable by the connecting user's own bots only.
 *
 * How a connector is enabled for a bot (Sarel, 2026-11-14; the simplest consistent rule):
 * the tools are ordinary Hub tools, so they are offered to a bot only when its Tools
 * checklist has them **and** the run user owns the bot. Every bot starts with them off;
 * connecting never edits a bot. A shared bot therefore can't use the owner's mailbox even
 * if someone ticks the tool, because a run by another user has no connector and a run by
 * the owner has one that still names a bot the owner owns. This is deliberately stricter
 * than "the owner ticks it": email is read-and-send, and the design's shared-bot rule is
 * reads-only with an explicit opt-in that phase 1 doesn't build.
 */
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
  type InferOptions,
  inferEmail,
  type MxResolver,
  splitAddress,
} from "./infer.ts";
import {
  connectorCatalogue,
  type EmailPreset,
  type EmailSettings,
  EmailSettings as EmailSettingsSchema,
  presetForDomain,
} from "./settings.ts";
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
  /** The vault's items: `add`, `removeOwned` and the two resolve paths. */
  items: Pick<
    VaultItems,
    "add" | "removeOwned" | "resolveForBot" | "resolveForOwner"
  >;
  logger: Logger;
  now?: () => number;
  transport?: EmailTransportFactory;
  calendar?: CalendarReader;
  /** Tests inject DNS, MX and the ISPDB fetch. */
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
  /** Whether the user has a connector of that kind, for `offeredTo`. */
  has(userId: UserId, kind: ConnectorKind): boolean;
  /** The mailbox a bot run may use, or the fixed sentence why not. */
  emailFor(
    userId: UserId,
    bot: { id: BotId; userId: UserId },
  ): ServiceEmail | { error: string };
  /** The feed a bot run may use, or the fixed sentence why not. */
  calendarFor(
    userId: UserId,
    bot: { id: BotId; userId: UserId },
  ): ServiceCalendar | { error: string };
  markUsed(userId: UserId, id: string): void;
  handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  };
}

const MAX_ERROR = 300;

function rpc(message: string): RpcError {
  return new RpcError(ErrorCode.InvalidParams, message.slice(0, 300));
}

function message(error: unknown): string {
  return error instanceof EmailTransportError
    ? error.message
    : "the mail server could not be reached";
}

export function connectorsRepo(db: Database) {
  const row = db.query<ConnectorRow, [string, string]>(
    "SELECT * FROM connector_connections WHERE user_id = ? AND id = ?",
  );
  return {
    list(userId: UserId): ConnectorRow[] {
      return db
        .query<ConnectorRow, [string]>(
          "SELECT * FROM connector_connections WHERE user_id = ? ORDER BY created_at DESC",
        )
        .all(userId);
    },
    get(userId: UserId, id: string): ConnectorRow | null {
      return row.get(userId, id) ?? null;
    },
    byKind(userId: UserId, kind: ConnectorKind): ConnectorRow | null {
      return (
        db
          .query<ConnectorRow, [string, string]>(
            "SELECT * FROM connector_connections WHERE user_id = ? AND kind = ?",
          )
          .get(userId, kind) ?? null
      );
    },
    insert(value: ConnectorRow): void {
      db.query(
        `INSERT INTO connector_connections
          (id, user_id, kind, account, label, config, vault_ref, status,
           last_error, created_at, updated_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        value.id,
        value.user_id,
        value.kind,
        value.account,
        value.label,
        value.config,
        value.vault_ref,
        value.status,
        value.last_error,
        value.created_at,
        value.updated_at,
        value.last_used_at,
      );
    },
    update(value: ConnectorRow): boolean {
      const result = db
        .query(
          `UPDATE connector_connections
           SET account = ?, label = ?, config = ?, vault_ref = ?, status = ?,
               last_error = ?, updated_at = ?
           WHERE user_id = ? AND id = ?`,
        )
        .run(
          value.account,
          value.label,
          value.config,
          value.vault_ref,
          value.status,
          value.last_error,
          value.updated_at,
          value.user_id,
          value.id,
        );
      return result.changes > 0;
    },
    touchUse(userId: UserId, id: string, at: number): void {
      db.query(
        "UPDATE connector_connections SET last_used_at = ? WHERE user_id = ? AND id = ?",
      ).run(at, userId, id);
    },
    remove(userId: UserId, id: string): boolean {
      const result = db
        .query("DELETE FROM connector_connections WHERE user_id = ? AND id = ?")
        .run(userId, id);
      return result.changes > 0;
    },
  };
}

function view(row: ConnectorRow): ConnectorView {
  let detail: string | undefined;
  try {
    const config: unknown = JSON.parse(row.config);
    if (row.kind === "email" && config && typeof config === "object") {
      const c = config as {
        imap?: { host?: unknown };
        smtp?: { host?: unknown };
      };
      if (
        typeof c.imap?.host === "string" &&
        typeof c.smtp?.host === "string"
      ) {
        detail = `${c.imap.host} · ${c.smtp.host}`;
      }
    } else if (
      row.kind === "calendar" &&
      config &&
      typeof config === "object"
    ) {
      const c = config as { host?: unknown };
      if (typeof c.host === "string") detail = c.host;
    }
  } catch {
    // A row that can't be read still lists; its detail is simply absent.
  }
  return ConnectorView.parse({
    id: row.id,
    kind: row.kind,
    account: row.account,
    label: row.label,
    status: row.status,
    ...(detail !== undefined ? { detail } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_used_at !== null ? { lastUsedAt: row.last_used_at } : {}),
  });
}

function providerOf(settings: EmailSettings): EmailPreset | undefined {
  const split = splitAddress(settings.username);
  return split ? presetForDomain(split.domain) : undefined;
}

export function createConnectors(options: ConnectorsOptions): Connectors {
  const repo = connectorsRepo(options.db);
  const now = options.now ?? Date.now;
  const transport = options.transport ?? imapTransportFactory;
  const calendar =
    options.calendar ??
    createCalendarReader({
      ...(options.lookup ? { lookup: options.lookup } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      now,
    });

  /** The vault item's secret, for an owner-initiated check (Settings' Test). */
  const ownerSecret = (
    userId: UserId,
    row: ConnectorRow,
    kind: "login" | "api_key",
    tool: string,
  ): { value: string } | { error: string } => {
    const resolved = options.items.resolveForOwner(userId, row.vault_ref, {
      type: kind,
      tool,
    });
    if ("error" in resolved) {
      return {
        error: "the saved password is missing; connect the account again",
      };
    }
    if (resolved.values.type === "login") {
      const password = resolved.values.password;
      if (password === undefined) {
        return {
          error: "the saved password is missing; connect the account again",
        };
      }
      return { value: password };
    }
    if (resolved.values.type === "api_key") {
      return { value: resolved.values.key };
    }
    return { error: "the saved secret has the wrong shape" };
  };

  const botSecret = (
    userId: UserId,
    bot: { id: BotId; userId: UserId },
    row: ConnectorRow,
    kind: "login" | "api_key",
    tool: string,
  ): { value: string; connector: ConnectorView } | { error: string } => {
    const resolved = options.items.resolveForBot(
      { userId, bot },
      row.vault_ref,
      { type: kind, tool },
    );
    if ("error" in resolved) return { error: resolved.error };
    if (resolved.values.type === "login") {
      if (resolved.values.password === undefined) {
        return {
          error: "the saved password is missing; connect the account again",
        };
      }
      return { value: resolved.values.password, connector: view(row) };
    }
    if (resolved.values.type === "api_key") {
      return { value: resolved.values.key, connector: view(row) };
    }
    return { error: "the saved secret has the wrong shape" };
  };

  const save = (
    userId: UserId,
    value: {
      kind: ConnectorKind;
      account: string;
      label: string;
      config: string;
      vaultRef: string;
    },
  ): ConnectorView => {
    const at = now();
    const existing = repo.byKind(userId, value.kind);
    const row: ConnectorRow = {
      id: existing?.id ?? newId("connector"),
      user_id: userId,
      kind: value.kind,
      account: value.account.slice(0, 320),
      label: value.label.slice(0, 128),
      config: value.config,
      vault_ref: value.vaultRef,
      status: "connected",
      last_error: null,
      created_at: existing?.created_at ?? at,
      updated_at: at,
      last_used_at: existing?.last_used_at ?? null,
    };
    if (existing) {
      if (!repo.update(row)) {
        options.items.removeOwned(userId, value.vaultRef);
        throw new RpcError(
          ErrorCode.Internal,
          "the connection could not be saved",
        );
      }
      // The old secret is no longer reachable by any row; delete it after the new one is
      // in place, so a failed replace never leaves the user with nothing.
      options.items.removeOwned(userId, existing.vault_ref);
    } else {
      try {
        repo.insert(row);
      } catch {
        options.items.removeOwned(userId, value.vaultRef);
        throw new RpcError(
          ErrorCode.Internal,
          "the connection could not be saved",
        );
      }
    }
    return view(row);
  };

  const connectEmail = async (
    userId: UserId,
    params: Extract<ConnectorConnectParams, { kind: "email" }>,
  ): Promise<ConnectorView> => {
    const split = splitAddress(params.email);
    if (split === null) throw rpc("That doesn't look like an email address.");
    let settings: EmailSettings;
    let provider: EmailPreset | undefined;
    if (params.advanced) {
      const advanced = await advanceEmail(params.email, params.advanced, {
        ...(options.lookup ? { lookup: options.lookup } : {}),
      });
      if ("error" in advanced) throw rpc(advanced.error);
      settings = advanced;
      provider = presetForDomain(split.domain);
    } else {
      const infer: InferOptions = {
        ...(options.lookup ? { lookup: options.lookup } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.mx ? { mx: options.mx } : {}),
        ...(options.ispdbBase ? { ispdbBase: options.ispdbBase } : {}),
      };
      const found = await inferEmail(params.email, infer);
      if (!found.ok) {
        throw new RpcError(ErrorCode.InvalidParams, found.hint.reason, {
          needsAdvanced: true,
          ...(found.hint.provider ? { provider: found.hint.provider } : {}),
        });
      }
      settings = found.settings;
      provider = found.provider;
    }
    const named = provider ?? providerOf(settings);
    settings = {
      ...settings,
      username: split.address,
      ...(named ? { providerId: named.id, providerName: named.name } : {}),
      gmail: named?.gmail === true || settings.imap.host === "imap.gmail.com",
    };

    const release = options.logger.addSecret(params.appPassword);
    const email = transport(settings, params.appPassword);
    try {
      await email.verify();
    } catch (error) {
      const kind =
        error instanceof EmailTransportError ? error.kind : "unreachable";
      const who = settings.providerName ?? "the mail server";
      // A library error is text a far end can influence; scrub the password even though
      // this transport never formats it into one.
      throw rpc(
        scrubValues(
          options.logger,
          kind === "auth"
            ? `${who} refused the app password. Check that it is an app password, not your normal password.`
            : message(error),
          params.appPassword,
        ),
      );
    } finally {
      await email.close();
      release();
    }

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
    if ("error" in normalized) throw rpc(normalized.error);
    const at = now();
    const checked = await calendar.events(normalized.url, at, at + 86_400_000, {
      force: true,
    });
    if ("error" in checked) throw rpc(checked.error);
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

  const list = (userId: UserId): ConnectorView[] => repo.list(userId).map(view);

  const service: Omit<Connectors, "handler"> = {
    list,
    catalogue: connectorCatalogue,

    connect(userId, params) {
      return params.kind === "email"
        ? connectEmail(userId, params)
        : connectCalendar(userId, params);
    },

    disconnect(userId, id) {
      const row = repo.get(userId, id);
      if (!row) return false;
      const removed = repo.remove(userId, id);
      if (removed) options.items.removeOwned(userId, row.vault_ref);
      return removed;
    },

    async test(userId, id) {
      const row = repo.get(userId, id);
      if (!row)
        throw new RpcError(ErrorCode.NotFound, "no connector by that id");
      let failure: string | null = null;
      if (row.kind === "email") {
        const found = ownerSecret(userId, row, "login", "connector.test");
        if ("error" in found) {
          failure = found.error;
        } else {
          let settings: EmailSettings;
          try {
            settings = EmailSettingsSchema.parse(JSON.parse(row.config));
          } catch {
            failure = "the saved server settings are unreadable; connect again";
            throw rpc(failure);
          }
          const email = transport(settings, found.value);
          const release = options.logger.addSecret(found.value);
          try {
            await email.verify();
          } catch (error) {
            failure = scrubValues(
              options.logger,
              error instanceof EmailTransportError && error.kind === "auth"
                ? `${settings.providerName ?? "The mail server"} refused the app password. Check that it is an app password, not your normal password.`
                : message(error),
              found.value,
            );
          } finally {
            await email.close();
            release();
          }
        }
      } else {
        const found = ownerSecret(userId, row, "api_key", "connector.test");
        if ("error" in found) {
          failure = found.error;
        } else {
          const at = now();
          const checked = await calendar.events(
            found.value,
            at,
            at + 86_400_000,
            { force: true },
          );
          if ("error" in checked) failure = checked.error;
        }
      }
      const at = now();
      const next: ConnectorRow = {
        ...row,
        status: failure === null ? "connected" : "error",
        last_error: failure === null ? null : failure.slice(0, MAX_ERROR),
        updated_at: at,
      };
      repo.update(next);
      return view(next);
    },

    has(userId, kind) {
      return repo.byKind(userId, kind) !== null;
    },

    emailFor(userId, bot) {
      if (bot.userId !== userId) {
        return {
          error: "this bot belongs to someone else, so it can't use your mail",
        };
      }
      const row = repo.byKind(userId, "email");
      if (!row) {
        return {
          error:
            "no email account is connected: Settings → Connectors → Email account",
        };
      }
      let settings: EmailSettings;
      try {
        settings = EmailSettingsSchema.parse(JSON.parse(row.config));
      } catch {
        return {
          error: "the saved server settings are unreadable; connect again",
        };
      }
      const secret = botSecret(userId, bot, row, "login", "email");
      if ("error" in secret) return secret;
      return { connector: secret.connector, settings, password: secret.value };
    },

    calendarFor(userId, bot) {
      if (bot.userId !== userId) {
        return {
          error:
            "this bot belongs to someone else, so it can't use your calendar",
        };
      }
      const row = repo.byKind(userId, "calendar");
      if (!row) {
        return {
          error:
            "no calendar feed is connected: Settings → Connectors → Calendar feed",
        };
      }
      const secret = botSecret(userId, bot, row, "api_key", "calendar_events");
      if ("error" in secret) return secret;
      return { connector: secret.connector, url: secret.value };
    },

    markUsed(userId, id) {
      repo.touchUse(userId, id, now());
    },
  };

  /**
   * The `connector.*` methods. Identity is the authenticated connection's user, never a
   * parameter (INV-03); a connector id from another user's row behaves like one that
   * doesn't exist.
   */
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
    handler: {
      client: { methods },
    } as { client: PeerHandler<typeof ClientToHub, ClientConnection> },
  };
}
