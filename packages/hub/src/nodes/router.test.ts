import { afterEach, describe, expect, test } from "bun:test";
import {
  type Attachment,
  type AttachmentId,
  type BotId,
  type DeviceId,
  ErrorCode,
  encodeNotification,
  encodeRequest,
  NodeToHub,
  newId,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import {
  ALICE,
  BOB,
  BOB_PC,
  eventually,
  LAPTOP,
  NOWHERE,
  PC,
  startTestbed,
  type Testbed,
  TOKENS,
} from "../../testing/nodes/testbed.ts";
import type { AttachmentStore } from "../attachments/store.ts";
import type { NodeConnection } from "../connection.ts";
import { type ToolProgress, ToolRouteError } from "./index.ts";

const beds: Testbed[] = [];
afterEach(async () => {
  await Promise.all(beds.splice(0).map((b) => b.stop()));
});
async function bed(options: Parameters<typeof startTestbed>[0] = {}) {
  const b = await startTestbed(options);
  beds.push(b);
  return b;
}

const shell = (command: string) => ({
  tool: "shell",
  args: { command },
  risk: "exec" as const,
});

async function routeError(p: Promise<unknown>): Promise<ToolRouteError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ToolRouteError) return err;
    throw err;
  }
  throw new Error("expected the call to be refused");
}

