/**
 * D-12 abuse cases: the release manifest and its signature.
 *
 * What runs on a device comes from a release, so the cases are about trust: a release that
 * was not signed by the pinned project key must not verify, an artifact that does not match
 * the signed checksum must not install, and a manifest must not carry a path where a filename
 * belongs (INV-22, T9.04). The signature is what makes this independent of the Hub that served
 * the bytes — the point T9.04 leaves to D-12 while D-11's installer only checks a Hub-served
 * SHA-256 — so a compromised Hub still cannot push code it did not sign.
 *
 * The private key is generated per test; nothing here needs a real release key. Custody is
 * decided (G6, OQ-08; Sarel, 2026-10-20): the private half lives in Sarel's Bitwarden vault and
 * signs on his machine, so the cases below also hold that no workflow can reach a key and that
 * only the pinned key can sign.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportPublicKey, generateSigningKeyPair } from "@bokybot/protocol";
import {
  buildManifest,
  buildTauriReleaseConfig,
  fileSha256,
  generateReleaseKey,
  importSigningKey,
  parseManifest,
  RELEASE_TARGETS,
  type ReleaseManifest,
  readPinnedKey,
  renderChecksums,
  sha256Hex,
  signPinned,
  signRelease,
  verifyArtifacts,
  verifyRelease,
} from "../../scripts/release.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A `dist/` tree with one file per release target, the shape the workflow produces. */
function fakeDist(): string {
  const dist = mkdtempSync(join(tmpdir(), "boky-release-"));
  dirs.push(dist);
  for (const target of RELEASE_TARGETS) {
    const dir = join(dist, target);
    mkdirSync(dir);
    writeFileSync(
      join(dir, `bokybot-node-${target}.gz`),
      `binary-for-${target}`,
    );
  }
  return dist;
}

async function newKeys(): Promise<{
  privateKey: CryptoKey;
  publicKey: string;
}> {
  const pair = await generateSigningKeyPair(true);
  return {
    privateKey: pair.privateKey,
    publicKey: await exportPublicKey(pair.publicKey),
  };
}

