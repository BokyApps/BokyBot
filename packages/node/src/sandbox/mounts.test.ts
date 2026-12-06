import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inside, type PathContext } from "../files/paths.ts";
import {
  canonicalMountPath,
  checkMounts,
  firmLinkSpellings,
  MAX_SANDBOX_MOUNTS,
  type MountContext,
  mountDenyReason,
  mountTarget,
} from "./mounts.ts";

const POSIX = process.platform !== "win32";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A temp tree: the device user's home, the node's own home in it, and a work folder. */
function tree(): {
  home: string;
  nodeHome: string;
  work: string;
  ctx: MountContext;
} {
  const home = mkdtempSync(join(tmpdir(), "sb04-home-"));
  dirs.push(home);
  const nodeHome = join(home, ".config", "bokybot-node");
  mkdirSync(nodeHome, { recursive: true });
  const work = join(home, "projects");
  mkdirSync(work, { recursive: true });
  return {
    home,
    nodeHome,
    work,
    ctx: {
      home,
      platform: process.platform,
      protectedPaths: [nodeHome],
    },
  };
}

test("a Windows UNC path is rejected before filesystem access", () => {
  const stat = spyOn(fs, "statSync");
  const result = checkMounts([{ host: "\\\\attacker\\share", ro: true }], {
    home: "C:\\Users\\u",
    platform: "win32",
    protectedPaths: [],
  });
  expect(result.ok).toBe(false);
  expect(result.ok === false && result.error.code).toBe("path_refused");
  expect(stat).not.toHaveBeenCalled();
  stat.mockRestore();
});

