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
import { resolveSandboxMode, sandboxDispatch } from "./sandbox.ts";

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
  test("a sandboxed or scoped bot keeps its mode, whatever the ceiling allows", () => {
    for (const mode of ["sandboxed", "scoped"] as const) {
      for (const ceiling of [
        undefined,
        "sandboxed",
        "scoped",
        "host",
      ] as const) {
        const capped =
          mode === "sandboxed" || ceiling === "sandboxed"
            ? "sandboxed"
            : "scoped";
        // Only a ceiling that takes something away is a demotion (SB-03b).
        const demoted = mode === "scoped" && ceiling === "sandboxed";
        expect(
          resolveSandboxMode({
            bot: bot(mode),
            userId: alice,
            deviceOwnerId: alice,
            ceiling,
          }),
        ).toEqual(
          demoted
            ? { mode: capped, demoted: true, reason: "node_ceiling" }
            : { mode: capped, demoted: false },
        );
      }
    }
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

  test("a host bot is demoted when the run's user does not own the device", () => {
    expect(
      resolveSandboxMode({
        bot: bot("host"),
        userId: alice,
        // Someone else's device, shared with the run's user.
        deviceOwnerId: bob,
      }),
    ).toEqual({ mode: "sandboxed", demoted: true, reason: "not_device_owner" });
    // No device at all, or one access ACLs will refuse.
    expect(
      resolveSandboxMode({
        bot: bot("host"),
        userId: alice,
        deviceOwnerId: null,
      }),
    ).toEqual({ mode: "sandboxed", demoted: true, reason: "not_device_owner" });
  });

  test("a shared or a member-run host bot is never host (T4.24)", () => {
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

  test("the node's ceiling is never exceeded (OQ-09): a host run is capped and demoted", () => {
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
});
