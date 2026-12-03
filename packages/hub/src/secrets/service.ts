/**
 * Secret entry in chat (H-61, P-08): the bot's `secret_request` tool, the client's
 * `secret.*` methods, and the one way back from a handle to its value.
 *
 * - **The run pauses, like an approval.** The request is stored and sent to the run's user,
 *   the run shows `awaiting_approval`, and the call waits for an answer, a cancel, the
 *   expiry or the run ending. SV-04 offers `secret_request` to every bot of the run's user
 *   (the loop's `ALWAYS_OFFERED_TOOLS`), since adding a secret is the user's own action on
 *   the card; a routine is offered it only if its frozen tools name it, and is refused
 *   then (SEC-33).
 * - **Who gets the card** is always the user the run acts for (INV-03): a subagent's call is
 *   its parent run's, with that run's taint (INV-10). A routine runs unattended, so it is
 *   refused, as an approval it can't ask for is (H-30, SEC-33).
 * - **The value goes straight into the vault** under that user (`user_secret`), which
 *   registers it for redaction (SEC-23). It is never in an event, the trace, a log line or
 *   the model's context: the model gets the handle and the label. SV-04: a request with an
 *   `item` instead takes `values` and becomes a `vault_items` row through `vault.add`'s own
 *   path (`createVaultAdd`), and the model gets only its handle, name and type.
 * - **A handle is bound to the use the card showed.** `reveal` gives the value only to a
 *   caller naming that same destination (H-62's tools), and to nobody else.
 * - **Rate limit:** one pending request per run, and `MAX_SECRET_REQUESTS_PER_RUN` in all,
 *   so an injected run can't keep asking until a tired user types something in.
 * - **OB-92: a sudo password for a terminal.** A `terminal` use has the node type the
 *   value once into a terminal session (RA-19), then Enter, and stores nothing: no vault
 *   entry, no handle, and the model gets `{"entered":true}`.
 *   - *Whose session:* one this run, or this bot in this conversation, opened (the Hub's
 *     `TerminalSessions` record, never the model's word), on a device the user owns
 *     (INV-12, INV-26: a shared device is refused), with the bot still on the host and the
 *     device's live policy not denying a command there (the same verdict a `terminal_send`
 *     gets; the card is the person's answer to an `ask`).
 *   - *What reads it:* the node is the trusted consumer (`terminal.secret`). When the card
 *     is raised it probes the session: its foreground must be the system's setuid sudo,
 *     waiting with echo off and with no other reader, and the card shows that sudo's own
 *     command line. On submit it checks the same again, and that it is the same sudo (pid,
 *     start time, command line), in the same turn as the write. Linux only.
 *   - *Where it stands:* the request is `submitting` while the node answers, so a cancel or
 *     the expiry can't call it "nothing typed"; an answer lost after the value left the
 *     Hub is `unknown` (`delivery_unknown`), and the card says it may have been typed.
 *   - *Round 2 (Sol's re-review of #556):* sent only to a node whose hello names
 *     `terminal.secret` (OB-96 retired the live model-trust read); the card's
 *     command is the whole cmdline, shell-quoted, or no card; a probe that raised no card
 *     counts against the run's cap.
 *   - *Final round (Sol's final review of #556):* the trust read is the model that emitted
 *     the call, fixed when it is dispatched (a parallel subagent's fallback moves the run's
 *     shared model); a command the Hub's scrubber would change gets no card; failed probes
 *     count in the one check every card passes, terminal or not.
 *   - The value is masked in that session's output at any length (`TerminalSessions`) and
 *     Hub-wide from 8 characters (SEC-23), and is in no row, event, trace step, audit hash
 *     or log line: only in the one `terminal.secret` the Hub sends the node.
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
import { secretsRepo } from "./repo.ts";
import {
  SECRET_STORE_TOOL,
  type SecretStore,
  type StoreBackend,
} from "./store.ts";
import { createRunSudoStore } from "./sudo-store.ts";

/** How long the user has to answer a card. Typing a key may mean finding it first. */
export const SECRET_REQUEST_TTL_MS = 10 * 60_000;
/** Requests one run may raise in all. */
export const MAX_SECRET_REQUESTS_PER_RUN = 3;
/** The vault `kind` a submitted value is sealed under. */
export const USER_SECRET_KIND = "user_secret";

