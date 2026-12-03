/**
 * The node's local append-only audit log (SEC-27, threat-model gap G1 / T2.09).
 *
 * The Hub keeps its own audit log (H-14, INV-20), but a compromised Hub can rewrite or
 * hide it. This log lives on the device, is written only by the node, and is what lets
 * the owner answer "what did this machine actually run?" after a Hub compromise. One
 * JSON object per line, appended and never rewritten (`O_APPEND`), mode 0600, in the
 * node's home beside `device.json`.
 *
 * What protects it, and what doesn't (SEC-27 review, PR #145): the `files_*` and
 * coding-CLI tools refuse the node's home (`protectedPaths`, INV-08), and another local
 * user can't write it (0600, checked on the opened descriptor). But the node's `exec`
 * tools (`shell`, `sandbox`, `browser`, `coding-cli`, MCP servers) run as the node's own
 * uid, so an allowed exec call can truncate or delete this file, and rewrite
 * `policy.json`. The log only survives a Hub compromise when the local floor keeps exec
 * tools out (`maxRisk` below `exec`, or each one in `denyTools`); otherwise it is a record
 * of an honest Hub's calls, not evidence against a hostile one. The real fix is privilege
 * separation (G2): threat model T2.09, T2.12.
 *
 * An entry carries the call's identity and the decision, never its arguments or output:
 * those may hold a secret. A failure to write is warned about and never crashes a call.
 * The log is bounded: it rolls over to `audit.log.1` once it would pass `maxBytes`, so a
 * flooding Hub can't fill the disk (which also means a flood of allowed calls can push
 * old entries out). If rotation keeps failing, the size bound no longer holds: the
 * entries keep landing in the current file rather than being lost.
 */
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  renameSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { Risk } from "@bokybot/protocol";
import { consoleLogger, type Logger } from "./log.ts";

export const AUDIT_FILE = "audit.log";
// Flags that don't exist on a platform (Windows) are 0, so they simply don't apply there.
/** Refuse to follow a symlink at the log's path (same pattern as the vault key, SEC-27). */
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
/** A line is dropped rather than written if it would exceed this (it never should). */
const MAX_LINE_BYTES = 16 * 1024;
/** Rotation defaults: a hostile or buggy Hub must not be able to fill the disk. */
const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
const DEFAULT_KEEP_FILES = 5;

export interface AuditEntry {
  v: 0;
  /** ISO timestamp, from the injected clock. */
  t: string;
  callId: string;
  tool: string;
  deviceId: string;
  risk: Risk;
  /** `allow` when the floor let it run, `deny` when the floor (or a rule) refused it. */
  decision: "allow" | "deny";
  /** For a denial: the rule that refused it. */
  reason?: string;
  /** For a finished call: how it ended. */
  status?: string;
  exitCode?: number;
  durationMs?: number;
}

/** What the call manager writes to. Injectable so tests need no real file. */
export interface AuditSink {
  record(entry: AuditEntry): void;
}

export class AuditError extends Error {
  /**
   * `insecure` when the log exists but isn't owner-only (a tampered log is worse than
   * none: the node must refuse); `unavailable` when it simply can't be opened (the Hub's
   * own log, H-14, still applies, so a node may run without it).
   */
  constructor(
    message: string,
    readonly kind: "insecure" | "unavailable",
  ) {
    super(message);
    this.name = "AuditError";
  }
}

export interface AuditOptions {
  platform?: NodeJS.Platform;
  uid?: number | undefined;
  now?: () => Date;
  /** Where a failed write is reported; the default warns on stderr (T2.09). */
  logger?: Logger;
  /** Overrides how a failed write is handled; the default warns through `logger`. */
  onError?: (error: unknown) => void;
  /** Rotate the log when the next entry would push it past this size. Default 10 MB. */
  maxBytes?: number;
  /** Rotated files kept (`audit.log.1` … `.N`); the oldest is dropped. Default 5. */
  keepFiles?: number;
}

/**
 * A failed audit write must not fail the call, but it must not be silent either: this
 * log is the node's only record that survives a Hub compromise (T2.09), so an operator
 * has to know when it stops working.
 */
function defaultOnError(logger?: Logger): (error: unknown) => void {
  const log = logger ?? consoleLogger("warn");
  return (error) =>
    log.warn(
      "could not write to this node's audit log; calls are no longer recorded on this device (SEC-27)",
      { error: error instanceof Error ? error.name : typeof error },
    );
}

/** Renames `from` to `to`, tolerating a missing `from` (early rotations have none yet). */
function roll(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") throw e;
  }
}

/**
 * Opens the log for append, creating it 0600, without following a final symlink
 * (`O_NOFOLLOW`; on Windows the flag is 0 and has no effect). `fresh` is for rotation:
 * the path was just renamed away, so anything found there now was planted, and
 * `O_EXCL` refuses it instead of appending to a file nobody checked (SEC-27 review).
 */