describe("the release manifest", () => {
  test("covers all six targets, each with a SHA-256", async () => {
    const manifest = await buildManifest({
      version: "v1.2.3",
      dist: fakeDist(),
      now: 1_700_000_000_000,
    });
    expect(manifest.artifacts.map((a) => a.target)).toEqual([
      ...RELEASE_TARGETS,
    ]);
    for (const artifact of manifest.artifacts) {
      expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    // `sha256sum -c` reads one line per artifact.
    expect(renderChecksums(manifest).trim().split("\n")).toHaveLength(
      RELEASE_TARGETS.length,
    );
  });

  test("a build missing a target is refused rather than shipped", async () => {
    const dist = fakeDist();
    rmSync(join(dist, "bun-windows-x64"), { recursive: true });
    await expect(buildManifest({ version: "v1.2.3", dist })).rejects.toThrow(
      "bun-windows-x64",
    );
  });

  test("a target holding an extra file is ambiguous and refused", async () => {
    // The workflow uploads `dist/*/*.gz`; a stray file in a target folder would ship
    // without appearing in the manifest, so the build refuses to guess.
    const dist = fakeDist();
    writeFileSync(join(dist, "bun-linux-x64", "stray.gz"), "extra");
    await expect(buildManifest({ version: "v1.2.3", dist })).rejects.toThrow(
      "bun-linux-x64",
    );
  });
});

describe("release signatures", () => {
  test("a release signed by the pinned key verifies", async () => {
    const { privateKey, publicKey } = await newKeys();
    const manifest = await buildManifest({
      version: "v1.2.3",
      dist: fakeDist(),
      now: 1,
    });
    const signed = await signRelease(privateKey, manifest, publicKey);
    expect(await verifyRelease(signed, publicKey)).toEqual({
      ok: true,
      manifest,
    });
  });

  test("a manifest edited after signing is refused", async () => {
    const { privateKey, publicKey } = await newKeys();
    const manifest = await buildManifest({
      version: "v1.2.3",
      dist: fakeDist(),
      now: 1,
    });
    const signed = await signRelease(privateKey, manifest, publicKey);
    const tampered = {
      ...signed,
      manifest: {
        ...manifest,
        artifacts: manifest.artifacts.map((a, i) =>
          i === 0 ? { ...a, sha256: "0".repeat(64) } : a,
        ),
      },
    };
    expect((await verifyRelease(tampered, publicKey)).ok).toBe(false);
  });

  test("a signed release without its format marker is refused", async () => {
    // The `format` field separates a release envelope from other signed JSON; a
    // signature over a manifest is not by itself a release.
    const { privateKey, publicKey } = await newKeys();
    const manifest = await buildManifest({
      version: "v1.2.3",
      dist: fakeDist(),
      now: 1,
    });
    const signed = await signRelease(privateKey, manifest, publicKey);
    const rest = {
      keyId: signed.keyId,
      signature: signed.signature,
      manifest: signed.manifest,
    };
    expect((await verifyRelease(rest, publicKey)).ok).toBe(false);
  });

  test("a release signed by another key is refused", async () => {
    const signer = await newKeys();
    const other = await newKeys();
    const manifest = await buildManifest({
      version: "v1.2.3",
      dist: fakeDist(),
      now: 1,
    });
    const signed = await signRelease(
      signer.privateKey,
      manifest,
      signer.publicKey,
    );
    const result = await verifyRelease(signed, other.publicKey);
    expect(result.ok).toBe(false);
  });

  test("a manifest naming a path, not a filename, is refused", async () => {
    const { privateKey, publicKey } = await newKeys();
    const manifest = await buildManifest({
      version: "v1.2.3",
      dist: fakeDist(),
      now: 1,
    });
    const evil: ReleaseManifest = {
      ...manifest,
      artifacts: manifest.artifacts.map((a, i) =>
        i === 0 ? { ...a, filename: "../../etc/passwd" } : a,
      ),
    };
    const signed = await signRelease(privateKey, evil, publicKey);
    expect((await verifyRelease(signed, publicKey)).ok).toBe(false);
  });
});

describe("artifact checksums", () => {
  test("hashing a file on disk matches hashing its bytes", async () => {
    // `buildManifest` and `verifyArtifacts` stream the file (~90 MB per binary, S-03) rather
    // than loading it whole; this pins the streamed hash to the byte-array one.
    const dir = mkdtempSync(join(tmpdir(), "boky-hash-"));
    dirs.push(dir);
    const file = join(dir, "artifact");
    const bytes = new TextEncoder().encode("a release artifact");
    writeFileSync(file, bytes);
    expect(await fileSha256(file)).toBe(sha256Hex(bytes));
  });

  test("a binary that changed after signing is refused, and no hash is echoed", async () => {
    const dist = fakeDist();
    const manifest = await buildManifest({ version: "v1.2.3", dist, now: 1 });
    expect((await verifyArtifacts(manifest, dist)).ok).toBe(true);

    const target = "bun-linux-x64";
    writeFileSync(join(dist, target, `bokybot-node-${target}.gz`), "evil");
    const result = await verifyArtifacts(manifest, dist);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain(target);
      // A checksum may be public, but error messages name rules, never values.
      expect(result.error).not.toContain(manifest.artifacts[0]?.sha256 ?? "x");
    }
  });

  test("an extra file beside a signed artifact is refused, not ignored", async () => {
    // A target folder must hold exactly the file the manifest names. A file the manifest
    // does not cover rides along unsigned otherwise, so verification fails closed.
    const dist = fakeDist();
    const manifest = await buildManifest({ version: "v1.2.3", dist, now: 1 });
    writeFileSync(join(dist, "bun-linux-x64", "smuggled.gz"), "extra");
    const result = await verifyArtifacts(manifest, dist);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("bun-linux-x64");
  });
});

// ── The workflow that runs the above ────────────────────────────────────────────

const workflow = readFileSync(
  join(import.meta.dir, "..", "..", ".github", "workflows", "release.yml"),
  "utf8",
);

