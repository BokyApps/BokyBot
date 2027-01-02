/**
 * Lean gzipped client bootstrap (`GET /api/client/bootstrap`): single consistent SQLite
 * snapshot with batched message/run queries and async gzip compression.
 * Security (INV-04, INV-05, PR-27): Bearer or cookie auth (fail-closed), scoped to `userId`,
 * `sharedWith` redacted for non-owners, `Cache-Control: no-store`, `Vary: Accept-Encoding`.
 */
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import {
  type Approval,
  type Bot,
  type BotId,
  type Conversation,
  type Device,
  ErrorCode,
  Message,
  type QuarantineStatus,
  quarantinePlaceholder,
  RpcError,
  Run,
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
import { recipientBotView } from "../bots/inherited-devices.ts";
import type { HubApp, HubEnv } from "../http.ts";
import type { ProjectService } from "../projects/index.ts";
import { secretsRepo } from "../secrets/repo.ts";
import type { Storage } from "../storage/repos.ts";
import { compact, parseStored, readJson, rowMapper } from "../storage/util.ts";

const gzipAsync = promisify(gzip);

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
  conversation_id: string | null;
  context_title: string | null;
  source_detail: string | null;
  status: QuarantineStatus;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
}

interface BootstrapMessageRow {
  id: string;
  user_id: string;
  conversation_id: string;
  role: string;
  text: string;
  is_final: number;
  run_id: string | null;
  device_id: string | null;
  attachments: string | null;
  requested_by: string | null;
  boundary: string | null;
  email: string | null;
  reply_to_message_id: string | null;
  reply_to: string | null;
  created_at: number;
}

interface BootstrapRunRow {
  id: string;
  user_id: string;
  conversation_id: string;
  bot_id: string;
  trigger_message_id: string | null;
  status: string;
  model: string | null;
  trigger_kind: string;
  parent_run_id: string | null;
  routine_id: string | null;
  origin_device_id: string | null;
  tainted: number;
  taint_sources: string;
  usage: string | null;
  reasoning_effort: string | null;
  error: string | null;
  waiting: string | null;
  started_at: number;
  finished_at: number | null;
}

const messageFromRow = rowMapper<BootstrapMessageRow, Message>(
  Message,
  "message",
  (r) => r.id,
  (r, j) => ({
    id: r.id,
    userId: r.user_id,
    conversationId: r.conversation_id,
    role: r.role,
    text: r.text,
    final: r.is_final === 1,
    runId: r.run_id,
    deviceId: r.device_id,
    attachments: j("attachments", r.attachments),
    requestedBy: j("requestedBy", r.requested_by),
    boundary: j("boundary", r.boundary),
    replyToMessageId: r.reply_to_message_id,
    replyTo: j("replyTo", r.reply_to),
    email: j("email", r.email),
    createdAt: r.created_at,
  }),
);

const runFromRow = rowMapper<BootstrapRunRow, Run>(
  Run,
  "run",
  (r) => r.id,
  (r, j) => ({
    id: r.id,
    userId: r.user_id,
    conversationId: r.conversation_id,
    botId: r.bot_id,
    triggerMessageId: r.trigger_message_id,
    status: r.status,
    model: j("model", r.model),
    trigger: r.trigger_kind,
    parentRunId: r.parent_run_id,
    routineId: r.routine_id,
    originDeviceId: r.origin_device_id,
    tainted: r.tainted === 1,
    taintSources: j("taint_sources", r.taint_sources),
    usage: j("usage", r.usage),
    reasoningEffort: r.reasoning_effort,
    error: j("error", r.error),
    waiting: j("waiting", r.waiting),
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  }),
);

export interface ClientBootstrapRoutesOptions {
  sessionUser: (token: string | undefined) => UserId | null;
  storage: Storage;
  projects: Pick<ProjectService, "listTasks">;
}

function clampMessagesLimit(value: number): number {
  return Math.max(
    MIN_MESSAGES_PER_CONVERSATION,
    Math.min(MAX_MESSAGES_PER_CONVERSATION, Math.trunc(value)),
  );
}

