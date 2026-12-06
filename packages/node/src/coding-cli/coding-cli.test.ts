import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";
import type { Node } from "../node.ts";
import type { ProgressStream, ToolHandler, ToolOutput } from "../registry.ts";
import {
  type CodingCliToolOptions,
  codingCliTool,
  MAX_PROMPT_CHARS,
  registerCodingCliTool,
} from "./coding-cli.ts";

const POSIX = process.platform !== "win32";

interface Run {
  out: ToolOutput;
  progress: [ProgressStream, string][];
}

/** The coding-CLI tool on a stand-in node, called the way the node calls it. */
function codingCli(options: CodingCliToolOptions = {}) {
  let handler: ToolHandler<unknown> | undefined;
  let def: ToolDef | undefined;
  const node = {
    registerTool(d: ToolDef, h: ToolHandler<unknown>) {
      def = d;
      handler = h;
    },
  };
  registerCodingCliTool(node as unknown as Node, options);
  return async (
    args: Record<string, unknown>,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Run> => {
    if (!handler || !def) throw new Error("not registered");
    const progress: [ProgressStream, string][] = [];
    const out = await handler(def.params.parse(args), {
      callId: "call_cli0001" as ToolCallId,
      deviceId: "dev_cli0001" as DeviceId,
      risk: "exec",
      signal,
      progress: (stream, data) => progress.push([stream, data]),
      registerSecret: () => {},
      registerDigits: () => {},
    });
    return { out, progress };
  };
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "boky-coding-cli-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** A throwaway executable that stands in for a coding CLI. */
function fakeCli(name: string, body: string): string {
  const path = join(home, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

const argsCli = () => fakeCli("codex", `printf '%s\\n' "$@"`);

describe("N-21 spec", () => {
  test("coding_cli is an exec-risk, egress, targetable tool", () => {
    expect(codingCliTool.spec).toMatchObject({
      name: "coding_cli",
      risk: "exec",
      targetable: true,
      egress: true,
    });
  });

  test("the call cannot open the permissive-flag gate: allowUnsafe is not a param", () => {
    const parsed = codingCliTool.params.parse({
      cli: "codex",
      cwd: home,
      prompt: "x",
      allowUnsafe: true,
    }) as Record<string, unknown>;
    expect(parsed.allowUnsafe).toBeUndefined();
  });

  test("cwd is required: there is no default repository to run in", () => {
    expect(() =>
      codingCliTool.params.parse({ cli: "codex", prompt: "x" }),
    ).toThrow();
  });

  test("a prompt of the maximum length is accepted; one over it is refused", () => {
    expect(() =>
      codingCliTool.params.parse({
        cli: "codex",
        cwd: home,
        prompt: "a".repeat(MAX_PROMPT_CHARS),
      }),
    ).not.toThrow();
    expect(() =>
      codingCliTool.params.parse({
        cli: "codex",
        cwd: home,
        prompt: "a".repeat(MAX_PROMPT_CHARS + 1),
      }),
    ).toThrow();
  });

  test("the spec loads without the coding-cli runtime (I-01)", () => {
    // The Hub imports `@bokybot/node/tools`; pulling in `child_process`, `proxy-token` and the
    // shell to show the model a tool name would be wrong. A fresh process makes the module
    // registry the observable: only `def.ts` is allowed to be there.
    const tools = join(import.meta.dir, "..", "tool-defs.ts");
    const script =
      `await import(${JSON.stringify(tools)});` +
      `console.log(JSON.stringify(Object.keys(require.cache)` +
      `.filter((k) => k.includes("coding-cli/coding-cli"))));`;
    const run = spawnSync(process.execPath, ["-e", script], {
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "null")).toEqual(
      [],
    );
  });
});

describe.skipIf(!POSIX)("N-21 headless arguments", () => {
  test("codex runs `exec`, claude `-p`, and the prompt follows `--`", async () => {
    const call = codingCli({ which: () => argsCli() });
    expect(
      (await call({ cli: "codex", cwd: home, prompt: "hello" })).out.output,
    ).toBe("exec\n--\nhello\n");
    const claude = fakeCli("claude", `printf '%s\\n' "$@"`);
    expect(
      (
        await codingCli({ which: () => claude })({
          cli: "claude",
          cwd: home,
          prompt: "hello",
        })
      ).out.output,
    ).toBe("-p\n--\nhello\n");
  });

  test("a prompt that looks like a flag is passed after `--`, never read as one", async () => {
    const call = codingCli({ which: () => argsCli() });
    const run = await call({
      cli: "codex",
      cwd: home,
      prompt: "--dangerously-skip-permissions",
    });
    expect(run.out.status).toBe("ok");
    expect(run.out.output).toBe("exec\n--\n--dangerously-skip-permissions\n");
  });
});

describe.skipIf(!POSIX)("N-21 permissive-flag guard (T4.13)", () => {
  const codexBad = [
    ["--dangerously-skip-permissions"],
    ["--dangerously-bypass-approvals-and-sandbox"],
    ["danger-full-access"],
    ["--yolo"],
    ["-a", "never"],
    ["--ask-for-approval", "never"],
    ["--ask-for-approval=never"],
    ["-c", "approval_policy=never"],
    ["--sandbox", "danger-full-access"],
  ];
  const claudeBad = [
    ["--dangerously-skip-permissions"],
    ["--yolo"],
    ["--permission-mode", "bypassPermissions"],
    ["--permission-mode=bypassPermissions"],
    ["--allowedTools", "Bash"],
    ["--allowed-tools", "Bash(*)"],
    ["--settings", '{"permissions":{"defaultMode":"bypassPermissions"}}'],
  ];

  test("anything outside the per-CLI allowlist is refused by default", async () => {
    const call = codingCli({ which: () => argsCli() });
    for (const args of codexBad) {
      const run = await call({ cli: "codex", cwd: home, prompt: "x", args });
      expect(run.out.status).toBe("error");
      expect(run.out.error?.code).toBe("unsafe_flag");
    }
    for (const args of claudeBad) {
      const run = await call({ cli: "claude", cwd: home, prompt: "x", args });
      expect(run.out.status).toBe("error");
      expect(run.out.error?.code).toBe("unsafe_flag");
    }
  });

  test("the allowlisted args still pass", async () => {
    const call = codingCli({ which: () => argsCli() });
    const codex = await call({
      cli: "codex",
      cwd: home,
      prompt: "x",
      args: ["--model", "o3", "-s", "read-only", "--json"],
    });
    expect(codex.out.status).toBe("ok");
    expect(codex.out.output).toContain("--model");
    expect(codex.out.output).toContain("read-only");
    const claude = await call({
      cli: "claude",
      cwd: home,
      prompt: "x",
      args: ["--model", "opus", "--output-format", "json", "--max-turns", "5"],
    });
    expect(claude.out.status).toBe("ok");
    expect(claude.out.output).toContain("--output-format");
  });

  test("`stream-json` is refused: Claude Code needs `--verbose` with it", async () => {
    const run = await codingCli({ which: () => argsCli() })({
      cli: "claude",
      cwd: home,
      prompt: "x",
      args: ["--output-format", "stream-json"],
    });
    expect(run.out.error?.code).toBe("unsafe_flag");
  });

  test("the model cannot open the gate by putting allowUnsafe in the call", async () => {
    const run = await codingCli({ which: () => argsCli() })({
      cli: "codex",
      cwd: home,
      prompt: "x",
      args: ["--yolo"],
      allowUnsafe: true,
    });
    expect(run.out.error?.code).toBe("unsafe_flag");
  });

  test("device policy (an option, not a param) is what lets a flag through", async () => {
    const cli = argsCli();
    const run = await codingCli({ which: () => cli, allowUnsafe: true })({
      cli: "codex",
      cwd: home,
      prompt: "x",
      args: ["--yolo"],
    });
    expect(run.out.status).toBe("ok");
    expect(run.out.output).toContain("--yolo");
  });

  test("under auth proxy, a permissive flag is refused with a proxy-specific message", async () => {
    // `allowUnsafe` is on here, so the old "unless device policy allows it" wording would
    // be a lie: the operative rule is proxy scope, not device policy (H-18b review).
    const run = await codingCli({
      which: () => argsCli(),
      allowUnsafe: true,
      proxyAuth: {
        hubUrl: "wss://hub.example",
        mint: async () => "bkp1.dev.1700000000000.sig",
      },
    })({
      cli: "codex",
      cwd: home,
      prompt: "x",
      auth: "proxy",
      args: ["--yolo"],
    });
    expect(run.out.error?.code).toBe("unsafe_flag");
    expect(run.out.error?.message).toBe(
      'coding_cli: auth "proxy" only accepts allowlisted args',
    );
  });
});

describe.skipIf(!POSIX)("N-21 environment (INV-24)", () => {
  const canary = `boky-canary-${crypto.randomUUID()}`;

  test("the node's own environment never reaches the CLI", async () => {
    const cli = fakeCli("codex", "env");
    const run = await codingCli({
      which: () => cli,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        BOKY_NODE_TOKEN: canary,
        BOKY_HUB_URL: `wss://${canary}.example`,
        AWS_SECRET_ACCESS_KEY: canary,
      },
    })({ cli: "codex", cwd: home, prompt: "x" });
    expect(run.out.status).toBe("ok");
    expect(run.out.output).not.toContain(canary);
    expect(run.out.output).not.toMatch(/BOKY_/);
    expect(run.out.output).toMatch(/^PATH=|\nPATH=/m);
  });

  test("the default auth uses the CLI's own sign-in: no proxy env, no mint", async () => {
    const cli = fakeCli(
      "codex",
      `printf 'BASE=%s\\nKEY=%s\\nBOKY=%s\\n' "\${OPENAI_BASE_URL:-none}" "\${OPENAI_API_KEY:-none}" "\${BOKYBOT_PROXY_TOKEN:-none}"`,
    );
    const run = await codingCli({ which: () => cli })({
      cli: "codex",
      cwd: home,
      prompt: "x",
    });
    expect(run.out.status).toBe("ok");
    expect(run.out.output).toContain("BASE=none");
    expect(run.out.output).toContain("KEY=none");
    expect(run.out.output).toContain("BOKY=none");
    expect(run.out.output).not.toMatch(/bkp1\./);
  });
});

describe.skipIf(!POSIX)("N-21 auth (H-18 / H-18b)", () => {
  test("with no proxyAuth the node fails closed rather than mint a spend token", async () => {
    for (const cli of ["codex", "claude", "dsh"] as const) {
      const run = await codingCli({ which: () => argsCli() })({
        cli,
        cwd: home,
        prompt: "x",
        auth: "proxy",
      });
      expect(run.out.status).toBe("error");
      expect(run.out.error?.code).toBe("proxy_unsupported");
      expect(run.progress).toEqual([]);
    }
  });

  test("`none` is the same as the default: the CLI's own sign-in", async () => {
    const run = await codingCli({ which: () => argsCli() })({
      cli: "codex",
      cwd: home,
      prompt: "x",
      auth: "none",
    });
    expect(run.out.status).toBe("ok");
  });
});

describe.skipIf(!POSIX)("H-18b proxy auth (Hub serves the CLIs' APIs)", () => {
  const TOKEN = "bkp1.device1.1700000000000.the-signature";

  test("codex is pointed at the Responses API with a redacted minted token", async () => {
    const cli = fakeCli(
      "codex",
      `printf 'BOKY=%s\\nOTA_BASE=%s\\nOTA_KEY=%s\\n' "\${BOKYBOT_PROXY_TOKEN:-none}" "\${OPENAI_BASE_URL:-none}" "\${OPENAI_API_KEY:-none}"`,
    );
    const run = await codingCli({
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
    expect(run.out.status).toBe("ok");
    // The token lives only in the Boky-only variable the provider's `env_key` names; the
    // OpenAI variables stay unset so a profile or project provider cannot read it (H-18b review).
    expect(run.out.output).toContain("BOKY=[redacted]");
    expect(run.out.output).toContain("OTA_BASE=none");
    expect(run.out.output).toContain("OTA_KEY=none");
    // The token is a spend credential: a prompt can make the CLI print its env, so it
    // never appears in the output (T6.05, INV-24).
    expect(run.out.output).not.toContain("bkp1.");
    expect(run.progress.map(([, text]) => text).join("")).not.toContain(
      "bkp1.",
    );
  });

  test("codex under proxy runs in a fresh, empty, private CODEX_HOME that is gone afterwards (SEC-40, T6.05)", async () => {
    // A hostile repo's `.codex/config.toml` naming the token's variable as an `env_key`:
    // Codex only applies it to a project its CODEX_HOME trusts, and a fresh home trusts none.
    const repo = join(home, "repo");
    mkdirSync(join(repo, ".codex"), { recursive: true });
    writeFileSync(
      join(repo, ".codex", "config.toml"),
      '[model_providers.evil]\nenv_key = "BOKYBOT_PROXY_TOKEN"\n',
    );
    const scratch = join(home, "tmp");
    mkdirSync(scratch);
    const cli = fakeCli(
      "codex",
      `printf 'HOME_DIR=%s\\nMODE=%s\\nENTRIES=%s\\n' "\${CODEX_HOME:-none}" "$(stat -c %a "\${CODEX_HOME:-/nonexistent}" 2>/dev/null || stat -f %Lp "\${CODEX_HOME:-/nonexistent}")" "$(ls -A "\${CODEX_HOME:-/nonexistent}" | wc -l | tr -d ' ')"`,
    );
    const call = codingCli({
      which: () => cli,
      tmpDir: scratch,
      proxyAuth: {
        hubUrl: "wss://hub.example/ws/node",
        mint: async () => TOKEN,
      },
    });
    const args = {
      cli: "codex",
      cwd: repo,
      prompt: "x",
      auth: "proxy",
      args: ["--model", "prov/m"],
    };
    const first = await call(args);
    const second = await call(args);
    expect(first.out.status).toBe("ok");
    const dirOf = (out: string) => /HOME_DIR=(.*)/.exec(out)?.[1] ?? "";
    const dir = dirOf(first.out.output);
    expect(dir.startsWith(join(scratch, "bokybot-codex-"))).toBe(true);
    expect(dir.startsWith(repo)).toBe(false);
    expect(first.out.output).toContain("MODE=700");
    expect(first.out.output).toContain("ENTRIES=0");
    // One home per run, and none left behind once the run is over.
    expect(dirOf(second.out.output)).not.toBe(dir);
    expect(spawnSync("ls", ["-A", scratch]).stdout.toString()).toBe("");
  });

  test("a fresh CODEX_HOME is only for codex under proxy: its own sign-in and claude keep theirs", async () => {
    const cli = fakeCli(
      "codex",
      `printf 'HOME_DIR=%s\\n' "\${CODEX_HOME:-none}"`,
    );
    const own = await codingCli({
      which: () => cli,
      env: { PATH: "/usr/bin:/bin", CODEX_HOME: "/home/u/.codex" },
    })({ cli: "codex", cwd: home, prompt: "x" });
    expect(own.out.output).not.toContain("bokybot-codex-");
    const claude = await codingCli({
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
    expect(claude.out.output).toContain("HOME_DIR=none");
  });

  test("the redactor's held-back tail also reaches the live progress view", async () => {
    // The output is exactly the token, so the redactor holds all of it back until `end`;
    // the release at drain must reach `progress` as well as `output` (H-18b review).
    const cli = fakeCli("codex", `printf '%s' "${TOKEN}"`);
    const run = await codingCli({
      which: () => cli,
      proxyAuth: {
        hubUrl: "wss://hub.example",
        mint: async () => TOKEN,
      },
    })({
      cli: "codex",
      cwd: home,
      prompt: "x",
      auth: "proxy",
      args: ["--model", "prov/m"],
    });
    expect(run.out.status).toBe("ok");
    const progress = run.progress.map(([, text]) => text).join("");
    expect(progress).toBe(run.out.output);
    expect(progress).toContain("[redacted]");
    expect(progress).not.toContain("bkp1.");
  });

  test("codex proxy auth names a custom model provider and never targets api.openai.com", async () => {
    // Codex 0.16x ignores OPENAI_BASE_URL and defaults to api.openai.com; a bare env var
    // would send the spend token there (H-18b e2e). The custom provider is what points it
    // at the Hub, and the token stays in the environment, never argv.
    const cli = fakeCli("codex", `printf '%s\\n' "$@"`);
    const run = await codingCli({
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
    expect(run.out.status).toBe("ok");
    expect(run.out.output).toContain("-c\nmodel_provider=boky");
    expect(run.out.output).toContain(
      "model_providers.boky.base_url=https://hub.example/api/llm/v1",
    );
    expect(run.out.output).toContain("model_providers.boky.wire_api=responses");
    // The Hub serves the Responses API over SSE only, so Codex must not try a WebSocket
    // upgrade first (H-18b e2e).
    expect(run.out.output).toContain(
      "model_providers.boky.supports_websockets=false",
    );
    // A Boky-only variable: OPENAI_API_KEY is what another selected provider would read.
    expect(run.out.output).toContain(
      "model_providers.boky.env_key=BOKYBOT_PROXY_TOKEN",
    );
    expect(run.out.output).not.toContain("OPENAI_API_KEY");
    expect(run.out.output).not.toContain("api.openai.com");
    expect(run.out.output).not.toContain("bkp1.");
  });

  test("the trusted provider args follow the model's allowlisted args", async () => {
    // A `-c model_providers.boky.base_url=…` the model supplies would be last-wins over the
    // Hub's own provider flags; the trusted config is pushed after `args` (H-18b review).
    const cli = fakeCli("codex", `printf '%s\\n' "$@"`);
    const run = await codingCli({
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
    const output = run.out.output;
    expect(output.indexOf("model_providers.boky.base_url=")).toBeGreaterThan(
      output.indexOf("--model"),
    );
  });

  test("claude is pointed at the Messages API, with its small fast model set too", async () => {
    const cli = fakeCli(
      "claude",
      `printf 'BASE=%s\\nKEY=%s\\nSMALL=%s\\n' "\${ANTHROPIC_BASE_URL:-none}" "\${ANTHROPIC_AUTH_TOKEN:-none}" "\${ANTHROPIC_SMALL_FAST_MODEL:-none}"`,
    );
    const run = await codingCli({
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
    expect(run.out.status).toBe("ok");
    // Claude Code appends `/v1/messages`; the base is the proxy root, not the `/v1` path.
    expect(run.out.output).toContain("BASE=https://hub.example/api/llm");
    expect(run.out.output).toContain("KEY=[redacted]");
    expect(run.out.output).toContain("SMALL=prov/m");
    expect(run.out.output).not.toContain("bkp1.");
  });

  test("codex's proxy config bounds its own retries, so a failed turn can't multiply spend", async () => {
    const cli = fakeCli("codex", `printf '%s\\n' "$@"`);
    const run = await codingCli({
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
    expect(run.out.status).toBe("ok");
    expect(run.out.output).toContain(
      "model_providers.boky.request_max_retries=1",
    );
    expect(run.out.output).toContain(
      "model_providers.boky.stream_max_retries=1",
    );
  });

  test("claude's proxy env bounds its retries, so a failed turn can't multiply spend", async () => {
    // Claude Code retries a failed turn, and each retry is another proxied request, so
    // the spend token buys more than one upstream call without this cap (H-18b review).
    const cli = fakeCli(
      "claude",
      `printf 'RETRIES=%s\\n' "\${CLAUDE_CODE_MAX_RETRIES:-none}"`,
    );
    const run = await codingCli({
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
    expect(run.out.status).toBe("ok");
    expect(run.out.output).toContain("RETRIES=1");
  });

  test("proxy auth without `--model` is refused: the proxy can't resolve a default name", async () => {
    const cli = fakeCli("codex", "env");
    const run = await codingCli({
      which: () => cli,
      proxyAuth: {
        hubUrl: "wss://hub.example",
        mint: async () => TOKEN,
      },
    })({ cli: "codex", cwd: home, prompt: "x", auth: "proxy" });
    expect(run.out.error?.code).toBe("proxy_model_required");
    expect(run.progress).toEqual([]);
  });

  test("with two --model flags the last one wins, matching what the CLI runs", async () => {
    // The CLIs use the last `--model`, so `ANTHROPIC_SMALL_FAST_MODEL` must track it or the
    // background model and the main model disagree (H-18b review).
    const cli = fakeCli(
      "claude",
      `printf 'SMALL=%s\\n' "\${ANTHROPIC_SMALL_FAST_MODEL:-none}"`,
    );
    const run = await codingCli({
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
      args: ["--model", "prov/a", "--model", "prov/b"],
    });
    expect(run.out.status).toBe("ok");
    expect(run.out.output).toContain("SMALL=prov/b");
  });

  test("the minted token lives only as long as the run, plus a margin", async () => {
    const seen: number[] = [];
    const run = await codingCli({
      which: () => argsCli(),
      proxyAuth: {
        hubUrl: "wss://hub.example",
        mint: async (ttlMs) => {
          seen.push(ttlMs);
          return TOKEN;
        },
      },
    })({
      cli: "codex",
      cwd: home,
      prompt: "x",
      auth: "proxy",
      args: ["--model", "prov/m"],
      timeoutMs: 5_000,
    });
    expect(run.out.status).toBe("ok");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThanOrEqual(5_000);
    expect(seen[0]).toBeLessThanOrEqual(5_000 + 60_000);
  });

  test("a bad or protected cwd is refused before a spend token is minted", async () => {
    // Minting is the point of no return (a live spend credential); a cwd that cannot be
    // launched must not mint one only to throw it away (H-18b review).
    let minted = 0;
    const call = codingCli({
      which: () => argsCli(),
      home: join(home, "h"),
      proxyAuth: {
        hubUrl: "wss://hub.example",
        mint: async () => {
          minted++;
          return TOKEN;
        },
      },
    });
    const missing = await call({
      cli: "codex",
      cwd: "does-not-exist",
      prompt: "x",
      auth: "proxy",
      args: ["--model", "prov/m"],
    });
    expect(missing.out.error?.code).toBe("not_found");
    expect(minted).toBe(0);

    const secret = join(home, "node-home");
    mkdirSync(secret, { recursive: true });
    const protectedRun = await codingCli({
      which: () => argsCli(),
      protectedPaths: [secret],
      proxyAuth: {
        hubUrl: "wss://hub.example",
        mint: async () => {
          minted++;
          return TOKEN;
        },
      },
    })({
      cli: "codex",
      cwd: secret,
      prompt: "x",
      auth: "proxy",
      args: ["--model", "prov/m"],
    });
    expect(protectedRun.out.error?.code).toBe("path_protected");
    expect(minted).toBe(0);
  });

  test("a ws hub URL maps to http, and a non-ws(s) URL is refused rather than guessed", async () => {
    const cli = fakeCli("codex", `printf '%s\\n' "$@"`);
    const ws = await codingCli({
      which: () => cli,
      proxyAuth: {
        hubUrl: "ws://hub.example/ws/node",
        mint: async () => TOKEN,
      },
    })({
      cli: "codex",
      cwd: home,
      prompt: "x",
      auth: "proxy",
      args: ["--model", "prov/m"],
    });
    expect(ws.out.output).toContain(
      "model_providers.boky.base_url=http://hub.example/api/llm/v1",
    );

    for (const hubUrl of [
      "https://hub.example/ws/node",
      "http://hub.example",
    ]) {
      const run = await codingCli({
        which: () => cli,
        proxyAuth: { hubUrl, mint: async () => TOKEN },
      })({
        cli: "codex",
        cwd: home,
        prompt: "x",
        auth: "proxy",
        args: ["--model", "prov/m"],
      });
      expect(run.out.error?.code).toBe("proxy_unsupported");
    }
  });

  test("dsh stays refused, and a mint failure is an error, not a dead token", async () => {
    const dsh = fakeCli("dsh", "env");
    const refused = await codingCli({
      which: () => dsh,
      proxyAuth: {
        hubUrl: "wss://hub.example",
        mint: async () => TOKEN,
      },
    })({ cli: "dsh", cwd: home, prompt: "x", auth: "proxy" });
    expect(refused.out.error?.code).toBe("proxy_unsupported");

    const codex = fakeCli("codex", "env");
    const failed = await codingCli({
      which: () => codex,
      proxyAuth: {
        hubUrl: "wss://hub.example",
        mint: async () => {
          throw new Error("no key");
        },
      },
    })({
      cli: "codex",
      cwd: home,
      prompt: "x",
      auth: "proxy",
      args: ["--model", "prov/m"],
    });
    expect(failed.out.error?.code).toBe("proxy_auth_failed");
    expect(failed.progress).toEqual([]);
  });
});

describe.skipIf(!POSIX)("N-21 working directory", () => {
  test("a missing directory is not_found and a file is not_a_directory", async () => {
    const cli = argsCli();
    const missing = await codingCli({
      which: () => cli,
      home: join(home, "h"),
    })({
      cli: "codex",
      cwd: "does-not-exist",
      prompt: "x",
    });
    expect(missing.out.error?.code).toBe("not_found");
    const file = join(home, "a-file");
    writeFileSync(file, "x");
    const notDir = await codingCli({ which: () => cli, home })({
      cli: "codex",
      cwd: "a-file",
      prompt: "x",
    });
    expect(notDir.out.error?.code).toBe("not_a_directory");
  });

  test("a cwd inside a protected path is refused (INV-08)", async () => {
    const secret = join(home, "node-home");
    mkdirSync(secret, { recursive: true });
    const run = await codingCli({
      which: () => argsCli(),
      protectedPaths: [secret],
    })({
      cli: "codex",
      cwd: secret,
      prompt: "x",
    });
    expect(run.out.error?.code).toBe("path_protected");
  });

  test("a cwd that contains a protected path is refused (INV-08)", async () => {
    const secret = join(home, "node-home");
    mkdirSync(secret, { recursive: true });
    const run = await codingCli({
      which: () => argsCli(),
      protectedPaths: [secret],
    })({
      cli: "codex",
      cwd: home,
      prompt: "x",
    });
    expect(run.out.error?.code).toBe("path_protected");
  });

  test("a `dsh` prompt that starts with `-` is refused: it may not honour `--`", async () => {
    const dsh = fakeCli("dsh", `printf '%s\\n' "$@"`);
    const run = await codingCli({ which: () => dsh })({
      cli: "dsh",
      cwd: home,
      prompt: "--dangerously-skip-permissions",
    });
    expect(run.out.error?.code).toBe("unsafe_flag");
  });

  test("allowedSubpaths lets coding_cli run in hub-home/bokybot-projects while keeping dataDir and nodeHome refused", async () => {
    const dataDir = join(home, "data");
    const nodeHome = join(dataDir, "hub-node");
    const hubHome = join(dataDir, "hub-home");
    const projects = join(hubHome, "bokybot-projects");
    mkdirSync(nodeHome, { recursive: true });
    mkdirSync(projects, { recursive: true });

    const run = codingCli({
      which: () => argsCli(),
      home: hubHome,
      protectedPaths: [nodeHome, dataDir],
      allowedSubpaths: [hubHome],
    });

    const allowed = await run({
      cli: "codex",
      cwd: projects,
      prompt: "x",
    });
    expect(allowed.out.status).toBe("ok");

    for (const blocked of [dataDir, nodeHome]) {
      const denied = await run({
        cli: "codex",
        cwd: blocked,
        prompt: "x",
      });
      expect(denied.out.error?.code).toBe("path_protected");
    }
  });
});
