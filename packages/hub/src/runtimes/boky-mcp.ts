/** DF-34: Zero-dependency MCP JSON-RPC stdio bridge to the Hub's private Unix socket. */
export const MAX_MCP_FRAME_BYTES = 1024 * 1024;
const DEFAULT_BACKOFF_MS = [50, 150, 400] as const;

interface McpRpcFrame {
  readonly id?: string | number | null | undefined;
  readonly method: string;
  readonly params?: unknown;
}

function parseFrame(raw: string): McpRpcFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const r = parsed as Record<string, unknown>;
  if (r.jsonrpc !== "2.0") return null;
  const id = r.id;
  if (
    id !== undefined &&
    id !== null &&
    typeof id !== "number" &&
    !(typeof id === "string" && id.length <= 256)
  )
    return null;
  if (typeof r.method !== "string" || !r.method || r.method.length > 100)
    return null;
  return {
    id: id as string | number | null | undefined,
    method: r.method,
    params: r.params,
  };
}

function isIdempotent(method: string, params: unknown): boolean {
  if (method === "tools/list") return true;
  if (
    method !== "tools/call" ||
    !params ||
    typeof params !== "object" ||
    Array.isArray(params)
  )
    return false;
  const name = (params as Record<string, unknown>).name;
  return name === "tool_search" || name === "tool_describe";
}

function isRetryable(err: unknown, idempotent: boolean): boolean {
  const code =
    err &&
    typeof err === "object" &&
    typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code.toUpperCase()
      : "";
  const msg = err instanceof Error ? err.message : "";
  if (
    ["EAGAIN", "EWOULDBLOCK", "ENOBUFS", "ECONNREFUSED"].includes(code) ||
    /failed to connect|unable to connect/i.test(msg)
  )
    return true;
  return (
    idempotent &&
    (["ECONNRESET", "EPIPE", "ETIMEDOUT"].includes(code) ||
      /socket connection was closed|unexpected eof|connection reset|broken pipe|timed out/i.test(
        msg,
      ))
  );
}

const STATIC_REPLIES: Record<string, unknown> = {
  initialize: {
    protocolVersion: "2024-11-05",
    capabilities: { tools: {} },
    serverInfo: { name: "boky-mcp", version: "1.0.0" },
  },
  ping: {},
  "resources/list": { resources: [] },
  "resources/templates/list": { resourceTemplates: [] },
  "prompts/list": { prompts: [] },
};

export interface ServeMcpOptions {
  retryBackoffMs?: readonly number[];
  fetchImpl?: typeof fetch;
}

export async function serveMcp(
  socket: string,
  token: string,
  options: ServeMcpOptions = {},
) {
  const backoff = options.retryBackoffMs ?? DEFAULT_BACKOFF_MS;
  const fetchFn = options.fetchImpl ?? fetch;
  let buffered = "";
  const decoder = new TextDecoder();
  const reader = Bun.stdin.stream().getReader();
  const inFlight = new Set<Promise<void>>();
  let writeChain: Promise<void> = Promise.resolve();
  const write = (payload: object) => {
    const out = `${JSON.stringify(payload)}\n`;
    writeChain = writeChain.then(
      () => Bun.write(Bun.stdout, out).then(() => {}),
      () => Bun.write(Bun.stdout, out).then(() => {}),
    );
    return writeChain;
  };

  const callBridge = async (
    method: "tools/list" | "tools/call",
    params: unknown,
  ): Promise<unknown> => {
    const idempotent = isIdempotent(method, params);
    const body = JSON.stringify({ method, params });
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetchFn("http://localhost/mcp", {
          unix: socket,
          method: "POST",
          timeout: false,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            connection: "close",
          },
          body,
        } as RequestInit & { unix: string; timeout?: number | false });
      } catch (err) {
        const delay = backoff[attempt];
        if (delay !== undefined && isRetryable(err, idempotent)) {
          await Bun.sleep(delay);
          continue;
        }
        throw err;
      }
      if (!res.ok) throw new Error(`http_${res.status}`);
      return res.json();
    }
  };

  const handleLine = async (line: string) => {
    const frame = parseFrame(line);
    if (!frame)
      return void (await write({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "request failed" },
      }));
    if (frame.id === undefined || frame.id === null) return;
    const { id, method } = frame;
    try {
      const result =
        method in STATIC_REPLIES
          ? STATIC_REPLIES[method]
          : method === "tools/list" || method === "tools/call"
            ? await callBridge(method, frame.params)
            : undefined;
      if (result === undefined)
        return void (await write({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "method not found" },
        }));
      await write({ jsonrpc: "2.0", id, result });
    } catch {
      await write({
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "request failed" },
      });
    }
  };

  let oversized = false;
  while (!oversized) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let nl = buffered.indexOf("\n");
    while (nl >= 0) {
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      if (Buffer.byteLength(line) > MAX_MCP_FRAME_BYTES) {
        oversized = true;
        break;
      }
      if (line.trim() !== "") {
        const task = handleLine(line).finally(() => inFlight.delete(task));
        inFlight.add(task);
      }
      nl = buffered.indexOf("\n");
    }
    if (!oversized && Buffer.byteLength(buffered) > MAX_MCP_FRAME_BYTES)
      oversized = true;
  }
  await Promise.allSettled(inFlight);
  await writeChain;
}

if (import.meta.main) {
  const socket = process.env.BOKY_MCP_SOCKET;
  const token = process.env.BOKY_MCP_TOKEN;
  delete process.env.BOKY_MCP_TOKEN;
  if (socket && token) await serveMcp(socket, token);
  else process.exitCode = 1;
}
