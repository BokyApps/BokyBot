// Shared internal HTTP, CLI, egress, search, and media helpers for capability adapters.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  AttachmentId,
  type AttachmentMediaType,
  LIMITS,
  STT_AUDIO_MAX_BYTES,
  type UserId,
} from "@bokybot/protocol";
import {
  type AttachmentStore,
  attachmentMediaType,
  audioFilenameForMime,
} from "../attachments/store.ts";
import { egressPolicy, type PinnedFetch } from "../net/egress.ts";
import type { Lookup } from "../providers/hosts.ts";
import type { FetchLike } from "../providers/types.ts";
import {
  PinnedGetError,
  pinnedPublicGet,
  pinnedSend,
  UTF8_DECODER,
  UTF8_ENCODER,
} from "../providers/wire.ts";
import { harnessEnv, run } from "../runtimes/scan.ts";
import type { RuntimeInstall } from "../runtimes/types.ts";
import { clipOutput, stripInvisible, toolError } from "../tools/types.ts";
import { readUpTo, withAbort } from "../tools/web/fetch.ts";
import type { CapabilityResult } from "./registry.ts";

export {
  PinnedGetError,
  pinnedPublicGet,
  pinnedSend,
  UTF8_DECODER,
  UTF8_ENCODER,
};
export const publicMediaGet = pinnedPublicGet;
export type PublicFetchError = PinnedGetError;
export const PublicFetchError = PinnedGetError;

export class CapabilitySourceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CapabilitySourceError";
  }
}

export const isPublicHttpUrl = (
  raw: string,
  allowHttp = true,
  max = 4000,
): string | null => {
  if (raw.length > max) return null;
  try {
    const u = new URL(raw);
    const okProto =
      u.protocol === "https:" || (allowHttp && u.protocol === "http:");
    return okProto && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
};

export async function readBodyUpTo(
  res: Response,
  max: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const body = await withAbort(readUpTo(res, max, signal), signal);
  if (body.cut || body.bytes.length === 0)
    throw new Error("invalid or oversized response");
  return body.bytes;
}

export async function readJsonBody(
  res: Response,
  max: number,
  signal: AbortSignal,
): Promise<unknown> {
  return JSON.parse(UTF8_DECODER.decode(await readBodyUpTo(res, max, signal)));
}

export function decodeBase64Media(value: string): Uint8Array | null {
  if (
    value.length === 0 ||
    value.length > Math.ceil((LIMITS.attachmentBytes * 4) / 3) + 8
  )
    return null;
  const buf = Buffer.from(value, "base64");
  return buf.length > 0 &&
    buf.length <= LIMITS.attachmentBytes &&
    buf.toString("base64") === value
    ? new Uint8Array(buf)
    : null;
}

export function checkMediaKind(
  bytes: Uint8Array,
  kind: "image" | "audio" | "video",
): AttachmentMediaType | null {
  if (bytes.byteLength === 0 || bytes.byteLength > LIMITS.attachmentBytes)
    return null;
  const type = attachmentMediaType(bytes);
  return type?.startsWith(`${kind}/`) ? type : null;
}

export const okMedia = (
  output: string,
  bytes: Uint8Array,
  mediaType: AttachmentMediaType,
): CapabilityResult => ({
  status: "ok",
  output,
  truncated: false,
  media: { bytes, mediaType },
});

export function audioAttachment(
  attachments: AttachmentStore,
  userId: UserId,
  rawId: string,
): Blob | null {
  const id = AttachmentId.safeParse(rawId);
  const row = id.success ? attachments.get(userId, id.data) : null;
  return row?.mediaType.startsWith("audio/")
    ? Bun.file(attachments.fileFor(row.id), { type: row.mediaType })
    : null;
}

export const formatSearchHits = (
  hits: readonly { title: string; url: string; snippet?: string }[],
) =>
  hits
    .map(
      (h, i) =>
        `${i + 1}. [${h.title.replace(/[[\]]/g, "")}](${h.url})${h.snippet ? `\n   ${h.snippet}` : ""}`,
    )
    .join("\n");

export function buildSttForm(
  model: string,
  attachment: Blob,
  language: string | undefined,
  prompt: string | undefined,
): FormData {
  const form = new FormData();
  form.set("model", model);
  form.set("file", attachment, audioFilenameForMime(attachment.type));
  const lang = language?.trim();
  if (lang && lang !== "auto") form.set("language", lang);
  if (prompt) form.set("prompt", prompt);
  return form;
}

export async function parseSttResult(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
  strip = true,
): Promise<CapabilityResult> {
  const data = (await readJsonBody(res, maxBytes, signal)) as {
    text?: unknown;
  };
  if (typeof data.text !== "string") throw new Error("missing transcript");
  const text = strip ? stripInvisible(data.text) : data.text;
  if (text.trim() === "")
    return toolError("no_speech", "no speech was detected in the recording");
  return {
    status: "ok",
    ...clipOutput(stripInvisible(text), LIMITS.toolOutput),
  };
}

export const validAudioAttachment = (
  attachment: Blob | undefined,
): attachment is Blob =>
  attachment !== undefined &&
  attachment.size <= STT_AUDIO_MAX_BYTES &&
  attachment.type.startsWith("audio/");

// Pins requests to a single verified origin and checked public DNS addresses.
export function pinnedOriginFetch(options: {
  origin: string;
  header?: { name: string; value: string };
  fetch?: PinnedFetch;
  lookup?: Lookup;
  timeoutMs?: number;
}): FetchLike {
  const policy = egressPolicy();
  const refused = () =>
    new CapabilitySourceError(
      "vault_destination_refused",
      "the vault key's destination was refused",
    );
  return async (url, init) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw refused();
    }
    if (
      target.origin !== options.origin ||
      target.username ||
      target.password ||
      target.href.length > 4000
    )
      throw refused();
    const headers = new Headers(init.headers);
    let body: string | Uint8Array<ArrayBuffer> | undefined;
    if (init.body instanceof FormData) {
      const encoded = new Response(init.body);
      const type = encoded.headers.get("content-type");
      if (type) headers.set("content-type", type);
      body = new Uint8Array(await encoded.arrayBuffer());
    } else if (typeof init.body === "string") body = init.body;
    else if (init.body instanceof Uint8Array) body = Uint8Array.from(init.body);
    else if (init.body instanceof ArrayBuffer) body = new Uint8Array(init.body);
    if (options.header) headers.set(options.header.name, options.header.value);
    const signal =
      init.signal ?? AbortSignal.timeout(options.timeoutMs ?? 120_000);
    const sent = await pinnedSend(
      target.href,
      {
        method: init.method === "GET" ? "GET" : "POST",
        headers: Object.fromEntries(headers),
        ...(body !== undefined && { body }),
      },
      signal,
      { fetch: options.fetch, lookup: options.lookup, policy },
    );
    if ("error" in sent) {
      if (sent.error === "blocked") throw refused();
      throw new Error("network error");
    }
    return sent.response;
  };
}

