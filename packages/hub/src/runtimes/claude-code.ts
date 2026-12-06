/**
 * DF-35: Claude Code as a bot brain, through the Claude Agent SDK pointed at the DF-33
 * managed `claude` binary (`docs/design/runtime-brains.md`).
 *
 * - **Approvals:** every native tool call goes to `SessionSpec.approve` from a `PreToolUse`
 *   hook, before the CLI's own permission check: that check auto-approves some reads and
 *   read-only Bash, which would skip the Hub's policy, audit and protected-path checks
 *   (INV-11/20). `canUseTool` stays as a fallback. The permission mode is `default`, never `bypassPermissions`; the
 *   sandbox is on and never auto-allows Bash; no settings file, hook or `.mcp.json` from the
 *   bot's folder is loaded, since one could allow tools past the Hub.
 * - **Rules** (OB-98): the session starts in the Hub's rules folder and loads its CLAUDE.md
 *   (an `@AGENTS.md` import) as project memory, the one project source on (`project`): that
 *   folder holds only what the Hub wrote this open, so its settings are none. Rules files
 *   above it are excluded, and no system prompt is appended.
 * - **Own login:** `CLAUDE_CONFIG_DIR` is under the Hub's data dir, so the Hub's sign-in is
 *   not the orchestration's.
 * - **Billing mode** (Sarel 2026-10-28): the child env is the `child-env.ts` allow-list,
 *   so no Anthropic credential reaches it unless API-key mode puts the vault key there. A
 *   denied account (the work account) is always refused.
 * - **Experimental** (Sarel 2026-10-28, review 347): off unless the Hub owner turns it on
 *   (DF-49, `runtime.enable`), then only for the Hub owner's own bots in either mode (a
 *   subscription is the owner's own, Anthropic policy).
 * - **No `@file` expansion:** the CLI would inline a mentioned file (its own credentials,
 *   say) before any `PreToolUse` hook, so the Hub's approvals would never see that read.
 * - **Sandbox off** (OB-105, Sarel 2026-11-28; was DF-65's Hub-wide `runtimeSandbox`): for a
 *   bot whose sandbox mode is `host` (`SessionSpec.hostAccess`), no
 *   `sandbox` block is passed, so Bash runs unsandboxed. The `PreToolUse` gate, the env
 *   scrub and the rules-folder cwd are the same in both modes.
 */
