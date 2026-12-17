/**
 * Quarantine for credentials a run comes across (H-64, P-09). The Hub holds a detected value
 * in a temporary vault slot (`kind: "quarantine"`), tells its owner (`secret.quarantined`),
 * and hands back a placeholder for the text the model, the trace and the chat get. The owner
 * keeps it as one of their secrets (`secret.keep`, H-61's `user_secret`) or discards it;
 * unanswered, it expires. Detection is heuristic ({@link detectSecrets}): nothing here
 * means "no secret got through".
 *
 * - **Values already in the vault keep `[redacted]`**: `logger.scrubKnown` runs first. A
 *   held value is in the vault too, so the same key seen again later is not a second hold.
 * - **Caps**: per run and per owner (20 pending each), so a page of fake keys can't flood
 *   the vault or the owner. Past a cap a find is redacted, not held.
 * - **The record never carries the value**: the label comes from the rule that matched, and
 *   the source (a path, a URL, a tool name: untrusted, INV-07) is scrubbed before it is
 *   stored or sent.
 * - **Expiry**: a discarded or expired value is deleted from the vault; the placeholder in
 *   the text stays.
 * - **Sources (H-66)**: the place a find came from is recorded under the find's owner, so a
 *   later call that reaches it asks ({@link recordedAt}, `sources.ts`). Keeping or
 *   discarding the value leaves it recorded; only `secret.forgetSource` allows it again.
 */
