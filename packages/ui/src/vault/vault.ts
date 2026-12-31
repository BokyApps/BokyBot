/**
 * SV-03: the text and form helpers the Secret Vault section shares. Pure, so every rule
 * below is testable without a DOM.
 *
 * Three things it must hold (docs/design/secret-vault.md, "The Settings section"):
 * - a value never appears in a list, a search result or an error sentence: validating a
 *   draft returns a fixed sentence naming the field, never the text that failed;
 * - a form is checked against the protocol's own schemas before it is sent, so the Hub
 *   never spends a step-up on a call it would refuse;
 * - a Bitwarden export maps onto our passkey values without guesswork (their field names
 *   are ours), and anything that isn't an ECDSA P-256 credential is skipped.
 */
import {
  type Bot,
  type BotId,
  type CapabilitySlot,
  type Device,
  type DeviceId,
  DeviceId as DeviceIdSchema,
  ErrorCode,
  MAX_TERMINAL_SECRET_CHARS,
  parseApiKeyHost,
  SECRET_VALUE_MAX,
  type SecretHandle,
  SecretHandle as SecretHandleSchema,
  SecretHost,
  SshUsername as SshUsernameSchema,
  type VaultBots,
  type VaultItem,
  type VaultItemFields,
  VaultItemFields as VaultItemFieldsSchema,
  type VaultItemType,
  type VaultTypedItemType,
  type VaultValues,
  VaultValues as VaultValuesSchema,
  vaultService,
} from "@bokybot/protocol";

// ── Labels and a row's one line ─────────────────────────────────────────────────

export const VAULT_TYPE_TEXT: Record<VaultItemType, string> = {
  api_key: "API key",
  login: "Login",
  passkey: "Passkey",
  card: "Card",
  sudo: "Sudo password",
  ssh_key: "SSH",
};

export const VAULT_TYPE_ICON: Record<VaultItemType, string> = {
  api_key: "🔑",
  login: "🔐",
  passkey: "🪪",
  card: "💳",
  sudo: "💻",
  ssh_key: "🗝️",
};

export const VAULT_POWER_LABELS: Record<CapabilitySlot, string> = {
  stt: "Speech to text",
  tts: "Text to speech",
  image: "Image generation",
  video: "Video generation",
  x_search: "X search",
  web_search: "Web search",
};

/**
 * Builds a copy-pasteable one-line shell command that appends a public key to
 * `~/.ssh/authorized_keys` with strict permissions (`0700` dir, `0600` file).
 */
