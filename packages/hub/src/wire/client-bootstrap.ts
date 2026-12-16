/**
 * Lean gzipped client bootstrap (`GET /api/client/bootstrap`): gives mobile and fresh clients
 * a point-in-time consistent state snapshot in one HTTP request, bounded to recent messages
 * per conversation and completely excluding historical `trace_steps` (which are loaded on
 * demand via `run.traceSteps`).
 *
 * Security (INV-04, INV-05, PR-27):
 * - Authenticates via `Authorization: Bearer <token>` or `boky_session` cookie (fail-closed;
 *   a Bearer header never falls back to a cookie).
 * - Every query is scoped to the authenticated `userId`.
 * - Shared bots and shared devices have `sharedWith` redacted for non-owners.
 * - Response carries `Cache-Control: no-store` and `Vary: Accept-Encoding`.
 */

import {
  type Approval,
  type Bot,
  type BotId,
  type Conversation,
  type ConversationId,
  type Device,
  ErrorCode,
  type Message,
  type QuarantineStatus,
  quarantinePlaceholder,
  RpcError,
  type Run,
  type RunId,
  type RunStatus,
  SecretQuarantine,
  type SecretRequest,
  type Task,
  type UiPreferences,
  type User,
  type UserId,
} from "@bokybot/protocol";
import type { Context } from "hono";
import { authenticateSession } from "../accounts/session-auth.ts";
import type { HubApp, HubEnv } from "../http.ts";
import type { ProjectService } from "../projects/index.ts";
import { secretsRepo } from "../secrets/repo.ts";
import type { Storage } from "../storage/repos.ts";
import { compact, parseStored, readJson } from "../storage/util.ts";

const NO_STORE = {
  "cache-control": "no-store",
  vary: "Accept-Encoding",
} as const;

const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "awaiting_approval",
];

const DEFAULT_MESSAGES_PER_CONVERSATION = 40;
const MIN_MESSAGES_PER_CONVERSATION = 1;
const MAX_MESSAGES_PER_CONVERSATION = 100;
const MAX_BOOTSTRAP_CONVERSATIONS = 500;

export interface ClientBootstrapPayload {
  headSeq: number;
  user: User;
  uiPreferences: UiPreferences;
  bots: Bot[];
  primaryBotId?: BotId;
  devices: Device[];
  tasks: Task[];
  activeRuns: Run[];
  recentRuns: Run[];
  pendingApprovals: Approval[];
  pendingSecrets: SecretRequest[];
  pendingQuarantines: SecretQuarantine[];
  conversations: Conversation[];
  recentMessages: Record<string, Message[]>;
  hasMoreMessages: Record<string, boolean>;
}

interface QuarantineBootstrapRow {
  id: string;
  user_id: string;
  bot_id: string | null;
  kind: string;
  label: string;
  source: string;
  status: QuarantineStatus;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
}

export interface ClientBootstrapRoutesOptions {
  sessionUser: (token: string | undefined) => UserId | null;
  storage: Storage;
  projects: Pick<ProjectService, "listTasks">;
}

function parseMessagesLimit(raw: string | undefined): number {
  if (!raw) return DEFAULT_MESSAGES_PER_CONVERSATION;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return DEFAULT_MESSAGES_PER_CONVERSATION;
  return Math.max(
    MIN_MESSAGES_PER_CONVERSATION,
    Math.min(MAX_MESSAGES_PER_CONVERSATION, n),
  );
}

function listOrderedBots(
  storage: Storage,
  userId: UserId,
): { bots: Bot[]; primaryBotId?: BotId } {
  const visible = storage.bots.listVisible(userId);
  const own = visible.filter((b) => b.userId === userId);
  const primary = own.find((b) => b.primary);
  const listed = [
    ...own,
    ...visible
      .filter((b) => b.userId !== userId)
      .map((b) => ({ ...b, sharedWith: [] })),
  ];
  const position = new Map(
    storage.bots.order(userId).map((id, i) => [id as string, i]),
  );
  const at = (b: Bot) => position.get(b.id) ?? Number.MAX_SAFE_INTEGER;
  return {
    bots: listed.sort((a, b) => at(a) - at(b)),
    ...(primary ? { primaryBotId: primary.id } : {}),
  };
}

function listVisibleDevices(storage: Storage, userId: UserId): Device[] {
  const byId = new Map<string, Device>();
  for (const d of storage.devices.list(userId)) {
    byId.set(d.id, d);
  }
  for (const d of storage.devices.listAccessible(userId)) {
    if (byId.has(d.id)) continue;
    byId.set(d.id, d.userId === userId ? d : { ...d, sharedWith: [] });
  }
  return [...byId.values()];
}

