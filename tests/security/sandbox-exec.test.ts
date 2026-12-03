/**
 * Abuse cases for N-11, the node's `sandbox` tool. TASKS.md rule 6.
 *
 * `sandbox` is exec-risk inside a container, so these tests are about the
 * container boundary and what policy can't see once a call is approved:
 *
 * - the image is a name, never a command: shell syntax in `image` is refused
 *   before docker runs, and the command travels as one `sh -c` argument;
 * - the network stays off unless the call asks for it, and nothing else in the
 *   call can switch it on;
 * - the node's own credential never reaches the container through `env`;
 * - a stopped call kills the container under dockerd, not just the CLI, so a
 *   "stopped" call keeps working after the user said no.
 *
 * Docker itself is faked: CI has no daemon, and the boundary under test is the
 * arguments the node builds, not dockerd.
 */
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
import {
  type DockerSpawn,
  registerSandboxTool,
  sandboxTool,
} from "@bokybot/node";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";

const POSIX = process.platform !== "win32";

/**
 * A reachable rootless daemon that already holds the default image (N-12b, D-14). The
 * ownership test below needs a real one; without it the test skips, and the argv half
 * (`--user 0:0`) stays pinned by the injected-daemon tests.
 */
const LIVE_ROOTLESS = ((): boolean => {
  const docker = POSIX ? Bun.which("docker") : null;
  if (!docker) return false;
  const ask = (args: string[]) =>
    Bun.spawnSync([docker, ...args], { timeout: 5_000 });
  const info = ask(["info", "--format", "{{json .SecurityOptions}}"]);
  return (
    info.exitCode === 0 &&
    info.stdout.toString().includes('"name=rootless"') &&
    ask(["image", "inspect", "alpine:3.21"]).exitCode === 0
  );
})();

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
    env?: Record<string, string>;
    platform?: NodeJS.Platform;
    /** Protected paths under the temp home; cli.ts protects the node's own home (SEC-32). */
    protect?: (home: string) => string[];
    /** Injected `docker info` (N-12, SEC-32). Default: rootful, seccomp on, so no real docker runs. */
    dockerInfo?: (() => Promise<string | null>) | "default";
    /** Where the docker CLI is. Default: /usr/bin/docker. */
    which?: () => string | undefined;
    /** How long the daemon may take to answer (N-12b). Only with the node's own check. */
    dockerInfoTimeoutMs?: number;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "n11-sec-home-"));
  homes.push(home);
  const spawned: {
    file: string;
    args: string[];
    proc: FakeProc;
    env: Record<string, string | undefined>;
  }[] = [];
  const killed: string[] = [];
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
      which: extra.which ?? (() => "/usr/bin/docker"),
      ...(extra.protect ? { protectedPaths: extra.protect(home) } : {}),
      ...(extra.env ? { env: extra.env } : {}),
      ...(extra.platform ? { platform: extra.platform } : {}),
      // "default": the node's own asynchronous `docker info` (N-12b), so the test can
      // watch what a real daemon does to the node's event loop.
      ...(extra.dockerInfo === "default"
        ? {}
        : { dockerInfo: extra.dockerInfo ?? (async () => SECCOMP_ON) }),
      ...(extra.dockerInfoTimeoutMs
        ? { dockerInfoTimeoutMs: extra.dockerInfoTimeoutMs }
        : {}),
      spawnDocker,
      killContainer: (_file, name) => {
        killed.push(name);
      },
    },
  );
  const run = (
    args: Record<string, unknown>,
    signal = new AbortController().signal,
  ): Promise<{ promise: Promise<Output>; proc: FakeProc | undefined }> => {
    if (!tool) throw new Error("not registered");
    const registered = tool;
    const parsed = registered.def.params.parse(args);
    return startRun(registered, parsed, signal);
  };
  const startRun = async (
    registered: { def: ToolDef; handler: Handler },
    parsed: unknown,
    signal: AbortSignal,
  ): Promise<{ promise: Promise<Output>; proc: FakeProc | undefined }> => {
    const before = spawned.length;
    const promise = registered.handler(parsed, {
      callId: "call_sandboxab1" as ToolCallId,
      deviceId: "dev_sandboxab1" as DeviceId,
      risk: "exec",
      signal,
      progress: () => {},
    });
    // The daemon's answer is awaited before the container starts (N-12b), so the spawn
    // lands on the next tick: wait for it, so the argv can be read.
    await new Promise((r) => setTimeout(r, 0));
    const last =
      spawned.length > before ? spawned[spawned.length - 1] : undefined;
    return { promise, proc: last?.proc };
  };
  /** Waits for the container to start: the daemon's answer is awaited first (N-12b). */
  const waitForSpawn = async (): Promise<FakeProc | undefined> => {
    for (let i = 0; i < 300 && spawned.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return spawned[spawned.length - 1]?.proc;
  };
  return { home, spawned, killed, run, waitForSpawn };
}

