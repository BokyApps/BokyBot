import { z } from "zod";
import { DeviceId } from "./ids.ts";
import { Ed25519Signature, Nonce } from "./signing.ts";
import { canonicalJson } from "./tools.ts";

export const FolderPath = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[^\p{Cc}]+$/u);
export const FolderName = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (name) =>
      !/[/\\\p{Cc}:]/u.test(name) &&
      !name.includes("..") &&
      name !== "." &&
      !/[. ]$/.test(name),
    "invalid folder name",
  );
export const ListDirsParams = z.object({
  deviceId: DeviceId,
  root: FolderPath.optional(),
  path: FolderPath.default("~"),
  showHidden: z.boolean().default(false),
});
export const MkdirParams = z.object({
  deviceId: DeviceId,
  root: FolderPath.optional(),
  parent: FolderPath,
  name: FolderName,
});
export const FolderRoots = z.array(FolderPath).min(1).max(32);
export const FolderRootsInfo = z.object({
  roots: FolderRoots,
  home: FolderPath,
  user: z.string().min(1).max(256),
});
export const FolderRootsSettings = FolderRootsInfo.extend({
  deviceId: DeviceId.optional(),
  unreadable: z.array(FolderPath).max(32),
});
export const ListDirsResult = z.object({
  root: FolderPath.optional(),
  rootInfo: FolderRootsInfo.optional(),
  path: FolderPath,
  parent: FolderPath.nullable(),
  entries: z.array(z.object({ name: FolderName, path: FolderPath })).max(500),
  truncated: z.boolean(),
});
export const MkdirResult = z.object({ path: FolderPath });
export const FolderProof = z.object({
  nonce: Nonce,
  expiresAt: z.number().int().nonnegative(),
  sig: Ed25519Signature,
});
export function folderSigningInput(
  method: string,
  params: object,
  sessionId: string,
): Uint8Array {
  const { sig: _, ...unsigned } = params as Record<string, unknown>;
  return new TextEncoder().encode(
    canonicalJson({
      domain: "bokybot.folder.v1",
      method,
      params: unsigned,
      sessionId,
    }),
  );
}
