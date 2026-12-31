import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";
import {
  CONTAINER_PREFIX,
  DEFAULT_IMAGE,
  type DockerSpawn,
  defaultDockerInfo,
  dockerArgs,
  dockerCliEnv,
  dockerReportsRootless,
  dockerReportsUnconfined,
  probeContainerEngine,
  registerSandboxTool,
  sandboxName,
  sandboxTool,
  symlinkedCwd,
} from "./sandbox.ts";

const POSIX = process.platform !== "win32";

interface Output {
  status: string;
  output: string;
  exitCode?: number;
  truncated?: boolean;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

class FakeStream {
  destroyed = false;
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
  destroy(): void {
    this.destroyed = true;
  }
}

class FakeProc {
  readonly pid = 4242;
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  cliKilled = false;
  readonly #errorListeners: (() => void)[] = [];
  readonly #endListeners: ((
    code: number | null,
    signal: NodeJS.Signals | null,
  ) => void)[] = [];
  kill(): void {
    this.cliKilled = true;
  }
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

interface Spawned {
  file: string;
  args: string[];
  proc: FakeProc;
}

const ownedHomes: string[] = [];
afterEach(() => {
  for (const home of ownedHomes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

function harness(
  opts: {
    home?: string;
    /** undefined: /usr/bin/docker; null: no docker installed. */
    dockerPath?: string | null;
    podmanPath?: string;
    defaultImage?: string;
    /** Injected `docker info` (N-12). Default null: not rootless, so no real docker runs. */
    dockerInfo?: (() => Promise<string | null>) | "default";
    /** How long the daemon may take to answer (N-12b). Only with the node's own check. */
    dockerInfoTimeoutMs?: number;
    /** The uid:gid the sandbox runs as when rootful. Default 1000:1000. */
    user?: string | undefined;
    /** The node's own config and state dirs, which are never mountable (SB-04). */
    protectedPaths?: readonly string[];
  } = {},
) {
  const spawned: Spawned[] = [];
  const killed: string[] = [];
  let tool: { def: ToolDef; handler: Handler } | undefined;
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "n11-home-"));
  if (!opts.home) ownedHomes.push(home);
  const spawnDocker: DockerSpawn = (file, args) => {
    const proc = new FakeProc();
    spawned.push({ file, args, proc });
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
      which: (command) =>
        command === "podman"
          ? opts.podmanPath
          : opts.dockerPath === null
            ? undefined
            : (opts.dockerPath ?? "/usr/bin/docker"),
      ...(opts.defaultImage ? { defaultImage: opts.defaultImage } : {}),
      ...(opts.protectedPaths ? { protectedPaths: opts.protectedPaths } : {}),
      spawnDocker,
      // "default": the node's own asynchronous `docker info` (N-12b), so a test can
      // watch what a real daemon does to the node's event loop.
      ...(opts.dockerInfo === "default"
        ? {}
        : {
            dockerInfo:
              opts.dockerInfo ??
              (async () => '["name=seccomp,profile=builtin"]'),
          }),
      ...(opts.dockerInfoTimeoutMs
        ? { dockerInfoTimeoutMs: opts.dockerInfoTimeoutMs }
        : {}),
      user: "user" in opts ? opts.user : "1000:1000",
      killContainer: (_file, name) => {
        killed.push(name);
      },
    },
  );
  const controllers: AbortController[] = [];
  const run = (
    args: Record<string, unknown>,
    progress: (stream: string, data: string) => void = () => {},
  ): Promise<{
    promise: Promise<Output>;
    controller: AbortController;
    proc: FakeProc | undefined;
  }> => {
    if (!tool) throw new Error("not registered");
    const registered = tool;
    // Parsing stays synchronous, so an invalid argument throws here and not as a
    // rejected promise.
    const parsed = registered.def.params.parse(args);
    return startRun(registered, parsed, progress);
  };
  const startRun = async (
    registered: { def: ToolDef; handler: Handler },
    parsed: unknown,
    progress: (stream: string, data: string) => void,
  ): Promise<{
    promise: Promise<Output>;
    controller: AbortController;
    proc: FakeProc | undefined;
  }> => {
    const controller = new AbortController();
    controllers.push(controller);
    const before = spawned.length;
    const promise = registered.handler(parsed, {
      callId: "call_sandbox0001" as ToolCallId,
      deviceId: "dev_sandbox0001" as DeviceId,
      risk: "exec",
      signal: controller.signal,
      progress,
    });
    // The daemon's answer is awaited before the container starts (N-12b), so the spawn
    // lands on the next tick: wait for it, so the argv can be read.
    await new Promise((r) => setTimeout(r, 0));
    const last =
      spawned.length > before ? spawned[spawned.length - 1] : undefined;
    return { promise, controller, proc: last?.proc };
  };
  return { home, spawned, killed, run };
}

