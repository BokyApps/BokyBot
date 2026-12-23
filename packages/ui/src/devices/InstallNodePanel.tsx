/**
 * RA-15: Settings > Devices > "Add a device". The Hub already serves its own node installer
 * (D-11, `packages/hub/src/install/routes.ts`); this puts the one-liners and the plain
 * downloads where people look for them, with this Hub's address filled in.
 *
 * When running inside the BokyBot Desktop app (`useDesktopBridge()`), a prominent
 * "This computer" card appears above and the CLI/manual instructions tuck neatly into
 * a collapsed disclosure.
 *
 * The address is the one this page was opened at: that is the address the user knows reaches
 * the Hub. The scripts themselves carry the Hub's configured https origin (INV-18), so a
 * command copied here never points a device at plain http off loopback; we still say so when
 * this page is open over plain LAN http, since the script download itself would be in the clear.
 *
 * Nothing here is secret: the installer and binaries give access to nothing until the device
 * is approved in a signed-in browser (H-12), which is why the commands carry no token.
 */
import { useEffect, useId, useState } from "react";
import { useDesktopBridge } from "../desktop/desktop-bridge.ts";
import { useFeature } from "../shared/features.tsx";
import { DesktopNodeCard, type NodeVersionInfo } from "./DesktopNodeCard.tsx";

const secondary =
  "min-h-11 shrink-0 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";

/** The builds the Hub serves under `/install/`, by the fixed names `routes.ts` allows. */
export const NODE_DOWNLOADS: readonly { file: string; label: string }[] = [
  { file: "bokybot-node-linux-x64", label: "Linux (x64)" },
  { file: "bokybot-node-linux-arm64", label: "Linux (ARM64)" },
  { file: "bokybot-node-darwin-arm64", label: "macOS (Apple Silicon)" },
  { file: "bokybot-node-darwin-x64", label: "macOS (Intel)" },
  { file: "bokybot-node-windows-x64.exe", label: "Windows (x64)" },
  { file: "bokybot-node-windows-arm64.exe", label: "Windows (ARM64)" },
];

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
const SAFE_GITHUB_RELEASE_BASE =
  /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/releases\/download\/[A-Za-z0-9._-]+$/;

function safeGithubReleaseBase(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.includes("..")) return null;
  return SAFE_GITHUB_RELEASE_BASE.test(raw) ? raw : null;
}

/** INV-18 as the browser sees it: https, or plain http on this machine only. */
export function originIsSafe(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" && LOOPBACK.test(url.hostname))
    );
  } catch {
    return false;
  }
}

export function installCommands(origin: string) {
  return {
    linux: `curl -fsSL ${origin}/install/node.sh | sh`,
    macos: `curl -fsSL ${origin}/install/node.sh | sh`,
    windows: `irm ${origin}/install/node.ps1 | iex`,
    linuxManual: `chmod +x ./bokybot-node-linux-x64 && ./bokybot-node-linux-x64 login --hub ${origin}`,
    macosManual: `chmod +x ./bokybot-node-darwin-arm64 && ./bokybot-node-darwin-arm64 login --hub ${origin}`,
    windowsManual: `.\\bokybot-node-windows-x64.exe login --hub ${origin}`,
  };
}

