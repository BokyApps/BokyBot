// Antigravity CLI headless image-generation capability runner and adapter.
import { constants, type Dirent, readlinkSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { LIMITS } from "@bokybot/protocol";
import { attachmentMediaType } from "../attachments/store.ts";
import { accountDirs, checkedAccountHome } from "../runtimes/account-home.ts";
import {
  antigravityEnv,
  antigravitySupported,
} from "../runtimes/antigravity.ts";
import {
  antigravityManagedPath,
  antigravityProfileRoot,
  antigravitySignedIn,
} from "../runtimes/antigravity-paths.ts";
import { run } from "../runtimes/scan.ts";
import type { RuntimeInstall } from "../runtimes/types.ts";
import { CapabilitySourceError, checkMediaKind } from "./http.ts";
import {
  ANTIGRAVITY_MEDIA_MODEL,
  type AntigravityMedia,
  type AntigravityMediaRunInput,
  brainSourceAdapter,
  type CapabilitySourceAdapter,
} from "./sources.ts";

const MEDIA_TIMEOUT_MS = 180_000;
const MEDIA_PATH = /\.(?:png|jpe?g|webp|gif)$/i;
const TOKEN_SPLIT_RE = /[\s"'`<>()[\]{}]+/;
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;
const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DB_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
const QUOTA_ERROR_RE =
  /quota|rate[ _-]?limit|resource_exhausted|too many requests|\b429\b/i;
const AUTH_ERROR_RE =
  /unauthenticated|not signed in|sign in|login required|oauth|\b401\b/i;

export interface AntigravityMediaOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  detect(): Promise<RuntimeInstall>;
  run?: typeof run;
  timeoutMs?: number;
}

interface AntigravityPrintOutput {
  conversationId?: string;
  status?: string;
  answer: string;
  error?: string;
}

function tryJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function parseAntigravityPrintOutput(
  stdout: string,
): AntigravityPrintOutput | null {
  const whole = tryJson(stdout.trim());
  const candidates = whole
    ? [whole]
    : stdout
        .split("\n")
        .map((line) => tryJson(line.trim()))
        .filter((row): row is Record<string, unknown> => row !== null)
        .reverse();
  for (const row of candidates) {
    const conversationId =
      typeof row.conversation_id === "string" &&
      CONVERSATION_ID_RE.test(row.conversation_id)
        ? row.conversation_id
        : undefined;
    const status = typeof row.status === "string" ? row.status : undefined;
    const answer =
      typeof row.response === "string"
        ? row.response
        : typeof row.result === "string"
          ? row.result
          : typeof row.text === "string"
            ? row.text
            : "";
    const error =
      typeof row.error === "string"
        ? row.error
        : typeof row.message === "string"
          ? row.message
          : undefined;
    if (conversationId || status || answer.trim() !== "" || error) {
      return {
        ...(conversationId ? { conversationId } : {}),
        ...(status ? { status } : {}),
        answer,
        ...(error ? { error } : {}),
      };
    }
  }
  return null;
}

type MediaFound = { bytes: Uint8Array } | "too-large" | null;
const looksLikeMedia = (value: string) =>
  MEDIA_PATH.test(value) && !value.includes("://") && value.length <= 1024;
const inside = (path: string, root: string) =>
  path === root || path.startsWith(`${root}${sep}`);

async function locateMedia(
  roots: readonly string[],
  answer: string,
): Promise<MediaFound> {
  const realRoots = (
    await Promise.all(roots.map((r) => realpath(r).catch(() => null)))
  ).filter((r): r is string => r !== null);
  if (realRoots.length === 0) return null;
  for (const token of answer.split(TOKEN_SPLIT_RE)) {
    const candidate = token.replace(TRAILING_PUNCT_RE, "");
    if (!candidate || !looksLikeMedia(candidate)) continue;
    const paths = candidate.startsWith("/")
      ? [candidate]
      : realRoots.map((root) => join(root, candidate));
    for (const candidatePath of paths) {
      const found = await readMedia(candidatePath, realRoots);
      if (found) return found;
    }
  }
  const named: { path: string; mtimeMs: number }[] = [];
  for (const root of realRoots) await collect(root, 0, named);
  named.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let tooLarge = false;
  for (const file of named.slice(0, 64)) {
    const found = await readMedia(file.path, realRoots);
    if (found === "too-large") tooLarge = true;
    else if (found) return found;
  }
  return tooLarge ? "too-large" : null;
}

async function collect(
  dir: string,
  depth: number,
  into: { path: string; mtimeMs: number }[],
): Promise<void> {
  if (depth > 2 || into.length >= 64) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(
    () => [] as Dirent[],
  );
  for (const entry of entries.slice(0, 256)) {
    if (into.length >= 64) return;
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collect(fullPath, depth + 1, into);
      continue;
    }
    if (!entry.isFile() || !looksLikeMedia(entry.name)) continue;
    const st = await lstat(fullPath).catch(() => null);
    if (st?.isFile()) into.push({ path: fullPath, mtimeMs: st.mtimeMs });
  }
}

