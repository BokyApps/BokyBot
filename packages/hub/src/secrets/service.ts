/**
 * Secret entry in chat (H-61, P-08, SV-04, OB-92, OB-95): `secret_request`, `secret_save`,
 * `secret.*` RPC handlers, and destination-bound `reveal`/`boundUse`.
 *
 * Values go straight into the vault (or ephemeral run-scoped memory for OB-95 sudo / one-shot
 * OB-92 terminal entry) and never enter LLM context, trace steps, events, or logs (INV-07).
 * Run-scoped `allowedDevices` is enforced on every device-targeting use (INV-12 / INV-16).
 */
import { shellTool, terminalSendTool } from "@bokybot/node/tools";
import {
  type Bot,
  type BotId,
  type ClientToHub,
  type ConversationId,
  DeviceId,
  defineTool,
  ErrorCode,
  LIMITS,
  MAX_TERMINAL_COMMAND_CHARS,
  MAX_TERMINAL_SECRET_CHARS,
  newId,
  presetHost,
  RpcError,
  type RunId,
  type SafetyPreset,
  type SandboxMode,
  type SecretDelivery,
  SecretHandle,
  SecretRequest,
  type SecretRequestId,
  type SecretRequestStatus,
  type SecretUse,
  type SudoProcess,
  type TrustSource,
  type UserId,
  type VaultItemFields,
  VaultRequestForm,
  type VaultTypedItemType,
  vaultService,
} from "@bokybot/protocol";
import { z } from "zod";
import type { CallToAuthorize } from "../agent/runs/types.ts";
import { resolveSandboxMode } from "../agent/sandbox.ts";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { DeviceDirectory } from "../nodes/index.ts";
import type { TerminalSessions } from "../nodes/terminal-sessions.ts";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/index.ts";
import { type HubTool, type HubToolResult, toolError } from "../tools/types.ts";
import { VaultError } from "../vault/errors.ts";
import type { Vault } from "../vault/vault.ts";
import { createVaultAdd, type VaultAdd } from "../vault-items/service.ts";
import { canonicalHost } from "./exec-helpers.ts";
import { secretsRepo } from "./repo.ts";
import {
  SECRET_STORE_TOOL,
  type SecretStore,
  type StoreBackend,
} from "./store.ts";
import { createRunSudoStore } from "./sudo-store.ts";

export const SECRET_REQUEST_TTL_MS = 10 * 60_000;
export const MAX_SECRET_REQUESTS_PER_RUN = 3;
export const USER_SECRET_KIND = "user_secret";

export interface SecretsOptions {
  storage: Pick<Storage, "db" | "runs" | "approvals" | "audit" | "bots">;
  stream: Pick<EventStream, "commit">;
  vault: Pick<Vault, "put" | "get" | "delete">;
  devices: (userId: UserId) => Pick<DeviceDirectory, "resolve">;
  store?: {
    ownerId: UserId;
    available: (backend: StoreBackend) => boolean;
    save: SecretStore["save"];
  };
  terminal?: {
    sessions: Pick<TerminalSessions, "find" | "addSecret">;
    device: (
      userId: UserId,
      deviceId: DeviceId,
    ) => { name: string; owned: boolean } | null;
    node: (deviceId: DeviceId) => {
      maxSandboxMode?: SandboxMode | undefined;
      terminalSecret: boolean;
      request: (
        method: "terminal.secret",
        params: unknown,
        options: { timeoutMs: number },
      ) => Promise<unknown>;
    } | null;
    policy: (call: CallToAuthorize) => {
      decision: "allow" | "ask" | "deny";
      reason?: string;
    };
    timeoutMs?: number;
  };
  sudo?: {
    device: (
      userId: UserId,
      deviceId: DeviceId,
    ) => { name: string; owned: boolean } | null;
    node: (deviceId: DeviceId) => {
      maxSandboxMode?: SandboxMode | undefined;
      shellSudo: boolean;
    } | null;
    policy: (call: CallToAuthorize) => {
      decision: "allow" | "ask" | "deny";
      reason?: string;
    };
    clientSupports: (userId: UserId) => boolean;
    saved?: (
      userId: UserId,
      bot: { id: BotId; userId: UserId },
      deviceId: DeviceId,
    ) => { item: { id: string; name: string }; password: string } | null;
  };
  logger: Logger;
  ttlMs?: number;
  now?: () => number;
}

type Answer =
  | {
      status: "submitted";
      handle: string;
      name?: string;
      type?: VaultTypedItemType;
    }
  | { status: "cancelled" | "expired" }
  | { status: "entered" }
  | { status: "refused"; code: string; message: string }
  | { status: "delivery_unknown" }
  | { status: "sudo_set"; deviceName: string };

interface TerminalWait {
  bot: Bot;
  allowedDevices: "all" | readonly DeviceId[];
  signal: AbortSignal;
  tainted: boolean;
  ceiling?: SafetyPreset | undefined;
  model?: string | undefined;
  expect: SudoProcess;
}

type SudoWait = Omit<TerminalWait, "expect">;
interface TerminalRefusal {
  code: string;
  message: string;
}
interface CallerInfo {
  userId: UserId;
  botId: BotId;
  runId: RunId;
  conversationId: ConversationId;
  callId: SecretRequest["callId"];
}

const NodeSecretAnswer = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    sudo: z.object({
      pid: z.number().int().positive(),
      startTime: z.string().max(20),
      cmdline: z.array(z.string().max(4096)).min(1).max(256),
    }),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      "no_session",
      "not_at_sudo_prompt",
      "unsupported",
      "delivery_unknown",
    ]),
    message: z.string().max(500),
  }),
]);

export function destination(use: SecretUse): string | null {
  switch (use.kind) {
    case "provider": {
      const raw = use.host ?? (use.preset ? presetHost(use.preset) : null);
      const host = raw !== null ? canonicalHost(raw) : null;
      if (host === null) return null;
      return JSON.stringify(["provider", host]);
    }
    case "http": {
      const host = canonicalHost(use.host);
      if (host === null) return null;
      return JSON.stringify(["http", host]);
    }
    case "store":
      return JSON.stringify(["store", use.backend, use.name]);
    case "file":
      return JSON.stringify(["file", use.deviceId, use.path]);
    case "vault":
      return JSON.stringify(["vault"]);
    case "terminal":
      return JSON.stringify(["terminal", use.deviceId, use.sessionId]);
    case "sudo":
      return JSON.stringify(["sudo", use.deviceId]);
  }
}

