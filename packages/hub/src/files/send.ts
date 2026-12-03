/**
 * OB-31: `send_file`, a bot handing the user a file in the chat (Sarel 2026-11-08: "If I
 * ask them for a file, they need to be able to send it to me. Any type. ... individual files
 * or bundled in a zip. Download links when talking through webchat").
 *
 * - **From where**: only the bot's own folders on the Hub (`hubRuntimeFolders`: its scoped
 *   paths on the Hub's device, read-only ones too, or its workspace), resolved from its
 *   working folder. The run's user must reach that device and the bot be allowed on it,
 *   so a shared bot never sends its owner's files to a member (INV-04, INV-16). The Hub's
 *   data dir and the protected folders stay out, as for a runtime's sandbox, except the
 *   bot's own workspace inside it.
 * - **What is opened is what was checked**: each file is opened without following a final
 *   link, and the open file's real path (`/proc/self/fd`) must still be inside a folder the
 *   bot may send from, so swapping a folder for a link between the check and the open
 *   gains nothing (INV-07).
 * - **To whom**: the file becomes an attachment of the run's user, on the bot's answer. Its
 *   bytes never reach the model, only names and sizes; the client gets a download.
 */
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
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { AttachmentStore } from "../attachments/store.ts";

import { type HubTool, toolError } from "../tools/types.ts";
import { writeZip, type ZipEntry } from "./zip.ts";

/** Most files one zip may hold: a folder of thousands is a mistake, not a request. */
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
  /** Folders the bot may send from: its own, read-only ones included. */
  roots: string[];
  /** Never sent from, unless inside `allow` (the bot's workspace in the data dir). */
  deny: string[];
  allow: string[];
}

export interface SendFileOptions {
  /**
   * The bot's Hub folders for this run's user and the run's effective devices (INV-16), or
   * null when it has none they may reach.
   */
  folders(
    userId: UserId,
    bot: Bot,
    allowedDevices: Bot["allowedDevices"],
  ): Promise<SendFolders | null>;
  attachments: Pick<AttachmentStore, "saveFile">;
  /** `BOKY_FILE_MAX_BYTES`: the largest one file, or one zip. */
  maxBytes: number;
  /** Where a zip is built before it is stored. Default the OS temp folder. */
  scratch?: string;
  /**
   * Runs between a path's check and its open. Tests swap a folder for a link here, to show
   * the open file's own path is what decides (Sol, #422).
   */
  beforeOpen?: (path: string) => Promise<void>;
}

const inside = (path: string, root: string) => {
  const diff = relative(root, path);
  return diff === "" || (!diff.startsWith("..") && !isAbsolute(diff));
};

/** "12 KB", "3.4 MB": sizes as the model and the user read them. */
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

/** The bytes of an open file, read from the handle itself: never reopened by path. */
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

/** A zip's file name: the bot's words, made into one safe name ending in .zip. */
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
      if (!folders)
        return toolError(
          "no_folders",
          "This bot has no folders on the Hub that you can reach, so it has nothing to send from.",
        );
      const roots = await Promise.all(
        folders.roots.map((r) => realpath(r).catch(() => null)),
      ).then((list) => list.filter((r): r is string => r !== null));
      const deny = await Promise.all(
        folders.deny.map((d) => realpath(d).catch(() => resolve(d))),
      );
      const allow = await Promise.all(
        folders.allow.map((a) => realpath(a).catch(() => resolve(a))),
      );
      const sendable = (real: string) =>
        roots.some((r) => inside(real, r)) &&
        (allow.some((a) => inside(real, a)) ||
          !deny.some((d) => inside(real, d)));

      /** Opens `path` as a regular file the bot may send, or throws `Refused`. */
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
          // What was opened, not what the path says now (Linux; elsewhere, the path again).
          const opened = await readlink(`/proc/self/fd/${handle.fd}`).catch(
            () => realpath(path),
          );
          if (!sendable(opened))
            throw new Refused(`${path}: outside the folders you may send from`);
          return { handle, size: info.size, mtime: info.mtime };
        } catch (e) {
          await handle.close();
          throw e;
        }
      }

      type Found = { path: string; name: string };
      const files: Found[] = [];
      let folderSeen = false;
      const refusals: string[] = [];
      for (const given of args.paths) {
        const path = resolve(folders.cwd, given);
        let real: string;
        try {
          real = await realpath(path);
        } catch {
          refusals.push(`${given}: not found`);
          continue;
        }
        if (!sendable(real)) {
          refusals.push(`${given}: outside the folders you may send from`);
          continue;
        }
        const info = await lstat(real);
        if (info.isFile()) {
          files.push({ path: real, name: basename(real) });
        } else if (info.isDirectory()) {
          folderSeen = true;
          // Every regular file below it; links are skipped, never followed.
          const top = basename(real);
          const walk = async (dir: string): Promise<void> => {
            for (const d of await readdir(dir, { withFileTypes: true })) {
              if (files.length > MAX_ZIP_FILES) return;
              const child = join(dir, d.name);
              // A folder or file the bot may not send (the Hub's data dir under a broad
              // root) is left out of the zip, not followed into.
              if (!sendable(child)) continue;
              if (d.isDirectory()) await walk(child);
              else if (d.isFile())
                files.push({
                  path: child,
                  name: `${top}/${relative(real, child).split(sep).join("/")}`,
                });
            }
          };
          await walk(real);
        } else refusals.push(`${given}: not a file or folder`);
      }
      if (files.length > MAX_ZIP_FILES)
        return toolError(
          "too_many_files",
          `More than ${MAX_ZIP_FILES} files: send a smaller folder.`,
        );
      if (!files.length)
        return toolError(
          "nothing_to_send",
          refusals.join("\n") || "Nothing to send.",
        );

      const callId = (ctx.callId ?? newId("toolCall")) as ToolCallId;
      const sent: Attachment[] = [];
      const zip =
        args.zip !== undefined || folderSeen || files.length > MAX_ATTACHMENTS;
      try {
        if (!zip) {
          for (const f of files) {
            const { handle, size } = await openChecked(f.path);
            try {
              if (size === 0) throw new Refused(`${f.name}: empty`);
              if (size > options.maxBytes)
                throw new Refused(
                  `${f.name}: ${humanSize(size)} is over the ${humanSize(options.maxBytes)} limit`,
                );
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
          // Opened and checked up front, so a refused file stops the zip before it starts.
          const opened: (Awaited<ReturnType<typeof openChecked>> & {
            name: string;
          })[] = [];
          let total = 0;
          try {
            const names = new Set<string>();
            for (const f of files) {
              // Two files of one name (from two folders) keep both.
              let name = f.name;
              for (let n = 2; names.has(name); n++) name = `${n}-${f.name}`;
              names.add(name);
              const o = { ...(await openChecked(f.path)), name };
              opened.push(o);
              total += o.size;
              if (total > options.maxBytes)
                throw new Refused(
                  `the files add up to over the ${humanSize(options.maxBytes)} limit`,
                );
            }
            const dir = await mkdtemp(
              join(options.scratch ?? tmpdir(), "boky-scratch-zip-"),
            );
            try {
              const file = join(dir, "out.zip");
              const sink = Bun.file(file).writer();
              const entries: ZipEntry[] = opened.map((o) => ({
                name: o.name,
                mtime: o.mtime,
                open: () => fromHandle(o.handle),
              }));
              const size = await writeZip(entries, sink);
              await sink.end();
              if (size > options.maxBytes)
                throw new Refused(
                  `the zip is over the ${humanSize(options.maxBytes)} limit`,
                );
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
          } finally {
            await Promise.all(opened.map((o) => o.handle.close()));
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
