/**
 * DF-34: Zero-dependency MCP JSON-RPC stdio bridge to the Hub's private Unix socket.
 * Kept dependency-free so the bundled child cold-starts in a few milliseconds during
 * eager MCP server preloading under load.
 */

/** Matches `LIMITS.frameBytes` (1 MiB), asserted in `mcp.test.ts`. */
export const MAX_MCP_FRAME_BYTES = 1024 * 1024;

const DEFAULT_SOCKET_RETRY_BACKOFF_MS = [50, 150, 400] as const;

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
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.jsonrpc !== "2.0") return null;
  const id = rec.id;
  if (
    id !== undefined &&
    id !== null &&
    typeof id !== "number" &&
    !(typeof id === "string" && id.length <= 256)
  ) {
    return null;
  }
  if (
    typeof rec.method !== "string" ||
    rec.method.length === 0 ||
    rec.method.length > 100
  ) {
    return null;
  }
  return {
    id: id as string | number | null | undefined,
    method: rec.method,
    params: rec.params,
  };
}

function isIdempotentBridgeCall(method: string, params: unknown): boolean {
  if (method === "tools/list") return true;
  if (method !== "tools/call") return false;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return false;
  }
  const name = (params as Record<string, unknown>).name;
  return name === "tool_search" || name === "tool_describe";
}

function errorCodeOf(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code.toUpperCase() : "";
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : "";
}

function isRetryableBridgeTransportError(
  err: unknown,
  idempotent: boolean,
): boolean {
  const code = errorCodeOf(err);
  const msg = errorMessageOf(err);
  // Pre-accept kernel/socket backlog errors are safe to retry even for `tool_call`.
  if (
    code === "EAGAIN" ||
    code === "EWOULDBLOCK" ||
    code === "ENOBUFS" ||
    code === "ECONNREFUSED" ||
    /failed to connect|unable to connect/i.test(msg)
  ) {
    return true;
  }
  if (!idempotent) return false;
  return (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT" ||
    /socket connection was closed|unexpected eof|connection reset|broken pipe|timed out/i.test(
      msg,
    )
  );
}

export interface ServeMcpOptions {
  retryBackoffMs?: readonly number[];
  fetchImpl?: typeof fetch;
}

/** DF-34: MCP JSON lines on stdio; the Hub callback uses a private Unix socket, never TCP. */
export async function serveMcp(
  socket: string,
  token: string,
  options: ServeMcpOptions = {},
) {
  const retryBackoffMs =
    options.retryBackoffMs ?? DEFAULT_SOCKET_RETRY_BACKOFF_MS;
  const fetchFn = options.fetchImpl ?? fetch;
  let buffered = "";
  const decoder = new TextDecoder();
  const reader = Bun.stdin.stream().getReader();
  const inFlight = new Set<Promise<void>>();
  let writeChain: Promise<void> = Promise.resolve();
  const writeResponse = (payload: object) => {
    const out = `${JSON.stringify(payload)}\n`;
    const next = writeChain.then(
      () => Bun.write(Bun.stdout, out).then(() => {}),
      () => Bun.write(Bun.stdout, out).then(() => {}),
    );
    writeChain = next;
    return next;
  };

  const callBridge = async (
    method: "tools/list" | "tools/call",
    params: unknown,
  ): Promise<unknown> => {
    const idempotent = isIdempotentBridgeCall(method, params);
    const body = JSON.stringify({ method, params });
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await fetchFn("http://localhost/mcp", {
          unix: socket,
          method: "POST",
          // Disable Bun fetch's default 300s client timeout (human approvals / delegations
          // can legitimately wait longer) and close per request to avoid keep-alive idle races.
          timeout: false,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            connection: "close",
          },
          body,
        } as RequestInit & { unix: string; timeout?: number | false });
      } catch (err) {
        const delayMs = retryBackoffMs[attempt];
        if (
          delayMs !== undefined &&
          isRetryableBridgeTransportError(err, idempotent)
        ) {
          await Bun.sleep(delayMs);
          continue;
        }
        throw err;
      }
      if (!response.ok) throw new Error(`http_${response.status}`);
      return response.json();
    }
  };

  const handleLine = async (line: string) => {
    const frame = parseFrame(line);
    if (!frame) {
      await writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "request failed" },
      });
      return;
    }
    if (frame.id === undefined || frame.id === null) return;
    const id = frame.id;
    try {
      let result: unknown;
      if (frame.method === "initialize") {
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "boky-mcp", version: "1.0.0" },
        };
      } else if (frame.method === "ping") {
        result = {};
      } else if (frame.method === "resources/list") {
        result = { resources: [] };
      } else if (frame.method === "resources/templates/list") {
        result = { resourceTemplates: [] };
      } else if (frame.method === "prompts/list") {
        result = { prompts: [] };
      } else if (
        frame.method === "tools/list" ||
        frame.method === "tools/call"
      ) {
        result = await callBridge(frame.method, frame.params);
      } else {
        await writeResponse({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "method not found" },
        });
        return;
      }
      await writeResponse({ jsonrpc: "2.0", id, result });
    } catch {
      await writeResponse({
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
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_MCP_FRAME_BYTES) {
        oversized = true;
        break;
      }
      if (line.trim() !== "") {
        const task = handleLine(line).finally(() => {
          inFlight.delete(task);
        });
        inFlight.add(task);
      }
      newline = buffered.indexOf("\n");
    }
    if (!oversized && Buffer.byteLength(buffered) > MAX_MCP_FRAME_BYTES) {
      oversized = true;
    }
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
