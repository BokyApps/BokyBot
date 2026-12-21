#!/usr/bin/env bun
/**
 * Unified multi-mode runtime entrypoint (`bokybot-runtime`) bundled as the desktop sidecar.
 *
 * Dispatches execution mode via `--boky-mode=<mode>` (first CLI arg) or `BOKY_BIN_MODE`,
 * defaulting to `"node"` CLI behavior when neither is set. Dynamic imports keep helper modes
 * (`mcp`, `commandcode-hook`, `opencode-go-key`) fast without loading the Hub/Node graph.
 */

export type RuntimeMode =
  | "mcp"
  | "commandcode-hook"
  | "opencode-go-key"
  | "hub"
  | "node";

export function extractRuntimeMode(
  argv: string[],
  env: Record<string, string | undefined>,
): string {
  const first = argv[2];
  let mode: string;
  if (first?.startsWith("--boky-mode=")) {
    argv.splice(2, 1);
    mode = first.slice("--boky-mode=".length);
  } else {
    mode = env.BOKY_BIN_MODE ?? "node";
  }
  delete env.BOKY_BIN_MODE;
  return mode;
}

function attachNodeParentWatchdog(): void {
  if (process.env.BOKY_PARENT_WATCHDOG !== "stdin") return;
  let stopping = false;
  const trigger = () => {
    if (stopping) return;
    stopping = true;
    const failsafe = setTimeout(() => process.exit(0), 4_500);
    failsafe.unref();
    if (process.platform === "win32") {
      process.exit(0);
      return;
    }
    try {
      process.kill(process.pid, "SIGTERM");
    } catch {
      process.exit(0);
    }
  };

  void (async () => {
    try {
      const reader = Bun.stdin.stream().getReader();
      const decoder = new TextDecoder();
      let pending = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          trigger();
          return;
        }
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        if (lines.some((line) => line.trim() === "shutdown")) {
          trigger();
          return;
        }
        if (pending.length > 4096) pending = pending.slice(-1024);
      }
    } catch {
      trigger();
    }
  })();

  if (process.platform === "darwin") {
    const ppidPoll = setInterval(() => {
      if (process.ppid === 1) trigger();
    }, 2_000);
    ppidPoll.unref();
  }
}

export async function runRuntimeCli(
  argv: string[] = process.argv,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const mode = extractRuntimeMode(argv, env);

  switch (mode) {
    case "mcp": {
      const { serveMcp } = await import("./runtimes/boky-mcp.ts");
      const socket = env.BOKY_MCP_SOCKET;
      const token = env.BOKY_MCP_TOKEN;
      delete env.BOKY_MCP_TOKEN;
      if (socket && token) await serveMcp(socket, token);
      else process.exitCode = 1;
      break;
    }
    case "commandcode-hook": {
      const { HOOK_DEADLINE_MS, runHook } = await import(
        "./runtimes/commandcode-hook.ts"
      );
      const maxInput = 1024 * 1024;
      const block = (reason: string): never => {
        process.stderr.write(`${reason}\n`);
        process.exit(2);
      };
      const timer = setTimeout(
        () => block("The Hub's approval timed out."),
        HOOK_DEADLINE_MS,
      );
      try {
        const socket = env.BOKY_HOOK_SOCKET;
        const token = env.BOKY_HOOK_TICKET;
        if (!socket || !token)
          return block("The Hub's approval is unavailable.");
        const input = await Bun.stdin.text();
        if (input.length > maxInput)
          return block("The tool call is too large to check.");
        process.stdout.write(`${await runHook(socket, token, input)}\n`);
        clearTimeout(timer);
        process.exit(0);
      } catch {
        block("The Hub's approval is unavailable.");
      }
      break;
    }
    case "opencode-go-key": {
      const { runReadGoKey } = await import("./runtimes/opencode-usage.ts");
      runReadGoKey();
      break;
    }
    case "hub":
      await import("./main.ts");
      break;
    case "node": {
      attachNodeParentWatchdog();
      const { main } = await import("@bokybot/node/cli");
      process.exitCode = await main(argv.slice(2), env);
      break;
    }
    default:
      process.stderr.write("bokybot-runtime: unknown mode\n");
      process.exitCode = 2;
  }
}

if (import.meta.main) {
  await runRuntimeCli();
}
