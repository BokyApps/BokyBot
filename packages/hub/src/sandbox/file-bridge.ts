/**
 * Hub→Node signed scratch file bridge for `send_file`.
 *
 * Allows a Sandboxed bot to share files created inside `/work` (by `sandbox`, `desktop`,
 * `browser` downloads, or confined `files_*`) even when the bot's container runs on a
 * remote/host Sandbox Runtime Host node rather than directly on the Hub filesystem.
 */
import {
  type BotId,
  type DeviceId,
  ErrorCode,
  NODE_FEATURE_FILE_TRANSFER,
  NODE_FEATURE_SANDBOX_FILES,
  newNonce,
  RpcError,
  SANDBOX_FILE_CHUNK_BYTES,
  type SandboxFileRpcMethod,
  type SandboxStatResult,
  sandboxFileSigningInput,
  type ToolCallSandbox,
  type UserId,
} from "@bokybot/protocol";
import type { LiveNode } from "../nodes/registry.ts";
import type { ResolvedSandboxHost } from "./host.ts";

export interface SandboxFileBridgeDeps {
  resolveHost: (callerUserId?: UserId) => ResolvedSandboxHost;
  sign: (input: Uint8Array) => Promise<string>;
  now?: () => number;
}

export interface DeviceReadStreamResult {
  size: number;
  name: string;
  stream: ReadableStream<Uint8Array>;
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
  writeStream(
    userId: UserId,
    botId: BotId,
    relPath: string,
    source: ReadableStream<Uint8Array>,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ relPath: string; size: number }>;
  readDeviceStream(params: {
    node: LiveNode;
    deviceId: DeviceId;
    path: string;
    sandbox?: ToolCallSandbox | undefined;
    maxBytes: number;
    signal?: AbortSignal | undefined;
  }): Promise<DeviceReadStreamResult>;
  writeDeviceStream(params: {
    node: LiveNode;
    deviceId: DeviceId;
    path: string;
    sandbox?: ToolCallSandbox | undefined;
    source: ReadableStream<Uint8Array>;
    maxBytes: number;
    signal?: AbortSignal | undefined;
  }): Promise<{ path: string; size: number }>;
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

  const signProofForNode = async <T extends object>(
    method: SandboxFileRpcMethod,
    deviceId: DeviceId,
    node: LiveNode,
    body: T,
  ) => {
    const unsigned = {
      ...body,
      deviceId,
      nonce: newNonce(),
      expiresAt: now() + PROOF_TTL_MS,
    };
    const sessionId = node.conn.sessionId;
    if (sessionId === undefined) return unsigned;
    const sig = await deps.sign(
      sandboxFileSigningInput(method, unsigned, sessionId),
    );
    return { ...unsigned, sig };
  };

  const signProof = async <T extends object>(
    method: SandboxFileRpcMethod,
    host: Extract<ResolvedSandboxHost, { ok: true }>,
    body: T,
  ) => signProofForNode(method, host.deviceId, host.node, body);