describe("routing", () => {
  test("a call with no device goes to the default device and resolves with the node's result", async () => {
    const b = await bed();
    const node = await b.connect(TOKENS.pc);
    const progress: ToolProgress[] = [];

    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      defaultDeviceId: PC,
      ...shell("echo hi"),
      onProgress: (p) => {
        progress.push(p);
      },
    });

    expect(result).toMatchObject({
      deviceId: PC,
      status: "ok",
      output: "hi\n",
      exitCode: 0,
      truncated: false,
    });
    const [call] = node.calls;
    expect(call?.params).toMatchObject({
      callId: result.callId,
      deviceId: PC,
      tool: "shell",
      args: { command: "echo hi" },
      risk: "exec",
    });
    expect(call?.params.expiresAt).toBeGreaterThan(call?.params.issuedAt ?? 0);
    expect(result.callId).toMatch(/^call_/);
    expect(progress.map((p) => p.data)).toEqual(["hi\n"]);
    expect(b.service.router.pendingCount()).toBe(0);
  });

  test("an explicit device wins over the default", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc);
    const laptop = await b.connect(TOKENS.laptop);
    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: LAPTOP,
      defaultDeviceId: PC,
      ...shell("true"),
    });
    expect(result.deviceId).toBe(LAPTOP);
    expect(laptop.calls).toHaveLength(1);
    expect(pc.calls).toHaveLength(0);
  });

  test("the call names the bot, so a node can keep per-bot state apart", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc);
    await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      defaultDeviceId: PC,
      botId: "bot_router0001" as BotId,
      ...shell("true"),
    });
    expect(pc.calls[0]?.params.bot).toBe("bot_router0001" as BotId);
  });

  test("an explicit device the user can't reach never falls back to the default", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc);
    const err = await routeError(
      b.service.router.call({
        allowedDevices: "all",
        userId: ALICE,
        deviceId: NOWHERE,
        defaultDeviceId: PC,
        ...shell("true"),
      }),
    );
    expect(err.code).toBe("device_not_found");
    expect(pc.calls).toHaveLength(0);
  });

  test("no device and no default is refused with no_device", async () => {
    const b = await bed();
    await b.connect(TOKENS.pc);
    expect(
      (
        await routeError(
          b.service.router.call({
            allowedDevices: "all",
            userId: ALICE,
            ...shell("x"),
          }),
        )
      ).code,
    ).toBe("no_device");
  });

  test("an accessible device that isn't connected is device_offline", async () => {
    const b = await bed();
    expect(
      (
        await routeError(
          b.service.router.call({
            allowedDevices: "all",
            userId: ALICE,
            deviceId: LAPTOP,
            ...shell("x"),
          }),
        )
      ).code,
    ).toBe("device_offline");
  });

  test("a sharee can run a tool on a device shared with them", async () => {
    const b = await bed();
    b.storage.devices.upsertShare(ALICE, {
      deviceId: PC,
      recipientUserId: BOB,
      level: "trusted",
      scope: "whole",
      allowedFolders: null,
      at: 2000,
    });
    await b.connect(TOKENS.pc);
    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: BOB,
      deviceId: PC,
      ...shell("whoami"),
    });
    expect(result.output).toBe("alice\n");
  });

  test("a device outside the bot's allowedDevices is refused like a missing one", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc);
    const err = await routeError(
      b.service.router.call({
        userId: ALICE,
        deviceId: PC,
        allowedDevices: [LAPTOP],
        ...shell("true"),
      }),
    );
    expect(err.code).toBe("device_not_found");
    expect(pc.calls).toHaveLength(0);
  });

  test("a tool the node didn't advertise is refused before anything is sent", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc, { tools: ["files_list"] });
    const err = await routeError(
      b.service.router.call({
        allowedDevices: "all",
        userId: ALICE,
        deviceId: PC,
        ...shell("x"),
      }),
    );
    expect(err.code).toBe("unknown_tool");
    expect(pc.calls).toHaveLength(0);
  });

  test("an mcp_ name a node put in its hello is refused: it routes only as a pinned MCP tool", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc, { tools: ["mcp_files_read"] });
    const err = await routeError(
      b.service.router.call({
        allowedDevices: "all",
        userId: ALICE,
        deviceId: PC,
        tool: "mcp_files_read",
        args: {},
        risk: "exec",
      }),
    );
    expect(err.code).toBe("unknown_tool");
    expect(pc.calls).toHaveLength(0);
  });

  test("UnknownTool, WrongDevice and Conflict from the node reject with their own codes", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc);
    for (const [rpc, code] of [
      [ErrorCode.UnknownTool, "unknown_tool"],
      [ErrorCode.WrongDevice, "wrong_device"],
      [ErrorCode.Conflict, "conflict"],
      [ErrorCode.Internal, "refused"],
    ] as const) {
      pc.errors.shell = {
        kind: "rpc_error",
        code: rpc,
        message: "SECRET-NODE-TEXT",
      };
      const err = await routeError(
        b.service.router.call({
          allowedDevices: "all",
          userId: ALICE,
          deviceId: PC,
          ...shell("x"),
        }),
      );
      expect(err.code).toBe(code);
      expect(err.rpcCode).toBe(rpc);
      // Node text is untrusted and never becomes the error message.
      expect(err.message).not.toContain("SECRET-NODE-TEXT");
    }
    expect(b.service.router.pendingCount()).toBe(0);
  });

  test("an invalid timeout is refused", async () => {
    const b = await bed();
    await b.connect(TOKENS.pc);
    for (const timeoutMs of [0, -1, 1.5, Number.NaN]) {
      expect(
        (
          await routeError(
            b.service.router.call({
              allowedDevices: "all",
              userId: ALICE,
              deviceId: PC,
              ...shell("x"),
              timeoutMs,
            }),
          )
        ).code,
      ).toBe("invalid_request");
    }
  });

  test("calls past maxConcurrentPerDevice are refused as busy", async () => {
    const b = await bed({ maxConcurrentPerDevice: 1 });
    await b.connect(TOKENS.pc, { latencyMs: 100 });
    const first = b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("true"),
    });
    const err = await routeError(
      b.service.router.call({
        allowedDevices: "all",
        userId: ALICE,
        deviceId: PC,
        ...shell("true"),
      }),
    );
    expect(err.code).toBe("busy");
    expect((await first).status).toBe("ok");
  });

  test("beforeDispatch sees the callId the node gets, and a throw there sends nothing", async () => {
    const b = await bed();
    b.storage.devices.upsertShare(ALICE, {
      deviceId: PC,
      recipientUserId: BOB,
      level: "trusted",
      scope: "whole",
      allowedFolders: null,
      at: 2000,
    });
    const pc = await b.connect(TOKENS.pc);
    let seen: ToolCallId | undefined;
    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: BOB,
      deviceId: PC,
      ...shell("true"),
      beforeDispatch: (info) => {
        seen = info.callId;
        expect(info.ownerId).toBe(ALICE);
      },
    });
    expect(seen).toBe(result.callId);
    expect(pc.calls[0]?.params.callId).toBe(result.callId);

    const boom = new Error("audit store down");
    await expect(
      b.service.router.call({
        allowedDevices: "all",
        userId: ALICE,
        deviceId: PC,
        ...shell("true"),
        beforeDispatch: () => {
          throw boom;
        },
      }),
    ).rejects.toBe(boom);
    expect(pc.calls).toHaveLength(1);
  });

  test("the callId comes from the injected generator", async () => {
    const b = await bed({
      newCallId: () => "call_fixed000001" as ToolCallId,
    });
    await b.connect(TOKENS.pc);
    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("true"),
    });
    expect(result.callId).toBe("call_fixed000001" as ToolCallId);
  });
});

