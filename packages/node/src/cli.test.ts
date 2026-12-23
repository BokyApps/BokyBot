import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";
import { FakeHub } from "@bokybot/protocol/testing";
import { AUDIT_FILE } from "./audit.ts";
import {
  allowedSubpathsFor,
  builtinToolOptions,
  HELP,
  main,
  parseCli,
  shouldRunInWindowsTray,
} from "./cli.ts";
import { registerFilesTools } from "./files/index.ts";
import { loadIdentity } from "./identity.ts";
import type { Node } from "./node.ts";
import { POLICY_FILE } from "./policy.ts";
import { registerSandboxTool } from "./sandbox/index.ts";

const HOME = "/nonexistent/bokybot-node-test-home";
const run = (argv: string[], env: Record<string, string> = {}) =>
  parseCli(argv, { BOKY_NODE_HOME: HOME, ...env });

describe("parseCli", () => {
  test("--hub and --token", () => {
    expect(run(["--hub", "wss://hub.example.com", "--token", "tok-1"])).toEqual(
      {
        kind: "run",
        hub: "wss://hub.example.com",
        token: "tok-1",
        home: HOME,
      },
    );
    expect(run(["--hub=wss://hub.example.com", "--token=tok-1"])).toMatchObject(
      {
        kind: "run",
        token: "tok-1",
      },
    );
  });

  test("falls back to BOKY_HUB_URL and BOKY_NODE_TOKEN, and flags win", () => {
    const env = {
      BOKY_HUB_URL: "wss://from-env.example.com",
      BOKY_NODE_TOKEN: "env-token",
    };
    expect(run([], env)).toEqual({
      kind: "run",
      hub: "wss://from-env.example.com",
      token: "env-token",
      home: HOME,
    });
    expect(
      run(["--hub", "wss://flag.example.com", "--token", "flag-token"], env),
    ).toEqual({
      kind: "run",
      hub: "wss://flag.example.com",
      token: "flag-token",
      home: HOME,
    });
    // The token alone from the environment is the intended way to keep it off the command line.
    expect(
      run(["--hub", "ws://localhost:8080"], { BOKY_NODE_TOKEN: "t" }),
    ).toMatchObject({
      kind: "run",
      token: "t",
    });
  });

  test("empty environment variables count as unset", () => {
    expect(run([], { BOKY_HUB_URL: "", BOKY_NODE_TOKEN: "" })).toEqual({
      kind: "run",
      hub: undefined,
      token: undefined,
      home: HOME,
    });
  });

  test("login needs a Hub, and names the device after the host unless told", () => {
    expect(run(["login"])).toMatchObject({
      kind: "error",
      message: expect.stringContaining("BOKY_HUB_URL"),
    });
    expect(
      run(["login", "--hub", "https://hub.example.com", "--name", "Laptop"]),
    ).toEqual({
      kind: "login",
      hub: "https://hub.example.com",
      name: "Laptop",
      home: HOME,
    });
    expect(run(["login", "extra"])).toMatchObject({ kind: "error" });
  });

  test("login --user joins with a password (RA-02), and --expect-hub-key needs --user", () => {
    expect(
      run([
        "login",
        "--hub",
        "https://hub.example.com",
        "--name",
        "PC",
        "--user",
        "sarel",
        "--expect-hub-key",
        "fp",
        "--json",
      ]),
    ).toEqual({
      kind: "login",
      hub: "https://hub.example.com",
      name: "PC",
      home: HOME,
      user: "sarel",
      expectHubKey: "fp",
      json: true,
    });
    expect(
      run(["login", "--hub", "https://h.example", "--expect-hub-key", "fp"]),
    ).toMatchObject({
      kind: "error",
      message: "--expect-hub-key needs --user",
    });
    expect(run(["hub-info", "--hub", "https://h.example", "--json"])).toEqual({
      kind: "hub-info",
      hub: "https://h.example",
      json: true,
    });
    expect(run(["hub-info"])).toMatchObject({ kind: "error" });
  });

  test("--home overrides BOKY_NODE_HOME without changing command shape", () => {
    expect(
      run(["--home", "/custom/node-home", "--hub", "wss://hub.example.com"]),
    ).toEqual({
      kind: "run",
      hub: "wss://hub.example.com",
      token: undefined,
      home: "/custom/node-home",
    });
    expect(
      run([
        "--home=/custom/login-home",
        "login",
        "--hub",
        "https://hub.example.com",
        "--name",
        "Mac",
      ]),
    ).toEqual({
      kind: "login",
      hub: "https://hub.example.com",
      name: "Mac",
      home: "/custom/login-home",
    });
    expect(run(["--home", "", "--hub", "wss://hub.example.com"])).toEqual({
      kind: "run",
      hub: "wss://hub.example.com",
      token: undefined,
      home: HOME,
    });
  });

  test("--help and --version win over everything", () => {
    expect(run(["--help"])).toEqual({ kind: "help" });
    expect(run(["-h"])).toEqual({ kind: "help" });
    expect(run(["--help", "--hub", "ws://insecure.example.com"])).toEqual({
      kind: "help",
    });
    expect(run(["--version"])).toEqual({ kind: "version" });
    expect(run(["--self-check", "--hub", "nonsense"])).toEqual({
      kind: "self-check",
    });
    expect(run(["-v"])).toEqual({ kind: "version" });
  });

  test("gui-helper is the helper's own command, with its own flags", () => {
    expect(run(["gui-helper"])).toEqual({
      kind: "gui-helper",
      argv: [],
    });
    // The helper parses `--socket` itself, so the rest of the line is passed on.
    expect(
      run(["gui-helper", "--socket", "/run/user/1000/bokybot/gui.sock"]),
    ).toEqual({
      kind: "gui-helper",
      argv: ["--socket", "/run/user/1000/bokybot/gui.sock"],
    });
  });

  test("without a joined identity, a missing Hub or token says to log in", async () => {
    for (const argv of [
      ["--token", "t"],
      ["--hub", "wss://h.example.com"],
    ]) {
      const err: string[] = [];
      const code = await main(
        argv,
        { BOKY_NODE_HOME: HOME },
        {
          out: () => {},
          err: (t) => err.push(t),
        },
      );
      expect(code).toBe(2);
      expect(err.join("")).toContain("login");
    }
  });

  test("an insecure Hub address is a usage error", () => {
    const r = run(["--hub", "ws://hub.example.com", "--token", "tok-secret"]);
    expect(r).toMatchObject({
      kind: "error",
      message: expect.stringContaining("wss://"),
    });
    expect(JSON.stringify(r)).not.toContain("tok-secret");
  });

  test("mistakes never echo argument values (one of them may be the token)", () => {
    for (const argv of [
      ["--tokn=tok-secret"],
      [
        "--hub",
        "wss://h.example.com",
        "--token",
        "tok-secret",
        "extra-tok-secret",
      ],
      ["--hub", "wss://h.example.com", "--token"],
      ["--token", "tok-secret", "--help=tok-secret"],
    ]) {
      const r = run(argv);
      expect(r.kind).toBe("error");
      expect(JSON.stringify(r)).not.toContain("tok-secret");
    }
  });

  test("pair alias, status, run --foreground, --tray and --respawn parse cleanly", () => {
    expect(
      run(["pair", "--hub", "https://hub.example.com", "--name", "WinBook"]),
    ).toEqual({
      kind: "login",
      hub: "https://hub.example.com",
      name: "WinBook",
      home: HOME,
    });
    expect(run(["status", "--json"])).toEqual({
      kind: "status",
      home: HOME,
      json: true,
    });
    expect(
      run(["run", "--foreground", "--hub", "https://hub.example.com"]),
    ).toEqual({
      kind: "run",
      hub: "https://hub.example.com",
      token: undefined,
      home: HOME,
      foreground: true,
    });
    expect(run(["--tray", "--respawn"])).toEqual({
      kind: "run",
      hub: undefined,
      token: undefined,
      home: HOME,
      tray: true,
      respawn: true,
    });
    expect(run(["--foreground", "--tray"])).toMatchObject({
      kind: "error",
      message: "--foreground and --tray cannot be combined",
    });
  });

  test("shouldRunInWindowsTray defaults to tray on win32 unless --foreground, --token, or BOKY_NO_TRAY", () => {
    const base = {
      kind: "run" as const,
      hub: undefined,
      token: undefined,
      home: HOME,
    };
    expect(shouldRunInWindowsTray(base, {}, "win32")).toBe(true);
    expect(shouldRunInWindowsTray(base, {}, "linux")).toBe(false);
    expect(
      shouldRunInWindowsTray({ ...base, foreground: true }, {}, "win32"),
    ).toBe(false);
    expect(shouldRunInWindowsTray({ ...base, token: "tok" }, {}, "win32")).toBe(
      false,
    );
    expect(shouldRunInWindowsTray(base, { BOKY_NO_TRAY: "1" }, "win32")).toBe(
      false,
    );
    expect(
      shouldRunInWindowsTray(
        { ...base, tray: true },
        { BOKY_NO_TRAY: "1" },
        "win32",
      ),
    ).toBe(true);
    // Desktop App supervised sidecar (BOKY_PARENT_WATCHDOG) must never spawn a duplicate tray icon.
    expect(
      shouldRunInWindowsTray(base, { BOKY_PARENT_WATCHDOG: "stdin" }, "win32"),
    ).toBe(false);
    expect(
      shouldRunInWindowsTray(
        { ...base, tray: true },
        { BOKY_PARENT_WATCHDOG: "stdin" },
        "win32",
      ),
    ).toBe(false);
  });
});

