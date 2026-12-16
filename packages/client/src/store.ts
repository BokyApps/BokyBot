/*
 * The client's local state (U-02): a pure reducer over the Hub's event stream, plus a tiny
 * subscribable store around it.
 *
 * Rules it implements (docs/protocol.md, "The event stream"):
 * - Events carry whole entities and act as upserts by entity id, so applying one twice is
 *   harmless. Events are applied in `seq` order; anything with `seq <= lastSeq` is skipped
 *   (duplicates and anything that arrives out of order). `seq` may have gaps; a gap is not
 *   data loss, so `lastSeq` is "the last seq we applied", never "the next one we expect".
 * - Only user input and the final assistant answer are messages. Reasoning, tool calls and
 *   results are trace steps, upserted by step id (a step is sent again when it ends).
 * - A streamed answer is a message with `final: false` that grows through `message.updated`.
 *   The default message view hides it until it is final.
 * - `conversation.deleted` removes the conversation and everything under it, and leaves a
 *   tombstone so a late event (a run that finishes after the delete) cannot resurrect it.
 * - `device.status` only updates a device we already know from `device.updated`.
 *
 * State is immutable. Every applied batch yields a new top-level object, but any slice an
 * event didn't touch keeps its identity, and so do the arrays the selectors return. That is
 * what `useSyncExternalStore` needs: an unchanged selection is `===` to the previous one.
 *
 * Everything in here is data from the Hub. It has been validated against the protocol
 * schemas, but message text, tool output and device names are still untrusted: the UI must
 * render them as text (sanitized markdown at most), never as HTML.
 */
import type {
  Approval,
  BotId,
  BrowserHelp,
  Conversation,
  ConversationId,
  DesktopDeviceView,
  DesktopHelp,
  Device,
  DeviceId,
  Event,
  HubSettings,
  HubUpdateStatus,
  Message,
  Run,
  RuntimeLogin,
  SecretQuarantine,
  SecretRequest,
  Task,
  ToolResultStatus,
  TraceStep,
  VaultItem,
} from "@bokybot/protocol";
import { TERMINAL_RUN_STATUSES } from "@bokybot/protocol";

// ── State ───────────────────────────────────────────────────────────────────────

/**
 * RA-25: a live screen-control grant, as the Hub announced it. In memory only: a Hub
 * restart ends every grant, so it is never cached.
 */
export interface ScreenSessionGrant {
  readonly deviceId: DeviceId;
  readonly botId: BotId;
  readonly conversationId: ConversationId;
  /** When it ends (epoch ms). The UI hides a notice once this has passed. */
  readonly expiresAt: number;
}

export interface ConversationMessages {
  /** Every message of the conversation in display order, streaming answers included. */
  readonly all: readonly Message[];
  /** `all` without answers that are still streaming (`final: false`). */
  readonly final: readonly Message[];
}

export interface HubState {
  /** DF-65: live settings; refreshed on connect, never cached. */
  readonly hubSettings?: HubSettings;
  /** Live Hub software update state; refreshed on connect and via `hub.update.changed`, never cached. */
  readonly hubUpdate?: HubUpdateStatus;
  /** The last `seq` applied. 0 means nothing yet. Resume with this. */
  readonly lastSeq: number;
  readonly conversations: Readonly<Record<string, Conversation>>;
  /** By conversation id. */
  readonly messages: Readonly<Record<string, ConversationMessages>>;
  readonly runs: Readonly<Record<string, Run>>;
  /** Run ids of each conversation, in the order they started. */
  readonly runIds: Readonly<Record<string, readonly string[]>>;
  /** Trace steps by run id, ordered by `index`. */
  readonly steps: Readonly<Record<string, readonly TraceStep[]>>;
  readonly approvals: Readonly<Record<string, Approval>>;
  /**
   * RD-01: the bot's browser handovers, by help id. Only the bot's owner's stream carries
   * them. `waiting` is the Take over card; `watching` says someone is driving; a terminal
   * status is kept as the outcome, and the card goes.
   */
  readonly browserHelps: Readonly<Record<string, BrowserHelp>>;
  /**
   * RD-05: the desktop hand-offs, by help id. Only the run user's stream carries them.
   * `waiting` is the Open desktop card; a terminal status is kept as the outcome, and the
   * card goes.
   */
  readonly desktopHelps: Readonly<Record<string, DesktopHelp>>;
  /**
   * RA-25: live screen-control grants, by device/bot/conversation. In memory only: the Hub
   * ends them on restart and the UI hides one once its `expiresAt` has passed.
   */
  readonly screenSessions: Readonly<Record<string, ScreenSessionGrant>>;
  /** Requests for a secret (P-08). Never the value: no event carries it. */
  readonly secretRequests: Readonly<Record<string, SecretRequest>>;
  /**
   * Secrets a run found and the Hub held (P-09), by id. Never the value. Not under a
   * conversation: a sweep's hold has no run, and a device owner gets a hold from another
   * user's run, so a conversation delete leaves them for Settings (U-34).
   */
  readonly quarantines: Readonly<Record<string, SecretQuarantine>>;
  /**
   * SV-03: the caller's vault items, metadata only (never a value: `vault.reveal` returns
   * those to its caller). Loaded with `vault.list`; kept in step by `vault.changed` and
   * `vault.removed`. In memory only: a reconnect refreshes it, and a cache must never hold
   * a stale item whose expiry the client can't see.
   */
  readonly vaultItems: Readonly<Record<string, VaultItem>>;
  readonly devices: Readonly<Record<string, Device>>;
  /**
   * RD-02: each device's desktop side, by device id, from `desktop.updated` and the first
   * `desktop.list`. In memory only: it is not part of the cached snapshot, because a stale
   * box would read as running after a Hub restart.
   */
  readonly desktops: Readonly<Record<string, DesktopDeviceView>>;
  /** Background tasks, by id. */
  readonly tasks: Readonly<Record<string, Task>>;
  /** Conversations that were deleted (a bounded, oldest-first set of ids). */
  readonly deleted: Readonly<Record<string, true>>;
  /**
   * DF-48/50: the owner's guided sign-in, by runtime id. Never cached: a sign-in link is
   * only good while its CLI waits.
   */
  readonly runtimeLogins: Readonly<Record<string, RuntimeLogin>>;
  /**
   * OB-03: bumped by each `bot.changed` (a bot made, edited or removed, by the owner or by
   * Boss), so a view that lists bots asks `bot.list` again. Never cached.
   */
  readonly botsVersion: number;
}

/** What the cache stores: the state as flat lists, so it can be validated entity by entity. */
export interface PersistedSnapshot {
  readonly lastSeq: number;
  readonly conversations: readonly Conversation[];
  readonly messages: readonly Message[];
  readonly runs: readonly Run[];
  readonly steps: readonly TraceStep[];
  readonly approvals: readonly Approval[];
  readonly secretRequests: readonly SecretRequest[];
  readonly quarantines: readonly SecretQuarantine[];
  readonly devices: readonly Device[];
  readonly tasks: readonly Task[];
  readonly deleted: readonly string[];
}

/** How many deleted-conversation tombstones are kept. */
export const MAX_TOMBSTONES = 1000;

/** Maximum number of finished runs whose trace steps are kept in memory (LRU). Active runs are never evicted. */
export const MAX_FINISHED_TRACE_RUNS = 12;

/** Maximum number of trace steps retained in memory for a single run. */
export const MAX_STEPS_PER_RUN = 500;

/**
 * How many resolved (kept, discarded, expired) holds are kept. A pending hold is kept until
 * its expiry, after which it is pruned like a resolved one (U-34 review #5).
 */
export const MAX_RESOLVED_QUARANTINES = 100;

/**
 * How long after a hold's `expiresAt` the client keeps waiting for the Hub's resolve before
 * dropping a still-`pending` hold. The store has no clock, so the newest applied event's
 * `ts` stands in for "now": once an event is this much later than the hold's expiry, the
 * resolve has had its chance. Without this, a hold the client was offline for at expiry
 * stays in memory and in every snapshot forever (U-34 review #5).
 */
const QUARANTINE_EXPIRY_GRACE_MS = 60 * 60 * 1000;

const EMPTY_RECORD: Readonly<Record<string, never>> = Object.freeze({});

export const initialState: HubState = Object.freeze({
  lastSeq: 0,
  conversations: EMPTY_RECORD,
  messages: EMPTY_RECORD,
  runs: EMPTY_RECORD,
  runIds: EMPTY_RECORD,
  steps: EMPTY_RECORD,
  approvals: EMPTY_RECORD,
  browserHelps: EMPTY_RECORD,
  desktopHelps: EMPTY_RECORD,
  screenSessions: EMPTY_RECORD,
  secretRequests: EMPTY_RECORD,
  quarantines: EMPTY_RECORD,
  vaultItems: EMPTY_RECORD,
  devices: EMPTY_RECORD,
  desktops: EMPTY_RECORD,
  tasks: EMPTY_RECORD,
  deleted: EMPTY_RECORD,
  runtimeLogins: EMPTY_RECORD,
  botsVersion: 0,
});

