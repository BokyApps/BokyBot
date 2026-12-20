/**
 * Gateway credential sealing (Vault) and Vault-rooted AES-256-GCM DEK KV store
 * for stateful WhatsApp Signal keys (`bot_gateway_auth_state`).
 */
import {
  createCipheriv,
  createDecipheriv,
  randomBytes as cryptoRandomBytes,
} from "node:crypto";
import {
  type BotGatewayId,
  GatewayCredentialsInput,
  type GatewayPlatform,
  type GatewayPlatformConfig,
  type GatewayTestResult,
  type UserId,
} from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import type { PinnedFetch } from "../net/egress.ts";
import type { Lookup } from "../providers/hosts.ts";
import type { Vault } from "../vault/index.ts";
import { cleanOneLine, scrubGatewayOutbound } from "./security.ts";
import type { GatewayStore } from "./store.ts";
import type {
  GatewayAdapterRegistry,
  GatewayEncryptedKvStore,
} from "./types.ts";

export const GATEWAY_CREDENTIAL_KIND = "gateway_credentials";
export const GATEWAY_WHATSAPP_DEK_KIND = "gateway_whatsapp_dek";

const CIPHER = "aes-256-gcm";
const DEK_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const AAD_DOMAIN = "bokybot.gateway.auth.v1";

/** Produces a short non-secret masked hint for UI display (never enough entropy to auth). */
export function formatAuthHint(
  creds: GatewayCredentialsInput | null,
): string | null {
  if (!creds) return null;
  const tail4 = (raw: string): string =>
    raw.length <= 4 ? "••••" : `••••${raw.slice(-4)}`;
  switch (creds.platform) {
    case "telegram":
    case "discord":
      return tail4(creds.botToken);
    case "slack": {
      const prefix = creds.botToken.startsWith("xoxb-") ? "xoxb-" : "";
      return `${prefix}${tail4(creds.botToken)}`;
    }
    case "matrix":
      return tail4(creds.accessToken);
    case "ntfy":
      return creds.accessToken ? tail4(creds.accessToken) : null;
    case "whatsapp":
      return null;
  }
}

/** Extracts raw secret strings from credentials so outbound scrubbing always redacts them. */
export function extractGatewaySecrets(
  creds: GatewayCredentialsInput | null,
): string[] {
  if (!creds) return [];
  switch (creds.platform) {
    case "telegram":
    case "discord":
      return [creds.botToken];
    case "slack":
      return [creds.botToken, creds.appToken];
    case "matrix":
      return [creds.accessToken];
    case "ntfy":
      return creds.accessToken ? [creds.accessToken] : [];
    case "whatsapp":
      return [];
  }
}

/** Whether the given credential input actually contains a secret to seal in Vault. */
export function hasSealableSecret(creds: GatewayCredentialsInput): boolean {
  switch (creds.platform) {
    case "whatsapp":
      return false;
    case "ntfy":
      return creds.accessToken !== undefined && creds.accessToken.length > 0;
    default:
      return true;
  }
}

export function sealGatewayCredentials(
  vault: Pick<Vault, "put" | "replace" | "delete">,
  userId: UserId,
  creds: GatewayCredentialsInput,
  existingRef: string | null = null,
): { vaultRef: string | null; authHint: string | null } {
  if (!hasSealableSecret(creds)) {
    if (existingRef !== null && creds.platform !== "whatsapp") {
      vault.delete(userId, existingRef);
      return { vaultRef: null, authHint: null };
    }
    return { vaultRef: existingRef, authHint: null };
  }
  const plaintext = JSON.stringify(creds);
  const authHint = formatAuthHint(creds);
  if (
    existingRef !== null &&
    vault.replace(userId, existingRef, GATEWAY_CREDENTIAL_KIND, plaintext)
  ) {
    return { vaultRef: existingRef, authHint };
  }
  const vaultRef = vault.put(userId, GATEWAY_CREDENTIAL_KIND, plaintext);
  if (existingRef !== null && existingRef !== vaultRef) {
    vault.delete(userId, existingRef);
  }
  return { vaultRef, authHint };
}