function Command({
  label,
  command,
  copy,
}: {
  label: string;
  command: string;
  copy: (text: string) => Promise<void>;
}) {
  const [copied, setCopied] = useState(false);
  // Several Copy buttons share a name; each is described by the command it copies.
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span id={`${id}-label`} className="text-sm font-medium">
        {label}
      </span>
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start">
        <code
          id={`${id}-command`}
          className="min-w-0 break-all sm:flex-1 rounded-card bg-surface-2 px-2 py-2 font-mono text-xs"
        >
          {command}
        </code>
        <button
          type="button"
          className={secondary}
          aria-describedby={`${id}-label ${id}-command`}
          onClick={() => {
            copy(command).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

/** Best-effort browser OS detection so we highlight the one installer that matches this computer. */
function detectBrowserOs(): "macos" | "windows" | "linux" {
  if (typeof navigator === "undefined") return "macos";
  const ua =
    `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
  if (ua.includes("win")) return "windows";
  if (ua.includes("mac") || ua.includes("darwin")) return "macos";
  return "linux";
}

export function InstallNodePanel({
  origin = globalThis.location?.origin ?? "",
  copy = async (text) => {
    await navigator.clipboard.writeText(text);
  },
  loadDesktopNodeVersion,
}: {
  /** Injectable for tests; the page's own address otherwise. */
  origin?: string;
  copy?: (text: string) => Promise<void>;
  /** Injectable node version fetcher for `DesktopNodeCard` tests. */
  loadDesktopNodeVersion?:
    | ((origin: string) => Promise<NodeVersionInfo | null>)
    | undefined;
}) {
  const devicesOn = useFeature("devices");
  const desktop = useDesktopBridge();
  const [githubBase, setGithubBase] = useState<string | null>(null);
  const [nodeReleaseTag, setNodeReleaseTag] = useState<string | null>(null);

  useEffect(() => {
    if (!origin || !originIsSafe(origin) || typeof fetch !== "function") return;
    let active = true;
    void fetch(`${origin}/install/node-version.json`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: unknown) => {
        if (!active || !body || typeof body !== "object") return;
        const rec = body as { githubReleaseBase?: unknown; tag?: unknown };
        const base = safeGithubReleaseBase(rec.githubReleaseBase);
        setGithubBase(base);
        setNodeReleaseTag(base && typeof rec.tag === "string" ? rec.tag : null);
      })
      .catch(() => {
        // Optional metadata enhancement; Hub proxy links always remain available.
      });
    return () => {
      active = false;
    };
  }, [origin]);

  if (!origin && desktop === null) return null;

  const c = installCommands(origin);
  const os = detectBrowserOs();
  const osLabel =
    os === "macos" ? "macOS" : os === "windows" ? "Windows" : "Linux";
  const primaryCommand =
    os === "macos" ? c.macos : os === "windows" ? c.windows : c.linux;
  const primaryDownload =
    os === "macos"
      ? NODE_DOWNLOADS.find((d) => d.file === "bokybot-node-darwin-arm64")
      : os === "windows"
        ? NODE_DOWNLOADS.find((d) => d.file === "bokybot-node-windows-x64.exe")
        : NODE_DOWNLOADS.find((d) => d.file === "bokybot-node-linux-x64");

  const oneLiners = origin ? (
    <>
      <p className="text-sm text-muted">
        Run one command on your computer (no administrator password needed). It
        connects to this Hub and prints a link you approve in your browser.
      </p>
      {devicesOn ? null : (
        <p role="status" className="text-sm">
          Devices are turned off right now, so this Hub won&apos;t hand out the
          installer until Devices are enabled in Settings.
        </p>
      )}
      {originIsSafe(origin) ? null : (
        <p role="status" className="text-sm">
          This page is open over plain http, so these downloads would be too.
          Open the Hub at its https address to copy commands for other devices.
        </p>
      )}
      <Command label="Linux (terminal)" command={c.linux} copy={copy} />
      <Command label="macOS (Terminal)" command={c.macos} copy={copy} />
      <Command label="Windows (PowerShell)" command={c.windows} copy={copy} />
    </>
  ) : null;

  const manualDownloads = origin ? (
    <div className="flex min-w-0 flex-col gap-3">
      <ul aria-label="Node downloads" className="flex flex-col gap-1">
        {NODE_DOWNLOADS.map((d) => (
          <li key={d.file} className="flex flex-wrap gap-x-3">
            <a
              href={`${origin}/install/${d.file}`}
              download
              className="inline-flex items-center font-medium text-[var(--link)] underline underline-offset-2"
            >
              {d.label}
            </a>
            <a
              href={`${origin}/install/${d.file}.sha256`}
              className="inline-flex items-center text-muted underline"
            >
              SHA-256
            </a>
            {githubBase ? (
              <a
                href={`${githubBase}/${d.file}.gz`}
                rel="noopener noreferrer"
                target="_blank"
                className="inline-flex items-center text-muted underline"
              >
                GitHub (.gz)
              </a>
            ) : null}
          </li>
        ))}
      </ul>
      {githubBase && nodeReleaseTag ? (
        <p className="text-xs text-muted">
          Installer scripts download verified builds directly from GitHub
          Releases (<code>{nodeReleaseTag}</code>) with automatic fallback to
          this Hub&apos;s cache.
        </p>
      ) : null}
      <p className="text-muted">
        On Windows, double-click the downloaded <code>.exe</code> to pair and
        run quietly in the Windows System Tray (it installs itself, turns on
        battery-safe login start, and prepares Computer Use automatically). On
        Linux or macOS, join from the folder you saved it in, then run it again
        without <code>login</code> to start it.
      </p>
      <Command label="Linux" command={c.linuxManual} copy={copy} />
      <Command label="macOS" command={c.macosManual} copy={copy} />
      <Command label="Windows" command={c.windowsManual} copy={copy} />
    </div>
  ) : null;

  if (desktop !== null) {
    return (
      <div className="flex min-w-0 flex-col gap-4">
        <DesktopNodeCard
          origin={origin}
          {...(loadDesktopNodeVersion !== undefined
            ? { loadVersion: loadDesktopNodeVersion }
            : {})}
        />
        {origin ? (
          <details className="min-w-0 rounded-card border border-border bg-surface px-4 py-2 text-sm">
            <summary className="min-h-11 cursor-pointer py-2 font-medium">
              Install on another computer (CLI &amp; manual downloads)
            </summary>
            <section
              aria-label="Add a device"
              className="flex min-w-0 flex-col gap-3 pt-2 pb-2"
            >
              {oneLiners}
              <div className="flex min-w-0 flex-col gap-3 border-t border-border pt-3">
                <h3 className="font-medium">Download it yourself</h3>
                {manualDownloads}
              </div>
            </section>
          </details>
        ) : null}
      </div>
    );
  }

  return (
    <section aria-label="Add a device" className="flex min-w-0 flex-col gap-3">
      <h2 className="text-lg font-semibold">Connect a computer</h2>
      <p className="text-sm text-muted">
        Let your assistant help with files, apps, and tasks on your own
        computer. Nothing connects until you click Approve in your browser.
      </p>
      {devicesOn ? null : (
        <p role="status" className="text-sm">
          Devices are turned off right now, so this Hub won&apos;t hand out the
          installer until Devices are enabled in Settings.
        </p>
      )}
      {originIsSafe(origin) ? null : (
        <p role="status" className="text-sm">
          This page is open over plain http, so these downloads would be too.
          Open the Hub at its https address to connect other devices.
        </p>
      )}
      <div className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-4 text-sm">
        <h3 className="font-medium">Quick setup for {osLabel}</h3>
        <ol className="list-decimal space-y-1 pl-5 text-xs text-muted">
          <li>Download the helper or copy the setup command below.</li>
          <li>Run it on the computer you want to connect.</li>
          <li>
            Open the link it shows and click &ldquo;Add this device&rdquo;.
          </li>
        </ol>
        {primaryDownload ? (
          <div className="flex flex-wrap items-center gap-3">
            <a
              href={`${origin}/install/${primaryDownload.file}`}
              download
              className="inline-flex min-h-11 items-center rounded-card bg-accent px-4 py-2 text-sm font-medium text-accent-fg"
            >
              Download for {primaryDownload.label}
            </a>
          </div>
        ) : null}
        <details className="min-w-0 rounded-card border border-border bg-bg px-3 py-2 text-sm">
          <summary className="min-h-10 cursor-pointer py-1.5 font-medium">
            Install from a terminal ({osLabel} &amp; other systems)
          </summary>
          <div className="flex min-w-0 flex-col gap-3 pt-2">
            <Command
              label={`${osLabel} (recommended)`}
              command={primaryCommand}
              copy={copy}
            />
            {os !== "linux" ? (
              <Command label="Linux (terminal)" command={c.linux} copy={copy} />
            ) : null}
            {os !== "macos" ? (
              <Command label="macOS (Terminal)" command={c.macos} copy={copy} />
            ) : null}
            {os !== "windows" ? (
              <Command
                label="Windows (PowerShell)"
                command={c.windows}
                copy={copy}
              />
            ) : null}
          </div>
        </details>
      </div>
      <details className="min-w-0 rounded-card border border-border px-3 py-2 text-sm">
        <summary className="min-h-11 cursor-pointer py-2 font-medium">
          All downloads &amp; manual setup (advanced)
        </summary>
        <div className="pt-2">{manualDownloads}</div>
      </details>
    </section>
  );
}
