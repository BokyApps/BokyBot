/**
 * Abuse cases for SB-04, the node's `sandbox` mounts.
 *
 * A `scoped` run may mount host folders in its container. The attacker is the model
 * (a prompt injection that took it over), a compromised Hub, or a user of the device
 * who put a symlink where a folder should be. What must hold on this device:
 *
 * - a mounted folder is re-checked after `realpath`, so a symlink cannot smuggle
 *   another folder in;
 * - the node's own config and state dir (the device key and the Hub token) is never
 *   mountable, and neither is a folder that holds it or sits inside it — the Hub
 *   cannot see a node home that is not the default one (SB-02 review, #178); nor is
 *   a native Hub's data dir on the same machine (its database and vault key, #198);
 * - SB-02's deny-list still holds here: never a home folder, `~/.ssh`, `/etc`, the
 *   Docker socket, Docker's data or the kernel's views, and never a folder reached
 *   through a macOS firmlink, which `realpath` does not resolve;
 * - a refusal names the rule, never the path, and no container starts;
 * - the folders are mounted with a docker `--mount` spec the CLI accepts, a read-only one
 *   stays read-only, and the container runs as this device's own user, so a read-write
 *   mount never leaves root-owned files behind;
 * - `maxSandboxMode` in the node's own `policy.json` is a ceiling the Hub can't raise
 *   (OQ-09): below `host` no host tool runs and `/work` passes the deny-list, and at
 *   `sandboxed` no host folder is mounted at all, the working directory included.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkPolicy,
  DEFAULT_POLICY,
  type DockerSpawn,
  mountDenyReason,
  registerSandboxTool,
  type SandboxCeiling,
  sandboxTool,
} from "@bokybot/node";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";

const POSIX = process.platform !== "win32";

interface Output {
  status: string;
  output: string;
  exitCode?: number;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

class FakeStream {
  readonly #listeners = new Map<string, ((text: string) => void)[]>();
  setEncoding(_encoding: string): this {
    return this;
  }
  on(event: "data", listener: (text: string) => void): this {
    const list = this.#listeners.get(event) ?? [];
    list.push(listener);
    this.#listeners.set(event, list);
    return this;
  }
  emit(event: "data", text: string): void {
    for (const listener of this.#listeners.get(event) ?? []) listener(text);
  }
  destroy(): void {}
}

class FakeProc {
  readonly pid = 4242;
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  readonly #errorListeners: (() => void)[] = [];
  readonly #endListeners: ((
    code: number | null,
    signal: NodeJS.Signals | null,
  ) => void)[] = [];
  kill(): void {}
  on(event: "error", listener: () => void): this;
  on(
    event: "close" | "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  on(event: string, listener: (...args: never[]) => void): this {
    if (event === "error") this.#errorListeners.push(listener as () => void);
    else {
      this.#endListeners.push(
        listener as (
          code: number | null,
          signal: NodeJS.Signals | null,
        ) => void,
      );
    }
    return this;
  }
  emit(event: "error"): void;
  emit(
    event: "close" | "exit",
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void;
  emit(
    event: string,
    code: number | null = null,
    signal: NodeJS.Signals | null = null,
  ): void {
    if (event === "error") {
      for (const listener of this.#errorListeners) listener();
    } else {
      for (const listener of this.#endListeners) listener(code, signal);
    }
  }
}

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true });
});

/** A daemon that reports the default seccomp profile and is rootful (SEC-32, N-12). */
const SECCOMP_ON = '["name=apparmor","name=seccomp,profile=builtin"]';

