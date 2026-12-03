/**
 * The vault (H-15): secrets encrypted at rest, referenced everywhere else by `secretRef`.
 * Design and reasons: `README.md` beside this file.
 *
 *   const vault = openVault({ db: storage.db, dataDir: config.dataDir, key: config.vault, logger });
 *   const ref = vault.put(userId, "provider_api_key", apiKey);
 *   vault.get(userId, ref);   // the key, or null for a missing (or someone else's) ref
 */
export { VaultError, type VaultErrorCode } from "./errors.ts";
export {
  createExternalSecrets,
  type ExternalSecrets,
  isExternalRef,
  parseEnvFile,
  withExternalSecrets,
} from "./external.ts";
export { KEY_BYTES, VAULT_KEY_FILENAME, type VaultKeySource } from "./key.ts";
export {
  isSecretRef,
  MAX_PLAINTEXT_BYTES,
  type OpenVaultOptions,
  openVault,
  type SecretRef,
  VAULT_FORMAT_VERSION,
  type Vault,
} from "./vault.ts";
