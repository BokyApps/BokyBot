/**
 * DA-04 abuse cases (T4.11, INV-08, INV-24, SEC-32): an MCP server the owner marked
 * untrusted (a `docker` block in `mcp.json`) runs in its own container, through the node
 * sandbox's guardrails. What that container may see of the host is the folder the server's
 * config names and nothing else: not the node's own key, not another untrusted server's
 * folder, not the host's processes. A server that breaks one of those rules never gets a
 * container at all.
 *
 * The docker CLI is a stub the test writes: it records the command line it was given and
 * answers `docker info`, so the node's own decisions (the mount, the network, the user,
 * the daemon's seccomp) can be read without a Docker daemon.
 */
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpConfig, startMcpServers } from "@bokybot/node";

/** A daemon that confirms its seccomp profile, like a normal one. */
const SECCOMP = '["name=seccomp,profile=builtin"]';
/** A daemon whose security options say nothing about seccomp. */
const NO_SECCOMP = '["name=apparmor"]';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "mcpsec-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A stub `docker`: it records every call and answers `docker info`. */
function fakeDocker(info: string) {
  const dir = folder();
  const script = join(dir, "docker");
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      // Only shell builtins: the node runs the CLI with a PATH of its own.
      'if [ "$1" = "info" ]; then',
      `  printf '%s\\n' '${info}'`,
      "  exit 0",
      "fi",
      'printf \'%s\\n\' "$*" >> "$HOME/calls.txt"',
      "exit 1",
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  const calls = () => {
    let text = "";
    try {
      text = readFileSync(join(dir, "calls.txt"), "utf8");
    } catch {
      return [];
    }
    return text.split("\n").filter((line) => line !== "");
  };
  return {
    dir,
    calls,
    /** The `docker run` command lines the node ran, in order. */
    runs: () => calls().filter((line) => line.startsWith("run ")),
  };
}

interface Server {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  docker?: { image: string; network?: "none" | "bridge" };
}

async function start(
  servers: Record<string, Server>,
  options: {
    docker: ReturnType<typeof fakeDocker>;
    home: string;
    protectedPaths: string[];
    maxSandboxMode?: "host" | "scoped" | "sandboxed";
    /** The node's log lines, when the test wants to read them. */
    warnings?: string[];
  },
) {
  const warnings = options.warnings ?? [];
  const tools = await startMcpServers(
    McpConfig.parse({
      mcpServers: Object.fromEntries(
        Object.entries(servers).map(([name, server]) => [
          name,
          {
            command: server.command,
            args: server.args ?? [],
            env: server.env ?? {},
            ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
            ...(server.docker === undefined ? {} : { docker: server.docker }),
          },
        ]),
      ),
    }),
    {
      logger: {
        debug() {},
        info() {},
        warn: (message: string, fields?: Record<string, unknown>) => {
          warnings.push(`${message} ${JSON.stringify(fields ?? {})}`);
        },
        error() {},
      },
      // The stub docker writes its record into its own HOME.
      env: { PATH: options.docker.dir, HOME: options.docker.dir },
      platform: "linux",
      isolation: {
        home: options.home,
        protectedPaths: options.protectedPaths,
        maxSandboxMode: options.maxSandboxMode ?? "host",
        platform: "linux",
      },
    },
  );
  cleanups.push(() => tools.close());
  return { tools, warnings };
}

test.skipIf(process.platform === "win32")(
  "an untrusted server's container holds nothing of the host but the folder its config names",
  async () => {
    const docker = fakeDocker(SECCOMP);
    const work = folder();
    const nodeHome = folder();
    writeFileSync(join(nodeHome, "device.json"), '{"privateKey":"key"}');
    await start(
      {
        files: {
          command: "mcp-files",
          cwd: work,
          docker: { image: "acme/mcp-files" },
        },
      },
      { docker, home: folder(), protectedPaths: [nodeHome] },
    );

    const runs = docker.runs();
    expect(runs).toHaveLength(1);
    const run = runs[0] ?? "";
    // Its own folder, and nothing else of the host.
    expect(run).toContain(
      `--mount type=bind,source=${realpathSync(work)},target=/work`,
    );
    expect(run).not.toContain(nodeHome);
    expect(run).not.toContain("device.json");
    expect(run).not.toContain("docker.sock");
    // The sandbox's guardrails, and no way out.
    expect(run).toContain("--network none");
    expect(run).toContain("--read-only");
    expect(run).toContain("--cap-drop ALL");
    expect(run).toContain("--security-opt no-new-privileges");
    expect(run).not.toContain("--privileged");
    expect(run).not.toContain("--pid ");
    expect(run).not.toContain("--ipc ");
    expect(run).not.toContain("--network host");
  },
);

