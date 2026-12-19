import { describe, expect, test } from "bun:test";
import type { DeviceId, ToolCallId } from "@bokybot/protocol";
import { newId } from "@bokybot/protocol";
import { mockLlm, tools as sampleTools } from "@bokybot/protocol/testing";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { silentLogger } from "../log.ts";
import type { DeviceDirectory } from "../nodes/index.ts";
import type { ToolCallRequest, ToolResult } from "../nodes/router.ts";
import { createEventStream } from "../stream/index.ts";
import { createAgentLoop } from "./loop.ts";
import type { Specialist } from "./specialists.ts";

const { MockLlm, reply } = mockLlm;

const SPECIALISTS: readonly Specialist[] = [
  {
    name: "coder",
    description: "changes code",
    instructions: "You are the code specialist.",
    tools: ["files_list"],
  },
  {
    name: "runner",
    description: "runs shell commands",
    instructions: "You are the shell specialist.",
    tools: ["shell"],
  },
];

function harness(
  script: mockLlm.Script,
  opts: { botTools?: string[]; specialists?: readonly Specialist[] } = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  storage.bots.update(alice.user.id, alice.bot.id, {
    tools: opts.botTools ?? ["shell", "files_list", "subagent"],
  });
  const routed: ToolCallRequest[] = [];
  const llm = new MockLlm(script);
  const directory = (): DeviceDirectory => {
    const handles = [{ handle: "pc", device: alice.device, shared: false }];
    return {
      handles,
      online: handles,
      prompt: () => "- pc",
      resolve: (h) => handles.find((x) => x.handle === h)?.device.id ?? null,
    };
  };
  const agent = createAgentLoop({
    storage,
    stream: createEventStream({ storage, logger: silentLogger }),
    router: {
      call: async (req: ToolCallRequest): Promise<ToolResult> => {
        routed.push(req);
        return {
          callId: newId("toolCall") as ToolCallId,
          deviceId: (req.deviceId ?? alice.device.id) as DeviceId,
          status: "ok",
          output: "ok",
          truncated: false,
          durationMs: 1,
        };
      },
    },
    devices: directory,
    provider: () => ({ llm, model: "m" }),
    tools: [sampleTools.shell, sampleTools.filesList],
    authorize: () => ({ decision: "allow" }),
    logger: silentLogger,
    subagents: {},
    ...(opts.specialists ? { specialists: opts.specialists } : {}),
  });
  return { storage, alice, agent, routed, llm };
}

async function ask(h: ReturnType<typeof harness>, text: string) {
  const sent = await h.agent.send(h.alice.user.id, {
    conversationId: h.alice.conversation.id,
    text,
  });
  const run = await sent.done;
  return {
    run,
    messages: h.storage.messages.listByConversation(
      h.alice.user.id,
      h.alice.conversation.id,
    ),
    steps: h.storage.traceSteps.listForRun(h.alice.user.id, run.id),
  };
}

const lastUser = (r: {
  messages: readonly { role: string; content?: unknown }[];
}) =>
  String(
    [...r.messages].reverse().find((m) => m.role === "user")?.content ?? "",
  );
const systemOf = (r: {
  messages: readonly { role: string; content?: unknown }[];
}) => String(r.messages.find((m) => m.role === "system")?.content ?? "");

