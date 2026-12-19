/** Scoped audit log query API (`audit.list`, H-14). */
import { AuditEntry, type ClientToHub } from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Storage } from "../storage/index.ts";

export interface AuditServiceOptions {
  storage: Pick<Storage, "audit">;
}

export function createAuditService({ storage }: AuditServiceOptions) {
  const methods: NonNullable<
    PeerHandler<typeof ClientToHub, ClientConnection>["methods"]
  > = {
    "audit.list": (conn, p) => {
      const rows = storage.audit.list(conn.identity.userId, {
        botId: p.botId,
        kind: p.kind,
        runId: p.runId,
        deviceId: p.deviceId,
        tool: p.tool,
        since: p.since,
        until: p.until,
        beforeId: p.beforeId,
        limit: p.limit,
      });
      return { entries: rows.map((r) => AuditEntry.parse(r)) };
    },
  };
  return { handler: { client: { methods } } };
}

export type AuditService = ReturnType<typeof createAuditService>;
