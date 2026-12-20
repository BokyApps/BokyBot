/**
 * Credential quarantine (H-64, P-09): holds detected credentials in temporary vault slots,
 * tracks discovered source locations (H-66), and handles `secret.keep` / `secret.discard`.
 */

import type { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import {
  type BotId,
  type ClientToHub,
  type ConversationId,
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
import { detectSecrets, replaceHits, type SecretHit } from "./detect.ts";
import { callSources, type HostInfo, sourceKey } from "./sources.ts";

export const QUARANTINE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_HOLDS_PER_RUN = 20;
export const MAX_HOLDS_PER_USER = 20;
export const MAX_SOURCES_PER_RUN = 20;
export const QUARANTINE_KIND = "quarantine";

const REDACTED = "[redacted]";
const MAX_DISMISSED_DIGESTS = 512;

/** File paths that are test suites, fixtures, mocks, or example/template configs. */
const TEST_OR_EXAMPLE_PATH_RE =
  /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|fixtures|testdata)\/|(?:^|\/)tests\/.*\.[a-z0-9]+$|\.(?:test|spec|stories|fixture|mock)\.[a-z0-9]+$|\.(?:example|sample|template|dist)(?:\.[a-z0-9]+)?$/i;

/** Grep/diff line prefix referencing a test, spec, fixture, or example file. */
const TEST_GREP_LINE_RE =
  /^\s*[+-]?\s*(?:[A-Za-z0-9_./-]*?(?:\.(?:test|spec|stories|fixture|mock)\.[A-Za-z0-9]+|(?:^|\/)(?:__tests__|__mocks__|__fixtures__|fixtures|testdata|tests)\/[^\s:]+))(?::\d+(?::\d+)?)?:/i;

/** Unit test harness or detector-implementation line markers. */
const TEST_OR_DETECTOR_CODE_RE =
  /\b(?:expect\s*\(|toBe\s*\(|toEqual\s*\(|toMatch(?:Object)?\s*\(|quarantine\.hold\s*\(|detectSecrets\s*\(|CREDENTIAL_RULES\b|mockResolvedValue|mockReturnValue|vi\.fn\s*\(|jest\.fn\s*\(|describe\s*\(|it\s*\(|test\s*\()/;

/** Source-code snippet markers for generic/low-confidence assignment matches. */
const GENERIC_CODE_SNIPPET_RE =
  /\b(?:JSON\.stringify\s*\(|export\s+const\s+|(?:const|let|var)\s+[A-Za-z_$]|function\s+[A-Za-z_$]|interface\s+[A-Za-z_$]|type\s+[A-Za-z_$]|return\s+\{|new\s+RegExp\s*\()/;

/** Serialized/double-escaped JSON wrapper typical of internal runtime_other tool echoes. */
const JSON_ESCAPED_BLOB_RE = /\\n|\\"/;

/** Returns true when a file path is clearly a test, fixture, mock, or example template. */
export function isTestOrExamplePath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  return TEST_OR_EXAMPLE_PATH_RE.test(normalized);
}

function lineContaining(text: string, start: number, end: number): string {
  const lineStart = text.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const nextNl = text.indexOf("\n", end);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  return text.slice(lineStart, lineEnd);
}

/**
 * Decides whether a detected hit should become a user-facing Held Secret card or stay
 * redacted-only (`[redacted]`). Defensive redaction ALWAYS runs for every hit regardless.
 */
function shouldHoldHitForUser(
  hit: SecretHit,
  text: string,
  source: SecretSource,
): boolean {
  if (source.kind === "file" && isTestOrExamplePath(source.path)) {
    return false;
  }
  const line = lineContaining(text, hit.start, hit.end);
  if (TEST_GREP_LINE_RE.test(line) || TEST_OR_DETECTOR_CODE_RE.test(line)) {
    return false;
  }
  const isGeneric = hit.sourceType === "generic_assignment";
  if (isGeneric && GENERIC_CODE_SNIPPET_RE.test(line)) {
    return false;
  }
  if (source.kind === "tool" && source.tool === "runtime_other") {
    if (isGeneric || JSON_ESCAPED_BLOB_RE.test(line)) {
      return false;
    }
  }
  return true;
}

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
  if (typeof value === "string" && value.length > 0) out.add(value);
}

/** Collects exact credential values from a decrypted `vault_item` JSON string. */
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
    const fields =
      v.type === "api_key"
        ? [v.key]
        : v.type === "login"
          ? [v.password, v.totp]
          : v.type === "card"
            ? [v.number, v.code]
            : v.type === "sudo"
              ? [v.password]
              : v.type === "ssh_key"
                ? [v.privateKey, v.passphrase, v.password, v.sudoPassword]
                : [v.keyValue];
    for (const f of fields) addExactSecret(out, f);
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  for (const [k, field] of Object.entries(parsed)) {
    if (!VAULT_SECRET_FALLBACK_FIELDS.has(k)) continue;
    if (typeof field === "string") addExactSecret(out, field);
    else if (Array.isArray(field)) {
      for (const entry of field) addExactSecret(out, entry);
    }
  }
}

export interface HoldContext {
  ownerId: UserId;
  runId?: RunId | undefined;
  botId?: BotId | undefined;
  /** Only populated when `ownerId` is the run's own user (INV-04). */
  conversationId?: ConversationId | undefined;
  /** Safe, scrubbed summary of what ran (e.g. command head or tool label). */
  sourceDetail?: string | undefined;
  source: SecretSource;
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
  conversation_id?: string | null;
  context_title?: string | null;
  source_detail?: string | null;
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
      botId: r.bot_id,
      kind: r.kind,
      label: r.label,
      source: readJson(r.source, "secret quarantine", r.id, "source"),
      conversationId: r.conversation_id ?? null,
      contextTitle: r.context_title ?? null,
      sourceDetail: r.source_detail ?? null,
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
  // Process-local ephemeral HMAC key so recently dismissed false positives stay redacted-only
  // without ever persisting a value or hash to SQLite, logs, or events (INV-07).
  const ephemeralDismissKey = randomBytes(32);
  const dismissedDigests = new Map<string, number>();

  const dismissKey = (userId: UserId, value: string): string =>
    `${userId}:${createHmac("sha256", ephemeralDismissKey).update(value).digest("base64url")}`;

  const rememberDismissed = (userId: UserId, value: string): void => {
    const key = dismissKey(userId, value);
    dismissedDigests.delete(key);
    dismissedDigests.set(key, now() + ttlMs);
    if (dismissedDigests.size > MAX_DISMISSED_DIGESTS) {
      const oldest = dismissedDigests.keys().next().value;
      if (oldest !== undefined) dismissedDigests.delete(oldest);
    }
  };

  const wasRecentlyDismissed = (userId: UserId, value: string): boolean => {
    const key = dismissKey(userId, value);
    const expiresAt = dismissedDigests.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now()) {
      dismissedDigests.delete(key);
      return false;
    }
    return true;
  };

  const scrubPart = (text: string): string => {
    const scrubbed = logger.scrub(text);
    return replaceHits(scrubbed, detectSecrets(scrubbed), () => REDACTED);
  };

  const cleanContextLine = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    const cleaned = scrubPart(raw)
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    return cleaned.length > 0 ? cleaned : undefined;
  };

  const lookupContextTitle = (
    ownerId: UserId,
    conversationId: ConversationId | undefined,
  ): string | undefined => {
    if (!conversationId) return undefined;
    try {
      const taskRow = db
        .query<{ title: string }, [string, string]>(
          "SELECT title FROM tasks WHERE conversation_id = ? AND user_id = ? LIMIT 1",
        )
        .get(conversationId, ownerId);
      if (taskRow?.title) return cleanContextLine(taskRow.title);
    } catch {
      // Minimal test DBs may not include tasks table; fall back to conversations.
    }
    try {
      const convRow = db
        .query<{ title: string }, [string, string]>(
          "SELECT title FROM conversations WHERE id = ? AND user_id = ? LIMIT 1",
        )
        .get(conversationId, ownerId);
      if (convRow?.title) return cleanContextLine(convRow.title);
    } catch {
      // Ignore if unavailable.
    }
    return undefined;
  };

  /** Scrubs untrusted source details before storage/emission (INV-07). */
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
        const parsed = SecretSource.safeParse(JSON.parse(r.source));
        return parsed.success ? [{ ...r, source: parsed.data }] : [];
      });
  };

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
    return (
      rows.find((r) => wanted.has(sourceKey(r.source, info)))?.found_at ?? null
    );
  }

  const pendingRunCount = (runId: string): number =>
    db
      .query<{ n: number }, [string, number]>(
        `SELECT COUNT(*) AS n FROM secret_quarantines
         WHERE run_id = ? AND status = 'pending' AND expires_at > ?`,
      )
      .get(runId, now())?.n ?? 0;

  const getRow = (userId: UserId, id: string): Row | null =>
    db
      .query<Row, [string, string]>(
        "SELECT * FROM secret_quarantines WHERE id = ? AND user_id = ?",
      )
      .get(id, userId);

  const resolve = (
    row: Row,
    status: "kept" | "discarded" | "expired",
    beforeDelete?: (value: string, emit: Emit) => void,
  ): QuarantineStatus => {
    const userId = row.user_id as UserId;
    return stream.commit((emit) => {
      const value =
        beforeDelete || status === "discarded"
          ? vault.get(userId, row.vault_ref)
          : null;
      const final = beforeDelete && value === null ? "expired" : status;
      const updated = db
        .query<Row, [string, number, string, string]>(
          `UPDATE secret_quarantines SET status = ?, resolved_at = ?
           WHERE id = ? AND user_id = ? AND status = 'pending' RETURNING *`,
        )
        .get(final, now(), row.id, userId);
      if (!updated) return getRow(userId, row.id)?.status ?? "expired";
      if (status === "discarded" && value !== null) {
        rememberDismissed(userId, value);
      }
      if (beforeDelete && value !== null) beforeDelete(value, emit);
      vault.delete(userId, row.vault_ref);
      emit(userId, {
        type: "secret.quarantineResolved",
        data: { quarantine: toQuarantine(updated) },
      });
      return updated.status;
    });
  };

  function sweep(): number {
    const rows = db
      .query<Row, [number]>(
        "SELECT * FROM secret_quarantines WHERE status = 'pending' AND expires_at <= ?",
      )
      .all(now());
    for (const row of rows) resolve(row, "expired");
    return rows.length;
  }

  function discardAll(userId: UserId): number {
    const rows = db
      .query<Row, [string]>(
        "SELECT * FROM secret_quarantines WHERE user_id = ? AND status = 'pending'",
      )
      .all(userId);
    for (const row of rows) resolve(row, "discarded");
    return rows.length;
  }

  function hold(text: string, ctx: HoldContext): string {
    const known = logger.scrubKnown(text);
    const hits = detectSecrets(known);
    if (hits.length === 0 && known === text) return known;
    const source = cleanSource(ctx.source);
    const holdableMask = hits.map((hit) =>
      shouldHoldHitForUser(hit, known, source),
    );
    const hasHoldableHit = holdableMask.some(Boolean);
    if (hasHoldableHit || known !== text) {
      if (!(source.kind === "file" && isTestOrExamplePath(source.path))) {
        recordSource(ctx.ownerId, ctx.runId, source);
      }
    }
    if (hits.length === 0) return known;
    if (!hasHoldableHit) {
      return replaceHits(known, hits, () => REDACTED);
    }

    const atNow = now();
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
        // Ignore corrupt/unreadable legacy rows.
      }
    }

    const savedValues = new Set<string>();
    if (
      hits.some((hit, i) => holdableMask[i] && !existingByValue.has(hit.value))
    ) {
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
          if (!val) continue;
          if (row.kind === "vault_item")
            collectVaultItemSecrets(val, savedValues);
          else savedValues.add(val);
        } catch {
          // Ignore corrupt/unreadable vault rows.
        }
      }
    }

    const contextTitle = lookupContextTitle(ctx.ownerId, ctx.conversationId);
    const sourceDetail = cleanContextLine(ctx.sourceDetail);

    let forOwner = existingRows.length;
    let forRun = ctx.runId ? pendingRunCount(ctx.runId) : 0;
    const placed = new Map<string, string>();
    let held = 0;
    let hitIndex = 0;

    const out = replaceHits(known, hits, (hit) => {
      const allowHold = holdableMask[hitIndex++] === true;
      if (!allowHold) return REDACTED;
      const done = placed.get(hit.value);
      if (done !== undefined) return done;
      const existingPlaceholder = existingByValue.get(hit.value);
      if (existingPlaceholder !== undefined) {
        placed.set(hit.value, existingPlaceholder);
        return existingPlaceholder;
      }
      if (
        savedValues.has(hit.value) ||
        wasRecentlyDismissed(ctx.ownerId, hit.value)
      ) {
        placed.set(hit.value, REDACTED);
        return REDACTED;
      }
      let put = REDACTED;
      if (forOwner < MAX_HOLDS_PER_USER && forRun < MAX_HOLDS_PER_RUN) {
        const at = now();
        const id = newId("quarantine");
        const q = SecretQuarantine.parse({
          id,
          userId: ctx.ownerId,
          ...(ctx.botId ? { botId: ctx.botId } : {}),
          ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
          ...(contextTitle ? { contextTitle } : {}),
          ...(sourceDetail ? { sourceDetail } : {}),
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
            return REDACTED;
          }
          db.query(
            `INSERT INTO secret_quarantines (id, user_id, run_id, bot_id, vault_ref, kind,
               label, source, conversation_id, context_title, source_detail,
               exposed, status, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          ).run(
            q.id,
            q.userId,
            ctx.runId ?? null,
            q.botId ?? null,
            ref,
            q.kind,
            q.label,
            JSON.stringify(q.source),
            q.conversationId ?? null,
            q.contextTitle ?? null,
            q.sourceDetail ?? null,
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

    if (held > 0) {
      logger.info("credentials found and held", {
        found: placed.size,
        held,
        exposed: ctx.exposed === true,
      });
    }
    return out;
  }

  const pendingRow = (
    userId: UserId,
    id: QuarantineId,
  ): Row | QuarantineStatus => {
    const row = getRow(userId, id);
    if (!row) throw new RpcError(ErrorCode.NotFound, "not found");
    if (row.status !== "pending") return row.status;
    if (row.expires_at <= now()) return resolve(row, "expired");
    return row;
  };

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