/** Parses `result` / `text` from a CLI `--output-format json` stdout (ignoring `is_error`). */
export function parseCliJsonAnswer(stdout: string): string | null {
  const tryJson = (t: string): unknown => {
    try {
      return JSON.parse(t);
    } catch {
      return null;
    }
  };
  const whole = tryJson(stdout.trim());
  for (const value of whole
    ? [whole]
    : stdout.split("\n").map((l) => tryJson(l.trim()))) {
    if (typeof value !== "object" || value === null) continue;
    const row = value as {
      is_error?: unknown;
      result?: unknown;
      text?: unknown;
    };
    if (row.is_error === true) continue;
    const answer =
      typeof row.result === "string"
        ? row.result
        : typeof row.text === "string"
          ? row.text
          : "";
    if (answer.trim() !== "") return answer;
  }
  return null;
}

export async function runHarnessCli<T>(opts: {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  runtimeId: "claude-code" | "grok";
  runtimeLabel: string;
  accountId: string;
  prefix: string;
  detect: () => Promise<RuntimeInstall>;
  checkInstall?: (install: RuntimeInstall) => void;
  runCli?: typeof run;
  timeoutMs: number;
  signal: AbortSignal;
  extraEnv?: Record<string, string>;
  buildArgs: (path: string, cwd: string) => string[];
  onTimeout: () => CapabilitySourceError;
  onCancel: () => CapabilitySourceError;
  onOutput: (
    out: { code: number | null; stdout: string },
    cwd: string,
  ) => Promise<T> | T;
}): Promise<T> {
  const install = await opts.detect();
  if (!install.path)
    throw new CapabilitySourceError(
      "capability_unavailable",
      `${opts.runtimeLabel} is not installed on this Hub`,
    );
  opts.checkInstall?.(install);
  const root = join(opts.dataDir, "capability-runs");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const cwd = await mkdtemp(join(root, opts.prefix));
  try {
    const out = await (opts.runCli ?? run)(
      opts.buildArgs(install.path, cwd),
      {
        ...harnessEnv(opts.dataDir, opts.env, opts.runtimeId, opts.accountId),
        ...opts.extraEnv,
      },
      opts.timeoutMs,
      { cwd, signal: opts.signal },
    );
    if (!out) throw opts.signal.aborted ? opts.onCancel() : opts.onTimeout();
    return await opts.onOutput(out, cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}
