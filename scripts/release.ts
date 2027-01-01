/**
 * The release pipeline's manifest, checksums and signature (D-12).
 *
 * A release is a versioned Hub image (GHCR), the node binary for five targets, a
 * `SHA256SUMS` file and one Ed25519 signature over a manifest that names every artifact
 * and its hash. The signature is the part the Hub cannot provide (INV-22, T9.04): a device
 * verifies the manifest against the project's pinned release key, independent of the Hub
 * that served the bytes, so a compromised Hub cannot push code it did not sign.
 *
 *   bun scripts/release.ts keygen --private-out <file>        (once)
 *   bun scripts/release.ts manifest --version v0.1.0 --dist dist --image ghcr.io/...@sha256:...
 *   BOKY_RELEASE_SIGNING_KEY="$(bw get notes ...)" \
 *     bun scripts/release.ts sign --manifest dist/RELEASE-MANIFEST.json --dist dist
 *   bun scripts/release.ts verify --file dist/SIGNED-RELEASE.json --dist dist
 *
 * **Key custody (G6, OQ-08):** the maintainer holds the release key.
 * Its private half lives only in a password vault and signs on the maintainer's machine; no GitHub
 * secret, environment or workflow ever holds it (T9.03). The private key arrives by
 * environment, signs, and is forgotten — exactly like `scripts/sign-registry.ts`. The public
 * half is pinned in `deploy/release-key.pub`, and `sign` refuses any key that isn't it, so a
 * wrong vault item can't publish a release no device would verify.
 *
 * The manifest is signed as canonical JSON (`canonicalJson`, RFC 8785 style), so the file
 * stays human-readable while the signature stays byte-exact.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  canonicalJson,
  Ed25519Signature,
  exportPublicKey,
  fromBase64Url,
  generateSigningKeyPair,
  keyFingerprint,
  sign,
  toBase64Url,
  verify,
} from "@bokybot/protocol";

/** Distinguishes a release envelope from any other signed JSON the project ships. */
export const RELEASE_FORMAT = "bokybot-release/1";

/** The project's pinned release public key (raw Ed25519, base64url), written by `keygen`. */
export const PINNED_KEY_FILE = join(
  import.meta.dir,
  "..",
  "deploy",
  "release-key.pub",
);

/**
 * The six targets D-12 ships. Must match the `spike-s03-targets` matrix in
 * `.github/workflows/ci.yml`; the release workflow builds the same list.
 */
export const RELEASE_TARGETS = [
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-windows-x64",
  "bun-windows-arm64",
  "bun-darwin-arm64",
  "bun-darwin-x64",
] as const;
export type ReleaseTarget = (typeof RELEASE_TARGETS)[number];

export interface ReleaseArtifact {
  target: ReleaseTarget;
  /** A bare filename: the release asset's name, never a path. */
  filename: string;
  /** The artifact's SHA-256, lowercase hex. */
  sha256: string;
}

export interface ReleaseImage {
  /** A full image reference, e.g. `ghcr.io/bokyapps/bokybot:v0.1.0`. */
  ref: string;
  /** The manifest digest that reference resolved to, `sha256:` plus 64 hex. */
  digest: string;
}

/**
 * The Hub installer archive (D-10b): a `git archive` of the tagged commit, which
 * `deploy/get.sh` fetches, checks against this hash and unpacks before running
 * `deploy/install.sh` from it.
 */
export interface ReleaseInstaller {
  /** A bare filename, like an artifact's. */
  filename: string;
  sha256: string;
}

export interface ReleaseManifest {
  version: string;
  createdAt: number;
  images: ReleaseImage[];
  artifacts: ReleaseArtifact[];
  installer?: ReleaseInstaller;
}

export interface SignedRelease {
  format: string;
  keyId: string;
  signature: string;
  manifest: ReleaseManifest;
}

export type ReleaseCheck =
  | { ok: true; manifest: ReleaseManifest }
  | { ok: false; error: string };

const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
/**
 * A calm release version: `vx.y.z.a` (or legacy 3-part `vx.y.z`), optionally with a
 * pre-release (`-…`) and/or build metadata (`+…`) suffix. No spaces or slashes.
 */