function sandbox(
  extra: {
    platform?: NodeJS.Platform;
    /** The node's own config and state dir, which is never mountable (SB-04). */
    nodeHome?: string;
    /** A native Hub's data dir, which the CLI protects from BOKY_HUB_DATA_DIR (#198 review). */
    hubDataDir?: string;
    /** Injected `docker info` (N-12, SEC-32). Default: rootful, seccomp on, so no real docker runs. */
    dockerInfo?: () => Promise<string | null>;
    /** The uid:gid the container runs as. Default 1000:1000. */
    user?: string | undefined;
    /** `policy.json`'s ceiling (SB-04). Default: the tool's own default, `host`. */
    maxSandboxMode?: SandboxCeiling;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "sb04-sec-home-"));
  homes.push(home);
  const spawned: {
    file: string;
    args: string[];
    proc: FakeProc;
    env: Record<string, string | undefined>;
  }[] = [];
  let tool: { def: ToolDef; handler: Handler } | undefined;
  const spawnDocker: DockerSpawn = (file, args, options) => {
    const proc = new FakeProc();
    spawned.push({ file, args, proc, env: { ...options.env } });
    return proc as unknown as ChildProcess;
  };
  registerSandboxTool(
    {
      registerTool(def: ToolDef, handler: Handler) {
        tool = { def, handler };
      },
    } as unknown as Parameters<typeof registerSandboxTool>[0],
    {
      home,
      which: () => "/usr/bin/docker",
      protectedPaths: [extra.nodeHome, extra.hubDataDir].filter(
        (p) => p !== undefined,
      ),
      ...(extra.platform ? { platform: extra.platform } : {}),
      dockerInfo: extra.dockerInfo ?? (async () => SECCOMP_ON),
      spawnDocker,
      killContainer: () => {},
      user: "user" in extra ? extra.user : "1000:1000",
      ...(extra.maxSandboxMode ? { maxSandboxMode: extra.maxSandboxMode } : {}),
    },
  );
  const run = (
    args: Record<string, unknown>,
  ): Promise<{ promise: Promise<Output>; proc: FakeProc | undefined }> => {
    if (!tool) throw new Error("not registered");
    const registered = tool;
    const parsed = registered.def.params.parse(args);
    return startRun(registered, parsed);
  };
  const startRun = async (
    registered: { def: ToolDef; handler: Handler },
    parsed: unknown,
  ): Promise<{ promise: Promise<Output>; proc: FakeProc | undefined }> => {
    const before = spawned.length;
    const promise = registered.handler(parsed, {
      callId: "call_sandboxab1" as ToolCallId,
      deviceId: "dev_sandboxab1" as DeviceId,
      risk: "exec",
      signal: new AbortController().signal,
      progress: () => {},
    });
    // The daemon's answer is awaited before the container starts (N-12b), so the spawn
    // lands on the next tick: wait for it, so the argv can be read.
    await new Promise((r) => setTimeout(r, 0));
    const last =
      spawned.length > before ? spawned[spawned.length - 1] : undefined;
    return { promise, proc: last?.proc };
  };
  return { home, spawned, run };
}

/** The `--mount` arguments of a call, in order. */
function mountsOf(args: string[]): string[] {
  return args.filter((_, i, all) => all[i - 1] === "--mount");
}

/**
 * The keys docker's `--mount` parser knows. It refuses anything else ("nosuid" among
 * them), and a second `source=` in one spec would mount a folder the deny-list never
 * saw.
 */
const MOUNT_KEYS = new Set([
  "type",
  "source",
  "target",
  "readonly",
  "bind-recursive",
]);

