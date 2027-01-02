/**
 * Multi-user shared device nodes (`device_shares`): an owner shares one of their
 * paired devices with another Hub user at either `read_only` or `trusted` level,
 * scoped either to the `whole` device or strictly to specific `folders`.
 *
 * Security invariants:
 * - Only the device owner may share, edit, revoke, rename, or remove their device.
 * - Share ceiling always wins over the recipient's bot permissions (even YOLO).
 * - `read_only` allows only read/inspection tools; all writes/exec/shell/GUI/terminal/secrets fail closed.
 * - `scope === "folders"` allows only folder-confineable file tools strictly inside `allowedFolders`;
 *   all device-wide tools (`shell`, `sandbox`, `terminal_*`, `gui_*`, `app_open`, `coding_cli`,
 *   `browser`, `desktop`, `sudo`, `vault_run`, `secret_write_file`, MCP) fail closed.
 */
import { z } from "zod";
import { hasControlChars, LIMITS, Timestamp } from "./common.ts";
import { DeviceId, DeviceShareId, UserId } from "./ids.ts";

export const DEVICE_SHARE_LIMITS = {
  sharesPerDevice: 64,
  maxFolders: 32,
} as const;

export const DeviceShareLevel = z.enum(["read_only", "trusted"]);
export type DeviceShareLevel = z.infer<typeof DeviceShareLevel>;

export const DeviceShareScope = z.enum(["whole", "folders"]);
export type DeviceShareScope = z.infer<typeof DeviceShareScope>;

const PersonName = z.string().max(LIMITS.name);

export const DeviceShareFolder = z
  .string()
  .min(1)
  .max(LIMITS.sandboxPath)
  .refine((p) => !hasControlChars(p), "folder cannot contain control chars");
export type DeviceShareFolder = z.infer<typeof DeviceShareFolder>;

const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_DRIVE_REL_RE = /^[A-Za-z]:(?![\\/])/;

export interface DeviceShareFolderContext {
  home?: string | undefined;
  nodeHome?: string | undefined;
  hubDataDir?: string | undefined;
}

function splitSegments(raw: string): string[] {
  return raw
    .replaceAll("\\", "/")
    .split("/")
    .filter((s) => s.length > 0);
}

function segmentsWithin(
  prefix: readonly string[],
  target: readonly string[],
): boolean {
  return (
    prefix.length <= target.length &&
    prefix.every((seg, i) => seg === target[i])
  );
}

/**
 * Why a shared folder path is refused, or `null` if acceptable.
 * Accepts POSIX absolute paths (`/home/alice/Shared`) and Windows drive-letter
 * absolute paths (`C:\Users\Alice\Shared` or `C:/Users/Alice/Shared`).
 * Refuses relative paths, `~`, `.`/`..`, UNC/device paths, system/kernel/credential
 * folders, and home roots or parents of home roots. Lexical only: the node always
 * re-checks after `realpath`.
 */
