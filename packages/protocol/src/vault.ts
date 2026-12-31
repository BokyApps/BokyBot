import { z } from "zod";
import { CapabilitySlot } from "./capabilities.ts";
import { modelTextLine, Timestamp } from "./common.ts";
import { BotId, DeviceId } from "./ids.ts";
import {
  MAX_TERMINAL_SECRET_CHARS,
  SECRET_VALUE_MAX,
  SecretHandle,
  SecretHost,
  VaultHostInput,
} from "./secret-primitives.ts";

/*
 * The Secret Vault (SV-01, docs/design/secret-vault.md). An item is metadata, which is
 * shown in lists and to the model, plus values, which are sealed in the Hub's vault. Values
 * never appear in an item, an event, the replayed log, a message or a trace step. Only
 * these carry them: `vault.add` and `vault.update` params, the `vault.reveal` result after
 * step-up, and `secret.submit` params. `no-secrets.test.ts` names each one.
 *
 * The item model follows Bitwarden's cipher types (Login, Card, a Login's
 * fido2Credentials) and keeps their field names, so a Bitwarden JSON export maps onto it.
 */

/**
 * SV-12: `sudo` is a device's sudo password. A bot never sees or chooses it: when a run
 * asks for sudo on that device (`secret_request` with `use: { kind: "sudo" }`), the Hub
 * holds the saved one for the run instead of showing a card, and only types it into sudo.
 */
export const VaultItemType = z.enum([
  "api_key",
  "login",
  "passkey",
  "card",
  "sudo",
  "ssh_key",
]);
export type VaultItemType = z.infer<typeof VaultItemType>;

/**
 * What a bot's chat card can ask a person to type: API keys, logins and cards. A sudo
 * password is saved only from Settings (SV-12), so a bot can't steer one into the Vault.
 */
export const VaultTypedItemType = z.enum(["api_key", "login", "card"]);
export type VaultTypedItemType = z.infer<typeof VaultTypedItemType>;

/**
 * Where a login or passkey may be used. `domain` (Bitwarden's default) matches the host
 * and its subdomains; `host` matches the host alone. Regex and "starts with" are left out
 * on purpose: they are how a fill ends up on a look-alike site.
 */
export const VaultSite = z.object({
  host: SecretHost,
  match: z.enum(["domain", "host"]).default("domain"),
});
export type VaultSite = z.infer<typeof VaultSite>;

/**
 * The env name a key is put under when a command uses it as is (SV-05). Only names that
 * read as a credential are allowed (`…_KEY`, `…_TOKEN`, `…_SECRET`, `…_PASSWORD`, `…_PAT`),
 * and nothing under `BOKY_`. That rules out `PATH`, `LD_PRELOAD`, `NODE_OPTIONS`,
 * `BASH_ENV` and every other name that changes what a command runs.
 */
export const VaultEnvName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/, "upper case letters, digits and _")
  .refine(
    (n) =>
      /_(KEY|TOKEN|SECRET|PASSWORD|PAT)$/.test(n) && !n.startsWith("BOKY_"),
    "a name ending in _KEY, _TOKEN, _SECRET, _PASSWORD or _PAT, not under BOKY_",
  );
export type VaultEnvName = z.infer<typeof VaultEnvName>;

export const VaultServiceId = z.string().regex(/^[a-z0-9-]{1,32}$/);
export type VaultServiceId = z.infer<typeof VaultServiceId>;

/**
 * How a service's key is sent (SV-11): a header with an optional prefix (`Authorization:
 * Bearer …`, `x-api-key: …`), or a query parameter (`?key=…`). The Hub uses this when the
 * bot leaves `header`/`prefix` out, so a model never has to know a service's convention.
 */
export type VaultServiceAuth =
  | { readonly header: string; readonly prefix?: string }
  | { readonly query: string };

export interface VaultService {
  id: string;
  name: string;
  /** The hosts its key may be sent to. Empty for `custom`, where the user names them. */
  hosts: readonly string[];
  env: string;
  /** The capabilities a key for it can power, if the user turns that on (SV-05). */
  powers: readonly CapabilitySlot[];
  /**
   * SV-11: how a key of this service begins. A prefix is the strongest signal, so a key
   * can be recognised from the value alone (`sk-ant-`, `tvly-`, `AIza`).
   */
  keyPrefixes?: readonly string[];
  /** SV-11: words in the item's name that name the service, matched whole and case-insensitive. */
  keywords?: readonly string[];
  /** SV-11: how the key is sent. Absent means `Authorization: Bearer `. */
  auth?: VaultServiceAuth;
}

