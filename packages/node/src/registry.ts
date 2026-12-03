import type {
  AttachmentMediaType,
  BotId,
  DeviceId,
  ErrorInfo,
  Platform,
  Risk,
  ToolCallId,
  ToolCallSandbox,
  ToolDef,
  ToolName,
  ToolResultStatus,
} from "@bokybot/protocol";
import { supportsPlatform } from "@bokybot/protocol";
import type { DesktopHandoff } from "./desktop-box/handoff.ts";
import type { PersonSession } from "./person.ts";

export type ProgressStream = "stdout" | "stderr" | "status";

/** What a tool handler gets besides its (already validated) arguments. */
export interface ToolContext {
  readonly callId: ToolCallId;
  /** This node's own device id (the call was checked against it). */
  readonly deviceId: DeviceId;
  /** The Hub's view of the call's risk. A handler may apply a stricter local floor. */
  readonly risk: Risk;
  /**
   * The Hub's confinement for a `sandboxed` or `scoped` run (SB-03, INV-26). Absent: the
   * call runs as this node's user. `files_*` and `sandbox` honour it; see `ToolCallSandbox`.
   */
  readonly sandbox?: ToolCallSandbox;
  /**
   * The bot the call belongs to (N-10), as the Hub asserted it. A tool that keeps per-bot
   * state (the browser's profiles) binds it to this id, so two bots never share one.
   * Absent: the call names no bot.
   */
  readonly bot?: BotId;
  /**
   * RD-01: this call's handover slot, for the `browser` tool's `ask_person`. A tool that
   * never uses it costs nothing; a tool that does gets the Hub's watch/input/finish routed
   * here by the call manager. Optional so a hand-made context (a test's) need not have one:
   * the browser then answers `unsupported` rather than pretending a person was asked.
   */
  readonly person?: PersonSession;
  /**
   * RD-05: this call's desktop hand-off slot, for the `desktop` tool's `ask_person`. The
   * Hub's `desktophelp.finish` is routed here by the call manager, like `person` above.
   */
  readonly desktop?: DesktopHandoff;
  /**
   * Aborted when the call is cancelled, times out, or the node shuts down. A handler must
   * stop work promptly (kill its child process, close its file) and may still return the
   * output it has so far: the node reports it with status `cancelled` or `timeout`.
   */
  readonly signal: AbortSignal;
  /**
   * Streams output to the Hub while the call runs. Best effort and coalesced into chunks
   * of at most `LIMITS.progressChunk`; at most `LIMITS.progressBytesPerCall` is sent per
   * call, after which the rest is dropped and the result carries `truncated: true`.
   */
  progress(stream: ProgressStream, data: string): void;
  /**
   * Registers a value this call received (SV-06: a vault login's fields) with the node's
   * redactor, before it goes near a log or a result. From then on, every output and
   * progress line is scrubbed of it raw and encoded (`redact.ts`).
   */
  registerSecret(value: string): void;
  /**
   * Registers a short card value this call received (SV-07: a security code, an expiry
   * `12/29`) that {@link registerSecret} would ignore as too short. It is matched only
   * where neither neighbour is a digit, so it goes in `CVC 739` and leaves `17390` and
   * `$7.39` alone (`redact.ts`).
   */
  registerDigits(value: string): void;
  /**
   * OB-95: out-of-band run-scoped sudo password for `shell` and `terminal_*` calls on a
   * host-mode device. Never in `args`, never logged, only typed after `checkSudoPrompt`.
   */
  readonly sudoSecret?: string;
}

/**
 * An image a tool saved to a file (U-23). The node reads the file and uploads it as an
 * attachment while the call runs; the `tool.result` then references the Hub's id instead of
 * carrying bytes. The path is the handler's own; the node reads exactly that file.
 */
export interface ToolImage {
  /** Absolute path to the image the tool wrote on this device. */
  path: string;
  mediaType: AttachmentMediaType;
  name?: string;
}

/** What a handler returns. The node adds `callId`, `durationMs` and truncation. */
export interface ToolOutput {
  status: ToolResultStatus;
  output: string;
  exitCode?: number;
  error?: ErrorInfo;
  /** Set it if the handler already cut the output (e.g. it stopped buffering). */
  truncated?: boolean;
  /** Images to upload as attachments: the tool saved the file, the result references it. */
  images?: ToolImage[];
  /**
   * OB-95: what a call that carried the run's sudo password did with it: how many times it
   * was typed, and whether the Hub should forget it (`ToolResultParams.sudo`).
   */
  sudo?: { entered: number; drop?: "rejected" | "anomaly" | undefined };
}

/** The validated arguments type of a tool defined with `defineTool`. */
export type ToolArgs<D extends ToolDef> = ReturnType<D["params"]["parse"]>;

export type ToolHandler<A> = (
  args: A,
  ctx: ToolContext,
) => ToolOutput | Promise<ToolOutput>;

export interface RegisterOptions {
  /**
   * Whether the tool's name goes into `node.hello.tools`. Default true. A tool that isn't
   * advertised can still be called (the Hub decides what it routes), so use `false` only
   * for things the Hub doesn't know about, such as test tools.
   */
  advertise?: boolean;
}

export interface RegisteredTool {
  def: ToolDef;
  handler: ToolHandler<unknown>;
  advertise: boolean;
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  register<D extends ToolDef>(
    def: D,
    handler: ToolHandler<ToolArgs<D>>,
    options: RegisterOptions = {},
  ): void {
    const name = def.spec.name;
    if (this.tools.has(name)) {
      throw new Error(`tool ${name} is already registered`);
    }
    this.tools.set(name, {
      def,
      handler: handler as ToolHandler<unknown>,
      advertise: options.advertise ?? true,
    });
  }

  /** The tool, if it exists and runs on `platform`. */
  find(name: string, platform: Platform): RegisteredTool | undefined {
    const tool = this.tools.get(name);
    return tool && supportsPlatform(tool.def.spec, platform) ? tool : undefined;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** Names for `node.hello.tools`: advertised tools that run on `platform`. */
  advertised(platform: Platform): ToolName[] {
    return [...this.tools.values()]
      .filter((t) => t.advertise && supportsPlatform(t.def.spec, platform))
      .map((t) => t.def.spec.name);
  }
}