describe.skipIf(!POSIX)(
  "SEC SB-04: the node's own files are never mountable",
  () => {
    test("a node home that is not the default one is still refused", async () => {
      // The Hub checks only the default node config dir (SB-02 review, #178), so a node
      // started with BOKY_NODE_HOME elsewhere must refuse the folder itself.
      const s = sandbox();
      const nodeHome = join(realpathSync(s.home), "elsewhere", "bokybot-node");
      mkdirSync(nodeHome, { recursive: true });
      const s2 = sandbox({ nodeHome });
      const { promise } = await s2.run({
        command: "true",
        mounts: [{ host: nodeHome, ro: true }],
      });
      expect(await promise).toMatchObject({
        status: "error",
        error: { code: "path_protected" },
      });
      expect(s2.spawned).toHaveLength(0);
    });

    test("a folder that holds the node home, and one inside it, are refused too", async () => {
      const s = sandbox();
      const base = realpathSync(s.home);
      const nodeHome = join(base, "cfg", "bokybot-node");
      mkdirSync(nodeHome, { recursive: true });
      const inside = join(nodeHome, "mcp.json.d");
      mkdirSync(inside, { recursive: true });
      for (const host of [join(base, "cfg"), inside]) {
        const s2 = sandbox({ nodeHome });
        const { promise } = await s2.run({
          command: "true",
          mounts: [{ host, ro: true }],
        });
        expect(await promise).toMatchObject({
          status: "error",
          error: { code: "path_protected" },
        });
        expect(s2.spawned).toHaveLength(0);
      }
    });

    test("a symlink to the node home is refused after realpath", async () => {
      const s = sandbox();
      const base = realpathSync(s.home);
      const nodeHome = join(base, "node-home");
      mkdirSync(nodeHome, { recursive: true });
      const link = join(base, "projects");
      symlinkSync(nodeHome, link, "dir");
      const s2 = sandbox({ nodeHome });
      const { promise } = await s2.run({
        command: "true",
        mounts: [{ host: link, ro: true }],
      });
      expect(await promise).toMatchObject({
        status: "error",
        error: { code: "path_protected" },
      });
      expect(s2.spawned).toHaveLength(0);
    });
  },
);

describe.skipIf(!POSIX)(
  "SEC SB-04: a native Hub's data dir on this machine is never mountable",
  () => {
    test("the data dir, a folder above it, one inside it and a symlink to it are refused as folders and as the workdir", async () => {
      const s = sandbox();
      const base = realpathSync(s.home);
      const srv = join(base, "srv");
      const data = join(srv, "boky-data");
      const inner = join(data, "attachments");
      const work = join(base, "work");
      mkdirSync(inner, { recursive: true });
      mkdirSync(work, { recursive: true });
      const link = join(base, "projects");
      symlinkSync(data, link, "dir");
      const s2 = sandbox({ hubDataDir: data });
      for (const host of [data, srv, inner, link]) {
        const { promise } = await s2.run({
          command: "true",
          cwd: work,
          mounts: [{ host, ro: true }],
        });
        const out = await promise;
        expect(out).toMatchObject({
          status: "error",
          error: { code: "path_protected" },
        });
        expect(out.error?.message).not.toContain(base);
        const { promise: asCwdPromise } = await s2.run({
          command: "true",
          cwd: host,
        });
        const asCwd = await asCwdPromise;
        expect(asCwd).toMatchObject({
          status: "error",
          error: { code: "path_protected" },
        });
      }
      expect(s2.spawned).toHaveLength(0);
    });
  },
);

