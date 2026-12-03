/**
 * The H-45 source allowlist, shared by every place a model is shown a tool that an MCP
 * server described: the node's stdio servers (`nodes/mcp.ts`) and CN-01a's remote servers
 * (`connectors/mcp.ts`). One implementation, so a fix or a new rule reaches both.
 *
 * A remote tool's name, description, parameters and schema are written by whoever runs the
 * server; none of it is trusted (T4.11, INV-15). This module keeps what a model can be
 * shown to structural JSON Schema keywords only:
 *
 * - no `title`, `default`, `examples`, `$ref`, `format` or `pattern` reaches the model, so
 *   no free text sits outside the fence and no pattern runs on the Hub's thread (review
 *   M1, M2);
 * - parameter names must be plain identifiers, and prototype-reachable names are refused;
 * - parameter descriptions are collected, not embedded, so they can be clipped and put
 *   inside the fence with the tool's own description;
 * - a schema that can't be kept safely is dropped rather than guessed at.
 */
import { stripInvisible } from "./types.ts";

/** The most of a tool's description a model sees. */
export const MCP_MAX_DESCRIPTION = 1024;
/** The most of one parameter's description. */
export const MCP_MAX_PARAM_DESCRIPTION = 200;
/** The most parameter text in one fenced block. */
export const MCP_MAX_PARAMS_TEXT = 2048;
/** The most tools one server may offer after cleaning. */
export const MCP_MAX_TOOLS = 128;

const PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
/** Names that would reach the prototype instead of the object (`props[key] = …`). */
const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const JSON_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);
const NUMERIC_KEYWORDS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
] as const;
const MAX_DEPTH = 6;
const MAX_ENUM = 64;

export type McpSchema = {
  [key: string]: unknown;
  properties?: Record<string, unknown>;
};

/**
 * A schema rebuilt from structural keywords only. Parameter descriptions are collected
 * into `notes` (they go inside the fence). Null if the schema can't be kept safely.
 */
export function cleanMcpSchema(
  input: unknown,
  depth: number,
  path: string,
  notes: string[],
): McpSchema | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {};
  }
  if (depth > MAX_DEPTH) return {};
  const s = input as Record<string, unknown>;
  const out: McpSchema = {};
  if (typeof s.type === "string" && JSON_TYPES.has(s.type)) out.type = s.type;
  else if (
    Array.isArray(s.type) &&
    s.type.every((t) => typeof t === "string" && JSON_TYPES.has(t))
  ) {
    out.type = s.type;
  }
  for (const key of NUMERIC_KEYWORDS) {
    if (typeof s[key] === "number" && Number.isFinite(s[key]))
      out[key] = s[key];
  }
  if (typeof s.additionalProperties === "boolean") {
    out.additionalProperties = s.additionalProperties;
  }
  if (Array.isArray(s.enum) && s.enum.length <= MAX_ENUM) {
    const values = s.enum.filter(
      (v) =>
        v === null ||
        typeof v === "number" ||
        typeof v === "boolean" ||
        (typeof v === "string" && v.length <= 100 && clean(v) === v),
    );
    if (values.length > 0) out.enum = values;
  }
  if (typeof s.description === "string" && path !== "") {
    const text = clean(s.description).replace(/\s+/g, " ").trim();
    if (text !== "")
      notes.push(`${path}: ${clip(text, MCP_MAX_PARAM_DESCRIPTION)}`);
  }
  if (typeof s.properties === "object" && s.properties !== null) {
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(s.properties)) {
      // A name is shown to the model as is: it must be a plain identifier.
      if (!PROPERTY_NAME.test(key) || RESERVED_NAMES.has(key)) return null;
      const child = cleanMcpSchema(
        value,
        depth + 1,
        path === "" ? key : `${path}.${key}`,
        notes,
      );
      if (child === null) return null;
      props[key] = child;
    }
    out.properties = props;
    if (Array.isArray(s.required)) {
      out.required = s.required.filter(
        (r): r is string => typeof r === "string" && Object.hasOwn(props, r),
      );
    }
  }
  if (s.items !== undefined) {
    const items = cleanMcpSchema(s.items, depth + 1, `${path}[]`, notes);
    if (items === null) return null;
    out.items = items;
  }
  return out;
}

/** The schema for one tool, or null when its shape can't be kept safely. */
export function mcpToolSchema(
  input: unknown,
): { schema: McpSchema; notes: string[] } | null {
  const notes: string[] = [];
  const schema = cleanMcpSchema(input, 0, "", notes);
  if (schema === null) return null;
  schema.type = "object";
  schema.properties = schema.properties ?? {};
  return { schema, notes };
}

/**
 * The fenced description a model reads. `intro` is BokyBot's own sentence and names the
 * source; the server's text is cut, put on its own lines, and can't close the fence early.
 */
export function describeMcpTool(
  intro: string,
  text: string,
  notes: readonly string[],
): string {
  const body = clip(clean(text).trim(), MCP_MAX_DESCRIPTION);
  const params = clip(notes.join("\n"), MCP_MAX_PARAMS_TEXT);
  return [
    intro,
    "<<<",
    body === "" ? "(no description)" : body,
    ...(params !== "" ? ["Parameters:", params] : []),
    ">>>",
  ].join("\n");
}

/** Untrusted text with no controls or invisible characters and no early fence close. */
export function cleanMcpText(text: string): string {
  return stripInvisible(text).replaceAll("<<<", "‹‹‹").replaceAll(">>>", "›››");
}

export function clipMcpText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function clean(text: string): string {
  return cleanMcpText(text);
}

function clip(text: string, max: number): string {
  return clipMcpText(text, max);
}