  const streamChunks = async (
    source: ReadableStream<Uint8Array>,
    maxBytes: number,
    onChunk: (offset: number, chunk: Uint8Array) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<number> => {
    const reader = source.getReader();
    let offset = 0;
    let pending = new Uint8Array(0);
    let wroteAny = false;
    try {
      for (;;) {
        if (signal?.aborted) throw new Error("transfer cancelled");
        const { done, value } = await reader.read();
        if (value && value.byteLength > 0) {
          const combined = new Uint8Array(
            pending.byteLength + value.byteLength,
          );
          combined.set(pending, 0);
          combined.set(value, pending.byteLength);
          pending = combined;
          while (pending.byteLength >= SANDBOX_FILE_CHUNK_BYTES) {
            const slice = pending.subarray(0, SANDBOX_FILE_CHUNK_BYTES);
            if (offset + slice.byteLength > maxBytes) {
              throw new Error(`file exceeds the ${maxBytes}-byte limit`);
            }
            await onChunk(offset, slice);
            offset += slice.byteLength;
            wroteAny = true;
            pending = pending.subarray(SANDBOX_FILE_CHUNK_BYTES);
          }
        }
        if (done) break;
      }
      if (pending.byteLength > 0 || !wroteAny) {
        if (offset + pending.byteLength > maxBytes) {
          throw new Error(`file exceeds the ${maxBytes}-byte limit`);
        }
        await onChunk(offset, pending);
        offset += pending.byteLength;
      }
      return offset;
    } finally {
      reader.releaseLock();
    }
  };

  return {
    async stat(userId, botId, paths) {
      const host = deps.resolveHost(userId);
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
      const limit = Math.max(0, expectedSize);
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (done) {
            controller.close();
            return;
          }
          if (offset >= limit) {
            done = true;
            controller.close();
            return;
          }
          const host = deps.resolveHost(userId);
          if (!host.ok) {
            controller.error(new Error(host.message));
            return;
          }
          try {
            const remaining = limit - offset;
            const requestLength = Math.min(SANDBOX_FILE_CHUNK_BYTES, remaining);
            const params = await signProof("sandbox.readChunk", host, {
              sandbox: sandboxFor(userId, botId),
              relPath,
              offset,
              length: requestLength,
            });
            const chunk = await host.node.conn.request(
              "sandbox.readChunk",
              params,
              { timeoutMs: RPC_TIMEOUT_MS },
            );
            if (chunk.size > limit) {
              controller.error(
                new Error("sandbox file grew beyond its checked size"),
              );
              return;
            }
            const bytes = new Uint8Array(Buffer.from(chunk.data, "base64"));
            if (bytes.byteLength > remaining) {
              controller.error(
                new Error("sandbox file exceeded its checked size"),
              );
              return;
            }
            offset += bytes.byteLength;
            if (bytes.byteLength > 0) {
              controller.enqueue(bytes);
            }
            if (chunk.eof || bytes.byteLength === 0 || offset >= limit) {
              done = true;
              controller.close();
            }
          } catch (err) {
            controller.error(err);
          }
        },
      });
    },

    async writeStream(userId, botId, relPath, source, maxBytes, signal) {
      const host = deps.resolveHost(userId);
      if (!host.ok) {
        throw new Error(host.message);
      }
      if (!host.node.features.has(NODE_FEATURE_FILE_TRANSFER)) {
        throw new Error(
          "the Sandbox Runtime Host node needs an update to support binary file transfers",
        );
      }
      let finalRelPath = relPath;
      const size = await streamChunks(
        source,
        maxBytes,
        async (offset, chunk) => {
          const liveHost = deps.resolveHost(userId);
          if (!liveHost.ok) throw new Error(liveHost.message);
          const params = await signProof("sandbox.writeChunk", liveHost, {
            sandbox: sandboxFor(userId, botId),
            relPath,
            offset,
            data: Buffer.from(chunk).toString("base64"),
          });
          const res = await liveHost.node.conn.request(
            "sandbox.writeChunk",
            params,
            { timeoutMs: RPC_TIMEOUT_MS },
          );
          finalRelPath = res.relPath;
        },
        signal,
      );
      return { relPath: finalRelPath, size };
    },

    async readDeviceStream(opts) {
      if (!opts.node.features.has(NODE_FEATURE_FILE_TRANSFER)) {
        throw new Error(
          "that device's BokyBot node needs an update to support binary file transfers",
        );
      }
      const firstParams = await signProofForNode(
        "file.readChunk",
        opts.deviceId,
        opts.node,
        {
          path: opts.path,
          offset: 0,
          length: SANDBOX_FILE_CHUNK_BYTES,
          ...(opts.sandbox ? { sandbox: opts.sandbox } : {}),
        },
      );
      const first = await opts.node.conn.request(
        "file.readChunk",
        firstParams,
        { timeoutMs: RPC_TIMEOUT_MS },
      );
      if (first.size > opts.maxBytes) {
        throw new Error(`file exceeds the ${opts.maxBytes}-byte limit`);
      }
      const firstBytes = new Uint8Array(Buffer.from(first.data, "base64"));
      if (firstBytes.byteLength > opts.maxBytes) {
        throw new Error(`file exceeds the ${opts.maxBytes}-byte limit`);
      }
      let emittedFirst = false;
      let offset = firstBytes.byteLength;
      let done = first.eof || offset >= first.size;
      const limit = first.size;

      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (opts.signal?.aborted) {
            controller.error(new Error("transfer cancelled"));
            return;
          }
          if (!emittedFirst) {
            emittedFirst = true;
            if (firstBytes.byteLength > 0) {
              controller.enqueue(firstBytes);
            }
            if (done) {
              controller.close();
            }
            return;
          }
          if (done || offset >= limit) {
            done = true;
            controller.close();
            return;
          }
          try {
            const remaining = limit - offset;
            const length = Math.min(SANDBOX_FILE_CHUNK_BYTES, remaining);
            const params = await signProofForNode(
              "file.readChunk",
              opts.deviceId,
              opts.node,
              {
                path: opts.path,
                offset,
                length,
                ...(opts.sandbox ? { sandbox: opts.sandbox } : {}),
              },
            );
            const chunk = await opts.node.conn.request(
              "file.readChunk",
              params,
              { timeoutMs: RPC_TIMEOUT_MS },
            );
            if (chunk.size > limit) {
              controller.error(
                new Error("source file grew beyond its checked size"),
              );
              return;
            }
            const bytes = new Uint8Array(Buffer.from(chunk.data, "base64"));
            if (bytes.byteLength > remaining) {
              controller.error(
                new Error("source file exceeded its checked size"),
              );
              return;
            }
            offset += bytes.byteLength;
            if (bytes.byteLength > 0) {
              controller.enqueue(bytes);
            }
            if (chunk.eof || bytes.byteLength === 0 || offset >= limit) {
              done = true;
              controller.close();
            }
          } catch (err) {
            controller.error(err);
          }
        },
      });
      return { size: first.size, name: first.name, stream };
    },

    async writeDeviceStream(opts) {
      if (!opts.node.features.has(NODE_FEATURE_FILE_TRANSFER)) {
        throw new Error(
          "that device's BokyBot node needs an update to support binary file transfers",
        );
      }
      let finalPath = opts.path;
      const size = await streamChunks(
        opts.source,
        opts.maxBytes,
        async (offset, chunk) => {
          const params = await signProofForNode(
            "file.writeChunk",
            opts.deviceId,
            opts.node,
            {
              path: opts.path,
              offset,
              data: Buffer.from(chunk).toString("base64"),
              ...(opts.sandbox ? { sandbox: opts.sandbox } : {}),
            },
          );
          const res = await opts.node.conn.request("file.writeChunk", params, {
            timeoutMs: RPC_TIMEOUT_MS,
          });
          finalPath = res.path;
        },
        opts.signal,
      );
      return { path: finalPath, size };
    },
  };
}
