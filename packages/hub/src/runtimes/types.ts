/** DF-32: runtime brain adapter seam. All adapter outputs are untrusted child text. */
import type {
  BotId,
  ConversationId,
  Risk,
  RuntimeId,
  ToolResultStatus,
} from "@bokybot/protocol";
import type { AudioInputCapability } from "../providers/audio.ts";
import type { HubMcpEndpoint } from "./mcp.ts";

export interface RuntimeAdapter {
  readonly id: RuntimeId;
  detect(): Promise<RuntimeInstall>;
  authStatus(): Promise<RuntimeAuth>;
  signIn(mode: "device" | "link"): AsyncIterable<SignInStep>;
  models(accountId?: string): Promise<RuntimeModel[]>;
  usage(accountId?: string): Promise<RuntimeUsage | null>;
  audioInput?(
    model?: string,
    accountId?: string,
  ): Promise<AudioInputCapability> | AudioInputCapability;
  /**
   * True when this harness runtime ships a built-in native web search tool
   * (e.g., Antigravity `search_web`, Claude Code `WebSearch`, Codex Responses `web_search`,
   * Grok built-in search). Hub `web_search` is suppressed by default for native-capable
   * runtimes unless the user explicitly enables the Hub web search override.
   */
  readonly nativeWebSearch?: boolean;
  openSession(spec: SessionSpec): Promise<RuntimeSession>;
}

/** Intentional refusal carrying a user-safe Hub-authored message. */
export class RuntimeRefused extends Error {}

export interface RuntimeInstall {
  status: "managed" | "system" | "missing";
  path?: string;
  version?: string;
  update?: string;
}
export interface RuntimeAuth {
  status: "signed-in" | "signed-out" | "unknown";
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
  reasoning: string[];
  audioInput?: boolean;
}
export interface RuntimeUsage {
  windows: { name: string; usedPercent: number; resetsAt?: number }[];
}
export interface RuntimeApproval {
  tool: string;
  args: Record<string, unknown>;
  risk: Risk;
  summary?: string;
  ask?: "person" | "hub";
}
export type HarnessApprovals = "auto" | "yolo" | "hub";

export interface SessionSpec {
  accountId?: string;
  botId: BotId;
  conversationId: ConversationId;
  resumeId?: string;
  cwd: string;
  roots: string[];
  sandbox: RuntimeSandbox;
  hostAccess?: boolean;
  instructions: string;
  handoff?: string;
  mcp: HubMcpEndpoint;
  signal?: AbortSignal;
  model?: string;
  reasoning?: string;
  /** The bot's owner owns the harness account, and may let this run's user use the bot. */
  ownerOnly?: boolean;
  personTyped?: boolean;
  servedProxy?: boolean;
  isTaskRun?: boolean;
  isCoordinator?: boolean;
  isDelegation?: boolean;
  allowSwarm?: boolean;
  /**
   * True when the owner explicitly chose to override this harness's built-in web search
   * with the Hub `web_search` tool (defaults to false).
   */
  disableNativeWebSearch?: boolean;
  /**
   * True on externally-tainted cross-user runs (e.g. multi-user rooms): adapters MUST disable
   * native host shell/file/web tools and never pass bypass/skip-permission flags.
   */
  disableNativeTools?: boolean;
  approvals?: () => HarnessApprovals;
  approve(req: RuntimeApproval): Promise<"allow" | "deny">;
}

export interface RuntimeSandbox {
  writableRoots: string[];
  deny: string[];
  allowRead?: string[];
  denyWrite?: string[];
  readOnly?: string[];
}

export interface TurnInput {
  text: string;
  images?: { mediaType: string; bytes: Uint8Array; name: string }[];
  audio?: { mediaType: string; bytes: Uint8Array; name: string }[];
}

export interface RuntimeSession {
  readonly resumeId: string | undefined;
  turn(input: TurnInput, signal: AbortSignal): AsyncIterable<RuntimeEvent>;
  setModel(model: string, reasoning?: string): Promise<void>;
  close(): Promise<void>;
}

export type RuntimeEvent =
  | { type: "text"; text: string }
  | { type: "reset_text" }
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
      cacheWriteInputTokens?: number;
      reasoningTokens?: number;
      costUsd?: number;
    }
  | {
      type: "rate_limit";
      window: string;
      status: "allowed" | "warning" | "rejected";
      usedPercent?: number;
      resetsAt?: number;
    }
  | {
      type: "model_info";
      /** Concrete upstream model ID reported by the runtime/transcript, when available. */
      resolvedModel?: string;
      /** Effective reasoning effort applied by the runtime (`null` clears a skipped setting). */
      effectiveReasoning?: string | null;
    }
  | {
      type: "subagent_update";
      /** Native tool call ID or subagent thread ID. */
      agentId: string;
      /** Optional provider background task ID linked to `agentId`. */
      externalTaskId?: string;
      name?: string;
      role?: string;
      status?: "running" | "completed" | "failed" | "cancelled";
      model?: string;
      reasoning?: string;
      background?: boolean;
      receiverThreadIds?: readonly string[];
      agentsStates?: Readonly<
        Record<string, { status: string; message?: string | null | undefined }>
      >;
    }
  | { type: "warning"; message: string }
  | { type: "done" }
  | { type: "error"; message: string };

export interface RuntimeRegistry {
  get(id: RuntimeId): RuntimeAdapter | undefined;
  list(): RuntimeAdapter[];
  acquire?(id: RuntimeId, signal: AbortSignal): Promise<() => void>;
}
