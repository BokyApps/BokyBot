/**
 * The Hub host's release check (SEC-26, INV-22, T9.04): is this `SIGNED-RELEASE.json` one the
 * project signed, and is it newer than what is installed?
 *
 *   bun verify-release.ts --key <release-key.pub> --file <SIGNED-RELEASE.json> [--installed v1.2.3]
 *
 * Prints `<version> <repository>@sha256:<digest>` and exits 0 for a newer, validly signed
 * release; exits 3 when it is the installed version (nothing to do); exits 1 for anything else,
 * naming the rule that failed and never a value from the file.
 *
 * Why a second verifier beside `scripts/release.ts` (D-12): a Hub host has Docker and this
 * checkout, and nothing else — no Bun on the host, no `bun install`ed workspace for
 * `@bokybot/protocol`. So this file imports nothing but WebCrypto, and `deploy/install.sh` runs
 * it with the Bun inside the Hub image already installed on the host (`docker run --network
 * none --read-only`): no new download, and no trust the host doesn't already extend. It must
 * accept exactly what D-12's `verifyRelease` accepts; `tests/security/deploy-hardening.test.ts`
 * signs with D-12's code and checks the two agree, so a format change in one fails there.
 *
 * Downgrades (the D-12 review's follow-up): a signature proves who made a release, not that it
 * is the latest, so a hostile mirror could serve an older signed release with a known bug. The
 * signed manifest carries its version, and an update is refused unless it is newer than the
 * one recorded at the last install.
 */
import { readFileSync } from "node:fs";

/** Mirrors `RELEASE_FORMAT` in scripts/release.ts. */
export const RELEASE_FORMAT = "bokybot-release/1";
/** Mirrors `RELEASE_TARGETS` in scripts/release.ts. */
const RELEASE_TARGETS = new Set([
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-windows-x64",
  "bun-windows-arm64",
  "bun-darwin-arm64",
]);
/** A signed release is a few hundred bytes; anything far larger is not one. */
const MAX_RELEASE_BYTES = 1024 * 1024;

const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const VERSION_RE =
  /^v?\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const VERSION_PARTS_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
// packages/protocol/src/signing.ts: a raw 32-byte key and a 64-byte signature, base64url.
const KEY_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const SIG_RE = /^[A-Za-z0-9_-]{85}[AQgw]$/;
/**
 * The repository part of an image reference, as `docker pull` takes it: lowercase, an optional
 * registry port, at least one path segment. Nothing that could read as an option or a second
 * argument reaches `docker`.
 */
