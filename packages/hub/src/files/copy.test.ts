import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFileTransferHandlers,
  createSandboxFileHandlers,
  SCRATCH_DIR,
} from "@bokybot/node";
import {
  type Bot,
  type BotId,
  type Device,
  type DeviceId,
  NODE_FEATURE_FILE_TRANSFER,
  NODE_FEATURE_SANDBOX_FILES,
  type UserId,
} from "@bokybot/protocol";
import type { LiveNode } from "../nodes/registry.ts";
import { createSandboxFileBridge } from "../sandbox/file-bridge.ts";
import type { HubToolContext } from "../tools/types.ts";
import { sandboxCopyTool } from "./copy.ts";
import { ownerScratchDir } from "./scratch.ts";

describe("sandbox_copy (binary-safe device <-> sandbox / workspace transfer)", () => {
  let root: string;
  let asusHome: string;
  let hildaHome: string;
  let hubDataDir: string;

  const ownerId = "usr_owner00001" as UserId;
  const memberId = "usr_member0002" as UserId;
  const scorseseId = "bot_scorsese01" as BotId;
  const otherBotId = "bot_otherbot02" as BotId;
  const asusId = "dev_asus000001" as DeviceId;
  const forbiddenDevId = "dev_secret0002" as DeviceId;
  const hildaId = "dev_hilda00003" as DeviceId;

  const makeLiveNode = (
    deviceId: DeviceId,
    userId: UserId,
    home: string,
    opts: { maxSandboxMode?: "host" | "scoped" | "sandboxed" } = {},
  ): LiveNode => {
    const scratch = createSandboxFileHandlers({ home });
    const transfer = createFileTransferHandlers({
      home,
      maxSandboxMode: opts.maxSandboxMode,
    });
    return {
      deviceId,
      userId,
      features: new Set([
        NODE_FEATURE_SANDBOX_FILES,
        NODE_FEATURE_FILE_TRANSFER,
      ]),
      tools: new Set(["sandbox", "files_read", "files_write"]),
      mcp: new Set(),
      maxSandboxMode: opts.maxSandboxMode,
      conn: {
        id: `conn_${deviceId}`,
        sessionId: undefined,
        async request(method: string, params: Record<string, unknown>) {
          if (method === "sandbox.stat") {
            return scratch.stat(params as never);
          }
          if (method === "sandbox.readChunk") {
            return scratch.readChunk(params as never);
          }
          if (method === "sandbox.writeChunk") {
            return scratch.writeChunk(params as never);
          }
          if (method === "file.readChunk") {
            return transfer.readChunk(params as never);
          }
          if (method === "file.writeChunk") {
            return transfer.writeChunk(params as never);
          }
          throw new Error(`unexpected method: ${method}`);
        },
      },
    } as unknown as LiveNode;
  };

  const makeBot = (overrides: Partial<Bot> = {}): Bot =>
    ({
      id: scorseseId,
      userId: ownerId,
      name: "Scorsese",
      visibility: "personal",
      allowedDevices: [asusId],
      sandbox: { mode: "host" },
      tools: ["send_file", "sandbox_copy", "sandbox"],
      ...overrides,
    }) as Bot;

  const makeDevice = (
    id: DeviceId,
    userId: UserId,
    name: string,
    policy: Device["policy"] = {
      read: "auto",
      write: "auto",
      exec: "auto",
      destructive: "ask",
      autoWhenTainted: [],
    },
  ): Device =>
    ({
      id,
      userId,
      name,
      kind: "desktop",
      status: "online",
      policy,
    }) as Device;

  let asusNode: LiveNode;
  let hildaNode: LiveNode;
  let forbiddenNode: LiveNode;
  let devicesMap: Map<DeviceId, Device>;
  let nodesMap: Map<DeviceId, LiveNode>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "boky-copy-"));
    asusHome = join(root, "asus-home");
    hildaHome = join(root, "hilda-home");
    hubDataDir = join(root, "hub-data");
    await mkdir(join(asusHome, "Pictures"), { recursive: true });
    await mkdir(join(asusHome, "Videos"), { recursive: true });
    await mkdir(hildaHome, { recursive: true });
    await mkdir(hubDataDir, { recursive: true });

    asusNode = makeLiveNode(asusId, ownerId, asusHome);
    hildaNode = makeLiveNode(hildaId, ownerId, hildaHome);
    forbiddenNode = makeLiveNode(forbiddenDevId, ownerId, asusHome);

    devicesMap = new Map([
      [asusId, makeDevice(asusId, ownerId, "Asus")],
      [forbiddenDevId, makeDevice(forbiddenDevId, ownerId, "SecretBox")],
      [hildaId, makeDevice(hildaId, ownerId, "Hilda")],
    ]);
    nodesMap = new Map([
      [asusId, asusNode],
      [forbiddenDevId, forbiddenNode],
      [hildaId, hildaNode],
    ]);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const makeTool = (maxBytes = 2 * 1024 * 1024) => {
    const bridge = createSandboxFileBridge({
      resolveHost: () => ({
        ok: true,
        mode: "auto",
        deviceId: hildaId,
        device: devicesMap.get(hildaId) as Device,
        node: hildaNode,
        runtime: "podman",
        isHubLocal: false,
      }),
      sign: async () => "sig",
    });
    const workspaceFor = (botId: BotId) =>
      join(hubDataDir, "bots", botId, "workspace");
    return {
      bridge,
      workspaceFor,
      tool: sandboxCopyTool({
        resolveDevice: (_u, handle) => {
          const lower = handle.toLowerCase();
          if (lower === "asus") return asusId;
          if (lower === "secretbox") return forbiddenDevId;
          return undefined;
        },
        getAccessibleDevice: (u, id) => {
          const dev = devicesMap.get(id);
          return dev && dev.userId === u ? dev : null;
        },
        getLiveNode: (id) => nodesMap.get(id),
        workspaceDir: (ctx) => ownerScratchDir(workspaceFor, ctx),
        sandboxFiles: bridge,
        maxBytes,
      }),
    };
  };

  const makeCtx = (
    bot: Bot,
    userId: UserId = ownerId,
    overrides: Partial<HubToolContext> = {},
  ): HubToolContext => ({
    userId,
    bot,
    tainted: false,
    signal: new AbortController().signal,
    ...overrides,
  });

  test("copies multi-chunk binary image/video from allowed device to sandbox /work, to workspace, and back to device bit-for-bit", async () => {
    const { tool, workspaceFor } = makeTool();
    const bot = makeBot();

    // 550 KB binary PNG payload (> 2 chunks).
    const png = new Uint8Array(550 * 1024 + 99);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    for (let i = 8; i < png.length; i++) png[i] = (i * 131 + 7) & 0xff;
    await writeFile(join(asusHome, "Pictures", "selfie.png"), png);

    // 1. Device -> isolated sandbox (/work)
    const toSandbox = await tool.run(
      { from: "asus", fromPath: "~/Pictures/selfie.png", to: "sandbox" },
      makeCtx(bot),
    );
    expect(toSandbox.status).toBe("ok");
    expect(toSandbox.taintSources).toEqual(["file"]);
    expect(toSandbox.output).toContain("sandbox:/work/selfie.png");
    const sandboxCopy = new Uint8Array(
      await readFile(
        join(hildaHome, SCRATCH_DIR, ownerId, scorseseId, "selfie.png"),
      ),
    );
    expect(sandboxCopy).toEqual(png);

    // 2. Sandbox (/work) -> Hub workspace (readable by native harness vision + send_file)
    const toWs = await tool.run(
      {
        from: "sandbox",
        fromPath: "/work/selfie.png",
        to: "workspace",
        toPath: "refs/still.png",
      },
      makeCtx(bot),
    );
    expect(toWs.status).toBe("ok");
    expect(toWs.output).toContain("refs/still.png");
    const wsCopy = new Uint8Array(
      await readFile(join(workspaceFor(scorseseId), "refs", "still.png")),
    );
    expect(wsCopy).toEqual(png);

    // 3. Hub workspace -> back out to allowed device (asus)
    const backToAsus = await tool.run(
      {
        from: "workspace",
        fromPath: "refs/still.png",
        to: "asus",
        toPath: "~/Pictures/X profile/avatar.png",
      },
      makeCtx(bot),
    );
    expect(backToAsus.status).toBe("ok");
    const asusOut = new Uint8Array(
      await readFile(join(asusHome, "Pictures", "X profile", "avatar.png")),
    );
    expect(asusOut).toEqual(png);
  });

  test("declares read risk (YOLO) into sandbox/workspace and write risk + approvalDevice when copying out to a real device", () => {
    const { tool } = makeTool();
    const bot = makeBot();
    expect(
      tool.riskFor?.(
        { from: "asus", fromPath: "~/a.png", to: "sandbox" },
        { userId: ownerId, bot },
      ),
    ).toBe("read");
    expect(
      tool.approvalDevice?.(
        { from: "asus", fromPath: "~/a.png", to: "sandbox" },
        { userId: ownerId, bot },
      ),
    ).toBeUndefined();
    expect(
      tool.riskFor?.(
        { from: "asus", fromPath: "~/a.png", to: "workspace" },
        { userId: ownerId, bot },
      ),
    ).toBe("read");
    expect(
      tool.riskFor?.(
        {
          from: "sandbox",
          fromPath: "/work/a.png",
          to: "asus",
          toPath: "~/a.png",
        },
        { userId: ownerId, bot },
      ),
    ).toBe("write");
    expect(
      tool.approvalDevice?.(
        {
          from: "sandbox",
          fromPath: "/work/a.png",
          to: "asus",
          toPath: "~/a.png",
        },
        { userId: ownerId, bot },
      ),
    ).toBe("asus");
  });

  test("rejects unallowed devices, size cap overflow, path traversal, and symlinks", async () => {
    const { tool } = makeTool(1024);
    const bot = makeBot();
    await writeFile(join(asusHome, "Videos", "big.mp4"), new Uint8Array(4096));
    await writeFile(join(asusHome, "Pictures", "real.png"), new Uint8Array(32));
    await symlink(
      join(asusHome, "Pictures", "real.png"),
      join(asusHome, "Pictures", "link.png"),
    );

    // Unallowed device (not in bot.allowedDevices).
    const unallowed = await tool.run(
      { from: "secretbox", fromPath: "~/Pictures/real.png", to: "sandbox" },
      makeCtx(bot),
    );
    expect(unallowed.status).toBe("error");
    expect(unallowed.error?.code).toBe("device_not_found");

    // Size limit exceeded.
    const tooBig = await tool.run(
      { from: "asus", fromPath: "~/Videos/big.mp4", to: "sandbox" },
      makeCtx(bot),
    );
    expect(tooBig.status).toBe("error");
    expect(tooBig.output).toContain("limit");

    // Path traversal in destination.
    const traversal = await tool.run(
      {
        from: "asus",
        fromPath: "~/Pictures/real.png",
        to: "sandbox",
        toPath: "../escape.png",
      },
      makeCtx(bot),
    );
    expect(traversal.status).toBe("error");
    expect(traversal.error?.code).toBe("path_outside_sandbox");

    // Symlink source rejected.
    const sym = await tool.run(
      { from: "asus", fromPath: "~/Pictures/link.png", to: "sandbox" },
      makeCtx(bot),
    );
    expect(sym.status).toBe("error");
    expect(sym.output.toLowerCase()).toMatch(/symbolic link|symlink/);
  });

  test("enforces strict cross-bot and multi-user isolation on workspace and sandbox", async () => {
    const { tool, workspaceFor } = makeTool();
    const botA = makeBot({ id: scorseseId });
    const botB = makeBot({ id: otherBotId });
    await writeFile(
      join(asusHome, "Pictures", "a.png"),
      new Uint8Array([9, 8, 7]),
    );

    // Bot A copies into its own workspace and sandbox.
    const rWs = await tool.run(
      {
        from: "asus",
        fromPath: "~/Pictures/a.png",
        to: "workspace",
        toPath: "secret-a.png",
      },
      makeCtx(botA, ownerId),
    );
    expect(rWs.status).toBe("ok");
    const rSb = await tool.run(
      {
        from: "asus",
        fromPath: "~/Pictures/a.png",
        to: "sandbox",
        toPath: "secret-a.png",
      },
      makeCtx(botA, ownerId),
    );
    expect(rSb.status).toBe("ok");

    // Bot B cannot read Bot A's workspace file or sandbox file.
    const botBWs = await tool.run(
      {
        from: "workspace",
        fromPath: "secret-a.png",
        to: "sandbox",
        toPath: "stolen.png",
      },
      makeCtx(botB, ownerId),
    );
    expect(botBWs.status).toBe("error");
    expect(botBWs.error?.code).toBe("not_found");

    const botBSb = await tool.run(
      {
        from: "sandbox",
        fromPath: "/work/secret-a.png",
        to: "workspace",
        toPath: "stolen.png",
      },
      makeCtx(botB, ownerId),
    );
    expect(botBSb.status).toBe("error");
    expect(botBSb.error?.code).toBe("not_found");

    // Another user (memberId) on shared Bot A cannot access owner's Hub workspace or owner's sandbox.
    const sharedBot = makeBot({ visibility: "shared" });
    const memberWs = await tool.run(
      {
        from: "workspace",
        fromPath: "secret-a.png",
        to: "sandbox",
        toPath: "stolen.png",
      },
      makeCtx(sharedBot, memberId),
    );
    expect(memberWs.status).toBe("error");
    expect(memberWs.error?.code).toBe("workspace_unavailable");

    const memberSb = await tool.run(
      {
        from: "sandbox",
        fromPath: "/work/secret-a.png",
        to: "sandbox",
        toPath: "stolen.png",
      },
      makeCtx(sharedBot, memberId),
    );
    expect(memberSb.status).toBe("error");
    expect(memberSb.error?.code).toBe("not_found");

    // Confirm Bot A's workspace still has only its own file.
    expect(
      new Uint8Array(
        await readFile(join(workspaceFor(scorseseId), "secret-a.png")),
      ),
    ).toEqual(new Uint8Array([9, 8, 7]));
  });
});
