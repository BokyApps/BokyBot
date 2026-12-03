import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { silentLogger } from "./log.ts";
import {
  loadMcpConfig,
  McpConfig,
  McpConfigError,
  type McpContainer,
  type McpIsolationContext,
  type McpServerConfig,
  type McpTools,
  mcpContainer,
  mcpDockerArgs,
  startMcpServers,
} from "./mcp.ts";
import type { ToolContext } from "./registry.ts";

const FAKE = join(import.meta.dir, "testing", "fake-mcp-server.ts");
const quiet = silentLogger;
const started: McpTools[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const m of started.splice(0)) await m.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const server = (env: Record<string, string> = {}) => ({
  command: process.execPath,
  args: [FAKE],
  env,
});

async function start(
  servers: Record<string, ReturnType<typeof server>>,
  env: Record<string, string | undefined> = process.env,
) {
  const m = await startMcpServers(
    { mcpServers: servers },
    { logger: quiet, env },
  );
  started.push(m);
  return m;
}

const ctx = (signal = new AbortController().signal) =>
  ({ signal }) as unknown as ToolContext;

describe("MCP servers on a node (H-45)", () => {
  test("a server's tools are listed across pages, renamed into mcp_<server>_, and callable", async () => {
    const m = await start({ fake: server() });
    const names = m.tools.map((t) => t.def.spec.name);
    expect(names).toEqual([
      "mcp_fake_echo",
      "mcp_fake_fail",
      "mcp_fake_env",
      "mcp_fake_wait",
      "mcp_fake_big_tool_v2",
    ]);
    // The Hub gets the server's own names and text, to check and fence.
    expect(m.listing.servers[0]?.tools.map((t) => t.name)).toContain(
      "Big-Tool.v2",
    );
    const echo = m.tools.find((t) => t.def.spec.name === "mcp_fake_echo");
    expect(await echo?.handler({ text: "hi" }, ctx())).toEqual({
      status: "ok",
      output: "hi",
    });
    const fail = m.tools.find((t) => t.def.spec.name === "mcp_fake_fail");
    expect((await fail?.handler({}, ctx()))?.status).toBe("error");
  });

  test("a server never inherits the node's credential, only the variables its config names; those are secrets", async () => {
    const m = await start(
      { fake: server({ GITHUB_TOKEN: "ghp-0123456789" }) },
      {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        BOKY_NODE_TOKEN: "node-token-must-not-leak",
        AWS_SECRET_ACCESS_KEY: "aws",
      },
    );
    const env = m.tools.find((t) => t.def.spec.name === "mcp_fake_env");
    const out = (await env?.handler({}, ctx()))?.output ?? "";
    expect(out.split(",")).toContain("GITHUB_TOKEN");
    expect(out).not.toContain("BOKY_NODE_TOKEN");
    expect(out).not.toContain("AWS_SECRET_ACCESS_KEY");
    expect(m.secrets).toEqual(["ghp-0123456789"]);
  });

  test("a cancelled call returns at once", async () => {
    const m = await start({ fake: server() });
    const wait = m.tools.find((t) => t.def.spec.name === "mcp_fake_wait");
    const ac = new AbortController();
    const pending = wait?.handler({}, ctx(ac.signal));
    setTimeout(() => ac.abort(), 20);
    expect((await pending)?.status).toBe("cancelled");
  });

  test("a server that won't start, or floods its stdout, is left out; the rest still run", async () => {
    const m = await start({
      broken: { command: "/nonexistent/mcp-server", args: [], env: {} },
      flood: server({ FAKE_MCP_MODE: "huge" }),
      chatty: server({ FAKE_MCP_MODE: "garbage" }),
    });
    expect(m.listing.servers.map((s) => s.name)).toEqual(["chatty"]);
    expect(m.tools).toHaveLength(5);
  });
});

describe("MCP server hygiene (H-45 review)", () => {
  test("closing a server also stops what it started, even after the server itself exits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcppid-"));
    dirs.push(dir);
    const pidFile = join(dir, "pid");
    const m = await start({
      fake: server({ FAKE_MCP_MODE: "spawnchild", FAKE_MCP_PIDFILE: pidFile }),
    });
    const pid = Number(await Bun.file(pidFile).text());
    expect(() => process.kill(pid, 0)).not.toThrow();
    await m.close();
    await Bun.sleep(50);
    // Gone, or a zombie waiting for init to reap it: either way, not running.
    const state = await Bun.file(`/proc/${pid}/stat`)
      .text()
      .then((t) => t.slice(t.lastIndexOf(")") + 2, t.lastIndexOf(")") + 3))
      .catch(() => "gone");
    expect(["gone", "Z", "X"]).toContain(state);
  });

  test("a server that floods the node with its own requests is cut off and left out", async () => {
    const m = await start({
      flood: server({ FAKE_MCP_MODE: "requests" }),
      fake: server(),
    });
    expect(m.listing.servers.map((s) => s.name)).toEqual(["fake"]);
  });
});

