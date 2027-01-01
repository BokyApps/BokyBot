/**
 * Owner-only Sandbox Runtime Host status and selector under Settings → Security and Approvals.
 *
 * Shows which container-capable host (auto-detected or pinned) currently powers isolated
 * bot sandboxes (`sandbox`, `browser`, `desktop`, and `/work` scratch files), and lets
 * the Hub owner switch between Auto (recommended) or a specific container-capable device.
 */
import {
  type DeviceId,
  ErrorCode,
  type SandboxHostStatus,
} from "@bokybot/protocol";
import { useCallback, useEffect, useState } from "react";
import type { SecurityClient } from "./SecurityApprovalsPanel.tsx";

function runtimeLabel(runtime: SandboxHostStatus["runtime"]): string {
  if (runtime === "podman") return "Podman";
  if (runtime === "docker") return "Docker";
  return "Container engine detected on first run";
}

export function SandboxHostSection({ client }: { client: SecurityClient }) {
  const [status, setStatus] = useState<SandboxHostStatus | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [savedNote, setSavedNote] = useState<string>();

  const load = useCallback(async () => {
    if (!client.request) return;
    try {
      const next = await client.request("sandbox.host.status", {});
      if (!next || !Array.isArray(next.candidates)) {
        setUnavailable(true);
        return;
      }
      setStatus(next);
      setUnavailable(false);
      setError(undefined);
    } catch (err) {
      const code = (err as { code?: number } | null)?.code;
      if (code === ErrorCode.Forbidden || code === ErrorCode.MethodNotFound) {
        setUnavailable(true);
      }
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  if (unavailable || !status) return null;

  const onSelect = async (rawValue: string) => {
    if (!client.request || saving) return;
    setSaving(true);
    setError(undefined);
    setSavedNote(undefined);
    const nextValue = rawValue === "" ? null : (rawValue as DeviceId);
    try {
      await client.request("hub.config.set", {
        key: "sandboxHostDevice",
        value: nextValue,
      });
      await load();
      setSavedNote(
        nextValue === null
          ? "Sandbox Runtime Host set to Auto."
          : "Sandbox Runtime Host updated.",
      );
    } catch (err) {
      const code = (err as { code?: number } | null)?.code;
      if (code === ErrorCode.ReauthRequired) {
        setError("Confirm your sign-in to change the Sandbox Runtime Host.");
      } else {
        setError("Could not update the Sandbox Runtime Host. Try again.");
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      aria-labelledby="sandbox-host-heading"
      className="flex min-w-0 flex-col gap-2.5 rounded-card border border-border bg-surface p-2.5 sm:p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="sandbox-host-heading" className="text-base font-semibold">
          Sandbox Runtime Host
        </h2>
        <span
          className={`rounded-full px-2 py-0.5 text-xs font-medium ${
            status.online ? "bg-surface-2 text-fg" : "bg-surface-2 text-danger"
          }`}
        >
          {status.online
            ? `${status.mode === "pinned" ? "Pinned" : "Auto"} · ${status.activeDeviceName ?? "Ready"}`
            : "Offline"}
        </span>
      </div>
      <p className="text-xs text-muted">
        Sandboxed bots get their own isolated container shell, Chromium browser,
        and Linux desktop box with zero paired device access. Each bot and user
        gets a separate container and private <code>/work</code> scratch folder.
      </p>
      {status.online ? (
        <p className="text-xs text-fg">
          Active host:{" "}
          <span className="font-medium">
            {status.activeDeviceName}
            {status.isHubLocal ? " (Hub local)" : ""}
          </span>{" "}
          · {runtimeLabel(status.runtime)}
        </p>
      ) : (
        <p role="status" className="text-xs text-danger">
          {status.reason ??
            "No container-capable host is online to run bot sandboxes."}
        </p>
      )}
      <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-fg">
        <span>Host powering bot sandboxes</span>
        <select
          aria-label="Sandbox Runtime Host"
          value={status.configuredDeviceId ?? ""}
          disabled={saving || status.configuredFromEnv}
          onChange={(e) => void onSelect(e.currentTarget.value)}
          className="min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg disabled:opacity-60"
        >
          <option value="">
            Auto (recommended — Hub local or container-capable host)
          </option>
          {status.candidates.map((c) => (
            <option key={c.deviceId} value={c.deviceId}>
              {c.name}
              {c.isHubLocal ? " (Hub local)" : ""}
              {c.runtime ? ` · ${c.runtime}` : ""}
              {c.online ? " · online" : " · offline"}
            </option>
          ))}
        </select>
      </label>
      {status.configuredFromEnv ? (
        <p className="text-xs text-muted">
          Locked by environment configuration (
          <code>BOKY_SANDBOX_HOST_DEVICE</code>).
        </p>
      ) : null}
      {savedNote ? (
        <p role="status" className="text-xs text-muted">
          {savedNote}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}
