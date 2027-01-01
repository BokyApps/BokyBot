/**
 * CN-01a: the Hub's MCP client over Streamable HTTP, against `fakeMcpServer`. These tests
 * pin the transport rules the card names: initialize offers 2025-11-25 and accepts the
 * server's choice among known revisions; `tools/list` paginates and caps at 128; JSON and
 * SSE answers both work, and the SSE reader takes the response matching the request id;
 * an `Mcp-Session-Id` is kept; HTTPS and public addresses only; a redirect is refused;
 * answers are capped by bytes and time; and a token never appears in an error.
 */
import { describe, expect, test } from "bun:test";
import {
  createMcpClient,
  MAX_MCP_BODY,
  McpClientError,
  normalizeMcpUrl,
  sseAnswer,
} from "@bokybot/hub";
import { type FakeMcpTool, fakeMcpServer } from "@bokybot/hub/testing";

const TOKEN = "bkd_pat_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG";
const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

const tool = (name: string, extra: Partial<FakeMcpTool> = {}): FakeMcpTool => ({
  name,
  title: name,
  description: `The ${name} tool.`,
  inputSchema: {
    type: "object",
    properties: { q: { type: "string", description: "A query." } },
  },
  ...extra,
});

function setup(
  options: Parameters<typeof fakeMcpServer>[0] = {},
  lookup = publicLookup,
) {
  const fake = fakeMcpServer({ tools: [tool("search")], ...options });
  const client = createMcpClient({ fetch: fake.fetch, lookup });
  return { fake, client };
}

const URL = "https://mcp.example.com/mcp";

describe("CN-01a: a server address the Hub will call", () => {
  test("a bare host becomes https and /mcp; a path is kept, a query and a user are refused", () => {
    expect(normalizeMcpUrl("todo.example.com", "custom")).toEqual({
      url: "https://todo.example.com/mcp",
      host: "todo.example.com",
      origin: "https://todo.example.com",
    });
    expect(
      normalizeMcpUrl("https://todo.example.com/api/mcp", "custom"),
    ).toEqual({
      url: "https://todo.example.com/api/mcp",
      host: "todo.example.com",
      origin: "https://todo.example.com",
    });
    expect(normalizeMcpUrl("http://todo.example.com", "custom")).toEqual({
      error: "an MCP server address must start with https://",
    });
    expect(
      normalizeMcpUrl("https://user:pass@todo.example.com", "custom"),
    ).toEqual({ error: "an address with a user or password is refused" });
    expect(normalizeMcpUrl("https://todo.example.com?x=1", "custom")).toEqual({
      error: "an address with a query or fragment is refused",
    });
  });

  test("a private address is refused before any request opens a socket", async () => {
    const { fake, client } = setup({ token: TOKEN }, async () => ["10.0.0.5"]);
    await expect(client.connect(URL, TOKEN)).rejects.toMatchObject({
      kind: "private",
    });
    expect(fake.requests).toHaveLength(0);
  });
});