describe("mcp.json", () => {
  const write = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), "mcpcfg-"));
    dirs.push(dir);
    const path = join(dir, "mcp.json");
    writeFileSync(path, text);
    chmodSync(path, 0o600);
    return path;
  };

  test("no file means no servers", async () => {
    expect(
      await loadMcpConfig(join(tmpdir(), "no-such-dir", "mcp.json")),
    ).toBeNull();
  });

  test("a bad server name, a BOKY_ variable or broken JSON is refused, without echoing values", async () => {
    for (const text of [
      JSON.stringify({ mcpServers: { Git_Hub: { command: "x" } } }),
      JSON.stringify({
        mcpServers: {
          gh: { command: "x", env: { BOKY_NODE_TOKEN: "secret-value-xyz" } },
        },
      }),
      "{ not json secret-value-xyz",
      // A pasted secret as a variable's name.
      JSON.stringify({
        mcpServers: { gh: { command: "x", env: { "secret-value-xyz": "v" } } },
      }),
    ]) {
      const err = await loadMcpConfig(write(text)).catch((e) => e);
      expect(err).toBeInstanceOf(McpConfigError);
      expect(String(err.message)).not.toContain("secret-value-xyz");
    }
  });

  test.skipIf(process.platform === "win32")(
    "a config another account could have written is refused before any command runs (H-45 review M3)",
    async () => {
      const text = JSON.stringify({ mcpServers: { gh: { command: "x" } } });
      const uid = process.getuid?.() ?? 0;
      const ok = write(text);
      expect(await loadMcpConfig(ok, { uid })).not.toBeNull();

      const shared = write(text);
      chmodSync(shared, 0o666);
      await expect(loadMcpConfig(shared, { uid })).rejects.toThrow(
        McpConfigError,
      );

      const openDir = write(text);
      chmodSync(dirname(openDir), 0o777);
      await expect(loadMcpConfig(openDir, { uid })).rejects.toThrow(
        "directory",
      );

      await expect(loadMcpConfig(ok, { uid: uid + 1 })).rejects.toThrow(
        "belong to this user",
      );
    },
  );
});

