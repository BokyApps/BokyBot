/**
 * Unit tests for SB-03's `resolveSandboxMode` (INV-26): the effective mode is the narrowest
 * of the bot's setting, the node's ceiling, sharing, ownership and model trust, and `host`
 * survives only when the run's user owns both the bot and the device; and `sandboxDispatch`,
 * what a confined call is sent as. The loop-level side is
 * tested against the auditor in `tests/security/sandbox-modes.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { sandboxTool } from "@bokybot/node";
import type { Bot, BotId, DeviceId } from "@bokybot/protocol";
import { newId, type UserId, validateArgs } from "@bokybot/protocol";
import type { SandboxMode } from "./sandbox.ts";
import {
  checkConfinedFileCall,
  effectiveScopedRoots,
  insideFolder,
  isNoSandboxEngine,
  resolveSandboxMode,
  sandboxDispatch,
  sandboxUnavailableError,
} from "./sandbox.ts";

const alice = newId("user") as UserId;
const bob = newId("user") as UserId;

function bot(
  mode: SandboxMode,
  opts: { userId?: UserId; visibility?: "personal" | "shared" } = {},
): Pick<Bot, "sandbox" | "visibility" | "userId"> {
  return {
    sandbox:
      mode === "scoped"
        ? {
            mode: "scoped",
            paths: [
              { device: newId("device"), path: "/srv/projects", ro: true },
            ],
          }
        : { mode },
    userId: opts.userId ?? alice,
    visibility: opts.visibility ?? "personal",
  };
}

describe("resolveSandboxMode (SB-03, INV-26)", () => {
  test("a sandboxed or scoped bot keeps its mode unless a narrower ceiling demotes it", () => {
    expect(
      resolveSandboxMode({
        bot: bot("sandboxed"),
        userId: alice,
        deviceOwnerId: alice,
      }),
    ).toEqual({ mode: "sandboxed", demoted: false });
    expect(
      resolveSandboxMode({
        bot: bot("sandboxed"),
        userId: alice,
        deviceOwnerId: alice,
        ceiling: "host",
      }),
    ).toEqual({ mode: "sandboxed", demoted: false });
    expect(
      resolveSandboxMode({
        bot: bot("scoped"),
        userId: alice,
        deviceOwnerId: alice,
        ceiling: "scoped",
      }),
    ).toEqual({ mode: "scoped", demoted: false });
    expect(
      resolveSandboxMode({
        bot: bot("scoped"),
        userId: alice,
        deviceOwnerId: alice,
        ceiling: "host",
      }),
    ).toEqual({ mode: "scoped", demoted: false });
    expect(
      resolveSandboxMode({
        bot: bot("scoped"),
        userId: alice,
        deviceOwnerId: alice,
        ceiling: "sandboxed",
      }),
    ).toEqual({ mode: "sandboxed", demoted: true, reason: "node_ceiling" });
  });

  test("a host bot the owner runs on her own device stays host", () => {
    expect(
      resolveSandboxMode({
        bot: bot("host"),
        userId: alice,
        deviceOwnerId: alice,
      }),
    ).toEqual({ mode: "host", demoted: false });
  });

  test("a host bot on another user's or null device is demoted to sandboxed", () => {
    expect(
      resolveSandboxMode({
        bot: bot("host"),
        userId: alice,
        deviceOwnerId: bob,
      }),
    ).toEqual({
      mode: "sandboxed",
      demoted: true,
      reason: "not_device_owner",
    });
    expect(
      resolveSandboxMode({
        bot: bot("host"),
        userId: alice,
        deviceOwnerId: null,
      }),
    ).toEqual({
      mode: "sandboxed",
      demoted: true,
      reason: "not_device_owner",
    });
  });

  test("shared and member host bots are demoted to sandboxed", () => {
    expect(
      resolveSandboxMode({
        bot: bot("host", { visibility: "shared" }),
        userId: alice,
        deviceOwnerId: alice,
      }),
    ).toEqual({ mode: "sandboxed", demoted: true, reason: "shared_bot" });
    expect(
      resolveSandboxMode({
        bot: bot("host", { userId: bob }),
        userId: alice,
        deviceOwnerId: alice,
      }),
    ).toEqual({ mode: "sandboxed", demoted: true, reason: "not_bot_owner" });
  });

  test("node sandbox ceilings demote host and scoped bots", () => {
    expect(
      resolveSandboxMode({
        bot: bot("host"),
        userId: alice,
        deviceOwnerId: alice,
        ceiling: "scoped",
      }),
    ).toEqual({ mode: "scoped", demoted: true, reason: "node_ceiling" });
    expect(
      resolveSandboxMode({
        bot: bot("host"),
        userId: alice,
        deviceOwnerId: alice,
        ceiling: "sandboxed",
      }),
    ).toEqual({ mode: "sandboxed", demoted: true, reason: "node_ceiling" });
    expect(
      resolveSandboxMode({
        bot: bot("scoped"),
        userId: alice,
        deviceOwnerId: alice,
        ceiling: "sandboxed",
      }),
    ).toEqual({ mode: "sandboxed", demoted: true, reason: "node_ceiling" });
  });
});

describe("Hub-side confined file validation and prefix/traversal hardening", () => {
  test("insideFolder rejects prefix collisions and lexical .. traversal", () => {
    expect(
      insideFolder("/home/sarel/obsidian-vault", "/home/sarel/obsidian-vault"),
    ).toBe(true);
    expect(
      insideFolder(
        "/home/sarel/obsidian-vault",
        "/home/sarel/obsidian-vault/notes/a.md",
      ),
    ).toBe(true);
    expect(
      insideFolder(
        "/home/sarel/obsidian-vault",
        "/home/sarel/obsidian-vault-backups",
      ),
    ).toBe(false);
    expect(
      insideFolder(
        "/home/sarel/obsidian-vault",
        "/home/sarel/obsidian-vault/../obsidian-vault-backups/a.md",
      ),
    ).toBe(false);
  });

  test("checkConfinedFileCall blocks absolute paths for sandboxed bots, prefix collisions, traversal, ro writes, and escaping globs", () => {
    expect(
      checkConfinedFileCall({
        tool: "files_list",
        args: { path: "/" },
        mode: "sandboxed",
        roots: [],
      })?.code,
    ).toBe("path_outside_sandbox");
    expect(
      checkConfinedFileCall({
        tool: "files_list",
        args: { path: "/home/sarel" },
        mode: "sandboxed",
        roots: [],
      })?.code,
    ).toBe("path_outside_sandbox");
    expect(
      checkConfinedFileCall({
        tool: "files_list",
        args: { path: "~/../obsidian-vault" },
        mode: "sandboxed",
        roots: [],
      })?.code,
    ).toBe("path_outside_sandbox");
    expect(
      checkConfinedFileCall({
        tool: "files_list",
        args: { path: "~" },
        mode: "sandboxed",
        roots: [],
      }),
    ).toBeNull();

    const vaultRoots = [
      { path: "/home/sarel/obsidian-vault", ro: false },
      { path: "/home/sarel/obsidian-vault/archive", ro: true },
    ];
    expect(
      checkConfinedFileCall({
        tool: "files_read",
        args: { path: "/home/sarel/obsidian-vault/note.md" },
        mode: "scoped",
        roots: vaultRoots,
      }),
    ).toBeNull();
    expect(
      checkConfinedFileCall({
        tool: "files_list",
        args: { path: "/home/sarel/obsidian-vault-backups" },
        mode: "scoped",
        roots: vaultRoots,
      })?.code,
    ).toBe("path_outside_sandbox");
    expect(
      checkConfinedFileCall({
        tool: "files_write",
        args: { path: "/home/sarel/obsidian-vault/archive/x.md", content: "x" },
        mode: "scoped",
        roots: vaultRoots,
      })?.code,
    ).toBe("path_read_only");
    expect(
      checkConfinedFileCall({
        tool: "files_glob",
        args: { path: "/home/sarel/obsidian-vault", pattern: "../**/*" },
        mode: "scoped",
        roots: vaultRoots,
      })?.code,
    ).toBe("path_outside_sandbox");
    expect(
      checkConfinedFileCall({
        tool: "files_grep",
        args: {
          path: "/home/sarel/obsidian-vault",
          pattern: "secret",
          glob: "/etc/*",
        },
        mode: "scoped",
        roots: vaultRoots,
      })?.code,
    ).toBe("path_outside_sandbox");
  });

  test("effectiveScopedRoots narrows when live bot drops a folder or turns it read-only", () => {
    const dev = newId("device") as DeviceId;
    const snap = {
      sandbox: {
        mode: "scoped" as const,
        paths: [
          { device: dev, path: "/home/sarel/obsidian-vault", ro: false },
          { device: dev, path: "/home/sarel/notes", ro: false },
        ],
      },
    };
    const live = {
      sandbox: {
        mode: "scoped" as const,
        paths: [
          { device: dev, path: "/home/sarel/obsidian-vault", ro: true },
          { device: dev, path: "/home/sarel/extra", ro: false },
        ],
      },
    };
    expect(effectiveScopedRoots(snap, live, dev)).toEqual([
      { path: "/home/sarel/obsidian-vault", ro: true },
    ]);
  });
});

