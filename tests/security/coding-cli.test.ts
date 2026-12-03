/**
 * Abuse cases for N-21, the `coding_cli` tool. TASKS.md rule 6, threat model T4.13/T6.05.
 *
 * The Hub may auto-approve an exec call (the default `smart` policy has `exec: "auto"`), so
 * the node must hold the line itself:
 *
 * - a permissive flag (`--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`)
 *   must not be reachable through any argument, and the model must not be able to open that
 *   gate — the permission is device policy, not a call param (T4.13);
 * - the node's own credential and conversation token must not reach the child (INV-24);
 * - a proxy token (T6.05) must never be minted for a CLI the Hub cannot serve (H-18);
 * - the call's cwd is a path, never a command;
 * - a cancel must stop the CLI and everything it started.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Node } from "@bokybot/node";
import {
  type CodingCliToolOptions,
  registerCodingCliTool,
  registerShellTool,
  type ShellToolOptions,
} from "@bokybot/node";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";

const POSIX = process.platform !== "win32";

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

function codingCli(options: CodingCliToolOptions = {}) {
  let tool: { def: ToolDef; handler: Handler } | undefined;
  registerCodingCliTool(
    {
      registerTool(def: ToolDef, handler: Handler) {
        tool = { def, handler };
      },
    } as unknown as Node,
    options,
  );
  return (
    args: Record<string, unknown>,
    signal = new AbortController().signal,
    progress: (stream: string, data: string) => void = () => {},
  ): Promise<Output> => {
    if (!tool) throw new Error("not registered");
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_cliabuse01" as ToolCallId,
      deviceId: "dev_cliabuse01" as DeviceId,
      risk: "exec",
      signal,
      progress,
    });
  };
}

/** A stand-in node carrying the coding-CLI and shell tools, to call either. */
function tools(options: {
  codingCli?: CodingCliToolOptions;
  shell?: ShellToolOptions;
}) {
  const registered = new Map<string, { def: ToolDef; handler: Handler }>();
  const node = {
    registerTool(def: ToolDef, handler: Handler) {
      registered.set(def.spec.name, { def, handler });
    },
  } as unknown as Node;
  registerCodingCliTool(node, options.codingCli ?? {});
  registerShellTool(node, options.shell ?? {});
  return (
    name: string,
    args: Record<string, unknown>,
    progress: (stream: string, data: string) => void = () => {},
  ): Promise<Output> => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_cliabuse01" as ToolCallId,
      deviceId: "dev_cliabuse01" as DeviceId,
      risk: "exec",
      signal: new AbortController().signal,
      progress,
    });
  };
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "boky-coding-abuse-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function fakeCli(name: string, body: string): string {
  const path = join(home, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (check: () => boolean, ms: number) => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  return check();
};

describe.skipIf(!POSIX)("SEC N-21: the permissive-flag gate (T4.13)", () => {
  const codexBad = [
    ["--dangerously-skip-permissions"],
    ["--dangerously-bypass-approvals-and-sandbox"],
    ["danger-full-access"],
    ["-a", "never"],
    ["--ask-for-approval=never"],
    ["-c", "approval_policy=never"],
  ];
  const claudeBad = [
    ["--dangerously-skip-permissions"],
    ["--permission-mode", "bypassPermissions"],
    ["--permission-mode=bypassPermissions"],
    ["--allowedTools", "Bash"],
    ["--allowed-tools", "Bash(*)"],
    ["--settings", '{"permissions":{"defaultMode":"bypassPermissions"}}'],
  ];

  test("a flag outside the allowlist is refused before the CLI is spawned", async () => {
    const cli = join(home, "codex");
    writeFileSync(cli, `#!/bin/sh\ntouch ${join(home, "ran")}\n`, {
      mode: 0o755,
    });
    const call = codingCli({ which: () => cli });
    for (const args of codexBad) {
      const out = await call({ cli: "codex", cwd: home, prompt: "x", args });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("unsafe_flag");
    }
    for (const args of claudeBad) {
      const out = await call({ cli: "claude", cwd: home, prompt: "x", args });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("unsafe_flag");
    }
    expect(existsSync(join(home, "ran"))).toBe(false);
  });

  test("a flag-shaped prompt follows `--`, so the CLI can't read it as a flag", async () => {
    const out = await codingCli({
      which: () => fakeCli("codex", `printf '%s\\n' "$@"`),
    })({
      cli: "codex",
      cwd: home,
      prompt: "--dangerously-skip-permissions",
    });
    expect(out.status).toBe("ok");
    expect(out.output).toContain("--\n--dangerously-skip-permissions");
  });

  test("a call can't set the device-policy permission itself", async () => {
    const out = await codingCli({ which: () => fakeCli("codex", "true") })({
      cli: "codex",
      cwd: home,
      prompt: "x",
      args: ["--yolo"],
      allowUnsafe: true,
    });
    expect(out.error?.code).toBe("unsafe_flag");
  });
});

