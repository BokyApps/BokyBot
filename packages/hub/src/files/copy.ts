/**
 * `sandbox_copy` — binary-safe, streamed file copy between an allowed paired device,
 * the bot's own isolated container sandbox (`/work` on the Sandbox Runtime Host),
 * and the bot's private Hub workspace (`/data/bots/<botId>/workspace`).
 *
 * Security invariants:
 * - Enforces device access (`allowedDevices`, user ownership / sharing / inherited shared-bot scope),
 *   device policy denies, node sandbox ceilings, and `scoped` folder roots fail-closed.
 * - Copying into the bot's own `sandbox` or `workspace` is `read` risk (YOLO inside own sandbox);
 *   copying out to a real paired device is `write` risk and targets that device for full approval policy.
 * - Streams chunk-by-chunk with `maxBytes` enforcement, `O_NOFOLLOW`, path-traversal checks,
 *   and strict per-`(userId, botId)` isolation. Preserves taint tracking (`source: "file"`).
 */
import { posix as pathPosix } from "node:path";
import {
  type Bot,
  type Device,
  type DeviceId,
  defineTool,
  type SandboxMode,
  type ToolCallSandbox,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import {
  checkConfinedFileCall,
  effectiveDeviceShareRoots,
  effectiveScopedRoots,
  resolveSandboxMode,
} from "../agent/sandbox.ts";
import {
  type InheritedDeviceScope,
  inheritedDevice,
} from "../bots/inherited-devices.ts";
import type { LiveNode } from "../nodes/registry.ts";
import type { SandboxFileBridge } from "../sandbox/file-bridge.ts";
import {
  type HubTool,
  type HubToolContext,
  toolError,
} from "../tools/types.ts";
import {
  openScratchReadStream,
  validateScratchPath,
  writeScratchStream,
} from "./scratch.ts";
import { humanSize } from "./send.ts";

export const SANDBOX_COPY_TOOL = "sandbox_copy";

const VIRTUAL_SANDBOX = "sandbox";
const VIRTUAL_WORKSPACE = "workspace";

const isVirtualEndpoint = (name: string): "sandbox" | "workspace" | null => {
  const lower = name.trim().toLowerCase();
  if (lower === VIRTUAL_SANDBOX) return "sandbox";
  if (lower === VIRTUAL_WORKSPACE) return "workspace";
  return null;
};

export const sandboxCopyDef = defineTool({
  name: SANDBOX_COPY_TOOL,
  description: [
    "Copy any file (images, screenshots, videos, PDFs, archives, binary or text) directly between an allowed paired device, your isolated container sandbox (`/work`), and your Hub workspace.",
    'Use this to bring footage, screenshots, or files from a user\'s machine into your sandbox (`to: "sandbox"`) or workspace (`to: "workspace"` — directly readable by native vision/file tools and `send_file`), or to copy finished files back to an allowed device.',
    'from: source device handle (e.g. "asus"), "sandbox", or "workspace".',
    'fromPath: path on the source (e.g. "~/Pictures/still.png", "/work/out.png", or "avatar.png").',
    'to: destination — "sandbox" (default, writes to `/work`), "workspace" (your private Hub workspace), or an allowed device handle.',
    'toPath: destination path (optional when copying to "sandbox" or "workspace" — defaults to the source filename; required when copying to a device).',
  ].join(" "),
  params: z.object({
    from: z.string().min(1).max(256),
    fromPath: z.string().min(1).max(4096),
    to: z.string().min(1).max(256).default(VIRTUAL_SANDBOX),
    toPath: z.string().min(1).max(4096).optional(),
  }),
  targetable: false,
  risk: "read",
});

export interface SandboxCopyOptions {
  /** Resolves a device handle/name to a DeviceId for `userId`. */
  resolveDevice(userId: UserId, handle: string): DeviceId | undefined;
  /** Returns an accessible device (owned or directly shared) for `userId`. */
  getAccessibleDevice(userId: UserId, deviceId: DeviceId): Device | null;
  /** Optional raw device lookup by ownerId for inherited shared-bot devices. */
  getDeviceByOwner?(ownerId: UserId, deviceId: DeviceId): Device | null;
  /** Optional inherited shared-bot scope lookup for `(userId, bot)`. */
  inheritedScope?(userId: UserId, bot: Bot): InheritedDeviceScope | undefined;
  /** Returns the currently connected live node for `deviceId`. */
  getLiveNode(deviceId: DeviceId): LiveNode | undefined;
  /** Returns the live bot row (for fresh sandbox mode checks). */
  getLiveBot?(userId: UserId, botId: Bot["id"]): Bot | null;
  /** Node sandbox ceiling (`maxSandboxMode`) for `deviceId`. */
  sandboxCeiling?(deviceId: DeviceId): SandboxMode | undefined;
  /** Private Hub workspace dir for the bot's own owner (null for non-owners). */
  workspaceDir(ctx: Pick<HubToolContext, "userId" | "bot">): string | null;
  /** Signed Hub↔Node file transfer bridge. */
  sandboxFiles: SandboxFileBridge;
  /** Maximum file transfer size in bytes. */
  maxBytes: number;
}

function stripWorkPrefix(raw: string): string {
  const slashed = raw.trim().replaceAll("\\", "/");
  if (slashed === "/work" || slashed === "/work/") return "";
  if (slashed.startsWith("/work/")) return slashed.slice("/work/".length);
  if (slashed.startsWith("~/")) return slashed.slice(2);
  if (slashed.startsWith("./")) return slashed.slice(2);
  return slashed;
}

function sanitizeDefaultFilename(
  rawPath: string,
  fallbackName?: string,
): string {
  const base = (
    fallbackName || pathPosix.basename(rawPath.replaceAll("\\", "/"))
  )
    .replaceAll("\\", "/")
    .split("/")
    .pop()
    ?.trim();
  const cleaned = (base ?? "file")
    .replace(/[^A-Za-z0-9._ -]+/g, "_")
    .replace(/^[._ -]+/, "")
    .replace(/[. ]+$/, "")
    .slice(0, 120);
  return cleaned.length > 0 && /^[A-Za-z0-9]/.test(cleaned)
    ? cleaned
    : `file_${cleaned || "copy"}`;
}

function deviceAllowed(
  bot: Pick<Bot, "allowedDevices">,
  allowed: Bot["allowedDevices"],
  id: DeviceId,
): boolean {
  return (
    (bot.allowedDevices === "all" || bot.allowedDevices.includes(id)) &&
    (allowed === "all" || allowed.includes(id))
  );
}

export function sandboxCopyTool(options: SandboxCopyOptions): HubTool {
  const resolveAllowedDevice = (
    ctx: HubToolContext,
    handle: string,
    mode: "read" | "write",
  ):
    | {
        ok: true;
        device: Device;
        node: LiveNode;
        sandbox: ToolCallSandbox | undefined;
        sandboxMode: SandboxMode;
        roots: { path: string; ro: boolean }[];
      }
    | { ok: false; code: string; message: string } => {
    const deviceId = options.resolveDevice(ctx.userId, handle);
    if (!deviceId) {
      return {
        ok: false,
        code: "unknown_device",
        message: `no device found matching "${handle}"`,
      };
    }
    const allowed = ctx.allowedDevices ?? ctx.bot.allowedDevices;
    if (!deviceAllowed(ctx.bot, allowed, deviceId)) {
      return {
        ok: false,
        code: "device_not_found",
        message: `this bot does not have access to device "${handle}"`,
      };
    }
    const accessible = options.getAccessibleDevice(ctx.userId, deviceId);
    const inherited =
      accessible === null && options.inheritedScope && options.getDeviceByOwner
        ? (() => {
            const scope = options.inheritedScope(ctx.userId, ctx.bot);
            if (!scope) return null;
            return inheritedDevice(
              {
                get: (ownerId, id) =>
                  options.getDeviceByOwner?.(ownerId, id) ?? null,
              },
              ctx.userId,
              scope,
              deviceId,
            );
          })()
        : null;
    const device = accessible ?? inherited;
    if (!device || device.revokedAt !== undefined) {
      return {
        ok: false,
        code: "device_not_found",
        message: `device "${handle}" is not accessible`,
      };
    }
    if (device.policy[mode] === "deny") {
      return {
        ok: false,
        code: "denied",
        message: `the device's policy doesn't allow ${mode} actions`,
      };
    }
    const node = options.getLiveNode(device.id);
    if (!node) {
      return {
        ok: false,
        code: "device_offline",
        message: `device "${handle}" is offline`,
      };
    }
    if (node.userId !== device.userId) {
      return {
        ok: false,
        code: "device_not_found",
        message: `device "${handle}" is not accessible`,
      };
    }

    const directShare =
      accessible !== null && device.userId !== ctx.userId
        ? (device.sharedAccess ?? null)
        : null;
    if (accessible !== null && device.userId !== ctx.userId && !directShare) {
      return {
        ok: false,
        code: "device_not_found",
        message: `device "${handle}" is not accessible`,
      };
    }
    if (directShare?.level === "read_only" && mode === "write") {
      return {
        ok: false,
        code: "path_read_only",
        message: `device "${handle}" is shared as read-only`,
      };
    }
    const shareConstraint = directShare
      ? {
          level: directShare.level,
          scope: directShare.scope,
          allowedFolders: directShare.allowedFolders ?? null,
        }
      : null;

    const liveBot = options.getLiveBot?.(ctx.userId, ctx.bot.id) ?? ctx.bot;
    const ceiling = options.sandboxCeiling?.(device.id);
    const snapRes = resolveSandboxMode({
      bot: ctx.bot,
      userId: ctx.userId,
      deviceOwnerId: device.userId,
      ceiling,
      deviceShare: shareConstraint,
    });
    const liveRes = resolveSandboxMode({
      bot: liveBot,
      userId: ctx.userId,
      deviceOwnerId: device.userId,
      ceiling,
      deviceShare: shareConstraint,
    });
    const rank = { sandboxed: 0, scoped: 1, host: 2 } as const;
    const resolvedMode: SandboxMode =
      rank[snapRes.mode] <= rank[liveRes.mode] ? snapRes.mode : liveRes.mode;
    const effectiveMode: SandboxMode =
      inherited !== null && resolvedMode === "host"
        ? "sandboxed"
        : resolvedMode;

    if (shareConstraint?.scope === "folders") {
      const shareRoots = effectiveDeviceShareRoots(
        shareConstraint,
        ctx.bot,
        liveBot,
        device.id,
      );
      if (shareRoots.length === 0) {
        return {
          ok: false,
          code: "path_outside_sandbox",
          message: `no shared folders are accessible on "${handle}"`,
        };
      }
      return {
        ok: true,
        device,
        node,
        sandbox: {
          bot: ctx.bot.id,
          user: ctx.userId,
          roots: shareRoots,
          strictRoots: true,
        },
        sandboxMode: "scoped",
        roots: shareRoots,
      };
    }

    if (effectiveMode === "host") {
      return {
        ok: true,
        device,
        node,
        sandbox: undefined,
        sandboxMode: "host",
        roots: [],
      };
    }
    const roots =
      effectiveMode === "scoped"
        ? effectiveScopedRoots(ctx.bot, liveBot, device.id)
        : [];
    const sandbox: ToolCallSandbox = {
      bot: ctx.bot.id,
      user: ctx.userId,
      roots,
      ...(effectiveMode === "sandboxed" ? { isolated: true } : {}),
    };
    return {
      ok: true,
      device,
      node,
      sandbox,
      sandboxMode: effectiveMode,
      roots,
    };
  };

  return {
    def: sandboxCopyDef,
    source: "file",
    riskFor(raw) {
      const to =
        typeof raw.to === "string" && raw.to.trim() !== ""
          ? raw.to
          : VIRTUAL_SANDBOX;
      return isVirtualEndpoint(to) !== null ? "read" : "write";
    },
    approvalDevice(raw) {
      const to =
        typeof raw.to === "string" && raw.to.trim() !== ""
          ? raw.to
          : VIRTUAL_SANDBOX;
      return isVirtualEndpoint(to) === null ? to : undefined;
    },
    summarize(raw) {
      const from = typeof raw.from === "string" ? raw.from : "source";
      const fromPath = typeof raw.fromPath === "string" ? raw.fromPath : "";
      const to =
        typeof raw.to === "string" && raw.to.trim() !== ""
          ? raw.to
          : VIRTUAL_SANDBOX;
      const toPath = typeof raw.toPath === "string" ? raw.toPath : "";
      return toPath
        ? `Copy ${from}:${fromPath} to ${to}:${toPath}`
        : `Copy ${from}:${fromPath} to ${to}`;
    },
    async run(raw, ctx) {
      const args = sandboxCopyDef.params.parse(raw);
      const fromVirtual = isVirtualEndpoint(args.from);
      const toVirtual = isVirtualEndpoint(args.to);

      if (toVirtual === null && (!args.toPath || args.toPath.trim() === "")) {
        return toolError(
          "invalid_path",
          "toPath is required when copying to a paired device",
        );
      }

      // 1. Validate destination endpoint BEFORE reading source so invalid targets fail fast.
      let destWorkspaceDir: string | null = null;
      let destDeviceResolved:
        | Extract<ReturnType<typeof resolveAllowedDevice>, { ok: true }>
        | undefined;
      if (toVirtual === "workspace") {
        destWorkspaceDir = options.workspaceDir(ctx);
        if (!destWorkspaceDir) {
          return toolError(
            "workspace_unavailable",
            'Hub workspace is only available to the bot\'s own owner; use to: "sandbox" instead.',
          );
        }
      } else if (toVirtual === null) {
        const dest = resolveAllowedDevice(ctx, args.to, "write");
        if (!dest.ok) return toolError(dest.code, dest.message);
        if (dest.sandboxMode !== "host") {
          const check = checkConfinedFileCall({
            tool: "files_write",
            args: { path: args.toPath },
            mode: dest.sandboxMode,
            roots: dest.roots,
            ...(dest.sandbox?.strictRoots ? { strictRoots: true } : {}),
          });
          if (check) return toolError(check.code, check.message);
        }
        destDeviceResolved = dest;
      }

      // Pre-validate explicit relative path for sandbox/workspace destinations.
      let destRelPath: string | undefined;
      if (toVirtual !== null && args.toPath !== undefined) {
        const stripped = stripWorkPrefix(args.toPath);
        const checked = validateScratchPath(stripped);
        if (!checked.ok) return toolError(checked.code, checked.message);
        destRelPath = checked.relPath;
      }

      // 2. Open source stream.
      let sourceStream: ReadableStream<Uint8Array>;
      let sourceName: string;
      let sourceLabel: string;

      if (fromVirtual === "workspace") {
        const wsDir = options.workspaceDir(ctx);
        if (!wsDir) {
          return toolError(
            "workspace_unavailable",
            'Hub workspace is only available to the bot\'s own owner; use from: "sandbox" instead.',
          );
        }
        const rel = stripWorkPrefix(args.fromPath);
        const opened = await openScratchReadStream({
          rootDir: wsDir,
          relPath: rel,
          maxBytes: options.maxBytes,
        });
        if (!opened.ok) return toolError(opened.code, opened.message);
        sourceStream = opened.stream;
        sourceName = opened.name;
        sourceLabel = `workspace:${opened.relPath}`;
      } else if (fromVirtual === "sandbox") {
        const stat = await options.sandboxFiles
          .stat(ctx.userId, ctx.bot.id, [args.fromPath])
          .catch((err: unknown) => {
            const msg =
              err instanceof Error ? err.message : "sandbox unavailable";
            return msg;
          });
        if (typeof stat === "string") {
          return toolError("sandbox_unavailable", stat);
        }
        if (!stat) {
          return toolError(
            "sandbox_unavailable",
            "no online Sandbox Runtime Host is available for this bot",
          );
        }
        const entry = stat.files[0];
        if (!entry || stat.folderSeen) {
          const reason =
            stat.refusals[0] ??
            (stat.folderSeen
              ? `${args.fromPath}: folders cannot be copied directly (copy individual files or archive first)`
              : `${args.fromPath}: not found in sandbox`);
          return toolError("not_found", reason);
        }
        if (entry.size > options.maxBytes) {
          return toolError(
            "file_too_large",
            `${entry.name}: ${humanSize(entry.size)} exceeds the ${humanSize(options.maxBytes)} transfer limit`,
          );
        }
        sourceStream = options.sandboxFiles.readStream(
          ctx.userId,
          ctx.bot.id,
          entry.relPath,
          entry.size,
        );
        sourceName = entry.name;
        sourceLabel = `sandbox:/work/${entry.relPath}`;
      } else {
        const src = resolveAllowedDevice(ctx, args.from, "read");
        if (!src.ok) return toolError(src.code, src.message);
        if (src.sandboxMode !== "host") {
          const check = checkConfinedFileCall({
            tool: "files_read",
            args: { path: args.fromPath },
            mode: src.sandboxMode,
            roots: src.roots,
            ...(src.sandbox?.strictRoots ? { strictRoots: true } : {}),
          });
          if (check) return toolError(check.code, check.message);
        }
        try {
          const opened = await options.sandboxFiles.readDeviceStream({
            node: src.node,
            deviceId: src.device.id,
            path: args.fromPath,
            sandbox: src.sandbox,
            maxBytes: options.maxBytes,
            signal: ctx.signal,
          });
          sourceStream = opened.stream;
          sourceName = opened.name;
          sourceLabel = `${args.from}:${args.fromPath}`;
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : "failed to read source file";
          return toolError("copy_failed", msg);
        }
      }

      // 3. Stream to destination.
      const resolvedDestRel =
        destRelPath ?? sanitizeDefaultFilename(args.fromPath, sourceName);

      if (
        fromVirtual !== null &&
        fromVirtual === toVirtual &&
        stripWorkPrefix(args.fromPath) === resolvedDestRel
      ) {
        await sourceStream.cancel().catch(() => {});
        return toolError(
          "invalid_path",
          "source and destination refer to the same file",
        );
      }

      if (toVirtual === "sandbox") {
        const checked = validateScratchPath(resolvedDestRel);
        if (!checked.ok) {
          await sourceStream.cancel().catch(() => {});
          return toolError(checked.code, checked.message);
        }
        try {
          const written = await options.sandboxFiles.writeStream(
            ctx.userId,
            ctx.bot.id,
            checked.relPath,
            sourceStream,
            options.maxBytes,
            ctx.signal,
          );
          return {
            status: "ok",
            output: `Copied ${humanSize(written.size)} from ${sourceLabel} to sandbox:/work/${written.relPath} (use "/work/${written.relPath}" in sandbox commands or send_file).`,
            truncated: false,
            taintSources: ["file"],
          };
        } catch (err) {
          await sourceStream.cancel().catch(() => {});
          const msg =
            err instanceof Error ? err.message : "failed to write to sandbox";
          const hint =
            options.workspaceDir(ctx) !== null
              ? ' (tip: pass to: "workspace" to copy directly into your Hub workspace instead)'
              : "";
          return toolError("copy_failed", `${msg}${hint}`);
        }
      }

      if (toVirtual === "workspace" && destWorkspaceDir) {
        const written = await writeScratchStream({
          rootDir: destWorkspaceDir,
          relPath: resolvedDestRel,
          source: sourceStream,
          maxBytes: options.maxBytes,
          signal: ctx.signal,
        });
        if (!written.ok) {
          await sourceStream.cancel().catch(() => {});
          return toolError(written.code, written.message);
        }
        return {
          status: "ok",
          output: `Copied ${humanSize(written.size)} from ${sourceLabel} to workspace: ${written.absPath} (relative: "${written.relPath}"; readable directly in your workspace and via send_file).`,
          truncated: false,
          taintSources: ["file"],
        };
      }

      if (destDeviceResolved && args.toPath) {
        try {
          const written = await options.sandboxFiles.writeDeviceStream({
            node: destDeviceResolved.node,
            deviceId: destDeviceResolved.device.id,
            path: args.toPath,
            sandbox: destDeviceResolved.sandbox,
            source: sourceStream,
            maxBytes: options.maxBytes,
            signal: ctx.signal,
          });
          return {
            status: "ok",
            output: `Copied ${humanSize(written.size)} from ${sourceLabel} to ${args.to}:${written.path}.`,
            truncated: false,
            taintSources: ["file"],
          };
        } catch (err) {
          await sourceStream.cancel().catch(() => {});
          const msg =
            err instanceof Error
              ? err.message
              : "failed to write to destination device";
          return toolError("copy_failed", msg);
        }
      }

      await sourceStream.cancel().catch(() => {});
      return toolError("copy_failed", "unsupported copy destination");
    },
  };
}
