/**
 * SEC-10: the M1 hardening items, each proved by an automated test.
 *
 * Most of these behaviours already have unit tests next to the code. This file pins the
 * security-relevant consequence of each one, from the outside, so a regression in the
 * owning package fails the security suite too:
 *
 * - Item 1 (INV-01 bind): `packages/hub/src/config.test.ts` ("config: loopback by default").
 * - Item 2 (constant-time token): `packages/hub/src/config.test.ts` ("constantTimeEqual").
 * - Item 3 (Origin): `packages/hub/src/server.test.ts` ("lookalike and malformed origins").
 * - Item 4 (ws:// refusal): `packages/node/src/url.test.ts`.
 * - Item 5 (timeouts, output cap): `packages/hub/src/nodes/router.test.ts` ("timeouts and
 *   cancel") and `packages/node/src/shell/shell.test.ts` ("a huge output keeps its head and
 *   tail"). The Hub's `maxTimeoutMs` clamp has no direct test; see the report.
 * - Item 6 (no shell-string building): `packages/node/src/shell/shell.test.ts`, the N-02 spec.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  constantTimeEqual,
  createTokenAuthenticator,
  DEFAULT_HOST,
  type HubServer,
  isLoopbackHost,
  loadConfig,
  startHub,
} from "@bokybot/hub";
import { startTestHub, TEST_TOKEN, TestSocket } from "@bokybot/hub/testing";
import {
  HubUrlError,
  type Node,
  registerShellTool,
  resolveHubUrl,
  shellCommand,
  shellTool,
  type ToolHandler,
  type ToolOutput,
} from "@bokybot/node";
import { DeviceId, type ToolCallId } from "@bokybot/protocol";

// ── Item 1: the Hub binds loopback by default ──────────────────────────────────

describe("item 1: the Hub's bind address", () => {
  test("a fresh config binds loopback, so nothing off this machine can reach the port", () => {
    const config = loadConfig({});
    expect(config.host).toBe(DEFAULT_HOST);
    expect(isLoopbackHost(config.host)).toBe(true);
  });

  test.each(["0.0.0.0", "::", "192.168.1.20"])(
    "BOKY_HOST=%s without the TLS acknowledgement is refused as a ConfigError",
    (host) => {
      const attempt = () => loadConfig({ BOKY_HOST: host });
      expect(attempt).toThrow(ConfigError);
      // The message names the variable that would unlock it, never the host value.
      expect(attempt).toThrow(/BOKY_TLS_TERMINATED_UPSTREAM/);
    },
  );

  test("the same bind is accepted once the TLS acknowledgement is given", () => {
    const config = loadConfig({
      BOKY_HOST: "0.0.0.0",
      BOKY_TLS_TERMINATED_UPSTREAM: "1",
    });
    expect(config.host).toBe("0.0.0.0");
    expect(config.tlsTerminatedUpstream).toBe(true);
  });

  test("startHub refuses a remote bind built in code, with no environment involved", async () => {
    await expect(
      startHub({ ...loadConfig({}), host: "0.0.0.0" }),
    ).rejects.toBeInstanceOf(ConfigError);
  });
});

// ── Item 2: constant-time token comparison ─────────────────────────────────────

describe("item 2: the bootstrap token comparison", () => {
  const ctx = { nonce: "n".repeat(32), remoteAddress: "127.0.0.1" };

  test("a token of a different length is refused, and so is a same-length one that differs only in the last character", async () => {
    const auth = createTokenAuthenticator({ token: TEST_TOKEN });
    const lastChar = TEST_TOKEN.at(-1) === "x" ? "y" : "x";
    const sameLengthLastCharDiffers = TEST_TOKEN.slice(0, -1) + lastChar;
    const longer = `${TEST_TOKEN}0`;
    const shorter = TEST_TOKEN.slice(0, -1);

    expect(sameLengthLastCharDiffers).toHaveLength(TEST_TOKEN.length);
    for (const given of [longer, shorter, sameLengthLastCharDiffers]) {
      expect(await auth.authenticate("client", given, ctx)).toBeNull();
    }
    expect(await auth.authenticate("client", TEST_TOKEN, ctx)).not.toBeNull();
  });

  test("the comparison is over SHA-256 digests with timingSafeEqual, so unequal lengths never short-circuit", () => {
    // Both inputs are hashed to 32 bytes first, so the comparison never returns early on a
    // length mismatch (config.ts / auth.ts: constantTimeEqual). This asserts the value
    // semantics; the timing property is by construction.
    expect(constantTimeEqual(TEST_TOKEN, TEST_TOKEN)).toBe(true);
    expect(constantTimeEqual(TEST_TOKEN, TEST_TOKEN.slice(0, -1))).toBe(false);
    expect(constantTimeEqual(TEST_TOKEN, `${TEST_TOKEN}0`)).toBe(false);
  });
});

// ── Item 3: the WebSocket Origin check ─────────────────────────────────────────

describe("item 3: browsers can only open a socket from an allowed origin", () => {
  const running: HubServer[] = [];
  afterEach(async () => {
    for (const hub of running.splice(0)) await hub.stop();
  });

  /** True if the upgrade succeeds; false if the Hub refuses it. */
  const connects = (url: string, origin: string): Promise<boolean> =>
    TestSocket.connect(url, { origin }).then(
      (socket) => {
        socket.close();
        return true;
      },
      () => false,
    );

  test("the configured origin connects, while a foreign origin, null and a lookalike are refused", async () => {
    const hub = await startTestHub({
      allowedOrigins: ["https://hub.example.com"],
    });
    running.push(hub);
    const url = `ws://127.0.0.1:${hub.port}/ws/client`;

    expect(await connects(url, "https://hub.example.com")).toBe(true);
    expect(await connects(url, "https://evil.example")).toBe(false);
    expect(await connects(url, "null")).toBe(false);
    expect(await connects(url, "http://127.0.0.1.evil.com")).toBe(false);
  });

  test("the Hub's own loopback origin connects by default, and its lookalike does not", async () => {
    const hub = await startTestHub({});
    running.push(hub);
    const url = `ws://127.0.0.1:${hub.port}/ws/node`;

    expect(await connects(url, `http://127.0.0.1:${hub.port}`)).toBe(true);
    expect(await connects(url, "http://127.0.0.1.evil.com")).toBe(false);
  });
});