function describeUse(use: SecretUse): string {
  switch (use.kind) {
    case "provider":
      return `a model provider at ${use.host ?? presetHost(use.preset ?? "")}`;
    case "http":
      return `requests to https://${use.host}`;
    case "store":
      return `saving to ${use.backend} as "${use.name}"`;
    case "file":
      return `writing the file ${use.path} on the device you named`;
    case "vault":
      return "your Secret Vault";
    case "terminal":
      return `typing once into terminal session ${use.sessionId}`;
    case "sudo":
      return "typing into sudo on that device during this run";
  }
}

const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;
const UNSHOWABLE =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Variation_Selector}\u115f\u1160\u2800\u3164\uffa0]|\u034f/u;

/** Quote one argument as a POSIX shell word, escaping unshowable chars via `$'…'`. */
export function shellQuote(arg: string): string {
  if (arg === "") return "''";
  if (SHELL_SAFE.test(arg)) return arg;
  const chars = [...arg];
  if (!chars.some((c) => UNSHOWABLE.test(c) && c !== " ")) {
    return `'${arg.replaceAll("'", "'\\''")}'`;
  }
  const body = chars
    .map((c) => {
      if (c === "\\") return "\\\\";
      if (c === "'") return "\\'";
      if (c === " " || !UNSHOWABLE.test(c)) return c;
      const cp = c.codePointAt(0) ?? 0;
      if (cp < 0x80) return `\\x${cp.toString(16).padStart(2, "0")}`;
      if (cp <= 0xffff) return `\\u${cp.toString(16).padStart(4, "0")}`;
      return `\\U${cp.toString(16).padStart(8, "0")}`;
    })
    .join("");
  return `$'${body}'`;
}

/** Build the full shell-quoted sudo command line for a card, or refuse if too long / secret-bearing. */
export function cardCommand(
  logger: Pick<Logger, "scrub">,
  cmdline: readonly string[],
): { command: string } | { refused: "too_long" | "has_secret" } {
  const line = cmdline.map(shellQuote).join(" ");
  if (line.length > MAX_TERMINAL_COMMAND_CHARS) return { refused: "too_long" };
  if (logger.scrub(line) !== line) return { refused: "has_secret" };
  return { command: line };
}

const TerminalUseArg = z
  .object({
    kind: z.literal("terminal"),
    sessionId: z.string().min(1).max(64),
  })
  .strict();

const SudoUseArg = z
  .object({
    kind: z.literal("sudo"),
    device: z.string().min(1).max(128),
  })
  .strict();

const ToolArgs = z
  .object({
    label: z.string().min(1).max(128),
    purpose: z.string().max(500),
    use: z
      .union([
        z.enum(["provider", "http", "store", "file"]),
        TerminalUseArg,
        SudoUseArg,
      ])
      .optional(),
    host: z.string().max(260).optional(),
    preset: z.string().max(32).optional(),
    name: z.string().max(256).optional(),
    backend: z.enum(["bitwarden", "openbao"]).optional(),
    deviceName: z.string().max(128).optional(),
    path: z.string().max(4096).optional(),
    item: VaultRequestForm.optional(),
  })
  .refine(
    (a) => (a.use === undefined) !== (a.item === undefined),
    "a use or an item, not both",
  );

type ToolInput = z.infer<typeof ToolArgs>;
type VaultRequest = z.infer<typeof VaultRequestForm>;

function itemFrom(item: VaultRequest): unknown {
  switch (item.type) {
    case "api_key": {
      const known =
        item.service === undefined ? undefined : vaultService(item.service);
      if (known !== undefined && known.id !== "custom") {
        return {
          ...item,
          service: known.id,
          hosts: [...known.hosts],
          envName: known.env,
        };
      }
      return {
        type: "api_key",
        ...(item.name !== undefined ? { name: item.name } : {}),
      };
    }
    case "login":
      return !item.sites || item.sites.length === 0
        ? "a login needs at least one site"
        : item;
    case "card":
      return item;
  }
}

function itemName(item: VaultRequest): string {
  switch (item.type) {
    case "api_key": {
      const known =
        item.service === undefined ? undefined : vaultService(item.service);
      return known !== undefined && known.id !== "custom"
        ? known.name
        : "API key";
    }
    case "login":
      return item.sites?.[0]?.host ?? "Login";
    case "card":
      return "Card";
  }
}

const outcome = (
  request: SecretRequest,
): { status: SecretRequestStatus; delivery?: SecretDelivery } => ({
  status: request.status,
  ...(request.delivery !== undefined ? { delivery: request.delivery } : {}),
});

