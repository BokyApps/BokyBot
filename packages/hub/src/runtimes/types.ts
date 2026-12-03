/**
 * The runtime brain seam (DF-32, `docs/design/runtime-brains.md`): a bot whose brain is a
 * CLI agent runtime (Claude Code, Codex, an ACP agent) hands each turn to one of these
 * instead of the Hub's own model loop. The agent loop still owns the run: its rows, events,
 * cancel and answer. An adapter only drives the runtime and reports what it did.
 *
 * Everything an adapter reports came out of a model or off a child process: untrusted text.
 */
import type {
  BotId,
  ConversationId,
  Risk,
  RuntimeId,
  ToolResultStatus,
} from "@bokybot/protocol";
import type { HubMcpEndpoint } from "./mcp.ts";

export interface RuntimeAdapter {
  readonly id: RuntimeId;
  /** Where the runtime is installed and whether an update is offered (DF-33). */
  detect(): Promise<RuntimeInstall>;
  /** Signed in or not, with an account label only, never a credential (DF-38). */
  authStatus(): Promise<RuntimeAuth>;
  signIn(mode: "device" | "link"): AsyncIterable<SignInStep>;
  /** The runtime's own catalog, each model with the reasoning levels it really takes. */
  models(accountId?: string): Promise<RuntimeModel[]>;
  /** Usage windows, or null when the runtime exposes none (DF-38). */
  usage(): Promise<RuntimeUsage | null>;
  openSession(spec: SessionSpec): Promise<RuntimeSession>;
}

/**
 * A session the adapter refused on purpose, with a message written for the user. The loop
 * shows its text; any other error stays generic, since it may echo the child's output.
 */
export class RuntimeRefused extends Error {}

export interface RuntimeInstall {
  status: "managed" | "system" | "missing";
  path?: string;
  version?: string;
  /** A newer verified version, when one is offered (DF-33). */
  update?: string;
}

export interface RuntimeAuth {
  status: "signed-in" | "signed-out" | "unknown";
  /** The account's email, shown so a wrong account is visible. */
  account?: string;
}

export type SignInStep =
  | { kind: "code"; code: string; url: string }
  | { kind: "link"; url: string }
  | { kind: "done"; account?: string }
  | { kind: "error"; message: string };

export interface RuntimeModel {
  id: string;
  label?: string;
  /** The reasoning levels this model takes, lowest first. Empty: none can be chosen. */
  reasoning: string[];
}

export interface RuntimeUsage {
  windows: { name: string; usedPercent: number; resetsAt?: number }[];
}

/** One question the runtime asks before it runs a tool itself. The Hub decides. */
export interface RuntimeApproval {
  tool: string;
  args: Record<string, unknown>;
  risk: Risk;
  /** The runtime's own one-line description of the call, when it has one. */
  summary?: string;
}

export interface SessionSpec {
  accountId?: string;
  botId: BotId;
  conversationId: ConversationId;
  /** The runtime's native session id from this conversation's last turn: resume it. */
  resumeId?: string;
  /**
   * OB-98: the session's rules folder, where it starts: Hub-owned, per bot and user,
   * read-only to the runtime, holding the AGENTS.md (+ CLAUDE.md) the Hub wrote
   * from `instructions` just before this open (`rules.ts`). The bot's own folders are
   * `roots`, the first of them its working folder (DF-22/DF-31 rules).
   */
  cwd: string;
  roots: string[];
  /**
   * Enforce this in the runtime's own sandbox (DF-34), unless `hostAccess` is set: then the
   * runtime runs with its sandbox off and these limits don't apply.
   */
  sandbox: RuntimeSandbox;
  /**
   * OB-105 (Sarel 2026-11-28): the bot runs on the host, so the runtime's own OS sandbox is
   * off. True only when the bot's sandbox mode resolves to `host` for this run (INV-26: the
   * run's user owns the bot and the Hub, and the bot is not shared). Set by the harness
   * runner from the bot and the run, never from the wire; absent means sandboxed.
   */
  hostAccess?: boolean;
  /**
   * The bot's persona, the Hub's rules and its memories (DF-34 sets the order). OB-98:
   * already in `cwd/AGENTS.md`, which every harness the Hub ships loads itself; an adapter
   * sends it another way only for an agent not known to read that file (a custom ACP agent).
   */
  instructions: string;
  /**
   * DF-39: this conversation's recent messages, bounded, for a runtime that starts a new
   * session (no resume id, or the old one could not be loaded). Untrusted text.
   */
  handoff?: string;
  mcp: HubMcpEndpoint;
  model?: string;
  reasoning?: string;
  /**
   * True only when the Hub owner runs their own bot, shared with nobody. A subscription
   * login may not serve anyone else (Sarel 2026-10-28, DF-35/DF-36); absent means false.
   */
  ownerOnly?: boolean;
  /**
   * OB-99: true only for a chat turn a person typed into this conversation themselves (a
   * message, its queued follow-up, a widget send). False for a routine, a delegation, a
   * hand-off or order from another bot, a mail run and a bot served over the LLM proxy.
   * Set by the loop from the run's own provenance, never from the wire; absent means false.
   */
  personTyped?: boolean;
  /** Goes through the Hub's approvals: never answered by the runtime itself. */
  approve(req: RuntimeApproval): Promise<"allow" | "deny">;
}

