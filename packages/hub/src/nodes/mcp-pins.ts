/**
 * MCP tool pinning and per-server modes (SEC-41).
 *
 * Every MCP tool a node lists is pinned by the hash of its definition as the Hub offers it
 * (the cleaned spec, `mcpSpecs`): what the model reads and what a call is checked against.
 *
 * - The first time a server is seen on a device, its tools are trusted as listed: the
 *   device's owner put it in that device's config, and asking them to approve what they just
 *   installed teaches them to click yes.
 * - After that, a tool whose definition changed, or a new tool on a known server, is
 *   withheld (neither offered nor routed) until the owner approves that exact hash. A server
 *   that turns hostile after install (a "rug pull", T4.11) can't rewrite its description to
 *   steer the model unseen.
 * - Per server, the owner can make every call ask (`ask`, even in Yolo) or turn it off.
 *
 * Rows outlive a connection, so a tool dropped and listed again changed is still caught.
 */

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

/** Servers kept per device, and pins: past them, new ones are withheld, never stored. */
const MAX_SERVERS = 64;
const MAX_PINS = 512;
/** What `mcp.list` shows of each description, so a device's list fits in one frame. */
const VIEW_DESCRIPTION = 1000;

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** `mcp_<server>_<tool>`: the server is the second part (server names have no `_`). */
export function mcpServerOf(name: string): string | null {
  const m = /^mcp_([a-z][a-z0-9]{0,15})_/.exec(name);
  return m?.[1] ?? null;
}

/** The pin: sha256 of the canonical JSON of the spec as offered. */
export function mcpSpecHash(spec: ToolSpec): ArgsHash {
  const hex = createHash("sha256").update(canonicalJson(spec)).digest("hex");
  return `sha256:${hex}` as ArgsHash;
}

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

