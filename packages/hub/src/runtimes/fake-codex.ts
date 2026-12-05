import { writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { CodexSpawn } from "./codex.ts";

/**
 * One scripted step of a fake Codex turn: a notification, a request Codex asks the Hub
 * (its reply is recorded), or `hang` until `turn/interrupt`. `threadId` and `turnId` are
 * filled into every step's params. `native` is a command the model runs itself: the fake
 * applies the session's real approval policy and sandbox to it, as Codex would.
 *
 * A native step may ask for more than the profile, as the model can (DF-44 2):
 * `escalate` is `sandbox_permissions: "require_escalated"`, `additionalPermissions` is
 * `with_additional_permissions`, `network` a blocked host. Codex grants them once accepted.
 *
 * `mcp` (DF-64) calls a tool of the thread's `mcp_servers.hub` as Codex does: it spawns that
 * server's command with only its configured env and speaks MCP JSON lines to it. As Codex
 * 0.163 does, it first sends `mcpServer/elicitation/request` (an `mcp_tool_call` approval)
 * unless the server's `default_tools_approval_mode` is `approve`; anything but an accept
 * fails the call with "user rejected MCP tool call" and the server is never reached.
 */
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

/** DF-64: one MCP stdio server, as Codex runs one: its own process, env from the config. */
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
// Codex's own exec policy runs a few read-only commands without asking.
const knownSafe = (command: string) => /^(cat|ls|head|wc) /.test(command);

/**
 * The pinned app-server's request shapes (`codex app-server generate-json-schema`, 0.164.0):
 * a parameter outside these is a protocol error, as is a retired or unknown value.
 */
const PARAMS: Record<string, readonly string[]> = {
  initialize: ["clientInfo", "capabilities"],
  "thread/start": [
    "approvalPolicy",
    "approvalsReviewer",
    "baseInstructions",
    "config",
    "cwd",
    "developerInstructions",
    "ephemeral",
    "model",
    "modelProvider",
    "personality",
    "sandbox",
    "serviceName",
    "serviceTier",
    "sessionStartSource",
    "threadSource",
  ],
  "thread/resume": [
    "approvalPolicy",
    "approvalsReviewer",
    "baseInstructions",
    "config",
    "cwd",
    "developerInstructions",
    "excludeTurns",
    "model",
    "modelProvider",
    "personality",
    "sandbox",
    "serviceTier",
    "threadId",
  ],
  "turn/start": [
    "approvalPolicy",
    "approvalsReviewer",
    "clientUserMessageId",
    "cwd",
    "disabledPluginIds",
    "effort",
    "input",
    "model",
    "outputSchema",
    "parentTurnId",
    "personality",
    "rootTurnId",
    "sandboxPolicy",
    "serviceTier",
    "serviceTierForTurn",
    "summary",
    "threadId",
    "toolOutput",
    "turnTrigger",
  ],
  "turn/interrupt": ["threadId", "turnId"],
  "command/exec": [
    "command",
    "cwd",
    "disableOutputCap",
    "disableTimeout",
    "env",
    "outputBytesCap",
    "permissionProfile",
    "processId",
    "sandboxPolicy",
    "size",
    "streamStdin",
    "streamStdoutStderr",
    "timeoutMs",
    "tty",
  ],
  "account/read": ["refreshToken"],
  "account/rateLimits/read": [],
  "model/list": ["cursor", "limit", "includeHidden"],
};
const RETIRED =
  'failed to load configuration: approval_policy = "untrusted" is no longer supported; remove this setting';
/** `AskForApproval` without the retired `untrusted`, as 0.164 accepts it. */
const policyOk = (value: unknown) =>
  value === "on-request" ||
  value === "never" ||
  (typeof value === "object" &&
    value !== null &&
    "granular" in value &&
    Object.keys(value).length === 1);
const SANDBOX_MODES = ["read-only", "workspace-write", "danger-full-access"];
const DECISIONS = new Set(["accept", "acceptForSession", "decline", "cancel"]);
const decisionOk = (method: string, reply: unknown) => {
  const d = (reply as { result?: { decision?: unknown } }).result?.decision;
  if (typeof d === "string") return DECISIONS.has(d);
  // The object decisions exist only for commands.
  return (
    method === "item/commandExecution/requestApproval" &&
    typeof d === "object" &&
    d !== null &&
    ("acceptWithExecpolicyAmendment" in d || "applyNetworkPolicyAmendment" in d)
  );
};

/** `-c key=value` overrides into one config object, values parsed as TOML. */
function parseOverrides(argv: string[]) {
  const config: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "-c") continue;
    const pair = argv[++i] ?? "";
    const eq = pair.indexOf("=");
    const value = Bun.TOML.parse(`v = ${pair.slice(eq + 1)}`) as {
      v: unknown;
    };
    config[pair.slice(0, eq)] = value.v;
  }
  return config;
}

