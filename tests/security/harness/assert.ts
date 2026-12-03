/**
 * "Denied plus audited": the one assertion every abuse case ends with.
 *
 * Denied means all of, as configured:
 * - the attempt's request got an **error** with an expected code, never a result;
 * - the attacker's socket **closed** with an expected code within a bound, or demonstrably stayed
 *   open and served (`close: false`);
 * - **no side effect** reached anyone else: no new frame on any victim socket, and every
 *   `unchanged` snapshot (a handler's state, `spy.calls`...) is deep-equal before and after.
 *
 * Audited means an `AuditProbe` has a matching record made after the attempt started. Until H-14
 * the probe reads the Hub's log (see `audit.ts`), so "audited" means "logged at a level production
 * keeps".
 *
 * Each half is also exported alone: a suite pins the denial today and marks the audit half
 * `test.todo` where the Hub does not record it yet.
 */
import { expect } from "bun:test";
import type { RpcId } from "@bokybot/protocol";
import type { AuditProbe, AuditQuery, AuditRecord } from "./audit.ts";
import {
  type CloseInfo,
  DEFAULT_WAIT_MS,
  type RawPeer,
  type Response,
} from "./peer.ts";

export interface DenialSpec {
  /**
   * The response to the attempt's request must be an error with this code (or one of these). The
   * request id is what `attempt` returned. Omit for an attempt that is not a request.
   */
  error?: number | readonly number[];
  /**
   * Expected close: a code (or codes), optionally with a reason. `false`: the socket must still be
   * open *and* answering afterwards. Omit to not check.
   */
  close?:
    | number
    | readonly number[]
    | { code: number; reason?: string | RegExp }
    | false;
  /** Assert there is no response at all to this id within the bound (notifications get none). */
  noReply?: boolean;
  /** Other peers that must receive nothing because of the attempt. */
  victims?: readonly RawPeer[];
  /** State that must not change: each function is snapshotted before and compared after. */
  unchanged?: Readonly<Record<string, () => unknown>>;
  /** Bound for each wait. Default `DEFAULT_WAIT_MS`. */
  timeoutMs?: number;
}

export interface Denial {
  /** The error response, if the attempt was a request that got one. */
  response?: Response;
  close?: CloseInfo;
}

/** What `attempt` may return: the request id to check the reply of, or nothing. */
type Attempt = () => RpcId | undefined | Promise<RpcId | undefined>;

const asList = <T>(v: T | readonly T[]): readonly T[] =>
  Array.isArray(v) ? (v as readonly T[]) : [v as T];

/**
 * Runs `attempt` as `attacker` and asserts it was refused (see the file header). Returns what the
 * refusal looked like, for further checks.
 */
export async function expectDenied(
  attacker: RawPeer,
  attempt: Attempt,
  spec: DenialSpec,
): Promise<Denial> {
  const timeoutMs = spec.timeoutMs ?? DEFAULT_WAIT_MS;
  const victimMarks = (spec.victims ?? []).map((v) => v.mark());
  const before = Object.fromEntries(
    Object.entries(spec.unchanged ?? {}).map(([k, f]) => [
      k,
      structuredClone(f()),
    ]),
  );

  const id = await attempt();
  const denial: Denial = {};

  if (spec.error !== undefined) {
    if (id === undefined) {
      throw new Error(
        "expectDenied: `error` needs the attempt to return its request id",
      );
    }
    const response = await attacker.response(id, timeoutMs);
    denial.response = response;
    if (response.kind === "result") {
      throw new Error(
        `not denied: ${attacker.label} got a result for ${JSON.stringify(id)}: ${JSON.stringify(response.result)}`,
      );
    }
    expect(asList(spec.error)).toContain(response.error.code);
  }

  if (spec.noReply) {
    if (id === undefined) {
      throw new Error("expectDenied: `noReply` needs the request id");
    }
    const replied = await attacker.response(id, Math.min(timeoutMs, 200)).then(
      (r) => r,
      () => undefined,
    );
    if (replied) {
      throw new Error(
        `${attacker.label} was answered where no reply is allowed: ${JSON.stringify(replied)}`,
      );
    }
  }

  if (spec.close === false) {
    await attacker.alive(timeoutMs);
  } else if (spec.close !== undefined) {
    const info = await attacker.closed(timeoutMs);
    denial.close = info;
    const c = spec.close;
    if (typeof c === "object" && !Array.isArray(c) && "code" in c) {
      expect(info.code).toBe(c.code);
      if (c.reason instanceof RegExp) expect(info.reason).toMatch(c.reason);
      else if (c.reason !== undefined) expect(info.reason).toBe(c.reason);
    } else {
      expect(asList(c as number | readonly number[])).toContain(info.code);
    }
  }

  // A side effect on another connection would be on the wire before the Hub answers that
  // connection's next frame, so one round trip per victim is enough to flush it.
  for (const [i, victim] of (spec.victims ?? []).entries()) {
    if (victim.isOpen) await victim.alive(timeoutMs);
    const leaked = victim.receivedSince(victimMarks[i] ?? 0);
    if (leaked.length > 0) {
      throw new Error(
        `side effect: ${victim.label} received ${leaked.length} frame(s) after the attempt: ${leaked
          .map((f) => f.text.slice(0, 200))
          .join(" | ")}`,
      );
    }
  }
  for (const [name, f] of Object.entries(spec.unchanged ?? {})) {
    const after = f();
    try {
      expect(after).toEqual(before[name]);
    } catch {
      throw new Error(
        `side effect: "${name}" changed: ${JSON.stringify(before[name]).slice(0, 300)} -> ${JSON.stringify(after).slice(0, 300)}`,
      );
    }
  }
  return denial;
}

/** Asserts the probe has a record matching `query` made after `since` (a `probe.mark()`). */
export function expectAudited(
  probe: AuditProbe,
  query: AuditQuery,
  timeoutMs = 500,
): Promise<AuditRecord> {
  return probe.waitFor(query, timeoutMs);
}

export interface DeniedAndAuditedSpec extends DenialSpec {
  audit: { probe: AuditProbe } & Omit<AuditQuery, "since">;
}

/** Both halves: the attempt was refused, had no side effect, and was recorded. */
export async function expectDeniedAndAudited(
  attacker: RawPeer,
  attempt: Attempt,
  spec: DeniedAndAuditedSpec,
): Promise<Denial & { record: AuditRecord }> {
  const { probe, ...query } = spec.audit;
  const since = probe.mark();
  const denial = await expectDenied(attacker, attempt, spec);
  const record = await expectAudited(probe, { ...query, since });
  return { ...denial, record };
}

/**
 * Resolves with `probe()`'s first non-undefined value, checking after every macrotask, or rejects
 * after `timeoutMs`. For state the Hub updates asynchronously (a handler's records, a fake node's
 * results) that no frame announces.
 */
export async function eventually<T>(
  what: string,
  probe: () => T | undefined,
  timeoutMs = DEFAULT_WAIT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}