function parseMessagesLimit(raw: string | undefined): number {
  if (!raw) return DEFAULT_MESSAGES_PER_CONVERSATION;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n)
    ? clampMessagesLimit(n)
    : DEFAULT_MESSAGES_PER_CONVERSATION;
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
      .map((b) => recipientBotView(storage.devices, userId, b)),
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
  for (const d of storage.devices.list(userId)) byId.set(d.id, d);
  for (const d of storage.devices.listAccessible(userId)) {
    if (!byId.has(d.id)) {
      byId.set(d.id, d.userId === userId ? d : { ...d, sharedWith: [] });
    }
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
  const limit = clampMessagesLimit(messagesPerConversation);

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
      .query<QuarantineBootstrapRow, [string]>(
        `SELECT id, user_id, bot_id, kind, label, source, conversation_id, context_title,
                source_detail, status, created_at, expires_at, resolved_at
         FROM secret_quarantines
         WHERE user_id = ? AND status = 'pending'
         ORDER BY created_at DESC
         LIMIT 200`,
      )
      .all(userId);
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
          conversationId: r.conversation_id,
          contextTitle: r.context_title,
          sourceDetail: r.source_detail,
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
      prioritizeNonSettledTasks: true,
    });

    const recentMessages: Record<string, Message[]> = {};
    const hasMoreMessages: Record<string, boolean> = {};
    const activeRunIds = new Set<string>(activeRuns.map((r) => r.id));
    const referencedRunIds = new Set<RunId>();

    if (conversations.length > 0) {
      const convIdsJson = JSON.stringify(conversations.map((c) => c.id));
      const rows = storage.db
        .query<BootstrapMessageRow, [string, string, number]>(
          `WITH ranked AS (
             SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id,
                    attachments, requested_by, boundary, email, reply_to_message_id, reply_to,
                    created_at, rowid AS rid,
                    ROW_NUMBER() OVER (
                      PARTITION BY conversation_id
                      ORDER BY created_at DESC, rowid DESC
                    ) AS rn
             FROM messages
             WHERE user_id = ? AND conversation_id IN (SELECT value FROM json_each(?))
           )
           SELECT id, user_id, conversation_id, role, text, is_final, run_id, device_id,
                  attachments, requested_by, boundary, email, reply_to_message_id, reply_to,
                  created_at
           FROM ranked
           WHERE rn <= ?
           ORDER BY conversation_id, created_at ASC, rid ASC`,
        )
        .all(userId, convIdsJson, limit + 1);

      const byConv = new Map<string, Message[]>();
      for (const row of rows) {
        const msg = messageFromRow(row);
        let list = byConv.get(row.conversation_id);
        if (!list) {
          list = [];
          byConv.set(row.conversation_id, list);
        }
        list.push(msg);
      }
      for (const [convId, list] of byConv) {
        const hasMore = list.length > limit;
        const page = hasMore ? list.slice(list.length - limit) : list;
        if (page.length > 0) {
          recentMessages[convId] = page;
          for (const msg of page) {
            if (msg.runId && !activeRunIds.has(msg.runId)) {
              referencedRunIds.add(msg.runId);
            }
          }
        }
        if (hasMore) hasMoreMessages[convId] = true;
      }
    }

    const recentRuns =
      referencedRunIds.size === 0
        ? []
        : storage.db
            .query<BootstrapRunRow, [string, string]>(
              `SELECT id, user_id, conversation_id, bot_id, trigger_message_id, status, model,
                      trigger_kind, parent_run_id, routine_id, origin_device_id, tainted,
                      taint_sources, usage, reasoning_effort, error, waiting, started_at, finished_at
               FROM runs
               WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`,
            )
            .all(userId, JSON.stringify([...referencedRunIds]))
            .map(runFromRow);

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
    app.get("/api/client/bootstrap", async (c: Context<HubEnv>) => {
      const auth = authenticateSession(
        c.req.header("authorization"),
        c.req.header("cookie"),
        options.sessionUser,
      );
      if (!auth.ok) return c.json({ error: "signed_out" }, 401, NO_STORE);
      const limit = parseMessagesLimit(c.req.query("messagesPerConversation"));
      const payload = buildClientBootstrap(
        options.storage,
        options.projects,
        auth.userId,
        limit,
      );
      if (!payload) return c.json({ error: "signed_out" }, 401, NO_STORE);
      const jsonBytes = Buffer.from(JSON.stringify(payload), "utf8");
      const acceptEncoding = c.req.header("accept-encoding") ?? "";
      if (/\bgzip\b/i.test(acceptEncoding)) {
        const gzipped = await gzipAsync(jsonBytes);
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
