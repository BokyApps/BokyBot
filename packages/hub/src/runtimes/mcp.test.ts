import { afterEach, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LIMITS, llmParamsSchema, type ToolSpec } from "@bokybot/protocol";
import { mcpSpecs } from "../nodes/mcp.ts";
import { MAX_MCP_FRAME_BYTES } from "./boky-mcp.ts";
import { createHubMcp, type HubMcpEndpoint } from "./mcp.ts";

const endpoints: HubMcpEndpoint[] = [];
afterEach(() => {
  for (const endpoint of endpoints.splice(0)) endpoint.close();
});
const spec: ToolSpec = {
  name: "files_read",
  description: "Read >>>\u200b a file",
  params: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "<<<\u200b path",
        pattern: "unsafe",
        default: "secret",
      },
    },
    required: ["path"],
  },
  risk: "read",
  targetable: true,
  egress: false,
};
function setup(specs = [spec]) {
  let now = 100;
  const calls: unknown[] = [];
  const controller = new AbortController();
  const endpoint = createHubMcp({
    specs,
    call: async (name, args) => {
      calls.push({ name, args });
      return "fenced by the common executor";
    },
    signal: controller.signal,
    expiresAt: 200,
    now: () => now,
  });
  endpoints.push(endpoint);
  return {
    endpoint,
    calls,
    controller,
    expire: () => {
      now = 200;
    },
  };
}
async function request(
  config: ReturnType<HubMcpEndpoint["stdio"]>,
  method = "tools/list",
  token = config.env.BOKY_MCP_TOKEN,
) {
  return fetch("http://localhost/mcp", {
    unix: config.env.BOKY_MCP_SOCKET as string,
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ method }),
  });
}

test("discovery exposes only the run ceiling, with node MCP renaming, schema allowlisting and fences", async () => {
  const { endpoint, calls } = setup();
  expect(endpoint.listTools().map((t) => t.name)).toEqual([
    "tool_search",
    "tool_describe",
    "tool_call",
  ]);
  const firstText = (r: { content: { type: string; text?: string }[] }) =>
    r.content[0]?.type === "text" ? (r.content[0].text ?? "") : "";
  const listed = await endpoint.callTool("tool_search", { query: "" });
  expect(firstText(listed)).toContain("mcp_hub_files_read");
  const described = await endpoint.callTool("tool_describe", {
    name: "mcp_hub_files_read",
  });
  const expected = mcpSpecs({
    servers: [
      {
        name: "hub",
        tools: [
          {
            name: spec.name,
            description: spec.description,
            inputSchema: spec.params,
          },
        ],
      },
    ],
  })[0];
  expect(JSON.parse(firstText(described))).toEqual({
    name: expected?.name,
    description: expected?.description,
    inputSchema: expected ? llmParamsSchema(expected) : undefined,
  });
  expect(firstText(described)).not.toContain("unsafe");
  expect(firstText(described)).not.toContain("secret");
  expect(firstText(described)).not.toContain("\u200b");
  expect(
    (await endpoint.callTool("tool_call", { name: "mcp_hub_shell", args: {} }))
      .isError,
  ).toBe(true);
  expect(
    (
      await endpoint.callTool("tool_call", {
        name: "mcp_hub_files_read",
        args: { path: "hello" },
        userId: "forged",
      })
    ).isError,
  ).toBe(true);
  expect(calls).toEqual([]);
  await endpoint.callTool("tool_call", {
    name: "mcp_hub_files_read",
    args: { path: "hello" },
  });
  expect(calls).toEqual([{ name: "files_read", args: { path: "hello" } }]);
});

test("a token authenticates one run only, expires to deny, and abort revokes both transports", async () => {
  const a = setup();
  const b = setup();
  const ca = a.endpoint.stdio();
  const cb = b.endpoint.stdio();
  expect(ca.command).toBe(process.execPath);
  expect(ca.args.join(" ")).not.toContain(ca.env.BOKY_MCP_TOKEN as string);
  expect(statSync(dirname(ca.env.BOKY_MCP_SOCKET as string)).mode & 0o777).toBe(
    0o700,
  );
  expect((await request(ca)).status).toBe(200);
  expect((await request(cb, "tools/list", ca.env.BOKY_MCP_TOKEN)).status).toBe(
    401,
  );
  expect((await request(ca, "tools/list", "wrong")).status).toBe(401);
  expect((await request(ca, "tools/list", "é".repeat(71))).status).toBe(401);
  a.expire();
  expect((await request(ca)).status).toBe(401);
  expect(
    (await a.endpoint.callTool("tool_search", { query: "" })).isError,
  ).toBe(true);
  b.controller.abort();
  expect(b.endpoint.listTools()).toEqual([]);
  expect(
    (
      await b.endpoint.callTool("tool_call", {
        name: "mcp_hub_files_read",
        args: {},
      })
    ).isError,
  ).toBe(true);
  expect(() => b.endpoint.stdio()).toThrow("run_ended");
  expect(b.calls).toEqual([]);
});