async function readMedia(
  filePath: string,
  roots: readonly string[],
): Promise<MediaFound> {
  try {
    const resolved = await realpath(filePath);
    if (!roots.some((r) => inside(resolved, r))) return null;
    const link = await lstat(resolved);
    if (!link.isFile() || link.isSymbolicLink() || link.size <= 0) return null;
    if (link.size > LIMITS.attachmentBytes) return "too-large";
    const handle = await open(
      resolved,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
    );
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.nlink !== 1 || st.size !== link.size) return null;
      try {
        if (
          !roots.some((r) =>
            inside(readlinkSync(`/proc/self/fd/${handle.fd}`), r),
          )
        )
          return null;
      } catch {
        /* Non-Linux fallback relies on realpath + lstat. */
      }
      const bytes = Buffer.alloc(st.size);
      let offset = 0;
      for (;;) {
        const { bytesRead } = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
        if (offset > st.size) return null;
      }
      return offset === st.size ? { bytes: new Uint8Array(bytes) } : null;
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    return null;
  }
}

async function cleanupConversationArtifacts(
  profileRoot: string,
  conversationId: string,
): Promise<void> {
  if (!CONVERSATION_ID_RE.test(conversationId)) return;
  const brainDir = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", conversationId],
    "directory",
  );
  if (brainDir) {
    await rm(brainDir.path, { recursive: true, force: true }).catch(() => {});
  }
  const convDir = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "conversations"],
    "directory",
  );
  if (convDir) {
    for (const suffix of DB_SUFFIXES) {
      const file = await antigravityManagedPath(
        profileRoot,
        ["antigravity-acp", "conversations", `${conversationId}.db${suffix}`],
        "file",
      );
      if (file) await rm(file.path, { force: true }).catch(() => {});
    }
  }
}

