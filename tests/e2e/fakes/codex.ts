/**
 * DF-57: a fake Codex CLI for the brains e2e: ready (0.164.0) and signed in with ChatGPT
 * through its app-server, listing one model with three efforts. Never reaches the network.
 */
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli 0.164.0");
  process.exit(0);
}
if (!args.includes("app-server")) process.exit(2);
const out = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
const results: Record<string, unknown> = {
  initialize: { userAgent: "fake-codex/0.164.0" },
  "account/read": {
    account: { type: "chatgpt", email: "owner@example.com" },
  },
  "model/list": {
    data: [
      {
        model: "gpt-5.5",
        displayName: "GPT-5.5",
        hidden: false,
        supportedReasoningEfforts: [
          { reasoningEffort: "low" },
          { reasoningEffort: "medium" },
          { reasoningEffort: "high" },
        ],
      },
    ],
    nextCursor: null,
  },
};
for await (const line of console) {
  let m: { id?: unknown; method?: string };
  try {
    m = JSON.parse(line);
  } catch {
    continue;
  }
  if (m.id === undefined || !m.method) continue;
  out({ id: m.id, result: results[m.method] ?? {} });
}

export {};
