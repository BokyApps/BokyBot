/**
 * `bokybot-node gui-setup` (RA-11): the explicit opt-in that lets a bot see and use this
 * desktop, run by the person at the keyboard.
 *
 * GUI control is deny-first (AGENTS.md §6): the helper is not installed, no unit runs
 * it, and `BOKY_GUI` is not set unless the owner asks for it. This command is that ask.
 * It does three things, each visible on disk:
 *
 * 1. On GNOME, installs the Shell extension that is the only window list on Wayland and
 *    enables it. GNOME on Wayland loads a new extension only after signing out and in
 *    again, so that is printed rather than pretended.
 * 2. Writes a `systemd --user` unit for the GUI helper, bound to
 *    `graphical-session.target` (the screen only exists inside the graphical session),
 *    and starts it.
 * 3. Writes a drop-in that sets `BOKY_GUI=on` for the node and restarts it.
 *
 * `--off` reverses all three. The extension's files stay on disk, disabled: removing
 * them is `gnome-extensions uninstall`'s job, and a disable is what stops it running.
 *
 * The extension sources are embedded at build time with Bun's text loader (the same
 * trick as the KWin template, RA-11b), so the compiled node binary installs them
 * without shipping a data directory beside itself. `windows.d.ts` is type-only and is
 * deliberately not installed.
 *
 * Everything the tests need to control is an option: the home, the environment, the
 * command runner and the path of the installed binary. `systemctl` and
 * `gnome-extensions` are always spawned directly, never through a shell.
 */

import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import extensionSource from "../../desktop/gnome/bokybot-windows@myburgh.rocks/extension.js" with {
  type: "text",
};
import metadataSource from "../../desktop/gnome/bokybot-windows@myburgh.rocks/metadata.json" with {
  type: "text",
};
import windowsSource from "../../desktop/gnome/bokybot-windows@myburgh.rocks/windows.js" with {
  type: "text",
};
import { isCompiledMain } from "../device.ts";
import { resolveWindowsPowerShell } from "../win32/autostart.ts";
import { type DesktopKind, detectDesktop } from "./wayland-backend.ts";

const EXTENSION_UUID = "bokybot-windows@myburgh.rocks";
const HELPER_UNIT = "bokybot-gui-helper.service";
const NODE_UNIT = "bokybot-node.service";

/**
 * Bun hands these imports the files' bytes as strings (`with { type: "text" }`).
 * `windows.js`'s own type side types it as a module for its shaping test, so the text
 * value is asserted here; the import attribute is what Bun obeys at run time.
 */
const extensionSourceText = extensionSource;
const windowsSourceText = windowsSource as unknown as string;
const metadataSourceText = metadataSource as unknown as string;

/** One command's result. A missing binary is `code: 127`, not an exception. */
export interface SetupCommandResult {
  code: number;
  stderr?: string;
}

/** Runs one command without a shell. Injected so a test never touches systemd. */
export type SetupRunner = (
  cmd: readonly string[],
  options?: { stdin?: string },
) => Promise<SetupCommandResult>;

export interface SetupIo {
  out(text: string): void;
  err(text: string): void;
}

export interface SetupOptions {
  env?: Record<string, string | undefined>;
  io?: SetupIo;
  /** Default: a direct spawn through Bun, with no shell. */
  run?: SetupRunner;
  /** Default: `os.homedir()`. */
  home?: string;
  /**
   * The installed node binary for the unit's ExecStart. Default: `process.execPath`
   * when this process is a compiled binary, and an error otherwise (a `bun` path in a
   * unit would start Bun without a script).
   */
  execPath?: string;
  /** Overrides the compiled-binary detection. */
  compiled?: boolean;
  /** Default: `process.platform`. */
  platform?: NodeJS.Platform;
}

const encoder = new TextEncoder();

