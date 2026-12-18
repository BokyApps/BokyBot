/**
 * OB-29: a stand-in for `commandcode -p --output-format json` in tests. It prints the same
 * NDJSON events, and before each scripted tool call it runs the `PreToolUse` hook from
 * `$HOME/.commandcode/settings.json` exactly as the CLI does (JSON on stdin; exit 2 blocks,
 * a `deny` decision blocks, anything else lets the tool run).
 *
 * `FAKE_CC_TOOLS`: JSON `[{name, input}]` to attempt. `FAKE_CC_ARGV`: a file the argv and
 * the prompt are written to. `FAKE_CC_FAIL=1`: exit 1 with no result. `FAKE_CC_HANG=1`:
 * never finish (for cancel). `FAKE_CC_LOST_RESUME=1`: a `--resume` run fails before it
 * starts, as one from another project does (OB-98). `FAKE_CC_API_ERROR=<code>`: after
 * `run_start`, emits hostile `run_error` and error `result` (including optional
 * `FAKE_CC_API_ERROR_TEXT`) and exits with `<code>`.
 */
import { join } from "node:path";

const args = process.argv.slice(2);
const prompt = await Bun.stdin.text();
if (process.env.FAKE_CC_ARGV)
  await Bun.write(
    process.env.FAKE_CC_ARGV,
    JSON.stringify({ args, prompt, home: process.env.HOME }),
  );
const out = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);
const event = (e: Record<string, unknown>) => out({ type: "event", event: e });

if (process.env.FAKE_CC_FAIL) process.exit(1);
if (process.env.FAKE_CC_LOST_RESUME && args.includes("--resume")) {
  process.stderr.write("No conversation found with that session ID\n");
  process.exit(1);
}
// `FAKE_CC_LOG`: the MCP ticket this run loaded, then again after `FAKE_CC_DELAY_MS`, so a
// test can see whether another run's config replaced it mid-run.
const mcpTicket = async () =>
  (
    await Bun.file(join(process.env.HOME ?? "", ".commandcode", "mcp.json"))
      .json()
      .catch(() => null)
  )?.mcpServers?.boky?.env?.BOKY_MCP_TOKEN;
if (process.env.FAKE_CC_LOG) {
  const first = await mcpTicket();
  await Bun.sleep(Number(process.env.FAKE_CC_DELAY_MS ?? 0));
  const { appendFile } = await import("node:fs/promises");
  await appendFile(
    process.env.FAKE_CC_LOG,
    `${JSON.stringify({ prompt, first, last: await mcpTicket() })}\n`,
  );
}
const resume = args.indexOf("--resume");
const sessionId =
  resume >= 0 ? args[resume + 1] : "11111111-2222-3333-4444-555555555555";
event({ type: "run_start", sessionId });
if (process.env.FAKE_CC_API_ERROR) {
  const code = Number(process.env.FAKE_CC_API_ERROR);
  const hostile = [
    process.env.FAKE_CC_API_ERROR_TEXT ?? "Forbidden",
    "tok=untrusted-secret-value-42",
    "https://internal.example.invalid/v1/debug",
    "/var/lib/secret/path",
    "\x1b[31mANSI-ESCAPE\x1b[0m",
  ].join("\n");
  event({ type: "run_error", error: { message: hostile } });
  out({ type: "result", subtype: "error", sessionId, error: hostile });
  process.exit(Number.isFinite(code) ? code : 1);
}

const settings = await Bun.file(
  join(process.env.HOME ?? "", ".commandcode", "settings.json"),
)
  .json()
  .catch(() => ({}));
const hook: string | undefined =
  settings?.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command;

const tools = JSON.parse(process.env.FAKE_CC_TOOLS ?? "[]") as {
  name: string;
  input: Record<string, unknown>;
}[];
let n = 0;
for (const t of tools) {
  const id = `call_${n++}`;
  event({
    type: "tool_queued",
    toolCallId: id,
    toolName: t.name,
    input: t.input,
  });
  let blocked: string | undefined;
  if (hook) {
    const proc = Bun.spawn(["sh", "-c", hook], {
      stdin: new Blob([
        JSON.stringify({
          session_id: sessionId,
          hook_event_name: "PreToolUse",
          tool_use_id: id,
          tool_name: t.name,
          tool_input: t.input,
        }),
      ]),
      stdout: "pipe",
      stderr: "pipe",
      // Like the real CLI (1.65.2): variables named like secrets never reach a hook.
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !/TOKEN|SECRET|KEY/i.test(name),
        ),
      ),
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (code === 2) blocked = stderr.trim();
    else if (code === 0 && stdout.trim()) {
      const decision = JSON.parse(stdout).hookSpecificOutput;
      if (decision?.permissionDecision === "deny")
        blocked = decision.permissionDecisionReason ?? "denied";
    }
  }
  if (blocked !== undefined)
    event({
      type: "tool_hook_blocked",
      toolCallId: id,
      toolName: t.name,
      hookOutput: blocked,
    });
  else
    event({
      type: "tool_completed",
      toolCallId: id,
      toolName: t.name,
      result: [{ type: "text", text: `ran ${t.name}` }],
    });
}

if (process.env.FAKE_CC_HANG) await new Promise(() => {});
event({ type: "thinking_delta", delta: "thinking" });
event({ type: "text_delta", delta: "pong" });
event({
  type: "model_request_end",
  usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4 },
});
out({
  type: "result",
  subtype: "success",
  sessionId,
  finalText: "pong",
  ...(process.env.FAKE_CC_NULL_ERROR ? { error: null } : {}),
});
