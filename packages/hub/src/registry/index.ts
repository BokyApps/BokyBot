/**
 * The plugin and skill registry's signed index (H-52).
 *
 * Installing a skill runs its words as instructions, and installing a plugin will run
 * its code in the Hub process (threat model T9.06): the only artifacts the registry
 * trusts are the ones the project's index names, and the index itself is only trusted
 * with a valid Ed25519 signature from the project key pinned below. Anything else —
 * an unreadable file, a wrong key, a bad signature, a duplicate name — fails closed:
 * the Hub refuses to start rather than offering unsigned entries.
 *
 * The envelope signs the canonical JSON of the payload (`canonicalize`), so the file on
 * disk stays human-readable while the signature stays byte-exact. `scripts/sign-registry.ts`
 * builds and signs the bundled index; rotating the key is a code change plus a re-sign,
 * owned by the release process (D-12).
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  Ed25519Signature,
  KeyFingerprint,
  keyFingerprint,
  SkillName,
  verify,
} from "@bokybot/protocol";
import { z } from "zod";

/** Where the signed index shipped with the Hub lives in the repository. */
export const BUNDLED_REGISTRY_FILE = resolve(
  import.meta.dir,
  "../../registry/index.json",
);

/**
 * The project key the bundled index must be signed with. Pinned here, not configured,
 * so a compromised data directory cannot swap in its own index: an attacker who can
 * change this line can change anything. Fingerprint
 * `sha256:0d21e4d032e28a4047a85aa685bafcd748e78924ed14ba427a3028625ca1fea4`.
 */
export const TRUSTED_REGISTRY_KEY =
  "F_4sg-3whl2zsXrYHInJK_CEHxRnxbIz4nvKOZ1slVU";

/** The index on disk is small: names, descriptions and pins, never content. */
export const MAX_INDEX_BYTES = 256 * 1024;
/** Bounds the `registry.list` answer long before the frame limit matters. */
export const MAX_INDEX_ENTRIES = 256;

export const RegistryIndexSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bundled") }),
  z.object({
    kind: z.literal("git"),
    url: z.url({ protocol: /^https?$/ }).max(2048),
  }),
]);
export type RegistryIndexSource = z.infer<typeof RegistryIndexSource>;

export const RegistryIndexEntry = z
  .object({
    name: SkillName,
    description: z.string().min(1).max(1024),
    kind: z.enum(["skill", "plugin"]),
    version: z.string().max(32).optional(),
    source: RegistryIndexSource,
    /** `sha256:` of the exact tree that must land. Absent for bundled entries. */
    hash: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .optional(),
  })
  // A git tree is fetched at install time and could change under the index: without a
  // pin there is nothing to check it against, so unpinned git entries are refused.
  .refine(
    (entry) => entry.source.kind === "bundled" || entry.hash !== undefined,
    "a git entry must pin the tree hash",
  );
export type RegistryIndexEntry = z.infer<typeof RegistryIndexEntry>;

export const RegistryIndex = z.object({
  version: z.literal(1),
  issuedAt: z.number().int().nonnegative(),
  entries: z.array(RegistryIndexEntry).max(MAX_INDEX_ENTRIES),
});
export type RegistryIndex = z.infer<typeof RegistryIndex>;

export const RegistryEnvelope = z.object({
  format: z.literal("bokybot-registry-index/1"),
  keyId: KeyFingerprint,
  signature: Ed25519Signature,
  index: RegistryIndex,
});
export type RegistryEnvelope = z.infer<typeof RegistryEnvelope>;

/**
 * Deterministic JSON: object keys sorted, no whitespace, arrays in order. The signer and
 * the verifier must produce byte-identical input, so anything that has no canonical form
 * (non-finite numbers, bigint, undefined, functions) is refused instead of guessed at.
 */
export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number": {
      if (!Number.isFinite(value)) throw new Error("cannot canonicalize");
      return JSON.stringify(value);
    }
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((v) => canonicalize(v)).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      return `{${keys
        .map((k) => `${JSON.stringify(k)}:${canonicalize(record[k])}`)
        .join(",")}}`;
    }
    default:
      throw new Error("cannot canonicalize");
  }
}

export type RegistryLoad =
  | { ok: true; index: RegistryIndex }
  | { ok: false; error: string };

/**
 * Parses and verifies an envelope against the project key. Every failure names only the
 * rule, never the content: the index is project text, but the caller may be verifying a
 * file an attacker just replaced.
 */
export async function verifyRegistryEnvelope(
  raw: unknown,
  publicKey: string = TRUSTED_REGISTRY_KEY,
): Promise<RegistryLoad> {
  const parsed = RegistryEnvelope.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: "the registry index does not parse" };
  }
  const fingerprint = await keyFingerprint(publicKey);
  if (fingerprint === null || parsed.data.keyId !== fingerprint) {
    return {
      ok: false,
      error: "the registry index is not signed by the project key",
    };
  }
  const seen = new Set<string>();
  for (const entry of parsed.data.index.entries) {
    if (seen.has(entry.name)) {
      return { ok: false, error: "the registry index lists a name twice" };
    }
    seen.add(entry.name);
  }
  const bytes = new TextEncoder().encode(canonicalize(parsed.data.index));
  if (!(await verify(publicKey, bytes, parsed.data.signature))) {
    return { ok: false, error: "the registry index signature does not verify" };
  }
  return { ok: true, index: parsed.data.index };
}

/** Reads the index file and verifies it. Fails closed: any problem is an error. */
export async function loadRegistryIndex(
  file: string = BUNDLED_REGISTRY_FILE,
  publicKey: string = TRUSTED_REGISTRY_KEY,
): Promise<RegistryLoad> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch {
    return { ok: false, error: "the registry index could not be read" };
  }
  if (bytes.length > MAX_INDEX_BYTES) {
    return { ok: false, error: "the registry index is over the size limit" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false, error: "the registry index does not parse" };
  }
  return verifyRegistryEnvelope(raw, publicKey);
}