import { join } from "node:path";
import {
  createSdkMcpServer,
  type EffortLevel,
  type Options,
  type PermissionMode,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  query as sdkQuery,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import type { BotId, Risk } from "@bokybot/protocol";
import { hubChildEnv } from "../child-env.ts";
import type { Logger } from "../log.ts";
import { accountDirs, checkedAccountHome } from "./account-home.ts";
import {
  claudeDefaults,
  listedModel,
  PIN_UNCHECKED,
  pinnedBrainModel,
  poolModelCache,
} from "./cliproxy/models.ts";
import type { PoolRoute } from "./cliproxy/pool.ts";
import { HANDOFF_LEAD } from "./history.ts";
import { discoveryShapes } from "./mcp.ts";
import { ancestorRulesFiles } from "./rules.ts";
import {
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeInstall,
  RuntimeRefused,
  type RuntimeUsage,
  type SessionSpec,
  type TurnInput,
} from "./types.ts";

/** What the adapter uses of the SDK's `Query`; tests drive a fake one. */
export type ClaudeQuery = AsyncIterable<SDKMessage> &
  Pick<
    Query,
    | "interrupt"
    | "setModel"
    | "applyFlagSettings"
    | "supportedModels"
    | "accountInfo"
    | "close"
  >;
export type ClaudeQueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => ClaudeQuery;

/** `api-key` without `apiKey`: the mode was chosen but the vault holds no key. */
export type ClaudeAuthMode =
  | { mode: "subscription" }
  | { mode: "api-key"; apiKey?: string };

export interface ClaudeCodeOptions {
  accountId?: string;
  accountExists?(id: string): boolean;
  dataDir: string;
  /** The Hub's environment; only the `child-env.ts` allow-list of it reaches the CLI. */
  env: Readonly<Record<string, string | undefined>>;
  /** DF-33: the verified managed or system `claude`. */
  detect(): Promise<RuntimeInstall>;
  /** Read at each session: the owner may switch modes or rotate the key between runs. */
  auth(): ClaudeAuthMode;
  /** DF-49: the owner turned the experimental brain on. Read at each session. */
  enabled(): boolean;
  /** The bot is the Hub owner's own and shared with nobody: the only kind it may serve. */
  ownerOnly(botId: BotId): boolean;
  /** Account emails never used, whatever the mode (the work account). */
  denyAccounts?: readonly string[];
  /**
   * OB-26: where a subscription account's traffic goes. The proxy's address and key when
   * the account's login was moved into the pool; "unavailable" when it was but the proxy
   * isn't up; null (or absent) when the account still signs in on its own.
   */
  pool?(accountId: string): Promise<PoolRoute>;
  /** OB-85: tests inject the proxy's `GET /v1/models`; the Hub uses the global `fetch`. */
  poolFetch?: (url: string, init: RequestInit) => Promise<Response>;
  logger: Pick<Logger, "warn" | "addSecret">;
  query?: ClaudeQueryFn;
}

const EFFORTS: readonly EffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const effort = (level: string | undefined) => {
  if (level === undefined) return undefined;
  const found = EFFORTS.find((e) => e === level);
  if (!found) throw new Error("unsupported reasoning level");
  return found;
};
const HUB_SERVER = "hub";
const START_TIMEOUT_MS = 60_000;
/** An approval may wait for a person (`CARD_APPROVAL_TTL_MS`); a hook that times out is skipped. */
const APPROVAL_HOOK_TIMEOUT_S = 24 * 60 * 60;
/**
 * `sandbox.failIfUnavailable` and `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` arrived in 2.1.83 (an
 * older CLI may run Bash unsandboxed, with the vault key in its environment), and
 * `CLAUDE_CODE_DISABLE_FILE_MENTIONS` by 2.1.299 (an older one expands `@file`, review 347).
 */
const MIN_VERSION = [2, 1, 299];
/** What the CLI says when `failIfUnavailable` stops it: bubblewrap, socat or namespaces missing. */
const SANDBOX_DOWN = /sandbox required but unavailable/i;
/** The CLI's own words for a resume id it has no transcript for (checked on 2.1.332). */
const SESSION_LOST = /no conversation found with session id/i;

const SANDBOX_REFUSED =
  "Claude Code's Bash sandbox can't start on this Hub, so it is refused: it never runs commands unsandboxed";
export const claudeSupported = (version: string | undefined) => {
  const parts = /^(\d+)\.(\d+)\.(\d+)/
    .exec(version ?? "")
    ?.slice(1)
    .map(Number);
  if (!parts) return false;
  for (let i = 0; i < 3; i++) {
    const delta = (parts[i] ?? 0) - (MIN_VERSION[i] ?? 0);
    if (delta) return delta > 0;
  }
  return true;
};
const READS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead"]);
const WRITES = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const riskOf = (name: string): Risk =>
  READS.has(name) ? "read" : WRITES.has(name) ? "write" : "exec";

/** The prompt stream of a streaming-input session: the live setters need one. */
function inbox() {
  const items: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  return {
    push(text: string, images?: TurnInput["images"]) {
      // OB-47: an image is an Anthropic image block beside the text, never a base64 string in
      // the words. Only the four raster types are sent; anything else is a note, not an image.
      const usable = (images ?? []).filter((image) =>
        ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
          image.mediaType,
        ),
      );
      const content =
        usable.length === 0
          ? text
          : [
              ...(text === "" ? [] : [{ type: "text" as const, text }]),
              ...usable.map((image) => ({
                type: "image" as const,
                source: {
                  type: "base64" as const,
                  media_type: image.mediaType as
                    | "image/png"
                    | "image/jpeg"
                    | "image/webp"
                    | "image/gif",
                  data: Buffer.from(image.bytes).toString("base64"),
                },
              })),
            ];
      items.push({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
      });
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = items.shift();
        if (next) {
          yield next;
          continue;
        }
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    },
  };
}

type Block = {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  tool_use_id?: unknown;
  content?: unknown;
  is_error?: unknown;
  text?: unknown;
};
const blocks = (content: unknown): Block[] =>
  Array.isArray(content) ? (content as Block[]) : [];