// ── Helpers ─────────────────────────────────────────────────────────────────────

/** Own-property lookup, so an id like "toString" can never resolve to something inherited. */
function own<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

/**
 * Inserts `item`, or replaces the entry with the same id, keeping `arr` ordered by `order`
 * (ties keep arrival order). Mutates `arr`: callers pass an array they own.
 */
function upsertSorted<T extends { id: string }>(
  arr: T[],
  item: T,
  order: (t: T) => number,
): void {
  const at = arr.findLastIndex((x) => x.id === item.id);
  if (at >= 0) {
    if (order(arr[at] as T) === order(item)) {
      arr[at] = item;
      return;
    }
    arr.splice(at, 1);
  }
  let i = arr.length;
  while (i > 0 && order(arr[i - 1] as T) > order(item)) i--;
  arr.splice(i, 0, item);
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// ── The reducer ─────────────────────────────────────────────────────────────────

type Writable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * A copy-on-write view of a state, so applying a batch of events copies each touched
 * slice once instead of once per event (a replay of thousands of events stays linear).
 */
class Draft {
  readonly s: Writable<HubState>;
  changed = false;
  readonly #fresh = new WeakSet<object>();
  readonly #finalDirty = new Set<string>();
  #traceDirty = false;
  /** The newest event `ts` applied, the clock the quarantine prune uses (review #5). */
  #latestTs = 0;

  constructor(state: HubState) {
    this.s = { ...state };
  }

  /** A version of `o` this draft may mutate. */
  #w<T extends object>(o: T): T {
    if (this.#fresh.has(o)) return o;
    const copy = (Array.isArray(o) ? [...o] : { ...o }) as T;
    this.#fresh.add(copy);
    return copy;
  }

  #gone(conversationId: string): boolean {
    return Object.hasOwn(this.s.deleted, conversationId);
  }

  apply(e: Event): void {
    if (e.type === "run.text" && e.seq === 0) return;
    if (e.seq <= this.s.lastSeq) return;
    this.s.lastSeq = e.seq;
    this.changed = true;
    if (e.ts > this.#latestTs) this.#latestTs = e.ts;
    switch (e.type) {
      case "conversation.created":
      case "conversation.updated":
        this.putConversation(e.data.conversation);
        break;
      case "conversation.deleted":
        this.removeConversation(e.data.conversationId);
        break;
      case "message.created":
      case "message.updated":
        this.putMessage(e.data.message);
        break;
      case "run.started":
      case "run.updated":
      case "run.finished":
        this.putRun(e.data.run);
        break;
      case "run.text":
        break;
      case "trace.step":
        this.putStep(e.data.step);
        break;
      case "approval.requested":
      case "approval.resolved":
        this.putApproval(e.data.approval);
        break;
      case "screen_session.changed": {
        const { deviceId, botId, conversationId, expiresAt } = e.data;
        // A grant for a chat that is gone has nothing to show (and the Hub won't emit one).
        if (this.#gone(conversationId)) break;
        const key = `${deviceId}:${botId}:${conversationId}`;
        this.s.screenSessions = this.#w(this.s.screenSessions);
        const grants = this.s.screenSessions as Record<
          string,
          ScreenSessionGrant
        >;
        if (expiresAt === null) delete grants[key];
        else grants[key] = { deviceId, botId, conversationId, expiresAt };
        break;
      }
      case "browser.help":
        this.putBrowserHelp(e.data.help);
        break;
      case "desktop.help":
        this.putDesktopHelp(e.data.help);
        break;
      case "secret.requested":
      case "secret.resolved":
        this.putSecretRequest(e.data.request);
        break;
      case "secret.quarantined":
      case "secret.quarantineResolved":
        this.putQuarantine(e.data.quarantine);
        break;
      case "vault.changed":
        this.putVaultItem(e.data.item);
        break;
      case "vault.removed":
        this.removeVaultItems(e.data.ids);
        break;
      case "device.status": {
        const device = own(this.s.devices, e.data.deviceId);
        // An unknown device has nothing to update: its `device.updated` will carry the
        // status as of a later seq.
        if (!device) break;
        const next: Device = { ...device, status: e.data.status };
        if (e.data.lastSeenAt !== undefined)
          next.lastSeenAt = e.data.lastSeenAt;
        this.putDevice(next);
        break;
      }
      case "device.updated":
        this.putDevice(e.data.device);
        break;
      case "device.deleted":
        this.removeDevice(e.data.deviceId);
        break;
      case "desktop.updated":
        this.s.desktops = this.#w(this.s.desktops);
        (this.s.desktops as Record<string, DesktopDeviceView>)[
          e.data.desktop.deviceId
        ] = e.data.desktop;
        break;
      case "task.updated":
        this.putTask(e.data.task);
        break;
      case "task.deleted":
        this.removeTask(e.data.taskId);
        break;
      case "hub.settings.changed":
        this.s.hubSettings = e.data.settings;
        break;
      case "hub.update.changed":
        this.s.hubUpdate = e.data.status;
        break;
      case "bot.changed":
        this.s.botsVersion += 1;
        break;
      // OB-66: a bot is gone for good; the UI asks `bot.list` again and drops it.
      case "bot.deleted":
        this.s.botsVersion += 1;
        break;
      case "runtime.login":
        this.s.runtimeLogins = {
          ...this.s.runtimeLogins,
          [e.data.login.accountId && e.data.login.accountId !== "default"
            ? `${e.data.login.runtimeId}:${e.data.login.accountId}`
            : e.data.login.runtimeId]: e.data.login,
        };
        break;
    }
  }

  putConversation(c: Conversation): void {
    if (this.#gone(c.id)) return;
    this.changed = true;
    this.s.conversations = this.#w(this.s.conversations);
    (this.s.conversations as Record<string, Conversation>)[c.id] = c;
  }

  removeConversation(id: string): void {
    this.changed = true;
    if (own(this.s.conversations, id)) {
      this.s.conversations = this.#w(this.s.conversations);
      delete (this.s.conversations as Record<string, Conversation>)[id];
    }
    if (own(this.s.messages, id)) {
      this.s.messages = this.#w(this.s.messages);
      delete (this.s.messages as Record<string, ConversationMessages>)[id];
      this.#finalDirty.delete(id);
    }
    if (own(this.s.runIds, id)) {
      this.s.runIds = this.#w(this.s.runIds);
      delete (this.s.runIds as Record<string, readonly string[]>)[id];
    }
    // Scan rather than trust the indexes: a run or step may have arrived before its
    // conversation was known.
    for (const run of Object.values(this.s.runs)) {
      if (run.conversationId !== id) continue;
      this.s.runs = this.#w(this.s.runs);
      delete (this.s.runs as Record<string, Run>)[run.id];
    }
    for (const [runId, steps] of Object.entries(this.s.steps)) {
      if (steps[0]?.conversationId !== id) continue;
      this.s.steps = this.#w(this.s.steps);
      delete (this.s.steps as Record<string, readonly TraceStep[]>)[runId];
    }
    for (const approval of Object.values(this.s.approvals)) {
      if (approval.conversationId !== id) continue;
      this.s.approvals = this.#w(this.s.approvals);
      delete (this.s.approvals as Record<string, Approval>)[approval.id];
    }
    for (const [key, grant] of Object.entries(this.s.screenSessions)) {
      if (grant.conversationId !== id) continue;
      this.s.screenSessions = this.#w(this.s.screenSessions);
      delete (this.s.screenSessions as Record<string, ScreenSessionGrant>)[key];
    }
    for (const request of Object.values(this.s.secretRequests)) {
      if (request.conversationId !== id) continue;
      this.s.secretRequests = this.#w(this.s.secretRequests);
      delete (this.s.secretRequests as Record<string, SecretRequest>)[
        request.id
      ];
    }
    for (const help of Object.values(this.s.browserHelps)) {
      if (help.conversationId !== id) continue;
      this.s.browserHelps = this.#w(this.s.browserHelps);
      delete (this.s.browserHelps as Record<string, BrowserHelp>)[help.id];
    }
    // RD-05: the desktop hand-offs belong to their conversation the same way.
    for (const help of Object.values(this.s.desktopHelps)) {
      if (help.conversationId !== id) continue;
      this.s.desktopHelps = this.#w(this.s.desktopHelps);
      delete (this.s.desktopHelps as Record<string, DesktopHelp>)[help.id];
    }
    this.addTombstone(id);
  }

  addTombstone(id: string): void {
    this.changed = true;
    const deleted = this.#w(this.s.deleted) as Record<string, true>;
    this.s.deleted = deleted;
    deleted[id] = true;
    const ids = Object.keys(deleted);
    for (let i = 0; i < ids.length - MAX_TOMBSTONES; i++) {
      delete deleted[ids[i] as string];
    }
  }

  putMessage(m: Message): void {
    if (this.#gone(m.conversationId)) return;
    this.changed = true;
    const cid = m.conversationId;
    this.s.messages = this.#w(this.s.messages);
    const prev = own(this.s.messages, cid);
    const all = prev ? this.#w(prev.all as Message[]) : [];
    upsertSorted(all, m, (x) => x.createdAt);
    (this.s.messages as Record<string, ConversationMessages>)[cid] = {
      all,
      final: prev?.final ?? [],
    };
    this.#finalDirty.add(cid);
  }

  putRun(r: Run): void {
    if (this.#gone(r.conversationId)) return;
    this.changed = true;
    const isNew = !own(this.s.runs, r.id);
    this.s.runs = this.#w(this.s.runs);
    (this.s.runs as Record<string, Run>)[r.id] = r;
    const existingSteps = own(this.s.steps, r.id);
    if (existingSteps !== undefined) {
      this.s.steps = this.#w(this.s.steps);
      const rec = this.s.steps as Record<string, readonly TraceStep[]>;
      delete rec[r.id];
      rec[r.id] = existingSteps;
      this.#traceDirty = true;
    }
    if (!isNew) return;
    this.s.runIds = this.#w(this.s.runIds);
    const prev = own(this.s.runIds, r.conversationId);
    const ids = prev ? this.#w(prev as string[]) : [];
    ids.push(r.id);
    (this.s.runIds as Record<string, readonly string[]>)[r.conversationId] =
      ids;
  }

  putStep(step: TraceStep): void {
    if (this.#gone(step.conversationId)) return;
    this.changed = true;
    this.#traceDirty = true;
    this.s.steps = this.#w(this.s.steps);
    const prev = own(this.s.steps, step.runId);
    const steps = prev ? this.#w(prev as TraceStep[]) : [];
    upsertSorted(steps, step, (x) => x.index);
    if (steps.length > MAX_STEPS_PER_RUN) {
      steps.splice(0, steps.length - MAX_STEPS_PER_RUN);
    }
    const rec = this.s.steps as Record<string, readonly TraceStep[]>;
    delete rec[step.runId];
    rec[step.runId] = steps;
  }

  #pruneTraces(): void {
    if (!this.#traceDirty) return;
    const keys = Object.keys(this.s.steps);
    if (keys.length <= MAX_FINISHED_TRACE_RUNS) return;
    const evictable: string[] = [];
    for (const runId of keys) {
      const run = own(this.s.runs, runId);
      const isActive =
        run !== undefined && !TERMINAL_RUN_STATUSES.includes(run.status);
      if (!isActive) {
        evictable.push(runId);
      }
    }
    if (evictable.length <= MAX_FINISHED_TRACE_RUNS) return;
    this.s.steps = this.#w(this.s.steps);
    const rec = this.s.steps as Record<string, readonly TraceStep[]>;
    const dropCount = evictable.length - MAX_FINISHED_TRACE_RUNS;
    for (let i = 0; i < dropCount; i++) {
      delete rec[evictable[i] as string];
    }
  }

  putApproval(a: Approval): void {
    if (this.#gone(a.conversationId)) return;
    this.changed = true;
    this.s.approvals = this.#w(this.s.approvals);
    (this.s.approvals as Record<string, Approval>)[a.id] = a;
  }

  putSecretRequest(r: SecretRequest): void {
    if (this.#gone(r.conversationId)) return;
    this.changed = true;
    this.s.secretRequests = this.#w(this.s.secretRequests);
    (this.s.secretRequests as Record<string, SecretRequest>)[r.id] = r;
  }

  /**
   * RD-01: a help card (waiting, watching) or its end. A terminal help is kept as its
   * outcome, like a resolved approval, so a replayed event cannot resurrect a card.
   */
  putBrowserHelp(help: BrowserHelp): void {
    if (this.#gone(help.conversationId)) return;
    this.changed = true;
    this.s.browserHelps = this.#w(this.s.browserHelps);
    (this.s.browserHelps as Record<string, BrowserHelp>)[help.id] = help;
  }

  /**
   * RD-05: a desktop hand-off card (waiting) or its end. A terminal hand-off is kept as
   * its outcome, like a resolved approval, so a replayed event cannot resurrect a card.
   */
  putDesktopHelp(help: DesktopHelp): void {
    if (this.#gone(help.conversationId)) return;
    this.changed = true;
    this.s.desktopHelps = this.#w(this.s.desktopHelps);
    (this.s.desktopHelps as Record<string, DesktopHelp>)[help.id] = help;
  }

  putQuarantine(q: SecretQuarantine): void {
    this.changed = true;
    this.s.quarantines = this.#w(this.s.quarantines);
    const rec = this.s.quarantines as Record<string, SecretQuarantine>;
    rec[q.id] = q;
    // U-34 review #3: a resolved hold is history, so bound them like tombstones. The oldest
    // resolve goes first. Pending holds are bounded by expiry in `#pruneQuarantines`.
    const resolved = Object.values(rec)
      .filter((x) => x.status !== "pending")
      .sort(
        (a, b) => (a.resolvedAt ?? a.createdAt) - (b.resolvedAt ?? b.createdAt),
      );
    for (let i = 0; i < resolved.length - MAX_RESOLVED_QUARANTINES; i++) {
      delete rec[(resolved[i] as SecretQuarantine).id];
    }
  }

  /**
   * U-34 review #5: drop a pending hold the Hub never resolved, once an applied event is
   * more than the grace past its expiry. Done per batch in `finish`, so any event can
   * trigger it, not only the next quarantine one.
   */
  #pruneQuarantines(): void {
    const cutoff = this.#latestTs - QUARANTINE_EXPIRY_GRACE_MS;
    if (cutoff <= 0) return;
    const rec = this.s.quarantines;
    const stale = Object.values(rec).filter(
      (q) => q.status === "pending" && q.expiresAt < cutoff,
    );
    if (stale.length === 0) return;
    this.s.quarantines = this.#w(rec);
    for (const q of stale) {
      delete (this.s.quarantines as Record<string, SecretQuarantine>)[q.id];
    }
  }

  putVaultItem(item: VaultItem): void {
    this.changed = true;
    this.s.vaultItems = this.#w(this.s.vaultItems);
    (this.s.vaultItems as Record<string, VaultItem>)[item.id] = item;
  }

  removeVaultItems(ids: readonly string[]): void {
    this.changed = true;
    this.s.vaultItems = this.#w(this.s.vaultItems);
    for (const id of ids) {
      delete (this.s.vaultItems as Record<string, VaultItem>)[id];
    }
  }

  putDevice(d: Device): void {
    this.changed = true;
    this.s.devices = this.#w(this.s.devices);
    (this.s.devices as Record<string, Device>)[d.id] = d;
  }

  removeDevice(deviceId: string): void {
    const hasDevice = own(this.s.devices, deviceId);
    const hasDesktop = own(this.s.desktops, deviceId);
    if (!hasDevice && !hasDesktop) return;
    this.changed = true;
    if (hasDevice) {
      this.s.devices = this.#w(this.s.devices);
      delete (this.s.devices as Record<string, Device>)[deviceId];
    }
    if (hasDesktop) {
      this.s.desktops = this.#w(this.s.desktops);
      delete (this.s.desktops as Record<string, DesktopDeviceView>)[deviceId];
    }
  }
  putTask(t: Task): void {
    this.changed = true;
    this.s.tasks = this.#w(this.s.tasks);
    (this.s.tasks as Record<string, Task>)[t.id] = t;
  }

  removeTask(taskId: string): void {
    if (!own(this.s.tasks, taskId)) return;
    this.changed = true;
    this.s.tasks = this.#w(this.s.tasks);
    delete (this.s.tasks as Record<string, Task>)[taskId];
  }

  finish(prev: HubState): HubState {
    if (!this.changed) return prev;
    this.#pruneQuarantines();
    this.#pruneTraces();
    for (const cid of this.#finalDirty) {
      const cm = own(this.s.messages, cid);
      if (!cm) continue;
      const finals = cm.all.filter((m) => m.final);
      // Keep the old array when a streaming update didn't change what is visible.
      (this.s.messages as Record<string, ConversationMessages>)[cid] = {
        all: cm.all,
        final: sameItems(finals, cm.final) ? cm.final : finals,
      };
    }
    return this.s;
  }
}

/**
 * Applies events in order and returns the new state. Returns `state` itself when nothing
 * applied (every event was already seen). Pure: `state` is not modified.
 */
export function applyEvents(
  state: HubState,
  events: readonly Event[],
): HubState {
  const draft = new Draft(state);
  for (const e of events) draft.apply(e);
  return draft.finish(state);
}

/** Applies one event. See `applyEvents`. */
export function reduce(state: HubState, event: Event): HubState {
  return applyEvents(state, [event]);
}

/** The state as flat entity lists (for the cache). Trace steps are fetched on demand via `run.traceSteps` and never serialized into IndexedDB. */
export function toSnapshot(state: HubState): PersistedSnapshot {
  return {
    lastSeq: state.lastSeq,
    conversations: Object.values(state.conversations),
    messages: Object.values(state.messages).flatMap((m) => m.all),
    runs: Object.values(state.runs),
    steps: [],
    approvals: Object.values(state.approvals),
    secretRequests: Object.values(state.secretRequests),
    quarantines: Object.values(state.quarantines),
    devices: Object.values(state.devices),
    tasks: Object.values(state.tasks),
    deleted: Object.keys(state.deleted),
  };
}

/** Rebuilds a state from a snapshot. The snapshot must already be validated. */
export function fromSnapshot(snapshot: PersistedSnapshot): HubState {
  const draft = new Draft(initialState);
  draft.changed = true;
  for (const id of snapshot.deleted) draft.addTombstone(id);
  for (const c of snapshot.conversations) draft.putConversation(c);
  for (const m of snapshot.messages) draft.putMessage(m);
  for (const r of snapshot.runs) draft.putRun(r);
  for (const s of snapshot.steps) draft.putStep(s);
  for (const a of snapshot.approvals) draft.putApproval(a);
  for (const r of snapshot.secretRequests) draft.putSecretRequest(r);
  for (const q of snapshot.quarantines) draft.putQuarantine(q);
  for (const d of snapshot.devices) draft.putDevice(d);
  for (const t of snapshot.tasks) draft.putTask(t);
  draft.s.lastSeq = snapshot.lastSeq;
  return draft.finish(initialState);
}

// ── Selectors ───────────────────────────────────────────────────────────────────
//
// Each returns the same reference while its inputs are unchanged, so they are safe as
// `useSyncExternalStore` snapshots. Shared empty values are frozen.

export const NO_MESSAGES: readonly Message[] = Object.freeze([]);
export const NO_STEPS: readonly TraceStep[] = Object.freeze([]);
export const NO_APPROVALS: readonly Approval[] = Object.freeze([]);
export const NO_BROWSER_HELPS: readonly BrowserHelp[] = Object.freeze([]);
export const NO_DESKTOP_HELPS: readonly DesktopHelp[] = Object.freeze([]);
export const NO_SCREEN_SESSIONS: readonly ScreenSessionGrant[] = Object.freeze(
  [],
);
export const NO_SECRET_REQUESTS: readonly SecretRequest[] = Object.freeze([]);
export const NO_QUARANTINES: readonly SecretQuarantine[] = Object.freeze([]);
export const NO_VAULT_ITEMS: readonly VaultItem[] = Object.freeze([]);
export const NO_TASKS: readonly Task[] = Object.freeze([]);

function memoByRef<K extends object, V>(compute: (k: K) => V): (k: K) => V {
  const cache = new WeakMap<K, V>();
  return (k) => {
    let v = cache.get(k);
    if (v === undefined) {
      v = compute(k);
      cache.set(k, v);
    }
    return v;
  };
}

function memoByRefs2<A extends object, B extends object, V>(
  compute: (a: A, b: B) => V,
): (a: A, b: B) => V {
  const byA = new WeakMap<A, WeakMap<B, V>>();
  return (a, b) => {
    let byB = byA.get(a);
    if (!byB) {
      byB = new WeakMap();
      byA.set(a, byB);
    }
    let v = byB.get(b);
    if (v === undefined) {
      v = compute(a, b);
      byB.set(b, v);
    }
    return v;
  };
}

function memoByRefs3<A extends object, B extends object, C extends object, V>(
  compute: (a: A, b: B, c: C) => V,
): (a: A, b: B, c: C) => V {
  const byA = new WeakMap<A, WeakMap<B, WeakMap<C, V>>>();
  return (a, b, c) => {
    let byB = byA.get(a);
    if (!byB) {
      byB = new WeakMap();
      byA.set(a, byB);
    }
    let byC = byB.get(b);
    if (!byC) {
      byC = new WeakMap();
      byB.set(b, byC);
    }
    let v = byC.get(c);
    if (v === undefined) {
      v = compute(a, b, c);
      byC.set(c, v);
    }
    return v;
  };
}

export function selectConversation(
  state: HubState,
  conversationId: string,
): Conversation | undefined {
  return own(state.conversations, conversationId);
}

const conversationsNewestFirst = memoByRef(
  (rec: HubState["conversations"]): readonly Conversation[] =>
    Object.values(rec).sort(
      (a, b) =>
        b.updatedAt - a.updatedAt ||
        b.createdAt - a.createdAt ||
        (a.id < b.id ? -1 : 1),
    ),
);
const activeConversations = memoByRef(
  (rec: HubState["conversations"]): readonly Conversation[] =>
    conversationsNewestFirst(rec).filter((c) => c.archivedAt === undefined),
);

/** Conversations, most recently updated first. Archived ones are left out by default. */
export function selectConversations(
  state: HubState,
  options: { includeArchived?: boolean } = {},
): readonly Conversation[] {
  return options.includeArchived
    ? conversationsNewestFirst(state.conversations)
    : activeConversations(state.conversations);
}

/**
 * The messages of a conversation in display order. By default this is the final-only view:
 * user messages and finished answers. An answer that is still streaming is left out until
 * it is final; pass `{ streaming: true }` to include it (it has `final: false`).
 */
export function selectMessages(
  state: HubState,
  conversationId: string,
  options: { streaming?: boolean } = {},
): readonly Message[] {
  const cm = own(state.messages, conversationId);
  if (!cm) return NO_MESSAGES;
  return options.streaming ? cm.all : cm.final;
}

export function selectRun(state: HubState, runId: string): Run | undefined {
  return own(state.runs, runId);
}

/** The trace of a run, ordered by step `index`. */
export function selectTrace(
  state: HubState,
  runId: string,
): readonly TraceStep[] {
  return own(state.steps, runId) ?? NO_STEPS;
}

/** The conversation's latest run that hasn't ended (queued, running or awaiting approval). */
export function selectActiveRun(
  state: HubState,
  conversationId: string,
): Run | undefined {
  const ids = own(state.runIds, conversationId);
  if (!ids) return undefined;
  for (let i = ids.length - 1; i >= 0; i--) {
    const run = own(state.runs, ids[i] as string);
    if (run && !TERMINAL_RUN_STATUSES.includes(run.status)) return run;
  }
  return undefined;
}

const devicesOnlineFirst = memoByRef(
  (rec: HubState["devices"]): readonly Device[] =>
    Object.values(rec).sort(
      (a, b) =>
        Number(b.status === "online") - Number(a.status === "online") ||
        a.name.localeCompare(b.name) ||
        (a.id < b.id ? -1 : 1),
    ),
);

/** Known devices with their status, online ones first, then by name. */
/** RD-02: one device's desktop side, or undefined before the first list or event. */
export function selectDesktop(
  state: HubState,
  deviceId: string,
): DesktopDeviceView | undefined {
  return own(state.desktops, deviceId);
}

export function selectDevices(state: HubState): readonly Device[] {
  return devicesOnlineFirst(state.devices);
}

export function selectDevice(
  state: HubState,
  deviceId: string,
): Device | undefined {
  return own(state.devices, deviceId);
}

const tasksOrdered = memoByRef((rec: HubState["tasks"]): readonly Task[] => {
  const list = Object.values(rec);
  if (list.length === 0) return NO_TASKS;
  return list.sort((a, b) => {
    if (a.state !== b.state) return a.state === "working" ? -1 : 1;
    return (
      b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  });
});

/** Background tasks: working first, then most recently updated, then id ascending. */
export function selectTasks(state: HubState): readonly Task[] {
  return tasksOrdered(state.tasks);
}

export function selectTask(state: HubState, taskId: string): Task | undefined {
  return own(state.tasks, taskId);
}

const tasksByConversation = memoByRef(
  (rec: HubState["tasks"]): ReadonlyMap<string, Task> => {
    const byConversation = new Map<string, Task>();
    for (const t of Object.values(rec)) {
      byConversation.set(t.conversationId, t);
    }
    return byConversation;
  },
);

/** Looks up the background task that owns `conversationId`, if any. */
export function selectTaskByConversation(
  state: HubState,
  conversationId: string,
): Task | undefined {
  return tasksByConversation(state.tasks).get(conversationId);
}

const workingTaskCount = memoByRef((rec: HubState["tasks"]): number => {
  let n = 0;
  for (const t of Object.values(rec)) {
    if (t.state === "working") n++;
  }
  return n;
});

/** How many background tasks are currently in the `working` state. */
export function selectWorkingTaskCount(state: HubState): number {
  return workingTaskCount(state.tasks);
}

/** The trace tool a run uses to hand a sub-task to a helper (depth 1). */
export const SUBAGENT_TOOL = "subagent";

/** One `subagent` call in a run's trace, paired with its result once it arrives. */
export interface SubagentActivity {
  readonly callId: string;
  /** The `label` the run gave it, else undefined. Model text: render as text. */
  readonly label: string | undefined;
  /** The task it handed over. Model text: render as text. */
  readonly task: string;
  /** `running` until its result step arrives, then the result's status. */
  readonly status: "running" | ToolResultStatus;
  /** The result's output, when there is one. Untrusted text: render as text. */
  readonly output: string | undefined;
  readonly startedAt: number;
  readonly endedAt: number | undefined;
}

export const NO_SUBAGENTS: readonly SubagentActivity[] = Object.freeze([]);

function argText(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const v = args[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

const subagentsOf = memoByRef(
  (steps: readonly TraceStep[]): readonly SubagentActivity[] => {
    const results = new Map<string, TraceStep & { kind: "tool_result" }>();
    for (const step of steps) {
      if (step.kind === "tool_result") results.set(step.callId, step);
    }
    const out: SubagentActivity[] = [];
    for (const step of steps) {
      if (step.kind !== "tool_call" || step.tool !== SUBAGENT_TOOL) continue;
      const result = results.get(step.callId);
      out.push({
        callId: step.callId,
        label: argText(step.args, "label"),
        task: argText(step.args, "task") ?? "",
        status: result ? result.status : "running",
        output: result?.output,
        startedAt: step.startedAt,
        endedAt: result?.endedAt ?? result?.startedAt,
      });
    }
    return out.length === 0 ? NO_SUBAGENTS : out;
  },
);

/**
 * The subagents a card's run started, in call order, derived from its trace steps (no extra
 * protocol event carries them). Empty when the card has no run or its trace isn't loaded.
 */
export function selectRunSubagents(
  state: HubState,
  runId: string | null | undefined,
): readonly SubagentActivity[] {
  if (!runId) return NO_SUBAGENTS;
  const steps = own(state.steps, runId);
  return steps ? subagentsOf(steps) : NO_SUBAGENTS;
}

/** How many of a run's subagents are still working. */
export function countRunningSubagents(
  subagents: readonly SubagentActivity[],
): number {
  let n = 0;
  for (const s of subagents) if (s.status === "running") n++;
  return n;
}

const approvalsOldestFirst = memoByRef((rec: HubState["approvals"]) =>
  Object.values(rec).sort(
    (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
  ),
);
const pendingApprovals = memoByRef(
  (rec: HubState["approvals"]): readonly Approval[] =>
    approvalsOldestFirst(rec).filter((a) => a.status === "pending"),
);
const approvalsByRun = memoByRef((rec: HubState["approvals"]) => {
  const byRun = new Map<string, Approval[]>();
  for (const a of approvalsOldestFirst(rec)) {
    const list = byRun.get(a.runId);
    if (list) list.push(a);
    else byRun.set(a.runId, [a]);
  }
  return byRun;
});

/** Approvals still waiting for a decision, oldest first. */
export function selectPendingApprovals(state: HubState): readonly Approval[] {
  return pendingApprovals(state.approvals);
}

/**
 * Approvals waiting for this user that are in no conversation of theirs (U-14, OQ-01): a
 * call on a device shared with the run's user is decided by the device's owner, whose
 * chat never shows the sharee's conversation. Without a surface for them the ask sits
 * unseen and expires to deny.
 *
 * Memoized on both records: a selector that builds a new array on every call
 * re-renders forever.
 */
const waitingApprovals = memoByRef((rec: HubState["approvals"]) => {
  const byConversations = memoByRef(
    (convs: HubState["conversations"]): readonly Approval[] =>
      pendingApprovals(rec).filter(
        (a) => convs[a.conversationId] === undefined,
      ),
  );
  return byConversations;
});

export function selectWaitingApprovals(state: HubState): readonly Approval[] {
  return waitingApprovals(state.approvals)(state.conversations);
}

/** Every approval of a run (any status), oldest first. */
export function selectRunApprovals(
  state: HubState,
  runId: string,
): readonly Approval[] {
  return approvalsByRun(state.approvals).get(runId) ?? NO_APPROVALS;
}

const approvalsByConversation = memoByRef((rec: HubState["approvals"]) => {
  const byConversation = new Map<string, Approval[]>();
  for (const a of approvalsOldestFirst(rec)) {
    const list = byConversation.get(a.conversationId);
    if (list) list.push(a);
    else byConversation.set(a.conversationId, [a]);
  }
  return byConversation;
});

/**
 * Every approval of a conversation (any status), oldest first (U-14: the chat renders
 * the cards of the open conversation). Keyed by conversation rather than run, because
 * a card asked for late in a run is still the conversation's to read alongside its
 * resolved siblings.
 */
export function selectConversationApprovals(
  state: HubState,
  conversationId: string,
): readonly Approval[] {
  return (
    approvalsByConversation(state.approvals).get(conversationId) ?? NO_APPROVALS
  );
}

const screenSessionsByConversation = memoByRef(
  (rec: HubState["screenSessions"]) => {
    const byConversation = new Map<string, ScreenSessionGrant[]>();
    const soonestFirst = Object.values(rec).sort(
      (a, b) => a.expiresAt - b.expiresAt,
    );
    for (const grant of soonestFirst) {
      const list = byConversation.get(grant.conversationId);
      if (list) list.push(grant);
      else byConversation.set(grant.conversationId, [grant]);
    }
    return byConversation;
  },
);

/**
 * RA-25: live screen-control grants for a conversation, soonest to expire first. An
 * expired one is still returned until the Hub says it ended; the notice hides it by its
 * own clock on the next render, so a missed event never leaves "10 min left" forever.
 */
export function selectConversationScreenSessions(
  state: HubState,
  conversationId: string,
): readonly ScreenSessionGrant[] {
  return (
    screenSessionsByConversation(state.screenSessions).get(conversationId) ??
    NO_SCREEN_SESSIONS
  );
}

const browserHelpsByConversation = memoByRef(
  (rec: HubState["browserHelps"]) => {
    const byConversation = new Map<string, BrowserHelp[]>();
    const oldestFirst = Object.values(rec).sort(
      (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
    );
    for (const help of oldestFirst) {
      const list = byConversation.get(help.conversationId);
      if (list) list.push(help);
      else byConversation.set(help.conversationId, [help]);
    }
    return byConversation;
  },
);

const desktopHelpsByConversation = memoByRef(
  (rec: HubState["desktopHelps"]) => {
    const byConversation = new Map<string, DesktopHelp[]>();
    const oldestFirst = Object.values(rec).sort(
      (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
    );
    for (const help of oldestFirst) {
      const list = byConversation.get(help.conversationId);
      if (list) list.push(help);
      else byConversation.set(help.conversationId, [help]);
    }
    return byConversation;
  },
);

/**
 * RD-05: the desktop hand-offs still waiting for this chat's owner, oldest first. A
 * terminal one is not returned: its card is gone and the run moved on. The card's
 * "opened" state (the person pressed Open desktop) is the container's, not the Hub's.
 *
 * Memoized like the browser's waiting list: `useHubSelector` re-renders forever on a
 * selector that builds a new array per call, and the waiting list is read on every
 * render while a card is up.
 */
const waitingDesktopHelpsByConversation = memoByRef(
  (byConversation: ReadonlyMap<string, readonly DesktopHelp[]>) => {
    const waiting = new Map<string, DesktopHelp[]>();
    for (const [conversationId, helps] of byConversation) {
      const live = helps.filter((h) => h.status === "waiting");
      if (live.length > 0) waiting.set(conversationId, live);
    }
    return waiting;
  },
);

export function selectWaitingDesktopHelps(
  state: HubState,
  conversationId: string,
): readonly DesktopHelp[] {
  return (
    waitingDesktopHelpsByConversation(
      desktopHelpsByConversation(state.desktopHelps),
    ).get(conversationId) ?? NO_DESKTOP_HELPS
  );
}

const waitingDesktopHelpIds = memoByRef((rec: HubState["desktopHelps"]) => {
  const ids = new Set<string>();
  for (const help of Object.values(rec)) {
    if (help.status === "waiting") ids.add(help.id as string);
  }
  return ids;
});

/**
 * RD-05 (PR #524 round 1): every waiting desktop hand-off of the user's, across all
 * their conversations. The tab watchers retire a hand-off only when its id leaves this
 * set — reading the open chat's own list made switching chats retire a live hand-off
 * from the chat the person just left, so closing the tab never answered it.
 */
export function selectWaitingDesktopHelpIds(
  state: HubState,
): ReadonlySet<string> {
  return waitingDesktopHelpIds(state.desktopHelps);
}

/**
 * RD-01: the browser handovers of a conversation, oldest first. The chat shows the
 * `waiting` ones as cards; a terminal one is its outcome (kept for the record, hidden by
 * the card), and `selectWaitingBrowserHelps` is the one the composer watches.
 */
export function selectConversationBrowserHelps(
  state: HubState,
  conversationId: string,
): readonly BrowserHelp[] {
  return (
    browserHelpsByConversation(state.browserHelps).get(conversationId) ??
    NO_BROWSER_HELPS
  );
}

const waitingBrowserHelpsByConversation = memoByRef(
  (byConversation: ReadonlyMap<string, readonly BrowserHelp[]>) => {
    const waiting = new Map<string, BrowserHelp[]>();
    for (const [conversationId, helps] of byConversation) {
      const live = helps.filter(
        (h) => h.status === "waiting" || h.status === "watching",
      );
      if (live.length > 0) waiting.set(conversationId, live);
    }
    return waiting;
  },
);

/**
 * RD-01: handovers still waiting for (or being driven by) their owner, oldest first. A
 * terminal help is left out: its card is gone, and the run has moved on.
 */
export function selectWaitingBrowserHelps(
  state: HubState,
  conversationId: string,
): readonly BrowserHelp[] {
  return (
    waitingBrowserHelpsByConversation(
      browserHelpsByConversation(state.browserHelps),
    ).get(conversationId) ?? NO_BROWSER_HELPS
  );
}

const secretRequestsByConversation = memoByRef(
  (rec: HubState["secretRequests"]) => {
    const byConversation = new Map<string, SecretRequest[]>();
    const oldestFirst = Object.values(rec).sort(
      (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
    );
    for (const r of oldestFirst) {
      const list = byConversation.get(r.conversationId);
      if (list) list.push(r);
      else byConversation.set(r.conversationId, [r]);
    }
    return byConversation;
  },
);

/**
 * Every secret request of a conversation (any status), oldest first (U-33): the chat
 * shows the pending ones as input cards and the rest as their outcome, as for approvals.
 */
export function selectConversationSecretRequests(
  state: HubState,
  conversationId: string,
): readonly SecretRequest[] {
  return (
    secretRequestsByConversation(state.secretRequests).get(conversationId) ??
    NO_SECRET_REQUESTS
  );
}

const quarantinesNewestFirst = memoByRef((rec: HubState["quarantines"]) =>
  Object.values(rec).sort(
    (a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1),
  ),
);

/** Every held secret this user was asked about, newest first (U-34: the Settings list). */
export function selectQuarantines(
  state: HubState,
): readonly SecretQuarantine[] {
  const list = quarantinesNewestFirst(state.quarantines);
  return list.length > 0 ? list : NO_QUARANTINES;
}

const vaultItemsNewestFirst = memoByRef((rec: HubState["vaultItems"]) =>
  Object.values(rec).sort(
    (a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1),
  ),
);

/** The caller's vault items, newest first (SV-03: the Settings list). Never a value. */
export function selectVaultItems(state: HubState): readonly VaultItem[] {
  const list = vaultItemsNewestFirst(state.vaultItems);
  return list.length > 0 ? list : NO_VAULT_ITEMS;
}

/** Keyed by both inputs: a hold joins its conversation through its run. */
const quarantinesByConversation = new WeakMap<
  HubState["quarantines"],
  WeakMap<HubState["runs"], Map<string, SecretQuarantine[]>>
>();

/**
 * The held secrets a run of this conversation found, oldest first (U-34: the chat card).
 * A hold reaches a conversation only through a run this user's store knows: a sweep's
 * (no `runId`) or one from another user's run on this user's device shows in Settings
 * alone.
 */
export function selectConversationQuarantines(
  state: HubState,
  conversationId: string,
): readonly SecretQuarantine[] {
  let byRuns = quarantinesByConversation.get(state.quarantines);
  if (!byRuns) {
    byRuns = new WeakMap();
    quarantinesByConversation.set(state.quarantines, byRuns);
  }
  let byConversation = byRuns.get(state.runs);
  if (!byConversation) {
    byConversation = new Map();
    const oldestFirst = [
      ...quarantinesNewestFirst(state.quarantines),
    ].reverse();
    for (const q of oldestFirst) {
      const run = q.runId ? own(state.runs, q.runId) : undefined;
      if (!run) continue;
      const list = byConversation.get(run.conversationId);
      if (list) list.push(q);
      else byConversation.set(run.conversationId, [q]);
    }
    byRuns.set(state.runs, byConversation);
  }
  return byConversation.get(conversationId) ?? NO_QUARANTINES;
}

// ── Background Task Target Routing & Merged Chat Selectors ─────────────────────

interface TaskRoutingIndex {
  readonly targetByTaskId: ReadonlyMap<string, ConversationId>;
  readonly tasksByTargetConversation: ReadonlyMap<string, readonly Task[]>;
  readonly unattachedTasksByBot: ReadonlyMap<string, readonly Task[]>;
  /** Each bot's active (oldest live, non-task) `main` conversation. */
  readonly mainByBot: ReadonlyMap<string, Conversation>;
  /** Background tasks by their dedicated conversation id. */
  readonly taskByConv: ReadonlyMap<string, Task>;
  /**
   * The bot whose main chat mirrors a non-main conversation's asks: a task conversation's
   * assigned bot (`task.botId`, so a handed-off task follows its new bot), or a live,
   * unarchived non-main conversation's own bot (topics, and task threads whose `Task`
   * record has not synced yet).
   */
  readonly mirrorBotByConversation: ReadonlyMap<string, string>;
  /** The conversations the index was built from, to tell an unknown conversation apart. */
  readonly conversations: HubState["conversations"];
}

const taskRoutingIndex = memoByRefs2(
  (
    convs: HubState["conversations"],
    tasks: HubState["tasks"],
  ): TaskRoutingIndex => {
    const taskByConv = tasksByConversation(tasks);
    const mainByBot = new Map<string, Conversation>();
    for (const c of Object.values(convs)) {
      if (
        c.kind !== "main" ||
        c.archivedAt !== undefined ||
        taskByConv.has(c.id)
      ) {
        continue;
      }
      const prev = mainByBot.get(c.botId);
      if (
        prev === undefined ||
        c.createdAt < prev.createdAt ||
        (c.createdAt === prev.createdAt && c.id < prev.id)
      ) {
        mainByBot.set(c.botId, c);
      }
    }

    const targetByTaskId = new Map<string, ConversationId>();
    const tasksByTargetConversation = new Map<string, Task[]>();
    const unattachedTasksByBot = new Map<string, Task[]>();

    for (const task of tasksOrdered(tasks)) {
      let targetId: ConversationId | undefined;
      if (
        task.sourceConversationId !== undefined &&
        task.sourceConversationId !== task.conversationId &&
        !taskByConv.has(task.sourceConversationId)
      ) {
        const src = own(convs, task.sourceConversationId);
        if (src !== undefined && src.archivedAt === undefined) {
          targetId = src.id;
        }
      }
      if (targetId === undefined) {
        const main = mainByBot.get(task.botId);
        if (main !== undefined && main.id !== task.conversationId) {
          targetId = main.id;
        }
      }

      if (targetId !== undefined) {
        targetByTaskId.set(task.id, targetId);
        let list = tasksByTargetConversation.get(targetId);
        if (!list) {
          list = [];
          tasksByTargetConversation.set(targetId, list);
        }
        list.push(task);
      } else {
        let list = unattachedTasksByBot.get(task.botId);
        if (!list) {
          list = [];
          unattachedTasksByBot.set(task.botId, list);
        }
        list.push(task);
      }
    }

    const mirrorBotByConversation = new Map<string, string>();
    for (const c of Object.values(convs)) {
      if (
        c.kind === "main" ||
        c.archivedAt !== undefined ||
        taskByConv.has(c.id)
      ) {
        continue;
      }
      mirrorBotByConversation.set(c.id, c.botId);
    }
    for (const t of Object.values(tasks)) {
      mirrorBotByConversation.set(t.conversationId, t.botId);
    }

    return {
      targetByTaskId,
      tasksByTargetConversation,
      unattachedTasksByBot,
      mainByBot,
      taskByConv,
      mirrorBotByConversation,
      conversations: convs,
    };
  },
);

/** The bot's active `main` conversation id (oldest live, non-task), if it has one. */
export function selectBotMainConversationId(
  state: HubState,
  botId: string,
): ConversationId | undefined {
  return taskRoutingIndex(state.conversations, state.tasks).mainByBot.get(botId)
    ?.id;
}

/**
 * The bot whose main chat mirrors the asks of `conversationId`: a background task's
 * assigned bot, a live non-main conversation's own bot, or (when the conversation has not
 * synced yet) the bot of `runId`. Undefined for a main chat, an archived chat, or an
 * unknown one.
 */
export function selectMirrorBotId(
  state: HubState,
  conversationId: string,
  runId?: string,
): string | undefined {
  const routing = taskRoutingIndex(state.conversations, state.tasks);
  const bot = routing.mirrorBotByConversation.get(conversationId);
  if (bot !== undefined) return bot;
  if (own(state.conversations, conversationId) !== undefined) return undefined;
  return runId ? own(state.runs, runId)?.botId : undefined;
}

/**
 * Resolves the target bot chat conversation id for a background task:
 * 1. Live, unarchived, non-task `sourceConversationId` if present.
 * 2. Otherwise the assigned bot's active `main` conversation.
 */
export function selectTaskTargetConversationId(
  state: HubState,
  taskId: string,
): ConversationId | undefined {
  return taskRoutingIndex(state.conversations, state.tasks).targetByTaskId.get(
    taskId,
  );
}

/** Background tasks currently routed to `conversationId`. */
export function selectRoutedTasks(
  state: HubState,
  conversationId: string,
): readonly Task[] {
  return (
    taskRoutingIndex(
      state.conversations,
      state.tasks,
    ).tasksByTargetConversation.get(conversationId) ?? NO_TASKS
  );
}

/** Background tasks of `botId` that have no live target conversation yet (e.g. draft state). */
export function selectUnattachedBotTasks(
  state: HubState,
  botId: string,
): readonly Task[] {
  return (
    taskRoutingIndex(state.conversations, state.tasks).unattachedTasksByBot.get(
      botId,
    ) ?? NO_TASKS
  );
}

function isCrossUserApproval(a: Approval): boolean {
  return a.deciderId !== undefined && a.deciderId !== a.userId;
}

function mergeOrdered<T>(
  direct: readonly T[],
  routed: readonly T[],
  keyOf: (item: T) => string,
  compare: (a: T, b: T) => number,
): readonly T[] {
  if (routed.length === 0) return direct;
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of direct) {
    const k = keyOf(item);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(item);
    }
  }
  for (const item of routed) {
    const k = keyOf(item);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(item);
    }
  }
  out.sort(compare);
  return out;
}

function compareByCreatedAtId<T extends { id: string; createdAt: number }>(
  a: T,
  b: T,
): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function buildRoutedIndex<T>(
  routing: TaskRoutingIndex,
  directOf: (convId: string) => readonly T[],
  routedItemsOf: (taskConvId: string) => readonly T[],
  keyOf: (item: T) => string,
  compare: (a: T, b: T) => number,
): {
  readonly byConv: ReadonlyMap<string, readonly T[]>;
  readonly byBot: ReadonlyMap<string, readonly T[]>;
} {
  const byConv = new Map<string, readonly T[]>();
  for (const [targetId, tasks] of routing.tasksByTargetConversation) {
    const routed: T[] = [];
    for (const task of tasks) {
      for (const item of routedItemsOf(task.conversationId)) {
        routed.push(item);
      }
    }
    if (routed.length > 0) {
      byConv.set(
        targetId,
        mergeOrdered(directOf(targetId), routed, keyOf, compare),
      );
    }
  }

  const byBot = new Map<string, readonly T[]>();
  for (const [botId, tasks] of routing.unattachedTasksByBot) {
    const routed: T[] = [];
    for (const task of tasks) {
      for (const item of routedItemsOf(task.conversationId)) {
        routed.push(item);
      }
    }
    if (routed.length > 0) {
      byBot.set(botId, mergeOrdered([], routed, keyOf, compare));
    }
  }

  return { byConv, byBot };
}

const NO_ORPHAN_BOTS: ReadonlyMap<string, string> = new Map();

/**
 * Pending, mirrorable approvals whose conversation is not in the store yet (and is no
 * task's), mapped to their run's bot. The box keeps the last map, so a `runs` change that
 * leaves the mapping as it was keeps the same reference (and so the chat lists' references).
 */
const orphanApprovalBotsBox = memoByRefs2(
  (_routing: TaskRoutingIndex, _approvals: HubState["approvals"]) => ({
    runs: undefined as HubState["runs"] | undefined,
    value: NO_ORPHAN_BOTS,
  }),
);

function orphanApprovalBots(
  routing: TaskRoutingIndex,
  approvals: HubState["approvals"],
  runs: HubState["runs"],
): ReadonlyMap<string, string> {
  const box = orphanApprovalBotsBox(routing, approvals);
  if (box.runs === runs) return box.value;
  const next = new Map<string, string>();
  for (const a of pendingApprovals(approvals)) {
    if (isCrossUserApproval(a)) continue;
    if (
      routing.taskByConv.has(a.conversationId) ||
      own(routing.conversations, a.conversationId) !== undefined
    ) {
      continue;
    }
    const run = own(runs, a.runId);
    if (run !== undefined) next.set(a.id, run.botId);
  }
  box.runs = runs;
  const prev = box.value;
  const same =
    prev.size === next.size &&
    [...next].every(([id, bot]) => prev.get(id) === bot);
  if (!same) box.value = next.size === 0 ? NO_ORPHAN_BOTS : next;
  return box.value;
}

const chatApprovalsIndex = memoByRefs3(
  (
    routing: TaskRoutingIndex,
    approvals: HubState["approvals"],
    orphanBots: ReadonlyMap<string, string>,
  ): {
    readonly byConv: ReadonlyMap<string, readonly Approval[]>;
    readonly byBot: ReadonlyMap<string, readonly Approval[]>;
  } => {
    const byConv = approvalsByConversation(approvals);
    const mirrorable = (convId: string): readonly Approval[] =>
      (byConv.get(convId) ?? NO_APPROVALS).filter(
        (a) => a.status === "pending" && !isCrossUserApproval(a),
      );
    const routedByConv = new Map<string, Approval[]>();
    const routedByBot = new Map<string, Approval[]>();
    const push = (
      map: Map<string, Approval[]>,
      key: string,
      items: readonly Approval[],
    ): void => {
      if (items.length === 0) return;
      const list = map.get(key);
      if (list) list.push(...items);
      else map.set(key, [...items]);
    };
    // The bot's main chat (and its draft) mirrors the asks of everything the bot owns.
    const pushToBot = (
      botId: string,
      fromConvId: string,
      items: readonly Approval[],
    ): void => {
      if (items.length === 0) return;
      push(routedByBot, botId, items);
      const main = routing.mainByBot.get(botId);
      if (main !== undefined && main.id !== fromConvId) {
        push(routedByConv, main.id, items);
      }
    };

    // 1. Tasks routed to a chat (their live source chat, else their bot's main chat).
    for (const [targetId, tasks] of routing.tasksByTargetConversation) {
      for (const task of tasks) {
        push(routedByConv, targetId, mirrorable(task.conversationId));
      }
    }
    for (const [botId, tasks] of routing.unattachedTasksByBot) {
      for (const task of tasks) {
        push(routedByBot, botId, mirrorable(task.conversationId));
      }
    }
    // 2. Every task of the bot (wherever it came from) and the bot's other live threads.
    for (const convId of byConv.keys()) {
      const botId = routing.mirrorBotByConversation.get(convId);
      if (botId !== undefined) pushToBot(botId, convId, mirrorable(convId));
    }
    // 3. Approvals from a conversation not synced yet, by their run's bot.
    for (const [approvalId, botId] of orphanBots) {
      const a = own(approvals, approvalId);
      if (a !== undefined) pushToBot(botId, a.conversationId, [a]);
    }

    const outByConv = new Map<string, readonly Approval[]>();
    for (const [targetId, routed] of routedByConv) {
      outByConv.set(
        targetId,
        mergeOrdered(
          byConv.get(targetId) ?? NO_APPROVALS,
          routed,
          (a) => a.id,
          compareByCreatedAtId,
        ),
      );
    }
    const outByBot = new Map<string, readonly Approval[]>();
    for (const [botId, routed] of routedByBot) {
      outByBot.set(
        botId,
        mergeOrdered([], routed, (a) => a.id, compareByCreatedAtId),
      );
    }
    return { byConv: outByConv, byBot: outByBot };
  },
);

/**
 * The approvals a chat shows, oldest first, deduplicated by approval id:
 * - a background task's own thread: only its direct approvals;
 * - a bot's main chat (or the bot's draft via `fallbackBotId`): its direct approvals plus
 *   every pending, non-OQ-01 approval of the bot's background tasks (by `task.botId`, so a
 *   handed-off task follows its new bot), of tasks routed to it, of the bot's other live
 *   non-main threads, and of runs of the bot whose conversation has not synced yet;
 * - a topic: its direct approvals plus pending approvals of tasks routed to it.
 */
export function selectChatApprovals(
  state: HubState,
  conversationId: string | null | undefined,
  fallbackBotId?: string | null,
): readonly Approval[] {
  const routing = taskRoutingIndex(state.conversations, state.tasks);
  const index = chatApprovalsIndex(
    routing,
    state.approvals,
    orphanApprovalBots(routing, state.approvals, state.runs),
  );
  if (conversationId) {
    if (routing.taskByConv.has(conversationId)) {
      return selectConversationApprovals(state, conversationId);
    }
    return (
      index.byConv.get(conversationId) ??
      selectConversationApprovals(state, conversationId)
    );
  }
  if (fallbackBotId) {
    return index.byBot.get(fallbackBotId) ?? NO_APPROVALS;
  }
  return NO_APPROVALS;
}

const chatSecretRequestsIndex = memoByRefs2(
  (routing: TaskRoutingIndex, secretRequests: HubState["secretRequests"]) => {
    const byConv = secretRequestsByConversation(secretRequests);
    return buildRoutedIndex<SecretRequest>(
      routing,
      (convId) => byConv.get(convId) ?? NO_SECRET_REQUESTS,
      (taskConvId) =>
        (byConv.get(taskConvId) ?? NO_SECRET_REQUESTS).filter(
          (r) => r.status === "pending",
        ),
      (r) => r.id,
      compareByCreatedAtId,
    );
  },
);

/**
 * Direct secret requests for `conversationId` merged with pending secret requests from
 * background tasks routed to it, oldest first.
 */
export function selectChatSecretRequests(
  state: HubState,
  conversationId: string | null | undefined,
  fallbackBotId?: string | null,
): readonly SecretRequest[] {
  const routing = taskRoutingIndex(state.conversations, state.tasks);
  const index = chatSecretRequestsIndex(routing, state.secretRequests);
  if (conversationId) {
    return (
      index.byConv.get(conversationId) ??
      selectConversationSecretRequests(state, conversationId)
    );
  }
  if (fallbackBotId) {
    return index.byBot.get(fallbackBotId) ?? NO_SECRET_REQUESTS;
  }
  return NO_SECRET_REQUESTS;
}

const chatBrowserHelpsIndex = memoByRefs2(
  (routing: TaskRoutingIndex, browserHelps: HubState["browserHelps"]) => {
    const waitingByConv = waitingBrowserHelpsByConversation(
      browserHelpsByConversation(browserHelps),
    );
    return buildRoutedIndex<BrowserHelp>(
      routing,
      (convId) => waitingByConv.get(convId) ?? NO_BROWSER_HELPS,
      (taskConvId) => waitingByConv.get(taskConvId) ?? NO_BROWSER_HELPS,
      (h) => h.id,
      compareByCreatedAtId,
    );
  },
);

/**
 * Waiting/watching browser handovers for `conversationId` merged with routed background
 * task browser handovers, oldest first.
 */
export function selectChatBrowserHelps(
  state: HubState,
  conversationId: string | null | undefined,
  fallbackBotId?: string | null,
): readonly BrowserHelp[] {
  const routing = taskRoutingIndex(state.conversations, state.tasks);
  const index = chatBrowserHelpsIndex(routing, state.browserHelps);
  if (conversationId) {
    return (
      index.byConv.get(conversationId) ??
      selectWaitingBrowserHelps(state, conversationId)
    );
  }
  if (fallbackBotId) {
    return index.byBot.get(fallbackBotId) ?? NO_BROWSER_HELPS;
  }
  return NO_BROWSER_HELPS;
}

const chatDesktopHelpsIndex = memoByRefs2(
  (routing: TaskRoutingIndex, desktopHelps: HubState["desktopHelps"]) => {
    const waitingByConv = waitingDesktopHelpsByConversation(
      desktopHelpsByConversation(desktopHelps),
    );
    return buildRoutedIndex<DesktopHelp>(
      routing,
      (convId) => waitingByConv.get(convId) ?? NO_DESKTOP_HELPS,
      (taskConvId) => waitingByConv.get(taskConvId) ?? NO_DESKTOP_HELPS,
      (h) => h.id,
      compareByCreatedAtId,
    );
  },
);

/**
 * Waiting desktop hand-offs for `conversationId` merged with routed background task
 * desktop hand-offs, oldest first.
 */
export function selectChatDesktopHelps(
  state: HubState,
  conversationId: string | null | undefined,
  fallbackBotId?: string | null,
): readonly DesktopHelp[] {
  const routing = taskRoutingIndex(state.conversations, state.tasks);
  const index = chatDesktopHelpsIndex(routing, state.desktopHelps);
  if (conversationId) {
    return (
      index.byConv.get(conversationId) ??
      selectWaitingDesktopHelps(state, conversationId)
    );
  }
  if (fallbackBotId) {
    return index.byBot.get(fallbackBotId) ?? NO_DESKTOP_HELPS;
  }
  return NO_DESKTOP_HELPS;
}

const chatQuarantinesIndex = memoByRefs3(
  (
    routing: TaskRoutingIndex,
    quarantines: HubState["quarantines"],
    runs: HubState["runs"],
  ) => {
    const byConv = new Map<string, SecretQuarantine[]>();
    const oldestFirst = [...quarantinesNewestFirst(quarantines)].reverse();
    for (const q of oldestFirst) {
      const run = q.runId ? own(runs, q.runId) : undefined;
      if (!run) continue;
      const list = byConv.get(run.conversationId);
      if (list) list.push(q);
      else byConv.set(run.conversationId, [q]);
    }
    return buildRoutedIndex<SecretQuarantine>(
      routing,
      (convId) => byConv.get(convId) ?? NO_QUARANTINES,
      (taskConvId) =>
        (byConv.get(taskConvId) ?? NO_QUARANTINES).filter(
          (q) => q.status === "pending",
        ),
      (q) => q.id,
      compareByCreatedAtId,
    );
  },
);

/**
 * Direct held secrets for `conversationId` merged with pending held secrets from routed
 * background tasks (joined through their runs), oldest first.
 */
export function selectChatQuarantines(
  state: HubState,
  conversationId: string | null | undefined,
  fallbackBotId?: string | null,
): readonly SecretQuarantine[] {
  const routing = taskRoutingIndex(state.conversations, state.tasks);
  const index = chatQuarantinesIndex(routing, state.quarantines, state.runs);
  if (conversationId) {
    return (
      index.byConv.get(conversationId) ??
      selectConversationQuarantines(state, conversationId)
    );
  }
  if (fallbackBotId) {
    return index.byBot.get(fallbackBotId) ?? NO_QUARANTINES;
  }
  return NO_QUARANTINES;
}

function screenSessionCompositeKey(s: ScreenSessionGrant): string {
  return `${s.deviceId}:${s.botId}:${s.conversationId}`;
}

function compareScreenSessions(
  a: ScreenSessionGrant,
  b: ScreenSessionGrant,
): number {
  if (a.expiresAt !== b.expiresAt) return a.expiresAt - b.expiresAt;
  const ka = screenSessionCompositeKey(a);
  const kb = screenSessionCompositeKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

const chatScreenSessionsIndex = memoByRefs2(
  (routing: TaskRoutingIndex, screenSessions: HubState["screenSessions"]) => {
    const byConv = screenSessionsByConversation(screenSessions);
    return buildRoutedIndex<ScreenSessionGrant>(
      routing,
      (convId) => byConv.get(convId) ?? NO_SCREEN_SESSIONS,
      (taskConvId) => byConv.get(taskConvId) ?? NO_SCREEN_SESSIONS,
      screenSessionCompositeKey,
      compareScreenSessions,
    );
  },
);

/**
 * Live screen-control grants for `conversationId` merged with routed background task
 * screen-control grants, soonest to expire first.
 */
export function selectChatScreenSessions(
  state: HubState,
  conversationId: string | null | undefined,
  fallbackBotId?: string | null,
): readonly ScreenSessionGrant[] {
  const routing = taskRoutingIndex(state.conversations, state.tasks);
  const index = chatScreenSessionsIndex(routing, state.screenSessions);
  if (conversationId) {
    return (
      index.byConv.get(conversationId) ??
      selectConversationScreenSessions(state, conversationId)
    );
  }
  if (fallbackBotId) {
    return index.byBot.get(fallbackBotId) ?? NO_SCREEN_SESSIONS;
  }
  return NO_SCREEN_SESSIONS;
}

// ── The store ───────────────────────────────────────────────────────────────────

export interface HubStore {
  getState(): HubState;
  /** Calls `listener` after every change. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** Applies events in order (`seq <= lastSeq` are skipped) with one notification. */
  applyEvents(events: readonly Event[]): void;
  /**
   * SV-03: replaces the vault list with what `vault.list` returned. Metadata only; the
   * values `vault.reveal` returns never reach the store.
   */
  setVaultItems(items: readonly VaultItem[]): void;
  /** Puts tasks from an RPC answer (`task.list`, `task.get`, `task.create`, etc.), keeping newer stream versions. */
  putTasks(tasks: readonly Task[]): void;
  /** Drops tasks by id, as `task.deleted` would. */
  removeTasks(taskIds: readonly string[]): void;
  /** Drops cached devices absent from the Hub's current `deviceIds` list (reconciled on subscribe). */
  pruneDevices(validIds: ReadonlySet<string>): void;
  /** Replaces the state with a validated snapshot. */
  hydrate(snapshot: PersistedSnapshot): void;
  /** Back to the empty state (a CursorExpired, a logout, another user). */
  reset(): void;
}

/** `subscribe` and `getState` are bound, so they can be passed straight to `useSyncExternalStore`. */
export function createStore(initial: HubState = initialState): HubStore {
  let state = initial;
  const listeners = new Set<() => void>();
  const set = (next: HubState) => {
    if (next === state) return;
    state = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    applyEvents: (events) => set(applyEvents(state, events)),
    setVaultItems(items) {
      const vaultItems: Record<string, VaultItem> = {};
      for (const item of items) vaultItems[item.id] = item;
      set({ ...state, vaultItems });
    },
    putTasks(tasks) {
      if (tasks.length === 0) return;
      const draft = new Draft(state);
      for (const t of tasks) {
        // An answer older than the task the stream already brought never replaces it.
        const prev = own(state.tasks, t.id);
        if (prev && prev.updatedAt > t.updatedAt) continue;
        draft.putTask(t);
      }
      set(draft.finish(state));
    },
    removeTasks(taskIds) {
      if (taskIds.length === 0) return;
      const draft = new Draft(state);
      for (const id of taskIds) draft.removeTask(id);
      set(draft.finish(state));
    },
    pruneDevices(validIds) {
      const stale = Object.keys(state.devices).filter(
        (id) => !validIds.has(id),
      );
      if (stale.length === 0) return;
      const draft = new Draft(state);
      for (const id of stale) draft.removeDevice(id);
      set(draft.finish(state));
    },
    hydrate: (snapshot) => set(fromSnapshot(snapshot)),
    reset: () => set(initialState),
  };
}
