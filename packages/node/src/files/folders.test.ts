import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErrorCode, sandboxPathRefusal } from "@bokybot/protocol";
import {
  createFolderBrowser,
  folderError,
  validateFolderRoot,
} from "./folders.ts";

const cleanups: string[] = [];
afterEach(async () => {
  for (const path of cleanups.splice(0))
    await rm(path, { recursive: true, force: true });
});
async function setup() {
  const home = await mkdtemp(join(tmpdir(), "df22-home-"));
  const outside = await mkdtemp(join(tmpdir(), "df22-outside-"));
  cleanups.push(home, outside);
  await Promise.all([
    mkdir(join(home, "Zoo")),
    mkdir(join(home, "Alpha")),
    mkdir(join(home, ".hidden")),
    mkdir(join(home, ".ssh")),
    mkdir(join(home, "private")),
    writeFile(join(home, "secret.txt"), "private contents"),
    symlink(outside, join(home, "escape")),
    symlink(join(home, "Alpha"), join(home, "link")),
    symlink(join(home, "secret.txt"), join(home, "file-link")),
  ]);
  const browser = createFolderBrowser({
    home,
    platform: process.platform,
    pid: process.pid,
    protectedPaths: [join(home, "private")],
  });
  return { home, outside, browser };
}

test("the picker lists only sorted directories, hides hidden and protected directories, and follows safe symlinks", async () => {
  const { browser, home } = await setup();
  expect(await browser.listDirs("~")).toEqual({
    path: home,
    parent: null,
    entries: [
      { name: "Alpha", path: join(home, "Alpha") },
      { name: "Zoo", path: join(home, "Zoo") },
      { name: "link", path: join(home, "Alpha") },
    ],
    truncated: false,
  });
  expect(
    (await browser.listDirs("~", true)).entries.map((e) => e.name),
  ).toEqual([".hidden", "Alpha", "Zoo", "link"]);
  expect((await browser.listDirs("link")).path).toBe(join(home, "Alpha"));
  expect((await browser.listDirs("Alpha")).parent).toBe(home);
});

test("traversal and symlink escapes are refused without listing or creating anything outside home", async () => {
  const { browser, outside } = await setup();
  for (const path of [
    "..",
    "../sibling",
    "escape",
    "escape/..",
    ".ssh",
    "private",
  ]) {
    await expect(browser.listDirs(path)).rejects.toMatchObject({
      message: "not allowed",
    });
    await expect(browser.mkdir(path, "new")).rejects.toMatchObject({
      message: "not allowed",
    });
  }
  await expect(stat(join(outside, "new"))).rejects.toThrow();
  await expect(browser.listDirs("missing")).rejects.toMatchObject({
    message: "not found",
  });
});

test("an owner can browse and create in a permitted folder outside home without following symlinks out of that folder", async () => {
  const { browser, home, outside } = await setup();
  const project = join(outside, "project");
  await mkdir(project);
  await writeFile(join(outside, "file.txt"), "not a directory");
  await symlink(project, join(outside, "link"));
  await symlink(join(home, "Alpha"), join(outside, "escape"));
  expect((await browser.listDirs(outside)).entries).toEqual([
    { name: "link", path: project },
    { name: "project", path: project },
  ]);
  expect((await browser.listDirs(project)).parent).toBe(outside);
  expect(await browser.mkdir(outside, "New folder")).toEqual({
    path: join(outside, "New folder"),
  });
  expect((await stat(join(outside, "New folder"))).isDirectory()).toBe(true);
});

test("new folders are private, never overwrite an existing file, and reject path or control characters in names", async () => {
  const { browser, home } = await setup();
  for (const name of [
    "",
    ".",
    "..",
    "../escape",
    "a/b",
    "a\\b",
    "x..y",
    "bad\nname",
    "bad\u0000name",
    "C:drive",
    "trailing.",
    "trailing ",
  ]) {
    await expect(browser.mkdir("~", name)).rejects.toMatchObject({
      message: "not allowed",
    });
  }
  expect(await browser.mkdir("~", "New folder")).toEqual({
    path: join(home, "New folder"),
  });
  expect((await stat(join(home, "New folder"))).mode & 0o777).toBe(0o700);
  await expect(browser.mkdir("~", "secret.txt")).rejects.toThrow();
  expect(await readFile(join(home, "secret.txt"), "utf8")).toBe(
    "private contents",
  );
});

