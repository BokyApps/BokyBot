import { RuntimeVersion } from "@bokybot/protocol";
import { z } from "zod";

export const CLAUDE_PACKAGE = "@anthropic-ai/claude-code";
export const CODEX_ASSETS = {
  "linux-x64": "codex-x86_64-unknown-linux-musl",
  "linux-arm64": "codex-aarch64-unknown-linux-musl",
} as const;
export type RuntimePlatform = keyof typeof CODEX_ASSETS;
/**
 * OB-B3: from 0.164 Codex runs its tool router through `codex-code-mode-host`, found beside
 * its own binary and shipped as a separate release asset. Without it every tool call, the
 * Hub's MCP tools included, fails with "failed to spawn code-mode host".
 */
export const CODEX_CODE_MODE_HOST = {
  "linux-x64": "codex-code-mode-host-x86_64-unknown-linux-musl",
  "linux-arm64": "codex-code-mode-host-aarch64-unknown-linux-musl",
} as const;
/** The name it must have beside `codex`. */
export const CODE_MODE_HOST_FILE = "codex-code-mode-host";
/**
 * DF-54: from 2.1.248 the main package's `bin/claude.exe` is a stub; the binary is the
 * platform package's `claude`, one per os, cpu and libc.
 */
export const CLAUDE_NATIVE = [
  "linux-x64",
  "linux-arm64",
  "linux-x64-musl",
  "linux-arm64-musl",
] as const;
export type ClaudeNative = (typeof CLAUDE_NATIVE)[number];
const Integrity = z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/);
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Sha512Hex = z.string().regex(/^[a-f0-9]{128}$/);
const Asset = z.object({ sha256: Digest });
const CodexAsset = z.object({ sha256: Digest, codeModeHost: Asset });
const AntigravityAsset = z.object({ sha512: Sha512Hex });

/** Google's official Antigravity CLI release manifest base (matches T3 Code). */
export const ANTIGRAVITY_MANIFEST_BASE =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

export const GROK_ASSETS = {
  "linux-x64": "x86_64",
  "linux-arm64": "aarch64",
} as const;
export const OPENCODE_ASSETS: Record<ClaudeNative, string> = {
  "linux-x64": "opencode-linux-x64",
  "linux-arm64": "opencode-linux-arm64",
  "linux-x64-musl": "opencode-linux-x64-musl",
  "linux-arm64-musl": "opencode-linux-arm64-musl",
};

/** Maps BokyBot's Linux native target key to Google's manifest target and archive path. */
export const ANTIGRAVITY_TARGETS: Record<
  ClaudeNative,
  { manifest: string; folder: string; archive: string }
> = {
  "linux-x64": {
    manifest: "linux_amd64",
    folder: "linux-x64",
    archive: "cli_linux_x64.tar.gz",
  },
  "linux-arm64": {
    manifest: "linux_arm64",
    folder: "linux-arm",
    archive: "cli_linux_arm64.tar.gz",
  },
  "linux-x64-musl": {
    manifest: "linux_amd64_musl",
    folder: "linux-x64-musl",
    archive: "cli_linux_x64_musl.tar.gz",
  },
  "linux-arm64-musl": {
    manifest: "linux_arm64_musl",
    folder: "linux-arm-musl",
    archive: "cli_linux_arm64_musl.tar.gz",
  },
};

