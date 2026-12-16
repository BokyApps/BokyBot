/**
 * The Secret Vault's items (SV-02, docs/design/secret-vault.md): `vault.*` methods, the
 * expiry sweep, and the `vault_list` tool a model uses to find a handle.
 *
 * - **One row of metadata, one sealed blob.** An item's values are one JSON blob in
 *   `vault_entries` under the item's own id (`kind: "vault_item"`), so `id` is the one
 *   `vlt_…` handle the UI and a model ever hold. Nothing here is a value: events, audit
 *   rows and the tool carry the handle and the name, and never a field of the blob.
 * - **Step-up on show and edit.** `vault.reveal` and `vault.update` are in
 *   `STEP_UP_METHODS` (accounts/index.ts): a left-open session can't open a value or
 *   change one. Deleting and revoking don't need it; they can't leak anything.
 * - **Expiry on every read.** `expires_at <= now` is "gone" in the repository, so a late
 *   sweep can't let an expired item be listed, revealed or used; {@link sweep} then
 *   deletes the row and the vault entry and announces `vault.removed`.
 * - **Revoked** keeps the item (its owner can still reveal it in Settings) but no bot
 *   lists or uses it; `vault_list` and future use paths filter on `status: "active"`.
 * - **H-61 `user_secrets`** are listed as `source: "legacy"` `api_key` items, so nothing a
 *   person saved disappears. Their binding is read-only (`Conflict` on update), and Purge
 *   removes them with everything else.
 */