/**
 * Known API-key services. A key's hosts come from here unless the service is `custom`.
 * The prefixes, keywords and auth styles are SV-11's: enough for the Hub to work out
 * where a key named only "my key" goes. Only conventions we are sure of are listed; a
 * service that is not here still works, with no hosts until its first use binds one.
 */
export const VAULT_SERVICES: readonly VaultService[] = [
  {
    id: "tavily",
    name: "Tavily",
    hosts: ["api.tavily.com"],
    env: "TAVILY_API_KEY",
    powers: ["web_search"],
    keyPrefixes: ["tvly-"],
    keywords: ["tavily"],
  },
  {
    id: "exa",
    name: "Exa",
    hosts: ["api.exa.ai"],
    env: "EXA_API_KEY",
    powers: ["web_search"],
    keywords: ["exa"],
    auth: { header: "x-api-key" },
  },
  {
    id: "brave",
    name: "Brave Search",
    hosts: ["api.search.brave.com"],
    env: "BRAVE_API_KEY",
    powers: ["web_search"],
    keywords: ["brave"],
    auth: { header: "X-Subscription-Token" },
  },
  {
    id: "xai",
    name: "xAI",
    hosts: ["api.x.ai"],
    env: "XAI_API_KEY",
    powers: ["x_search", "image", "video"],
    keyPrefixes: ["xai-"],
    keywords: ["grok", "grokbot", "xai"],
  },
  {
    id: "x",
    name: "X API",
    hosts: ["api.x.com", "api.twitter.com"],
    env: "X_BEARER_TOKEN",
    powers: [],
    keywords: ["twitter", "x api"],
  },
  {
    id: "openai",
    name: "OpenAI",
    hosts: ["api.openai.com"],
    env: "OPENAI_API_KEY",
    powers: ["image", "stt", "tts"],
    keyPrefixes: ["sk-proj-"],
    keywords: ["openai", "chatgpt"],
  },
  {
    id: "anthropic",
    name: "Anthropic",
    hosts: ["api.anthropic.com"],
    env: "ANTHROPIC_API_KEY",
    powers: [],
    keyPrefixes: ["sk-ant-"],
    keywords: ["anthropic", "claude"],
    auth: { header: "x-api-key" },
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    hosts: ["openrouter.ai"],
    env: "OPENROUTER_API_KEY",
    powers: [],
    keyPrefixes: ["sk-or-"],
    keywords: ["openrouter"],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    hosts: ["api.deepseek.com"],
    env: "DEEPSEEK_API_KEY",
    powers: [],
    keywords: ["deepseek"],
  },
  {
    id: "nanogpt",
    name: "NanoGPT",
    hosts: ["nano-gpt.com"],
    env: "NANOGPT_API_KEY",
    powers: [],
    keywords: ["nano-gpt", "nanogpt", "nano gpt"],
  },
  {
    id: "groq",
    name: "Groq",
    hosts: ["api.groq.com"],
    env: "GROQ_API_KEY",
    powers: [],
    keyPrefixes: ["gsk_"],
    keywords: ["groq"],
  },
  {
    id: "mistral",
    name: "Mistral",
    hosts: ["api.mistral.ai"],
    env: "MISTRAL_API_KEY",
    powers: [],
    keywords: ["mistral"],
  },
  {
    id: "perplexity",
    name: "Perplexity",
    hosts: ["api.perplexity.ai"],
    env: "PERPLEXITY_API_KEY",
    powers: [],
    keyPrefixes: ["pplx-"],
    keywords: ["perplexity"],
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    hosts: ["huggingface.co", "api-inference.huggingface.co"],
    env: "HF_TOKEN",
    powers: [],
    keyPrefixes: ["hf_"],
    keywords: ["huggingface", "hugging face"],
  },
  {
    id: "google-ai",
    name: "Google AI (Gemini)",
    hosts: ["generativelanguage.googleapis.com"],
    env: "GEMINI_API_KEY",
    powers: ["image", "video"],
    keyPrefixes: ["AIza"],
    keywords: ["gemini", "google ai"],
    auth: { header: "x-goog-api-key" },
  },
  {
    id: "elevenlabs",
    name: "ElevenLabs",
    hosts: ["api.elevenlabs.io"],
    env: "ELEVENLABS_API_KEY",
    powers: ["tts", "stt"],
    keywords: ["elevenlabs", "eleven"],
    auth: { header: "xi-api-key" },
  },
  {
    // Voice dictation: Deepgram speech-to-text (`/v1/listen`), keyed with `Token <key>`.
    id: "deepgram",
    name: "Deepgram",
    hosts: ["api.deepgram.com"],
    env: "DEEPGRAM_API_KEY",
    powers: ["stt"],
    keywords: ["deepgram"],
    auth: { header: "Authorization", prefix: "Token " },
  },
  {
    id: "github",
    name: "GitHub",
    hosts: ["api.github.com"],
    env: "GITHUB_TOKEN",
    powers: [],
    keyPrefixes: ["ghp_", "github_pat_", "gho_"],
    keywords: ["github"],
  },
  {
    // CN-09: the optional Composio connector's own project key. It reaches Composio's API
    // only; the apps' sign-ins stay in Composio's account, never in BokyBot.
    id: "composio",
    name: "Composio",
    hosts: ["backend.composio.dev"],
    env: "COMPOSIO_API_KEY",
    powers: [],
    keywords: ["composio"],
    auth: { header: "x-api-key" },
  },
  {
    // BE-01: one AgentMail key per user, shared by that user's bots' inboxes. It reaches
    // the REST API and the WebSocket only; both hosts are fixed here so no tool can send
    // it anywhere else.
    id: "agentmail",
    name: "AgentMail",
    hosts: ["api.agentmail.to", "ws.agentmail.to"],
    env: "AGENTMAIL_API_KEY",
    powers: [],
    keywords: ["agentmail", "agent mail"],
  },
  {
    // Purelymail bot email app passwords. Default hosts cover Purelymail's SMTP, POP3 and
    // IMAP servers; each connected bot inbox binds its vault item strictly to its own
    // inbound and SMTP hosts.
    id: "purelymail",
    name: "Purelymail",
    hosts: [
      "smtp.purelymail.com",
      "pop3.purelymail.com",
      "imap.purelymail.com",
    ],
    env: "PURELYMAIL_PASSWORD",
    powers: [],
    keywords: ["purelymail"],
  },
  { id: "custom", name: "Other", hosts: [], env: "CUSTOM_API_KEY", powers: [] },
];