const VERSION_RE =
  /^v?\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const VERSION_PARTS_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

export interface TauriReleaseConfig {
  version: string;
  bundle: {
    createUpdaterArtifacts: false;
    windows?: {
      wix: {
        version: string;
      };
    };
  };
}

/**
 * Maps a BokyBot release version (`vx.y.z.a` or legacy `vx.y.z`) to the Tauri 2 config
 * overlay. Tauri's top-level `version` enforces strict 3-part SemVer (`x.y.z`), so a
 * non-zero 4th component `a` is carried as numeric build metadata (`x.y.z+a`) while
 * `a === 0` maps to `x.y.z`. Non-prerelease 4-part releases also pass `x.y.z.a` to
 * Windows WiX (`bundle.windows.wix.version`).
 */
export function buildTauriReleaseConfig(version: string): TauriReleaseConfig {
  const m = VERSION_PARTS_RE.exec(version.trim());
  if (!m) {
    throw new Error("release: version must look like v1.2.3 or v1.2.3.4");
  }
  const base = `${m[1]}.${m[2]}.${m[3]}`;
  const tiny = m[4];
  const pre = m[5] !== undefined ? `-${m[5]}` : "";
  const build = m[6];

  let tauriVersion = `${base}${pre}`;
  if (tiny !== undefined && tiny !== "0") {
    tauriVersion += build ? `+${tiny}.${build}` : `+${tiny}`;
  } else if (build) {
    tauriVersion += `+${build}`;
  }

  const config: TauriReleaseConfig = {
    version: tauriVersion,
    bundle: {
      createUpdaterArtifacts: false,
    },
  };
  if (tiny !== undefined && m[5] === undefined && build === undefined) {
    config.bundle.windows = {
      wix: {
        version: `${base}.${tiny}`,
      },
    };
  }
  return config;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTarget(value: string): value is ReleaseTarget {
  return (RELEASE_TARGETS as readonly string[]).includes(value);
}

/**
 * A release asset is a bare name. A path (or `..`) here is an escape attempt dressed as data,
 * so it is refused at parse rather than trusted to the caller.
 */
function isAssetName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("..")
  );
}

/** Lowercase hex SHA-256 of some bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Lowercase hex SHA-256 of a file, streamed. A release binary is ~90 MB (S-03), so the hash is
 * updated chunk by chunk rather than loading the whole artifact into memory.
 */
export async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Parses a manifest, or null on anything that is not exactly one. Names no value. */
export function parseManifest(raw: unknown): ReleaseManifest | null {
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
  // A release with no binaries signs nothing a device could install: refuse it rather than
  // publish a signature that vouches for an empty set.
  if (artifacts.length === 0) return null;

  const parsedImages: ReleaseImage[] = [];
  for (const img of images) {
    if (!isRecord(img)) return null;
    const { ref, digest } = img;
    if (typeof ref !== "string" || ref.length === 0 || ref.length > 512) {
      return null;
    }
    if (typeof digest !== "string" || !DIGEST_RE.test(digest)) return null;
    parsedImages.push({ ref, digest });
  }

  const seen = new Set<string>();
  const parsedArtifacts: ReleaseArtifact[] = [];
  for (const art of artifacts) {
    if (!isRecord(art)) return null;
    const { target, filename, sha256 } = art;
    if (typeof target !== "string" || !isTarget(target)) return null;
    if (!isAssetName(filename)) return null;
    if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) return null;
    if (seen.has(target)) return null;
    seen.add(target);
    parsedArtifacts.push({ target, filename, sha256 });
  }
  const parsed: ReleaseManifest = {
    version,
    createdAt,
    images: parsedImages,
    artifacts: parsedArtifacts,
  };
  if (installer !== undefined) {
    if (!isRecord(installer)) return null;
    const { filename, sha256 } = installer;
    if (!isAssetName(filename)) return null;
    if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) return null;
    parsed.installer = { filename, sha256 };
  }
  return parsed;
}

