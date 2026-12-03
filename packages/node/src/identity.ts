/**
 * This node's device identity once it has joined a Hub (N-05, H-12): its Ed25519 key, the
 * certificate the Hub signed, and the Hub key it pinned (T2.02).
 *
 * Kept in one JSON file, `device.json`, in the node's home directory (`BOKY_NODE_HOME`, read
 * in cli.ts), written with mode 0600 in a 0700 directory, atomically. An OS keychain would
 * be better on a desktop; a file is what works on every headless box, and it is never
 * readable by other users of the machine. A file that is group- or world-readable is refused
 * rather than used.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  DeviceCertificate,
  type DeviceId,
  Ed25519PublicKey,
  fromBase64Url,
  KeyFingerprint,
  toBase64Url,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";

export const IDENTITY_FILE = "device.json";

const Stored = z.object({
  v: z.literal(0),
  /** The Hub this identity belongs to, as the user gave it to `login`. */
  hub: z.string().min(1).max(2048),
  hubPublicKey: Ed25519PublicKey,
  hubKeyId: KeyFingerprint,
  publicKey: Ed25519PublicKey,
  /** PKCS#8, base64url. */
  privateKey: z.string().min(40).max(200),
  certificate: DeviceCertificate,
  deviceName: z.string().max(200),
});

export interface DeviceIdentity {
  hub: string;
  hubPublicKey: string;
  hubKeyId: string;
  publicKey: string;
  deviceId: DeviceId;
  userId: UserId;
  deviceName: string;
  certificate: DeviceCertificate;
  /** Non-extractable once loaded. */
  privateKey: CryptoKey;
}

export class IdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityError";
  }
}

/** Saves a freshly joined identity. `privateKey` must be extractable here, once. */
export async function saveIdentity(
  dir: string,
  identity: Omit<DeviceIdentity, "deviceId" | "userId">,
): Promise<void> {
  const pkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", identity.privateKey),
  );
  const stored: z.infer<typeof Stored> = {
    v: 0,
    hub: identity.hub,
    hubPublicKey: identity.hubPublicKey,
    hubKeyId: identity.hubKeyId,
    publicKey: identity.publicKey,
    privateKey: toBase64Url(pkcs8),
    certificate: identity.certificate,
    deviceName: identity.deviceName,
  };
  pkcs8.fill(0);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    // An existing directory keeps its mode, and someone else's must not hold our key
    // (H-12 review L1).
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.()) {
      throw new IdentityError(`${dir} isn't a directory you own`);
    }
    if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  }
  const path = join(dir, IDENTITY_FILE);
  // Unpredictable and created exclusively: never written through a planted file or link.
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(stored, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  // The mode on create is masked by umask; set it outright.
  if (process.platform !== "win32") chmodSync(temp, 0o600);
  renameSync(temp, path);
}

/** The saved identity, or null when this node hasn't joined a Hub yet. */
export async function loadIdentity(
  dir: string,
): Promise<DeviceIdentity | null> {
  const path = join(dir, IDENTITY_FILE);
  let text: string;
  try {
    if (process.platform !== "win32") {
      const st = lstatSync(path);
      if (!st.isFile() || st.uid !== process.getuid?.()) {
        throw new IdentityError(`${path} isn't a file you own; join again`);
      }
      if ((st.mode & 0o077) !== 0) {
        throw new IdentityError(
          `${path} is readable by other users; fix it with chmod 600, or join again`,
        );
      }
    }
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof IdentityError) throw e;
    if ((e as { code?: string }).code === "ENOENT") return null;
    throw new IdentityError("can't read this node's identity file");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new IdentityError("this node's identity file is damaged; join again");
  }
  const parsed = Stored.safeParse(raw);
  if (!parsed.success) {
    throw new IdentityError("this node's identity file is damaged; join again");
  }
  const s = parsed.data;
  const pkcs8 = fromBase64Url(s.privateKey);
  if (!pkcs8) {
    throw new IdentityError("this node's identity file is damaged; join again");
  }
  let privateKey: CryptoKey;
  try {
    privateKey = await crypto.subtle.importKey(
      "pkcs8",
      pkcs8 as Uint8Array<ArrayBuffer>,
      { name: "Ed25519" },
      false,
      ["sign"],
    );
  } catch {
    throw new IdentityError("this node's identity file is damaged; join again");
  } finally {
    pkcs8.fill(0);
  }
  if (
    s.certificate.publicKey !== s.publicKey ||
    s.certificate.hubKeyId !== s.hubKeyId
  ) {
    throw new IdentityError("this node's identity file is damaged; join again");
  }
  return {
    hub: s.hub,
    hubPublicKey: s.hubPublicKey,
    hubKeyId: s.hubKeyId,
    publicKey: s.publicKey,
    deviceId: s.certificate.deviceId,
    userId: s.certificate.userId,
    deviceName: s.deviceName,
    certificate: s.certificate,
    privateKey,
  };
}
