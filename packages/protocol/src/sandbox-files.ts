import { z } from "zod";
import { LIMITS, UntrustedLabel } from "./common.ts";
import { DesktopOrigin } from "./desktop.ts";
import { SandboxPath } from "./domain.ts";
import { BotId, DeviceId, UserId } from "./ids.ts";
import { Ed25519Signature, Nonce } from "./signing.ts";
import { canonicalJson } from "./tools.ts";

/** Node hello feature: node serves `sandbox.stat` / `sandbox.readChunk` scratch file bridge RPCs. */
export const NODE_FEATURE_SANDBOX_FILES = "sandbox.files";

/**
 * Node hello feature: node supports binary-safe chunked file transfer RPCs
 * (`sandbox.writeChunk`, `file.readChunk`, `file.writeChunk`).
 */
export const NODE_FEATURE_FILE_TRANSFER = "files.transfer";

/** Node hello feature: node supports confined per-(userId, botId) `desktop` and `browser` sandboxes. */
export const NODE_FEATURE_SANDBOX_DESKTOP = "sandbox.desktop";

export const SANDBOX_FILE_CHUNK_BYTES = 256 * 1024;
export const SANDBOX_FILE_CHUNK_BASE64_MAX =
  Math.ceil(SANDBOX_FILE_CHUNK_BYTES / 3) * 4 + 16;
export const MAX_FILE_TRANSFER_BYTES = 256 * 1024 * 1024;
export const MAX_SANDBOX_STAT_PATHS = 64;
export const MAX_SANDBOX_STAT_FILES = 2000;

/**
 * How a `sandboxed` or `scoped` call is confined (SB-03, INV-26). The Hub sets it from the
 * run's effective mode, never from a model argument; absent, the call runs as the node's own
 * user (`host`). A node runs `shell` work in the `sandbox` tool with the bot's own scratch
 * folder as `/work`, runs confined `desktop` and `browser` inside the bot's own isolated
 * sandbox Desktop Box container, and keeps `files_*` under that folder and `roots` (writing
 * only where `ro` is false), each re-checked after `realpath`.
 */
export const ToolCallSandbox = z.object({
  /** Whose scratch folder and sandbox container: combined with `user` when present. */
  bot: BotId,
  /** Calling user: strictly isolates multi-user shared bots and sandbox containers per (userId, botId). */
  user: UserId.optional(),
  /** The bot's `scoped` folders on this device. Empty for `sandboxed`. */
  roots: z.array(SandboxPath.omit({ device: true })).max(LIMITS.list),
  /**
   * True when the Hub routed this call to its Sandbox Runtime Host for a Sandboxed bot
   * without paired device access. The node enforces strict container-only isolation and
   * never exposes host folders, host browser profiles, or host desktop boxes.
   */
  isolated: z.boolean().optional(),
  /**
   * True when `files_*` / file transfer must be confined strictly to `roots` without
   * adding a writable per-bot scratch directory (used for folder-scoped device shares).
   */
  strictRoots: z.boolean().optional(),
  /**
   * Hub's configured page origin (`https://hub.example.com`) so a sandbox desktop box
   * started via `desktop` or `browser` allows the Hub's Selkies viewer origin even when
   * the node connects over loopback behind a reverse proxy.
   */
  publicOrigin: DesktopOrigin.optional(),
});
export type ToolCallSandbox = z.infer<typeof ToolCallSandbox>;

export const SandboxFileProof = z.object({
  deviceId: DeviceId,
  nonce: Nonce,
  expiresAt: z.number().int().nonnegative(),
  sig: Ed25519Signature.optional(),
});
export type SandboxFileProof = z.infer<typeof SandboxFileProof>;

const SandboxFilePath = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[^\p{Cc}]+$/u);

export const SandboxStatParams = SandboxFileProof.extend({
  sandbox: ToolCallSandbox,
  paths: z.array(SandboxFilePath).min(1).max(MAX_SANDBOX_STAT_PATHS),
});
export type SandboxStatParams = z.infer<typeof SandboxStatParams>;

export const SandboxStatEntry = z.object({
  relPath: SandboxFilePath,
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().int().nonnegative(),
});
export type SandboxStatEntry = z.infer<typeof SandboxStatEntry>;

export const SandboxStatResult = z.object({
  files: z.array(SandboxStatEntry).max(MAX_SANDBOX_STAT_FILES),
  folderSeen: z.boolean(),
  refusals: z.array(z.string().max(512)).max(MAX_SANDBOX_STAT_PATHS),
});
export type SandboxStatResult = z.infer<typeof SandboxStatResult>;

