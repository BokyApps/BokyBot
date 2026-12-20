/**
 * Google Workspace AI Tools Addendum compliance helpers:
 * identify Google connectors and redact cached `trace_steps` tool results on disconnect.
 */
import type { Database } from "bun:sqlite";
import type { UserId } from "@bokybot/protocol";
import { isRecord } from "./shared.ts";

export const GOOGLE_DISCONNECT_TOMBSTONE =
  "[Cleared when Google connector was disconnected]";

export const GOOGLE_WORKSPACE_COMPOSIO_SLUGS = [
  "gmail",
  "googlecalendar",
  "googledrive",
  "googledocs",
  "googlesheets",
  "googleslides",
  "googletasks",
  "googlechat",
] as const;

export const GOOGLE_WORKSPACE_COMPOSIO_SLUG_SET: ReadonlySet<string> = new Set(
  GOOGLE_WORKSPACE_COMPOSIO_SLUGS,
);

const CONSUMER_META_TOOLS: ReadonlySet<string> = new Set([
  "composio_composio_multi_execute_tool",
  "composio_multi_execute_tool",
  "composio_composio_proxy_execute",
  "composio_proxy_execute",
]);

export function isGoogleMcpConnector(input: {
  catalogueId?: string | null;
  host?: string | null;
  url?: string | null;
}): boolean {
  if (input.catalogueId?.startsWith("google_") === true) return true;
  let host = input.host?.trim().toLowerCase() ?? "";
  if (host === "" && input.url) {
    try {
      host = new URL(input.url).hostname.toLowerCase();
    } catch {
      return false;
    }
  }
  return (
    host !== "" &&
    (host === "mcp.googleapis.com" ||
      host.endsWith("mcp.googleapis.com") ||
      host.endsWith(".googleapis.com") ||
      host === "google.com" ||
      host.endsWith(".google.com"))
  );
}

export function isGoogleComposioToolkit(toolkit: string): boolean {
  const slug = toolkit.trim().toLowerCase();
  return slug === "gmail" || slug === "youtube" || slug.startsWith("google");
}

interface TraceRow {
  id: string;
  run_id: string;
  kind: string;
  data: string;
}

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function purgeTraceToolResults(
  db: Database,
  userId: UserId,
  matchesCall: (toolName: string, args: Record<string, unknown>) => boolean,
): number {
  const callRows = db
    .query<TraceRow, [string]>(
      "SELECT id, run_id, kind, data FROM trace_steps WHERE user_id = ? AND kind = 'tool_call'",
    )
    .all(userId);

  const matchedCallKeys = new Set<string>();
  const matchedRuns = new Set<string>();
  for (const row of callRows) {
    const data = parseObject(row.data);
    if (!data) continue;
    const tool = typeof data.tool === "string" ? data.tool : "";
    const callId = typeof data.callId === "string" ? data.callId : "";
    if (!tool || !callId) continue;
    const args = isRecord(data.args) ? data.args : {};
    if (matchesCall(tool, args)) {
      matchedCallKeys.add(`${row.run_id}\n${callId}`);
      matchedRuns.add(row.run_id);
    }
  }
  if (matchedCallKeys.size === 0) return 0;

  let redacted = 0;
  const selectResults = db.query<TraceRow, [string, string]>(
    "SELECT id, run_id, kind, data FROM trace_steps WHERE user_id = ? AND run_id = ? AND kind = 'tool_result'",
  );
  const updateResult = db.query(
    "UPDATE trace_steps SET data = ? WHERE id = ? AND user_id = ?",
  );

  for (const runId of matchedRuns) {
    for (const row of selectResults.all(userId, runId)) {
      const data = parseObject(row.data);
      if (!data) continue;
      const callId = typeof data.callId === "string" ? data.callId : "";
      if (!matchedCallKeys.has(`${row.run_id}\n${callId}`)) continue;
      const next: Record<string, unknown> = {
        ...data,
        output: GOOGLE_DISCONNECT_TOMBSTONE,
        truncated: false,
      };
      delete next.attachments;
      if (isRecord(data.error)) {
        next.error = { ...data.error, message: GOOGLE_DISCONNECT_TOMBSTONE };
      }
      updateResult.run(JSON.stringify(next), row.id, userId);
      redacted += 1;
    }
  }
  return redacted;
}

export function purgeGoogleMcpTraces(
  db: Database,
  userId: UserId,
  input: { slug: string; toolNames?: readonly string[] },
): number {
  const prefix = `mcp_${input.slug}_`;
  const exact = new Set(input.toolNames ?? []);
  return purgeTraceToolResults(
    db,
    userId,
    (tool) => tool.startsWith(prefix) || exact.has(tool),
  );
}

function consumerArgsMentionToolkits(
  args: Record<string, unknown>,
  exactSlugs: ReadonlySet<string>,
  prefixes: readonly string[],
): boolean {
  const check = (value: unknown): boolean => {
    if (typeof value !== "string") return false;
    const lower = value.trim().toLowerCase();
    return exactSlugs.has(lower) || prefixes.some((p) => lower.startsWith(p));
  };
  if (Array.isArray(args.tools)) {
    for (const item of args.tools) {
      if (!isRecord(item)) continue;
      if (
        check(item.tool_slug) ||
        check(item.slug) ||
        check(item.toolkit) ||
        check(item.toolkit_slug)
      ) {
        return true;
      }
    }
  }
  return (
    check(args.toolkit) || check(args.toolkit_slug) || check(args.tool_slug)
  );
}

export function purgeGoogleComposioTraces(
  db: Database,
  userId: UserId,
  toolkits: readonly string[],
  extraToolNames: readonly string[] = [],
): number {
  const googleToolkits = toolkits
    .map((t) => t.trim().toLowerCase())
    .filter(isGoogleComposioToolkit);
  if (googleToolkits.length === 0 && extraToolNames.length === 0) return 0;
  const exactSlugs = new Set(googleToolkits);
  const slugPrefixes = googleToolkits.map((s) => `${s}_`);
  const toolPrefixes = googleToolkits.map((s) => `composio_${s}_`);
  const exact = new Set(extraToolNames.map((n) => n.toLowerCase()));
  return purgeTraceToolResults(db, userId, (tool, args) => {
    const lower = tool.toLowerCase();
    if (exact.has(lower) || toolPrefixes.some((p) => lower.startsWith(p))) {
      return true;
    }
    return (
      CONSUMER_META_TOOLS.has(lower) &&
      consumerArgsMentionToolkits(args, exactSlugs, slugPrefixes)
    );
  });
}