const defaultRun: SetupRunner = async (cmd, options) => {
  try {
    const proc = Bun.spawn({
      cmd: [...cmd],
      stdin:
        options?.stdin === undefined ? "ignore" : encoder.encode(options.stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    void stdout;
    return { code: await proc.exited, stderr };
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return { code: 127 };
    }
    return { code: 1 };
  }
};

const defaultIo: SetupIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

const HELP = `bokybot-node gui-setup: let this device's bots see and use the desktop

Usage:
  bokybot-node gui-setup         install the GUI helper and the compositor's window
                                  list, and set BOKY_GUI=on for this user's node
  bokybot-node gui-setup --off   stop and remove them, and turn BOKY_GUI off

GUI control is off unless you run this. A bot still asks you before every call.

On GNOME the window list comes from the BokyBot Shell extension; GNOME on Wayland
loads a new extension only after you sign out and in again. On KDE Plasma 6 the
window list comes from a script KWin runs once per request, so there is nothing to
install for it. On a desktop with neither, BokyBot refuses screen control rather than
acting blind.
`;

interface SetupPaths {
  readonly iextension: string;
  readonly unitDir: string;
  readonly unit: string;
  readonly dropInDir: string;
  readonly dropIn: string;
}

function pathsFor(
  home: string,
  env: Record<string, string | undefined>,
): SetupPaths {
  const dataHome =
    env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME !== ""
      ? env.XDG_DATA_HOME
      : join(home, ".local", "share");
  const configHome =
    env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== ""
      ? env.XDG_CONFIG_HOME
      : join(home, ".config");
  const unitDir = join(configHome, "systemd", "user");
  const dropInDir = join(unitDir, `${NODE_UNIT}.d`);
  return {
    iextension: join(dataHome, "gnome-shell", "extensions", EXTENSION_UUID),
    unitDir,
    unit: join(unitDir, HELPER_UNIT),
    dropInDir,
    dropIn: join(dropInDir, "gui.conf"),
  };
}

/**
 * Escapes one value for systemd's double-quoted form, as `ExecStart` uses it. Backslashes
 * and quotes are the quoting language; `%` starts a specifier and `$` an environment
 * variable, and both expand even inside double quotes, so each is doubled.
 */
export function systemdQuote(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%")
    // A replacement string's `$$` is a literal `$`, so a callback is needed to double it.
    .replace(/\$/g, () => "$$");
  return `"${escaped}"`;
}

/** A control character in a unit value could start a new directive or line. */
function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

/**
 * The unit, with the running binary's absolute path. The helper is part of the
 * graphical session: started with it, stopped with it, restarted if it crashes.
 */
function helperUnit(executable: string): string {
  return `[Unit]
Description=BokyBot GUI helper
PartOf=graphical-session.target
After=graphical-session.target

[Service]
ExecStart=${systemdQuote(executable)} gui-helper
Restart=on-failure

[Install]
WantedBy=graphical-session.target
`;
}

/** The node's drop-in: the only place this command turns GUI control on. */
const GUI_DROP_IN = `[Service]
Environment=BOKY_GUI=on
`;

/** The installed binary, or `undefined` when this is a `bun src/cli.ts` run. */
function installedBinary(options: SetupOptions): string | undefined {
  if (options.execPath !== undefined) return options.execPath;
  const compiled =
    options.compiled ?? isCompiledMain(Bun.main, process.execPath);
  if (!compiled) return undefined;
  return process.execPath;
}

/** Writes one file with a mode the owner alone needs to write. */
async function write(
  path: string,
  content: string,
  mode: number,
): Promise<void> {
  await writeFile(path, encoder.encode(content), { mode });
}

/**
 * Installs the GNOME extension and enables it. A failure to enable is printed with the
 * exact command to run: the files are already in place, and a person can finish it.
 */
async function installExtension(
  paths: SetupPaths,
  run: SetupRunner,
  io: SetupIo,
): Promise<boolean> {
  await mkdir(paths.iextension, { recursive: true, mode: 0o755 });
  // `windows.d.ts` is not here: it types the extension for the node's tests and is not
  // something GNOME Shell loads.
  await write(
    join(paths.iextension, "extension.js"),
    extensionSourceText,
    0o644,
  );
  await write(
    join(paths.iextension, "metadata.json"),
    metadataSourceText,
    0o644,
  );
  await write(join(paths.iextension, "windows.js"), windowsSourceText, 0o644);
  const enabled = await run(["gnome-extensions", "enable", EXTENSION_UUID]);
  if (enabled.code === 0) return true;
  io.err(
    `bokybot-node: couldn't enable the extension automatically. Run:\n  gnome-extensions enable ${EXTENSION_UUID}\n`,
  );
  return false;
}

/** Runs a command and prints its refusal with the exact command, never a shell. */
async function step(
  run: SetupRunner,
  io: SetupIo,
  cmd: readonly string[],
  options?: { stdin?: string },
): Promise<boolean> {
  const result = await run(cmd, options);
  if (result.code === 0) return true;
  const detail = (result.stderr ?? "").trim().slice(0, 400);
  io.err(
    `bokybot-node: \`${cmd.join(" ")}\` failed${detail === "" ? "" : `: ${detail}`}\n`,
  );
  return false;
}

const WIN32_HELPER_TASK = "BokyBotGuiHelper";
const WIN32_NODE_TASK = "BokyBotNode";
const DARWIN_HELPER_LABEL = "rocks.myburgh.bokybot.gui-helper";

const WIN32_STOP_STANDALONE_NODE_SNIPPET = [
  "$mySession = [System.Diagnostics.Process]::GetCurrentProcess().SessionId",
  "$nodeProcs = Get-Process -Name 'bokybot-node*' -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $PID -and $_.SessionId -eq $mySession }",
  "foreach ($p in $nodeProcs) {",
  "  try { [void]$p.CloseMainWindow() } catch {}",
  "  try { & taskkill.exe /PID $p.Id 2>$null | Out-Null } catch {}",
  "}",
  "if ($nodeProcs) {",
  "  Start-Sleep -Milliseconds 600",
  "  foreach ($p in $nodeProcs) {",
  "    try { if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } } catch {}",
  "  }",
  "}",
];

const WIN32_SETUP_ON_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
  "$raw = [Console]::In.ReadToEnd()",
  "$cfg = $raw | ConvertFrom-Json",
  "$exe = [string]$cfg.executable",
  "$wd = Split-Path -Parent $exe",
  "$restartNode = $true",
  "if ($cfg.PSObject.Properties.Name -contains 'restartNode') { $restartNode = [bool]$cfg.restartNode }",
  "[Environment]::SetEnvironmentVariable('BOKY_GUI', 'on', 'User')",
  '$user = if ($env:USERDOMAIN) { "$env:USERDOMAIN\\$env:USERNAME" } else { $env:USERNAME }',
  "$action = New-ScheduledTaskAction -Execute $exe -Argument 'gui-helper' -WorkingDirectory $wd",
  "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user",
  "$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited",
  "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -Priority 4",
  `Register-ScheduledTask -TaskName '${WIN32_HELPER_TASK}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'BokyBot per-user GUI helper' -Force | Out-Null`,
  `Start-ScheduledTask -TaskName '${WIN32_HELPER_TASK}'`,
  `if ($restartNode -and (Get-ScheduledTask -TaskName '${WIN32_NODE_TASK}' -ErrorAction SilentlyContinue)) {`,
  `  Stop-ScheduledTask -TaskName '${WIN32_NODE_TASK}' -ErrorAction SilentlyContinue`,
  ...WIN32_STOP_STANDALONE_NODE_SNIPPET.map((l) => `  ${l}`),
  `  Start-ScheduledTask -TaskName '${WIN32_NODE_TASK}'`,
  "}",
].join("\n");

const WIN32_SETUP_OFF_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Environment]::SetEnvironmentVariable('BOKY_GUI', $null, 'User')",
  `if (Get-ScheduledTask -TaskName '${WIN32_HELPER_TASK}' -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName '${WIN32_HELPER_TASK}' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName '${WIN32_HELPER_TASK}' -Confirm:$false }`,
  `if (Get-ScheduledTask -TaskName '${WIN32_NODE_TASK}' -ErrorAction SilentlyContinue) {`,
  `  Stop-ScheduledTask -TaskName '${WIN32_NODE_TASK}' -ErrorAction SilentlyContinue`,
  ...WIN32_STOP_STANDALONE_NODE_SNIPPET.map((l) => `  ${l}`),
  `  Start-ScheduledTask -TaskName '${WIN32_NODE_TASK}'`,
  "}",
].join("\n");

