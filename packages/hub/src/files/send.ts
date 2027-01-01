import { constants } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type Attachment,
  type Bot,
  defineTool,
  MAX_ATTACHMENTS,
  newId,
  type SandboxStatResult,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { AttachmentStore } from "../attachments/store.ts";
import { type HubTool, toolError } from "../tools/types.ts";
import { writeZip, type ZipEntry } from "./zip.ts";

export const MAX_ZIP_FILES = 2000;

export const sendFileDef = defineTool({
  name: "send_file",
  description: [
    "Send files to the user in this chat: each arrives as a download link under your answer (any type: documents, images, HTML, archives).",
    "Use it whenever the user asks you for a file, or for something you made that is best had as a file. Don't paste a file's contents instead.",
    "paths: files (or folders, when zipping) in your folders, relative to your working folder or absolute.",
    `zip: a name for one zip of them all. Folders, and more than ${MAX_ATTACHMENTS} files, are always zipped.`,
  ].join(" "),
  params: z.object({
    paths: z.array(z.string().min(1).max(4096)).min(1).max(64),
    zip: z.string().min(1).max(120).optional(),
  }),
  targetable: false,
  risk: "read",
});

export interface SendFolders {
  cwd: string;
  roots: string[];
  deny: string[];
  allow: string[];
}

export interface SendFileSandboxBridge {
  stat(
    userId: UserId,
    bot: Bot,
    paths: readonly string[],
  ): Promise<SandboxStatResult | null>;
  readStream(
    userId: UserId,
    bot: Bot,
    relPath: string,
    size: number,
  ): ReadableStream<Uint8Array>;
}

export interface SendFileOptions {
  folders(
    userId: UserId,
    bot: Bot,
    allowedDevices: Bot["allowedDevices"],
  ): Promise<SendFolders | null>;
  /** Optional signed scratch bridge to the Hub Sandbox Runtime Host for Sandboxed bots. */
  sandboxFiles?: SendFileSandboxBridge | undefined;
  attachments: Pick<AttachmentStore, "saveFile">;
  maxBytes: number;
  scratch?: string;
  beforeOpen?: (path: string) => Promise<void>;
}

const inside = (path: string, root: string) => {
  const diff = relative(root, path);
  return diff === "" || (!diff.startsWith("..") && !isAbsolute(diff));
};