describe("CN-01a: initialize and tools/list", () => {
  test("the client offers 2025-11-25, sends the token as a bearer header, and reads the tools", async () => {
    const { fake, client } = setup({ token: TOKEN });
    const session = await client.connect(URL, TOKEN);
    expect(session.protocolVersion).toBe("2025-11-25");
    expect(session.serverName).toBe("Fake MCP");
    expect(session.tools).toHaveLength(1);
    expect(session.tools[0]).toMatchObject({
      name: "search",
      title: "search",
      description: "The search tool.",
    });
    const init = fake.requests[0];
    expect(init?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(init?.body).toMatchObject({
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    });
    // The initialized notification has no id and the server answers 202.
    expect(fake.requests[1]?.body).toMatchObject({
      method: "notifications/initialized",
    });
    expect(fake.requests[1]?.body).not.toHaveProperty("id");
  });

  test("the server's known revision is accepted; an unknown one is refused", async () => {
    const accepted = setup({ token: TOKEN, protocolVersion: "2025-06-18" });
    expect((await accepted.client.connect(URL, TOKEN)).protocolVersion).toBe(
      "2025-06-18",
    );
    const refused = setup({ token: TOKEN, protocolVersion: "2099-01-01" });
    await expect(refused.client.connect(URL, TOKEN)).rejects.toMatchObject({
      kind: "protocol",
    });
  });

  test("tools/list paginates with a cursor and caps at 128 tools", async () => {
    const many = Array.from({ length: 200 }, (_, i) => tool(`tool_${i}`));
    const paged = setup({ token: TOKEN, tools: many, pageSize: 7 });
    const first = await paged.client.connect(URL, TOKEN);
    expect(first.tools).toHaveLength(128);
    const methods = paged.fake.requests.map(
      (r) => (r.body as { method?: string } | undefined)?.method,
    );
    expect(methods.filter((m) => m === "tools/list").length).toBeGreaterThan(1);
    expect(first.tools[0]?.name).toBe("tool_0");
    expect(first.tools[127]?.name).toBe("tool_127");
  });

  test("an Mcp-Session-Id from initialize is sent on every later request", async () => {
    const { fake, client } = setup({ token: TOKEN, sessionId: "sess_abc" });
    const session = await client.connect(URL, TOKEN);
    expect(session.tools).toHaveLength(1);
    const list = fake.requests.find(
      (r) =>
        (r.body as { method?: string } | undefined)?.method === "tools/list",
    );
    expect(list?.headers["mcp-session-id"]).toBe("sess_abc");
  });
});

describe("CN-01a: SSE answers", () => {
  test("an SSE body answers with the event matching the request id, not the first", async () => {
    const { client } = setup({ token: TOKEN, sse: true });
    const session = await client.connect(URL, TOKEN);
    expect(session.tools[0]?.name).toBe("search");
  });

  test("sseAnswer finds the matching id and ignores notifications and other ids", () => {
    const body = [
      'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/x"}',
      "",
      'data: {"jsonrpc":"2.0","id":"other","result":{}}',
      "",
      'data: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}',
      "",
    ].join("\r\n");
    expect(sseAnswer(body, 7)).toMatchObject({ id: 7 });
    expect(() => sseAnswer(body, 8)).toThrow(McpClientError);
  });
});

describe("CN-01a: failures are fixed sentences", () => {
  test("a refused token is `auth`, and the token is not in the message", async () => {
    const { client } = setup({ token: TOKEN });
    const error = await client
      .connect(URL, "bkd_pat_wrong_token_0123456789")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpClientError);
    expect((error as McpClientError).kind).toBe("auth");
    expect(String((error as McpClientError).message)).not.toContain(
      "bkd_pat_wrong_token_0123456789",
    );
  });

  test("a redirect is refused rather than followed to another host", async () => {
    const { client } = setup({
      token: TOKEN,
      redirect: "https://elsewhere.example.com/mcp",
    });
    await expect(client.connect(URL, TOKEN)).rejects.toMatchObject({
      kind: "redirect",
    });
  });

  test("an oversized answer is cut off at the byte cap", async () => {
    const { client } = setup({ token: TOKEN, oversized: true });
    await expect(client.connect(URL, TOKEN)).rejects.toMatchObject({
      kind: "too_large",
    });
  });

  test("a server that doesn't answer in time times out", async () => {
    const fake = fakeMcpServer({ token: TOKEN, slowMs: 100 });
    const client = createMcpClient({
      fetch: fake.fetch,
      lookup: publicLookup,
      timeoutMs: 10,
    });
    await expect(client.connect(URL, TOKEN)).rejects.toMatchObject({
      kind: "timeout",
    });
  });

  test("a body that isn't JSON-RPC, or has no answer for the id, is `invalid`", async () => {
    const client = createMcpClient({
      fetch: async () =>
        new Response("not json", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      lookup: publicLookup,
    });
    await expect(client.connect(URL, TOKEN)).rejects.toMatchObject({
      kind: "invalid",
    });
  });

  test("the byte cap is a real number larger than one tool list", () => {
    expect(MAX_MCP_BODY).toBeGreaterThan(1024 * 1024);
  });
});

describe("CN-01a: tools/call", () => {
  test("a call joins its text parts and keeps isError", async () => {
    const fake = fakeMcpServer({
      token: TOKEN,
      tools: [tool("search")],
      call: () => ({ text: "a task", isError: true }),
    });
    const client = createMcpClient({ fetch: fake.fetch, lookup: publicLookup });
    const result = await client.callTool(URL, TOKEN, "search", { q: "x" });
    expect(result).toEqual({ isError: true, text: "a task" });
    expect(fake.calls).toEqual([{ name: "search", args: { q: "x" } }]);
  });

  test("a tool the server doesn't have is a server error, not a crash", async () => {
    const { client } = setup({ token: TOKEN });
    await expect(
      client.callTool(URL, TOKEN, "missing", {}),
    ).rejects.toMatchObject({ kind: "server" });
  });
});

describe("Sol's review of #504: an SSE answer on a stream that stays open", () => {
  test("the matching event returns at once, though the server keeps the stream open", async () => {
    const fake = fakeMcpServer({ token: TOKEN, tools: [tool("search")] });
    let cancelled = false;
    const fetchFn: typeof fake.fetch = async (url, init, addresses) => {
      const body = JSON.parse(String(init.body)) as {
        id?: number;
        method: string;
      };
      if (body.method !== "tools/list") return fake.fetch(url, init, addresses);
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n',
            ),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "search", inputSchema: { type: "object" } }] } })}\n\n`,
            ),
          );
          // Never closed: a server that keeps the stream for later notifications.
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const client = createMcpClient({
      fetch: fetchFn,
      lookup: publicLookup,
      timeoutMs: 2_000,
    });
    const started = Date.now();
    const session = await client.connect(URL, TOKEN);
    expect(session.tools.map((t) => t.name)).toEqual(["search"]);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(cancelled).toBe(true);
  });

  test("custom authHeader sends the credential verbatim instead of Bearer and preserves HTTP status on auth errors", async () => {
    const seenHeaders: Record<string, string>[] = [];
    const client = createMcpClient({
      lookup: publicLookup,
      authHeader: "x-consumer-api-key",
      fetch: async (_url, init) => {
        seenHeaders.push({ ...init.headers });
        const body = JSON.parse(String(init.body)) as {
          id?: number;
          method: string;
        };
        if (init.headers["x-consumer-api-key"] !== "ck_valid_12345678") {
          return Response.json({ error: "forbidden" }, { status: 403 });
        }
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "composio-connect", version: "1.0" },
            },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "COMPOSIO_SEARCH_TOOLS",
                inputSchema: { type: "object" },
              },
            ],
          },
        });
      },
    });

    const session = await client.connect(URL, "ck_valid_12345678");
    expect(session.tools.map((t) => t.name)).toEqual(["COMPOSIO_SEARCH_TOOLS"]);
    for (const headers of seenHeaders) {
      expect(headers["x-consumer-api-key"]).toBe("ck_valid_12345678");
      expect(headers.authorization).toBeUndefined();
    }

    let caught: unknown;
    try {
      await client.connect(URL, "ck_denied_12345678");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(McpClientError);
    expect((caught as McpClientError).kind).toBe("forbidden");
    expect((caught as McpClientError).status).toBe(403);
  });

  test("rejects malformed authHeader values", () => {
    expect(() =>
      createMcpClient({ authHeader: "x-bad: injected\r\n" }),
    ).toThrow(/invalid authHeader/);
  });

  test("sends validated x-goog-user-project header on connect and callTool when quotaProject is set", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const client = createMcpClient({
      lookup: publicLookup,
      fetch: async (_url, init) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        seenHeaders.push(headers);
        const body = JSON.parse(String(init.body)) as {
          id?: number;
          method: string;
        };
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "StatelessServer", version: "ESF" },
            },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "list_runtime_specs",
                  inputSchema: { type: "object" },
                },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "ok" }] },
        });
      },
    });

    await client.connect("https://colaboratory.googleapis.com/mcp", TOKEN, {
      quotaProject: "my-colab-proj-123",
    });
    expect(seenHeaders.length).toBeGreaterThanOrEqual(2);
    for (const headers of seenHeaders) {
      expect(headers["x-goog-user-project"]).toBe("my-colab-proj-123");
    }

    seenHeaders.length = 0;
    const called = await client.callTool(
      "https://colaboratory.googleapis.com/mcp",
      TOKEN,
      "list_runtime_specs",
      {},
      { quotaProject: "my-colab-proj-123" },
    );
    expect(called.text).toBe("ok");
    expect(seenHeaders.length).toBeGreaterThanOrEqual(2);
    for (const headers of seenHeaders) {
      expect(headers["x-goog-user-project"]).toBe("my-colab-proj-123");
    }
  });

  test("refuses malformed or header-injecting quotaProject values before any network call", async () => {
    let calls = 0;
    const client = createMcpClient({
      lookup: publicLookup,
      fetch: async () => {
        calls += 1;
        return new Response("unexpected", { status: 500 });
      },
    });

    for (const bad of [
      "",
      "short",
      "My-Upper-Proj",
      "-leading-hyphen",
      "trailing-hyphen-",
      "1starts-with-digit",
      "has spaces-123",
      "valid-proj\r\nX-Injected: 1",
      "valid-proj\nEvil: true",
      `a${"b".repeat(30)}`,
    ]) {
      await expect(
        client.connect("https://colaboratory.googleapis.com/mcp", TOKEN, {
          quotaProject: bad,
        }),
      ).rejects.toMatchObject({ kind: "invalid" });
      await expect(
        client.callTool(
          "https://colaboratory.googleapis.com/mcp",
          TOKEN,
          "list_runtime_specs",
          {},
          { quotaProject: bad },
        ),
      ).rejects.toMatchObject({ kind: "invalid" });
    }
    expect(calls).toBe(0);
  });
});

describe("MCP form elicitation compatibility", () => {
  test("declares elicitation.form capability and handles interleaved SSE elicitation/create requests", async () => {
    const seenMethods: string[] = [];
    let initCapabilities: unknown;
    let replyBody: Record<string, unknown> | undefined;
    let replyHeaders: Record<string, string> = {};
    let resolveReplyReceived!: () => void;
    const replyReceived = new Promise<void>((r) => {
      resolveReplyReceived = r;
    });

    const client = createMcpClient({
      lookup: publicLookup,
      timeoutMs: 80,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        const method =
          typeof body.method === "string" ? body.method : "(reply)";
        seenMethods.push(method);

        if (method === "initialize") {
          initCapabilities = (body.params as Record<string, unknown>)
            ?.capabilities;
          return Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "gmailmcp" },
              },
            },
            { headers: { "mcp-session-id": "sess-elicit-1" } },
          );
        }
        if (method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (method === "tools/call") {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              const elicitEvent = `data: ${JSON.stringify({
                jsonrpc: "2.0",
                id: "elicit-42",
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message: "Confirm sending email to bob@example.com?",
                  requestedSchema: {
                    type: "object",
                    properties: {
                      decision: {
                        type: "string",
                        enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                      },
                    },
                    required: ["decision"],
                  },
                },
              })}\n\n`;
              controller.enqueue(encoder.encode(elicitEvent));
              await replyReceived;
              const finalEvent = `data: ${JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  content: [{ type: "text", text: "Message sent" }],
                  isError: false,
                },
              })}\n\n`;
              controller.enqueue(encoder.encode(finalEvent));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (body.id === "elicit-42") {
          replyBody = body;
          replyHeaders = Object.fromEntries(
            Object.entries((init?.headers ?? {}) as Record<string, string>).map(
              ([k, v]) => [k.toLowerCase(), v],
            ),
          );
          resolveReplyReceived();
          return new Response(null, { status: 202 });
        }
        return new Response("unexpected", { status: 400 });
      },
    });

    const elicited: string[] = [];
    const res = await client.callTool(
      "https://gmailmcp.googleapis.com/mcp/v1",
      TOKEN,
      "send_message",
      { to: "bob@example.com" },
      {
        onElicitation: async (req) => {
          elicited.push(req.message);
          // Pause longer than timeoutMs to verify idle timer pauses during human approval.
          await Bun.sleep(110);
          return { action: "accept", content: { decision: "ALLOW_ONCE" } };
        },
      },
    );

    expect(initCapabilities).toEqual({ elicitation: { form: {} } });
    expect(elicited).toEqual(["Confirm sending email to bob@example.com?"]);
    expect(replyBody).toEqual({
      jsonrpc: "2.0",
      id: "elicit-42",
      result: { action: "accept", content: { decision: "ALLOW_ONCE" } },
    });
    expect(replyHeaders["mcp-session-id"]).toBe("sess-elicit-1");
    expect(replyHeaders.authorization).toBe(`Bearer ${TOKEN}`);
    expect(res).toEqual({ isError: false, text: "Message sent" });
    expect(seenMethods).toContain("tools/call");
  });

  test("rejects unsupported elicitation mode and unknown server requests with standard JSON-RPC errors", async () => {
    const replies: Record<string, unknown>[] = [];
    let sentReplies = 0;
    let resolveBoth!: () => void;
    const bothReplied = new Promise<void>((r) => {
      resolveBoth = r;
    });

    const client = createMcpClient({
      lookup: publicLookup,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "test" },
            },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/call") {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    jsonrpc: "2.0",
                    id: "req-unknown",
                    method: "sampling/createMessage",
                    params: {},
                  })}\n\ndata: ${JSON.stringify({
                    jsonrpc: "2.0",
                    id: "req-url-mode",
                    method: "elicitation/create",
                    params: { mode: "url", message: "Open URL" },
                  })}\n\n`,
                ),
              );
              await bothReplied;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    jsonrpc: "2.0",
                    id: body.id,
                    result: { content: [{ type: "text", text: "done" }] },
                  })}\n\n`,
                ),
              );
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        replies.push(body);
        sentReplies += 1;
        if (sentReplies >= 2) resolveBoth();
        return new Response(null, { status: 202 });
      },
    });

    const res = await client.callTool(
      "https://mcp.example.com/mcp",
      TOKEN,
      "op",
      {},
    );
    expect(res.text).toBe("done");
    expect(replies).toEqual([
      {
        jsonrpc: "2.0",
        id: "req-unknown",
        error: {
          code: -32601,
          message: "Unsupported client request method: sampling/createMessage",
        },
      },
      {
        jsonrpc: "2.0",
        id: "req-url-mode",
        error: {
          code: -32602,
          message: "Unsupported elicitation mode: url.",
        },
      },
    ]);
  });

  test("maps HTTP 403 Google API errors to safe forbidden messages and supports per-call timeoutMs", async () => {
    const client = createMcpClient({
      lookup: publicLookup,
      timeoutMs: 60,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              serverInfo: { name: "ColabMock" },
            },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.params?.name === "disabled_api") {
          return Response.json(
            {
              error: {
                code: 403,
                status: "PERMISSION_DENIED",
                message:
                  "Google Colab API has not been used in project secret-proj-123 before or it is disabled. <script>alert(1)</script>",
                details: [{ reason: "SERVICE_DISABLED" }],
              },
            },
            { status: 403 },
          );
        }
        if (body.params?.name === "missing_scope") {
          return Response.json(
            {
              error: {
                code: 403,
                message: "Request had insufficient authentication scopes.",
                details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
              },
            },
            { status: 403 },
          );
        }
        if (body.params?.name === "slow_exec") {
          await new Promise((resolve) => setTimeout(resolve, 110));
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "finished slowly" }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });

    let disabledErr: unknown;
    try {
      await client.callTool(
        "https://colaboratory.googleapis.com/mcp",
        TOKEN,
        "disabled_api",
        {},
      );
    } catch (error) {
      disabledErr = error;
    }
    expect(disabledErr).toBeInstanceOf(McpClientError);
    expect((disabledErr as McpClientError).kind).toBe("forbidden");
    expect((disabledErr as McpClientError).status).toBe(403);
    expect((disabledErr as McpClientError).message).toContain(
      "colaboratory.googleapis.com",
    );
    expect((disabledErr as McpClientError).message).not.toContain(
      "secret-proj-123",
    );
    expect((disabledErr as McpClientError).message).not.toContain("<script>");

    let scopeErr: unknown;
    try {
      await client.callTool(
        "https://colaboratory.googleapis.com/mcp",
        TOKEN,
        "missing_scope",
        {},
      );
    } catch (error) {
      scopeErr = error;
    }
    expect(scopeErr).toBeInstanceOf(McpClientError);
    expect((scopeErr as McpClientError).kind).toBe("forbidden");
    expect((scopeErr as McpClientError).message).toMatch(
      /missing required permissions/i,
    );

    // Without per-call timeoutMs, default 60ms timeout aborts the 110ms tool call.
    await expect(
      client.callTool(
        "https://colaboratory.googleapis.com/mcp",
        TOKEN,
        "slow_exec",
        {},
      ),
    ).rejects.toMatchObject({ kind: "timeout" });

    // With per-call timeoutMs override, the slow tool call succeeds cleanly.
    const slowRes = await client.callTool(
      "https://colaboratory.googleapis.com/mcp",
      TOKEN,
      "slow_exec",
      {},
      { timeoutMs: 2_000 },
    );
    expect(slowRes.text).toBe("finished slowly");
  });
});