export function sshInstallCommand(publicKey: string): string {
  const line =
    publicKey
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((part) =>
        Array.from(part)
          .filter((ch) => {
            const code = ch.charCodeAt(0);
            return code >= 0x20 && code !== 0x7f;
          })
          .join("")
          .trim(),
      )
      .find((part) => part.length > 0) ?? "";
  const escaped = line.replace(/'/g, "'\\''");
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${escaped}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
}

/**
 * The row's secondary line: what the Hub worked out, the sites, the passkey's site, the
 * card, or the device a sudo password is for (by name when `devices` knows it).
 */
export function vaultSubtitle(
  item: VaultItem,
  devices: readonly Pick<Device, "id" | "name">[] = [],
  items: readonly Pick<VaultItem, "id" | "name">[] = [],
): string {
  switch (item.type) {
    case "api_key": {
      // SV-11: a key is a name and a key; this is the one read-only line that says what the
      // Hub made of it. The hosts are the item's own, so a site a person approved later is
      // listed too; the catalogue only supplies the service's name. An unknown key has no
      // site until a person approves the first use.
      const hosts = item.hosts ?? [];
      if (item.service !== undefined && item.service !== "custom") {
        const service = vaultService(item.service);
        if (service !== undefined) {
          return hosts.length > 0
            ? `Works with ${service.name} (${hosts.join(", ")})`
            : `Works with ${service.name}`;
        }
      }
      return hosts.length > 0
        ? `Works with ${hosts.join(", ")}`
        : "Works with: not used yet";
    }
    case "login":
      return item.sites?.map((s) => s.host).join(", ") ?? "No sites";
    case "passkey":
      return item.rpId ?? "Passkey";
    case "card":
      return item.brand !== undefined && item.last4 !== undefined
        ? `${item.brand} •••• ${item.last4}`
        : "Card";
    case "sudo": {
      const parts: string[] = [];
      if (item.device !== undefined) {
        const device = devices.find((d) => d.id === item.device);
        parts.push(
          device !== undefined
            ? `Sudo on ${device.name}`
            : "Sudo on a device that is no longer paired",
        );
      }
      if (item.sshItem !== undefined) {
        const linked = items.find((i) => i.id === item.sshItem);
        const sshLabel = linked ? linked.name : "SSH credential";
        const hostSuffix =
          item.hosts && item.hosts.length > 0
            ? ` (${item.hosts.join(", ")})`
            : "";
        parts.push(`Sudo for ${sshLabel}${hostSuffix}`);
      } else if (item.hosts !== undefined && item.hosts.length > 0) {
        const target = item.hosts.join(", ");
        parts.push(
          item.sshUsername !== undefined
            ? `SSH & sudo · ${item.sshUsername}@${target}`
            : `SSH & sudo · ${target}`,
        );
      }
      if (parts.length > 0) return parts.join(" · ");
      return "Sudo password";
    }
    case "ssh_key": {
      if (item.sshAuth === "password" || item.hasPassword) return "Password";
      return item.keyType ? item.keyType.toUpperCase() : "SSH key";
    }
  }
}

/** "All bots", or the names of the ones that may use the item. */
export function vaultBotsText(item: VaultItem, bots: readonly Bot[]): string {
  if (item.bots === "all") return "All bots";
  const names = item.bots
    .map((id) => bots.find((b) => b.id === id)?.name)
    .filter((n): n is string => n !== undefined);
  if (names.length > 0) return names.join(", ");
  return item.bots.length === 1 ? "1 bot" : `${item.bots.length} bots`;
}

function humanize(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return "under a minute";
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.round(hours / 24)} days`;
}

/** "expires in 9 min", or undefined when it never expires. */
export function vaultExpiryText(
  expiresAt: number | undefined,
  now: number,
): string | undefined {
  if (expiresAt === undefined) return undefined;
  if (expiresAt <= now) return "expired";
  return `expires in ${humanize(expiresAt - now)}`;
}

// ── Search and filters ──────────────────────────────────────────────────────────

export type VaultTypeFilter = VaultItemType | "all";
export type VaultStatusFilter = "all" | "active" | "revoked" | "expiring";

/** "Expiring soon" is within a day, the shortest horizon the design names. */
export const EXPIRING_SOON_MS = 24 * 60 * 60 * 1000;

/**
 * A case-insensitive match over what is not sealed: the name, the service and the site
 * hosts. A value, a user name and a note are never searched (their text is sealed).
 */
export function vaultMatchesQuery(item: VaultItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  const service = item.service
    ? (vaultService(item.service)?.name ?? item.service)
    : undefined;
  return [
    item.name,
    service,
    item.rpId,
    item.sshUsername,
    item.sshAuth,
    item.fingerprint,
    item.keyType,
    ...(item.sites ?? []).map((s) => s.host),
    ...(item.hosts ?? []),
  ].some((part) => part?.toLowerCase().includes(q) === true);
}

export function vaultMatchesStatus(
  item: VaultItem,
  filter: VaultStatusFilter,
  now: number,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "active":
      return item.status === "active";
    case "revoked":
      return item.status === "revoked";
    case "expiring":
      return (
        item.status === "active" &&
        item.expiresAt !== undefined &&
        item.expiresAt > now &&
        item.expiresAt - now <= EXPIRING_SOON_MS
      );
  }
}

/** `botId` is a `BotId`, or "all" for no bot filter. An "all bots" item matches every bot. */
export function vaultMatchesBot(
  item: VaultItem,
  botId: BotId | "all",
): boolean {
  if (botId === "all") return true;
  return item.bots === "all" || item.bots.includes(botId);
}

// ── Expiry ──────────────────────────────────────────────────────────────────────

export type VaultExpiryKind =
  | "never"
  | "10m"
  | "1h"
  | "1d"
  | "1w"
  | "30d"
  | "date";

export interface VaultExpiryChoice {
  kind: VaultExpiryKind;
  /** `yyyy-mm-dd` for `date`. */
  date: string;
}

export const DEFAULT_EXPIRY: VaultExpiryChoice = { kind: "never", date: "" };

export const VAULT_EXPIRY_OPTIONS: readonly {
  kind: VaultExpiryKind;
  label: string;
}[] = [
  { kind: "never", label: "Never" },
  { kind: "10m", label: "10 minutes" },
  { kind: "1h", label: "1 hour" },
  { kind: "1d", label: "1 day" },
  { kind: "1w", label: "1 week" },
  { kind: "30d", label: "30 days" },
  { kind: "date", label: "A date…" },
];

const FIXED_SECONDS: Record<
  Exclude<VaultExpiryKind, "never" | "date">,
  number
> = {
  "10m": 10 * 60,
  "1h": 60 * 60,
  "1d": 24 * 60 * 60,
  "1w": 7 * 24 * 60 * 60,
  "30d": 30 * 24 * 60 * 60,
};

const MAX_EXPIRY_SECONDS = 5 * 366 * 24 * 3600;

export type VaultExpiryResult =
  | { ok: true; value: number | null }
  | { ok: false; error: string };

/**
 * The seconds from `now` a draft asked for, `null` for never. The Hub makes the actual
 * `expiresAt` from its own clock, so a browser clock that is wrong can't stretch a
 * 10-minute secret into a day.
 */
export function vaultExpiresIn(
  choice: VaultExpiryChoice,
  now: number,
): VaultExpiryResult {
  if (choice.kind === "never") return { ok: true, value: null };
  if (choice.kind !== "date") {
    return { ok: true, value: FIXED_SECONDS[choice.kind] };
  }
  if (choice.date === "")
    return { ok: false, error: "Choose a date for the expiry." };
  // The end of that day, in the browser's own zone: what a person means by "until then".
  const at = Date.parse(`${choice.date}T23:59:59`);
  if (!Number.isFinite(at))
    return { ok: false, error: "Choose a date for the expiry." };
  const seconds = Math.round((at - now) / 1000);
  if (seconds <= 0) return { ok: false, error: "Choose a date in the future." };
  if (seconds > MAX_EXPIRY_SECONDS)
    return { ok: false, error: "Choose a date within five years." };
  return { ok: true, value: Math.max(60, seconds) };
}

// ── Add and edit forms ──────────────────────────────────────────────────────────

export interface VaultFormBase {
  name: string;
  /** "all", or the bots chosen. */
  bots: VaultBots;
  expiry: VaultExpiryChoice;
}

export interface VaultApiKeyDraft extends VaultFormBase {
  /** SV-11: a name and a key; optional explicit allowed sites (`hosts`). */
  key: string;
  /** Optional explicit allowed sites for this API key (canonical host[:port]). */
  hosts?: readonly string[];
}

/** One site as the edit form edits it, so each keeps its own match rule. */
export interface VaultSiteDraft {
  host: string;
  match: "domain" | "host";
}

export interface VaultLoginDraft extends VaultFormBase {
  /** The sites, separated by commas or new lines. */
  sites: string;
  match: "domain" | "host";
  /**
   * Edit only: one row per site, so a rename doesn't widen an exact-host site to its
   * subdomains (or narrow a domain site). When set it wins over `sites`/`match`.
   */
  siteList?: readonly VaultSiteDraft[];
  username: string;
  password: string;
  totp: string;
  note: string;
}

export interface VaultCardDraft extends VaultFormBase {
  cardholderName: string;
  number: string;
  /** `01`…`12`. */
  expMonth: string;
  /** `2030`, `30`, or the four digits the card shows. */
  expYear: string;
  code: string;
  note: string;
}

/** SV-12 + SSH: a device or SSH host/credential sudo password. */
export interface VaultSudoDraft extends VaultFormBase {
  /** Target mode in the form (`device` default when unspecified). */
  target?: "device" | "ssh";
  /** When targeting a paired device, also enable this sudo password over SSH. */
  alsoSsh?: boolean;
  /** The device's id, or "" when none. */
  device: string;
  /** Optional linked `ssh_key` handle. */
  sshItem?: string;
  /** Comma/whitespace-separated SSH hosts allowlist. */
  hosts?: string;
  /** Optional SSH login username (enables direct SSH login via `vault_ssh`). */
  sshUsername?: string;
  password: string;
}

export interface VaultSshKeyDraft extends VaultFormBase {
  auth?: "key" | "password";
  privateKey: string;
  passphrase: string;
  password?: string;
  sudoPassword?: string;
  sudoUsesSshPassword?: boolean;
  sshUsername: string;
  hosts: string;
  note: string;
}

export type VaultDraft =
  | VaultApiKeyDraft
  | VaultLoginDraft
  | VaultCardDraft
  | VaultSudoDraft
  | VaultSshKeyDraft;

/** The types a person types into the Vault's own form: a chat card's, sudo, plus SSH credentials. */
export type VaultFormType = VaultTypedItemType | "sudo" | "ssh_key";

export type VaultPayloadResult =
  | {
      ok: true;
      type: VaultFormType;
      fields: VaultItemFields;
      values: VaultValues;
      /** `null` is "keep it until deleted"; `undefined` is "leave the expiry alone". */
      expiresIn: number | null | undefined;
    }
  | { ok: false; error: string };

export const VAULT_NAME_ERROR =
  "Enter a name (up to 128 characters, with no hidden characters).";
export const VAULT_BOTS_ERROR = "Choose at least one bot.";
export const VAULT_KEY_ERROR = "Enter a key.";
export const VAULT_API_KEY_HOSTS_MAX = 16;
export const VAULT_API_KEY_HOSTS_ERROR =
  "Allowed sites: enter valid domain names or https:// URLs (up to 16 sites, no IP addresses or private hosts).";
export const VAULT_API_KEY_HOSTS_DUPLICATE_ERROR =
  "That site is already in the list.";
export const VAULT_API_KEY_HOSTS_LIMIT_ERROR =
  "You can add up to 16 sites per API key. Remove one first.";
export const VAULT_LOGIN_VALUE_ERROR = "Enter a user name or a password.";
export const VAULT_SITES_ERROR =
  "Enter at least one site, like example.com, one per line or comma-separated.";
export const VAULT_CARD_NUMBER_ERROR =
  "Enter the card number: 12 to 19 digits, spaces allowed.";
export const VAULT_CARD_EXPIRY_ERROR =
  "Enter the card's expiry month and year.";
export const VAULT_CARD_CODE_ERROR = "Enter a 3- or 4-digit CVC.";
export const VAULT_SUDO_DEVICE_ERROR = "Choose the device.";
export const VAULT_SUDO_PASSWORD_ERROR = "Enter the sudo password.";
export const VAULT_SUDO_SSH_TARGET_ERROR =
  "Choose an SSH credential or enter at least one SSH host.";
export const VAULT_SUDO_SSH_PASSWORD_MULTILINE_ERROR =
  "Sudo password: passwords used over SSH must be a single line (no line breaks).";
export const VAULT_SSH_KEY_ERROR =
  "Private key: paste or load a complete OpenSSH or PEM private key (including -----BEGIN and -----END lines, up to 16 KB).";
export const VAULT_SSH_PUTTY_ERROR =
  "Private key: PuTTY (.ppk) files aren't supported directly. Convert to OpenSSH format first (puttygen key.ppk -O private-openssh) or use Generate Ed25519 key.";
export const VAULT_SSH_PUBLIC_KEY_ERROR =
  "Private key: that looks like a public key (.pub). Paste the private key (-----BEGIN ... PRIVATE KEY-----) instead.";
export const VAULT_SSH_RFC4716_ERROR =
  "Private key: SSH2 (RFC 4716) keys must be converted to OpenSSH or PEM format first.";
export const VAULT_SSH_UNSUPPORTED_ERROR =
  "Private key: this key type (such as legacy DSA) isn't supported by OpenSSH 10. Use an Ed25519, RSA, or ECDSA key, or generate a new Ed25519 key.";
export const VAULT_SSH_BODY_ERROR =
  "Private key: the key body contains invalid characters. Click Show to inspect what you pasted.";
export const VAULT_SSH_PARSE_ERROR =
  "Private key: OpenSSH couldn't parse this key. Click Show to verify the full key was copied cleanly without missing lines.";
export const VAULT_SSH_PASSPHRASE_ERROR =
  "Passphrase must be 1024 characters or fewer.";
export const VAULT_SSH_PASSPHRASE_REQUIRED_ERROR =
  "Passphrase: this private key is encrypted. Enter its passphrase and try again.";
export const VAULT_SSH_PASSPHRASE_INCORRECT_ERROR =
  "Passphrase: that passphrase did not unlock this private key. Check it and try again.";
export const VAULT_SSH_KEY_TOO_LONG_ERROR =
  "Private key: key is too large (maximum 16 KB).";
export const VAULT_SSH_USERNAME_ERROR =
  "Enter a valid SSH username (letters, digits, ., _, -; cannot start with -).";
export const VAULT_SSH_PASSWORD_USERNAME_ERROR =
  "Username: enter an SSH username (letters, digits, ., _, -; cannot start with -).";
export const VAULT_SSH_PASSWORD_ERROR =
  "Password: enter an SSH password (up to 16,383 characters, single line).";
export const VAULT_SSH_PASSWORD_MULTILINE_ERROR =
  "Password: SSH passwords must be a single line (no line breaks).";
export const VAULT_SSH_SUDO_PASSWORD_ERROR =
  "Sudo password must be 16,383 characters or fewer.";
export const VAULT_SSH_SUDO_PASSWORD_MULTILINE_ERROR =
  "Sudo password: must be a single line (no line breaks).";
export const VAULT_SSH_HOSTS_ERROR =
  "Enter up to 16 valid hosts (like 203.0.113.10 or prod.example.com:2222), or leave empty.";
export const VAULT_NOTE_ERROR =
  "That note is too long: keep it under 16 000 characters.";

/**
 * Validates and normalizes one site typed or pasted into an API key's Allowed sites field.
 * Returns a fixed, actionable error sentence without repeating the raw input.
 */
export function validateApiKeyHostEntry(
  raw: string,
  existing: readonly string[],
): { ok: true; host: string } | { ok: false; error: string } {
  const parsed = parseApiKeyHost(raw);
  if (!parsed.ok) return { ok: false, error: parsed.message };
  if (existing.includes(parsed.host)) {
    return { ok: false, error: VAULT_API_KEY_HOSTS_DUPLICATE_ERROR };
  }
  if (existing.length >= VAULT_API_KEY_HOSTS_MAX) {
    return { ok: false, error: VAULT_API_KEY_HOSTS_LIMIT_ERROR };
  }
  return { ok: true, host: parsed.host };
}

/** Splits a hosts/sites field on commas and whitespace and lowercases each part. */
export function splitHosts(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== "");
}

function botsValue(bots: VaultBots): VaultBots {
  return bots === "all" ? "all" : [...bots];
}

function nameAndBots(
  draft: VaultFormBase,
): { ok: true; fields: VaultItemFields } | { ok: false; error: string } {
  const bots = botsValue(draft.bots);
  if (bots !== "all" && bots.length === 0)
    return { ok: false, error: VAULT_BOTS_ERROR };
  const parsed = VaultItemFieldsSchema.safeParse({
    name: draft.name,
    bots,
  });
  return parsed.success
    ? { ok: true, fields: parsed.data }
    : { ok: false, error: VAULT_NAME_ERROR };
}

function expiryOf(
  draft: VaultFormBase,
  now: number,
  keep: boolean,
):
  | { ok: true; value: number | null | undefined }
  | { ok: false; error: string } {
  // An unrelated edit must not turn a precise `expiresAt` into a new TTL: the Hub keeps
  // the item's own time when `expiresIn` is absent.
  if (keep) return { ok: true, value: undefined };
  return vaultExpiresIn(draft.expiry, now);
}

export interface VaultPayloadOptions {
  /** An update: the expiry picker was not touched, so `expiresIn` is left out. */
  keepExpiry?: boolean;
}

/**
 * Validates a draft against the protocol's schemas and returns what `vault.add` or
 * `vault.update` sends. Every failure is a fixed sentence naming the field; none repeats
 * the text that failed, which may be a credential.
 */
export function vaultPayload(
  type: VaultFormType,
  draft: VaultDraft,
  now: number,
  options: VaultPayloadOptions = {},
): VaultPayloadResult {
  const base = nameAndBots(draft);
  if (!base.ok) return base;
  const expiry = expiryOf(draft, now, options.keepExpiry === true);
  if (!expiry.ok) return expiry;
  switch (type) {
    case "api_key": {
      const d = draft as VaultApiKeyDraft;
      if (d.key === "") return { ok: false, error: VAULT_KEY_ERROR };
      let normalizedHosts: string[] | undefined;
      if (d.hosts !== undefined && d.hosts.length > 0) {
        if (d.hosts.length > VAULT_API_KEY_HOSTS_MAX) {
          return { ok: false, error: VAULT_API_KEY_HOSTS_LIMIT_ERROR };
        }
        const seen = new Set<string>();
        normalizedHosts = [];
        for (const rawHost of d.hosts) {
          const parsedHost = parseApiKeyHost(rawHost);
          if (!parsedHost.ok) {
            return { ok: false, error: parsedHost.message };
          }
          if (seen.has(parsedHost.host)) {
            return { ok: false, error: VAULT_API_KEY_HOSTS_DUPLICATE_ERROR };
          }
          seen.add(parsedHost.host);
          normalizedHosts.push(parsedHost.host);
        }
      }
      const fields =
        normalizedHosts !== undefined
          ? VaultItemFieldsSchema.safeParse({
              ...base.fields,
              hosts: normalizedHosts,
            })
          : { success: true as const, data: base.fields };
      if (!fields.success) {
        return { ok: false, error: VAULT_API_KEY_HOSTS_ERROR };
      }
      const values = VaultValuesSchema.safeParse({
        type: "api_key",
        key: d.key,
      });
      if (!values.success) return { ok: false, error: VAULT_KEY_ERROR };
      return {
        ok: true,
        type,
        fields: fields.data,
        values: values.data,
        expiresIn: expiry.value,
      };
    }
    case "login": {
      const d = draft as VaultLoginDraft;
      if (d.username === "" && d.password === "")
        return { ok: false, error: VAULT_LOGIN_VALUE_ERROR };
      if (d.note.length > 16 * 1024)
        return { ok: false, error: VAULT_NOTE_ERROR };
      const hosts = splitHosts(d.sites);
      const siteEntries =
        d.siteList !== undefined
          ? d.siteList.map((site) => ({
              host: site.host.trim().toLowerCase(),
              match: site.match,
            }))
          : hosts.map((host) => ({ host, match: d.match }));
      if (
        siteEntries.length === 0 ||
        siteEntries.some((site) => site.host === "")
      )
        return { ok: false, error: VAULT_SITES_ERROR };
      if (siteEntries.some((site) => !SecretHost.safeParse(site.host).success))
        return { ok: false, error: VAULT_SITES_ERROR };
      const fields = VaultItemFieldsSchema.safeParse({
        ...base.fields,
        sites: siteEntries,
      });
      if (!fields.success) return { ok: false, error: VAULT_SITES_ERROR };
      const values = VaultValuesSchema.safeParse({
        type: "login",
        ...(d.username !== "" ? { username: d.username } : {}),
        ...(d.password !== "" ? { password: d.password } : {}),
        ...(d.totp !== "" ? { totp: d.totp } : {}),
        ...(d.note !== "" ? { note: d.note } : {}),
      });
      if (!values.success) return { ok: false, error: VAULT_LOGIN_VALUE_ERROR };
      return {
        ok: true,
        type,
        fields: fields.data,
        values: values.data,
        expiresIn: expiry.value,
      };
    }
    case "card": {
      const d = draft as VaultCardDraft;
      if (d.note.length > 16 * 1024)
        return { ok: false, error: VAULT_NOTE_ERROR };
      const number = d.number.trim();
      if (!/^[0-9][0-9 -]{10,24}[0-9]$/.test(number))
        return { ok: false, error: VAULT_CARD_NUMBER_ERROR };
      const digits = number.replace(/[ -]/g, "");
      if (digits.length < 12 || digits.length > 19)
        return { ok: false, error: VAULT_CARD_NUMBER_ERROR };
      if (!/^(0?[1-9]|1[0-2])$/.test(d.expMonth))
        return { ok: false, error: VAULT_CARD_EXPIRY_ERROR };
      if (!/^(20)?[0-9]{2}$/.test(d.expYear))
        return { ok: false, error: VAULT_CARD_EXPIRY_ERROR };
      if (d.code !== "" && !/^[0-9]{3,4}$/.test(d.code))
        return { ok: false, error: VAULT_CARD_CODE_ERROR };
      const values = VaultValuesSchema.safeParse({
        type: "card",
        ...(d.cardholderName !== ""
          ? { cardholderName: d.cardholderName }
          : {}),
        number,
        expMonth: d.expMonth,
        expYear: d.expYear,
        ...(d.code !== "" ? { code: d.code } : {}),
        ...(d.note !== "" ? { note: d.note } : {}),
      });
      if (!values.success) return { ok: false, error: VAULT_CARD_EXPIRY_ERROR };
      return {
        ok: true,
        type,
        fields: base.fields,
        values: values.data,
        expiresIn: expiry.value,
      };
    }
    case "sudo": {
      const d = draft as VaultSudoDraft;
      const useDevice = d.target === undefined || d.target === "device";
      const useSsh = d.target === "ssh" || d.alsoSsh === true;

      let device: DeviceId | undefined;
      if (useDevice) {
        const parsedDevice = DeviceIdSchema.safeParse(d.device);
        if (!parsedDevice.success) {
          return { ok: false, error: VAULT_SUDO_DEVICE_ERROR };
        }
        device = parsedDevice.data;
      }

      let sshItem: SecretHandle | undefined;
      let hosts: string[] | undefined;
      let sshUsername: string | undefined;
      if (useSsh) {
        const rawSshItem = (d.sshItem ?? "").trim();
        if (rawSshItem !== "") {
          const parsedHandle = SecretHandleSchema.safeParse(rawSshItem);
          if (!parsedHandle.success) {
            return { ok: false, error: VAULT_SUDO_SSH_TARGET_ERROR };
          }
          sshItem = parsedHandle.data;
        }
        const parsedHosts = splitHosts(d.hosts ?? "");
        if (
          parsedHosts.length > 16 ||
          parsedHosts.some((h) => !SecretHost.safeParse(h).success)
        ) {
          return { ok: false, error: VAULT_SSH_HOSTS_ERROR };
        }
        if (parsedHosts.length > 0) hosts = parsedHosts;
        const rawUser = (d.sshUsername ?? "").trim();
        if (rawUser !== "") {
          const parsedUser = SshUsernameSchema.safeParse(rawUser);
          if (!parsedUser.success) {
            return { ok: false, error: VAULT_SSH_USERNAME_ERROR };
          }
          sshUsername = parsedUser.data;
        }
        if (sshItem === undefined && hosts === undefined) {
          return { ok: false, error: VAULT_SUDO_SSH_TARGET_ERROR };
        }
      }

      if (d.password === "" || d.password.length > MAX_TERMINAL_SECRET_CHARS) {
        return { ok: false, error: VAULT_SUDO_PASSWORD_ERROR };
      }
      if (useSsh && /[\r\n]/.test(d.password)) {
        return { ok: false, error: VAULT_SUDO_SSH_PASSWORD_MULTILINE_ERROR };
      }
      const values = VaultValuesSchema.safeParse({
        type: "sudo",
        password: d.password,
      });
      if (!values.success) {
        return { ok: false, error: VAULT_SUDO_PASSWORD_ERROR };
      }
      return {
        ok: true,
        type,
        fields: {
          ...base.fields,
          ...(device !== undefined ? { device } : {}),
          ...(sshItem !== undefined ? { sshItem } : {}),
          ...(hosts !== undefined ? { hosts } : {}),
          ...(sshUsername !== undefined ? { sshUsername } : {}),
        },
        values: values.data,
        expiresIn: expiry.value,
      };
    }
    case "ssh_key": {
      const d = draft as VaultSshKeyDraft;
      const meta = sshMetaFields(d);
      if (!meta.ok) return meta;
      const rawSudoPw = d.sudoPassword ?? "";
      if (rawSudoPw !== "") {
        if (/[\r\n]/.test(rawSudoPw)) {
          return { ok: false, error: VAULT_SSH_SUDO_PASSWORD_MULTILINE_ERROR };
        }
        if (rawSudoPw.length > MAX_TERMINAL_SECRET_CHARS) {
          return { ok: false, error: VAULT_SSH_SUDO_PASSWORD_ERROR };
        }
      }
      if (d.auth === "password") {
        if (meta.sshUsername === undefined) {
          return { ok: false, error: VAULT_SSH_PASSWORD_USERNAME_ERROR };
        }
        const pw = d.password ?? "";
        if (/[\r\n]/.test(pw)) {
          return { ok: false, error: VAULT_SSH_PASSWORD_MULTILINE_ERROR };
        }
        if (pw === "" || pw.length > MAX_TERMINAL_SECRET_CHARS) {
          return { ok: false, error: VAULT_SSH_PASSWORD_ERROR };
        }
        const sudoUsesSshPassword = d.sudoUsesSshPassword === true;
        const values = VaultValuesSchema.safeParse({
          type: "ssh_key",
          password: pw,
          ...(!sudoUsesSshPassword && rawSudoPw !== ""
            ? { sudoPassword: rawSudoPw }
            : {}),
          ...(meta.note !== undefined ? { note: meta.note } : {}),
        });
        if (!values.success) {
          return { ok: false, error: VAULT_SSH_PASSWORD_ERROR };
        }
        return {
          ok: true,
          type,
          fields: {
            ...base.fields,
            sshUsername: meta.sshUsername,
            ...(meta.hosts !== undefined ? { hosts: meta.hosts } : {}),
            ...(sudoUsesSshPassword ? { sudoUsesSshPassword: true } : {}),
          },
          values: values.data,
          expiresIn: expiry.value,
        };
      }
      const rawKey = d.privateKey
        .replace(/\uFEFF|[\u200B-\u200D]/g, "")
        .replace(/\r\n?/g, "\n")
        .trim();
      if (rawKey === "") {
        return { ok: false, error: VAULT_SSH_KEY_ERROR };
      }
      if (/^PuTTY-User-Key-File-/i.test(rawKey)) {
        return { ok: false, error: VAULT_SSH_PUTTY_ERROR };
      }
      if (
        /^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-|sk-ssh-|sk-ecdsa-)\s/i.test(
          rawKey,
        ) ||
        /-----BEGIN (?:[A-Z0-9-]+ )?PUBLIC KEY-----/.test(rawKey)
      ) {
        return { ok: false, error: VAULT_SSH_PUBLIC_KEY_ERROR };
      }
      if (/----\s*BEGIN SSH2/i.test(rawKey)) {
        return { ok: false, error: VAULT_SSH_RFC4716_ERROR };
      }
      const beginMatch = /-----BEGIN ((?:[A-Z0-9-]+ )*)PRIVATE KEY-----/.exec(
        rawKey,
      );
      if (!beginMatch) {
        return { ok: false, error: VAULT_SSH_KEY_ERROR };
      }
      const footer = `-----END ${beginMatch[1] ?? ""}PRIVATE KEY-----`;
      if (
        rawKey.indexOf(footer, beginMatch.index + beginMatch[0].length) === -1
      ) {
        return { ok: false, error: VAULT_SSH_KEY_ERROR };
      }
      if (rawKey.length >= SECRET_VALUE_MAX) {
        return { ok: false, error: VAULT_SSH_KEY_TOO_LONG_ERROR };
      }
      if (d.passphrase.length > 1024) {
        return { ok: false, error: VAULT_SSH_PASSPHRASE_ERROR };
      }
      const values = VaultValuesSchema.safeParse({
        type: "ssh_key",
        privateKey: `${rawKey}\n`,
        ...(d.passphrase !== "" ? { passphrase: d.passphrase } : {}),
        ...(rawSudoPw !== "" ? { sudoPassword: rawSudoPw } : {}),
        ...(meta.note !== undefined ? { note: meta.note } : {}),
      });
      if (!values.success) return { ok: false, error: VAULT_SSH_KEY_ERROR };
      return {
        ok: true,
        type,
        fields: {
          ...base.fields,
          ...(meta.sshUsername !== undefined
            ? { sshUsername: meta.sshUsername }
            : {}),
          ...(meta.hosts !== undefined ? { hosts: meta.hosts } : {}),
        },
        values: values.data,
        expiresIn: expiry.value,
      };
    }
  }
}

function sshMetaFields(
  d: Pick<VaultSshKeyDraft, "sshUsername" | "hosts" | "note">,
):
  | {
      ok: true;
      sshUsername?: string;
      hosts?: string[];
      note?: string;
    }
  | { ok: false; error: string } {
  if (d.note.length > SECRET_VALUE_MAX) {
    return { ok: false, error: VAULT_NOTE_ERROR };
  }
  let sshUsername: string | undefined;
  if (d.sshUsername.trim() !== "") {
    const u = SshUsernameSchema.safeParse(d.sshUsername);
    if (!u.success) return { ok: false, error: VAULT_SSH_USERNAME_ERROR };
    sshUsername = u.data;
  }
  const hosts = splitHosts(d.hosts);
  if (
    hosts.length > 16 ||
    hosts.some((h) => !SecretHost.safeParse(h).success)
  ) {
    return { ok: false, error: VAULT_SSH_HOSTS_ERROR };
  }
  return {
    ok: true,
    ...(sshUsername !== undefined ? { sshUsername } : {}),
    ...(hosts.length > 0 ? { hosts } : {}),
    ...(d.note !== "" ? { note: d.note } : {}),
  };
}

export type VaultSshGenerateResult =
  | {
      ok: true;
      params: {
        name: string;
        sshUsername?: string;
        hosts?: string[];
        bots: VaultBots;
        expiresIn?: number;
        sudoPassword?: string;
        note?: string;
      };
    }
  | { ok: false; error: string };

/** Validates inputs for 1-click Ed25519 SSH key generation on the Hub. */
export function vaultSshGeneratePayload(
  draft: Omit<
    VaultSshKeyDraft,
    "privateKey" | "passphrase" | "password" | "sudoUsesSshPassword"
  >,
  now: number,
): VaultSshGenerateResult {
  const base = nameAndBots(draft);
  if (!base.ok) return base;
  const expiry = vaultExpiresIn(draft.expiry, now);
  if (!expiry.ok) return expiry;
  const meta = sshMetaFields(draft);
  if (!meta.ok) return meta;
  const rawSudoPw = draft.sudoPassword ?? "";
  if (rawSudoPw !== "") {
    if (/[\r\n]/.test(rawSudoPw)) {
      return { ok: false, error: VAULT_SSH_SUDO_PASSWORD_MULTILINE_ERROR };
    }
    if (rawSudoPw.length > MAX_TERMINAL_SECRET_CHARS) {
      return { ok: false, error: VAULT_SSH_SUDO_PASSWORD_ERROR };
    }
  }
  return {
    ok: true,
    params: {
      name: base.fields.name,
      bots: base.fields.bots ?? "all",
      ...(meta.sshUsername !== undefined
        ? { sshUsername: meta.sshUsername }
        : {}),
      ...(meta.hosts !== undefined ? { hosts: meta.hosts } : {}),
      ...(expiry.value !== null && expiry.value !== undefined
        ? { expiresIn: expiry.value }
        : {}),
      ...(rawSudoPw !== "" ? { sudoPassword: rawSudoPw } : {}),
      ...(meta.note !== undefined ? { note: meta.note } : {}),
    },
  };
}

/**
 * SV-12: the devices a sudo password may be saved for: the user's own, not revoked. The
 * Hub refuses any other, so the form doesn't offer one.
 */
export function vaultSudoDevices(
  devices: readonly Device[],
  userId: string | undefined,
): readonly Device[] {
  if (userId === undefined) return [];
  return devices.filter(
    (d) => d.userId === userId && d.revokedAt === undefined,
  );
}

// ── A Bitwarden JSON export's passkeys ─────────────────────────────────────────

export interface BitwardenPasskey {
  fields: VaultItemFields;
  values: VaultValues;
}

export type BitwardenImport =
  | { ok: true; passkeys: BitwardenPasskey[]; skipped: number }
  | { ok: false; error: string };

/** Bitwarden encodes keys as standard base64; the protocol uses base64url. */
function toBase64Url(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  return value
    .replace(/\s+/g, "")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

const RFC4122_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/**
 * Normalizes an exported WebAuthn credential ID to unpadded base64url: strips a `b64.`
 * prefix if present, encodes 16-byte RFC 4122 UUID strings as base64url, or normalizes
 * standard base64 to base64url.
 */
function parseCredentialId(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  if (value.startsWith("b64.")) return toBase64Url(value.slice(4));
  if (RFC4122_UUID.test(value)) {
    const hex = value.replaceAll("-", "");
    const bytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return bytesToBase64Url(bytes);
  }
  return toBase64Url(value);
}

/** A counter is digits in an export, but a hand-edited file may have a number. */
function parseCounter(value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^[0-9]+$/.test(value.trim()))
    return Number(value.trim());
  return 0;
}

/** `discoverable` is "true"/"false" in an export; a boolean is accepted too. */
function parseDiscoverable(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.trim().toLowerCase() !== "false";
  return true;
}

interface BitwardenCredential {
  credentialId?: unknown;
  keyAlgorithm?: unknown;
  keyCurve?: unknown;
  keyValue?: unknown;
  rpId?: unknown;
  userHandle?: unknown;
  userName?: unknown;
  counter?: unknown;
  discoverable?: unknown;
}

/**
 * Reads a Bitwarden JSON export and returns one passkey item per `login.fido2Credentials[]`
 * entry. Our field names are Bitwarden's, so the mapping is direct; a credential that is
 * not ECDSA P-256 (WebAuthn's ES256) is skipped, because the vault only holds those.
 */
export function bitwardenPasskeys(text: string): BitwardenImport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: "That file isn't JSON. Choose a Bitwarden export.",
    };
  }
  const items = (parsed as { items?: unknown }).items;
  if (!Array.isArray(items))
    return {
      ok: false,
      error: "That file isn't a Bitwarden export: it has no items.",
    };
  const passkeys: BitwardenPasskey[] = [];
  let skipped = 0;
  for (const entry of items) {
    const record = entry as {
      name?: unknown;
      login?: { fido2Credentials?: unknown };
    };
    const credentials = record.login?.fido2Credentials;
    if (!Array.isArray(credentials)) continue;
    for (const credential of credentials as BitwardenCredential[]) {
      const algorithm = String(credential.keyAlgorithm ?? "");
      const curve = String(credential.keyCurve ?? "P-256");
      if (algorithm !== "ECDSA" || curve !== "P-256") {
        skipped++;
        continue;
      }
      const credentialId = parseCredentialId(credential.credentialId);
      const keyValue = toBase64Url(credential.keyValue);
      const rpId =
        typeof credential.rpId === "string"
          ? credential.rpId.toLowerCase()
          : undefined;
      if (
        credentialId === undefined ||
        keyValue === undefined ||
        rpId === undefined
      ) {
        skipped++;
        continue;
      }
      const name =
        (typeof record.name === "string" && record.name.trim() !== ""
          ? record.name
          : typeof credential.userName === "string" &&
              credential.userName.trim() !== ""
            ? `${credential.userName} passkey`
            : "Imported passkey") || "Imported passkey";
      const fields = VaultItemFieldsSchema.safeParse({ name, bots: "all" });
      const values = VaultValuesSchema.safeParse({
        type: "passkey",
        credentialId,
        keyValue,
        rpId,
        ...(toBase64Url(credential.userHandle) !== undefined
          ? { userHandle: toBase64Url(credential.userHandle) }
          : {}),
        ...(typeof credential.userName === "string"
          ? { userName: credential.userName }
          : {}),
        counter: parseCounter(credential.counter),
        discoverable: parseDiscoverable(credential.discoverable),
      });
      if (!fields.success || !values.success) {
        skipped++;
        continue;
      }
      passkeys.push({ fields: fields.data, values: values.data });
    }
  }
  if (passkeys.length === 0 && skipped === 0)
    return {
      ok: false,
      error: "That export has no passkeys in it.",
    };
  return { ok: true, passkeys, skipped };
}

// ── Errors, clipboard and step-up text ─────────────────────────────────────────

function invalidParamsText(error: {
  message?: unknown;
  data?: unknown;
}): string {
  const msg =
    typeof error.message === "string" ? error.message.toLowerCase() : "";
  if (msg.startsWith("values.sudopassword:")) {
    if (msg.includes("single-line"))
      return VAULT_SSH_SUDO_PASSWORD_MULTILINE_ERROR;
    return VAULT_SSH_SUDO_PASSWORD_ERROR;
  }
  if (msg.startsWith("values.password:")) {
    if (msg.includes("for ssh")) return VAULT_SUDO_SSH_PASSWORD_MULTILINE_ERROR;
    if (msg.includes("single-line")) return VAULT_SSH_PASSWORD_MULTILINE_ERROR;
    return VAULT_SSH_PASSWORD_ERROR;
  }
  if (msg.startsWith("values.passphrase:")) {
    if (msg.includes("requires")) return VAULT_SSH_PASSPHRASE_REQUIRED_ERROR;
    if (msg.includes("incorrect")) return VAULT_SSH_PASSPHRASE_INCORRECT_ERROR;
    return "Passphrase: check the passphrase for this private key and try again.";
  }
  if (msg.startsWith("values.privatekey:")) {
    if (msg.includes("putty") || msg.includes(".ppk")) {
      return VAULT_SSH_PUTTY_ERROR;
    }
    if (msg.includes("public key")) return VAULT_SSH_PUBLIC_KEY_ERROR;
    if (msg.includes("rfc 4716") || msg.includes("ssh2")) {
      return VAULT_SSH_RFC4716_ERROR;
    }
    if (msg.includes("unsupported")) return VAULT_SSH_UNSUPPORTED_ERROR;
    if (msg.includes("invalid characters")) return VAULT_SSH_BODY_ERROR;
    if (msg.includes("could not parse")) return VAULT_SSH_PARSE_ERROR;
    return VAULT_SSH_KEY_ERROR;
  }
  if (msg.startsWith("fields.name:")) return VAULT_NAME_ERROR;
  if (msg.startsWith("fields.bots:")) return VAULT_BOTS_ERROR;
  if (msg.startsWith("fields.sshusername:")) {
    if (msg.includes("password")) return VAULT_SSH_PASSWORD_USERNAME_ERROR;
    return VAULT_SSH_USERNAME_ERROR;
  }
  if (msg.startsWith("fields.sshitem:")) {
    return "SSH credential: choose one of your SSH credentials.";
  }
  if (msg.startsWith("fields.hosts:")) {
    if (msg.includes("duplicate")) {
      return "Allowed sites: remove duplicate sites and try again.";
    }
    if (msg.includes("ip address")) {
      return "Allowed sites: IP addresses aren't allowed for API keys. Enter a domain name.";
    }
    if (msg.includes("local") || msg.includes("private")) {
      return "Allowed sites: local or private addresses aren't allowed for API keys. Enter a public domain name.";
    }
    if (msg.includes("wildcard")) {
      return "Allowed sites: wildcard hosts aren't allowed. Enter the exact host name.";
    }
    if (msg.includes("https")) {
      return "Allowed sites: only https:// sites are allowed for API keys.";
    }
    if (msg.includes("api key") || msg.includes("domain")) {
      return VAULT_API_KEY_HOSTS_ERROR;
    }
    return VAULT_SSH_HOSTS_ERROR;
  }
  if (msg.startsWith("fields.sites:")) return VAULT_SITES_ERROR;
  if (msg.startsWith("fields.device:")) {
    if (msg.includes("ssh")) return VAULT_SUDO_SSH_TARGET_ERROR;
    return "Device: choose a device that belongs to you.";
  }

  if (Array.isArray(error.data)) {
    for (const issue of error.data) {
      const path =
        issue !== null &&
        typeof issue === "object" &&
        typeof (issue as { path?: unknown }).path === "string"
          ? (issue as { path: string }).path
          : "";
      switch (path) {
        case "fields.name":
        case "name":
          return VAULT_NAME_ERROR;
        case "fields.bots":
        case "bots":
          return VAULT_BOTS_ERROR;
        case "fields.sshItem":
        case "sshItem":
          return "SSH credential: choose one of your SSH credentials.";
        case "fields.sshUsername":
        case "sshUsername":
          return VAULT_SSH_USERNAME_ERROR;
        case "fields.hosts":
        case "hosts":
          return VAULT_SSH_HOSTS_ERROR;
        case "fields.sites":
        case "sites":
          return VAULT_SITES_ERROR;
        case "fields.device":
        case "device":
          return "Device: choose a device that belongs to you.";
        case "values.privateKey":
          return VAULT_SSH_KEY_ERROR;
        case "values.passphrase":
          return VAULT_SSH_PASSPHRASE_ERROR;
        case "values.password":
          return VAULT_SSH_PASSWORD_ERROR;
        case "values.sudoPassword":
        case "sudoPassword":
          return VAULT_SSH_SUDO_PASSWORD_ERROR;
        case "values.note":
        case "note":
          return VAULT_NOTE_ERROR;
        case "expiresIn":
          return "Expires: choose an expiry between 1 minute and 5 years, or Never.";
      }
    }
  }
  return "The Hub refused one of those fields. Check them and try again.";
}

/** Fixed sentences for a failed vault call (AGENTS.md §4: never the value). */
export function vaultErrorText(error: unknown): string {
  const err = error as { code?: unknown; message?: unknown; data?: unknown };
  switch (err.code) {
    case ErrorCode.NotFound:
      return "That item no longer exists.";
    case ErrorCode.Conflict:
      return "A saved secret from before the Vault can't be edited. Delete it instead.";
    case ErrorCode.InvalidParams:
      return invalidParamsText(err);
    case ErrorCode.ReauthRequired:
      return "Sign in with your account to see or change a value.";
    default:
      return "That didn't go through. Try again.";
  }
}

export const VAULT_REVEAL_REAUTH_REASON =
  "Showing a value in your vault needs a recent sign-in.";
export const VAULT_EDIT_REAUTH_REASON =
  "Editing a vault item needs a recent sign-in.";

export const VAULT_CARD_WARNING =
  "A bot that can use a card can be tricked into spending. Every payment asks you first, but only add a card you're prepared to lose, ideally a virtual or limited one.";

export const VAULT_SUDO_HELP =
  "Use for a paired Linux device (auto-typed into local sudo), for SSH hosts or an SSH credential (remote sudo & optional SSH login via vault_ssh), or both. A bot never sees the password.";

export const VAULT_PASSKEY_HELP =
  "Bots create passkeys when they sign up on a site. You can also import one from a Bitwarden JSON export.";

export const VAULT_SSH_HELP =
  "Stored encrypted on the Hub. Bots run SSH commands (and remote sudo when configured) via vault_ssh without seeing your private key, passphrase, or passwords.";

export interface ClipboardLike {
  writeText(text: string): Promise<void>;
  readText?(): Promise<string>;
}

/**
 * Copies a value and, if the clipboard can be read and still holds it, empties it after
 * `clearAfterMs`. A browser that can't read the clipboard keeps the value rather than risk
 * overwriting something the user copied since. Returns whether the copy happened.
 */
export async function copyWithClear(
  clipboard: ClipboardLike | undefined,
  value: string,
  clearAfterMs: number,
  schedule: (run: () => void, ms: number) => unknown = setTimeout,
): Promise<boolean> {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(value);
  } catch {
    return false;
  }
  if (!clipboard.readText) return true;
  schedule(() => {
    void (async () => {
      try {
        if ((await clipboard.readText?.()) !== value) return;
        await clipboard.writeText("");
      } catch {
        // Reading or writing may be refused; the copy simply stays.
      }
    })();
  }, clearAfterMs);
  return true;
}

/** The TOTP countdown: how many seconds a code is still good for. */
export function totpSecondsLeft(validUntil: number, now: number): number {
  return Math.max(0, Math.ceil((validUntil - now) / 1000));
}
