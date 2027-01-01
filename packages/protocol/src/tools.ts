import { z } from "zod";
import { Platform, Risk } from "./common.ts";

/*
 * Tool spec format (P-03).
 *
 * A tool is described by a `ToolSpec`: what the LLM sees (name, description, JSON Schema
 * params) plus what the Hub needs to route and gate it (targetable, risk, platforms).
 *
 * Built-in tools are defined in code with `defineTool`, shared by the Hub (which shows them
 * to the LLM and validates calls) and the node (which runs them). A node only *names* the
 * built-in tools it supports (`node.hello.tools`); it never supplies descriptions or
 * schemas, so a compromised node can't rewrite what the LLM is told. Externally described
 * tools (MCP) are untrusted and handled separately (SEC-41).
 */

/**
 * Lowercase snake_case, at most 64 chars: the intersection of what OpenAI, Anthropic and
 * Gemini accept for function names. Namespaces use a prefix, e.g. `files_read`.
 */
export const ToolName = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/, "tool names are snake_case, max 64");
export type ToolName = z.infer<typeof ToolName>;

/** The extra argument a targetable tool gets: which device to run on. */
export const DEVICE_ARG = "device";

const MAX_SCHEMA_BYTES = 32 * 1024;

/**
 * A tool's params: a JSON Schema (draft 2020-12) whose root is an object. Other keywords
 * pass through untouched. It must compile, stay under 32 KiB, and not define `device`
 * (reserved for targeting).
 */
export const ToolParamsSchema = z
  .looseObject({
    type: z.literal("object"),
    properties: z.record(z.string(), z.unknown()),
    required: z.array(z.string()).optional(),
  })
  .superRefine((schema, ctx) => {
    if (JSON.stringify(schema).length > MAX_SCHEMA_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `schema larger than ${MAX_SCHEMA_BYTES} bytes`,
      });
      return;
    }
    if (Object.hasOwn(schema.properties, DEVICE_ARG)) {
      ctx.addIssue({
        code: "custom",
        path: ["properties", DEVICE_ARG],
        message: `"${DEVICE_ARG}" is reserved`,
      });
    }
    try {
      z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
    } catch (e) {
      ctx.addIssue({
        code: "custom",
        message: `schema doesn't compile: ${(e as Error).message}`,
      });
    }
  });
export type ToolParamsSchema = z.infer<typeof ToolParamsSchema>;

export const ToolSpec = z.object({
  name: ToolName,
  /** Shown to the LLM. Written by us, so trusted; keep it short and factual. */
  description: z.string().min(1).max(4000),
  params: ToolParamsSchema,
  /**
   * True if the tool runs on a node and takes a `device` argument. False for tools that
   * run on the Hub itself (`web_fetch`, `wiki_search`...).
   */
  targetable: z.boolean(),
  /**
   * The *minimum* risk of any call. The Hub may treat a specific call as riskier, never
   * as safer.
   */
  risk: Risk,
  /**
   * True if a call can send data off the device or Hub (`web_fetch`, `web_search`, a
   * browser navigation, MCP). A "read" that phones home is an exfiltration channel, so
   * it is flagged separately; no egress gate yet, see threat-model G3.
   */
  egress: z.boolean().default(false),
  /** Operating systems the tool works on. Absent means all of them. */
  platforms: z.array(Platform).min(1).max(5).optional(),
});
export type ToolSpec = z.infer<typeof ToolSpec>;

/** A built-in tool: its spec plus the zod schema it was generated from. */
export interface ToolDef<P extends z.ZodObject = z.ZodObject> {
  spec: ToolSpec;
  params: P;
}

/** Defines a built-in tool from a zod params schema. Throws if the result isn't a valid spec. */
export function defineTool<P extends z.ZodObject>(
  def: Omit<z.input<typeof ToolSpec>, "params"> & { params: P },
): ToolDef<P> {
  const { params, ...rest } = def;
  const json = z.toJSONSchema(params, {
    io: "input",
    unrepresentable: "throw",
  });
  const { $schema: _, ...schema } = json as Record<string, unknown>;
  // Unknown arguments are errors, so a hallucinated argument goes back to the model.
  schema.additionalProperties ??= false;
  return { spec: ToolSpec.parse({ ...rest, params: schema }), params };
}

/** True if a device on `platform` can run the tool. */
export function supportsPlatform(spec: ToolSpec, platform: Platform): boolean {
  return spec.platforms === undefined || spec.platforms.includes(platform);
}

/**
 * The tools a confined run may use (SB-03b, INV-26): the container (`sandbox`),
 * the bot's own isolated sandbox `desktop` box and `browser` inside it, and the
 * `files_*` tools, which keep to the bot's own folders. Every other tool — host `shell`,
 * `coding_cli`, the host GUI tools, `terminal_*`, an MCP server — runs as the node's own
 * user on the host, so a `sandboxed` or `scoped` run refuses it rather than let it reach
 * past the confinement. The Hub and the node share this list, so the two never disagree
 * about what a confined call may run.
 */