test("large directories return the first 500 names in stable order and report truncation", async () => {
  const { browser, home } = await setup();
  await Promise.all(
    Array.from({ length: 501 }, (_, i) =>
      mkdir(join(home, `dir-${String(i).padStart(3, "0")}`)),
    ),
  );
  const listed = await browser.listDirs("~");
  expect(listed.entries).toHaveLength(500);
  expect(listed.truncated).toBe(true);
  expect(listed.entries[0]?.name).toBe("Alpha");
  expect(listed.entries[499]?.name).toBe("dir-497");
});

test("browse roots refuse every system prefix, ancestors, data and credentials, including realpath aliases", async () => {
  const { home, outside } = await setup();
  const data = join(outside, "app", "data");
  await mkdir(data, { recursive: true });
  const ctx = {
    home,
    platform: process.platform,
    pid: process.pid,
    protectedPaths: [data],
  };
  for (const path of [
    "/",
    "/etc",
    "/root",
    "/proc",
    "/sys",
    "/dev",
    "/run",
    "/var/run",
    "/var",
    "/home",
    "relative",
    `${home}/..`,
    data,
    join(data, "nested"),
    join(outside, "app"),
    `${home}/.ssh`,
    `${home}/.docker`,
    `${home}/.local/share/docker`,
    "/var/lib/docker",
    "/var/lib/containers",
  ]) {
    await expect(validateFolderRoot(path, ctx, true)).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
  }
  for (const [name, target] of [
    ["system", "/etc"],
    ["data", data],
    ["credential", join(home, ".ssh")],
  ] as const) {
    const alias = join(home, name);
    await symlink(target, alias);
    await expect(validateFolderRoot(alias, ctx)).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
  }
  expect(await validateFolderRoot(home, ctx)).toEqual({
    path: home,
    unreadable: false,
  });
  expect(sandboxPathRefusal("/home/alex")).toBeTruthy();
  expect(sandboxPathRefusal("/home/alex/projects/demo")).toBeNull();
});

test("a chosen root bounds parent navigation, traversal and symlinks on every list and mkdir", async () => {
  const { browser, home, outside } = await setup();
  await mkdir(join(outside, "project"));
  await symlink(home, join(outside, "escape"));
  expect((await browser.listDirs("~", false, outside)).parent).toBeNull();
  expect(
    (await browser.listDirs(join(outside, "project"), false, outside)).parent,
  ).toBe(outside);
  expect(
    (await browser.listDirs(outside, false, outside)).entries.map(
      (e) => e.name,
    ),
  ).toEqual(["project"]);
  for (const path of [
    home,
    `${outside}/../${outside.split("/").at(-1)}`,
    join(outside, "escape"),
  ]) {
    await expect(browser.listDirs(path, false, outside)).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
    await expect(browser.mkdir(path, "New", outside)).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
  }
  const root = join(outside, "project");
  await rm(root, { recursive: true });
  await symlink("/etc", root);
  await expect(browser.listDirs("~", false, root)).rejects.toMatchObject({
    code: ErrorCode.Forbidden,
  });
  await expect(browser.mkdir("~", "New", root)).rejects.toMatchObject({
    code: ErrorCode.Forbidden,
  });
});

test("a home that is a symlink lists, stops parent navigation at itself and creates folders, without following symlinks out of it", async () => {
  const base = await mkdtemp(join(tmpdir(), "df41-"));
  cleanups.push(base);
  const real = join(await realpath(base), "srv-alice");
  const home = join(base, "home-alice");
  await mkdir(join(real, "Alpha", "Nested"), { recursive: true });
  await mkdir(join(base, "outside"));
  await symlink(real, home);
  await symlink(join(base, "outside"), join(real, "escape"));
  const browser = createFolderBrowser({
    home,
    platform: process.platform,
    pid: process.pid,
    protectedPaths: [],
  });
  expect(await browser.listDirs("~")).toEqual({
    path: real,
    parent: null,
    entries: [{ name: "Alpha", path: join(real, "Alpha") }],
    truncated: false,
  });
  // The UI navigates by the canonical paths a listing returns, or a typed one.
  for (const path of ["Alpha", join(home, "Alpha"), join(real, "Alpha")]) {
    expect(await browser.listDirs(path)).toMatchObject({
      path: join(real, "Alpha"),
      parent: real,
      entries: [{ name: "Nested", path: join(real, "Alpha", "Nested") }],
    });
  }
  expect((await browser.listDirs(real)).parent).toBeNull();
  expect(await browser.mkdir("~", "New")).toEqual({ path: join(real, "New") });
  expect(await browser.mkdir(join(home, "Alpha"), "Sub")).toEqual({
    path: join(real, "Alpha", "Sub"),
  });
  expect((await stat(join(real, "Alpha", "Sub"))).isDirectory()).toBe(true);
  for (const path of ["escape", join(home, "escape"), "..", `${home}/..`]) {
    await expect(browser.listDirs(path)).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
    await expect(browser.mkdir(path, "x")).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
  }
  await expect(stat(join(base, "outside", "x"))).rejects.toThrow();
});

