/**
 * RF-14: owner-only diagnostics (`hub.config.get`) and step-up-gated runtime policy
 * mutations (`hub.config.set`).
 *
 * - `hub.config.get`: owner-only; returns redacted resolved config with provenance
 *   (`env | settings | default`) and layer (`bootstrap | runtime`). Never returns raw
 *   secrets.
 * - `hub.config.set`: owner-only + step-up (`INV-08`, both via `STEP_UP_METHODS` and
 *   direct `stepUp(conn)` defense-in-depth). Rejects bootstrap/unknown keys fail-closed,
 *   validates against the full resolved config, persists to `hub_config_settings`, and
 *   records an append-only redacted `audit_log` entry (`INV-20`) in one transaction.
 */

import {
  type ConfigSettingValue,
  ErrorCode,
  type HubConfigDiagnostics,
  RpcError,
  RuntimeConfigKey,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Storage } from "../storage/index.ts";
import {
  ConfigError,
  type ConfigProvenance,
  formatProvenanceDiagnostics,
  REDACTED_VALUE,
  type ResolvedConfig,
  sanitizeConfigValueForDisplay,
  validateRuntimeSettingValue,
} from "./resolve.ts";

const MAX_AUDIT_VALUE_CHARS = 1024;

export interface HubConfigHandlerOptions {
  storage: Pick<Storage, "db" | "users" | "audit" | "hubConfigSettings">;
  /** Produces the current redacted diagnostics view comparing boot-active config vs pending DB rows. */
  resolveDiagnostics: () => HubConfigDiagnostics;
  /** Formats diagnostics comparing boot-active provenance against a candidate pending provenance. */
  formatDiagnostics?: (pending: ConfigProvenance) => HubConfigDiagnostics;
  /**
   * Validates a full candidate DB runtime settings map against the active bootstrap/env
   * configuration (including cross-field rules such as `webSearch` + `webSearchUrl`).
   */
  validateSettings: (nextSettings: Record<string, unknown>) => ResolvedConfig;
  /** Recent-auth check (T1.02 / INV-08). */
  stepUp: (conn: ClientConnection) => void;
  now?: () => number;
}

function auditValueFor(
  key: RuntimeConfigKey,
  secret: boolean,
  raw: unknown,
  redactedDisplay: unknown,
): unknown {
  if (secret) {
    return redactedDisplay !== null ? REDACTED_VALUE : null;
  }
  if (raw === null) return null;
  const sanitized = sanitizeConfigValueForDisplay(
    key,
    raw as ConfigSettingValue,
  );
  const serialized = JSON.stringify(sanitized);
  if (serialized === undefined) return null;
  if (serialized.length > MAX_AUDIT_VALUE_CHARS) return "[truncated]";
  return sanitized;
}

export function hubConfigHandler(
  options: HubConfigHandlerOptions,
): ConnectionHandler {
  const { storage } = options;
  const now = options.now ?? Date.now;
  const formatDiagnostics =
    options.formatDiagnostics ??
    ((pending: ConfigProvenance) => formatProvenanceDiagnostics(pending));

  const requireOwner = (conn: ClientConnection) => {
    const user = storage.users.get(conn.identity.userId);
    if (user?.role !== "owner" || user.disabled) {
      throw new RpcError(ErrorCode.Forbidden, "not allowed");
    }
    return user;
  };

  return {
    client: {
      methods: {
        "hub.config.get": (conn) => {
          requireOwner(conn);
          return options.resolveDiagnostics();
        },
        "hub.config.set": (conn, { key, value }) => {
          requireOwner(conn);
          options.stepUp(conn);

          const parsedKey = RuntimeConfigKey.safeParse(key);
          if (!parsedKey.success) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "not a writable runtime configuration key",
            );
          }
          const runtimeKey = parsedKey.data;

          const nextSettings = storage.hubConfigSettings.all();
          let normalized: unknown = null;
          if (value === null) {
            delete nextSettings[runtimeKey];
          } else {
            try {
              normalized = validateRuntimeSettingValue(runtimeKey, value);
            } catch (err) {
              throw new RpcError(
                ErrorCode.InvalidParams,
                err instanceof ConfigError
                  ? err.message
                  : "invalid configuration value",
              );
            }
            nextSettings[runtimeKey] = normalized;
          }

          let resolved: ResolvedConfig;
          try {
            resolved = options.validateSettings(nextSettings);
          } catch (err) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              err instanceof ConfigError
                ? err.message
                : "invalid configuration",
            );
          }

          const pendingEntry = resolved.provenance[runtimeKey];
          const diagnostics = formatDiagnostics(resolved.provenance);
          const diagEntry = diagnostics.entries.find(
            (e) => e.key === runtimeKey,
          );
          const ts = now();
          storage.db.transaction(() => {
            if (value === null) {
              storage.hubConfigSettings.delete(runtimeKey);
            } else {
              storage.hubConfigSettings.set(
                runtimeKey,
                normalized,
                conn.identity.userId,
                ts,
              );
            }
            const id = storage.audit.open({
              userId: conn.identity.userId,
              ts,
              kind: "hub.config.set",
              summary: `${value === null ? "reset" : "set"} runtime config ${runtimeKey}`,
              detail: {
                key: runtimeKey,
                action: value === null ? "reset" : "set",
                value: auditValueFor(
                  runtimeKey,
                  pendingEntry.redacted,
                  normalized,
                  pendingEntry.value,
                ),
                effectiveSource: diagEntry?.source ?? pendingEntry.source,
                pendingSource: pendingEntry.source,
                restartRequired: diagEntry?.restartRequired ?? false,
              },
            });
            storage.audit.close(conn.identity.userId, id, {
              status: "finished",
              closedAt: ts,
            });
          })();

          return diagnostics;
        },
      },
    },
  };
}