import type { Database } from "bun:sqlite";
import {
  type BotId,
  type ClientToHub,
  type DeviceId,
  defineTool,
  ErrorCode,
  LIMITS,
  presetHost,
  RpcError,
  type SecretHandle,
  SecretHost,
  type UserId,
  type UserSecret,
  VaultItem,
  type VaultItemFields,
  type VaultItemType,
  type VaultSite,
  VaultValues,
  vaultService,
} from "@bokybot/protocol";
import { z } from "zod";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { Quarantine } from "../quarantine/index.ts";
import { secretsRepo } from "../secrets/repo.ts";
import type { AuditRepo } from "../storage/index.ts";
import { compact, parseStored, readJson } from "../storage/util.ts";
import type { Emit, EventStream } from "../stream/index.ts";
import {
  clipOutput,
  type HubTool,
  type HubToolResult,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import { type Vault, VaultError } from "../vault/index.ts";
import { deriveEnvName, detectService } from "./detect.ts";
import { VAULT_SSH_TOOL } from "./names.ts";
import { vaultItemsRepo } from "./repo.ts";
import {
  fingerprintOfPublicKey,
  generateSshKeypair,
  inspectSshPrivateKey,
  sshHostAllowed,
} from "./ssh.ts";
import { totpAt } from "./totp.ts";

/** What a use path tells `resolveForBot` about why it wants the item (SV-05). */
export interface VaultUseContext {
  /** The run's user: the only identity a use acts for (INV-03). */
  userId: UserId;
  /** The run's bot: it must be the user's own, and on the item's list (SV-01). */
  bot: { id: BotId; userId: UserId };
}

export interface VaultUseOptions<T extends VaultItemType = VaultItemType> {
  /** The only item type this use takes. A login handle opens nothing for an API key. */
  type: T;
  /** The Hub tool or path that used it, for the `vault.used` audit row. */
  tool: string;
  /**
   * Whether this resolves a use: `lastUsedAt` and a `vault.used` audit row. Default true.
   * A path that asks a person first calls with `false` to authorize, and again with `true`
   * only once the use is certain (SV-05's `vault_run`).
   */
  record?: boolean;
}

/** The values of one item type, so a caller that asks for `api_key` gets a `key`. */
export type VaultValuesOf<T extends VaultItemType> = Extract<
  VaultValues,
  { type: T }
>;

/**
 * A resolved use, or the fixed sentence naming the rule that refused it. Never a value,
 * and never which of "unknown", "someone else's" or "expired" it was: they are one answer,
 * so a handle can't probe for what exists (PR-29's rule, applied to the Vault).
 */
export type VaultUse<T extends VaultItemType = VaultItemType> =
  | { item: VaultItem; values: VaultValuesOf<T> }
  | { error: string };

/** The vault `kind` an item's values are sealed under. */
export const VAULT_ITEM_KIND = "vault_item";
/** How often the Hub deletes what has expired (assemble.ts). */
export const VAULT_SWEEP_MS = 60_000;
/** The API-key services `web_search` can take a key from (SV-05). */
export const SEARCH_SERVICES: ReadonlySet<string> = new Set([
  "tavily",
  "brave",
  "exa",
]);

/**
 * SV-12: whether `deviceId` is a device `userId` owns (not one shared with them). A sudo
 * item names one; absent in a test or a Hub with no devices means no sudo item can be saved.
 */
export type OwnsDevice = (userId: UserId, deviceId: DeviceId) => boolean;

/** "an api_key" / "an ssh_key" or "a login", for a refusal that names the type it wanted. */
function article(type: VaultItemType): "an" | "a" {
  return type === "api_key" || type === "ssh_key" ? "an" : "a";
}

export interface VaultItemsOptions {
  db: Database;
  /** `replace` re-seals an item's values under its own handle (see vault.ts). */
  vault: Pick<Vault, "put" | "get" | "delete" | "replace">;
  stream: Pick<EventStream, "commit">;
  audit: Pick<AuditRepo, "open" | "close">;
  /** Held quarantines, for Emergency Purge and one-tap Save to Vault. */
  quarantine: Pick<Quarantine, "discardAll"> &
    Partial<Pick<Quarantine, "keepInVault">>;
  /** The Hub's logger. The values are registered with it by `vault.put`/`get` (SEC-23). */
  logger: Logger;
  /** SV-12: the devices a sudo item may name. */
  ownsDevice?: OwnsDevice | undefined;
  now?: () => number;
}

/** The plain part of an item, as a new item's row and the protocol's `VaultItem` want it. */
interface PlainFields {
  name: string;
  /** Absent on `vault.add` means every bot (`resolveFields`). */
  bots?: "all" | BotId[] | undefined;
  service?: string | undefined;
  hosts?: string[] | undefined;
  envName?: string | undefined;
  sites?: VaultSite[] | undefined;
  useFor?: VaultItemFields["useFor"];
  device?: DeviceId | undefined;
  sshItem?: SecretHandle | undefined;
  sshUsername?: string | undefined;
  sudoUsesSshPassword?: boolean | undefined;
}

/** What the values say about an item, stored once so lists never decrypt. */
interface Derived {
  hasUsername: boolean;
  hasPassword: boolean;
  hasTotp: boolean;
  hasNote: boolean;
  rpId?: string;
  brand?: string;
  last4?: string;
  sshAuth?: "key" | "password";
  publicKey?: string;
  fingerprint?: string;
  keyType?: string;
  hasPassphrase?: boolean;
  hasSudoPassword?: boolean;
}

const notFound = () => new RpcError(ErrorCode.NotFound, "not found");

/** Invalid params naming the field or the rule, never the value (AGENTS.md §4). */
const invalid = (field: string, why: string) =>
  new RpcError(ErrorCode.InvalidParams, `${field}: ${why}`);

/** A card brand from its leading digits: the four the protocol names, else `card`. */
export function cardBrand(digits: string): string {
  if (digits.startsWith("4")) return "visa";
  if (digits.startsWith("34") || digits.startsWith("37")) return "amex";
  if (digits.startsWith("6011") || digits.startsWith("65")) return "discover";
  const firstTwo = Number(digits.slice(0, 2));
  if (firstTwo >= 51 && firstTwo <= 55) return "mastercard";
  const prefix = Number(digits.slice(0, 4));
  if (prefix >= 2221 && prefix <= 2720) return "mastercard";
  return "card";
}

const digitsOnly = (number: string): string => number.replace(/[ -]/g, "");

/** Normalize stored values (card digits; OpenSSH/PEM private key & verified public key). */
function normalizeValues(values: VaultValues, logger?: Logger): VaultValues {
  if (values.type === "card") {
    return { ...values, number: digitsOnly(values.number) };
  }
  if (values.type === "ssh_key" && values.privateKey !== undefined) {
    const inspected = inspectSshPrivateKey(
      values.privateKey,
      values.passphrase,
      undefined,
      logger,
    );
    return {
      ...values,
      privateKey: inspected.privateKey,
      publicKey: inspected.publicKey,
    };
  }
  return values;
}

function derive(
  values: VaultValues,
  fields?: Pick<PlainFields, "sudoUsesSshPassword">,
): Derived {
  const login = values.type === "login" ? values : undefined;
  const ssh =
    values.type === "ssh_key"
      ? values.password !== undefined
        ? {
            sshAuth: "password" as const,
            hasPassphrase: false,
            hasSudoPassword:
              values.sudoPassword !== undefined ||
              fields?.sudoUsesSshPassword === true,
          }
        : values.privateKey !== undefined
          ? (() => {
              const info = values.publicKey
                ? fingerprintOfPublicKey(values.publicKey)
                : inspectSshPrivateKey(
                    values.privateKey as string,
                    values.passphrase,
                  );
              return {
                sshAuth: "key" as const,
                publicKey: info.publicKey,
                fingerprint: info.fingerprint,
                keyType: info.keyType,
                hasPassphrase: values.passphrase !== undefined,
                hasSudoPassword: values.sudoPassword !== undefined,
              };
            })()
          : undefined
      : undefined;
  return {
    hasUsername: login?.username !== undefined,
    hasPassword:
      login?.password !== undefined ||
      values.type === "sudo" ||
      (values.type === "ssh_key" && values.password !== undefined),
    hasTotp: login?.totp !== undefined,
    hasNote: values.note !== undefined,
    ...(values.type === "passkey" ? { rpId: values.rpId } : {}),
    ...(values.type === "card"
      ? {
          brand: cardBrand(digitsOnly(values.number)),
          last4: digitsOnly(values.number).slice(-4),
        }
      : {}),
    ...(ssh ?? {}),
  };
}

/**
 * The item's plain fields, with the hosts and env name an API key takes from its service
 * (SV-11). A known service brings both (a chat card's model-supplied ones are dropped
 * before it gets here, so a bot can't widen where the key goes); with no service, the key's
 * own prefix or the item's name is the signal, and an unknown key is `custom` with no hosts
 * until a first use binds one. `passkeyRpId` is the new values' `rpId` when they were
 * replaced, so a passkey's site follows its key.
 */
interface ResolveOptions {
  /** The new key, for detecting its service. */
  key?: string | undefined;
  /** The env names the user's other active API keys hold, for uniqueness. */
  takenEnvNames?: readonly string[] | undefined;
  /** A replaced passkey's `rpId`. */
  passkeyRpId?: string | undefined;
  /** The auth kind for an `ssh_key` item (`password` requires `fields.sshUsername`). */
  sshAuth?: "key" | "password" | undefined;
  /** SV-12: whether the user owns the device a sudo item names. */
  ownsDevice?: ((deviceId: DeviceId) => boolean) | undefined;
  /** Whether the user owns an active `ssh_key` item named by `sudo.fields.sshItem`. */
  ownsSshItem?: ((id: SecretHandle) => boolean) | undefined;
  /** True when a `sudo` password contains `\r` or `\n` (disallowed for SSH-enabled items). */
  sudoPasswordMultiline?: boolean | undefined;
}

function resolveFields(
  type: VaultItemType,
  fields: PlainFields,
  options: ResolveOptions = {},
): PlainFields {
  const base: PlainFields = {
    name: fields.name,
    bots: fields.bots ?? "all",
    ...(fields.useFor ? { useFor: fields.useFor } : {}),
  };
  switch (type) {
    case "api_key": {
      // An explicit service is the caller's call: a known one fixes hosts and env name,
      // and `custom` keeps the hosts it gives (SV-11 keeps both accepted, never required).
      const explicit =
        fields.service === undefined ? undefined : vaultService(fields.service);
      const detected =
        fields.service === undefined && options.key !== undefined
          ? detectService(options.key, fields.name)
          : undefined;
      const known = explicit ?? detected;
      if (known !== undefined && known.id !== "custom") {
        return {
          ...base,
          service: known.id,
          hosts:
            fields.hosts !== undefined && fields.hosts.length > 0
              ? fields.hosts
              : [...known.hosts],
          envName: fields.envName ?? known.env,
          // SV-11: a recognised service turns on every power it can for this key; the
          // person no longer ticks boxes, and "Use for" is gone from the form.
          useFor: fields.useFor ?? [...known.powers],
        };
      }
      return {
        ...base,
        service: "custom",
        // An unknown key has no hosts yet: the first `secret_http_request` that names one
        // asks a person, and only a yes binds it (SV-11).
        ...(fields.hosts !== undefined && fields.hosts.length > 0
          ? { hosts: fields.hosts }
          : {}),
        envName:
          fields.envName ??
          deriveEnvName(fields.name, options.takenEnvNames ?? []),
      };
    }
    case "login": {
      if (!fields.sites || fields.sites.length === 0) {
        throw invalid("fields.sites", "a login needs at least one site");
      }
      return { ...base, sites: fields.sites };
    }
    case "passkey": {
      const sites = options.passkeyRpId
        ? [{ host: options.passkeyRpId, match: "host" as const }]
        : fields.sites;
      if (!sites || sites.length === 0) {
        throw invalid("fields.sites", "a passkey needs the site it belongs to");
      }
      return { ...base, sites };
    }
    case "card":
      return base;
    case "sudo": {
      // SV-12: when naming a device, the Hub only types into one the user owns; when
      // targeting SSH, validate sshItem ownership and forbid multiline passwords.
      if (
        fields.device !== undefined &&
        options.ownsDevice?.(fields.device) !== true
      ) {
        throw invalid("fields.device", "must be a device you own");
      }
      if (
        fields.sshItem !== undefined &&
        options.ownsSshItem?.(fields.sshItem) !== true
      ) {
        throw invalid("fields.sshItem", "must be one of your SSH credentials");
      }
      const hasHosts = fields.hosts !== undefined && fields.hosts.length > 0;
      if (
        fields.device === undefined &&
        fields.sshItem === undefined &&
        !hasHosts
      ) {
        throw invalid(
          "fields.device",
          "a sudo password needs a device, an SSH credential, or SSH hosts",
        );
      }
      if (
        (fields.sshItem !== undefined || hasHosts) &&
        options.sudoPasswordMultiline === true
      ) {
        throw invalid(
          "values.password",
          "must be a single-line password for SSH",
        );
      }
      return {
        ...base,
        ...(fields.device !== undefined ? { device: fields.device } : {}),
        ...(fields.sshItem !== undefined ? { sshItem: fields.sshItem } : {}),
        ...(hasHosts ? { hosts: fields.hosts } : {}),
        ...(fields.sshUsername !== undefined
          ? { sshUsername: fields.sshUsername }
          : {}),
      };
    }
    case "ssh_key": {
      if (options.sshAuth === "password" && fields.sshUsername === undefined) {
        throw invalid(
          "fields.sshUsername",
          "an SSH password credential needs a username",
        );
      }
      return {
        ...base,
        ...(fields.sshUsername !== undefined
          ? { sshUsername: fields.sshUsername }
          : {}),
        ...(fields.hosts !== undefined && fields.hosts.length > 0
          ? { hosts: fields.hosts }
          : {}),
        ...(options.sshAuth === "password" &&
        fields.sudoUsesSshPassword === true
          ? { sudoUsesSshPassword: true }
          : {}),
      };
    }
  }
}

/**
 * The plain fields an `api_key` update starts from (SV-11 review). The value is the only
 * part that says where a key may go, so an edit compares the new key with the stored one:
 *
 * - a name-only edit, or a rotation of the same provider's key, keeps what the item has,
 *   including the hosts a person approved later;
 * - a different provider's key takes the new detection's service, hosts, env name and
 *   powers, and an unknown key takes no hosts at all, so its first use asks again. Old
 *   host permissions never follow a different credential.
 *
 * An explicit `service`, `hosts`, `envName` or `useFor` from an API caller still wins.
 */
function fieldsForKeyEdit(
  current: VaultItem,
  patch: Partial<PlainFields>,
  name: string,
  key: string,
  stored: VaultValues | undefined,
): PlainFields {
  const previousKey = stored?.type === "api_key" ? stored.key : undefined;
  const sameKey = previousKey !== undefined && previousKey === key;
  const detected = sameKey ? undefined : detectService(key, name);
  const keep = sameKey || detected?.id === current.service;
  return {
    name,
    bots: patch.bots ?? current.bots,
    ...(keep && current.service !== undefined
      ? { service: current.service }
      : {}),
    ...(keep && current.hosts !== undefined ? { hosts: current.hosts } : {}),
    ...(keep && current.envName !== undefined
      ? { envName: current.envName }
      : {}),
    ...(keep && current.useFor !== undefined ? { useFor: current.useFor } : {}),
    ...(patch.service !== undefined ? { service: patch.service } : {}),
    ...(patch.hosts !== undefined ? { hosts: patch.hosts } : {}),
    ...(patch.envName !== undefined ? { envName: patch.envName } : {}),
    ...(patch.useFor !== undefined ? { useFor: patch.useFor } : {}),
  };
}

/** One item, validated; a broken one names its fields and never their values. */
function buildItem(raw: Record<string, unknown>): VaultItem {
  const parsed = VaultItem.safeParse(raw);
  if (!parsed.success) {
    const where = [
      ...new Set(parsed.error.issues.map((i) => i.path.join("."))),
    ].join(", ");
    throw invalid(where || "(item)", "the item can't be stored");
  }
  return parsed.data;
}

/** One audit row: the handle and the name, never a value (SV-02). */
function auditRow(
  audit: Pick<AuditRepo, "open" | "close">,
  userId: UserId,
  kind: string,
  detail: Record<string, unknown>,
  at: number,
): void {
  const id = audit.open({ userId, ts: at, kind, detail });
  audit.close(userId, id, { status: "done", closedAt: at });
}

/**
 * `vault.removed` in events of at most `LIMITS.list` ids each: the event schema caps the
 * list, and one oversized event would roll back a whole purge or sweep (Sol, #456).
 */
function emitRemoved(
  emit: (
    userId: UserId,
    event: { type: "vault.removed"; data: { ids: string[] } },
  ) => void,
  userId: UserId,
  ids: readonly string[],
): void {
  for (let i = 0; i < ids.length; i += LIMITS.list) {
    emit(userId, {
      type: "vault.removed",
      data: { ids: ids.slice(i, i + LIMITS.list) },
    });
  }
}

/** An add's values, validated and checked against the item's type. */
function valuesForAdd(
  type: VaultItemType,
  raw: unknown,
  logger?: Logger,
): VaultValues {
  const parsed = VaultValues.safeParse(raw);
  if (!parsed.success) {
    const where = [
      ...new Set(parsed.error.issues.map((i) => i.path.join("."))),
    ].join(", ");
    throw invalid(where || "values", "the values can't be stored");
  }
  if (parsed.data.type !== type) {
    throw invalid("values.type", `must be ${type}`);
  }
  return normalizeValues(parsed.data, logger);
}

/** What a caller of {@link createVaultAdd} asks for, already in the protocol's shapes. */
export interface VaultAddInput {
  type: VaultItemType;
  fields: VaultItemFields;
  values: VaultValues;
  /** Seconds from now; absent keeps it until deleted. */
  expiresIn?: number | undefined;
  /** `settings` for `vault.add`, `chat` for a card a bot raised (SV-04), `quarantine` for a held secret. */
  source: "settings" | "chat" | "quarantine";
  /** The bot the card belonged to, for `source: "chat"`. */
  botId?: BotId | undefined;
}

export interface VaultAddOptions {
  db: Database;
  vault: Pick<Vault, "put">;
  stream: Pick<EventStream, "commit">;
  audit: Pick<AuditRepo, "open" | "close">;
  /** Safe enum-only warning logger (never receives secret values). */
  logger?: Logger | undefined;
  /** SV-12: the devices a sudo item may name. */
  ownsDevice?: OwnsDevice | undefined;
  now?: () => number;
}

/**
 * SV-04: the one path that turns typed values into an item. `vault.add` (Settings) and
 * `secret.submit` (a chat card) both build, validate, seal and announce it here, so a
 * chat-added item is exactly a Settings-added one apart from `source` and `botId`.
 *
 * `add` runs in a commit of its own; `inCommit` writes inside a commit the caller already
 * owns, for `secret.submit`, where the request and the item must land together or not at
 * all (the stream refuses a nested commit).
 */
export function createVaultAdd(options: VaultAddOptions) {
  const repo = vaultItemsRepo(options.db);
  const now = options.now ?? Date.now;

  const inCommit = (
    emit: Emit,
    userId: UserId,
    input: VaultAddInput,
  ): VaultItem => {
    const at = now();
    const values = valuesForAdd(input.type, input.values, options.logger);
    /**
     * The env names the user's other active keys hold, so a derived one can be made
     * unique (SV-11). Two keys may share a known service's conventional name; only a
     * derived name is disambiguated, as the card specifies.
     */
    const takenEnvNames = repo
      .list(userId, at, LIMITS.list)
      .filter(
        (item) =>
          item.type === "api_key" &&
          item.status === "active" &&
          item.envName !== undefined,
      )
      .map((item) => item.envName as string);
    const fields = resolveFields(input.type, input.fields, {
      ...(values.type === "api_key" ? { key: values.key } : {}),
      ...(values.type === "passkey" ? { passkeyRpId: values.rpId } : {}),
      ...(values.type === "sudo"
        ? { sudoPasswordMultiline: /[\r\n]/.test(values.password) }
        : {}),
      ...(values.type === "ssh_key"
        ? {
            sshAuth:
              values.password !== undefined
                ? ("password" as const)
                : ("key" as const),
          }
        : {}),
      takenEnvNames,
      ownsDevice: (deviceId) => options.ownsDevice?.(userId, deviceId) === true,
      ownsSshItem: (sshItemId) => {
        const target = repo.get(userId, sshItemId, at);
        return target !== null && target.type === "ssh_key";
      },
    });
    const derived = derive(values, fields);
    const expiresAt =
      input.expiresIn === undefined ? undefined : at + input.expiresIn * 1000;
    // The vault itself registers every field of the JSON blob for redaction
    // (SEC-23, `redactable` in vault.ts): 16+ characters, no spaces.
    let id: string;
    try {
      id = options.vault.put(userId, VAULT_ITEM_KIND, JSON.stringify(values));
    } catch (e) {
      if (e instanceof VaultError && e.code === "invalid_input") {
        throw invalid("values", "the vault can't store these values");
      }
      throw e;
    }
    const created = buildItem({
      ...fields,
      ...derived,
      id,
      type: input.type,
      status: "active",
      source: input.source,
      ...(input.botId !== undefined ? { botId: input.botId } : {}),
      createdAt: at,
      updatedAt: at,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
    repo.create(userId, created);
    auditRow(
      options.audit,
      userId,
      "vault.added",
      { handle: created.id, name: created.name },
      at,
    );
    emit(userId, { type: "vault.changed", data: { item: created } });
    return created;
  };

  return {
    /** Adds an item in a commit of its own. */
    add(userId: UserId, input: VaultAddInput): VaultItem {
      return options.stream.commit((emit) => inCommit(emit, userId, input));
    },
    /** Adds an item inside a commit the caller already owns. */
    inCommit,
  };
}

export type VaultAdd = ReturnType<typeof createVaultAdd>;

export function createVaultItems(options: VaultItemsOptions) {
  const { db, vault, stream } = options;
  const now = options.now ?? Date.now;
  const repo = vaultItemsRepo(db);
  const secrets = secretsRepo(db);
  const vaultAdd = createVaultAdd({
    db,
    vault,
    stream,
    audit: options.audit,
    logger: options.logger,
    ownsDevice: options.ownsDevice,
    now,
  });
  const audit = (
    userId: UserId,
    kind: string,
    detail: Record<string, unknown>,
    at: number,
  ): void => auditRow(options.audit, userId, kind, detail, at);

  /**
   * An item's sealed values, or undefined when the blob is gone or unreadable. An edit
   * uses it to tell a rename from a replacement and to keep a note the form never shows
   * (SV-11 review); it is never logged or returned.
   */
  const storedValuesOf = (
    userId: UserId,
    id: string,
  ): VaultValues | undefined => {
    try {
      const blob = vault.get(userId, id);
      return blob === null
        ? undefined
        : parseStored(
            VaultValues,
            "vault item",
            id,
            readJson(blob, "vault item", id, "values"),
          );
    } catch {
      return undefined;
    }
  };

  /**
   * An H-61 secret as the Vault lists it (SV-02): an `api_key` whose hosts are the ones
   * its use is bound to. Its handle is the item's id, so the UI and a bot treat it like
   * any other item; only deleting it works (its binding is read-only).
   */
  const legacyItem = (secret: UserSecret): VaultItem => {
    const hosts =
      secret.use.kind === "http"
        ? [secret.use.host]
        : secret.use.kind === "provider"
          ? [
              secret.use.host ??
                (secret.use.preset ? presetHost(secret.use.preset) : null),
            ].filter((h): h is string => h !== null)
          : [];
    return VaultItem.parse(
      compact({
        id: secret.handle,
        type: "api_key",
        name: secret.label,
        bots: [secret.botId],
        status: "active",
        source: "legacy",
        hasUsername: false,
        hasPassword: false,
        hasTotp: false,
        hasNote: false,
        ...(hosts.length > 0 ? { hosts } : {}),
        createdAt: secret.createdAt,
        updatedAt: secret.createdAt,
      }),
    );
  };

  /** The user's items, newest first: their own plus the H-61 secrets, capped by the list. */
  const listItems = (userId: UserId): VaultItem[] => {
    const at = now();
    const own = repo.list(userId, at, LIMITS.list);
    const legacy = secrets.listAllSecrets(userId).map(legacyItem);
    return [...own, ...legacy]
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
      .slice(0, LIMITS.list);
  };

  /**
   * Resolves one item for a bot's use (SV-05). The rules are all refusals before a value
   * is even opened: a shared bot acting for someone else, an item that is unknown, someone
   * else's or expired (one answer, so a handle probes for nothing), revoked, of another
   * type, or not shared with this bot. Only then is the sealed blob opened, and only the
   * asked-for type is handed back.
   *
   * A recorded use writes `last_used_at` and one `vault.used` audit row with the handle,
   * the name, the bot and the tool, never a value. `record: false` authorizes without
   * recording, for a path that asks a person before it uses anything.
   */
  const resolveForBot = <T extends VaultItemType>(
    ctx: VaultUseContext,
    id: string,
    opts: VaultUseOptions<T>,
  ): VaultUse<T> => {
    const at = now();
    // Design: "no shared bot acting for someone else ever sees them" (INV-03).
    if (ctx.bot.userId !== ctx.userId) {
      return {
        error:
          "this bot belongs to another user, so it can't use your vault items",
      };
    }
    let item: VaultItem | null;
    try {
      item = repo.get(ctx.userId, id, at);
    } catch {
      // A row that no longer parses (a hand-edited database) is refused, not thrown: the
      // model gets a sentence, not a stack trace.
      return { error: "that vault item could not be read" };
    }
    if (!item) return { error: "no vault item by that handle" };
    if (item.status !== "active")
      return { error: "that vault item is revoked" };
    if (item.type !== opts.type) {
      return {
        error: `that vault item is not ${article(opts.type)} ${opts.type} item`,
      };
    }
    if (item.bots !== "all" && !item.bots.includes(ctx.bot.id)) {
      return { error: "this bot is not on that vault item's list" };
    }
    let values: VaultValues;
    try {
      const blob = vault.get(ctx.userId, item.id);
      if (blob === null) return { error: "no vault item by that handle" };
      values = parseStored(
        VaultValues,
        "vault item",
        item.id,
        readJson(blob, "vault item", item.id, "values"),
      );
    } catch {
      return { error: "that vault item's values could not be read" };
    }
    if (values.type !== opts.type) {
      return {
        error: `that vault item is not ${article(opts.type)} ${opts.type} item`,
      };
    }
    // The check above narrows the runtime type; the compiler keeps the union, so the
    // caller gets the type it named.
    const typed = values as VaultValuesOf<T>;
    if (opts.record === false) return { item, values: typed };
    // `repo.get` and this write are two statements: an item that expired between them is
    // refused like an unknown handle, never reported as used.
    if (!repo.touchUse(ctx.userId, item.id, at)) {
      return { error: "no vault item by that handle" };
    }
    audit(
      ctx.userId,
      "vault.used",
      { handle: item.id, name: item.name, botId: ctx.bot.id, tool: opts.tool },
      at,
    );
    return { item: { ...item, lastUsedAt: at }, values: typed };
  };

  /**
   * OB-69: an owner's own action (Settings' capability test, or a Hub-level capability
   * whose bot list does not apply) reads an API key by handle. It is scoped to the owner,
   * checks status and type, and records a use exactly like `resolveForBot`; only the
   * item's bot list is skipped, because no bot is acting. A bot run always goes through
   * `resolveForBot`, so the item's bots still apply there.
   */
  const resolveForOwner = <T extends VaultItemType>(
    userId: UserId,
    id: string,
    opts: VaultUseOptions<T>,
  ): VaultUse<T> => {
    const at = now();
    let item: VaultItem | null;
    try {
      item = repo.get(userId, id, at);
    } catch {
      return { error: "that vault item could not be read" };
    }
    if (!item) return { error: "no vault item by that handle" };
    if (item.status !== "active")
      return { error: "that vault item is revoked" };
    if (item.type !== opts.type) {
      return {
        error: `that vault item is not ${article(opts.type)} ${opts.type} item`,
      };
    }
    let values: VaultValues;
    try {
      const blob = vault.get(userId, item.id);
      if (blob === null) return { error: "no vault item by that handle" };
      values = parseStored(
        VaultValues,
        "vault item",
        item.id,
        readJson(blob, "vault item", item.id, "values"),
      );
    } catch {
      return { error: "that vault item's values could not be read" };
    }
    if (values.type !== opts.type) {
      return {
        error: `that vault item is not ${article(opts.type)} ${opts.type} item`,
      };
    }
    const typed = values as VaultValuesOf<T>;
    if (opts.record === false) return { item, values: typed };
    if (!repo.touchUse(userId, item.id, at)) {
      return { error: "no vault item by that handle" };
    }
    audit(
      userId,
      "vault.used",
      { handle: item.id, name: item.name, tool: opts.tool },
      at,
    );
    return { item: { ...item, lastUsedAt: at }, values: typed };
  };
  /**
   * The items `web_search` may take a key from (SV-05): the user's own active API keys for
   * a search service, newest first, which the user turned on for web search. Whether a bot
   * may use one is `resolveForBot`'s answer, not this filter's.
   */
  const webSearchItems = (userId: UserId): VaultItem[] => {
    const at = now();
    return repo
      .list(userId, at, LIMITS.list)
      .filter(
        (item) =>
          item.type === "api_key" &&
          item.status === "active" &&
          SEARCH_SERVICES.has(item.service ?? "") &&
          (item.useFor ?? []).includes("web_search"),
      );
  };

  /**
   * SV-12: the saved sudo password for `deviceId` that this bot may use, newest first, as
   * `resolveForBot` answers it (so the bot list, status, expiry and type all apply, and a
   * use is recorded), or null when there is none. The caller has already checked that the
   * run may hold a sudo password there; this only finds the value.
   */
  const sudoForBot = (
    ctx: VaultUseContext,
    deviceId: DeviceId,
  ): { item: VaultItem; password: string } | null => {
    if (ctx.bot.userId !== ctx.userId) return null;
    const at = now();
    const candidates = repo
      .list(ctx.userId, at, LIMITS.list)
      .filter(
        (item) =>
          item.type === "sudo" &&
          item.status === "active" &&
          item.device === deviceId &&
          (item.bots === "all" || item.bots.includes(ctx.bot.id)),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const candidate of candidates) {
      const resolved = resolveForBot(ctx, candidate.id, {
        type: "sudo",
        tool: "secret_request",
      });
      if ("item" in resolved) {
        return { item: resolved.item, password: resolved.values.password };
      }
    }
    return null;
  };

  /**
   * SV-12 + SSH: the saved SSH-enabled sudo password matching `sshItemId` and/or `(hostname,
   * port)` that this bot may use, newest first. Never returns a device-only sudo item.
   */
  const sshSudoForBot = (
    ctx: VaultUseContext,
    target: { sshItemId?: string | undefined; hostname: string; port: number },
  ): { item: VaultItem; password: string } | null => {
    if (ctx.bot.userId !== ctx.userId) return null;
    const at = now();
    const candidates = repo
      .list(ctx.userId, at, LIMITS.list)
      .filter(
        (item) =>
          item.type === "sudo" &&
          item.status === "active" &&
          (item.bots === "all" || item.bots.includes(ctx.bot.id)),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const linked =
      target.sshItemId !== undefined
        ? candidates.filter(
            (item) =>
              item.sshItem === target.sshItemId &&
              (!item.hosts ||
                item.hosts.length === 0 ||
                sshHostAllowed(item.hosts, target.hostname, target.port)),
          )
        : [];
    const byHost = candidates.filter(
      (item) =>
        item.sshItem === undefined &&
        item.hosts !== undefined &&
        item.hosts.length > 0 &&
        sshHostAllowed(item.hosts, target.hostname, target.port),
    );
    for (const candidate of [...linked, ...byHost]) {
      const checked = resolveForBot(ctx, candidate.id, {
        type: "sudo",
        tool: VAULT_SSH_TOOL,
        record: false,
      });
      if (!("item" in checked) || /[\r\n]/.test(checked.values.password)) {
        continue;
      }
      const recorded = resolveForBot(ctx, candidate.id, {
        type: "sudo",
        tool: VAULT_SSH_TOOL,
      });
      if ("item" in recorded) {
        return { item: recorded.item, password: recorded.values.password };
      }
    }
    return null;
  };

  const toolDef = defineTool({
    name: "vault_list",
    description: [
      "List the Secret Vault items you may use for this user. Each one has a handle",
      "(vlt_…) that the secret tools take in place of a value: an API key, a website login,",
      "a passkey, a card, or an SSH credential (`ssh_key`, holding either an SSH private",
      "key or an SSH username + password, optionally paired with a remote sudo password,",
      "used with `vault_ssh`). A `sudo` item can hold a paired device's sudo password (used",
      'automatically by `secret_request` with `use: { kind: "sudo", device }`) and/or an SSH',
      "remote sudo/login password (with `hosts`, `sshItem`, or `sshUsername`, usable with",
      "`vault_ssh`).",
      "You only ever see names, types, services, sites, hosts, SSH auth modes/public keys/fingerprints,",
      "the handle and whether each has a username, password, passphrase, sudo password, or MFA, never a value.",
      "Filter by `type`, or search with `query` over the name, service, sites, hosts,",
      "SSH username or fingerprint. An item the user added from a chat card",
      "(`secret_request` with `item`) is listed here too: after it is saved, list it to find",
      "its handle, then use the handle with the secret tools.",
    ].join(" "),
    params: z
      .object({
        type: z
          .enum(["api_key", "login", "passkey", "card", "sudo", "ssh_key"])
          .optional(),
        query: z.string().min(1).max(128).optional(),
      })
      .strict(),
    targetable: false,
    // Reading the user's own metadata changes nothing and carries no outside content.
    risk: "read",
  });

  /** The metadata `vault_list` shows: nothing derived from a value. */
  const viewOf = (item: VaultItem): Record<string, unknown> =>
    compact({
      id: item.id,
      type: item.type,
      name: stripInvisible(item.name),
      service: item.service,
      hosts: item.hosts,
      envName: item.envName,
      sites: item.sites,
      device: item.device,
      sshItem: item.sshItem,
      sshUsername: item.sshUsername,
      sudoUsesSshPassword: item.sudoUsesSshPassword,
      sshAuth: item.sshAuth,
      publicKey: item.publicKey,
      fingerprint: item.fingerprint,
      keyType: item.keyType,
      hasPassphrase: item.hasPassphrase,
      hasSudoPassword: item.hasSudoPassword,
      hasUsername: item.hasUsername ?? false,
      hasPassword: item.hasPassword ?? false,
      hasTotp: item.hasTotp ?? false,
      rpId: item.rpId,
      brand: item.brand,
      last4: item.last4,
      expiresAt: item.expiresAt,
    });

  const searchText = (item: VaultItem): string =>
    [
      item.name,
      item.service ?? "",
      ...(item.sites ?? []).map((s) => s.host),
      ...(item.hosts ?? []),
      item.sshUsername ?? "",
      item.sshAuth ?? "",
      item.fingerprint ?? "",
      item.keyType ?? "",
    ]
      .join(" ")
      .toLowerCase();

  const tool: HubTool = {
    def: toolDef,
    source: "hub",
    taints: false,
    async run(raw, ctx): Promise<HubToolResult> {
      const parsed = toolDef.params.safeParse(raw);
      if (!parsed.success) {
        return toolError("invalid_args", "vault_list: invalid arguments");
      }
      // A shared bot acting for someone else never sees their vault (design: "no shared
      // bot acting for someone else ever sees them", INV-03); only the user's own bots do.
      if (ctx.bot.userId !== ctx.userId) {
        return {
          status: "ok",
          ...clipOutput("No vault items are available to you here.", 64),
        };
      }
      const query = parsed.data.query?.toLowerCase();
      const offered = listItems(ctx.userId)
        .filter(
          (item) =>
            item.status === "active" &&
            (item.bots === "all" || item.bots.includes(ctx.bot.id)),
        )
        .filter(
          (item) =>
            (parsed.data.type === undefined ||
              item.type === parsed.data.type) &&
            (query === undefined || searchText(item).includes(query)),
        )
        .map(viewOf);
      const text =
        offered.length === 0
          ? "No vault items are available to you here."
          : JSON.stringify(offered);
      return { status: "ok", ...clipOutput(text, LIMITS.toolOutput) };
    },
  };

  /** The caller's own handlers; the step-up wrapper is added in accounts/index.ts. */
  const methods: NonNullable<
    PeerHandler<typeof ClientToHub, ClientConnection>["methods"]
  > = {
    "vault.list": (conn) => ({ items: listItems(conn.identity.userId) }),

    "vault.add": (conn, p) => ({
      item: vaultAdd.add(conn.identity.userId, {
        type: p.type,
        fields: p.fields,
        values: p.values,
        source: "settings",
        ...(p.expiresIn !== undefined ? { expiresIn: p.expiresIn } : {}),
      }),
    }),

    "vault.update": (conn, p) => {
      const userId = conn.identity.userId;
      const at = now();
      const current = repo.get(userId, p.id, at);
      if (!current) {
        // A listed H-61 secret exists but its binding is the card's, so it can't change
        // (SV-02): it can be deleted and added again as a vault item.
        if (secrets.getSecret(userId, p.id)) {
          throw new RpcError(
            ErrorCode.Conflict,
            "a legacy secret's binding can't change; delete it and add a vault item",
          );
        }
        throw notFound();
      }
      const rawPatch = p.fields ?? {};
      const nextHosts =
        rawPatch.hosts === null ? undefined : (rawPatch.hosts ?? current.hosts);
      const nextDevice =
        rawPatch.device === null
          ? undefined
          : (rawPatch.device ?? current.device);
      const nextSshItem =
        rawPatch.sshItem === null
          ? undefined
          : (rawPatch.sshItem ?? current.sshItem);
      const nextSshUsername =
        rawPatch.sshUsername === null
          ? undefined
          : (rawPatch.sshUsername ?? current.sshUsername);
      const nextSudoUsesSshPassword =
        rawPatch.sudoUsesSshPassword === null
          ? undefined
          : (rawPatch.sudoUsesSshPassword ?? current.sudoUsesSshPassword);
      const patch: Partial<PlainFields> = {
        ...(rawPatch.name !== undefined ? { name: rawPatch.name } : {}),
        ...(rawPatch.bots !== undefined ? { bots: rawPatch.bots } : {}),
        ...(rawPatch.service !== undefined
          ? { service: rawPatch.service }
          : {}),
        ...(rawPatch.hosts !== undefined && rawPatch.hosts !== null
          ? { hosts: rawPatch.hosts }
          : {}),
        ...(rawPatch.envName !== undefined
          ? { envName: rawPatch.envName }
          : {}),
        ...(rawPatch.sites !== undefined ? { sites: rawPatch.sites } : {}),
        ...(rawPatch.useFor !== undefined ? { useFor: rawPatch.useFor } : {}),
        ...(rawPatch.device !== undefined && rawPatch.device !== null
          ? { device: rawPatch.device }
          : {}),
        ...(rawPatch.sshItem !== undefined && rawPatch.sshItem !== null
          ? { sshItem: rawPatch.sshItem }
          : {}),
        ...(rawPatch.sshUsername !== undefined && rawPatch.sshUsername !== null
          ? { sshUsername: rawPatch.sshUsername }
          : {}),
        ...(rawPatch.sudoUsesSshPassword !== undefined &&
        rawPatch.sudoUsesSshPassword !== null
          ? { sudoUsesSshPassword: rawPatch.sudoUsesSshPassword }
          : {}),
      };
      // `fields.bots` has no default (SV-01, #452): absent leaves the item's bots alone,
      // `"all"` or a list replaces them.
      const merged: PlainFields = {
        name: patch.name ?? current.name,
        bots: patch.bots ?? current.bots,
        ...((patch.service ?? current.service)
          ? { service: patch.service ?? current.service }
          : {}),
        ...(nextHosts !== undefined ? { hosts: nextHosts } : {}),
        ...((patch.envName ?? current.envName)
          ? { envName: patch.envName ?? current.envName }
          : {}),
        ...((patch.sites ?? current.sites)
          ? { sites: patch.sites ?? current.sites }
          : {}),
        ...((patch.useFor ?? current.useFor)
          ? { useFor: patch.useFor ?? current.useFor }
          : {}),
        ...(nextDevice !== undefined ? { device: nextDevice } : {}),
        ...(nextSshItem !== undefined ? { sshItem: nextSshItem } : {}),
        ...(nextSshUsername !== undefined
          ? { sshUsername: nextSshUsername }
          : {}),
        ...(nextSudoUsesSshPassword !== undefined
          ? { sudoUsesSshPassword: nextSudoUsesSshPassword }
          : {}),
      };

      const values =
        p.values === undefined
          ? undefined
          : valuesForAdd(current.type, p.values, options.logger);
      const needStored =
        values !== undefined
          ? current.type === "api_key"
          : (current.type === "sudo" &&
              (nextSshItem !== undefined ||
                (nextHosts !== undefined && nextHosts.length > 0))) ||
            (current.type === "ssh_key" &&
              rawPatch.sudoUsesSshPassword !== undefined);
      const stored = needStored
        ? storedValuesOf(userId, current.id)
        : undefined;
      let nextValues = values;
      if (
        values?.type === "api_key" &&
        values.note === undefined &&
        stored?.type === "api_key" &&
        stored.note !== undefined
      ) {
        // SV-11 review: the simplified form sends only `{type, key}`. A rename must not
        // delete a note the form never showed, and a key change keeps it too.
        nextValues = { ...values, note: stored.note };
      }
      const keyUpdate = nextValues?.type === "api_key" ? nextValues : undefined;
      // The env names the user's other active keys hold, this item excluded, so a
      // re-derived name stays unique (SV-11).
      const takenEnvNames = repo
        .list(userId, at, LIMITS.list)
        .filter(
          (item) =>
            item.id !== current.id &&
            item.type === "api_key" &&
            item.status === "active" &&
            item.envName !== undefined,
        )
        .map((item) => item.envName as string);
      const plain =
        keyUpdate === undefined
          ? merged
          : fieldsForKeyEdit(
              current,
              patch,
              merged.name,
              keyUpdate.key,
              stored,
            );
      const sudoPwForCheck =
        current.type === "sudo"
          ? nextValues?.type === "sudo"
            ? nextValues.password
            : stored?.type === "sudo"
              ? stored.password
              : undefined
          : undefined;
      const fields = resolveFields(current.type, plain, {
        ...(nextValues?.type === "passkey"
          ? { passkeyRpId: nextValues.rpId }
          : {}),
        ...(sudoPwForCheck !== undefined
          ? { sudoPasswordMultiline: /[\r\n]/.test(sudoPwForCheck) }
          : {}),
        ...(current.type === "ssh_key"
          ? {
              sshAuth:
                nextValues?.type === "ssh_key"
                  ? nextValues.password !== undefined
                    ? ("password" as const)
                    : ("key" as const)
                  : (current.sshAuth ??
                    (current.hasPassword
                      ? ("password" as const)
                      : ("key" as const))),
            }
          : {}),
        ...(keyUpdate === undefined
          ? {}
          : { key: keyUpdate.key, takenEnvNames }),
        ownsDevice: (deviceId) =>
          options.ownsDevice?.(userId, deviceId) === true,
        ownsSshItem: (sshItemId) => {
          const target = repo.get(userId, sshItemId, at);
          return target !== null && target.type === "ssh_key";
        },
      });
      const derived =
        nextValues === undefined ? undefined : derive(nextValues, fields);
      let expiresAt = current.expiresAt;
      if (p.expiresIn === null) expiresAt = undefined;
      else if (p.expiresIn !== undefined) expiresAt = at + p.expiresIn * 1000;

      const item = stream.commit((emit) => {
        if (nextValues !== undefined) {
          const sealed = JSON.stringify(nextValues);
          const replaced = vault.replace(
            userId,
            current.id,
            VAULT_ITEM_KIND,
            sealed,
          );
          if (!replaced) throw notFound();
        }
        const updated = buildItem({
          ...fields,
          ...(derived ?? {
            hasUsername: current.hasUsername ?? false,
            hasPassword: current.hasPassword ?? false,
            hasTotp: current.hasTotp ?? false,
            hasNote: current.hasNote ?? false,
            ...(current.rpId !== undefined ? { rpId: current.rpId } : {}),
            ...(current.brand !== undefined ? { brand: current.brand } : {}),
            ...(current.last4 !== undefined ? { last4: current.last4 } : {}),
            ...(current.sshAuth !== undefined
              ? { sshAuth: current.sshAuth }
              : {}),
            ...(current.publicKey !== undefined
              ? { publicKey: current.publicKey }
              : {}),
            ...(current.fingerprint !== undefined
              ? { fingerprint: current.fingerprint }
              : {}),
            ...(current.keyType !== undefined
              ? { keyType: current.keyType }
              : {}),
            ...(current.hasPassphrase !== undefined
              ? { hasPassphrase: current.hasPassphrase }
              : {}),
            ...(current.type === "ssh_key"
              ? {
                  hasSudoPassword:
                    rawPatch.sudoUsesSshPassword !== undefined
                      ? (stored?.type === "ssh_key" &&
                          stored.sudoPassword !== undefined) ||
                        fields.sudoUsesSshPassword === true
                      : current.hasSudoPassword,
                }
              : current.hasSudoPassword !== undefined
                ? { hasSudoPassword: current.hasSudoPassword }
                : {}),
          }),
          id: current.id,
          type: current.type,
          status: current.status,
          source: current.source,
          ...(current.botId !== undefined ? { botId: current.botId } : {}),
          createdAt: current.createdAt,
          updatedAt: at,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          ...(current.lastUsedAt !== undefined
            ? { lastUsedAt: current.lastUsedAt }
            : {}),
        });
        repo.update(userId, updated);
        audit(
          userId,
          "vault.updated",
          { handle: updated.id, name: updated.name },
          at,
        );
        emit(userId, { type: "vault.changed", data: { item: updated } });
        return updated;
      });
      return { item };
    },

    "vault.reveal": (conn, p) => {
      const userId = conn.identity.userId;
      const at = now();
      const item = repo.get(userId, p.id, at);
      if (!item) throw notFound();
      const blob = vault.get(userId, item.id);
      if (blob === null) throw notFound();
      const values = parseStored(
        VaultValues,
        "vault item",
        item.id,
        readJson(blob, "vault item", item.id, "values"),
      );
      audit(userId, "vault.revealed", { handle: item.id, name: item.name }, at);
      const totp =
        values.type === "login" && values.totp !== undefined
          ? totpAt(values.totp, at)
          : null;
      return { values, ...(totp ? { totp } : {}) };
    },

    "vault.delete": (conn, p) => {
      const userId = conn.identity.userId;
      const at = now();
      const gone: string[] = [];
      stream.commit((emit) => {
        for (const id of p.ids) {
          const item = repo.peek(userId, id);
          if (item) {
            if (!repo.remove(userId, id)) continue;
            vault.delete(userId, id);
            audit(
              userId,
              "vault.deleted",
              { handle: item.id, name: item.name },
              at,
            );
            gone.push(id);
            continue;
          }
          // An H-61 secret listed as a legacy item: its vault entry owns the row
          // (`user_secrets.id` cascades from `vault_entries`), so one delete removes both.
          const secret = secrets.getSecret(userId, id);
          if (secret && vault.delete(userId, id)) {
            audit(
              userId,
              "vault.deleted",
              { handle: id, name: secret.label },
              at,
            );
            gone.push(id);
          }
        }
        emitRemoved(emit, userId, gone);
      });
      return { deleted: gone.length };
    },

    "vault.revoke": (conn, p) => {
      const userId = conn.identity.userId;
      const at = now();
      const status = p.revoked ? "revoked" : "active";
      let changed = 0;
      stream.commit((emit) => {
        for (const id of p.ids) {
          const item = repo.peek(userId, id);
          if (!item || item.status === status) continue;
          if (!repo.setStatus(userId, id, status, at)) continue;
          const updated = VaultItem.parse({ ...item, status, updatedAt: at });
          audit(
            userId,
            "vault.revoked",
            { handle: updated.id, name: updated.name, revoked: p.revoked },
            at,
          );
          emit(userId, { type: "vault.changed", data: { item: updated } });
          changed++;
        }
      });
      return { changed };
    },

    "secret.saveToVault": (conn, p) => {
      const userId = conn.identity.userId;
      if (!options.quarantine.keepInVault) throw notFound();
      const result = options.quarantine.keepInVault(
        userId,
        p.quarantineId,
        (value, meta, emit) => {
          const explicitName = p.name?.trim();
          const name = (explicitName || meta.label || "Saved secret").slice(
            0,
            128,
          );
          // SV-11: when the caller did not supply a custom name, detect only from the
          // credential prefix (`""` name) so heuristic detector labels like
          // "OpenAI-style key" never mis-bind ambiguous bare `sk-…` keys to OpenAI.
          const detectedService = explicitName
            ? undefined
            : (detectService(value, "")?.id ?? "custom");
          return vaultAdd.inCommit(emit, userId, {
            type: "api_key",
            fields: {
              name,
              ...(detectedService !== undefined
                ? { service: detectedService }
                : {}),
            },
            values: { type: "api_key", key: value },
            source: "quarantine",
            ...(meta.botId !== null ? { botId: meta.botId } : {}),
          });
        },
      );
      return result.saved !== undefined
        ? { status: result.status, item: result.saved }
        : { status: result.status };
    },

    "vault.purge": (conn) => {
      const userId = conn.identity.userId;
      const at = now();
      const { items, legacy } = stream.commit((emit) => {
        const items = repo.removeAll(userId);
        const legacy = secrets.listAllSecrets(userId);
        for (const item of items) vault.delete(userId, item.id);
        for (const secret of legacy) vault.delete(userId, secret.handle);
        const ids = [
          ...items.map((item) => item.id),
          ...legacy.map((secret) => secret.handle),
        ];
        emitRemoved(emit, userId, ids);
        audit(
          userId,
          "vault.purged",
          { items: items.length, legacy: legacy.length },
          at,
        );
        return { items, legacy };
      });
      // Their own path, so each discard is a `secret.quarantineResolved` event as well.
      const quarantines = options.quarantine.discardAll(userId);
      return { deleted: items.length + legacy.length + quarantines };
    },

    "vault.ssh.generate": (conn, p) => {
      const generated = generateSshKeypair(p.name);
      return {
        item: vaultAdd.add(conn.identity.userId, {
          type: "ssh_key",
          fields: {
            name: p.name,
            ...(p.sshUsername !== undefined
              ? { sshUsername: p.sshUsername }
              : {}),
            ...(p.hosts !== undefined ? { hosts: p.hosts } : {}),
            ...(p.bots !== undefined ? { bots: p.bots } : {}),
          },
          values: {
            type: "ssh_key",
            privateKey: generated.privateKey,
            publicKey: generated.publicKey,
            ...(p.sudoPassword !== undefined
              ? { sudoPassword: p.sudoPassword }
              : {}),
            ...(p.note !== undefined ? { note: p.note } : {}),
          },
          source: "settings",
          ...(p.expiresIn !== undefined ? { expiresIn: p.expiresIn } : {}),
        }),
      };
    },
  };

  /**
   * Deletes everything past its expiry, row and vault entry, and tells its owner. Called
   * every {@link VAULT_SWEEP_MS} from assemble.ts, and by tests directly.
   */
  function sweep(): number {
    const at = now();
    const byUser = new Map<UserId, string[]>();
    for (const row of repo.expired(at)) {
      const ids = byUser.get(row.userId) ?? [];
      ids.push(row.id);
      byUser.set(row.userId, ids);
    }
    let removed = 0;
    for (const [userId, ids] of byUser) {
      stream.commit((emit) => {
        const gone: string[] = [];
        for (const id of ids) {
          if (!repo.remove(userId, id)) continue;
          vault.delete(userId, id);
          gone.push(id);
          removed++;
        }
        emitRemoved(emit, userId, gone);
      });
    }
    return removed;
  }

  return {
    tool,
    handler: { client: { methods } } as {
      client: PeerHandler<typeof ClientToHub, ClientConnection>;
    },
    sweep,
    /** The caller's items as the list and the tool see them (tests, later use paths). */
    list: listItems,
    /** SV-05: the one way a bot uses an item, by handle, with every rule applied. */
    resolveForBot,
    sudoForBot,
    sshSudoForBot,
    /** OB-69: the owner's own key use, without a bot (capability test and Hub-level use). */
    resolveForOwner,
    /** SV-05: the API keys `web_search` can use, newest first. */
    webSearchItems,
    /**
     * SV-11: remembers a host a person approved for a key, on the first use that named it.
     * Appends it, touches `updatedAt`, and audits the binding (the name and the host, never
     * a value). False when the item is gone, revoked, not an API key, or already full.
     */
    bindHost(userId: UserId, id: string, host: string, at: number): boolean {
      const parsedHost = SecretHost.safeParse(host);
      if (!parsedHost.success) return false;
      const item = repo.get(userId, id, at);
      if (item === null || item.type !== "api_key" || item.status !== "active")
        return false;
      const hosts = item.hosts ?? [];
      if (hosts.includes(parsedHost.data)) return true;
      // `VaultItemFields.hosts` is capped at 16; a 17th binding is refused, not stored.
      if (hosts.length >= 16) return false;
      return stream.commit((emit) => {
        const updated = buildItem({
          ...item,
          hosts: [...hosts, parsedHost.data],
          updatedAt: at,
        });
        if (!repo.update(userId, updated)) return false;
        audit(
          userId,
          "vault.hostBound",
          { handle: updated.id, name: updated.name, host: parsedHost.data },
          at,
        );
        emit(userId, { type: "vault.changed", data: { item: updated } });
        return true;
      });
    },
    /**
     * SV-08: adds an item through the same path as `vault.add`, for a bot-created passkey.
     * Internal to the Hub (no client method), so a browser may store the credential it
     * just made without a person typing it into a card.
     */
    add: (userId: UserId, input: VaultAddInput): VaultItem =>
      vaultAdd.add(userId, input),
    /**
     * CN-04a: deletes one item a Hub subsystem owns (a connector's mailbox password or
     * calendar URL) through the same path as `vault.delete`: the row, the sealed values,
     * the audit row and the event. False for an unknown item or someone else's (alike).
     */
    removeOwned(userId: UserId, id: string): boolean {
      const at = now();
      return stream.commit((emit) => {
        const item = repo.peek(userId, id);
        if (!item || !repo.remove(userId, id)) return false;
        vault.delete(userId, id);
        audit(
          userId,
          "vault.deleted",
          { handle: item.id, name: item.name },
          at,
        );
        emitRemoved(emit, userId, [item.id]);
        return true;
      });
    },
    /**
     * SV-08: records a passkey's new signature counter after an assertion. Narrow on
     * purpose: only an active passkey's sealed values change, never its metadata or handle,
     * and no client RPC reaches it.
     */
    recordPasskeyCounter(
      userId: UserId,
      id: string,
      signCount: number,
    ): boolean {
      const at = now();
      let item: VaultItem | null;
      try {
        item = repo.get(userId, id, at);
      } catch {
        return false;
      }
      if (item === null || item.type !== "passkey" || item.status !== "active")
        return false;
      let values: VaultValues;
      try {
        const blob = vault.get(userId, item.id);
        if (blob === null) return false;
        values = parseStored(
          VaultValues,
          "vault item",
          item.id,
          readJson(blob, "vault item", item.id, "values"),
        );
      } catch {
        return false;
      }
      if (values.type !== "passkey") return false;
      // A counter that went backwards is a sign of a cloned or hostile node; keep the
      // stored one rather than rewinding the record.
      if (
        !Number.isInteger(signCount) ||
        signCount < values.counter ||
        signCount > 0xffffffff
      ) {
        return false;
      }
      try {
        return vault.replace(
          userId,
          item.id,
          VAULT_ITEM_KIND,
          JSON.stringify({ ...values, counter: signCount }),
        );
      } catch {
        // The sign-in happened even if the counter could not be re-sealed; the tool still
        // reports it rather than turning a success into an error.
        return false;
      }
    },
  };
}

export type VaultItems = ReturnType<typeof createVaultItems>;
