/**
 * Builds and signs the bundled registry index (H-52).
 *
 * The index names the starter skills shipped with the Hub, so the registry page has
 * something signed to browse on day one. Remote (git) entries arrive with the release
 * process, which owns the signing key by then (D-12); this script is how it re-signs.
 *
 *   BOKY_REGISTRY_SIGNING_KEY=<pkcs8-base64url> bun run scripts/sign-registry.ts
 *   bun run scripts/sign-registry.ts --check   # verify the committed index (CI)
 *
 * The private key never lives in the repository: it arrives by environment, signs, and
 * is forgotten. The public half is pinned in `packages/hub/src/registry/index.ts`, so a
 * key rotation is that constant plus a re-sign.
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  canonicalize,
  loadRegistryIndex,
  type RegistryIndex,
  type RegistryIndexEntry,
  TRUSTED_REGISTRY_KEY,
} from "../packages/hub/src/registry/index.ts";
import { BUNDLED_DIR } from "../packages/hub/src/skills/install.ts";
import { loadSkills } from "../packages/hub/src/skills/loader.ts";
import { keyFingerprint, sign } from "../packages/protocol/src/signing.ts";

const OUT = join(import.meta.dir, "../packages/hub/registry/index.json");

function fail(message: string): never {
  process.stderr.write(`sign-registry: ${message}\n`);
  process.exit(1);
}

if (process.argv.includes("--check")) {
  const loaded = await loadRegistryIndex();
  if (!loaded.ok) fail(`the committed index is unusable: ${loaded.error}`);
  else {
    const index = (loaded as { ok: true; index: RegistryIndex }).index;
    process.stdout.write(
      `sign-registry: ${index.entries.length} entries verify against the pinned key\n`,
    );
  }
  process.exit(0);
}

const rawKey = process.env.BOKY_REGISTRY_SIGNING_KEY;
if (!rawKey) {
  fail("set BOKY_REGISTRY_SIGNING_KEY to the pkcs8 private key, base64url");
}
let keyBytes: Uint8Array;
try {
  const bin = atob(rawKey.replaceAll("-", "+").replaceAll("_", "/"));
  keyBytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
} catch {
  fail("BOKY_REGISTRY_SIGNING_KEY is not base64url");
  throw new Error("unreachable");
}
let privateKey: CryptoKey;
try {
  privateKey = await crypto.subtle.importKey(
    "pkcs8",
    keyBytes as Uint8Array<ArrayBuffer>,
    { name: "Ed25519" },
    false,
    ["sign"],
  );
} catch {
  fail("BOKY_REGISTRY_SIGNING_KEY is not an Ed25519 pkcs8 key");
  throw new Error("unreachable");
}

const loaded = await loadSkills(BUNDLED_DIR);
if (loaded.errors.length > 0) {
  fail(
    `the bundled skills do not load: ${loaded.errors.map((e) => e.error).join("; ")}`,
  );
}
const entries: RegistryIndexEntry[] = loaded.skills
  .map((s) => ({
    name: s.name,
    description: s.meta.description,
    kind: "skill" as const,
    source: { kind: "bundled" } as const,
  }))
  .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

const index: RegistryIndex = {
  version: 1,
  issuedAt: Date.now(),
  entries,
};
const fingerprint = await keyFingerprint(TRUSTED_REGISTRY_KEY);
if (fingerprint === null) fail("the pinned project key does not parse");
const signature = await sign(
  privateKey,
  new TextEncoder().encode(canonicalize(index)),
);
const envelope = {
  format: "bokybot-registry-index/1",
  keyId: fingerprint,
  signature,
  index,
};
await writeFile(OUT, `${JSON.stringify(envelope, null, 2)}\n`);

// Read back through the real loader: what ships is what the Hub verifies.
const check = await loadRegistryIndex(OUT);
if (!check.ok) fail(`the signed index does not verify: ${check.error}`);
process.stdout.write(
  `sign-registry: wrote ${OUT} with ${entries.length} entries\n`,
);