function networkFlag(args: string[]): string | undefined {
  const i = args.indexOf("--network");
  return i === -1 ? undefined : args[i + 1];
}

describe("SEC N-11: the image is a name, never a command", () => {
  test("shell syntax in image is refused before docker runs", async () => {
    const s = sandbox();
    for (const image of [
      "alpine; docker run --privileged evil",
      "$(touch /tmp/pwned)",
      "`touch /tmp/pwned`",
      "alpine && evil",
      "alpine|evil",
    ]) {
      const { promise } = await s.run({ command: "true", image });
      const out = await promise;
      expect(out).toMatchObject({
        status: "error",
        error: { code: "bad_image" },
      });
    }
    expect(s.spawned).toHaveLength(0);
  });

  test("a digest-pinned image is allowed; tags and names are not shell", async () => {
    const s = sandbox();
    const { promise, proc } = await s.run({
      command: "true",
      image: `alpine@sha256:${"a".repeat(64)}`,
    });
    proc?.emit("close", 0, null);
    expect((await promise).status).toBe("ok");
    expect(s.spawned).toHaveLength(1);
  });
});

describe("SEC N-11: the network toggle cannot be smuggled", () => {
  test("the default call runs with --network none, exactly once", async () => {
    const s = sandbox();
    const { promise, proc } = await s.run({ command: "echo hi" });
    proc?.emit("close", 0, null);
    await promise;
    expect(
      (s.spawned[0]?.args ?? []).filter((a) => a === "--network"),
    ).toHaveLength(1);
    expect(networkFlag(s.spawned[0]?.args ?? [])).toBe("none");
  });

  test("network syntax inside command and image stays a container argument", async () => {
    const s = sandbox();
    const { promise, proc } = await s.run({
      command: "docker run --network bridge evil",
      network: false,
    });
    proc?.emit("close", 0, null);
    await promise;
    // One --network flag (ours, "none"); the rest is the sh -c payload.
    expect(
      (s.spawned[0]?.args ?? []).filter((a) => a === "--network"),
    ).toHaveLength(1);
    expect(networkFlag(s.spawned[0]?.args ?? [])).toBe("none");
    const dashC = (s.spawned[0]?.args ?? []).indexOf("-c");
    expect((s.spawned[0]?.args ?? [])[dashC + 1]).toEqual(
      "docker run --network bridge evil",
    );
  });
});

describe("SEC N-11: credentials and mounts", () => {
  test("a call cannot ask for BOKY_* variables, in any case", () => {
    for (const name of ["BOKY_NODE_TOKEN", "boky_node_token", "Boky_X"]) {
      expect(() =>
        sandboxTool.params.parse({ command: "true", env: { [name]: "x" } }),
      ).toThrow();
    }
  });

  test("only the call's workdir is mounted, at /work", async () => {
    const s = sandbox();
    const { promise, proc } = await s.run({ command: "true", cwd: "~" });
    proc?.emit("close", 0, null);
    await promise;
    const mounts = (s.spawned[0]?.args ?? []).filter(
      (_, i, all) => all[i - 1] === "--mount",
    );
    expect(mounts).toHaveLength(1);
    expect(mounts[0]).toMatch(/^type=bind,source=.+,target=\/work$/);
    expect(mounts[0]).not.toContain("/etc");
  });
});