export function antigravityMediaRun(options: AntigravityMediaOptions) {
  return async (input: AntigravityMediaRunInput): Promise<AntigravityMedia> => {
    const install = await options.detect();
    if (!install.path || install.status === "missing") {
      throw new CapabilitySourceError(
        "capability_unavailable",
        "Antigravity is not installed on this Hub",
      );
    }
    if (!antigravitySupported(install.version)) {
      throw new CapabilitySourceError(
        "capability_unavailable",
        "this Antigravity version is too old; update it in Settings",
      );
    }
    if (input.accountId !== "default") {
      await checkedAccountHome(
        options.dataDir,
        "antigravity",
        input.accountId,
      ).catch(() => {
        throw new CapabilitySourceError(
          "capability_unavailable",
          "the selected Antigravity account is unavailable",
        );
      });
    }
    const { home } = accountDirs(
      options.dataDir,
      "antigravity",
      input.accountId,
    );
    const profileRoot = await antigravityProfileRoot(home);
    const acpDir = profileRoot
      ? await antigravityManagedPath(
          profileRoot,
          ["antigravity-acp"],
          "directory",
        )
      : undefined;
    if (!profileRoot || !acpDir || !(await antigravitySignedIn(profileRoot))) {
      throw new CapabilitySourceError(
        "capability_unavailable",
        "Antigravity is not signed in; sign in again",
      );
    }

    const runsRoot = join(options.dataDir, "capability-runs");
    await mkdir(runsRoot, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(join(runsRoot, "antigravity-image-"));
    let tmpHome: string | undefined;
    let runTmp: string | undefined;
    let conversationId: string | undefined;
    try {
      tmpHome = await mkdtemp(join(tmpdir(), "boky-agy-img-"));
      await chmod(tmpHome, 0o700);
      const geminiDir = join(tmpHome, ".gemini");
      await mkdir(geminiDir, { mode: 0o700 });
      await symlink(acpDir.path, join(geminiDir, "antigravity-cli"));

      const tmpRootPath = join(acpDir.path, "tmp");
      if ((await lstat(tmpRootPath).catch(() => undefined)) === undefined) {
        await mkdir(tmpRootPath, { mode: 0o700 });
      }
      const tmpRoot = await antigravityManagedPath(
        profileRoot,
        ["antigravity-acp", "tmp"],
        "directory",
      );
      if (tmpRoot) {
        runTmp = await mkdtemp(join(tmpRoot.path, "img-"));
        await chmod(runTmp, 0o700);
      }

      const timeoutMs = options.timeoutMs ?? MEDIA_TIMEOUT_MS;
      const printPrompt =
        "Generate one image from the description below using only the image-generator subagent.\n" +
        "Do not use any other tools, do not read or write project files, and do not run commands.\n" +
        "When the image is saved, reply with only the saved file's path and nothing else.\n\n" +
        input.prompt;
      const out = await (options.run ?? run)(
        [
          install.path,
          "--no-server",
          "--output-format",
          "json",
          "--sandbox",
          "--disable-slash-commands",
          "--dangerously-skip-permissions",
          "--print-timeout",
          `${Math.max(10, Math.ceil(timeoutMs / 1000))}s`,
          `--print=${printPrompt}`,
        ],
        antigravityEnv(tmpHome, options.env, {
          ...(runTmp ? { tempDir: runTmp } : {}),
        }),
        timeoutMs,
        { cwd, signal: input.signal },
      );

      if (!out) {
        throw input.signal.aborted
          ? new CapabilitySourceError(
              "cancelled",
              "The Antigravity image was cancelled.",
            )
          : new CapabilitySourceError(
              "timeout",
              "Antigravity did not finish the image in time.",
            );
      }

      const parsed = parseAntigravityPrintOutput(out.stdout);
      conversationId = parsed?.conversationId;
      const combinedText = `${parsed?.error ?? ""}\n${parsed?.answer ?? ""}\n${out.stdout}`;

      if (
        (out.code !== 0 ||
          (parsed?.status !== undefined && parsed.status !== "SUCCESS")) &&
        QUOTA_ERROR_RE.test(combinedText)
      ) {
        throw new CapabilitySourceError(
          "rate_limited",
          "Antigravity's image limit was reached; try again later.",
        );
      }
      if (
        (out.code !== 0 ||
          (parsed?.status !== undefined && parsed.status !== "SUCCESS")) &&
        AUTH_ERROR_RE.test(combinedText)
      ) {
        throw new CapabilitySourceError(
          "capability_unavailable",
          "Antigravity is not signed in; sign in again",
        );
      }
      if (
        out.code !== 0 ||
        (parsed?.status !== undefined && parsed.status !== "SUCCESS")
      ) {
        throw new CapabilitySourceError(
          "capability_failed",
          "Antigravity could not finish the image; try again or sign in to Antigravity again.",
        );
      }

      const roots = [cwd];
      if (conversationId) {
        const brainDir = await antigravityManagedPath(
          profileRoot,
          ["antigravity-acp", "brain", conversationId],
          "directory",
        );
        if (brainDir) roots.push(brainDir.path);
      }

      const found = await locateMedia(roots, parsed?.answer ?? "");
      if (found === "too-large") {
        throw new CapabilitySourceError(
          "capability_failed",
          "Antigravity's image was too large to store.",
        );
      }
      if (!found) {
        throw new CapabilitySourceError(
          "capability_failed",
          "Antigravity did not return an image.",
        );
      }
      const mediaType = attachmentMediaType(found.bytes);
      if (!mediaType?.startsWith("image/")) {
        throw new CapabilitySourceError(
          "capability_failed",
          "Antigravity's answer was not an image.",
        );
      }
      return { bytes: found.bytes, mediaType };
    } finally {
      if (conversationId) {
        await cleanupConversationArtifacts(profileRoot, conversationId);
      }
      if (runTmp) {
        await rm(runTmp, { recursive: true, force: true }).catch(() => {});
      }
      if (tmpHome) {
        await rm(tmpHome, { recursive: true, force: true }).catch(() => {});
      }
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  };
}

export function antigravityMediaAdapter(options: {
  slot: "image";
  run: (input: AntigravityMediaRunInput) => Promise<AntigravityMedia>;
  timeoutMs?: number;
}): CapabilitySourceAdapter {
  return brainSourceAdapter({
    slot: options.slot,
    model: ANTIGRAVITY_MEDIA_MODEL,
    timeoutMs: options.timeoutMs ?? 200_000,
    runtimeId: "antigravity",
    skipOnAbort: true,
    cancelMsg: "The Antigravity image was cancelled.",
    timeoutMsg: "The Antigravity image timed out.",
    failMsg: "the Antigravity image request failed",
    async execute(prompt, accountId, signal) {
      const media = await options.run({
        accountId,
        prompt,
        slot: options.slot,
        signal,
      });
      if (
        media.bytes.byteLength === 0 ||
        media.bytes.byteLength > LIMITS.attachmentBytes
      ) {
        throw new CapabilitySourceError(
          "capability_failed",
          "Antigravity's image could not be stored",
        );
      }
      if (
        !checkMediaKind(media.bytes, "image") ||
        !media.mediaType.startsWith("image/")
      ) {
        throw new CapabilitySourceError(
          "capability_failed",
          "Antigravity's answer was not an image",
        );
      }
      return {
        status: "ok",
        output: "Image generated.",
        truncated: false,
        media: { bytes: media.bytes, mediaType: media.mediaType },
      };
    },
  });
}