export function vaultService(id: string): VaultService | undefined {
  return VAULT_SERVICES.find((s) => s.id === id);
}

/** All of the user's own bots, or the ones named. Never another user's (INV-03). */
export const VaultBots = z.union([
  z.literal("all"),
  z.array(BotId).min(1).max(64),
]);
export type VaultBots = z.infer<typeof VaultBots>;

/**
 * A time to live, in seconds (OpenBao's TTL). The Hub turns it into `expiresAt` with its
 * own clock, so a browser's wrong clock can't make a 10-minute secret last a day.
 * One minute to five years.
 */
export const VaultExpiresIn = z
  .number()
  .int()
  .min(60)
  .max(5 * 366 * 24 * 3600);

export const VaultItemSource = z.enum([
  "settings",
  "chat",
  "quarantine",
  "import",
  /** An H-61 secret saved before the vault existed, listed as an `api_key`. */
  "legacy",
]);
export type VaultItemSource = z.infer<typeof VaultItemSource>;

/**
 * Item names may come from a bot through a chat card, so they are model text: no control,
 * bidi or invisible characters. SV-11: a person may name a key anything this allows.
 */
export const VaultItemName = modelTextLine(128);
const ItemName = VaultItemName;

/** Safe POSIX SSH username: never starts with `-` (prevents OpenSSH option injection). */
export const SshUsername = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/);
export type SshUsername = z.infer<typeof SshUsername>;

