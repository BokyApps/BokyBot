import { writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { CodexSpawn } from "../../src/runtimes/codex.ts";
import { createEventQueue } from "../../src/runtimes/stdio-rpc.ts";

export type FakeCodexStep =
  | { notify: string; params?: Record<string, unknown> }
  | { request: string; params?: Record<string, unknown> }
  | {
      native: {
        id: string;
        command: string;
        reads?: string;
        writes?: string;
        escalate?: boolean;
        justification?: string;
        additionalPermissions?: { write: string[] };
        network?: string;
      };
    }
  | { mcp: { id: string; name: string; args: Record<string, unknown> } }
  | { hang: true };

function mcpServer(server: {
  command: string;
  args: string[];
  env: Record<string, string>;
}) {
  const child = Bun.spawn([server.command, ...server.args], {
    env: server.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let issued = 0;
  const line = async (): Promise<string> => {
    for (;;) {
      const at = buffered.indexOf("\n");
      if (at >= 0) {
        const out = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        return out;
      }
      const { done, value } = await reader.read();
      if (done) throw new Error("mcp server closed");
      buffered += decoder.decode(value, { stream: true });
    }
  };
  let queue = Promise.resolve();
  const request = (method: string, params?: unknown) => {
    const run = queue.then(async () => {
      const id = ++issued;
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
      await child.stdin.flush();
      for (;;) {
        const reply = JSON.parse(await line()) as { id?: number };
        if (reply.id === id) return reply as Record<string, unknown>;
      }
    });
    queue = run.then(
      () => {},
      () => {},
    );
    return run;
  };
  const ready = request("initialize", {});
  return {
    call: async (name: string, args: Record<string, unknown>) => {
      await ready;
      return request("tools/call", { name, arguments: args });
    },
    kill: () => child.kill(),
  };
}

const within = (path: string, root: string) => {
  const diff = relative(root, path);
  return diff === "" || (!diff.startsWith("..") && !isAbsolute(diff));
};
const knownSafe = (command: string) => /^(cat|ls|head|wc) /.test(command);

const PARAMS: Record<string, readonly string[]> = Object.fromEntries(
  Object.entries({
    initialize: "clientInfo capabilities",
    "thread/start":
      "approvalPolicy approvalsReviewer baseInstructions config cwd developerInstructions ephemeral model modelProvider personality sandbox serviceName serviceTier sessionStartSource threadSource",
    "thread/resume":
      "approvalPolicy approvalsReviewer baseInstructions config cwd developerInstructions excludeTurns model modelProvider personality sandbox serviceTier threadId",
    "turn/start":
      "approvalPolicy approvalsReviewer clientUserMessageId cwd disabledPluginIds effort input model outputSchema parentTurnId personality rootTurnId sandboxPolicy serviceTier serviceTierForTurn summary threadId toolOutput turnTrigger",
    "turn/interrupt": "threadId turnId",
    "command/exec":
      "command cwd disableOutputCap disableTimeout env outputBytesCap permissionProfile processId sandboxPolicy size streamStdin streamStdoutStderr timeoutMs tty",
    "account/read": "refreshToken",
    "account/rateLimits/read": "",
    "model/list": "cursor limit includeHidden",
  }).map(([k, v]) => [k, v ? v.split(" ") : []]),
);
const RETIRED =
  'failed to load configuration: approval_policy = "untrusted" is no longer supported; remove this setting';
const policyOk = (v: unknown) =>
  v === "on-request" ||
  v === "never" ||
  (typeof v === "object" &&
    v !== null &&
    "granular" in v &&
    Object.keys(v).length === 1);
const SANDBOX_MODES = ["read-only", "workspace-write", "danger-full-access"];
const DECISIONS = new Set(["accept", "acceptForSession", "decline", "cancel"]);
const decisionOk = (method: string, reply: unknown) => {
  const d = (reply as { result?: { decision?: unknown } }).result?.decision;
  return typeof d === "string"
    ? DECISIONS.has(d)
    : method === "item/commandExecution/requestApproval" &&
        typeof d === "object" &&
        d !== null &&
        ("acceptWithExecpolicyAmendment" in d ||
          "applyNetworkPolicyAmendment" in d);
};

function parseOverrides(argv: string[]) {
  const config: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "-c") continue;
    const pair = argv[++i] ?? "";
    const eq = pair.indexOf("=");
    config[pair.slice(0, eq)] = (
      Bun.TOML.parse(`v = ${pair.slice(eq + 1)}`) as { v: unknown }
    ).v;
  }
  return config;
}

/** DF-36: in-process fake `codex app-server` for tests. */
export function fakeCodex(
  options: {
    account?: { type: string; email?: string } | null;
    turns?: FakeCodexStep[][];
    models?: { data: unknown[]; nextCursor: string | null }[];
    rateLimits?: unknown;
    sandbox?: "ok" | "unavailable" | "unconfined" | "readable";
    execStderr?: string;
    alsoWritable?: string[];
    report?: Record<string, unknown>;
    autoReview?: boolean;
  } = {},
) {
  const turns = options.turns ?? [];
  const threads = new Set<string>();
  const spawned: {
    argv: string[];
    env: Record<string, string>;
    cwd: string;
    config: Record<string, unknown>;
  }[] = [];
  const received: { method: string; params: unknown }[] = [];
  const turnInputs: Record<string, unknown>[] = [];
  const rejected: { method: string; reason: string }[] = [];
  const effects: string[] = [];
  const replies: { method: string; reply: unknown }[] = [];
  const mcpResults: unknown[] = [];
  let killed = 0;
  let issued = 0;

  const spawn: CodexSpawn = (argv, { env, cwd }) => {
    const config = parseOverrides(argv);
    spawned.push({ argv, env, cwd, config });
    const out = createEventQueue<string>();
    let closed = false;
    let nextId = 1000;
    let experimental = false;
    const waiting = new Map<number, (reply: unknown) => void>();
    let interrupt: (() => void) | undefined;
    let approvalPolicy: unknown = "on-request";
    let approvalsReviewer: unknown = "user";
    let fullAccess = false;
    let threadCwd = cwd;
    let hubServer:
      | (Parameters<typeof mcpServer>[0] & {
          default_tools_approval_mode?: unknown;
        })
      | undefined;
    let hub: ReturnType<typeof mcpServer> | undefined;
    const profileName = config.default_permissions as string | undefined;
    const profile = profileName
      ? (config[`permissions.${profileName}.filesystem`] as
          | Record<string, string>
          | undefined)
      : undefined;
    const emit = (message: unknown) => {
      if (!closed) out.push(JSON.stringify(message));
    };
    const entries = (fs: Record<string, string>) =>
      Object.entries(fs).filter(([p]) => !p.startsWith(":"));
    const resolveAccess = (fs: Record<string, string>, path: string) => {
      const order: Record<string, number> = { read: 0, write: 1, deny: 2 };
      const hits = entries(fs)
        .filter(([p]) => within(path, p))
        .sort(
          ([a, x], [b, y]) =>
            b.length - a.length || (order[y] ?? 0) - (order[x] ?? 0),
        );
      const found = hits[0]?.[1] ?? "deny";
      return found === "read" &&
        hits.some(([p, a]) => a === "deny" && p !== "/" && p !== hits[0]?.[0])
        ? "deny"
        : found;
    };
    const deniesRead = (fs: Record<string, string>) =>
      entries(fs).some(([, a]) => a === "deny");
    const allowed = (
      fs: Record<string, string> | "none",
      path: string,
      write: boolean,
    ) => {
      if (fs === "none" || options.sandbox === "unconfined") return true;
      if (!write && options.sandbox === "readable") return true;
      const access = resolveAccess(fs, path);
      return access === "write" || (!write && access === "read");
    };
    const approvedProfile = (fs: Record<string, string>) =>
      fs["/"] === "deny"
        ? fs
        : {
            "/": "write",
            ...Object.fromEntries(entries(fs).filter(([, a]) => a === "deny")),
          };
    const ask = async (params: Record<string, unknown>) => {
      const id = ++nextId;
      const reply = (await new Promise<unknown>((resolve) => {
        waiting.set(id, resolve);
        emit({ id, method: "item/commandExecution/requestApproval", params });
      })) as { result?: { decision?: unknown }; error?: unknown };
      replies.push({ method: "item/commandExecution/requestApproval", reply });
      if (
        reply.error === undefined &&
        !decisionOk("item/commandExecution/requestApproval", reply)
      )
        rejected.push({
          method: "item/commandExecution/requestApproval",
          reason: "invalid decision",
        });
      const d = reply.result?.decision;
      return d !== undefined && d !== "decline" && d !== "cancel";
    };

    async function play(threadId: string, turnId: string) {
      let completed = false;
      for (const step of turns.shift() ?? []) {
        if (closed) return;
        if ("hang" in step) {
          await new Promise<void>((resolve) => {
            interrupt = resolve;
          });
          return emit({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "interrupted" } },
          });
        }
        if ("native" in step) {
          await native(threadId, turnId, step.native);
          continue;
        }
        if ("mcp" in step) {
          const item = {
            id: step.mcp.id,
            type: "mcpToolCall",
            server: "hub",
            tool: "tool_call",
          };
          emit({
            method: "item/started",
            params: {
              threadId,
              turnId,
              item: { ...item, status: "inProgress" },
            },
          });
          if (hubServer?.default_tools_approval_mode !== "approve") {
            const method = "mcpServer/elicitation/request";
            const id = ++nextId;
            const answer = (await new Promise<unknown>((resolve) => {
              waiting.set(id, resolve);
              emit({
                id,
                method,
                params: {
                  threadId,
                  turnId,
                  serverName: "hub",
                  mode: "form",
                  _meta: { codex_approval_kind: "mcp_tool_call" },
                  message: 'Allow the hub MCP server to run tool "tool_call"?',
                  requestedSchema: { type: "object", properties: {} },
                },
              });
            })) as { result?: { action?: unknown } };
            replies.push({ method, reply: answer });
            if (answer.result?.action !== "accept") {
              mcpResults.push({ error: "user rejected MCP tool call" });
              emit({
                method: "item/completed",
                params: {
                  threadId,
                  turnId,
                  item: { ...item, status: "failed" },
                },
              });
              continue;
            }
          }
          hub ??= hubServer ? mcpServer(hubServer) : undefined;
          mcpResults.push(
            hub
              ? await hub.call("tool_call", {
                  name: step.mcp.name,
                  args: step.mcp.args,
                })
              : { error: "no hub mcp server" },
          );
          emit({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { ...item, status: "completed" },
            },
          });
          continue;
        }
        const params = { threadId, turnId, ...step.params };
        if ("notify" in step) {
          if (step.notify === "turn/completed") completed = true;
          emit({ method: step.notify, params });
        } else {
          const id = ++nextId;
          replies.push({
            method: step.request,
            reply: await new Promise<unknown>((resolve) => {
              waiting.set(id, resolve);
              emit({ id, method: step.request, params });
            }),
          });
        }
      }
      if (!completed)
        emit({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
    }

    async function native(
      threadId: string,
      turnId: string,
      step: Extract<FakeCodexStep, { native: unknown }>["native"],
    ) {
      const item = {
        id: step.id,
        type: "commandExecution",
        command: step.command,
        cwd: threadCwd,
      };
      const finish = (status: string, ok: boolean) =>
        emit({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              ...item,
              status,
              exitCode: status === "declined" ? null : ok ? 0 : 1,
              ...(status === "declined"
                ? {}
                : {
                    aggregatedOutput: ok ? "CANARY\n" : "Permission denied\n",
                  }),
            },
          },
        });
      emit({
        method: "item/started",
        params: { threadId, turnId, item: { ...item, status: "inProgress" } },
      });
      const fs = profile ?? {};
      const wantsMore = !!(step.escalate || step.additionalPermissions);
      const mustAsk =
        approvalPolicy === "untrusted"
          ? !knownSafe(step.command) || wantsMore
          : wantsMore;
      let approved = false;
      const req = {
        threadId,
        turnId,
        itemId: step.id,
        startedAtMs: 0,
        kind: "command",
        command: step.command,
        cwd: threadCwd,
        ...(step.justification ? { reason: step.justification } : {}),
        ...(step.additionalPermissions && experimental
          ? {
              additionalPermissions: {
                fileSystem: { write: step.additionalPermissions.write },
              },
            }
          : {}),
      };
      if (mustAsk) {
        approved =
          approvalPolicy === "never"
            ? false
            : approvalsReviewer === "auto_review"
              ? (options.autoReview ?? true)
              : await ask(req);
        if (!approved) return finish("declined", false);
      }
      let effective: Record<string, string> | "none" = fullAccess ? "none" : fs;
      if (step.escalate)
        effective = deniesRead(fs) ? approvedProfile(fs) : "none";
      else if (step.additionalPermissions)
        effective = {
          ...fs,
          ...Object.fromEntries(
            step.additionalPermissions.write.map((p) => [p, "write"]),
          ),
        };
      if (step.network) {
        const ok = await ask({
          ...req,
          command: null,
          cwd: null,
          networkApprovalContext: { host: step.network, protocol: "https" },
        });
        if (ok) effects.push(`net ${step.network}`);
        return finish(ok ? "completed" : "declined", ok);
      }
      let ok =
        (!step.reads || allowed(effective, step.reads, false)) &&
        (!step.writes || allowed(effective, step.writes, true));
      if (
        !ok &&
        approvalPolicy === "untrusted" &&
        approved &&
        !deniesRead(fs)
      ) {
        effective = "none";
        ok = true;
      }
      if (ok)
        effects.push(
          step.reads ? `read ${step.reads}` : `write ${step.writes}`,
        );
      finish(ok ? "completed" : "failed", ok);
    }

    const trust = (path: string, projects: unknown) => {
      const table = (projects ?? {}) as Record<
        string,
        { trust_level?: string }
      >;
      const hit = Object.keys(table)
        .filter((p) => within(path, p))
        .sort((a, b) => b.length - a.length)[0];
      return hit ? table[hit]?.trust_level : undefined;
    };

    const answer = (id: unknown, method: string, params: unknown) => {
      const ok = (result: unknown) => emit({ id, result });
      const fail = (message = "nope", code = -1) =>
        emit({ id, error: { code, message } });
      const reject = (reason: string, message = reason) => {
        rejected.push({ method, reason });
        fail(message, -32600);
      };
      const p = (params ?? {}) as Record<string, unknown>;
      const extra =
        PARAMS[method] &&
        Object.keys(p).filter((k) => !PARAMS[method]?.includes(k));
      if (extra?.length) return reject(`unknown params ${extra.join(",")}`);
      if (method === "initialize") {
        experimental =
          (p.capabilities as { experimentalApi?: boolean } | null)
            ?.experimentalApi === true;
        return ok({ userAgent: "fake-codex" });
      }
      if (method === "account/read")
        return ok({
          account:
            options.account === undefined
              ? {
                  type: "chatgpt",
                  email: "owner@example.com",
                  planType: "plus",
                }
              : options.account,
          requiresOpenaiAuth: true,
        });
      if (
        method === "thread/start" ||
        method === "thread/resume" ||
        method === "turn/start"
      ) {
        const own = (p.config ?? {}) as Record<string, unknown>;
        if (
          p.approvalPolicy === "untrusted" ||
          config.approval_policy === "untrusted" ||
          own.approval_policy === "untrusted"
        )
          return reject("retired approval policy", RETIRED);
        if (p.approvalPolicy !== undefined && !policyOk(p.approvalPolicy))
          return reject("unknown approval policy");
        if (
          p.sandbox !== undefined &&
          !SANDBOX_MODES.includes(String(p.sandbox))
        )
          return reject("unknown sandbox mode");
      }
      if (method === "thread/start" || method === "thread/resume") {
        if (method === "thread/resume" && !threads.has(String(p.threadId)))
          return fail();
        threadCwd = typeof p.cwd === "string" ? p.cwd : cwd;
        fullAccess = p.sandbox === "danger-full-access";
        const own = (p.config ?? {}) as Record<string, unknown>;
        hubServer = (own.mcp_servers as { hub?: typeof hubServer } | undefined)
          ?.hub;
        approvalsReviewer = p.approvalsReviewer ?? "user";
        approvalPolicy =
          p.approvalPolicy ??
          config.approval_policy ??
          (trust(threadCwd, own.projects ?? config.projects) === "untrusted"
            ? "untrusted"
            : "on-request");
        let threadId = String(p.threadId);
        if (method === "thread/start") {
          threadId = `thr-${++issued}`;
          threads.add(threadId);
        }
        return ok({
          thread: { id: threadId },
          cwd: threadCwd,
          model: p.model ?? "gpt-6.1-sol",
          modelProvider: "openai",
          approvalPolicy,
          approvalsReviewer,
          sandbox: fullAccess
            ? { type: "dangerFullAccess" }
            : profile
              ? {
                  type: "workspaceWrite",
                  writableRoots: [],
                  networkAccess: false,
                }
              : { type: "readOnly", networkAccess: false },
          ...(experimental && profileName && !fullAccess
            ? { activePermissionProfile: { id: profileName, extends: null } }
            : {}),
          ...options.report,
        });
      }
      if (method === "turn/start") {
        const items = p.input;
        if (!Array.isArray(items) || items.length === 0)
          return reject("empty input");
        for (const raw of items) {
          const item = (raw ?? {}) as Record<string, unknown>;
          if (item.type === "text" && typeof item.text !== "string")
            return reject("invalid text input");
          if (
            item.type === "image" &&
            (typeof item.url !== "string" ||
              !item.url.startsWith("data:image/"))
          )
            return reject("invalid image input");
          if (item.type !== "text" && item.type !== "image")
            return reject("unknown input type");
          turnInputs.push(item);
        }
        if (p.approvalPolicy) approvalPolicy = p.approvalPolicy;
        const turnId = `turn-${++issued}`;
        ok({ turn: { id: turnId, status: "inProgress" } });
        void play(String(p.threadId), turnId);
        return;
      }
      if (method === "turn/interrupt") {
        ok({});
        interrupt?.();
        return;
      }
      if (method === "command/exec") {
        const stderr = options.execStderr ?? "";
        const argv = (p.command ?? []) as string[];
        if (!argv.length) return reject("empty command");
        if (options.sandbox === "unavailable")
          return ok({
            exitCode: 1,
            stdout: "",
            stderr:
              options.execStderr ??
              "bwrap: setting up uid map: Permission denied",
          });
        if (
          argv.some((arg) => arg.includes("/dev/null")) &&
          profile?.["/dev"] === "deny"
        )
          return ok({
            exitCode: 2,
            stdout: "",
            stderr: "sh: 1: cannot create /dev/null: Permission denied",
          });
        if (argv[2] === ': > "$1"') {
          const target = argv[4] ?? "";
          const can =
            allowed(profile ?? {}, target, true) ||
            (options.alsoWritable ?? []).some((d) =>
              target.startsWith(`${d}/`),
            );
          if (can) writeFileSync(target, "");
          return ok({ exitCode: can ? 0 : 1, stdout: "", stderr });
        }
        if (argv[2]?.startsWith('test "$(pwd -P)" = "$1"')) {
          const cwdStr = String(p.cwd ?? "");
          return ok({
            exitCode:
              cwdStr === argv[4] &&
              allowed(profile ?? {}, join(cwdStr, "AGENTS.md"), false)
                ? 0
                : 1,
            stdout: "",
            stderr,
          });
        }
        if (argv[2] === 'cat -- "$1"')
          return ok({
            exitCode: allowed(profile ?? {}, argv[4] ?? "", false) ? 0 : 1,
            stdout: "",
            stderr,
          });
        return ok({ exitCode: 0, stdout: "", stderr });
      }
      if (method === "model/list") {
        const page = options.models?.[Number(p.cursor ?? 0)];
        return page ? ok(page) : fail();
      }
      if (method === "account/rateLimits/read")
        return options.rateLimits
          ? ok({ rateLimits: options.rateLimits })
          : fail();
      fail();
    };

    return {
      write(line) {
        const msg = JSON.parse(line) as {
          id?: number;
          method?: string;
          params?: unknown;
        };
        if (msg.method === undefined)
          return void waiting.get(msg.id ?? -1)?.(msg);
        received.push({ method: msg.method, params: msg.params });
        if (msg.id !== undefined) answer(msg.id, msg.method, msg.params);
      },
      lines: (async function* () {
        for (;;) {
          const line = out.shift();
          if (line !== undefined) yield line;
          else if (closed) return;
          else await out.wait();
        }
      })(),
      kill() {
        if (closed) return;
        closed = true;
        killed++;
        hub?.kill();
        interrupt?.();
        out.wake();
      },
    };
  };

  return {
    spawn,
    spawned,
    received,
    rejected,
    replies,
    mcpResults,
    effects,
    threads,
    turnInputs,
    sent: (method: string) =>
      received.filter((r) => r.method === method).map((r) => r.params),
    killed: () => killed,
  };
}