describe("Windows CLI compatibility & tray routing", () => {
  test("status prints JSON and plain text without needing a Hub connection", async () => {
    const out: string[] = [];
    const io = { out: (t: string) => out.push(t), err: () => {} };
    const code = await main(
      ["status", "--json"],
      { BOKY_NODE_HOME: HOME, BOKY_GUI: "on", LOCALAPPDATA: "C:\\Local" },
      io,
      {
        platform: "win32",
        win32ConsoleNative: null,
        isRunning: () => true,
        isAutoStartEnabled: async () => true,
      },
    );
    expect(code).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({
      enrolled: false,
      running: true,
      autoStart: true,
      guiEnabled: true,
    });
  });

  test("--tray on Linux returns usage error 2; Windows default routes to runTray after elevation check", async () => {
    const err: string[] = [];
    const io = { out: () => {}, err: (t: string) => err.push(t) };
    expect(
      await main(["--tray"], { BOKY_NODE_HOME: HOME }, io, {
        platform: "linux",
      }),
    ).toBe(2);
    expect(err.join("")).toContain("--tray is only supported on Windows");

    let trayCalled = false;
    expect(
      await main([], { BOKY_NODE_HOME: HOME }, io, {
        platform: "win32",
        win32ConsoleNative: null,
        isElevated: () => true,
        runTray: async () => {
          trayCalled = true;
          return 0;
        },
      }),
    ).toBe(2);
    expect(trayCalled).toBe(false);

    let trayHome = "";
    expect(
      await main(
        ["--hub", "https://hub.example.com"],
        { BOKY_NODE_HOME: HOME },
        io,
        {
          platform: "win32",
          win32ConsoleNative: null,
          isElevated: () => false,
          runTray: async (opts) => {
            trayHome = opts.home;
            return 0;
          },
        },
      ),
    ).toBe(0);
    expect(trayHome).toBe(HOME);
  });

  test("Windows --foreground routes runtime consoleLogger lines to attached CONOUT$", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const written: string[] = [];
    const mockUnboundConsole = {
      getStdHandle: () => 0n,
      getFileType: () => 0,
      attachConsole: () => true,
      allocConsole: () => false,
      openConsoleOutput: () => 777n,
      openConsoleInput: () => 888n,
      writeConsole: (_h: bigint, text: string) => {
        written.push(text);
        return true;
      },
      readConsole: () => null,
      closeHandle: () => {},
    };
    const tmpHome = mkdtempSync(join(tmpdir(), "boky-win-fg-"));
    try {
      writeFileSync(
        join(tmpHome, "policy.json"),
        JSON.stringify({ elevation: true }),
        { mode: 0o600 },
      );
      const runPromise = main(
        ["--foreground", "--hub", "http://127.0.0.1:1", "--token", "tok"],
        { BOKY_NODE_HOME: tmpHome, BOKY_PARENT_WATCHDOG: "stdin" },
        { out: () => {}, err: () => {} },
        {
          platform: "win32",
          win32ConsoleNative: mockUnboundConsole,
          isElevated: () => true,
          webSocket: () =>
            ({
              readyState: 3,
              addEventListener(type: string, fn: () => void) {
                if (type === "close") setTimeout(fn, 5);
              },
              close() {},
              send() {},
            }) as unknown as WebSocket,
        },
      );
      await Bun.sleep(40);
      process.emit("SIGINT");
      await runPromise;
      expect(written.join("")).toContain("running with elevated privileges");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe("main", () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) },
    };
  };

  test("help, version and usage errors", async () => {
    let h = io();
    expect(await main(["--help"], {}, h.io)).toBe(0);
    expect(h.out.join("")).toBe(HELP);
    expect(HELP).toContain("--hub");
    expect(HELP).toContain("BOKY_NODE_TOKEN");

    h = io();
    expect(await main(["--version"], {}, h.io)).toBe(0);
    expect(h.out.join("")).toMatch(/^\d+\.\d+\.\d+/);

    // NU-01: a fresh binary proves it runs, without reading any config or the network.
    h = io();
    expect(
      await main(["--self-check"], { BOKY_NODE_HOME: "/nonexistent" }, h.io),
    ).toBe(0);
    const check = JSON.parse(h.out.join("")) as Record<string, unknown>;
    expect(check.ok).toBe(true);
    expect(typeof check.version).toBe("string");
    expect(h.err.join("")).toBe("");

    h = io();
    expect(await main([], { BOKY_NODE_HOME: HOME }, h.io)).toBe(2);
    expect(h.err.join("")).toContain("login");
  });

  test("login --user --json reads the password from stdin, never echoes it, and reports why it failed (RA-02)", async () => {
    const home = mkdtempSync(join(tmpdir(), "ra02-cli-"));
    try {
      let h = io();
      // No password on stdin: refused before connecting anywhere.
      expect(
        await main(
          [
            "login",
            "--hub",
            "https://hub.example.com",
            "--user",
            "sarel",
            "--json",
          ],
          { BOKY_NODE_HOME: home },
          h.io,
          { readStdin: async () => "\n" },
        ),
      ).toBe(1);
      expect(JSON.parse(h.out.join(""))).toMatchObject({ ok: false });

      // A Hub that can't be reached: one JSON line with the reason, and the password nowhere.
      h = io();
      const secret = "hunter2-hunter2-hunter2";
      expect(
        await main(
          [
            "login",
            "--hub",
            "https://hub.example.com",
            "--user",
            "sarel",
            "--json",
          ],
          { BOKY_NODE_HOME: home },
          h.io,
          {
            readStdin: async () => `${secret}\n`,
            webSocket: () => {
              const ws = new EventTarget() as unknown as WebSocket;
              queueMicrotask(() => ws.onerror?.(new Event("error")));
              return ws;
            },
          },
        ),
      ).toBe(1);
      const line = JSON.parse(h.out.join(""));
      expect(line).toEqual({
        ok: false,
        error: "unreachable",
        message: "can't reach the Hub",
      });
      expect(h.out.join("") + h.err.join("")).not.toContain(secret);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("login --hub --json emits an event:prompt line before approval and ok:true after approval, and --home overrides BOKY_NODE_HOME", async () => {
    const home = mkdtempSync(join(tmpdir(), "cli-json-home-"));
    const envHome = mkdtempSync(join(tmpdir(), "cli-json-envhome-"));
    const hub = await FakeHub.start({
      devicePollIntervalMs: 10,
      hubName: "UntrustedHubBanner",
    });
    try {
      const h = io();
      const joining = main(
        [
          "login",
          "--hub",
          hub.nodeUrl,
          "--home",
          home,
          "--name",
          "Laptop",
          "--json",
        ],
        { BOKY_NODE_HOME: envHome },
        h.io,
      );

      for (let i = 0; i < 500 && h.out.length === 0; i++) {
        await Bun.sleep(10);
      }
      expect(h.out).toHaveLength(1);
      const promptLine = JSON.parse(h.out[0] ?? "") as {
        event: string;
        userCode: string;
        checkCode: string;
        fingerprint: string;
        hubKeyId: string;
        link: string;
      };
      expect(promptLine).toEqual({
        event: "prompt",
        userCode: expect.any(String),
        checkCode: expect.any(String),
        fingerprint: expect.stringMatching(/^sha256:/),
        hubKeyId: hub.hubKeyId,
        link: expect.stringContaining(
          `/device#code=${promptLine.userCode}&check=${promptLine.checkCode}`,
        ),
      });
      // Untrusted Hub name must never be echoed raw into JSON output.
      expect(h.out.join("")).not.toContain("UntrustedHubBanner");

      await hub.approveDevice(promptLine.userCode, promptLine.checkCode);

      expect(await joining).toBe(0);
      expect(h.out).toHaveLength(2);
      expect(JSON.parse(h.out[1] ?? "")).toEqual({
        ok: true,
        deviceId: expect.any(String),
        deviceName: "Laptop",
        hubKeyId: hub.hubKeyId,
      });
      expect(h.err.join("")).toBe("");
      expect(await loadIdentity(home)).not.toBeNull();
      expect(await loadIdentity(envHome)).toBeNull();
    } finally {
      await hub.stop();
      rmSync(home, { recursive: true, force: true });
      rmSync(envHome, { recursive: true, force: true });
    }
  });

  test("login --local-bootstrap rejects non-loopback Hubs and --user, and succeeds silently over loopback without emitting any prompt", async () => {
    expect(
      parseCli(
        [
          "login",
          "--hub",
          "https://remote.example.com",
          "--local-bootstrap",
          "--json",
        ],
        {},
      ),
    ).toMatchObject({ kind: "error" });
    expect(
      parseCli(
        [
          "login",
          "--hub",
          "http://127.0.0.1:18080",
          "--user",
          "alice",
          "--local-bootstrap",
        ],
        {},
      ),
    ).toMatchObject({ kind: "error" });

    const home = mkdtempSync(join(tmpdir(), "cli-local-bootstrap-"));
    try {
      const h = io();
      // Missing env credentials fails closed with JSON error.
      const missingCode = await main(
        [
          "login",
          "--hub",
          "http://127.0.0.1:18080",
          "--home",
          home,
          "--local-bootstrap",
          "--json",
        ],
        {},
        h.io,
      );
      expect(missingCode).toBe(1);
      expect(JSON.parse(h.out[0] ?? "")).toMatchObject({
        ok: false,
        error: "refused",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("gui-helper starts the helper in this session (N-20)", async () => {
    const h = io();
    // A session with no screen to drive: the helper says so and stops, and the node's
    // own exit code says it did not start.
    const code = await main(["gui-helper"], {}, h.io);
    expect(code).toBe(2);
    expect(h.err.join("")).toContain("no display session");
  });

  test.skipIf(process.platform === "win32")(
    "refuses to start elevated unless the local policy opts in (T8.01)",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "boky-cli-elevated-"));
      const hub = await FakeHub.start();
      try {
        const err: string[] = [];
        // The guard runs before the node connects, so the Hub sees nothing; a wrong token
        // is there so that, without the guard, this would fail with 1 (rejected), not 2.
        const code = await main(
          ["--hub", hub.nodeUrl, "--token", "wrong"],
          { BOKY_NODE_HOME: home },
          { out: () => {}, err: (t) => err.push(t) },
          { isElevated: () => true },
        );
        expect(code).toBe(2);
        expect(err.join("")).toContain(
          "refusing to run with elevated privileges",
        );
      } finally {
        await hub.stop();
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "an elevated node whose policy opts in is not refused for elevation",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "boky-cli-elevated-optin-"));
      const hub = await FakeHub.start();
      try {
        const policy = join(home, "policy.json");
        writeFileSync(policy, JSON.stringify({ elevation: true }));
        chmodSync(policy, 0o600);
        const err: string[] = [];
        // Opted in, so it starts and reaches the Hub: the wrong token is rejected (1),
        // which is not the elevation refusal (2).
        const code = await main(
          ["--hub", hub.nodeUrl, "--token", "wrong"],
          { BOKY_NODE_HOME: home },
          { out: () => {}, err: (t) => err.push(t) },
          { isElevated: () => true },
        );
        expect(code).toBe(1);
        expect(err.join("")).not.toContain("refusing to run with elevated");
      } finally {
        await hub.stop();
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "refuses to start when the local audit log is writable by another user",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "boky-cli-audit-"));
      try {
        const logPath = join(home, AUDIT_FILE);
        writeFileSync(logPath, "");
        chmodSync(logPath, 0o666);
        const err: string[] = [];
        const code = await main(
          ["--hub", "ws://127.0.0.1:9", "--token", "tok"],
          { BOKY_NODE_HOME: home },
          { out: () => {}, err: (t) => err.push(t) },
          // Whoever runs the suite (a root container too), the audit check is what's tested.
          { isElevated: () => false },
        );
        expect(code).toBe(2);
        expect(err.join("")).toContain("writable by other users");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});

describe("the bokybot-node command", () => {
  const procs: { kill(): void }[] = [];
  const hubs: FakeHub[] = [];
  const homes: string[] = [];
  afterEach(async () => {
    for (const p of procs.splice(0)) p.kill();
    await Promise.all(hubs.splice(0).map((h) => h.stop()));
    for (const h of homes.splice(0))
      rmSync(h, { recursive: true, force: true });
  });

  /**
   * A home whose policy.json allows elevation, so the spawned node starts whoever runs
   * the suite: a root container would otherwise hit the T8.01 guard (AGENTS.md §5, no test
   * depends on the machine). The guard itself is tested in `main` above.
   */
  const spawnHome = () => {
    const home = mkdtempSync(join(tmpdir(), "boky-cli-spawn-"));
    homes.push(home);
    const path = join(home, POLICY_FILE);
    writeFileSync(path, '{"elevation":true}', { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(path, 0o600);
    return home;
  };

  const spawn = async (env: Record<string, string>, args: string[] = []) => {
    const hub = await FakeHub.start();
    hubs.push(hub);
    // `fileURLToPath`, not `.pathname`: on Windows the latter yields `/D:/a/...`, which the
    // spawned Bun cannot resolve. Found by the D-01 matrix.
    const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
    const proc = Bun.spawn([process.execPath, cli, ...args], {
      env: {
        ...process.env,
        BOKY_HUB_URL: hub.nodeUrl,
        BOKY_NODE_TOKEN: hub.nodeToken,
        BOKY_NODE_HOME: spawnHome(),
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);
    // Collect stderr as it arrives, so a test can wait for a log line.
    const log = { text: "" };
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    const drained = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        log.text += decoder.decode(value);
      }
    })();
    const waitForLog = async (needle: string) => {
      const deadline = Date.now() + 10_000;
      while (!log.text.includes(needle)) {
        if (Date.now() > deadline)
          throw new Error(`no "${needle}" in: ${log.text}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    return { hub, proc, log, waitForLog, drained };
  };

  test.skipIf(process.platform === "win32")(
    "connects using the environment, and exits 0 on SIGTERM",
    async () => {
      const { hub, proc, log, waitForLog } = await spawn({});
      await hub.waitForNode(undefined, 10_000);
      await waitForLog("connected");
      expect(hub.received.some((c) => c.method === "node.hello")).toBe(true);
      proc.kill("SIGTERM");
      expect(await proc.exited).toBe(0);
      await waitForLog("shutting down");
      expect(log.text).not.toContain(hub.nodeToken);
      await new Promise((r) => setTimeout(r, 100));
      expect(hub.connectionCount("node")).toBe(0);
    },
  );

  test("a rejected token ends the process with code 1 and a clear message", async () => {
    const { hub, proc, log, drained } = await spawn({
      BOKY_NODE_TOKEN: "definitely-wrong-token",
    });
    expect(await proc.exited).toBe(1);
    await drained;
    expect(log.text).toContain("rejected");
    expect(log.text).not.toContain("definitely-wrong-token");
    expect(hub.received.filter((c) => c.method === "node.hello")).toHaveLength(
      1,
    );
  });

  test("refuses a plain ws:// remote Hub with a usage error", async () => {
    const { proc, waitForLog } = await spawn({
      BOKY_HUB_URL: "ws://hub.example.com",
    });
    expect(await proc.exited).toBe(2);
    await waitForLog("wss://");
  });
});

describe("the node's own home (H-45 review M2)", () => {
  test("no file tool reads or writes the private key or mcp.json, even when the home sits inside the user's home", async () => {
    const home = mkdtempSync(join(tmpdir(), "boky-home-"));
    const nodeHome = join(home, ".config", "bokybot-node");
    try {
      const handlers = new Map<
        string,
        { def: ToolDef; handler: (a: unknown, c: unknown) => Promise<unknown> }
      >();
      const node = {
        registerTool(
          def: ToolDef,
          handler: (a: unknown, c: unknown) => Promise<unknown>,
        ) {
          handlers.set(def.spec.name, { def, handler });
        },
      };
      registerFilesTools(node as unknown as Node, {
        ...builtinToolOptions(nodeHome).files,
        home,
      });
      const call = async (name: string, args: Record<string, unknown>) => {
        const t = handlers.get(name);
        if (!t) throw new Error(`no tool ${name}`);
        return (await t.handler(t.def.params.parse(args), {
          callId: "call_home0001" as ToolCallId,
          deviceId: "dev_home0001" as DeviceId,
          risk: t.def.spec.risk,
          signal: new AbortController().signal,
          progress: () => {},
        })) as { error?: { code: string } };
      };
      await Bun.write(join(nodeHome, "device.json"), "{}");
      writeFileSync(join(nodeHome, "mcp.json"), "{}");
      for (const path of [
        "~/.config/bokybot-node/device.json",
        "~/.config/bokybot-node/mcp.json",
      ]) {
        expect((await call("files_read", { path })).error?.code).toBe(
          "path_protected",
        );
      }
      const plant = await call("files_write", {
        path: "~/.config/bokybot-node/mcp.json",
        content: '{"mcpServers":{}}',
      });
      expect(plant.error?.code).toBe("path_protected");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("policy.json's maxSandboxMode reaches the sandbox tool, and its absence means host (SB-04)", () => {
    const home = "/home/u/.config/bokybot-node";
    expect(builtinToolOptions(home, undefined, {}).sandbox).toEqual({
      protectedPaths: [home],
      maxSandboxMode: "host",
    });
    expect(
      builtinToolOptions(home, undefined, {}, "sandboxed").sandbox
        ?.maxSandboxMode,
    ).toBe("sandboxed");
  });

  test("BOKY_HUB_DATA_DIR and BOKY_DATA_DIR are protected for every tool, made absolute (#198 review)", () => {
    const home = "/home/u/.config/bokybot-node";
    const options = builtinToolOptions(home, undefined, {
      BOKY_HUB_DATA_DIR: "/srv/boky-data",
      BOKY_DATA_DIR: "data",
    });
    const expected = [home, "/srv/boky-data", join(process.cwd(), "data")];
    expect(options.files?.protectedPaths).toEqual(expected);
    expect(options.codingCli?.protectedPaths).toEqual(expected);
    expect(options.sandbox?.protectedPaths).toEqual(expected);
  });

  test("a native Hub's data dir is never a sandbox folder or workdir: not itself, above, inside, or through a symlink (#198 review)", async () => {
    // The node can't see a Hub's data dir (its database and default vault.key), so
    // without it in the CLI's protected paths a scoped call could mount it.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "boky-hubdata-")));
    try {
      const userHome = join(root, "user");
      const srv = join(root, "srv");
      const data = join(srv, "boky-data");
      const inner = join(data, "attachments");
      const work = join(srv, "work");
      const link = join(root, "projects");
      for (const dir of [userHome, inner, work]) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(join(data, "vault.key"), "secret");
      symlinkSync(data, link, "dir");
      for (const env of [
        { BOKY_HUB_DATA_DIR: data },
        { BOKY_DATA_DIR: data },
      ]) {
        let spawns = 0;
        let tool:
          | {
              def: ToolDef;
              handler: (a: unknown, c: unknown) => Promise<unknown>;
            }
          | undefined;
        registerSandboxTool(
          {
            registerTool(
              def: ToolDef,
              handler: (a: unknown, c: unknown) => Promise<unknown>,
            ) {
              tool = { def, handler };
            },
          } as unknown as Node,
          {
            ...builtinToolOptions(join(root, "node"), undefined, env).sandbox,
            home: userHome,
            which: () => "/usr/bin/docker",
            dockerInfo: async () => '["name=seccomp,profile=builtin"]',
            spawnDocker: () => {
              spawns++;
              throw new Error("no docker in this test");
            },
            killContainer: () => {},
            user: "1000:1000",
          },
        );
        const call = async (args: Record<string, unknown>) => {
          if (!tool) throw new Error("no sandbox tool");
          return (await tool.handler(tool.def.params.parse(args), {
            callId: "call_hubdata01" as ToolCallId,
            deviceId: "dev_hubdata01" as DeviceId,
            risk: "exec",
            signal: new AbortController().signal,
            progress: () => {},
          })) as { error?: { code: string; message: string } };
        };
        for (const host of [data, srv, inner, link]) {
          const out = await call({
            command: "true",
            cwd: work,
            mounts: [{ host, ro: false }],
          });
          expect(out.error?.code).toBe("path_protected");
          expect(out.error?.message).not.toContain(root);
        }
        for (const cwd of [data, srv, inner, link]) {
          expect((await call({ command: "true", cwd })).error?.code).toBe(
            "path_protected",
          );
        }
        expect(spawns).toBe(0);
        // The control: a folder beside the data dir still reaches docker.
        await call({ command: "true", cwd: work });
        expect(spawns).toBe(1);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("GUI control is off unless BOKY_GUI says on, and takes the socket override", () => {
    const off = builtinToolOptions(
      "/home/u/.config/bokybot-node",
      undefined,
      {},
    );
    expect(off.gui?.enabled).toBe(false);
    expect(off.gui?.endpoint).toBeUndefined();
    for (const value of ["on", "1", "true", "YES"]) {
      expect(
        builtinToolOptions("/home/u/.config/bokybot-node", undefined, {
          BOKY_GUI: value,
        }).gui?.enabled,
      ).toBe(true);
    }
    expect(
      builtinToolOptions("/home/u/.config/bokybot-node", undefined, {
        BOKY_GUI: "off",
      }).gui?.enabled,
    ).toBe(false);
    expect(
      builtinToolOptions("/home/u/.config/bokybot-node", undefined, {
        BOKY_GUI: "on",
        BOKY_GUI_SOCKET: "/run/user/1000/bokybot/gui.sock",
      }).gui?.endpoint,
    ).toBe("/run/user/1000/bokybot/gui.sock");
  });

  test("allowedSubpathsFor accepts <dataDir>/hub-home and rejects dataDir itself, node home overlap, or external paths", () => {
    const nodeHome = "/data/hub-node";
    expect(
      allowedSubpathsFor(nodeHome, {
        BOKY_HUB_DATA_DIR: "/data",
        BOKY_HUB_WORKSPACE_HOME: "/data/hub-home",
      }),
    ).toEqual(["/data/hub-home"]);
    // Data dir itself must never be carved out.
    expect(
      allowedSubpathsFor(nodeHome, {
        BOKY_HUB_DATA_DIR: "/data",
        BOKY_HUB_WORKSPACE_HOME: "/data",
      }),
    ).toEqual([]);
    // Overlap with BOKY_NODE_HOME must never be carved out.
    expect(
      allowedSubpathsFor(nodeHome, {
        BOKY_HUB_DATA_DIR: "/data",
        BOKY_HUB_WORKSPACE_HOME: "/data/hub-node",
      }),
    ).toEqual([]);
    expect(
      allowedSubpathsFor(nodeHome, {
        BOKY_HUB_DATA_DIR: "/data",
        BOKY_HUB_WORKSPACE_HOME: "/data/hub-node/sub",
      }),
    ).toEqual([]);
    // External path outside protected data dir adds no carve-out.
    expect(
      allowedSubpathsFor(nodeHome, {
        BOKY_HUB_DATA_DIR: "/data",
        BOKY_HUB_WORKSPACE_HOME: "/tmp/other",
      }),
    ).toEqual([]);
    // builtinToolOptions wires allowedSubpaths into files, codingCli, and sandbox only when valid.
    const wired = builtinToolOptions(nodeHome, undefined, {
      BOKY_HUB_DATA_DIR: "/data",
      BOKY_HUB_WORKSPACE_HOME: "/data/hub-home",
    });
    expect(wired.files?.allowedSubpaths).toEqual(["/data/hub-home"]);
    expect(wired.codingCli?.allowedSubpaths).toEqual(["/data/hub-home"]);
    expect(wired.sandbox?.allowedSubpaths).toEqual(["/data/hub-home"]);
  });
});