export function buildClientBootstrap(
  storage: Storage,
  projects: Pick<ProjectService, "listTasks">,
  userId: UserId,
  messagesPerConversation = DEFAULT_MESSAGES_PER_CONVERSATION,
): ClientBootstrapPayload | null {
  const secrets = secretsRepo(storage.db);
  const limit = Math.max(
    MIN_MESSAGES_PER_CONVERSATION,
    Math.min(
      MAX_MESSAGES_PER_CONVERSATION,
      Math.trunc(messagesPerConversation),
    ),
  );

  // Single SQLite read transaction guarantees `headSeq` and every entity row belong to the
  // exact same committed point in time, so `client.subscribe(cursor = headSeq)` never misses
  // a concurrent commit or duplicates already-applied rows.
  return storage.db.transaction((): ClientBootstrapPayload | null => {
    const user = storage.users.get(userId);
    if (!user || user.disabled) return null;
    const uiPreferences = storage.uiPreferences.get(userId);

    const headSeq = storage.events.headSeq(userId);
    const { bots, primaryBotId } = listOrderedBots(storage, userId);
    const devices = listVisibleDevices(storage, userId);
    let tasks: Task[] = [];
    try {
      tasks = projects.listTasks(userId, { kind: "user" }, {});
    } catch (err) {
      if (err instanceof RpcError && err.code === ErrorCode.Forbidden) {
        tasks = [];
      } else {
        throw err;
      }
    }
    const activeRuns = storage.runs.list(userId, {
      statuses: ACTIVE_RUN_STATUSES,
      limit: 200,
    });
    const pendingApprovals = storage.approvals.listPendingForDecider(
      userId,
      200,
    );
    const pendingSecrets = secrets.listPendingRequests(userId, 200);
    const quarantineRows = storage.db
      .query(
        `SELECT id, user_id, bot_id, kind, label, source, status, created_at, expires_at, resolved_at
         FROM secret_quarantines
         WHERE user_id = ? AND status = 'pending'
         ORDER BY created_at DESC
         LIMIT 200`,
      )
      .all(userId) as QuarantineBootstrapRow[];
    const pendingQuarantines = quarantineRows.map((r) =>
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
          placeholder: quarantinePlaceholder(r.label, r.id),
          status: r.status,
          createdAt: r.created_at,
          expiresAt: r.expires_at,
          resolvedAt: r.resolved_at,
        }),
      ),
    );
    const conversations = storage.conversations.list(userId, {
      includeArchived: false,
      limit: MAX_BOOTSTRAP_CONVERSATIONS,
    });

    const recentMessages: Record<string, Message[]> = {};
    const hasMoreMessages: Record<string, boolean> = {};
    const activeRunIds = new Set<string>(activeRuns.map((r) => r.id));
    const referencedRunIds = new Set<RunId>();

    for (const conv of conversations) {
      const page = storage.messages.pageBefore(
        userId,
        conv.id as ConversationId,
        { limit },
      );
      if (page.messages.length > 0) {
        recentMessages[conv.id] = page.messages;
        for (const msg of page.messages) {
          if (msg.runId && !activeRunIds.has(msg.runId)) {
            referencedRunIds.add(msg.runId);
          }
        }
      }
      if (page.hasMore) {
        hasMoreMessages[conv.id] = true;
      }
    }

    const recentRuns: Run[] = [];
    for (const runId of referencedRunIds) {
      const run = storage.runs.get(userId, runId);
      if (run) recentRuns.push(run);
    }

    return {
      headSeq,
      user,
      uiPreferences,
      bots,
      ...(primaryBotId !== undefined ? { primaryBotId } : {}),
      devices,
      tasks,
      activeRuns,
      recentRuns,
      pendingApprovals,
      pendingSecrets,
      pendingQuarantines,
      conversations,
      recentMessages,
      hasMoreMessages,
    };
  })();
}

export function clientBootstrapRoutes(options: ClientBootstrapRoutesOptions) {
  return (app: HubApp): void => {
    app.get("/api/client/bootstrap", (c: Context<HubEnv>) => {
      const auth = authenticateSession(
        c.req.header("authorization"),
        c.req.header("cookie"),
        options.sessionUser,
      );
      if (!auth.ok) {
        return c.json({ error: "signed_out" }, 401, NO_STORE);
      }
      const limit = parseMessagesLimit(c.req.query("messagesPerConversation"));
      const payload = buildClientBootstrap(
        options.storage,
        options.projects,
        auth.userId,
        limit,
      );
      if (!payload) {
        return c.json({ error: "signed_out" }, 401, NO_STORE);
      }
      const jsonBytes = Buffer.from(JSON.stringify(payload), "utf8");
      const acceptEncoding = c.req.header("accept-encoding") ?? "";
      if (/\bgzip\b/i.test(acceptEncoding)) {
        const gzipped = Bun.gzipSync(jsonBytes);
        return new Response(gzipped, {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "content-encoding": "gzip",
            ...NO_STORE,
          },
        });
      }
      return new Response(jsonBytes, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          ...NO_STORE,
        },
      });
    });
  };
}
