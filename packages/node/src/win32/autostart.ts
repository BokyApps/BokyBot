/**
 * Windows persistence, battery-safe Scheduled Task auto-start, self-install to
 * `%LOCALAPPDATA%\BokyBot\bokybot-node.exe`, GUI helper lifecycle, and first-run Hub URL
 * prompt for double-clicked `bokybot-node.exe`.
 *
 * Security invariants:
 * - Zero string interpolation into PowerShell: every path/argument crosses over UTF-8 stdin
 *   JSON to a fixed `-EncodedCommand` script (same hardened pattern as `gui/setup.ts`).
 * - Hub URLs are strictly validated via `hubWebUrl` (INV-18: `https://` or loopback `http://`).
 * - Control characters in paths are refused before touching the filesystem or Task Scheduler.
 */

import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join, normalize, win32 as win32Path } from "node:path";
import { hubWebUrl } from "./tray-state.ts";

export const WIN32_NODE_TASK_NAME = "BokyBotNode";
export const WIN32_GUI_HELPER_TASK_NAME = "BokyBotGuiHelper";
export const WIN32_RUN_REG_PATH =
  "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const WIN32_RUN_REG_VALUE = "BokyBotNode";

export interface PsCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type PsCommandRunner = (
  cmd: readonly string[],
  options?: { stdin?: string },
) => Promise<PsCommandResult>;

const encoder = new TextEncoder();

export const defaultPsRunner: PsCommandRunner = async (cmd, options) => {
  try {
    const proc = Bun.spawn({
      cmd: [...cmd],
      stdin:
        options?.stdin === undefined ? "ignore" : encoder.encode(options.stdin),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code: await proc.exited, stdout, stderr };
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return { code: 127, stdout: "", stderr: "powershell.exe not found" };
    }
    return {
      code: 1,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
};

export function encodePsCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function winEnvPath(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const direct = env[key];
  if (direct && direct.trim() !== "") return direct;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v && v.trim() !== "") return v;
  }
  return undefined;
}

/** `%LOCALAPPDATA%\BokyBot` (falls back to `<home>\BokyBot` if LOCALAPPDATA is unset). */
export function windowsInstallDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallbackBase = ".",
): string {
  const local = winEnvPath(env, "LOCALAPPDATA") ?? fallbackBase;
  return join(local, "BokyBot");
}

/** Persistent installed binary path: `%LOCALAPPDATA%\BokyBot\bokybot-node.exe`. */
export function windowsBinaryPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallbackBase = ".",
): string {
  return join(windowsInstallDir(env, fallbackBase), "bokybot-node.exe");
}

/** Persistent log directory: `%LOCALAPPDATA%\BokyBot\logs`. */
export function windowsLogDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallbackBase = ".",
): string {
  return join(windowsInstallDir(env, fallbackBase), "logs");
}

/** Persistent log file path: `%LOCALAPPDATA%\BokyBot\logs\bokybot-node.log`. */
export function windowsLogFile(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallbackBase = ".",
): string {
  return join(windowsLogDir(env, fallbackBase), "bokybot-node.log");
}

/** Case-insensitive Windows path comparison normalized for slashes. */
export function sameWindowsPath(a: string, b: string): boolean {
  return (
    normalize(a).replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase() ===
    normalize(b).replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase()
  );
}

/**
 * Battery-safe Scheduled Task registration script (with HKCU Run fallback if Task Scheduler
 * cmdlets are absent on legacy Windows). All dynamic values arrive via UTF-8 stdin JSON.
 */
export const WIN32_ENABLE_AUTOSTART_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
  "$cfg = ([Console]::In.ReadToEnd()) | ConvertFrom-Json",
  "$exe = [string]$cfg.executable",
  "$wd = [string]$cfg.workingDir",
  "$taskArgs = [string]$cfg.arguments",
  "$taskName = [string]$cfg.taskName",
  "$hasTasks = $null -ne (Get-Command 'Register-ScheduledTask' -ErrorAction SilentlyContinue)",
  "if ($hasTasks) {",
  '  $user = if ($env:USERDOMAIN) { "$env:USERDOMAIN\\$env:USERNAME" } else { $env:USERNAME }',
  "  $action = New-ScheduledTaskAction -Execute $exe -Argument $taskArgs -WorkingDirectory $wd",
  "  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user",
  "  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited",
  "  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -Priority 4",
  "  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Connects this machine to a BokyBot Hub in the System Tray.' -Force | Out-Null",
  "  Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name $taskName -ErrorAction SilentlyContinue",
  "  Write-Output 'scheduled_task'",
  "} else {",
  "  $quoted = '\"' + $exe + '\" ' + $taskArgs",
  "  New-Item -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Force | Out-Null",
  "  Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name $taskName -Value $quoted",
  "  Write-Output 'registry_run'",
  "}",
].join("\n");