export interface BuildManifestOptions {
  version: string;
  /** Root of the built binaries: `<dist>/<target>/` holds exactly one file per target. */
  dist: string;
  images?: ReleaseImage[];
  /** The Hub installer archive (D-10b), anywhere on disk; the manifest keeps its basename. */
  installer?: string;
  /** Injectable clock, so the manifest a test builds is byte-stable (`options.now`). */
  now?: number;
}

/**
 * Builds the manifest from a `dist/` tree, one file per release target. Fails loudly
 * if a target is missing or ambiguous — a release that silently ships four binaries is
 * worse than one that fails to build.
 */
export async function buildManifest(
  options: BuildManifestOptions,
): Promise<ReleaseManifest> {
  if (!VERSION_RE.test(options.version)) {
    throw new Error("release: version must look like v1.2.3 or v1.2.3.4");
  }
  const artifacts: ReleaseArtifact[] = [];
  for (const target of RELEASE_TARGETS) {
    const dir = join(options.dist, target);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      throw new Error(`release: no build for target ${target}`);
    }
    if (names.length !== 1) {
      throw new Error(`release: target ${target} must hold exactly one file`);
    }
    const filename = names[0] as string;
    artifacts.push({
      target,
      filename,
      sha256: await fileSha256(join(dir, filename)),
    });
  }
  const manifest: ReleaseManifest = {
    version: options.version,
    createdAt: options.now ?? Date.now(),
    images: options.images ?? [],
    artifacts,
  };
  if (options.installer !== undefined) {
    const filename = basename(options.installer);
    if (!isAssetName(filename)) {
      throw new Error("release: the installer archive needs a plain filename");
    }
    manifest.installer = {
      filename,
      sha256: await fileSha256(options.installer),
    };
  }
  return manifest;
}

/** `sha256sum`-style lines for the artifacts and installer, sorted by filename, so `sha256sum -c` works. */
export function renderChecksums(manifest: ReleaseManifest): string {
  const files = [
    ...manifest.artifacts,
    ...(manifest.installer ? [manifest.installer] : []),
  ];
  return files
    .sort((a, b) =>
      a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0,
    )
    .map((a) => `${a.sha256}  ${a.filename}\n`)
    .join("");
}

/**
 * Signs the canonical manifest. `publicKey` is required because WebCrypto cannot derive a
 * public half from an Ed25519 private key, and the envelope must name the key a device
 * compares against (`keyId`).
 */
export async function signRelease(
  privateKey: CryptoKey,
  manifest: ReleaseManifest,
  publicKey: string,
): Promise<SignedRelease> {
  const keyId = await keyFingerprint(publicKey);
  if (keyId === null) {
    throw new Error("release: the release public key is not an Ed25519 key");
  }
  const signature = await sign(
    privateKey,
    new TextEncoder().encode(canonicalJson(manifest)),
  );
  return { format: RELEASE_FORMAT, keyId, signature, manifest };
}

/**
 * `SIGNED-RELEASE.json` as published. Still plain JSON, but the manifest is written on its own
 * line as the exact canonical bytes the signature covers, so `deploy/get.sh` (D-10b) can check
 * the signature with `openssl` on a fresh machine that has no JSON parser: it takes that line
 * as it is and never re-encodes anything.
 *
 * That line's shape is a contract with `deploy/get.sh`, which reads it with `sed`: the
 * two-space indent, the one line, and canonical JSON's key order ("version" last, "installer"
 * naming "filename" before "sha256") are load-bearing. `tests/security/installer-bootstrap.test.ts`
 * runs the script against a release signed here, so changing the shape fails that test.
 */
export function renderSignedRelease(signed: SignedRelease): string {
  return [
    "{",
    `  "format": ${JSON.stringify(signed.format)},`,
    `  "keyId": ${JSON.stringify(signed.keyId)},`,
    `  "signature": ${JSON.stringify(signed.signature)},`,
    `  "manifest": ${canonicalJson(signed.manifest)}`,
    "}",
    "",
  ].join("\n");
}