export const CONFINABLE_TOOLS: ReadonlySet<string> = new Set([
  "sandbox",
  "browser",
  "desktop",
  "files_read",
  "files_write",
  "files_edit",
  "files_list",
  "files_glob",
  "files_grep",
  "files_stat",
]);

/**
 * Tools a Sandboxed bot can run directly inside its own isolated sandbox without needing
 * any paired device access (`shell` is rewritten to `sandbox` inside the container).
 */
export const SANDBOX_LINKED_TOOLS: ReadonlySet<string> = new Set([
  "shell",
  ...CONFINABLE_TOOLS,
]);

/**
 * RA-24 (Sarel 2026-11-10): every built-in device tool the Hub can offer, by name, in one
 * place. A bot on the `full_access` safety preset is offered all of them, including ones a
 * later release adds; the UI lists the same names. The node's tool definitions are keyed
 * by this list (`@bokybot/node/tools`), so a name here without a definition fails to
 * compile, and the Hub's catalogue can never drift from it silently.
 */
export const DEVICE_TOOL_NAMES = [
  "shell",
  "files_read",
  "files_write",
  "files_edit",
  "files_list",
  "files_glob",
  "files_grep",
  "files_stat",
  "sandbox",
  "browser",
  "coding_cli",
  "terminal_open",
  "terminal_send",
  "terminal_read",
  "terminal_close",
  "gui_screenshot",
  "gui_mouse",
  "gui_keyboard",
  "gui_windows",
  "gui_batch",
  "app_open",
  "desktop",
  "device_diagnostics",
] as const;
export type DeviceToolName = (typeof DEVICE_TOOL_NAMES)[number];

/**
 * The params schema the LLM sees. For a targetable tool it adds an optional `device`
 * property, limited to `devices` (names of devices the run may target) when given.
 */
export function llmParamsSchema(
  spec: ToolSpec,
  devices?: readonly string[],
  options?: { sandboxDefault?: boolean },
): Record<string, unknown> {
  if (!spec.targetable) return spec.params;
  const sandboxDefault =
    options?.sandboxDefault === true && SANDBOX_LINKED_TOOLS.has(spec.name);
  const device: Record<string, unknown> = {
    type: "string",
    description: sandboxDefault
      ? "Optional. Omit to run inside your own isolated sandbox; pass a device handle only to target a specific assigned device."
      : "Which device to run on. Omit to use the device the user is chatting from.",
  };
  if (devices && devices.length > 0) device.enum = [...devices];
  return {
    ...spec.params,
    properties: { ...spec.params.properties, [DEVICE_ARG]: device },
  };
}

/**
 * Separates the targeting argument from a call's arguments as the LLM produced them.
 * Never trust the result: `device` still has to be resolved against what the user and
 * bot may access, and `args` still has to pass `validateArgs`.
 */
export function splitDeviceArg(
  spec: ToolSpec,
  raw: Record<string, unknown>,
): { device: string | undefined; args: Record<string, unknown> } {
  if (!spec.targetable) return { device: undefined, args: raw };
  const { [DEVICE_ARG]: device, ...args } = raw;
  return { device: typeof device === "string" ? device : undefined, args };
}

const compiled = new WeakMap<ToolSpec, z.ZodType>();

/**
 * Validates LLM-produced arguments against a tool's params schema (without `device`). The
 * LLM is untrusted: the Hub calls this before routing and the node validates again with
 * its own schema before running.
 */
export function validateArgs(
  spec: ToolSpec,
  args: unknown,
):
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; issues: { path: string; message: string }[] } {
  let schema = compiled.get(spec);
  if (!schema) {
    schema = z.fromJSONSchema(
      spec.params as Parameters<typeof z.fromJSONSchema>[0],
    );
    compiled.set(spec, schema);
  }
  const r = schema.safeParse(args);
  if (r.success) return { ok: true, args: r.data as Record<string, unknown> };
  return {
    ok: false,
    issues: r.error.issues
      .slice(0, 10)
      .map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
  };
}

// ── Argument hashing ────────────────────────────────────────────────────────────

/** `sha256:` plus 64 hex digits. */
export const ArgsHash = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export type ArgsHash = z.infer<typeof ArgsHash>;

/**
 * Canonical JSON (RFC 8785 for JSON-parsed values): object keys sorted by UTF-16 code
 * units, no whitespace, numbers and strings as `JSON.stringify` writes them. Two values
 * that mean the same JSON always give the same string.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    if (s === undefined) throw new TypeError(`not JSON: ${typeof value}`);
    return s;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`);
  return `{${entries.join(",")}}`;
}

/** The hash an approval is bound to: sha256 of the canonical JSON of the call's args. */
export async function hashArgs(
  args: Record<string, unknown>,
): Promise<ArgsHash> {
  const bytes = new TextEncoder().encode(canonicalJson(args));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return `sha256:${hex}` as ArgsHash;
}