test("a root that is a symlink to an allowed folder browses by either name, stops at the root and still refuses escapes", async () => {
  const { browser, home, outside } = await setup();
  const project = join(await realpath(outside), "project");
  const link = join(outside, "project-link");
  await mkdir(join(project, "src"), { recursive: true });
  await symlink(project, link);
  await symlink(home, join(project, "escape"));
  expect(await browser.listDirs("~", false, link)).toEqual({
    path: project,
    parent: null,
    entries: [{ name: "src", path: join(project, "src") }],
    truncated: false,
  });
  for (const path of [join(link, "src"), join(project, "src")])
    expect((await browser.listDirs(path, false, link)).parent).toBe(project);
  expect((await browser.listDirs(link, false, link)).parent).toBeNull();
  expect(await browser.mkdir(join(link, "src"), "New", link)).toEqual({
    path: join(project, "src", "New"),
  });
  for (const path of [join(link, "escape"), join(project, "escape"), home]) {
    await expect(browser.listDirs(path, false, link)).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
    await expect(browser.mkdir(path, "x", link)).rejects.toMatchObject({
      code: ErrorCode.Forbidden,
    });
  }
  await expect(stat(join(home, "x"))).rejects.toThrow();
});

test("permission errors have a distinct safe code for both EACCES and EPERM", () => {
  for (const code of ["EACCES", "EPERM"]) {
    const result = folderError(
      Object.assign(new Error("private path or secret"), { code }),
    );
    expect(result.code).toBe(ErrorCode.PermissionDenied);
    expect(result.message).toBe("folder permission denied");
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an unreadable root can be saved as pending but never lists as empty, and works after an OS permission change",
  async () => {
    const { home, outside, browser } = await setup();
    const locked = join(outside, "locked");
    await mkdir(join(locked, "nested"), { recursive: true });
    const ctx = {
      home,
      platform: process.platform,
      pid: process.pid,
      protectedPaths: [],
    };
    await chmod(locked, 0);
    try {
      expect(await validateFolderRoot(locked, ctx, true)).toEqual({
        path: locked,
        unreadable: true,
      });
      expect(
        await validateFolderRoot(join(locked, "nested"), ctx, true),
      ).toEqual({ path: join(locked, "nested"), unreadable: true });
      await expect(
        browser.listDirs(locked, false, locked),
      ).rejects.toMatchObject({ code: ErrorCode.PermissionDenied });
    } finally {
      await chmod(locked, 0o700);
    }
    expect((await browser.listDirs(locked, false, locked)).entries).toEqual([
      { name: "nested", path: join(locked, "nested") },
    ]);
  },
);

test("allowedSubpaths lets validateFolderRoot and folder browser browse hub-home/bokybot-projects while keeping dataDir and hub-node off limits", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "df22-allowed-")));
  cleanups.push(root);
  const nodeHome = join(root, "hub-node");
  const hubHome = join(root, "hub-home");
  const projects = join(hubHome, "bokybot-projects");
  await Promise.all([
    mkdir(nodeHome, { recursive: true }),
    mkdir(projects, { recursive: true }),
  ]);
  await writeFile(join(root, "vault.key"), "secret");
  await symlink(join(root, "vault.key"), join(projects, "key-link"));

  const ctx = {
    home: hubHome,
    platform: process.platform,
    pid: process.pid,
    protectedPaths: [nodeHome, root],
    allowedSubpaths: [hubHome],
  };
  expect(await validateFolderRoot(projects, ctx)).toEqual({
    path: projects,
    unreadable: false,
  });
  await expect(validateFolderRoot(root, ctx)).rejects.toThrow(/not allowed/);
  await expect(validateFolderRoot(nodeHome, ctx)).rejects.toThrow(
    /not allowed/,
  );

  const browser = createFolderBrowser(ctx);
  expect((await browser.listDirs("~")).entries).toEqual([
    { name: "bokybot-projects", path: projects },
  ]);
  await expect(browser.listDirs(root)).rejects.toThrow(/not allowed/);
  await expect(browser.listDirs(nodeHome)).rejects.toThrow(/not allowed/);
});
