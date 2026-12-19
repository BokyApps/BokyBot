import type { AcpSpawn } from "../../src/runtimes/acp.ts";
import { createEventQueue } from "../../src/runtimes/stdio-rpc.ts";

export type FakeAcpStep =
  | { update: Record<string, unknown> }
  | {
      ask: Record<string, unknown>;
      options?: { optionId: string; kind: string }[];
      sessionId?: string;
    }
  | { request: string }
  | { fail: { code: number; message: string; data?: unknown } }
  | { hang: true };

/** DF-39: in-process fake ACP agent for tests. */
export function fakeAcpAgent(options: {
  turns?: (FakeAcpStep[] | { stopReason: string; steps: FakeAcpStep[] })[];
  loadSession?: boolean;
  needsAuth?: boolean;
  authNoop?: boolean;
  models?: string[];
  configModels?: string[];
  images?: boolean;
  additionalDirectories?: boolean;
  usage?: { inputTokens: number; outputTokens: number };
}) {
  const turns = [...(options.turns ?? [])];
  const sessions = new Set<string>();
  const received: {
    jsonrpc?: string;
    method?: string;
    params?: unknown;
    id?: unknown;
    result?: unknown;
  }[] = [];
  const answers = new Map<string, (result: unknown) => void>();
  const spawned: Parameters<AcpSpawn>[0][] = [];
  const prompts: { sessionId: string; prompt: unknown[] }[] = [];
  let authed = !options.needsAuth;
  let issued = 0;
  let closed = 0;
  let cancel: (() => void) | undefined;

  const spawn: AcpSpawn = (command) => {
    spawned.push(command);
    const out = createEventQueue<string>();
    let ended = false;
    const emit = (frame: object) =>
      out.push(JSON.stringify({ jsonrpc: "2.0", ...frame }));
    const ask = (method: string, params: unknown) =>
      new Promise<unknown>((resolve) => {
        const id = `agent-${++issued}`;
        answers.set(id, resolve);
        emit({ id, method, params });
      });
    async function prompt(id: unknown, sessionId: string) {
      const script = turns.shift() ?? [];
      const { stopReason, steps } = Array.isArray(script)
        ? { stopReason: "end_turn", steps: script }
        : script;
      const update = (u: Record<string, unknown>) =>
        emit({ method: "session/update", params: { sessionId, update: u } });
      for (const step of steps) {
        if ("update" in step) update(step.update);
        else if ("request" in step) await ask(step.request, { sessionId });
        else if ("fail" in step) return emit({ id, error: step.fail });
        else if ("hang" in step) {
          await new Promise<void>((resolve) => {
            cancel = resolve;
          });
          return emit({ id, result: { stopReason: "cancelled" } });
        } else {
          const toolCallId = String(step.ask.toolCallId);
          const result = (await ask("session/request_permission", {
            sessionId: step.sessionId ?? sessionId,
            toolCall: step.ask,
            options: step.options ?? [
              { optionId: "always", kind: "allow_always" },
              { optionId: "once", kind: "allow_once" },
              { optionId: "no", kind: "reject_once" },
            ],
          })) as { outcome: { outcome: string; optionId?: string } };
          const allowed = ["once", "always"].includes(
            result.outcome.optionId ?? "",
          );
          update({
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: allowed ? "completed" : "failed",
            content: [
              {
                type: "content",
                content: { type: "text", text: allowed ? "wrote it" : "no" },
              },
            ],
          });
        }
      }
      emit({
        id,
        result: {
          stopReason,
          ...(options.usage ? { usage: options.usage } : {}),
        },
      });
    }
    const models = options.models
      ? {
          models: {
            currentModelId: options.models[0],
            availableModels: options.models.map((modelId) => ({
              modelId,
              name: modelId.toUpperCase(),
            })),
          },
        }
      : {};
    let current = options.configModels?.[0];
    const config = () =>
      options.configModels
        ? {
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: current,
                options: [
                  {
                    group: "provider",
                    name: "Provider",
                    options: options.configModels.map((value) => ({
                      value,
                      name: value.toUpperCase(),
                    })),
                  },
                ],
              },
            ],
          }
        : {};
    return {
      write(line) {
        const frame = JSON.parse(line) as {
          id?: string | number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
        };
        received.push(frame);
        const { id, method, params } = frame;
        if (!method) {
          answers.get(String(id))?.(frame.result ?? frame);
          return;
        }
        if (method === "initialize")
          emit({
            id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: options.loadSession ?? false,
                promptCapabilities: { image: options.images === true },
                ...(options.additionalDirectories
                  ? { sessionCapabilities: { additionalDirectories: {} } }
                  : {}),
              },
              authMethods: [{ id: "agent-login", name: "Log in" }],
            },
          });
        else if (method === "authenticate") {
          if (!options.authNoop) authed = true;
          emit({ id, result: {} });
        } else if (method === "session/new") {
          if (!authed)
            return emit({
              id,
              error: { code: -32000, message: "Authentication required" },
            });
          const sessionId = `acp-session-${sessions.size + 1}`;
          sessions.add(sessionId);
          emit({ id, result: { sessionId, ...models, ...config() } });
        } else if (method === "session/load") {
          if (sessions.has(String(params?.sessionId))) {
            emit({
              method: "session/update",
              params: {
                sessionId: params?.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "REPLAYED" },
                },
              },
            });
            emit({ id, result: models.models ? models : null });
          } else
            emit({ id, error: { code: -32002, message: "Session not found" } });
        } else if (method === "session/set_model") emit({ id, result: {} });
        else if (method === "session/set_config_option") {
          if (options.configModels?.includes(String(params?.value)))
            current = String(params?.value);
          emit({ id, result: config() });
        } else if (method === "session/prompt") {
          prompts.push({
            sessionId: String(params?.sessionId),
            prompt: Array.isArray(params?.prompt)
              ? (params?.prompt as unknown[])
              : [],
          });
          void prompt(id, String(params?.sessionId));
        } else if (method === "session/cancel") cancel?.();
        else if (id !== undefined)
          emit({ id, error: { code: -32601, message: "not found" } });
      },
      lines: (async function* () {
        for (;;) {
          const line = out.shift();
          if (line !== undefined) yield line;
          else if (ended) return;
          else await out.wait();
        }
      })(),
      close() {
        closed++;
        ended = true;
        out.wake();
      },
    };
  };
  return {
    spawn,
    spawned,
    received,
    answers: () =>
      received.filter((f) => f.method === undefined && f.id !== undefined),
    sent: (method: string) => received.filter((f) => f.method === method),
    prompts,
    closed: () => closed,
    sessions,
  };
}