export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let n = bytes / 1024;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit++;
  }
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[unit]}`;
}

class Refused extends Error {}

const CHUNK = 256 * 1024;

export function fromHandle(handle: FileHandle): ReadableStream<Uint8Array> {
  let position = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const buffer = new Uint8Array(CHUNK);
      const { bytesRead } = await handle.read(buffer, 0, CHUNK, position);
      if (bytesRead === 0) {
        controller.close();
        return;
      }
      position += bytesRead;
      controller.enqueue(buffer.subarray(0, bytesRead));
    },
  });
}

function zipName(raw: string | undefined): string {
  const base = (raw ?? "files")
    .replace(/\.zip$/i, "")
    .replace(/[^\p{L}\p{N} ._()-]+/gu, "-")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .slice(0, 100);
  return `${base || "files"}.zip`;
}

export function sendFileTool(options: SendFileOptions): HubTool {
  return {
    def: sendFileDef,
    source: "file",
    async run(raw, ctx) {
      const args = sendFileDef.params.parse(raw);
      const folders = await options.folders(
        ctx.userId,
        ctx.bot,
        ctx.allowedDevices ?? ctx.bot.allowedDevices,
      );
      const canUseSandboxBridge =
        options.sandboxFiles !== undefined &&
        (ctx.bot.sandbox.mode === "sandboxed" ||
          (ctx.bot.sandbox.mode === "host" &&
            (ctx.bot.visibility === "shared" ||
              ctx.bot.userId !== ctx.userId)));
      if (!folders && !canUseSandboxBridge) {
        return toolError(
          "no_folders",
          "This bot has no folders on the Hub that you can reach, so it has nothing to send from.",
        );
      }
      const roots = folders
        ? (
            await Promise.all(
              folders.roots.map((r) => realpath(r).catch(() => null)),
            )
          ).filter((r): r is string => r !== null)
        : [];
      const deny = folders
        ? await Promise.all(
            folders.deny.map((d) => realpath(d).catch(() => resolve(d))),
          )
        : [];
      const allow = folders
        ? await Promise.all(
            folders.allow.map((a) => realpath(a).catch(() => resolve(a))),
          )
        : [];
      const sendable = (real: string) =>
        roots.some((r) => inside(real, r)) &&
        (allow.some((a) => inside(real, a)) ||
          !deny.some((d) => inside(real, d)));

      const normalizeInputPath = (given: string): string => {
        if (!canUseSandboxBridge) return given;
        const slashed = given.replaceAll("\\", "/");
        if (slashed === "/work" || slashed === "/work/") return ".";
        if (slashed.startsWith("/work/")) {
          return slashed.slice("/work/".length) || ".";
        }
        return given;
      };

      async function openChecked(path: string) {
        await options.beforeOpen?.(path);
        const handle = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        ).catch(() => {
          throw new Refused(`${path}: not a file you can send`);
        });
        try {
          const info = await handle.stat();
          if (!info.isFile()) throw new Refused(`${path}: not a file`);
          const opened = await readlink(`/proc/self/fd/${handle.fd}`).catch(
            () => realpath(path),
          );
          if (!sendable(opened)) {
            throw new Refused(`${path}: outside the folders you may send from`);
          }
          return { handle, size: info.size, mtime: info.mtime };
        } catch (e) {
          await handle.close();
          throw e;
        }
      }

      type SendEntry =
        | { kind: "local"; path: string; name: string }
        | {
            kind: "remote";
            relPath: string;
            name: string;
            size: number;
            mtimeMs: number;
          };

      const files: SendEntry[] = [];
      let folderSeen = false;
      const refusals: string[] = [];
      const missingForBridge: string[] = [];

      for (const given of args.paths) {
        const normalized = normalizeInputPath(given);
        if (!folders) {
          missingForBridge.push(given);
          continue;
        }
        let real: string;
        try {
          real = await realpath(resolve(folders.cwd, normalized));
        } catch {
          if (canUseSandboxBridge) {
            missingForBridge.push(given);
          } else {
            refusals.push(`${given}: not found`);
          }
          continue;
        }
        if (!sendable(real)) {
          if (canUseSandboxBridge) {
            missingForBridge.push(given);
          } else {
            refusals.push(`${given}: outside the folders you may send from`);
          }
          continue;
        }
        const info = await lstat(real);
        if (info.isFile()) {
          files.push({ kind: "local", path: real, name: basename(real) });
        } else if (info.isDirectory()) {
          const beforeCount = files.length;
          const top = basename(real);
          const walk = async (dir: string): Promise<void> => {
            for (const d of await readdir(dir, { withFileTypes: true })) {
              if (files.length > MAX_ZIP_FILES) return;
              const child = join(dir, d.name);
              if (!sendable(child)) continue;
              if (d.isDirectory()) await walk(child);
              else if (d.isFile()) {
                files.push({
                  kind: "local",
                  path: child,
                  name: `${top}/${relative(real, child).split(sep).join("/")}`,
                });
              }
            }
          };
          await walk(real);
          if (files.length > beforeCount) {
            folderSeen = true;
          } else if (canUseSandboxBridge) {
            missingForBridge.push(given);
          } else {
            folderSeen = true;
          }
        } else {
          refusals.push(`${given}: not a file or folder`);
        }
      }

      if (
        missingForBridge.length > 0 &&
        canUseSandboxBridge &&
        options.sandboxFiles
      ) {
        const remote = await options.sandboxFiles
          .stat(ctx.userId, ctx.bot, missingForBridge)
          .catch(() => null);
        if (remote) {
          if (remote.folderSeen) folderSeen = true;
          for (const rf of remote.files) {
            if (files.length > MAX_ZIP_FILES) break;
            files.push({
              kind: "remote",
              relPath: rf.relPath,
              name: rf.name,
              size: rf.size,
              mtimeMs: rf.mtimeMs,
            });
          }
          refusals.push(...remote.refusals);
        } else {
          for (const m of missingForBridge) {
            refusals.push(`${m}: not found`);
          }
        }
      }

      if (files.length > MAX_ZIP_FILES) {
        return toolError(
          "too_many_files",
          `More than ${MAX_ZIP_FILES} files: send a smaller folder.`,
        );
      }
      if (!files.length) {
        return toolError(
          "nothing_to_send",
          refusals.join("\n") || "Nothing to send.",
        );
      }

      const callId = (ctx.callId ?? newId("toolCall")) as ToolCallId;
      const sent: Attachment[] = [];
      const zip =
        args.zip !== undefined || folderSeen || files.length > MAX_ATTACHMENTS;
      try {
        if (!zip) {
          for (const f of files) {
            if (f.kind === "remote") {
              if (f.size === 0) throw new Refused(`${f.name}: empty`);
              if (f.size > options.maxBytes) {
                throw new Refused(
                  `${f.name}: ${humanSize(f.size)} is over the ${humanSize(options.maxBytes)} limit`,
                );
              }
              const bridge = options.sandboxFiles;
              if (!bridge) throw new Refused(`${f.name}: sandbox unavailable`);
              sent.push(
                await options.attachments.saveFile(ctx.userId, callId, {
                  source: bridge.readStream(
                    ctx.userId,
                    ctx.bot,
                    f.relPath,
                    f.size,
                  ),
                  size: f.size,
                  name: f.name,
                  maxBytes: options.maxBytes,
                }),
              );
              continue;
            }
            const { handle, size } = await openChecked(f.path);
            try {
              if (size === 0) throw new Refused(`${f.name}: empty`);
              if (size > options.maxBytes) {
                throw new Refused(
                  `${f.name}: ${humanSize(size)} is over the ${humanSize(options.maxBytes)} limit`,
                );
              }
              sent.push(
                await options.attachments.saveFile(ctx.userId, callId, {
                  source: fromHandle(handle),
                  size,
                  name: f.name,
                  maxBytes: options.maxBytes,
                }),
              );
            } finally {
              await handle.close();
            }
          }
        } else {
          const names = new Set<string>();
          type StagedEntry =
            | { kind: "local"; path: string; name: string; mtime: Date }
            | {
                kind: "remote";
                relPath: string;
                name: string;
                size: number;
                mtime: Date;
              };
          const staged: StagedEntry[] = [];
          let total = 0;
          for (const f of files) {
            let name = f.name;
            for (let n = 2; names.has(name); n++) name = `${n}-${f.name}`;
            names.add(name);
            if (f.kind === "remote") {
              total += f.size;
              if (total > options.maxBytes) {
                throw new Refused(
                  `the files add up to over the ${humanSize(options.maxBytes)} limit`,
                );
              }
              staged.push({
                kind: "remote",
                relPath: f.relPath,
                name,
                size: f.size,
                mtime: new Date(f.mtimeMs),
              });
              continue;
            }
            const info = await lstat(f.path).catch(() => {
              throw new Refused(`${f.path}: not a file you can send`);
            });
            if (!info.isFile()) throw new Refused(`${f.path}: not a file`);
            total += info.size;
            if (total > options.maxBytes) {
              throw new Refused(
                `the files add up to over the ${humanSize(options.maxBytes)} limit`,
              );
            }
            staged.push({
              kind: "local",
              path: f.path,
              name,
              mtime: info.mtime,
            });
          }

          const dir = await mkdtemp(
            join(options.scratch ?? tmpdir(), "boky-scratch-zip-"),
          );
          try {
            const file = join(dir, "out.zip");
            const sink = Bun.file(file).writer();
            let openedTotal = 0;
            let streamedTotal = 0;
            const entries: ZipEntry[] = staged.map((s) => {
              if (s.kind === "remote") {
                return {
                  name: s.name,
                  mtime: s.mtime,
                  async open() {
                    openedTotal += s.size;
                    if (openedTotal > options.maxBytes) {
                      throw new Refused(
                        `the files add up to over the ${humanSize(options.maxBytes)} limit`,
                      );
                    }
                    const bridge = options.sandboxFiles;
                    if (!bridge) {
                      throw new Refused(`${s.name}: sandbox unavailable`);
                    }
                    const rawStream = bridge.readStream(
                      ctx.userId,
                      ctx.bot,
                      s.relPath,
                      s.size,
                    );
                    const cap = new TransformStream<Uint8Array, Uint8Array>({
                      transform(chunk, controller) {
                        streamedTotal += chunk.byteLength;
                        if (streamedTotal > options.maxBytes) {
                          controller.error(
                            new Refused(
                              `the files add up to over the ${humanSize(options.maxBytes)} limit`,
                            ),
                          );
                          return;
                        }
                        controller.enqueue(chunk);
                      },
                    });
                    return rawStream.pipeThrough(cap);
                  },
                  async close() {},
                };
              }
              let handle: FileHandle | undefined;
              return {
                name: s.name,
                mtime: s.mtime,
                async open() {
                  const opened = await openChecked(s.path);
                  handle = opened.handle;
                  openedTotal += opened.size;
                  if (openedTotal > options.maxBytes) {
                    throw new Refused(
                      `the files add up to over the ${humanSize(options.maxBytes)} limit`,
                    );
                  }
                  return fromHandle(opened.handle);
                },
                async close() {
                  if (handle) {
                    await handle.close();
                    handle = undefined;
                  }
                },
              };
            });
            const size = await writeZip(entries, sink);
            await sink.end();
            if (size > options.maxBytes) {
              throw new Refused(
                `the zip is over the ${humanSize(options.maxBytes)} limit`,
              );
            }
            sent.push(
              await options.attachments.saveFile(ctx.userId, callId, {
                source: Bun.file(file).stream(),
                size,
                name: zipName(args.zip),
                maxBytes: options.maxBytes,
              }),
            );
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        }
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        refusals.push(e.message);
      }
      if (!sent.length)
        return toolError("nothing_to_send", refusals.join("\n"));
      const list = sent
        .map((a) => `${a.name ?? "file"} (${humanSize(a.size)})`)
        .join(", ");
      return {
        status: "ok",
        output: [
          `Sent to the chat as downloads: ${list}.`,
          ...(zip && files.length > 1 ? [`${files.length} files zipped.`] : []),
          ...(refusals.length ? ["Not sent:", ...refusals] : []),
          "Tell the user it's there; don't paste its contents.",
        ].join("\n"),
        truncated: false,
        attachments: sent,
      };
    },
  };
}
