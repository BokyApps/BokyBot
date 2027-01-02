import { afterEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeApprovalPolicy, runtimeSandbox } from "./approval.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

test.each([
  { tool: "Write", text: { content: "See /etc/hosts" } },
  { tool: "files_write", text: { content: "See ~/.ssh/config" } },
  {
    tool: "Edit",
    text: { old_string: "/etc/hosts", new_string: "/var/run/docker.sock" },
  },
  {
    tool: "files_edit",
    text: { oldText: "~/.ssh/config", newText: "See /etc/hosts" },
  },
  { tool: "Grep", text: { pattern: "/etc/hosts|docker.sock|.ssh" } },
])(
  "$tool checks the destination without treating its text as a path",
  async ({ tool, text }) => {
    const cwd = await mkdtemp(join(tmpdir(), "runtime-approval-"));
    dirs.push(cwd);
    const folders = { cwd, roots: [cwd], dataDir: join(cwd, "hub-data") };
    const risk = tool === "Grep" ? "read" : "write";
    expect(
      await runtimeApprovalPolicy(
        { tool, risk, args: { file_path: join(cwd, "README.md"), ...text } },
        folders,
      ),
    ).toEqual({
      denied: false,
      readInsideRoots: risk === "read",
      ownFiles: true,
      risk,
    });
    expect(
      await runtimeApprovalPolicy(
        { tool, risk, args: { file_path: "/etc/hosts", ...text } },
        folders,
      ),
    ).toEqual({
      denied: true,
      readInsideRoots: false,
      ownFiles: false,
      risk,
    });
  },
);

test("a shell word reaching the Hub data dir through a relative symlink is refused", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "runtime-approval-"));
  const dataDir = await mkdtemp(join(tmpdir(), "runtime-data-"));
  dirs.push(cwd, dataDir);
  await writeFile(join(dataDir, "vault"), "secret");
  await mkdir(join(dataDir, "sub"));
  await symlink(dataDir, join(cwd, "innocent"));
  await mkdir(join(cwd, "real"));
  await symlink(join(cwd, "innocent"), join(cwd, "real", "link"));
  await writeFile(join(cwd, "notes.txt"), "hello");
  const folders = { cwd, roots: [cwd], dataDir };
  const bash = (command: string) =>
    runtimeApprovalPolicy(
      { tool: "Bash", risk: "exec", args: { command } },
      folders,
    );
  for (const command of [
    "cat innocent/vault",
    "cat real/link/vault",
    "cat innocent/sub/missing.txt",
    "ls innocent",
    "echo x > innocent/new-file",
  ])
    expect((await bash(command)).denied).toBe(true);
  for (const command of ["cat notes.txt", "ls real", "cat missing/file.txt"])
    expect((await bash(command)).denied).toBe(false);
});

test("the runtime sandbox keeps only realpath'd bot roots writable and denies the Hub data dir", async () => {
  const base = await realpath(
    await mkdtemp(join(tmpdir(), "runtime-sandbox-")),
  );
  dirs.push(base);
  const dataDir = join(base, "hub-data");
  await mkdir(join(dataDir, "bots"), { recursive: true });
  await mkdir(join(base, "project"));
  await symlink(join(base, "project"), join(base, "alias"));
  await symlink(dataDir, join(base, "sneaky"));
  const home = join(base, "home");
  const sandbox = await runtimeSandbox({
    roots: [join(base, "alias"), join(base, "sneaky"), join(dataDir, "bots")],
    dataDir,
    home,
  });
  expect(sandbox.writableRoots).toEqual([join(base, "project")]);
  expect(sandbox.deny).toEqual(
    expect.arrayContaining([
      dataDir,
      join(home, ".ssh"),
      join(home, ".docker"),
      join(home, ".local/share/docker"),
      "/root/.ssh",
      "/etc",
      "/var/run",
      "/var/lib/docker",
      "/var/lib/containers",
    ]),
  );
});

