// A build-time check that a compiled node can search (RF-01, from S-03).
//
// It matters because of how the tool is built. `files_grep` searches in a worker (N-03, see
// the header on grep-worker.ts), and `bun build --compile` embeds only the entrypoints it is
// given. Compile `cli.ts` alone — which is what CI did until branch `t/s03-node-binary-service`
// — and the binary starts, runs, connects to a Hub, and answers every search with
// `grep_unavailable`, because the worker it tries to spawn was never embedded. That half of the
// problem is fixed by listing the worker as a second entrypoint.
//
// The other half is Bun's, and it is the reason the build command carries `--root`. Inside a
// compiled binary every bundled module gets the executable as its `import.meta.url`, so
// `new URL("./grep-worker.ts", import.meta.url)` resolves relative to the *binary*, not beside
// the file that spawns the worker. Meanwhile the worker is embedded at its path relative to the
// build root. Those two only agree when the build root is the directory the worker lives in,
// which is what `--root packages/node/src/files` arranges (oven-sh/bun#29124).
//
// So compile this file with the worker as a second entrypoint, and the build stands or falls on
// whether the worker is really loadable:
//
//   bun build --compile --root packages/node/src/files --outfile=grep-probe \
//     packages/node/src/files/grep-probe.ts packages/node/src/files/grep-worker.ts
//
// Nothing imports this file, so it stays out of the shipped node bundle. The Docker build, CI
// and `tests/security/release-signing.test.ts` run it to prove the artefact can search. It
// registers the real files tools on the same stand-in node the files' own test harness uses.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";
import type { Node } from "../node.ts";
import type { ToolHandler, ToolOutput } from "../registry.ts";
import { registerFilesTools } from "./handlers.ts";

const home = mkdtempSync(join(tmpdir(), "boky-s03-grep-"));
try {
  writeFileSync(
    join(home, "needle.ts"),
    "const S03_NEEDLE = 'in the compiled worker';\n",
  );
  writeFileSync(join(home, "hay.ts"), "const other = 'nothing to see';\n");

  // The stand-in node the files' own test harness uses, so the probe calls the real handler
  // the real node would call.
  const tools = new Map<
    string,
    { def: ToolDef; handler: ToolHandler<unknown> }
  >();
  registerFilesTools(
    {
      registerTool(def: ToolDef, handler: ToolHandler<unknown>) {
        tools.set(def.spec.name, { def, handler });
      },
    } as unknown as Node,
    { home },
  );

  const tool = tools.get("files_grep");
  if (!tool) throw new Error("files_grep was not registered");
  const result: ToolOutput = await tool.handler(
    tool.def.params.parse({ pattern: "S03_NEEDLE" }),
    {
      callId: "call_s03probe1" as ToolCallId,
      deviceId: "dev_s03probe1" as DeviceId,
      risk: tool.def.spec.risk,
      signal: new AbortController().signal,
      progress: () => {},
      registerSecret: () => {},
      registerDigits: () => {},
    },
  );

  const expected = "needle.ts:1: const S03_NEEDLE = 'in the compiled worker';";
  if (!result.output.startsWith(expected)) {
    console.error(`files_grep answered ${JSON.stringify(result)}`);
    process.exit(1);
  }
  console.log(`the compiled worker searched and found the needle: ${expected}`);
} finally {
  rmSync(home, { recursive: true, force: true });
}