export function createSecrets(options: SecretsOptions) {
  const { storage, stream, vault, logger } = options;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? SECRET_REQUEST_TTL_MS;
  const repo = secretsRepo(storage.db);
  const vaultAdd: VaultAdd = createVaultAdd({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    now,
  });
  const waiters = new Map<
    SecretRequestId,
    {
      userId: UserId;
      settle: (a: Answer) => void;
      terminal?: TerminalWait;
      sudo?: SudoWait;
    }
  >();
  const sudoStore = createRunSudoStore({
    runs: storage.runs,
    registerLoggerSecret: (value) => logger.addSecret(value),
  });
  const terminalTimeoutMs = options.terminal?.timeoutMs ?? 15_000;
  const failedProbes = new Map<string, number>();
  const probeKey = (userId: UserId, runId: RunId) => `${userId}\u0000${runId}`;
  const countFailedProbe = (userId: UserId, runId: RunId) => {
    const key = probeKey(userId, runId);
    const n = (failedProbes.get(key) ?? 0) + 1;
    failedProbes.delete(key);
    if (failedProbes.size >= 1024) {
      const oldest = failedProbes.keys().next().value;
      if (oldest !== undefined) failedProbes.delete(oldest);
    }
    failedProbes.set(key, n);
  };
  const notFound = () => new RpcError(ErrorCode.NotFound, "not found");

  for (const r of repo.cancelAllPending(now())) {
    try {
      stream.commit((emit) =>
        emit(r.userId, { type: "secret.resolved", data: { request: r } }),
      );
    } catch (e) {
      logger.warn("a cancelled secret request couldn't be announced", {
        error: e instanceof Error ? e.name : "unknown",
      });
    }
  }

  const setRunStatus = (
    userId: UserId,
    runId: RunId,
    from: "running" | "awaiting_approval",
    to: "running" | "awaiting_approval",
  ) => {
    stream.commit((emit) => {
      if (storage.runs.get(userId, runId)?.status !== from) return;
      if (
        to === "running" &&
        storage.approvals.list(userId, { runId, status: "pending", limit: 1 })
          .length > 0
      ) {
        return;
      }
      const updated = storage.runs.update(userId, runId, { status: to });
      if (updated)
        emit(userId, { type: "run.updated", data: { run: updated } });
    });
  };

  const close = (
    userId: UserId,
    id: SecretRequestId,
    status: "cancelled" | "expired",
  ) => {
    const settled = stream.commit((emit) => {
      const s = repo.resolve(userId, id, status, now());
      if (s) emit(userId, { type: "secret.resolved", data: { request: s } });
      return s;
    });
    if (settled || repo.getRequest(userId, id)?.delivery !== "submitting") {
      waiters.get(id)?.settle({ status });
    }
  };

  const useFrom = (
    a: ToolInput,
    use: Exclude<NonNullable<ToolInput["use"]>, object>,
    userId: UserId,
    allowed: "all" | readonly DeviceId[],
  ): unknown => {
    switch (use) {
      case "provider":
        return {
          kind: "provider",
          ...(a.preset !== undefined ? { preset: a.preset } : {}),
          ...(a.host !== undefined ? { host: a.host } : {}),
          ...(a.name !== undefined ? { name: a.name } : {}),
        };
      case "http":
        return { kind: "http", host: a.host };
      case "store":
        return { kind: "store", backend: a.backend, name: a.name?.trim() };
      case "file": {
        const deviceId =
          a.deviceName === undefined
            ? null
            : options.devices(userId).resolve(a.deviceName);
        if (!deviceId || (allowed !== "all" && !allowed.includes(deviceId))) {
          return "no device by that name";
        }
        return { kind: "file", deviceId, path: a.path };
      }
    }
  };

  /** Shared host-only device/sandbox/policy gate for OB-92 terminal and OB-95 sudo requests. */
  const checkHostDeviceGate = (params: {
    device: { name: string; owned: boolean } | null;
    ownedMsg: string;
    node: { maxSandboxMode?: SandboxMode | undefined } | null;
    featureOk: boolean;
    featureMsg: string;
    sandboxMsg: string;
    policyTool: typeof terminalSendTool.spec | typeof shellTool.spec;
    policy: (call: CallToAuthorize) => {
      decision: "allow" | "ask" | "deny";
      reason?: string;
    };
    deviceId: DeviceId;
    caller: CallerInfo;
    wait: SudoWait;
  }): TerminalRefusal | null => {
    if (!params.device?.owned) {
      return { code: "forbidden", message: params.ownedMsg };
    }
    if (!params.node) {
      return { code: "device_offline", message: "the device is not online" };
    }
    if (!params.featureOk) {
      return { code: "unsupported", message: params.featureMsg };
    }
    const bot = storage.bots.getVisible(
      params.caller.userId,
      params.caller.botId,
    );
    if (!bot) {
      return { code: "forbidden", message: "the bot is no longer available" };
    }
    const sandbox = resolveSandboxMode({
      bot,
      userId: params.caller.userId,
      deviceOwnerId: params.caller.userId,
      ceiling: params.node.maxSandboxMode,
    });
    if (sandbox.mode !== "host") {
      return { code: "sandbox_confined", message: params.sandboxMsg };
    }
    let verdict: { decision: "allow" | "ask" | "deny"; reason?: string };
    try {
      verdict = params.policy({
        userId: params.caller.userId,
        bot,
        runId: params.caller.runId,
        tool: params.policyTool,
        args: {},
        deviceId: params.deviceId,
        risk: params.policyTool.risk,
        tainted: params.wait.tainted,
        ...(params.wait.ceiling ? { ceiling: params.wait.ceiling } : {}),
        callId: params.caller.callId,
        signal: params.wait.signal,
      });
    } catch {
      verdict = { decision: "deny", reason: "the policy check failed" };
    }
    if (verdict.decision === "deny") {
      return {
        code: "denied",
        message: verdict.reason ?? "the device's policy doesn't allow commands",
      };
    }
    return null;
  };

  const terminalTarget = (
    sessionId: string,
    caller: CallerInfo,
    wait: SudoWait,
  ):
    | {
        sessionId: string;
        deviceId: DeviceId;
        node: NonNullable<
          ReturnType<NonNullable<SecretsOptions["terminal"]>["node"]>
        >;
        sessionRunId: RunId;
      }
    | TerminalRefusal => {
    const terminal = options.terminal;
    if (!terminal) {
      return {
        code: "unavailable",
        message: "this Hub can't type into a terminal session",
      };
    }
    const allowed = wait.allowedDevices;
    const record = terminal.sessions.find(sessionId, caller);
    if (!record || (allowed !== "all" && !allowed.includes(record.deviceId))) {
      return {
        code: "no_session",
        message:
          "no open terminal session by that id that this conversation opened",
      };
    }
    const node = terminal.node(record.deviceId);
    const err = checkHostDeviceGate({
      device: terminal.device(caller.userId, record.deviceId),
      ownedMsg:
        "a password can be typed only into a terminal on a device you own",
      node,
      featureOk: node?.terminalSecret === true,
      featureMsg:
        "this device's node can't take a password from the card; update it",
      sandboxMsg:
        "this bot runs in a sandbox, and a terminal session runs on the host",
      policyTool: terminalSendTool.spec,
      policy: terminal.policy,
      deviceId: record.deviceId,
      caller,
      wait,
    });
    if (err || !node) return err as TerminalRefusal;
    return {
      sessionId: record.sessionId,
      deviceId: record.deviceId,
      sessionRunId: record.runId,
      node,
    };
  };

  const sudoTarget = (
    deviceArg: string,
    caller: CallerInfo,
    wait: SudoWait,
    opts: { requireClient: boolean },
  ): { deviceId: DeviceId; deviceName: string } | TerminalRefusal => {
    const sudoCfg = options.sudo;
    if (!sudoCfg) {
      return {
        code: "unavailable",
        message: "this Hub doesn't support run-scoped sudo passwords",
      };
    }
    let deviceId = options.devices(caller.userId).resolve(deviceArg);
    if (!deviceId) {
      const asId = DeviceId.safeParse(deviceArg);
      if (asId.success && sudoCfg.device(caller.userId, asId.data) !== null) {
        deviceId = asId.data;
      }
    }
    const allowed = wait.allowedDevices;
    if (!deviceId || (allowed !== "all" && !allowed.includes(deviceId))) {
      return {
        code: "unknown_device",
        message: "no device by that name or id",
      };
    }
    const device = sudoCfg.device(caller.userId, deviceId);
    const node = sudoCfg.node(deviceId);
    const err = checkHostDeviceGate({
      device,
      ownedMsg: "a sudo password can be used only on a device you own",
      node,
      featureOk: node?.shellSudo === true,
      featureMsg:
        "this device's node doesn't support run-scoped sudo (shell.sudo); update it",
      sandboxMsg: "this bot runs in a sandbox, and sudo runs on the host only",
      policyTool: shellTool.spec,
      policy: sudoCfg.policy,
      deviceId,
      caller,
      wait,
    });
    if (err || !device) return err as TerminalRefusal;
    if (opts.requireClient && !sudoCfg.clientSupports(caller.userId)) {
      return {
        code: "unsupported",
        message:
          "no connected client supports the sudo password card (secret.sudo); update your client first",
      };
    }
    return { deviceId, deviceName: device.name };
  };

  const askNode = async (
    node: {
      request: NonNullable<
        ReturnType<NonNullable<SecretsOptions["terminal"]>["node"]>
      >["request"];
    },
    params: Record<string, unknown>,
  ): Promise<
    | { ok: true; sudo: SudoProcess }
    | { ok: false; code: string; message: string; lost?: true }
  > => {
    let raw: unknown;
    try {
      raw = await node.request("terminal.secret", params, {
        timeoutMs: terminalTimeoutMs,
      });
    } catch (e) {
      if (
        e instanceof RpcError &&
        (e.code === ErrorCode.MethodNotFound ||
          e.code === ErrorCode.InvalidParams)
      ) {
        return {
          ok: false,
          code: "unsupported",
          message:
            "this device's node can't take a password from the card; update it",
        };
      }
      return {
        ok: false,
        code: "delivery_unknown",
        message: "the device didn't answer",
        lost: true,
      };
    }
    const answer = NodeSecretAnswer.safeParse(raw);
    if (!answer.success) {
      return {
        ok: false,
        code: "delivery_unknown",
        message: "the device's answer couldn't be read",
        lost: true,
      };
    }
    if (!answer.data.ok && answer.data.code === "delivery_unknown") {
      return { ...answer.data, lost: true };
    }
    return answer.data;
  };

  const holdSudo = (
    userId: UserId,
    runId: RunId,
    botId: BotId,
    deviceId: DeviceId,
    value: string,
    how: {
      signal: AbortSignal;
      callId: SecretRequest["callId"];
      summary: string;
    },
  ): boolean => {
    const stored = sudoStore.set(userId, runId, botId, deviceId, value);
    if (!stored || how.signal.aborted) {
      sudoStore.clearRun(userId, runId);
      return false;
    }
    how.signal.addEventListener(
      "abort",
      () => sudoStore.clearRun(userId, runId),
      { once: true },
    );
    const auditId = storage.audit.open({
      userId,
      botId,
      runId,
      callId: how.callId,
      tool: "secret_request",
      deviceId,
      ts: now(),
      kind: "secret.sudo",
      summary: how.summary,
    });
    storage.audit.close(userId, auditId, { status: "ok", closedAt: now() });
    return true;
  };

  const rateLimitError = (
    userId: UserId,
    runId: RunId,
  ): HubToolResult | null => {
    const counts = repo.countForRun(userId, runId);
    if (counts.pending > 0) {
      return toolError(
        "rate_limited",
        "secret_request: one secret request at a time; wait for the user's answer",
      );
    }
    if (
      counts.total + (failedProbes.get(probeKey(userId, runId)) ?? 0) >=
      MAX_SECRET_REQUESTS_PER_RUN
    ) {
      return toolError(
        "rate_limited",
        `secret_request: this run already asked for ${MAX_SECRET_REQUESTS_PER_RUN} secrets; it asks no more`,
      );
    }
    return null;
  };

  const toolDef = defineTool({
    name: "secret_request",
    description: [
      "Ask the user for an API key, password or other secret. The user types it into a secure card;",
      "it goes into the vault and you get back a handle (vlt_…), never the value.",
      "To add an API key, a login or a card to the user's Secret Vault, pass `item`",
      '(`{ type: "api_key" | "login" | "card", name?, sites? }`) and leave `use` out.',
      "For an API key the user types only a name and the key: do not ask for a service, hosts or an",
      "environment name, and do not put a service in the name. The Hub works the service out from the",
      "key and remembers the first site a bot sends it to after asking the user. A login needs `sites`;",
      "a card needs none.",
      "When the card is submitted you get the item's handle, name and type: use `vault_list` and the handle to use it.",
      'With `use`, the value is bound to one destination and the handle works only there: "provider" (a model',
      'provider: `preset` from the catalogue, or `host`), "http" (`host` the Hub will call), "store" (`backend` and',
      '`name`), or "file" (`deviceName` and `path`). Say what it is in `label` ("OpenRouter API key") and why in',
      "`purpose`. Ask for one secret at a time; never ask the user to paste a secret into the chat itself.",
      'When `sudo` in a terminal session you opened waits for its password, pass `use: { kind: "terminal", sessionId }`:',
      "the user types it on the card, the device types it into that sudo followed by Enter and you get `entered`, never the",
      "value, and nothing is stored. It works only for sudo itself on the user's own Linux device (not ssh, su or other prompts).",
      'For sudo commands in `shell` (or any terminal session this run opens), pass `use: { kind: "sudo", device }` ONCE per run:',
      "the user types their sudo password once on a secure card, BokyBot keeps it in memory until this run ends and types it",
      "once per command when sudo asks in BokyBot's `shell` tool (always use BokyBot's `shell`, never a local/harness shell).",
      "If the user saved that device's sudo password in the Vault, the same call uses it at once, with no card.",
      "Run sudo on its own, not in a pipeline, ( … ) or $( … ): wrap those as sudo sh -c '…'. After sudo_password_rejected,",
      'sudo_anomaly or sudo_password_dropped BokyBot has forgotten it: ask again with use: { kind: "sudo", device }.',
      "Never write a sudo password to a file.",
      "Never ask the user to type into the terminal or to paste a password in the chat.",
    ].join(" "),
    params: ToolArgs,
    targetable: false,
    risk: "read",
  });

  const tool: HubTool = {
    def: toolDef,
    source: "hub",
    taints: false,
    async run(raw, ctx): Promise<HubToolResult> {
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          "secret_request: a routine runs unattended and can't ask the user for a secret; ask for it in a conversation instead",
        );
      }
      const parsed = ToolArgs.safeParse(raw);
      if (!parsed.success || !ctx.runId || !ctx.conversationId || !ctx.callId) {
        return toolError("invalid_args", "secret_request: invalid arguments");
      }
      const { userId, runId } = ctx;
      const item =
        parsed.data.item === undefined ? undefined : itemFrom(parsed.data.item);
      if (typeof item === "string") {
        return toolError("invalid_args", `secret_request: ${item}`);
      }
      const allowedDevices = ctx.allowedDevices ?? ctx.bot.allowedDevices;
      const caller: CallerInfo = {
        userId,
        botId: ctx.bot.id,
        runId,
        conversationId: ctx.conversationId,
        callId: ctx.callId,
      };
      let use: unknown;
      let terminalWait: TerminalWait | undefined;
      let sudoWait: SudoWait | undefined;

      if (item !== undefined) {
        use = { kind: "vault" };
      } else if (
        typeof parsed.data.use === "object" &&
        parsed.data.use.kind === "sudo"
      ) {
        const reach: SudoWait = {
          bot: ctx.bot,
          allowedDevices,
          signal: ctx.signal,
          tainted: ctx.tainted,
          ceiling: ctx.ceiling,
          model: ctx.model,
        };
        const target = sudoTarget(parsed.data.use.device, caller, reach, {
          requireClient: false,
        });
        if ("code" in target) {
          return toolError(target.code, `secret_request: ${target.message}`);
        }
        if (sudoStore.has(userId, runId, ctx.bot.id, target.deviceId)) {
          return {
            status: "ok",
            output: `Already have the sudo password for "${target.deviceName}" for this run. Run your sudo commands with \`shell\` (or a terminal session this run opened) and BokyBot will type it automatically whenever sudo asks.`,
            truncated: false,
          };
        }
        if (
          sudoStore.use(userId, runId, ctx.bot.id, target.deviceId) === null
        ) {
          const saved = options.sudo?.saved?.(
            userId,
            { id: ctx.bot.id, userId: ctx.bot.userId },
            target.deviceId,
          );
          if (
            saved &&
            holdSudo(
              userId,
              runId,
              ctx.bot.id,
              target.deviceId,
              saved.password,
              {
                signal: ctx.signal,
                callId: ctx.callId,
                summary:
                  "Used the sudo password saved in the Vault for the current run",
              },
            )
          ) {
            return {
              status: "ok",
              output: `Using the sudo password the user saved in the Vault for "${target.deviceName}" for this run. BokyBot holds it in memory until this run ends and will type it automatically whenever sudo asks in \`shell\` (or a terminal session you open) on that device. You never see the value. If sudo rejects it, ask again with secret_request and the user gets a card.`,
              truncated: false,
            };
          }
        }
        if (!options.sudo?.clientSupports(userId)) {
          return toolError(
            "unsupported",
            "secret_request: no connected client supports the sudo password card (secret.sudo); update your client first",
          );
        }
        sudoWait = reach;
        use = { kind: "sudo", deviceId: target.deviceId };
      } else if (typeof parsed.data.use === "object") {
        const reach: SudoWait = {
          bot: ctx.bot,
          allowedDevices,
          signal: ctx.signal,
          tainted: ctx.tainted,
          ceiling: ctx.ceiling,
          model: ctx.model,
        };
        const target = terminalTarget(parsed.data.use.sessionId, caller, reach);
        if ("code" in target) {
          return toolError(target.code, `secret_request: ${target.message}`);
        }
        if (
          sudoStore.ownsRun(userId, runId, ctx.bot.id, target.sessionRunId) &&
          sudoStore.has(userId, runId, ctx.bot.id, target.deviceId)
        ) {
          return {
            status: "ok",
            output: JSON.stringify({
              entered: false,
              runSudo: true,
              next: "this run already holds the sudo password for this device: terminal_read the session and BokyBot types it when sudo asks (once per sudo; if it reports sudo_password_rejected, ask the user again)",
            }),
            truncated: false,
          };
        }
        const earlyErr = rateLimitError(userId, runId);
        if (earlyErr) return earlyErr;
        const probe = await askNode(target.node, {
          op: "probe",
          session: target.sessionId,
          bot: ctx.bot.id,
        });
        if (!probe.ok) {
          countFailedProbe(userId, runId);
          return toolError(
            probe.code === "delivery_unknown" ? "device_offline" : probe.code,
            probe.code === "not_at_sudo_prompt"
              ? `secret_request: ${probe.message}; this works only while sudo itself waits for its password, so terminal_read the session and ask once it does`
              : `secret_request: ${probe.message}`,
          );
        }
        const shown = cardCommand(logger, probe.sudo.cmdline);
        if ("refused" in shown) {
          countFailedProbe(userId, runId);
          return shown.refused === "too_long"
            ? toolError(
                "not_at_sudo_prompt",
                `secret_request: sudo's command line is longer than the card can show in full (${MAX_TERMINAL_COMMAND_CHARS} characters); run a shorter command, so the user can see everything the password lets run`,
              )
            : toolError(
                "command_has_secret",
                "secret_request: sudo's command line holds a value the Hub keeps secret, so the card would have to hide part of it; run the command without it, so the user can see everything the password lets run",
              );
        }
        terminalWait = { ...reach, expect: probe.sudo };
        use = {
          kind: "terminal",
          sessionId: target.sessionId,
          deviceId: target.deviceId,
          command: shown.command,
        };
      } else {
        if (
          parsed.data.use === "file" &&
          /\bsudo\b/i.test(
            `${parsed.data.label} ${parsed.data.purpose} ${parsed.data.path ?? ""}`,
          )
        ) {
          return toolError(
            "use_sudo_instead",
            'secret_request: never write a sudo password to a file. Pass use: { kind: "sudo", device: "<device>" } once instead; BokyBot holds it in memory for this run and types it once per command when sudo asks in `shell`.',
          );
        }
        if (parsed.data.use === undefined) {
          return toolError(
            "invalid_args",
            "secret_request: a use or an item is needed",
          );
        }
        // INV-12 / INV-16: enforce run-scoped allowedDevices over bot defaults.
        use = useFrom(parsed.data, parsed.data.use, userId, allowedDevices);
        if (typeof use === "string") {
          return toolError("unknown_device", `secret_request: ${use}`);
        }
      }

      if (parsed.data.use === "store") {
        if (!options.store || userId !== options.store.ownerId) {
          return toolError(
            "forbidden",
            "secret_request: saving to an external secret store is the Hub owner's",
          );
        }
        if (
          parsed.data.backend === undefined ||
          !options.store.available(parsed.data.backend)
        ) {
          return toolError(
            "unavailable",
            "secret_request: the Hub isn't configured to write to that secret store",
          );
        }
      }

      const at = now();
      const candidate = SecretRequest.safeParse({
        id: newId("secretRequest"),
        userId,
        botId: ctx.bot.id,
        runId,
        conversationId: ctx.conversationId,
        callId: ctx.callId,
        label: parsed.data.label,
        purpose: parsed.data.purpose,
        use,
        ...(item !== undefined ? { item } : {}),
        tainted: ctx.tainted,
        ...(ctx.taintSources?.length
          ? {
              taintSources: (ctx.taintSources as readonly TrustSource[]).slice(
                0,
                16,
              ),
            }
          : {}),
        status: "pending",
        createdAt: at,
        expiresAt: at + ttlMs,
      });
      if (!candidate.success) {
        const where = [
          ...new Set(candidate.error.issues.map((i) => i.path.join("."))),
        ].join(", ");
        return toolError(
          "invalid_args",
          `secret_request: invalid arguments at: ${where}`,
        );
      }
      const limitErr = rateLimitError(userId, runId);
      if (limitErr) return limitErr;

      const request = stream.commit((emit) => {
        const created = repo.createRequest(candidate.data);
        emit(userId, {
          type: "secret.requested",
          data: { request: created },
        });
        return created;
      });
      setRunStatus(userId, runId, "running", "awaiting_approval");

      const answer = await new Promise<Answer>((resolve) => {
        let done = false;
        const settle = (a: Answer) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
          waiters.delete(request.id);
          resolve(a);
        };
        const timer = setTimeout(
          () => close(userId, request.id, "expired"),
          Math.max(0, request.expiresAt - now()),
        );
        const onAbort = () => close(userId, request.id, "cancelled");
        waiters.set(request.id, {
          userId,
          settle,
          ...(terminalWait ? { terminal: terminalWait } : {}),
          ...(sudoWait ? { sudo: sudoWait } : {}),
        });
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        if (ctx.signal.aborted) onAbort();
      });
      setRunStatus(userId, runId, "awaiting_approval", "running");

      if (answer.status === "sudo_set") {
        return {
          status: "ok",
          output: `The user provided their sudo password for "${answer.deviceName}" for this run. BokyBot holds it in memory until this run ends and will type it automatically whenever sudo asks in \`shell\` (or a terminal session you open) on that device. You never see the value.`,
          truncated: false,
        };
      }
      if (answer.status === "entered") {
        return {
          status: "ok",
          output: JSON.stringify({
            entered: true,
            next: "terminal_read the session to see what the command did",
          }),
          truncated: false,
        };
      }
      if (answer.status === "refused") {
        return toolError(answer.code, `secret_request: ${answer.message}`);
      }
      if (answer.status === "delivery_unknown") {
        return toolError(
          "delivery_unknown",
          "secret_request: the device didn't confirm whether it typed the password; terminal_read the session to see where sudo is, and don't ask again until you know",
        );
      }
      if (answer.status === "submitted") {
        if (request.item !== undefined) {
          return {
            status: "ok",
            output: `Saved "${answer.name}" to the Secret Vault as a ${answer.type}. Its handle is ${answer.handle}: list it with vault_list, and use the handle with the secret tools. You never see the value.`,
            truncated: false,
          };
        }
        return {
          status: "ok",
          output: `The user stored "${request.label}" in the vault. Its handle is ${answer.handle}: use the handle, which works only for ${describeUse(request.use)}. You never see the value.`,
          truncated: false,
        };
      }
      if (ctx.signal.aborted) {
        return toolError("cancelled", "secret_request: the run ended");
      }
      return answer.status === "cancelled"
        ? toolError("cancelled", "secret_request: the user said no")
        : toolError(
            "expired",
            "secret_request: the user didn't answer in time",
          );
    },
  };

  const storeTool: HubTool | undefined = options.store
    ? {
        def: defineTool({
          name: SECRET_STORE_TOOL,
          description: [
            "Save a secret you already hold a handle (vlt_…) for into the operator's",
            "Bitwarden Secrets Manager or OpenBao store. The store and name are the ones the",
            "secure card named; you only pass the handle. The operator approves each save.",
          ].join(" "),
          params: z.object({ handle: SecretHandle }),
          targetable: false,
          risk: "write",
        }),
        source: "hub",
        taints: false,
        offeredTo: (userId) => userId === options.store?.ownerId,
        summarize(args, userId) {
          const store = options.store;
          const parsed = z.object({ handle: SecretHandle }).safeParse(args);
          const secret =
            store && userId === store.ownerId && parsed.success
              ? repo.getSecret(userId, parsed.data.handle)
              : null;
          if (secret?.use.kind !== "store") return "Save a secret to a store";
          return `Save ${JSON.stringify(secret.label)} to ${secret.use.backend} as ${JSON.stringify(secret.use.name)}`;
        },
        async run(raw, ctx): Promise<HubToolResult> {
          const store = options.store;
          if (!store) {
            return toolError(
              "unavailable",
              "secret_save: the Hub isn't configured to write to an external secret store",
            );
          }
          if (ctx.unattended) {
            return toolError(
              "refused_unattended",
              "secret_save: a routine runs unattended and can't have this approved; do it in a conversation",
            );
          }
          if (ctx.userId !== store.ownerId) {
            return toolError(
              "forbidden",
              "secret_save: saving to an external secret store is the Hub owner's",
            );
          }
          const parsed = z.object({ handle: SecretHandle }).safeParse(raw);
          if (!parsed.success) {
            return toolError("invalid_args", "secret_save: invalid arguments");
          }
          const secret = repo.getSecret(ctx.userId, parsed.data.handle);
          if (!secret) {
            return toolError(
              "not_found",
              "secret_save: no secret by that handle",
            );
          }
          if (secret.use.kind !== "store") {
            return toolError(
              "invalid_args",
              "secret_save: that handle isn't bound to a secret store",
            );
          }
          if (!store.available(secret.use.backend)) {
            return toolError(
              "unavailable",
              `secret_save: the Hub isn't configured to write to ${secret.use.backend}`,
            );
          }
          const value = vault.get(ctx.userId, parsed.data.handle);
          if (value === null) {
            return toolError(
              "not_found",
              "secret_save: the secret is no longer in the vault",
            );
          }
          const result = await store.save(
            secret.use.backend,
            secret.use.name,
            value,
          );
          if (!result.ok) {
            return toolError("store_failed", `secret_save: ${result.error}`);
          }
          return {
            status: "ok",
            output: `Saved "${secret.label}" to ${secret.use.backend} as "${secret.use.name}". The value was never shown.`,
            truncated: false,
          };
        },
      }
    : undefined;

  const answerable = (
    userId: UserId,
    id: SecretRequestId,
  ):
    | { status: SecretRequestStatus; delivery?: SecretDelivery }
    | {
        request: SecretRequest;
        waiter: {
          settle: (a: Answer) => void;
          terminal?: TerminalWait;
          sudo?: SudoWait;
        };
      } => {
    const request = repo.getRequest(userId, id);
    if (!request) throw notFound();
    if (request.status !== "pending" || request.delivery !== undefined) {
      return outcome(request);
    }
    const waiter = waiters.get(request.id);
    if (!waiter || now() >= request.expiresAt) {
      close(userId, request.id, waiter ? "expired" : "cancelled");
      const after = repo.getRequest(userId, id);
      return after ? outcome(after) : { status: "expired" };
    }
    return { request, waiter };
  };

  const enterTerminal = async (
    userId: UserId,
    request: SecretRequest,
    use: Extract<SecretUse, { kind: "terminal" }>,
    waiter: { settle: (a: Answer) => void; terminal?: TerminalWait },
    value: string,
  ): Promise<{ status: SecretRequestStatus; delivery?: SecretDelivery }> => {
    if (value.length > MAX_TERMINAL_SECRET_CHARS) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        `secret: at most ${MAX_TERMINAL_SECRET_CHARS} characters can be typed into a terminal`,
      );
    }
    const started = stream.commit((emit) => {
      const s = repo.beginDelivery(userId, request.id);
      if (s) emit(userId, { type: "secret.resolved", data: { request: s } });
      return s;
    });
    if (!started) {
      const cur = repo.getRequest(userId, request.id);
      return cur ? outcome(cur) : { status: "expired" };
    }
    const finish = (
      delivery: "entered" | "not_entered" | "unknown",
      answer: Answer,
    ) => {
      const settled = stream.commit((emit) => {
        const s = repo.finishDelivery(userId, request.id, delivery, now());
        if (s) emit(userId, { type: "secret.resolved", data: { request: s } });
        return s;
      });
      waiter.settle(answer);
      const after = settled ?? repo.getRequest(userId, request.id);
      return after
        ? outcome(after)
        : { status: "submitted" as const, delivery };
    };
    const refuse = (code: string, message: string) =>
      finish("not_entered", { status: "refused", code, message });

    const wait = waiter.terminal;
    if (!wait)
      return refuse("unavailable", "this Hub can't type into a terminal");
    if (wait.signal.aborted) return refuse("cancelled", "the run ended");
    const target = terminalTarget(
      use.sessionId,
      {
        userId,
        botId: request.botId,
        runId: request.runId,
        conversationId: request.conversationId,
        callId: request.callId,
      },
      wait,
    );
    if ("code" in target) return refuse(target.code, target.message);
    if (target.deviceId !== use.deviceId) {
      return refuse(
        "no_session",
        "the terminal session is no longer the one the card named",
      );
    }
    options.terminal?.sessions.addSecret(
      target.deviceId,
      target.sessionId,
      value,
    );
    logger.addSecret(value);
    const auditId = storage.audit.open({
      userId,
      botId: request.botId,
      runId: request.runId,
      callId: request.callId,
      tool: "terminal_send",
      deviceId: target.deviceId,
      ts: now(),
      kind: "secret.terminal",
      summary: "Typed a password from the secure card into sudo in a terminal",
    });
    const answer = await askNode(target.node, {
      op: "enter",
      session: target.sessionId,
      bot: request.botId,
      expect: wait.expect,
      secret: value,
    });
    storage.audit.close(userId, auditId, {
      status: answer.ok ? "ok" : answer.code,
      closedAt: now(),
    });
    if (answer.ok) return finish("entered", { status: "entered" });
    if (answer.lost) return finish("unknown", { status: "delivery_unknown" });
    return refuse(
      answer.code,
      answer.code === "not_at_sudo_prompt"
        ? `${answer.message}; nothing was typed`
        : answer.message,
    );
  };

  const submitSudo = (
    userId: UserId,
    request: SecretRequest,
    use: Extract<SecretUse, { kind: "sudo" }>,
    waiter: { settle: (a: Answer) => void; sudo?: SudoWait },
    value: string,
  ): { status: SecretRequestStatus; delivery?: SecretDelivery } => {
    if (value.length > MAX_TERMINAL_SECRET_CHARS) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        `secret: at most ${MAX_TERMINAL_SECRET_CHARS} characters can be used for sudo`,
      );
    }
    const refuse = (code: string, message: string) => {
      const settled = stream.commit((emit) => {
        const s = repo.resolveDelivery(
          userId,
          request.id,
          "cancelled",
          "not_entered",
          now(),
        );
        if (s) emit(userId, { type: "secret.resolved", data: { request: s } });
        return s;
      });
      waiter.settle({ status: "refused", code, message });
      const after = settled ?? repo.getRequest(userId, request.id);
      return after
        ? outcome(after)
        : { status: "cancelled" as const, delivery: "not_entered" as const };
    };

    const wait = waiter.sudo;
    if (!wait) {
      return refuse(
        "unavailable",
        "this Hub doesn't support run-scoped sudo passwords",
      );
    }
    if (wait.signal.aborted) return refuse("cancelled", "the run ended");
    const target = sudoTarget(
      use.deviceId,
      {
        userId,
        botId: request.botId,
        runId: request.runId,
        conversationId: request.conversationId,
        callId: request.callId,
      },
      wait,
      { requireClient: false },
    );
    if ("code" in target) return refuse(target.code, target.message);

    const settled = stream.commit((emit) => {
      const s = repo.resolveDelivery(
        userId,
        request.id,
        "submitted",
        "entered",
        now(),
      );
      if (s) emit(userId, { type: "secret.resolved", data: { request: s } });
      return s;
    });
    if (!settled) {
      const cur = repo.getRequest(userId, request.id);
      return cur ? outcome(cur) : { status: "expired" };
    }
    const stored = holdSudo(
      userId,
      request.runId,
      request.botId,
      target.deviceId,
      value,
      {
        signal: wait.signal,
        callId: request.callId,
        summary:
          "Stored a run-scoped sudo password in memory for the current run",
      },
    );
    if (!stored) {
      waiter.settle({ status: "cancelled" });
      return outcome(settled);
    }
    waiter.settle({ status: "sudo_set", deviceName: target.deviceName });
    return outcome(settled);
  };

  const handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
  } = {
    client: {
      methods: {
        "secret.submit": (conn, p) => {
          const userId = conn.identity.userId;
          const found = answerable(userId, p.requestId);
          if (!("request" in found)) return found;
          const request = found.request;

          if (request.item !== undefined) {
            if (p.secret !== undefined) {
              throw new RpcError(
                ErrorCode.InvalidParams,
                "secret: this request takes the values of its item",
              );
            }
            if (p.values === undefined) {
              throw new RpcError(
                ErrorCode.InvalidParams,
                "values: this request takes the values of its item",
              );
            }
            const values = p.values;
            if (values.type !== request.item.type) {
              throw new RpcError(
                ErrorCode.InvalidParams,
                `values.type: must be ${request.item.type}`,
              );
            }
            const item = request.item;
            const fields: VaultItemFields = {
              name: p.name ?? item.name ?? itemName(item),
              bots: "all",
              ...(item.service !== undefined ? { service: item.service } : {}),
              ...(item.hosts !== undefined ? { hosts: item.hosts } : {}),
              ...(item.envName !== undefined ? { envName: item.envName } : {}),
              ...(item.sites !== undefined ? { sites: item.sites } : {}),
            };
            const settled = stream.commit((emit) => {
              const s = repo.resolve(userId, request.id, "submitted", now());
              if (!s) return null;
              const created = vaultAdd.inCommit(emit, userId, {
                type: item.type,
                fields,
                values,
                source: "chat",
                botId: request.botId,
                ...(p.expiresIn !== undefined
                  ? { expiresIn: p.expiresIn }
                  : {}),
              });
              emit(userId, { type: "secret.resolved", data: { request: s } });
              return { request: s, item: created };
            });
            if (!settled) {
              return {
                status:
                  repo.getRequest(userId, p.requestId)?.status ?? "expired",
              };
            }
            found.waiter.settle({
              status: "submitted",
              handle: settled.item.id,
              name: settled.item.name,
              type: request.item.type,
            });
            return { status: settled.request.status };
          }

          if (p.values !== undefined) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "values: this request takes a secret",
            );
          }
          if (p.secret === undefined) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "secret: this request takes a secret",
            );
          }
          if (request.use.kind === "terminal") {
            return enterTerminal(
              userId,
              request,
              request.use,
              found.waiter,
              p.secret,
            );
          }
          if (request.use.kind === "sudo") {
            return submitSudo(
              userId,
              request,
              request.use,
              found.waiter,
              p.secret,
            );
          }
          let handle = "";
          const settled = stream.commit((emit) => {
            const s = repo.resolve(userId, request.id, "submitted", now());
            if (!s) return null;
            try {
              handle = vault.put(userId, USER_SECRET_KIND, p.secret as string);
            } catch (e) {
              if (e instanceof VaultError && e.code === "invalid_input") {
                throw new RpcError(
                  ErrorCode.InvalidParams,
                  "secret: the vault can't store this value",
                );
              }
              throw e;
            }
            repo.addSecret(userId, {
              handle,
              label: s.label,
              use: s.use,
              botId: s.botId,
              createdAt: now(),
            });
            emit(userId, { type: "secret.resolved", data: { request: s } });
            return s;
          });
          if (!settled) {
            return {
              status: repo.getRequest(userId, p.requestId)?.status ?? "expired",
            };
          }
          found.waiter.settle({ status: "submitted", handle });
          return { status: settled.status };
        },

        "secret.cancel": (conn, p) => {
          const userId = conn.identity.userId;
          const found = answerable(userId, p.requestId);
          if (!("request" in found)) return found;
          close(userId, found.request.id, "cancelled");
          const after = repo.getRequest(userId, p.requestId);
          return after ? outcome(after) : { status: "cancelled" };
        },

        "secret.list": (conn) => ({
          secrets: repo.listSecrets(conn.identity.userId, LIMITS.list),
        }),

        "secret.delete": (conn, p) => {
          const userId = conn.identity.userId;
          if (!repo.getSecret(userId, p.handle)) return { deleted: false };
          return { deleted: vault.delete(userId, p.handle) };
        },
      },
    },
  };

  return {
    tool,
    ...(storeTool ? { storeTool } : {}),
    handler,
    reveal(userId: UserId, handle: string, use: SecretUse): string | null {
      const secret = repo.getSecret(userId, handle);
      if (!secret) return null;
      const boundDest = destination(secret.use);
      const reqDest = destination(use);
      if (boundDest === null || reqDest === null || boundDest !== reqDest) {
        return null;
      }
      return vault.get(userId, handle);
    },
    boundUse(userId: UserId, handle: string): SecretUse | null {
      return repo.getSecret(userId, handle)?.use ?? null;
    },
    get pending() {
      return waiters.size;
    },
    runSudo: {
      get: sudoStore.get,
      has: sudoStore.has,
      use: sudoStore.use,
      report: sudoStore.report,
      ownsRun: sudoStore.ownsRun,
      redactRun: sudoStore.redactRun,
      clearRun: sudoStore.clearRun,
      get size() {
        return sudoStore.size;
      },
    },
    clearRun(userId: UserId, runId: RunId) {
      sudoStore.clearRun(userId, runId);
    },
    close() {
      for (const [id, w] of [...waiters]) close(w.userId, id, "cancelled");
      sudoStore.clearAll();
    },
  };
}

export type Secrets = ReturnType<typeof createSecrets>;
