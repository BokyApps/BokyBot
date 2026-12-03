import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeApprovalPolicy } from "../../packages/hub/src/runtimes/approval.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

test("runtime reads cannot use symlinks, traversal or another root spelling to reach protected data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runtime-security-"));
  dirs.push(dir);
  const cwd = join(dir, "workspace");
  const dataDir = join(dir, "data");
  await mkdir(cwd);
  await mkdir(dataDir);
  await symlink(dataDir, join(cwd, "innocent"));
  await symlink(cwd, join(dir, "alias"));
  const folders = { cwd, roots: [cwd], dataDir };
  for (const file_path of [
    "innocent/vault",
    "../data/vault",
    "./.ssh/id",
    "/var/run/docker.sock",
    "/run/podman/podman.sock",
  ]) {
    expect(
      await runtimeApprovalPolicy(
        { tool: "Read", risk: "read", args: { file_path } },
        folders,
      ),
    ).toMatchObject({ denied: true, readInsideRoots: false });
  }
  expect(
    await runtimeApprovalPolicy(
      { tool: "Read", risk: "read", args: { file_path: "docs/note" } },
      folders,
    ),
  ).toMatchObject({ denied: false, readInsideRoots: true });
  expect(
    await runtimeApprovalPolicy(
      {
        tool: "Bash",
        risk: "exec",
        args: { command: `cat<${cwd}/innocent/vault` },
      },
      folders,
    ),
  ).toMatchObject({ denied: true });
  expect(
    await runtimeApprovalPolicy(
      {
        tool: "Read",
        risk: "read",
        args: { file_path: join(dir, "alias", "note") },
      },
      folders,
    ),
  ).toMatchObject({ denied: false, readInsideRoots: true });
  expect(
    await runtimeApprovalPolicy(
      {
        tool: "Read",
        risk: "read",
        args: { file_path: join(dir, "elsewhere/note") },
      },
      folders,
    ),
  ).toMatchObject({ denied: false, readInsideRoots: false });
  expect(
    await runtimeApprovalPolicy(
      { tool: "Bash", risk: "read", args: { command: "cat note", cwd } },
      folders,
    ),
  ).toMatchObject({ risk: "exec", readInsideRoots: false });
  expect(
    await runtimeApprovalPolicy(
      { tool: "Bash", risk: "exec", args: { command: `cat ${dataDir}/vault` } },
      folders,
    ),
  ).toMatchObject({ denied: true });
});

test("OB-23: only a read or edit that stays in the bot's roots counts as its own files; a symlink out, a shell, or a relabelled tool taints the run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runtime-security-"));
  dirs.push(dir);
  const cwd = join(dir, "workspace");
  const outside = join(dir, "outside");
  await mkdir(cwd);
  await mkdir(outside);
  await symlink(outside, join(cwd, "door"));
  const folders = { cwd, roots: [cwd], dataDir: join(dir, "data") };
  const own = async (
    tool: string,
    risk: "read" | "write" | "exec",
    args: Record<string, unknown>,
  ) => (await runtimeApprovalPolicy({ tool, risk, args }, folders)).ownFiles;
  expect(await own("Read", "read", { file_path: "notes.md" })).toBe(true);
  expect(
    await own("Edit", "write", {
      file_path: "notes.md",
      old_string: "/etc/passwd",
      new_string: "x",
    }),
  ).toBe(true);
  // Through a symlink in the bot's own folder, out to somewhere else.
  expect(await own("Read", "read", { file_path: "door/page.md" })).toBe(false);
  expect(await own("Grep", "read", { pattern: "x", path: "door" })).toBe(false);
  // A shell that claims to be a read, and an edit that claims to be one.
  expect(await own("Bash", "read", { command: "cat notes.md" })).toBe(false);
  expect(await own("Edit", "read", { file_path: "notes.md" })).toBe(false);
  // A tool the Hub doesn't know, however it labels itself.
  expect(await own("WebFetch", "read", { url: "https://e.com" })).toBe(false);
  expect(await own("Read", "read", { file_path: "/etc/hosts" })).toBe(false);
  // A read that names no path is not one of the bot's files.
  expect(await own("Read", "read", {})).toBe(false);
});