describe("SEC SB-04: SB-02's deny-list holds on the device", () => {
  test("a denied folder is refused and no container starts", async () => {
    const s = sandbox();
    for (const host of ["/etc", "/proc", "/var/run", "/sys", "/dev"]) {
      const { promise } = await s.run({
        command: "true",
        mounts: [{ host, ro: true }],
      });
      expect(await promise).toMatchObject({
        status: "error",
        error: { code: "mount_refused" },
      });
    }
    expect(s.spawned).toHaveLength(0);
  });

  test.skipIf(!POSIX)("a .ssh folder is refused", async () => {
    const s = sandbox();
    const ssh = join(realpathSync(s.home), ".ssh");
    mkdirSync(ssh);
    const { promise } = await s.run({
      command: "true",
      mounts: [{ host: ssh, ro: true }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "mount_refused" },
    });
    expect(s.spawned).toHaveLength(0);
  });

  test("the refusal names the rule, never the path", async () => {
    const s = sandbox();
    const { promise } = await s.run({
      command: "true",
      mounts: [{ host: "/etc", ro: true }],
    });
    const out = await promise;
    expect(out.error?.message ?? "").not.toContain("/etc");
  });

  test("a macOS firmlink spelling of a denied folder is refused", async () => {
    // /System/Volumes/Data/etc is /etc reached through the data volume, and realpath
    // does not resolve it, so the check has to look behind the link.
    expect(
      mountDenyReason("/System/Volumes/Data/etc", {
        home: "/home/u",
        protectedPaths: [],
      }),
    ).not.toBeNull();
  });

  test.skipIf(!POSIX)(
    "a home folder reached through a symlinked /home is refused",
    async () => {
      // Where /home is a symlink (/var/home on Fedora Atomic), the home's real path is not
      // the lexical one the deny-list knows, and the folder checked here is a real path.
      const s = sandbox();
      const base = realpathSync(s.home);
      const realHome = join(base, "var-home", "u");
      mkdirSync(realHome, { recursive: true });
      const linkedHome = join(base, "home-u");
      symlinkSync(realHome, linkedHome, "dir");
      expect(
        mountDenyReason(realHome, { home: linkedHome, protectedPaths: [] }),
      ).not.toBeNull();
    },
  );

  test("a scoped call's working directory passes the same deny-list", async () => {
    // /work is mounted read-write, so a denied folder named as the working directory
    // would be reached whatever the mounted folders' deny-list says.
    const s = sandbox();
    const base = realpathSync(s.home);
    const data = join(base, "data");
    mkdirSync(data);
    const { promise } = await s.run({
      command: "true",
      cwd: "/etc",
      mounts: [{ host: data, ro: true }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "cwd_refused" },
    });
    expect(s.spawned).toHaveLength(0);
  });

  test("a folder whose name would smuggle another one into the mount spec is refused", async () => {
    // The `--mount` spec is CSV: `source=/home/u/x,source=/etc` would mount /etc at
    // /mnt/1, and the second `source=` wins. The node refuses the name instead.
    const s = sandbox();
    const base = realpathSync(s.home);
    const tricky = join(base, "work,source=/etc");
    mkdirSync(tricky, { recursive: true });
    const { promise } = await s.run({
      command: "true",
      mounts: [{ host: tricky, ro: true }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "invalid_path" },
    });
    expect(s.spawned).toHaveLength(0);
  });

  test("a working directory whose name would smuggle another one into the mount spec is refused", async () => {
    const s = sandbox();
    const base = realpathSync(s.home);
    const tricky = join(base, "work,source=/etc");
    mkdirSync(tricky, { recursive: true });
    const { promise } = await s.run({ command: "true", cwd: tricky });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "invalid_path" },
    });
    expect(s.spawned).toHaveLength(0);
  });
});

