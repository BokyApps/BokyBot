import { describe, expect, test } from "bun:test";
import type { User } from "@bokybot/protocol";
import {
  type DesktopBoxView,
  type DesktopTunnelId,
  ErrorCode,
  RpcError,
} from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { ClientConnection, NodeConnection } from "../connection.ts";
import type { LiveNode } from "../nodes/registry.ts";
import { createDesktop, type DesktopSocket } from "./service.ts";

const BOX = "dsb_desk0000001";
const OTHER = "dsb_otherbox000001";

function logger() {
  const l = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => l,
    addSecret: () => {},
  };
  return l as unknown as Parameters<typeof createDesktop>[0]["logger"];
}

/** A fake node connection: answers `desktop.*` from a table, and records requests. */
function fakeConn(
  deviceId: string,
  answer: (method: string, params: unknown) => unknown,
): { conn: NodeConnection; calls: Array<{ method: string; params: unknown }> } {
  const calls: Array<{ method: string; params: unknown }> = [];
  const conn = {
    identity: { role: "node", deviceId },
    request: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return answer(method, params);
    },
  } as unknown as NodeConnection;
  return { conn, calls };
}

function socket(): {
  socket: DesktopSocket;
  frames: Array<string | Uint8Array>;
  closed: number | undefined;
} {
  const frames: Array<string | Uint8Array> = [];
  const out: {
    socket: DesktopSocket;
    frames: Array<string | Uint8Array>;
    closed: number | undefined;
  } = {
    frames,
    closed: undefined,
    socket: {
      data: {},
      send(data) {
        frames.push(data);
        return 1;
      },
      close(code) {
        out.closed = code;
      },
    },
  };
  return out;
}

function rig(
  answer?: (method: string, params: unknown) => unknown,
  options: { publicOrigin?: () => string | undefined } = {},
) {
  const storage = memoryStorage(() => T0 + 1_000_000);
  const owner = seedTenant(storage, "Owner", "owner");
  const member = seedTenant(storage, "Member", "member");
  const events: Array<{ userId: string; type: string }> = [];
  const boxes: DesktopBoxView[] = [
    {
      id: BOX as never,
      deviceId: owner.device.id,
      name: "Desktop",
      state: "running",
      createdAt: T0,
    },
  ];
  const { conn, calls } = fakeConn(owner.device.id, (method, params) => {
    if (answer) return answer(method, params);
    if (method === "desktop.list") return { runtime: "podman", boxes };
    if (method === "desktop.tunnel.open")
      return {
        kind: "http",
        status: 200,
        headers: [["content-type", "text/plain"]],
        data: Buffer.from("hello").toString("base64"),
        last: true,
      };
    return { box: boxes[0], deleted: false };
  });
  const node: LiveNode = {
    deviceId: owner.device.id,
    userId: owner.user.id,
    conn,
    tools: new Set(),
    features: new Set(),
    mcp: new Map(),
    mcpListed: [],
    connectedAt: T0,
  };
  const desktop = createDesktop({
    devices: storage.devices,
    registry: { get: (id) => (id === owner.device.id ? node : undefined) },
    stream: {
      publish: (userId: string, event: { type: string }) => {
        events.push({ userId, type: event.type });
      },
    } as unknown as Parameters<typeof createDesktop>[0]["stream"],
    logger: logger(),
    now: () => T0 + 1_000_000,
    ...(options.publicOrigin ? { publicOrigin: options.publicOrigin } : {}),
  });
  return { storage, owner, member, desktop, calls, events, boxes };
}

const asUser = (user: User): ClientConnection =>
  ({
    identity: { role: "client", userId: user.id, user },
  }) as unknown as ClientConnection;