/** Verifies a signed release against the pinned key. Fails closed; names no value. */
export async function verifyRelease(
  raw: unknown,
  publicKey: string,
): Promise<ReleaseCheck> {
  if (!isRecord(raw) || raw.format !== RELEASE_FORMAT) {
    return { ok: false, error: "release: the signed release does not parse" };
  }
  const keyId = await keyFingerprint(publicKey);
  if (keyId === null) {
    return {
      ok: false,
      error: "release: the pinned key is not an Ed25519 key",
    };
  }
  if (raw.keyId !== keyId) {
    return { ok: false, error: "release: not signed by the pinned key" };
  }
  const sig = Ed25519Signature.safeParse(raw.signature);
  if (!sig.success) {
    return { ok: false, error: "release: the signature is malformed" };
  }
  const manifest = parseManifest(raw.manifest);
  if (manifest === null) {
    return { ok: false, error: "release: the manifest does not parse" };
  }
  const bytes = new TextEncoder().encode(canonicalJson(manifest));
  if (!(await verify(publicKey, bytes, sig.data))) {
    return { ok: false, error: "release: the signature does not verify" };
  }
  return { ok: true, manifest };
}

/**
 * Checks every artifact on disk against the manifest's hashes. Names no hash.
 *
 * A target folder must hold exactly the file the manifest names: a second file beside the
 * signed one is a smuggled artifact the signature never covered, so it is refused rather
 * than ignored (the build side is already strict — `buildManifest` refuses an ambiguous
 * folder). Files at the `dist` root (`SHA256SUMS`, the manifest itself) are not artifacts
 * and are left alone.
 *
 * `flat` is the layout `gh release download` writes: every asset in one folder. There, any
 * `.gz` the manifest doesn't name is the smuggled artifact, refused the same way.
 *
 * The installer archive (D-10b), when the manifest names one, sits at the `dist` root in both
 * layouts and is checked the same way.
 */
export async function verifyArtifacts(
  manifest: ReleaseManifest,
  dist: string,
  options: { flat?: boolean } = {},
): Promise<ReleaseCheck> {
  const binaries = options.flat
    ? await verifyFlat(manifest, dist)
    : await verifyTree(manifest, dist);
  if (!binaries.ok || manifest.installer === undefined) return binaries;
  let actual: string;
  try {
    actual = await fileSha256(join(dist, manifest.installer.filename));
  } catch {
    return { ok: false, error: "release: the installer archive is missing" };
  }
  if (actual !== manifest.installer.sha256) {
    return {
      ok: false,
      error: "release: the installer archive does not match its checksum",
    };
  }
  return binaries;
}

async function verifyTree(
  manifest: ReleaseManifest,
  dist: string,
): Promise<ReleaseCheck> {
  for (const artifact of manifest.artifacts) {
    const dir = join(dist, artifact.target);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return {
        ok: false,
        error: `release: the artifact for ${artifact.target} is missing`,
      };
    }
    if (!names.includes(artifact.filename)) {
      return {
        ok: false,
        error: `release: the artifact for ${artifact.target} is missing`,
      };
    }
    if (names.length !== 1) {
      return {
        ok: false,
        error: `release: ${artifact.target} holds a file the manifest does not name`,
      };
    }
    let actual: string;
    try {
      actual = await fileSha256(join(dir, artifact.filename));
    } catch {
      return {
        ok: false,
        error: `release: the artifact for ${artifact.target} is missing`,
      };
    }
    if (actual !== artifact.sha256) {
      return {
        ok: false,
        error: `release: the artifact for ${artifact.target} does not match its checksum`,
      };
    }
  }
  return { ok: true, manifest };
}

async function verifyFlat(
  manifest: ReleaseManifest,
  dir: string,
): Promise<ReleaseCheck> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { ok: false, error: "release: the download folder is missing" };
  }
  const named = new Set(manifest.artifacts.map((a) => a.filename));
  if (manifest.installer) named.add(manifest.installer.filename);
  if (names.some((n) => n.endsWith(".gz") && !named.has(n))) {
    return {
      ok: false,
      error: "release: the download holds a file the manifest does not name",
    };
  }
  for (const artifact of manifest.artifacts) {
    let actual: string;
    try {
      actual = await fileSha256(join(dir, artifact.filename));
    } catch {
      return {
        ok: false,
        error: `release: the artifact for ${artifact.target} is missing`,
      };
    }
    if (actual !== artifact.sha256) {
      return {
        ok: false,
        error: `release: the artifact for ${artifact.target} does not match its checksum`,
      };
    }
  }
  return { ok: true, manifest };
}

