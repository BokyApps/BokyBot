/**
 * The "audited" half of "denied plus audited".
 *
 * Suites ask an `AuditProbe` whether a refusal was recorded. They never read the log or the audit
 * table themselves, so the source can change underneath them:
 *
 * - **Now (until H-14): `LogAuditProbe`.** The Hub has no audit log yet. The closest thing is its
 *   structured logger, so this probe captures the logger's JSON lines (through `startHub`'s
 *   `logger` option) and maps the messages the Hub logs on a refusal to audit kinds. A line only
 *   counts if a production Hub would keep it: at or above `minLevel`, which defaults to the Hub's
 *   default level (`info`). A refusal logged at `debug` is invisible in production, so it is *not*
 *   audited, and the probe says so in its failure message.
 * - **From H-14: an audit-table probe** implementing the same interface over the audit rows. The
 *   suites stay as they are.
 *
 * "Audited" therefore means "logged at a level production keeps" until H-14 lands. It is weaker
 * than INV-20 (a durable record no tool can delete), and the suites say so where it matters.
 */
import { createLogger, type Logger } from "@bokybot/hub";

/** What kind of refusal a record is about. Open-ended: H-14 will add its own. */
export type AuditKind =
  /** A credential was refused (bad token, wrong role, replayed nonce). */
  | "auth.denied"
  /** Authentication failed closed for an internal reason (authenticator threw, onOpen refused). */
  | "auth.error"
  /** An invalid frame was refused and counted as a strike (malformed, wrong role, lifecycle). */
  | "frame.rejected"
  /** A method that is not allowed before auth was refused. */
  | "preauth.rejected"
  /** The Hub closed a connection for a policy reason (strikes, flood, size, auth timeout). */
  | "connection.closed"
  | (string & {});

export type AuditLevel = "debug" | "info" | "warn" | "error";

export interface AuditRecord {
  /** Position in the probe's stream: compare with `mark()`. */
  seq: number;
  kind: AuditKind;
  level: AuditLevel;
  /** The Hub's message, as logged. */
  msg: string;
  conn?: number;
  role?: "client" | "node";
  userId?: string;
  deviceId?: string;
  /** Why, as the Hub put it (`why`/`reason` field). */
  reason?: string;
  /** The whole entry, for anything else a suite wants to check. */
  fields: Record<string, unknown>;
}

export interface AuditQuery {
  kind?: AuditKind | readonly AuditKind[];
  role?: "client" | "node";
  userId?: string;
  deviceId?: string;
  conn?: number;
  reason?: string | RegExp;
  /** Only records at or after this `mark()`. */
  since?: number;
}

export interface AuditProbe {
  /** Where the records come from. `log` until H-14 lands. */
  readonly source: "log" | "audit-table";
  /** The current end of the stream: records after it are "new". */
  mark(): number;
  /** The records that count as audited, matching `query`. */
  records(query?: AuditQuery): AuditRecord[];
  /**
   * Resolves with the first matching record, waiting up to `timeoutMs` for it. Rejects with a
   * message that lists what *was* recorded (including below-threshold lines), so a failure says
   * whether the refusal was not logged at all or only logged where production can't see it.
   */
  waitFor(query: AuditQuery, timeoutMs?: number): Promise<AuditRecord>;
}

const RANK: Record<AuditLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/**
 * The Hub's refusal messages today (`packages/hub/src/connection.ts`), mapped to audit kinds.
 * A line that carries an `audit` field is taken at its word instead, which gives the Hub a way
 * to mark new refusals without touching this table (see docs/security/harness.md).
 */
export const LOG_MESSAGE_KINDS: Readonly<Record<string, AuditKind>> = {
  "authentication failed": "auth.denied",
  "authenticator failed": "auth.error",
  "authentication crashed": "auth.error",
  "onOpen failed": "auth.error",
  "invalid frame": "frame.rejected",
};

export interface LogAuditProbeOptions {
  /** Lines below this level don't count as audited. Default `info`, the Hub's default level. */
  minLevel?: AuditLevel;
}