describe("the release workflow", () => {
  test("builds the node for exactly the release targets, no more and no less", () => {
    // `RELEASE_TARGETS` is duplicated in the workflow matrix: Actions cannot import the TS
    // constant. This parity check is what keeps the two lists from drifting.
    const parsed = Bun.YAML.parse(workflow) as {
      jobs: { node: { strategy: { matrix: { target: string[] } } } };
    };
    expect(parsed.jobs.node.strategy.matrix.target).toEqual([
      ...RELEASE_TARGETS,
    ]);
  });

  // The compile step runs for real with a stub `bun` that writes a binary where `--outfile`
  // says (plus `.exe` on Windows, like Bun). Needs bash and gzip, so it skips without them.
  test.skipIf(!Bun.which("bash") || !Bun.which("gzip"))(
    "leaves exactly the one file per target the manifest accepts",
    async () => {
      const parsed = Bun.YAML.parse(workflow) as {
        jobs: { node: { steps: { name?: string; run?: string }[] } };
      };
      const step = parsed.jobs.node.steps.find(
        (s) => s.name === "Compile the node",
      );
      const root = mkdtempSync(join(tmpdir(), "boky-release-step-"));
      dirs.push(root);
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "bun"),
        [
          "#!/usr/bin/env bash",
          'for a in "$@"; do case "$a" in',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: bash, not JS
          "  --outfile=*) out=${a#--outfile=} ;;",
          "  --target=bun-windows-*) exe=.exe ;;",
          "esac; done",
          'printf binary > "$out$exe"',
        ].join("\n"),
        { mode: 0o755 },
      );
      for (const target of RELEASE_TARGETS) {
        const script = (step?.run ?? "").replaceAll(
          // biome-ignore lint/suspicious/noTemplateCurlyInString: an Actions expression
          "${{ matrix.target }}",
          target,
        );
        const run = Bun.spawnSync(["bash", "-c", script], {
          cwd: root,
          env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
        });
        expect(run.exitCode).toBe(0);
      }
      const manifest = await buildManifest({
        version: "v1.2.3",
        dist: join(root, "dist"),
        now: 1,
      });
      expect(manifest.artifacts.map((a) => a.filename)).toEqual(
        RELEASE_TARGETS.map((t) => `bokybot-node-${t}.gz`),
      );
    },
  );

  test("pushes a multi-arch Hub image to GHCR", () => {
    expect(workflow).toContain("ghcr.io");
    expect(workflow).toContain("linux/amd64,linux/arm64");
    expect(workflow).toContain("--file deploy/Dockerfile");
  });

  test("compiles the node with the --root and entrypoints S-03 verifies", () => {
    // The release build must use the exact form the real CI probe validates: both entrypoints
    // plus `--root packages/node/src/files`. A different root embeds the grep worker where it
    // cannot be loaded (oven-sh/bun#29124, spikes/S-03/FINDINGS.md). The stub-bun test above
    // cannot catch that -- it never resolves modules -- so pin release.yml to the command
    // ci.yml exercises with the real `grep-probe`.
    const ci = readFileSync(
      join(import.meta.dir, "..", "..", ".github", "workflows", "ci.yml"),
      "utf8",
    );
    const entrypoints =
      "packages/node/src/cli.ts packages/node/src/files/grep-worker.ts";
    for (const wf of [workflow, ci]) {
      expect(wf).toMatch(/--root\s+packages\/node\/src\/files\b/);
      expect(wf).toContain(entrypoints);
    }
    // ...and CI runs the probe that proves the worker is actually loadable.
    expect(ci).toContain("packages/node/src/files/grep-probe.ts");
  });

  test("really compiles with release.yml's --root, and the worker loads", () => {
    // The stub-`bun` test above writes a file where `--outfile` says but never resolves an
    // import, so on its own it cannot catch a bad `--root` -- the reviewer's point. This runs
    // the real compiler against the probe in packages/node/src/files with the exact `--root`
    // release.yml uses, then executes the result: a root that strands the grep worker answers
    // `grep_unavailable` and fails here. About a second and ~90 MB of temp disk (S-03), deleted
    // after.
    const root = workflow.match(/--root\s+(\S+)/)?.[1] ?? "";
    expect(root).toBe("packages/node/src/files");
    const dir = mkdtempSync(join(tmpdir(), "boky-release-compile-"));
    dirs.push(dir);
    const outfile = join(
      dir,
      `grep-probe${process.platform === "win32" ? ".exe" : ""}`,
    );
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "--root",
        root,
        `--outfile=${outfile}`,
        "packages/node/src/files/grep-probe.ts",
        "packages/node/src/files/grep-worker.ts",
      ],
      { cwd: join(import.meta.dir, "..", "..") },
    );
    expect(build.exitCode).toBe(0);
    const run = Bun.spawnSync([outfile]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toContain("searched and found the needle");
  }, 120_000);

  test("really compiles the cli.ts entrypoint with release.yml's --root, and it runs", () => {
    // The reviewer's nit, taken literally: neither the stub-`bun` test nor the probes above
    // build the *actual* node entrypoint, so a `--root` that mis-resolved cli.ts's own import
    // graph (`./files/handlers.ts` and so on) could still slip through. This builds exactly
    // the entrypoints release.yml names, with its `--root`, on the host, and runs the result:
    // a root that broke cli.ts's imports fails the build or `--version` here.
    const root = workflow.match(/--root\s+(\S+)/)?.[1] ?? "";
    expect(workflow).toContain("packages/node/src/cli.ts");
    const dir = mkdtempSync(join(tmpdir(), "boky-release-cli-"));
    dirs.push(dir);
    const outfile = join(
      dir,
      `bokybot-node${process.platform === "win32" ? ".exe" : ""}`,
    );
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "--root",
        root,
        `--outfile=${outfile}`,
        "packages/node/src/cli.ts",
        "packages/node/src/files/grep-worker.ts",
      ],
      { cwd: join(import.meta.dir, "..", "..") },
    );
    expect(build.exitCode).toBe(0);
    const run = Bun.spawnSync([outfile, "--version"]);
    expect(run.exitCode).toBe(0);
    // `cli.ts` never imports the worker, so a build that dropped the second entrypoint would
    // still start and print a version. The probe test above proves the same `--root` can
    // *load* the worker; this proves the release command actually embeds it in the binary the
    // release ships (the reviewer's "at minimum verify the worker is embedded").
    const binary = readFileSync(outfile);
    expect(
      binary.indexOf(Buffer.from("the search failed unexpectedly")),
    ).toBeGreaterThan(-1);
  }, 120_000);

  test("refuses an image build whose manifest digest is missing", () => {
    // `imagetools inspect --format '{{json .Manifest.Digest}}'` must yield `sha256:<64hex>`.
    // The `json` function is load-bearing: on several buildx versions a plain template is
    // ignored and the whole manifest list renders instead (docker/buildx#1175). The job checks
    // the digest before it is ever signed, so a wrong template fails the release rather than
    // writing a bogus `--image` into the manifest. `.Manifest` is buildx's "manifest or
    // manifest list" (util/imagetools/printers.go), so `.Manifest.Digest` is the top-level
    // digest for a multi-arch push -- there is no bare `.Digest` field.
    expect(workflow).toContain("{{json .Manifest.Digest}}");
    expect(workflow).toMatch(/sha256:\[0-9a-f\]\{64\}/);
  });

  // The image job's guard cannot be exercised against a real registry here, so drive its run
  // script with a stub `docker`: the digest is written to `$GITHUB_OUTPUT` only when it looks
  // like a manifest digest, and the job fails closed otherwise (the buildx#1175 trap returns
  // the whole manifest, not a digest).
  test.skipIf(!Bun.which("bash"))(
    "the image job signs only a well-formed manifest digest, or fails closed",
    () => {
      const parsed = Bun.YAML.parse(workflow) as {
        jobs: { image: { steps: { name?: string; run?: string }[] } };
      };
      const step = parsed.jobs.image.steps.find(
        (s) => s.name === "Build and push for linux/amd64 and linux/arm64",
      );
      const script = step?.run ?? "";
      expect(script).not.toBe("");

      const runWith = (digest: string): { status: number; output: string } => {
        const root = mkdtempSync(join(tmpdir(), "boky-image-"));
        dirs.push(root);
        const bin = join(root, "bin");
        mkdirSync(bin);
        writeFileSync(
          join(bin, "docker"),
          [
            "#!/usr/bin/env bash",
            'if [ "$1 $2" = "buildx imagetools" ]; then printf "%s" "$STUB_DIGEST"; fi',
            "exit 0",
          ].join("\n"),
          { mode: 0o755 },
        );
        const outfile = join(root, "github_output");
        writeFileSync(outfile, "");
        const result = Bun.spawnSync(["bash", "-c", script], {
          cwd: root,
          env: {
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            GITHUB_REPOSITORY: "bokyapps/bokybot",
            VERSION: "v1.2.3",
            GITHUB_OUTPUT: outfile,
            STUB_DIGEST: digest,
          },
        });
        return {
          status: result.exitCode ?? 1,
          output: readFileSync(outfile, "utf8"),
        };
      };

      const good = `sha256:${"a".repeat(64)}`;
      const ok = runWith(good);
      expect(ok.status).toBe(0);
      expect(ok.output).toContain(`digest=${good}`);

      // What the buggy template emits: the manifest list rendered as text, not a digest.
      const bad = runWith(
        "Name: ghcr.io/bokyapps/bokybot:v1.2.3\nDigest: nope",
      );
      expect(bad.status).not.toBe(0);
      expect(bad.output).not.toContain("digest=");
    },
  );

  test("no job can reach a signing key, and the release it publishes is only a draft", () => {
    // T9.03 and G6 (2026-10-20): the key lives in the owner's vault and signs on his machine,
    // so the workflow names no signing key, no secret but its own token, and no environment.
    // Parse the YAML rather than string-splitting it, so a formatting change cannot make
    // this test pass over the wrong fragment.
    const parsed = Bun.YAML.parse(workflow) as {
      jobs?: Record<string, { environment?: unknown }>;
    };
    const jobs = parsed.jobs ?? {};
    expect(Object.keys(jobs).length).toBeGreaterThan(0);
    for (const job of Object.values(jobs)) {
      const text = JSON.stringify(job);
      expect(text).not.toContain("BOKY_RELEASE_SIGNING_KEY");
      expect(job.environment).toBeUndefined();
      const secrets = [...text.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map(
        (m) => m[1],
      );
      for (const name of secrets) expect(name).toBe("GITHUB_TOKEN");
    }
    const create = workflow.match(/gh release create[^\n]*/)?.[0] ?? "";
    expect(create).toContain("--draft");
    // Comments may describe the local step; the jobs themselves never produce a signature.
    expect(JSON.stringify(jobs)).not.toContain("SIGNED-RELEASE.json");
  });

  test("leaves no git credentials on disk after a checkout", () => {
    const parsed = Bun.YAML.parse(workflow) as {
      jobs?: Record<
        string,
        { steps?: { uses?: string; with?: Record<string, unknown> }[] }
      >;
    };
    const checkouts = Object.values(parsed.jobs ?? {})
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const step of checkouts) {
      expect(step.with?.["persist-credentials"]).toBe(false);
    }
  });

  test("pins every action to a commit SHA (SEC-02)", () => {
    const uses = [...workflow.matchAll(/uses:\s*(\S+)/g)].map(
      (m) => m[1] ?? "",
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/@[0-9a-f]{40}$/);
  });

  test("grants read-only permissions unless a job needs more", () => {
    const parsed = Bun.YAML.parse(workflow) as {
      permissions?: Record<string, string>;
      jobs?: Record<string, { permissions?: Record<string, string> }>;
    };
    expect(parsed.permissions?.contents).toBe("read");
    expect(parsed.jobs?.image?.permissions?.packages).toBe("write");
    expect(parsed.jobs?.release?.permissions?.contents).toBe("write");
  });

  test("builds desktop installers for Linux, Windows, and macOS plus the FOSS-guarded Android APK", () => {
    const parsed = Bun.YAML.parse(workflow) as {
      jobs?: {
        desktop?: {
          strategy?: {
            matrix?: { include?: { label: string; bundles: string }[] };
          };
        };
        android?: { steps?: { run?: string }[] };
        release?: { needs?: string[] };
      };
    };
    const desktopTargets =
      parsed.jobs?.desktop?.strategy?.matrix?.include ?? [];
    expect(desktopTargets.map((t) => `${t.label}:${t.bundles}`)).toEqual([
      "linux-x64:deb,appimage",
      "windows-x64:nsis,msi",
      "macos-arm64:dmg",
      "macos-x64:dmg",
    ]);
    const androidSteps = (parsed.jobs?.android?.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    expect(androidSteps).toContain("guardFoss");
    expect(androidSteps).toContain("assembleRelease");
    expect(androidSteps).toContain("apksigner");
    expect(parsed.jobs?.release?.needs).toEqual([
      "image",
      "node",
      "desktop",
      "android",
    ]);
  });
});