export const RuntimeLock = z.object({
  "claude-code": z.object({
    version: RuntimeVersion,
    package: z.literal(CLAUDE_PACKAGE),
    integrity: Integrity,
    native: z.object({
      "linux-x64": Integrity,
      "linux-arm64": Integrity,
      "linux-x64-musl": Integrity,
      "linux-arm64-musl": Integrity,
    }),
  }),
  codex: z.object({
    version: RuntimeVersion,
    assets: z.object({ "linux-x64": CodexAsset, "linux-arm64": CodexAsset }),
  }),
  antigravity: z.object({
    version: RuntimeVersion,
    build: z.string().regex(/^\d+$/),
    assets: z.object({
      "linux-x64": AntigravityAsset,
      "linux-arm64": AntigravityAsset,
      "linux-x64-musl": AntigravityAsset,
      "linux-arm64-musl": AntigravityAsset,
    }),
  }),
  grok: z.object({
    version: RuntimeVersion,
    assets: z.object({ "linux-x64": Asset, "linux-arm64": Asset }),
  }),
  opencode: z.object({
    version: RuntimeVersion,
    assets: z.object({
      "linux-x64": Asset,
      "linux-arm64": Asset,
      "linux-x64-musl": Asset,
      "linux-arm64-musl": Asset,
    }),
  }),
});
export type RuntimeLock = z.infer<typeof RuntimeLock>;
export function parseRuntimeLock(value: unknown): RuntimeLock {
  const result = RuntimeLock.safeParse(value);
  if (!result.success) throw new Error("Invalid runtime lock");
  return result.data;
}
export interface RuntimeArtifact {
  /** What errors call it: `Claude Code`, `Codex`, `Antigravity`, or the platform package (`claude-code-linux-x64`). */
  name: string;
  version: string;
  url: string;
  integrity: string;
  /**
   * Downloaded and checked with the main one: Claude Code's platform package (DF-54), or
   * Codex's code-mode host (OB-B3).
   */
  native?: RuntimeArtifact;
}
export function npmArtifact(
  version: string,
  integrity: string,
  native?: { platform: ClaudeNative; integrity: string },
): RuntimeArtifact {
  return {
    name: "Claude Code",
    version: RuntimeVersion.parse(version),
    url: `https://registry.npmjs.org/${CLAUDE_PACKAGE}/-/claude-code-${version}.tgz`,
    integrity: Integrity.parse(integrity),
    ...(native
      ? {
          native: claudeNativeArtifact(
            version,
            native.platform,
            native.integrity,
          ),
        }
      : {}),
  };
}
export function claudeNativeArtifact(
  version: string,
  platform: ClaudeNative,
  integrity: string,
): RuntimeArtifact {
  return {
    name: `claude-code-${platform}`,
    version: RuntimeVersion.parse(version),
    url: `https://registry.npmjs.org/${CLAUDE_PACKAGE}-${platform}/-/claude-code-${platform}-${version}.tgz`,
    integrity: Integrity.parse(integrity),
  };
}
export function codexArtifact(
  version: string,
  platform: RuntimePlatform,
  sha256: string,
  /** OB-B3: the code-mode host's sha256, for a version that ships one. */
  codeModeHost?: string,
): RuntimeArtifact {
  const release = `https://github.com/openai/codex/releases/download/rust-v${version}`;
  return {
    name: "Codex",
    version: RuntimeVersion.parse(version),
    url: `${release}/${CODEX_ASSETS[platform]}.tar.gz`,
    integrity: `sha256:${Digest.parse(sha256)}`,
    ...(codeModeHost
      ? {
          native: {
            name: CODE_MODE_HOST_FILE,
            version: RuntimeVersion.parse(version),
            url: `${release}/${CODEX_CODE_MODE_HOST[platform]}.tar.gz`,
            integrity: `sha256:${Digest.parse(codeModeHost)}`,
          },
        }
      : {}),
  };
}

export function antigravityArtifact(
  version: string,
  build: string,
  platform: ClaudeNative,
  sha512: string,
): RuntimeArtifact {
  const v = RuntimeVersion.parse(version);
  const b = z.string().regex(/^\d+$/).parse(build);
  const target = ANTIGRAVITY_TARGETS[platform];
  return {
    name: "Antigravity",
    version: v,
    url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${v}-${b}/${target.folder}/${target.archive}`,
    integrity: `sha512:${Sha512Hex.parse(sha512.toLowerCase())}`,
  };
}

export function grokArtifact(
  version: string,
  platform: RuntimePlatform,
  sha256: string,
): RuntimeArtifact {
  const v = RuntimeVersion.parse(version);
  return {
    name: "Grok",
    version: v,
    url: `https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${v}-linux-${GROK_ASSETS[platform]}.gz`,
    integrity: `sha256:${Digest.parse(sha256)}`,
  };
}

export function opencodeArtifact(
  version: string,
  platform: ClaudeNative,
  sha256: string,
): RuntimeArtifact {
  const v = RuntimeVersion.parse(version);
  return {
    name: "OpenCode",
    version: v,
    url: `https://github.com/anomalyco/opencode/releases/download/v${v}/${OPENCODE_ASSETS[platform]}.tar.gz`,
    integrity: `sha256:${Digest.parse(sha256)}`,
  };
}

/** Validates Google's Antigravity CLI release manifest against the expected GCS URL shape. */
export function parseAntigravityManifest(
  value: unknown,
  platform: ClaudeNative,
): RuntimeArtifact | null {
  const parsed = z
    .object({
      version: RuntimeVersion,
      url: z.string(),
      sha512: z.string().regex(/^[a-fA-F0-9]{128}$/),
    })
    .safeParse(value);
  if (!parsed.success) return null;
  const { version, url, sha512 } = parsed.data;
  const target = ANTIGRAVITY_TARGETS[platform];
  const prefix = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-`;
  if (!url.startsWith(prefix)) return null;
  const rest = url.slice(prefix.length);
  const match = /^(\d+)\/(.+)$/.exec(rest);
  if (!match?.[1] || match[2] !== `${target.folder}/${target.archive}`)
    return null;
  return antigravityArtifact(version, match[1], platform, sha512);
}
