import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  NODE_BINARY_TARGETS,
  NODE_RELEASE_FORMAT,
  NodeReleaseManifest,
} from "@bokybot/protocol";
import { buildNodeReleaseArtifacts, NODE_BUILD_SPECS } from "./node-release.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

describe("scripts/node-release.ts", () => {
  test("covers all 6 protocol node binary targets", () => {
    expect(NODE_BUILD_SPECS.map((s) => s.name)).toEqual(
      NODE_BINARY_TARGETS.map((t) => t.name),
    );
  });

  test("builds NODE-RELEASE.json, per-target .sha256 sidecars, and SHA256SUMS from flat .gz artifacts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-node-rel-"));
    dirs.push(dir);

    const payloads = new Map<string, { raw: Buffer; gz: Buffer }>();
    for (const spec of NODE_BUILD_SPECS) {
      const raw = Buffer.from(`binary-payload-for-${spec.name}`, "utf8");
      const gz = gzipSync(raw);
      payloads.set(spec.name, { raw, gz });
      writeFileSync(join(dir, `${spec.name}.gz`), gz);
    }

    const { manifest, checksums } = await buildNodeReleaseArtifacts({
      dir,
      tag: "node-edge",
      channel: "edge",
      version: "edge-1234567",
      commit: "1234567890abcdef1234567890abcdef12345678",
      publishedAt: "2026-12-23T00:00:00.000Z",
    });

    expect(manifest.format).toBe(NODE_RELEASE_FORMAT);
    expect(manifest.tag).toBe("node-edge");
    expect(manifest.channel).toBe("edge");
    expect(manifest.targets).toHaveLength(6);

    const onDisk = NodeReleaseManifest.parse(
      JSON.parse(readFileSync(join(dir, "NODE-RELEASE.json"), "utf8")),
    );
    expect(onDisk).toEqual(manifest);

    for (const target of manifest.targets) {
      const p = payloads.get(target.name);
      expect(p).toBeDefined();
      if (!p) continue;
      expect(target.asset).toBe(`${target.name}.gz`);
      expect(target.sha256).toBe(sha256(p.raw));
      expect(target.gzipSha256).toBe(sha256(p.gz));
      expect(target.size).toBe(p.raw.length);
      expect(target.gzipSize).toBe(p.gz.length);
      expect(readFileSync(join(dir, `${target.name}.sha256`), "utf8")).toBe(
        `${sha256(p.raw)}  bokybot-node\n`,
      );
      expect(checksums).toContain(`${sha256(p.gz)}  ${target.name}.gz\n`);
    }
    expect(checksums).toContain("NODE-RELEASE.json\n");
  });

  test("resolves nested release.yml artifact directories and copies canonical .gz names to outDir", async () => {
    const src = mkdtempSync(join(tmpdir(), "boky-node-src-"));
    const out = mkdtempSync(join(tmpdir(), "boky-node-out-"));
    dirs.push(src, out);

    for (const spec of NODE_BUILD_SPECS) {
      const sub = join(src, spec.releaseTarget);
      mkdirSync(sub, { recursive: true });
      writeFileSync(
        join(sub, `bokybot-node-${spec.releaseTarget}.gz`),
        gzipSync(Buffer.from(`release-${spec.name}`, "utf8")),
      );
    }

    const { manifest } = await buildNodeReleaseArtifacts({
      dir: src,
      outDir: out,
      tag: "v1.0.0",
      channel: "stable",
      version: "v1.0.0",
      commit: "abcdef1234567890abcdef1234567890abcdef12",
    });

    expect(manifest.targets).toHaveLength(6);
    for (const spec of NODE_BUILD_SPECS) {
      expect(
        readFileSync(join(out, `${spec.name}.sha256`), "utf8").trim(),
      ).toMatch(/^[0-9a-f]{64} {2}bokybot-node$/);
    }
  });

  test("fails closed when any target archive is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-node-missing-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "bokybot-node-linux-x64.gz"),
      gzipSync(Buffer.from("only-one")),
    );
    await expect(
      buildNodeReleaseArtifacts({
        dir,
        tag: "node-edge",
        channel: "edge",
        version: "edge-1234567",
        commit: "1234567",
      }),
    ).rejects.toThrow(/missing compiled archive/);
  });
});