export interface SecretsOptions {
  storage: Pick<Storage, "db" | "runs" | "approvals" | "audit" | "bots">;
  stream: Pick<EventStream, "commit">;
  vault: Pick<Vault, "put" | "get" | "delete">;
  /** The run user's devices, to turn the device name a `file` use gives into its id. */
  devices: (userId: UserId) => Pick<DeviceDirectory, "resolve">;
  /**
   * H-63: the external-store write, when the Hub's machine credentials can make one. Absent
   * means a `store` use is refused, so a bot never promises a save the Hub can't make.
   */
  store?: {
    /** The Hub owner: the machine's credentials are theirs (H-19, INV-03). */
    ownerId: UserId;
    available: (backend: StoreBackend) => boolean;
    save: SecretStore["save"];
  };
  /**
   * OB-92: typing a password into a terminal session a run opened. Absent means a
   * `terminal` use is refused, so a bot never shows a card the Hub can't honour.
   */
  terminal?: {
    /** `addSecret`: the session-scoped mask for a typed value, of any length (SEC-23). */
    sessions: Pick<TerminalSessions, "find" | "addSecret">;
    /**
     * The device as `userId` reaches it (INV-12): its name, and whether they own it (not
     * only have it shared with them). Null when they can't reach it at all.
     */
    device: (
      userId: UserId,
      deviceId: DeviceId,
    ) => { name: string; owned: boolean } | null;
    /**
     * The device's live node: its own sandbox ceiling (SB-04) and its `terminal.secret`.
     * Null when it isn't connected.
     */
    node: (deviceId: DeviceId) => {
      maxSandboxMode?: SandboxMode | undefined;
      /**
       * The node's hello named `terminal.secret` (`NODE_FEATURE_TERMINAL_SECRET`). False:
       * the Hub answers `unsupported` itself and sends nothing (an older node would count
       * the unknown method as an invalid frame against its connection).
       */
      terminalSecret: boolean;
      request: (
        method: "terminal.secret",
        params: unknown,
        options: { timeoutMs: number },
      ) => Promise<unknown>;
    } | null;
    /**
     * The policy's verdict on a call now, asking no one (the approvals service's
     * `policyVerdict`): the same one a `terminal_send` there would start from.
     */
    policy: (call: CallToAuthorize) => {
      decision: "allow" | "ask" | "deny";
      reason?: string;
    };
    /** How long the node has to answer. Default 15 s. */
    timeoutMs?: number;
  };
  /**
   * OB-95: run-scoped sudo password held in memory for a run on a device the user owns.
   * Absent means `use: { kind: "sudo" }` is refused, so a bot never shows a card the Hub
   * can't honour.
   */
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
    /** Whether at least one connected client of `userId` advertises `secret.sudo`. */
    clientSupports: (userId: UserId) => boolean;
    /**
     * SV-12: the sudo password the user saved in the Vault for this device that this bot
     * may use (the item's bot list, status and expiry apply, and the use is recorded), or
     * null. Absent: every sudo request shows a card.
     */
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
      /** SV-04: what the model may know of a vault item it had the user add. */
      name?: string;
      type?: VaultTypedItemType;
    }
  | { status: "cancelled" | "expired" }
  /** OB-92: the value was typed into the terminal; nothing was stored. */
  | { status: "entered" }
  /** OB-92: the Hub or the node refused to type it, after the user answered. Nothing was. */
  | { status: "refused"; code: string; message: string }
  /** OB-92: the node's answer was lost after the value left the Hub: it may have been typed. */
  | { status: "delivery_unknown" }
  /** OB-95: the run-scoped sudo password is held in Hub memory until the run ends. */
  | { status: "sudo_set"; deviceName: string };

/** What a waiting terminal request needs at submit time: the run's own reach. */
interface TerminalWait {
  bot: Bot;
  allowedDevices: "all" | readonly DeviceId[];
  signal: AbortSignal;
  tainted: boolean;
  ceiling?: SafetyPreset | undefined;
  /**
   * The model that emitted the `secret_request` call, fixed when the request is made (Sol's
   * final review of #556): the run's shared fallback may name another one by submit.
   */
  model?: string | undefined;
  /** The sudo the card was raised for: the node types only into this same one. */
  expect: SudoProcess;
}

