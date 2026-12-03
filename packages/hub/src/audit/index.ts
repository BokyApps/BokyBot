/**
 * The audit log's query API (H-14): `audit.list` lets a client read its own tool-call
 * history, filtered and paged.
 *
 *   const audit = createAuditService({ storage });
 *   startHub(config, { handler: composeHandlers(..., audit.handler) });
 *
 * The user comes only from the authenticated connection (INV-03, INV-04): there is no
 * user parameter to smuggle, and another user's rows read exactly like no rows. Results
 * carry no `detail`, no approver and no user id: the client needs what happened, not the
 * Hub's bookkeeping (H-14).
 */

import type { ClientToHub } from "@bokybot/protocol";
import { AuditEntry } from "@bokybot/protocol";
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
    "audit.list": (conn, params) => {
      const rows = storage.audit.list(conn.identity.userId, {
        botId: params.botId,
        kind: params.kind,
        runId: params.runId,
        deviceId: params.deviceId,
        tool: params.tool,
        since: params.since,
        until: params.until,
        beforeId: params.beforeId,
        limit: params.limit,
      });
      // Parsing against the protocol schema keeps only its fields: no userId, no
      // approver, no detail. Every row was already validated when it was read.
      return { entries: rows.map((r) => AuditEntry.parse(r)) };
    },
  };

  return { handler: { client: { methods } } };
}

export type AuditService = ReturnType<typeof createAuditService>;