test.skipIf(process.platform === "win32")(
  "a server that names the node's own home never gets a container",
  async () => {
    const docker = fakeDocker(SECCOMP);
    const nodeHome = folder();
    writeFileSync(join(nodeHome, "device.json"), '{"privateKey":"key"}');
    const warnings: string[] = [];
    const { tools } = await start(
      {
        files: {
          command: "mcp-files",
          cwd: nodeHome,
          docker: { image: "acme/mcp-files" },
        },
      },
      { docker, home: folder(), protectedPaths: [nodeHome], warnings },
    );

    // Refused before anything ran: the container never existed, so it never saw the key.
    expect(docker.runs()).toEqual([]);
    expect(docker.calls()).toEqual([]);
    expect(tools.listing.servers).toEqual([]);
    // The owner is told which rule refused it (the rule, never the path).
    expect(warnings.join("\n")).toContain("refused");
    expect(warnings.join("\n")).not.toContain(nodeHome);
  },
);

test.skipIf(process.platform === "win32")(
  "two untrusted servers get two containers, and neither can see the other's folder",
  async () => {
    const docker = fakeDocker(SECCOMP);
    const one = folder();
    const two = folder();
    await start(
      {
        files: {
          command: "mcp-files",
          cwd: one,
          docker: { image: "acme/mcp-files" },
        },
        web: {
          command: "mcp-web",
          cwd: two,
          docker: { image: "acme/mcp-web" },
        },
      },
      { docker, home: folder(), protectedPaths: [] },
    );

    const runs = docker.runs();
    expect(runs).toHaveLength(2);
    const nameOf = (run: string) => {
      const parts = run.split(" ");
      return parts[parts.indexOf("--name") + 1] ?? "";
    };
    // Servers start concurrently, so their launch order is not stable.
    runs.sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    expect(nameOf(runs[0] ?? "")).toMatch(/^bokybot-mcp-files-/);
    expect(nameOf(runs[1] ?? "")).toMatch(/^bokybot-mcp-web-/);
    expect(nameOf(runs[0] ?? "")).not.toBe(nameOf(runs[1] ?? ""));
    expect(runs[0]).toContain(realpathSync(one));
    expect(runs[0]).not.toContain(realpathSync(two));
    expect(runs[1]).toContain(realpathSync(two));
    expect(runs[1]).not.toContain(realpathSync(one));
    // Processes too: each container keeps its own pid, ipc and uts namespaces, and
    // neither joins the other's (or the host's) namespaces or volumes.
    for (const run of runs) {
      expect(run).not.toMatch(
        /--(pid|ipc|uts|userns|network|volumes-from)[= ](host|container:)/,
      );
      expect(run).not.toContain("--volumes-from");
      expect(run).not.toContain("--privileged");
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a trusted server (no docker block) keeps today's path and never reaches docker",
  async () => {
    const docker = fakeDocker(SECCOMP);
    const warnings: string[] = [];
    await start(
      { plain: { command: join(folder(), "missing-server") } },
      { docker, home: folder(), protectedPaths: [], warnings },
    );

    // Spawned as a plain process (it doesn't exist, so it fails to start), not refused
    // by the container rules and never handed to the docker CLI.
    expect(docker.calls()).toEqual([]);
    expect(warnings.join("\n")).toContain("didn't start");
    expect(warnings.join("\n")).not.toContain("refused");
  },
);

test.skipIf(process.platform === "win32")(
  "a server that tries to mount another server's folder is refused",
  async () => {
    const docker = fakeDocker(SECCOMP);
    const shared = folder();
    const { tools } = await start(
      {
        files: {
          command: "mcp-files",
          cwd: shared,
          docker: { image: "acme/mcp-files" },
        },
        web: {
          command: "mcp-web",
          cwd: shared,
          docker: { image: "acme/mcp-web" },
        },
      },
      { docker, home: folder(), protectedPaths: [] },
    );

    // The first server has the folder; the second one is refused rather than share it.
    expect(docker.runs()).toHaveLength(1);
    expect(docker.runs()[0]).toContain(realpathSync(shared));
    expect(tools.listing.servers).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "a server that tries to mount a folder inside another server's is refused",
  async () => {
    const docker = fakeDocker(SECCOMP);
    const outer = folder();
    const inner = join(outer, "logs");
    mkdirSync(inner);
    await start(
      {
        files: {
          command: "mcp-files",
          cwd: outer,
          docker: { image: "acme/mcp-files" },
        },
        web: {
          command: "mcp-web",
          cwd: inner,
          docker: { image: "acme/mcp-web" },
        },
      },
      { docker, home: folder(), protectedPaths: [] },
    );

    // The inner folder is reached through the outer one, so it is refused too.
    expect(docker.runs()).toHaveLength(1);
    expect(docker.runs()[0]).toContain(realpathSync(outer));
    expect(docker.runs()[0]).not.toContain("/logs");
  },
);

test.skipIf(process.platform === "win32")(
  "a folder reached through a symlink is mounted by its real path, never the link",
  async () => {
    const docker = fakeDocker(SECCOMP);
    const work = folder();
    const link = join(folder(), "link");
    symlinkSync(work, link);
    await start(
      {
        files: {
          command: "mcp-files",
          cwd: link,
          docker: { image: "acme/mcp-files" },
        },
      },
      { docker, home: folder(), protectedPaths: [] },
    );

    const runs = docker.runs();
    expect(runs).toHaveLength(1);
    const run = runs[0] ?? "";
    // The path that was checked is the path that is mounted (SEC-32): a link may not
    // point the mount somewhere the rules never saw.
    expect(run).toContain(
      `--mount type=bind,source=${realpathSync(work)},target=/work`,
    );
    expect(run).not.toContain(link);
  },
);

test.skipIf(process.platform === "win32")(
  "a server that reaches another server's folder through a symlink is refused",
  async () => {
    const docker = fakeDocker(SECCOMP);
    const shared = folder();
    const link = join(folder(), "link");
    symlinkSync(shared, link);
    const { tools } = await start(
      {
        files: {
          command: "mcp-files",
          cwd: shared,
          docker: { image: "acme/mcp-files" },
        },
        web: {
          command: "mcp-web",
          cwd: link,
          docker: { image: "acme/mcp-web" },
        },
      },
      { docker, home: folder(), protectedPaths: [] },
    );

    // The link resolves to the first server's folder, so the second one is refused
    // rather than given a second way into it.
    expect(docker.runs()).toHaveLength(1);
    expect(docker.runs()[0]).toContain(realpathSync(shared));
    expect(tools.listing.servers).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "a daemon that cannot confirm seccomp gets no untrusted server",
  async () => {
    const docker = fakeDocker(NO_SECCOMP);
    const work = folder();
    const warnings: string[] = [];
    const { tools } = await start(
      {
        files: {
          command: "mcp-files",
          cwd: work,
          docker: { image: "acme/mcp-files" },
        },
      },
      { docker, home: folder(), protectedPaths: [], warnings },
    );

    expect(docker.runs()).toEqual([]);
    expect(tools.listing.servers).toEqual([]);
    // The owner is told why: the daemon, not the server, is the problem.
    expect(warnings.join("\n")).toContain("seccomp");
  },
);

test.skipIf(process.platform === "win32")(
  "a sandboxed ceiling gives an untrusted server no host folder at all",
  async () => {
    const docker = fakeDocker(SECCOMP);
    const work = folder();
    await start(
      {
        files: {
          command: "mcp-files",
          cwd: work,
          docker: { image: "acme/mcp-files" },
        },
      },
      {
        docker,
        home: folder(),
        protectedPaths: [],
        maxSandboxMode: "sandboxed",
      },
    );

    expect(docker.runs()).toEqual([]);
  },
);