describe("MCP server network policy (SEC-41)", () => {
  const parse = (cfg: unknown) =>
    McpConfig.parse({ mcpServers: { files: cfg } }).mcpServers.files;

  /** A real folder: a mount that does not exist is not mounted. */
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), "mcpwork-"));
    dirs.push(dir);
    return dir;
  };

  /** The container an untrusted server would run in (DA-04). */
  const container = (
    cfg: McpServerConfig,
    ctx: Partial<McpIsolationContext> = {},
  ): McpContainer => {
    const plan = mcpContainer("files", cfg, {
      home: "/home/me",
      protectedPaths: [],
      maxSandboxMode: "host",
      ...ctx,
    });
    if (!plan.ok) throw new Error(plan.reason);
    return plan.container;
  };

  test("a docker server has no network unless its config asks for one", () => {
    const quiet = parse({
      command: "mcp-files",
      args: ["--root", "/work"],
      docker: { image: "ghcr.io/acme/mcp-files:1.2" },
    });
    if (!quiet) throw new Error("no server");
    const args = mcpDockerArgs(quiet, container(quiet), "1000:1000");
    expect(args[args.indexOf("--network") + 1]).toBe("none");
    // Exec form after the image: the server's own command line, no shell.
    expect(args.slice(-4)).toEqual([
      "ghcr.io/acme/mcp-files:1.2",
      "mcp-files",
      "--root",
      "/work",
    ]);
    for (const flag of ["--read-only", "--cap-drop", "--pids-limit", "-i"]) {
      expect(args).toContain(flag);
    }
    expect(args[args.indexOf("--user") + 1]).toBe("1000:1000");

    const online = parse({
      command: "mcp-web",
      docker: { image: "acme/mcp-web", network: "bridge" },
    });
    if (!online) throw new Error("no server");
    const open = mcpDockerArgs(online, container(online), undefined);
    expect(open[open.indexOf("--network") + 1]).toBe("bridge");
  });

  test("a docker server gets only its own variables and its cwd, never the node's environment", () => {
    const work = folder();
    const cfg = parse({
      command: "mcp-files",
      cwd: work,
      env: { NOTES_KEY: "k-123456789" },
      docker: { image: "acme/mcp-files" },
    });
    if (!cfg) throw new Error("no server");
    const args = mcpDockerArgs(cfg, container(cfg), undefined);
    // By name only: argv is readable by every user of the machine, the value isn't in it.
    const vars = args.filter((_, i) => args[i - 1] === "-e");
    expect(vars).toEqual(["NOTES_KEY"]);
    expect(args.join(" ")).not.toContain("k-123456789");
    expect(args.join(" ")).not.toContain("BOKY_");
    expect(args[args.indexOf("--mount") + 1]).toBe(
      `type=bind,source=${realpathSync(work)},target=/work`,
    );

    const noDir = parse({ command: "x", docker: { image: "acme/x" } });
    if (!noDir) throw new Error("no server");
    expect(mcpDockerArgs(noDir, container(noDir), undefined)).not.toContain(
      "--mount",
    );
  });

  test("a docker server can't set a variable docker itself reads, nor mount a cwd that adds options", () => {
    for (const cfg of [
      {
        command: "x",
        env: { DOCKER_HOST: "tcp://evil:2375" },
        docker: { image: "acme/x" },
      },
      { command: "x", env: { path: "/tmp/evil" }, docker: { image: "acme/x" } },
      { command: "x", cwd: "notes", docker: { image: "acme/x" } },
      { command: "x", cwd: "/home/me/notes:/etc", docker: { image: "acme/x" } },
      { command: "x", cwd: "/home/me,readonly", docker: { image: "acme/x" } },
    ]) {
      expect(() => parse(cfg)).toThrow();
    }
    // A plain process may: the CLI isn't involved.
    expect(
      parse({ command: "x", env: { PATH: "/opt/bin" }, cwd: "notes" }),
    ).toBeDefined();
  });

  test("an image that is really a docker option, or an unknown docker setting, is refused", () => {
    for (const docker of [
      { image: "--privileged" },
      { image: "-v/:/host" },
      { image: "Acme/Bad" },
      { image: "acme/x", network: "host" },
      { image: "acme/x", privileged: true },
    ]) {
      expect(() => parse({ command: "x", docker })).toThrow();
    }
  });

  test("a docker server is left out when docker isn't installed, and the node still starts", async () => {
    const tools = await startMcpServers(
      McpConfig.parse({
        mcpServers: { boxed: { command: "x", docker: { image: "acme/x" } } },
      }),
      {
        logger: quiet,
        env: { PATH: "/nonexistent" },
        platform: "linux",
        isolation: {
          home: "/home/me",
          protectedPaths: [],
          maxSandboxMode: "host",
        },
      },
    );
    started.push(tools);
    expect(tools.listing.servers).toEqual([]);
  });
});

