import { z } from "zod";

/**
 * RF-14: two-layer Hub configuration diagnostics and runtime-setting mutations.
 *
 * - Layer 1 (`bootstrap`): network bind, storage paths, TLS/proxy trust, vault master
 *   keys, external secret stores, host binaries, and API keys. Strictly env-only; never
 *   writable through RPC or SQLite.
 * - Layer 2 (`runtime`): operator policy knobs backed by `hub_config_settings` with strict
 *   `env > settings > default` precedence.
 */
export const ConfigLayer = z.enum(["bootstrap", "runtime"]);
export type ConfigLayer = z.infer<typeof ConfigLayer>;

export const ConfigSource = z.enum(["env", "settings", "default"]);
export type ConfigSource = z.infer<typeof ConfigSource>;

export const RUNTIME_CONFIG_KEYS = [
  "logLevel",
  "xaiClientId",
  "subscriptionsOff",
  "memoryProvider",
  "cliProxy",
  "hindsightLlmProvider",
  "hindsightLlmModel",
  "memoryWriteApproval",
  "claudeCodeAuth",
  "codexAuth",
  "runtimeDenyAccounts",
  "webSearchUrl",
  "pushSubject",
  "sessionTokenBudget",
  "modelPrices",
  "projectMaxWorkers",
  "fileMaxBytes",
  "uploadMaxBytes",
  "projectHostDevice",
] as const;

export const RuntimeConfigKey = z.enum(RUNTIME_CONFIG_KEYS);
export type RuntimeConfigKey = z.infer<typeof RuntimeConfigKey>;

const ModelPriceEntry = z.object({
  input: z.number().nonnegative().max(1_000_000),
  output: z.number().nonnegative().max(1_000_000),
  cachedInput: z.number().nonnegative().max(1_000_000).optional(),
});

/**
 * Bounded JSON value accepted for runtime config mutations and redacted provenance views.
 * `null` resets a runtime setting (removing its DB override so env or default applies).
 */
export const ConfigSettingValue = z.union([
  z.null(),
  z.boolean(),
  z.number().finite(),
  z.string().max(32_768),
  z.array(z.string().max(512)).max(64),
  z.record(z.string().min(1).max(200), ModelPriceEntry),
]);
export type ConfigSettingValue = z.infer<typeof ConfigSettingValue>;

export const ConfigProvenanceEntry = z.object({
  key: z.string().min(1).max(64),
  env: z.string().min(1).max(64),
  layer: ConfigLayer,
  /** Effective provenance currently active in the running Hub process. */
  source: ConfigSource,
  /** True when this setting holds sensitive material and its display value is redacted. */
  redacted: z.boolean(),
  /**
   * Sanitized display value currently active in the running Hub process. For
   * `redacted: true`, this is always `"[redacted]"` when configured or `null` when unset —
   * never raw secret material.
   */
  value: ConfigSettingValue,
  /**
   * True when a persisted DB setting differs from the active boot-time value and a Hub
   * restart is required for the change to take effect.
   */
  restartRequired: z.boolean(),
  /** Provenance that will take effect after restart (present only when `restartRequired`). */
  pendingSource: ConfigSource.optional(),
  /** Sanitized value that will take effect after restart (present only when `restartRequired`). */
  pendingValue: ConfigSettingValue.optional(),
});
export type ConfigProvenanceEntry = z.infer<typeof ConfigProvenanceEntry>;

export const HubConfigDiagnostics = z.object({
  /** True when one or more persisted runtime settings require a Hub restart to take effect. */
  restartRequired: z.boolean(),
  entries: z.array(ConfigProvenanceEntry).max(128),
});
export type HubConfigDiagnostics = z.infer<typeof HubConfigDiagnostics>;