export const SandboxReadChunkParams = SandboxFileProof.extend({
  sandbox: ToolCallSandbox,
  relPath: SandboxFilePath,
  offset: z.number().int().nonnegative(),
  length: z.number().int().positive().max(SANDBOX_FILE_CHUNK_BYTES),
});
export type SandboxReadChunkParams = z.infer<typeof SandboxReadChunkParams>;

export const SandboxReadChunkResult = z.object({
  data: z
    .string()
    .max(SANDBOX_FILE_CHUNK_BASE64_MAX)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/, "expected base64"),
  size: z.number().int().nonnegative(),
  eof: z.boolean(),
});
export type SandboxReadChunkResult = z.infer<typeof SandboxReadChunkResult>;

const Base64Chunk = z
  .string()
  .max(SANDBOX_FILE_CHUNK_BASE64_MAX)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, "expected base64");

export const SandboxWriteChunkParams = SandboxFileProof.extend({
  sandbox: ToolCallSandbox,
  relPath: SandboxFilePath,
  offset: z.number().int().nonnegative(),
  data: Base64Chunk,
});
export type SandboxWriteChunkParams = z.infer<typeof SandboxWriteChunkParams>;

export const SandboxWriteChunkResult = z.object({
  relPath: SandboxFilePath,
  written: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
});
export type SandboxWriteChunkResult = z.infer<typeof SandboxWriteChunkResult>;

export const FileReadChunkParams = SandboxFileProof.extend({
  path: SandboxFilePath,
  offset: z.number().int().nonnegative(),
  length: z.number().int().positive().max(SANDBOX_FILE_CHUNK_BYTES),
  sandbox: ToolCallSandbox.optional(),
});
export type FileReadChunkParams = z.infer<typeof FileReadChunkParams>;

export const FileReadChunkResult = z.object({
  data: Base64Chunk,
  size: z.number().int().nonnegative(),
  eof: z.boolean(),
  name: z.string().min(1).max(255),
});
export type FileReadChunkResult = z.infer<typeof FileReadChunkResult>;

export const FileWriteChunkParams = SandboxFileProof.extend({
  path: SandboxFilePath,
  offset: z.number().int().nonnegative(),
  data: Base64Chunk,
  sandbox: ToolCallSandbox.optional(),
});
export type FileWriteChunkParams = z.infer<typeof FileWriteChunkParams>;

export const FileWriteChunkResult = z.object({
  path: SandboxFilePath,
  written: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
});
export type FileWriteChunkResult = z.infer<typeof FileWriteChunkResult>;

export type SandboxFileRpcMethod =
  | "sandbox.stat"
  | "sandbox.readChunk"
  | "sandbox.writeChunk"
  | "file.readChunk"
  | "file.writeChunk";

export function sandboxFileSigningInput(
  method: SandboxFileRpcMethod,
  params: object,
  sessionId: string,
): Uint8Array {
  const { sig: _, ...unsigned } = params as Record<string, unknown>;
  return new TextEncoder().encode(
    canonicalJson({
      domain: "bokybot.sandbox-file.v1",
      method,
      params: unsigned,
      sessionId,
    }),
  );
}

export const SandboxContainerRuntime = z.enum(["podman", "docker"]);
export type SandboxContainerRuntime = z.infer<typeof SandboxContainerRuntime>;

export const SandboxHostCandidate = z.object({
  deviceId: DeviceId,
  name: UntrustedLabel.min(1),
  online: z.boolean(),
  os: z.string().max(32).optional(),
  kind: z.string().max(32).optional(),
  runtime: SandboxContainerRuntime.nullable(),
  isHubLocal: z.boolean(),
});
export type SandboxHostCandidate = z.infer<typeof SandboxHostCandidate>;

export const SandboxHostStatus = z.object({
  mode: z.enum(["pinned", "auto", "none"]),
  configuredDeviceId: DeviceId.nullable(),
  configuredFromEnv: z.boolean(),
  activeDeviceId: DeviceId.nullable(),
  activeDeviceName: UntrustedLabel.min(1).nullable(),
  online: z.boolean(),
  runtime: SandboxContainerRuntime.nullable(),
  isHubLocal: z.boolean(),
  reason: z.string().max(256).optional(),
  candidates: z.array(SandboxHostCandidate).max(64),
});
export type SandboxHostStatus = z.infer<typeof SandboxHostStatus>;