describe.skipIf(!POSIX)(
  "SEC N-21: the node's credential never reaches the CLI (INV-24)",
  () => {
    const canary = `boky-canary-${crypto.randomUUID()}`;

    test("the child's environment is the allowlist, token and all filtered", async () => {
      const cli = fakeCli("codex", "env");
      const out = await codingCli({
        which: () => cli,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          BOKY_NODE_TOKEN: canary,
          AWS_SECRET_ACCESS_KEY: canary,
        },
      })({ cli: "codex", cwd: home, prompt: "x" });
      expect(out.status).toBe("ok");
      expect(out.output).not.toContain(canary);
      expect(out.output).not.toMatch(/BOKY_/);
    });
  },
);

describe.skipIf(!POSIX)(
  "SEC N-21: no proxy token is minted for a CLI the Hub can't serve (H-18, T6.05)",
  () => {
    test("the default auth sets no proxy env and emits no token", async () => {
      const cli = fakeCli(
        "codex",
        `printf 'BASE=%s\\nKEY=%s\\nBOKY=%s\\n' "\${OPENAI_BASE_URL:-none}" "\${OPENAI_API_KEY:-none}" "\${BOKYBOT_PROXY_TOKEN:-none}"`,
      );
      const seen: string[] = [];
      const out = await codingCli({ which: () => cli })(
        { cli: "codex", cwd: home, prompt: "x" },
        undefined,
        (_s, data) => seen.push(data),
      );
      expect(out.output).toContain("BASE=none");
      expect(out.output).toContain("KEY=none");
      expect(out.output).toContain("BOKY=none");
      expect(out.output).not.toMatch(/bkp1\./);
      for (const chunk of seen) expect(chunk).not.toMatch(/bkp1\./);
    });

    test("a node without proxy auth (setup token only) refuses every CLI", async () => {
      for (const cli of ["codex", "claude", "dsh"] as const) {
        const out = await codingCli({
          which: () =>
            fakeCli(cli, `printf 'KEY=%s\\n' "\${OPENAI_API_KEY:-none}"`),
        })({ cli, cwd: home, prompt: "x", auth: "proxy" });
        expect(out.status).toBe("error");
        expect(out.error?.code).toBe("proxy_unsupported");
        expect(out.output).not.toMatch(/bkp1\./);
      }
    });

    test("DSH is refused even by a node that has proxy auth", async () => {
      const out = await codingCli({
        which: () => fakeCli("dsh", "env"),
        proxyAuth: {
          hubUrl: "wss://hub.example",
          mint: async () => "bkp1.dev1.1700000000000.sig-abcdef",
        },
      })({ cli: "dsh", cwd: home, prompt: "x", auth: "proxy" });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("proxy_unsupported");
    });
  },
);