describe("DA-03 named specialists", () => {
  test("the subagent tool lists the configured names, so an unknown one can't be called", async () => {
    const h = harness([reply({ text: "hi" })], { specialists: SPECIALISTS });
    await ask(h, "hello");
    const spec = h.llm.requests[0]?.tools?.find((t) => t.name === "subagent");
    const params = spec?.parameters as {
      properties?: { agent?: { enum?: string[] } };
    };
    expect(params.properties?.agent?.enum).toEqual(["coder", "runner"]);
  });

  test("a named specialist runs with its instructions and only its tools, and its answer returns", async () => {
    const h = harness(
      [
        {
          when: (t) => t.includes("please code"),
          turn: reply({
            toolCalls: [
              {
                name: "subagent",
                args: { agent: "coder", task: "TASK: refactor" },
              },
            ],
          }),
        },
        {
          when: (t) => t.startsWith("TASK"),
          turn: reply({ text: "refactored" }),
        },
        reply({ text: "Done: refactored" }),
      ],
      { specialists: SPECIALISTS },
    );
    const { run, messages } = await ask(h, "please code");
    expect(run.status).toBe("succeeded");
    expect(messages.at(-1)?.text).toBe("Done: refactored");
    const child = h.llm.requests.find((r) => lastUser(r).startsWith("TASK"));
    expect(child).toBeDefined();
    expect(systemOf(child ?? { messages: [] })).toContain(
      "You are the code specialist.",
    );
    expect(systemOf(child ?? { messages: [] })).toContain("You are a subagent");
    // Only the specialist's tools, further limited to what the bot has (no `shell`).
    expect(child?.tools?.map((t) => t.name)).toEqual(["files_list"]);
  });

  test("without a specialist named, subagent keeps its generic behaviour", async () => {
    const h = harness(
      [
        {
          when: (t) => t.includes("check"),
          turn: reply({
            toolCalls: [{ name: "subagent", args: { task: "TASK: disk" } }],
          }),
        },
        { when: (t) => t.startsWith("TASK"), turn: reply({ text: "40%" }) },
        reply({ text: "Disk 40%." }),
      ],
      { specialists: SPECIALISTS },
    );
    await ask(h, "check the disk");
    const child = h.llm.requests.find((r) => lastUser(r).startsWith("TASK"));
    expect(systemOf(child ?? { messages: [] })).not.toContain(
      "You are the shell specialist.",
    );
    expect(systemOf(child ?? { messages: [] })).not.toContain(
      "You are the code specialist.",
    );
    // Nothing named: the child gets the bot's own tools.
    expect(child?.tools?.map((t) => t.name)).toEqual(["shell", "files_list"]);
  });

  test("a handoff runs the specialist with the conversation so far; its answer is the run's answer", async () => {
    const h = harness(
      [
        {
          when: (t) => t.includes("fix my pc"),
          turn: reply({
            toolCalls: [{ name: "handoff", args: { agent: "runner" } }],
          }),
        },
        {
          when: (t) => t.includes("fix my pc"),
          turn: reply({ text: "I ran the fix." }),
        },
      ],
      {
        botTools: ["shell", "files_list", "subagent", "handoff"],
        specialists: SPECIALISTS,
      },
    );
    const { run, messages, steps } = await ask(h, "fix my pc");
    expect(run.status).toBe("succeeded");
    expect(messages.at(-1)?.text).toBe("I ran the fix.");
    const child = h.llm.requests.find((r) =>
      systemOf(r).includes("You have been handed the conversation"),
    );
    expect(child).toBeDefined();
    expect(systemOf(child ?? { messages: [] })).toContain(
      "You are the shell specialist.",
    );
    // The specialist sees the conversation, not a fresh "report back" task.
    expect(
      child?.messages.some(
        (m) => m.role === "user" && m.content === "fix my pc",
      ),
    ).toBe(true);
    // The parent is not asked again after the handoff.
    expect(h.llm.requests).toHaveLength(2);
    // The handoff is recorded as an untrusted tool result.
    const result = steps.find((s) => s.kind === "tool_result");
    expect(result?.kind === "tool_result" && result.trust).toBe("untrusted");
  });

  test("a turn with several handoffs starts only one specialist, not one per call", async () => {
    const calls = Array.from({ length: 4 }, () => ({
      name: "handoff",
      args: { agent: "runner" },
    }));
    const h = harness(
      [
        { when: (t) => t.includes("fix"), turn: reply({ toolCalls: calls }) },
        {
          when: (_t, r) =>
            systemOf(r).includes("You have been handed the conversation"),
          turn: reply({ text: "I ran the fix." }),
        },
      ],
      {
        botTools: ["shell", "files_list", "subagent", "handoff"],
        specialists: SPECIALISTS,
      },
    );
    const { run, messages, steps } = await ask(h, "fix my pc");
    expect(run.status).toBe("succeeded");
    expect(messages.at(-1)?.text).toBe("I ran the fix.");
    // Four `handoff` calls, one child run: the run hands over once (DA-03 review).
    expect(
      h.llm.requests.filter((r) =>
        systemOf(r).includes("You have been handed the conversation"),
      ),
    ).toHaveLength(1);
    expect(steps.filter((s) => s.kind === "tool_result")).toHaveLength(1);
  });

  test("an unknown specialist name is refused and starts nothing", async () => {
    const h = harness(
      [
        {
          when: (t) => t.includes("go"),
          turn: reply({
            toolCalls: [
              { name: "subagent", args: { agent: "ghost", task: "TASK: x" } },
            ],
          }),
        },
        reply({ text: "Nothing ran." }),
      ],
      { specialists: SPECIALISTS },
    );
    const { run } = await ask(h, "go");
    expect(run.status).toBe("succeeded");
    expect(h.llm.requests.some((r) => lastUser(r).startsWith("TASK"))).toBe(
      false,
    );
    const toolMsg = h.llm.requests[1]?.messages.find((m) => m.role === "tool");
    expect(JSON.parse(String(toolMsg?.content)).error.code).toBe(
      "invalid_args",
    );
  });

  test("a specialist never gains a tool the bot does not have", async () => {
    const h = harness(
      [
        {
          when: (t) => t.includes("please code"),
          turn: reply({
            toolCalls: [
              {
                name: "subagent",
                args: { agent: "runner", task: "TASK: run" },
              },
            ],
          }),
        },
        { when: (t) => t.startsWith("TASK"), turn: reply({ text: "done" }) },
        reply({ text: "ok" }),
      ],
      { botTools: ["files_list", "subagent"], specialists: SPECIALISTS },
    );
    await ask(h, "please code");
    const child = h.llm.requests.find((r) => lastUser(r).startsWith("TASK"));
    // `runner` names `shell`, which the bot does not have: the child gets nothing it lacks.
    expect(child?.tools ?? []).toEqual([]);
  });

  test("a specialist is never offered subagent or handoff (one level deep)", async () => {
    const nested: readonly Specialist[] = [
      {
        name: "all",
        description: "everything",
        instructions: "You are the all-rounder.",
      },
    ];
    const h = harness(
      [
        {
          when: (t) => t.includes("hand over"),
          turn: reply({
            toolCalls: [{ name: "handoff", args: { agent: "all" } }],
          }),
        },
        {
          when: (t) => t.includes("hand over"),
          turn: reply({ text: "Handled." }),
        },
      ],
      {
        botTools: ["shell", "subagent", "handoff"],
        specialists: nested,
      },
    );
    await ask(h, "hand over");
    const child = h.llm.requests.find((r) =>
      systemOf(r).includes("You are the all-rounder."),
    );
    expect(child?.tools?.map((t) => t.name)).toEqual(["shell"]);
  });
});
