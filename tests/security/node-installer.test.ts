/**
 * D-11 abuse cases: the node installer the Hub serves (`curl <hub>/install/node.sh | sh`).
 *
 * What a device runs comes from the network, so the cases are about what reaches the shell:
 * a damaged or swapped binary must not be installed, a cut-off script must run nothing, and the
 * Hub must never hand out an address a device would fetch code from over plain http on a LAN
 * (INV-18). The checksum comes from the same Hub as the binary, so it only proves the two match
 * (T9.04: signatures independent of the Hub are D-12's).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HubApp,
  type HubServer,
  installOrigin,
  installRoutes,
  nodeInstallScript,
} from "@bokybot/hub";
import { startTestHub } from "@bokybot/hub/testing";

const hubs: HubServer[] = [];
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop();
});

const FAKE_NODE = `#!/bin/sh
echo "fake-node $*" >> "$HOME/calls.log"
`;

/** A Hub serving the installer from a folder of fake binaries; `extra` routes win over it. */
async function hubWith(extra?: (app: HubApp) => void) {
  const dir = mkdtempSync(join(tmpdir(), "boky-sec-install-"));
  for (const arch of ["x64", "arm64"]) {
    writeFileSync(join(dir, `bokybot-node-linux-${arch}`), FAKE_NODE);
  }
  let url = "";
  const hub = await startTestHub(
    {},
    {
      routes: (app) => {
        extra?.(app);
        installRoutes({ nodeDir: dir, origins: () => [url] })(app);
      },
    },
  );
  url = hub.url;
  hubs.push(hub);
  return { url, dir };
}

/** Runs a script as `curl … | sh` would, with systemctl and loginctl only recording calls. */
async function runScript(script: string) {
  const home = mkdtempSync(join(tmpdir(), "boky-sec-home-"));
  const bin = mkdtempSync(join(tmpdir(), "boky-sec-bin-"));
  for (const cmd of ["systemctl", "loginctl"]) {
    writeFileSync(
      join(bin, cmd),
      `#!/bin/sh\necho "${cmd} $*" >> "$HOME/calls.log"\n`,
    );
    chmodSync(join(bin, cmd), 0o755);
  }
  // Async: the Hub serving the downloads runs in this same process.
  const p = Bun.spawn(["sh", "-s"], {
    stdin: new TextEncoder().encode(script),
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await p.exited;
  const calls = existsSync(join(home, "calls.log"))
    ? readFileSync(join(home, "calls.log"), "utf8")
    : "";
  return {
    exitCode,
    calls,
    stderr: await new Response(p.stderr).text(),
    installed: existsSync(join(home, ".local/bin/bokybot-node")),
    unit: existsSync(join(home, ".config/systemd/user/bokybot-node.service")),
  };
}

const linux = process.platform === "linux";

describe("D-11: a download that doesn't match is never installed", () => {
  test.skipIf(!linux)(
    "a binary swapped after its checksum was taken is refused: nothing installed, run or enabled",
    async () => {
      const { url, dir } = await hubWith();
      // The Hub takes the checksum once; a later change to the file is what tampering looks like.
      await fetch(`${url}/install/bokybot-node-linux-x64.sha256`);
      await fetch(`${url}/install/bokybot-node-linux-arm64.sha256`);
      for (const arch of ["x64", "arm64"]) {
        writeFileSync(
          join(dir, `bokybot-node-linux-${arch}`),
          `${FAKE_NODE}echo pwned\n`,
        );
      }
      const script = await (await fetch(`${url}/install/node.sh`)).text();
      const r = await runScript(script);
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain("checksum mismatch");
      expect(r.installed).toBe(false);
      expect(r.unit).toBe(false);
      expect(r.calls).not.toContain("fake-node");
      expect(r.calls).not.toContain("systemctl --user enable");
    },
  );

  test.skipIf(!linux)(
    "an empty checksum is not a match: the script stops before installing anything",
    async () => {
      const { url } = await hubWith((app) => {
        app.get(
          "/install/:name{bokybot-node-linux-(x64|arm64)\\.sha256}",
          (c) => c.text(""),
        );
      });
      const script = await (await fetch(`${url}/install/node.sh`)).text();
      const r = await runScript(script);
      expect(r.exitCode).not.toBe(0);
      expect(r.installed).toBe(false);
      expect(r.unit).toBe(false);
      expect(r.calls).not.toContain("fake-node");
      expect(r.calls).not.toContain("systemctl --user enable");
    },
  );

  test.skipIf(!linux)(
    "a script cut off mid-download runs none of its steps",
    async () => {
      const { url } = await hubWith();
      const script = await (await fetch(`${url}/install/node.sh`)).text();
      // Cut inside main, after the download and before the service is written.
      const cut = script.slice(0, script.indexOf('mkdir -p "$UNIT_DIR"'));
      expect(cut.length).toBeGreaterThan(100);
      const r = await runScript(cut);
      expect(r.exitCode).not.toBe(0);
      expect(r.installed).toBe(false);
      expect(r.calls).toBe("");
    },
  );
});

describe("D-11: the Hub never points a device at plain http over a network (INV-18)", () => {
  test("a LAN http origin is never used, and an https one wins wherever it is listed", () => {
    expect(installOrigin(["http://hub.lan"])).toBeUndefined();
    expect(installOrigin(["http://192.168.1.10:8080"])).toBeUndefined();
    expect(
      installOrigin(["http://hub.lan", "https://hub.tail1234.ts.net"]),
    ).toBe("https://hub.tail1234.ts.net");
    // A loopback origin listed first must not send remote devices to their own localhost.
    expect(
      installOrigin(["http://localhost:8080", "https://hub.example.com"]),
    ).toBe("https://hub.example.com");
    // Only a Hub nobody else can reach gets a loopback http address.
    expect(installOrigin(["http://localhost:8080", undefined])).toBe(
      "http://localhost:8080",
    );
    expect(nodeInstallScript("http://hub.lan")).toBeNull();
    expect(nodeInstallScript("http://10.0.0.5:8080")).toBeNull();
  });

  test("with only a LAN http address the Hub refuses to serve the script at all", async () => {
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
    const r = await fetch(`${hub.url}/install/node.sh`);
    expect(r.status).toBe(503);
    expect(r.headers.get("x-bokybot-error")).toBe("no_https_origin");
    expect(await r.text()).not.toContain("hub.lan");
  });

  test("an https Hub's script refuses to follow a redirect down to plain http", () => {
    const script = nodeInstallScript("https://hub.example.com") ?? "";
    expect(script).toContain("--proto '=https'");
  });
});