describe.skipIf(!POSIX)("SB-04 mount checks", () => {
  test("a plain folder is mounted at /mnt/1, then /mnt/2", () => {
    const t = tree();
    const other = join(t.home, "notes");
    mkdirSync(other);
    const result = checkMounts(
      [
        { host: t.work, ro: false },
        { host: other, ro: true },
      ],
      t.ctx,
    );
    expect(result).toEqual({
      ok: true,
      mounts: [
        { host: t.work, target: "/mnt/1", ro: false },
        { host: other, target: "/mnt/2", ro: true },
      ],
    });
  });

  test("the mounted path is the real path, so a symlink cannot swap it after the check", () => {
    const t = tree();
    const link = join(t.home, "link");
    symlinkSync(t.work, link, "dir");
    const result = checkMounts([{ host: link, ro: true }], t.ctx);
    expect(result).toEqual({
      ok: true,
      mounts: [{ host: t.work, target: "/mnt/1", ro: true }],
    });
  });

  test("a relative path, a missing folder and a file are each refused", () => {
    const t = tree();
    const file = join(t.home, "notes.txt");
    writeFileSync(file, "x");
    expect(checkMounts([{ host: "projects", ro: true }], t.ctx)).toEqual({
      ok: false,
      error: { code: "invalid_path", message: expect.any(String) },
    });
    expect(
      checkMounts([{ host: join(t.home, "gone"), ro: true }], t.ctx),
    ).toEqual({
      ok: false,
      error: { code: "not_found", message: expect.any(String) },
    });
    expect(checkMounts([{ host: file, ro: true }], t.ctx)).toEqual({
      ok: false,
      error: { code: "not_a_directory", message: expect.any(String) },
    });
  });

  test("the node's own config dir is refused: it is, contains and is contained by it", () => {
    const t = tree();
    const inside = join(t.nodeHome, "sub");
    mkdirSync(inside);
    const parent = join(t.home, ".config");
    for (const host of [t.nodeHome, inside, parent]) {
      const result = checkMounts([{ host, ro: true }], t.ctx);
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.error.code).toBe("path_protected");
    }
  });

  test("a symlink to the node's own home is refused too", () => {
    const t = tree();
    const link = join(t.home, "alias");
    symlinkSync(t.nodeHome, link, "dir");
    const result = checkMounts([{ host: link, ro: true }], t.ctx);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error.code).toBe("path_protected");
  });

  test("SB-02's deny-list refuses .ssh and the system folders", () => {
    const t = tree();
    const ssh = join(t.home, ".ssh");
    mkdirSync(ssh);
    for (const host of [ssh, "/etc", "/proc", "/var/run"]) {
      const result = checkMounts([{ host, ro: true }], t.ctx);
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.error.code).toBe("mount_refused");
    }
  });

  test("the home folder itself is refused: it holds the node's own config dir", () => {
    const t = tree();
    const result = checkMounts([{ host: t.home, ro: true }], t.ctx);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error.code).toBe("path_protected");
  });

  test("a folder inside the home is allowed: only the home itself is refused", () => {
    const t = tree();
    expect(checkMounts([{ host: t.work, ro: true }], t.ctx).ok).toBe(true);
  });

  test("the same folder twice is refused, so a read-only copy cannot be bypassed", () => {
    const t = tree();
    const result = checkMounts(
      [
        { host: t.work, ro: true },
        { host: t.work, ro: false },
      ],
      t.ctx,
    );
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error.code).toBe("mount_refused");
  });

  test("a read-only folder overlapping a read-write one is refused in either order, so it stays read-only", () => {
    const t = tree();
    const inner = join(t.work, "private");
    mkdirSync(inner);
    for (const [outerRo, innerRo] of [
      [false, true],
      [true, false],
    ] as const) {
      for (const order of [
        [
          { host: t.work, ro: outerRo },
          { host: inner, ro: innerRo },
        ],
        [
          { host: inner, ro: innerRo },
          { host: t.work, ro: outerRo },
        ],
      ]) {
        const result = checkMounts(order, t.ctx);
        expect(result.ok).toBe(false);
        expect(result.ok === false && result.error.code).toBe("mount_refused");
      }
    }
  });

  test("nested folders of the same kind may both be mounted", () => {
    const t = tree();
    const inner = join(t.work, "private");
    mkdirSync(inner);
    for (const ro of [true, false]) {
      const result = checkMounts(
        [
          { host: t.work, ro },
          { host: inner, ro },
        ],
        t.ctx,
      );
      expect(result.ok).toBe(true);
    }
  });

  test("a folder whose name would break the docker mount spec is refused", () => {
    // The `--mount` spec is CSV: a comma in the name would smuggle a second field
    // (`source=/etc`) past the deny-list.
    const t = tree();
    const tricky = join(t.home, "notes,source=/etc");
    mkdirSync(tricky, { recursive: true });
    const result = checkMounts([{ host: tricky, ro: true }], t.ctx);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error.code).toBe("invalid_path");
    expect(result.ok === false && result.error.message).not.toContain("notes");
  });

  test("the refusal names the rule, never the path", () => {
    const t = tree();
    const ssh = join(t.home, ".ssh");
    mkdirSync(ssh);
    const result = checkMounts([{ host: ssh, ro: true }], t.ctx);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).not.toContain(ssh);
    expect(result.error.message).not.toContain(t.home);
  });

  test("a symlinked credential directory protects its target and parent", () => {
    const t = tree();
    const external = mkdtempSync(join(tmpdir(), "sb04-keys-"));
    dirs.push(external);
    const target = join(external, "credential-store");
    const nested = join(target, "subfolder");
    mkdirSync(nested, { recursive: true });
    symlinkSync(target, join(t.home, ".ssh"), "dir");
    for (const host of [target, nested, external]) {
      const result = checkMounts([{ host, ro: true }], t.ctx);
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.error.code).toBe("mount_refused");
    }
  });
});

