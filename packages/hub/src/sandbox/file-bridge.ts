/**
 * Hub→Node signed scratch file bridge for `send_file`.
 *
 * Allows a Sandboxed bot to share files created inside `/work` (by `sandbox`, `desktop`,
 * `browser` downloads, or confined `files_*`) even when the bot's container runs on a
 * remote/host Sandbox Runtime Host node rather than directly on the Hub filesystem.
 */
import {
  type BotId,
  ErrorCode,
  NODE_FEATURE_SANDBOX_FILES,
  newNonce,
  RpcError,
  SANDBOX_FILE_CHUNK_BYTES,
  type SandboxStatResult,
  sandboxFileSigningInput,
  type ToolCallSandbox,
  type UserId,
} from "@bokybot/protocol";
import type { ResolvedSandboxHost } from "./host.ts";

export interface SandboxFileBridgeDeps {
  resolveHost: () => ResolvedSandboxHost;
  sign: (input: Uint8Array) => Promise<string>;
  now?: () => number;
}

export interface SandboxFileBridge {
  stat(
    userId: UserId,
    botId: BotId,
    paths: readonly string[],
  ): Promise<SandboxStatResult | null>;
  readStream(
    userId: UserId,
    botId: BotId,
    relPath: string,
    expectedSize: number,
  ): ReadableStream<Uint8Array>;
}

const PROOF_TTL_MS = 30_000;
const RPC_TIMEOUT_MS = 30_000;

export function createSandboxFileBridge(
  deps: SandboxFileBridgeDeps,
): SandboxFileBridge {
  const now = deps.now ?? Date.now;

  const sandboxFor = (userId: UserId, botId: BotId): ToolCallSandbox => ({
    bot: botId,
    user: userId,
    roots: [],
    isolated: true,
  });

  const signProof = async <T extends object>(
    method: "sandbox.stat" | "sandbox.readChunk",
    host: Extract<ResolvedSandboxHost, { ok: true }>,
    body: T,
  ) => {
    const unsigned = {
      ...body,
      deviceId: host.deviceId,
      nonce: newNonce(),
      expiresAt: now() + PROOF_TTL_MS,
    };
    const sessionId = host.node.conn.sessionId;
    if (sessionId === undefined) return unsigned;
    const sig = await deps.sign(
      sandboxFileSigningInput(method, unsigned, sessionId),
    );
    return { ...unsigned, sig };
  };

  return {
    async stat(userId, botId, paths) {
      const host = deps.resolveHost();
      if (!host.ok) return null;
      if (!host.node.features.has(NODE_FEATURE_SANDBOX_FILES)) return null;
      const params = await signProof("sandbox.stat", host, {
        sandbox: sandboxFor(userId, botId),
        paths: [...paths],
      });
      try {
        return await host.node.conn.request("sandbox.stat", params, {
          timeoutMs: RPC_TIMEOUT_MS,
        });
      } catch (err) {
        if (err instanceof RpcError && err.code === ErrorCode.MethodNotFound) {
          return null;
        }
        throw err;
      }
    },

    readStream(userId, botId, relPath, expectedSize) {
      let offset = 0;
      let done = false;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (done) {
            controller.close();
            return;
          }
          const host = deps.resolveHost();
          if (!host.ok) {
            controller.error(new Error(host.message));
            return;
          }
          try {
            const params = await signProof("sandbox.readChunk", host, {
              sandbox: sandboxFor(userId, botId),
              relPath,
              offset,
              length: SANDBOX_FILE_CHUNK_BYTES,
            });
            const chunk = await host.node.conn.request(
              "sandbox.readChunk",
              params,
              { timeoutMs: RPC_TIMEOUT_MS },
            );
            const bytes = new Uint8Array(Buffer.from(chunk.data, "base64"));
            offset += bytes.byteLength;
            if (bytes.byteLength > 0) {
              controller.enqueue(bytes);
            }
            if (
              chunk.eof ||
              bytes.byteLength === 0 ||
              (expectedSize > 0 && offset >= expectedSize)
            ) {
              done = true;
              controller.close();
            }
          } catch (err) {
            controller.error(err);
          }
        },
      });
    },
  };
}