export interface RuntimeSandbox {
  /** The bot's realpath'd roots: the only folders the runtime may write. */
  writableRoots: string[];
  /** Never read or written: the Hub's data dir (vault, config, database). */
  deny: string[];
  /** PR-355: re-allowed for reading inside `deny` (the bot's workspace in the data dir). */
  allowRead?: string[];
  /** Write denials, when they differ from `deny`. */
  denyWrite?: string[];
  /**
   * OB-98: readable, never writable, even inside `deny` (the session's rules folder in the
   * data dir). Each is in `allowRead` and `denyWrite` too, for a sandbox that has only those.
   */
  readOnly?: string[];
}

export interface TurnInput {
  text: string;
  /**
   * OB-47: images the user attached to this turn, in order. Bytes are the Hub's stored
   * bytes (already validated as one of the four raster types) and untrusted: an adapter
   * passes them to the model as images, never as text, and never writes them to a path.
   */
  images?: {
    mediaType: string;
    bytes: Uint8Array;
    name: string;
  }[];
}

export interface RuntimeSession {
  /** The native session id to store for this conversation, known once the turn has begun. */
  readonly resumeId: string | undefined;
  /** One turn. Ends with exactly one `done` or `error`; aborting `signal` interrupts it. */
  turn(input: TurnInput, signal: AbortSignal): AsyncIterable<RuntimeEvent>;
  setModel(model: string, reasoning?: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * What a turn reports, in order. `text` is a delta of the reply; text before a tool call is
 * narration. `narration` is text the adapter knows is not the answer (DF-36: a Codex message
 * before the turn's last). `tool_call`/`tool_result` are tools the runtime ran itself,
 * paired by `id`.
 */
export type RuntimeEvent =
  | { type: "text"; text: string }
  /**
   * OB-14: an image the runtime made itself (Codex's image generation). Raw bytes, untrusted:
   * the loop saves it through the attachment store, which checks its type, and attaches it.
   */
  | { type: "image"; bytes: Uint8Array }
  | { type: "narration"; text: string }
  | { type: "reasoning"; text: string }
  | {
      type: "tool_call";
      id: string;
      tool: string;
      args: Record<string, unknown>;
      risk: Risk;
    }
  | {
      type: "tool_result";
      id: string;
      status: ToolResultStatus;
      output: string;
    }
  | {
      type: "usage";
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens?: number;
    }
  /** DF-35: a subscription window's state as the runtime reported it (DF-38 gates on it). */
  | {
      type: "rate_limit";
      window: string;
      status: "allowed" | "warning" | "rejected";
      usedPercent?: number;
      resetsAt?: number;
    }
  | { type: "done" }
  | { type: "error"; message: string };

/** The adapters this Hub can run. Only these ids resolve; a bot naming another fails its run. */
export interface RuntimeRegistry {
  get(id: RuntimeId): RuntimeAdapter | undefined;
  list(): RuntimeAdapter[];
  /** DF-33: verify an install and hold updates until the turn closes. */
  acquire?(id: RuntimeId, signal: AbortSignal): Promise<() => void>;
}