import type { Database } from "bun:sqlite";
import {
  type BotId,
  type ClientToHub,
  type Device,
  type DeviceId,
  DeviceInfo,
  ErrorCode,
  LIMITS,
  newId,
  type QuarantineId,
  type QuarantineKind,
  type QuarantineStatus,
  quarantinePlaceholder,
  RpcError,
  type RunId,
  SecretQuarantine,
  SecretSource,
  type SecretSourceRecord,
  type UserId,
  VaultValues,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { USER_SECRET_KIND } from "../secrets/index.ts";
import { secretsRepo } from "../secrets/repo.ts";
import { compact, parseStored, readJson } from "../storage/util.ts";
import type { Emit, EventStream } from "../stream/index.ts";
import type { Vault } from "../vault/index.ts";
import { detectSecrets, replaceHits } from "./detect.ts";
import { callSources, type HostInfo, sourceKey } from "./sources.ts";

/** How long a held value waits for its owner before the Hub lets it go. */
export const QUARANTINE_TTL_MS = 24 * 60 * 60 * 1000;
/** Most pending holds one run may open. */
export const MAX_HOLDS_PER_RUN = 20;
/** Most pending holds one owner may have. */
export const MAX_HOLDS_PER_USER = 20;
/**
 * Most new URL rows one run may add. Past it a run records no more pages (H-66 reviews 1, 7).
 * The cap is only on `url` rows: an injected page must not spend the run's budget on fake-key
 * URLs and so stop a real file read (`files_read ~/.aws/credentials`) from being recorded.
 */
export const MAX_SOURCES_PER_RUN = 20;
/** The vault `kind` a held value is sealed under. */
export const QUARANTINE_KIND = "quarantine";

const REDACTED = "[redacted]";

/**
 * Exact credential field names inspected if a legacy `vault_item` JSON payload does not
 * match the typed `VaultValues` schema. Never includes usernames, emails, URLs, notes,
 * public keys, or cardholder names, and never derives `.trim()` variants.
 */
const VAULT_SECRET_FALLBACK_FIELDS = new Set([
  "key",
  "password",
  "sudoPassword",
  "value",
  "secret",
  "token",
  "apiKey",
  "privateKey",
  "passphrase",
  "totp",
  "totpSecret",
  "keyValue",
  "cvv",
  "code",
  "number",
  "pin",
  "recoveryCodes",
]);

function addExactSecret(out: Set<string>, value: unknown): void {
  if (typeof value === "string" && value.length > 0) {
    out.add(value);
  }
}

/** Collects only exact secret credential values from a decrypted `vault_item` JSON string. */
function collectVaultItemSecrets(raw: string, out: Set<string>): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  const typed = VaultValues.safeParse(parsed);
  if (typed.success) {
    const v = typed.data;
    switch (v.type) {
      case "api_key":
        addExactSecret(out, v.key);
        return;
      case "login":
        addExactSecret(out, v.password);
        addExactSecret(out, v.totp);
        return;
      case "card":
        addExactSecret(out, v.number);
        addExactSecret(out, v.code);
        return;
      case "sudo":
        addExactSecret(out, v.password);
        return;
      case "ssh_key":
        addExactSecret(out, v.privateKey);
        addExactSecret(out, v.passphrase);
        addExactSecret(out, v.password);
        addExactSecret(out, v.sudoPassword);
        return;
      case "passkey":
        addExactSecret(out, v.keyValue);
        return;
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return;
  }
  for (const [k, field] of Object.entries(parsed)) {
    if (!VAULT_SECRET_FALLBACK_FIELDS.has(k)) continue;
    if (typeof field === "string") {
      addExactSecret(out, field);
    } else if (Array.isArray(field)) {
      for (const entry of field) addExactSecret(out, entry);
    }
  }
}

/** Where a scan's text came from, and whose a find in it is. */
export interface HoldContext {
  /** Who is asked: the device's owner for a device read, the run's user otherwise. */
  ownerId: UserId;
  runId?: RunId | undefined;
  /** The run's bot, which a kept value is bound to; none means discard-only. */
  botId?: BotId | undefined;
  /** As found: untrusted, scrubbed here before it is stored. */
  source: SecretSource;
  /** Found after the model: the value already reached the provider. */
  exposed?: boolean;
}

export interface QuarantineOptions {
  db: Database;
  vault: Pick<Vault, "put" | "get" | "delete">;
  stream: Pick<EventStream, "commit">;
  logger: Logger;
  ttlMs?: number;
  now?: () => number;
}

interface Row {
  id: string;
  user_id: string;
  run_id: string | null;
  bot_id: string | null;
  vault_ref: string;
  kind: string;
  label: string;
  source: string;
  exposed: number;
  status: QuarantineStatus;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
}

const toQuarantine = (r: Row): SecretQuarantine =>
  parseStored(
    SecretQuarantine,
    "secret quarantine",
    r.id,
    compact({
      id: r.id,
      userId: r.user_id,
      // Not emitted: a shared device's owner must not learn the member's run (INV-04).
      botId: r.bot_id,
      kind: r.kind,
      label: r.label,
      source: readJson(r.source, "secret quarantine", r.id, "source"),
      placeholder: quarantinePlaceholder(r.label, r.id),
      status: r.status,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      resolvedAt: r.resolved_at,
    }),
  );

export function createQuarantine(options: QuarantineOptions) {
  const { db, vault, stream, logger } = options;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? QUARANTINE_TTL_MS;
  const secrets = secretsRepo(db);

  /**
   * A source string with every credential in it replaced. `[redacted]` rather than a hold's
   * placeholder: H-66 matches a later call against the stored form, which must come out the
   * same every time the place is read.
   */
  const scrubPart = (text: string): string => {
    const scrubbed = logger.scrub(text);
    return replaceHits(scrubbed, detectSecrets(scrubbed), () => REDACTED);
  };

  /** `source` as it may be stored and sent (INV-07); a URL with a hit keeps its origin. */
  const cleanSource = (source: SecretSource): SecretSource => {
    let out: unknown;
    let fallback: SecretSource;
    switch (source.kind) {
      case "file":
        out = { ...source, path: scrubPart(source.path) };
        fallback = { kind: "tool", tool: "files", deviceId: source.deviceId };
        break;
      case "url": {
        fallback = { kind: "tool", tool: "web_fetch" };
        try {
          const url = new URL(source.url);
          url.username = "";
          url.password = "";
          url.search = "";
          url.hash = "";
          out = {
            kind: "url",
            url:
              scrubPart(url.pathname) === url.pathname
                ? url.href
                : `${url.origin}/`,
          };
        } catch {
          out = fallback;
        }
        break;
      }
      case "tool":
        out =
          scrubPart(source.tool) === source.tool
            ? source
            : { ...source, tool: "redacted" };
        fallback = { kind: "tool", tool: "redacted" };
        break;
      case "message":
        return source;
    }
    const parsed = SecretSource.safeParse(out);
    return parsed.success ? parsed.data : fallback;
  };

  /** A device's reported host, as `sourceKey` needs it; none until the device reports one. */
  const infoOf = (deviceId: DeviceId): HostInfo => {
    const row = db
      .query<{ info: string | null }, [string]>(
        "SELECT info FROM devices WHERE id = ?",
      )
      .get(deviceId);
    if (!row?.info) return undefined;
    const parsed = DeviceInfo.safeParse(
      readJson(row.info, "device", deviceId, "info"),
    );
    return parsed.success
      ? { os: parsed.data.os, homeDir: parsed.data.homeDir }
      : undefined;
  };

  /**
   * H-66: remembers where a find came from, under its owner. A place found again keeps one
   * row with the newer date. Not a place (a message, `shell`, a subagent): nothing.
   *
   * Rows the owner hasn't forgotten are never evicted (H-66 review 1): a steered run must
   * not erase a real place. Instead one run may add at most {@link MAX_SOURCES_PER_RUN} new
   * `url` rows; past that it records no more pages and logs how many. `file` and `mcp` rows
   * are not capped, so a real one is always recorded (H-66 review 7). `secret.sources` lists
   * the newest `LIMITS.list` of whatever the owner still has.
   */
  const recordSource = (
    ownerId: UserId,
    runId: RunId | undefined,
    source: SecretSource,
  ) => {
    const key = sourceKey(
      source,
      source.kind === "file" ? infoOf(source.deviceId) : undefined,
    );
    if (key === null) return;
    const at = now();
    let recorded = 0;
    let capped = false;
    db.transaction(() => {
      // A place already recorded keeps its row (and its first `run_id`), only the date moves.
      const held = db
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM secret_sources WHERE user_id = ? AND source_key = ?",
        )
        .get(ownerId, key);
      if (held) {
        db.query(
          "UPDATE secret_sources SET found_at = ? WHERE user_id = ? AND source_key = ?",
        ).run(at, ownerId, key);
        return;
      }
      // Only URL rows count against the cap (H-66 review 7): a page of fake keys can't use
      // the run's budget and leave a real `file` or `mcp` place unrecorded.
      if (runId && key.startsWith("url ")) {
        recorded =
          db
            .query<{ n: number }, [string]>(
              "SELECT COUNT(*) AS n FROM secret_sources WHERE run_id = ? AND source_key LIKE 'url %'",
            )
            .get(runId)?.n ?? 0;
        if (recorded >= MAX_SOURCES_PER_RUN) {
          capped = true;
          return;
        }
      }
      db.query(
        `INSERT INTO secret_sources (id, user_id, source, source_key, run_id, found_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        newId("secretSource"),
        ownerId,
        JSON.stringify(source),
        key,
        runId ?? null,
        at,
      );
    })();
    // Counts only: never the value, its label or where it was found.
    if (capped) {
      logger.info("a place was not recorded: the run reached its source cap", {
        runId,
        recorded,
      });
    }
  };

  type SourceRow = { id: string; source: string; found_at: number };
  const sourceRows = (userIds: readonly UserId[], limit?: number) => {
    const params: (UserId | number)[] =
      limit === undefined ? [...userIds] : [...userIds, limit];
    return db
      .query<SourceRow, (UserId | number)[]>(
        `SELECT id, source, found_at FROM secret_sources
         WHERE user_id IN (${userIds.map(() => "?").join(", ")})
         ORDER BY found_at DESC, id${limit === undefined ? "" : " LIMIT ?"}`,
      )
      .all(...params)
      .flatMap((r) => {
        // Written only by `recordSource`; a row that doesn't parse names no place.
        const parsed = SecretSource.safeParse(JSON.parse(r.source));
        return parsed.success ? [{ ...r, source: parsed.data }] : [];
      });
  };

  /**
   * When a secret was last found at a place this call reaches, or null (H-66). The call's
   * user's sources, and on a device someone else owns, the owner's too: H-64 recorded what
   * that device read under its owner, who also decides the ask (OQ-01). The call's target is
   * scrubbed as a recorded source was, so the two compare in the same form.
   */
  function recordedAt(
    call: {
      userId: UserId;
      tool: { name: string };
      args: Record<string, unknown>;
      deviceId: DeviceId | undefined;
    },
    device: Device | null,
  ): number | null {
    const owners =
      device && device.userId !== call.userId
        ? [call.userId, device.userId]
        : [call.userId];
    const rows = sourceRows(owners);
    if (rows.length === 0) return null;
    const info = device?.info;
    const wanted = new Set(
      callSources(call.tool.name, call.args, call.deviceId).map((s) =>
        sourceKey(cleanSource(s), info),
      ),
    );
    wanted.delete(null);
    // Newest first, so the first match is the date the card shows.
    const hit = rows.find((r) => wanted.has(sourceKey(r.source, info)));
    return hit?.found_at ?? null;
  }

  const pending = (column: "user_id" | "run_id", value: string): number =>
    db
      .query<{ n: number }, [string, number]>(
        `SELECT COUNT(*) AS n FROM secret_quarantines
         WHERE ${column} = ? AND status = 'pending' AND expires_at > ?`,
      )
      .get(value, now())?.n ?? 0;

  const getRow = (userId: UserId, id: string): Row | null =>
    db
      .query<Row, [string, string]>(
        "SELECT * FROM secret_quarantines WHERE id = ? AND user_id = ?",
      )
      .get(id, userId);

  /** Moves a pending hold to `status`, deleting its value, and tells its owner. */
  const resolve = (
    row: Row,
    status: "kept" | "discarded" | "expired",
    beforeDelete?: (value: string, emit: Emit) => void,
  ): QuarantineStatus => {
    const userId = row.user_id as UserId;
    return stream.commit((emit) => {
      const value = beforeDelete ? vault.get(userId, row.vault_ref) : null;
      // A value that went missing can't be kept: the hold has run out.
      const final = beforeDelete && value === null ? "expired" : status;
      // Compare-and-set from `pending` first, so a hold is answered once: a second keep
      // can't store a second copy.
      const updated = db
        .query<Row, [string, number, string, string]>(
          `UPDATE secret_quarantines SET status = ?, resolved_at = ?
           WHERE id = ? AND user_id = ? AND status = 'pending' RETURNING *`,
        )
        .get(final, now(), row.id, userId);
      if (!updated) return getRow(userId, row.id)?.status ?? "expired";
      if (beforeDelete && value !== null) beforeDelete(value, emit);
      vault.delete(userId, row.vault_ref);
      emit(userId, {
        type: "secret.quarantineResolved",
        data: { quarantine: toQuarantine(updated) },
      });
      return updated.status;
    });
  };

  /** Lets every hold past its expiry go. Returns how many. */
  function sweep(): number {
    const rows = db
      .query<Row, [number]>(
        "SELECT * FROM secret_quarantines WHERE status = 'pending' AND expires_at <= ?",
      )
      .all(now());
    for (const row of rows) resolve(row, "expired");
    return rows.length;
  }

  /**
   * Discards every pending hold of `userId` (SV-02's Emergency Purge): each goes through
   * `resolve`, so its value leaves the vault and its owner gets `secret.quarantineResolved`,
   * as a person's own discard would. Returns how many.
   */
  function discardAll(userId: UserId): number {
    const rows = db
      .query<Row, [string]>(
        "SELECT * FROM secret_quarantines WHERE user_id = ? AND status = 'pending'",
      )
      .all(userId);
    for (const row of rows) resolve(row, "discarded");
    return rows.length;
  }

  /**
   * `text` with each detected credential held and replaced by its placeholder (or by
   * `[redacted]` when a cap is reached or the vault refuses it). Must not be called inside
   * a `stream.commit`: each hold commits its own event.
   */
  function hold(text: string, ctx: HoldContext): string {
    const known = logger.scrubKnown(text);
    const hits = detectSecrets(known);
    if (hits.length === 0 && known === text) return known;
    const source = cleanSource(ctx.source);
    // H-66: the place is recorded for every credential in it: one past a cap, and one
    // already in the vault (`[redacted]` above, so not held a second time).
    recordSource(ctx.ownerId, ctx.runId, source);
    if (hits.length === 0) return known;
    const atNow = now();
    // Deduplicate against this owner's existing unexpired pending holds (bounded at
    // MAX_HOLDS_PER_USER) so repeated outputs or Hub restarts reuse the existing hold
    // instead of spamming duplicate "Needs You" alerts.
    const existingRows = db
      .query<Pick<Row, "id" | "label" | "vault_ref">, [string, number]>(
        `SELECT id, label, vault_ref FROM secret_quarantines
         WHERE user_id = ? AND status = 'pending' AND expires_at > ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(ctx.ownerId, atNow);
    const existingByValue = new Map<string, string>();
    for (const existing of existingRows) {
      try {
        const val = vault.get(ctx.ownerId, existing.vault_ref);
        if (val !== null && !existingByValue.has(val)) {
          existingByValue.set(
            val,
            quarantinePlaceholder(existing.label, existing.id),
          );
        }
      } catch {
        // Ignore corrupt/unreadable legacy rows; never fail redaction.
      }
    }
    // Deduplicate against secrets already saved in this owner's Vault (vault_item,
    // user_secret, provider_api_key) so saved secrets never spawn duplicate Held Secret
    // cards after Hub restarts or for 8–15 char passwords that the logger has not cached.
    const savedValues = new Set<string>();
    if (hits.some((hit) => !existingByValue.has(hit.value))) {
      const vaultRows = db
        .query<{ id: string; kind: string }, [string]>(
          `SELECT id, kind FROM vault_entries
           WHERE user_id = ? AND kind IN ('vault_item', 'user_secret', 'provider_api_key')
           ORDER BY id ASC`,
        )
        .all(ctx.ownerId);
      for (const row of vaultRows) {
        try {
          const val = vault.get(ctx.ownerId, row.id);
          if (val === null || val.length === 0) continue;
          if (row.kind === "vault_item") {
            collectVaultItemSecrets(val, savedValues);
          } else {
            savedValues.add(val);
          }
        } catch {
          // Ignore corrupt/unreadable vault rows; never fail redaction.
        }
      }
    }
    let forOwner = existingRows.length;
    let forRun = ctx.runId ? pending("run_id", ctx.runId) : 0;
    // One value seen twice in one text is one hold.
    const placed = new Map<string, string>();
    let held = 0;
    const out = replaceHits(known, hits, (hit) => {
      const done = placed.get(hit.value);
      if (done !== undefined) return done;
      const existingPlaceholder = existingByValue.get(hit.value);
      if (existingPlaceholder !== undefined) {
        placed.set(hit.value, existingPlaceholder);
        return existingPlaceholder;
      }
      if (savedValues.has(hit.value)) {
        placed.set(hit.value, REDACTED);
        return REDACTED;
      }
      let put = REDACTED;
      if (forOwner < MAX_HOLDS_PER_USER && forRun < MAX_HOLDS_PER_RUN) {
        const at = now();
        const id = newId("quarantine");
        // `runId` is kept in the row only (the per-run cap); the event never carries it,
        // so a device's owner can't learn the member's run (INV-04).
        const q = SecretQuarantine.parse({
          id,
          userId: ctx.ownerId,
          ...(ctx.botId ? { botId: ctx.botId } : {}),
          kind: hit.kind,
          label: hit.label,
          source,
          placeholder: quarantinePlaceholder(hit.label, id),
          status: "pending",
          createdAt: at,
          expiresAt: at + ttlMs,
        });
        put = stream.commit((emit) => {
          let ref: string;
          try {
            ref = vault.put(ctx.ownerId, QUARANTINE_KIND, hit.value);
          } catch {
            // Too large or not valid Unicode: hold nothing, but keep it out of the text.
            return REDACTED;
          }
          db.query(
            `INSERT INTO secret_quarantines (id, user_id, run_id, bot_id, vault_ref, kind,
               label, source, exposed, status, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          ).run(
            q.id,
            q.userId,
            ctx.runId ?? null,
            q.botId ?? null,
            ref,
            q.kind,
            q.label,
            JSON.stringify(q.source),
            ctx.exposed === true ? 1 : 0,
            q.createdAt,
            q.expiresAt,
          );
          emit(q.userId, {
            type: "secret.quarantined",
            data: { quarantine: q },
          });
          return q.placeholder;
        });
        if (put !== REDACTED) {
          forOwner++;
          forRun++;
          held++;
        }
      }
      placed.set(hit.value, put);
      return put;
    });
    // Counts only: never the value, its label or where it was found.
    logger.info("credentials found and held", {
      found: placed.size,
      held,
      exposed: ctx.exposed === true,
    });
    return out;
  }

  const notFound = () => new RpcError(ErrorCode.NotFound, "not found");

  /** The caller's hold, still pending and in time; otherwise the status it ended in. */
  const pendingRow = (
    userId: UserId,
    id: QuarantineId,
  ): Row | QuarantineStatus => {
    const row = getRow(userId, id);
    // Someone else's hold reads exactly like a missing one (PR-29).
    if (!row) throw notFound();
    if (row.status !== "pending") return row.status;
    if (row.expires_at <= now()) return resolve(row, "expired");
    return row;
  };

  /**
   * Moves a pending hold into the caller's Secret Vault (`vault_items`) in a single atomic
   * `stream.commit`, deleting the temporary quarantine entry and emitting
   * `secret.quarantineResolved`. Works even when `bot_id` is null.
   */
  function keepInVault<T>(
    userId: UserId,
    quarantineId: QuarantineId,
    save: (
      value: string,
      meta: { label: string; kind: QuarantineKind; botId: BotId | null },
      emit: Emit,
    ) => T,
  ): { status: QuarantineStatus; saved?: T } {
    const row = pendingRow(userId, quarantineId);
    if (typeof row === "string") return { status: row };
    let saved: T | undefined;
    const status = resolve(row, "kept", (value, emit) => {
      saved = save(
        value,
        {
          label: row.label,
          kind: row.kind as QuarantineKind,
          botId: (row.bot_id as BotId | null) ?? null,
        },
        emit,
      );
    });
    return saved !== undefined ? { status, saved } : { status };
  }

  const handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  } = {
    client: {
      methods: {
        "secret.keep": (conn, p) => {
          const userId = conn.identity.userId;
          // SV-02 keeps a held value as a vault item through `vault.add`; this path binds one use.
          // OB-92: a `terminal` use is one-shot, never a kept binding.
          if (
            p.use.kind === "vault" ||
            p.use.kind === "terminal" ||
            p.use.kind === "sudo"
          ) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "use: choose where it may be sent",
            );
          }
          const row = pendingRow(userId, p.quarantineId);
          if (typeof row === "string") return { status: row };
          // A kept value is bound to a bot (H-61); a hold without one can only be discarded.
          if (row.bot_id === null) {
            throw new RpcError(
              ErrorCode.Conflict,
              "this secret can only be discarded",
            );
          }
          const botId = row.bot_id as BotId;
          return {
            status: resolve(row, "kept", (value) => {
              const handle = vault.put(userId, USER_SECRET_KIND, value);
              secrets.addSecret(userId, {
                handle,
                label: p.label ?? row.label,
                use: p.use,
                botId,
                createdAt: now(),
              });
            }),
          };
        },
        "secret.discard": (conn, p) => {
          const row = pendingRow(conn.identity.userId, p.quarantineId);
          if (typeof row === "string") return { status: row };
          return { status: resolve(row, "discarded") };
        },
        "secret.discardAll": (conn) => ({
          discarded: discardAll(conn.identity.userId),
        }),
        "secret.sources": (conn) => ({
          sources: sourceRows([conn.identity.userId], LIMITS.list).map(
            (r): SecretSourceRecord => ({
              id: r.id as SecretSourceRecord["id"],
              source: r.source,
              foundAt: r.found_at,
            }),
          ),
        }),
        // Someone else's source reads like a missing one: nothing is deleted (INV-04).
        "secret.forgetSource": (conn, p) => ({
          forgotten:
            db
              .query("DELETE FROM secret_sources WHERE id = ? AND user_id = ?")
              .run(p.sourceId, conn.identity.userId).changes > 0,
        }),
      },
    },
  };

  return { hold, sweep, discardAll, keepInVault, recordedAt, handler };
}

export type Quarantine = ReturnType<typeof createQuarantine>;
