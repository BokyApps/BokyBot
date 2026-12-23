import { createHash, randomUUID } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { ErrorCode, RpcError, type UserId } from "@bokybot/protocol";
import type { ResolvedModel } from "../agent/loop.ts";
import type { LlmMessage } from "../providers/types.ts";

export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_HASH_RE = /^sha256:[0-9a-f]{64}$/;
export const MAX_DIFF = 64 * 1024;
export const MAX_DIFF_LINES = 2000;

export type FileProblem =
  | "missing"
  | "symlink"
  | "not-a-file"
  | "too-large"
  | "unreadable";

export const PROBLEM_TEXT: Record<FileProblem, string> = {
  missing: "is missing",
  symlink: "is a symlink",
  "not-a-file": "is not a regular file",
  "too-large": "is over the size limit",
  unreadable: "could not be read",
};

const UTF8 = new TextDecoder("utf-8", { fatal: true });

export const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

export const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

export const makeFence = (): string =>
  randomUUID().replaceAll("-", "").slice(0, 12);

export const rmRf = (path: string): Promise<void> =>
  rm(path, { recursive: true, force: true });

export const decodeUtf8 = (bytes: Uint8Array): string | null => {
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
};

export const errorCode = (err: unknown): string | undefined =>
  typeof err === "object" &&
  err !== null &&
  "code" in err &&
  typeof err.code === "string"
    ? err.code
    : undefined;

export const compareNames = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

export const statOrNull = (path: string): Promise<Stats | null> =>
  lstat(path).catch(() => null);

export function rpcErr(code: ErrorCode, msg: string): never {
  throw new RpcError(code, msg);
}

export function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function readRegularFile(
  path: string,
  cap: number,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; problem: FileProblem }> {
  let st: Stats;
  try {
    st = await lstat(path);
  } catch (err) {
    return {
      ok: false,
      problem: errorCode(err) === "ENOENT" ? "missing" : "unreadable",
    };
  }
  if (st.isSymbolicLink()) return { ok: false, problem: "symlink" };
  if (!st.isFile()) return { ok: false, problem: "not-a-file" };
  if (st.size > cap) return { ok: false, problem: "too-large" };

  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    return {
      ok: false,
      problem: errorCode(err) === "ELOOP" ? "symlink" : "unreadable",
    };
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) return { ok: false, problem: "not-a-file" };
    if (opened.size > cap) return { ok: false, problem: "too-large" };
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, cap + 1));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > cap) return { ok: false, problem: "too-large" };
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return { ok: true, bytes: Buffer.concat(chunks, total) };
  } catch {
    return { ok: false, problem: "unreadable" };
  } finally {
    await handle.close();
  }
}

export async function walkSkillTree(
  dir: string,
  opts: {
    maxFiles: number;
    maxBytes?: number;
    skipGit?: boolean;
    withHashes?: boolean;
    tooManyFilesError: string;
  },
): Promise<
  | { ok: true; files: { path: string; size: number; sha256: string }[] }
  | { ok: false; error: string }
> {
  const files: { path: string; size: number; sha256: string }[] = [];
  let bytes = 0;
  const stack = [""];
  const err = (error: string) => ({ ok: false as const, error });
  while (stack.length > 0) {
    const rel = stack.pop() ?? "";
    let entries: Dirent[];
    try {
      entries = await readdir(rel === "" ? dir : join(dir, rel), {
        withFileTypes: true,
      });
    } catch {
      return err("the skill directory could not be read");
    }
    entries.sort((a, b) => compareNames(a.name, b.name));
    for (const e of entries) {
      const child = rel === "" ? e.name : `${rel}/${e.name}`;
      if (opts.skipGit && (child === ".git" || child.startsWith(".git/")))
        continue;
      if (e.isSymbolicLink()) return err("the skill contains a symlink");
      if (e.isDirectory()) {
        stack.push(child);
        continue;
      }
      if (!e.isFile()) return err("the skill contains a special file");
      if (files.length >= opts.maxFiles) return err(opts.tooManyFilesError);
      const abs = join(dir, child);
      let size = 0;
      let hash = "";
      if (opts.withHashes) {
        let content: Buffer;
        try {
          content = await readFile(abs);
        } catch {
          return err("the skill directory could not be read");
        }
        size = content.length;
        bytes += size;
        if (opts.maxBytes !== undefined && bytes > opts.maxBytes) {
          return err("the skill is too large to check");
        }
        hash = sha256(content);
      } else {
        try {
          size = (await stat(abs)).size;
        } catch {
          return err("the skill directory could not be read");
        }
      }
      files.push({ path: child, size, sha256: hash });
    }
  }
  files.sort((a, b) => compareNames(a.path, b.path));
  return { ok: true, files };
}

