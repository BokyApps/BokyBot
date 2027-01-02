import { describe, expect, test } from "bun:test";
import {
  DEVICE_SHARE_LIMITS,
  DeviceShareUpsertParams,
  deviceShareFolderRefusal,
  isToolAllowedByDeviceShare,
  normalizeDeviceShareFolder,
} from "./device-shares.ts";
import { newId } from "./ids.ts";

describe("deviceShareFolderRefusal and normalizeDeviceShareFolder", () => {
  test("accepts valid POSIX and Windows absolute subfolders", () => {
    expect(deviceShareFolderRefusal("/home/alice/Shared")).toBeNull();
    expect(deviceShareFolderRefusal("/srv/projects/boky")).toBeNull();
    expect(deviceShareFolderRefusal("/mnt/media/photos")).toBeNull();
    expect(deviceShareFolderRefusal("C:\\Users\\Alice\\Shared")).toBeNull();
    expect(deviceShareFolderRefusal("D:/Projects/Docs")).toBeNull();
  });

  test("rejects relative paths, ~, traversal, UNC, roots, home dirs, and sensitive system/credential folders", () => {
    const refused = [
      "",
      "relative/path",
      "~/Shared",
      "/",
      "/home",
      "/home/alice",
      "/Users/alice",
      "/root",
      "/home/alice/Shared/../Secret",
      "/home/alice/./Shared",
      "/etc",
      "/etc/ssh",
      "/proc",
      "/sys",
      "/dev",
      "/run",
      "/var/run",
      "/var/lib/docker",
      "/home/alice/.ssh",
      "/home/alice/projects/.ssh",
      "/home/alice/.docker",
      "/home/alice/.config/bokybot-node",
      "//server/share/folder",
      "\\\\server\\share\\folder",
      "C:",
      "C:\\",
      "C:relative",
      "C:\\Windows",
      "C:\\Users\\Alice",
      "C:\\Users\\Alice\\.ssh",
      "/home/alice/Shared\u0000evil",
    ];
    for (const p of refused) {
      expect(
        deviceShareFolderRefusal(p, { home: "/home/alice" }),
      ).not.toBeNull();
    }
    expect(
      deviceShareFolderRefusal("/var/lib/bokybot/sub", {
        hubDataDir: "/var/lib/bokybot",
      }),
    ).not.toBeNull();
    expect(
      deviceShareFolderRefusal("/opt/node-cfg/keys", {
        nodeHome: "/opt/node-cfg",
      }),
    ).not.toBeNull();
  });

  test("normalizes duplicate slashes and trailing separators", () => {
    expect(normalizeDeviceShareFolder("  /home/alice//Shared/// ")).toBe(
      "/home/alice/Shared",
    );
    expect(normalizeDeviceShareFolder("C:\\Users\\Alice\\\\Shared\\")).toBe(
      "C:\\Users\\Alice\\Shared",
    );
    expect(normalizeDeviceShareFolder("D:/Work//Docs/")).toBe("D:/Work/Docs");
  });
});

describe("isToolAllowedByDeviceShare (fail-closed ceiling matrix)", () => {
  const readFiles = [
    "files_read",
    "files_list",
    "files_stat",
    "files_glob",
    "files_grep",
  ];
  const writeFiles = ["files_write", "files_edit"];
  const deviceWideTools = [
    "shell",
    "sandbox",
    "terminal_open",
    "terminal_send",
    "terminal_read",
    "terminal_close",
    "gui_screenshot",
    "gui_mouse",
    "gui_keyboard",
    "gui_windows",
    "gui_batch",
    "app_open",
    "coding_cli",
    "browser",
    "desktop",
    "vault_run",
    "secret_write_file",
    "mcp_github_issues",
    "unknown_future_tool",
  ];

  test("read_only + whole allows only read file tools and device_diagnostics", () => {
    const share = { level: "read_only" as const, scope: "whole" as const };
    for (const t of [...readFiles, "device_diagnostics"]) {
      expect(isToolAllowedByDeviceShare(t, share)).toBe(true);
    }
    for (const t of [...writeFiles, ...deviceWideTools]) {
      expect(isToolAllowedByDeviceShare(t, share)).toBe(false);
    }
  });

  test("read_only + folders allows ONLY read file tools (even device_diagnostics is denied)", () => {
    const share = { level: "read_only" as const, scope: "folders" as const };
    for (const t of readFiles) {
      expect(isToolAllowedByDeviceShare(t, share)).toBe(true);
    }
    for (const t of [...writeFiles, "device_diagnostics", ...deviceWideTools]) {
      expect(isToolAllowedByDeviceShare(t, share)).toBe(false);
    }
  });

  test("trusted + folders allows ONLY file read + write tools; all device-wide tools fail closed", () => {
    const share = { level: "trusted" as const, scope: "folders" as const };
    for (const t of [...readFiles, ...writeFiles]) {
      expect(isToolAllowedByDeviceShare(t, share)).toBe(true);
    }
    for (const t of ["device_diagnostics", ...deviceWideTools]) {
      expect(isToolAllowedByDeviceShare(t, share)).toBe(false);
    }
  });

  test("trusted + whole permits tools under recipient's own permissions", () => {
    const share = { level: "trusted" as const, scope: "whole" as const };
    for (const t of [
      ...readFiles,
      ...writeFiles,
      "device_diagnostics",
      ...deviceWideTools,
    ]) {
      expect(isToolAllowedByDeviceShare(t, share)).toBe(true);
    }
  });
});

describe("DeviceShareUpsertParams validation", () => {
  const deviceId = newId("device");
  const recipientUserId = newId("user");

  test("rejects allowedFolders on whole-device share and empty/invalid folders on folder-scoped share", () => {
    expect(
      DeviceShareUpsertParams.safeParse({
        deviceId,
        recipientUserId,
        level: "trusted",
        scope: "whole",
        allowedFolders: ["/home/alice/Shared"],
      }).success,
    ).toBe(false);

    expect(
      DeviceShareUpsertParams.safeParse({
        deviceId,
        recipientUserId,
        level: "read_only",
        scope: "folders",
        allowedFolders: [],
      }).success,
    ).toBe(false);

    expect(
      DeviceShareUpsertParams.safeParse({
        deviceId,
        recipientUserId,
        level: "read_only",
        scope: "folders",
        allowedFolders: ["/home/alice/.ssh"],
      }).success,
    ).toBe(false);

    const tooMany = Array.from(
      { length: DEVICE_SHARE_LIMITS.maxFolders + 1 },
      (_, i) => `/srv/share/dir-${i}`,
    );
    expect(
      DeviceShareUpsertParams.safeParse({
        deviceId,
        recipientUserId,
        level: "read_only",
        scope: "folders",
        allowedFolders: tooMany,
      }).success,
    ).toBe(false);

    expect(
      DeviceShareUpsertParams.safeParse({
        deviceId,
        recipientUserId,
        level: "trusted",
        scope: "folders",
        allowedFolders: ["/home/alice/Shared"],
      }).success,
    ).toBe(true);
  });
});
