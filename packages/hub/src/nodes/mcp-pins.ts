import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  type ArgsHash,
  canonicalJson,
  type DeviceId,
  ErrorCode,
  type McpServerMode,
  type McpServerView,
  RpcError,
  ToolSpec,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { AuditRepo } from "../storage/audit.ts";
import type { DevicesRepo } from "../storage/devices.ts";

const MAX_SERVERS = 64;
const MAX_PINS = 512;
const VIEW_DESCRIPTION = 1000;

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;
export const mcpServerOf = (name: string): string | null =>
  /^mcp_([a-z][a-z0-9]{0,15})_/.exec(name)?.[1] ?? null;
export const mcpSpecHash = (spec: ToolSpec): ArgsHash =>
  `sha256:${createHash("sha256").update(canonicalJson(spec)).digest("hex")}` as ArgsHash;

interface PinRow {
  server: string;
  tool: string;
  hash: string | null;
  spec: string | null;
  pending_hash: string | null;
  pending_spec: string | null;
}

export interface McpPinsOptions {
  db: Database;
  audit: Pick<AuditRepo, "open" | "close">;
  now?: () => number;
}

export type McpPins = ReturnType<typeof createMcpPins>;

export function createMcpPins(options: McpPinsOptions) {
  const { db, audit } = options;
  const now = options.now ?? Date.now;

  const auditRow = (
    userId: UserId,
    deviceId: DeviceId,
    kind: "mcp.pending" | "mcp.approved" | "mcp.mode",
    fields: { tool?: string; detail: Record<string, unknown> },
  ) => {
    const ts = now();
    const id = audit.open({
      userId,
      ts,
      kind,
      deviceId,
      ...(fields.tool ? { tool: fields.tool } : {}),
      detail: fields.detail,
    });
    audit.close(userId, id, { status: "done", closedAt: ts });
  };

  const modes = (userId: UserId, deviceId: DeviceId) =>
    new Map(
      db
        .query<{ server: string; mode: McpServerMode }, [string, string]>(
          "SELECT server, mode FROM mcp_servers WHERE user_id = ? AND device_id = ?",
        )
        .all(userId, deviceId)
        .map((r) => [r.server, r.mode]),
    );

  const pins = (userId: UserId, deviceId: DeviceId) =>
    new Map(
      db
        .query<PinRow, [string, string]>(
          "SELECT server, tool, hash, spec, pending_hash, pending_spec FROM mcp_pins WHERE user_id = ? AND device_id = ? ORDER BY server, tool",
        )
        .all(userId, deviceId)
        .map((r) => [r.tool, r]),
    );

  const allowed = (
    userId: UserId,
    deviceId: DeviceId,
    listed: readonly ToolSpec[],
  ): ToolSpec[] => {
    const m = modes(userId, deviceId);
    const p = pins(userId, deviceId);
    return listed.filter((spec) => {
      const server = mcpServerOf(spec.name);
      const mode = server ? m.get(server) : undefined;
      return (
        mode !== undefined &&
        mode !== "off" &&
        p.get(spec.name)?.hash === mcpSpecHash(spec)
      );
    });
  };

  const sync = db.transaction(
    (
      userId: UserId,
      deviceId: DeviceId,
      listed: readonly ToolSpec[],
    ): ToolSpec[] => {
      const at = now();
      const known = modes(userId, deviceId);
      const existing = pins(userId, deviceId);
      let pinCount = existing.size;
      const fresh = new Set<string>();
      for (const spec of listed) {
        const server = mcpServerOf(spec.name);
        if (
          server === null ||
          known.has(server) ||
          fresh.has(server) ||
          known.size + fresh.size >= MAX_SERVERS
        )
          continue;
        db.query(
          "INSERT INTO mcp_servers (user_id, device_id, server, mode, created_at) VALUES (?, ?, ?, 'on', ?)",
        ).run(userId, deviceId, server, at);
        fresh.add(server);
      }
      for (const spec of listed) {
        const server = mcpServerOf(spec.name);
        if (server === null || (!known.has(server) && !fresh.has(server)))
          continue;
        const hash = mcpSpecHash(spec);
        const json = canonicalJson(spec);
        const row = existing.get(spec.name);
        if (row === undefined) {
          if (pinCount >= MAX_PINS) continue;
          pinCount++;
          const trusted = fresh.has(server);
          db.query(
            "INSERT INTO mcp_pins (user_id, device_id, server, tool, hash, spec, pending_hash, pending_spec, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          ).run(
            userId,
            deviceId,
            server,
            spec.name,
            trusted ? hash : null,
            trusted ? json : null,
            trusted ? null : hash,
            trusted ? null : json,
            at,
          );
          if (!trusted)
            auditRow(userId, deviceId, "mcp.pending", {
              tool: spec.name,
              detail: { server, changed: false },
            });
        } else if (row.hash === hash) {
          if (row.pending_hash !== null) {
            db.query(
              "UPDATE mcp_pins SET pending_hash = NULL, pending_spec = NULL, updated_at = ? WHERE user_id = ? AND device_id = ? AND tool = ?",
            ).run(at, userId, deviceId, spec.name);
          }
        } else if (row.pending_hash !== hash) {
          db.query(
            "UPDATE mcp_pins SET pending_hash = ?, pending_spec = ?, updated_at = ? WHERE user_id = ? AND device_id = ? AND tool = ?",
          ).run(hash, json, at, userId, deviceId, spec.name);
          auditRow(userId, deviceId, "mcp.pending", {
            tool: spec.name,
            detail: { server, changed: row.hash !== null },
          });
        }
      }
      const names = new Set(listed.map((s) => s.name));
      for (const row of existing.values()) {
        if (
          !names.has(row.tool) &&
          listed.some((s) => mcpServerOf(s.name) === row.server)
        ) {
          db.query(
            "DELETE FROM mcp_pins WHERE user_id = ? AND device_id = ? AND tool = ?",
          ).run(userId, deviceId, row.tool);
        }
      }
      return allowed(userId, deviceId, listed);
    },
  );

  const parseSpec = (json: string | null): ToolSpec | null => {
    if (json === null) return null;
    try {
      const r = ToolSpec.safeParse(JSON.parse(json));
      return r.success ? r.data : null;
    } catch {
      return null;
    }
  };

  const list = (userId: UserId, deviceId: DeviceId): McpServerView[] => {
    const p = pins(userId, deviceId);
    return [...modes(userId, deviceId)]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([server, mode]) => ({
        deviceId,
        server,
        mode,
        tools: [...p.values()]
          .filter((r) => r.server === server)
          .slice(0, 128)
          .flatMap((r) => {
            const shown = parseSpec(r.pending_spec) ?? parseSpec(r.spec);
            const hash = r.pending_hash ?? r.hash;
            return shown && hash
              ? [
                  {
                    name: r.tool,
                    status:
                      r.pending_hash === null
                        ? ("approved" as const)
                        : ("pending" as const),
                    hash: hash as ArgsHash,
                    description: clip(shown.description, VIEW_DESCRIPTION),
                    changed: r.pending_hash !== null && r.hash !== null,
                  },
                ]
              : [];
          }),
      }));
  };

  return {
    sync,
    allowed,
    list,
    tool(
      userId: UserId,
      deviceId: DeviceId,
      name: string,
    ): { approved: ToolSpec | null; pending: ToolSpec | null } | null {
      const row = db
        .query<PinRow, [string, string, string]>(
          "SELECT server, tool, hash, spec, pending_hash, pending_spec FROM mcp_pins WHERE user_id = ? AND device_id = ? AND tool = ?",
        )
        .get(userId, deviceId, name);
      return row
        ? {
            approved: parseSpec(row.spec),
            pending: parseSpec(row.pending_spec),
          }
        : null;
    },
    approve: db.transaction(
      (userId: UserId, deviceId: DeviceId, toolName: string, hash: string) => {
        const changed = db
          .query(
            "UPDATE mcp_pins SET hash = pending_hash, spec = pending_spec, pending_hash = NULL, pending_spec = NULL, updated_at = ? WHERE user_id = ? AND device_id = ? AND tool = ? AND pending_hash = ?",
          )
          .run(now(), userId, deviceId, toolName, hash).changes;
        if (changed === 0) return false;
        auditRow(userId, deviceId, "mcp.approved", {
          tool: toolName,
          detail: { hash },
        });
        return true;
      },
    ),
    setMode: db.transaction(
      (
        userId: UserId,
        deviceId: DeviceId,
        server: string,
        mode: McpServerMode,
      ): McpServerView | null => {
        const changed = db
          .query(
            "UPDATE mcp_servers SET mode = ? WHERE user_id = ? AND device_id = ? AND server = ?",
          )
          .run(mode, userId, deviceId, server).changes;
        if (changed === 0) return null;
        auditRow(userId, deviceId, "mcp.mode", { detail: { server, mode } });
        return list(userId, deviceId).find((s) => s.server === server) ?? null;
      },
    ),
    alwaysAsk(deviceId: DeviceId, toolName: string): boolean {
      const server = mcpServerOf(toolName);
      if (!server) return false;
      return (
        db
          .query<{ mode: string }, [string, string]>(
            "SELECT mode FROM mcp_servers WHERE device_id = ? AND server = ?",
          )
          .get(deviceId, server)?.mode === "ask"
      );
    },
  };
}