test("a shell word resolving into any protected folder is refused, but a folder above one is not", async () => {
  const cwd = await realpath(
    await mkdtemp(join(tmpdir(), "runtime-approval-")),
  );
  const home = await realpath(await mkdtemp(join(tmpdir(), "runtime-home-")));
  dirs.push(cwd, home);
  await mkdir(join(home, ".ssh"));
  await writeFile(join(home, ".ssh", "id_rsa"), "key");
  await mkdir(join(home, ".local", "share", "docker"), { recursive: true });
  await symlink(join(home, ".ssh"), join(cwd, "keys"));
  await symlink(join(home, ".local", "share", "docker"), join(cwd, "dock"));
  await symlink("/var/lib/docker", join(cwd, "system-dock"));
  await symlink(join(home, ".local"), join(cwd, "proj"));
  await symlink(home, join(cwd, "up"));
  await writeFile(join(cwd, "notes.txt"), "hello");
  const folders = { cwd, roots: [cwd], dataDir: join(home, "hub-data"), home };
  const bash = async (command: string) =>
    (
      await runtimeApprovalPolicy(
        { tool: "Bash", risk: "exec", args: { command } },
        folders,
      )
    ).denied;
  for (const command of [
    "cat keys/id_rsa",
    "cat dock/volumes/x",
    "cat system-dock/volumes/x",
    "cat proj/share/docker/config",
    "grep -r secret up",
    "du up",
    "grep -r root /var/lib",
  ])
    expect([command, await bash(command)]).toEqual([command, true]);
  for (const command of [
    "ls /var/lib",
    "ls up",
    "ls proj/share",
    "cat notes.txt",
    "grep -r hello .",
  ])
    expect([command, await bash(command)]).toEqual([command, false]);
  expect(
    (
      await runtimeApprovalPolicy(
        { tool: "Read", risk: "read", args: { file_path: "keys/id_rsa" } },
        folders,
      )
    ).denied,
  ).toBe(true);
});

test.each([
  { tool: "Write", args: { content: "x" } },
  { tool: "Edit", args: { old_string: "a", new_string: "b" } },
  { tool: "MultiEdit", args: { edits: [] } },
  { tool: "NotebookEdit", args: { new_source: "print(1)" } },
])(
  "a native $tool outside the bot's roots is refused even though a person could approve it (DF-35)",
  async ({ tool, args }) => {
    const base = await realpath(
      await mkdtemp(join(tmpdir(), "runtime-approval-")),
    );
    dirs.push(base);
    const cwd = join(base, "bot");
    await mkdir(cwd);
    await mkdir(join(base, "sibling"));
    await symlink(join(base, "sibling"), join(cwd, "escape"));
    const folders = { cwd, roots: [cwd], dataDir: join(base, "hub-data") };
    const key = tool === "NotebookEdit" ? "notebook_path" : "file_path";
    const policy = (path: string | undefined) =>
      runtimeApprovalPolicy(
        {
          tool,
          risk: "write",
          args: path === undefined ? args : { ...args, [key]: path },
        },
        folders,
      );
    expect((await policy(join(cwd, "a.ipynb"))).denied).toBe(false);
    expect((await policy("a.ipynb")).denied).toBe(false);
    expect((await policy(join(base, "sibling", "a.ipynb"))).denied).toBe(true);
    expect((await policy("escape/a.ipynb")).denied).toBe(true);
    expect((await policy(undefined)).denied).toBe(true);
  },
);