/** What a person sets about an item, as against what the Hub derives from its values. */
export const VaultItemFields = z.object({
  name: ItemName,
  /** `api_key`: a `VAULT_SERVICES` id. */
  service: VaultServiceId.optional(),
  /** `api_key` / `ssh_key` / `sudo`: where the credential may go. Optional explicit host allowlist for API keys, SSH keys, and SSH-enabled sudo items. */
  hosts: z.array(VaultHostInput).min(1).max(16).optional(),
  /** `api_key`: the env name for use as is. Defaults to the service's. */
  envName: VaultEnvName.optional(),
  /** `login`: where it may be filled. `passkey`: the Hub sets it from the `rpId`. */
  sites: z.array(VaultSite).min(1).max(16).optional(),
  /**
   * No default, so `vault.update` can tell "unchanged" (absent) from "every bot" (`all`).
   * Absent on `vault.add` means `all`.
   */
  bots: VaultBots.optional(),
  /** `api_key`: the capabilities the user turned on for this key (SV-05). */
  useFor: z.array(CapabilitySlot).max(8).optional(),
  /** `sudo`: the device whose sudo it unlocks (one of the user's own, SV-12). Optional when targeting SSH hosts/credentials instead. */
  device: DeviceId.optional(),
  /** `sudo`: optional link to one of the user's `ssh_key` credentials for remote sudo via `vault_ssh`. */
  sshItem: SecretHandle.optional(),
  /** `ssh_key` / `sudo`: optional default SSH username for key/sudo items; required for password SSH items used by `vault_ssh`. */
  sshUsername: SshUsername.optional(),
  /** `ssh_key` (password auth): when true, `vault_ssh` reuses the SSH login password for remote `sudo`. */
  sudoUsesSshPassword: z.boolean().optional(),
});
export type VaultItemFields = z.infer<typeof VaultItemFields>;

/** Editable metadata fields for `vault.update`; `null` or `[]` clears optional restrictions. */
export const VaultItemUpdateFields = VaultItemFields.partial().extend({
  /** `null` or `[]` clears host restrictions on an edit (absent keeps existing hosts). */
  hosts: z.array(VaultHostInput).max(16).nullable().optional(),
  /** `null` clears device binding when moving a `sudo` item to SSH-only. */
  device: DeviceId.nullable().optional(),
  /** `null` clears linked SSH credential on a `sudo` item. */
  sshItem: SecretHandle.nullable().optional(),
  /** `null` clears the default SSH username on an edit (absent keeps existing). */
  sshUsername: SshUsername.nullable().optional(),
  /** `null` disables reusing the SSH login password for remote sudo. */
  sudoUsesSshPassword: z.boolean().nullable().optional(),
});
export type VaultItemUpdateFields = z.infer<typeof VaultItemUpdateFields>;

/** One item as lists, events and `vault_list` show it. Never a value. */
export const VaultItem = VaultItemFields.extend({
  id: SecretHandle,
  type: VaultItemType,
  /** Stored/emitted hosts are always canonical `SecretHost` entries (omitted when empty). */
  hosts: z.array(SecretHost).min(1).max(16).optional(),
  bots: VaultBots,
  status: z.enum(["active", "revoked"]),
  source: VaultItemSource,
  /** The bot it was added through, from chat. */
  botId: BotId.optional(),
  /** `login`: which values it holds, so the list and the bot can tell without reading them. */
  hasUsername: z.boolean().optional(),
  hasPassword: z.boolean().optional(),
  hasTotp: z.boolean().optional(),
  hasNote: z.boolean().optional(),
  /** `passkey`: the site it belongs to. Not secret: the site knows it. */
  rpId: SecretHost.optional(),
  /** `card`: shown as "Visa •••• 4242". */
  brand: z.string().max(32).optional(),
  last4: z
    .string()
    .regex(/^[0-9]{4}$/)
    .optional(),
  /** `ssh_key`: authentication method, public key, SHA-256 fingerprint, algorithm, passphrase, and sudo password presence. Not secret. */
  sshAuth: z.enum(["key", "password"]).optional(),
  publicKey: z.string().max(2048).optional(),
  fingerprint: z.string().max(128).optional(),
  keyType: z.string().max(32).optional(),
  hasPassphrase: z.boolean().optional(),
  hasSudoPassword: z.boolean().optional(),
  expiresAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  lastUsedAt: Timestamp.optional(),
});
export type VaultItem = z.infer<typeof VaultItem>;

/** A value as typed: never trimmed, since a password may end in a space. */
const Value = (max: number) => z.string().min(1).max(max);
const Note = Value(SECRET_VALUE_MAX).optional();
const Base64Url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);