const REPOSITORY_RE =
  /^[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+$/;

export type Verdict =
  | { kind: "newer"; version: string; image: string }
  | { kind: "installed"; version: string }
  | { kind: "refused"; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fromBase64Url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

async function sha256(bytes: Uint8Array): Promise<string> {
  return hex(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
    ),
  );
}

/** Mirrors `canonicalJson` in packages/protocol/src/tools.ts (sorted keys, no spaces). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    if (s === undefined) throw new TypeError("not JSON");
    return s;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`);
  return `{${entries.join(",")}}`;
}

interface Manifest {
  version: string;
  createdAt: number;
  images: { ref: string; digest: string }[];
  artifacts: { target: string; filename: string; sha256: string }[];
  installer?: { filename: string; sha256: string };
}

const isAssetName = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 256 &&
  !value.includes("/") &&
  !value.includes("\\") &&
  !value.includes("..");

/**
 * Mirrors `parseManifest` in scripts/release.ts, field for field: the signature covers the
 * canonical JSON of the *parsed* manifest, so keeping only the fields it keeps is what makes
 * the bytes match.
 */
function parseManifest(raw: unknown): Manifest | null {
  if (!isRecord(raw)) return null;
  const { version, createdAt, images, artifacts, installer } = raw;
  if (typeof version !== "string" || !VERSION_RE.test(version)) return null;
  if (
    typeof createdAt !== "number" ||
    !Number.isInteger(createdAt) ||
    createdAt < 0
  ) {
    return null;
  }
  if (!Array.isArray(images) || !Array.isArray(artifacts)) return null;
  if (artifacts.length === 0) return null;
  const outImages: Manifest["images"] = [];
  for (const img of images) {
    if (!isRecord(img)) return null;
    const { ref, digest } = img;
    if (typeof ref !== "string" || ref.length === 0 || ref.length > 512) {
      return null;
    }
    if (typeof digest !== "string" || !DIGEST_RE.test(digest)) return null;
    outImages.push({ ref, digest });
  }
  const seen = new Set<string>();
  const outArtifacts: Manifest["artifacts"] = [];
  for (const art of artifacts) {
    if (!isRecord(art)) return null;
    const { target, filename, sha256: sum } = art;
    if (typeof target !== "string" || !RELEASE_TARGETS.has(target)) return null;
    if (!isAssetName(filename)) return null;
    if (typeof sum !== "string" || !SHA256_RE.test(sum)) return null;
    if (seen.has(target)) return null;
    seen.add(target);
    outArtifacts.push({ target, filename, sha256: sum });
  }
  const out: Manifest = {
    version,
    createdAt,
    images: outImages,
    artifacts: outArtifacts,
  };
  if (installer !== undefined) {
    if (!isRecord(installer)) return null;
    const { filename, sha256: sum } = installer;
    if (!isAssetName(filename)) return null;
    if (typeof sum !== "string" || !SHA256_RE.test(sum)) return null;
    out.installer = { filename, sha256: sum };
  }
  return out;
}

/** `repo:tag` → `repo`. A reference that already carries a digest is not D-12's shape. */
export function repositoryOf(ref: string): string | null {
  if (ref.includes("@")) return null;
  const slash = ref.lastIndexOf("/");
  const colon = ref.indexOf(":", slash + 1);
  const repo = colon === -1 ? ref : ref.slice(0, colon);
  return REPOSITORY_RE.test(repo) ? repo : null;
}

type Precedence = { core: [bigint, bigint, bigint, bigint]; pre: string[] };

function precedence(version: string): Precedence | null {
  if (!VERSION_RE.test(version)) return null;
  const m = VERSION_PARTS_RE.exec(version);
  if (!m) return null;
  // Build metadata (`+…`) carries no precedence (SemVer §10).
  // Legacy 3-part versions (`vx.y.z`) compare identically to `vx.y.z.0`.
  const pre = m[5] !== undefined ? m[5].split(".") : [];
  return {
    core: [
      BigInt(m[1] ?? 0),
      BigInt(m[2] ?? 0),
      BigInt(m[3] ?? 0),
      BigInt(m[4] ?? 0),
    ],
    pre,
  };
}

/** 4-part + SemVer §11 ordering: negative when `a` is older than `b`. Null if either isn't a version. */
export function compareVersions(a: string, b: string): number | null {
  const pa = precedence(a);
  const pb = precedence(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 4; i++) {
    const x = pa.core[i] as bigint;
    const y = pb.core[i] as bigint;
    if (x !== y) return x < y ? -1 : 1;
  }
  // A pre-release sorts before its release.
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = BigInt(x) - BigInt(y);
      if (d !== 0n) return d < 0n ? -1 : 1;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Checks a signed release against the pinned key and the installed version. Fails closed:
 * every malformed or unexpected shape is a refusal, and no error quotes the file.
 */
export async function checkRelease(
  raw: unknown,
  pinnedKey: string,
  installed?: string,
): Promise<Verdict> {
  const refuse = (error: string): Verdict => ({ kind: "refused", error });
  const key = pinnedKey.trim();
  const keyBytes = KEY_RE.test(key) ? fromBase64Url(key) : null;
  if (keyBytes?.length !== 32) {
    return refuse("the pinned release key is not an Ed25519 key");
  }
  if (!isRecord(raw) || raw.format !== RELEASE_FORMAT) {
    return refuse("the signed release does not parse");
  }
  if (raw.keyId !== `sha256:${await sha256(keyBytes)}`) {
    return refuse("the release is not signed by the pinned key");
  }
  if (typeof raw.signature !== "string" || !SIG_RE.test(raw.signature)) {
    return refuse("the signature is malformed");
  }
  const manifest = parseManifest(raw.manifest);
  if (manifest === null) return refuse("the manifest does not parse");
  const sig = fromBase64Url(raw.signature);
  let ok = false;
  try {
    const publicKey = await crypto.subtle.importKey(
      "raw",
      keyBytes as Uint8Array<ArrayBuffer>,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    ok = await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      sig as Uint8Array<ArrayBuffer>,
      new TextEncoder().encode(canonicalJson(manifest)),
    );
  } catch {
    ok = false;
  }
  if (!ok) return refuse("the signature does not verify");

  // Signed, so from here on the content is the project's; still, only one shape is installed.
  // One Hub image per release: with two, which one the Hub runs would be a guess.
  const [image, ...more] = manifest.images;
  if (image === undefined || more.length > 0) {
    return refuse("the release must name exactly one Hub image");
  }
  const repo = repositoryOf(image.ref);
  if (repo === null) return refuse("the release's image name is not usable");

  if (installed !== undefined) {
    const order = compareVersions(manifest.version, installed);
    if (order === null) {
      return refuse("the installed version on record does not parse");
    }
    if (order === 0) return { kind: "installed", version: manifest.version };
    if (order < 0) {
      return refuse(
        "the release is older than the installed one: refusing a downgrade",
      );
    }
  }
  // Pulled by digest, never by tag: the digest is what was signed, and Docker checks every
  // byte it downloads against it.
  return {
    kind: "newer",
    version: manifest.version,
    image: `${repo}@${image.digest}`,
  };
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function readCapped(path: string): string | null {
  try {
    const bytes = readFileSync(path);
    return bytes.length > MAX_RELEASE_BYTES ? null : bytes.toString("utf8");
  } catch {
    return null;
  }
}

async function main(args: string[]): Promise<number> {
  const keyFile = flag(args, "--key");
  const file = flag(args, "--file");
  const installed = flag(args, "--installed");
  if (!keyFile || !file) {
    process.stderr.write(
      "usage: verify-release.ts --key <file> --file <SIGNED-RELEASE.json> [--installed <version>]\n",
    );
    return 2;
  }
  const say = (m: string) => process.stderr.write(`bokybot: ${m}\n`);
  const key = readCapped(keyFile);
  if (key === null) {
    say("no pinned release key to verify against");
    return 1;
  }
  const text = readCapped(file);
  let raw: unknown = null;
  try {
    raw = text === null ? null : JSON.parse(text);
  } catch {
    raw = null;
  }
  const verdict = await checkRelease(
    raw,
    key,
    installed === "" ? undefined : installed,
  );
  switch (verdict.kind) {
    case "newer":
      process.stdout.write(`${verdict.version} ${verdict.image}\n`);
      return 0;
    case "installed":
      say(`${verdict.version} is already installed`);
      return 3;
    case "refused":
      say(verdict.error);
      return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