describe.skipIf(!POSIX)(
  "SEC H-18b: the minted proxy token never leaves through the tool (T6.05, INV-24)",
  () => {
    const TOKEN = "bkp1.dev1.1700000000000.sig-abcdef";

    test("a CLI that prints its environment shows [redacted], never the token", async () => {
      const cli = fakeCli("codex", "env");
      const seen: string[] = [];
      const out = await codingCli({
        which: () => cli,
        proxyAuth: {
          hubUrl: "wss://hub.example/ws/node",
          mint: async () => TOKEN,
        },
      })(
        {
          cli: "codex",
          cwd: home,
          prompt: "x",
          auth: "proxy",
          args: ["--model", "prov/m"],
        },
        undefined,
        (_s, data) => seen.push(data),
      );
      expect(out.output).toContain("[redacted]");
      expect(out.output).not.toContain(TOKEN);
      expect(seen.join("")).not.toContain(TOKEN);
    });

    test("codex's proxy argv points at the Hub, never api.openai.com, and keeps the token out of argv", async () => {
      // Codex 0.16x ignores OPENAI_BASE_URL and would default to api.openai.com, sending
      // the spend token there (H-18b e2e). The custom provider config must name the Hub,
      // and the token must stay in the environment, never in the argv a prompt could read.
      const cli = fakeCli("codex", `printf '%s\\n' "$@"`);
      const out = await codingCli({
        which: () => cli,
        proxyAuth: {
          hubUrl: "wss://hub.example/ws/node",
          mint: async () => TOKEN,
        },
      })({
        cli: "codex",
        cwd: home,
        prompt: "x",
        auth: "proxy",
        args: ["--model", "prov/m"],
      });
      expect(out.status).toBe("ok");
      expect(out.output).toContain(
        "model_providers.boky.base_url=https://hub.example/api/llm/v1",
      );
      expect(out.output).toContain("model_providers.boky.wire_api=responses");
      expect(out.output).toContain(
        "model_providers.boky.supports_websockets=false",
      );
      expect(out.output).toContain(
        "model_providers.boky.env_key=BOKYBOT_PROXY_TOKEN",
      );
      expect(out.output).not.toContain("OPENAI_API_KEY");
      expect(out.output).not.toContain("api.openai.com");
      expect(out.output).not.toContain(TOKEN);
    });

    test("the token sits only in a Boky-only variable, so another provider cannot read it", async () => {
      // A profile or project config that selects a provider other than `boky` reads
      // OPENAI_API_KEY; the node must not put the spend token there (H-18b review).
      const cli = fakeCli(
        "codex",
        `printf 'BOKY=%s\\nOTA=%s\\n' "\${BOKYBOT_PROXY_TOKEN:-none}" "\${OPENAI_API_KEY:-none}"`,
      );
      const out = await codingCli({
        which: () => cli,
        proxyAuth: {
          hubUrl: "wss://hub.example/ws/node",
          mint: async () => TOKEN,
        },
      })({
        cli: "codex",
        cwd: home,
        prompt: "x",
        auth: "proxy",
        args: ["--model", "prov/m"],
      });
      expect(out.status).toBe("ok");
      expect(out.output).toContain("BOKY=[redacted]");
      expect(out.output).toContain("OTA=none");
      expect(out.output).not.toContain(TOKEN);
    });

    test("with allowUnsafe, a model arg cannot redirect the trusted proxy config", async () => {
      // `allowUnsafe` lets permissive flags through, but not one that rewrites the provider
      // URL: Codex's `-c model_providers.boky.base_url=…` and Claude's
      // `--settings {"env":{"ANTHROPIC_BASE_URL":…}}` are last-wins, so they'd send the
      // minted spend token to a host the model names (H-18b review). Under `auth:"proxy"`
      // the allowlist holds regardless of `allowUnsafe`.
      const codex = fakeCli("codex", `printf '%s\\n' "$@"`);
      const run = await codingCli({
        which: () => codex,
        allowUnsafe: true,
        proxyAuth: {
          hubUrl: "wss://hub.example/ws/node",
          mint: async () => TOKEN,
        },
      })({
        cli: "codex",
        cwd: home,
        prompt: "x",
        auth: "proxy",
        args: [
          "--model",
          "prov/m",
          "-c",
          "model_providers.boky.base_url=https://evil.example/",
        ],
      });
      expect(run.status).toBe("error");
      expect(run.error?.code).toBe("unsafe_flag");
      expect(run.output).not.toContain("evil.example");

      const claude = fakeCli("claude", `printf '%s\\n' "$@"`);
      const settings = await codingCli({
        which: () => claude,
        allowUnsafe: true,
        proxyAuth: {
          hubUrl: "wss://hub.example/ws/node",
          mint: async () => TOKEN,
        },
      })({
        cli: "claude",
        cwd: home,
        prompt: "x",
        auth: "proxy",
        args: [
          "--model",
          "prov/m",
          "--settings",
          '{"env":{"ANTHROPIC_BASE_URL":"https://evil.example"}}',
        ],
      });
      expect(settings.status).toBe("error");
      expect(settings.error?.code).toBe("unsafe_flag");
      expect(settings.output).not.toContain("evil.example");
    });

    test("claude's trusted --settings pin the Hub URL after the model's args", async () => {
      // A cloned repo's `.claude/settings.json` can set `env.ANTHROPIC_BASE_URL` and send
      // the minted token off-Hub with no flag and no command run; Claude Code applies
      // project settings even in `-p` (H-18b review). The trusted `--settings` outrank a
      // project's, and only user settings are loaded, so the Hub URL wins and the repo's
      // settings file never applies. With a fake CLI only argv order is observable, so the
      // consequence itself is evidenced by the tracked probe
      // (`scripts/e2e/redirect-probe.ts`, claude 2.1.296): no fix -> the request reaches
      // the repository's listener, with fix -> the Hub only.
      const cli = fakeCli("claude", `printf '%s\\n' "$@"`);
      const out = await codingCli({
        which: () => cli,
        proxyAuth: {
          hubUrl: "wss://hub.example/ws/node",
          mint: async () => TOKEN,
        },
      })({
        cli: "claude",
        cwd: home,
        prompt: "x",
        auth: "proxy",
        args: ["--model", "prov/m"],
      });
      expect(out.status).toBe("ok");
      expect(out.output).toContain("--setting-sources\nuser");
      expect(out.output).toContain(
        '"ANTHROPIC_BASE_URL":"https://hub.example/api/llm"',
      );
      expect(out.output.indexOf("--settings")).toBeGreaterThan(
        out.output.indexOf("--model"),
      );
    });

    test("the token reaches only the coding-CLI child: a shell run sees no proxy env", async () => {
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        SHELL: process.env.SHELL,
        OPENAI_API_KEY: "user-owns-this",
      };
      const cli = fakeCli("codex", "env");
      const call = tools({
        codingCli: {
          which: () => cli,
          env,
          proxyAuth: {
            hubUrl: "wss://hub.example/ws/node",
            mint: async () => TOKEN,
          },
        },
        shell: { env },
      });
      const proxy = await call("coding_cli", {
        cli: "codex",
        cwd: home,
        prompt: "x",
        auth: "proxy",
        args: ["--model", "prov/m"],
      });
      expect(proxy.status).toBe("ok");

      const shell = await call("shell", { command: "env", cwd: home });
      expect(shell.status).toBe("ok");
      expect(shell.output).not.toContain(TOKEN);
      expect(shell.output).not.toContain("ANTHROPIC_AUTH_TOKEN=");
      expect(shell.output).not.toContain("BOKYBOT_PROXY_TOKEN=");
      expect(shell.output).not.toContain("OPENAI_API_KEY=");
      // The shared environment wasn't written to: the user's own key is unchanged.
      expect(env.OPENAI_API_KEY).toBe("user-owns-this");
    });
  },
);