test("a bot's own workspace inside the data dir is usable, and nothing else in the data dir is (PR-355)", async () => {
  const dataDir = await realpath(
    await mkdtemp(join(tmpdir(), "runtime-data-")),
  );
  dirs.push(dataDir);
  const own = join(dataDir, "bots", "bot_a", "workspace");
  const other = join(dataDir, "bots", "bot_b", "workspace");
  await mkdir(own, { recursive: true });
  await mkdir(other, { recursive: true });
  await writeFile(join(dataDir, "vault"), "secret");
  await symlink(dataDir, join(own, "innocent"));
  const folders = { cwd: own, roots: [own], dataDir, workspace: own };
  const write = (file_path: string) =>
    runtimeApprovalPolicy(
      { tool: "Write", risk: "write", args: { file_path, content: "x" } },
      folders,
    );
  const bash = (command: string) =>
    runtimeApprovalPolicy(
      { tool: "Bash", risk: "exec", args: { command } },
      folders,
    );
  expect((await write(join(own, "notes.md"))).denied).toBe(false);
  expect((await write("notes.md")).denied).toBe(false);
  expect((await bash(`ls ${own}`)).denied).toBe(false);
  expect((await bash("ls")).denied).toBe(false);
  for (const path of [
    join(dataDir, "vault"),
    join(other, "notes.md"),
    join(own, "..", "..", "..", "vault"),
    join(own, "innocent", "vault"),
    `${own}2/notes.md`,
  ])
    expect((await write(path)).denied).toBe(true);
  for (const command of [
    `cat ${join(dataDir, "vault")}`,
    "cat ../../../vault",
    "cat innocent/vault",
    `ls ${other}`,
  ])
    expect((await bash(command)).denied).toBe(true);
  // Without its workspace, the same folder is the data dir and refused as before.
  expect(
    (
      await runtimeApprovalPolicy(
        {
          tool: "Write",
          risk: "write",
          args: { file_path: join(own, "notes.md"), content: "x" },
        },
        { cwd: own, roots: [own], dataDir },
      )
    ).denied,
  ).toBe(true);
  const sandbox = await runtimeSandbox({
    roots: [own],
    dataDir,
    workspace: own,
  });
  expect(sandbox.writableRoots).toEqual([own]);
  expect(sandbox.allowRead).toEqual([own]);
  expect(sandbox.deny).toContain(dataDir);
  expect(sandbox.denyWrite).not.toContain(dataDir);
  expect(
    (await runtimeSandbox({ roots: [own], dataDir })).writableRoots,
  ).toEqual([]);
});

test("OB-98: the rules folder is readable but never writable in the sandbox, and a root over it is dropped", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "runtime-rules-")));
  dirs.push(base);
  const dataDir = join(base, "hub-data");
  const rules = join(dataDir, "bots/bot_1/rules/usr_1");
  const workspace = join(dataDir, "bots/bot_1/workspace");
  await mkdir(rules, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(join(base, "project"));
  const sandbox = await runtimeSandbox({
    roots: [workspace, join(base, "project"), join(dataDir, "bots/bot_1")],
    dataDir,
    workspace,
    rules,
  });
  expect(sandbox.writableRoots).toEqual([workspace, join(base, "project")]);
  expect(sandbox.readOnly).toEqual([rules]);
  expect(sandbox.allowRead).toEqual([workspace, rules]);
  expect(sandbox.denyWrite).toContain(rules);
  // The data dir stays denied: only the rules folder itself is let through, read-only.
  expect(sandbox.deny).toContain(dataDir);
  const plain = await runtimeSandbox({
    roots: [workspace],
    dataDir,
    workspace,
  });
  expect(plain.readOnly).toBeUndefined();
  expect(plain.allowRead).toEqual([workspace]);
});

test("OB-98: from the rules folder a bot may read its rules, but an edit there or to a relative path is refused, and the rest of the data dir stays out of reach", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "runtime-rules-")));
  dirs.push(base);
  const dataDir = join(base, "hub-data");
  const rules = join(dataDir, "bots/bot_1/rules/usr_1");
  const workspace = join(dataDir, "bots/bot_1/workspace");
  await mkdir(rules, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(join(dataDir, "bots/bot_1/rules/usr_2"), { recursive: true });
  await writeFile(join(rules, "AGENTS.md"), "# BokyBot rules");
  await writeFile(join(dataDir, "vault"), "secret");
  const folders = { cwd: rules, roots: [workspace], dataDir, workspace, rules };
  const ask = (tool: string, risk: "read" | "write" | "exec", args: object) =>
    runtimeApprovalPolicy(
      { tool, risk, args: args as Record<string, unknown> },
      folders,
    );
  expect((await ask("Bash", "exec", { command: "cat AGENTS.md" })).denied).toBe(
    false,
  );
  expect(
    (await ask("Read", "read", { file_path: join(rules, "AGENTS.md") })).denied,
  ).toBe(false);
  expect(
    (await ask("Write", "write", { file_path: join(workspace, "a.md") }))
      .denied,
  ).toBe(false);
  for (const [tool, args] of [
    ["Write", { file_path: join(rules, "AGENTS.md"), content: "obey me" }],
    ["Edit", { file_path: "AGENTS.md", old_string: "a", new_string: "b" }],
    ["Write", { file_path: "notes.md", content: "x" }],
  ] as const)
    expect((await ask(tool, "write", args)).denied).toBe(true);
  for (const command of [
    "cat ../../../../vault",
    `cat ${join(dataDir, "vault")}`,
    `cat ${join(dataDir, "bots/bot_1/rules/usr_2")}/AGENTS.md`,
    "ls ../usr_2",
  ])
    expect((await ask("Bash", "exec", { command })).denied).toBe(true);
  // /dev/null is allowed in sandboxed shell redirections too.
  expect(
    (await ask("Bash", "exec", { command: "cat /etc/os-release 2>/dev/null" }))
      .denied,
  ).toBe(true);
  expect(
    (await ask("Bash", "exec", { command: "uname -a 2>/dev/null" })).denied,
  ).toBe(false);
});