export function openGatewayCredentials(
  vault: Pick<Vault, "get">,
  userId: UserId,
  platform: GatewayPlatform,
  vaultRef: string | null,
): GatewayCredentialsInput | null {
  if (vaultRef === null || platform === "whatsapp") return null;
  const raw = vault.get(userId, vaultRef);
  if (raw === null) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = GatewayCredentialsInput.safeParse(parsedJson);
  if (!parsed.success || parsed.data.platform !== platform) return null;
  return parsed.data;
}

export function shredGatewayVaultRef(
  vault: Pick<Vault, "delete">,
  userId: UserId,
  vaultRef: string | null,
): void {
  if (vaultRef !== null) {
    vault.delete(userId, vaultRef);
  }
}

function buildAuthAad(
  userId: UserId,
  gatewayId: BotGatewayId,
  category: string,
  entryId: string,
): Buffer {
  return Buffer.from(
    JSON.stringify([AAD_DOMAIN, userId, gatewayId, category, entryId]),
    "utf8",
  );
}

export interface WhatsAppAuthKvOptions {
  store: GatewayStore;
  vault: Pick<Vault, "put" | "get" | "delete">;
  userId: UserId;
  gatewayId: BotGatewayId;
  getVaultRef: () => string | null;
  setVaultRef: (ref: string | null) => void;
  now: () => number;
  randomBytes?: (n: number) => Uint8Array;
}

/**
 * Vault-rooted AES-256-GCM envelope KV store for WhatsApp Signal keys.
 * A 256-bit DEK is sealed in `Vault` under `gateway_whatsapp_dek`; each Signal entry is
 * encrypted with a fresh 96-bit nonce and AAD bound to `(userId, gatewayId, category, entryId)`.
 * Deleting the gateway or calling `clear()` shreds the DEK from Vault and drops all rows.
 */
