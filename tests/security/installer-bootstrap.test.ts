/**
 * D-10b abuse cases: the one-line Hub installer, `curl -fsSL https://<domain> | sh`.
 *
 * The attacker is whoever serves the release (the release host, a mirror, a network in the
 * way): they can swap the archive, edit the manifest, replay an older release or cut a
 * download short. `deploy/get.sh` runs as root on a fresh machine, so each of these must stop
 * it before anything from the release is unpacked or run (INV-22, T9.01, T9.04).
 *
 * The real script runs through `sh -s` with the script on stdin, as `curl | sh` runs it, with
 * stub `curl` (serving files from a folder and logging every URL), `sudo` and `uname` first on
 * PATH. The checks themselves are real: the signature is D-12's (`signRelease`) and `openssl`
 * verifies it; the archive is a real `tar.gz` whose `deploy/install.sh` records that it ran.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalJson,
  exportPublicKey,
  generateSigningKeyPair,
} from "@bokybot/protocol";
import { checkRelease } from "../../deploy/verify-release.ts";
import {
  type ReleaseManifest,
  renderSignedRelease,
  type SignedRelease,
  sha256Hex,
  signRelease,
  verifyRelease,
} from "../../scripts/release.ts";

const root = join(import.meta.dir, "..", "..");
const shipped = readFileSync(join(root, "deploy", "get.sh"), "utf8");
const RELEASES = "https://github.com/BokyApps/BokyBot/releases/download";
const VERSION = "v0.2.0";
const ARCHIVE = `bokybot-${VERSION}.tar.gz`;

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

async function releaseKey() {
  const pair = await generateSigningKeyPair();
  return { pair, pub: await exportPublicKey(pair.publicKey) };
}
const projectKey = await releaseKey();
const otherKey = await releaseKey();

/**
 * The script with a release and key pinned, as `scripts/release.ts` has Sarel publish it. Replaces
 * whatever is pinned already, so the suite still runs once a real release is.
 */
function pinned(
  version = VERSION,
  key = projectKey.pub,
  script = shipped,
): string {
  const pin = (name: string, value: string) => (text: string) => {
    const line = new RegExp(`^${name}=".*"$`, "m");
    if (!line.test(text)) throw new Error("get.sh no longer has its pin lines");
    return text.replace(line, `${name}="${value}"`);
  };
  return pin("RELEASE_KEY", key)(pin("VERSION", version)(script));
}

/**
 * A `tar.gz` holding a `deploy/install.sh` that writes its arguments to `mark` (prefixed with
 * `who`), so a test sees whether, and which, installer ran.
 */
function archive(mark: string, who: string): Uint8Array {
  const src = tmp("boky-get-src-");
  mkdirSync(join(src, "deploy"));
  writeFileSync(
    join(src, "deploy", "install.sh"),
    `printf '%s\\n' ${who} "$@" > '${mark}'\n`,
  );
  const out = join(tmp("boky-get-tar-"), "a.tar.gz");
  const tar = Bun.spawnSync(["tar", "-czf", out, "-C", src, "."]);
  if (tar.exitCode !== 0) throw new Error("tar is needed for this test");
  return readFileSync(out);
}

function manifest(over: Partial<ReleaseManifest> = {}): ReleaseManifest {
  return {
    version: VERSION,
    createdAt: 1_760_000_000_000,
    images: [
      {
        ref: `ghcr.io/bokyapps/bokybot:${VERSION}`,
        digest: `sha256:${"ab".repeat(32)}`,
      },
    ],
    artifacts: [
      {
        target: "bun-linux-x64",
        filename: "bokybot-node-bun-linux-x64.gz",
        sha256: "cd".repeat(32),
      },
    ],
    ...over,
  };
}

const signed = (m: ReleaseManifest, key = projectKey): Promise<SignedRelease> =>
  signRelease(key.pair.privateKey, m, key.pub);

interface Served {
  /** What the release host serves under `<RELEASES>/<VERSION>/`, by filename. */
  files: Record<string, string | Uint8Array>;
  script?: string;
  args?: string[];
  /** Extra stub commands put first on PATH, by name: the body of a `sh` script. */
  stubs?: Record<string, string>;
}

/** One run of the bootstrap in a fresh sandbox. `mark` is where the archive's install.sh writes. */
function sandbox() {
  const box = tmp("boky-get-");
  const mark = join(box, "ran");
  return { box, mark };
}

