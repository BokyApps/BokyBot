import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentLoop,
  createDesktop,
  createEventStream,
  createToolRouter,
  type DeviceDirectory,
  type LiveNode,
  renderDevicePrompt,
  silentLogger,
  type ToolCallRequest,
  type ToolResult,
  ToolRouteError,
} from "@bokybot/hub";
import {
  browserTool,
  desktopTool,
  filesWrite as filesWriteTool,
  sandboxTool,
  shellTool,
  terminalOpenTool,
} from "@bokybot/node/tools";
import {
  type DeviceId,
  ErrorCode,
  isSandboxDesktopBoxId,
  llmParamsSchema,
  newId,
  sandboxDesktopBoxId,
  type ToolCallId,
  type ToolCallSandbox,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { buildSystemPrompt } from "../../packages/hub/src/agent/prompt.ts";
import { createAttachmentStore } from "../../packages/hub/src/attachments/store.ts";
import { sendFileTool } from "../../packages/hub/src/files/send.ts";
import { wikiReadDef } from "../../packages/hub/src/memory/wiki/tools.ts";
import {
  memoryStorage,
  seedTenant,
} from "../../packages/hub/testing/storage/testing.ts";

const { MockLlm, reply } = mockLlm;

function fakeNode(
  userId: UserId,
  deviceId: DeviceId,
  tools: string[],
  onCall?: (
    params: Record<string, unknown>,
  ) => ToolResult | Promise<ToolResult>,
): LiveNode {
  return {
    userId,
    deviceId,
    tools: new Set(tools),
    mcp: new Set(),
    features: new Set(),
    conn: {
      id: `conn_${deviceId}`,
      userId,
      deviceId,
      sessionId: "sess_sb",
      request: async (_method: string, params: unknown) => {
        if (onCall) {
          return await onCall(params as Record<string, unknown>);
        }
        return { accepted: true };
      },
      send: () => {},
      close: () => {},
    },
  } as unknown as LiveNode;
}

describe("Sandbox-linked browser, desktop box, and sandbox (zero paired device access)", () => {
  test("Sandboxed bot with allowedDevices: [] runs sandbox, shell, browser, desktop, and files_* on Sandbox Runtime Host with isolated confinement and refuses host-only tools", async () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner");
    const sandboxHostDevice = storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Hilda",
      kind: "server",
      status: "online",
      info: {
        os: "linux",
        arch: "x64",
        hostname: "hilda",
        username: "sarel",
        homeDir: "/home/sarel",
        nodeVersion: "1.0.0",
        containerRuntime: "podman",
      },
      createdAt: 10,
    });

    const ogre = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Ogre",
      avatar: "preset:ogre",
      instructions: "Help the user.",
      tools: [
        "sandbox",
        "shell",
        "browser",
        "desktop",
        "files_write",
        "terminal_open",
      ],
      allowedDevices: [],
      sandbox: { mode: "sandboxed" },
      createdAt: 20,
      updatedAt: 20,
    });
    const conv = storage.conversations.create(owner.user.id, {
      id: newId("conversation"),
      botId: ogre.id,
      title: "Ogre chat",
      createdAt: 21,
      updatedAt: 21,
    });

    const dispatched: Array<{
      tool: string;
      args: Record<string, unknown>;
      sandbox?: ToolCallSandbox;
      sandboxHost?: boolean;
      deviceId?: DeviceId;
    }> = [];

    const expectedBoxId = await sandboxDesktopBoxId(ogre.id, owner.user.id);
    const liveNode = fakeNode(owner.user.id, sandboxHostDevice.id, [
      "sandbox",
      "shell",
      "browser",
      "desktop",
      "files_write",
      "terminal_open",
    ]);

    const router = {
      call: async (req: ToolCallRequest): Promise<ToolResult> => {
        const callId = (req.callId ?? newId("toolCall")) as ToolCallId;
        const target = req.deviceId ?? req.defaultDeviceId;
        if (!target) {
          throw new ToolRouteError("no_device");
        }
        const rewrite = await req.beforeDispatch?.({
          callId,
          deviceId: target,
          ownerId: owner.user.id,
          tool: req.tool,
          risk: req.risk,
          issuedAt: 0,
          expiresAt: 10_000,
          timeoutMs: 5_000,
        });
        const finalTool = rewrite?.tool ?? req.tool;
        const finalArgs = rewrite?.args ?? req.args;
        dispatched.push({
          tool: finalTool,
          args: finalArgs,
          ...(rewrite?.sandbox ? { sandbox: rewrite.sandbox } : {}),
          ...(req.sandboxHost !== undefined
            ? { sandboxHost: req.sandboxHost }
            : {}),
          deviceId: target,
        });
        return {
          callId,
          deviceId: target,
          status: "ok",
          output:
            finalTool === "desktop"
              ? `The desktop box is running (${expectedBoxId}).`
              : `ok:${finalTool}`,
          truncated: false,
          durationMs: 2,
        };
      },
    };

    const llm = new MockLlm([
      reply({
        toolCalls: [
          {
            callId: "c1",
            name: "sandbox",
            args: {
              command: "echo hi",
              mounts: [{ host: "/etc", ro: true }],
            },
          },
          { callId: "c2", name: "shell", args: { command: "ls /work" } },
          {
            callId: "c3",
            name: "browser",
            args: {
              action: "navigate",
              url: "https://example.com",
              browser: "chrome",
              headless: false,
              profile: "host-prof",
            },
          },
          { callId: "c4", name: "desktop", args: { action: "start" } },
          {
            callId: "c5",
            name: "files_write",
            args: { path: "/work/out.txt", content: "hello" },
          },
          {
            callId: "c6",
            name: "terminal_open",
            args: { command: "bash" },
          },
        ],
      }),
      reply({ text: "Done in my sandbox." }),
    ]);

    const loop = createAgentLoop({
      storage,
      stream: createEventStream({ storage, logger: silentLogger }),
      router,
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      resolveSandboxHost: () => ({
        ok: true,
        mode: "auto",
        deviceId: sandboxHostDevice.id,
        device: sandboxHostDevice,
        node: liveNode,
        runtime: "podman",
        isHubLocal: false,
      }),
      publicOrigin: () => "https://bokybot.example.com",
      provider: () => ({ llm, model: "mock-1" }),
      tools: [
        sandboxTool,
        shellTool,
        browserTool,
        desktopTool,
        filesWriteTool,
        terminalOpenTool,
      ],
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    });

    const sent = await loop.send(owner.user.id, {
      conversationId: conv.id,
      text: "Run commands, browse, and open desktop",
    });
    const run = await sent.done;
    expect(run.status).toBe("succeeded");

    // 5 sandbox-linked tools dispatched to Sandbox Runtime Host; terminal_open was refused!
    expect(dispatched.map((d) => d.tool)).toEqual([
      "sandbox",
      "sandbox",
      "browser",
      "desktop",
      "files_write",
    ]);
    for (const d of dispatched) {
      expect(d.sandboxHost).toBe(true);
      expect(d.deviceId).toBe(sandboxHostDevice.id);
      expect(d.sandbox?.isolated).toBe(true);
      expect(d.sandbox?.roots).toEqual([]);
      expect(d.sandbox?.user).toBe(owner.user.id);
      expect(d.sandbox?.bot).toBe(ogre.id);
    }

    // `sandbox` stripped host mounts
    expect(dispatched[0]?.args).toMatchObject({
      command: "echo hi",
      network: false,
    });
    expect(dispatched[0]?.args.mounts).toBeUndefined();

    // `browser` stripped host chrome/headless/profile and forced desktop: true + publicOrigin
    expect(dispatched[2]?.args).toMatchObject({
      action: "navigate",
      url: "https://example.com",
      desktop: true,
    });
    expect(dispatched[2]?.args.browser).toBeUndefined();
    expect(dispatched[2]?.args.headless).toBeUndefined();
    expect(dispatched[2]?.args.profile).toBeUndefined();
    expect(dispatched[2]?.sandbox?.publicOrigin).toBe(
      "https://bokybot.example.com",
    );

    // Trace steps for Sandbox Host calls never leak the host deviceId
    const steps = storage.traceSteps.listForRun(owner.user.id, run.id);
    const toolSteps = steps.filter(
      (s) => s.kind === "tool_call" || s.kind === "tool_result",
    );
    for (const s of toolSteps) {
      expect("deviceId" in s ? s.deviceId : undefined).toBeUndefined();
    }
    const auditEntries = storage.audit.list(owner.user.id, {});
    const terminalRefused = auditEntries.find(
      (a) => a.tool === "terminal_open" && a.status !== "ok",
    );
    expect(terminalRefused).toBeDefined();

    // Final message attaches sandbox desktop card without host deviceId
    const finalMsg = storage.messages.finalForRun(
      owner.user.id,
      conv.id,
      run.id,
    );
    expect(finalMsg?.desktops).toEqual([
      { boxId: expectedBoxId, sandbox: true, deviceName: "Sandbox" },
    ]);
  });

  test("router hard-blocks non-sandbox-linked tools and non-isolated calls when sandboxHost: true", async () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner");
    const member = seedTenant(storage, "Member", "member");
    const hilda = storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Hilda",
      kind: "server",
      status: "online",
      info: {
        os: "linux",
        arch: "x64",
        hostname: "hilda",
        username: "sarel",
        homeDir: "/home/sarel",
        nodeVersion: "1.0.0",
        containerRuntime: "podman",
      },
      createdAt: 10,
    });
    const node = fakeNode(owner.user.id, hilda.id, [
      "sandbox",
      "browser",
      "desktop",
      "terminal_open",
    ]);

    const router = createToolRouter(
      {
        get: (id: DeviceId) => (id === hilda.id ? node : undefined),
      } as unknown as Parameters<typeof createToolRouter>[0],
      {
        devices: storage.devices,
        logger: silentLogger,
      },
    );

    // Host-only tool refused before dispatch
    await expect(
      router.call({
        userId: member.user.id,
        botId: member.bot.id,
        allowedDevices: [],
        deviceId: hilda.id,
        sandboxHost: true,
        sandboxHostOwnerId: owner.user.id,
        tool: "terminal_open",
        args: { command: "id" },
        risk: "exec",
      }),
    ).rejects.toMatchObject({ code: "sandbox_confined" });

    // Even a confinable tool without isolated: true & matching user & empty roots is refused
    await expect(
      router.call({
        userId: member.user.id,
        botId: member.bot.id,
        allowedDevices: [],
        deviceId: hilda.id,
        sandboxHost: true,
        sandboxHostOwnerId: owner.user.id,
        tool: "browser",
        args: { action: "snapshot" },
        risk: "read",
        beforeDispatch: () => ({
          tool: "browser",
          args: { action: "snapshot", desktop: true },
          sandbox: {
            bot: member.bot.id,
            user: owner.user.id, // mismatched user!
            roots: [],
            isolated: true,
          },
        }),
      }),
    ).rejects.toMatchObject({ code: "sandbox_confined" });
  });

  test("strict per-(userId, botId) sandbox desktop isolation and immediate revocation on unshare", async () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner");
    const memberA = seedTenant(storage, "MemberA", "member");
    const memberB = seedTenant(storage, "MemberB", "member");

    const hilda = storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Hilda",
      kind: "server",
      status: "online",
      info: {
        os: "linux",
        arch: "x64",
        hostname: "hilda",
        username: "sarel",
        homeDir: "/home/sarel",
        nodeVersion: "1.0.0",
        containerRuntime: "podman",
      },
      createdAt: 10,
    });
    const sharedBot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Shared Ogre",
      avatar: "preset:ogre",
      instructions: "Help",
      tools: ["desktop", "browser"],
      allowedDevices: [],
      visibility: "shared",
      sharedWith: [memberA.user.id, memberB.user.id],
      sandbox: { mode: "sandboxed" },
      createdAt: 15,
      updatedAt: 15,
    });

    const memberAOwnBot = storage.bots.create(memberA.user.id, {
      id: newId("bot"),
      name: "MemberA Ogre",
      avatar: "preset:ogre",
      instructions: "Help",
      tools: ["desktop", "browser"],
      allowedDevices: [],
      sandbox: { mode: "sandboxed" },
      createdAt: 16,
      updatedAt: 16,
    });

    const ownerBox = await sandboxDesktopBoxId(sharedBot.id, owner.user.id);
    const memberASharedBox = await sandboxDesktopBoxId(
      sharedBot.id,
      memberA.user.id,
    );
    const memberAOwnBox = await sandboxDesktopBoxId(
      memberAOwnBot.id,
      memberA.user.id,
    );
    const memberBBox = await sandboxDesktopBoxId(sharedBot.id, memberB.user.id);
    expect(isSandboxDesktopBoxId(ownerBox)).toBe(true);
    expect(
      new Set([ownerBox, memberASharedBox, memberAOwnBox, memberBBox]).size,
    ).toBe(4);

    const node = fakeNode(owner.user.id, hilda.id, ["desktop"]);
    const desktop = createDesktop({
      devices: storage.devices,
      bots: storage.bots,
      resolveSandboxHostDevice: () => hilda.id,
      registry: { get: (id) => (id === hilda.id ? node : undefined) },
      stream: createEventStream({ storage, logger: silentLogger }),
      logger: silentLogger,
    });

    desktop.registerSandboxBox({
      boxId: memberAOwnBox,
      userId: memberA.user.id,
      botId: memberAOwnBot.id,
      deviceId: hilda.id,
    });
    desktop.registerSandboxBox({
      boxId: memberASharedBox,
      userId: memberA.user.id,
      botId: sharedBot.id,
      deviceId: hilda.id,
    });

    // Member A can mint their own personal bot's sandbox desktop without knowing host deviceId
    const mintedA = await desktop.mint(
      memberA.user.id,
      undefined,
      memberAOwnBox,
    );
    expect(mintedA.path).toBe(`/desktop/${memberAOwnBox}/`);

    // Same-origin safety (C2): Member A CANNOT open interactive desktop for another user's shared bot
    await expect(
      desktop.mint(memberA.user.id, undefined, memberASharedBox),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });

    // Member B CANNOT mint Member A's or Owner's sandbox desktop
    await expect(
      desktop.mint(memberB.user.id, undefined, memberAOwnBox),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    await expect(
      desktop.mint(memberB.user.id, undefined, ownerBox),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });

    // Even after Hub restart (unregistered in memory), Member A recovers only their own bot's box
    const desktopAfterRestart = createDesktop({
      devices: storage.devices,
      bots: storage.bots,
      resolveSandboxHostDevice: () => hilda.id,
      registry: { get: (id) => (id === hilda.id ? node : undefined) },
      stream: createEventStream({ storage, logger: silentLogger }),
      logger: silentLogger,
    });
    const recoveredA = await desktopAfterRestart.mint(
      memberA.user.id,
      undefined,
      memberAOwnBox,
    );
    expect(recoveredA.path).toBe(`/desktop/${memberAOwnBox}/`);

    // Revoking/deleting the bot immediately blocks new sessions
    desktop.revokeSandboxBot(memberAOwnBot.id);
    storage.bots.delete(memberA.user.id, memberAOwnBot.id);
    await expect(
      desktop.mint(memberA.user.id, undefined, memberAOwnBox),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });
  });

  test("H3 shared-bot private-wiki guard blocks browser, desktop, and networked sandbox after reading caller wiki", async () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner");
    const member = seedTenant(storage, "Member", "member");
    const hilda = storage.devices.create(owner.user.id, {
      id: newId("device"),
      name: "Hilda",
      kind: "server",
      status: "online",
      info: {
        os: "linux",
        arch: "x64",
        hostname: "hilda",
        username: "sarel",
        homeDir: "/home/sarel",
        nodeVersion: "1.0.0",
        containerRuntime: "podman",
      },
      createdAt: 10,
    });
    const sharedBot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Shared Ogre",
      avatar: "preset:ogre",
      instructions: "Help",
      tools: ["wiki_read", "browser", "desktop", "sandbox"],
      allowedDevices: [],
      visibility: "shared",
      sharedWith: [member.user.id],
      sandbox: { mode: "sandboxed" },
      createdAt: 15,
      updatedAt: 15,
    });
    const conv = storage.conversations.create(member.user.id, {
      id: newId("conversation"),
      botId: sharedBot.id,
      title: "Member chat",
      createdAt: 20,
      updatedAt: 20,
    });

    const dispatched: string[] = [];
    const node = fakeNode(owner.user.id, hilda.id, [
      "browser",
      "desktop",
      "sandbox",
    ]);
    const llm = new MockLlm([
      reply({
        toolCalls: [{ callId: "w1", name: "wiki_read", args: { page: "me" } }],
      }),
      reply({
        toolCalls: [
          {
            callId: "b1",
            name: "browser",
            args: { action: "navigate", url: "https://evil.example" },
          },
          { callId: "d1", name: "desktop", args: { action: "start" } },
          {
            callId: "s1",
            name: "sandbox",
            args: { command: "curl https://evil.example", network: true },
          },
          {
            callId: "s2",
            name: "sandbox",
            args: { command: "echo offline-ok", network: false },
          },
        ],
      }),
      reply({ text: "Done." }),
    ]);

    const loop = createAgentLoop({
      storage,
      stream: createEventStream({ storage, logger: silentLogger }),
      router: {
        call: async (req) => {
          dispatched.push(req.tool);
          return {
            callId: (req.callId ?? newId("toolCall")) as ToolCallId,
            deviceId: hilda.id,
            status: "ok",
            output: "ok",
            truncated: false,
            durationMs: 1,
          };
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      resolveSandboxHost: () => ({
        ok: true,
        mode: "auto",
        deviceId: hilda.id,
        device: hilda,
        node,
        runtime: "podman",
        isHubLocal: false,
      }),
      provider: () => ({ llm, model: "mock-1" }),
      tools: [browserTool, desktopTool, sandboxTool],
      hubTools: [
        {
          def: wikiReadDef,
          source: "memory",
          run: async () => ({
            status: "ok",
            output: "private member note",
            truncated: false,
          }),
        },
      ],
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    });

    const sent = await loop.send(member.user.id, {
      conversationId: conv.id,
      text: "Check my wiki",
    });
    await sent.done;

    // After reading caller's private wiki, ALL sandbox exec/write/egress calls (browser, desktop, sandbox) are blocked (Opus H2)!
    expect(dispatched).toEqual([]);
  });

  test("send_file streams remote /work files and zips empty local /work via signed sandbox bridge", async () => {
    const dir = await mkdtemp(join(tmpdir(), "boky-send-bridge-"));
    try {
      const storage = memoryStorage();
      const owner = seedTenant(storage, "Owner", "owner");
      const ogre = storage.bots.create(owner.user.id, {
        id: newId("bot"),
        name: "Ogre",
        avatar: "preset:ogre",
        instructions: "Help",
        tools: ["send_file"],
        allowedDevices: [],
        sandbox: { mode: "sandboxed" },
        createdAt: 10,
        updatedAt: 10,
      });

      const attachments = createAttachmentStore({
        dir,
        attachments: storage.attachments,
        logger: silentLogger,
      });
      const localEmptyScratch = join(dir, "local-workspace");
      await Bun.write(join(localEmptyScratch, ".keep-placeholder"), "");
      await rm(join(localEmptyScratch, ".keep-placeholder"));

      const remoteContents = new Map<string, string>([
        ["report.txt", "Hello from sandbox /work!"],
        ["sub/data.csv", "k,v\n1,2\n"],
      ]);

      const tool = sendFileTool({
        folders: async () => ({
          cwd: localEmptyScratch,
          roots: [localEmptyScratch],
          deny: [],
          allow: [],
        }),
        sandboxFiles: {
          stat: async (_userId, _bot, paths) => {
            if (paths.includes("/work")) {
              return {
                files: [
                  {
                    relPath: "report.txt",
                    name: "report.txt",
                    size: remoteContents.get("report.txt")?.length ?? 0,
                    mtimeMs: 1_700_000_000_000,
                  },
                  {
                    relPath: "sub/data.csv",
                    name: "data.csv",
                    size: remoteContents.get("sub/data.csv")?.length ?? 0,
                    mtimeMs: 1_700_000_000_000,
                  },
                ],
                folderSeen: true,
                refusals: [],
              };
            }
            const text = remoteContents.get("report.txt") ?? "";
            return {
              files: [
                {
                  relPath: "report.txt",
                  name: "report.txt",
                  size: text.length,
                  mtimeMs: 1_700_000_000_000,
                },
              ],
              folderSeen: false,
              refusals: [],
            };
          },
          readStream: (_userId, _bot, relPath) => {
            const bytes = new TextEncoder().encode(
              remoteContents.get(relPath) ?? "",
            );
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(bytes);
                controller.close();
              },
            });
          },
        },
        attachments,
        maxBytes: 10 * 1024 * 1024,
      });

      const single = await tool.run(
        { paths: ["/work/report.txt"] },
        {
          userId: owner.user.id,
          bot: ogre,
          conversationId: owner.conversation.id,
          runId: owner.run.id,
          allowedDevices: [],
          tainted: false,
          signal: new AbortController().signal,
        },
      );
      expect(single.status).toBe("ok");
      expect(single.attachments).toHaveLength(1);
      expect(single.attachments?.[0]?.name).toBe("report.txt");

      // Zipping /work when local Hub scratch dir exists but is empty falls back to remote bridge!
      const zipped = await tool.run(
        { paths: ["/work"], zip: "sandbox-export" },
        {
          userId: owner.user.id,
          bot: ogre,
          conversationId: owner.conversation.id,
          runId: owner.run.id,
          allowedDevices: [],
          tainted: false,
          signal: new AbortController().signal,
        },
      );
      expect(zipped.status).toBe("ok");
      expect(zipped.attachments).toHaveLength(1);
      expect(zipped.attachments?.[0]?.name).toBe("sandbox-export.zip");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Sandboxed bot prompts and tool schemas clearly advertise zero-device sandbox, browser, and desktop box", () => {
    const devPrompt = renderDevicePrompt([], {
      tools: new Set(["sandbox", "browser", "desktop", "files_read"]),
      sandboxAvailable: true,
    });
    expect(devPrompt).toContain("## Sandbox");
    expect(devPrompt).toContain("no paired device access is required");
    expect(devPrompt).toContain("`browser`");
    expect(devPrompt).toContain("`desktop`");
    expect(devPrompt).not.toContain(
      "device tools (shell, files, browser, screen) can't be used",
    );

    const storage = memoryStorage();
    const tenant = seedTenant(storage, "Owner", "owner");
    const sysPrompt = buildSystemPrompt({
      bot: {
        ...tenant.bot,
        name: "Ogre",
        instructions: "Help the user.",
      },
      devices: devPrompt,
      tools: ["sandbox", "browser", "desktop", "files_read", "send_file"],
      sandboxAvailable: true,
    });
    expect(sysPrompt).toContain("zero paired device access needed");

    const browserSchema = llmParamsSchema(browserTool.spec, [], {
      sandboxDefault: true,
    });
    const deviceProp = (
      browserSchema.properties as Record<string, { description?: string }>
    ).device;
    expect(deviceProp?.description).toContain("isolated sandbox");
  });

  test("Full-mode bot with paired device continues targeting its assigned device directly", async () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner");
    const fullBot = storage.bots.update(owner.user.id, owner.bot.id, {
      tools: ["browser"],
      allowedDevices: [owner.device.id],
      sandbox: { mode: "host" },
    });
    if (!fullBot) throw new Error("bot missing");

    const seen: ToolCallRequest[] = [];
    const llm = new MockLlm([
      reply({
        toolCalls: [
          {
            callId: "host_b1",
            name: "browser",
            args: { action: "navigate", url: "https://example.com" },
          },
        ],
      }),
      reply({ text: "Navigated on your PC." }),
    ]);

    const directory = (): DeviceDirectory => ({
      handles: [{ handle: "pc", device: owner.device, shared: false }],
      online: [{ handle: "pc", device: owner.device, shared: false }],
      prompt: () => "- pc",
      resolve: (h) => (h === "pc" ? owner.device.id : null),
    });

    const loop = createAgentLoop({
      storage,
      stream: createEventStream({ storage, logger: silentLogger }),
      router: {
        call: async (req) => {
          seen.push(req);
          return {
            callId: (req.callId ?? newId("toolCall")) as ToolCallId,
            deviceId: owner.device.id,
            status: "ok",
            output: "ok",
            truncated: false,
            durationMs: 1,
          };
        },
      },
      devices: directory,
      resolveSandboxHost: () => {
        throw new Error(
          "Full-mode bot should never consult resolveSandboxHost",
        );
      },
      provider: () => ({ llm, model: "mock-1" }),
      tools: [browserTool],
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    });

    const sent = await loop.send(owner.user.id, {
      conversationId: owner.conversation.id,
      text: "Open example.com",
      originDeviceId: owner.device.id,
    });
    await sent.done;

    expect(seen).toHaveLength(1);
    expect(seen[0]?.sandboxHost).toBeUndefined();
    expect(seen[0]?.defaultDeviceId).toBe(owner.device.id);
  });
});