/** OB-95: what a waiting run-scoped sudo request needs at submit time. */
type SudoWait = Omit<TerminalWait, "expect">;

/** OB-92: a terminal check that failed, in words the bot and the card can both use. */
interface TerminalRefusal {
  code: string;
  message: string;
}

/** The `terminal.secret` answer, checked: the node's word is still parsed (INV-11). */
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

/**
 * Where a use sends the value, as one comparable key: two uses with the same key send it to
 * the same place. A provider's host is the preset's fixed one when it names none, and an
 * `http` host's port 443 is the default it would get anyway.
 */
function destination(use: SecretUse): string {
  switch (use.kind) {
    case "provider": {
      // The tool builds its comparison from `new URL(baseUrl).host`, which drops a default
      // `:443`; strip it here too, so a card that named `:443` is still usable (H-62 review).
      const host = (
        use.host ?? (use.preset ? presetHost(use.preset) : null)
      )?.replace(/:443$/, "");
      return JSON.stringify(["provider", host ?? null]);
    }
    case "http":
      return JSON.stringify(["http", use.host.replace(/:443$/, "")]);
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

/** The use in words, for the model. */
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

/** Characters that need no quoting in a POSIX shell word. */
const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;
/**
 * Characters that would hide, reorder or break the line if shown raw: controls, format
 * characters (bidi, zero-width), line and paragraph separators, every space but U+0020,
 * variation selectors and the blank fillers (the same set the UI's `visible` escapes).
 */
const UNSHOWABLE =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Variation_Selector}\u115f\u1160\u2800\u3164\uffa0]|\u034f/u;

/**
 * One argument as a POSIX shell word, so the card shows where each one starts and ends:
 * as is when it needs no quoting, in single quotes otherwise, and in `$'…'` with every
 * unshowable character escaped when it holds one (bash's ANSI-C quoting).
 */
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

/**
 * OB-92: the command line a card shows: the waiting sudo's own `/proc/<pid>/cmdline`, as
 * the node read it, never the model's text. Each argument shell-quoted, so boundaries and
 * hidden characters show. Never clipped and never redacted, since a card that hides part
 * of what runs as root is worse than none, so the card is refused instead:
 * - `too_long` when it is longer than `MAX_TERMINAL_COMMAND_CHARS` (Sol's re-review);
 * - `has_secret` when the Hub's scrubber would change it at all: it holds a value the Hub
 *   masks (SEC-23), which the card can't show (Sol's final review of #556).
 */
export function cardCommand(
  logger: Pick<Logger, "scrub">,
  cmdline: readonly string[],
): { command: string } | { refused: "too_long" | "has_secret" } {
  const line = cmdline.map(shellQuote).join(" ");
  if (line.length > MAX_TERMINAL_COMMAND_CHARS) return { refused: "too_long" };
  if (logger.scrub(line) !== line) return { refused: "has_secret" };
  return { command: line };
}

/** OB-92: what the bot passes as `use` to type a password into a terminal session. */
const TerminalUseArg = z
  .object({
    kind: z.literal("terminal"),
    sessionId: z.string().min(1).max(64),
  })
  .strict();

/** OB-95: what the bot passes as `use` to hold a sudo password in memory for the run. */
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
    /** Where the value is used. Absent when the bot asks for a vault item (`item`). */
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
    /** SV-04: the vault item to add, instead of a value bound to one use. */
    item: VaultRequestForm.optional(),
  })
  .refine(
    (a) => (a.use === undefined) !== (a.item === undefined),
    "a use or an item, not both",
  );

type ToolInput = z.infer<typeof ToolArgs>;
/** SV-04: one card's item form, as the protocol schema gives it. */
type VaultRequest = z.infer<typeof VaultRequestForm>;

/**
 * SV-04, SV-11: the card's item with what it may be used for resolved once. A known service
 * fixes the hosts and env name (any the model named is ignored, so a card can't widen where
 * the key goes). With no known service the card asks only for a name and a key: the fields
 * are left for the key itself to say, and hosts are bound on first use. A string names what
 * is wrong, without the field's value.
 */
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
          // The model's `envName` is ignored even here: the catalogue's own name is used.
          envName: known.env,
        };
      }
      // SV-11: no service named, or "custom". A name and a key are all the card asks for;
      // the Hub detects the service from the key and the name when it is submitted.
      return {
        type: "api_key",
        ...(item.name !== undefined ? { name: item.name } : {}),
      };
    }
    case "login":
      if (!item.sites || item.sites.length === 0) {
        return "a login needs at least one site";
      }
      return item;
    case "card":
      return item;
  }
}

