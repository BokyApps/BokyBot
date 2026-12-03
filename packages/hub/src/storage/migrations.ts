/**
 * Backward-compatible barrel (RF-13). The schema lives in `./migrations/` now — v1..v99
 * frozen in `legacy-v0-v99.ts`, v100+ one file each, registered in `index.ts` — but
 * every existing `import … from "./migrations.ts"` keeps working unchanged. New code
 * imports from `./migrations/index.ts`.
 */
export {
  LEGACY_MIGRATIONS,
  MIGRATIONS,
  type Migration,
  V100_PLUS_MIGRATIONS,
} from "./migrations/index.ts";