describe("timeouts and cancel", () => {
  test("a node that never answers is timed out by the hub, which sends tool.cancel", async () => {
    const b = await bed({ resultGraceMs: 20 });
    const pc = await b.connect(TOKENS.pc, {
      errors: { shell: { kind: "never_answer" } },
    });
    const started = Date.now();
    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("sleep"),
      timeoutMs: 60,
    });
    expect(result.status).toBe("timeout");
    expect(result.error?.code).toBe("timeout");
    expect(Date.now() - started).toBeGreaterThanOrEqual(60);
    await eventually(() => pc.cancels.length === 1);
    expect(pc.cancels[0]).toMatchObject({
      callId: result.callId,
      reason: "timeout",
    });
  });

  test("the node's own timeout result wins over the hub's within the grace period", async () => {
    // Generous: the node's result normally lands within milliseconds; this bounds a loaded CI box.
    const b = await bed({ resultGraceMs: 3_000 });
    await b.connect(TOKENS.pc, {
      fixtures: {
        shell: async (_args, ctx) => {
          ctx.progress("stdout", "partial");
          await ctx.sleep(10_000);
          return "never";
        },
      },
    });
    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("slow"),
      timeoutMs: 50,
    });
    expect(result.status).toBe("timeout");
    // The node's own report, not the hub's stand-in ("no result within ...").
    expect(result.error?.message).toContain("exceeded");
  });

  test("aborting the signal sends tool.cancel and resolves with the node's cancelled result", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc, {
      fixtures: {
        shell: async (_args, ctx) => {
          await ctx.sleep(5_000);
          return "never";
        },
      },
    });
    const controller = new AbortController();
    const pending = b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("slow"),
      signal: controller.signal,
    });
    await pc.waitForCall("shell");
    controller.abort();
    const result = await pending;
    expect(result.status).toBe("cancelled");
    expect(pc.cancels[0]).toMatchObject({
      callId: result.callId,
      reason: "run_cancelled",
      running: true,
    });
    // The node's own result was accepted, so its resend is not outstanding.
    await pc.waitForResult(result.callId, { acked: true });
  });

  test("a cancel the node ignores still ends the call after cancelGraceMs", async () => {
    const b = await bed({ cancelGraceMs: 30 });
    const pc = await b.connect(TOKENS.pc, {
      errors: { shell: { kind: "never_answer" } },
    });
    const controller = new AbortController();
    const pending = b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("wedged"),
      signal: controller.signal,
    });
    await pc.waitForCall("shell");
    controller.abort();
    const result = await pending;
    expect(result.status).toBe("cancelled");
    expect(b.service.router.pendingCount()).toBe(0);
  });

  test("an already-aborted signal is refused before anything is sent", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc);
    const err = await routeError(
      b.service.router.call({
        allowedDevices: "all",
        userId: ALICE,
        deviceId: PC,
        ...shell("x"),
        signal: AbortSignal.abort(),
      }),
    );
    expect(err.code).toBe("cancelled");
    expect(pc.calls).toHaveLength(0);
  });
});

describe("reconnects", () => {
  test("a node that drops mid-call, reconnects and resends the result completes the call", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc, {
      reconnect: { initialMs: 10 },
      errors: { shell: { kind: "drop_connection", at: "before_result" } },
    });
    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("echo survived"),
      timeoutMs: 5_000,
    });
    expect(result.status).toBe("ok");
    expect(result.output).toBe("survived\n");
    expect(pc.connections).toBe(2);
    await pc.waitForResult(result.callId, { acked: true });
  });

  test("a result resent after its ack was lost is acked again and delivered only once", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc, {
      reconnect: { initialMs: 10 },
      errors: { shell: { kind: "drop_connection", at: "after_result" } },
    });
    let resolved = 0;
    const result = await b.service.router
      .call({
        allowedDevices: "all",
        userId: ALICE,
        deviceId: PC,
        ...shell("echo once"),
        timeoutMs: 5_000,
      })
      .then((r) => {
        resolved++;
        return r;
      });
    expect(result.output).toBe("once\n");
    await pc.waitForResult(result.callId, { acked: true });
    expect(resolved).toBe(1);
  });

  test("a node that is gone at the timeout leaves the call ending as timeout", async () => {
    const b = await bed({ resultGraceMs: 10 });
    const pc = await b.connect(TOKENS.pc, {
      errors: { shell: { kind: "drop_connection", at: "accepted" } },
    });
    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("echo lost"),
      timeoutMs: 80,
    });
    expect(result.status).toBe("timeout");
    expect(pc.connected).toBe(false);
  });
});

