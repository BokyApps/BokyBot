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

/** DF-22: only the device owner's authenticated session may browse or create folders. */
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
      // Only the built-in Hub device accepts a Hub-configured browse root.
      if (root) throw new RpcError(ErrorCode.Forbidden, "not allowed");
      return undefined;
    }
    owner(conn);
    const roots = hub.storage.folderRoots.get();
    const lookup = path.startsWith("~/")
      ? join(home, path.slice(2))
      : resolve(home, path);
    const under = (path: string, root: string) => {
      const rel = relative(root, path);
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
  const proof = async (method: string, params: object, sessionId: string) => {
    const unsigned = {
      ...params,
      nonce: newNonce(),
      expiresAt: now() + 30_000,
    };
    return {
      ...unsigned,
      sig: await options.sign(folderSigningInput(method, unsigned, sessionId)),
    };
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
          const checked = await Promise.all(
            params.roots.map((r) => validateFolderRoot(r, ctx, true)),
          );
          const roots = [...new Set(checked.map((r) => r.path))];
          // Read after validation so concurrent human edits audit the actual delta.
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
        "fs.listDirs": async (conn, params) => {
          const node = target(conn.identity.userId, params.deviceId, "read");
          const root = rootFor(conn, params.deviceId, params.path, params.root);
          if (root) {
            try {
              await validateFolderRoot(root, ctx);
            } catch (error) {
              throw enrich(error);
            }
          }
          const request = { ...params, ...(root ? { root } : {}) };
          const signed = await proof(
            "fs.listDirs",
            request,
            node.conn.sessionId as string,
          );
          try {
            const listing = await node.conn.request(
              "fs.listDirs",
              { ...request, ...signed },
              { timeoutMs: 15_000 },
            );
            return root && hub
              ? {
                  ...listing,
                  root,
                  rootInfo: {
                    roots: hub.storage.folderRoots.get(),
                    home,
                    user,
                  },
                }
              : listing;
          } catch (error) {
            throw root ? enrich(error) : error;
          }
        },
        "fs.mkdir": async (conn, params) => {
          // This explicit human request is the approval for an `ask` write; deny still wins.
          const node = target(conn.identity.userId, params.deviceId, "write");
          const root = rootFor(
            conn,
            params.deviceId,
            params.parent,
            params.root,
          );
          if (root) {
            try {
              await validateFolderRoot(root, ctx);
            } catch (error) {
              throw enrich(error);
            }
          }
          const request = { ...params, ...(root ? { root } : {}) };
          const signed = await proof(
            "fs.mkdir",
            request,
            node.conn.sessionId as string,
          );
          try {
            return await node.conn.request(
              "fs.mkdir",
              { ...request, ...signed },
              { timeoutMs: 15_000 },
            );
          } catch (error) {
            throw root ? enrich(error) : error;
          }
        },
      },
    },
  };
}