test("the real stdio child initializes and discovers through its private authenticated callback", async () => {
  const h = setup();
  const config = h.endpoint.stdio();
  const child = Bun.spawn([config.command, ...config.args], {
    env: config.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
  );
  child.stdin.end();
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  const frames = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(frames).toHaveLength(2);
  expect(frames[0].result.serverInfo.name).toBe("boky-mcp");
  expect(frames[1].result.tools).toHaveLength(3);
  expect(output).not.toContain(config.env.BOKY_MCP_TOKEN as string);
  expect(await new Response(child.stderr).text()).toBe("");
}, 5000);

test("memory aliases retain the enabled tool ceiling and cannot change their fixed action", async () => {
  const h = setup([
    { ...spec, name: "memory_update", targetable: false },
    { ...spec, name: "history_search", targetable: false },
  ]);
  for (const [name, action] of [
    ["remember", "add"],
    ["forget", "remove"],
  ]) {
    await h.endpoint.callTool("tool_call", {
      name: `mcp_hub_${name}`,
      args: { action: "replace" },
    });
    expect(h.calls.at(-1)).toEqual({ name: "memory_update", args: { action } });
  }
  await h.endpoint.callTool("tool_call", {
    name: "mcp_hub_history_search",
    args: { query: "deploy" },
  });
  expect(h.calls.at(-1)).toEqual({
    name: "history_search",
    args: { query: "deploy" },
  });
});

test("a bundled Hub starts the separately bundled MCP child shipped by the container", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runtime-bundle-"));
  let endpoint: HubMcpEndpoint | undefined;
  try {
    for (const [entry, name] of [
      ["mcp.ts", "hub.js"],
      ["boky-mcp.ts", "boky-mcp.js"],
    ] as const) {
      const build = await Bun.build({
        entrypoints: [join(import.meta.dir, entry)],
        outdir: dir,
        naming: name,
        target: "bun",
      });
      expect(build.success).toBe(true);
    }
    const bundled = (await import(
      join(dir, "hub.js")
    )) as typeof import("./mcp.ts");
    endpoint = bundled.createHubMcp({
      specs: [spec],
      call: async () => "ok",
      signal: new AbortController().signal,
      expiresAt: 200,
      now: () => 100,
    });
    const config = endpoint.stdio();
    expect(config.args).toEqual([join(dir, "boky-mcp.js")]);
    const child = Bun.spawn([config.command, ...config.args], {
      env: config.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
    );
    child.stdin.end();
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(output).result.tools).toHaveLength(3);
    expect(await new Response(child.stderr).text()).toBe("");
  } finally {
    endpoint?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 10000);

test("node MCP tools with 57- to 64-character names stay discoverable and dispatch to their own name", async () => {
  const names = [57, 63, 64].map((n) =>
    `mcp_srv_${"a".repeat(n - 8 - 2)}_${n}`.slice(0, n),
  );
  names.push(`${names[2]?.slice(0, 63)}b`);
  const h = setup(names.map((name) => ({ ...spec, name })));
  const listedBlock = (await h.endpoint.callTool("tool_search", { query: "" }))
    .content[0];
  const listed = JSON.parse(
    listedBlock?.type === "text" ? listedBlock.text : "",
  ) as { name: string }[];
  expect(listed).toHaveLength(names.length);
  expect(new Set(listed.map((t) => t.name)).size).toBe(names.length);
  const again = setup(names.map((name) => ({ ...spec, name })));
  const againBlock = (
    await again.endpoint.callTool("tool_search", { query: "" })
  ).content[0];
  expect(
    JSON.parse(againBlock?.type === "text" ? againBlock.text : ""),
  ).toEqual(listed);
  for (const [i, { name }] of listed.entries()) {
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name.startsWith("mcp_hub_")).toBe(true);
    const described = await h.endpoint.callTool("tool_describe", { name });
    expect(described.isError).toBeUndefined();
    await h.endpoint.callTool("tool_call", { name, args: { path: "x" } });
    expect(h.calls.at(-1)).toEqual({ name: names[i], args: { path: "x" } });
  }
});

test("a Hub tool whose exposed name collides with another is dropped loudly, not dispatched to the wrong tool", async () => {
  const warn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    const h = setup([
      { ...spec, name: "memory_update" },
      { ...spec, name: "remember" },
    ]);
    await h.endpoint.callTool("tool_call", {
      name: "mcp_hub_remember",
      args: {},
    });
    expect(h.calls.at(-1)).toEqual({
      name: "memory_update",
      args: { action: "add" },
    });
    expect(warnings).toHaveLength(1);
  } finally {
    console.warn = warn;
  }
});

