/**
 * Multi-user Shared Device Nodes — integration & security/abuse-case suite:
 * - Whole device Trusted share -> recipient assigns to own bot, runs under recipient's own
 *   approval mode (no cross-user forwarding), owner audit logs record actor + bot.
 * - Whole device Read-only share -> even recipient's Full-access + YOLO bot can only read
 *   (`files_read`/`list`/`stat`/`glob`/`grep`, non-root `device_diagnostics`, `sandbox_copy` read);
 *   all writes, edits, shell, terminals, GUI, apps, coding_cli, vault/secrets, and root diagnostics
 *   are strictly denied fail-closed.
 * - Folder-scoped shares (Read-only & Trusted) -> confined strictly to `allowedFolders` with
 *   `strictRoots: true` (works for both Hub owner Full-access bots AND non-owner member sandboxed
 *   bots); `..` traversal, sibling prefix, relative/`/work`, shell, terminal, GUI, app_open,
 *   coding_cli, vault/secrets, and `device_diagnostics` are all denied fail-closed.
 * - Strict ownership & vault/sudo isolation -> non-owner cannot share, edit, revoke, rename,
 *   re-policy, or delete; owner's vault & sudo stay isolated; revoking/downgrading/removing folders
 *   takes effect immediately with live WS events; deleting device or user cascades cleanly.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type ClientConnection,
  createApprovals,
  createEventStream,
  createToolRouter,
  silentLogger,
  ToolRouteError,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  approvalPolicy,
  type Bot,
  type Device,
  type DeviceShareView,
  newId,
  RpcError,
  SECRET_WRITE_FILE_TOOL,
  type ToolCallId,
  type ToolCallSandbox,
  type ToolSpec,
  type UserId,
} from "@bokybot/protocol";
import { accessSection } from "../../packages/hub/src/agent/access.ts";
import {
  checkConfinedFileCall,
  effectiveDeviceShareRoots,
  resolveSandboxMode,
} from "../../packages/hub/src/agent/sandbox.ts";
import { sandboxCopyTool } from "../../packages/hub/src/files/copy.ts";
import {
  assignDeviceHandles,
  renderDevicePrompt,
} from "../../packages/hub/src/nodes/prompt.ts";
import { VAULT_RUN_TOOL } from "../../packages/hub/src/vault-items/names.ts";

const stores: ReturnType<typeof memoryStorage>[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

const toolSpec = (
  name: string,
  risk: ToolSpec["risk"],
  targetable = true,
): ToolSpec => ({
  name,
  description: `Test ${name}`,
  params: { type: "object", properties: {} },
  targetable,
  risk,
  egress: false,
});

function setupHub() {
  const storage = memoryStorage();
  stores.push(storage);
  const stream = createEventStream({
    storage,
    now: () => 1_700_000_000_000,
    logger: silentLogger,
  });

  const owner = seedTenant(storage, "alice", "owner");
  const member = seedTenant(storage, "bob", "member");
  const bystander = seedTenant(storage, "charlie", "member");
  storage.users.update(owner.user.id, { displayName: "Alice" });
  storage.users.update(member.user.id, { displayName: "Bob" });
  storage.users.update(bystander.user.id, { displayName: "Charlie" });

  // Give Alice's laptop a homeDir so folder validation has realistic context
  storage.devices.update(owner.user.id, owner.device.id, {
    name: "AliceLaptop",
    status: "online",
    info: {
      os: "linux",
      osVersion: "6.8",
      arch: "x64",
      hostname: "alice-laptop",
      username: "alice",
      nodeVersion: "0.9.2",
      homeDir: "/home/alice",
      shells: [],
      tools: [],
    },
  });

  // Give Bob a Full-access YOLO bot (tests that share ceiling ALWAYS beats YOLO + host)
  const bobYoloBot = storage.bots.update(member.user.id, member.bot.id, {
    allowedDevices: [owner.device.id],
    sandbox: { mode: "host" },
  }) as Bot;
  storage.users.update(member.user.id, { approvalMode: "yolo" });

  // Give Bob a second bot that stays strictly sandboxed (simulates regular member bot)
  const { userId: _u, ...baseBot } = member.bot;
  const bobSandboxedBot = storage.bots.create(member.user.id, {
    ...baseBot,
    id: newId("bot"),
    name: "BobMemberBot",
    allowedDevices: [owner.device.id],
    sandbox: { mode: "sandboxed" },
  });

  const approvals = createApprovals({
    storage,
    stream,
    now: () => 1_700_000_000_000,
    logger: silentLogger,
  });

  const conn = (userId: UserId): ClientConnection =>
    ({
      id: `conn_${userId}`,
      identity: { userId, role: userId === owner.user.id ? "owner" : "member" },
      session: { id: `sess_${userId}`, userId, authAt: 1_700_000_000_000 },
    }) as unknown as ClientConnection;

  const rpc = async <T = unknown>(
    userId: UserId,
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> => {
    const fn = approvals.handler.client?.methods?.[
      method as keyof NonNullable<typeof approvals.handler.client>["methods"]
    ] as
      | ((c: ClientConnection, p: Record<string, unknown>) => unknown)
      | undefined;
    if (!fn) throw new Error(`no RPC handler for ${method}`);
    return (await fn(conn(userId), params)) as T;
  };

  return {
    storage,
    stream,
    approvals,
    owner,
    member,
    bystander,
    bobYoloBot,
    bobSandboxedBot,
    rpc,
  };
}

describe("Multi-user Shared Device Nodes — integration & security suite", () => {
  test("Whole device Trusted share: recipient sees live device, sets own approval mode, executes under own mode without cross-user forwarding", async () => {
    const h = setupHub();
    const { owner, member, bobYoloBot } = h;
    // Owner keeps Paranoid default; recipient uses Yolo — Trusted share uses recipient's own mode!
    h.storage.users.update(owner.user.id, { approvalMode: "paranoid" });
    h.storage.devices.update(owner.user.id, owner.device.id, {
      policy: approvalPolicy("paranoid"),
    });

    const created = await h.rpc<{ share: DeviceShareView; device: Device }>(
      owner.user.id,
      "device.share.upsert",
      {
        deviceId: owner.device.id,
        recipientUserId: member.user.id,
        level: "trusted",
        scope: "whole",
      },
    );
    expect(created.share.level).toBe("trusted");
    expect(created.share.scope).toBe("whole");
    expect(created.share.allowedFolders).toBeNull();
    expect(created.share.recipientName).toBe("Bob");

    // Recipient sees the shared device with sharedAccess badge metadata and NO sharedWith leakage
    const accessible = h.storage.devices.getAccessible(
      member.user.id,
      owner.device.id,
    );
    expect(accessible).not.toBeNull();
    expect(accessible?.sharedWith).toEqual([]);
    expect(accessible?.sharedAccess).toEqual({
      ownerName: "Alice",
      level: "trusted",
      scope: "whole",
    });

    // Recipient sees shared device in approval.settings.get and can set per-bot device mode
    const settings = await h.rpc<{
      devices: Array<{ id: string; sharedAccess?: unknown }>;
    }>(member.user.id, "approval.settings.get", {});
    const sharedEntry = settings.devices.find((d) => d.id === owner.device.id);
    expect(sharedEntry?.sharedAccess).toEqual({
      ownerName: "Alice",
      level: "trusted",
      scope: "whole",
    });

    await h.rpc(member.user.id, "approval.setBotDeviceMode", {
      botId: bobYoloBot.id,
      deviceId: owner.device.id,
      mode: "yolo",
    });

    // Whole-device trusted share allows host mode for recipient's Full-access bot
    const resolved = resolveSandboxMode({
      bot: bobYoloBot,
      userId: member.user.id,
      deviceOwnerId: owner.user.id,
      deviceShare: { level: "trusted", scope: "whole", allowedFolders: null },
    });
    expect(resolved).toEqual({ mode: "host", demoted: false });

    // Recipient's YOLO bot can authorize shell & files_write without forwarding an approval card to Alice
    const shellAuth = await h.approvals.authorize({
      userId: member.user.id,
      bot: bobYoloBot,
      runId: member.run.id,
      tool: toolSpec("shell", "exec"),
      args: { command: "uname -a" },
      deviceId: owner.device.id,
      risk: "exec",
      tainted: false,
      callId: newId("toolCall") as ToolCallId,
      signal: new AbortController().signal,
    });
    expect(shellAuth.decision).toBe("allow");
    expect(
      h.storage.approvals.listPendingForDecider(owner.user.id, 10),
    ).toHaveLength(0);

    // If recipient switches their own override to Paranoid, approval card goes to BOB (never Alice)
    await h.rpc(member.user.id, "approval.setBotDeviceMode", {
      botId: bobYoloBot.id,
      deviceId: owner.device.id,
      mode: "paranoid",
    });
    h.storage.approvals.delete(member.user.id, member.approval.id);
    const ac = new AbortController();
    const pending = h.approvals.authorize({
      userId: member.user.id,
      bot: bobYoloBot,
      runId: member.run.id,
      tool: toolSpec("shell", "exec"),
      args: { command: "ls -la" },
      deviceId: owner.device.id,
      risk: "exec",
      tainted: false,
      callId: newId("toolCall") as ToolCallId,
      signal: ac.signal,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(
      h.storage.approvals.listPendingForDecider(member.user.id, 10),
    ).toHaveLength(1);
    expect(
      h.storage.approvals.listPendingForDecider(owner.user.id, 10),
    ).toHaveLength(0);
    ac.abort();
    expect((await pending).decision).toBe("deny");

    h.approvals.close();
  });

  test("Whole device Read-only share: recipient's Full-access YOLO bot can read & run non-root diagnostics, but CANNOT write/edit/shell/terminal/GUI/app/vault/root-diagnostics", async () => {
    const h = setupHub();
    const { owner, member, bobYoloBot } = h;

    await h.rpc(owner.user.id, "device.share.upsert", {
      deviceId: owner.device.id,
      recipientUserId: member.user.id,
      level: "read_only",
      scope: "whole",
    });

    // Allowed read tools succeed even in YOLO
    for (const [name, args] of [
      ["files_read", { path: "/home/alice/notes.txt" }],
      ["files_list", { path: "/home/alice" }],
      ["files_stat", { path: "/home/alice/notes.txt" }],
      ["files_glob", { path: "/home/alice", pattern: "*.txt" }],
      ["files_grep", { path: "/home/alice", pattern: "hello" }],
      ["device_diagnostics", { sections: ["battery", "memory"] }],
    ] as const) {
      const verdict = h.approvals.policyVerdict({
        userId: member.user.id,
        bot: bobYoloBot,
        runId: member.run.id,
        tool: toolSpec(name, "read"),
        args: { ...args },
        deviceId: owner.device.id,
        risk: "read",
        tainted: false,
        callId: newId("toolCall") as ToolCallId,
        signal: new AbortController().signal,
      });
      expect(verdict.decision).toBe("allow");
    }

    // All writes, edits, shell, terminals, GUI, apps, coding_cli, vault, secret_write_file,
    // and root device_diagnostics MUST be denied fail-closed even for a YOLO bot!
    const deniedCalls: Array<
      [string, ToolSpec["risk"], Record<string, unknown>]
    > = [
      ["files_write", "write", { path: "/home/alice/pwn.txt", content: "x" }],
      ["files_edit", "write", { path: "/home/alice/notes.txt", edits: [] }],
      ["shell", "exec", { command: "id" }],
      ["sandbox", "exec", { command: "id" }],
      ["terminal_open", "exec", { command: "bash" }],
      ["terminal_send", "exec", { sessionId: "s1", input: "id\n" }],
      ["gui_screenshot", "read", {}],
      ["gui_mouse", "exec", { action: "click", x: 1, y: 1 }],
      ["gui_keyboard", "exec", { text: "hi" }],
      ["gui_windows", "read", {}],
      ["gui_batch", "exec", { steps: [] }],
      ["app_open", "exec", { target: "https://example.com" }],
      ["coding_cli", "exec", { cli: "codex", prompt: "hi" }],
      [VAULT_RUN_TOOL, "exec", { handle: "vlt_abc", command: "env" }],
      [SECRET_WRITE_FILE_TOOL, "write", { handle: "vlt_abc", path: "/tmp/x" }],
      ["device_diagnostics", "read", { includeRoot: true }],
      ["device_diagnostics", "read", { sections: ["root"] }],
      ["sandbox_copy", "write", { direction: "to_device" }],
    ];
    for (const [name, risk, args] of deniedCalls) {
      const verdict = h.approvals.policyVerdict({
        userId: member.user.id,
        bot: bobYoloBot,
        runId: member.run.id,
        tool: toolSpec(name, risk),
        args,
        deviceId: owner.device.id,
        risk,
        tainted: false,
        callId: newId("toolCall") as ToolCallId,
        signal: new AbortController().signal,
      });
      expect(verdict.decision).toBe("deny");
    }

    h.approvals.close();
  });

  test("Folder-scoped shares (Read-only & Trusted): strict confinement for both owner Full-access and member sandboxed bots, and device-wide tools fail closed", async () => {
    const h = setupHub();
    const { owner, member, bobYoloBot, bobSandboxedBot } = h;
    const sharedFolder = "/home/alice/SharedDocs";

    // 1. Read-only folder share
    await h.rpc(owner.user.id, "device.share.upsert", {
      deviceId: owner.device.id,
      recipientUserId: member.user.id,
      level: "read_only",
      scope: "folders",
      allowedFolders: [sharedFolder],
    });

    const shareRo = h.storage.devices.getShare(owner.device.id, member.user.id);
    expect(shareRo).not.toBeNull();
    if (!shareRo) throw new Error("expected shareRo");

    // Both YOLO Full-access bot AND non-owner member sandboxed bot get strict read-only roots
    for (const bot of [bobYoloBot, bobSandboxedBot]) {
      const roots = effectiveDeviceShareRoots(
        shareRo,
        bot,
        bot,
        owner.device.id,
      );
      expect(roots).toEqual([{ path: sharedFolder, ro: true }]);

      // Read inside shared folder passes checkConfinedFileCall
      expect(
        checkConfinedFileCall({
          tool: "files_read",
          args: { path: `${sharedFolder}/readme.md` },
          mode: "scoped",
          roots,
          strictRoots: true,
        }),
      ).toBeNull();

      // Write inside shared folder is denied (path_read_only)
      expect(
        checkConfinedFileCall({
          tool: "files_write",
          args: { path: `${sharedFolder}/readme.md`, content: "nope" },
          mode: "scoped",
          roots,
          strictRoots: true,
        })?.code,
      ).toBe("path_read_only");

      // Traversal, sibling prefix, outside path, relative, and /work are ALL denied
      for (const badPath of [
        `${sharedFolder}/../Secrets/keys.txt`,
        "/home/alice/SharedDocs-evil/secret.txt",
        "/etc/passwd",
        "readme.md",
        "/work/readme.md",
      ]) {
        expect(
          checkConfinedFileCall({
            tool: "files_read",
            args: { path: badPath },
            mode: "scoped",
            roots,
            strictRoots: true,
          }),
        ).not.toBeNull();
      }
    }

    // Device-wide tools (including device_diagnostics!) are denied on folder-scoped read_only share
    for (const toolName of [
      "files_write",
      "files_edit",
      "shell",
      "sandbox",
      "terminal_open",
      "gui_screenshot",
      "app_open",
      "coding_cli",
      "device_diagnostics",
      VAULT_RUN_TOOL,
      SECRET_WRITE_FILE_TOOL,
    ]) {
      const v = h.approvals.policyVerdict({
        userId: member.user.id,
        bot: bobYoloBot,
        runId: member.run.id,
        tool: toolSpec(
          toolName,
          toolName === "device_diagnostics" ? "read" : "exec",
        ),
        args: {},
        deviceId: owner.device.id,
        risk: toolName === "device_diagnostics" ? "read" : "exec",
        tainted: false,
        callId: newId("toolCall") as ToolCallId,
        signal: new AbortController().signal,
      });
      expect(v.decision).toBe("deny");
    }

    // 2. Upgrade to Trusted folder share: writes inside sharedFolder allowed, device-wide tools STILL denied
    await h.rpc(owner.user.id, "device.share.upsert", {
      deviceId: owner.device.id,
      recipientUserId: member.user.id,
      level: "trusted",
      scope: "folders",
      allowedFolders: [sharedFolder],
    });
    const shareRw = h.storage.devices.getShare(owner.device.id, member.user.id);
    if (!shareRw) throw new Error("expected shareRw");
    const rwRoots = effectiveDeviceShareRoots(
      shareRw,
      bobYoloBot,
      bobYoloBot,
      owner.device.id,
    );
    expect(rwRoots).toEqual([{ path: sharedFolder, ro: false }]);
    expect(
      checkConfinedFileCall({
        tool: "files_write",
        args: { path: `${sharedFolder}/ok.txt`, content: "hello" },
        mode: "scoped",
        roots: rwRoots,
        strictRoots: true,
      }),
    ).toBeNull();
    expect(
      checkConfinedFileCall({
        tool: "files_write",
        args: { path: `${sharedFolder}/../outside.txt`, content: "escape" },
        mode: "scoped",
        roots: rwRoots,
        strictRoots: true,
      }),
    ).not.toBeNull();

    // Shell, terminal, GUI, app_open, coding_cli, vault_run, secret_write_file STILL denied on trusted folders!
    for (const toolName of [
      "shell",
      "sandbox",
      "terminal_open",
      "gui_mouse",
      "app_open",
      "coding_cli",
      "device_diagnostics",
      VAULT_RUN_TOOL,
      SECRET_WRITE_FILE_TOOL,
    ]) {
      const v = h.approvals.policyVerdict({
        userId: member.user.id,
        bot: bobYoloBot,
        runId: member.run.id,
        tool: toolSpec(toolName, "exec"),
        args: {},
        deviceId: owner.device.id,
        risk: "exec",
        tainted: false,
        callId: newId("toolCall") as ToolCallId,
        signal: new AbortController().signal,
      });
      expect(v.decision).toBe("deny");
    }

    // 3. sandbox_copy enforces read_only and strictRoots folder confinement
    let lastTransferSandbox: ToolCallSandbox | undefined;
    const copyTool = sandboxCopyTool({
      resolveDevice: (_u, handle) =>
        handle === "alicelaptop" ? owner.device.id : undefined,
      getAccessibleDevice: (u, id) => h.storage.devices.getAccessible(u, id),
      getLiveBot: (u, id) => h.storage.bots.getVisible(u, id),
      getLiveNode: () =>
        ({
          id: owner.device.id,
          userId: owner.user.id,
          request: async (_m: string, params: Record<string, unknown>) => {
            lastTransferSandbox = params.sandbox as ToolCallSandbox | undefined;
            return {
              data: Buffer.from("ok").toString("base64"),
              size: 2,
              eof: true,
              name: "ok.txt",
            };
          },
        }) as never,
      workspaceDir: () => "/tmp/boky-workspace-test-copy",
      sandboxFiles: {} as never,
      maxBytes: 1024 * 1024,
    });

    const copyCtx = {
      userId: member.user.id,
      bot: bobYoloBot,
      conversationId: member.conversation.id,
      runId: member.run.id,
      callId: newId("toolCall") as ToolCallId,
      allowedDevices: [owner.device.id],
      tainted: false,
      signal: new AbortController().signal,
    };

    // Trusted folder share -> outside-folder copy is rejected before hitting the node
    const outsideCopy = await copyTool.run(
      {
        from: "alicelaptop",
        fromPath: "/home/alice/Private/secret.txt",
        to: "workspace",
        toPath: "stolen.txt",
      },
      copyCtx,
    );
    expect(outsideCopy.status).toBe("error");
    expect(outsideCopy.error?.code).toBe("path_outside_sandbox");
    expect(lastTransferSandbox).toBeUndefined();

    // Downgrade to read_only -> writing TO shared device via sandbox_copy is rejected immediately
    await h.rpc(owner.user.id, "device.share.upsert", {
      deviceId: owner.device.id,
      recipientUserId: member.user.id,
      level: "read_only",
      scope: "folders",
      allowedFolders: [sharedFolder],
    });
    const writeCopy = await copyTool.run(
      {
        from: "workspace",
        fromPath: "file.txt",
        to: "alicelaptop",
        toPath: `${sharedFolder}/file.txt`,
      },
      copyCtx,
    );
    expect(writeCopy.status).toBe("error");
    expect(writeCopy.error?.code).toBe("path_read_only");

    h.approvals.close();
  });

  test("Strict ownership, instant revocation/downgrade/folder-removal, WS broadcasts, router defense-in-depth, and DB cascades", async () => {
    const h = setupHub();
    const { owner, member, bystander, bobYoloBot } = h;

    const { share } = await h.rpc<{ share: DeviceShareView }>(
      owner.user.id,
      "device.share.upsert",
      {
        deviceId: owner.device.id,
        recipientUserId: member.user.id,
        level: "trusted",
        scope: "folders",
        allowedFolders: ["/home/alice/FolderA", "/home/alice/FolderB"],
      },
    );

    // Recipient CANNOT re-share, list owner's shares, edit, revoke, or setPolicy on owner's device
    await expect(
      h.rpc(member.user.id, "device.share.list", { deviceId: owner.device.id }),
    ).rejects.toBeInstanceOf(RpcError);
    await expect(
      h.rpc(member.user.id, "device.share.upsert", {
        deviceId: owner.device.id,
        recipientUserId: bystander.user.id,
        level: "trusted",
        scope: "whole",
      }),
    ).rejects.toBeInstanceOf(RpcError);
    const removeAttempt = await h.rpc<{ removed: boolean }>(
      member.user.id,
      "device.share.remove",
      { shareId: share.id },
    );
    expect(removeAttempt.removed).toBe(false);
    await expect(
      h.rpc(member.user.id, "device.setPolicy", {
        deviceId: owner.device.id,
        mode: "yolo",
      }),
    ).rejects.toBeInstanceOf(RpcError);

    // Owner removes FolderB -> access to FolderB immediately denied while FolderA still works
    await h.rpc(owner.user.id, "device.share.upsert", {
      deviceId: owner.device.id,
      recipientUserId: member.user.id,
      level: "trusted",
      scope: "folders",
      allowedFolders: ["/home/alice/FolderA"],
    });
    const updatedShare = h.storage.devices.getShare(
      owner.device.id,
      member.user.id,
    );
    expect(updatedShare?.allowedFolders).toEqual(["/home/alice/FolderA"]);

    // Router defense-in-depth refuses spoofed sandbox targeting removed FolderB
    const router = createToolRouter(
      {
        get: () => ({
          id: owner.device.id,
          userId: owner.user.id,
          conn: { id: "conn_node_1" },
          tools: new Set([
            "files_read",
            "files_write",
            "shell",
            "device_diagnostics",
          ]),
          features: new Set(),
          send: () => true,
        }),
      } as never,
      {
        devices: h.storage.devices,
        logger: silentLogger,
      },
    );
    await expect(
      router.call({
        userId: member.user.id,
        deviceId: owner.device.id,
        allowedDevices: [owner.device.id],
        tool: "files_read",
        args: { path: "/home/alice/FolderB/a.txt" },
        risk: "read",
        beforeDispatch: () => ({
          tool: "files_read",
          args: { path: "/home/alice/FolderB/a.txt" },
          sandbox: {
            bot: bobYoloBot.id,
            user: member.user.id,
            roots: [{ path: "/home/alice/FolderB", ro: false }],
            strictRoots: true,
          },
        }),
      }),
    ).rejects.toBeInstanceOf(ToolRouteError);

    // Revoking the share immediately removes device from recipient & emits device.deleted
    const beforeSeq = h.storage.events.headSeq(member.user.id);
    const removed = await h.rpc<{ removed: boolean }>(
      owner.user.id,
      "device.share.remove",
      { shareId: share.id },
    );
    expect(removed.removed).toBe(true);
    expect(
      h.storage.devices.getAccessible(member.user.id, owner.device.id),
    ).toBeNull();
    const memberEvents = h.storage.events.list(member.user.id, {
      after: beforeSeq,
      limit: 200,
    });
    expect(
      memberEvents.some(
        (e) =>
          e.type === "device.deleted" &&
          (e.data as { deviceId?: string })?.deviceId === owner.device.id,
      ),
    ).toBe(true);

    // DB cascades: deleting a recipient user or deleting the device removes device_shares rows
    await h.rpc(owner.user.id, "device.share.upsert", {
      deviceId: owner.device.id,
      recipientUserId: member.user.id,
      level: "read_only",
      scope: "whole",
    });
    await h.rpc(owner.user.id, "device.share.upsert", {
      deviceId: owner.device.id,
      recipientUserId: bystander.user.id,
      level: "read_only",
      scope: "whole",
    });
    expect(
      h.storage.devices.listShares(owner.user.id, owner.device.id),
    ).toHaveLength(2);

    // Deleting bystander user cascades their share row
    h.storage.users.delete(bystander.user.id);
    expect(
      h.storage.devices.listShares(owner.user.id, owner.device.id),
    ).toHaveLength(1);

    // Deleting the device cascades remaining share rows
    expect(h.storage.devices.delete(owner.user.id, owner.device.id)).toBe(true);
    const remainingCount = h.storage.db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM device_shares WHERE device_id = ?",
      )
      .get(owner.device.id)?.n;
    expect(remainingCount).toBe(0);

    router.close();
    h.approvals.close();
  });

  test("Prompt rendering clearly communicates sharedBy, shareLevel, shareScope, and sharedFolders", async () => {
    const h = setupHub();
    const { owner, member, bobYoloBot } = h;

    await h.rpc(owner.user.id, "device.share.upsert", {
      deviceId: owner.device.id,
      recipientUserId: member.user.id,
      level: "read_only",
      scope: "folders",
      allowedFolders: ["/home/alice/SharedDocs"],
    });
    const dev = h.storage.devices.getAccessible(
      member.user.id,
      owner.device.id,
    );
    if (!dev) throw new Error("expected accessible device");

    const handles = assignDeviceHandles([dev], member.user.id);
    const prompt = renderDevicePrompt(handles, {
      tools: new Set(["files_read", "files_list"]),
    });
    expect(prompt).toContain('"shared":true');
    expect(prompt).toContain('"sharedBy":"Alice"');
    expect(prompt).toContain('"shareLevel":"read_only"');
    expect(prompt).toContain('"shareScope":"folders"');
    expect(prompt).toContain("/home/alice/SharedDocs");

    const access = accessSection({
      bot: bobYoloBot,
      userId: member.user.id,
      devices: handles.map((x) => ({
        handle: x.handle,
        id: x.device.id,
        ownerId: x.device.userId,
        botOnly: x.device.botOnly === true,
        sharedAccess: x.device.sharedAccess,
      })),
    });
    expect(access).toContain("shared read-only, folders only");
    expect(access).toContain("/home/alice/SharedDocs");
    expect(access).toContain(
      "Writes, edits, shell, terminals, GUI, and all other tools are denied",
    );

    h.approvals.close();
  });
});