export const WIN32_DISABLE_AUTOSTART_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
  "$cfg = ([Console]::In.ReadToEnd()) | ConvertFrom-Json",
  "$taskName = [string]$cfg.taskName",
  "$hasTasks = $null -ne (Get-Command 'Unregister-ScheduledTask' -ErrorAction SilentlyContinue)",
  "if ($hasTasks) {",
  "  $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue",
  "  if ($existing) {",
  "    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue",
  "  }",
  "}",
  "Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name $taskName -ErrorAction SilentlyContinue",
  "Write-Output 'disabled'",
].join("\n");

export const WIN32_CHECK_AUTOSTART_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
  "$cfg = ([Console]::In.ReadToEnd()) | ConvertFrom-Json",
  "$taskName = [string]$cfg.taskName",
  "$hasTasks = $null -ne (Get-Command 'Get-ScheduledTask' -ErrorAction SilentlyContinue)",
  "if ($hasTasks) {",
  "  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue",
  "  if ($task -and $task.State -ne 'Disabled') { Write-Output 'enabled'; exit 0 }",
  "}",
  "$reg = Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name $taskName -ErrorAction SilentlyContinue",
  "if ($reg -and $reg.$taskName) { Write-Output 'enabled'; exit 0 }",
  "Write-Output 'disabled'",
].join("\n");

export const WIN32_STOP_HELPER_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  `if (Get-Command 'Stop-ScheduledTask' -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName '${WIN32_GUI_HELPER_TASK_NAME}' -ErrorAction SilentlyContinue }`,
].join("\n");

export const WIN32_REFRESH_HELPER_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "if (Get-Command 'Get-ScheduledTask' -ErrorAction SilentlyContinue) {",
  `  $t = Get-ScheduledTask -TaskName '${WIN32_GUI_HELPER_TASK_NAME}' -ErrorAction SilentlyContinue`,
  "  if ($t -and $t.State -eq 'Running') {",
  `    Stop-ScheduledTask -TaskName '${WIN32_GUI_HELPER_TASK_NAME}' -ErrorAction SilentlyContinue`,
  "    Start-Sleep -Milliseconds 300",
  `    Start-ScheduledTask -TaskName '${WIN32_GUI_HELPER_TASK_NAME}' -ErrorAction SilentlyContinue`,
  "  }",
  "}",
].join("\n");

export const WIN32_PROMPT_HUB_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Windows.Forms",
  "Add-Type -AssemblyName System.Drawing",
  "[System.Windows.Forms.Application]::EnableVisualStyles()",
  "$form = New-Object System.Windows.Forms.Form",
  "$form.Text = 'BokyBot Node Setup'",
  "$form.Size = New-Object System.Drawing.Size(460, 175)",
  "$form.StartPosition = 'CenterScreen'",
  "$form.FormBorderStyle = 'FixedDialog'",
  "$form.MaximizeBox = $false",
  "$form.MinimizeBox = $false",
  "$form.TopMost = $true",
  "$label = New-Object System.Windows.Forms.Label",
  "$label.Location = New-Object System.Drawing.Point(16, 16)",
  "$label.Size = New-Object System.Drawing.Size(412, 36)",
  "$label.Text = 'Enter your BokyBot Hub address (for example https://bokybot.example.com):'",
  "$form.Controls.Add($label)",
  "$box = New-Object System.Windows.Forms.TextBox",
  "$box.Location = New-Object System.Drawing.Point(16, 56)",
  "$box.Size = New-Object System.Drawing.Size(412, 24)",
  "$box.Text = 'https://'",
  "$form.Controls.Add($box)",
  "$form.Add_Shown({ $box.Focus() | Out-Null; $box.SelectAll() })",
  "$ok = New-Object System.Windows.Forms.Button",
  "$ok.Location = New-Object System.Drawing.Point(258, 96)",
  "$ok.Size = New-Object System.Drawing.Size(80, 28)",
  "$ok.Text = 'Pair'",
  "$ok.DialogResult = [System.Windows.Forms.DialogResult]::OK",
  "$form.AcceptButton = $ok",
  "$form.Controls.Add($ok)",
  "$cancel = New-Object System.Windows.Forms.Button",
  "$cancel.Location = New-Object System.Drawing.Point(348, 96)",
  "$cancel.Size = New-Object System.Drawing.Size(80, 28)",
  "$cancel.Text = 'Cancel'",
  "$cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel",
  "$form.CancelButton = $cancel",
  "$form.Controls.Add($cancel)",
  "$result = $form.ShowDialog()",
  "if ($result -eq [System.Windows.Forms.DialogResult]::OK) {",
  "  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "  Write-Output $box.Text.Trim()",
  "}",
].join("\n");

