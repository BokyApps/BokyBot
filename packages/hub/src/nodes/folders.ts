import { homedir, userInfo } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { folderError, validateFolderRoot } from "@bokybot/node/folders";
import {
  type ClientToHub,
  type DeviceId,
  ErrorCode,
  folderSigningInput,
  newNonce,
  type ResultOf,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { Storage } from "../storage/repos.ts";
import { HUB_NODE_HOME } from "./hub-device.ts";
import type { NodeRegistry } from "./registry.ts";

export function folderHandler(options: {
  devices: DevicesRepo;
  nodes: NodeRegistry;
  sign: (input: Uint8Array) => Promise<string>;
  now?: () => number;
  hub?: {
    storage: Storage;
    dataDir: string;
    deviceId: () => DeviceId | undefined;
    home?: string;
    user?: string;
  };
}): ConnectionHandler {
  const now = options.now ?? Date.now;
  const hub = options.hub;
  const home = hub?.home ?? homedir();
  const user = hub?.user ?? userInfo().username;
  const ctx = {
    home,
    platform: process.platform,
    pid: process.pid,
    protectedPaths: hub ? [hub.dataDir, join(hub.dataDir, HUB_NODE_HOME)] : [],
  };

  const owner = (conn: ClientConnection) => {
    const actor = hub?.storage.users.get(conn.identity.userId);
    if (!hub || actor?.role !== "owner" || actor.disabled)
      throw new RpcError(ErrorCode.Forbidden, "not allowed");
    return hub;
  };
  const enrich = (error: unknown) => {
    const e = folderError(error);
    return new RpcError(
      e.code,
      e.message,
      hub
        ? { rootInfo: { roots: hub.storage.folderRoots.get(), home, user } }
        : undefined,
    );
  };
  const settings = async (): Promise<
    ResultOf<typeof ClientToHub, "folder.roots.get">
  > => {
    if (!hub) throw new RpcError(ErrorCode.Forbidden, "not allowed");
    const roots = hub.storage.folderRoots.get();
    const unreadable: string[] = [];
    for (const root of roots) {
      try {
        if ((await validateFolderRoot(root, ctx, true)).unreadable)
          unreadable.push(root);
      } catch (error) {
        if (folderError(error).code === ErrorCode.PermissionDenied)
          unreadable.push(root);
      }
    }
    const deviceId = hub.deviceId();
    return { roots, home, user, unreadable, ...(deviceId ? { deviceId } : {}) };
  };
  const rootFor = (
    conn: ClientConnection,
    deviceId: DeviceId,
    path: string,
    root?: string,
  ) => {
    if (!hub || deviceId !== hub.deviceId()) {
      if (root) throw new RpcError(ErrorCode.Forbidden, "not allowed");
      return undefined;
    }
    owner(conn);
    const roots = hub.storage.folderRoots.get();
    const lookup = path.startsWith("~/")
      ? join(home, path.slice(2))
      : resolve(home, path);
    const under = (p: string, r: string) => {
      const rel = relative(r, p);
      return (
        rel === "" ||
        (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel))
      );
    };
    const selected =
      root ??
      (path === "~"
        ? roots[0]
        : roots
            .filter((r) => under(lookup, r))
            .sort((a, b) => b.length - a.length)[0]);
    if (!selected || !roots.includes(selected))
      throw enrich(new RpcError(ErrorCode.Forbidden, "not allowed"));
    return selected;
  };
  const target = (
    userId: UserId,
    deviceId: DeviceId,
    risk: "read" | "write",
  ) => {
    const device = options.devices.get(userId, deviceId);
    if (
      !device ||
      device.userId !== userId ||
      device.revokedAt !== undefined ||
      device.policy[risk] === "deny"
    ) {
      throw new RpcError(ErrorCode.Forbidden, "not allowed");
    }
    const node = options.nodes.get(deviceId);
    if (!node?.conn.sessionId || node.userId !== userId)
      throw new RpcError(ErrorCode.NotFound, "device is offline");
    return node;
  };
  const runFolderOp = async <T>(
    conn: ClientConnection,
    risk: "read" | "write",
    deviceId: DeviceId,
    pathArg: string,
    rootArg: string | undefined,
    method: "fs.listDirs" | "fs.mkdir",
    params: Record<string, unknown>,
  ): Promise<
    T & {
      root?: string;
      rootInfo?: { roots: string[]; home: string; user: string };
    }
  > => {
    const node = target(conn.identity.userId, deviceId, risk);
    const root = rootFor(conn, deviceId, pathArg, rootArg);
    if (root) {
      try {
        await validateFolderRoot(root, ctx);
      } catch (error) {
        throw enrich(error);
      }
    }
    const unsigned = {
      ...params,
      ...(root ? { root } : {}),
      nonce: newNonce(),
      expiresAt: now() + 30_000,
    };
    const signed = {
      ...unsigned,
      sig: await options.sign(
        folderSigningInput(method, unsigned, node.conn.sessionId as string),
      ),
    };
    try {
      const res = (await node.conn.request(method, signed as never, {
        timeoutMs: 15_000,
      })) as T;
      return (
        method === "fs.listDirs" && root && hub
          ? {
              ...res,
              root,
              rootInfo: { roots: hub.storage.folderRoots.get(), home, user },
            }
          : res
      ) as T & {
        root?: string;
        rootInfo?: { roots: string[]; home: string; user: string };
      };
    } catch (error) {
      throw root ? enrich(error) : error;
    }
  };

  return {
    client: {
      methods: {
        "folder.roots.get": (conn) => {
          owner(conn);
          return settings();
        },
        "folder.roots.set": async (conn, params) => {
          const h = owner(conn);
          const roots = [
            ...new Set(
              (
                await Promise.all(
                  params.roots.map((r) => validateFolderRoot(r, ctx, true)),
                )
              ).map((r) => r.path),
            ),
          ];
          h.storage.db.transaction(() => {
            const before = h.storage.folderRoots.get();
            h.storage.folderRoots.set(roots);
            for (const [action, paths] of [
              ["added", roots.filter((p) => !before.includes(p))],
              ["removed", before.filter((p) => !roots.includes(p))],
            ] as const) {
              for (const path of paths)
                h.storage.audit.open({
                  userId: conn.identity.userId,
                  ts: now(),
                  kind: "folder.root",
                  detail: { action, path },
                });
            }
          })();
          return settings();
        },
        "fs.listDirs": (conn, params) =>
          runFolderOp(
            conn,
            "read",
            params.deviceId,
            params.path,
            params.root,
            "fs.listDirs",
            params,
          ),
        "fs.mkdir": (conn, params) =>
          runFolderOp(
            conn,
            "write",
            params.deviceId,
            params.parent,
            params.root,
            "fs.mkdir",
            params,
          ),
      },
    },
  };
}