export function createWhatsAppAuthKv(
  opts: WhatsAppAuthKvOptions,
): GatewayEncryptedKvStore {
  const { store, vault, userId, gatewayId, getVaultRef, setVaultRef, now } =
    opts;
  const random = opts.randomBytes ?? ((n: number) => cryptoRandomBytes(n));

  const loadDek = (createIfMissing: boolean): Buffer | null => {
    let ref = getVaultRef();
    if (ref === null) {
      if (!createIfMissing) return null;
      const fresh = Buffer.from(random(DEK_BYTES));
      try {
        if (fresh.length !== DEK_BYTES) {
          throw new Error("short DEK from random source");
        }
        ref = vault.put(
          userId,
          GATEWAY_WHATSAPP_DEK_KIND,
          fresh.toString("base64url"),
        );
        setVaultRef(ref);
        return Buffer.from(fresh);
      } finally {
        fresh.fill(0);
      }
    }
    const raw = vault.get(userId, ref);
    if (raw === null) return null;
    const dek = Buffer.from(raw, "base64url");
    if (dek.length !== DEK_BYTES) {
      dek.fill(0);
      throw new Error("corrupt gateway WhatsApp DEK length");
    }
    return dek;
  };

  return {
    get(category, ids) {
      const out: Record<string, string> = {};
      if (ids.length === 0) return out;
      const dek = loadDek(false);
      if (dek === null) return out;
      try {
        for (const id of ids) {
          const row = store.getAuthEntry(userId, gatewayId, category, id);
          if (!row) continue;
          if (
            row.nonce.byteLength !== NONCE_BYTES ||
            row.ciphertext.byteLength < TAG_BYTES
          ) {
            throw new Error("corrupt gateway auth state ciphertext");
          }
          const bodyLen = row.ciphertext.byteLength - TAG_BYTES;
          const body = Buffer.from(
            row.ciphertext.buffer,
            row.ciphertext.byteOffset,
            bodyLen,
          );
          const tag = Buffer.from(
            row.ciphertext.buffer,
            row.ciphertext.byteOffset + bodyLen,
            TAG_BYTES,
          );
          const decipher = createDecipheriv(CIPHER, dek, row.nonce);
          decipher.setAAD(buildAuthAad(userId, gatewayId, category, id));
          decipher.setAuthTag(tag);
          const plain = Buffer.concat([
            decipher.update(body),
            decipher.final(),
          ]);
          try {
            out[id] = plain.toString("utf8");
          } finally {
            plain.fill(0);
          }
        }
        return out;
      } finally {
        dek.fill(0);
      }
    },

    set(entries) {
      if (entries.length === 0) return;
      const hasWrites = entries.some((e) => e.value !== null);
      const dek = hasWrites ? loadDek(true) : null;
      const at = now();
      try {
        for (const entry of entries) {
          if (entry.value === null) {
            store.deleteAuthEntry(userId, gatewayId, entry.category, entry.id);
            continue;
          }
          if (dek === null) continue;
          const nonce = Buffer.from(random(NONCE_BYTES));
          const plain = Buffer.from(entry.value, "utf8");
          try {
            const cipher = createCipheriv(CIPHER, dek, nonce);
            cipher.setAAD(
              buildAuthAad(userId, gatewayId, entry.category, entry.id),
            );
            const encrypted = Buffer.concat([
              cipher.update(plain),
              cipher.final(),
            ]);
            const tag = cipher.getAuthTag();
            const combined = Buffer.concat([encrypted, tag]);
            store.upsertAuthEntry(
              userId,
              gatewayId,
              entry.category,
              entry.id,
              new Uint8Array(nonce),
              new Uint8Array(combined),
              at,
            );
          } finally {
            plain.fill(0);
          }
        }
      } finally {
        dek?.fill(0);
      }
    },

    listIds(category) {
      return store.listAuthIds(userId, gatewayId, category);
    },

    clear() {
      store.clearAuthState(userId, gatewayId);
      const ref = getVaultRef();
      if (ref !== null) {
        vault.delete(userId, ref);
        setVaultRef(null);
      }
    },
  };
}

/** Runs `adapter.testConnection` with bounded timeout and scrubs any secrets from errors. */
export async function runGatewayConnectionTest(input: {
  adapters: GatewayAdapterRegistry;
  config: GatewayPlatformConfig;
  credentials: GatewayCredentialsInput | null;
  allowPrivateHost: boolean;
  authKv?: GatewayEncryptedKvStore;
  fetch?: typeof globalThis.fetch;
  pinnedFetch?: PinnedFetch;
  lookup?: Lookup;
  logger: Logger;
  now: () => number;
  timeoutMs?: number;
}): Promise<GatewayTestResult> {
  const adapter = input.adapters.get(input.config.platform);
  if (!adapter) {
    return {
      ok: false,
      accountLabel: null,
      latencyMs: 0,
      error: `Adapter not available for platform ${input.config.platform}`,
    };
  }
  const startMs = input.now();
  try {
    const res = await adapter.testConnection({
      config: input.config,
      credentials: input.credentials,
      allowPrivateHost: input.allowPrivateHost,
      ...(input.authKv ? { authKv: input.authKv } : {}),
      ...(input.fetch ? { fetch: input.fetch } : {}),
      ...(input.pinnedFetch ? { pinnedFetch: input.pinnedFetch } : {}),
      ...(input.lookup ? { lookup: input.lookup } : {}),
      signal: AbortSignal.timeout(input.timeoutMs ?? 15_000),
    });
    return {
      ok: true,
      accountLabel: cleanOneLine(res.accountLabel, 160),
      latencyMs: Math.max(0, input.now() - startMs),
    };
  } catch (err) {
    return {
      ok: false,
      accountLabel: null,
      latencyMs: Math.max(0, input.now() - startMs),
      error: scrubGatewayOutbound(
        input.logger,
        err instanceof Error ? err.message : String(err),
        extractGatewaySecrets(input.credentials),
      ).slice(0, 500),
    };
  }
}