/** SV-04: the name a chat-added item gets when the bot named none. */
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

export function createSecrets(options: SecretsOptions) {
  const { storage, stream, vault, logger } = options;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? SECRET_REQUEST_TTL_MS;
  const repo = secretsRepo(storage.db);
  // SV-04: a card's values go through `vault.add`'s own path, so a chat-added item is
  // built, validated and sealed exactly as a Settings-added one.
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
  // OB-95: run-scoped sudo credentials, memory only, zeroed on run end or Hub shutdown.
  const sudoStore = createRunSudoStore({
    runs: storage.runs,
    registerLoggerSecret: (value) => logger.addSecret(value),
  });
  const terminalTimeoutMs = options.terminal?.timeoutMs ?? 15_000;
  /**
   * OB-92: probes a run sent the node that raised no card, by run. They count against
   * `MAX_SECRET_REQUESTS_PER_RUN` with the cards it raised, so a run can't make the node
   * scan `/proc` without bound. Memory only and bounded: a run's limit is a run's.
   */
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

  // Nothing waits on a request from before this process: cancel them, so no card stays open.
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
      // An approval of the same run may still be waiting: the run keeps waiting with it.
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

  /**
   * Settles a pending request from the Hub's side (expiry, the run ending, a restart). OB-92:
   * a terminal password being typed (`submitting`) is not settled here: the call keeps
   * waiting for the node's answer, so the card never says "nothing was typed" while it may
   * have been.
   */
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

  /** The use the card shows, from the model's arguments; a string names what is wrong. */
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
        // H-63 review 5: trim here, once, so the name on the card and the name written
        // agree (the store trims defensively, but the card is built from this).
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

  /**
   * OB-92: the session a caller may type a password into, or why not: the Hub's own checks,
   * made when the card is raised and again on submit (a session can close, a device be
   * unshared, a bot be sandboxed or a policy changed while the card waits). The same
   * refusal for a missing session and someone else's (PR-29).
   */
  const terminalTarget = (
    sessionId: string,
    caller: {
      userId: UserId;
      botId: BotId;
      runId: RunId;
      conversationId: ConversationId;
      callId: SecretRequest["callId"];
    },
    wait: Omit<TerminalWait, "expect">,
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
    // INV-12/INV-26 (OB-92): a password goes only to a device the user owns, never one
    // shared with them: its owner's shell is not theirs to type a password into.
    const device = terminal.device(caller.userId, record.deviceId);
    if (!device?.owned) {
      return {
        code: "forbidden",
        message:
          "a password can be typed only into a terminal on a device you own",
      };
    }
    const node = terminal.node(record.deviceId);
    if (!node) {
      return { code: "device_offline", message: "the device is not online" };
    }
    // Item 6 of Sol's re-review: an older node is never sent the method.
    if (!node.terminalSecret) {
      return {
        code: "unsupported",
        message:
          "this device's node can't take a password from the card; update it",
      };
    }
    // RA-19/INV-26: a terminal runs on the host only. The same inputs as the pipeline's own
    // resolution: the bot as it is now, the device's owner and the node's ceiling.
    const bot = storage.bots.getVisible(caller.userId, caller.botId);
    if (!bot) {
      return { code: "forbidden", message: "the bot is no longer available" };
    }
    const sandbox = resolveSandboxMode({
      bot,
      userId: caller.userId,
      deviceOwnerId: caller.userId,
      ceiling: node.maxSandboxMode,
    });
    if (sandbox.mode !== "host") {
      return {
        code: "sandbox_confined",
        message:
          "this bot runs in a sandbox, and a terminal session runs on the host",
      };
    }
    // Sol's review of #556: the device's live policy, as a `terminal_send` there would get
    // it. No terminal text goes in: the policy needs the tool, the device and the risk.
    let verdict: ReturnType<NonNullable<SecretsOptions["terminal"]>["policy"]>;
    try {
      verdict = terminal.policy({
        userId: caller.userId,
        bot,
        runId: caller.runId,
        tool: terminalSendTool.spec,
        args: {},
        deviceId: record.deviceId,
        risk: terminalSendTool.spec.risk,
        tainted: wait.tainted,
        ...(wait.ceiling ? { ceiling: wait.ceiling } : {}),
        callId: caller.callId,
        signal: wait.signal,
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
    return {
      sessionId: record.sessionId,
      deviceId: record.deviceId,
      sessionRunId: record.runId,
      node,
    };
  };

  /**
   * OB-95: the device a run may hold a run-scoped sudo password for, or why not. Runs at
   * request time and again at submit time (same gates as OB-92, plus node `shell.sudo` and
   * client `secret.sudo`).
   */
  const sudoTarget = (
    deviceArg: string,
    caller: {
      userId: UserId;
      botId: BotId;
      runId: RunId;
      conversationId: ConversationId;
      callId: SecretRequest["callId"];
    },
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
    if (!device?.owned) {
      return {
        code: "forbidden",
        message: "a sudo password can be used only on a device you own",
      };
    }
    const node = sudoCfg.node(deviceId);
    if (!node) {
      return { code: "device_offline", message: "the device is not online" };
    }
    if (!node.shellSudo) {
      return {
        code: "unsupported",
        message:
          "this device's node doesn't support run-scoped sudo (shell.sudo); update it",
      };
    }
    if (opts.requireClient && !sudoCfg.clientSupports(caller.userId)) {
      return {
        code: "unsupported",
        message:
          "no connected client supports the sudo password card (secret.sudo); update your client first",
      };
    }
    const bot = storage.bots.getVisible(caller.userId, caller.botId);
    if (!bot) {
      return { code: "forbidden", message: "the bot is no longer available" };
    }
    const sandbox = resolveSandboxMode({
      bot,
      userId: caller.userId,
      deviceOwnerId: caller.userId,
      ceiling: node.maxSandboxMode,
    });
    if (sandbox.mode !== "host") {
      return {
        code: "sandbox_confined",
        message: "this bot runs in a sandbox, and sudo runs on the host only",
      };
    }
    let verdict: ReturnType<NonNullable<SecretsOptions["sudo"]>["policy"]>;
    try {
      verdict = sudoCfg.policy({
        userId: caller.userId,
        bot,
        runId: caller.runId,
        tool: shellTool.spec,
        args: {},
        deviceId,
        risk: shellTool.spec.risk,
        tainted: wait.tainted,
        ...(wait.ceiling ? { ceiling: wait.ceiling } : {}),
        callId: caller.callId,
        signal: wait.signal,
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
    return { deviceId, deviceName: device.name };
  };

  /** Sends `terminal.secret`; the answer parsed, or a refusal / `unknown` for a lost one. */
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
      // A node that predates OB-92, or refused the frame's shape, never ran the handler.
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
    // The node wrote, but can't say sudo read it: the same as a lost answer.
    if (!answer.data.ok && answer.data.code === "delivery_unknown") {
      return { ...answer.data, lost: true };
    }
    return answer.data;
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
    // Nothing happens until the user types into the card: the card is the consent.
    risk: "read",
  });

  const tool: HubTool = {
    def: toolDef,
    source: "hub",
    // The result is the Hub's own text and the label the model wrote.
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
      // SV-04: an item request is a card with fields, and its use is the vault. Anything
      // the model named for `hosts`/`envName` of a known service is replaced by
      // `itemFrom`, so the card can't widen where the key may go.
      const item =
        parsed.data.item === undefined ? undefined : itemFrom(parsed.data.item);
      if (typeof item === "string") {
        return toolError("invalid_args", `secret_request: ${item}`);
      }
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
          allowedDevices: ctx.allowedDevices ?? ctx.bot.allowedDevices,
          signal: ctx.signal,
          tainted: ctx.tainted,
          ceiling: ctx.ceiling,
          model: ctx.model,
        };
        const caller = {
          userId,
          botId: ctx.bot.id,
          runId,
          conversationId: ctx.conversationId,
          callId: ctx.callId,
        };
        const target = sudoTarget(parsed.data.use.device, caller, reach, {
          requireClient: false,
        });
        if ("code" in target) {
          return toolError(target.code, `secret_request: ${target.message}`);
        }
        // OB-95: if this run (or its same-bot parent) already holds a sudo password for
        // this device, return immediately with no new card and no cap charge.
        if (sudoStore.has(userId, runId, ctx.bot.id, target.deviceId)) {
          return {
            status: "ok",
            output: `Already have the sudo password for "${target.deviceName}" for this run. Run your sudo commands with \`shell\` (or a terminal session this run opened) and BokyBot will type it automatically whenever sudo asks.`,
            truncated: false,
          };
        }
        // SV-12: a sudo password the user saved in the Vault for this device serves the
        // run with no card, past the same gates a card's would (`sudoTarget` above, and
        // again by the pipeline on every call). Only while the run holds nothing for the
        // device: once one was retired (sudo rejected it, an anomaly, the cap) the run
        // asks a person, so a wrong saved password is never retried on its own.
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
        // No connected client can render the sudo card: refuse cleanly without a card.
        if (!options.sudo?.clientSupports(userId)) {
          return toolError(
            "unsupported",
            "secret_request: no connected client supports the sudo password card (secret.sudo); update your client first",
          );
        }
        sudoWait = reach;
        use = {
          kind: "sudo",
          deviceId: target.deviceId,
        };
      } else if (typeof parsed.data.use === "object") {
        // OB-92: the session and its device come from the Hub's record, never the model.
        const reach: Omit<TerminalWait, "expect"> = {
          bot: ctx.bot,
          allowedDevices: ctx.allowedDevices ?? ctx.bot.allowedDevices,
          signal: ctx.signal,
          tainted: ctx.tainted,
          ceiling: ctx.ceiling,
          // The emitting model's live trust (the pipeline binds it), never the run's
          // model in use at submit.
          model: ctx.model,
        };
        const caller = {
          userId,
          botId: ctx.bot.id,
          runId,
          conversationId: ctx.conversationId,
          callId: ctx.callId,
        };
        const target = terminalTarget(parsed.data.use.sessionId, caller, reach);
        if ("code" in target) {
          return toolError(target.code, `secret_request: ${target.message}`);
        }
        // OB-95: while this run (or its same-bot parent, which opened the session) holds
        // a sudo password for the device, the session's own calls type it, once per sudo,
        // with the same checks (`terminal_read`): no card, no cap charge, and no second
        // way to type it here (a sudo asking again after a wrong password must not be).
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
        // Counted first (the same budget as the check before any card is made), so a
        // refused probe doesn't spend a node round trip on a run that can't ask anyway.
        const early = repo.countForRun(userId, runId);
        const asked =
          early.total + (failedProbes.get(probeKey(userId, runId)) ?? 0);
        if (early.pending > 0 || asked >= MAX_SECRET_REQUESTS_PER_RUN) {
          return toolError(
            "rate_limited",
            early.pending > 0
              ? "secret_request: one secret request at a time; wait for the user's answer"
              : `secret_request: this run already asked for ${MAX_SECRET_REQUESTS_PER_RUN} secrets; it asks no more`,
          );
        }
        // No card for a session that isn't asking: the node checks that sudo is in its
        // foreground, waiting for its password, and names its real command line.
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
        // OB-95: steer a bot that would write a sudo password to a file (in its workspace the
        // model could read it) to `use: { kind: "sudo" }`. A keyword nudge, not a protection:
        // a file request that doesn't say "sudo" is not caught, and needs none to be harmful.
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
        // The args' refine guarantees a `use` here; keep the check so a direct call
        // can't slip past it.
        if (parsed.data.use === undefined) {
          return toolError(
            "invalid_args",
            "secret_request: a use or an item is needed",
          );
        }
        use = useFrom(
          parsed.data,
          parsed.data.use,
          userId,
          ctx.bot.allowedDevices,
        );
        if (typeof use === "string") {
          return toolError("unknown_device", `secret_request: ${use}`);
        }
      }
      // H-63: an external store write is the Hub owner's (the machine credentials are), and
      // only where the Hub is configured to make it. Refuse before the card is shown, so a
      // bot never shows a card it can't honour.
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
        // The fields, never their values.
        const where = [
          ...new Set(candidate.error.issues.map((i) => i.path.join("."))),
        ].join(", ");
        return toolError(
          "invalid_args",
          `secret_request: invalid arguments at: ${where}`,
        );
      }
      // Counted and created with no await between, so two calls of one turn can't both pass.
      // One budget for every card attempt of the run (Sol's final review of #556): the
      // cards it raised and its terminal probes that raised none.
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
        // OB-95: held in Hub memory for this run; model never sees the value.
        return {
          status: "ok",
          output: `The user provided their sudo password for "${answer.deviceName}" for this run. BokyBot holds it in memory until this run ends and will type it automatically whenever sudo asks in \`shell\` (or a terminal session you open) on that device. You never see the value.`,
          truncated: false,
        };
      }
      if (answer.status === "entered") {
        // OB-92: that it was typed, and nothing of it.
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
        // SV-04: an item's result is its handle, name and type and nothing else.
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

  const notFound = () => new RpcError(ErrorCode.NotFound, "not found");

  /**
   * H-63: save a handle bound to a `store` use into the operator's external secret store.
   * The destination comes from the card's binding, never from the model: the tool takes only
   * a handle, so a run can't write a secret to a store or name the card didn't show. Owner
   * only, always asks (the approval policy forces it).
   */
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
          // Always sent to the operator for approval (H-63): the policy forces an ask.
          risk: "write",
        }),
        source: "hub",
        // The result is the Hub's own text; it never carries the value.
        taints: false,
        // H-63 review 5: a member isn't offered the tool at all, so the loop can't raise an
        // approval card for a call run() would refuse as the wrong user (only friction).
        offeredTo: (userId) => userId === options.store?.ownerId,
        // H-63 review 4: an informed card, never the value: label, backend and name only.
        // H-63 review 2: looked up as the caller, not the configured owner, so a member's
        // card never names the owner's secret (INV-03); a non-owner gets the generic text.
        summarize(args, userId) {
          const store = options.store;
          const parsed = z.object({ handle: SecretHandle }).safeParse(args);
          const secret =
            store && userId === store.ownerId && parsed.success
              ? repo.getSecret(userId, parsed.data.handle)
              : null;
          if (secret?.use.kind !== "store") return "Save a secret to a store";
          // Quoted with JSON, not bare quotes (H-63 review): a label or name holding a
          // `"` can't make the card read as a different destination.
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
          // The handle's own use is the one the card showed, so no second check is needed
          // (H-63 review 10): read the value straight from the vault.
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
            // Names what failed, never the value (AGENTS.md §4).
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

  /**
   * The request if its card can still be answered: pending, waited on, and in time.
   * Otherwise settles what is left of it and returns the status it ended in.
   */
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
    // Someone else's request reads exactly like a missing one (PR-29).
    if (!request) throw notFound();
    // OB-92: a password being typed takes no second answer and no cancel.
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

  /** A request's status, and its delivery when it has one (OB-92). */
  const outcome = (
    request: SecretRequest,
  ): { status: SecretRequestStatus; delivery?: SecretDelivery } => ({
    status: request.status,
    ...(request.delivery !== undefined ? { delivery: request.delivery } : {}),
  });

  /**
   * OB-92: has the node type a submitted password into its terminal session, once, and
   * stores nothing. The request is `submitting` first (a compare-and-set, so a second submit
   * sends nothing); the Hub's checks are made again, and the node checks once more that the
   * sudo the card named is still the one waiting, in the same turn as the write.
   * - A refusal before the value leaves the Hub, or the node's own refusal: `not_entered`.
   * - The node's "typed": `entered`.
   * - No answer once the value left: `unknown`. It may have been typed, and the card and
   *   the bot are told so (`delivery_unknown`), never "nothing was typed".
   */
  const enterTerminal = async (
    userId: UserId,
    request: SecretRequest,
    use: Extract<SecretUse, { kind: "terminal" }>,
    waiter: { settle: (a: Answer) => void; terminal?: TerminalWait },
    value: string,
  ): Promise<{ status: SecretRequestStatus; delivery?: SecretDelivery }> => {
    // The node takes the value and the Enter in one write of at most the protocol's cap.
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
      const now_ = repo.getRequest(userId, request.id);
      return now_ ? outcome(now_) : { status: "expired" };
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
    // SEC-23: masked from now on should a program echo it. The session's own mask takes a
    // value of any length (Sol's re-review of #556): the pipeline applies it to every
    // result of this session, raw and cleaned, before the trace, the model or a log sees
    // it. The Hub-wide mask (logs, every scrub) keeps its 8-character floor, since a short
    // value there would mask that string in every other run and log line; it is added too,
    // for a value long enough. Neither is released: a run may read the session for hours.
    options.terminal?.sessions.addSecret(
      target.deviceId,
      target.sessionId,
      value,
    );
    logger.addSecret(value);
    // INV-20: a row of its own, with no `argsHash`: a hash of a short password is a
    // guessable copy of it.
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

  /**
   * OB-95: holds a sudo password in memory for the run, zeroed when it aborts, and audits
   * only that it did (INV-20: never the value or a hash). False, with nothing held, when
   * the run is no longer live. A card's submit and a Vault-saved one (SV-12) both use it.
   */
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
      {
        once: true,
      },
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

  /**
   * OB-95: stores a submitted sudo password in Hub memory for the run (never DB, never
   * logs, never audit text, never model). Re-checks all gates at submit time, zeros on
   * run abort/end, and records only `status`/`delivery` on the `secret_requests` row.
   */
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

    // Record status/delivery in the DB row atomically first (CAS from pending), so a
    // concurrent second submit cannot double-set or race.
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

          // SV-04: a request with an `item` takes that item's values, and nothing else.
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
            // SV-11: the person may name the key on the card; the request's name is the
            // fallback. The fields the card showed are re-resolved by `resolveFields`, so a
            // modified client can't widen a known service's hosts or env name.
            const fields: VaultItemFields = {
              name: p.name ?? item.name ?? itemName(item),
              bots: "all",
              ...(item.service !== undefined ? { service: item.service } : {}),
              ...(item.hosts !== undefined ? { hosts: item.hosts } : {}),
              ...(item.envName !== undefined ? { envName: item.envName } : {}),
              ...(item.sites !== undefined ? { sites: item.sites } : {}),
            };
            // The request and the item land together, or not at all.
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
            // The model learns the handle, the name and the type, never a value.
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
          const secret = p.secret;
          if (secret === undefined) {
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
              secret,
            );
          }
          if (request.use.kind === "sudo") {
            return submitSudo(
              userId,
              request,
              request.use,
              found.waiter,
              secret,
            );
          }
          let handle = "";
          // The answer, the vault entry and its binding are written together, or not at all.
          const settled = stream.commit((emit) => {
            const s = repo.resolve(userId, request.id, "submitted", now());
            if (!s) return null;
            try {
              handle = vault.put(userId, USER_SECRET_KIND, secret);
            } catch (e) {
              // Names the field, never the value (AGENTS.md §4).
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
          // Only a secret a card filled: a provider's key is removed with its provider.
          if (!repo.getSecret(userId, p.handle)) return { deleted: false };
          // The binding row goes with the vault entry (ON DELETE CASCADE).
          return { deleted: vault.delete(userId, p.handle) };
        },
      },
    },
  };

  return {
    tool,
    ...(storeTool ? { storeTool } : {}),
    handler,
    /**
     * The value behind a handle of `userId`'s, for exactly the use it was given for (H-62's
     * tools): null for an unknown handle, someone else's, or any other destination. Use the
     * value at once and drop it.
     */
    reveal(userId: UserId, handle: string, use: SecretUse): string | null {
      const secret = repo.getSecret(userId, handle);
      if (!secret || destination(secret.use) !== destination(use)) return null;
      return vault.get(userId, handle);
    },
    /**
     * The use a handle is bound to, for its user (H-62's tools): null for an unknown handle
     * or someone else's. The caller may then `reveal` with exactly this use.
     */
    boundUse(userId: UserId, handle: string): SecretUse | null {
      return repo.getSecret(userId, handle)?.use ?? null;
    },
    /** Requests a call is waiting on, for tests and shutdown. */
    get pending() {
      return waiters.size;
    },
    /** OB-95: run-scoped in-memory sudo credential access for the tool pipeline. */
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
    /** OB-95: zeros and drops any sudo credentials held by a finished run. */
    clearRun(userId: UserId, runId: RunId) {
      sudoStore.clearRun(userId, runId);
    },
    /** Cancels every pending request and zeros all in-memory run sudo credentials. */
    close() {
      for (const [id, w] of [...waiters]) close(w.userId, id, "cancelled");
      sudoStore.clearAll();
    },
  };
}

export type Secrets = ReturnType<typeof createSecrets>;