describe("N-11 docker run arguments", () => {
  test("a scratch /work is a tmpfs, not a host folder (a sandboxed ceiling, SB-04)", () => {
    const args = dockerArgs({
      name: "bokybot-sb-abc123",
      image: DEFAULT_IMAGE,
      command: "true",
      scratchWork: true,
      network: false,
      env: {},
    });
    expect(args).not.toContain("--mount");
    const at = args.indexOf("/work:rw,exec,nosuid,size=256m,mode=1777");
    expect(args[at - 1]).toBe("--tmpfs");
    expect(args.slice(at + 1, at + 3)).toEqual(["-w", "/work"]);
    // A host folder, when there is one, wins: the flag never adds a second /work.
    const withHost = dockerArgs({
      name: "bokybot-sb-abc123",
      image: DEFAULT_IMAGE,
      command: "true",
      hostDir: "/home/u/work",
      scratchWork: true,
      network: false,
      env: {},
    });
    expect(withHost.filter((a) => a.includes("/work:"))).toEqual([]);
  });

  test("the guardrails are on the wire: read-only root, no network, one mount, caps", () => {
    const args = dockerArgs({
      name: "bokybot-sb-abc123",
      image: DEFAULT_IMAGE,
      command: "echo hi",
      hostDir: "/home/u/work",
      network: false,
      env: { B: "2", A: "1" },
      user: "1000:1000",
    });
    expect(args).toEqual([
      "run",
      "--rm",
      "-i",
      "--name",
      "bokybot-sb-abc123",
      "--user",
      "1000:1000",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--network",
      "none",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,size=64m",
      "--memory",
      "512m",
      "--memory-swap",
      "512m",
      "--pids-limit",
      "256",
      "--cpus",
      "1.0",
      "--pull",
      "missing",
      "--mount",
      "type=bind,source=/home/u/work,target=/work",
      "-w",
      "/work",
      "-e",
      "A=1",
      "-e",
      "B=2",
      DEFAULT_IMAGE,
      "sh",
      "-c",
      "echo hi",
    ]);
  });

  test("network true asks for the bridge network", async () => {
    const h = harness();
    const { promise, proc } = await h.run({ command: "true", network: true });
    const args = h.spawned[0]?.args ?? [];
    expect(args).toContain("bridge");
    expect(args).not.toContain("none");
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("container names are unique per call", () => {
    expect(sandboxName()).toMatch(/^bokybot-sb-[0-9a-f]{12}$/);
    expect(sandboxName()).not.toBe(sandboxName());
    expect(CONTAINER_PREFIX).toBe("bokybot-sb-");
  });
});

describe("N-11 runs", () => {
  test("stdout and stderr stream merged in order, then ok with exit code", async () => {
    const h = harness();
    const seen: string[] = [];
    const { promise, proc } = await h.run(
      { command: "echo hi" },
      (stream, data) => seen.push(`${stream}:${data}`),
    );
    expect(h.spawned[0]?.file).toBe("/usr/bin/docker");
    expect((h.spawned[0]?.args ?? []).slice(0, 3)).toEqual([
      "run",
      "--rm",
      "-i",
    ]);
    proc?.stdout.emit("data", "hi\n");
    proc?.stderr.emit("data", "warn\n");
    proc?.emit("close", 0, null);
    const result = await promise;
    expect(result).toMatchObject({ status: "ok", exitCode: 0 });
    expect(result.output).toBe("hi\nwarn\n");
    expect(seen).toEqual(["stdout:hi\n", "stderr:warn\n"]);
  });

  test("a non-zero exit is an error carrying the code and the output", async () => {
    const h = harness();
    const { promise, proc } = await h.run({ command: "exit 3" });
    proc?.stdout.emit("data", "partial\n");
    proc?.emit("close", 3, null);
    const result = await promise;
    expect(result).toMatchObject({
      status: "error",
      output: "partial\n",
      exitCode: 3,
      error: {
        code: "exit_nonzero",
        message: "the command exited with code 3",
      },
    });
  });

  test("unsupported recursive readonly mounts report the Linux kernel requirement", async () => {
    const h = harness();
    const cwd = mkdtempSync(join(tmpdir(), "sandbox-kernel-"));
    const mount = mkdtempSync(join(tmpdir(), "sandbox-mount-"));
    ownedHomes.push(cwd, mount);
    const { promise, proc } = await h.run({
      command: "true",
      cwd,
      mounts: [{ host: mount, ro: true }],
    });
    proc?.stderr.emit(
      "data",
      "bind-recursive=readonly is not supported by this kernel",
    );
    proc?.emit("close", 125, null);
    expect(await promise).toMatchObject({
      status: "error",
      error: {
        code: "sandbox_kernel_unsupported",
        message:
          "docker: read-only recursive mounts require Linux kernel 5.12 or newer",
      },
    });
  });

  test("a custom image is passed through; the default applies otherwise", async () => {
    const h = harness();
    await h.run({ command: "true", image: "python:3.12-alpine" });
    const imageArgs = h.spawned[0]?.args ?? [];
    expect(imageArgs[imageArgs.indexOf("--pull") + 1]).toBe("missing");
    expect(imageArgs).toContain("python:3.12-alpine");
    const h2 = harness();
    await h2.run({ command: "true" });
    expect(h2.spawned[0]?.args ?? []).toContain(DEFAULT_IMAGE);
  });

  test("a bad image name never reaches docker", async () => {
    const h = harness();
    for (const image of ["alpine; rm -rf /", "$(evil)", "../../etc"]) {
      const { promise } = await h.run({ command: "true", image });
      expect(await promise).toMatchObject({
        status: "error",
        error: { code: "bad_image" },
      });
    }
    // Empty is refused even earlier, by the params schema.
    expect(() => h.run({ command: "true", image: "" })).toThrow();
    expect(h.spawned).toHaveLength(0);
  });

  test("no docker binary is docker_unavailable", async () => {
    const h = harness({ dockerPath: null });
    const { promise } = await h.run({ command: "true" });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "docker_unavailable" },
    });
    expect(h.spawned).toHaveLength(0);
  });

  test("a missing workdir is refused before docker runs", async () => {
    const h = harness();
    const { promise } = await h.run({ command: "true", cwd: "/no/such/dir" });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "not_found" },
    });
    expect(h.spawned).toHaveLength(0);
  });

  test("a spawn failure is spawn_failed", async () => {
    const h = harness();
    const { promise, proc } = await h.run({ command: "true" });
    proc?.emit("error");
    const result = await promise;
    expect(result).toMatchObject({
      status: "error",
      error: { code: "spawn_failed" },
    });
  });

  test("a timeout kills the container first, then the CLI, and reports timeout", async () => {
    const h = harness();
    const { promise, proc } = await h.run({
      command: "sleep 60",
      timeoutMs: 20,
    });
    // Let the timeout fire, then deliver the container's death.
    await new Promise((r) => setTimeout(r, 50));
    proc?.emit("close", null, "SIGKILL");
    const result = await promise;
    expect(result).toMatchObject({ status: "timeout" });
    expect(result.error?.code).toBe("timeout");
    const spawnedArgs = h.spawned[0]?.args ?? [];
    const name = spawnedArgs[spawnedArgs.indexOf("--name") + 1];
    if (name === undefined) throw new Error("no container name in args");
    expect(h.killed).toEqual([name]);
    expect(proc?.cliKilled).toBe(true);
  });

  test("an abort kills the container and reports cancelled with output so far", async () => {
    const h = harness();
    const { promise, proc, controller } = await h.run({ command: "sleep 60" });
    proc?.stdout.emit("data", "started\n");
    controller.abort();
    proc?.emit("close", null, "SIGKILL");
    const result = await promise;
    expect(result).toMatchObject({ status: "cancelled", output: "started\n" });
    const abortArgs = h.spawned[0]?.args ?? [];
    const name = abortArgs[abortArgs.indexOf("--name") + 1];
    if (name === undefined) throw new Error("no container name in args");
    expect(h.killed).toContain(name);
    expect(proc?.cliKilled).toBe(true);
  });

  test("BOKY_* env is refused at validation", () => {
    const h = harness();
    expect(() =>
      h.run({ command: "true", env: { BOKY_NODE_TOKEN: "x" } }),
    ).toThrow();
  });
});