// ── The release key ───────────────────────────────────────────────────────────────

/**
 * A new release key pair. The private half is PKCS#8, base64url (what `sign` reads from
 * `BOKY_RELEASE_SIGNING_KEY`) and belongs in the vault; the public half is what gets pinned.
 */
export async function generateReleaseKey(): Promise<{
  privateKey: string;
  publicKey: string;
}> {
  const pair = await generateSigningKeyPair(true);
  const pkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  return {
    privateKey: toBase64Url(pkcs8),
    publicKey: await exportPublicKey(pair.publicKey),
  };
}

/** The pinned public key, or null when the file is missing or isn't one Ed25519 key. */
export async function readPinnedKey(
  path: string = PINNED_KEY_FILE,
): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  const key = text.trim();
  return (await keyFingerprint(key)) === null ? null : key;
}

/**
 * Imports a PKCS#8 base64url release key, or null. Extractable so `signPinned` can read its
 * public half (RFC 8037's JWK `x`) and check it against the pin; it lives only in this process.
 */
export async function importSigningKey(raw: string): Promise<CryptoKey | null> {
  const bytes = fromBase64Url(raw.trim());
  if (!bytes) return null;
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      // `fromBase64Url` is `Uint8Array<ArrayBufferLike>`, but WebCrypto's `BufferSource`
      // wants an `ArrayBuffer`-backed view under TS 5.9, so the cast is required (the
      // same pattern is in packages/protocol/src/signing.ts). Not a wire-format concern.
      bytes as Uint8Array<ArrayBuffer>,
      { name: "Ed25519" },
      true,
      ["sign"],
    );
  } catch {
    return null;
  }
}

export type SignOutcome =
  | { ok: true; signed: SignedRelease }
  | { ok: false; error: string };

/**
 * Signs only with the pinned key, then verifies the result (and, given `dist`, every
 * artifact) before anything is written. A wrong vault item, or a download that changed since
 * the manifest was built, fails here instead of publishing a release no device would accept.
 */
export async function signPinned(
  privateKey: CryptoKey,
  manifest: ReleaseManifest,
  pinned: string,
  dist?: string,
  options: { flat?: boolean } = {},
): Promise<SignOutcome> {
  const pinnedId = await keyFingerprint(pinned);
  if (pinnedId === null) {
    return {
      ok: false,
      error: "release: the pinned key is not an Ed25519 key",
    };
  }
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const ownId = typeof jwk.x === "string" ? await keyFingerprint(jwk.x) : null;
  if (ownId !== pinnedId) {
    return {
      ok: false,
      error: "release: the signing key is not the pinned release key",
    };
  }
  const signed = await signRelease(privateKey, manifest, pinned);
  const check = await verifyRelease(signed, pinned);
  if (!check.ok) return check;
  if (dist !== undefined) {
    const artifacts = await verifyArtifacts(check.manifest, dist, options);
    if (!artifacts.ok) return artifacts;
  }
  return { ok: true, signed };
}

// ── CLI ───────────────────────────────────────────────────────────────────────────

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function multiFlag(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] !== undefined)
      out.push(args[i + 1] as string);
  }
  return out;
}

