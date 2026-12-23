import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestHub, testConfig } from "../../testing/testing.ts";
import { assembleHub } from "../assemble.ts";
import { createLogger } from "../log.ts";
import { type HubServer, startHub } from "../server.ts";
import {
  installRoutes,
  NODE_TARGETS,
  nodeInstallPowerShell,
  nodeInstallScript,
} from "./routes.ts";

const hubs: HubServer[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop();
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * The PowerShell on this machine, if there is one. The Windows installer is a PowerShell
 * script, so that is the only way to check it here; where there is none (a Linux laptop), the
 * check is skipped and the rest of the tests still hold the script to the Hub's routes.
 */
const POWERSHELL = Bun.which("pwsh") ?? Bun.which("powershell");

/** Parses a PowerShell file and fails on a syntax error. */
const PARSE_CHECK = `param([string] $Path)
$tokens = $null
$errors = $null
[System.Management.Automation.Language.Parser]::ParseFile($Path, [ref] $tokens, [ref] $errors) | Out-Null
if ($errors.Count -gt 0) {
  foreach ($e in $errors) { Write-Output ("line {0}: {1}" -f $e.Extent.StartLineNumber, $e.Message) }
  exit 1
}
Write-Output "OK"
`;

/** A stand-in "node" for the script test: `login` writes the key file, like the real one. */
const FAKE_NODE = `#!/bin/sh
echo "fake-node $*" >> "$HOME/calls.log"
if [ "$1" = login ]; then
  mkdir -p "$HOME/.config/bokybot-node" && echo '{}' > "$HOME/.config/bokybot-node/device.json"
fi
`;

/** A stand-in Windows build: the file only has to be there to be served. */
const FAKE_WINDOWS_NODE = "MZ fake windows node";

function fakeBodyFor(target: (typeof NODE_TARGETS)[number]): string {
  return target.os === "windows"
    ? `${FAKE_WINDOWS_NODE} (${target.arch})`
    : `${FAKE_NODE}# ${target.name}\n`;
}

async function setup(
  origin: string | undefined = "PLACEHOLDER",
  withBinaries = true,
  opts?: {
    gzip?: boolean;
    version?: string;
    commit?: string;
    targets?: readonly string[];
  },
) {
  const dir = makeTempDir("boky-install-");
  if (withBinaries) {
    const allowed = opts?.targets ? new Set(opts.targets) : null;
    for (const target of NODE_TARGETS) {
      if (allowed && !allowed.has(target.name)) continue;
      const body =
        target.name === "bokybot-node-windows-x64.exe"
          ? FAKE_WINDOWS_NODE
          : fakeBodyFor(target);
      if (opts?.gzip) {
        writeFileSync(
          join(dir, `${target.name}.gz`),
          Bun.gzipSync(Buffer.from(body, "utf8")),
        );
      } else {
        writeFileSync(join(dir, target.name), body);
      }
    }
  }
  let url = "";
  const hub = await startTestHub(
    {},
    {
      routes: installRoutes({
        nodeDir: dir,
        origins: () => [origin === "PLACEHOLDER" ? url : origin],
        version: opts?.version,
        commit: opts?.commit,
      }),
    },
  );
  url = hub.url;
  hubs.push(hub);
  return { hub, dir, url };
}

function createDarwinTestBin(arch: "arm64" | "x86_64"): {
  bin: string;
  realHashTool: string;
} {
  const bin = makeTempDir("boky-darwin-bin-");
  const requiredCmds = [
    "sh",
    "curl",
    "cut",
    "mktemp",
    "mkdir",
    "chmod",
    "mv",
    "rm",
    "sed",
    "cat",
    "id",
    "printf",
  ];
  for (const cmd of requiredCmds) {
    const found = Bun.which(cmd);
    if (!found) continue;
    symlinkSync(found, join(bin, cmd));
  }
  const sha256sumPath = Bun.which("sha256sum");
  const shasumPath = Bun.which("shasum");
  const realHashTool = sha256sumPath ?? shasumPath ?? "";
  if (!realHashTool) {
    throw new Error("expected sha256sum or shasum on test host");
  }

  writeFileSync(
    join(bin, "uname"),
    `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "Darwin"
elif [ "$1" = "-m" ]; then
  echo "${arch}"
else
  echo "Darwin"
fi
`,
  );
  chmodSync(join(bin, "uname"), 0o755);

  const hashExec = sha256sumPath
    ? `exec "${sha256sumPath}" "$@"`
    : `exec "${shasumPath}" -a 256 "$@"`;
  writeFileSync(
    join(bin, "shasum"),
    `#!/bin/sh
echo "shasum $*" >> "$HOME/calls.log"
if [ "$1" = "-a" ] && [ "$2" = "256" ]; then
  shift 2
fi
${hashExec}
`,
  );
  chmodSync(join(bin, "shasum"), 0o755);

  writeFileSync(
    join(bin, "launchctl"),
    `#!/bin/sh
echo "launchctl $*" >> "$HOME/calls.log"
`,
  );
  chmodSync(join(bin, "launchctl"), 0o755);

  return { bin, realHashTool };
}

describe("the node installer the Hub serves (D-11)", () => {
  test("the script names this Hub, and the binary comes with a checksum that matches it", async () => {
    const { url } = await setup();
    const script = await (await fetch(`${url}/install/node.sh`)).text();
    expect(script).toContain(`HUB='${url}'`);
    expect(script).not.toContain("__BOKY_HUB__");
    const bin = new Uint8Array(
      await (
        await fetch(`${url}/install/bokybot-node-linux-x64`)
      ).arrayBuffer(),
    );
    const sum = await (
      await fetch(`${url}/install/bokybot-node-linux-x64.sha256`)
    ).text();
    expect(sum.split(" ")[0]).toBe(
      createHash("sha256").update(bin).digest("hex"),
    );
  });

  test("only the two fixed names are served: other architectures and paths are 404", async () => {
    const { url } = await setup();
    for (const path of [
      "bokybot-node-linux-x86",
      "bokybot-node-linux-x64.exe",
      "..%2Fbokybot-node-linux-x64",
      "bokybot-node-linux-x64%2F..%2F..%2Fetc%2Fpasswd",
    ]) {
      const r = await fetch(`${url}/install/${path}`);
      expect([400, 404]).toContain(r.status);
      expect(r.headers.get("content-type")).not.toContain("octet-stream");
    }
    const none = await setup(undefined, false);
    expect(
      (await fetch(`${none.url}/install/bokybot-node-linux-x64`)).status,
    ).toBe(404);
  });

  test("the Windows installer names this Hub, and its build comes with a matching checksum", async () => {
    const { url } = await setup();
    const script = await (await fetch(`${url}/install/node.ps1`)).text();
    expect(script).toContain(`$Hub = '${url}'`);
    expect(script).not.toContain("__BOKY_HUB__");
    // The script checks the download, joins the Hub and keeps the node running.
    expect(script).toContain("Get-FileHash -Algorithm SHA256");
    expect(script).toContain("login --hub $Hub");
    expect(script).toContain("Register-ScheduledTask");
    const bin = new Uint8Array(
      await (
        await fetch(`${url}/install/bokybot-node-windows-x64.exe`)
      ).arrayBuffer(),
    );
    expect(new TextDecoder().decode(bin)).toBe(FAKE_WINDOWS_NODE);
    const sum = await (
      await fetch(`${url}/install/bokybot-node-windows-x64.exe.sha256`)
    ).text();
    expect(sum.split(" ")[0]).toBe(
      createHash("sha256").update(bin).digest("hex"),
    );
  });

  test("the Windows installer is refused an address that could break out of its quoting", () => {
    for (const bad of [
      "https://hub.example.com/'; rm -rf ~; '",
      "https://hub.example.com $(id)",
      "https://hub.example.com/path",
      "javascript:alert(1)",
      "http://hub.lan",
    ]) {
      expect(nodeInstallPowerShell(bad)).toBeNull();
    }
    expect(nodeInstallPowerShell("https://hub.tail1234.ts.net")).toContain(
      "$Hub = 'https://hub.tail1234.ts.net'",
    );
  });

  test("only the fixed target names are served: other names are 404", async () => {
    const { url } = await setup();
    for (const path of [
      "bokybot-node-windows-x86.exe",
      "bokybot-node-darwin-x64.exe",
      "bokybot-node-darwin-arm64.exe",
      "bokybot-node-windows-x64",
      "bokybot-node-windows-x64.exe.exe",
      "bokybot-node-linux-x64.gz",
      "bokybot-node-darwin-arm64.gz",
    ]) {
      const r = await fetch(`${url}/install/${path}`);
      expect(r.status).toBe(404);
      expect(r.headers.get("content-type")).not.toContain("octet-stream");
    }
  });

  test("without an address a device can trust, neither script is served at all", async () => {
    const hub = await startTestHub(
      {},
      {
        routes: installRoutes({
          nodeDir: undefined,
          origins: () => ["http://hub.lan:8080"],
        }),
      },
    );
    hubs.push(hub);
    for (const path of [
      "/install/node.sh",
      "/install/node-macos.sh",
      "/install/node.ps1",
    ]) {
      const r = await fetch(`${hub.url}${path}`);
      expect(r.status).toBe(503);
      expect(r.headers.get("x-bokybot-error")).toBe("no_https_origin");
      expect(await r.text()).not.toContain("hub.lan");
    }
  });

  test("an address that could break out of the script's quoting is never put in it", async () => {
    for (const bad of [
      "https://hub.example.com/'; rm -rf ~; '",
      "https://hub.example.com $(id)",
      "https://hub.example.com/path",
      "javascript:alert(1)",
    ]) {
      expect(nodeInstallScript(bad)).toBeNull();
    }
    expect(nodeInstallScript("https://hub.tail1234.ts.net")).toContain(
      "HUB='https://hub.tail1234.ts.net'",
    );
    const { url } = await setup("https://x.example/'$(id)'");
    const r = await fetch(`${url}/install/node.sh`);
    expect(r.status).toBe(503);
    expect(await r.text()).not.toContain("$(id)");
  });

  test.skipIf(process.platform !== "linux")(
    "the script installs for the user, joins once, writes a user service and asks to linger",
    async () => {
      const { url } = await setup();
      const home = mkdtempSync(join(tmpdir(), "boky-home-"));
      const bin = mkdtempSync(join(tmpdir(), "boky-bin-"));
      // systemctl and loginctl only record how they were called.
      for (const cmd of ["systemctl", "loginctl"]) {
        writeFileSync(
          join(bin, cmd),
          `#!/bin/sh\necho "${cmd} $*" >> "$HOME/calls.log"\n`,
        );
        chmodSync(join(bin, cmd), 0o755);
      }
      const script = await (await fetch(`${url}/install/node.sh`)).text();
      // Async: the Hub serving the downloads runs in this same process.
      const run = async (args: string[] = []) => {
        const p = Bun.spawn(["sh", "-s", "--", ...args], {
          stdin: new TextEncoder().encode(script),
          env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
          stdout: "pipe",
          stderr: "pipe",
        });
        return { exitCode: await p.exited };
      };
      const first = await run(["--name", "Steam Deck"]);
      expect(first.exitCode).toBe(0);
      const unit = readFileSync(
        join(home, ".config/systemd/user/bokybot-node.service"),
        "utf8",
      );
      expect(unit).toContain(
        `ExecStart="${home}/.local/bin/bokybot-node" --hub ${url}`,
      );
      expect(unit).toContain("RestartPreventExitStatus=1 2");
      let calls = readFileSync(join(home, "calls.log"), "utf8");
      expect(calls).toContain(`fake-node login --hub ${url} --name Steam Deck`);
      expect(calls).toContain("systemctl --user enable bokybot-node.service");
      expect(calls).toContain(
        "systemctl --user try-restart bokybot-gui-helper.service",
      );
      expect(calls).toContain("loginctl enable-linger");

      // A second run (an update) keeps the key: no second login.
      expect((await run()).exitCode).toBe(0);
      calls = readFileSync(join(home, "calls.log"), "utf8");
      expect(calls.match(/fake-node login/g)).toHaveLength(1);

      expect((await run(["--uninstall"])).exitCode).toBe(0);
      expect(Bun.file(join(home, ".local/bin/bokybot-node")).size).toBe(0);
    },
  );

  test("everything the Windows installer downloads, this Hub serves", async () => {
    const { url } = await setup();
    const script = await (await fetch(`${url}/install/node.ps1`)).text();
    const paths = new Set<string>();
    for (const match of script.matchAll(/\$Hub(\/install\/[A-Za-z0-9._-]+)/g)) {
      const path = match[1];
      if (path) paths.add(path);
    }
    expect(paths.size).toBeGreaterThan(0);
    const seen: { path: string; status: number }[] = [];
    for (const path of paths) {
      seen.push({ path, status: (await fetch(`${url}${path}`)).status });
    }
    expect(seen).toEqual([...paths].map((path) => ({ path, status: 200 })));
  });

  test("the Windows installer sets battery-safe task flags, tray launch, Running verification, and GUI helper setup", async () => {
    const { url } = await setup();
    const script = await (await fetch(`${url}/install/node.ps1`)).text();

    // Battery-safe & persistence settings for both BokyBotNode and BokyBotGuiHelper tasks.
    for (const flag of [
      "-AllowStartIfOnBatteries",
      "-DontStopIfGoingOnBatteries",
      "-StartWhenAvailable",
      "-ExecutionTimeLimit ([TimeSpan]::Zero)",
      "-RestartCount 3",
      "-RestartInterval (New-TimeSpan -Minutes 1)",
      "-MultipleInstances IgnoreNew",
      "-Priority 4",
    ]) {
      const occurrences = script.split(flag).length - 1;
      expect(occurrences).toBeGreaterThanOrEqual(2);
    }

    // Launches in System Tray mode and runs login synchronously with hidden window + UTF-8.
    expect(script).toContain('--hub $Hub --tray"');
    expect(script).toContain("function Invoke-NodeCli");
    expect(script).toContain("$psi.CreateNoWindow = $true");
    expect(script).toContain(
      "$psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8",
    );
    expect(script).toContain("$proc.WaitForExit()");

    // Verifies real Running state and refuses to silently print Done if stuck in Queued.
    expect(script).toContain("$taskState -eq 'Running'");
    expect(script).toContain("Get-ScheduledTaskInfo -TaskName $TaskName");
    expect(script).toContain("BokyBot Node did not reach Running state");

    // Out-of-the-box Computer Use readiness (with -NoComputerUse opt-out) & clean uninstall.
    expect(script).toContain("[switch] $NoComputerUse");
    expect(script).toContain("$HelperTaskName = 'BokyBotGuiHelper'");
    expect(script).toContain("Set-BokyUserEnv 'BOKY_GUI' 'on'");
    expect(script).toContain("-Argument 'gui-helper'");
    expect(script).toContain(
      "Unregister-ScheduledTask -TaskName $HelperTaskName",
    );
    expect(script).toContain("Set-BokyUserEnv 'BOKY_GUI' $null");
    expect(script).toContain('Remove-Item -LiteralPath "$Binary.old"');
  });

  test.skipIf(!POWERSHELL)("the Windows installer is valid PowerShell", () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-ps-parse-"));
    const check = join(dir, "parse.ps1");
    writeFileSync(check, PARSE_CHECK);
    const r = Bun.spawnSync([
      POWERSHELL as string,
      "-NoProfile",
      "-File",
      check,
      join(import.meta.dir, "node.ps1"),
    ]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("OK");
  });

  test.skipIf(!POWERSHELL)(
    "the Windows installer installs the node for the user, and removes it again",
    async () => {
      const { url } = await setup();
      const script = await (await fetch(`${url}/install/node.ps1`)).text();
      const home = mkdtempSync(join(tmpdir(), "boky-ps-home-"));
      const appdata = mkdtempSync(join(tmpdir(), "boky-ps-appdata-"));
      const localappdata = mkdtempSync(join(tmpdir(), "boky-ps-local-"));
      // This device already joined a Hub, so the script keeps its key and does not run the
      // node's login: a fake 20-byte Windows binary cannot execute on Windows or Linux.
      mkdirSync(join(appdata, "bokybot-node"), { recursive: true });
      writeFileSync(join(appdata, "bokybot-node", "device.json"), "{}");
      const file = join(home, "node.ps1");
      writeFileSync(file, script);
      // Mock Task Scheduler, process inspection, and User env mutations so the test is
      // hermetic on windows-latest CI (never touches real tasks or runs the fake exe).
      const harness = join(home, "harness.ps1");
      writeFileSync(
        harness,
        [
          "param([string] $ScriptPath, [switch] $Uninstall)",
          "$script:MockTasks = @{}",
          "$script:MockRunning = $false",
          "function New-ScheduledTaskAction { param([string]$Execute,[string]$Argument,[string]$WorkingDirectory) return @{ Execute=$Execute; Argument=$Argument; WorkingDirectory=$WorkingDirectory } }",
          "function New-ScheduledTaskTrigger { return @{} }",
          "function New-ScheduledTaskPrincipal { return @{} }",
          "function New-ScheduledTaskSettingsSet { return @{} }",
          "function Register-ScheduledTask { param([string]$TaskName) $script:MockTasks[$TaskName] = @{ State = 'Ready' } }",
          "function Start-ScheduledTask { param([string]$TaskName) $script:MockTasks[$TaskName] = @{ State = 'Running' }; if ($TaskName -eq 'BokyBotNode') { $script:MockRunning = $true } }",
          "function Stop-ScheduledTask { param([string]$TaskName) if ($script:MockTasks.ContainsKey($TaskName)) { $script:MockTasks[$TaskName] = @{ State = 'Ready' } }; if ($TaskName -eq 'BokyBotNode') { $script:MockRunning = $false } }",
          "function Unregister-ScheduledTask { param([string]$TaskName) $script:MockTasks.Remove($TaskName) }",
          "function Get-ScheduledTask { param([string]$TaskName) if ($script:MockTasks.ContainsKey($TaskName)) { return [pscustomobject]$script:MockTasks[$TaskName] }; return $null }",
          "function Get-ScheduledTaskInfo { param([string]$TaskName) return [pscustomobject]@{ LastTaskResult = 0 } }",
          "function Get-Process { param([string]$Name) if ($script:MockRunning -and $Name -like 'bokybot-node*') { return @([pscustomobject]@{ Id = 99999; SessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId; ProcessName = 'bokybot-node'; Path = (Join-Path (Join-Path $env:LOCALAPPDATA 'BokyBot') 'bokybot-node.exe') }) }; return @() }",
          "function Start-Process { $script:MockRunning = $true }",
          "function Stop-Process { $script:MockRunning = $false }",
          "function Remove-ItemProperty { }",
          "function Set-ItemProperty { }",
          "function Set-BokyUserEnv { param([string]$Key, $Value) }",
          "if ($Uninstall) { & $ScriptPath -Uninstall } else { & $ScriptPath }",
        ].join("\n"),
      );
      const run = async (args: string[]) => {
        const p = Bun.spawn(
          [
            POWERSHELL as string,
            "-NoProfile",
            "-File",
            harness,
            "-ScriptPath",
            file,
            ...args,
          ],
          {
            env: {
              ...process.env,
              APPDATA: appdata,
              LOCALAPPDATA: localappdata,
              PROCESSOR_ARCHITECTURE: "AMD64",
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const exitCode = await p.exited;
        return {
          exitCode,
          stdout: await new Response(p.stdout).text(),
          stderr: await new Response(p.stderr).text(),
        };
      };

      const first = await run([]);
      expect(first.exitCode).toBe(0);
      // The script's own errors start with "bokybot:".
      expect(first.stderr).not.toContain("bokybot:");
      expect(first.stdout).toContain("already joined a Hub");
      const binary = join(localappdata, "BokyBot", "bokybot-node.exe");
      expect(readFileSync(binary, "utf8")).toBe(FAKE_WINDOWS_NODE);

      // Leave a simulated self-update .old binary and log file to verify clean uninstall.
      writeFileSync(`${binary}.old`, "OLD");
      mkdirSync(join(localappdata, "BokyBot", "logs"), { recursive: true });
      writeFileSync(
        join(localappdata, "BokyBot", "logs", "bokybot-node.log"),
        "log\n",
      );

      const second = await run(["-Uninstall"]);
      expect(second.exitCode).toBe(0);
      expect(second.stdout).toContain("Removed the BokyBot node");
      expect(existsSync(binary)).toBe(false);
      expect(existsSync(`${binary}.old`)).toBe(false);
      expect(existsSync(join(localappdata, "BokyBot", "logs"))).toBe(false);
    },
  );

  test("serves all 6 targets from raw files with matching SHA-256 checksums", async () => {
    const { url } = await setup();
    for (const target of NODE_TARGETS) {
      const res = await fetch(`${url}/install/${target.name}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toBe(
        `attachment; filename=${target.name}`,
      );
      expect(res.headers.get("cache-control")).toBe("no-store");
      const bytes = new Uint8Array(await res.arrayBuffer());
      const expectedBody =
        target.name === "bokybot-node-windows-x64.exe"
          ? FAKE_WINDOWS_NODE
          : fakeBodyFor(target);
      expect(new TextDecoder().decode(bytes)).toBe(expectedBody);

      const sumRes = await fetch(`${url}/install/${target.name}.sha256`);
      expect(sumRes.status).toBe(200);
      expect(sumRes.headers.get("cache-control")).toBe("no-store");
      const expectedHex = createHash("sha256").update(bytes).digest("hex");
      expect(await sumRes.text()).toBe(`${expectedHex}  bokybot-node\n`);
    }
  });

  test("transparently decompresses .gz builds and hashes uncompressed bytes", async () => {
    const { url, dir } = await setup("PLACEHOLDER", true, { gzip: true });
    for (const target of NODE_TARGETS) {
      expect(existsSync(join(dir, target.name))).toBe(false);
      expect(existsSync(join(dir, `${target.name}.gz`))).toBe(true);

      const res = await fetch(`${url}/install/${target.name}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toBe(
        `attachment; filename=${target.name}`,
      );
      expect(res.headers.get("cache-control")).toBe("no-store");
      const bytes = new Uint8Array(await res.arrayBuffer());
      const expectedBody =
        target.name === "bokybot-node-windows-x64.exe"
          ? FAKE_WINDOWS_NODE
          : fakeBodyFor(target);
      expect(new TextDecoder().decode(bytes)).toBe(expectedBody);

      const sumRes = await fetch(`${url}/install/${target.name}.sha256`);
      expect(sumRes.status).toBe(200);
      const expectedHex = createHash("sha256").update(bytes).digest("hex");
      expect(await sumRes.text()).toBe(`${expectedHex}  bokybot-node\n`);

      const headRes = await fetch(`${url}/install/${target.name}`, {
        method: "HEAD",
      });
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe("");
    }
  });

  test("prefers raw files over .gz when both are present", async () => {
    const { url, dir } = await setup("PLACEHOLDER", false);
    const name = "bokybot-node-darwin-arm64";
    writeFileSync(join(dir, name), "RAW-BUILD");
    writeFileSync(
      join(dir, `${name}.gz`),
      Bun.gzipSync(Buffer.from("GZ-BUILD", "utf8")),
    );
    expect(await (await fetch(`${url}/install/${name}`)).text()).toBe(
      "RAW-BUILD",
    );
  });

  test("uses valid precomputed .sha256 sidecars without decompressing .gz", async () => {
    const { url, dir } = await setup("PLACEHOLDER", false);
    const name = "bokybot-node-linux-x64";
    // Invalid gzip content proves sumOf uses the sidecar rather than decompressing.
    writeFileSync(join(dir, `${name}.gz`), "not-valid-gzip-stream");
    const upperHex = "A1".repeat(32);
    writeFileSync(join(dir, `${name}.sha256`), `  ${upperHex}  bokybot-node\n`);

    const sumRes = await fetch(`${url}/install/${name}.sha256`);
    expect(sumRes.status).toBe(200);
    expect(await sumRes.text()).toBe(
      `${upperHex.toLowerCase()}  bokybot-node\n`,
    );

    const versionRes = await fetch(`${url}/install/node-version.json`);
    expect(versionRes.status).toBe(200);
    const json = (await versionRes.json()) as {
      targets: {
        name: string;
        os: string;
        arch: string;
        available: boolean;
        sha256?: string;
      }[];
    };
    const entry = json.targets.find((t) => t.name === name);
    expect(entry).toEqual({
      name,
      os: "linux",
      arch: "x64",
      available: true,
      sha256: upperHex.toLowerCase(),
    });
  });

  test("falls back to hashing uncompressed bytes if .sha256 sidecar is invalid", async () => {
    const { url, dir } = await setup("PLACEHOLDER", false);
    const name = "bokybot-node-windows-arm64.exe";
    const body = "MZ real windows arm64";
    writeFileSync(
      join(dir, `${name}.gz`),
      Bun.gzipSync(Buffer.from(body, "utf8")),
    );
    writeFileSync(join(dir, `${name}.sha256`), "not-a-valid-sha256\n");

    const sumRes = await fetch(`${url}/install/${name}.sha256`);
    expect(sumRes.status).toBe(200);
    const expectedHex = createHash("sha256").update(body).digest("hex");
    expect(await sumRes.text()).toBe(`${expectedHex}  bokybot-node\n`);
  });

  test("refuses symlinked binaries and ignores symlinked .sha256 sidecars", async () => {
    const { url, dir } = await setup("PLACEHOLDER", false);
    const outside = makeTempDir("boky-install-outside-");
    const canary = join(outside, "secret.txt");
    writeFileSync(canary, "CANARY-SECRET");

    // Symlinked raw binary and symlinked .gz binary must return 404.
    symlinkSync(canary, join(dir, "bokybot-node-linux-x64"));
    symlinkSync(canary, join(dir, "bokybot-node-darwin-arm64.gz"));

    // Regular binary with a symlinked .sha256 sidecar must ignore the symlinked sidecar.
    const realBody = "real-linux-arm64";
    writeFileSync(join(dir, "bokybot-node-linux-arm64"), realBody);
    const fakeSidecar = join(outside, "fake.sha256");
    writeFileSync(fakeSidecar, `${"0".repeat(64)}  bokybot-node\n`);
    symlinkSync(fakeSidecar, join(dir, "bokybot-node-linux-arm64.sha256"));

    for (const path of [
      "/install/bokybot-node-linux-x64",
      "/install/bokybot-node-linux-x64.sha256",
      "/install/bokybot-node-darwin-arm64",
      "/install/bokybot-node-darwin-arm64.sha256",
    ]) {
      const r = await fetch(`${url}${path}`);
      expect(r.status).toBe(404);
      expect(await r.text()).not.toContain("CANARY");
    }

    const realHex = createHash("sha256").update(realBody).digest("hex");
    expect(
      await (
        await fetch(`${url}/install/bokybot-node-linux-arm64.sha256`)
      ).text(),
    ).toBe(`${realHex}  bokybot-node\n`);

    const versionJson = (await (
      await fetch(`${url}/install/node-version.json`)
    ).json()) as {
      targets: {
        name: string;
        os: string;
        arch: string;
        available: boolean;
        sha256?: string;
      }[];
    };
    expect(
      versionJson.targets.find((t) => t.name === "bokybot-node-linux-x64"),
    ).toEqual({
      name: "bokybot-node-linux-x64",
      os: "linux",
      arch: "x64",
      available: false,
    });
    expect(
      versionJson.targets.find((t) => t.name === "bokybot-node-darwin-arm64"),
    ).toEqual({
      name: "bokybot-node-darwin-arm64",
      os: "darwin",
      arch: "arm64",
      available: false,
    });
    expect(
      versionJson.targets.find((t) => t.name === "bokybot-node-linux-arm64"),
    ).toEqual({
      name: "bokybot-node-linux-arm64",
      os: "linux",
      arch: "arm64",
      available: true,
      sha256: realHex,
    });
  });

  test("GET /install/node-version.json reports defaults, sanitizes version/commit, and lists all 6 targets", async () => {
    const defaults = await setup("PLACEHOLDER", true, {
      targets: ["bokybot-node-linux-x64", "bokybot-node-darwin-arm64"],
    });
    const defRes = await fetch(`${defaults.url}/install/node-version.json`);
    expect(defRes.status).toBe(200);
    expect(defRes.headers.get("cache-control")).toBe("no-store");
    const defBody = (await defRes.json()) as {
      version: string;
      commit: string;
      targets: {
        name: string;
        os: string;
        arch: string;
        available: boolean;
        sha256?: string;
      }[];
    };
    expect(defBody.version).toBe("dev");
    expect(defBody.commit).toBe("");
    expect(defBody.targets).toHaveLength(6);
    expect(defBody.targets.map((t) => t.name)).toEqual(
      NODE_TARGETS.map((t) => t.name),
    );
    expect(
      defBody.targets.filter((t) => t.available).map((t) => t.name),
    ).toEqual(["bokybot-node-linux-x64", "bokybot-node-darwin-arm64"]);
    for (const t of defBody.targets) {
      if (t.available) {
        expect(t.sha256).toMatch(/^[0-9a-f]{64}$/);
      } else {
        expect("sha256" in t).toBe(false);
      }
    }

    const longVersion = `  v2.1.0\r\n\x00\x1b${"a".repeat(200)}  `;
    const longCommit = `\tdeadbeef\x7f${"f".repeat(100)}\n`;
    const custom = await setup("PLACEHOLDER", true, {
      gzip: true,
      version: longVersion,
      commit: longCommit,
    });
    const customRes = await fetch(`${custom.url}/install/node-version.json`);
    expect(customRes.status).toBe(200);
    expect(customRes.headers.get("cache-control")).toBe("no-store");
    const customBody = (await customRes.json()) as {
      version: string;
      commit: string;
      targets: { available: boolean; sha256?: string }[];
    };
    expect(customBody.version).toBe(`v2.1.0${"a".repeat(122)}`);
    expect(customBody.version).toHaveLength(128);
    expect(customBody.commit).toBe(`deadbeef${"f".repeat(56)}`);
    expect(customBody.commit).toHaveLength(64);
    expect(customBody.targets.every((t) => t.available)).toBe(true);
  });

  test("GET /install/node-macos.sh matches /install/node.sh and contains macOS LaunchAgent wiring", async () => {
    const { url } = await setup();
    const shRes = await fetch(`${url}/install/node.sh`);
    const macRes = await fetch(`${url}/install/node-macos.sh`);
    expect(macRes.status).toBe(shRes.status);
    expect(macRes.headers.get("content-type")).toBe(
      shRes.headers.get("content-type"),
    );
    expect(macRes.headers.get("cache-control")).toBe(
      shRes.headers.get("cache-control"),
    );
    const macBody = await macRes.text();
    const shBody = await shRes.text();
    expect(macBody).toBe(shBody);
    expect(macBody).toContain("LaunchAgents");
    expect(macBody).toContain("launchctl");
    expect(macBody).toContain("shasum");
    expect(macBody).toContain("bot.boky.node.plist");
  });

  test("node.sh passes sh -n syntax check", () => {
    const r = Bun.spawnSync(["sh", "-n", join(import.meta.dir, "node.sh")]);
    expect(r.exitCode).toBe(0);
  });

  test("simulated Darwin install creates LaunchAgent plist, uses shasum, is idempotent, and uninstalls cleanly", async () => {
    const { url } = await setup("PLACEHOLDER", true, { gzip: true });
    const script = await (await fetch(`${url}/install/node-macos.sh`)).text();

    for (const [unameArch, expectedTarget] of [
      ["arm64", "darwin-arm64"],
      ["x86_64", "darwin-x64"],
    ] as const) {
      const home = makeTempDir(`boky-darwin-home-${unameArch}-`);
      const { bin } = createDarwinTestBin(unameArch);

      const run = async (
        args: string[] = [],
        extraEnv: Record<string, string> = {},
      ) => {
        const p = Bun.spawn(["sh", "-s", "--", ...args], {
          stdin: new TextEncoder().encode(script),
          env: { HOME: home, PATH: bin, ...extraEnv },
          stdout: "pipe",
          stderr: "pipe",
        });
        const exitCode = await p.exited;
        return {
          exitCode,
          stdout: await new Response(p.stdout).text(),
          stderr: await new Response(p.stderr).text(),
        };
      };

      const first = await run(["--name", "MacBook"]);
      expect(first.exitCode).toBe(0);
      expect(first.stdout).toContain(`(${expectedTarget})`);

      const installedBin = join(
        home,
        "Library/Application Support/BokyBot/bin/bokybot-node",
      );
      const plistPath = join(home, "Library/LaunchAgents/bot.boky.node.plist");
      const logDir = join(home, "Library/Logs/BokyBot");
      const nodeHome = join(home, ".config/bokybot-node");
      expect(existsSync(installedBin)).toBe(true);
      expect(statSync(installedBin).mode & 0o111).not.toBe(0);
      expect(existsSync(logDir)).toBe(true);

      const plist = readFileSync(plistPath, "utf8");
      expect(plist).toContain("<key>Label</key>");
      expect(plist).toContain("<string>bot.boky.node</string>");
      expect(plist).toContain(`<string>${installedBin}</string>`);
      expect(plist).toContain("<string>--hub</string>");
      expect(plist).toContain(`<string>${url}</string>`);
      expect(plist).toContain("<key>BOKY_NODE_HOME</key>");
      expect(plist).toContain(`<string>${nodeHome}</string>`);
      expect(plist).toContain("<key>RunAtLoad</key>");
      expect(plist).toContain("<true/>");
      expect(plist).toContain("<key>KeepAlive</key>");
      expect(plist).toContain("<key>SuccessfulExit</key>");
      expect(plist).toContain("<false/>");
      expect(plist).toContain(
        `<string>${join(logDir, "node.out.log")}</string>`,
      );
      expect(plist).toContain(
        `<string>${join(logDir, "node.err.log")}</string>`,
      );

      const uid = String(process.getuid?.() ?? "");
      let calls = readFileSync(join(home, "calls.log"), "utf8");
      expect(calls).toContain("shasum -a 256");
      expect(calls).toContain(`fake-node login --hub ${url} --name MacBook`);
      expect(calls).toContain(`launchctl bootout gui/${uid} ${plistPath}`);
      expect(calls).toContain(`launchctl bootstrap gui/${uid} ${plistPath}`);

      // Idempotent re-run keeps device.json and does not call login again.
      const second = await run();
      expect(second.exitCode).toBe(0);
      calls = readFileSync(join(home, "calls.log"), "utf8");
      expect(calls.match(/fake-node login/g)).toHaveLength(1);
      expect(calls.match(/launchctl bootstrap/g)).toHaveLength(2);

      // Uninstall stops LaunchAgent and removes plist and binary.
      const uninstall = await run(["--uninstall"]);
      expect(uninstall.exitCode).toBe(0);
      expect(uninstall.stdout).toContain("Removed the BokyBot node");
      expect(existsSync(plistPath)).toBe(false);
      expect(existsSync(installedBin)).toBe(false);
      calls = readFileSync(join(home, "calls.log"), "utf8");
      expect(calls.match(/launchctl bootout/g)).toHaveLength(3);
    }
  });

  test("Darwin plist XML-escapes special characters in paths", async () => {
    const { url } = await setup();
    const script = await (await fetch(`${url}/install/node-macos.sh`)).text();
    const home = makeTempDir("boky-darwin-xml-");
    const { bin } = createDarwinTestBin("arm64");
    const specialNodeHome = join(home, "node&<>\"'dir");
    mkdirSync(specialNodeHome, { recursive: true });
    writeFileSync(join(specialNodeHome, "device.json"), "{}");

    const p = Bun.spawn(["sh", "-s"], {
      stdin: new TextEncoder().encode(script),
      env: { HOME: home, PATH: bin, BOKY_NODE_HOME: specialNodeHome },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await p.exited).toBe(0);
    const plist = readFileSync(
      join(home, "Library/LaunchAgents/bot.boky.node.plist"),
      "utf8",
    );
    expect(plist).toContain(
      `<string>${join(home, "node&amp;&lt;&gt;&quot;&apos;dir")}</string>`,
    );
  });

  test("assembleHub forwards version and commit through wireRoutes to node-version.json", async () => {
    const dataDir = makeTempDir("boky-install-data-");
    const nodeDir = makeTempDir("boky-install-node-");
    const body = "fake-mac-node";
    writeFileSync(
      join(nodeDir, "bokybot-node-darwin-arm64.gz"),
      Bun.gzipSync(Buffer.from(body, "utf8")),
    );
    const logger = createLogger({ level: "error", sink: () => {} });
    const config = testConfig({ dataDir, nodeDir, hubNode: false });
    const assembled = await assembleHub(config, {
      logger,
      version: "2.4.0",
      commit: "abc1234",
    });
    const server = await startHub(config, {
      logger,
      handler: assembled.handler,
      authenticator: assembled.authenticator,
      routes: assembled.routes,
    });
    cleanups.push(async () => {
      await server.stop();
      await assembled.close();
    });

    const res = await fetch(`${server.url}/install/node-version.json`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      version: string;
      commit: string;
      targets: {
        name: string;
        os: string;
        arch: string;
        available: boolean;
        sha256?: string;
      }[];
    };
    expect(json.version).toBe("2.4.0");
    expect(json.commit).toBe("abc1234");
    const mac = json.targets.find(
      (t) => t.name === "bokybot-node-darwin-arm64",
    );
    expect(mac).toEqual({
      name: "bokybot-node-darwin-arm64",
      os: "darwin",
      arch: "arm64",
      available: true,
      sha256: createHash("sha256").update(body).digest("hex"),
    });
  });
});
