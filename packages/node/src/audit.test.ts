/**
 * The node's local append-only audit log (SEC-27, gap G1 / T2.09). It must append one JSON
 * line per event, be owner-only (a log another local user can rewrite is no evidence),
 * and never carry a call's arguments or output, which may hold a secret. SEC-27 review
 * adds: a failed write is warned about, not silent, and the log is bounded by rotation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_FILE,
  type AuditEntry,
  AuditError,
  openAuditLog,
} from "./audit.ts";
import type { Logger } from "./log.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "boky-audit-"));
  dirs.push(d);
  return d;
}

function entry(n: number): AuditEntry {
  return {
    v: 0,
    t: "2026-10-13T00:00:00.000Z",
    callId: `tc_${n}`,
    tool: "shell",
    deviceId: "dev_1",
    risk: "exec",
    decision: "allow",
  };
}

describe("the node's local audit log", () => {
  test("appends one JSON object per line, owner-only", () => {
    const dir = tempDir();
    const log = openAuditLog(dir, {
      now: () => new Date("2026-10-13T00:00:00.000Z"),
    });
    log.record({
      v: 0,
      t: "2026-10-13T00:00:00.000Z",
      callId: "tc_1",
      tool: "shell",
      deviceId: "dev_1",
      risk: "exec",
      decision: "deny",
      reason: "denied_tool",
    });
    log.record({
      v: 0,
      t: "2026-10-13T00:00:00.000Z",
      callId: "tc_2",
      tool: "files_read",
      deviceId: "dev_1",
      risk: "read",
      decision: "allow",
      status: "ok",
      durationMs: 12,
    });
    log.close();

    const path = join(dir, AUDIT_FILE);
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      callId: "tc_1",
      decision: "deny",
      reason: "denied_tool",
    });
    expect(JSON.parse(lines[1] as string)).toMatchObject({
      callId: "tc_2",
      decision: "allow",
      status: "ok",
    });
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o077).toBe(0);
    }
  });

  test("an entry carries no arguments or output: only the call's identity and outcome", () => {
    const dir = tempDir();
    const log = openAuditLog(dir);
    log.record({
      v: 0,
      t: "2026-10-13T00:00:00.000Z",
      callId: "tc_1",
      tool: "shell",
      deviceId: "dev_1",
      risk: "exec",
      decision: "allow",
      status: "ok",
    });
    log.close();
    const [line] = readFileSync(join(dir, AUDIT_FILE), "utf8")
      .trim()
      .split("\n");
    const keys = Object.keys(JSON.parse(line as string)).sort();
    expect(keys).toEqual([
      "callId",
      "decision",
      "deviceId",
      "risk",
      "status",
      "t",
      "tool",
      "v",
    ]);
  });

  test("a log another user can write is refused", () => {
    const dir = tempDir();
    const path = join(dir, AUDIT_FILE);
    writeFileSync(path, "");
    if (process.platform !== "win32") {
      chmodSync(path, 0o666);
      expect(() => openAuditLog(dir)).toThrow("writable by other users");
    }
  });

  test("a symlink planted at the log path is refused, never followed", () => {
    // A symlink at `audit.log` would redirect audit lines to whatever it points at; the
    // node refuses it (fail-closed) rather than opening through it (SEC-27 review, #4).
    if (process.platform === "win32") return; // creating symlinks needs extra privileges
    const dir = tempDir();
    const target = join(dir, "elsewhere.log");
    writeFileSync(target, "");
    symlinkSync(target, join(dir, AUDIT_FILE));
    try {
      openAuditLog(dir);
      throw new Error("expected a refusal");
    } catch (e) {
      expect(e).toBeInstanceOf(AuditError);
      expect((e as AuditError).kind).toBe("insecure");
    }
  });

  test("a write that fails warns the operator instead of failing silently (T2.09)", () => {
    const dir = tempDir();
    const warned: string[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: (m) => warned.push(m),
      error: () => {},
    };
    const log = openAuditLog(dir, { logger });
    log.close(); // the descriptor is dead from here on
    expect(() => log.record(entry(1))).not.toThrow();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("audit log");
  });

  test("with no injected handler a failed write still warns, never fails silently (T2.09)", () => {
    // The default handler must be non-silent even when the caller injects no logger: a
    // node whose audit log has stopped recording and says nothing is the exact failure
    // the review flagged (SEC-27 review, #2).
    const dir = tempDir();
    const original = console.error;
    const stderr: string[] = [];
    console.error = (...args: unknown[]) => {
      stderr.push(args.map(String).join(" "));
    };
    try {
      const log = openAuditLog(dir);
      log.close(); // the descriptor is dead from here on
      expect(() => log.record(entry(1))).not.toThrow();
    } finally {
      console.error = original;
    }
    expect(stderr.some((line) => line.includes("audit log"))).toBe(true);
  });

  test("the log rolls over at maxBytes, dropping the oldest files", () => {
    const dir = tempDir();
    // Size the cap from one real entry so exactly one fits per file, whatever its size.
    const probe = openAuditLog(dir);
    probe.record(entry(1));
    probe.close();
    const one = statSync(join(dir, AUDIT_FILE)).size;
    const log = openAuditLog(dir, {
      maxBytes: one + 1,
      keepFiles: 2,
      now: () => new Date("2026-10-13T00:00:00.000Z"),
    });
    for (let i = 2; i <= 6; i++) log.record(entry(i));
    log.close();

    const files = readdirSync(dir).sort();
    expect(files).toEqual([AUDIT_FILE, `${AUDIT_FILE}.1`, `${AUDIT_FILE}.2`]);
    const text = (f: string) => readFileSync(join(dir, f), "utf8");
    expect(text(AUDIT_FILE)).toContain("tc_6");
    expect(text(`${AUDIT_FILE}.1`)).toContain("tc_5");
    expect(text(`${AUDIT_FILE}.2`)).toContain("tc_4");
    for (const f of files) expect(text(f)).not.toContain("tc_1");
    if (process.platform !== "win32") {
      expect(statSync(join(dir, AUDIT_FILE)).mode & 0o077).toBe(0);
    }
  });

  test("rotation refuses a file already sitting at the log's path and keeps the entry", () => {
    // After the roll the path should be empty, so a file there was put there by someone
    // else: rotation must not adopt it (it was never ownership-checked). A hard link
    // makes the roll a no-op (rename onto the same inode does nothing), which is the
    // same state a planted file leaves. O_EXCL turns it into a reported failure.
    if (process.platform === "win32") return;
    const dir = tempDir();
    const path = join(dir, AUDIT_FILE);
    const errors: unknown[] = [];
    const log = openAuditLog(dir, {
      maxBytes: 1,
      keepFiles: 1,
      onError: (e) => errors.push(e),
    });
    linkSync(path, `${path}.1`);
    log.record(entry(2));
    log.close();
    expect(errors).toHaveLength(1);
    expect((errors[0] as { code?: string }).code).toBe("EEXIST");
    expect(readFileSync(path, "utf8")).toContain("tc_2");
  });
});