describe("progress", () => {
  test("duplicate chunks are forwarded once and stale ones are dropped", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc, {
      fixtures: {
        shell: async (_args, ctx) => {
          await ctx.sleep(150);
          return "done";
        },
      },
    });
    const got: number[] = [];
    const pending = b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("x"),
      onProgress: (p) => {
        got.push(p.chunk);
      },
    });
    const call = await pc.waitForCall("shell");
    for (const chunk of [0, 0, 1, 0, 2, 2]) {
      pc.sendRaw(
        encodeNotification(NodeToHub, "tool.progress", {
          callId: call.params.callId,
          chunk,
          stream: "stdout",
          data: `c${chunk}`,
        }),
      );
    }
    await pending;
    expect(got).toEqual([0, 1, 2]);
  });

  test("forwarding stops after maxProgressChunks", async () => {
    const b = await bed({ maxProgressChunks: 3 });
    await b.connect(TOKENS.pc, {
      fixtures: {
        shell: (_args, ctx) => {
          for (let i = 0; i < 10; i++) ctx.progress("stdout", `${i}`);
          return "done";
        },
      },
    });
    const got: string[] = [];
    await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("x"),
      onProgress: (p) => {
        got.push(p.data);
      },
    });
    expect(got).toEqual(["0", "1", "2"]);
  });

  test("a throwing onProgress doesn't break the call", async () => {
    const b = await bed();
    await b.connect(TOKENS.pc);
    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("echo still"),
      onProgress: () => {
        throw new Error("consumer bug");
      },
    });
    expect(result.output).toBe("still\n");
  });
});

describe("shutdown", () => {
  test("close() ends pending calls as cancelled and tells the node", async () => {
    const b = await bed();
    const pc = await b.connect(TOKENS.pc, {
      errors: { shell: { kind: "never_answer" } },
    });
    const pending = b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("x"),
    });
    await pc.waitForCall("shell");
    b.service.close();
    const result = await pending;
    expect(result).toMatchObject({
      status: "cancelled",
      error: { code: "shutdown" },
    });
    await eventually(() => pc.cancels.length === 1);
    expect(pc.cancels[0]?.reason).toBe("shutdown");
  });
});

describe("device prompt", () => {
  test("lists only online devices the user may target, marks shared and default ones", async () => {
    const b = await bed();
    await b.connect(TOKENS.pc);
    await b.connect(TOKENS.bobPc);

    const alice = b.service.devicePrompt(ALICE, { defaultDeviceId: PC });
    expect(alice).toContain('"name":"Alice PC"');
    expect(alice).toContain('"default":true');
    expect(alice).not.toContain("Alice Laptop"); // offline
    expect(alice).not.toContain("Bob PC"); // not hers

    const bob = b.service.devicePrompt(BOB);
    expect(bob).toContain('"name":"Alice PC"');
    expect(bob).toContain('"shared":true');
    expect(bob).toContain('"name":"Bob PC"');
    expect(b.service.onlineDevices(BOB).map((d) => d.id)).toEqual([PC, BOB_PC]);
  });
});

test("a tool.result request over the wire is always acked", async () => {
  const b = await bed();
  const pc = await b.connect(TOKENS.pc);
  // Unknown callId: acked and dropped, never an error a node could probe with.
  pc.sendRaw(
    encodeRequest(NodeToHub, "tool.result", 99_999, {
      callId: "call_unknown00000" as ToolCallId,
      status: "ok",
      output: "",
      durationMs: 0,
    }),
  );
  await eventually(() =>
    b.logs.some((l) => l.includes("this device never received")),
  );
});

// ── U-23: image references are claimed for the run's user, and dropped when the call ends ──

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngBytes = (size = 16): Buffer =>
  Buffer.concat([PNG_MAGIC, Buffer.alloc(Math.max(0, size - 8), 7)]);