describe("the pinned release key", () => {
  test("a generated key signs a release that verifies against its own public half", async () => {
    const key = await generateReleaseKey();
    const privateKey = await importSigningKey(key.privateKey);
    expect(privateKey).not.toBeNull();
    const dist = fakeDist();
    const manifest = await buildManifest({ version: "v1.0.0", dist, now: 1 });
    const result = await signPinned(
      privateKey as CryptoKey,
      manifest,
      key.publicKey,
      dist,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(await verifyRelease(result.signed, key.publicKey)).toEqual({
        ok: true,
        manifest,
      });
    }
  });

  test("a vault key that isn't the pinned one signs nothing, and names neither key", async () => {
    const pinned = await generateReleaseKey();
    const other = await generateReleaseKey();
    const manifest = await buildManifest({
      version: "v1.0.0",
      dist: fakeDist(),
      now: 1,
    });
    const result = await signPinned(
      (await importSigningKey(other.privateKey)) as CryptoKey,
      manifest,
      pinned.publicKey,
    );
    expect(result).toEqual({
      ok: false,
      error: "release: the signing key is not the pinned release key",
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(pinned.publicKey);
    expect(text).not.toContain(other.privateKey.slice(0, 16));
  });

  test("an artifact changed since the manifest was built stops the signing", async () => {
    const key = await generateReleaseKey();
    const dist = fakeDist();
    const manifest = await buildManifest({ version: "v1.0.0", dist, now: 1 });
    const target = RELEASE_TARGETS[0];
    writeFileSync(join(dist, target, `bokybot-node-${target}.gz`), "swapped");
    const result = await signPinned(
      (await importSigningKey(key.privateKey)) as CryptoKey,
      manifest,
      key.publicKey,
      dist,
    );
    expect(result.ok).toBe(false);
  });

  test("a downloaded release in one flat folder verifies, and an unnamed .gz beside it is refused", async () => {
    const dist = fakeDist();
    const manifest = await buildManifest({ version: "v1.0.0", dist, now: 1 });
    const flat = mkdtempSync(join(tmpdir(), "boky-release-flat-"));
    dirs.push(flat);
    for (const a of manifest.artifacts) {
      writeFileSync(
        join(flat, a.filename),
        readFileSync(join(dist, a.target, a.filename)),
      );
    }
    writeFileSync(join(flat, "SHA256SUMS"), renderChecksums(manifest));
    expect(await verifyArtifacts(manifest, flat, { flat: true })).toEqual({
      ok: true,
      manifest,
    });
    writeFileSync(join(flat, "bokybot-node-extra.gz"), "smuggled");
    expect((await verifyArtifacts(manifest, flat, { flat: true })).ok).toBe(
      false,
    );
  });

  test("the installer archive (D-10b) is signed by hash, checked in both layouts, and can't be swapped", async () => {
    const dist = fakeDist();
    const archive = join(dist, "bokybot-v1.0.0.tar.gz");
    writeFileSync(archive, "the tagged source");
    const manifest = await buildManifest({
      version: "v1.0.0",
      dist,
      installer: archive,
      now: 1,
    });
    expect(manifest.installer?.filename).toBe("bokybot-v1.0.0.tar.gz");
    expect(renderChecksums(manifest)).toContain("  bokybot-v1.0.0.tar.gz\n");
    expect(parseManifest(manifest)).toEqual(manifest);
    expect(await verifyArtifacts(manifest, dist)).toEqual({
      ok: true,
      manifest,
    });
    // A `.tar.gz` the manifest names is no smuggled `.gz` in a flat download.
    const flat = mkdtempSync(join(tmpdir(), "boky-release-flat-"));
    dirs.push(flat);
    for (const a of manifest.artifacts) {
      writeFileSync(
        join(flat, a.filename),
        readFileSync(join(dist, a.target, a.filename)),
      );
    }
    writeFileSync(join(flat, "bokybot-v1.0.0.tar.gz"), "the tagged source");
    expect((await verifyArtifacts(manifest, flat, { flat: true })).ok).toBe(
      true,
    );
    writeFileSync(join(flat, "bokybot-v1.0.0.tar.gz"), "a swapped source");
    expect(await verifyArtifacts(manifest, flat, { flat: true })).toEqual({
      ok: false,
      error: "release: the installer archive does not match its checksum",
    });
    for (const filename of ["../x.tar.gz", "a/b.tar.gz", ""]) {
      expect(
        parseManifest({
          ...manifest,
          installer: { ...manifest.installer, filename },
        }),
      ).toBeNull();
    }
  });

  test("a missing, empty or malformed pin file pins nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-release-pin-"));
    dirs.push(dir);
    expect(await readPinnedKey(join(dir, "absent.pub"))).toBeNull();
    writeFileSync(join(dir, "empty.pub"), "");
    expect(await readPinnedKey(join(dir, "empty.pub"))).toBeNull();
    writeFileSync(join(dir, "bad.pub"), "not a key\n");
    expect(await readPinnedKey(join(dir, "bad.pub"))).toBeNull();
    const key = await generateReleaseKey();
    writeFileSync(join(dir, "good.pub"), `${key.publicKey}\n`);
    expect(await readPinnedKey(join(dir, "good.pub"))).toBe(key.publicKey);
  });

  test("a signing key that doesn't parse is refused, not half-imported", async () => {
    expect(await importSigningKey("not base64url!")).toBeNull();
    expect(await importSigningKey("AAAA")).toBeNull();
  });

  test("keygen writes the private key owner-only and never overwrites a key", () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-release-keygen-"));
    dirs.push(dir);
    const privateOut = join(dir, "release.key");
    const publicOut = join(dir, "release-key.pub");
    const run = () =>
      Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "..", "..", "scripts", "release.ts"),
          "keygen",
          "--private-out",
          privateOut,
          "--public-out",
          publicOut,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
    const first = run();
    expect(first.exitCode).toBe(0);
    expect(statSync(privateOut).mode & 0o777).toBe(0o600);
    const privateKey = readFileSync(privateOut, "utf8").trim();
    // The private half goes to its file, never to the terminal.
    expect(first.stdout.toString()).not.toContain(privateKey);
    const second = run();
    expect(second.exitCode).not.toBe(0);
    expect(readFileSync(privateOut, "utf8").trim()).toBe(privateKey);
  });
});

