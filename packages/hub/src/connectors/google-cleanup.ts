/**
 * Google Workspace AI Tools Addendum compliance helpers:
 * - Identify Google Workspace MCP connectors and Composio Google apps.
 * - Purge/redact connector-scoped cached tool outputs in `trace_steps` for a user when a
 *   Google connector is disconnected, replacing cached output text with a neutral
 *   tombstone while preserving valid TraceStep JSON structure so traces never crash.
 */
import type { Database } from "bun:sqlite";
import type { UserId } from "@bokybot/protocol";

export const GOOGLE_DISCONNECT_TOMBSTONE =
  "[Cleared when Google connector was disconnected]";

/** Composio slugs that correspond to Google Workspace apps. */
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

/** True when a remote MCP connector belongs to Google / Google Workspace. */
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
      host = "";
    }
  }
  if (host === "") return false;
  return (
    host === "mcp.googleapis.com" ||
    host.endsWith("mcp.googleapis.com") ||
    host.endsWith(".googleapis.com") ||
    host === "google.com" ||
    host.endsWith(".google.com")
  );
}

/** True when a Composio toolkit slug belongs to a Google service. */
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

/**
 * Redacts cached `tool_result` outputs in `trace_steps` for `userId` whose matching
 * `tool_call` satisfies `matchesCall`. Preserves valid JSON schema fields on every row.
 * Returns the number of redacted `tool_result` rows.
 */
export function purgeTraceToolResults(
  db: Database,
  userId: UserId,
  matchesCall: (toolName: string, args: Record<string, unknown>) => boolean,
): number {
  const callRows = db
    .query<TraceRow, [string]>(
      `SELECT id, run_id, kind, data
       FROM trace_steps
       WHERE user_id = ? AND kind = 'tool_call'`,
    )
    .all(userId);

  const matchedCallKeys = new Set<string>();
  const matchedRuns = new Set<string>();
  for (const row of callRows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.data);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const data = parsed as Record<string, unknown>;
    const tool = typeof data.tool === "string" ? data.tool : "";
    const callId = typeof data.callId === "string" ? data.callId : "";
    if (tool === "" || callId === "") continue;
    const args =
      typeof data.args === "object" &&
      data.args !== null &&
      !Array.isArray(data.args)
        ? (data.args as Record<string, unknown>)
        : {};
    if (matchesCall(tool, args)) {
      matchedCallKeys.add(`${row.run_id}\n${callId}`);
      matchedRuns.add(row.run_id);
    }
  }

  if (matchedCallKeys.size === 0) return 0;

  let redacted = 0;
  const selectResults = db.query<TraceRow, [string, string]>(
    `SELECT id, run_id, kind, data
     FROM trace_steps
     WHERE user_id = ? AND run_id = ? AND kind = 'tool_result'`,
  );
  const updateResult = db.query(
    "UPDATE trace_steps SET data = ? WHERE id = ? AND user_id = ?",
  );

  for (const runId of matchedRuns) {
    const resultRows = selectResults.all(userId, runId);
    for (const row of resultRows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.data);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null) continue;
      const data = parsed as Record<string, unknown>;
      const callId = typeof data.callId === "string" ? data.callId : "";
      if (!matchedCallKeys.has(`${row.run_id}\n${callId}`)) continue;

      const next: Record<string, unknown> = {
        ...data,
        output: GOOGLE_DISCONNECT_TOMBSTONE,
        truncated: false,
      };
      if ("attachments" in next) {
        delete next.attachments;
      }
      if (
        typeof data.error === "object" &&
        data.error !== null &&
        !Array.isArray(data.error)
      ) {
        const err = data.error as Record<string, unknown>;
        next.error = {
          ...err,
          message: GOOGLE_DISCONNECT_TOMBSTONE,
        };
      }
      updateResult.run(JSON.stringify(next), row.id, userId);
      redacted += 1;
    }
  }

  return redacted;
}

/**
 * Purges cached `trace_steps` tool results for a disconnected Google MCP connector.
 * Matches every tool under the server's `mcp_<slug>_` prefix plus any explicitly listed
 * tool names.
 */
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

/** True when a Consumer MCP `COMPOSIO_MULTI_EXECUTE_TOOL` call targets one of `toolkits`. */
function consumerArgsMentionToolkits(
  args: Record<string, unknown>,
  toolkits: readonly string[],
): boolean {
  const prefixes = toolkits.map((slug) => `${slug.toLowerCase()}_`);
  const exactSlugs = new Set(toolkits.map((slug) => slug.toLowerCase()));
  const checkSlug = (value: unknown): boolean => {
    if (typeof value !== "string") return false;
    const lower = value.trim().toLowerCase();
    return (
      exactSlugs.has(lower) ||
      prefixes.some((prefix) => lower.startsWith(prefix))
    );
  };
  const tools = args.tools;
  if (Array.isArray(tools)) {
    for (const item of tools) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Record<string, unknown>;
      if (
        checkSlug(entry.tool_slug) ||
        checkSlug(entry.slug) ||
        checkSlug(entry.toolkit) ||
        checkSlug(entry.toolkit_slug)
      ) {
        return true;
      }
    }
  }
  if (
    checkSlug(args.toolkit) ||
    checkSlug(args.toolkit_slug) ||
    checkSlug(args.tool_slug)
  ) {
    return true;
  }
  return false;
}

/**
 * Purges cached `trace_steps` tool results for one or more disconnected Composio Google
 * toolkits (handles both Developer Mode `composio_<toolkit>_*` tools and Consumer Mode
 * `composio_composio_multi_execute_tool` calls targeting those toolkits).
 */
export function purgeGoogleComposioTraces(
  db: Database,
  userId: UserId,
  toolkits: readonly string[],
  extraToolNames: readonly string[] = [],
): number {
  const googleToolkits = toolkits
    .map((t) => t.trim().toLowerCase())
    .filter((t) => isGoogleComposioToolkit(t));
  if (googleToolkits.length === 0 && extraToolNames.length === 0) return 0;
  const prefixes = googleToolkits.map((slug) => `composio_${slug}_`);
  const exact = new Set(extraToolNames.map((n) => n.toLowerCase()));
  return purgeTraceToolResults(db, userId, (tool, args) => {
    const lower = tool.toLowerCase();
    if (exact.has(lower)) return true;
    if (prefixes.some((prefix) => lower.startsWith(prefix))) return true;
    if (
      lower === "composio_composio_multi_execute_tool" ||
      lower === "composio_multi_execute_tool" ||
      lower === "composio_composio_proxy_execute" ||
      lower === "composio_proxy_execute"
    ) {
      return consumerArgsMentionToolkits(args, googleToolkits);
    }
    return false;
  });
}