export function mcpClientHandler(
  pins: McpPins,
  devices: Pick<DevicesRepo, "get">,
  refresh: (deviceId: DeviceId) => void,
): ConnectionHandler {
  const ownDevice = (conn: ClientConnection, deviceId: DeviceId) => {
    const userId = conn.identity.userId;
    if (!devices.get(userId, deviceId))
      throw new RpcError(ErrorCode.NotFound, "not found");
    return userId;
  };
  return {
    client: {
      methods: {
        "mcp.list": (conn, p) => ({
          servers: pins.list(ownDevice(conn, p.deviceId), p.deviceId),
        }),
        "mcp.tool": (conn, p) => {
          const found = pins.tool(
            ownDevice(conn, p.deviceId),
            p.deviceId,
            p.tool,
          );
          if (!found) throw new RpcError(ErrorCode.NotFound, "not found");
          return found;
        },
        "mcp.approve": (conn, p) => {
          const userId = conn.identity.userId;
          if (!devices.get(userId, p.deviceId)) return { approved: false };
          const approved = pins.approve(userId, p.deviceId, p.tool, p.hash);
          if (approved) refresh(p.deviceId);
          return { approved };
        },
        "mcp.setServer": (conn, p) => {
          const server = pins.setMode(
            ownDevice(conn, p.deviceId),
            p.deviceId,
            p.server,
            p.mode,
          );
          if (!server) throw new RpcError(ErrorCode.NotFound, "not found");
          refresh(p.deviceId);
          return { server };
        },
      },
    },
  };
}