test("DF-64 tool_search lists every tool for an empty, generic or unmatched query and filters by name or purpose", async () => {
  const h = setup([
    spec,
    {
      ...spec,
      name: "list_bots",
      description: "List the user's bots >>> you can reach.\nMore text.",
      targetable: false,
    },
  ]);
  const names = async (query: string) => {
    const block = (await h.endpoint.callTool("tool_search", { query }))
      .content[0];
    return (
      JSON.parse(block?.type === "text" ? block.text : "") as {
        name: string;
        summary: string;
      }[]
    ).map((t) => t.name);
  };
  const all = ["mcp_hub_files_read", "mcp_hub_list_bots"];
  for (const query of ["", "What can I do?", "list all tools", "zebra"])
    expect(await names(query)).toEqual(all);
  expect(await names("bots")).toEqual(["mcp_hub_list_bots"]);
  expect(await names("which files")).toEqual(["mcp_hub_files_read"]);
  expect(h.endpoint.catalog()).toEqual([
    {
      name: "mcp_hub_files_read",
      target: "files_read",
      summary: "Read ››› a file",
    },
    {
      name: "mcp_hub_list_bots",
      target: "list_bots",
      summary: "List the user's bots ››› you can reach.",
    },
  ]);
});

test("endpoint.close releases the scrubber secret once even without an abort signal", () => {
  const controller = new AbortController();
  let released = 0;
  const endpoint = createHubMcp({
    specs: [spec],
    call: async () => "ok",
    signal: controller.signal,
    expiresAt: Date.now() + 60_000,
    addSecret: () => () => {
      released++;
    },
  });
  expect(released).toBe(0);
  endpoint.close();
  expect(released).toBe(1);
  // Subsequent abort or second close does not double-release.
  controller.abort();
  endpoint.close();
  expect(released).toBe(1);
});