describe("the release manifest's shape", () => {
  test("a manifest with no artifacts is refused", async () => {
    const manifest = await buildManifest({
      version: "v1.0.0",
      dist: fakeDist(),
      now: 1,
    });
    expect(parseManifest(manifest)).not.toBeNull();
    expect(parseManifest({ ...manifest, artifacts: [] })).toBeNull();
  });

  test("accepts 4-part vx.y.z.a versions and rejects malformed segment counts", async () => {
    const dist = fakeDist();
    const manifest = await buildManifest({
      version: "v0.9.0.1",
      dist,
      now: 1,
    });
    expect(manifest.version).toBe("v0.9.0.1");
    expect(parseManifest(manifest)?.version).toBe("v0.9.0.1");
    const { privateKey, publicKey } = await newKeys();
    const signed = await signRelease(privateKey, manifest, publicKey);
    expect(await verifyRelease(signed, publicKey)).toEqual({
      ok: true,
      manifest,
    });

    for (const bad of ["v0.9", "v0.9.0.1.2", "v0.9.0.", "v0.9.0.1-"]) {
      await expect(buildManifest({ version: bad, dist })).rejects.toThrow();
      expect(parseManifest({ ...manifest, version: bad })).toBeNull();
    }
  });

  test("maps 4-part and 3-part versions cleanly into Tauri 2 release config", () => {
    expect(buildTauriReleaseConfig("v0.9.0.1")).toEqual({
      version: "0.9.0+1",
      bundle: {
        createUpdaterArtifacts: false,
        windows: { wix: { version: "0.9.0.1" } },
      },
    });
    expect(buildTauriReleaseConfig("v0.9.1.0")).toEqual({
      version: "0.9.1",
      bundle: {
        createUpdaterArtifacts: false,
        windows: { wix: { version: "0.9.1.0" } },
      },
    });
    expect(buildTauriReleaseConfig("v0.8.2")).toEqual({
      version: "0.8.2",
      bundle: {
        createUpdaterArtifacts: false,
      },
    });
    expect(buildTauriReleaseConfig("v0.9.0.2-rc.1")).toEqual({
      version: "0.9.0-rc.1+2",
      bundle: {
        createUpdaterArtifacts: false,
      },
    });
    expect(() => buildTauriReleaseConfig("v0.9.0.1.2")).toThrow();
  });
});
