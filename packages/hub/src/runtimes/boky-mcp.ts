import { LIMITS } from "@bokybot/protocol";
import { z } from "zod";

const Frame = z.object({
  jsonrpc: z.literal("2.0"),
  id: z
    .union([z.string().max(256), z.number()])
    .nullable()
    .optional(),
  method: z.string().max(100),
  params: z.unknown().optional(),
});

/** DF-34: MCP JSON lines on stdio; the Hub callback uses a private Unix socket, never TCP. */
export async function serveMcp(socket: string, token: string) {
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
  const handleLine = async (line: string) => {
    let id: string | number | undefined;
    try {
      const frame = Frame.parse(JSON.parse(line));
      if (frame.id === undefined || frame.id === null) return;
      id = frame.id;
      let result: unknown;
      if (frame.method === "initialize")
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "boky-mcp", version: "1.0.0" },
        };
      else if (frame.method === "ping") result = {};
      else if (frame.method === "tools/list" || frame.method === "tools/call") {
        const response = await fetch("http://localhost/mcp", {
          unix: socket,
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            method: frame.method,
            params: frame.params,
          }),
        });
        if (!response.ok) throw new Error("unavailable");
        result = await response.json();
      } else throw new Error("unknown_method");
      await writeResponse({ jsonrpc: "2.0", id, result });
    } catch {
      await writeResponse({
        jsonrpc: "2.0",
        id: id ?? null,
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
      if (Buffer.byteLength(line) > LIMITS.frameBytes) {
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
    if (!oversized && Buffer.byteLength(buffered) > LIMITS.frameBytes) {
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
