/**
 * Secret Vault items (SV-02, SV-04, SV-05, SV-11, SV-12): `vault.*` RPC methods, expiry
 * sweep, `vault_list` tool, and bot/owner resolution paths.
 *
 * One metadata row + one sealed `vault_entries` JSON blob under the same `vlt_…` id.
 * Events, audit rows, and `vault_list` never expose secret values (INV-07). SSH private
 * keys are inspected/generated asynchronously via `ssh.ts` before entering SQLite commits.
 */
import type { Database } from "bun:sqlite";
import { isIP } from "node:net";
import {
  type BotId,
  type ClientToHub,
  type DeviceId,
  defineTool,
  ErrorCode,
  LIMITS,
  parseApiKeyHost,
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
import { canonicalHost } from "../secrets/exec-helpers.ts";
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
  normalizeSshPrivateKey,
  sshHostAllowed,
} from "./ssh.ts";
import { totpAt } from "./totp.ts";

export interface VaultUseContext {
  userId: UserId;
  bot: { id: BotId; userId: UserId };
}

export interface VaultUseOptions<T extends VaultItemType = VaultItemType> {
  type: T;
  tool: string;
  record?: boolean;
}

export type VaultValuesOf<T extends VaultItemType> = Extract<
  VaultValues,
  { type: T }
>;

export type VaultUse<T extends VaultItemType = VaultItemType> =
  | { item: VaultItem; values: VaultValuesOf<T> }
  | { error: string };

export const VAULT_ITEM_KIND = "vault_item";
export const VAULT_SWEEP_MS = 60_000;
export const SEARCH_SERVICES: ReadonlySet<string> = new Set([
  "tavily",
  "brave",
  "exa",
]);

export type OwnsDevice = (userId: UserId, deviceId: DeviceId) => boolean;

const article = (type: VaultItemType): "an" | "a" =>
  type === "api_key" || type === "ssh_key" ? "an" : "a";

export interface VaultItemsOptions {
  db: Database;
  vault: Pick<Vault, "put" | "get" | "delete" | "replace">;
  stream: Pick<EventStream, "commit">;
  audit: Pick<AuditRepo, "open" | "close">;
  quarantine: Pick<Quarantine, "discardAll"> &
    Partial<Pick<Quarantine, "keepInVault">>;
  logger: Logger;
  ownsDevice?: OwnsDevice | undefined;
  /** Called whenever a vault secret's host bindings or active status changes (e.g. invalidate approval caches). */
  onSecretPolicyChanged?: (userId: UserId, handle?: SecretHandle) => void;
  now?: () => number;
}