describe("sandboxDispatch (SB-03)", () => {
  const botId = newId("bot") as BotId;
  const here = newId("device") as DeviceId;
  const elsewhere = newId("device") as DeviceId;
  const scoped: Pick<Bot, "id" | "sandbox"> = {
    id: botId,
    sandbox: {
      mode: "scoped",
      paths: [
        { device: here, path: "/srv/projects", ro: false },
        { device: elsewhere, path: "/srv/other", ro: false },
        { device: here, path: "/srv/docs", ro: true },
      ],
    },
  };

  test("shell becomes the sandbox tool, keeping only what a container can use", () => {
    const sent = sandboxDispatch({
      tool: "shell",
      args: {
        command: "ls",
        cwd: "/home/alice",
        shell: "bash",
        env: { A: "1" },
        timeoutMs: 5000,
      },
      bot: { id: botId, sandbox: { mode: "sandboxed" } },
      mode: "sandboxed",
      deviceId: here,
    });
    // The host cwd and the shell choice are gone: the node puts /work on the scratch folder.
    expect(sent).toEqual({
      tool: "sandbox",
      args: { command: "ls", env: { A: "1" }, timeoutMs: 5000 },
      sandbox: { bot: botId, roots: [] },
    });
    // And the node's own spec accepts them, so the reroute can't send what it would refuse.
    expect(validateArgs(sandboxTool.spec, sent.args).ok).toBe(true);
  });

  test("a scoped run gets its folders on this device only, ro kept", () => {
    expect(
      sandboxDispatch({
        tool: "files_read",
        args: { path: "/srv/projects/a" },
        bot: scoped,
        mode: "scoped",
        deviceId: here,
      }),
    ).toEqual({
      tool: "files_read",
      args: { path: "/srv/projects/a" },
      sandbox: {
        bot: botId,
        roots: [
          { path: "/srv/projects", ro: false },
          { path: "/srv/docs", ro: true },
        ],
      },
    });
  });

  test("a scoped bot capped to sandboxed by the node gets no folders", () => {
    expect(
      sandboxDispatch({
        tool: "files_read",
        args: { path: "/srv/projects/a" },
        bot: scoped,
        mode: "sandboxed",
        deviceId: here,
      }).sandbox,
    ).toEqual({ bot: botId, roots: [] });
  });

  test("mid-run host/scoped transitions preserve the scoped side's roots without widening", () => {
    const hostBot = { id: botId, sandbox: { mode: "host" as const } };
    expect(
      sandboxDispatch({
        tool: "files_read",
        args: { path: "/srv/projects/a" },
        bot: scoped,
        liveBot: hostBot,
        mode: "scoped",
        deviceId: here,
      }).sandbox,
    ).toEqual({
      bot: botId,
      roots: [
        { path: "/srv/projects", ro: false },
        { path: "/srv/docs", ro: true },
      ],
    });
  });
});

describe("sandboxUnavailableError diagnostics", () => {
  test("distinguishes missing engine, unreachable daemon, and unconfirmed seccomp", () => {
    expect(isNoSandboxEngine("docker_unavailable")).toBe(true);
    expect(isNoSandboxEngine("sandbox_daemon_unreachable")).toBe(true);
    expect(isNoSandboxEngine("sandbox_unconfined")).toBe(true);

    const missing = sandboxUnavailableError("docker_unavailable");
    expect(missing.code).toBe("sandbox_unavailable");
    expect(missing.message).toContain("Docker or Podman");
    expect(missing.message).toContain("installed");
    expect(missing.message).toContain("Access setting");

    const unreachable = sandboxUnavailableError("sandbox_daemon_unreachable");
    expect(unreachable.code).toBe("sandbox_unavailable");
    expect(unreachable.message).toContain("not running or not reachable");
    expect(unreachable.message).toContain("Access setting");

    const unconfined = sandboxUnavailableError("sandbox_unconfined");
    expect(unconfined.code).toBe("sandbox_unavailable");
    expect(unconfined.message).toContain("seccomp");
    expect(unconfined.message).toContain("Access setting");
  });
});
