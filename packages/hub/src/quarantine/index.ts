/**
 * Credential quarantine (H-64): detection and the vault hold around it. See `service.ts` for
 * the caps, the expiry and `secret.keep`/`secret.discard`; `detect.ts` for what counts as a
 * credential; `sources.ts` for where a find came from and what reaches it again (H-66);
 * `sweep.ts` for the sweep of what was stored before (H-65).
 */
export {
  detectSecrets,
  replaceHits,
  type SecretHit,
  type SecretHitSourceType,
} from "./detect.ts";
export {
  createQuarantine,
  type HoldContext,
  isTestOrExamplePath,
  MAX_HOLDS_PER_RUN,
  MAX_HOLDS_PER_USER,
  MAX_SOURCES_PER_RUN,
  QUARANTINE_KIND,
  QUARANTINE_TTL_MS,
  type Quarantine,
  type QuarantineOptions,
} from "./service.ts";
export { callSources, safeCommandHint } from "./sources.ts";
export { createStoredSweep, type StoredSweep } from "./sweep.ts";