interface PlainFields {
  name: string;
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
const invalid = (field: string, why: string) =>
  new RpcError(ErrorCode.InvalidParams, `${field}: ${why}`);

function zodFields(
  issues: readonly { path: PropertyKey[] }[],
  fallback: string,
) {
  return (
    [...new Set(issues.map((i) => i.path.join(".")))].join(", ") || fallback
  );
}

/** Card brand inferred from leading digits (`visa`, `amex`, `discover`, `mastercard`, `card`). */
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

/** Asynchronously inspect SSH private keys so sync commits never block on `ssh-keygen`. */
async function prepareSshValues(
  values: VaultValues,
  logger?: Logger,
): Promise<VaultValues> {
  if (values.type !== "ssh_key" || values.privateKey === undefined) {
    return values;
  }
  const inspected = await inspectSshPrivateKey(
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

function normalizeValues(values: VaultValues, logger?: Logger): VaultValues {
  if (values.type === "card") {
    return { ...values, number: digitsOnly(values.number) };
  }
  if (values.type === "ssh_key" && values.privateKey !== undefined) {
    if (!values.publicKey) {
      throw invalid(
        "values.publicKey",
        "SSH private keys must be inspected before storage",
      );
    }
    return {
      ...values,
      privateKey: normalizeSshPrivateKey(values.privateKey, logger),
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
              if (!values.publicKey) {
                throw invalid(
                  "values.publicKey",
                  "SSH private keys must be inspected before storage",
                );
              }
              const info = fingerprintOfPublicKey(values.publicKey);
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

interface ResolveOptions {
  key?: string | undefined;
  hostsExplicit?: boolean | undefined;
  takenEnvNames?: readonly string[] | undefined;
  passkeyRpId?: string | undefined;
  sshAuth?: "key" | "password" | undefined;
  ownsDevice?: ((deviceId: DeviceId) => boolean) | undefined;
  ownsSshItem?: ((id: SecretHandle) => boolean) | undefined;
  sudoPasswordMultiline?: boolean | undefined;
}

function normalizeApiKeyHosts(rawHosts: readonly string[]): string[] {
  if (rawHosts.length > 16) {
    throw invalid("fields.hosts", "at most 16 allowed sites");
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawHosts) {
    const parsed = parseApiKeyHost(raw);
    if (!parsed.ok) {
      throw invalid("fields.hosts", parsed.message);
    }
    const canonical = canonicalHost(parsed.host);
    if (canonical === null) {
      throw invalid(
        "fields.hosts",
        "enter a valid domain name or https:// URL",
      );
    }
    const bare = canonical.split(":")[0] ?? "";
    if (isIP(bare) !== 0) {
      throw invalid("fields.hosts", "IP addresses aren't allowed for API keys");
    }
    if (seen.has(canonical)) {
      throw invalid("fields.hosts", "duplicate host");
    }
    seen.add(canonical);
    normalized.push(canonical);
  }
  return normalized;
}

function validateSshOrSudoHosts(rawHosts: readonly string[]): string[] {
  if (rawHosts.length > 16) {
    throw invalid("fields.hosts", "at most 16 hosts");
  }
  for (const raw of rawHosts) {
    if (!SecretHost.safeParse(raw).success) {
      throw invalid("fields.hosts", "enter valid host names or IP addresses");
    }
  }
  return [...rawHosts];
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
      const explicit =
        fields.service === undefined ? undefined : vaultService(fields.service);
      const detected =
        fields.service === undefined && options.key !== undefined
          ? detectService(options.key, fields.name)
          : undefined;
      const known = explicit ?? detected;
      const normalizedHosts =
        fields.hosts !== undefined
          ? normalizeApiKeyHosts(fields.hosts)
          : undefined;
      if (known !== undefined && known.id !== "custom") {
        const resolvedHosts =
          options.hostsExplicit === true
            ? normalizedHosts
            : normalizedHosts !== undefined && normalizedHosts.length > 0
              ? normalizedHosts
              : [...known.hosts];
        return {
          ...base,
          service: known.id,
          ...(resolvedHosts !== undefined && resolvedHosts.length > 0
            ? { hosts: resolvedHosts }
            : {}),
          envName: fields.envName ?? known.env,
          useFor: fields.useFor ?? [...known.powers],
        };
      }
      return {
        ...base,
        service: "custom",
        ...(normalizedHosts !== undefined && normalizedHosts.length > 0
          ? { hosts: normalizedHosts }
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
      const validHosts =
        fields.hosts !== undefined && fields.hosts.length > 0
          ? validateSshOrSudoHosts(fields.hosts)
          : undefined;
      const hasHosts = validHosts !== undefined && validHosts.length > 0;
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
        ...(hasHosts ? { hosts: validHosts } : {}),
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
      const validHosts =
        fields.hosts !== undefined && fields.hosts.length > 0
          ? validateSshOrSudoHosts(fields.hosts)
          : undefined;
      return {
        ...base,
        ...(fields.sshUsername !== undefined
          ? { sshUsername: fields.sshUsername }
          : {}),
        ...(validHosts !== undefined && validHosts.length > 0
          ? { hosts: validHosts }
          : {}),
        ...(options.sshAuth === "password" &&
        fields.sudoUsesSshPassword === true
          ? { sudoUsesSshPassword: true }
          : {}),
      };
    }
  }
}

function fieldsForKeyEdit(
  current: VaultItem,
  patch: Partial<PlainFields>,
  name: string,
  key: string,
  stored: VaultValues | undefined,
  hostsCleared: boolean,
): { fields: PlainFields; keepCurrent: boolean } {
  const previousKey = stored?.type === "api_key" ? stored.key : undefined;
  const sameKey = previousKey !== undefined && previousKey === key;
  const detected = sameKey ? undefined : detectService(key, name);
  const keep = sameKey || detected?.id === current.service;
  const hosts = hostsCleared
    ? undefined
    : (patch.hosts ?? (keep ? current.hosts : undefined));
  return {
    keepCurrent: keep,
    fields: compact({
      name,
      bots: patch.bots ?? current.bots,
      service: patch.service ?? (keep ? current.service : undefined),
      hosts,
      envName: patch.envName ?? (keep ? current.envName : undefined),
      useFor: patch.useFor ?? (keep ? current.useFor : undefined),
    }) as unknown as PlainFields,
  };
}

function buildItem(raw: Record<string, unknown>): VaultItem {
  const parsed = VaultItem.safeParse(raw);
  if (!parsed.success) {
    throw invalid(
      zodFields(parsed.error.issues, "(item)"),
      "the item can't be stored",
    );
  }
  return parsed.data;
}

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

function valuesForAdd(
  type: VaultItemType,
  raw: unknown,
  logger?: Logger,
): VaultValues {
  const parsed = VaultValues.safeParse(raw);
  if (!parsed.success) {
    throw invalid(
      zodFields(parsed.error.issues, "values"),
      "the values can't be stored",
    );
  }
  if (parsed.data.type !== type) {
    throw invalid("values.type", `must be ${type}`);
  }
  return normalizeValues(parsed.data, logger);
}

function readStoredValues(
  vault: Pick<Vault, "get">,
  userId: UserId,
  id: string,
): VaultValues | undefined {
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
}

export interface VaultAddInput {
  type: VaultItemType;
  fields: VaultItemFields;
  values: VaultValues;
  expiresIn?: number | undefined;
  source: "settings" | "chat" | "quarantine";
  botId?: BotId | undefined;
}

export interface VaultAddOptions {
  db: Database;
  vault: Pick<Vault, "put">;
  stream: Pick<EventStream, "commit">;
  audit: Pick<AuditRepo, "open" | "close">;
  logger?: Logger | undefined;
  ownsDevice?: OwnsDevice | undefined;
  now?: () => number;
}

/** Shared item creation path used by `vault.add`, `secret.submit`, and `secret.saveToVault`. */
export function createVaultAdd(options: VaultAddOptions) {
  const repo = vaultItemsRepo(options.db);
  const now = options.now ?? Date.now;

  const takenEnvs = (userId: UserId, at: number, excludeId?: string) =>
    repo
      .list(userId, at, LIMITS.list)
      .filter(
        (item) =>
          item.id !== excludeId &&
          item.type === "api_key" &&
          item.status === "active" &&
          item.envName !== undefined,
      )
      .map((item) => item.envName as string);

  const inCommit = (
    emit: Emit,
    userId: UserId,
    input: VaultAddInput,
  ): VaultItem => {
    const at = now();
    const values = valuesForAdd(input.type, input.values, options.logger);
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
      takenEnvNames: takenEnvs(userId, at),
      ownsDevice: (deviceId) => options.ownsDevice?.(userId, deviceId) === true,
      ownsSshItem: (sshItemId) => {
        const target = repo.get(userId, sshItemId, at);
        return target !== null && target.type === "ssh_key";
      },
    });
    const derived = derive(values, fields);
    const expiresAt =
      input.expiresIn === undefined ? undefined : at + input.expiresIn * 1000;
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
      {
        handle: created.id,
        name: created.name,
        ...(created.type === "api_key" && created.hosts !== undefined
          ? { hosts: created.hosts }
          : {}),
      },
      at,
    );
    emit(userId, { type: "vault.changed", data: { item: created } });
    return created;
  };

  return {
    add(userId: UserId, input: VaultAddInput): VaultItem {
      return options.stream.commit((emit) => inCommit(emit, userId, input));
    },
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

  const listItems = (userId: UserId): VaultItem[] => {
    const at = now();
    const own = repo.list(userId, at, LIMITS.list);
    const legacy = secrets.listAllSecrets(userId).map(legacyItem);
    return [...own, ...legacy]
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
      .slice(0, LIMITS.list);
  };

  /** Unified lookup+authorization+optional recording for bot and owner item uses. */
  const resolveItem = <T extends VaultItemType>(
    userId: UserId,
    id: string,
    opts: VaultUseOptions<T>,
    bot?: { id: BotId; userId: UserId },
  ): VaultUse<T> => {
    const at = now();
    if (bot && bot.userId !== userId) {
      return {
        error:
          "this bot belongs to another user, so it can't use your vault items",
      };
    }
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
    if (bot && item.bots !== "all" && !item.bots.includes(bot.id)) {
      return { error: "this bot is not on that vault item's list" };
    }
    const values = readStoredValues(vault, userId, item.id);
    if (values === undefined) {
      return {
        error:
          vault.get(userId, item.id) === null
            ? "no vault item by that handle"
            : "that vault item's values could not be read",
      };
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
      {
        handle: item.id,
        name: item.name,
        ...(bot ? { botId: bot.id } : {}),
        tool: opts.tool,
      },
      at,
    );
    return { item: { ...item, lastUsedAt: at }, values: typed };
  };

  const resolveForBot = <T extends VaultItemType>(
    ctx: VaultUseContext,
    id: string,
    opts: VaultUseOptions<T>,
  ): VaultUse<T> => resolveItem(ctx.userId, id, opts, ctx.bot);

  const resolveForOwner = <T extends VaultItemType>(
    userId: UserId,
    id: string,
    opts: VaultUseOptions<T>,
  ): VaultUse<T> => resolveItem(userId, id, opts);

  const webSearchItems = (userId: UserId): VaultItem[] =>
    repo
      .list(userId, now(), LIMITS.list)
      .filter(
        (item) =>
          item.type === "api_key" &&
          item.status === "active" &&
          SEARCH_SERVICES.has(item.service ?? "") &&
          (item.useFor ?? []).includes("web_search"),
      );

  const activeBotSudoCandidates = (ctx: VaultUseContext): VaultItem[] =>
    ctx.bot.userId !== ctx.userId
      ? []
      : repo
          .list(ctx.userId, now(), LIMITS.list)
          .filter(
            (item) =>
              item.type === "sudo" &&
              item.status === "active" &&
              (item.bots === "all" || item.bots.includes(ctx.bot.id)),
          )
          .sort((a, b) => b.updatedAt - a.updatedAt);

  const sudoForBot = (
    ctx: VaultUseContext,
    deviceId: DeviceId,
  ): { item: VaultItem; password: string } | null => {
    for (const candidate of activeBotSudoCandidates(ctx).filter(
      (i) => i.device === deviceId,
    )) {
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

  const sshSudoForBot = (
    ctx: VaultUseContext,
    target: { sshItemId?: string | undefined; hostname: string; port: number },
  ): { item: VaultItem; password: string } | null => {
    const candidates = activeBotSudoCandidates(ctx);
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

  const applyUpdate = (
    userId: UserId,
    p: {
      id: string;
      fields?: Record<string, unknown> | undefined;
      values?: unknown;
      expiresIn?: number | null | undefined;
    },
    preparedValues: VaultValues | undefined,
  ): { item: VaultItem } => {
    const at = now();
    const current = repo.get(userId, p.id, at);
    if (!current) {
      if (secrets.getSecret(userId, p.id)) {
        throw new RpcError(
          ErrorCode.Conflict,
          "a legacy secret's binding can't change; delete it and add a vault item",
        );
      }
      throw notFound();
    }
    const rawPatch = (p.fields ?? {}) as {
      [K in keyof PlainFields]?: PlainFields[K] | null | undefined;
    };
    const hostsCleared =
      rawPatch.hosts === null ||
      (Array.isArray(rawPatch.hosts) && rawPatch.hosts.length === 0);
    const hostsExplicit = rawPatch.hosts !== undefined;
    const pickNullable = <K extends keyof PlainFields>(k: K) =>
      rawPatch[k] === null ? undefined : (rawPatch[k] ?? current[k]);
    const patch = compact({
      name: rawPatch.name ?? undefined,
      bots: rawPatch.bots ?? undefined,
      service: rawPatch.service ?? undefined,
      hosts: hostsCleared ? undefined : (rawPatch.hosts ?? undefined),
      envName: rawPatch.envName ?? undefined,
      sites: rawPatch.sites ?? undefined,
      useFor: rawPatch.useFor ?? undefined,
      device: rawPatch.device ?? undefined,
      sshItem: rawPatch.sshItem ?? undefined,
      sshUsername: rawPatch.sshUsername ?? undefined,
      sudoUsesSshPassword: rawPatch.sudoUsesSshPassword ?? undefined,
    }) as Partial<PlainFields>;
    const nextHosts = hostsCleared ? undefined : pickNullable("hosts");
    const nextSshItem = pickNullable("sshItem");
    const merged = compact({
      name: patch.name ?? current.name,
      bots: patch.bots ?? current.bots,
      service: patch.service ?? current.service,
      hosts: nextHosts,
      envName: patch.envName ?? current.envName,
      sites: patch.sites ?? current.sites,
      useFor: patch.useFor ?? current.useFor,
      device: pickNullable("device"),
      sshItem: nextSshItem,
      sshUsername: pickNullable("sshUsername"),
      sudoUsesSshPassword: pickNullable("sudoUsesSshPassword"),
    }) as unknown as PlainFields;

    const values =
      preparedValues === undefined
        ? undefined
        : valuesForAdd(current.type, preparedValues, options.logger);
    const needStored =
      values !== undefined
        ? current.type === "api_key"
        : (current.type === "sudo" &&
            (nextSshItem !== undefined ||
              (nextHosts !== undefined && nextHosts.length > 0))) ||
          (current.type === "ssh_key" &&
            rawPatch.sudoUsesSshPassword !== undefined);
    const stored = needStored
      ? readStoredValues(vault, userId, current.id)
      : undefined;
    let nextValues = values;
    if (
      values?.type === "api_key" &&
      values.note === undefined &&
      stored?.type === "api_key" &&
      stored.note !== undefined
    ) {
      nextValues = { ...values, note: stored.note };
    }
    const keyUpdate = nextValues?.type === "api_key" ? nextValues : undefined;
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
    const keyEdit =
      keyUpdate === undefined
        ? undefined
        : fieldsForKeyEdit(
            current,
            patch,
            merged.name,
            keyUpdate.key,
            stored,
            hostsCleared,
          );
    const plain = keyEdit === undefined ? merged : keyEdit.fields;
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
      ...(keyUpdate === undefined ? {} : { key: keyUpdate.key, takenEnvNames }),
      hostsExplicit:
        hostsExplicit ||
        (current.type === "api_key" &&
          (keyEdit === undefined || keyEdit.keepCurrent)),
      ownsDevice: (deviceId) => options.ownsDevice?.(userId, deviceId) === true,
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
        if (
          !vault.replace(
            userId,
            current.id,
            VAULT_ITEM_KIND,
            JSON.stringify(nextValues),
          )
        ) {
          throw notFound();
        }
      }
      const updated = buildItem(
        compact({
          ...fields,
          ...(derived ?? {
            hasUsername: current.hasUsername ?? false,
            hasPassword: current.hasPassword ?? false,
            hasTotp: current.hasTotp ?? false,
            hasNote: current.hasNote ?? false,
            rpId: current.rpId,
            brand: current.brand,
            last4: current.last4,
            sshAuth: current.sshAuth,
            publicKey: current.publicKey,
            fingerprint: current.fingerprint,
            keyType: current.keyType,
            hasPassphrase: current.hasPassphrase,
            hasSudoPassword:
              current.type === "ssh_key" &&
              rawPatch.sudoUsesSshPassword !== undefined
                ? (stored?.type === "ssh_key" &&
                    stored.sudoPassword !== undefined) ||
                  fields.sudoUsesSshPassword === true
                : current.hasSudoPassword,
          }),
          id: current.id,
          type: current.type,
          status: current.status,
          source: current.source,
          botId: current.botId,
          createdAt: current.createdAt,
          updatedAt: at,
          expiresAt,
          lastUsedAt: current.lastUsedAt,
        }),
      );
      repo.update(userId, updated);
      const prevHosts = current.hosts ?? [];
      const nextHostsList = updated.hosts ?? [];
      const prevHostSet = new Set(prevHosts);
      const nextHostSet = new Set(nextHostsList);
      const addedHosts = nextHostsList.filter((h) => !prevHostSet.has(h));
      const removedHosts = prevHosts.filter((h) => !nextHostSet.has(h));
      const hostsChanged =
        current.type === "api_key" &&
        (addedHosts.length > 0 || removedHosts.length > 0);
      audit(
        userId,
        "vault.updated",
        {
          handle: updated.id,
          name: updated.name,
          ...(hostsChanged
            ? { hosts: nextHostsList, addedHosts, removedHosts }
            : {}),
        },
        at,
      );
      if (hostsChanged) {
        audit(
          userId,
          "vault.hostsUpdated",
          {
            handle: updated.id,
            name: updated.name,
            added: addedHosts,
            removed: removedHosts,
            hosts: nextHostsList,
          },
          at,
        );
      }
      emit(userId, { type: "vault.changed", data: { item: updated } });
      return updated;
    });
    const prevHosts = current.hosts ?? [];
    const nextHostsList = item.hosts ?? [];
    const hostsOrBotsChanged =
      prevHosts.length !== nextHostsList.length ||
      prevHosts.some((h, i) => nextHostsList[i] !== h) ||
      JSON.stringify(current.bots) !== JSON.stringify(item.bots);
    if (hostsOrBotsChanged) {
      options.onSecretPolicyChanged?.(userId, item.id);
    }
    return { item };
  };

  const toolDef = defineTool({
    name: "vault_list",
    description: [
      "List the Secret Vault items you may use for this user. Each one has a handle",
      "(vlt_…) that the secret tools take in place of a value: an API key (call its HTTPS API directly from the Hub with `secret_http_request` — no device or shell needed, works in Sandboxed bots too — or pass it to a command with `vault_run`), a website login,",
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
    risk: "read",
  });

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

  const methods: NonNullable<
    PeerHandler<typeof ClientToHub, ClientConnection>["methods"]
  > = {
    "vault.list": (conn) => ({ items: listItems(conn.identity.userId) }),

    "vault.add": (conn, p) => {
      const addSync = (values: VaultValues) => ({
        item: vaultAdd.add(conn.identity.userId, {
          type: p.type,
          fields: p.fields,
          values,
          source: "settings",
          ...(p.expiresIn !== undefined ? { expiresIn: p.expiresIn } : {}),
        }),
      });
      if (p.values.type === "ssh_key" && p.values.privateKey !== undefined) {
        return prepareSshValues(p.values, options.logger).then(addSync);
      }
      return addSync(p.values);
    },

    "vault.update": (conn, p) => {
      if (p.values?.type === "ssh_key" && p.values.privateKey !== undefined) {
        return prepareSshValues(p.values, options.logger).then((prepared) =>
          applyUpdate(conn.identity.userId, p, prepared),
        );
      }
      return applyUpdate(conn.identity.userId, p, p.values);
    },

    "vault.reveal": (conn, p) => {
      const userId = conn.identity.userId;
      const at = now();
      const item = repo.get(userId, p.id, at);
      if (!item) throw notFound();
      const values = readStoredValues(vault, userId, item.id);
      if (values === undefined) throw notFound();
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
      if (gone.length > 0) {
        options.onSecretPolicyChanged?.(userId);
      }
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
      if (changed > 0) {
        options.onSecretPolicyChanged?.(userId);
      }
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
        emitRemoved(emit, userId, [
          ...items.map((item) => item.id),
          ...legacy.map((secret) => secret.handle),
        ]);
        audit(
          userId,
          "vault.purged",
          { items: items.length, legacy: legacy.length },
          at,
        );
        return { items, legacy };
      });
      const quarantines = options.quarantine.discardAll(userId);
      if (items.length + legacy.length > 0) {
        options.onSecretPolicyChanged?.(userId);
      }
      return { deleted: items.length + legacy.length + quarantines };
    },

    "vault.ssh.generate": async (conn, p) => {
      const generated = await generateSshKeypair(p.name);
      return {
        item: vaultAdd.add(conn.identity.userId, {
          type: "ssh_key",
          fields: compact({
            name: p.name,
            sshUsername: p.sshUsername,
            hosts: p.hosts,
            bots: p.bots,
          }) as VaultItemFields,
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
    list: listItems,
    peek: (userId: UserId, id: string): VaultItem | null =>
      repo.peek(userId, id),
    resolveForBot,
    sudoForBot,
    sshSudoForBot,
    resolveForOwner,
    webSearchItems,
    bindHost(userId: UserId, id: string, host: string, at: number): boolean {
      const parsedApiHost = parseApiKeyHost(host);
      if (!parsedApiHost.ok) return false;
      const canonical = canonicalHost(parsedApiHost.host);
      if (canonical === null) return false;
      const bare = canonical.split(":")[0] ?? "";
      if (isIP(bare) !== 0) return false;
      const parsedHost = SecretHost.safeParse(canonical);
      if (!parsedHost.success) return false;
      const item = repo.get(userId, id, at);
      if (item === null || item.type !== "api_key" || item.status !== "active")
        return false;
      const hosts = item.hosts ?? [];
      if (hosts.includes(parsedHost.data)) return true;
      if (hosts.length >= 16) return false;
      const bound = stream.commit((emit) => {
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
      if (bound) {
        options.onSecretPolicyChanged?.(userId, item.id);
      }
      return bound;
    },
    add: (userId: UserId, input: VaultAddInput): VaultItem =>
      vaultAdd.add(userId, input),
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
      const values = readStoredValues(vault, userId, item.id);
      if (values?.type !== "passkey") return false;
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
        return false;
      }
    },
  };
}

export type VaultItems = ReturnType<typeof createVaultItems>;
