import { z } from "zod";
import { UntrustedLabel, untrustedText } from "./common.ts";
import { DeviceId } from "./ids.ts";
import { Ed25519Signature, Nonce } from "./signing.ts";
import { canonicalJson } from "./tools.ts";

/*
 * Hub → node remote updates (NU-01).
 *
 * The Hub already serves prebuilt node binaries under `/install/<name>`. A remote update is
 * the Hub telling one connected node "replace yourself with the binary called <name>, whose
 * SHA-256 is <sha256>", signed with the Hub key the node pinned when it joined and bound to
 * this connection's session id. The node never takes a URL or a path from the Hub: it builds
 * the download address from its own pinned Hub origin and an allowlisted name, and it only
 * swaps in bytes whose digest matches the signed one.
 */

/** Advertised in `node.hello.features` by a node that serves `node.update`. */
export const NODE_FEATURE_SELF_UPDATE = "node.update";

/**
 * The exit code a node uses after it installed an update and needs its service manager to
 * start the new binary. Outside the units' `RestartPreventExitStatus=1 2` and non-zero, so
 * systemd's `Restart=on-failure` and launchd's `KeepAlive.SuccessfulExit=false` restart it.
 */
export const NODE_UPDATE_EXIT_CODE = 75;

/** The node builds the Hub can hand out, by the exact name they are served under. */
export const NODE_BINARY_TARGETS = [
  { name: "bokybot-node-linux-x64", os: "linux", arch: "x64" },
  { name: "bokybot-node-linux-arm64", os: "linux", arch: "arm64" },
  { name: "bokybot-node-windows-x64.exe", os: "windows", arch: "x64" },
  { name: "bokybot-node-windows-arm64.exe", os: "windows", arch: "arm64" },
  { name: "bokybot-node-darwin-arm64", os: "darwin", arch: "arm64" },
  { name: "bokybot-node-darwin-x64", os: "darwin", arch: "x64" },
] as const;

export type NodeBinaryTargetSpec = (typeof NODE_BINARY_TARGETS)[number];

export const NodeBinaryName = z.enum(
  NODE_BINARY_TARGETS.map((t) => t.name) as [
    NodeBinaryTargetSpec["name"],
    ...NodeBinaryTargetSpec["name"][],
  ],
);
export type NodeBinaryName = z.infer<typeof NodeBinaryName>;

/** The allowlisted binary name for a host, or undefined for one the Hub never builds. */
export function nodeBinaryNameFor(
  os: string,
  arch: string,
): NodeBinaryName | undefined {
  return NODE_BINARY_TARGETS.find((t) => t.os === os && t.arch === arch)?.name;
}

/** A lowercase hex SHA-256 digest. */
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
export type Sha256Hex = z.infer<typeof Sha256Hex>;

/** One remote update attempt, named by the Hub. */
export const NodeUpdateId = z.string().regex(/^nup_[A-Za-z0-9_-]{16,64}$/);
export type NodeUpdateId = z.infer<typeof NodeUpdateId>;

/** What the Hub signs for `node.update`, before the signature. */
export const NodeUpdateUnsigned = z.object({
  updateId: NodeUpdateId,
  deviceId: DeviceId,
  targetName: NodeBinaryName,
  sha256: Sha256Hex,
  /** The Hub's version label: shown in logs, never trusted for the swap. */
  version: UntrustedLabel,
  /** The Hub's commit, or "" when it has none. */
  commit: untrustedText(64),
  nonce: Nonce,
  expiresAt: z.number().int().nonnegative(),
});
export type NodeUpdateUnsigned = z.infer<typeof NodeUpdateUnsigned>;

export const NodeUpdateParams = NodeUpdateUnsigned.extend({
  sig: Ed25519Signature,
});
export type NodeUpdateParams = z.infer<typeof NodeUpdateParams>;

/**
 * The fields `node.update`'s signature covers. An explicit list, as `TOOL_CALL_SIGNED_FIELDS`
 * is: a receiver strips fields it does not know, so signing "whatever is present" would break
 * the moment one is added.
 */
export const NODE_UPDATE_SIGNED_FIELDS = [
  "updateId",
  "deviceId",
  "targetName",
  "sha256",
  "version",
  "commit",
  "nonce",
  "expiresAt",
] as const;

export const NODE_UPDATE_SIGNING_DOMAIN = "bokybot.node.update.v1";

/**
 * What the Hub signs for one `node.update`: the UTF-8 of `canonicalJson` over the signed
 * fields, the domain and the connection's session id, so a signature made for one
 * connection (or for another kind of message) is refused on every other.
 */
export function nodeUpdateSigningInput(
  unsigned: Readonly<
    Record<(typeof NODE_UPDATE_SIGNED_FIELDS)[number], unknown>
  >,
  sessionId: string,
): Uint8Array {
  const picked: Record<string, unknown> = {};
  for (const field of NODE_UPDATE_SIGNED_FIELDS) {
    picked[field] = unsigned[field];
  }
  return new TextEncoder().encode(
    canonicalJson({
      domain: NODE_UPDATE_SIGNING_DOMAIN,
      sessionId,
      ...picked,
    }),
  );
}

/** Where a running update is, as the node reports it. */
export const NodeUpdateProgressStage = z.enum([
  "downloading",
  "verifying",
  "installing",
  "restarting",
  "failed",
]);
export type NodeUpdateProgressStage = z.infer<typeof NodeUpdateProgressStage>;

/** Why an update failed on the node. A fixed list: the UI maps each to its own sentence. */
export const NodeUpdateErrorCode = z.enum([
  "download_failed",
  "too_large",
  "checksum_mismatch",
  "self_check_failed",
  "swap_failed",
  "not_writable",
  "internal",
]);
export type NodeUpdateErrorCode = z.infer<typeof NodeUpdateErrorCode>;

export const NodeUpdateProgressParams = z.object({
  updateId: NodeUpdateId,
  stage: NodeUpdateProgressStage,
  progressPct: z.number().int().min(0).max(100).optional(),
  errorCode: NodeUpdateErrorCode.optional(),
  /** The node's own words, for the Hub's log only. Never shown in a UI (INV-21). */
  message: untrustedText(200).optional(),
});
export type NodeUpdateProgressParams = z.infer<typeof NodeUpdateProgressParams>;
