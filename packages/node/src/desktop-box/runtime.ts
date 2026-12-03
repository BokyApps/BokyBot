/**
 * RD-02: the container runtime a desktop box uses, behind one small interface so the
 * manager's tests never need podman or Docker.
 *
 * Detection and every command are argv arrays spawned without a shell. A command's stderr
 * may carry a registry URL, a token-shaped query or the person's own paths, so it is
 * clipped and never goes into a box view: the manager turns a failure into one fixed
 * sentence, and the raw text is only ever a debug line.
 */
import { spawn as spawnChild } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { DesktopRuntime } from "@bokybot/protocol";

/** The result of one runtime command; stdout is bounded by the caller's cap. */
export interface RunResult {
  code: number;
  stdout: Uint8Array;
  /** Cleaned and clipped; never shown to a person or a model. */
  stderr: string;
}

export interface RunOptions {
  /** Aborts the child (a stop, delete, or the call's own signal). */
  signal?: AbortSignal;
  /** Kills the child after this long. Default 2 minutes. */
  timeoutMs?: number;
  /** Bytes of stdout to keep; the child is killed past it. Default 4 MiB. */
  maxStdoutBytes?: number;
  /** Bytes of stdin to write. */
  stdin?: Uint8Array;
  /** Called with each stderr line (pulls report progress there). */
  onStderrLine?: (line: string) => void;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_STDOUT = 4 * 1024 * 1024;
const MAX_STDERR = 4096;
/** The exit code a command we killed for taking too long reports. */
const TIMED_OUT = 124;

/**
 * RD-04: a long-lived command whose stdin and stdout are a byte pipe (the CDP forwarder).
 * Node streams, so the bridge gets backpressure from `pipe()` rather than its own queue.
 * stderr is discarded: it is the runtime's text, and nothing reads it.
 */
export interface StreamProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  /** Resolves once the process has ended, however it ended. */
  readonly exited: Promise<void>;
  kill(): void;
}

/** A runtime binary, found or not. */
export interface RuntimeProbe {
  kind: DesktopRuntime;
  bin: string;
}

/**
 * Finds podman first, then Docker (FINDINGS consequence 1). `which` is injected so a test
 * controls what exists without this machine's toolchain leaking into an assertion.
 */
export function detectRuntime(
  which: (command: string) => string | undefined,
): RuntimeProbe | null {
  const podman = which("podman");
  if (podman !== undefined) return { kind: "podman", bin: podman };
  const docker = which("docker");
  if (docker !== undefined) return { kind: "docker", bin: docker };
  return null;
}

/** One runtime binary. The manager holds at most one. */
export class Runtime {
  readonly kind: DesktopRuntime;
  readonly bin: string;
  private readonly spawn: typeof Bun.spawn;

  constructor(probe: RuntimeProbe, spawn: typeof Bun.spawn = Bun.spawn) {
    this.kind = probe.kind;
    this.bin = probe.bin;
    this.spawn = spawn;
  }

  /** Runs `argv` with this runtime's binary first. */
  run(argv: readonly string[], options: RunOptions = {}): Promise<RunResult> {
    return runProcess([this.bin, ...argv], this.spawn, options);
  }

  /** RD-04: starts `argv` with this runtime's binary first, as a byte pipe. */
  open(argv: readonly string[]): StreamProcess {
    const child = spawnChild(this.bin, [...argv], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const exited = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      child.once("error", () => resolve());
    });
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      exited,
      kill: () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      },
    };
  }

  /** Runs a complete argv (a test's fake, or a helper). */
  runFull(
    argv: readonly string[],
    options: RunOptions = {},
  ): Promise<RunResult> {
    return runProcess([...argv], this.spawn, options);
  }
}

