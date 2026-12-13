import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LIMITS, llmParamsSchema, type ToolSpec } from "@bokybot/protocol";
import { z } from "zod";
import type { Logger } from "../log.ts";
import { mcpSpecs } from "../nodes/mcp.ts";
import { stripInvisible } from "../tools/types.ts";

const Request = z.discriminatedUnion("method", [
  z.object({ method: z.literal("tools/list") }),
  z.object({
    method: z.literal("tools/call"),
    params: z.object({
      name: z.string().max(64),
      arguments: z.record(z.string(), z.unknown()).default({}),
    }),
  }),
]);
const Query = z.object({ query: z.string().max(200) }).strict();
const Name = z.object({ name: z.string().max(64) }).strict();
const Call = Name.extend({ args: z.record(z.string(), z.unknown()) }).strict();
/** DF-35: the in-process SDK server registers the discovery tools with these zod shapes. */
export const discoveryShapes = {
  tool_search: Query.shape,
  tool_describe: Name.shape,
  tool_call: Call.shape,
};

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export interface McpResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}
export interface HubMcpEndpoint {
  /** The SDK adapter registers these handlers in its in-process MCP transport. */
  listTools(): McpTool[];
  callTool(name: string, args: unknown): Promise<McpResult>;
  /** Only pass this configuration to the child; it must never enter instructions or logs. */
  stdio(): { command: string; args: string[]; env: Record<string, string> };
  close(): void;
}

/** DF-64: one tool as the bridge exposes it: its MCP name, its Hub name, a one-line summary. */
export interface HubToolEntry {
  name: string;
  target: string;
  summary: string;
}

/** The first sentence of a Hub-written description, with no fence marker or hidden text. */
function summarize(description: string): string {
  const line = stripInvisible(description.split("\n")[0] ?? "")
    .replaceAll("<<<", "‹‹‹")
    .replaceAll(">>>", "›››")
    .trim();
  const sentence = /^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
  return sentence.length > 120 ? `${sentence.slice(0, 119)}…` : sentence;
}

/** Words that ask what there is rather than name a tool ("what can I do?"). */
const BROWSE = new Set(
  "a all any are available can do does have help i list me my of show the there these to tool tools use what which with you your".split(
    " ",
  ),
);

const discovery: McpTool[] = [
  {
    name: "tool_search",
    description:
      "Find this run's allowed Hub tools by name or purpose. Use an empty query to list them all.",
    inputSchema: z.toJSONSchema(Query),
  },
  {
    name: "tool_describe",
    description: "Read an allowed Hub tool's schema.",
    inputSchema: z.toJSONSchema(Name),
  },
  {
    name: "tool_call",
    description: "Call an allowed Hub tool with its validated arguments.",
    inputSchema: z.toJSONSchema(Call),
  },
];
const result = (text: string, isError = false): McpResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError } : {}),
});