/**
 * An item's values, by type. They travel only in `vault.add`, `vault.update`,
 * `vault.reveal` and `secret.submit`.
 */
export const VaultValues = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("api_key"),
    key: Value(SECRET_VALUE_MAX),
    note: Note,
  }),
  z
    .object({
      type: z.literal("login"),
      username: Value(1024).optional(),
      password: Value(4096).optional(),
      /** A base32 seed or an `otpauth://totp/…` URI (RFC 6238; Bitwarden takes both). */
      totp: Value(2048).optional(),
      note: Note,
    })
    .refine(
      (v) => v.username !== undefined || v.password !== undefined,
      "a user name or a password",
    ),
  z.object({
    type: z.literal("card"),
    cardholderName: Value(128).optional(),
    /** Digits, with the spaces or dashes people type. The Hub keeps digits only. */
    number: z
      .string()
      .regex(/^[0-9][0-9 -]{10,24}[0-9]$/)
      .refine((n) => {
        const d = n.replace(/[ -]/g, "").length;
        return d >= 12 && d <= 19;
      }, "12 to 19 digits"),
    expMonth: z.string().regex(/^(0?[1-9]|1[0-2])$/),
    expYear: z.string().regex(/^(20)?[0-9]{2}$/),
    code: z
      .string()
      .regex(/^[0-9]{3,4}$/)
      .optional(),
    note: Note,
  }),
  /** SV-12: a device's sudo password, typed only into that device's sudo. */
  z.object({
    type: z.literal("sudo"),
    password: Value(MAX_TERMINAL_SECRET_CHARS),
    note: Note,
  }),
  /**
   * SSH credential used by `vault_ssh`: either an OpenSSH / PEM private key (with
   * optional passphrase) or a single-line SSH password (paired with `fields.sshUsername`).
   * May also carry an optional single-line `sudoPassword` for remote `sudo`.
   */
  z
    .object({
      type: z.literal("ssh_key"),
      privateKey: Value(SECRET_VALUE_MAX).optional(),
      passphrase: Value(1024).optional(),
      publicKey: Value(2048).optional(),
      password: Value(MAX_TERMINAL_SECRET_CHARS)
        .refine((p) => !/[\r\n]/.test(p), "must be a single-line password")
        .optional(),
      sudoPassword: Value(MAX_TERMINAL_SECRET_CHARS)
        .refine((p) => !/[\r\n]/.test(p), "must be a single-line password")
        .optional(),
      note: Note,
    })
    .refine(
      (v) => (v.privateKey !== undefined) !== (v.password !== undefined),
      "either a private key or a password",
    )
    .refine(
      (v) =>
        v.password === undefined ||
        (v.passphrase === undefined && v.publicKey === undefined),
      "a password SSH credential cannot include a passphrase or public key",
    ),
  /** Bitwarden's `fido2Credential`: ES256 (ECDSA P-256) only, the key as PKCS#8. */
  z.object({
    type: z.literal("passkey"),
    credentialId: Base64Url(1366),
    keyValue: Base64Url(1024),
    rpId: SecretHost,
    userHandle: Base64Url(128).optional(),
    userName: Value(256).optional(),
    counter: z.number().int().min(0).max(0xffffffff).default(0),
    discoverable: z.boolean().default(true),
    note: Note,
  }),
]);
export type VaultValues = z.infer<typeof VaultValues>;

/** The form a bot's `secret_request` asks the card to show (SV-04). Never a value. */
export const VaultRequestForm = z.object({
  type: VaultTypedItemType,
  name: ItemName.optional(),
  service: VaultServiceId.optional(),
  hosts: z.array(SecretHost).min(1).max(16).optional(),
  envName: VaultEnvName.optional(),
  sites: z.array(VaultSite).min(1).max(16).optional(),
});
export type VaultRequestForm = z.infer<typeof VaultRequestForm>;

/** A live TOTP code for `vault.reveal`, so the person can type it elsewhere. */
export const VaultTotpCode = z.object({
  code: z.string().regex(/^[0-9]{6,8}$/),
  period: z.number().int().min(1).max(300),
  /** When this code stops working. */
  validUntil: Timestamp,
});
export type VaultTotpCode = z.infer<typeof VaultTotpCode>;

/** The longest selection `vault.delete` and `vault.revoke` take. */
export const VAULT_BULK_MAX = 256;
