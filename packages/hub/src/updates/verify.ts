import { z } from "zod";

export const RELEASE_FORMAT = "bokybot-release/1";

const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const VERSION_RE =
  /^v?\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const VERSION_PARTS_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const KEY_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const SIG_RE = /^[A-Za-z0-9_-]{85}[AQgw]$/;
const REPO_RE =
  /^[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+$/;

export type ReleaseVerdict =
  | { kind: "newer"; version: string; image: string; createdAt: number }
  | { kind: "installed"; version: string; createdAt: number }
  | { kind: "refused"; error: string };

const assetNameSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => !v.includes("/") && !v.includes("\\") && !v.includes(".."));

const ManifestSchema = z.object({
  version: z.string().regex(VERSION_RE),
  createdAt: z.number().int().nonnegative(),
  images: z.array(
    z.object({
      ref: z.string().min(1).max(512),
      digest: z.string().regex(DIGEST_RE),
    }),
  ),
  artifacts: z
    .array(
      z.object({
        target: z.enum([
          "bun-linux-x64",
          "bun-linux-arm64",
          "bun-windows-x64",
          "bun-windows-arm64",
          "bun-darwin-arm64",
        ]),
        filename: assetNameSchema,
        sha256: z.string().regex(SHA256_RE),
      }),
    )
    .min(1)
    .refine((list) => new Set(list.map((a) => a.target)).size === list.length),
  installer: z
    .object({ filename: assetNameSchema, sha256: z.string().regex(SHA256_RE) })
    .optional(),
});

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function fromBase64Url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  return Uint8Array.from(
    atob(s.replaceAll("-", "+").replaceAll("_", "/")),
    (c) => c.charCodeAt(0),
  );
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
  );
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    if (s === undefined) throw new TypeError("not JSON");
    return s;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`)
    .join(",")}}`;
}

function repositoryOf(ref: string): string | null {
  if (ref.includes("@")) return null;
  const colon = ref.indexOf(":", ref.lastIndexOf("/") + 1);
  const repo = colon === -1 ? ref : ref.slice(0, colon);
  return REPO_RE.test(repo) ? repo : null;
}

function precedence(v: string) {
  const m = VERSION_RE.test(v) && VERSION_PARTS_RE.exec(v);
  if (!m) return null;
  return {
    core: [
      BigInt(m[1] ?? 0),
      BigInt(m[2] ?? 0),
      BigInt(m[3] ?? 0),
      BigInt(m[4] ?? 0),
    ] as const,
    pre: m[5] !== undefined ? m[5].split(".") : [],
  };
}

export function compareVersions(a: string, b: string): number | null {
  const pa = precedence(a);
  const pb = precedence(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 4; i++) {
    const d = (pa.core[i] as bigint) - (pb.core[i] as bigint);
    if (d !== 0n) return d < 0n ? -1 : 1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = BigInt(x) - BigInt(y);
      if (d !== 0n) return d < 0n ? -1 : 1;
    } else if (xn !== yn) return xn ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export const isValidSemVer = (version: string) => VERSION_RE.test(version);

export async function checkSignedRelease(
  raw: unknown,
  pinnedKey: string,
  installed?: string,
): Promise<ReleaseVerdict> {
  const refuse = (error: string): ReleaseVerdict => ({
    kind: "refused",
    error,
  });
  const key = pinnedKey.trim();
  const keyBytes = KEY_RE.test(key) ? fromBase64Url(key) : null;
  if (keyBytes?.length !== 32) {
    return refuse("the pinned release key is not an Ed25519 key");
  }
  if (!isRecord(raw) || raw.format !== RELEASE_FORMAT) {
    return refuse("the signed release does not parse");
  }
  if (raw.keyId !== `sha256:${await sha256Hex(keyBytes)}`) {
    return refuse("the release is not signed by the pinned key");
  }
  if (typeof raw.signature !== "string" || !SIG_RE.test(raw.signature)) {
    return refuse("the signature is malformed");
  }
  const parsed = ManifestSchema.safeParse(raw.manifest);
  if (!parsed.success) return refuse("the manifest does not parse");
  const manifest = parsed.data;
  const sig = fromBase64Url(raw.signature);
  let ok = false;
  try {
    const pub = await crypto.subtle.importKey(
      "raw",
      keyBytes as Uint8Array<ArrayBuffer>,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    ok = await crypto.subtle.verify(
      { name: "Ed25519" },
      pub,
      sig as Uint8Array<ArrayBuffer>,
      new TextEncoder().encode(canonicalJson(manifest)),
    );
  } catch {
    ok = false;
  }
  if (!ok) return refuse("the signature does not verify");

  const [image, ...more] = manifest.images;
  if (!image || more.length > 0) {
    return refuse("the release must name exactly one Hub image");
  }
  const repo = repositoryOf(image.ref);
  if (repo === null) return refuse("the release image name is not usable");

  if (installed !== undefined) {
    const order = compareVersions(manifest.version, installed);
    if (order === null) {
      return refuse("the installed version on record does not parse");
    }
    if (order === 0) {
      return {
        kind: "installed",
        version: manifest.version,
        createdAt: manifest.createdAt,
      };
    }
    if (order < 0) {
      return refuse(
        "the release is older than the installed one: refusing a downgrade",
      );
    }
  }
  return {
    kind: "newer",
    version: manifest.version,
    image: `${repo}@${image.digest}`,
    createdAt: manifest.createdAt,
  };
}