function run(box: string, mark: string, served: Served) {
  const bin = join(box, "bin");
  const site = join(box, "site");
  const log = join(box, "fetched");
  const hub = join(box, "opt", "bokybot");
  mkdirSync(bin);
  mkdirSync(site);
  for (const [name, body] of Object.entries(served.files)) {
    writeFileSync(join(site, name), body);
  }
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // Serves `<site>/<last path segment>` for the URL it is given, and logs the URL.
  stub(
    "curl",
    `url=""; out=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2 ;; https://*) url="$1"; shift ;; *) shift ;; esac
done
printf '%s\\n' "$url" >>'${log}'
[ -f '${site}'/"\${url##*/}" ] || exit 22
cp '${site}'/"\${url##*/}" "$out"`,
  );
  stub("sudo", 'exec "$@"');
  stub("uname", "echo Linux");
  for (const [name, body] of Object.entries(served.stubs ?? {}))
    stub(name, body);
  const proc = Bun.spawnSync(["sh", "-s", "--", ...(served.args ?? [])], {
    stdin: new TextEncoder().encode(served.script ?? pinned()),
    env: { PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`, BOKY_HUB_DIR: hub },
    timeout: 20_000,
  });
  return {
    code: proc.exitCode,
    stderr: proc.stderr.toString(),
    ran: existsSync(mark) ? readFileSync(mark, "utf8") : null,
    unpacked: existsSync(hub),
    fetched: existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter(Boolean)
      : [],
  };
}

describe("curl | sh installs only the pinned release the project signed", () => {
  test("a signed release is fetched at the pinned version, checked, unpacked, and its install.sh runs with the options given", async () => {
    const { box, mark } = sandbox();
    const tar = archive(mark, "genuine");
    const release = await signed(
      manifest({ installer: { filename: ARCHIVE, sha256: sha256Hex(tar) } }),
    );
    const out = run(box, mark, {
      files: {
        "SIGNED-RELEASE.json": renderSignedRelease(release),
        [ARCHIVE]: tar,
      },
      args: ["--network", "local", "--yes"],
    });
    expect({ code: out.code, stderr: out.stderr }).toEqual({
      code: 0,
      stderr: "",
    });
    expect(out.ran).toBe("genuine\n--network\nlocal\n--yes\n");
    expect(out.fetched).toEqual([
      `${RELEASES}/${VERSION}/SIGNED-RELEASE.json`,
      `${RELEASES}/${VERSION}/${ARCHIVE}`,
    ]);
  });

  test("a tampered archive is refused: nothing is unpacked and no installer runs", async () => {
    const { box, mark } = sandbox();
    const genuine = archive(mark, "genuine");
    const evil = archive(mark, "evil");
    const release = await signed(
      manifest({
        installer: { filename: ARCHIVE, sha256: sha256Hex(genuine) },
      }),
    );
    const out = run(box, mark, {
      files: {
        "SIGNED-RELEASE.json": renderSignedRelease(release),
        [ARCHIVE]: evil,
      },
    });
    expect(out.code).not.toBe(0);
    expect(out.stderr).toContain("does not match its signed checksum");
    expect(out.ran).toBeNull();
    expect(out.unpacked).toBe(false);
  });

  test("a manifest edited to the tampered archive's hash no longer matches the signature", async () => {
    const { box, mark } = sandbox();
    const genuine = archive(mark, "genuine");
    const evil = archive(mark, "evil");
    const good = await signed(
      manifest({
        installer: { filename: ARCHIVE, sha256: sha256Hex(genuine) },
      }),
    );
    const edited = {
      ...good,
      manifest: {
        ...good.manifest,
        installer: { filename: ARCHIVE, sha256: sha256Hex(evil) },
      },
    };
    const out = run(box, mark, {
      files: {
        "SIGNED-RELEASE.json": renderSignedRelease(edited),
        [ARCHIVE]: evil,
      },
    });
    expect(out.code).not.toBe(0);
    expect(out.stderr).toContain("not signed by the project key");
    expect(out.ran).toBeNull();
    expect(out.unpacked).toBe(false);
    // Refused before the archive was even downloaded.
    expect(out.fetched).toEqual([`${RELEASES}/${VERSION}/SIGNED-RELEASE.json`]);
  });

  test("a release signed by another key, an older signed release, or a mangled file are all refused", async () => {
    const cases: [string, (tar: Uint8Array) => Promise<string>, string][] = [
      [
        "signed by another key",
        async (tar) =>
          renderSignedRelease(
            await signed(
              manifest({
                installer: { filename: ARCHIVE, sha256: sha256Hex(tar) },
              }),
              otherKey,
            ),
          ),
        "not signed by the project key",
      ],
      [
        "an older release the project signed, served for the pinned version",
        async (tar) =>
          renderSignedRelease(
            await signed(
              manifest({
                version: "v0.1.0",
                installer: { filename: ARCHIVE, sha256: sha256Hex(tar) },
              }),
            ),
          ),
        `is not ${VERSION}`,
      ],
      [
        "another release's signature",
        async (tar) => {
          const good = await signed(
            manifest({
              installer: { filename: ARCHIVE, sha256: sha256Hex(tar) },
            }),
          );
          const other = await signed(manifest({ createdAt: 1 }));
          return renderSignedRelease({ ...good, signature: other.signature });
        },
        "not signed by the project key",
      ],
      [
        "re-encoded, so the signed bytes are no longer on their own line",
        async (tar) =>
          JSON.stringify(
            await signed(
              manifest({
                installer: { filename: ARCHIVE, sha256: sha256Hex(tar) },
              }),
            ),
            null,
            2,
          ),
        "does not parse",
      ],
      [
        "a validly signed release that names no installer archive",
        async () => renderSignedRelease(await signed(manifest())),
        "names no installer archive",
      ],
      [
        "not a signed release at all",
        async () => "<html>404</html>",
        "does not parse",
      ],
    ];
    for (const [what, file, error] of cases) {
      const { box, mark } = sandbox();
      const tar = archive(mark, "served");
      const out = run(box, mark, {
        files: { "SIGNED-RELEASE.json": await file(tar), [ARCHIVE]: tar },
      });
      expect({
        what,
        refused: out.code !== 0,
        ran: out.ran,
        unpacked: out.unpacked,
      }).toEqual({
        what,
        refused: true,
        ran: null,
        unpacked: false,
      });
      expect({ what, stderr: out.stderr.includes(error) }).toEqual({
        what,
        stderr: true,
      });
    }
  });

  test("a failed download of either file stops it, with nothing unpacked or run", async () => {
    const { mark: m0 } = sandbox();
    const tar = archive(m0, "genuine");
    const release = renderSignedRelease(
      await signed(
        manifest({ installer: { filename: ARCHIVE, sha256: sha256Hex(tar) } }),
      ),
    );
    for (const files of [
      { [ARCHIVE]: tar },
      { "SIGNED-RELEASE.json": release },
    ]) {
      const { box, mark } = sandbox();
      const out = run(box, mark, { files });
      expect(out.code).not.toBe(0);
      expect(out.stderr).toContain("could not download");
      expect(out.unpacked).toBe(false);
    }
  });

  test("a script cut off in transit runs nothing at all", async () => {
    const { box, mark } = sandbox();
    const tar = archive(mark, "genuine");
    const release = await signed(
      manifest({ installer: { filename: ARCHIVE, sha256: sha256Hex(tar) } }),
    );
    const script = pinned();
    // Up to just before the last line, `main "$@"`: every function defined, none called.
    const out = run(box, mark, {
      files: {
        "SIGNED-RELEASE.json": renderSignedRelease(release),
        [ARCHIVE]: tar,
      },
      script: script.slice(0, script.lastIndexOf('main "$@"')),
    });
    expect(out.fetched).toEqual([]);
    expect(out.ran).toBeNull();
    // And cut mid-function: a syntax error, not a half-run.
    const cut = sandbox();
    const half = run(cut.box, cut.mark, {
      files: {
        "SIGNED-RELEASE.json": renderSignedRelease(release),
        [ARCHIVE]: tar,
      },
      script: script.slice(0, script.indexOf("openssl pkeyutl")),
    });
    expect(half.code).not.toBe(0);
    expect(half.fetched).toEqual([]);
  });
});

describe("the shape get.sh parses", () => {
  test("the published signed release keeps the one-line manifest and the key order get.sh relies on", async () => {
    const installer = { filename: ARCHIVE, sha256: "ef".repeat(32) };
    const release = await signed(manifest({ installer }));
    const lines = renderSignedRelease(release).split("\n");
    // get.sh reads the signature off its own line, with two-space indent, 86 base64url chars.
    const sig = lines.find((l) => l.startsWith('  "signature": "'));
    expect(sig).toMatch(/^ {2}"signature": "[A-Za-z0-9_-]{86}",$/);
    // And the manifest off the next one, as the exact bytes the signature covers.
    const line = lines.find((l) => l.startsWith('  "manifest": '));
    const oneline = line?.slice('  "manifest": '.length);
    expect(oneline).toBe(canonicalJson(release.manifest));
    // Canonical JSON sorts keys, which is what get.sh's patterns read: "version" last, so an
    // older signed release cannot pass for the pinned one, and "filename" before "sha256".
    expect(oneline?.endsWith(`,"version":"${VERSION}"}`)).toBe(true);
    expect(oneline).toContain(
      `"installer":{"filename":"${ARCHIVE}","sha256":"${installer.sha256}"}`,
    );
  });
});

describe("the pins", () => {
  test("with no release or key pinned the script refuses before it downloads anything", () => {
    const unpinned = shipped
      .replace(/^VERSION=".*"$/m, 'VERSION=""')
      .replace(/^RELEASE_KEY=".*"$/m, 'RELEASE_KEY=""');
    for (const script of [unpinned, pinned(VERSION, "")]) {
      const { box, mark } = sandbox();
      const out = run(box, mark, { files: {}, script });
      expect(out.code).not.toBe(0);
      expect(out.stderr).toContain("no release is pinned");
      expect(out.fetched).toEqual([]);
    }
    const { box, mark } = sandbox();
    const bad = run(box, mark, {
      files: {},
      script: pinned(VERSION, "not-a-key"),
    });
    expect(bad.stderr).toContain("not an Ed25519 key");
    expect(bad.fetched).toEqual([]);
  });

  test("pinning a script that already has a release pinned replaces it, so the suite survives a real release", async () => {
    // As get.sh will look once scripts/release.ts's procedure has filled both pins in.
    const published = pinned("v9.9.9", otherKey.pub);
    expect(published).toContain('VERSION="v9.9.9"');
    const script = pinned(VERSION, projectKey.pub, published);
    expect(script).not.toContain("v9.9.9");
    expect(script).not.toContain(otherKey.pub);
    const { box, mark } = sandbox();
    const tar = archive(mark, "genuine");
    const release = await signed(
      manifest({ installer: { filename: ARCHIVE, sha256: sha256Hex(tar) } }),
    );
    const out = run(box, mark, {
      files: {
        "SIGNED-RELEASE.json": renderSignedRelease(release),
        [ARCHIVE]: tar,
      },
      script,
    });
    expect({ code: out.code, stderr: out.stderr }).toEqual({
      code: 0,
      stderr: "",
    });
    expect(out.ran).toBe("genuine\n");
  });

  test("the key get.sh pins is the project's pinned release key", () => {
    // Two copies of one pin (the script can't fetch a key it would then have to trust), so
    // they are held equal: empty until Sarel commits deploy/release-key.pub (D-12).
    const inScript = /^RELEASE_KEY="(.*)"$/m.exec(shipped)?.[1];
    const file = join(root, "deploy", "release-key.pub");
    const pinnedKey = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
    expect(inScript).toBe(pinnedKey);
  });

  test("the published SIGNED-RELEASE.json still verifies with D-12's verifier and the host's, installer included", async () => {
    const installer = { filename: ARCHIVE, sha256: "ef".repeat(32) };
    const release = await signed(manifest({ installer }));
    const raw = JSON.parse(renderSignedRelease(release)) as unknown;
    const d12 = await verifyRelease(raw, projectKey.pub);
    expect(d12.ok && d12.manifest.installer).toEqual(installer);
    expect((await checkRelease(raw, projectKey.pub)).kind).toBe("newer");
    // The installer hash is covered by the signature on both paths.
    const swapped = {
      ...release,
      manifest: {
        ...release.manifest,
        installer: { ...installer, sha256: "00".repeat(32) },
      },
    };
    expect((await verifyRelease(swapped, projectKey.pub)).ok).toBe(false);
    expect((await checkRelease(swapped, projectKey.pub)).kind).toBe("refused");
  });
});

describe("the openssl it needs", () => {
  test("an openssl that can't check Ed25519 (1.1.1, LibreSSL, none that answers) stops it before any download", () => {
    for (const version of [
      "OpenSSL 1.1.1w  11 Sep 2023",
      "LibreSSL 3.8.2",
      "",
    ]) {
      const { box, mark } = sandbox();
      const out = run(box, mark, {
        files: {},
        // Answers `version` only; anything else it is asked fails, as 1.1.1's pkeyutl would.
        stubs: {
          openssl: `[ "$1" = version ] && [ -n '${version}' ] && echo '${version}' && exit 0; exit 1`,
        },
      });
      expect({ version, refused: out.code !== 0 }).toEqual({
        version,
        refused: true,
      });
      expect(out.stderr).toContain("openssl 3.0 or newer is needed");
      expect(out.fetched).toEqual([]);
      expect(out.unpacked).toBe(false);
    }
  });

  test("OpenSSL 3.0 is accepted, so the check does not refuse the minimum it names", () => {
    const { box, mark } = sandbox();
    // A 3.0 that then serves no release: past the version check, it downloads.
    const out = run(box, mark, {
      files: {},
      stubs: {
        openssl: `[ "$1" = version ] && echo 'OpenSSL 3.0.2 15 Mar 2022' && exit 0; exit 1`,
      },
    });
    expect(out.stderr).not.toContain("openssl 3.0 or newer");
    expect(out.stderr).toContain("could not download");
  });
});