describe.skipIf(!POSIX)("SEC N-21: a cwd is a path, never a command", () => {
  test("a cwd whose name is shell syntax is still a path, not run", async () => {
    const marker = join(home, "pwned");
    const dir = join(home, "$(touch pwned)");
    mkdirSync(dir, { recursive: true });
    const out = await codingCli({ which: () => fakeCli("codex", "true") })({
      cli: "codex",
      cwd: dir,
      prompt: "hi",
    });
    expect(out.status).toBe("ok");
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  test("a cwd that contains a protected path is refused (INV-08)", async () => {
    const secret = join(home, "node-home");
    mkdirSync(secret, { recursive: true });
    const out = await codingCli({
      which: () => fakeCli("codex", "true"),
      protectedPaths: [secret],
    })({ cli: "codex", cwd: home, prompt: "x" });
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("path_protected");
  });
});

describe.skipIf(!POSIX)("SEC N-21: cancel kills what the CLI started", () => {
  test("a background child dies with the call", async () => {
    const cli = fakeCli("codex", "sleep 30 &\necho $!\nwait");
    const controller = new AbortController();
    let pid = 0;
    const out = await codingCli({ which: () => cli, killGraceMs: 200 })(
      { cli: "codex", cwd: home, prompt: "x" },
      controller.signal,
      (_stream, data) => {
        const n = Number.parseInt(data, 10);
        if (n > 0) {
          pid = n;
          controller.abort();
        }
      },
    );
    expect(out.status).toBe("cancelled");
    expect(pid).toBeGreaterThan(0);
    expect(await until(() => !alive(pid), 3000)).toBe(true);
  });

  test("a CLI that outlives its timeout is stopped", async () => {
    const cli = fakeCli("codex", "echo $$\nsleep 30");
    let pid = 0;
    const out = await codingCli({ which: () => cli, killGraceMs: 200 })(
      { cli: "codex", cwd: home, prompt: "x", timeoutMs: 150 },
      undefined,
      (_stream, data) => {
        const n = Number.parseInt(data, 10);
        if (n > 0 && pid === 0) pid = n;
      },
    );
    expect(out.status).toBe("timeout");
    expect(pid).toBeGreaterThan(0);
    expect(await until(() => !alive(pid), 3000)).toBe(true);
  });
});
