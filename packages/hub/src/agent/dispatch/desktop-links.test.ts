import { describe, expect, test } from "bun:test";
import { desktopTool } from "@bokybot/node/tools";
import {
  DesktopBoxId,
  type DeviceId,
  newId,
  sandboxDesktopBoxId,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { memoryStorage, seedTenant } from "../../../testing/storage/testing.ts";
import { silentLogger } from "../../log.ts";
import type { DeviceDirectory } from "../../nodes/index.ts";
import type { ToolCallRequest, ToolResult } from "../../nodes/router.ts";
import { createEventStream, type EventInput } from "../../stream/index.ts";
import { createAgentLoop } from "../loop.ts";
import { extractRunningDesktopBoxIds } from "./desktop-links.ts";

const { MockLlm, reply } = mockLlm;

describe("extractRunningDesktopBoxIds", () => {
  test("extracts box ids from start and open running outputs", () => {
    expect(
      extractRunningDesktopBoxIds(
        "start",
        "The desktop box is running (dsb_hilda0001). An Open desktop button is shown to the user right in chat.",
      ),
    ).toEqual([DesktopBoxId.parse("dsb_hilda0001")]);

    expect(
      extractRunningDesktopBoxIds(
        "start",
        "The desktop is already running (dsb_hilda0002). An Open desktop button is shown to the user right in chat.",
      ),
    ).toEqual([DesktopBoxId.parse("dsb_hilda0002")]);

    expect(
      extractRunningDesktopBoxIds(
        "open",
        "The desktop is running (dsb_hilda0003). An Open desktop button is shown to the user right in chat.",
      ),
    ).toEqual([DesktopBoxId.parse("dsb_hilda0003")]);

    // Back-compat with older nodes whose `open` response omitted `(<boxId>)`.
    expect(
      extractRunningDesktopBoxIds(
        "open",
        "The desktop is running. To let the person finish something...",
        "dsb_legacy0001",
      ),
    ).toEqual([DesktopBoxId.parse("dsb_legacy0001")]);
  });

  test("extracts only running boxes from status and ignores pulling/stopped/error", () => {
    expect(
      extractRunningDesktopBoxIds(
        "status",
        [
          "Desktops on this device:",
          "- dsb_stopped01: stopped",
          "- dsb_pulling01: pulling, 42% downloaded",
          "- dsb_running01: running",
          "- dsb_error0001: error",
        ].join("\n"),
      ),
    ).toEqual([DesktopBoxId.parse("dsb_running01")]);

    expect(
      extractRunningDesktopBoxIds(
        "start",
        "The desktop image is still downloading (42%). Call status to check on it.",
      ),
    ).toEqual([]);

    expect(
      extractRunningDesktopBoxIds(
        "screenshot",
        "screenshot of the desktop (1920x1080) running (dsb_ignored01)",
      ),
    ).toEqual([]);
  });
});

describe("inline Open Desktop links on chat messages", () => {
  function makeHarness(
    toolOutputs: Record<string, string>,
    llmReplies: ReturnType<typeof reply>[],
  ) {
    const storage = memoryStorage();
    const tenant = seedTenant(storage, "Owner", "owner");

    const bot = storage.bots.update(tenant.user.id, tenant.bot.id, {
      tools: ["desktop"],
      allowedDevices: "all",
      sandbox: { mode: "host" },
    });
    if (!bot) throw new Error("bot missing");

    const emitted: EventInput[] = [];
    const real = createEventStream({ storage, logger: silentLogger });
    const stream = {
      ...real,
      commit: <T>(
        fn: (emit: Parameters<Parameters<typeof real.commit>[0]>[0]) => T,
      ) =>
        real.commit((emit) =>
          fn((userId, event) => {
            emitted.push(event);
            emit(userId, event);
          }),
        ),
    };

    const directory = (userId: UserId): DeviceDirectory => {
      const handles =
        userId === tenant.user.id
          ? [{ handle: "hilda", device: tenant.device, shared: false }]
          : [];
      return {
        handles,
        online: handles,
        prompt: () => handles.map((h) => `- ${h.handle}`).join("\n"),
        resolve: (h) => handles.find((x) => x.handle === h)?.device.id ?? null,
      };
    };

    const router = {
      call: async (req: ToolCallRequest): Promise<ToolResult> => {
        const callId = newId("toolCall") as ToolCallId;
        const deviceId = (req.deviceId ?? tenant.device.id) as DeviceId;
        await req.beforeDispatch?.({
          callId,
          deviceId,
          ownerId: tenant.user.id,
          tool: req.tool,
          risk: req.risk,
          issuedAt: 0,
          expiresAt: 0,
          timeoutMs: 1000,
        });
        const action = String((req.args as { action?: unknown }).action ?? "");
        return {
          callId,
          deviceId,
          status: "ok",
          output: toolOutputs[action] ?? "",
          truncated: false,
          durationMs: 3,
        };
      },
    };

    const llm = new MockLlm(llmReplies);
    const loop = createAgentLoop({
      storage,
      stream,
      router,
      devices: directory,
      provider: () => ({ llm, model: "mock-1" }),
      tools: [desktopTool],
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    });

    return { storage, tenant, emitted, loop };
  }

  test("attaches MessageDesktop on direct chat turn when bot starts or opens a running desktop", async () => {
    const h = makeHarness(
      {
        start:
          "The desktop box is running (dsb_hilda0001). An Open desktop button is shown to the user right in chat.",
      },
      [
        reply({
          toolCalls: [
            {
              callId: "call_start_1",
              name: "desktop",
              args: { action: "start" },
            },
          ],
        }),
        reply({ text: "Your desktop is ready — tap below to open it." }),
      ],
    );

    const sent = await h.loop.send(h.tenant.user.id, {
      conversationId: h.tenant.conversation.id,
      text: "Start a desktop for me",
      originDeviceId: h.tenant.device.id,
    });
    const run = await sent.done;

    const finalMsg = h.storage.messages.finalForRun(
      h.tenant.user.id,
      h.tenant.conversation.id,
      run.id,
    );
    expect(finalMsg?.desktops).toEqual([
      {
        deviceId: h.tenant.device.id,
        boxId: DesktopBoxId.parse("dsb_hilda0001"),
        deviceName: h.tenant.device.name,
      },
    ]);

    const createdEvent = h.emitted.find(
      (e) => e.type === "message.created" && e.data.message.id === finalMsg?.id,
    );
    expect(createdEvent?.type).toBe("message.created");
    if (createdEvent?.type === "message.created") {
      expect(createdEvent.data.message.desktops).toEqual(finalMsg?.desktops);
    }
  });

  test("does not attach a desktop link when start is still pulling the image", async () => {
    const h = makeHarness(
      {
        start:
          "The desktop image is still downloading (35%). Call status to check on it.",
      },
      [
        reply({
          toolCalls: [
            {
              callId: "call_pull_1",
              name: "desktop",
              args: { action: "start" },
            },
          ],
        }),
        reply({ text: "Still downloading the desktop image (35%)." }),
      ],
    );

    const sent = await h.loop.send(h.tenant.user.id, {
      conversationId: h.tenant.conversation.id,
      text: "Start a desktop",
      originDeviceId: h.tenant.device.id,
    });
    const run = await sent.done;

    const finalMsg = h.storage.messages.finalForRun(
      h.tenant.user.id,
      h.tenant.conversation.id,
      run.id,
    );
    expect(finalMsg?.desktops).toBeUndefined();
    expect(
      h.storage.messages.get(h.tenant.user.id, finalMsg?.id ?? newId("message"))
        ?.desktops,
    ).toBeUndefined();
  });

  test("attaches sandbox MessageDesktop without leaking host deviceId for a Sandboxed bot", async () => {
    const storage = memoryStorage();
    const tenant = seedTenant(storage, "Owner", "owner");
    const bot = storage.bots.update(tenant.user.id, tenant.bot.id, {
      tools: ["desktop"],
      allowedDevices: [],
      sandbox: { mode: "sandboxed" },
    });
    if (!bot) throw new Error("bot missing");

    const expectedBoxId = await sandboxDesktopBoxId(bot.id, tenant.user.id);
    const registered: Array<{ boxId: DesktopBoxId; deviceId: DeviceId }> = [];
    const router = {
      call: async (req: ToolCallRequest): Promise<ToolResult> => {
        const callId = newId("toolCall") as ToolCallId;
        const deviceId = (req.deviceId ?? tenant.device.id) as DeviceId;
        await req.beforeDispatch?.({
          callId,
          deviceId,
          ownerId: tenant.user.id,
          tool: req.tool,
          risk: req.risk,
          issuedAt: 0,
          expiresAt: 0,
          timeoutMs: 1000,
        });
        return {
          callId,
          deviceId,
          status: "ok",
          output: `The desktop box is running (${expectedBoxId}). An Open desktop button is shown to the user right in chat.`,
          truncated: false,
          durationMs: 3,
        };
      },
    };
    const llm = new MockLlm([
      reply({
        toolCalls: [
          { callId: "call_sb_1", name: "desktop", args: { action: "start" } },
        ],
      }),
      reply({ text: "Your sandbox desktop is ready." }),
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
        deviceId: tenant.device.id,
        device: tenant.device,
        node: {
          userId: tenant.user.id,
          deviceId: tenant.device.id,
          tools: new Set(["desktop"]),
          mcp: new Map(),
          mcpListed: [],
          connectedAt: 0,
          features: new Set(),
          conn: {} as never,
        },
        runtime: "podman",
        isHubLocal: false,
      }),
      registerSandboxDesktop: (entry) => {
        registered.push({ boxId: entry.boxId, deviceId: entry.deviceId });
      },
      provider: () => ({ llm, model: "mock-1" }),
      tools: [desktopTool],
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    });

    const sent = await loop.send(tenant.user.id, {
      conversationId: tenant.conversation.id,
      text: "Open your sandbox desktop",
    });
    const run = await sent.done;
    const finalMsg = storage.messages.finalForRun(
      tenant.user.id,
      tenant.conversation.id,
      run.id,
    );
    expect(finalMsg?.desktops).toEqual([
      {
        boxId: expectedBoxId,
        sandbox: true,
        deviceName: "Sandbox",
      },
    ]);
    expect(registered).toContainEqual({
      boxId: expectedBoxId,
      deviceId: tenant.device.id,
    });
  });
});