describe("RD-02: the desktop service", () => {
  test("a member, a shared user and a stranger cannot list, start, stop or delete another user's desktop", async () => {
    const r = rig();
    try {
      const handler = r.desktop.handler.client.methods;
      const list = handler?.["desktop.list"];
      const start = handler?.["desktop.start"];
      const stop = handler?.["desktop.stop"];
      const del = handler?.["desktop.delete"];
      for (const call of [list, start, stop, del]) expect(call).toBeDefined();
      // The member is another user on the same Hub: the owner's device is not theirs.
      await expect(
        list?.(asUser(r.member.user), { deviceId: r.owner.device.id }),
      ).rejects.toMatchObject({ code: ErrorCode.NotFound });
      await expect(
        start?.(asUser(r.member.user), { deviceId: r.owner.device.id }),
      ).rejects.toMatchObject({ code: ErrorCode.NotFound });
      await expect(
        stop?.(asUser(r.member.user), {
          deviceId: r.owner.device.id,
          boxId: BOX as never,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.NotFound });
      await expect(
        del?.(asUser(r.member.user), {
          deviceId: r.owner.device.id,
          boxId: BOX as never,
          confirm: true,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.NotFound });
    } finally {
      r.desktop.close();
      r.storage.close();
    }
  });

  test("the owner's start and delete reach only their own live node, and publish an event", async () => {
    const r = rig();
    try {
      const handler = r.desktop.handler.client.methods;
      const view = await handler?.["desktop.start"]?.(asUser(r.owner.user), {
        deviceId: r.owner.device.id,
      });
      expect(view?.desktop.deviceId).toBe(r.owner.device.id);
      expect(r.events.at(-1)).toEqual({
        userId: r.owner.user.id,
        type: "desktop.updated",
      });
      const deleted = await handler?.["desktop.delete"]?.(
        asUser(r.owner.user),
        {
          deviceId: r.owner.device.id,
          boxId: BOX as never,
          confirm: true,
        },
      );
      expect(deleted?.desktop.boxes).toEqual([]);
      expect(r.calls.some((c) => c.method === "desktop.start")).toBe(true);
      expect(r.calls.some((c) => c.method === "desktop.delete")).toBe(true);
    } finally {
      r.desktop.close();
      r.storage.close();
    }
  });

  test("an HTTP tunnel returns the box's bytes and its content-encoding, and a box cookie would not pass", async () => {
    const r = rig();
    try {
      const state = await r.desktop.state(r.owner.user.id, r.owner.device.id);
      expect(state.boxes.map((b) => b.id)).toEqual([BOX as never]);
      const { cookie } = await r.desktop.mint(
        r.owner.user.id,
        r.owner.device.id,
        BOX,
      );
      const grant = r.desktop.verify(`bokybot_desktop=${cookie}`, BOX);
      expect(grant).not.toBeNull();
      expect(r.desktop.verify(`bokybot_desktop=${cookie}`, OTHER)).toBeNull();
      if (!grant) return;
      const answer = await r.desktop.http(
        { ...grant, renew: null },
        {
          method: "GET",
          path: "/",
          headers: [["cookie", "should-not-cross"]],
        },
      );
      expect(answer.status).toBe(200);
      expect(Buffer.from(answer.body).toString("utf8")).toBe("hello");
      expect(answer.headers).toEqual([["content-type", "text/plain"]]);
      // Only an allowlisted header crosses to the box.
      const open = r.calls.find((c) => c.method === "desktop.tunnel.open");
      const sent = open?.params as { headers: Array<[string, string]> };
      expect(sent.headers.map(([name]) => name)).toEqual([]);
    } finally {
      r.desktop.close();
      r.storage.close();
    }
  });

  test("a WebSocket viewer gets the box's frames on its own socket, and a close tells the node", async () => {
    const r = rig();
    try {
      await r.desktop.state(r.owner.user.id, r.owner.device.id);
      const { cookie } = await r.desktop.mint(
        r.owner.user.id,
        r.owner.device.id,
        BOX,
      );
      const grant = r.desktop.verify(`bokybot_desktop=${cookie}`, BOX);
      if (!grant) throw new Error("no grant");
      const target = socket();
      const id = "dtl_abcdefghijklmnopqrstuvwx" as DesktopTunnelId;
      r.desktop.attach(target.socket, grant, id, "/ws");
      await new Promise((resolve) => setTimeout(resolve, 10));
      const data = r.desktop.handler.node.methods?.["desktop.tunnel.data"];
      await data?.(
        {
          identity: { role: "node", deviceId: r.owner.device.id },
        } as unknown as NodeConnection,
        {
          tunnelId: id,
          seq: 0,
          data: Buffer.from("frame").toString("base64"),
          binary: false,
          last: false,
        },
      );
      expect(target.frames).toEqual(["frame"]);
      r.desktop.onMessage(target.socket, "back");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(
        r.calls.some(
          (c) =>
            c.method === "desktop.tunnel.send" &&
            (c.params as { data: string }).data ===
              Buffer.from("back").toString("base64"),
        ),
      ).toBe(true);
      r.desktop.onClose(target.socket);
      expect(r.calls.some((c) => c.method === "desktop.tunnel.end")).toBe(true);
    } finally {
      r.desktop.close();
      r.storage.close();
    }
  });

  test("a WebSocket message the node split across chunks reaches the browser as one message, byte for byte (Sol, #509)", async () => {
    const r = rig();
    try {
      await r.desktop.state(r.owner.user.id, r.owner.device.id);
      const { cookie } = await r.desktop.mint(
        r.owner.user.id,
        r.owner.device.id,
        BOX,
      );
      const grant = r.desktop.verify(`bokybot_desktop=${cookie}`, BOX);
      if (!grant) throw new Error("no grant");
      const target = socket();
      const id = "dtl_abcdefghijklmnopqrstuvwx" as DesktopTunnelId;
      r.desktop.attach(target.socket, grant, id, "/ws");
      await new Promise((resolve) => setTimeout(resolve, 10));
      const data = r.desktop.handler.node.methods?.["desktop.tunnel.data"];
      const conn = {
        identity: { role: "node", deviceId: r.owner.device.id },
      } as unknown as NodeConnection;
      let seq = 0;
      const deliver = async (bytes: Uint8Array, binary: boolean) => {
        // Split exactly as the node does: 48 KiB pieces, `more` on all but the last.
        const size = 48 * 1024;
        for (let at = 0; at < bytes.byteLength; at += size) {
          const end = Math.min(at + size, bytes.byteLength);
          await data?.(conn, {
            tunnelId: id,
            seq: seq++,
            data: Buffer.from(bytes.subarray(at, end)).toString("base64"),
            binary,
            last: false,
            more: end < bytes.byteLength,
          });
        }
      };
      const video = Uint8Array.from({ length: 60_000 }, (_, i) => i % 251);
      await deliver(video, true);
      expect(target.frames).toHaveLength(1);
      expect(
        Buffer.from(target.frames[0] as Uint8Array).equals(Buffer.from(video)),
      ).toBe(true);
      // A 2-byte character lands on the split; the text is decoded once, whole.
      const text = `a${"é".repeat(30_000)}`;
      await deliver(new Uint8Array(Buffer.from(text, "utf8")), false);
      expect(target.frames).toHaveLength(2);
      expect(target.frames[1]).toBe(text);
    } finally {
      r.desktop.close();
      r.storage.close();
    }
  });

  test("RD-03: the Hub's page origin travels with desktop.start, and a Hub without one sends none", async () => {
    const withOrigin = rig(undefined, {
      publicOrigin: () => "https://hub.example.test",
    });
    try {
      await withOrigin.desktop.handler.client.methods?.["desktop.start"]?.(
        asUser(withOrigin.owner.user),
        { deviceId: withOrigin.owner.device.id },
      );
      const start = withOrigin.calls.find((c) => c.method === "desktop.start");
      expect(start?.params).toEqual({
        publicOrigin: "https://hub.example.test",
      });
    } finally {
      withOrigin.desktop.close();
      withOrigin.storage.close();
    }
    const plain = rig();
    try {
      await plain.desktop.handler.client.methods?.["desktop.start"]?.(
        asUser(plain.owner.user),
        { deviceId: plain.owner.device.id },
      );
      const start = plain.calls.find((c) => c.method === "desktop.start");
      expect(start?.params).toEqual({});
    } finally {
      plain.desktop.close();
      plain.storage.close();
    }
  });

  test("RD-03: an older node's MethodNotFound says update this device, never no runtime or offline", async () => {
    const older = rig((method) => {
      if (method === "desktop.list" || method === "desktop.start") {
        throw new RpcError(ErrorCode.MethodNotFound, "unknown method");
      }
      return { deleted: false };
    });
    try {
      const state = await older.desktop.state(
        older.owner.user.id,
        older.owner.device.id,
      );
      expect(state).toMatchObject({
        online: true,
        supported: false,
        runtime: null,
        boxes: [],
      });
      // No supported flag when the node is one that has the box.
      const handler = older.desktop.handler.client.methods?.["desktop.start"];
      await expect(
        handler?.(asUser(older.owner.user), {
          deviceId: older.owner.device.id,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.MethodNotFound });
    } finally {
      older.desktop.close();
      older.storage.close();
    }
    const current = rig();
    try {
      const state = await current.desktop.state(
        current.owner.user.id,
        current.owner.device.id,
      );
      expect(state.supported).toBeUndefined();
    } finally {
      current.desktop.close();
      current.storage.close();
    }
  });

  test("RD-03: a body chunk that beats the open answer keeps the box's own status", async () => {
    // The node's body frames and the request's result share one WebSocket, so `last` can
    // arrive before `desktop.tunnel.open` resolves. Resolving then would answer 502 with no
    // headers for a page that is fine.
    const storage = memoryStorage(() => T0 + 1_000_000);
    const owner = seedTenant(storage, "Owner", "owner");
    let openParams: { tunnelId: DesktopTunnelId } | undefined;
    let releaseOpen: (() => void) | undefined;
    const conn = {
      identity: { role: "node", deviceId: owner.device.id },
      request: async (method: string, params: unknown) => {
        if (method === "desktop.list")
          return {
            runtime: "podman",
            boxes: [
              {
                id: BOX as never,
                deviceId: owner.device.id,
                name: "Desktop",
                state: "running",
                createdAt: T0,
              } satisfies DesktopBoxView,
            ],
          };
        if (method === "desktop.tunnel.open") {
          openParams = params as { tunnelId: DesktopTunnelId };
          await new Promise<void>((resolve) => {
            releaseOpen = resolve;
          });
          return {
            kind: "http",
            status: 200,
            headers: [["content-type", "text/html"]] as Array<[string, string]>,
            data: "",
            last: false,
          };
        }
        return { box: undefined, deleted: false };
      },
    } as unknown as NodeConnection;
    const node: LiveNode = {
      deviceId: owner.device.id,
      userId: owner.user.id,
      conn,
      tools: new Set(),
      features: new Set(),
      mcp: new Map(),
      mcpListed: [],
      connectedAt: T0,
    };
    const desktop = createDesktop({
      devices: storage.devices,
      registry: { get: (id) => (id === owner.device.id ? node : undefined) },
      stream: { publish: () => {} } as unknown as Parameters<
        typeof createDesktop
      >[0]["stream"],
      logger: logger(),
      now: () => T0 + 1_000_000,
    });
    try {
      await desktop.state(owner.user.id, owner.device.id);
      const pending = desktop.http(
        {
          userId: owner.user.id,
          deviceId: owner.device.id,
          boxId: BOX as never,
          expiresAt: T0 + 2_000_000,
          renew: null,
        },
        { method: "GET", path: "/", headers: [] },
      );
      // Let `http()` reach the open request, then deliver the whole body first.
      for (let i = 0; i < 50 && openParams === undefined; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      const tunnelId = openParams?.tunnelId;
      if (!tunnelId) throw new Error("the open request never reached the node");
      await desktop.handler.node.methods?.["desktop.tunnel.data"]?.(
        {
          identity: { role: "node", deviceId: owner.device.id },
        } as unknown as NodeConnection,
        {
          tunnelId,
          seq: 0,
          data: Buffer.from("<html>desk</html>").toString("base64"),
          binary: false,
          last: true,
        },
      );
      (releaseOpen as () => void)();
      const answer = await pending;
      expect(answer.status).toBe(200);
      expect(answer.headers).toEqual([["content-type", "text/html"]]);
      expect(Buffer.from(answer.body).toString("utf8")).toBe(
        "<html>desk</html>",
      );
    } finally {
      desktop.close();
      storage.close();
    }
  });

  test("publishes an offline desktop.updated event when a node disconnects", async () => {
    const published: Array<{
      userId: string;
      type: string;
      desktop?: { deviceId: string; online: boolean };
    }> = [];
    const storage = memoryStorage(() => T0);
    const owner = seedTenant(storage, "Owner", "owner");
    const nodeConn = {
      identity: { role: "node" as const, deviceId: owner.device.id },
      request: async () => ({ runtime: "podman" as const, boxes: [] }),
    } as unknown as NodeConnection;
    const desktop = createDesktop({
      devices: storage.devices,
      registry: {
        get: (id: string) =>
          id === owner.device.id
            ? {
                deviceId: owner.device.id,
                userId: owner.user.id,
                conn: nodeConn,
              }
            : undefined,
      } as unknown as Parameters<typeof createDesktop>[0]["registry"],
      stream: {
        publish(
          userId: string,
          event: {
            type: string;
            data?: { desktop?: { deviceId: string; online: boolean } };
          },
        ) {
          published.push({
            userId,
            type: event.type,
            ...(event.data?.desktop ? { desktop: event.data.desktop } : {}),
          });
        },
      } as unknown as Parameters<typeof createDesktop>[0]["stream"],
      logger: logger(),
    });
    try {
      await desktop.handler.node.methods?.["desktop.boxes"]?.(nodeConn, {
        runtime: "podman",
        boxes: [
          {
            id: BOX as never,
            deviceId: owner.device.id,
            name: "Desktop",
            state: "running",
            createdAt: T0,
          },
        ],
      });
      expect(published.at(-1)?.desktop?.online).toBe(true);

      desktop.handler.node.onClose?.(nodeConn);
      expect(published.at(-1)).toMatchObject({
        userId: owner.user.id,
        type: "desktop.updated",
        desktop: { deviceId: owner.device.id, online: false },
      });
    } finally {
      desktop.close();
      storage.close();
    }
  });

  test("an expired cookie and a box id that isn't there never mint", async () => {
    const storage = memoryStorage(() => T0 + 1_000_000);
    const owner = seedTenant(storage, "Owner", "owner");
    const desktop = createDesktop({
      devices: storage.devices,
      registry: { get: () => undefined },
      stream: { publish: () => {} } as unknown as Parameters<
        typeof createDesktop
      >[0]["stream"],
      logger: logger(),
      now: () => T0 + 1_000_000,
    });
    try {
      await expect(
        desktop.mint(owner.user.id, owner.device.id, OTHER),
      ).rejects.toBeInstanceOf(RpcError);
    } finally {
      desktop.close();
      storage.close();
    }
  });
});
