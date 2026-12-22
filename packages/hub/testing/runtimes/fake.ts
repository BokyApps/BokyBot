import type { RuntimeId } from "@bokybot/protocol";
import type {
  RuntimeAdapter,
  RuntimeApproval,
  RuntimeEvent,
  SessionSpec,
  TurnInput,
} from "../../src/runtimes/types.ts";

export type FakeStep =
  | RuntimeEvent
  | { type: "ask"; id: string; approval: RuntimeApproval; output: string }
  | {
      type: "hub";
      name: string;
      args: Record<string, unknown>;
      method?: "tool_search" | "tool_describe";
    }
  | { type: "hang" };

/** DF-32: in-process fake runtime for tests only. */
export function fakeRuntime(turns: FakeStep[][], id: RuntimeId = "fake") {
  const known = new Set<string>();
  const opened: SessionSpec[] = [];
  const inputs: string[] = [];
  const turnInputs: { text: string; images?: TurnInput["images"] }[] = [];
  const decisions: ("allow" | "deny")[] = [];
  const hubResults: string[] = [];
  let interrupted = 0;
  let issued = 0;
  const adapter: RuntimeAdapter = {
    id,
    detect: async () => ({ status: "managed", version: "0.0.0-fake" }),
    authStatus: async () => ({ status: "signed-in" }),
    async *signIn() {
      yield { kind: "done" };
    },
    models: async () => [{ id: "fake-1", reasoning: ["low", "high"] }],
    usage: async () => null,
    async openSession(spec) {
      opened.push(spec);
      const resumeId =
        spec.resumeId && known.has(spec.resumeId)
          ? spec.resumeId
          : `fake-session-${++issued}`;
      known.add(resumeId);
      return {
        resumeId,
        async *turn(input, signal) {
          inputs.push(input.text);
          turnInputs.push({
            text: input.text,
            ...(input.images ? { images: input.images } : {}),
          });
          for (const step of turns.shift() ?? []) {
            if (signal.aborted) {
              interrupted++;
              return;
            }
            if (step.type === "hang") {
              await new Promise<void>((resolve) => {
                if (signal.aborted) resolve();
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
              interrupted++;
              return;
            }
            if (step.type === "hub") {
              const res = await spec.mcp.callTool(
                step.method ?? "tool_call",
                step.method ? step.args : { name: step.name, args: step.args },
              );
              hubResults.push(
                res.content
                  .filter((c) => c.type === "text")
                  .map((c) => c.text)
                  .join("\n"),
              );
              continue;
            }
            if (step.type !== "ask") {
              yield step;
              continue;
            }
            const decision = await spec.approve(step.approval);
            decisions.push(decision);
            yield {
              type: "tool_call",
              id: step.id,
              tool: step.approval.tool,
              args: step.approval.args,
              risk: step.approval.risk,
            };
            yield {
              type: "tool_result",
              id: step.id,
              status: decision === "allow" ? "ok" : "denied",
              output: decision === "allow" ? step.output : "denied by the Hub",
            };
          }
        },
        setModel: async () => {},
        close: async () => {},
      };
    },
  };
  return {
    adapter,
    opened,
    inputs,
    turnInputs,
    decisions,
    hubResults,
    interrupted: () => interrupted,
  };
}
