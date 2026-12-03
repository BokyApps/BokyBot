/**
 * DF-57: a fake Claude Code CLI for the brains e2e: ready (2.1.300, signed in), lists one
 * model with two levels through the Agent SDK's initialize answer, and answers every turn
 * with one fixed line. Never reaches the network; reads only its stdin.
 */
const args = process.argv.slice(2);
const out = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
if (args[0] === "--version") {
  console.log("2.1.300 (Claude Code)");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ loggedIn: true, email: "owner@example.com" }));
  process.exit(0);
}
const session = "fake-claude-session";
// The model the Hub asked for: an argument, or a `set_model` request, as the SDK sends it.
const at = args.indexOf("--model");
let model =
  args.find((a) => a.startsWith("--model="))?.slice(8) ??
  (at >= 0 ? (args[at + 1] ?? "default") : "default");
for await (const line of console) {
  let m: {
    type?: string;
    request_id?: string;
    request?: { subtype?: string; model?: string };
  };
  try {
    m = JSON.parse(line);
  } catch {
    continue;
  }
  if (m.type === "control_request") {
    if (m.request?.subtype === "set_model" && m.request.model)
      model = m.request.model;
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
                    description: "fake",
                    supportedEffortLevels: ["low", "high"],
                  },
                ],
                account: { email: "owner@example.com" },
              }
            : {},
      },
    });
  } else if (m.type === "user") {
    const text = `Hello from fake Claude Code (${model}).`;
    out({
      type: "system",
      subtype: "init",
      session_id: session,
      model,
      tools: [],
      mcp_servers: [],
      cwd: process.cwd(),
      permissionMode: "default",
      apiKeySource: "none",
      slash_commands: [],
      output_style: "default",
      uuid: crypto.randomUUID(),
    });
    // The adapter reads the reply from partial messages, as the real CLI streams it.
    out({
      type: "stream_event",
      session_id: session,
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      },
    });
    out({
      type: "assistant",
      session_id: session,
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
      message: {
        id: "msg_fake",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    out({
      type: "result",
      subtype: "success",
      is_error: false,
      result: text,
      session_id: session,
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: [],
      uuid: crypto.randomUUID(),
    });
  }
}

export {};