function parseImage(value: string): ReleaseImage {
  const at = value.lastIndexOf("@");
  const ref = at === -1 ? "" : value.slice(0, at);
  const digest = at === -1 ? "" : value.slice(at + 1);
  if (ref.length === 0 || !DIGEST_RE.test(digest)) {
    fail("release: --image must be <ref>@sha256:<64 hex>");
  }
  return { ref, digest };
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "manifest": {
      const version = flag(rest, "--version");
      const dist = flag(rest, "--dist");
      if (!version || !dist)
        fail("release: manifest needs --version and --dist");
      const images = multiFlag(rest, "--image").map(parseImage);
      const installer = flag(rest, "--installer");
      const manifest = await buildManifest({
        version,
        dist,
        images,
        ...(installer ? { installer } : {}),
      });
      const out = flag(rest, "--out") ?? join(dist, "RELEASE-MANIFEST.json");
      await writeFile(out, `${JSON.stringify(manifest, null, 2)}\n`);
      await writeFile(join(dist, "SHA256SUMS"), renderChecksums(manifest));
      process.stdout.write(
        `release: wrote ${out} (${manifest.artifacts.length} artifacts)\n`,
      );
      return 0;
    }
    case "keygen": {
      const privateOut = flag(rest, "--private-out");
      if (!privateOut) fail("release: keygen needs --private-out <file>");
      const publicOut = flag(rest, "--public-out") ?? PINNED_KEY_FILE;
      const key = await generateReleaseKey();
      // `wx`: never overwrite a key. The private file is the owner's alone (0600) and only
      // lives until it is in the vault (scripts/release.ts).
      try {
        await writeFile(privateOut, `${key.privateKey}\n`, {
          flag: "wx",
          mode: 0o600,
        });
      } catch {
        fail("release: --private-out already exists or can't be written");
      }
      try {
        await writeFile(publicOut, `${key.publicKey}\n`, { flag: "wx" });
      } catch {
        fail("release: the public key file already exists or can't be written");
      }
      process.stdout.write(
        `release: wrote the private key to ${privateOut} and pinned ${key.publicKey} in ${publicOut}\n` +
          "release: store the private key in Bitwarden, then delete the file (scripts/release.ts)\n",
      );
      return 0;
    }
    case "sign": {
      const manifestFile = flag(rest, "--manifest");
      if (!manifestFile) fail("release: sign needs --manifest");
      const rawKey = process.env.BOKY_RELEASE_SIGNING_KEY;
      if (!rawKey) fail("release: set BOKY_RELEASE_SIGNING_KEY");
      const pinned = await readPinnedKey(
        flag(rest, "--public-key-file") ?? PINNED_KEY_FILE,
      );
      if (pinned === null) fail("release: no pinned release key");
      const privateKey = await importSigningKey(rawKey);
      if (privateKey === null) {
        fail("release: the signing key is not an Ed25519 pkcs8 key");
      }
      const manifest = parseManifest(
        JSON.parse(await readFile(manifestFile, "utf8")),
      );
      if (manifest === null) fail("release: the manifest does not parse");
      const result = await signPinned(
        privateKey,
        manifest,
        pinned,
        flag(rest, "--dist"),
        { flat: rest.includes("--flat") },
      );
      if (!result.ok) fail(result.error);
      const out =
        flag(rest, "--out") ??
        join(dirname(manifestFile), "SIGNED-RELEASE.json");
      await writeFile(out, renderSignedRelease(result.signed));
      process.stdout.write(`release: wrote ${out}\n`);
      return 0;
    }
    case "verify": {
      const file = flag(rest, "--file");
      if (!file) fail("release: verify needs --file");
      const publicKey = flag(rest, "--public-key") ?? (await readPinnedKey());
      if (!publicKey) fail("release: no pinned release key");
      const result = await verifyRelease(
        JSON.parse(await readFile(file, "utf8")),
        publicKey,
      );
      if (!result.ok) fail(result.error);
      const dist = flag(rest, "--dist");
      if (dist) {
        const artifacts = await verifyArtifacts(result.manifest, dist, {
          flat: rest.includes("--flat"),
        });
        if (!artifacts.ok) fail(artifacts.error);
      }
      process.stdout.write(`release: ${result.manifest.version} verifies\n`);
      return 0;
    }
    case "tauri-config": {
      const version = flag(rest, "--version");
      const out = flag(rest, "--out");
      if (!version || !out) {
        fail("release: tauri-config needs --version and --out");
      }
      const config = buildTauriReleaseConfig(version);
      await writeFile(out, `${JSON.stringify(config, null, 2)}\n`);
      process.stdout.write(
        `release: wrote ${out} (tauri version ${config.version})\n`,
      );
      return 0;
    }
    default:
      fail(
        "release: expected one of: keygen, manifest, sign, verify, tauri-config",
      );
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