export function deviceShareFolderRefusal(
  rawPath: string,
  ctx: DeviceShareFolderContext = {},
): string | null {
  if (
    !rawPath ||
    rawPath.length > LIMITS.sandboxPath ||
    hasControlChars(rawPath)
  ) {
    return "a shared folder must be a valid absolute path";
  }
  if (rawPath.startsWith("\\\\") || rawPath.startsWith("//")) {
    return "UNC and network paths cannot be shared";
  }
  if (WIN_DRIVE_REL_RE.test(rawPath)) {
    return "a shared folder must be an absolute path";
  }

  const isWin = WIN_DRIVE_ABS_RE.test(rawPath);
  const isPosix = rawPath.startsWith("/");
  if (!isWin && !isPosix) {
    return "a shared folder must be an absolute path";
  }

  const rawParts = rawPath.replaceAll("\\", "/").split("/").filter(Boolean);
  if (rawParts.some((s) => s === "." || s === "..")) {
    return "a shared folder cannot contain . or .. segments";
  }
  const lower = rawParts.map((s) => s.toLowerCase());
  if (lower.includes(".ssh")) {
    return "cannot share a .ssh folder";
  }

  if (isWin) {
    // lower[0] is e.g. "c:". Must have at least one folder below the drive root.
    if (lower.length <= 1) {
      return "cannot share a drive root folder";
    }
    const drive = lower[0] as string;
    const homes: string[][] = [];
    if (ctx.home && WIN_DRIVE_ABS_RE.test(ctx.home)) {
      homes.push(splitSegments(ctx.home).map((s) => s.toLowerCase()));
    }
    if (lower[1] === "users" && lower.length >= 3) {
      homes.push(lower.slice(0, 3));
    }
    if (homes.some((h) => segmentsWithin(lower, h))) {
      return "cannot share a home folder or a folder above one";
    }
    const winDenied: [string[], string][] = [
      [[drive, "windows"], "cannot share a system folder"],
      [[drive, "programdata", "docker"], "cannot share container engine data"],
      ...homes.flatMap((h): [string[], string][] => [
        [[...h, ".ssh"], "cannot share a .ssh folder"],
        [[...h, ".docker"], "cannot share container config"],
        [
          [...h, "appdata", "local", "bokybot"],
          "cannot share the node's config folder",
        ],
        [
          [...h, ".config", "bokybot-node"],
          "cannot share the node's config folder",
        ],
      ]),
    ];
    if (ctx.nodeHome && WIN_DRIVE_ABS_RE.test(ctx.nodeHome)) {
      winDenied.push([
        splitSegments(ctx.nodeHome).map((s) => s.toLowerCase()),
        "cannot share the node's config folder",
      ]);
    }
    if (ctx.hubDataDir && WIN_DRIVE_ABS_RE.test(ctx.hubDataDir)) {
      winDenied.push([
        splitSegments(ctx.hubDataDir).map((s) => s.toLowerCase()),
        "cannot share the Hub's data folder",
      ]);
    }
    return (
      winDenied.find(
        ([d]) => segmentsWithin(lower, d) || segmentsWithin(d, lower),
      )?.[1] ?? null
    );
  }

  // POSIX path validation (aligned with SB-02 `sandboxPathRefusal`).
  if (lower.length === 0) {
    return "cannot share the root folder";
  }
  const homes: string[][] = [
    ...(ctx.home?.startsWith("/")
      ? [splitSegments(ctx.home).map((s) => s.toLowerCase())]
      : []),
    ...(lower[0] === "home" || lower[0] === "users" ? [lower.slice(0, 2)] : []),
    ["root"],
    ["var", "root"],
    ["private", "var", "root"],
  ].filter((h) => h.length > 0);
  if (homes.some((h) => segmentsWithin(lower, h))) {
    return "cannot share a home folder or a folder above one";
  }
  const denied: [string[], string][] = [
    [["etc"], "cannot share the system config folder"],
    [["private", "etc"], "cannot share the system config folder"],
    [["proc"], "cannot share a kernel folder"],
    [["sys"], "cannot share a kernel folder"],
    [["dev"], "cannot share a kernel folder"],
    [["run"], "cannot share near the Docker socket"],
    [["var", "run"], "cannot share near the Docker socket"],
    [["private", "var", "run"], "cannot share near the Docker socket"],
    [["var", "lib", "docker"], "cannot share container engine data"],
    [["var", "snap", "docker"], "cannot share container engine data"],
    [["var", "lib", "containers"], "cannot share container engine data"],
    ...homes.flatMap((h): [string[], string][] => [
      [[...h, ".ssh"], "cannot share a .ssh folder"],
      [[...h, ".docker"], "cannot share near the Docker socket"],
      [
        [...h, ".local", "share", "docker"],
        "cannot share container engine data",
      ],
      [
        [...h, ".local", "share", "containers"],
        "cannot share container engine data",
      ],
      [
        [...h, ".config", "bokybot-node"],
        "cannot share the node's config folder",
      ],
    ]),
  ];
  if (ctx.nodeHome?.startsWith("/")) {
    denied.push([
      splitSegments(ctx.nodeHome).map((s) => s.toLowerCase()),
      "cannot share the node's config folder",
    ]);
  }
  if (ctx.hubDataDir?.startsWith("/")) {
    denied.push([
      splitSegments(ctx.hubDataDir).map((s) => s.toLowerCase()),
      "cannot share the Hub's data folder",
    ]);
  }
  return (
    denied.find(
      ([d]) => segmentsWithin(lower, d) || segmentsWithin(d, lower),
    )?.[1] ?? null
  );
}

/** Normalizes a validated folder path (collapses duplicate separators and drops trailing slash). */
export function normalizeDeviceShareFolder(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (WIN_DRIVE_ABS_RE.test(trimmed)) {
    const drive = trimmed.slice(0, 2);
    const sep = trimmed.includes("\\") ? "\\" : "/";
    const rest = trimmed
      .slice(2)
      .replaceAll("\\", "/")
      .replace(/\/+/g, "/")
      .replace(/\/+$/, "");
    if (!rest) return `${drive}${sep}`;
    return sep === "\\"
      ? `${drive}${rest.replaceAll("/", "\\")}`
      : `${drive}${rest}`;
  }
  const collapsed = trimmed.replace(/\/+/g, "/").replace(/\/+$/, "");
  return collapsed || "/";
}

/** Positive allowlists for device-share ceilings (fail-closed everywhere). */
export const DEVICE_SHARE_READ_ONLY_FILES_TOOLS: ReadonlySet<string> = new Set([
  "files_read",
  "files_list",
  "files_stat",
  "files_glob",
  "files_grep",
]);

export const DEVICE_SHARE_TRUSTED_FILES_TOOLS: ReadonlySet<string> = new Set([
  ...DEVICE_SHARE_READ_ONLY_FILES_TOOLS,
  "files_write",
  "files_edit",
]);

export const DEVICE_SHARE_READ_ONLY_WHOLE_TOOLS: ReadonlySet<string> = new Set([
  ...DEVICE_SHARE_READ_ONLY_FILES_TOOLS,
  "device_diagnostics",
]);

