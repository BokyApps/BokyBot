import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds end-to-end upstream model transparency columns to `runs` and `run_telemetry`:
 * - `runs.brain`: answering brain (both API and harness runs, including failover)
 * - `runs.resolved_model`: concrete upstream model reported by the provider/runtime
 * - `runs.model_mismatch`: 1 when upstream unexpectedly substituted a different model
 * - `run_telemetry.{brain_id,requested_model,resolved_model,model_mismatch}`
 */
export const v158UpstreamModelTransparency: Migration = {
  version: 158,
  name: "upstream_model_transparency",
  sql: `
    ALTER TABLE runs
      ADD COLUMN brain TEXT CHECK (brain IS NULL OR json_valid(brain));
    ALTER TABLE runs
      ADD COLUMN resolved_model TEXT CHECK (
        resolved_model IS NULL OR (length(resolved_model) >= 1 AND length(resolved_model) <= 200)
      );
    ALTER TABLE runs
      ADD COLUMN model_mismatch INTEGER CHECK (
        model_mismatch IS NULL OR model_mismatch IN (0, 1)
      );

    ALTER TABLE run_telemetry
      ADD COLUMN brain_id TEXT CHECK (
        brain_id IS NULL OR (length(brain_id) >= 1 AND length(brain_id) <= 160)
      );
    ALTER TABLE run_telemetry
      ADD COLUMN requested_model TEXT CHECK (
        requested_model IS NULL OR (length(requested_model) >= 1 AND length(requested_model) <= 200)
      );
    ALTER TABLE run_telemetry
      ADD COLUMN resolved_model TEXT CHECK (
        resolved_model IS NULL OR (length(resolved_model) >= 1 AND length(resolved_model) <= 200)
      );
    ALTER TABLE run_telemetry
      ADD COLUMN model_mismatch INTEGER CHECK (
        model_mismatch IS NULL OR model_mismatch IN (0, 1)
      );
  `,
};
