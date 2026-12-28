import {
  type Bot,
  type BotId,
  defineTool,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { Storage } from "../storage/index.ts";
import { type HubTool, toolError } from "../tools/types.ts";

const MS_PER_DAY = 86_400_000;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;
const MAX_OUTPUT_CHARS = 16_000;

export interface RuntimeTelemetryToolsOptions {
  scrub?: (text: string) => string;
  now?: () => number;
  restrictExternal?: boolean;
}

type TelemetryStorage = Pick<Storage, "telemetry" | "bots">;

function parseIsoDateStartMs(dateStr: string): number | null {
  const ms = Date.parse(`${dateStr}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return null;
  if (!new Date(ms).toISOString().startsWith(`${dateStr}T`)) return null;
  return ms;
}

function resolveBotId(
  storage: TelemetryStorage,
  userId: UserId,
  currentBot: Bot,
  isSharedBot: boolean,
  botRef: string | undefined,
): { matched: boolean; botId?: BotId } {
  if (isSharedBot) {
    if (!botRef) return { matched: true, botId: currentBot.id };
    const needle = botRef.trim().toLowerCase();
    const same =
      currentBot.id.toLowerCase() === needle ||
      currentBot.name.trim().toLowerCase() === needle;
    return same ? { matched: true, botId: currentBot.id } : { matched: false };
  }
  if (botRef === undefined) return { matched: true };
  const needle = botRef.trim().toLowerCase();
  if (!needle) return { matched: false };
  const bots = storage.bots.listVisible(userId);
  const byId = bots.find((b) => b.id.toLowerCase() === needle);
  if (byId) return { matched: true, botId: byId.id };
  const byName = bots.find((b) => b.name.trim().toLowerCase() === needle);
  if (byName) return { matched: true, botId: byName.id };
  return { matched: false };
}

function scrubDeep<T>(value: T, scrub: (text: string) => string): T {
  if (typeof value === "string") return scrub(value) as T;
  if (Array.isArray(value)) {
    return value.map((item) => scrubDeep(item, scrub)) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        scrubDeep(v, scrub),
      ]),
    ) as T;
  }
  return value;
}

/**
 * Fast, read-only Hub telemetry query tool (`tool_telemetry`).
 * Summarizes per-tool latency (avg/p95/max/total), run queue wait times, and
 * recurring failure hotspots over 1–365 days without scraping giant raw logs.
 */
export function runtimeTelemetryTools(
  storage: TelemetryStorage,
  opts: RuntimeTelemetryToolsOptions = {},
): HubTool[] {
  const now = opts.now ?? Date.now;
  const scrub = opts.scrub ?? ((s: string) => s);

  return [
    {
      def: defineTool({
        name: "tool_telemetry",
        description:
          "Audit slow tool calls (avg/p95/max/total duration), run queue wait times, and recurring failure hotspots from the Hub's zero-token timing telemetry over the last 1–365 days (default 30). Scoped strictly to your own account.",
        params: z.object({
          days: z.number().int().min(1).max(MAX_DAYS).optional(),
          since: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .optional(),
          before: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .optional(),
          bot: z.string().min(1).max(120).optional(),
          tool: z.string().min(1).max(128).optional(),
          sortBy: z
            .enum([
              "total_duration",
              "avg_duration",
              "p95_duration",
              "calls",
              "errors",
            ])
            .optional(),
          limit: z.number().int().min(1).max(50).optional(),
        }),
        targetable: false,
        risk: "read",
      }),
      source: "memory",
      async run(args, ctx) {
        if (opts.restrictExternal === true || ctx.externalApp === true) {
          return toolError(
            "forbidden",
            "tool_telemetry is not available in external app chats",
          );
        }

        const isSharedBot = ctx.bot.userId !== ctx.userId;
        const botMatch = resolveBotId(
          storage,
          ctx.userId,
          ctx.bot,
          isSharedBot,
          typeof args.bot === "string" ? args.bot : undefined,
        );

        const nowMs = now();
        let sinceMs: number | undefined;
        if (typeof args.days === "number") {
          sinceMs = nowMs - args.days * MS_PER_DAY;
        } else if (
          typeof args.since !== "string" &&
          typeof args.before !== "string"
        ) {
          sinceMs = nowMs - DEFAULT_DAYS * MS_PER_DAY;
        }
        if (typeof args.since === "string") {
          const parsed = parseIsoDateStartMs(args.since);
          if (parsed === null) {
            return toolError(
              "invalid_args",
              "since must be a valid YYYY-MM-DD date",
            );
          }
          sinceMs = sinceMs === undefined ? parsed : Math.max(sinceMs, parsed);
        }

        let untilMs: number | undefined;
        if (typeof args.before === "string") {
          const parsed = parseIsoDateStartMs(args.before);
          if (parsed === null) {
            return toolError(
              "invalid_args",
              "before must be a valid YYYY-MM-DD date",
            );
          }
          untilMs = parsed + MS_PER_DAY - 1;
        }

        if (
          sinceMs !== undefined &&
          untilMs !== undefined &&
          sinceMs > untilMs
        ) {
          return toolError("invalid_args", "since must not be after before");
        }

        const toolFilter =
          typeof args.tool === "string"
            ? args.tool.trim() || undefined
            : undefined;
        const limit = typeof args.limit === "number" ? args.limit : 20;
        const sortBy =
          args.sortBy === "total_duration" ||
          args.sortBy === "avg_duration" ||
          args.sortBy === "p95_duration" ||
          args.sortBy === "calls" ||
          args.sortBy === "errors"
            ? args.sortBy
            : "total_duration";

        if (!botMatch.matched) {
          return {
            status: "ok",
            output: JSON.stringify({
              window: {
                ...(sinceMs !== undefined
                  ? { since: new Date(sinceMs).toISOString() }
                  : {}),
                ...(untilMs !== undefined
                  ? { until: new Date(untilMs).toISOString() }
                  : {}),
                sortBy,
              },
              totals: {
                totalCalls: 0,
                okCalls: 0,
                errorCalls: 0,
                timeoutCalls: 0,
                deniedCalls: 0,
                cancelledCalls: 0,
                totalDurationMs: 0,
                avgDurationMs: 0,
                maxDurationMs: 0,
                totalQueueWaitMs: 0,
              },
              runWait: {
                totalRuns: 0,
                queuedRuns: 0,
                avgQueueWaitMs: 0,
                p95QueueWaitMs: 0,
                maxQueueWaitMs: 0,
                avgDurationMs: 0,
                maxDurationMs: 0,
                byStatus: {},
                topErrorCategories: [],
              },
              tools: [],
              failureHotspots: [],
            }),
            truncated: false,
          };
        }

        const summary = storage.telemetry.summarize(ctx.userId, {
          ...(botMatch.botId ? { botId: botMatch.botId } : {}),
          ...(toolFilter !== undefined ? { tool: toolFilter } : {}),
          ...(sinceMs !== undefined ? { sinceMs } : {}),
          ...(untilMs !== undefined ? { untilMs } : {}),
          sortBy,
          limit,
        });

        const payload = scrubDeep(
          {
            window: {
              ...(sinceMs !== undefined
                ? { since: new Date(sinceMs).toISOString() }
                : {}),
              ...(untilMs !== undefined
                ? { until: new Date(untilMs).toISOString() }
                : {}),
              sortBy,
            },
            ...summary,
          },
          scrub,
        );

        let raw = JSON.stringify(payload);
        let truncated = false;
        if (raw.length > MAX_OUTPUT_CHARS) {
          // Trim tail items cleanly to keep valid JSON within MAX_OUTPUT_CHARS.
          const trimmed = {
            ...payload,
            tools: [...payload.tools],
            failureHotspots: [...payload.failureHotspots],
          };
          while (
            raw.length > MAX_OUTPUT_CHARS &&
            (trimmed.failureHotspots.length > 0 || trimmed.tools.length > 0)
          ) {
            if (trimmed.failureHotspots.length > trimmed.tools.length) {
              trimmed.failureHotspots.pop();
            } else if (trimmed.tools.length > 0) {
              trimmed.tools.pop();
            } else {
              trimmed.failureHotspots.pop();
            }
            raw = JSON.stringify(trimmed);
          }
          truncated = true;
        }

        return { status: "ok", output: raw, truncated };
      },
    },
  ];
}
