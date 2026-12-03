import type { RuntimeId } from "@bokybot/protocol";
import type {
  RuntimeAdapter,
  RuntimeApproval,
  RuntimeEvent,
  SessionSpec,
  TurnInput,
} from "./types.ts";

/**
 * One scripted step of a fake turn: an event as is, `ask` (the runtime asks the Hub before a
 * tool call, then reports the call and its result) or `hang` (it waits until interrupted).
 */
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

/**
 * DF-32: a runtime for tests only, never registered by the Hub. Each turn plays the next
 * script; a session opened with a `resumeId` it issued resumes that session, any other id
 * starts a new one, as a real runtime's lost session would.
 */
export function fakeRuntime(turns: FakeStep[][], id: RuntimeId = "fake") {
  const known = new Set<string>();
  const opened: SessionSpec[] = [];
  const inputs: string[] = [];
  /** OB-47: every turn's input whole, so a test can assert what images reached the runtime. */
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
              const result = await spec.mcp.callTool(
                step.method ?? "tool_call",
                step.method
                  ? step.args
                  : {
                      name: step.name,
                      args: step.args,
                    },
              );
              hubResults.push(result.content.map((c) => c.text).join("\n"));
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