async function runProcess(
  argv: readonly string[],
  spawn: typeof Bun.spawn,
  options: RunOptions,
): Promise<RunResult> {
  const maxStdout = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT;
  const child = spawn([...argv], {
    stdin: options.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  let killedByUs = false;
  const kill = () => {
    if (killedByUs) return;
    killedByUs = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  };
  const timer = setTimeout(kill, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  timer.unref?.();

  const readStdout = async (): Promise<Uint8Array> => {
    const stdout = child.stdout;
    if (!(stdout instanceof ReadableStream)) return new Uint8Array(0);
    const reader = stdout.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxStdout) {
          kill();
          break;
        }
        chunks.push(value);
      }
    } catch {
      // A killed child's pipe ends with an error; the exit code is the answer.
    } finally {
      reader.releaseLock();
    }
    if (chunks.length === 0) return new Uint8Array(0);
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.byteLength;
    }
    return out;
  };

  const readStderr = async (): Promise<string> => {
    const stderr = child.stderr;
    if (!(stderr instanceof ReadableStream)) return "";
    const reader = stderr.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let text = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        for (;;) {
          const newline = pending.indexOf("\n");
          if (newline < 0) break;
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          options.onStderrLine?.(line);
          if (text.length < MAX_STDERR) text += `${line}\n`;
        }
      }
      if (pending !== "") {
        options.onStderrLine?.(pending);
        if (text.length < MAX_STDERR) text += pending;
      }
    } catch {
      // As above: the command's exit code is what the caller reads.
    } finally {
      reader.releaseLock();
    }
    return cleanStderr(text);
  };

  const stdout = readStdout();
  const stderr = readStderr();

  if (options.stdin !== undefined) {
    const sink = child.stdin;
    if (sink !== undefined && sink !== null && "write" in sink) {
      try {
        sink.write(options.stdin);
        await sink.end();
      } catch {
        // The child exited before reading; the exit code says so.
      }
    }
  }

  const code = await child.exited;
  clearTimeout(timer);
  const [out, errorText] = await Promise.all([stdout, stderr]);
  return {
    code: killedByUs ? TIMED_OUT : code,
    stdout: out,
    stderr: errorText,
  };
}

/** Control characters out; kept short. Not for display, only for a debug log. */
function cleanStderr(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x0a || code === 0x09 || (code >= 0x20 && code !== 0x7f)) {
      out += char;
    }
  }
  return out.slice(0, MAX_STDERR);
}

/** The image's `podman image exists` equivalent. */
export function imageExistsArgv(image: string): string[] {
  return ["image", "exists", image];
}

/** Pulls the image, reporting a percentage parsed from the runtime's progress lines. */
export async function pullImage(
  runtime: Runtime,
  image: string,
  onProgress: (percent: number | undefined) => void,
  signal?: AbortSignal,
): Promise<RunResult> {
  let best = 0;
  const result = await runtime.run(["pull", image], {
    ...(signal ? { signal } : {}),
    timeoutMs: 60 * 60_000,
    maxStdoutBytes: 64 * 1024,
    onStderrLine: (line) => {
      const percent = pullPercent(line);
      if (percent !== undefined && percent > best) {
        best = percent;
        onProgress(Math.min(percent, 99));
      }
    },
  });
  if (result.code === 0) onProgress(100);
  return result;
}

/**
 * A percentage from one progress line: `1.2GiB / 3.7GiB`, or Docker's `extracting …
 * 42%`. Undefined when the line carries no size or percentage, which is why the view
 * allows `pulling` with no number.
 */
export function pullPercent(line: string): number | undefined {
  const fraction =
    /(\d+(?:\.\d+)?)\s*(B|kB|KiB|MB|MiB|GB|GiB)\s*\/\s*(\d+(?:\.\d+)?)\s*(B|kB|KiB|MB|MiB|GB|GiB)/i.exec(
      line,
    );
  if (fraction) {
    const unit = (u: string) => {
      const lower = u.toLowerCase();
      if (lower === "b") return 1;
      if (lower === "kb") return 1_000;
      if (lower === "kib") return 1_024;
      if (lower === "mb") return 1_000_000;
      if (lower === "mib") return 1_048_576;
      if (lower === "gb") return 1_000_000_000;
      return 1_073_741_824;
    };
    const done = Number(fraction[1]) * unit(fraction[2] ?? "B");
    const total = Number(fraction[3]) * unit(fraction[4] ?? "B");
    if (total > 0) return Math.round((done / total) * 100);
  }
  const percent = /(\d{1,3})%/.exec(line);
  return percent ? Math.min(100, Number(percent[1])) : undefined;
}
