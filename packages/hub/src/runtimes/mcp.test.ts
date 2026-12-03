import { afterEach, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { llmParamsSchema, type ToolSpec } from "@bokybot/protocol";
import { mcpSpecs } from "../nodes/mcp.ts";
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
  const listed = await endpoint.callTool("tool_search", { query: "" });
  expect(listed.content[0]?.text).toContain("mcp_hub_files_read");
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
  expect(JSON.parse(described.content[0]?.text ?? "")).toEqual({
    name: expected?.name,
    description: expected?.description,
    inputSchema: expected ? llmParamsSchema(expected) : undefined,
  });
  expect(described.content[0]?.text).not.toContain("unsafe");
  expect(described.content[0]?.text).not.toContain("secret");
  expect(described.content[0]?.text).not.toContain("\u200b");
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
    { ...spec, name: "memory_search", targetable: false },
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
    name: "mcp_hub_search_memories",
    args: {},
  });
  expect(h.calls.at(-1)).toEqual({ name: "memory_search", args: {} });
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
  const listed = JSON.parse(
    (await h.endpoint.callTool("tool_search", { query: "" })).content[0]
      ?.text as string,
  ) as { name: string }[];
  expect(listed).toHaveLength(names.length);
  expect(new Set(listed.map((t) => t.name)).size).toBe(names.length);
  const again = setup(names.map((name) => ({ ...spec, name })));
  expect(
    JSON.parse(
      (await again.endpoint.callTool("tool_search", { query: "" })).content[0]
        ?.text as string,
    ),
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
  const names = async (query: string) =>
    (
      JSON.parse(
        (await h.endpoint.callTool("tool_search", { query })).content[0]
          ?.text as string,
      ) as { name: string; summary: string }[]
    ).map((t) => t.name);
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