/** Resolves the absolute system PowerShell path when `SystemRoot` is set (avoids PATH hijacking from Downloads). */
export function resolveWindowsPowerShell(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const sysRoot = winEnvPath(env, "SystemRoot");
  if (sysRoot && !hasControlChar(sysRoot)) {
    return `${sysRoot.replace(/[\\/]+$/, "")}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  }
  return "powershell.exe";
}

function psArgs(
  script: string,
  env?: Readonly<Record<string, string | undefined>>,
): string[] {
  return [
    resolveWindowsPowerShell(env),
    "-NoProfile",
    "-NonInteractive",
    "-WindowStyle",
    "Hidden",
    "-EncodedCommand",
    encodePsCommand(script),
  ];
}

export interface AutoStartConfig {
  readonly executable: string;
  readonly workingDir?: string;
  readonly hub?: string | undefined;
  readonly home?: string | undefined;
  readonly taskName?: string;
}

export interface AutoStartDeps {
  run?: PsCommandRunner;
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
}

function quoteWin32Arg(value: string): string {
  if (!/[\s"]/.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** Builds the Scheduled Task argument string for `BokyBotNode` in System Tray mode. */
export function buildAutoStartArguments(hub?: string, home?: string): string {
  const parts: string[] = [];
  if (hub && !hasControlChar(hub)) {
    const safeOrigin = hubWebUrl(hub);
    if (safeOrigin !== undefined) {
      let formatted = safeOrigin;
      try {
        const parsed = new URL(hub);
        const path = parsed.pathname
          .replace(/\/ws\/node\/?$/, "")
          .replace(/\/+$/, "");
        if (path && path !== "/") {
          formatted = `${safeOrigin}${path}`;
        }
      } catch {
        // Keep safeOrigin.
      }
      parts.push("--hub", quoteWin32Arg(formatted));
    }
  }
  if (home && home.trim() !== "" && !hasControlChar(home)) {
    parts.push("--home", quoteWin32Arg(home));
  }
  parts.push("--tray");
  return parts.join(" ");
}

/** Registers battery-safe Windows Launch-at-Login auto-start for `bokybot-node.exe --tray`. */
export async function enableAutoStart(
  config: AutoStartConfig,
  deps: AutoStartDeps = {},
): Promise<{ ok: boolean; error?: string }> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") {
    return { ok: false, error: "not supported on this platform" };
  }
  const workingDir =
    config.workingDir ??
    (config.executable.includes("\\")
      ? win32Path.dirname(config.executable)
      : dirname(config.executable));
  if (
    hasControlChar(config.executable) ||
    hasControlChar(workingDir) ||
    (config.home !== undefined && hasControlChar(config.home))
  ) {
    return { ok: false, error: "install path contains a control character" };
  }
  if (config.hub !== undefined && hubWebUrl(config.hub) === undefined) {
    return { ok: false, error: "invalid or insecure Hub address" };
  }
  const run = deps.run ?? defaultPsRunner;
  const result = await run(psArgs(WIN32_ENABLE_AUTOSTART_SCRIPT, deps.env), {
    stdin: JSON.stringify({
      executable: config.executable,
      workingDir,
      arguments: buildAutoStartArguments(config.hub, config.home),
      taskName: config.taskName ?? WIN32_NODE_TASK_NAME,
    }),
  });
  if (result.code === 0) return { ok: true };
  return {
    ok: false,
    error: result.stderr.trim().slice(0, 300) || "could not enable auto-start",
  };
}

/** Removes the `BokyBotNode` Scheduled Task and any HKCU Run fallback entry. */
export async function disableAutoStart(
  deps: AutoStartDeps & { taskName?: string } = {},
): Promise<{ ok: boolean; error?: string }> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") {
    return { ok: false, error: "not supported on this platform" };
  }
  const run = deps.run ?? defaultPsRunner;
  const result = await run(psArgs(WIN32_DISABLE_AUTOSTART_SCRIPT, deps.env), {
    stdin: JSON.stringify({ taskName: deps.taskName ?? WIN32_NODE_TASK_NAME }),
  });
  if (result.code === 0) return { ok: true };
  return {
    ok: false,
    error: result.stderr.trim().slice(0, 300) || "could not disable auto-start",
  };
}

/** Returns true when `BokyBotNode` is enabled in Task Scheduler or HKCU Run. */
export async function isAutoStartEnabled(
  deps: AutoStartDeps & { taskName?: string } = {},
): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return false;
  const run = deps.run ?? defaultPsRunner;
  const result = await run(psArgs(WIN32_CHECK_AUTOSTART_SCRIPT, deps.env), {
    stdin: JSON.stringify({ taskName: deps.taskName ?? WIN32_NODE_TASK_NAME }),
  });
  return result.code === 0 && result.stdout.trim() === "enabled";
}

/** Best-effort stop of `BokyBotGuiHelper` when quitting from the Windows System Tray. */
export async function stopWindowsGuiHelper(
  deps: AutoStartDeps = {},
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return;
  const run = deps.run ?? defaultPsRunner;
  await run(psArgs(WIN32_STOP_HELPER_SCRIPT, deps.env)).catch(() => {});
}

/**
 * Best-effort refresh of `BokyBotGuiHelper` on Windows after a binary self-update.
 * Only restarts the task if it is ALREADY running — never enables GUI opt-in on its own.
 */
export async function refreshWindowsGuiHelper(
  deps: AutoStartDeps = {},
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return;
  const run = deps.run ?? defaultPsRunner;
  await run(psArgs(WIN32_REFRESH_HELPER_SCRIPT, deps.env)).catch(() => {});
}

/**
 * Shows a clean, zero-console native Windows dialog asking for the Hub URL when a user
 * double-clicks an unpaired `bokybot-node.exe` directly from Downloads.
 */
export async function promptWindowsHubUrl(
  deps: AutoStartDeps = {},
): Promise<string | null> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return null;
  const run = deps.run ?? defaultPsRunner;
  const result = await run(psArgs(WIN32_PROMPT_HUB_SCRIPT, deps.env));
  if (result.code !== 0) return null;
  const value = result.stdout.trim();
  if (!value || value === "https://") return null;
  return value;
}

export interface InstallBinaryOptions {
  readonly currentExecPath: string;
  readonly targetPath: string;
  readonly compiled: boolean;
  readonly mkdirFn?: (path: string) => Promise<void>;
  readonly copyFileFn?: (from: string, to: string) => Promise<void>;
}

export interface InstallBinaryResult {
  readonly installedPath: string;
  readonly copied: boolean;
  readonly relocated: boolean;
}

/**
 * Copies a double-clicked compiled binary (for example from `Downloads\bokybot-node-windows-x64.exe`)
 * into its permanent `%LOCALAPPDATA%\BokyBot\bokybot-node.exe` location so Login auto-start,
 * GUI helper, and self-updates all point to a stable, writable location.
 */
export async function installBinaryIfNeeded(
  options: InstallBinaryOptions,
): Promise<InstallBinaryResult> {
  if (
    !options.compiled ||
    hasControlChar(options.currentExecPath) ||
    hasControlChar(options.targetPath)
  ) {
    return {
      installedPath: options.currentExecPath,
      copied: false,
      relocated: false,
    };
  }
  if (sameWindowsPath(options.currentExecPath, options.targetPath)) {
    return {
      installedPath: options.targetPath,
      copied: false,
      relocated: false,
    };
  }
  const mkdirFn =
    options.mkdirFn ??
    (async (dir: string) => {
      await mkdir(dir, { recursive: true });
    });
  const copyFileFn = options.copyFileFn ?? copyFile;
  await mkdirFn(dirname(options.targetPath));
  await copyFileFn(options.currentExecPath, options.targetPath);
  return {
    installedPath: options.targetPath,
    copied: true,
    relocated: true,
  };
}