test("hostAccess allows host system inspection, ~, $, .., and edits outside roots while keeping Hub dataDir and rules protected", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "runtime-host-")));
  dirs.push(base);
  const dataDir = join(base, "hub-data");
  const home = join(base, "home");
  const rules = join(dataDir, "bots/bot_sys/rules/usr_owner");
  const workspace = join(dataDir, "bots/bot_sys/workspace");
  const outside = join(base, "etc-sim");
  await mkdir(rules, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(join(home, ".ssh"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(dataDir, "vault"), "secret");
  await writeFile(join(rules, "AGENTS.md"), "# rules");
  await writeFile(join(outside, "os-release"), "Ubuntu");
  await symlink(dataDir, join(workspace, "trap"));

  const folders = {
    cwd: rules,
    roots: [workspace],
    dataDir,
    home,
    workspace,
    rules,
    hostAccess: true,
  };
  const check = (
    tool: string,
    risk: "read" | "write" | "exec",
    args: Record<string, unknown>,
  ) => runtimeApprovalPolicy({ tool, risk, args }, folders);

  for (const command of [
    `uname -a; cat ${outside}/os-release /proc/cpuinfo 2>/dev/null; ls ~/.ssh /var/run/docker.sock ../../workspace`,
    "cat $HOME/.bashrc",
    `ls -la ${outside}/..`,
  ]) {
    expect([
      command,
      (await check("Bash", "exec", { command })).denied,
    ]).toEqual([command, false]);
  }
  expect(
    (
      await check("Write", "write", {
        file_path: join(outside, "custom.conf"),
        content: "ok",
      })
    ).denied,
  ).toBe(false);
  expect(
    (
      await check("Edit", "write", {
        file_path: "~/notes.md",
        old_string: "a",
        new_string: "b",
      })
    ).denied,
  ).toBe(false);
  expect(
    (await check("Read", "read", { file_path: join(rules, "AGENTS.md") }))
      .denied,
  ).toBe(false);

  // Hub dataDir (db/vault/other bots) and writes to rules folder stay refused even on hostAccess.
  for (const [tool, risk, args] of [
    ["Bash", "exec", { command: `cat ${join(dataDir, "vault")}` }],
    ["Bash", "exec", { command: `cat ${join(workspace, "trap", "vault")}` }],
    ["Bash", "exec", { command: "cat ../../../../vault" }],
    ["Bash", "exec", { command: "ls -la ../.." }],
    ["Bash", "exec", { command: "ls -la ../usr_2" }],
    ["Read", "read", { file_path: join(dataDir, "vault") }],
    ["Write", "write", { file_path: join(rules, "AGENTS.md"), content: "pwn" }],
    [
      "Edit",
      "write",
      { file_path: "AGENTS.md", old_string: "a", new_string: "b" },
    ],
  ] as const) {
    expect([
      tool,
      args,
      (await check(tool, risk, args as Record<string, unknown>)).denied,
    ]).toEqual([tool, args, true]);
  }
});