describe("SEC-32: the workdir is never the node's own home", () => {
  test("a cwd that is a protected path is refused before docker runs", async () => {
    // The workdir is mounted read-write; were it the node's home, the container
    // could read the node's key and config (INV-08, INV-24). cli.ts protects it.
    const s = sandbox({ protect: (home) => [home] });
    const { promise } = await s.run({ command: "true", cwd: "~" });
    const out = await promise;
    expect(out).toMatchObject({
      status: "error",
      error: { code: "path_protected" },
    });
    expect(s.spawned).toHaveLength(0);
  });

  test("a symlink into the protected home is refused too", async () => {
    // Protection is judged on the directory's real path, so a benign-looking
    // name in an unprotected place cannot smuggle the home in as the workdir.
    const s = sandbox({ protect: (home) => [home] });
    symlinkSync(s.home, join(s.home, "alias"), "dir");
    const { promise } = await s.run({ command: "true", cwd: "alias" });
    const out = await promise;
    expect(out).toMatchObject({
      status: "error",
      error: { code: "path_protected" },
    });
    expect(s.spawned).toHaveLength(0);
  });

  test("the mount is the directory's real path, so a symlink cannot swap it after the check", async () => {
    // The checked path and the mounted path must be the same one: if docker were
    // handed the caller's symlink, a host-side swap between the check and the
    // spawn would mount a directory the check never saw (SEC-32 review, TOCTOU).
    const s = sandbox();
    const target = mkdtempSync(join(tmpdir(), "n11-real-"));
    homes.push(target);
    symlinkSync(target, join(s.home, "link"), "dir");
    const { promise, proc } = await s.run({ command: "true", cwd: "link" });
    proc?.emit("close", 0, null);
    await promise;
    const args = s.spawned[0]?.args ?? [];
    const mount = args[args.indexOf("--mount") + 1];
    expect(mount).toBe(`type=bind,source=${realpathSync(target)},target=/work`);
  });

  test("a cwd that contains the node's home is refused, so ~ never mounts the device key", async () => {
    // The default layout: the node's home is ~/.config/bokybot-node, and the default cwd is
    // ~. Mounting ~ would put device.json and mcp.json at /work/.config/bokybot-node.
    const s = sandbox({
      protect: (home) => {
        const nodeHome = join(home, ".config", "bokybot-node");
        mkdirSync(nodeHome, { recursive: true });
        return [nodeHome];
      },
    });
    for (const cwd of [undefined, "~", ".config"]) {
      const { promise } = await s.run(
        cwd === undefined ? { command: "true" } : { command: "true", cwd },
      );
      const out = await promise;
      expect(out).toMatchObject({
        status: "error",
        error: { code: "path_protected" },
      });
    }
    // A sibling of the node's home is still a workdir.
    mkdirSync(join(s.home, "project"));
    const { promise, proc } = await s.run({ command: "true", cwd: "project" });
    proc?.emit("close", 0, null);
    expect((await promise).status).toBe("ok");
    expect(s.spawned).toHaveLength(1);
  });
});

describe("SEC-32: the container's security options can't be downgraded", () => {
  test("the only --security-opt is no-new-privileges: seccomp and AppArmor stay on", async () => {
    // The node passes no seccomp/AppArmor profile, so the daemon's defaults apply
    // (checked below). What must never happen is an option that turns them off
    // (unconfined) or grants privileges: assert the exact security options on the wire.
    // Unlike `--user`, `--security-opt no-new-privileges` is emitted on every
    // platform: the daemon is Linux wherever the node runs docker (Docker Desktop
    // runs a Linux VM), so the assertion does not depend on the host OS (SEC-32 review).
    const s = sandbox();
    const { promise, proc } = await s.run({ command: "id" });
    proc?.emit("close", 0, null);
    await promise;
    const args = s.spawned[0]?.args ?? [];
    const securityOpts = args.filter(
      (_, i) => args[i - 1] === "--security-opt",
    );
    expect(securityOpts).toEqual(["no-new-privileges"]);
    const joined = args.join(" ");
    expect(joined).not.toContain("seccomp=unconfined");
    expect(joined).not.toContain("apparmor=unconfined");
    expect(joined).not.toContain("--privileged");
  });

  test("a daemon that runs containers without seccomp is refused before docker run", async () => {
    // A kernel without seccomp, or `seccomp-profile: unconfined` in daemon.json, would run
    // the container with every syscall open; the node's own `docker info` says so.
    for (const info of [
      '["name=apparmor","name=cgroupns"]',
      '["name=seccomp,profile=unconfined","name=rootless"]',
      "[]",
      // An unreadable answer cannot confirm seccomp, so it is refused too (fail closed).
      "",
      "not json",
      "null",
    ]) {
      const s = sandbox({ dockerInfo: async () => info });
      const { promise } = await s.run({ command: "true" });
      const out = await promise;
      expect(out).toMatchObject({
        status: "error",
        error: { code: "sandbox_unconfined" },
      });
      expect(s.spawned).toHaveLength(0);
    }
  });

  test("a daemon's default or custom seccomp profile runs", async () => {
    for (const info of [
      '["name=apparmor","name=seccomp,profile=builtin","name=cgroupns"]',
      '["name=seccomp,profile=/etc/docker/seccomp.json"]',
    ]) {
      const s = sandbox({ dockerInfo: async () => info });
      const { promise, proc } = await s.run({ command: "true" });
      proc?.emit("close", 0, null);
      expect((await promise).status).toBe("ok");
    }
  });
});

