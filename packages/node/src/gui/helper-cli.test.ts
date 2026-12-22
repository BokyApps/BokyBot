/**
 * N-20: the helper's entry point — the command a user runs in their own desktop
 * session, so the node has something to ask for the screen.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, socketPath } from "./helper-cli.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The helper's own words, so a test never writes to the terminal. */
function io() {
  const lines: string[] = [];
  return {
    out: (text: string) => lines.push(text),
    err: (text: string) => lines.push(text),
    text: () => lines.join(""),
  };
}

/** A directory for the helper's socket, removed after the test. */
function socketDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "n20-helper-cli-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("N-20 the helper's entry point", () => {
  test("it prints how to use it and stops", async () => {
    const out = io();
    expect(await main(["--help"], { env: {}, io: out })).toBe(0);
    expect(out.text()).toContain("bokybot-gui-helper");
  });

  test("a session with no screen to drive is refused, not started", async () => {
    const out = io();
    expect(await main([], { env: {}, io: out })).toBe(2);
    expect(out.text()).toContain("no display session");
  });

  test("Windows refuses a foreign-owned or non-local named pipe (SEC-40)", async () => {
    const out = io();
    expect(
      await main(["--socket", "\\\\evil\\pipe\\bokybot-gui-alice"], {
        env: {},
        io: out,
        platform: "win32",
      }),
    ).toBe(2);
    expect(out.text()).toContain("local named pipe");

    const outOther = io();
    expect(
      await main(["--socket", "\\\\.\\pipe\\bokybot-gui-alice"], {
        env: {},
        io: outOther,
        platform: "win32",
        win32PipeOps: { inspectPipe: () => "other" },
      }),
    ).toBe(2);
    expect(outOther.text()).toContain("another user");

    const outSelf = io();
    expect(
      await main(["--socket", "\\\\.\\pipe\\bokybot-gui-alice"], {
        env: {},
        io: outSelf,
        platform: "win32",
        win32PipeOps: { inspectPipe: () => "self" },
      }),
    ).toBe(2);
    expect(outSelf.text()).toContain("already listening");

    const outErr = io();
    expect(
      await main(["--socket", "\\\\.\\pipe\\bokybot-gui-alice"], {
        env: {},
        io: outErr,
        platform: "win32",
        win32PipeOps: { inspectPipe: () => "error" },
      }),
    ).toBe(2);
    expect(outErr.text()).toContain("unable to verify");
  });

  test("backendFor selects Win32Backend on win32 and DarwinBackend on darwin", async () => {
    const { backendFor } = await import("./helper-cli.ts");
    const { Win32Backend } = await import("./win32-backend.ts");
    const { DarwinBackend } = await import("./darwin-backend.ts");
    expect(backendFor({}, undefined, "win32")).toBeInstanceOf(Win32Backend);
    expect(backendFor({}, undefined, "darwin")).toBeInstanceOf(DarwinBackend);
  });

  test("the socket it listens on belongs to this user alone", async () => {
    const dir = socketDir();
    const socket = join(dir, "gui.sock");
    const out = io();
    const code = await main(["--socket", socket], {
      env: { DISPLAY: ":0" },
      io: out,
      platform: "linux",
      waitFor: async (stop) => {
        // What the node checks before every call (helper.ts's `checkGuiEndpoint`).
        expect(statSync(socket).mode & 0o777).toBe(0o600);
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        stop();
      },
    });
    expect(code).toBe(0);
    expect(out.text()).toContain(socket);
  });

  test("a path that is not a socket is refused", async () => {
    const dir = socketDir();
    const socket = join(dir, "gui.sock");
    writeFileSync(socket, "not a socket");
    const out = io();
    expect(
      await main(["--socket", socket], {
        env: { DISPLAY: ":0" },
        io: out,
        platform: "linux",
      }),
    ).toBe(2);
    expect(out.text()).toContain("not a socket");
  });

  test("a socket that belongs to another user is left alone", async () => {
    const dir = socketDir();
    const socket = join(dir, "gui.sock");
    // A socket this user owns, but the helper thinks it belongs to someone else.
    const server = Bun.listen({ unix: socket, socket: { data() {} } });
    try {
      const out = io();
      expect(
        await main(["--socket", socket], {
          env: { DISPLAY: ":0" },
          io: out,
          platform: "linux",
          uid: (process.getuid?.() ?? 1000) + 1,
        }),
      ).toBe(2);
      expect(out.text()).toContain("another user");
    } finally {
      server.stop(true);
    }
  });

  test("where it listens: the flag, then the environment, then the default", () => {
    expect(
      socketPath(
        ["--socket", "/tmp/flag.sock"],
        { BOKY_GUI_SOCKET: "/tmp/env.sock" },
        "linux",
      ),
    ).toBe("/tmp/flag.sock");
    expect(socketPath([], { BOKY_GUI_SOCKET: "/tmp/env.sock" }, "linux")).toBe(
      "/tmp/env.sock",
    );
    expect(socketPath([], { XDG_RUNTIME_DIR: "/run/user/1000" }, "linux")).toBe(
      "/run/user/1000/bokybot/gui.sock",
    );
  });
});
