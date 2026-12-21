import { useEffect, useState } from "react";
import {
  type DesktopNodeState,
  type DesktopServiceMode,
  type DesktopStatus,
  useDesktopBridge,
} from "../desktop/desktop-bridge.ts";

export interface NodeVersionTarget {
  os: string;
  arch: string;
  available: boolean;
  file?: string;
}

export interface NodeVersionInfo {
  version: string;
  targets: readonly NodeVersionTarget[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type NodeVersionFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Fetches `${origin}/install/node-version.json` with `cache: "no-store"`.
 * Returns `null` when unreachable or malformed so update checks fail closed.
 */
export async function loadNodeVersion(
  origin: string,
  fetchImpl: NodeVersionFetch = (input, init) => globalThis.fetch(input, init),
): Promise<NodeVersionInfo | null> {
  if (!origin) return null;
  let url: string;
  try {
    const parsed = new URL("/install/node-version.json", origin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    url = parsed.toString();
  } catch {
    return null;
  }

  try {
    const response = await fetchImpl(url, { cache: "no-store" });
    if (!response.ok) return null;
    const body = (await response.json()) as unknown;
    if (!isRecord(body) || typeof body.version !== "string") return null;
    if (!Array.isArray(body.targets)) return null;

    const targets: NodeVersionTarget[] = [];
    for (const item of body.targets) {
      if (!isRecord(item)) continue;
      if (
        typeof item.os !== "string" ||
        typeof item.arch !== "string" ||
        typeof item.available !== "boolean"
      ) {
        continue;
      }
      targets.push({
        os: item.os,
        arch: item.arch,
        available: item.available,
        ...(typeof item.file === "string" ? { file: item.file } : {}),
      });
    }
    return { version: body.version, targets };
  } catch {
    return null;
  }
}

function normalizeVersion(version: string): string {
  return version.trim().replace(/^v(?=\d)/i, "");
}

/**
 * True when the Hub advertises a newer node version than the locally
 * installed node and offers an available binary for this device's platform.
 */
export function isNodeUpdateAvailable(
  status: DesktopStatus,
  versionInfo: NodeVersionInfo | null | undefined,
): boolean {
  if (!versionInfo) return false;
  if (
    status.node.state === "not_installed" ||
    status.node.state === "installing"
  ) {
    return false;
  }
  const latest = normalizeVersion(versionInfo.version);
  const current = status.node.version
    ? normalizeVersion(status.node.version)
    : "";
  if (!current || !latest || latest === "dev") return false;
  if (current === latest) return false;

  const targetOs = status.os === "macos" ? "darwin" : status.os;
  return versionInfo.targets.some(
    (target) =>
      target.os === targetOs &&
      target.arch === status.arch &&
      target.available === true,
  );
}

const OS_LABELS: Record<DesktopStatus["os"], string> = {
  linux: "Linux",
  macos: "macOS",
  windows: "Windows",
};

const STATE_LABELS: Record<DesktopNodeState, string> = {
  not_installed: "Not installed",
  installing: "Installing…",
  running: "Running",
  stopped: "Stopped",
  error: "Error",
};

const SERVICE_MODE_LABELS: Record<DesktopServiceMode, string> = {
  service: "Service",
  sidecar: "Sidecar",
  none: "None",
};

function badgeClass(state: DesktopNodeState): string {
  switch (state) {
    case "running":
      return "bg-ok/15 text-ok";
    case "installing":
      return "bg-accent/15 text-accent";
    case "error":
      return "bg-danger/10 text-danger";
    case "not_installed":
    case "stopped":
      return "bg-surface-2 text-muted";
  }
}

const primaryButton =
  "min-h-11 rounded-card bg-accent px-4 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const secondaryButton =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg hover:bg-surface-2 disabled:opacity-60";
const dangerButton =
  "min-h-11 rounded-card border border-danger/40 px-3 py-2 text-sm text-danger hover:bg-danger/10 disabled:opacity-60";

/**
 * Renders the "This computer" local control node card inside the BokyBot
 * Desktop app. Returns `null` in plain browsers.
 */
export function DesktopNodeCard({
  origin = "",
  loadVersion = loadNodeVersion,
}: {
  origin?: string;
  loadVersion?: (origin: string) => Promise<NodeVersionInfo | null>;
}) {
  const desktop = useDesktopBridge();
  const [versionInfo, setVersionInfo] = useState<NodeVersionInfo | null>(null);
  const nodeState = desktop?.status.node.state;

  useEffect(() => {
    if (!origin || !nodeState || nodeState === "not_installed") {
      setVersionInfo(null);
      return;
    }
    let live = true;
    void loadVersion(origin).then(
      (info) => {
        if (live) setVersionInfo(info);
      },
      () => {
        if (live) setVersionInfo(null);
      },
    );
    return () => {
      live = false;
    };
  }, [origin, nodeState, loadVersion]);

  if (desktop === null) return null;

  const { status, trigger } = desktop;
  const state = status.node.state;
  const installed =
    state === "running" || state === "stopped" || state === "error";
  const updateAvailable = isNodeUpdateAvailable(status, versionInfo);

  return (
    <section
      aria-label="This computer"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold">This computer</h2>
          <p className="text-xs text-muted">
            {OS_LABELS[status.os]} ({status.arch})
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`rounded-card px-2.5 py-1 text-xs font-medium ${badgeClass(state)}`}
          >
            {STATE_LABELS[state]}
          </span>
          {updateAvailable ? (
            <span className="rounded-card bg-accent/15 px-2.5 py-1 text-xs font-medium text-accent">
              Update available
            </span>
          ) : null}
        </div>
      </div>

      <p className="text-xs text-muted">
        Hub:{" "}
        <code className="break-all rounded bg-surface-2 px-1.5 py-0.5 font-mono text-fg">
          {status.hubOrigin}
        </code>
      </p>

      {installed ? (
        <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-3">
          <div className="rounded-card bg-bg p-2.5">
            <dt className="text-xs text-muted">Version</dt>
            <dd className="font-medium text-fg">
              {status.node.version ?? "Unknown"}
            </dd>
          </div>
          {status.node.deviceId ? (
            <div className="rounded-card bg-bg p-2.5">
              <dt className="text-xs text-muted">Device ID</dt>
              <dd className="break-all font-mono text-xs font-medium text-fg">
                {status.node.deviceId}
              </dd>
            </div>
          ) : null}
          <div className="rounded-card bg-bg p-2.5">
            <dt className="text-xs text-muted">Service mode</dt>
            <dd className="font-medium text-fg">
              {SERVICE_MODE_LABELS[status.node.serviceMode]}
            </dd>
          </div>
        </dl>
      ) : null}

      {state === "installing" ? (
        <p role="status" className="text-sm text-accent">
          {status.mode === "local"
            ? "Connecting local control node…"
            : "Installing and pairing control node…"}
        </p>
      ) : null}

      {state === "error" && status.node.error ? (
        <p
          role="alert"
          className="rounded-card border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
        >
          {status.node.error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {state === "not_installed" ? (
          <button
            type="button"
            onClick={() => trigger("node.install")}
            className={primaryButton}
          >
            Install control node on this device
          </button>
        ) : null}

        {state === "installing" ? (
          <button type="button" disabled className={primaryButton}>
            Installing…
          </button>
        ) : null}

        {installed ? (
          <>
            <button
              type="button"
              onClick={() => trigger("node.restart")}
              className={secondaryButton}
            >
              Restart
            </button>
            <button
              type="button"
              onClick={() => trigger("node.update")}
              className={updateAvailable ? primaryButton : secondaryButton}
            >
              Update
            </button>
            <button
              type="button"
              onClick={() => trigger("node.uninstall")}
              className={dangerButton}
            >
              Uninstall
            </button>
          </>
        ) : null}

        <button
          type="button"
          onClick={() => trigger("desktop.openHubManager")}
          className={secondaryButton}
        >
          Manage Hubs
        </button>
      </div>
    </section>
  );
}