describe("SEC N-11: a stopped call stops the container", () => {
  test("an abort kills the named container, not just the CLI", async () => {
    const s = sandbox();
    const controller = new AbortController();
    const { promise, proc } = await s.run(
      { command: "sleep 60" },
      controller.signal,
    );
    controller.abort();
    proc?.emit("close", null, "SIGKILL");
    const out = await promise;
    expect(out.status).toBe("cancelled");
    const runArgs = s.spawned[0]?.args ?? [];
    const name = runArgs[runArgs.indexOf("--name") + 1];
    if (name === undefined) throw new Error("no container name in args");
    expect(name).toMatch(/^bokybot-sb-/);
    expect(s.killed).toEqual([name]);
  });
});

describe("SEC N-11: the container is never more powerful than the shell tool", () => {
  test("it runs as the node's own user, with no capabilities and no privilege escalation", async () => {
    // The host's own platform: forcing "linux" on a Windows runner made the sandbox refuse
    // the call before docker ever ran, so nothing below was checked there at all.
    const s = sandbox();
    const { promise, proc } = await s.run({ command: "id" });
    proc?.emit("close", 0, null);
    await promise;
    const args = s.spawned[0]?.args ?? [];
    const image = args.indexOf("alpine:3.21");
    const flags = args.slice(0, image);
    // The node's own uid:gid comes from the host it runs on, and a Windows host has none.
    if (process.getuid !== undefined) {
      const user = flags[flags.indexOf("--user") + 1] ?? "";
      expect(flags).toContain("--user");
      // As root the container could write the mounted directory as host root.
      expect(user).toMatch(/^\d+:\d+$/);
      if (process.getuid() !== 0) expect(user.startsWith("0:")).toBe(false);
    }
    expect(flags[flags.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(flags[flags.indexOf("--security-opt") + 1]).toBe(
      "no-new-privileges",
    );
    expect(flags).not.toContain("--privileged");
  });

  test("the docker CLI sees where the daemon is, never the node's token", async () => {
    const s = sandbox({
      env: {
        PATH: "/usr/bin",
        HOME: "/home/u",
        DOCKER_HOST: "unix:///run/user/1000/docker.sock",
        BOKY_NODE_TOKEN: "planted-node-token",
        AWS_SECRET_ACCESS_KEY: "planted-aws",
      },
    });
    const { promise, proc } = await s.run({ command: "true" });
    proc?.emit("close", 0, null);
    await promise;
    const spawn = s.spawned[0];
    expect(spawn?.env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/u",
      DOCKER_HOST: "unix:///run/user/1000/docker.sock",
    });
    expect(JSON.stringify(spawn?.args)).not.toContain("planted");
  });
});

describe("SEC N-12: strictCwd closes the symlink mount", () => {
  test.skipIf(!POSIX)(
    "a cwd reached through a symlink is refused before docker mounts it (T8.06)",
    async () => {
      // `docker -v` follows host symlinks, so a cwd that names a real path could mount the
      // symlink's target instead — e.g. a card folder's `link -> /` mounting the whole host.
      const s = sandbox();
      const base = realpathSync(s.home);
      mkdirSync(join(base, "real"));
      symlinkSync(join(base, "real"), join(base, "link"));
      const { promise } = await s.run({
        command: "true",
        cwd: join(base, "link"),
        strictCwd: true,
      });
      expect(await promise).toMatchObject({
        status: "error",
        error: { code: "symlinked_cwd" },
      });
      expect(s.spawned).toHaveLength(0);
    },
  );

  test("a real workdir is still mounted, exactly once, at /work", async () => {
    const s = sandbox();
    const base = realpathSync(s.home);
    mkdirSync(join(base, "real"));
    const { promise, proc } = await s.run({
      command: "true",
      cwd: join(base, "real"),
      strictCwd: true,
    });
    proc?.emit("close", 0, null);
    await promise;
    const mounts = (s.spawned[0]?.args ?? []).filter(
      (_, i, all) => all[i - 1] === "--mount",
    );
    expect(mounts).toHaveLength(1);
    expect(mounts[0]).toBe(
      `type=bind,source=${join(base, "real")},target=/work`,
    );
  });
});

describe("SEC N-12: pull and rootless boundaries", () => {
  test("pull never is on the argv, exactly once, so a missing image never reaches a registry", async () => {
    const s = sandbox();
    const { promise, proc } = await s.run({ command: "true", pull: "never" });
    proc?.emit("close", 0, null);
    await promise;
    const args = s.spawned[0]?.args ?? [];
    expect(args.filter((a) => a === "--pull")).toHaveLength(1);
    expect(args[args.indexOf("--pull") + 1]).toBe("never");
    // A model cannot smuggle another policy in: the schema rejects anything but the two.
    expect(() =>
      sandboxTool.params.parse({ command: "true", pull: "always" }),
    ).toThrow();
  });

  test("a rootless daemon selects container root and keeps every other guardrail", async () => {
    const s = sandbox({
      dockerInfo: async () =>
        '["name=seccomp,profile=builtin","name=rootless"]',
    });
    const { promise, proc } = await s.run({ command: "id" });
    proc?.emit("close", 0, null);
    await promise;
    const args = s.spawned[0]?.args ?? [];
    // Container root maps to the node user and overrides an image-declared USER.
    expect(args[args.indexOf("--user") + 1]).toBe("0:0");
    // Dropping it must not weaken anything else.
    expect(args[args.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(args[args.indexOf("--security-opt") + 1]).toBe("no-new-privileges");
    expect(args).not.toContain("--privileged");
    expect(networkFlag(args)).toBe("none");
  });

  test("a forged or failed docker info stays rootful: --user is kept", async () => {
    // The node runs `docker info` itself; a model cannot reach this. A failed call must not
    // grant more than the default, and a string that merely mentions rootless is not the marker.
    // Readable answers that are not the rootless marker keep --user (seccomp on, so the
    // SEC-32 check passes and the N-12 question is reached).
    for (const info of [
      '["name=seccomp,profile=builtin","rootless"]',
      '["name=seccomp,profile=builtin","name=notrootless"]',
      '["name=seccomp,profile=/etc/name=rootless.json"]',
    ]) {
      const s = sandbox({ dockerInfo: async () => info });
      const { promise, proc } = await s.run({ command: "true" });
      proc?.emit("close", 0, null);
      await promise;
      expect(s.spawned[0]?.args ?? []).toContain("--user");
    }
    // An unreadable answer (no reply, or not a list) is refused before docker runs (SEC-32).
    for (const info of [null, "", "rootless", '{"name":"rootless"}']) {
      const s = sandbox({ dockerInfo: async () => info });
      const { promise } = await s.run({ command: "true" });
      const out = await promise;
      expect(out).toMatchObject({
        status: "error",
        error: { code: "sandbox_unconfined" },
      });
      expect(s.spawned).toHaveLength(0);
    }
  });

  test("a daemon that turns rootful between calls gets --user back on the next call", async () => {
    // `docker context use` can repoint the CLI without restarting the node; a cached
    // "rootless" would then run the next container as host root.
    let info = '["name=seccomp,profile=builtin","name=rootless"]';
    const s = sandbox({ dockerInfo: async () => info });
    const first = await s.run({ command: "true" });
    first.proc?.emit("close", 0, null);
    await first.promise;
    info = '["name=seccomp,profile=builtin"]';
    const second = await s.run({ command: "true" });
    second.proc?.emit("close", 0, null);
    await second.promise;
    const rootlessArgs = s.spawned[0]?.args ?? [];
    expect(rootlessArgs[rootlessArgs.indexOf("--user") + 1]).toBe("0:0");
    expect(s.spawned[1]?.args ?? []).toContain("--user");
  });
});

describe("SEC N-12b: the daemon check cannot wedge the node", () => {
  test.skipIf(!POSIX)(
    "a slow daemon leaves the node running: the event loop keeps turning",
    async () => {
      // The node asks the daemon about itself before every run. That ask used to block
      // the node's event loop for its whole timeout, so a hung daemon froze the node:
      // no heartbeats, no progress, no cancels, and no other call could start.
      const dir = mkdtempSync(join(tmpdir(), "n12b-sec-docker-"));
      homes.push(dir);
      const fake = join(dir, "docker");
      writeFileSync(
        fake,
        '#!/bin/sh\nsleep 1\necho \'["name=apparmor","name=seccomp,profile=builtin"]\'\n',
      );
      chmodSync(fake, 0o755);
      const s = sandbox({ dockerInfo: "default", which: () => fake });
      let ticks = 0;
      const timer = setInterval(() => {
        // Counted only while the container has not started: the node has to keep
        // running while the daemon is being asked.
        if (s.spawned.length === 0) ticks++;
      }, 10);
      const { promise } = await s.run({ command: "true" });
      // The daemon is slow: the container starts only once it answered.
      const proc = await s.waitForSpawn();
      clearInterval(timer);
      // The heartbeat fired while the daemon was being asked.
      expect(ticks).toBeGreaterThan(0);
      // And the call still ran, with the daemon's own answer.
      expect(s.spawned).toHaveLength(1);
      proc?.emit("close", 0, null);
      await expect(promise).resolves.toMatchObject({ status: "ok" });
    },
  );

  test.skipIf(!POSIX)(
    "a daemon that never answers is given up on: no container runs",
    async () => {
      // A hung daemon must not hang the call forever, and it must never lead to a
      // container running with an unconfirmed seccomp profile (SEC-32, fail closed).
      const dir = mkdtempSync(join(tmpdir(), "n12b-sec-hang-"));
      homes.push(dir);
      const fake = join(dir, "docker");
      // `exec` so the killed process is the sleeper itself, not a child of it.
      writeFileSync(fake, "#!/bin/sh\nexec sleep 30\n");
      chmodSync(fake, 0o755);
      const s = sandbox({
        dockerInfo: "default",
        which: () => fake,
        dockerInfoTimeoutMs: 200,
      });
      let ticks = 0;
      const timer = setInterval(() => {
        ticks++;
      }, 10);
      const { promise } = await s.run({ command: "true" });
      const out = await promise;
      clearInterval(timer);
      expect(out).toMatchObject({
        status: "error",
        error: { code: "sandbox_unconfined" },
      });
      // No container: the daemon's answer was never read.
      expect(s.spawned).toHaveLength(0);
      // And the node kept running while the daemon was being asked.
      expect(ticks).toBeGreaterThan(0);
    },
  );
});

describe("SEC N-12b: a rootless run writes as the node user", () => {
  test.skipIf(!LIVE_ROOTLESS)(
    "a write to /work on a live rootless daemon lands owned by the node user, not a subuid",
    async () => {
      // Without `--user 0:0` the image's own USER ran, which a rootless daemon maps to a
      // host subuid: the file landed owned by a stranger or the write failed (D-14).
      const home = mkdtempSync(join(tmpdir(), "n12b-live-home-"));
      homes.push(home);
      const work = join(home, "work");
      mkdirSync(work);
      let handler: Handler | undefined;
      registerSandboxTool(
        {
          registerTool(_def: ToolDef, h: Handler) {
            handler = h;
          },
        } as unknown as Parameters<typeof registerSandboxTool>[0],
        { home },
      );
      const out = await handler?.(
        sandboxTool.params.parse({
          command: "touch /work/owned",
          cwd: work,
          image: "alpine:3.21",
          pull: "never",
        }),
        {
          callId: "call_sandboxlv1" as ToolCallId,
          deviceId: "dev_sandboxlv1" as DeviceId,
          risk: "exec",
          signal: new AbortController().signal,
          progress: () => {},
        },
      );
      expect(out).toMatchObject({ status: "ok", exitCode: 0 });
      expect(statSync(join(work, "owned")).uid).toBe(process.getuid?.() ?? -1);
    },
    30_000,
  );
});
