/** H-45 structural JSON Schema allowlist for untrusted MCP tool specs (T4.11, INV-15). */
import { stripInvisible } from "./types.ts";

export const MCP_MAX_DESCRIPTION = 1024;
export const MCP_MAX_PARAM_DESCRIPTION = 200;
export const MCP_MAX_PARAMS_TEXT = 2048;
export const MCP_MAX_TOOLS = 128;

const PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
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
const WS_RE = /\s+/g;
const MAX_DEPTH = 6;
const MAX_ENUM = 64;

export type McpSchema = {
  [key: string]: unknown;
  properties?: Record<string, unknown>;
};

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
  if (
    (typeof s.type === "string" && JSON_TYPES.has(s.type)) ||
    (Array.isArray(s.type) &&
      s.type.every((t) => typeof t === "string" && JSON_TYPES.has(t)))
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
  const isSafeEnumValue = (v: unknown): boolean =>
    v === null ||
    typeof v === "number" ||
    typeof v === "boolean" ||
    (typeof v === "string" && v.length <= 100 && cleanMcpText(v) === v);
  if (Array.isArray(s.enum) && s.enum.length <= MAX_ENUM) {
    const values = s.enum.filter(isSafeEnumValue);
    if (values.length > 0) out.enum = values;
  } else if (s.const !== undefined && isSafeEnumValue(s.const)) {
    out.enum = [s.const];
  }
  if (typeof s.description === "string" && path !== "") {
    const text = cleanMcpText(s.description).replace(WS_RE, " ").trim();
    if (text !== "")
      notes.push(`${path}: ${clipMcpText(text, MCP_MAX_PARAM_DESCRIPTION)}`);
  }
  if (typeof s.properties === "object" && s.properties !== null) {
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(s.properties)) {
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
  if (Array.isArray(s.anyOf) && s.anyOf.length > 0 && s.anyOf.length <= 16) {
    const branches: McpSchema[] = [];
    for (const branch of s.anyOf) {
      const cleaned = cleanMcpSchema(branch, depth + 1, path, notes);
      if (cleaned === null) return null;
      branches.push(cleaned);
    }
    if (branches.length > 0) out.anyOf = branches;
  }
  return out;
}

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

export function describeMcpTool(
  intro: string,
  text: string,
  notes: readonly string[],
): string {
  const body = clipMcpText(cleanMcpText(text).trim(), MCP_MAX_DESCRIPTION);
  const params = clipMcpText(notes.join("\n"), MCP_MAX_PARAMS_TEXT);
  return [
    intro,
    "<<<",
    body || "(no description)",
    ...(params ? ["Parameters:", params] : []),
    ">>>",
  ].join("\n");
}

export const cleanMcpText = (text: string): string =>
  stripInvisible(text).replaceAll("<<<", "‹‹‹").replaceAll(">>>", "›››");

export const clipMcpText = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;