// ── Item 4: nodes refuse plain ws:// to a remote Hub ───────────────────────────

describe("item 4: a node will not send its token in the clear to a remote Hub", () => {
  test.each([
    "ws://example.com",
    "WS://example.com",
    "ws://localhost.evil.com",
    "ws://127.0.0.1.nip.io",
    "ws://user@example.com",
  ])("%s is refused", (address) => {
    expect(() => resolveHubUrl(address)).toThrow(HubUrlError);
  });

  test.each([
    "ws://127.0.0.1",
    "ws://localhost",
    "ws://[::1]",
    "wss://example.com",
  ])("%s is allowed", (address) => {
    expect(() => resolveHubUrl(address)).not.toThrow();
  });

  test("a refused address's error never echoes the address, in case it carried a secret", () => {
    const secret = "ws://user:hunter2@example.com";
    try {
      resolveHubUrl(secret);
      throw new Error("expected a refusal");
    } catch (err) {
      expect(err).toBeInstanceOf(HubUrlError);
      expect((err as Error).message).not.toContain("hunter2");
    }
  });
});

// ── Item 6: no shell-string concatenation ──────────────────────────────────────

const POSIX = process.platform !== "win32";

describe("item 6: the shell tool hands the command to the shell as data", () => {
  let home: string;
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
  });

  /** The shell tool registered on a stand-in node, called as the node calls it. */
  function shellHandler(): ToolHandler<unknown> {
    let handler: ToolHandler<unknown> | undefined;
    const node = {
      registerTool(_def: unknown, h: ToolHandler<unknown>) {
        handler = h;
      },
    };
    registerShellTool(node as unknown as Node, {
      home,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", SHELL: "/bin/sh" },
    });
    if (!handler) throw new Error("shell tool was not registered");
    return handler;
  }

  async function run(args: Record<string, unknown>): Promise<ToolOutput> {
    const handler = shellHandler();
    return handler(shellTool.params.parse(args), {
      callId: "call_sec10shell01" as ToolCallId,
      deviceId: DeviceId.parse("dev_sec10shell0001"),
      risk: "exec",
      signal: new AbortController().signal,
      progress: () => {},
      registerSecret: () => {},
      registerDigits: () => {},
    });
  }

  test("the command is one argument after -c, never a string built with cwd or env", () => {
    const command = "echo safe; echo pwned";
    const result = shellCommand(
      command,
      "sh",
      "linux",
      { SHELL: "/bin/sh" },
      () => "/bin/sh",
    );
    expect(result).toMatchObject({ args: ["-c", command] });
  });

  test.skipIf(!POSIX)(
    "a command with `; echo pwned` runs as one script: the output is exactly what that script prints",
    async () => {
      home = mkdtempSync(join(tmpdir(), "boky-sec10-"));
      const out = await run({ command: "echo safe; echo pwned" });
      expect(out).toMatchObject({ status: "ok", exitCode: 0 });
      expect(out.output).toBe("safe\npwned\n");
    },
  );

  test.skipIf(!POSIX)(
    "a cwd containing $(touch x) is taken literally: no command substitution runs, and a missing directory is refused",
    async () => {
      home = mkdtempSync(join(tmpdir(), "boky-sec10-"));
      // Case 1: the directory really exists under that literal name; it is used as-is.
      const literal = "$(touch x)";
      mkdirSync(join(home, literal));
      const ok = await run({ command: "echo ran", cwd: literal });
      expect(ok).toMatchObject({ status: "ok", output: "ran\n" });
      expect(existsSync(join(home, literal, "x"))).toBe(false);
      expect(existsSync(join(home, "x"))).toBe(false);

      // Case 2: the directory does not exist. The call is refused, and the substitution
      // still does not run.
      const missing = await run({ command: "echo ran", cwd: "$(touch y)" });
      expect(missing.status).toBe("error");
      expect(existsSync(join(home, "y"))).toBe(false);
      expect(existsSync(join(home, "$(touch y)"))).toBe(false);
    },
  );
});