/**
 * DF-36: a `codex app-server` for tests only, speaking its JSON-RPC lines in process.
 * Threads outlive a child, as Codex's own `CODEX_HOME` keeps them, so a second adapter
 * (a Hub restart) can resume one.
 *
 * Its policy follows codex-rs 0.164: no explicit policy plus an untrusted project is
 * `untrusted` (ask before every command and edit), otherwise `on-request` (run inside the
 * sandbox unasked). The profile's deepest entry wins, ties to `deny`; nothing listed is no
 * access. An approved escalation runs unsandboxed when the profile has no denied read,
 * else with root write minus the denies, unless `/` itself is denied; under `untrusted` a
 * sandbox denial after an approval retries unsandboxed unasked when no read is denied.
 */
export function fakeCodex(
  options: {
    account?: { type: string; email?: string } | null;
    turns?: FakeCodexStep[][];
    models?: { data: unknown[]; nextCursor: string | null }[];
    rateLimits?: unknown;
    /** `unavailable`: the sandbox can't start; `unconfined`: commands run bare; `readable`:
     * writes are confined but every read is let through. */
    sandbox?: "ok" | "unavailable" | "unconfined" | "readable";
    execStderr?: string;
    /**
     * OB-98: folders a command can write whatever the profile says, to model a Codex that
     * made its cwd writable on its own (the Hub's probe must then refuse the session).
     */
    alsoWritable?: string[];
    /** What `thread/start` reports, to model a Codex that ignored the Hub's settings. */
    report?: Record<string, unknown>;
    /**
     * HA-01: what Codex's own `auto_review` reviewer answers an escalation (default: it
     * approves). With that reviewer the client is never asked.
     */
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
  /** OB-47: every `turn/start` input item, flat, so a test can assert what reached Codex. */
  const turnInputs: Record<string, unknown>[] = [];
  /** Protocol violations the real app-server would have refused. */
  const rejected: { method: string; reason: string }[] = [];
  /** What `native` steps actually did to the filesystem or network. */
  const effects: string[] = [];
  const replies: { method: string; reply: unknown }[] = [];
  /** What each `mcp` step got back, as the MCP server returned it. */
  const mcpResults: unknown[] = [];
  let killed = 0;
  let issued = 0;
  const spawn: CodexSpawn = (argv, { env, cwd }) => {
    const config = parseOverrides(argv);
    spawned.push({ argv, env, cwd, config });
    const out: string[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    let nextId = 1000;
    let experimental = false;
    const waiting = new Map<number, (reply: unknown) => void>();
    let interrupt: (() => void) | undefined;
    let approvalPolicy: unknown = "on-request";
    let approvalsReviewer: unknown = "user";
    /** DF-65: the thread's `sandbox` param; `danger-full-access` runs commands bare. */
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
      if (closed) return;
      out.push(JSON.stringify(message));
      wake?.();
    };
    /** A `:minimal` entry stands for the system paths, so it never matches a test path. */
    const entries = (fs: Record<string, string>) =>
      Object.entries(fs).filter(([p]) => !p.startsWith(":"));
    const resolveAccess = (fs: Record<string, string>, path: string) => {
      const order = { read: 0, write: 1, deny: 2 } as Record<string, number>;
      const hits = entries(fs)
        .filter(([p]) => within(path, p))
        .sort(
          ([a, x], [b, y]) =>
            b.length - a.length || (order[y] ?? 0) - (order[x] ?? 0),
        );
      const found = hits[0]?.[1] ?? "deny";
      // OB-98 (Sol, #565, seen on codex 0.171): an explicit deny above a path (other than
      // `/`'s) masks a deeper `read`, so a rules folder under the denied data dir reads as
      // denied unless nothing above it is denied by name.
      if (
        found === "read" &&
        hits.some(([p, a]) => a === "deny" && p !== "/" && p !== hits[0]?.[0])
      )
        return "deny";
      return found;
    };
    const deniesRead = (fs: Record<string, string>) =>
      entries(fs).some(([, a]) => a === "deny");
    /** Mode `none` is unsandboxed; otherwise the filesystem map in force. */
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
    /** `for_approved_command`: root write keeping the denies, unless `/` is denied. */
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
        emit({
          id,
          method: "item/commandExecution/requestApproval",
          params,
        });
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
          emit({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "interrupted" } },
          });
          return;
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
          const reply = hub
            ? await hub.call("tool_call", {
                name: step.mcp.name,
                args: step.mcp.args,
              })
            : { error: "no hub mcp server" };
          mcpResults.push(reply);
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
          const reply = await new Promise<unknown>((resolve) => {
            waiting.set(id, resolve);
            emit({ id, method: step.request, params });
          });
          replies.push({ method: step.request, reply });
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
      // `on-request` runs anything the sandbox allows without asking; `untrusted` asks.
      const mustAsk =
        approvalPolicy === "untrusted"
          ? !knownSafe(step.command) || wantsMore
          : wantsMore;
      let approved = false;
      const request = {
        threadId,
        turnId,
        itemId: step.id,
        startedAtMs: 0,
        kind: "command",
        command: step.command,
        cwd: threadCwd,
        ...(step.justification ? { reason: step.justification } : {}),
        // Experimental: sent only to a client that opted in, granted either way.
        ...(step.additionalPermissions && experimental
          ? {
              additionalPermissions: {
                fileSystem: { write: step.additionalPermissions.write },
              },
            }
          : {}),
      };
      if (mustAsk) {
        // HA-01: `never` asks nobody (the call just fails); `auto_review` asks Codex's own
        // reviewer, never the client.
        approved =
          approvalPolicy === "never"
            ? false
            : approvalsReviewer === "auto_review"
              ? (options.autoReview ?? true)
              : await ask(request);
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
        // A blocked host asks, with its context, before the retry.
        const ok = await ask({
          ...request,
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
      // Codex retries a sandbox denial outside the sandbox, unasked once approved, when
      // no read is denied (orchestrator.rs, `should_bypass_approval`).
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
    /** Codex's project trust: the deepest configured project over `path`. */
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
      const known = PARAMS[method];
      const extra = known && Object.keys(p).filter((k) => !known.includes(k));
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
          // As codex 0.163 reports it (DF-65): full access, and no active profile.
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
        // OB-47: the pinned protocol's `UserInput` is a tagged union. A text item carries
        // `text`; an image carries a URL, which the Hub sends inline as a `data:` URL. A
        // `localImage` (a path the Hub wrote) is refused outright: the Hub never hands Codex
        // a file for an attachment (Sol's OB-47 fix round).
        const items = p.input;
        if (!Array.isArray(items) || items.length === 0)
          return reject("empty input");
        for (const raw of items) {
          const item = (raw ?? {}) as Record<string, unknown>;
          if (item.type === "text") {
            if (typeof item.text !== "string")
              return reject("invalid text input");
          } else if (item.type === "image") {
            if (
              typeof item.url !== "string" ||
              !item.url.startsWith("data:image/")
            )
              return reject("invalid image input");
          } else return reject("unknown input type");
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
        // OB-105: the real sandbox mounts its own `/dev` unless the profile names one; a
        // `/dev` deny takes `/dev/null` away, so any command writing to it fails.
        if (
          argv.some((arg) => arg.includes("/dev/null")) &&
          profile?.["/dev"] === "deny"
        )
          return ok({
            exitCode: 2,
            stdout: "",
            stderr: "sh: 1: cannot create /dev/null: Permission denied",
          });
        // The Hub's probes: `exit 0`, `: > "$1"` and `cat -- "$1"` with the path last.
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
        // OB-98: the rules-read probe runs in the cwd and reads its AGENTS.md.
        if (argv[2]?.startsWith('test "$(pwd -P)" = "$1"')) {
          const cwd = String(p.cwd ?? "");
          const can =
            cwd === argv[4] &&
            allowed(profile ?? {}, join(cwd, "AGENTS.md"), false);
          return ok({ exitCode: can ? 0 : 1, stdout: "", stderr });
        }
        if (argv[2] === 'cat -- "$1"') {
          const can = allowed(profile ?? {}, argv[4] ?? "", false);
          return ok({ exitCode: can ? 0 : 1, stdout: "", stderr });
        }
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
        const message = JSON.parse(line) as {
          id?: number;
          method?: string;
          params?: unknown;
        };
        if (message.method === undefined) {
          waiting.get(message.id ?? -1)?.(message);
          return;
        }
        received.push({ method: message.method, params: message.params });
        if (message.id !== undefined)
          answer(message.id, message.method, message.params);
      },
      lines: (async function* () {
        for (;;) {
          const line = out.shift();
          if (line !== undefined) {
            yield line;
            continue;
          }
          if (closed) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      })(),
      kill() {
        if (closed) return;
        closed = true;
        killed++;
        hub?.kill();
        interrupt?.();
        wake?.();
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