export interface CompleteLlmOptions {
  temperature?: number;
  maxTokens?: number;
  disableReasoning?: boolean;
  cacheControl?: boolean;
}

export async function completeLlm(
  model: ResolvedModel,
  messages: LlmMessage[],
  maxChars: number,
  timeoutMs: number,
  extraSignal?: AbortSignal,
  opts?: CompleteLlmOptions,
): Promise<string | null> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = extraSignal
    ? AbortSignal.any([extraSignal, timeout])
    : timeout;
  let text = "";
  try {
    for await (const e of model.llm.stream({
      model: model.model,
      messages,
      ...(opts?.temperature !== undefined
        ? { temperature: opts.temperature }
        : {}),
      ...(opts?.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      ...(opts?.disableReasoning !== undefined
        ? { disableReasoning: opts.disableReasoning }
        : {}),
      ...(opts?.cacheControl !== undefined
        ? { cacheControl: opts.cacheControl }
        : {}),
      signal,
    })) {
      if (e.type === "text") {
        text += e.text;
        if (text.length > maxChars) return null;
      } else if (
        e.type === "error" ||
        (e.type === "done" && e.reason !== "stop")
      ) {
        return null;
      }
    }
  } catch {
    return null;
  }
  return signal.aborted ? null : text;
}

export function stripCodeFence(text: string, langs: string): string {
  const t = text.replaceAll("\r\n", "\n").trim();
  const fenced = new RegExp(
    `^\`\`\`(?:${langs})?\\s*\\n([\\s\\S]*?)\\n\`\`\`$`,
  ).exec(t);
  return fenced ? (fenced[1] ?? "").trim() : t;
}

function visibleLine(line: string): string {
  let out = "";
  for (const ch of line) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x09) out += ch;
    else if (c === 0x0d) out += "\\r";
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) {
      out += `\\x${c.toString(16).padStart(2, "0")}`;
    } else if (
      (c >= 0x200b && c <= 0x200f) ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2060 && c <= 0x2069) ||
      c === 0xfeff ||
      c === 0x2028 ||
      c === 0x2029
    ) {
      out += `\\u{${c.toString(16)}}`;
    } else out += ch;
  }
  return out;
}

export function lineDiff(a: readonly string[], b: readonly string[]): string {
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] =
        a[i] === b[j]
          ? (lcs[(i + 1) * w + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * w + j] ?? 0, lcs[i * w + j + 1] ?? 0);
    }
  }
  const ops: { op: " " | "-" | "+"; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push({ op: " ", line: a[i++] ?? "" });
      j++;
    } else if (
      i < n &&
      (j >= m || (lcs[(i + 1) * w + j] ?? 0) >= (lcs[i * w + j + 1] ?? 0))
    ) {
      ops.push({ op: "-", line: a[i++] ?? "" });
    } else {
      ops.push({ op: "+", line: b[j++] ?? "" });
    }
  }
  const keep = new Uint8Array(ops.length);
  ops.forEach((o, k) => {
    if (o.op !== " ") {
      for (
        let d = Math.max(0, k - 2);
        d <= Math.min(ops.length - 1, k + 2);
        d++
      )
        keep[d] = 1;
    }
  });
  const out: string[] = [];
  let skipped = 0;
  ops.forEach((o, k) => {
    if (!keep[k]) {
      skipped++;
      return;
    }
    if (skipped > 0) out.push(`@@ ${skipped} unchanged lines @@`);
    skipped = 0;
    out.push(`${o.op} ${visibleLine(o.line)}`);
  });
  if (skipped > 0) out.push(`@@ ${skipped} unchanged lines @@`);
  return out.join("\n");
}

export function buildLimitedDiff(
  sources: readonly { header?: string; text: string }[],
  afterText: string,
  maxLines: number,
  maxChars: number,
): string | null {
  const after = afterText.split("\n");
  if (after.length > maxLines) return null;
  const pieces: string[] = [];
  for (const src of sources) {
    const before = src.text.split("\n");
    if (before.length > maxLines) return null;
    const diff = lineDiff(before, after);
    pieces.push(src.header ? `${src.header}\n${diff}` : diff);
  }
  const joined = pieces.join("\n");
  return joined.length > maxChars
    ? `${joined.slice(0, maxChars - 2)}\n…`
    : joined;
}

export function assertOwner(
  isOwner: (userId: UserId) => boolean,
  userId: UserId,
  msg: string,
) {
  if (!isOwner(userId)) rpcErr(ErrorCode.Forbidden, msg);
}