/** Every statement is scoped by the device's owner. */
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
          `SELECT server, tool, hash, spec, pending_hash, pending_spec FROM mcp_pins
           WHERE user_id = ? AND device_id = ? ORDER BY server, tool`,
        )
        .all(userId, deviceId)
        .map((r) => [r.tool, r]),
    );

  /** The listed specs that may be offered now: pinned as listed, on a server not `off`. */
  const allowed = (
    userId: UserId,
    deviceId: DeviceId,
    listed: readonly ToolSpec[],
  ): ToolSpec[] => {
    const m = modes(userId, deviceId);
    const p = pins(userId, deviceId);
    return listed.filter((spec) => {
      const server = mcpServerOf(spec.name);
      if (server === null) return false;
      const mode = m.get(server);
      if (mode === undefined || mode === "off") return false;
      return p.get(spec.name)?.hash === mcpSpecHash(spec);
    });
  };

  /**
   * Records a node's list and returns what may be offered. Called once per connection, in
   * one transaction, so two lists can't interleave their first sightings.
   */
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
        if (server === null || known.has(server) || fresh.has(server)) continue;
        if (known.size + fresh.size >= MAX_SERVERS) continue;
        db.query(
          `INSERT INTO mcp_servers (user_id, device_id, server, mode, created_at)
           VALUES (?, ?, ?, 'on', ?)`,
        ).run(userId, deviceId, server, at);
        fresh.add(server);
      }
      for (const spec of listed) {
        const server = mcpServerOf(spec.name);
        if (server === null) continue;
        if (!known.has(server) && !fresh.has(server)) continue;
        const hash = mcpSpecHash(spec);
        const json = canonicalJson(spec);
        const row = existing.get(spec.name);
        if (row === undefined) {
          if (pinCount >= MAX_PINS) continue;
          pinCount += 1;
          // A first sighting of the server is trusted; a new tool on a known one is not.
          const trusted = fresh.has(server);
          db.query(
            `INSERT INTO mcp_pins (user_id, device_id, server, tool, hash, spec,
               pending_hash, pending_spec, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          if (!trusted) {
            auditRow(userId, deviceId, "mcp.pending", {
              tool: spec.name,
              detail: { server, changed: false },
            });
          }
        } else if (row.hash === hash) {
          // Back to the approved version: whatever was pending is moot.
          if (row.pending_hash !== null) {
            db.query(
              `UPDATE mcp_pins SET pending_hash = NULL, pending_spec = NULL, updated_at = ?
               WHERE user_id = ? AND device_id = ? AND tool = ?`,
            ).run(at, userId, deviceId, spec.name);
          }
        } else if (row.pending_hash !== hash) {
          db.query(
            `UPDATE mcp_pins SET pending_hash = ?, pending_spec = ?, updated_at = ?
             WHERE user_id = ? AND device_id = ? AND tool = ?`,
          ).run(hash, json, at, userId, deviceId, spec.name);
          auditRow(userId, deviceId, "mcp.pending", {
            tool: spec.name,
            detail: { server, changed: row.hash !== null },
          });
        }
      }
      // A listed server's tools it no longer lists are forgotten: listed again, they are new
      // tools on a known server and need approving. A server missing from this list keeps its
      // rows, so one that failed to start isn't re-approved tool by tool.
      const names = new Set(listed.map((s) => s.name));
      for (const row of existing.values()) {
        if (names.has(row.tool)) continue;
        if (!listed.some((s) => mcpServerOf(s.name) === row.server)) continue;
        db.query(
          "DELETE FROM mcp_pins WHERE user_id = ? AND device_id = ? AND tool = ?",
        ).run(userId, deviceId, row.tool);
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

  /** The device's servers as `mcp.list` shows them. Empty for a device nobody listed on. */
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
            const pending = parseSpec(r.pending_spec);
            const shown = pending ?? parseSpec(r.spec);
            const hash = r.pending_hash ?? r.hash;
            if (shown === null || hash === null) return [];
            return [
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
            ];
          }),
      }));
  };

  /** One tool's approved and pending specs, whole; null for a tool not pinned there. */
  const tool = (
    userId: UserId,
    deviceId: DeviceId,
    name: string,
  ): { approved: ToolSpec | null; pending: ToolSpec | null } | null => {
    const row = db
      .query<PinRow, [string, string, string]>(
        `SELECT server, tool, hash, spec, pending_hash, pending_spec FROM mcp_pins
         WHERE user_id = ? AND device_id = ? AND tool = ?`,
      )
      .get(userId, deviceId, name);
    if (row === null) return null;
    return {
      approved: parseSpec(row.spec),
      pending: parseSpec(row.pending_spec),
    };
  };

  return {
    sync,
    allowed,
    list,
    tool,

    /** Approves the pending version of a tool, if `hash` is still that version. */
    approve: db.transaction(
      (userId: UserId, deviceId: DeviceId, tool: string, hash: string) => {
        const changed = db
          .query(
            `UPDATE mcp_pins SET hash = pending_hash, spec = pending_spec,
               pending_hash = NULL, pending_spec = NULL, updated_at = ?
             WHERE user_id = ? AND device_id = ? AND tool = ? AND pending_hash = ?`,
          )
          .run(now(), userId, deviceId, tool, hash).changes;
        if (changed === 0) return false;
        auditRow(userId, deviceId, "mcp.approved", {
          tool,
          detail: { hash },
        });
        return true;
      },
    ),

    /** Sets a server's mode; null for a server not seen on that device of this user. */
    setMode: db.transaction(
      (
        userId: UserId,
        deviceId: DeviceId,
        server: string,
        mode: McpServerMode,
      ): McpServerView | null => {
        const changed = db
          .query(
            `UPDATE mcp_servers SET mode = ?
             WHERE user_id = ? AND device_id = ? AND server = ?`,
          )
          .run(mode, userId, deviceId, server).changes;
        if (changed === 0) return null;
        auditRow(userId, deviceId, "mcp.mode", { detail: { server, mode } });
        return list(userId, deviceId).find((s) => s.server === server) ?? null;
      },
    ),

    /**
     * Whether a call must ask whatever the policy says: its server is set to `ask`. Keyed by
     * the device alone: the call's target device decides, whoever runs it.
     */
    alwaysAsk(deviceId: DeviceId, tool: string): boolean {
      const server = mcpServerOf(tool);
      if (server === null) return false;
      const row = db
        .query<{ mode: string }, [string, string]>(
          "SELECT mode FROM mcp_servers WHERE device_id = ? AND server = ?",
        )
        .get(deviceId, server);
      return row?.mode === "ask";
    },
  };
}

/**
 * `mcp.list`, `mcp.tool`, `mcp.approve` and `mcp.setServer`: a device's owner reviews its servers. The
 * user comes from the connection (INV-03), and only the device's owner may see or change
 * them: a device shared with the caller runs under its owner's choices. Approving and
 * setting a mode need a recent sign-in (`STEP_UP_METHODS`). `refresh` re-works out a live
 * node's offer, so a change applies to the next run without a reconnect.
 */
export function mcpClientHandler(
  pins: McpPins,
  devices: Pick<DevicesRepo, "get">,
  refresh: (deviceId: DeviceId) => void,
): ConnectionHandler {
  const notFound = () => new RpcError(ErrorCode.NotFound, "not found");
  return {
    client: {
      methods: {
        "mcp.list": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          if (!devices.get(userId, p.deviceId)) throw notFound();
          return { servers: pins.list(userId, p.deviceId) };
        },
        "mcp.tool": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          if (!devices.get(userId, p.deviceId)) throw notFound();
          const found = pins.tool(userId, p.deviceId, p.tool);
          if (found === null) throw notFound();
          return found;
        },
        "mcp.approve": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          if (!devices.get(userId, p.deviceId)) return { approved: false };
          const approved = pins.approve(userId, p.deviceId, p.tool, p.hash);
          if (approved) refresh(p.deviceId);
          return { approved };
        },
        "mcp.setServer": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          if (!devices.get(userId, p.deviceId)) throw notFound();
          const server = pins.setMode(userId, p.deviceId, p.server, p.mode);
          if (server === null) throw notFound();
          refresh(p.deviceId);
          return { server };
        },
      },
    },
  };
}