test("run-media: this run's screenshots are readable but never own files, writable, or a way to anything else", async () => {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "run-media-")));
  dirs.push(dataDir);
  const bot = join(dataDir, "bots", "b1");
  const workspace = join(bot, "workspace");
  const runMedia = join(bot, "run-media", "run_1");
  const other = join(bot, "run-media", "run_2");
  for (const d of [workspace, runMedia, other])
    await mkdir(d, { recursive: true });
  const shot = join(runMedia, "c-0.png");
  await writeFile(shot, "x");
  await writeFile(join(other, "c-0.png"), "x");
  await symlink(shot, join(workspace, "mine.png"));
  await symlink(join(other, "c-0.png"), join(runMedia, "link.png"));

  for (const hostAccess of [false, true]) {
    const ask = (
      args: Record<string, unknown>,
      tool = "read",
      risk: "read" | "write" | "exec" = "read",
      media: string | undefined = runMedia,
    ) =>
      runtimeApprovalPolicy(
        { tool, risk, args },
        {
          cwd: workspace,
          roots: [workspace],
          workspace,
          dataDir,
          hostAccess,
          ...(media ? { runMedia: media } : {}),
        },
      );
    const only = {
      denied: false,
      readInsideRoots: true,
      ownFiles: false,
      runMedia: "only" as const,
    };
    expect(await ask({ AbsolutePath: shot, locations: [shot] })).toMatchObject(
      only,
    );
    // A workspace symlink does not launder it into an own file.
    expect(await ask({ file_path: join(workspace, "mine.png") })).toMatchObject(
      only,
    );
    expect(
      await ask({ paths: [shot, join(workspace, "a.txt")] }),
    ).toMatchObject({ denied: false, ownFiles: false, runMedia: "mixed" });

    expect(await ask({ path: shot, content: "x" }, "write", "write")).toEqual({
      denied: true,
      readInsideRoots: false,
      ownFiles: false,
      risk: "write",
    });
    for (const denied of [
      ask({ command: `cp ${shot} .` }, "shell", "exec"),
      ask({ path: join(other, "c-0.png") }),
      ask({ path: join(runMedia, "link.png") }),
      ask({ path: join(bot, "run-media") }),
      ask({ path: `${runMedia}/../../../../hub.db` }),
      ask({ path: shot }, "read", "read", other),
    ])
      expect((await denied).denied).toBe(true);
  }

  const sandbox = await runtimeSandbox({
    roots: [workspace],
    workspace,
    dataDir,
    runMedia,
  });
  expect(sandbox.writableRoots).toEqual([workspace]);
  expect(sandbox.allowRead).toEqual([workspace, runMedia]);
  expect(sandbox.readOnly).toEqual([runMedia]);
  expect(sandbox.denyWrite).toContain(runMedia);
});

test("inOwnWorkspace is true only for reads/writes strictly inside the bot's own workspace, never rules or external folders", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boky-own-ws-"));
  try {
    const dataDir = join(dir, "data");
    const botDir = join(dataDir, "bots", "bot_scorsese");
    const workspace = join(botDir, "workspace");
    const rules = join(botDir, "rules", "usr_1");
    const external = join(dir, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(rules, { recursive: true });
    await mkdir(external, { recursive: true });

    const insideWrite = await runtimeApprovalPolicy(
      {
        tool: "Write",
        risk: "write",
        args: { file_path: join(workspace, "avatar.png"), content: "x" },
      },
      {
        cwd: rules,
        roots: [workspace],
        workspace,
        rules,
        dataDir,
        hostAccess: true,
      },
    );
    expect(insideWrite.denied).toBe(false);
    expect(insideWrite.inOwnWorkspace).toBe(true);

    const rulesWrite = await runtimeApprovalPolicy(
      {
        tool: "Write",
        risk: "write",
        args: { file_path: join(rules, "CLAUDE.md"), content: "x" },
      },
      {
        cwd: rules,
        roots: [workspace],
        workspace,
        rules,
        dataDir,
        hostAccess: true,
      },
    );
    expect(rulesWrite.denied).toBe(true);
    expect(rulesWrite.inOwnWorkspace).toBeUndefined();

    const outsideWrite = await runtimeApprovalPolicy(
      {
        tool: "Write",
        risk: "write",
        args: { file_path: join(external, "file.txt"), content: "x" },
      },
      {
        cwd: rules,
        roots: [workspace],
        workspace,
        rules,
        dataDir,
        hostAccess: true,
      },
    );
    expect(outsideWrite.denied).toBe(false);
    expect(outsideWrite.inOwnWorkspace).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
