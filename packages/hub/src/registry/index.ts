/**
 * Signed plugin & skill registry index (H-52): canonical JSON signing + Ed25519 verification.
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  Ed25519Signature,
  KeyFingerprint,
  keyFingerprint,
  SkillName,
  verify,
} from "@bokybot/protocol";
import { z } from "zod";

export function resolveBundledRegistryFile(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (env.BOKY_RESOURCES_DIR) {
    return join(resolve(env.BOKY_RESOURCES_DIR), "registry", "index.json");
  }
  return resolve(import.meta.dir, "../../registry/index.json");
}

export const BUNDLED_REGISTRY_FILE = resolveBundledRegistryFile();
export const TRUSTED_REGISTRY_KEY =
  "F_4sg-3whl2zsXrYHInJK_CEHxRnxbIz4nvKOZ1slVU";
export const MAX_INDEX_BYTES = 256 * 1024;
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
    hash: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .optional(),
  })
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

export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("cannot canonicalize");
    return JSON.stringify(value);
  }
  if (typeof value === "object") {
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalize(record[k])}`)
      .join(",")}}`;
  }
  throw new Error("cannot canonicalize");
}

export type RegistryLoad =
  | { ok: true; index: RegistryIndex }
  | { ok: false; error: string };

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

export async function loadRegistryIndex(
  file: string = resolveBundledRegistryFile(),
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
  try {
    return verifyRegistryEnvelope(
      JSON.parse(new TextDecoder().decode(bytes)),
      publicKey,
    );
  } catch {
    return { ok: false, error: "the registry index does not parse" };
  }
}