function encodePsUtf16(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function darwinHelperPlist(executable: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${DARWIN_HELPER_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(executable)}</string>
    <string>gui-helper</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

async function runWindowsSetup(
  off: boolean,
  restartNode: boolean,
  options: SetupOptions,
  run: SetupRunner,
  io: SetupIo,
): Promise<number> {
  const psExe = resolveWindowsPowerShell(options.env ?? process.env);
  if (off) {
    const ok = await step(run, io, [
      psExe,
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-EncodedCommand",
      encodePsUtf16(WIN32_SETUP_OFF_SCRIPT),
    ]);
    io.out(
      `bokybot-node: turned off Windows GUI control.\n  removed task: ${WIN32_HELPER_TASK}\n  cleared user env: BOKY_GUI\n`,
    );
    return ok ? 0 : 1;
  }
  const executable = installedBinary(options);
  if (executable === undefined) {
    io.err(
      "bokybot-node: gui-setup must run from the installed binary, so the scheduled task can start it; run 'bokybot-node gui-setup' instead of a source checkout\n",
    );
    return 2;
  }
  if (hasControlCharacter(executable)) {
    io.err(
      "bokybot-node: the installed binary's path contains a control character; nothing was written\n",
    );
    return 2;
  }
  const payload = restartNode
    ? { executable }
    : { executable, restartNode: false };
  const ok = await step(
    run,
    io,
    [
      psExe,
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-EncodedCommand",
      encodePsUtf16(WIN32_SETUP_ON_SCRIPT),
    ],
    { stdin: JSON.stringify(payload) },
  );
  if (ok) {
    io.out(
      `bokybot-node: installed Windows GUI control for this user.\n  helper task:    ${WIN32_HELPER_TASK}\n  screen control: BOKY_GUI=on (User environment)\n`,
    );
  }
  return ok ? 0 : 1;
}

async function runDarwinSetup(
  off: boolean,
  home: string,
  options: SetupOptions,
  run: SetupRunner,
  io: SetupIo,
): Promise<number> {
  const agentsDir = join(home, "Library", "LaunchAgents");
  const plistPath = join(agentsDir, `${DARWIN_HELPER_LABEL}.plist`);
  if (off) {
    await step(run, io, ["launchctl", "unload", "-w", plistPath]);
    await rm(plistPath, { force: true });
    const ok = await step(run, io, ["launchctl", "unsetenv", "BOKY_GUI"]);
    io.out(
      `bokybot-node: turned off macOS GUI control.\n  removed ${plistPath}\n  unset BOKY_GUI in launchd.\n`,
    );
    return ok ? 0 : 1;
  }
  const executable = installedBinary(options);
  if (executable === undefined) {
    io.err(
      "bokybot-node: gui-setup must run from the installed binary, so launchd can start it; run 'bokybot-node gui-setup' instead of a source checkout\n",
    );
    return 2;
  }
  if (hasControlCharacter(executable)) {
    io.err(
      "bokybot-node: the installed binary's path contains a control character; nothing was written\n",
    );
    return 2;
  }
  await mkdir(agentsDir, { recursive: true, mode: 0o755 });
  await write(plistPath, darwinHelperPlist(executable), 0o644);
  let ok = true;
  ok = (await step(run, io, ["launchctl", "setenv", "BOKY_GUI", "on"])) && ok;
  ok = (await step(run, io, ["launchctl", "load", "-w", plistPath])) && ok;
  if (ok) {
    io.out(
      `bokybot-node: installed macOS GUI control for this user.\n  LaunchAgent:    ${plistPath}\n  screen control: BOKY_GUI=on (launchd)\n  Grant Accessibility and Screen Recording permissions in System Settings > Privacy & Security.\n`,
    );
  }
  return ok ? 0 : 1;
}

/**
 * Runs `gui-setup` or `gui-setup --off`. Returns the process exit code: 0 when every
 * step worked, 1 when a step failed (the message says which), 2 for a usage error.
 */
export async function main(
  argv: readonly string[] = [],
  options: SetupOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const io = options.io ?? defaultIo;
  const run = options.run ?? defaultRun;
  const platform = options.platform ?? process.platform;

  if (argv.includes("-h") || argv.includes("--help")) {
    io.out(HELP);
    return 0;
  }
  const off = argv.includes("--off");
  const noRestartNode = argv.includes("--no-restart-node");
  const unknown = argv.find(
    (argument) =>
      argument !== "--off" &&
      argument !== "--no-restart-node" &&
      argument !== "-h" &&
      argument !== "--help",
  );
  if (unknown !== undefined) {
    io.err(
      "bokybot-node: unexpected argument. Try 'bokybot-node gui-setup --help'.\n",
    );
    return 2;
  }
  const home = options.home ?? homedir();
  if (platform === "win32") {
    return runWindowsSetup(off, !noRestartNode, options, run, io);
  }
  if (platform === "darwin") {
    return runDarwinSetup(off, home, options, run, io);
  }
  if (platform !== "linux") {
    io.err("bokybot-node: gui-setup is not supported on this platform\n");
    return 2;
  }

  const paths = pathsFor(home, env);
  const desktop: DesktopKind = detectDesktop(env);
  const gnome = desktop === "gnome";

  if (off) {
    let ok = true;
    ok =
      (await step(run, io, [
        "systemctl",
        "--user",
        "disable",
        "--now",
        HELPER_UNIT,
      ])) && ok;
    await rm(paths.unit, { force: true });
    await rm(paths.dropIn, { force: true });
    if (gnome) {
      // A desktop without the extension says so; not worth failing the whole command.
      await step(run, io, ["gnome-extensions", "disable", EXTENSION_UUID]);
    }
    ok = (await step(run, io, ["systemctl", "--user", "daemon-reload"])) && ok;
    ok =
      (await step(run, io, ["systemctl", "--user", "restart", NODE_UNIT])) &&
      ok;
    io.out(
      `bokybot-node: turned off GUI control.\n  removed ${paths.unit}\n  removed ${paths.dropIn}\n${
        gnome ? `  disabled the ${EXTENSION_UUID} extension\n` : ""
      }BOKY_GUI is off for ${NODE_UNIT}.\n`,
    );
    return ok ? 0 : 1;
  }

  const executable = installedBinary(options);
  if (executable === undefined) {
    io.err(
      "bokybot-node: gui-setup must run from the installed binary, so the helper unit can start it; run 'bokybot-node gui-setup' instead of a source checkout\n",
    );
    return 2;
  }
  if (hasControlCharacter(executable)) {
    io.err(
      "bokybot-node: the installed binary's path contains a control character, which cannot be put in a systemd unit; nothing was written\n",
    );
    return 2;
  }

  let ok = true;
  if (gnome) {
    await installExtension(paths, run, io);
  } else {
    io.out(
      desktop === "kde"
        ? "bokybot-node: KDE Plasma 6 needs no window-list install; the helper loads a KWin script per request.\n"
        : desktop === "umbriel"
          ? "bokybot-node: Umbriel needs no window-list install; the helper queries Umbriel's IPC socket per request.\n"
          : desktop === "hyprland"
            ? "bokybot-node: Hyprland needs no window-list install; the helper queries Hyprland's IPC socket per request.\n"
            : "bokybot-node: this desktop has no window-list source, so screen control stays off until it has one.\n",
    );
  }

  await mkdir(paths.unitDir, { recursive: true, mode: 0o755 });
  await write(paths.unit, helperUnit(executable), 0o644);
  ok = (await step(run, io, ["systemctl", "--user", "daemon-reload"])) && ok;
  ok =
    (await step(run, io, [
      "systemctl",
      "--user",
      "enable",
      "--now",
      HELPER_UNIT,
    ])) && ok;

  await mkdir(paths.dropInDir, { recursive: true, mode: 0o755 });
  await write(paths.dropIn, GUI_DROP_IN, 0o644);
  ok = (await step(run, io, ["systemctl", "--user", "daemon-reload"])) && ok;
  ok =
    (await step(run, io, ["systemctl", "--user", "restart", NODE_UNIT])) && ok;

  io.out(
    `bokybot-node: installed GUI control for this session.\n  helper unit:    ${paths.unit}\n  screen control: BOKY_GUI=on in ${paths.dropIn}\n  window list:    ${
      gnome
        ? `the ${EXTENSION_UUID} GNOME Shell extension`
        : desktop === "kde"
          ? "KWin scripting (loaded per request)"
          : desktop === "umbriel"
            ? "Umbriel IPC socket (queried per request)"
            : desktop === "hyprland"
              ? "Hyprland IPC socket (queried per request)"
              : "none on this desktop"
    }\n`,
  );
  if (gnome) {
    io.out(
      "GNOME on Wayland loads a new extension only after you sign out and in again.\n",
    );
  }
  return ok ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