const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : blocks(content)
        .map((b) => (typeof b.text === "string" ? b.text : ""))
        .join("\n");
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The Hub's own sign-in lives in `home`, never the user's `~/.claude` (DF-47 scans it too). */
export function claudeDirs(dataDir: string) {
  return {
    home: join(dataDir, "runtimes", "claude-code", "home"),
    // Not the config dir: the env scrub's bwrap makes that read-only, and then can't create
    // its mount points under HOME, so every Bash call would fail.
    shellHome: join(dataDir, "runtimes", "claude-code", "shell"),
  };
}

export function claudeCodeRuntime(options: ClaudeCodeOptions): RuntimeAdapter {
  const query = options.query ?? sdkQuery;
  const { home, shellHome } = accountDirs(
    options.dataDir,
    "claude-code",
    options.accountId,
  );
  const denied = new Set(options.denyAccounts?.map((a) => a.toLowerCase()));
  const windows = new Map<string, RuntimeUsage["windows"][number]>();
  /** OB-85: the pool's model list per account, read once for this adapter's life. */
  const poolModels = poolModelCache({
    ...(options.poolFetch ? { fetch: options.poolFetch } : {}),
  });

  /**
   * OB-85: the environment that keeps a pinned brain on its own account. Claude Code picks
   * its default and its background model itself, so every family alias it may reach for is
   * set to the newest model this credential lists. When that list can't be read, or this
   * credential lists nothing (disabled or gone from the proxy), the session is refused:
   * never run unpinned, even with one account left, because the one left may be another
   * account, and one added later would drift an unpinned session (Sol's review of #510).
   */
  async function pinnedEnv(route: {
    url: string;
    accessKey: string;
    prefix: string;
  }): Promise<Record<string, string>> {
    const chosen = claudeDefaults((await poolModels(route)) ?? []);
    if (!chosen) throw new RuntimeRefused(PIN_UNCHECKED);
    const at = (model: string) => `${route.prefix}/${model}`;
    return {
      ANTHROPIC_DEFAULT_MODEL: at(chosen.model),
      ANTHROPIC_DEFAULT_OPUS_MODEL: at(chosen.opus),
      ANTHROPIC_DEFAULT_SONNET_MODEL: at(chosen.sonnet),
      ANTHROPIC_DEFAULT_HAIKU_MODEL: at(chosen.haiku),
      ANTHROPIC_SMALL_FAST_MODEL: at(chosen.haiku),
      ...(chosen.fable
        ? { ANTHROPIC_DEFAULT_FABLE_MODEL: at(chosen.fable) }
        : {}),
    };
  }

  /** OB-85: a model from the brain or a live change, on this account and no other. */
  function sendable(pin: string | null, model: string): string {
    try {
      return pinnedBrainModel(pin, model);
    } catch {
      throw new RuntimeRefused("this model name can't be used");
    }
  }

  async function base(
    auth: ClaudeAuthMode,
  ): Promise<{ options: Options; pin: string | null }> {
    const install = await options.detect();
    if (install.status === "missing" || !install.path)
      throw new RuntimeRefused("Claude Code is not installed");
    if (!claudeSupported(install.version))
      throw new RuntimeRefused(
        `this Claude Code version is too old: ${MIN_VERSION.join(".")} or newer is required; update it in Settings > Runtimes`,
      );
    if (auth.mode === "api-key" && !auth.apiKey)
      throw new RuntimeRefused(
        "API-key mode has no Anthropic key in the vault",
      );
    // API-key mode never goes through the pool: the key is billed on its own.
    const route =
      auth.mode === "subscription"
        ? ((await options.pool?.(options.accountId ?? "default")) ?? null)
        : null;
    if (route === "unavailable")
      throw new RuntimeRefused(
        "This account's subscription is in the Hub's pool, which isn't running yet; try again in a moment",
      );
    const pin = route ? route.prefix : null;
    // OB-85: a brain whose account is pooled names that account for every model it uses,
    // including the ones the CLI picks on its own.
    const pinned = route?.prefix
      ? await pinnedEnv({
          url: route.url,
          accessKey: route.accessKey,
          prefix: route.prefix,
        })
      : {};
    return {
      pin,
      options: {
        pathToClaudeCodeExecutable: install.path,
        env: {
          ...hubChildEnv(options.env),
          HOME: shellHome,
          CLAUDE_CONFIG_DIR: home,
          // DF-33 owns updates; the CLI's own updater never runs.
          DISABLE_AUTOUPDATER: "1",
          // INV-07/24: Bash and hook children never inherit the API key (or any credential).
          CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
          // Review 347: `@path` in a prompt is never read in, past the Hub's approvals.
          CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
          ...(auth.mode === "api-key" && auth.apiKey
            ? { ANTHROPIC_API_KEY: auth.apiKey }
            : {}),
          // OB-26: the pool. CLAUDE_CODE_SUBPROCESS_ENV_SCRUB above keeps the key out of
          // Bash and hook children.
          ...(route
            ? {
                ANTHROPIC_BASE_URL: route.url,
                ANTHROPIC_AUTH_TOKEN: route.accessKey,
              }
            : {}),
          ...pinned,
        },
        // The same, from the SDK: each prompt is delivered as written (no `@`, no `/` commands).
        verbatimPrompts: true,
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: "default" as PermissionMode,
        stderr: (text) =>
          options.logger.warn("claude code wrote to stderr", {
            text: text.slice(0, 2000),
          }),
      },
    };
  }

  /** A session with no turn, for the CLI's catalog and account. */
  async function probe<T>(read: (q: ClaudeQuery) => Promise<T>) {
    if (options.accountId && options.accountId !== "default")
      await checkedAccountHome(
        options.dataDir,
        "claude-code",
        options.accountId,
      );
    const prompt = inbox();
    const { options: shared } = await base(options.auth());
    const q = query({
      prompt,
      options: { ...shared, cwd: home },
    });
    try {
      return await read(q);
    } finally {
      prompt.end();
      q.close();
    }
  }

  return {
    id: "claude-code",
    detect: () => options.detect(),
    async authStatus() {
      try {
        const account = await probe((q) => q.accountInfo());
        return account.email
          ? { status: "signed-in", account: account.email }
          : { status: "unknown" };
      } catch {
        return { status: "unknown" };
      }
    },
    async *signIn() {
      yield { kind: "error", message: "sign in from Settings > Runtimes" };
    },
    models: (accountId = options.accountId ?? "default") =>
      accountId !== (options.accountId ?? "default")
        ? claudeCodeRuntime({
            ...options,
            accountId,
            auth: () => ({ mode: "subscription" }),
          }).models()
        : probe(async (q) => {
            // OB-85: a pooled account's list may arrive prefixed; the picker shows the plain
            // name a person knows, and the Hub adds the account's own prefix when it sends it.
            const seen = new Set<string>();
            return (await q.supportedModels()).flatMap((m) => {
              const id = listedModel(m.value);
              if (!id || seen.has(id)) return [];
              seen.add(id);
              return [
                {
                  id,
                  label: m.displayName,
                  reasoning: m.supportedEffortLevels ?? [],
                },
              ];
            });
          }),
    usage: async () =>
      windows.size ? { windows: [...windows.values()] } : null,

    async openSession(spec: SessionSpec) {
      const accountId = spec.accountId ?? "default";
      accountDirs(options.dataDir, "claude-code", accountId);
      if (
        (options.accountExists && !options.accountExists(accountId)) ||
        (accountId !== "default" && !options.accountExists)
      )
        throw new RuntimeRefused(
          "This account is not ready: account not found",
        );
      if (accountId !== "default") {
        try {
          await checkedAccountHome(options.dataDir, "claude-code", accountId);
        } catch {
          throw new RuntimeRefused(
            "This account is not ready: account home unavailable",
          );
        }
      }
      if (accountId !== (options.accountId ?? "default"))
        return claudeCodeRuntime({
          ...options,
          accountId,
          auth: () => ({ mode: "subscription" }),
        }).openSession(spec);

      if (!options.enabled())
        throw new RuntimeRefused(
          "Claude Code is an experimental brain and is off on this Hub; the Hub admin can turn it on",
        );
      if (!options.ownerOnly(spec.botId))
        throw new RuntimeRefused(
          "Claude Code is experimental and serves only the Hub owner's own bots, not one owned by or shared with another user",
        );
      const auth = options.auth();
      const level = effort(spec.reasoning);
      const sandboxed = spec.hostAccess !== true;
      if (!sandboxed)
        options.logger.warn(
          "the bot runs on the host, so its sandbox is off: claude-code runs Bash unsandboxed",
          { runtimeId: "claude-code", botId: spec.botId },
        );
      const release =
        auth.mode === "api-key" && auth.apiKey
          ? options.logger.addSecret(auth.apiKey)
          : undefined;
      /** Tool calls the Hub refused, so their results read `denied`. */
      const refused = new Set<string>();
      /** The CLI said its sandbox can't start, and so stopped rather than run Bash bare. */
      let sandboxDown = false;
      // HA-01: the bot's approvals at open pick the CLI's own permission mode; the hook and
      // `canUseTool` re-read them per call, so a stricter setting takes effect mid-session.
      const approvals = spec.approvals?.() ?? "hub";
      const permissionMode: PermissionMode =
        approvals === "auto"
          ? "auto"
          : approvals === "yolo"
            ? "bypassPermissions"
            : "default";
      /** The mode the CLI reports it started in (`auto` may be unavailable: then `default`). */
      let nativeMode: string | undefined;
      const currentMode = () => spec.approvals?.() ?? "hub";
      const gate = async (
        name: string,
        input: unknown,
        toolUseID: string,
        ask?: "person" | "hub",
      ) => {
        const decision = await spec
          .approve({
            tool: name,
            args: record(input),
            risk: riskOf(name),
            ...(ask ? { ask } : {}),
          })
          .catch(() => "deny" as const);
        if (decision === "allow") return true;
        refused.add(toolUseID);
        return false;
      };
      /** OB-85: the account's pin, once the route is known, for every later model change. */
      let sessionPin: string | null = null;
      /** The CLI could not find the session to resume (OB-98: a new cwd is a new project). */
      let lost = false;
      const start = async (resume: string | undefined) => {
        const prompt = inbox();
        let q: ClaudeQuery;
        try {
          const tools = spec.mcp.listTools().flatMap((t) => {
            const name = t.name as keyof typeof discoveryShapes;
            const shape = discoveryShapes[name];
            return shape
              ? [
                  tool(name, t.description, shape, async (args) => ({
                    ...(await spec.mcp.callTool(name, args)),
                  })),
                ]
              : [];
          });
          const { options: shared, pin } = await base(auth);
          sessionPin = pin;
          q = query({
            prompt,
            options: {
              ...shared,
              stderr: (text) => {
                if (sandboxed && SANDBOX_DOWN.test(text)) sandboxDown = true;
                if (resume && SESSION_LOST.test(text)) lost = true;
                shared.stderr?.(text);
              },
              cwd: spec.cwd,
              permissionMode,
              ...(permissionMode === "bypassPermissions"
                ? { allowDangerouslySkipPermissions: true }
                : {}),
              additionalDirectories: spec.sandbox.writableRoots,
              // OB-98: the rules come from the cwd's CLAUDE.md, loaded as project memory.
              systemPrompt: { type: "preset", preset: "claude_code" },
              settingSources: ["project"],
              settings: { claudeMdExcludes: ancestorRulesFiles(spec.cwd) },
              mcpServers: {
                [HUB_SERVER]: createSdkMcpServer({ name: HUB_SERVER, tools }),
              },
              // The Hub tool path asks for its own approvals (DF-34), so only it skips this one.
              allowedTools: tools.map((t) => `mcp__${HUB_SERVER}__${t.name}`),
              ...(sandboxed
                ? {
                    sandbox: {
                      enabled: true,
                      failIfUnavailable: true,
                      autoAllowBashIfSandboxed: false,
                      allowUnsandboxedCommands: false,
                      filesystem: {
                        allowWrite: spec.sandbox.writableRoots,
                        denyRead: spec.sandbox.deny,
                        denyWrite: spec.sandbox.denyWrite ?? spec.sandbox.deny,
                        ...(spec.sandbox.allowRead
                          ? { allowRead: spec.sandbox.allowRead }
                          : {}),
                      },
                    },
                  }
                : {}),
              includePartialMessages: true,
              ...(resume ? { resume } : {}),
              ...(spec.model
                ? { model: sendable(sessionPin, spec.model) }
                : {}),
              ...(level ? { effort: level } : {}),
              hooks: {
                PreToolUse: [
                  {
                    timeout: APPROVAL_HOOK_TIMEOUT_S,
                    hooks: [
                      async (event) => {
                        if (event.hook_event_name !== "PreToolUse") return {};
                        // The Hub tool path asks for its own approvals (DF-34).
                        if (event.tool_name.startsWith(`mcp__${HUB_SERVER}__`))
                          return {};
                        const now = currentMode();
                        // HA-01: in Claude's native Auto (or Yolo `bypassPermissions`), the
                        // Hub checks only the sandbox here and leaves the rest to Claude.
                        if (
                          (now === "auto" && nativeMode === "auto") ||
                          (now === "yolo" && nativeMode === "bypassPermissions")
                        ) {
                          const inSandbox = await gate(
                            event.tool_name,
                            event.tool_input,
                            event.tool_use_id,
                          );
                          return inSandbox
                            ? {}
                            : {
                                hookSpecificOutput: {
                                  hookEventName: "PreToolUse",
                                  permissionDecision: "deny",
                                  permissionDecisionReason:
                                    "outside the bot's sandbox",
                                },
                              };
                        }
                        // In `hub` (Cautious), runner.ts enforces BokyBot approvals. In `auto`
                        // without native Auto (or `yolo` fallback), `ask` is omitted so
                        // runner.ts checks only the sandbox and approves without a second layer.
                        const ok = await gate(
                          event.tool_name,
                          event.tool_input,
                          event.tool_use_id,
                        );
                        return {
                          hookSpecificOutput: {
                            hookEventName: "PreToolUse",
                            permissionDecision: ok ? "allow" : "deny",
                            permissionDecisionReason: ok
                              ? now === "hub"
                                ? "approved by the Hub"
                                : "approved within bot access"
                              : now === "hub"
                                ? "denied by the Hub"
                                : "outside the bot's sandbox",
                          },
                        };
                      },
                    ],
                  },
                ],
              },
              // HA-01: when Claude's native Auto escalates via `canUseTool`, ask a person.
              // Otherwise runner.ts applies Cautious (`hub`) or allows within sandbox (`auto`/`yolo`).
              canUseTool: async (name, input, { toolUseID }) =>
                (await gate(
                  name,
                  input,
                  toolUseID,
                  currentMode() === "auto" && nativeMode === "auto"
                    ? "person"
                    : undefined,
                ))
                  ? { behavior: "allow", updatedInput: input }
                  : { behavior: "deny", message: "denied by the Hub" },
            },
          });
        } catch (e) {
          release?.();
          throw e;
        }
        // Bounded: the loop can't cancel a session that is still opening.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const account = await Promise.race([
          q.accountInfo().catch((e: unknown) => {
            // The SDK's error carries the CLI's own result text: matched, never shown.
            if (resume && SESSION_LOST.test(String(e))) lost = true;
            return null;
          }),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), START_TIMEOUT_MS);
          }),
        ]).finally(() => clearTimeout(timer));
        return { q, prompt, account };
      };
      let opened = await start(spec.resumeId);
      // OB-98: a session from before the rules folder (or one the CLI lost) can't be
      // resumed; a new one starts, and the conversation so far goes with its first turn.
      const resumed = !!spec.resumeId && !(!opened.account && lost);
      if (!opened.account && lost) {
        opened.prompt.end();
        opened.q.close();
        options.logger.warn(
          "a claude code session could not be resumed; starting a new one",
          { runtimeId: "claude-code", botId: spec.botId },
        );
        opened = await start(undefined);
      }
      const { q, prompt, account } = opened;
      const email = account?.email?.toLowerCase();
      if (!account || (email && denied.has(email))) {
        prompt.end();
        q.close();
        release?.();
        throw new RuntimeRefused(
          account
            ? "this Claude account is refused on this Hub"
            : sandboxDown
              ? SANDBOX_REFUSED
              : "Claude Code did not start",
        );
      }

      const messages = q[Symbol.asyncIterator]();
      let resumeId = resumed ? spec.resumeId : undefined;
      /** DF-39: a new session's first turn carries the conversation so far, as data. */
      let handoff = !resumed && spec.handoff ? spec.handoff : "";
      return {
        get resumeId() {
          return resumeId;
        },
        async *turn(input, signal): AsyncGenerator<RuntimeEvent> {
          const interrupt = () => void q.interrupt().catch(() => {});
          signal.addEventListener("abort", interrupt, { once: true });
          prompt.push(
            handoff
              ? `${HANDOFF_LEAD}\n\n<earlier-conversation>\n${handoff}\n</earlier-conversation>\n\n${input.text}`
              : input.text,
            input.images,
          );
          handoff = "";
          try {
            for (;;) {
              if (signal.aborted) return;
              const next = await messages.next();
              if (next.done) {
                yield {
                  type: "error",
                  message: sandboxDown ? SANDBOX_REFUSED : "Claude Code exited",
                };
                return;
              }
              const m = next.value;
              if ("session_id" in m && typeof m.session_id === "string")
                resumeId = m.session_id;
              if (m.type === "system" && m.subtype === "init")
                nativeMode = m.permissionMode;
              if (m.type === "stream_event") {
                if (m.parent_tool_use_id !== null) continue;
                const event = m.event;
                if (event.type !== "content_block_delta") continue;
                if (event.delta.type === "text_delta")
                  yield { type: "text", text: event.delta.text };
                else if (event.delta.type === "thinking_delta")
                  yield { type: "reasoning", text: event.delta.thinking };
              } else if (m.type === "assistant") {
                for (const b of blocks(m.message.content))
                  if (
                    b.type === "tool_use" &&
                    typeof b.id === "string" &&
                    typeof b.name === "string"
                  )
                    yield {
                      type: "tool_call",
                      id: b.id,
                      tool: b.name,
                      args: record(b.input),
                      risk: riskOf(b.name),
                    };
              } else if (m.type === "user") {
                for (const b of blocks(m.message.content))
                  if (
                    b.type === "tool_result" &&
                    typeof b.tool_use_id === "string"
                  )
                    yield {
                      type: "tool_result",
                      id: b.tool_use_id,
                      status: refused.has(b.tool_use_id)
                        ? "denied"
                        : b.is_error === true
                          ? "error"
                          : "ok",
                      output: textOf(b.content),
                    };
              } else if (m.type === "rate_limit_event") {
                const info = m.rate_limit_info;
                const window = info.rateLimitType ?? "unknown";
                const usedPercent =
                  info.utilization === undefined
                    ? undefined
                    : Math.round(info.utilization * 100);
                const resetsAt =
                  info.resetsAt === undefined
                    ? undefined
                    : info.resetsAt * 1000;
                const status =
                  info.status === "allowed_warning" ? "warning" : info.status;
                windows.set(window, {
                  name: window,
                  usedPercent: usedPercent ?? (status === "rejected" ? 100 : 0),
                  ...(resetsAt === undefined ? {} : { resetsAt }),
                });
                yield {
                  type: "rate_limit",
                  window,
                  status,
                  ...(usedPercent === undefined ? {} : { usedPercent }),
                  ...(resetsAt === undefined ? {} : { resetsAt }),
                };
              } else if (m.type === "result") {
                yield {
                  type: "usage",
                  inputTokens: m.usage.input_tokens,
                  outputTokens: m.usage.output_tokens,
                  ...(m.usage.cache_read_input_tokens
                    ? { cachedInputTokens: m.usage.cache_read_input_tokens }
                    : {}),
                };
                const failure =
                  m.subtype === "success"
                    ? m.result
                    : m.errors.join("; ") || m.subtype;
                yield m.subtype === "success" && !m.is_error
                  ? { type: "done" }
                  : {
                      type: "error",
                      message:
                        sandboxDown || (sandboxed && SANDBOX_DOWN.test(failure))
                          ? SANDBOX_REFUSED
                          : failure,
                    };
                return;
              }
            }
          } finally {
            signal.removeEventListener("abort", interrupt);
          }
        },
        async setModel(model, reasoning) {
          const level = effort(reasoning);
          // OB-85: a live model change goes through the same pin as the session's own model.
          await q.setModel(sendable(sessionPin, model));
          if (level) await q.applyFlagSettings({ effortLevel: level });
        },
        async close() {
          prompt.end();
          q.close();
          release?.();
        },
      };
    },
  };
}