/** An `AuditProbe` over the Hub's structured log. Pass `probe.logger` to `startHub`. */
export class LogAuditProbe implements AuditProbe {
  readonly source = "log" as const;
  /** Every raw line the Hub logged, at every level. */
  readonly lines: string[] = [];
  /** Hand this to the Hub. It logs at `debug` so the probe can tell "not logged" from "too quiet". */
  readonly logger: Logger;

  private readonly all: AuditRecord[] = [];
  private readonly minRank: number;
  private readonly waiters = new Set<() => void>();

  constructor(options: LogAuditProbeOptions = {}) {
    this.minRank = RANK[options.minLevel ?? "info"];
    this.logger = createLogger({
      level: "debug",
      sink: (line) => this.ingest(line),
    });
  }

  private ingest(line: string): void {
    this.lines.push(line);
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const msg = typeof entry.msg === "string" ? entry.msg : "";
    const kind =
      typeof entry.audit === "string" ? entry.audit : LOG_MESSAGE_KINDS[msg];
    if (!kind) return;
    const str = (k: string) =>
      typeof entry[k] === "string" ? (entry[k] as string) : undefined;
    const role = str("role");
    const reason = str("reason") ?? str("why");
    const userId = str("userId");
    const deviceId = str("deviceId");
    this.all.push({
      seq: this.lines.length - 1,
      kind,
      level: (str("level") ?? "info") as AuditLevel,
      msg,
      ...(typeof entry.conn === "number" ? { conn: entry.conn } : {}),
      ...(role === "client" || role === "node" ? { role } : {}),
      ...(userId ? { userId } : {}),
      ...(deviceId ? { deviceId } : {}),
      ...(reason ? { reason } : {}),
      fields: entry,
    });
    for (const w of [...this.waiters]) w();
  }

  mark(): number {
    return this.lines.length;
  }

  private matching(query: AuditQuery, counted: boolean): AuditRecord[] {
    const kinds =
      query.kind === undefined
        ? undefined
        : typeof query.kind === "string"
          ? [query.kind]
          : query.kind;
    return this.all.filter(
      (r) =>
        (!counted || RANK[r.level] >= this.minRank) &&
        (query.since === undefined || r.seq >= query.since) &&
        (kinds === undefined || kinds.includes(r.kind)) &&
        (query.role === undefined || r.role === query.role) &&
        (query.userId === undefined || r.userId === query.userId) &&
        (query.deviceId === undefined || r.deviceId === query.deviceId) &&
        (query.conn === undefined || r.conn === query.conn) &&
        (query.reason === undefined ||
          (typeof query.reason === "string"
            ? r.reason === query.reason
            : query.reason.test(r.reason ?? ""))),
    );
  }

  records(query: AuditQuery = {}): AuditRecord[] {
    return this.matching(query, true);
  }

  waitFor(query: AuditQuery, timeoutMs = 500): Promise<AuditRecord> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const hit = this.records(query)[0];
        if (!hit) return;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(hit);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        const quiet = this.matching(query, false);
        const since = this.all.filter(
          (r) => query.since === undefined || r.seq >= query.since,
        );
        reject(
          new Error(
            [
              `not audited: no record matching ${describe(query)} within ${timeoutMs} ms.`,
              quiet.length > 0
                ? `It was logged only below the production level: ${quiet
                    .map((r) => `${r.level} "${r.msg}"`)
                    .join(", ")}.`
                : "Nothing matching was logged at any level.",
              `Refusal records in the window: ${
                since.map((r) => `${r.level}/${r.kind}`).join(", ") || "none"
              }.`,
            ].join(" "),
          ),
        );
      }, timeoutMs);
      this.waiters.add(check);
      check();
    });
  }
}

function describe(query: AuditQuery): string {
  const { since: _since, ...rest } = query;
  return JSON.stringify(rest, (_k, v) => (v instanceof RegExp ? String(v) : v));
}