describe("SB-04 macOS firmlinks", () => {
  test("Data volume paths compare equal to their firmlink spelling", () => {
    expect(canonicalMountPath("/System/Volumes/Data/Users/u/project")).toBe(
      "/Users/u/project",
    );
    expect(canonicalMountPath("/Users/u/project")).toBe("/Users/u/project");
    const ctx: PathContext = {
      home: "/Users/u",
      platform: "darwin",
      pid: process.pid,
      protectedPaths: [],
    };
    const normal = canonicalMountPath("/Users/u/project");
    const data = canonicalMountPath("/System/Volumes/Data/Users/u/project");
    expect(inside(normal, data, ctx)).toBe(true);
    expect(inside(data, normal, ctx)).toBe(true);
  });

  test("a protected node home configured through the Data spelling protects both spellings", () => {
    expect(
      mountDenyReason("/Users/u/.config/bokybot", {
        home: "/Users/u",
        protectedPaths: ["/System/Volumes/Data/Users/u/.config/bokybot"],
      }),
    ).not.toBeNull();
    expect(
      mountDenyReason("/System/Volumes/Data/Users/u/.config/bokybot", {
        home: "/Users/u",
        protectedPaths: ["/Users/u/.config/bokybot"],
      }),
    ).not.toBeNull();
  });

  test("the firmlink spellings of a path are the path and the path without the link", () => {
    expect(firmLinkSpellings("/System/Volumes/Data/etc")).toEqual([
      "/System/Volumes/Data/etc",
      "/etc",
    ]);
    expect(firmLinkSpellings("/private/etc")).toEqual(["/private/etc", "/etc"]);
    expect(firmLinkSpellings("/srv/projects")).toEqual(["/srv/projects"]);
  });

  test("a folder reached through a firmlink is refused like the folder itself", () => {
    // `realpath` does not resolve a firmlink, so the check has to look at the spelling
    // behind it: /System/Volumes/Data/etc is /etc.
    expect(
      mountDenyReason("/System/Volumes/Data/etc", {
        home: "/home/u",
        protectedPaths: [],
      }),
    ).not.toBeNull();
    expect(
      mountDenyReason("/System/Volumes/Data/home/u/.ssh", {
        home: "/home/u",
        protectedPaths: [],
      }),
    ).not.toBeNull();
    expect(
      mountDenyReason("/System/Volumes/Data/srv/projects", {
        home: "/home/u",
        protectedPaths: [],
      }),
    ).toBeNull();
  });

  test("the Data volume root and its ancestors are refused", () => {
    expect(canonicalMountPath("/System/Volumes/Data")).toBe("/");
    for (const folder of [
      "/System/Volumes/Data",
      "/System/Volumes",
      "/System",
    ]) {
      expect(
        mountDenyReason(folder, { home: "/Users/u", protectedPaths: [] }),
      ).not.toBeNull();
    }
  });
});

describe("SB-04 mount targets", () => {
  test("the targets are /mnt/1, /mnt/2, ... in the order they were given", () => {
    expect(mountTarget(0)).toBe("/mnt/1");
    expect(mountTarget(1)).toBe("/mnt/2");
  });

  test("a call may not ask for more folders than the cap", () => {
    expect(MAX_SANDBOX_MOUNTS).toBe(16);
  });
});

test.skipIf(!POSIX)(
  "a folder with a symlinked parent is judged by its real path",
  () => {
    const t = tree();
    const link = join(t.home, "alias");
    symlinkSync(t.home, link, "dir");
    const result = checkMounts(
      [{ host: join(link, "projects"), ro: true }],
      t.ctx,
    );
    expect(result).toEqual({
      ok: true,
      mounts: [{ host: t.work, target: "/mnt/1", ro: true }],
    });
  },
);

test.skipIf(!POSIX)(
  "allowedSubpaths allows mounting hub-home/bokybot-projects/prj_1 while keeping dataDir, sibling attachments, and hub-node refused",
  () => {
    const dataDir = join(mkdtempSync(join(tmpdir(), "sb04-allow-")), "data");
    dirs.push(join(dataDir, ".."));
    const nodeHome = join(dataDir, "hub-node");
    const attachments = join(dataDir, "attachments");
    const hubHome = join(dataDir, "hub-home");
    const prjDir = join(hubHome, "bokybot-projects", "prj_1");
    mkdirSync(nodeHome, { recursive: true });
    mkdirSync(attachments, { recursive: true });
    mkdirSync(prjDir, { recursive: true });

    const ctx: MountContext = {
      home: hubHome,
      platform: "linux",
      protectedPaths: [nodeHome, dataDir],
      allowedSubpaths: [hubHome],
    };

    expect(mountDenyReason(prjDir, ctx)).toBeNull();
    expect(checkMounts([{ host: prjDir, ro: false }], ctx)).toMatchObject({
      ok: true,
    });
    expect(checkMounts([{ host: dataDir, ro: false }], ctx)).toMatchObject({
      ok: false,
      error: { code: "path_protected" },
    });
    expect(checkMounts([{ host: attachments, ro: false }], ctx)).toMatchObject({
      ok: false,
      error: { code: "path_protected" },
    });
    expect(checkMounts([{ host: nodeHome, ro: false }], ctx)).toMatchObject({
      ok: false,
      error: { code: "path_protected" },
    });
  },
);