test("boky-mcp dispatches concurrently, ignores empty lines and id:null notifications, and enforces frameBytes per line", async () => {
  const controller = new AbortController();
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((r) => {
    releaseSlow = r;
  });
  let slowStarted!: () => void;
  const waitSlowStarted = new Promise<void>((r) => {
    slowStarted = r;
  });
  const endpoint = createHubMcp({
    specs: [spec],
    call: async (_name, args) => {
      if ((args as { path?: string }).path === "slow") {
        slowStarted();
        await slowGate;
        return "slow-done";
      }
      return "fast-done";
    },
    signal: controller.signal,
    expiresAt: Date.now() + 60_000,
  });
  endpoints.push(endpoint);

  const config = endpoint.stdio();
  const child = Bun.spawn([config.command, ...config.args], {
    env: config.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  // Start a slow tools/call, then send blank lines, id:null notification, and a ping.
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let outBuf = "";
  const nextFrame = async () => {
    for (;;) {
      const nl = outBuf.indexOf("\n");
      if (nl >= 0) {
        const line = outBuf.slice(0, nl);
        outBuf = outBuf.slice(nl + 1);
        return JSON.parse(line) as Record<string, unknown>;
      }
      const { done, value } = await reader.read();
      if (done) throw new Error("unexpected EOF");
      outBuf += decoder.decode(value, { stream: true });
    }
  };

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "tool_call",
        arguments: { name: "mcp_hub_files_read", args: { path: "slow" } },
      },
    })}\n`,
  );
  child.stdin.flush();
  await waitSlowStarted;

  // Send empty lines, id:null notification, and ping while slow call is still blocked.
  child.stdin.write(
    `\n   \n${JSON.stringify({ jsonrpc: "2.0", id: null, method: "notifications/cancelled" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`,
  );
  child.stdin.flush();

  // Ping (id: 2) must arrive BEFORE slow tools/call (id: 1) finishes, with no -32600 errors.
  const pingRes = await nextFrame();
  expect(pingRes).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

  releaseSlow();
  const slowRes = await nextFrame();
  expect(slowRes).toMatchObject({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text: "slow-done" }] },
  });

  // Two coalesced valid frames whose combined size exceeds LIMITS.frameBytes (>1 MiB)
  // must both succeed because the limit is enforced per line, not per coalesced buffer.
  const pad = "a".repeat(Math.floor(LIMITS.frameBytes * 0.6));
  const f3 = JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    method: "ping",
    params: { pad },
  });
  const f4 = JSON.stringify({
    jsonrpc: "2.0",
    id: 4,
    method: "ping",
    params: { pad },
  });
  expect(Buffer.byteLength(f3) + Buffer.byteLength(f4)).toBeGreaterThan(
    LIMITS.frameBytes,
  );
  child.stdin.write(`${f3}\n${f4}\n`);
  child.stdin.end();

  const coalesced = [await nextFrame(), await nextFrame()].sort(
    (a, b) => Number(a.id) - Number(b.id),
  );
  expect(coalesced).toEqual([
    { jsonrpc: "2.0", id: 3, result: {} },
    { jsonrpc: "2.0", id: 4, result: {} },
  ]);
  reader.releaseLock();
  expect(await child.exited).toBe(0);
}, 10_000);

test("boky-mcp stays zero-dependency with frame limit matching protocol, answers optional MCP list probes, and retries transient Unix socket errors safely", async () => {
  expect(MAX_MCP_FRAME_BYTES).toBe(LIMITS.frameBytes);

  // Verify bundled boky-mcp.js stays tiny (< 16 KiB) for instant eager MCP preloading.
  const dir = await mkdtemp(join(tmpdir(), "boky-mcp-lite-"));
  try {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, "boky-mcp.ts")],
      outdir: dir,
      naming: "boky-mcp.js",
      target: "bun",
    });
    expect(build.success).toBe(true);
    expect(statSync(join(dir, "boky-mcp.js")).size).toBeLessThan(16 * 1024);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Verify optional capability list probes + diagnostic warnings on bridge rejections/errors.
  const warnings: { msg: string; fields?: Record<string, unknown> }[] = [];
  const controller = new AbortController();
  let now = 100;
  let shouldThrow = false;
  const endpoint = createHubMcp({
    specs: [spec],
    call: async () => {
      if (shouldThrow) throw new TypeError("boom secret-arg");
      return "ok-call";
    },
    signal: controller.signal,
    expiresAt: 200,
    now: () => now,
    logger: {
      warn(msg, fields) {
        warnings.push(fields ? { msg, fields } : { msg });
      },
    },
  });
  endpoints.push(endpoint);

  const config = endpoint.stdio();
  const child = Bun.spawn([config.command, ...config.args], {
    env: config.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(
    `${[
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/list" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "resources/templates/list",
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "prompts/list" }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "unknown/method" }),
    ].join("\n")}\n`,
  );
  child.stdin.end();
  const out = (await new Response(child.stdout).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(await child.exited).toBe(0);
  expect(await new Response(child.stderr).text()).toBe("");
  expect(out).toEqual([
    { jsonrpc: "2.0", id: 1, result: { resources: [] } },
    { jsonrpc: "2.0", id: 2, result: { resourceTemplates: [] } },
    { jsonrpc: "2.0", id: 3, result: { prompts: [] } },
    {
      jsonrpc: "2.0",
      id: 4,
      error: { code: -32601, message: "method not found" },
    },
  ]);

  // Tool exception logs safe error class without leaking message/secret.
  shouldThrow = true;
  const errRes = await endpoint.callTool("tool_call", {
    name: "mcp_hub_files_read",
    args: { path: "x" },
  });
  expect(errRes).toEqual({
    content: [{ type: "text", text: "tool_error" }],
    isError: true,
  });
  expect(warnings).toContainEqual({
    msg: "runtime mcp tool call failed",
    fields: { mcpTool: "tool_call", error: "TypeError" },
  });

  // Unauthorized and expired bridge requests log safe reasons.
  expect((await request(config, "tools/list", "bad-token")).status).toBe(401);
  now = 250;
  expect((await request(config, "tools/list")).status).toBe(401);
  expect(warnings).toContainEqual({
    msg: "runtime mcp bridge rejected request",
    fields: { reason: "unauthorized" },
  });
  expect(warnings).toContainEqual({
    msg: "runtime mcp bridge rejected request",
    fields: { reason: "expired" },
  });
  expect(JSON.stringify(warnings)).not.toContain("secret-arg");
  expect(JSON.stringify(warnings)).not.toContain(
    config.env.BOKY_MCP_TOKEN as string,
  );
}, 10_000);

test("boky-mcp retries transient socket stalls for discovery and pre-accept EAGAIN without double-running mid-flight tool_call", async () => {
  // Spawn a child helper driving `serveMcp` with an injected flaky fetchImpl to test retry policy deterministically.
  const script = `
    import { serveMcp } from ${JSON.stringify(join(import.meta.dir, "boky-mcp.ts"))};
    const counts = new Map();
    await serveMcp("/tmp/unused.sock", "tok", {
      retryBackoffMs: [1, 2, 4],
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const key = body.method === "tools/list" ? "list" : body.params?.name + ":" + (body.params?.arguments?.args?.mode ?? "");
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        if (key === "list" && n <= 2) {
          throw Object.assign(new Error("The socket connection was closed unexpectedly"), { code: "ECONNRESET" });
        }
        if (key === "tool_search:" && n === 1) {
          throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
        }
        if (key === "tool_call:eagain" && n <= 2) {
          throw Object.assign(new Error("resource temporarily unavailable"), { code: "EAGAIN" });
        }
        if (key === "tool_call:midflight" && n === 1) {
          throw Object.assign(new Error("The socket connection was closed unexpectedly"), { code: "ECONNRESET" });
        }
        return Response.json({ ok: key, attempts: n });
      }),
    });
  `;
  const child = Bun.spawn([process.execPath, "-e", script], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(
    `${[
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "tool_search", arguments: { query: "" } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "tool_call",
          arguments: { name: "mcp_hub_files_read", args: { mode: "eagain" } },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "tool_call",
          arguments: {
            name: "mcp_hub_files_read",
            args: { mode: "midflight" },
          },
        },
      }),
    ].join("\n")}\n`,
  );
  child.stdin.end();
  const frames = (await new Response(child.stdout).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .sort((a, b) => Number(a.id) - Number(b.id));
  expect(await child.exited).toBe(0);
  expect(frames).toEqual([
    { jsonrpc: "2.0", id: 1, result: { ok: "list", attempts: 3 } },
    { jsonrpc: "2.0", id: 2, result: { ok: "tool_search:", attempts: 2 } },
    { jsonrpc: "2.0", id: 3, result: { ok: "tool_call:eagain", attempts: 3 } },
    {
      jsonrpc: "2.0",
      id: 4,
      error: { code: -32600, message: "request failed" },
    },
  ]);
}, 10_000);

test("setExpiresAt updates bridge liveness window dynamically", async () => {
  const controller = new AbortController();
  let now = 1_000;
  const endpoint = createHubMcp({
    specs: [spec],
    call: async () => "ok",
    signal: controller.signal,
    expiresAt: Number.POSITIVE_INFINITY,
    now: () => now,
  });
  endpoints.push(endpoint);

  expect(endpoint.listTools().length).toBeGreaterThan(0);

  // Advance clock across a slow setup phase while still infinite.
  now = 50_000;
  expect(endpoint.listTools().length).toBeGreaterThan(0);

  // Set deadline after setup completes.
  endpoint.setExpiresAt(now + 10_000);
  now = 59_999;
  expect(endpoint.listTools().length).toBeGreaterThan(0);
  expect(
    await endpoint.callTool("tool_call", {
      name: "mcp_hub_files_read",
      args: { path: "a.txt" },
    }),
  ).toEqual({ content: [{ type: "text", text: "ok" }] });

  // Once past the updated deadline, bridge reports run_ended.
  now = 60_000;
  expect(endpoint.listTools()).toEqual([]);
  expect(
    await endpoint.callTool("tool_call", {
      name: "mcp_hub_files_read",
      args: { path: "a.txt" },
    }),
  ).toEqual({ content: [{ type: "text", text: "run_ended" }], isError: true });

  // Extending the deadline makes it live again while signal is not aborted.
  endpoint.setExpiresAt(now + 5_000);
  expect(endpoint.listTools().length).toBeGreaterThan(0);
});

test("createHubMcp returns MCP image content blocks alongside text when a tool call includes images", async () => {
  const controller = new AbortController();
  const endpoint = createHubMcp({
    specs: [
      {
        name: "gui_screenshot",
        description: "Take a screenshot.",
        params: { type: "object", properties: {} },
        risk: "read",
        targetable: true,
        egress: false,
      },
    ],
    call: async () => ({
      text: "screenshot of the primary display (1734×1084)",
      images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }],
    }),
    signal: controller.signal,
    expiresAt: Date.now() + 60_000,
  });
  endpoints.push(endpoint);

  const res = await endpoint.callTool("tool_call", {
    name: "mcp_hub_gui_screenshot",
    args: {},
  });
  expect(res).toEqual({
    content: [
      { type: "text", text: "screenshot of the primary display (1734×1084)" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ],
  });
});