function openLogFd(path: string, fresh: boolean): number {
  return openSync(
    path,
    constants.O_APPEND |
      constants.O_CREAT |
      constants.O_WRONLY |
      O_NOFOLLOW |
      (fresh ? constants.O_EXCL : 0),
    0o600,
  );
}

/**
 * Opens (creating if needed) the node's audit log. Throws `AuditError` when an existing
 * file isn't a regular file the node owns, or is group- or world-writable: a log another
 * local user can rewrite is no evidence. Never throws from `record`.
 */
export class NodeAuditLog implements AuditSink {
  private constructor(
    private fd: number,
    private readonly config: {
      path: string;
      maxBytes: number;
      keepFiles: number;
    },
    private size: number,
    private readonly now: () => Date,
    private readonly onError: (error: unknown) => void,
  ) {}

  static open(dir: string, options: AuditOptions = {}): NodeAuditLog {
    const platform = options.platform ?? process.platform;
    const path = join(dir, AUDIT_FILE);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let fd: number | undefined;
    let size = 0;
    try {
      fd = openLogFd(path, false);
      const st = fstatSync(fd);
      if (platform !== "win32") {
        const uid = options.uid ?? process.geteuid?.();
        // The gate is on the descriptor: the file actually opened, not what the path
        // said a moment before (SEC-27 review, TOCTOU). A symlink never gets this far:
        // O_NOFOLLOW makes the open fail with ELOOP.
        if (!st.isFile() || st.uid !== uid) {
          throw new AuditError(`${path} isn't a file you own`, "insecure");
        }
        if ((st.mode & 0o022) !== 0) {
          throw new AuditError(
            `${path} is writable by other users; fix it with chmod 600`,
            "insecure",
          );
        }
        // fchmod on the descriptor, not chmod on the path: same race, no window.
        fchmodSync(fd, 0o600);
      }
      size = st.size;
    } catch (e) {
      // Whatever failed after the open, the descriptor must not outlive the refusal.
      if (fd !== undefined) closeSync(fd);
      if (e instanceof AuditError) throw e;
      // A symlink at the log's path makes O_NOFOLLOW fail with ELOOP: a tampered
      // path, refused rather than followed.
      if ((e as { code?: string }).code === "ELOOP") {
        throw new AuditError(
          `${path} is a symlink; refusing to follow it`,
          "insecure",
        );
      }
      throw new AuditError("can't open this node's audit log", "unavailable");
    }
    return new NodeAuditLog(
      fd,
      {
        path,
        maxBytes: options.maxBytes ?? DEFAULT_MAX_LOG_BYTES,
        keepFiles: options.keepFiles ?? DEFAULT_KEEP_FILES,
      },
      size,
      options.now ?? (() => new Date()),
      options.onError ?? defaultOnError(options.logger),
    );
  }

  record(entry: AuditEntry): void {
    try {
      const line = `${JSON.stringify(entry)}\n`;
      const bytes = Buffer.byteLength(line);
      if (bytes > MAX_LINE_BYTES) return;
      if (this.size + bytes > this.config.maxBytes) {
        try {
          this.rotate();
        } catch (e) {
          // A roll that fails must not lose the entry: the write below still lands in
          // the current file. Resetting the count waits another `maxBytes` before the
          // next try; keeping it would retry on every entry, and each retry shifts the
          // rotated files up, destroying the history one entry at a time.
          this.onError(e);
          this.size = 0;
        }
      }
      writeSync(this.fd, line);
      this.size += bytes;
    } catch (e) {
      // The call path must not fail because the log did; surface it, keep going.
      this.onError(e);
    }
  }

  /** Rolls the log over: the current file becomes `.1`, older files shift up, the oldest is dropped. */
  private rotate(): void {
    const { path, keepFiles } = this.config;
    for (let i = keepFiles - 1; i >= 1; i--) {
      roll(`${path}.${i}`, `${path}.${i + 1}`);
    }
    roll(path, `${path}.1`);
    // Open the new file before closing the old one: if the open fails, `this.fd` must
    // still be a live descriptor (now `.1`), never a closed number the process may
    // reuse for another file and then receive audit lines. O_EXCL creates it 0600 or
    // fails, so there is nothing to chmod and no descriptor to leak.
    const fd = openLogFd(path, true);
    closeSync(this.fd);
    this.fd = fd;
    this.size = 0;
  }

  close(): void {
    try {
      closeSync(this.fd);
    } catch {
      // Already closed, or a platform quirk: nothing to do.
    }
  }
}

export function openAuditLog(
  dir: string,
  options: AuditOptions = {},
): NodeAuditLog {
  return NodeAuditLog.open(dir, options);
}