/**
 * Whether `tool` is permitted by a direct device share (`level`, `scope`).
 * Always fail-closed: any unknown, write, exec, shell, terminal, GUI, browser,
 * desktop, app_open, coding_cli, secret/vault, or MCP tool is denied under
 * `read_only` or `scope === "folders"`.
 */
export function isToolAllowedByDeviceShare(
  tool: string,
  share: Pick<DeviceShare, "level" | "scope">,
): boolean {
  if (share.level === "read_only") {
    return share.scope === "folders"
      ? DEVICE_SHARE_READ_ONLY_FILES_TOOLS.has(tool)
      : DEVICE_SHARE_READ_ONLY_WHOLE_TOOLS.has(tool);
  }
  if (share.scope === "folders") {
    return DEVICE_SHARE_TRUSTED_FILES_TOOLS.has(tool);
  }
  return true;
}

const DeviceShareBase = z.object({
  id: DeviceShareId,
  deviceId: DeviceId,
  ownerUserId: UserId,
  recipientUserId: UserId,
  level: DeviceShareLevel,
  scope: DeviceShareScope,
  /** Non-empty list when `scope === "folders"`, null when `scope === "whole"`. */
  allowedFolders: z
    .array(DeviceShareFolder)
    .min(1)
    .max(DEVICE_SHARE_LIMITS.maxFolders)
    .nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

/** A stored device-share grant (`device_shares`). */
export const DeviceShare = DeviceShareBase.superRefine((s, ctx) => {
  if (s.ownerUserId === s.recipientUserId) {
    ctx.addIssue({
      code: "custom",
      path: ["recipientUserId"],
      message: "cannot share a device with yourself",
    });
  }
  if (s.scope === "whole" && s.allowedFolders !== null) {
    ctx.addIssue({
      code: "custom",
      path: ["allowedFolders"],
      message: "whole-device shares cannot specify allowedFolders",
    });
  }
  if (s.scope === "folders") {
    if (!s.allowedFolders || s.allowedFolders.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allowedFolders"],
        message: "choose at least one folder for folder-scoped sharing",
      });
    }
  }
});
export type DeviceShare = z.infer<typeof DeviceShare>;

/** A device-share grant as the device owner sees it. */
export const DeviceShareView = DeviceShareBase.omit({
  ownerUserId: true,
}).extend({
  recipientName: PersonName,
});
export type DeviceShareView = z.infer<typeof DeviceShareView>;

/** Someone a device can be shared with. */
export const DeviceShareRecipient = z.object({
  userId: UserId,
  displayName: PersonName,
});
export type DeviceShareRecipient = z.infer<typeof DeviceShareRecipient>;

/** Compact recipient-side view of how a shared device was granted to them. */
export const DeviceShareAccess = z.object({
  ownerName: PersonName,
  level: DeviceShareLevel,
  scope: DeviceShareScope,
  allowedFolders: z
    .array(DeviceShareFolder)
    .max(DEVICE_SHARE_LIMITS.maxFolders)
    .optional(),
});
export type DeviceShareAccess = z.infer<typeof DeviceShareAccess>;

export const DeviceShareListParams = z.object({
  deviceId: DeviceId.optional(),
});
export type DeviceShareListParams = z.infer<typeof DeviceShareListParams>;

export const DeviceShareListResult = z.object({
  shares: z.array(DeviceShareView).max(4096),
  recipients: z.array(DeviceShareRecipient).max(1024),
});
export type DeviceShareListResult = z.infer<typeof DeviceShareListResult>;

export const DeviceShareUpsertParams = z
  .object({
    deviceId: DeviceId,
    recipientUserId: UserId,
    level: DeviceShareLevel,
    scope: DeviceShareScope.default("whole"),
    allowedFolders: z
      .array(DeviceShareFolder)
      .max(DEVICE_SHARE_LIMITS.maxFolders)
      .nullable()
      .optional(),
  })
  .superRefine((p, ctx) => {
    if (p.scope === "whole") {
      if (p.allowedFolders !== undefined && p.allowedFolders !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["allowedFolders"],
          message: "whole-device shares cannot specify folders",
        });
      }
      return;
    }
    if (!p.allowedFolders || p.allowedFolders.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allowedFolders"],
        message: "choose at least one folder to share",
      });
      return;
    }
    for (let i = 0; i < p.allowedFolders.length; i++) {
      const folder = p.allowedFolders[i];
      if (!folder) continue;
      const reason = deviceShareFolderRefusal(folder);
      if (reason) {
        ctx.addIssue({
          code: "custom",
          path: ["allowedFolders", i],
          message: reason,
        });
      }
    }
  });
export type DeviceShareUpsertParams = z.infer<typeof DeviceShareUpsertParams>;

export const DeviceShareRemoveParams = z.object({
  shareId: DeviceShareId,
});
export type DeviceShareRemoveParams = z.infer<typeof DeviceShareRemoveParams>;