describe.skipIf(!POSIX)("SEC SB-04: the container's own boundaries", () => {
  test("the folders are mounted with a spec docker's CLI accepts, and a read-only one stays read-only", async () => {
    const s = sandbox();
    const base = realpathSync(s.home);
    const work = join(base, "work");
    const data = join(base, "data");
    mkdirSync(work);
    mkdirSync(data);
    const { promise, proc } = await s.run({
      command: "true",
      cwd: work,
      mounts: [{ host: data, ro: true }],
    });
    const mounts = mountsOf(s.spawned[0]?.args ?? []);
    expect(mounts).toEqual([
      `type=bind,source=${work},target=/work`,
      `type=bind,source=${data},target=/mnt/1,readonly,bind-recursive=readonly`,
    ]);
    for (const mount of mounts) {
      const fields = mount.split(",");
      expect(
        fields
          .map((f) => f.split("=")[0] ?? "")
          .every((k) => MOUNT_KEYS.has(k)),
      ).toBe(true);
      expect(fields.filter((f) => f.startsWith("source="))).toHaveLength(1);
    }
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("a call with folders forces strictCwd, so a symlinked cwd never mounts", async () => {
    const s = sandbox();
    const base = realpathSync(s.home);
    const real = join(base, "real");
    const data = join(base, "data");
    mkdirSync(real);
    mkdirSync(data);
    symlinkSync(real, join(base, "link"), "dir");
    const { promise } = await s.run({
      command: "true",
      cwd: join(base, "link"),
      mounts: [{ host: data, ro: true }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "symlinked_cwd" },
    });
    expect(s.spawned).toHaveLength(0);
  });

  test("a read-only folder inside the working directory is refused: /work is read-write", async () => {
    const s = sandbox();
    const base = realpathSync(s.home);
    const work = join(base, "work");
    const inside = join(work, "sub");
    mkdirSync(inside, { recursive: true });
    const { promise } = await s.run({
      command: "true",
      cwd: work,
      mounts: [{ host: inside, ro: true }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "mount_refused" },
    });
    expect(s.spawned).toHaveLength(0);
  });

  test("a read-only folder inside a read-write one is refused, in either order", async () => {
    // Else `/mnt/1/private` would be writable whatever `/mnt/2`'s own mount says.
    const s = sandbox();
    const base = realpathSync(s.home);
    const work = join(base, "work");
    const projects = join(base, "projects");
    const secret = join(projects, "private");
    mkdirSync(work);
    mkdirSync(secret, { recursive: true });
    for (const mounts of [
      [
        { host: projects, ro: false },
        { host: secret, ro: true },
      ],
      [
        { host: secret, ro: true },
        { host: projects, ro: false },
      ],
    ]) {
      const { promise } = await s.run({ command: "true", cwd: work, mounts });
      expect(await promise).toMatchObject({
        status: "error",
        error: { code: "mount_refused" },
      });
    }
    expect(s.spawned).toHaveLength(0);
  });

  test("the container runs as this device's user, so a read-write folder is not root's", async () => {
    const s = sandbox({ user: "1000:1000" });
    const { promise, proc } = await s.run({ command: "true" });
    const args = s.spawned[0]?.args ?? [];
    expect(args[args.indexOf("--user") + 1]).toBe("1000:1000");
    expect(args).toContain("--cap-drop");
    expect(args).toContain("no-new-privileges");
    // Docker has no `nosuid` for a bind mount: `no-new-privileges` is what makes a
    // setuid file in a mounted folder harmless. The tmpfs it does allow it on is nosuid.
    expect(args[args.indexOf("--tmpfs") + 1]).toBe("/tmp:rw,nosuid,size=64m");
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("a rootful daemon whose user this device cannot name is refused", async () => {
    // Without --user the container runs as root, and a read-write mount would leave
    // root-owned files on the host.
    const s = sandbox({ user: undefined });
    const { promise } = await s.run({ command: "true" });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "sandbox_user_unknown" },
    });
    expect(s.spawned).toHaveLength(0);
  });

  test("a rootless daemon explicitly selects container root", async () => {
    const s = sandbox({
      user: undefined,
      dockerInfo: async () =>
        '["name=seccomp,profile=builtin","name=rootless"]',
    });
    const { promise, proc } = await s.run({ command: "true" });
    const args = s.spawned[0]?.args ?? [];
    expect(args[args.indexOf("--user") + 1]).toBe("0:0");
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });
});

describe("SEC SB-04: the call cannot smuggle mounts past the schema", () => {
  test("a folder list that is not a list of {host, ro} is refused by the schema", () => {
    for (const mounts of [
      "/etc",
      [{ host: "/etc" }],
      [{ host: 42, ro: true }],
      [{ host: "/etc", ro: "yes" }],
    ]) {
      expect(() =>
        sandboxTool.params.parse({ command: "true", mounts }),
      ).toThrow();
    }
    // An unknown key is dropped, never honoured.
    const parsed = sandboxTool.params.parse({
      command: "true",
      mounts: [{ host: "/etc", ro: true, extra: 1 }],
    });
    expect(parsed.mounts).toEqual([{ host: "/etc", ro: true }]);
  });

  test("more folders than the cap are refused by the schema", () => {
    const many = Array.from({ length: 17 }, (_, i) => ({
      host: `/srv/p${i}`,
      ro: true,
    }));
    expect(() =>
      sandboxTool.params.parse({ command: "true", mounts: many }),
    ).toThrow();
  });
});

describe("SEC SB-04: the node's maxSandboxMode is a ceiling the Hub can't raise", () => {
  test("below host, every host tool is refused whatever the Hub asks; the sandbox is not", () => {
    for (const maxSandboxMode of ["scoped", "sandboxed"] as const) {
      const policy = { ...DEFAULT_POLICY, maxSandboxMode };
      for (const tool of ["shell", "files_write", "coding_cli", "browser"]) {
        expect(checkPolicy(policy, tool, "exec")).toEqual({
          allow: false,
          reason: "sandbox_ceiling",
        });
      }
      expect(checkPolicy(policy, "sandbox", "exec")).toEqual({ allow: true });
    }
  });

  test("a sandboxed ceiling mounts no folder, and no container starts", async () => {
    const s = sandbox({ maxSandboxMode: "sandboxed" });
    const data = join(realpathSync(s.home), "data");
    mkdirSync(data);
    const { promise } = await s.run({
      command: "true",
      cwd: data,
      mounts: [{ host: data, ro: false }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "sandbox_ceiling" },
    });
    expect(s.spawned).toHaveLength(0);
  });

  test("a sandboxed ceiling refuses a host working directory, folders omitted or empty", async () => {
    // `/work` is mounted read-write: a `cwd` would be a host folder by another name.
    const s = sandbox({ maxSandboxMode: "sandboxed" });
    const projects = join(realpathSync(s.home), "projects");
    mkdirSync(projects);
    for (const extra of [{}, { mounts: [] }]) {
      const { promise } = await s.run({
        command: "rm /work/file",
        cwd: projects,
        ...extra,
      });
      const result = await promise;
      expect(result).toMatchObject({
        status: "error",
        error: { code: "sandbox_ceiling" },
      });
      expect(result.error?.message).not.toContain(projects);
    }
    expect(s.spawned).toHaveLength(0);
  });

  test("a sandboxed ceiling runs in a throwaway /work with no host folder mounted", async () => {
    const s = sandbox({ maxSandboxMode: "sandboxed" });
    const { promise, proc } = await s.run({ command: "true", mounts: [] });
    const args = s.spawned[0]?.args ?? [];
    expect(mountsOf(args)).toEqual([]);
    expect(args.join(" ")).not.toContain(realpathSync(s.home));
    expect(args).toContain("/work:rw,exec,nosuid,size=256m,mode=1777");
    expect(args[args.indexOf("-w") + 1]).toBe("/work");
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("a scoped ceiling still mounts the folders a call names", async () => {
    const s = sandbox({ maxSandboxMode: "scoped" });
    const base = realpathSync(s.home);
    const work = join(base, "work");
    const data = join(base, "data");
    mkdirSync(work);
    mkdirSync(data);
    const { promise, proc } = await s.run({
      command: "true",
      cwd: work,
      mounts: [{ host: data, ro: true }],
    });
    expect(mountsOf(s.spawned[0]?.args ?? [])).toContain(
      `type=bind,source=${data},target=/mnt/1,readonly,bind-recursive=readonly`,
    );
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("below host, /work passes the deny-list even with no folders: never the home folder", async () => {
    // Without this, a Hub could keep a `scoped` call and still mount `~` (with
    // `~/.ssh`) read-write at /work, past the ceiling. (`sandboxed` takes no `cwd`.)
    {
      const s = sandbox({ maxSandboxMode: "scoped" });
      for (const cwd of [s.home, "/etc"]) {
        const { promise } = await s.run({ command: "true", cwd });
        expect(await promise).toMatchObject({
          status: "error",
          error: { code: "cwd_refused" },
        });
      }
      expect(s.spawned).toHaveLength(0);
    }
  });
});
