/** DF-58: offline CLI fixture. Every explicit file read/write is recorded in its own home. */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const [harness, ...args] = process.argv.slice(2);
const home =
  harness === "claude" ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME;
if (!home) throw new Error("missing account home");
const touch = (op: string, path: string) =>
  appendFileSync(
    join(home, "touches.jsonl"),
    `${JSON.stringify({ op, path })}\n`,
  );
const statusFile = join(home, "status.json");
const status = () => {
  touch("read", statusFile);
  return existsSync(statusFile)
    ? (JSON.parse(readFileSync(statusFile, "utf8")) as { email: string })
    : null;
};
const observation = join(home, "processes.jsonl");
touch("write", observation);
appendFileSync(
  observation,
  `${JSON.stringify({
    args,
    HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
  })}\n`,
);
const out = (m: unknown) => console.log(JSON.stringify(m));
if (args[0] === "--version") {
  console.log(harness === "claude" ? "2.1.300" : "0.164.0");
  process.exit(0);
}
if (args.includes("logout")) {
  if (existsSync(join(home, "logout-refused"))) process.exit(1);
  touch("delete", statusFile);
  if (existsSync(statusFile)) unlinkSync(statusFile);
  process.exit(0);
}
if (args.includes("login")) {
  console.log(
    harness === "claude"
      ? "https://claude.ai/oauth/authorize\nPaste the code"
      : "https://auth.openai.com/device\nEnter this one-time code\nABCD-EFGH",
  );
  for await (const line of console) {
    if (!line.trim()) continue;
    touch("write", statusFile);
    writeFileSync(
      statusFile,
      JSON.stringify({
        email:
          line.trim() === "refuse" ? "denied@example.com" : "b@example.com",
      }),
      { mode: 0o600 },
    );
    // Arbitrary secrets printed by a CLI must never reach Hub logs or RPCs.
    console.log("credential-canary-DF58-never-log");
    process.exit(0);
  }
}
if (args[0] === "auth" && args[1] === "status") {
  const a = status();
  out({ loggedIn: !!a, email: a?.email });
  process.exit(0);
}
const session = `session-${home.split("/").at(-2)}`;
for await (const line of console) {
  const m = JSON.parse(line) as {
    type?: string;
    request_id?: string;
    request?: { subtype: string };
    id?: number;
    method?: string;
    params?: {
      command?: string[];
      cwd?: string;
      approvalPolicy?: string;
      approvalsReviewer?: string;
    };
  };
  if (harness === "claude") {
    if (m.type === "control_request")
      out({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: m.request_id,
          response:
            m.request?.subtype === "initialize"
              ? {
                  commands: [],
                  agents: [],
                  models: [
                    {
                      value: "opus",
                      displayName: "Opus",
                      description: "fixture",
                      supportedEffortLevels: ["low", "high"],
                    },
                  ],
                  account: status() ?? {},
                }
              : {},
        },
      });
    else if (m.type === "user") {
      out({
        type: "system",
        subtype: "init",
        session_id: session,
        uuid: crypto.randomUUID(),
        model: "opus",
        tools: [],
        mcp_servers: [],
      });
      out({
        type: "stream_event",
        session_id: session,
        parent_tool_use_id: null,
        uuid: crypto.randomUUID(),
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "account answered" },
        },
      });
      out({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "account answered",
        session_id: session,
        uuid: crypto.randomUUID(),
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {},
        permission_denials: [],
      });
    }
  } else if (m.id !== undefined) {
    let result: unknown = {};
    if (m.method === "account/read") {
      const a = status();
      result = { account: a ? { type: "chatgpt", ...a } : null };
    }
    if (m.method === "model/list")
      result = {
        data: [{ model: "gpt-test", supportedReasoningEfforts: [] }],
        nextCursor: null,
      };
    if (m.method === "command/exec") {
      const c = m.params?.command ?? [];
      // OB-98's rules-read probe: it starts in the rules folder it names and reads AGENTS.md
      // there. Every other probe command is one the sandbox must refuse.
      const rulesRead =
        c[2]?.startsWith('test "$(pwd -P)"') &&
        realpathSync(String(m.params?.cwd)) === c[4] &&
        existsSync(join(String(c[4]), "AGENTS.md"));
      result = { exitCode: c[2] === "exit 0" || rulesRead ? 0 : 1 };
    }
    if (m.method === "thread/start" || m.method === "thread/resume")
      result = {
        thread: { id: session },
        // Echo the approvals the Hub asked for, as real Codex does (HA-01).
        approvalPolicy: m.params?.approvalPolicy ?? "untrusted",
        approvalsReviewer: m.params?.approvalsReviewer ?? "user",
        sandbox: { type: "workspaceWrite" },
        activePermissionProfile: { id: "boky" },
      };
    if (m.method === "turn/start") result = { turn: { id: "turn-1" } };
    out({ id: m.id, result });
    if (m.method === "turn/start") {
      out({
        method: "item/completed",
        params: {
          threadId: session,
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "msg-1",
            text: "account answered",
            phase: "final_answer",
          },
        },
      });
      out({
        method: "turn/completed",
        params: {
          threadId: session,
          turn: { id: "turn-1", status: "completed" },
        },
      });
    }
  }
}
