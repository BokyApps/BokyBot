/**
 * Hub configuration (RF-14): two-layer configuration with Zod validation and secret-safe
 * provenance.
 *
 * - Layer 1 (`bootstrap`, env-only): bind/network/storage/TLS/proxy-trust/vault-key/secret-ref
 *   and API-key variables required before SQLite opens or defining security boundaries. Never
 *   overridable from the database.
 * - Layer 2 (`runtime`, DB-backed with backward-compatible env override): operator policy knobs
 *   persisted in `hub_config_settings` with strict `env > settings > default` precedence.
 *
 * `loadConfig()` remains a 100% backward-compatible wrapper over `resolveConfig({ env })`.
 */

export * from "./config/handler.ts";
export * from "./config/resolve.ts";
