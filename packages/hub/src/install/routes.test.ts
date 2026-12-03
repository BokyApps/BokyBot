import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubServer } from "../server.ts";
import { startTestHub } from "../testing.ts";
import {
  installRoutes,
  nodeInstallPowerShell,
  nodeInstallScript,
} from "./routes.ts";

const hubs: HubServer[] = [];
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop();
});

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

async function setup(
  origin: string | undefined = "PLACEHOLDER",
  withBinaries = true,
) {
  const dir = mkdtempSync(join(tmpdir(), "boky-install-"));
  if (withBinaries) {
    for (const arch of ["x64", "arm64"]) {
      writeFileSync(join(dir, `bokybot-node-linux-${arch}`), FAKE_NODE);
    }
    writeFileSync(join(dir, "bokybot-node-windows-x64.exe"), FAKE_WINDOWS_NODE);
  }
  let url = "";
  const hub = await startTestHub(
    {},
    {
      routes: installRoutes({
        nodeDir: dir,
        origins: () => [origin === "PLACEHOLDER" ? url : origin],
      }),
    },
  );
  url = hub.url;
  hubs.push(hub);
  return { hub, dir, url };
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

  test("only the Windows build the Hub has is served: other names are 404", async () => {
    const { url } = await setup();
    for (const path of [
      "bokybot-node-windows-arm64.exe",
      "bokybot-node-windows-x64",
      "bokybot-node-windows-x64.exe.exe",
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
    for (const path of ["/install/node.sh", "/install/node.ps1"]) {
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
      // node's login: a Windows binary cannot run on the machine this test runs on.
      mkdirSync(join(appdata, "bokybot-node"), { recursive: true });
      writeFileSync(join(appdata, "bokybot-node", "device.json"), "{}");
      const file = join(home, "node.ps1");
      writeFileSync(file, script);
      const run = async (args: string[]) => {
        const p = Bun.spawn(
          [POWERSHELL as string, "-NoProfile", "-File", file, ...args],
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

      const second = await run(["-Uninstall"]);
      expect(second.exitCode).toBe(0);
      expect(second.stdout).toContain("Removed the BokyBot node");
      expect(existsSync(binary)).toBe(false);
    },
  );
});