/** A stand-in connection for staging an upload the test acts out, only its device matters. */
const standIn = (deviceId: DeviceId): NodeConnection =>
  ({ identity: { deviceId }, closed: false }) as unknown as NodeConnection;

function stubAttachments(over: Partial<AttachmentStore> = {}): AttachmentStore {
  return {
    put: async () => ({ id: newId("attachment"), received: 0 }),
    claim: async () => [],
    dropConnection: () => {},
    dropCall: () => {},
    remove: async () => false,
    get: () => null,
    fileFor: () => "",
    ...over,
  } as unknown as AttachmentStore;
}

describe("U-23 image references on a tool result (INV-03)", () => {
  test("on a shared device the image belongs to the run's user, not the device owner", async () => {
    const claims: { userId: UserId; deviceId: DeviceId }[] = [];
    const stored: Attachment = {
      id: newId("attachment"),
      mediaType: "image/png",
      size: 12,
    };
    const stub = stubAttachments({
      claim: async (userId, deviceId) => {
        claims.push({ userId, deviceId });
        return [stored];
      },
    });
    const b = await bed({ attachments: stub });
    const node = await b.connect(TOKENS.pc);
    b.storage.devices.upsertShare(ALICE, {
      deviceId: PC,
      recipientUserId: BOB,
      level: "trusted",
      scope: "whole",
      allowedFolders: null,
      at: 2000,
    });
    node.fixtures.shell = () => ({
      output: "ok",
      attachments: [stored],
    });

    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: BOB,
      deviceId: PC,
      ...shell("true"),
    });
    // BOB runs on Alice's device: the claim is BOB's, never the device owner's.
    expect(claims).toEqual([{ userId: BOB, deviceId: PC }]);
    expect(result.attachments).toEqual([stored]);
  });

  test("a forged id is dropped while a real upload for the call is claimed", async () => {
    const b = await bed();
    const node = await b.connect(TOKENS.pc);
    const bytes = pngBytes();
    let real: AttachmentId | undefined;
    node.fixtures.shell = async (_args, ctx) => {
      const put = await b.attachments.put(
        standIn(PC),
        {
          callId: ctx.call.callId,
          chunk: 0,
          data: bytes.toString("base64"),
          last: true,
          mediaType: "image/png",
          size: bytes.length,
          name: "shot.png",
        },
        () => true,
      );
      real = put.id;
      return {
        output: "ok",
        attachments: [
          // Never uploaded: the Hub must not invent it.
          { id: newId("attachment"), mediaType: "image/png", size: 12 },
          { id: put.id, mediaType: "image/png", size: bytes.length },
        ],
      };
    };

    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("true"),
    });
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments?.[0]?.id).toBe(real);
  });

  test("a finished call's staged uploads are dropped by the router", async () => {
    const dropped: ToolCallId[] = [];
    const stub = stubAttachments({
      dropCall: (id) => {
        dropped.push(id);
      },
    });
    const b = await bed({ attachments: stub });
    await b.connect(TOKENS.pc);
    const result = await b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("true"),
    });
    expect(dropped).toContain(result.callId);
  });

  test("images stored after the call already ended are deleted again (review 5)", async () => {
    let signalStarted = () => {};
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let releaseClaim = () => {};
    const hold = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    const removed: { userId: UserId; id: AttachmentId }[] = [];
    const stored: Attachment = {
      id: newId("attachment"),
      mediaType: "image/png",
      size: 12,
    };
    const stub = stubAttachments({
      claim: async () => {
        signalStarted();
        await hold;
        return [stored];
      },
      remove: async (userId, id) => {
        removed.push({ userId, id });
        return true;
      },
    });
    const b = await bed({ attachments: stub });
    const node = await b.connect(TOKENS.pc);
    node.fixtures.shell = () => ({ output: "ok", attachments: [stored] });

    const call = b.service.router.call({
      allowedDevices: "all",
      userId: ALICE,
      deviceId: PC,
      ...shell("true"),
    });
    // The result reached the router and the claim (which stores files) is in flight.
    await started;
    // The call ends while the claim is still awaited.
    b.service.router.close();
    releaseClaim();
    await call;
    // Whatever was stored must go, owned by a run that no longer exists.
    await eventually(() => removed.length === 1);
    expect(removed).toEqual([{ userId: ALICE, id: stored.id }]);
  });
});
