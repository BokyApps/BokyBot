/**
 * Secret entry in chat (H-61): the `secret_request` tool, `secret.*` client methods, and
 * `reveal`, the handle-to-value step H-62's tools go through.
 *
 *   const secrets = createSecrets({ storage, stream, vault, devices, logger });
 *   hubTools.push(secrets.tool); composeHandlers(..., secrets.handler);
 */
export {
  createSecrets,
  MAX_SECRET_REQUESTS_PER_RUN,
  SECRET_REQUEST_TTL_MS,
  type Secrets,
  type SecretsOptions,
  USER_SECRET_KIND,
} from "./service.ts";
export {
  createSecretStore,
  MAX_STORE_NAME,
  MAX_STORED_VALUE,
  SECRET_STORE_TOOL,
  type SecretStore,
  type SecretStoreOptions,
  type StoreBackend,
  type StoreBitwardenConfig,
  type StoreOpenBaoConfig,
  type StoreResult,
} from "./store.ts";
export {
  createRunSudoStore,
  MAX_SUDO_AUTO_ENTRIES_PER_RUN,
  type RunSudoStore,
  type RunSudoStoreOptions,
  type SudoDropReason,
} from "./sudo-store.ts";
/**
 * H-62: the Hub-side tools that use a handle (`secret_add_provider`, `secret_http_request`,
 * `secret_write_file`), each held to the use the card named.
 */
export {
  createSecretUses,
  type ProviderFromSecret,
  SECRET_ADD_PROVIDER_TOOL,
  SECRET_HTTP_REQUEST_TOOL,
  SECRET_WRITE_FILE_TOOL,
  type SecretUses,
  type SecretUsesOptions,
} from "./use.ts";