describe("N-11 tool definition", () => {
  test("the tool is exec-risk and targetable", () => {
    expect(sandboxTool.spec.name).toBe("sandbox");
    expect(sandboxTool.spec.risk).toBe("exec");
    expect(sandboxTool.spec.targetable).toBe(true);
  });
});

describe("N-12 pull policy", () => {
  test('pull: "never" puts --pull never on the docker argv', () => {
    const args = dockerArgs({
      name: "bokybot-sb-abc123",
      image: DEFAULT_IMAGE,
      command: "true",
      network: false,
      pull: "never",
      env: {},
    });
    expect(args[args.indexOf("--pull") + 1]).toBe("never");
  });

  test("a call that does not set pull still gets --pull missing (unchanged)", async () => {
    const h = harness();
    const { promise, proc } = await h.run({ command: "true" });
    const args = h.spawned[0]?.args ?? [];
    expect(args[args.indexOf("--pull") + 1]).toBe("missing");
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("any pull value other than missing or never is rejected by the schema", () => {
    expect(() =>
      sandboxTool.params.parse({ command: "true", pull: "always" }),
    ).toThrow();
    expect(() =>
      sandboxTool.params.parse({ command: "true", pull: true }),
    ).toThrow();
    expect(() =>
      sandboxTool.params.parse({ command: "true", pull: "Missing" }),
    ).toThrow();
  });
});

describe("N-12 strictCwd", () => {
  test.skipIf(!POSIX)(
    "a cwd that is a symlink is refused before docker runs",
    async () => {
      const h = harness();
      const real = join(h.home, "real");
      mkdirSync(real);
      symlinkSync(real, join(h.home, "link"));
      const { promise } = await h.run({
        command: "true",
        cwd: join(h.home, "link"),
        strictCwd: true,
      });
      expect(await promise).toMatchObject({
        status: "error",
        error: { code: "symlinked_cwd" },
      });
      expect(h.spawned).toHaveLength(0);
    },
  );

  test.skipIf(!POSIX)(
    "a cwd with a symlinked parent is refused before docker runs",
    async () => {
      const h = harness();
      const real = join(h.home, "real");
      mkdirSync(join(real, "sub"), { recursive: true });
      symlinkSync(real, join(h.home, "link"));
      const { promise } = await h.run({
        command: "true",
        cwd: join(h.home, "link", "sub"),
        strictCwd: true,
      });
      expect(await promise).toMatchObject({
        status: "error",
        error: { code: "symlinked_cwd" },
      });
      expect(h.spawned).toHaveLength(0);
    },
  );

  test("a real directory is accepted and the call runs", async () => {
    const h = harness();
    const real = join(realpathSync(h.home), "real");
    mkdirSync(real);
    const { promise, proc } = await h.run({
      command: "true",
      cwd: real,
      strictCwd: true,
    });
    expect(h.spawned).toHaveLength(1);
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test.skipIf(!POSIX)(
    "without strictCwd a symlinked cwd still reaches docker (default unchanged)",
    async () => {
      const h = harness();
      const real = join(h.home, "real");
      mkdirSync(real);
      symlinkSync(real, join(h.home, "link"));
      const { promise, proc } = await h.run({
        command: "true",
        cwd: join(h.home, "link"),
      });
      expect(h.spawned).toHaveLength(1);
      proc?.emit("close", 0, null);
      await expect(promise).resolves.toMatchObject({ status: "ok" });
    },
  );

  test.skipIf(!POSIX)(
    "symlinkedCwd flags a symlinked component and clears a real path",
    () => {
      const base = mkdtempSync(join(tmpdir(), "n12-sym-"));
      ownedHomes.push(base);
      const root = realpathSync(base);
      mkdirSync(join(root, "real"));
      symlinkSync(join(root, "real"), join(root, "link"));
      expect(symlinkedCwd(join(root, "real"), process.platform)).toBe(false);
      expect(symlinkedCwd(join(root, "link"), process.platform)).toBe(true);
    },
  );

  test.skipIf(!POSIX)(
    "symlinkedCwd fails closed when a component vanished after the directory check",
    () => {
      // statSync passed just before, so an unreadable component means it was removed or
      // swapped in between: refuse rather than mount whatever is there now.
      const base = mkdtempSync(join(tmpdir(), "n12-gone-"));
      ownedHomes.push(base);
      const root = realpathSync(base);
      mkdirSync(join(root, "gone", "work"), { recursive: true });
      expect(symlinkedCwd(join(root, "gone", "work"), process.platform)).toBe(
        false,
      );
      rmSync(join(root, "gone"), { recursive: true });
      expect(symlinkedCwd(join(root, "gone", "work"), process.platform)).toBe(
        true,
      );
    },
  );
});

describe("N-12 rootless daemon", () => {
  test.skipIf(!POSIX)(
    "a Podman-only device checks its security info and runs in the newly created private project root",
    async () => {
      const bin = mkdtempSync(join(tmpdir(), "df17-bin-"));
      ownedHomes.push(bin);
      const podman = join(bin, "podman");
      writeFileSync(
        podman,
        `#!/bin/sh
if [ "$1" != info ] || [ "$3" != '{{json .Host.Security}}' ]; then exit 1; fi
printf '%s' '{"rootless":true,"seccompEnabled":true}'
`,
        { mode: 0o700 },
      );
      const h = harness({
        dockerPath: null,
        podmanPath: podman,
        dockerInfo: "default",
      });
      const { promise } = await h.run({
        command: "git --version",
        cwd: "~/bokybot-projects",
        strictCwd: true,
      });
      for (let i = 0; i < 100 && h.spawned.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(h.spawned[0]?.file).toBe(podman);
      const args = h.spawned[0]?.args ?? [];
      expect(args[args.indexOf("--user") + 1]).toBe("0:0");
      expect(args[args.indexOf("--network") + 1]).toBe("none");
      expect(args).toContain(
        `type=bind,source=${realpathSync(join(h.home, "bokybot-projects"))},target=/work`,
      );
      expect(statSync(join(h.home, "bokybot-projects")).mode & 0o777).toBe(
        0o700,
      );
      h.spawned[0]?.proc.emit("close", 0, null);
      await expect(promise).resolves.toMatchObject({ status: "ok" });
    },
  );

  test("a rootless daemon selects container root for a chat call", async () => {
    const h = harness({
      dockerInfo: async () =>
        '["name=seccomp,profile=builtin","name=rootless"]',
    });
    const { promise, proc } = await h.run({ command: "true" });
    const args = h.spawned[0]?.args ?? [];
    expect(args[args.indexOf("--user") + 1]).toBe("0:0");
    expect(args).toContain("--cap-drop");
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("a rootless daemon selects container root for a card-run call too", async () => {
    const h = harness({
      dockerInfo: async () =>
        '["name=seccomp,profile=builtin","name=rootless"]',
    });
    const real = join(realpathSync(h.home), "real");
    mkdirSync(real);
    const { promise, proc } = await h.run({
      command: "true",
      cwd: real,
      pull: "never",
      strictCwd: true,
    });
    const args = h.spawned[0]?.args ?? [];
    expect(args[args.indexOf("--user") + 1]).toBe("0:0");
    expect(args[args.indexOf("--pull") + 1]).toBe("never");
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("a rootful daemon keeps --user", async () => {
    const h = harness({
      dockerInfo: async () =>
        '["name=apparmor","name=seccomp,profile=builtin"]',
    });
    const { promise, proc } = await h.run({ command: "true" });
    expect(h.spawned[0]?.args ?? []).toContain("--user");
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("a failed docker info refuses the call: no container runs on a guess", async () => {
    // Fail closed (SEC-32): an unreadable answer can't confirm seccomp, so no container
    // starts, and the rootless question never arises.
    const h = harness({ dockerInfo: async () => null });
    const { promise } = await h.run({ command: "true" });
    const out = await promise;
    expect(out).toMatchObject({
      status: "error",
      error: { code: "sandbox_unconfined" },
    });
    expect(h.spawned).toHaveLength(0);
  });

  test("dockerReportsRootless accepts only the daemon's own marker", () => {
    expect(dockerReportsRootless('["name=rootless"]')).toBe(true);
    expect(
      dockerReportsRootless('["name=apparmor","name=seccomp,profile=builtin"]'),
    ).toBe(false);
    expect(dockerReportsRootless(null)).toBe(false);
    expect(dockerReportsRootless("")).toBe(false);
  });
});

describe("N-12b the daemon check does not block the node", () => {
  test.skipIf(!POSIX)(
    "a slow docker info leaves the event loop alone",
    async () => {
      // The check used to be a blocking call: for its whole timeout the node's event
      // loop was frozen, so heartbeats, progress and cancels did not arrive.
      const dir = mkdtempSync(join(tmpdir(), "n12b-docker-"));
      ownedHomes.push(dir);
      const fake = join(dir, "docker");
      writeFileSync(
        fake,
        "#!/bin/sh\nsleep 1\necho '[\"name=seccomp,profile=builtin\"]'\n",
      );
      chmodSync(fake, 0o755);
      let ticks = 0;
      const timer = setInterval(() => {
        ticks++;
      }, 10);
      const answer = await defaultDockerInfo(fake, process.env);
      clearInterval(timer);
      expect(answer).toContain("seccomp");
      // The timer fired while the daemon was being asked: the loop was not blocked.
      expect(ticks).toBeGreaterThan(0);
    },
  );

  test.skipIf(!POSIX)(
    "a daemon that never answers is given up on, not waited for",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "n12b-hang-"));
      ownedHomes.push(dir);
      const fake = join(dir, "docker");
      // `exec` so the killed process is the sleeper itself, not a child of it.
      writeFileSync(fake, "#!/bin/sh\nexec sleep 5\n");
      chmodSync(fake, 0o755);
      // No answer, so no seccomp can be confirmed: the caller refuses the run.
      expect(await defaultDockerInfo(fake, process.env, 150)).toBe(null);
    },
  );

  test("the container starts only after the daemon answered", async () => {
    let answer: ((info: string | null) => void) | undefined;
    const h = harness({
      dockerInfo: () =>
        new Promise<string | null>((resolve) => {
          answer = resolve;
        }),
    });
    const { promise } = await h.run({ command: "true" });
    // The daemon has not answered yet, so nothing runs.
    expect(h.spawned).toHaveLength(0);
    answer?.('["name=seccomp,profile=builtin"]');
    await new Promise((r) => setTimeout(r, 0));
    expect(h.spawned).toHaveLength(1);
    h.spawned[0]?.proc.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("a call cancelled while the daemon is slow starts no container", async () => {
    const h = harness({
      dockerInfo: () =>
        new Promise<string | null>((resolve) => {
          setTimeout(() => resolve('["name=seccomp,profile=builtin"]'), 50);
        }),
    });
    const { promise, controller } = await h.run({ command: "true" });
    controller.abort();
    const out = await promise;
    expect(out).toMatchObject({ status: "cancelled" });
    expect(h.spawned).toHaveLength(0);
  });

  test.skipIf(!POSIX)(
    "a daemon that never answers refuses the call instead of running a container",
    async () => {
      // The check has a timeout, so a hung daemon does not hang the call either. No
      // answer means no confirmed seccomp profile, so the run is refused (fail closed).
      const dir = mkdtempSync(join(tmpdir(), "n12b-hang-call-"));
      ownedHomes.push(dir);
      const fake = join(dir, "docker");
      // `exec` so the killed process is the sleeper itself, not a child of it.
      writeFileSync(fake, "#!/bin/sh\nexec sleep 30\n");
      chmodSync(fake, 0o755);
      const h = harness({
        dockerPath: fake,
        dockerInfo: "default",
        dockerInfoTimeoutMs: 150,
      });
      const { promise } = await h.run({ command: "true" });
      expect(await promise).toMatchObject({
        status: "error",
        error: { code: "sandbox_unconfined" },
      });
      expect(h.spawned).toHaveLength(0);
    },
  );
});

describe("SB-04 mounts", () => {
  test("the folders land under /mnt, read-only where asked, and never with suid", async () => {
    const h = harness();
    const base = realpathSync(h.home);
    const work = join(base, "work");
    const data = join(base, "data");
    const notes = join(base, "notes");
    mkdirSync(work);
    mkdirSync(data);
    mkdirSync(notes);
    const { promise, proc } = await h.run({
      command: "true",
      cwd: work,
      mounts: [
        { host: data, ro: true },
        { host: notes, ro: false },
      ],
    });
    const args = h.spawned[0]?.args ?? [];
    const mounts = args.filter((_, i, all) => all[i - 1] === "--mount");
    expect(mounts).toEqual([
      `type=bind,source=${work},target=/work`,
      `type=bind,source=${data},target=/mnt/1,readonly,bind-recursive=readonly`,
      `type=bind,source=${notes},target=/mnt/2`,
    ]);
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("a call with folders forces strictCwd: a symlinked cwd is refused", async () => {
    const h = harness();
    const real = join(realpathSync(h.home), "real");
    mkdirSync(real);
    symlinkSync(real, join(h.home, "link"));
    const { promise } = await h.run({
      command: "true",
      cwd: join(h.home, "link"),
      mounts: [{ host: real, ro: true }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "symlinked_cwd" },
    });
    expect(h.spawned).toHaveLength(0);
  });

  test("a read-only folder inside the working directory is refused: /work is read-write", async () => {
    const h = harness();
    const work = join(realpathSync(h.home), "work");
    const inside = join(work, "sub");
    mkdirSync(inside, { recursive: true });
    const { promise } = await h.run({
      command: "true",
      cwd: work,
      mounts: [{ host: inside, ro: true }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "mount_refused" },
    });
    expect(h.spawned).toHaveLength(0);
  });

  test("a read-write folder may be the working directory: it is read-write either way", async () => {
    const h = harness();
    const work = join(realpathSync(h.home), "work");
    mkdirSync(work, { recursive: true });
    const { promise, proc } = await h.run({
      command: "true",
      cwd: work,
      mounts: [{ host: work, ro: false }],
    });
    expect(h.spawned).toHaveLength(1);
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("a read-only folder that holds the working directory is refused", async () => {
    const h = harness();
    const data = join(realpathSync(h.home), "data");
    const work = join(data, "work");
    mkdirSync(work, { recursive: true });
    const { promise } = await h.run({
      command: "true",
      cwd: work,
      mounts: [{ host: data, ro: true }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "mount_refused" },
    });
    expect(h.spawned).toHaveLength(0);
  });

  test("the node's own home is never mountable", async () => {
    const h = harness();
    const base = realpathSync(h.home);
    const nodeHome = join(base, "node-home");
    mkdirSync(nodeHome, { recursive: true });
    const h2 = harness({ protectedPaths: [nodeHome] });
    const { promise } = await h2.run({
      command: "true",
      mounts: [{ host: nodeHome, ro: true }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "path_protected" },
    });
    expect(h2.spawned).toHaveLength(0);
  });

  test("a scoped call's working directory passes the same deny-list", async () => {
    // The working directory is mounted read-write at /work, so a denied folder named
    // there would be reached whatever the mounted folders' deny-list says.
    const h = harness();
    const base = realpathSync(h.home);
    const data = join(base, "data");
    mkdirSync(data);
    const { promise } = await h.run({
      command: "true",
      cwd: "/etc",
      mounts: [{ host: data, ro: true }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "cwd_refused" },
    });
    expect(h.spawned).toHaveLength(0);
  });

  test("a scoped call must name a working directory: the default home is refused", async () => {
    // The default cwd is `~`, and a home folder is on SB-02's deny-list, so a scoped
    // call without a cwd never reaches docker (the Hub names one, SB-03).
    const h = harness();
    const base = realpathSync(h.home);
    const data = join(base, "data");
    mkdirSync(data);
    const { promise } = await h.run({
      command: "true",
      mounts: [{ host: data, ro: true }],
    });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "cwd_refused" },
    });
    expect(h.spawned).toHaveLength(0);
  });

  test("a working directory whose name would break the docker mount spec is refused", async () => {
    // The `--mount` spec is CSV: a comma in the name would smuggle a second field
    // (`source=/etc`) past every check.
    const h = harness();
    const base = realpathSync(h.home);
    const tricky = join(base, "work,source=/etc");
    mkdirSync(tricky, { recursive: true });
    const { promise } = await h.run({ command: "true", cwd: tricky });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "invalid_path" },
    });
    expect(h.spawned).toHaveLength(0);
  });

  test("a call without folders keeps the old working-directory rules", async () => {
    // N-11's workdir rules are unchanged: the deny-list applies to a scoped call.
    const h = harness();
    const { promise, proc } = await h.run({ command: "true", cwd: "/etc" });
    expect(h.spawned).toHaveLength(1);
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });
});

describe("SB-04 the container's user", () => {
  test("a rootful daemon without a known user is refused: no root-owned files", async () => {
    const h = harness({ user: undefined });
    const { promise } = await h.run({ command: "true" });
    expect(await promise).toMatchObject({
      status: "error",
      error: { code: "sandbox_user_unknown" },
    });
    expect(h.spawned).toHaveLength(0);
  });

  test("a rootless daemon without a known user runs as container root", async () => {
    const h = harness({
      user: undefined,
      dockerInfo: async () =>
        '["name=seccomp,profile=builtin","name=rootless"]',
    });
    const { promise, proc } = await h.run({ command: "true" });
    const args = h.spawned[0]?.args ?? [];
    expect(args[args.indexOf("--user") + 1]).toBe("0:0");
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("a rootful daemon keeps the node's own uid, so a read-write folder is not root's", async () => {
    const h = harness({ user: "1000:1000" });
    const { promise, proc } = await h.run({ command: "true" });
    const args = h.spawned[0]?.args ?? [];
    expect(args[args.indexOf("--user") + 1]).toBe("1000:1000");
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });

  test("the container gets no privilege and no setuid: caps dropped, no-new-privileges, nosuid /tmp", async () => {
    const h = harness({ user: "1000:1000" });
    const { promise, proc } = await h.run({ command: "true" });
    const args = h.spawned[0]?.args ?? [];
    expect(args[args.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(args[args.indexOf("--security-opt") + 1]).toBe("no-new-privileges");
    // Docker has no `nosuid` for a bind mount, so the kernel ignores the setuid bit
    // instead: no-new-privileges. The tmpfs it does allow it on is mounted nosuid.
    expect(args[args.indexOf("--tmpfs") + 1]).toBe("/tmp:rw,nosuid,size=64m");
    proc?.emit("close", 0, null);
    await expect(promise).resolves.toMatchObject({ status: "ok" });
  });
});

describe("Podman + Docker multi-engine detection, fallback, and diagnostics", () => {
  test("dockerArgs emits Podman-compatible --network private and readonly mounts without bind-recursive=readonly", () => {
    const podmanArgs = dockerArgs({
      name: "bokybot-sb-podman",
      image: "alpine:3.21",
      command: "echo hi",
      hostDir: "/tmp/work",
      mounts: [{ host: "/tmp/docs", target: "/mnt/1", ro: true }],
      network: true,
      env: {},
      user: "0:0",
      engine: "podman",
    });
    expect(podmanArgs[podmanArgs.indexOf("--network") + 1]).toBe("private");
    expect(podmanArgs).toContain(
      "type=bind,source=/tmp/docs,target=/mnt/1,readonly",
    );
    expect(podmanArgs.join(" ")).not.toContain("bind-recursive=readonly");
    expect(podmanArgs).toContain("--cap-drop");
    expect(podmanArgs).toContain("ALL");
    expect(podmanArgs).toContain("no-new-privileges");
    expect(podmanArgs).toContain("--read-only");

    const podmanNoNet = dockerArgs({
      name: "bokybot-sb-podman-off",
      image: "alpine:3.21",
      command: "echo hi",
      hostDir: "/tmp/work",
      network: false,
      env: {},
      user: "0:0",
      engine: "podman",
    });
    expect(podmanNoNet[podmanNoNet.indexOf("--network") + 1]).toBe("none");
  });

  test("dockerCliEnv forwards Podman rootless/config variables while keeping BOKY_* secrets out", () => {
    const env = dockerCliEnv({
      PATH: "/usr/bin",
      XDG_RUNTIME_DIR: "/run/user/1000",
      XDG_CONFIG_HOME: "/home/u/.config",
      XDG_DATA_HOME: "/home/u/.local/share",
      CONTAINERS_CONF: "/home/u/containers.conf",
      BOKY_TOKEN: "top-secret",
      AWS_SECRET_ACCESS_KEY: "nope",
    });
    expect(env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
    expect(env.XDG_CONFIG_HOME).toBe("/home/u/.config");
    expect(env.XDG_DATA_HOME).toBe("/home/u/.local/share");
    expect(env.CONTAINERS_CONF).toBe("/home/u/containers.conf");
    expect(env.BOKY_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  test.skipIf(!POSIX)(
    "falls back from unreachable Docker (permission denied) to working rootless Podman (Hilda scenario)",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "sb-fallback-"));
      ownedHomes.push(dir);
      const fakeDocker = join(dir, "docker");
      const fakePodman = join(dir, "podman");
      writeFileSync(
        fakeDocker,
        '#!/bin/sh\necho "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock" >&2\nexit 1\n',
      );
      writeFileSync(
        fakePodman,
        `#!/bin/sh\necho '{"rootless":true,"seccompEnabled":true,"seccompProfilePath":"/usr/share/containers/seccomp.json"}'\n`,
      );
      chmodSync(fakeDocker, 0o755);
      chmodSync(fakePodman, 0o755);

      const work = join(dir, "work");
      mkdirSync(work);
      let handler: Handler | undefined;
      const spawned: Array<{ file: string; args: string[] }> = [];
      registerSandboxTool(
        {
          registerTool: (_def: unknown, fn: Handler) => {
            handler = fn;
          },
        } as unknown as Parameters<typeof registerSandboxTool>[0],
        {
          home: dir,
          platform: "linux",
          which: (cmd) =>
            cmd === "docker"
              ? fakeDocker
              : cmd === "podman"
                ? fakePodman
                : undefined,
          spawnDocker: (file, args) => {
            spawned.push({ file, args });
            const p = new FakeProc();
            queueMicrotask(() => p.emit("close", 0, null));
            return p as unknown as ChildProcess;
          },
          killContainer: () => {},
        },
      );
      if (!handler) throw new Error("sandbox handler not registered");
      const out = await handler(
        { command: "echo ok", cwd: work, network: true },
        { signal: new AbortController().signal, progress: () => {} },
      );
      expect(out.status).toBe("ok");
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.file).toBe(fakePodman);
      expect(spawned[0]?.args[spawned[0].args.indexOf("--user") + 1]).toBe(
        "0:0",
      );
      expect(spawned[0]?.args[spawned[0].args.indexOf("--network") + 1]).toBe(
        "private",
      );
    },
  );

  test.skipIf(!POSIX)(
    "detects podman-docker shim on /usr/bin/docker and probes Host.Security cleanly (Yankee scenario)",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "sb-podman-shim-"));
      ownedHomes.push(dir);
      const fakeShim = join(dir, "docker");
      writeFileSync(
        fakeShim,
        `#!/bin/sh
echo "Emulate Docker CLI using podman." >&2
if [ "$3" = "{{json .SecurityOptions}}" ]; then
  echo "Error: template: info:1:2: executing "info" at <.SecurityOptions>: can't evaluate field SecurityOptions in type *define.Info" >&2
  exit 125
fi
echo '{"rootless":true,"seccompEnabled":true,"seccompProfilePath":"/usr/share/containers/seccomp.json"}'
`,
      );
      chmodSync(fakeShim, 0o755);
      const probed = await probeContainerEngine(fakeShim, process.env);
      expect(probed).toEqual({
        ok: true,
        engine: "podman",
        info: '["name=rootless","name=seccomp"]',
      });
    },
  );

  test.skipIf(!POSIX)(
    "reports sandbox_daemon_unreachable when Docker is installed but socket is denied and Podman is absent",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "sb-unreachable-"));
      ownedHomes.push(dir);
      const fakeDocker = join(dir, "docker");
      writeFileSync(
        fakeDocker,
        '#!/bin/sh\necho "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2\nexit 1\n',
      );
      chmodSync(fakeDocker, 0o755);

      const work = join(dir, "work");
      mkdirSync(work);
      let handler: Handler | undefined;
      registerSandboxTool(
        {
          registerTool: (_def: unknown, fn: Handler) => {
            handler = fn;
          },
        } as unknown as Parameters<typeof registerSandboxTool>[0],
        {
          home: dir,
          platform: "linux",
          which: (cmd) => (cmd === "docker" ? fakeDocker : undefined),
          spawnDocker: () => {
            throw new Error("should not spawn");
          },
          killContainer: () => {},
        },
      );
      if (!handler) throw new Error("sandbox handler not registered");
      const out = await handler(
        { command: "echo ok", cwd: work },
        { signal: new AbortController().signal, progress: () => {} },
      );
      expect(out).toMatchObject({
        status: "error",
        error: { code: "sandbox_daemon_unreachable" },
      });
    },
  );

  test.skipIf(!POSIX)(
    "fails closed when Podman reports seccomp disabled or unconfined",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "sb-podman-unconfined-"));
      ownedHomes.push(dir);
      const fakePodman = join(dir, "podman");
      writeFileSync(
        fakePodman,
        `#!/bin/sh\necho '{"rootless":true,"seccompEnabled":true,"seccompProfilePath":"unconfined"}'\n`,
      );
      chmodSync(fakePodman, 0o755);
      const probed = await probeContainerEngine(fakePodman, process.env);
      expect(probed).toEqual({
        ok: true,
        engine: "podman",
        info: '["name=rootless"]',
      });
      expect(dockerReportsUnconfined(probed.ok ? probed.info : null)).toBe(
        true,
      );
    },
  );
});