/** DF-34: identity, tool ceiling and lifetime are captured here, never supplied by a peer. */
export function createHubMcp(options: {
  specs: readonly ToolSpec[];
  devices?: readonly string[];
  call(name: string, args: Record<string, unknown>): Promise<string>;
  signal: AbortSignal;
  expiresAt: number;
  now?: () => number;
  addSecret?: (value: string) => () => void;
  logger?: Pick<Logger, "warn">;
}): HubMcpEndpoint & {
  /** DF-64: the exposed tools, for the run's instructions. Names and summaries only. */
  catalog(): HubToolEntry[];
  /** Updates the bridge expiration deadline (e.g. once session setup finishes). */
  setExpiresAt(at: number): void;
} {
  const now = options.now ?? Date.now;
  let closed = false;
  let expiresAt = options.expiresAt;
  const live = () => !closed && !options.signal.aborted && now() < expiresAt;
  const aliases = options.specs.flatMap<
    (typeof options.specs)[number] & {
      target: string;
      action: string | undefined;
    }
  >((spec) => {
    if (spec.name === "memory_update")
      return [
        { ...spec, name: "remember", action: "add", target: spec.name },
        { ...spec, name: "forget", action: "remove", target: spec.name },
      ];
    return [
      {
        ...spec,
        name: spec.name === "memory_search" ? "search_memories" : spec.name,
        target: spec.name,
        action: undefined,
      },
    ];
  });
  // Reuse the exact node schema allowlist and description fence, rather than a second sanitizer.
  // DF-34: a Hub name may already be 64 chars (`mcp_<server>_<tool>`), so one that no longer fits
  // after `mcp_hub_` is truncated with a stable hash; `original` is the dispatch map back.
  const specs: ToolSpec[] = [];
  const original = new Map<string, (typeof aliases)[number]>();
  for (const s of aliases) {
    const suffix =
      s.name.length <= 56
        ? s.name
        : `${s.name.slice(0, 47)}_${createHash("sha256").update(s.name).digest("hex").slice(0, 8)}`;
    const [kept] = mcpSpecs({
      servers: [
        {
          name: "hub",
          tools: [
            {
              name: suffix,
              description: s.description,
              inputSchema: s.action
                ? {
                    ...s.params,
                    properties: Object.fromEntries(
                      Object.entries(
                        (s.params.properties ?? {}) as Record<string, unknown>,
                      ).filter(([key]) => key !== "action"),
                    ),
                    required: Array.isArray(s.params.required)
                      ? s.params.required.filter((key) => key !== "action")
                      : [],
                  }
                : s.params,
            },
          ],
        },
      ],
    });
    if (!kept || original.has(kept.name)) {
      console.warn(
        `runtime mcp: tool ${s.name} not exposed (invalid or duplicate)`,
      );
      continue;
    }
    specs.push(kept);
    original.set(kept.name, s);
  }
  const allowed = new Map(specs.map((s) => [s.name, s]));
  const catalog: HubToolEntry[] = specs.map((s) => {
    const from = original.get(s.name);
    return {
      name: s.name,
      target: from?.target ?? s.name,
      summary: summarize(from?.description ?? ""),
    };
  });
  // DF-64: a query that names nothing ("", "what can I do") lists every tool, as does one
  // that matches none, so a harness never concludes it has no tools.
  const search = (query: string) => {
    const q = query.toLowerCase().trim();
    const words = q.split(/[^a-z0-9_]+/).filter((w) => w && !BROWSE.has(w));
    const hits = catalog.filter(
      (t) =>
        t.name.includes(q) ||
        words.some(
          (w) => t.name.includes(w) || t.summary.toLowerCase().includes(w),
        ),
    );
    return words.length > 0 && hits.length > 0 ? hits : catalog;
  };
  const asTool = (s: ToolSpec): McpTool => ({
    name: s.name,
    description: s.description,
    inputSchema: llmParamsSchema(
      { ...s, targetable: original.get(s.name)?.targetable ?? false },
      options.devices,
    ),
  });
  let bridge: ReturnType<typeof Bun.serve> | undefined;
  let dir: string | undefined;
  const token = randomBytes(32).toString("hex");
  const release = options.addSecret?.(token);
  let secretReleased = false;
  const releaseSecret = () => {
    if (secretReleased) return;
    secretReleased = true;
    release?.();
  };
  if (options.signal.aborted) releaseSecret();
  else if (release)
    options.signal.addEventListener("abort", releaseSecret, { once: true });

  const endpoint: ReturnType<typeof createHubMcp> = {
    catalog: () => catalog.map((t) => ({ ...t })),
    setExpiresAt: (at) => {
      expiresAt = at;
    },
    listTools: () => (live() ? discovery : []),
    async callTool(name, args) {
      if (!live()) return result("run_ended", true);
      try {
        if (Buffer.byteLength(JSON.stringify(args)) > LIMITS.frameBytes)
          return result("invalid_args", true);
        if (name === "tool_search") {
          const { query } = Query.parse(args);
          return result(
            JSON.stringify(
              search(query)
                .slice(0, 32)
                .map((t) => ({ name: t.name, summary: t.summary })),
            ),
          );
        }
        if (name === "tool_describe") {
          const spec = allowed.get(Name.parse(args).name);
          return spec
            ? result(JSON.stringify(asTool(spec)))
            : result("unknown_tool", true);
        }
        if (name !== "tool_call") return result("unknown_tool", true);
        const input = Call.parse(args);
        const target = original.get(input.name);
        if (!target || !allowed.has(input.name))
          return result("unknown_tool", true);
        return result(
          await options.call(target.target, {
            ...input.args,
            ...(target.action ? { action: target.action } : {}),
          }),
        );
      } catch (err) {
        options.logger?.warn("runtime mcp tool call failed", {
          mcpTool: name,
          error: err instanceof Error ? err.name : "unknown",
        });
        return result("tool_error", true);
      }
    },
    stdio() {
      if (!live()) throw new Error("run_ended");
      if (!bridge) {
        dir = mkdtempSync(join(tmpdir(), "boky-mcp-"));
        chmodSync(dir, 0o700);
        bridge = Bun.serve({
          unix: join(dir, "bridge.sock"),
          maxRequestBodySize: LIMITS.frameBytes,
          async fetch(req, srv) {
            srv.timeout(req, 0);
            const auth = req.headers.get("authorization") ?? "";
            const expected = `Bearer ${token}`;
            const running = live();
            if (
              !running ||
              Buffer.byteLength(auth) !== Buffer.byteLength(expected) ||
              !timingSafeEqual(Buffer.from(auth), Buffer.from(expected))
            ) {
              options.logger?.warn("runtime mcp bridge rejected request", {
                reason: !running
                  ? closed
                    ? "closed"
                    : options.signal.aborted
                      ? "aborted"
                      : "expired"
                  : "unauthorized",
              });
              return new Response("unauthorized", { status: 401 });
            }
            const parsed = Request.safeParse(
              await req.json().catch(() => null),
            );
            if (!parsed.success) {
              options.logger?.warn("runtime mcp bridge rejected request", {
                reason: "invalid_request",
              });
              return new Response("invalid_request", { status: 400 });
            }
            return Response.json(
              parsed.data.method === "tools/list"
                ? { tools: endpoint.listTools() }
                : await endpoint.callTool(
                    parsed.data.params.name,
                    parsed.data.params.arguments,
                  ),
            );
          },
        });
      }
      return {
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL(
              import.meta.url.endsWith(".ts")
                ? "./boky-mcp.ts"
                : "./boky-mcp.js",
              import.meta.url,
            ),
          ),
        ],
        env: {
          BOKY_MCP_SOCKET: join(dir as string, "bridge.sock"),
          BOKY_MCP_TOKEN: token,
        },
      };
    },
    close() {
      closed = true;
      options.signal.removeEventListener("abort", endpoint.close);
      if (release) options.signal.removeEventListener("abort", releaseSecret);
      releaseSecret();
      bridge?.stop(true);
      if (dir) rmSync(dir, { recursive: true, force: true });
    },
  };
  options.signal.addEventListener("abort", endpoint.close, { once: true });
  return endpoint;
}