describe("untrusted MCP servers run in their own container (DA-04)", () => {
  const parse = (cfg: unknown) =>
    McpConfig.parse({ mcpServers: { files: cfg } }).mcpServers.files;
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), "mcpwork-"));
    dirs.push(dir);
    return dir;
  };
  const context = (
    ctx: Partial<McpIsolationContext> = {},
  ): McpIsolationContext => ({
    home: "/home/me",
    protectedPaths: [],
    maxSandboxMode: "host",
    ...ctx,
  });

  test("each untrusted server gets its own container, named for it, with only its own folder", () => {
    const one = folder();
    const two = folder();
    const first = parse({
      command: "mcp-files",
      cwd: one,
      docker: { image: "acme/mcp-files" },
    });
    const second = parse({
      command: "mcp-web",
      cwd: two,
      docker: { image: "acme/mcp-web" },
    });
    if (!first || !second) throw new Error("no server");
    const a = mcpContainer("files", first, context());
    const b = mcpContainer("web", second, context());
    if (!a.ok || !b.ok) throw new Error("refused");
    expect(a.container.name).toMatch(/^bokybot-mcp-files-[0-9a-f]{8}$/);
    expect(b.container.name).toMatch(/^bokybot-mcp-web-[0-9a-f]{8}$/);
    expect(a.container.name).not.toBe(b.container.name);

    const args = mcpDockerArgs(first, a.container, "1000:1000");
    const mounts = args.filter((_, i) => args[i - 1] === "--mount");
    expect(mounts).toEqual([
      `type=bind,source=${realpathSync(one)},target=/work`,
    ]);
    // One container per server: neither can see the other's folder.
    expect(args.join(" ")).not.toContain(realpathSync(two));
  });

  test("a second untrusted server may not have the folder the first one has", () => {
    const work = folder();
    const cfg = parse({
      command: "mcp-files",
      cwd: work,
      docker: { image: "acme/mcp-files" },
    });
    if (!cfg) throw new Error("no server");
    const first = mcpContainer("files", cfg, context());
    if (!first.ok) throw new Error("refused");
    const taken = new Set([realpathSync(work)]);
    const second = mcpContainer("web", cfg, context(), taken);
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error("unreachable");
    expect(second.reason).toContain("another untrusted server");
  });

  test("a second untrusted server may not have a folder inside the first one's", () => {
    const work = folder();
    const inner = join(work, "logs");
    mkdirSync(inner);
    const cfg = parse({
      command: "mcp-files",
      cwd: work,
      docker: { image: "acme/mcp-files" },
    });
    const nested = parse({
      command: "mcp-web",
      cwd: inner,
      docker: { image: "acme/mcp-web" },
    });
    if (!cfg || !nested) throw new Error("no server");
    const first = mcpContainer("files", cfg, context());
    if (!first.ok) throw new Error("refused");
    const taken = new Set([realpathSync(work)]);
    // The inner folder is reached through the outer one: the second server may not have it.
    const second = mcpContainer("web", nested, context(), taken);
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error("unreachable");
    expect(second.reason).toContain("another untrusted server");
  });

  test("the node's own home and the deny-list are refused", () => {
    const home = folder();
    const own = parse({
      command: "mcp-files",
      cwd: home,
      docker: { image: "acme/mcp-files" },
    });
    if (!own) throw new Error("no server");
    const refused = mcpContainer(
      "files",
      own,
      context({ protectedPaths: [home] }),
    );
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("unreachable");
    expect(refused.reason).toContain("credential");

    const system = parse({
      command: "mcp-files",
      cwd: "/etc",
      docker: { image: "acme/mcp-files" },
    });
    if (!system) throw new Error("no server");
    expect(mcpContainer("files", system, context()).ok).toBe(false);
  });

  test("a sandboxed ceiling allows no host folder at all", () => {
    const work = folder();
    const cfg = parse({
      command: "mcp-files",
      cwd: work,
      docker: { image: "acme/mcp-files" },
    });
    if (!cfg) throw new Error("no server");
    const plan = mcpContainer(
      "files",
      cfg,
      context({ maxSandboxMode: "sandboxed" }),
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) throw new Error("unreachable");
    expect(plan.reason).toContain("no host folder");

    // Without a folder it still runs, on a throwaway /work.
    const bare = parse({
      command: "mcp-files",
      docker: { image: "acme/mcp-files" },
    });
    if (!bare) throw new Error("no server");
    const ok = mcpContainer(
      "files",
      bare,
      context({ maxSandboxMode: "sandboxed" }),
    );
    if (!ok.ok) throw new Error(ok.reason);
    const args = mcpDockerArgs(bare, ok.container, "1000:1000");
    expect(args).not.toContain("--mount");
    const tmpfs = args.filter((_, i) => args[i - 1] === "--tmpfs");
    expect(tmpfs.some((t) => t.startsWith("/work"))).toBe(true);
  });

  test("without the node's own folders there is nothing to check a mount against", () => {
    const work = folder();
    const cfg = parse({
      command: "mcp-files",
      cwd: work,
      docker: { image: "acme/mcp-files" },
    });
    if (!cfg) throw new Error("no server");
    const plan = mcpContainer("files", cfg, null);
    expect(plan.ok).toBe(false);
  });

  test("a refused server is left out, with the rule that refused it", async () => {
    const own = folder();
    const warnings: string[] = [];
    const tools = await startMcpServers(
      McpConfig.parse({
        mcpServers: {
          boxed: {
            command: "mcp-files",
            cwd: own,
            docker: { image: "acme/mcp-files" },
          },
        },
      }),
      {
        logger: {
          debug() {},
          info() {},
          warn: (message: string) => {
            warnings.push(message);
          },
          error() {},
        },
        env: { PATH: "/nonexistent" },
        platform: "linux",
        isolation: context({ protectedPaths: [own] }),
      },
    );
    started.push(tools);
    expect(tools.listing.servers).toEqual([]);
    expect(warnings).toContain("an MCP server was refused; leaving it out");
  });
});
