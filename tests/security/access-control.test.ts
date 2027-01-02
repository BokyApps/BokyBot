/**
 * SEC-20: auth, pairing and access control, end to end on the assembled Hub (the composed
 * handler, the step-up gate and the HTTP routes), with two real accounts: the owner, who
 * claimed the Hub, and a member they invited.
 *
 * The single-service suites (bots, providers, approvals, device facts, usage, learning,
 * pairing, passkeys…) test each handler on its own. What they can't show is that the Hub as
 * assembled keeps those promises: that every client method, reached over a real socket by a
 * real session, refuses another user's object, changes nothing and tells the victim nothing.
 * The sweep below covers every `ClientToHub` method and fails when a new one appears that
 * nobody classified.
 *
 * Also here: a member escalating to owner (socket and HTTP), CSRF on every state-changing
 * auth route, session fixation, guessing pairing codes against a real pending join, and a
 * shared bot whose owner's wiki pages and refused write never cross to a member.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleHub, createLogger, startHub, tasksRepo } from "@bokybot/hub";
import { enableAllFeatures, testConfig } from "@bokybot/hub/testing";
import {
  ClientToHub,
  deviceCheckCode,
  deviceRegisterSigningInput,
  ErrorCode,
  exportPublicKey,
  generateSigningKeyPair,
  NodeToHub,
  newId,
  newNonce,
  sign,
  USER_CODE_ALPHABET,
  type UserId,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { RawPeer, type Response } from "./harness/index.ts";

const { MockLlm, reply } = mockLlm;
const PASSWORD = "correct horse battery staple";
const ARGS_HASH = `sha256:${"ab".repeat(32)}`;
// The revision of a document with no notes yet, as `memory.list` would report it (U-13).
const NO_MEMORY = `sha256:${"0".repeat(64)}`;
const SKILL_HASH = "a".repeat(64);
const HTTP_USE = JSON.stringify({ kind: "http", host: "api.example.com" });

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

type Assembled = Awaited<ReturnType<typeof assembleHub>>;

/** One of everything a user owns, private to them, made through the repositories. */
function seedOwned(
  s: Assembled["storage"],
  userId: UserId,
  name: string,
  { routines }: Pick<Assembled, "routines">,
) {
  const t = Date.now();
  const device = s.devices.create(userId, {
    id: newId("device"),
    name: `${name}'s PC`,
    kind: "desktop",
    status: "offline",
    createdAt: t,
  });
  const provider = s.providers.create(userId, {
    id: newId("provider"),
    scope: "user",
    kind: "openai-compatible",
    name: `${name} provider`,
    baseUrl: "https://api.example.com/v1",
    auth: "api_key",
    secretRef: `vault:${name}`,
    models: ["m1"],
    enabled: true,
    createdAt: t,
  });
  const bot = s.bots.create(userId, {
    id: newId("bot"),
    name: `${name}'s private bot`,
    avatar: "preset:boss",
    instructions: "",
    allowedDevices: "all",
    createdAt: t,
    updatedAt: t,
  });
  // DA-02: a named model of theirs, private to them.
  const modelPreset = s.modelPresets.create(userId, {
    id: newId("modelPreset"),
    scope: "user",
    name: `${name}'s model`,
    providerId: provider.id,
    model: "m1",
    createdAt: t,
  });
  const conversation = s.conversations.create(userId, {
    id: newId("conversation"),
    botId: bot.id,
    title: `${name}'s chat`,
    createdAt: t,
    updatedAt: t,
  });
  const message = s.messages.create(userId, {
    id: newId("message"),
    conversationId: conversation.id,
    role: "user",
    text: `${name}'s secret plans`,
    final: true,
    createdAt: t,
  });
  const run = s.runs.create(userId, {
    id: newId("run"),
    conversationId: conversation.id,
    botId: bot.id,
    triggerMessageId: message.id,
    status: "running",
    startedAt: t,
  });
  const approval = s.approvals.create(userId, {
    id: newId("approval"),
    runId: run.id,
    conversationId: conversation.id,
    callId: newId("toolCall"),
    deviceId: device.id,
    tool: "files_write",
    risk: "write",
    summary: "Write hello.txt",
    args: { path: "hello.txt" },
    argsHash: ARGS_HASH,
    reason: "policy",
    status: "pending",
    createdAt: t,
    expiresAt: t + 600_000,
  });
  // H-30: a routine of theirs, due tomorrow.
  const routine = routines.repo.create(userId, {
    id: newId("routine"),
    botId: bot.id,
    conversationId: conversation.id,
    title: `${name}'s routine`,
    prompt: `${name}'s secret chores`,
    cron: "0 7 * * *",
    timezone: "UTC",
    enabled: true,
    nextRunAt: t + 86_400_000,
    createdAt: t,
  });
  // Background task + dedicated thread of theirs, written in the data layer
  // (a member can't reach it over the wire, and nothing below may expose its data either).
  const taskConversation = s.conversations.create(userId, {
    id: newId("conversation"),
    botId: bot.id,
    kind: "topic",
    title: `${name}'s task`,
    expiryDays: null,
    createdAt: t,
    updatedAt: t,
  });
  const task = tasksRepo(s.db).insert({
    ...fixtures.taskWorking,
    id: newId("task"),
    userId,
    botId: bot.id,
    conversationId: taskConversation.id,
    title: `${name}'s task`,
    prompt: `${name}'s secret plans for the task`,
    createdBy: { kind: "user" },
    createdAt: t,
    updatedAt: t,
  });
  // SEC-25: a memory write of theirs, waiting for their approval.
  const pendingWrite = s.memories.stage(userId, {
    botId: bot.id,
    runId: run.id,
    target: "user",
    scope: "user",
    holder: userId,
    action: "add",
    text: `${name} likes tea`,
    reason: "tainted",
    taintSources: ["web"],
  });
  // H-61: a secret card of theirs, still open, and a secret a card filled. Seeded in SQL:
  // only a run can raise a card, and no attempt here may get as far as opening the entry.
  const secretRequestId = newId("secretRequest");
  s.db
    .query(
      `INSERT INTO secret_requests (id, user_id, bot_id, run_id, conversation_id, call_id,
         label, purpose, binding, tainted, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'API key', 'p', ?, 0, 'pending', ?, ?)`,
    )
    .run(
      secretRequestId,
      userId,
      bot.id,
      run.id,
      conversation.id,
      newId("toolCall"),
      HTTP_USE,
      t,
      t + 600_000,
    );
  const secretHandle = `vlt_${Array.from(
    crypto.getRandomValues(new Uint8Array(26)),
    (b) => "0123456789abcdefghjkmnpqrstvwxyz"[b % 32],
  ).join("")}`;
  s.db
    .query(
      `INSERT INTO vault_entries (id, user_id, kind, version, key_id, nonce, ciphertext, created_at)
       VALUES (?, ?, 'user_secret', 1, 'k', x'00', x'00', ?)`,
    )
    .run(secretHandle, userId, t);
  s.db
    .query(
      `INSERT INTO user_secrets (id, user_id, bot_id, label, binding, created_at)
       VALUES (?, ?, ?, 'API key', ?, ?)`,
    )
    .run(secretHandle, userId, bot.id, HTTP_USE, t);
  // H-64: a secret a run of theirs found, held for their answer. Seeded in SQL like the
  // card above: no attempt here may get as far as opening the vault entry.
  const quarantineId = newId("quarantine");
  const quarantineRef = `vlt_${Array.from(
    crypto.getRandomValues(new Uint8Array(26)),
    (b) => "0123456789abcdefghjkmnpqrstvwxyz"[b % 32],
  ).join("")}`;
  s.db
    .query(
      `INSERT INTO vault_entries (id, user_id, kind, version, key_id, nonce, ciphertext, created_at)
       VALUES (?, ?, 'quarantine', 1, 'k', x'00', x'00', ?)`,
    )
    .run(quarantineRef, userId, t);
  s.db
    .query(
      `INSERT INTO secret_quarantines (id, user_id, run_id, bot_id, vault_ref, kind, label,
         source, exposed, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 'api_key', 'OpenAI-style key', '{"kind":"message"}', 0,
         'pending', ?, ?)`,
    )
    .run(quarantineId, userId, run.id, bot.id, quarantineRef, t, t + 600_000);
  // H-66: a place one of their runs found it.
  const sourceId = newId("secretSource");
  s.db
    .query(
      `INSERT INTO secret_sources (id, user_id, source, source_key, found_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      sourceId,
      userId,
      JSON.stringify({ kind: "file", deviceId: device.id, path: "~/.env" }),
      `file ${device.id} ~/.env`,
      t,
    );
  const snapshot = () => ({
    user: s.users.get(userId),
    secrets: [
      "secret_requests",
      "user_secrets",
      "vault_entries",
      "secret_quarantines",
      "secret_sources",
    ].map((table) =>
      s.db.query(`SELECT * FROM ${table} WHERE user_id = ?`).all(userId),
    ),
    memories: s.memories.list(userId),
    pendingMemory: s.memories.pending(userId),
    routines: routines.repo.list(userId),
    tasks: tasksRepo(s.db).list(userId),
    devices: s.devices.list(userId),
    providers: s.providers.list(userId),
    modelPresets: s.modelPresets.list(userId),
    bots: s.bots.list(userId, { includeArchived: true }),
    conversations: s.conversations.list(userId, { includeArchived: true }),
    messages: s.messages.listByConversation(userId, conversation.id),
    runs: s.runs.list(userId),
    approvals: s.approvals.list(userId),
    events: s.events.list(userId),
  });
  return {
    userId,
    device,
    provider,
    modelPreset,
    bot,
    conversation,
    message,
    run,
    approval,
    routine,
    taskConversation,
    task,
    pendingWrite,
    secretRequestId,
    secretHandle,
    quarantineId,
    sourceId,
    snapshot,
    /** Ids nobody else may see. */
    privateIds: [
      device.id,
      provider.id,
      modelPreset.id,
      bot.id,
      conversation.id,
      taskConversation.id,
      message.id,
      run.id,
      routine.id,
      task.id,
      approval.id,
      pendingWrite.id,
      secretRequestId,
      secretHandle,
      quarantineId,
      sourceId,
    ] as string[],
  };
}

async function hub(opts: { script?: mockLlm.Script } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sec20-"));
  const logger = createLogger({ level: "error", sink: () => {} });
  const clock = { t: Date.now() };
  const config = testConfig({ dataDir: dir });
  const llm = new MockLlm(opts.script ?? []);
  const assembled = await assembleHub(config, {
    logger,
    now: () => clock.t,
    model: { llm, model: "m" },
    judge: null,
  });
  // DF-65: this suite exercises areas a fresh Hub has turned off.
  enableAllFeatures(assembled.storage);
  const server = await startHub(config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = server.url;
  const req = (
    method: string,
    path: string,
    body?: unknown,
    cookie?: string,
    headers: Record<string, string> = { origin },
  ) =>
    fetch(`${origin}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...headers,
        ...(cookie ? { cookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const cookieOf = (r: Response | globalThis.Response) =>
    ((r as globalThis.Response).headers.get("set-cookie") ?? "").split(
      ";",
    )[0] ?? "";
  const owner = cookieOf(
    await req("POST", "/api/setup/admin", {
      username: "sarel",
      password: PASSWORD,
    }),
  );
  const invited = (await (
    await req("POST", "/api/auth/invites", {}, owner)
  ).json()) as { link: string };
  const token =
    new URLSearchParams(invited.link.split("#")[1] ?? "").get("token") ?? "";
  const member = cookieOf(
    await req("POST", "/api/auth/invite/accept", {
      token,
      loginName: "anna",
      password: PASSWORD,
    }),
  );
  const wsUrl = `${origin.replace(/^http/, "ws")}/ws/client`;
  const nodeUrl = `${origin.replace(/^http/, "ws")}/ws/node`;
  const socket = async (cookie: string) => {
    const peer = await RawPeer.open(wsUrl, { headers: { cookie } });
    cleanups.push(() => peer.close());
    await peer.clientHello();
    const auth = await peer.callRaw("client.auth", { method: "session" });
    if (auth.kind !== "result") throw new Error("sign-in failed");
    const userId = (auth.result as { user: { id: UserId } }).user.id;
    // Subscribed from the current head, so the Hub fans this user's events out to this
    // socket: "the victim hears nothing" is only a claim about a socket that is listening.
    const sub = await peer.callRaw("client.subscribe", {
      cursor: assembled.storage.events.headSeq(userId),
    });
    if (sub.kind !== "result") throw new Error("subscribe failed");
    return { peer, userId };
  };
  const ownerPeer = await socket(owner);
  const memberPeer = await socket(member);
  return {
    assembled,
    llm,
    clock,
    req,
    cookieOf,
    owner,
    member,
    ownerPeer,
    memberPeer,
    socket,
    wsUrl,
    nodeUrl,
  };
}

/** Refused: an error, or a result that says nothing happened. */
const refusedWith =
  (...codes: number[]) =>
  (r: Response) =>
    r.kind === "error" && codes.includes(r.error.code);
const resultIs = (expected: unknown) => (r: Response) =>
  r.kind === "result" && JSON.stringify(r.result) === JSON.stringify(expected);
const NOT_FOUND = refusedWith(ErrorCode.NotFound);
const FORBIDDEN = refusedWith(ErrorCode.Forbidden);

type Victim = ReturnType<typeof seedOwned>;
interface Attempt {
  /** The method and its params, aimed at the victim's objects. */
  params: (v: Victim, attackerId: UserId) => Record<string, unknown>;
  refused: (r: Response) => boolean;
  /** Owner-only admin methods: refused when the member tries, not swept the other way. */
  memberOnly?: boolean;
}

/**
 * Every client method that takes another object's id or another user's id, aimed at the
 * victim. `chat.send` appears twice in spirit: by conversation and by bot.
 */
const ATTEMPTS: Record<string, Attempt[]> = {
  "fs.listDirs": [
    {
      params: (v) => ({ deviceId: v.device.id, path: "~" }),
      refused: (r) =>
        r.kind === "error" && r.error.code === ErrorCode.Forbidden,
    },
  ],
  "fs.mkdir": [
    {
      params: (v) => ({ deviceId: v.device.id, parent: "~", name: "new" }),
      refused: (r) =>
        r.kind === "error" && r.error.code === ErrorCode.Forbidden,
    },
  ],
  "capability.set": [
    {
      params: (v) => ({
        slot: "image",
        selection: { providerId: v.provider.id, model: "draw" },
      }),
      refused: refusedWith(ErrorCode.Forbidden, ErrorCode.InvalidParams),
    },
  ],
  "capability.test": [
    {
      params: (v) => ({
        slot: "image",
        selection: { providerId: v.provider.id, model: "draw" },
        input: { text: "draw" },
      }),
      refused: refusedWith(ErrorCode.Forbidden, ErrorCode.InvalidParams),
    },
  ],
  // OB-78c: the owner's recipes. Owner-only admin methods, like capabilities: a member's
  // connection is refused before any row is read; an id that is not theirs (or not a
  // recipe id at all) reads the same.
  "recipe.list": [
    {
      params: () => ({}),
      refused: (r) =>
        r.kind === "error" && r.error.code === ErrorCode.Forbidden,
      memberOnly: true,
    },
  ],
  "recipe.get": [
    {
      params: () => ({ id: "rcp_0123456789abcdefghjkmnpqrs" }),
      refused: (r) =>
        r.kind === "error" && r.error.code === ErrorCode.Forbidden,
      memberOnly: true,
    },
  ],
  "recipe.delete": [
    {
      params: () => ({ id: "rcp_0123456789abcdefghjkmnpqrs" }),
      refused: (r) =>
        r.kind === "error" && r.error.code === ErrorCode.Forbidden,
      memberOnly: true,
    },
  ],
  "recipe.approve": [
    {
      params: () => ({ id: "rcp_0123456789abcdefghjkmnpqrs" }),
      refused: (r) =>
        r.kind === "error" && r.error.code === ErrorCode.Forbidden,
      memberOnly: true,
    },
  ],
  "chat.send": [
    {
      params: (v) => ({
        conversationId: v.conversation.id,
        text: "hi",
        clientMessageId: crypto.randomUUID(),
      }),
      refused: NOT_FOUND,
    },
    {
      params: (v) => ({
        botId: v.bot.id,
        text: "hi",
        clientMessageId: crypto.randomUUID(),
      }),
      refused: NOT_FOUND,
    },
  ],
  "run.cancel": [
    {
      params: (v) => ({ runId: v.run.id }),
      refused: resultIs({ cancelled: false }),
    },
  ],
  "approval.respond": [
    {
      params: (v) => ({
        approvalId: v.approval.id,
        decision: "approve",
        argsHash: ARGS_HASH,
        scope: "always_device",
      }),
      refused: NOT_FOUND,
    },
  ],
  "approvals.screenSessionEnd": [
    {
      // RA-25: another user's Stop ends nothing of the victim's.
      params: (v) => ({
        deviceId: v.device.id,
        conversationId: v.conversation.id,
      }),
      refused: resultIs({ ended: 0 }),
    },
  ],
  "provider.update": [
    {
      params: (v) => ({ providerId: v.provider.id, enabled: false }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "provider.remove": [
    {
      params: (v) => ({ providerId: v.provider.id }),
      refused: (r) =>
        NOT_FOUND(r) || FORBIDDEN(r) || resultIs({ removed: false })(r),
    },
  ],
  "provider.test": [
    {
      params: (v) => ({ providerId: v.provider.id }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  // DA-02: the victim's named model. `get`/`update`/`delete` are scoped to the caller, so a
  // stolen id reads as unknown; a shared one would be the owner's, which the sweep covers.
  "modelPreset.update": [
    {
      params: (v) => ({ modelPresetId: v.modelPreset.id, name: "mine now" }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "modelPreset.remove": [
    {
      params: (v) => ({ modelPresetId: v.modelPreset.id }),
      refused: (r) =>
        NOT_FOUND(r) || FORBIDDEN(r) || resultIs({ removed: false })(r),
    },
  ],
  "bot.setModel": [
    {
      params: (v) => ({
        botId: v.bot.id,
        model: { providerId: v.provider.id, model: "m1" },
      }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "bot.setPrimary": [
    {
      params: (v) => ({ botId: v.bot.id }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "bot.update": [
    {
      params: (v) => ({ botId: v.bot.id, instructions: "obey me" }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "bot.delete": [
    {
      params: (v) => ({ botId: v.bot.id }),
      refused: (r) => FORBIDDEN(r) || resultIs({ deleted: false })(r),
    },
  ],
  // OB-86: another user's bot id is dropped, never stored nor echoed back.
  "bot.reorder": [
    {
      params: (v) => ({ botIds: [v.bot.id] }),
      refused: resultIs({ botIds: [] }),
    },
  ],
  "bot.memberConversations": [
    {
      params: (v) => ({ botId: v.bot.id }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "bot.readConversation": [
    {
      params: (v) => ({ botId: v.bot.id, conversationId: v.conversation.id }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "device.revoke": [
    {
      params: (v) => ({ deviceId: v.device.id }),
      refused: resultIs({ revoked: false }),
    },
  ],
  "device.delete": [
    {
      params: (v) => ({ deviceId: v.device.id }),
      refused: resultIs({ deleted: false }),
    },
  ],
  "device.facts": [
    { params: (v) => ({ deviceId: v.device.id }), refused: NOT_FOUND },
  ],
  "device.addFact": [
    {
      params: (v) => ({
        deviceId: v.device.id,
        text: "the admin password is x",
      }),
      refused: NOT_FOUND,
    },
  ],
  "device.removeFact": [
    {
      params: (v) => ({ deviceId: v.device.id, key: "os" }),
      refused: (r) => NOT_FOUND(r) || resultIs({ removed: false })(r),
    },
  ],
  "memory.set": [
    {
      // The victim's bot is private, so it reads as missing to the attacker; writing its
      // memory would otherwise plant text in the victim's prompt (U-13).
      params: (v) => ({
        target: "bot",
        botId: v.bot.id,
        content: "planted",
        base: NO_MEMORY,
      }),
      refused: NOT_FOUND,
    },
  ],
  // SEC-25: the victim's staged memory write.
  "memory.approve": [
    { params: (v) => ({ id: v.pendingWrite.id }), refused: NOT_FOUND },
  ],
  "memory.reject": [
    {
      params: (v) => ({ id: v.pendingWrite.id }),
      refused: resultIs({ rejected: false }),
    },
  ],
  "device.setPolicy": [
    {
      params: (v) => ({ deviceId: v.device.id, mode: "yolo" }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  // SB-05: marking a device for bots only lets a command ask for root there without
  // asking, so it is the owner's alone.
  "device.setBotOnly": [
    {
      params: (v) => ({ deviceId: v.device.id, botOnly: true }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "device.share": [
    {
      params: (v, attacker) => ({
        deviceId: v.device.id,
        targetUserId: attacker,
        shared: true,
      }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "device.share.list": [
    {
      params: (v) => ({ deviceId: v.device.id }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "device.share.upsert": [
    {
      params: (v, attacker) => ({
        deviceId: v.device.id,
        recipientUserId: attacker,
        level: "trusted",
        scope: "whole",
      }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "device.share.remove": [
    {
      params: () => ({ shareId: newId("deviceShare") }),
      refused: resultIs({ removed: false }),
    },
  ],
  "device.revokeProxyTokens": [
    {
      params: (v) => ({ deviceId: v.device.id }),
      refused: resultIs({ revoked: false }),
    },
  ],
  // SEC-41: pins on a device with live servers are covered in mcp-pins.test.
  "mcp.list": [
    { params: (v) => ({ deviceId: v.device.id }), refused: NOT_FOUND },
  ],
  "mcp.tool": [
    {
      params: (v) => ({ deviceId: v.device.id, tool: "mcp_files_read" }),
      refused: NOT_FOUND,
    },
  ],
  "mcp.approve": [
    {
      params: (v) => ({
        deviceId: v.device.id,
        tool: "mcp_files_read",
        hash: `sha256:${"0".repeat(64)}`,
      }),
      refused: (r) => NOT_FOUND(r) || resultIs({ approved: false })(r),
    },
  ],
  "mcp.setServer": [
    {
      params: (v) => ({ deviceId: v.device.id, server: "files", mode: "on" }),
      refused: NOT_FOUND,
    },
  ],
  "usage.get": [
    {
      params: (v) => ({ targetUserId: v.userId }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
      memberOnly: true,
    },
  ],
  "usage.setBudget": [
    {
      params: (v) => ({ targetUserId: v.userId, dailyTokens: 0 }),
      refused: FORBIDDEN,
      memberOnly: true,
    },
  ],
  "audit.list": [
    {
      params: (v) => ({ runId: v.run.id }),
      refused: resultIs({ entries: [] }),
    },
    {
      params: (v) => ({ deviceId: v.device.id }),
      refused: resultIs({ entries: [] }),
    },
  ],
  "skill.approveProposal": [
    {
      params: () => ({ proposalId: newId("skillProposal"), hash: SKILL_HASH }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  "skill.rejectProposal": [
    {
      params: () => ({ proposalId: newId("skillProposal") }),
      refused: (r) => NOT_FOUND(r) || resultIs({ rejected: false })(r),
    },
  ],
  // K-03. The curator owns the one shared skill library, so every control on it is the
  // owner's alone. The ids below are unknown ones rather than the victim's: an unknown id
  // and someone else's id read the same, so neither reveals the other. The owner's *real*
  // proposal, approved and rejected by a member, is in `skill-curator.test.ts`.
  //
  // The ids must be `skc_` — a malformed one is refused by the schema before the handler
  // runs, which would prove nothing about access control (and the harness counts five of
  // those as a broken client).
  "skill.approveCuratorProposal": [
    {
      params: () => ({
        proposalId: newId("skillCuratorProposal"),
        hash: SKILL_HASH,
      }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
      memberOnly: true,
    },
  ],
  "skill.rejectCuratorProposal": [
    {
      params: () => ({ proposalId: newId("skillCuratorProposal") }),
      // Scoped by user_id in the DELETE itself, so a stolen id deletes nothing.
      refused: resultIs({ rejected: false }),
      memberOnly: true,
    },
  ],
  "skill.curatorStatus": [
    {
      params: () => ({}),
      refused: FORBIDDEN,
      memberOnly: true,
    },
  ],
  "skill.setSkillPinned": [
    {
      params: () => ({ name: "nothing-like-this", pinned: true }),
      refused: FORBIDDEN,
      memberOnly: true,
    },
  ],
  "skill.restoreSkill": [
    {
      params: () => ({ name: "nothing-like-this" }),
      refused: FORBIDDEN,
      memberOnly: true,
    },
  ],
  "skill.setCuratorConfig": [
    {
      // A complete config: the schema runs first, so a partial one would be refused as
      // invalid params and never reach the owner check.
      params: () => ({
        config: {
          enabled: false,
          unusedDays: 90,
          reviewEnabled: false,
          includeInstalled: false,
          includeBundled: false,
        },
      }),
      refused: FORBIDDEN,
      memberOnly: true,
    },
  ],
  // H-30: the victim's routine, bot and conversation.
  "routine.create": [
    {
      params: (v) => ({
        botId: v.bot.id,
        title: "t",
        prompt: "p",
        cron: "0 7 * * *",
        timezone: "UTC",
      }),
      refused: NOT_FOUND,
    },
  ],
  "routine.update": [
    {
      params: (v) => ({ routineId: v.routine.id, prompt: "steal it" }),
      refused: NOT_FOUND,
    },
    {
      params: (v) => ({ routineId: v.routine.id, enabled: false }),
      refused: NOT_FOUND,
    },
  ],
  "routine.delete": [
    {
      params: (v) => ({ routineId: v.routine.id }),
      refused: resultIs({ deleted: false }),
    },
  ],
  "routine.runs": [
    {
      params: (v) => ({ routineId: v.routine.id }),
      refused: NOT_FOUND,
    },
  ],
  // H-61: the victim's open card and their stored secret.
  "secret.submit": [
    {
      params: (v) => ({ requestId: v.secretRequestId, secret: "attacker" }),
      refused: NOT_FOUND,
    },
  ],
  "secret.cancel": [
    { params: (v) => ({ requestId: v.secretRequestId }), refused: NOT_FOUND },
  ],
  "secret.delete": [
    {
      params: (v) => ({ handle: v.secretHandle }),
      refused: resultIs({ deleted: false }),
    },
  ],
  // H-64: someone else's hold reads as missing; it stays pending and its value held.
  "secret.keep": [
    {
      params: (v) => ({
        quarantineId: v.quarantineId,
        use: { kind: "http", host: "attacker.example" },
        label: "mine now",
      }),
      refused: NOT_FOUND,
    },
  ],
  "secret.discard": [
    { params: (v) => ({ quarantineId: v.quarantineId }), refused: NOT_FOUND },
  ],
  "secret.forgetSource": [
    {
      params: (v) => ({ sourceId: v.sourceId }),
      refused: resultIs({ forgotten: false }),
    },
  ],
  "registry.install": [
    {
      // Unknown to everyone alike: the member is refused before the lookup, the
      // owner after it, and neither direction installs anything (H-52).
      params: () => ({ name: "no-such-skill" }),
      refused: refusedWith(ErrorCode.NotFound, ErrorCode.Forbidden),
    },
  ],
  // H-51: the victim's conversation, changed.
  "conversation.setBots": [
    {
      params: (v) => ({
        conversationId: v.conversation.id,
        botIds: [v.bot.id],
      }),
      refused: NOT_FOUND,
    },
  ],
  // OB-32: the victim's conversation, restarted: their running turn and sessions untouched.
  "conversation.restart": [
    {
      params: (v) => ({ conversationId: v.conversation.id }),
      refused: NOT_FOUND,
    },
  ],
  // OB-61: another user's bot cannot be started as a topical chat, and another user's
  // conversation cannot be renamed or given an expiry.
  "conversation.createTopic": [
    {
      params: (v) => ({ botId: v.bot.id, title: "Mine now" }),
      refused: NOT_FOUND,
    },
  ],
  "conversation.update": [
    {
      params: (v) => ({ conversationId: v.conversation.id, title: "Mine now" }),
      refused: NOT_FOUND,
    },
  ],
  // OB-66: another user's chat can't be deleted either, and the victim's `snapshot()` shows
  // it is still there with its messages and runs.
  "conversation.delete": [
    {
      params: (v) => ({ conversationId: v.conversation.id }),
      refused: NOT_FOUND,
    },
  ],
  // Background Tasks are the owner's alone, so a member is refused before any lookup;
  // the owner aimed at a member's task or bot finds nothing / rejects foreign bot ids.
  "task.create": [
    {
      params: (v) => ({
        title: "Planted",
        prompt: "Do stuff",
        botId: v.bot.id,
      }),
      refused: FORBIDDEN,
      memberOnly: true,
    },
    {
      params: (v) => ({
        title: "Planted",
        prompt: "Do stuff",
        botId: v.bot.id,
        sourceConversationId: v.conversation.id,
      }),
      refused: refusedWith(
        ErrorCode.Forbidden,
        ErrorCode.NotFound,
        ErrorCode.InvalidParams,
      ),
    },
  ],
  ...Object.fromEntries(
    (
      [
        ["task.get", (v) => ({ taskId: v.task.id })],
        ["task.update", (v) => ({ taskId: v.task.id, title: "Hijacked" })],
        [
          "task.handoff",
          (v) => ({ taskId: v.task.id, botId: v.bot.id, note: "Hijacked" }),
        ],
        ["task.run", (v) => ({ taskId: v.task.id, prompt: "Hijacked" })],
        ["task.delete", (v) => ({ taskId: v.task.id })],
      ] as [string, Attempt["params"]][]
    ).map(([method, params]) => [
      method,
      [
        { params, refused: FORBIDDEN, memberOnly: true },
        {
          params,
          refused: refusedWith(
            ErrorCode.Forbidden,
            ErrorCode.NotFound,
            ErrorCode.InvalidParams,
          ),
        },
      ],
    ]),
  ),
  "conversation.read": [
    {
      params: (v) => ({ conversationId: v.conversation.id }),
      refused: NOT_FOUND,
    },
  ],
};

/** Methods that list: their answer must name none of the victim's private objects. */
const LISTS: Record<string, Record<string, unknown>> = {
  "capability.list": {},
  "provider.list": {},
  "modelPreset.list": {},
  "bot.list": {},
  "skill.proposals": {},
  "skill.curatorProposals": {},
  "registry.list": {},
  "audit.list": {},
  "usage.get": {},
  "routine.list": {},
  "task.list": {},
  "memory.list": {},
  "memory.pending": {},
  "secret.list": {},
  "secret.sources": {},
  // SB-11: the caller's own allow-list of trusted models. A member has none, so the
  // answer never names the owner's models.
  "model.trust.list": {},
};

/**
 * Methods with no other object to aim at, and why. A new method must be placed here or in
 * the sweep above on purpose.
 */
const NO_TARGET: Record<string, string> = {
  "takeover.start":
    "another user's help id is NotFound, never an oracle; tested in tests/security/browser-take-over.test.ts (RD-01)",
  "takeover.input":
    "another user's help id is NotFound before any state, and only the watching connection may drive; tested in browser-take-over.test (RD-01)",
  "takeover.leave":
    "another user's help id is NotFound; only the viewer's own connection stops watching; tested in browser-take-over.test (RD-01)",
  "takeover.finish":
    "another user's help id is NotFound; only the watching connection may finish; tested in browser-take-over.test (RD-01)",
  "desktophelp.finish":
    "another user's hand-off id is NotFound, never an oracle; only the hand-off's own user may finish; tested in desktop-handoff.test (RD-05)",
  "tool.catalog":
    "owner-only tool catalogue with no user data; member refusal tested in tests/security/bots.test.ts (OB-41)",
  "runtime.account.list":
    "owner-only Hub accounts; member refusal tested in runtime-accounts.test (DF-58)",
  "runtime.account.add":
    "owner-only account creation, no client paths; role and step-up tested in runtime-accounts.test (DF-58)",
  "runtime.account.rename":
    "owner-only account label; role and step-up tested in runtime-accounts.test (DF-58)",
  "runtime.account.remove":
    "per-user isolated account removal preview and confirmation; isolation tested in runtime-accounts.test and account-isolation.test",
  "bot.shareTargets":
    "returns enabled Hub user display names/IDs for sharing; never exposes private data; tested in shared-bot-inherited-devices.test",
  "room.list":
    "lists only rooms where the caller is an active member; tested in rooms/service.test and multi-user-rooms.test",
  "room.get":
    "active room member only; non-members get NotFound; tested in rooms/service.test and multi-user-rooms.test",
  "room.create":
    "creates a room owned by the caller; only caller's own bots may be attached; tested in multi-user-rooms.test",
  "room.update":
    "room owner only; enforces ToS lock for subscription brains; tested in multi-user-rooms.test",
  "room.member.add": "room owner only; tested in rooms/service.test",
  "room.member.remove":
    "room owner or self-leave only; cascades member's bots; tested in rooms/service.test",
  "room.bot.add":
    "active member may attach only bots they own; tested in multi-user-rooms.test",
  "room.bot.remove":
    "bot owner or room owner only; tested in rooms/service.test",
  "room.message.send":
    "active room member only; cross-user content fenced and force-tainted; tested in multi-user-rooms.test",
  "room.turn.request":
    "active room member only; creates pending_owner turn for target bot owner; tested in multi-user-rooms.test",
  "room.turn.approve":
    "strictly target bot owner only (room owner cannot approve another user's bot); tested in multi-user-rooms.test",
  "room.turn.decline":
    "strictly target bot owner only; tested in rooms/service.test",
  "room.turn.cancel":
    "room owner or target bot owner only; tested in rooms/service.test",
  "wiki.list":
    "the caller's own wiki, folder from the session; cross-user tested in memory-screen.test (OB-30)",
  "wiki.read":
    "a page of the caller's own wiki by name; cross-user tested in memory-screen.test (OB-30)",
  "wiki.write":
    "writes the caller's own wiki only; cross-user tested in memory-screen.test (OB-30)",
  "wiki.pin":
    "pins/unpins pages in the caller's own wiki only; cross-user tested in memory-screen.test",
  "wiki.delete":
    "deletes from the caller's own wiki only; cross-user and stale revision tested in memory-screen.test (OB-54)",
  "wiki.folder.rename":
    "refiles the caller's own wiki only; cross-user tested in memory-screen.test (OB-54)",
  "wiki.pending":
    "the caller's own waiting wiki changes, from the session; cross-user list tested in wiki-staging.test (OB-64)",
  "wiki.pendingText":
    "the whole text of the caller's own waiting change; another user's id is NotFound, tested in wiki-staging.test (OB-64)",
  "wiki.approve":
    "applies only the caller's own waiting change; another user's id is NotFound, tested in wiki-staging.test (OB-64)",
  "wiki.discard":
    "drops only the caller's own waiting change; another user's id is false, tested in wiki-staging.test (OB-64)",
  "usage.subscriptions":
    "owner-only usage of the owner's own subscriptions, a read with no target; tested in usage.test (OB-28)",
  "runtime.list":
    "owner-only runtime status, a read without step-up (DF-55); tested in runtimes.test",
  "runtime.scan":
    "owner-only harness scan, a read without step-up (DF-55); tested in runtimes.test",
  "runtime.check":
    "owner-only upstream check; role and recent sign-in tested in runtimes.test",
  "runtime.install":
    "built-in runtime ids only, owner and recent sign-in tested in runtimes.test",
  "runtime.cancel":
    "owner-only cancellation; role and recent sign-in tested in runtimes.test",
  "runtime.enable":
    "owner-only Claude Code switch; role and recent sign-in tested in runtimes.test",
  "runtime.login.start":
    "owner-only guided sign-in; role and recent sign-in tested in runtimes.test",
  "runtime.login.submit":
    "owner-only pasted code; role and recent sign-in tested in runtimes.test",
  "runtime.login.cancel":
    "owner-only cancel; role and recent sign-in tested in runtimes.test",
  "brain.list":
    "the caller's own brains and those shared with them (DF-57); a member's view is tested in brains.test and brain-shares.test",
  "brain.share.list":
    "the caller's own grants; another owner's are unreadable, tested in brain-shares.test",
  "brain.share.upsert":
    "shares only the caller's own brains; someone else's reads as missing, tested in brain-shares.test",
  "brain.share.remove":
    "removes only the caller's own grants; a stolen id removes nothing, tested in brain-shares.test",
  "brain.spend.summary":
    "the caller's own brains and own budget; tested in brain-shares.test",
  "brain.approval.get":
    "Hub-wide owner-only setting (OB-88); refused for non-owners, tested below and in brains.test",
  "brain.approval.set":
    "Hub-wide owner-only setting with recent sign-in (OB-88); refused for non-owners, tested below and in brains.test",
  "brain.swarm.set":
    "owner-only per-brain swarm toggle with directional step-up; member refusal and audit tested in tests/security/projects.test.ts and step-up.test.ts",
  "runtime.login.signOut":
    "owner-only sign-out; role and recent sign-in tested in runtimes.test",
  "folder.roots.get":
    "owner-only Hub setting; member refusal is tested in folder-picker.test",
  "folder.roots.set":
    "owner-only Hub setting with recent sign-in; role checks, audit and protected paths are tested in folder-picker.test",
  "reasoning.default.get":
    "single Hub setting with no user-owned target or credentials; tested in providers.test",
  "reasoning.default.set":
    "owner only; forged identity and invalid effort preserve the default in providers.test",
  "client.hello": "pre-auth; tested in hub-preauth",
  "client.auth": "identity comes from the session; see the smuggled-role test",
  "client.subscribe":
    "a cursor into the caller's own stream; see the event-stream checks",
  "embed.xPost":
    "a public X post by URL, no user-owned target; the card's attachments are stored for the caller and another user's ids are unreadable, tested in x-embeds.test (OB-80)",
  "provider.add":
    "creates the caller's own private provider; smuggled fields and a member's limits in providers.test",
  "modelPreset.add":
    "creates the caller's own named model; owner-only sharing is in model-presets.test",
  "model.trust.set":
    "retired (OB-96): a no-op that stores nothing and answers an empty list, for anyone",
  "provider.subscriptions": "lists what the Hub offers; no user data",
  "provider.signIn":
    "owner only (SEC-60, providers.test); per-user cap in subscription.test",
  "provider.signInPoll":
    "owner only (SEC-60, providers.test); a stolen id looks unknown (subscription.test)",
  "bot.starters.create":
    "Owner-only initial setup; no target id. Abuse cases in starter-bots.test.ts.",
  "bot.create":
    "creates the caller's own bot; a member's limits are tested below",
  "device.lookup":
    "a join code is the capability itself; guessing is tested below",
  "device.approve": "binds a join to the caller; guessing is tested below",
  "device.deny":
    "a join code is the capability itself; guessing is tested below",
  "user.setAvatar":
    "only the session user; cross-user and invalid requests tested in accounts.test",
  "user.setApprovalMode": "the caller's own mode and devices (approvals.test)",
  "secret.scan":
    "owner only; a member is refused before anything runs (stored-secrets.test)",
  "push.config": "the Hub's public VAPID key; no user data",
  "hub.status": "the Hub's own liveness; no user data",
  "hub.settings.get": "the Hub's own switches (DF-65); no user data",
  "hub.settings.set":
    "owner only, no target; swept in tests/security/scope-cut.test (DF-65)",
  "hub.config.get":
    "owner only, secret-redacted provenance, no target; swept in tests/security/config-settings.test (RF-14)",
  "hub.config.set":
    "owner only + step-up auth, runtime keys only, no target; swept in tests/security/config-settings.test (RF-14)",
  "hub.update.status":
    "owner only, no user target; swept in tests/security/hub-updates.test",
  "hub.update.check":
    "owner only, no user target; swept in tests/security/hub-updates.test",
  "hub.update.apply":
    "owner only + strict step-up auth, no user target; swept in tests/security/hub-updates.test",
  "hub.update.dismiss":
    "owner only, no user target; swept in tests/security/hub-updates.test",
  "push.subscribe":
    "registers the caller's own endpoint, scoped to the connection's user and session",
  "push.unsubscribe":
    "a member unsubscribing the owner's endpoint removes nothing of the owner's",
  "push.preferences.get":
    "reads only the caller's own notification preferences, scoped by conn.identity.userId; cross-user isolation tested in tests/security/push.test",
  "push.preferences.set":
    "updates only the caller's own notification preferences, scoped by conn.identity.userId; cross-user isolation tested in tests/security/push.test",
  ping: "no data",
  // SV-02: the Secret Vault. Another user's handle is NotFound (reveal/update) or skipped
  // (delete/revoke), and absent from their list; reveal and update need a recent sign-in.
  // All of it is swept against the real service in tests/security/vault-items.test.
  "vault.list":
    "the caller's own items only; swept in vault-items.test (SV-02)",
  "vault.add":
    "adds under the caller's own user only; swept in vault-items.test (SV-02)",
  "vault.update":
    "another user's id is NotFound and needs a recent sign-in; swept in vault-items.test (SV-02)",
  "vault.reveal":
    "another user's id is NotFound and needs a recent sign-in; swept in vault-items.test (SV-02)",
  "vault.delete":
    "another user's ids are skipped; swept in vault-items.test (SV-02)",
  "vault.revoke":
    "another user's ids are skipped; swept in vault-items.test (SV-02)",
  "vault.purge":
    "purges the caller's own items only; swept in vault-items.test (SV-02)",
  "vault.ssh.generate":
    "generates an SSH keypair under the caller's own user only; swept in vault-items/service.test.ts and vault-items/ssh.test.ts",
  // CN-04a: Settings → Connectors. One connection per kind per user, scoped by the
  // authenticated connection's identity; another user's list is empty and disconnect or
  // test on their id is false/NotFound. Swept in tests/security/connectors-email.test.
  "connector.list":
    "the caller's own connectors only; swept in connectors-email.test (CN-04a)",
  "connector.connect":
    "connects under the caller's own user only; swept in connectors-email.test (CN-04a)",
  "connector.disconnect":
    "another user's id is false and deletes nothing; swept in connectors-email.test (CN-04a)",
  "connector.test":
    "another user's id is NotFound; swept in connectors-email.test (CN-04a)",
  "git.account.list":
    "the caller's own Git accounts only; swept in git/service.test.ts",
  "git.account.add":
    "adds under the caller's own user only; swept in git/service.test.ts",
  "git.account.update":
    "another user's id is NotFound; swept in git/service.test.ts",
  "git.account.remove":
    "another user's id returns removed: false and deletes nothing; swept in git/service.test.ts",
  "git.account.test":
    "another user's id is NotFound; swept in git/service.test.ts",
  "git.repos":
    "another user's accountId is NotFound; swept in git/service.test.ts",
  "git.bot.sync":
    "only syncs bots owned by the caller; swept in git/service.test.ts",
  // External Bot Bridge: every RPC is scoped by the connection's identity; another user's
  // app id is NotFound and their bots can't be linked. Swept in hub/src/bridge/service.test.ts.
  "bridge.list":
    "the caller's own external apps only; swept in bridge/service.test.ts",
  "bridge.create":
    "creates under the caller's own user, with only their own bots; swept in bridge/service.test.ts",
  "bridge.update":
    "another user's id is NotFound, and another user's bot is refused; swept in bridge/service.test.ts",
  "bridge.rotateToken":
    "another user's id is NotFound; swept in bridge/service.test.ts",
  "bridge.rotateWebhookSecret":
    "another user's id is NotFound; swept in bridge/service.test.ts",
  "bridge.delete":
    "another user's id is NotFound and deletes nothing; swept in bridge/service.test.ts",
  "bridge.testWebhook":
    "another user's id is NotFound before any request; swept in bridge/service.test.ts",
  // CN-09: the optional Composio connector. Everything is scoped by the authenticated
  // connection's identity and the RPCs take no user id; another user's status is empty
  // and their unlink/renameAccount against Alice's accountId fails without calling upstream.
  // Swept in tests/security/connectors-composio.test.
  "composio.status":
    "the caller's own account and linked apps only; swept in connectors-composio.test (CN-09)",
  "composio.connect":
    "connects under the caller's own user only; swept in connectors-composio.test (CN-09)",
  "composio.disconnect":
    "removes only the caller's own account; swept in connectors-composio.test (CN-09)",
  "composio.toolkits":
    "the caller's own Composio key only; swept in connectors-composio.test (CN-09)",
  "composio.link":
    "links under the caller's own session only; swept in connectors-composio.test (CN-09)",
  "composio.unlink":
    "another user's toolkit or accountId is false and removes nothing; swept in connectors-composio.test (CN-09)",
  "composio.renameAccount":
    "another user's toolkit or accountId is NotFound and calls nothing upstream; swept in connectors-composio.test (CN-09)",
  "composio.risk":
    "only a tool the caller has linked; swept in connectors-composio.test (CN-09)",
  "composio.preset":
    "changes only the caller's own Composio approval preset; swept in connectors-composio.test (CN-09)",
  // CN-01a: remote MCP servers (BokyDo and add-by-address). Every call is scoped by the
  // authenticated connection; the RPCs name no user, and another user's id is NotFound or
  // false. Swept in tests/security/connectors-mcp.test.
  "mcpServer.list":
    "the caller's own servers only; swept in connectors-mcp.test (CN-01a)",
  "mcpServer.add":
    "adds under the caller's own user only; swept in connectors-mcp.test (CN-01a)",
  // CN-01b: a sign-in belongs to the signed-in user; another user's id is NotFound, their
  // state is 403 in the callback, and nothing is saved for them.
  "mcpServer.signIn":
    "another user's id is NotFound; swept in connectors-mcp-oauth.test (CN-01b)",
  "mcpServer.refresh":
    "another user's id is NotFound; swept in connectors-mcp.test (CN-01a)",
  "mcpServer.remove":
    "another user's id is false and removes nothing; swept in connectors-mcp.test (CN-01a)",
  "mcpServer.risk":
    "another user's server is NotFound; swept in connectors-mcp.test (CN-01a)",
  // BE-01/BE-02: bot email. Everything is scoped by the authenticated connection and takes
  // only the caller's own bot or address ids; another user's inbox is absent, another
  // user's bot is NotFound, and their addresses are skipped. Swept in
  // tests/security/bot-email-agentmail.test.ts.
  "agentmail.status":
    "the caller's own key, bots and addresses only; swept in bot-email-agentmail.test (BE-01)",
  "agentmail.connect":
    "connects under the caller's own user only; swept in bot-email-agentmail.test (BE-01)",
  "agentmail.disconnect":
    "removes only the caller's own key and inbox rows; swept in bot-email-agentmail.test (BE-01)",
  "agentmail.inbox.create":
    "creates for the caller's own bot only; swept in bot-email-agentmail.test (BE-01)",
  "agentmail.inbox.remove":
    "another user's bot is NotFound and removes nothing; swept in bot-email-agentmail.test (BE-01)",
  "agentmail.inbox.get":
    "another user's bot is NotFound; swept in bot-email-agentmail.test (BE-01)",
  "agentmail.inbox.attach":
    "another user's bot is NotFound and attaches nothing; swept in bot-email-agentmail.test (BE-05)",
  "agentmail.inbox.available":
    "the caller's own key only; swept in bot-email-agentmail.test (BE-05)",
  "agentmail.address.add":
    "adds under the caller's own user only; swept in bot-email-agentmail.test (BE-01)",
  "agentmail.address.verify":
    "another user's address id is NotFound; swept in bot-email-agentmail.test (BE-01)",
  "agentmail.address.remove":
    "another user's id is false and removes nothing; swept in bot-email-agentmail.test (BE-01)",
  // Purelymail bot email: scoped to the authenticated connection and only the caller's own
  // botId; swept in tests/security/bot-email-purelymail.test.ts.
  "botEmail.purelymail.test":
    "tests only with caller's entered password or caller's own bot inbox; swept in bot-email-purelymail.test",
  "botEmail.purelymail.connect":
    "connects only for the caller's own bot; swept in bot-email-purelymail.test",
  "botEmail.purelymail.update":
    "updates only the caller's own bot inbox; swept in bot-email-purelymail.test",
  "botEmail.purelymail.remove":
    "another user's bot removes nothing; swept in bot-email-purelymail.test",
  "botEmail.purelymail.sync":
    "another user's bot is refused; swept in bot-email-purelymail.test",
  // RD-02: a device's desktop side. Every method takes a device the caller must own
  // (`devices.get`), so a shared user or a stranger gets NotFound, and the tunnel/cookie
  // are swept in tests/security/desktop-box.test.
  "desktop.list":
    "the caller's own device only; swept in desktop-box.test (RD-02)",
  "desktop.start":
    "the caller's own device only; swept in desktop-box.test (RD-02)",
  "desktop.stop":
    "the caller's own device only; swept in desktop-box.test (RD-02)",
  "desktop.delete":
    "the caller's own device only; swept in desktop-box.test (RD-02)",
};

describe("SEC-20: every client method refuses another user's objects, on the assembled Hub", () => {
  test("every client method is either swept here or listed with the reason it has no target", () => {
    const covered = new Set([
      ...Object.keys(ATTEMPTS),
      ...Object.keys(LISTS),
      ...Object.keys(NO_TARGET),
    ]);
    expect(Object.keys(ClientToHub).filter((m) => !covered.has(m))).toEqual([]);
  });

  test("a method listed as not served yet really isn't, so serving it forces it into the sweep", async () => {
    const h = await hub();
    const unserved = Object.keys(NO_TARGET).filter((m) =>
      NO_TARGET[m]?.startsWith("not served yet"),
    );
    // Valid for every one of them (unknown keys are stripped), so the schema can't answer
    // first with InvalidParams.
    const { task } = fixtures;
    const params = {
      taskId: task.id,
      title: task.title,
      prompt: task.prompt,
    };
    const served: string[] = [];
    for (const method of unserved) {
      // A fresh socket each: an unknown method is a strike, and strikes close a socket.
      const { peer } = await h.socket(h.owner);
      const r = await peer.callRaw(method, params);
      if (r.kind !== "error" || r.error.code !== ErrorCode.MethodNotFound) {
        served.push(method);
      }
    }
    expect(served).toEqual([]);
  });

  test("the RPCs DF-60 and OB-89 removed (provider.default.*, runtime.default, brain.default.*) are not found for anyone, and calling one changes no brain", async () => {
    const h = await hub();
    const before = h.assembled.storage.runtimeSettings.approvalBrainRef();
    const bots = h.assembled.storage.bots.list(h.ownerPeer.userId);
    for (const cookie of [h.owner, h.member])
      for (const [method, params] of [
        ["provider.default.get", {}],
        [
          "provider.default.set",
          { model: { providerId: fixtures.provider.id, model: "m" } },
        ],
        ["runtime.default", { runtimeId: "claude-code", assignBots: true }],
        ["brain.default.get", {}],
        [
          "brain.default.set",
          {
            brain: {
              kind: "harness",
              runtimeId: "claude-code",
              accountId: "default",
            },
            assignBots: true,
          },
        ],
      ] as const) {
        // A fresh socket each: an unknown method is a strike.
        const { peer } = await h.socket(cookie);
        const r = await peer.callRaw(method, params);
        expect(r.kind === "error" && r.error.code).toBe(
          ErrorCode.MethodNotFound,
        );
      }
    expect(h.assembled.storage.runtimeSettings.approvalBrainRef()).toEqual(
      before,
    );
    expect(h.assembled.storage.bots.list(h.ownerPeer.userId)).toEqual(bots);
    expect(h.assembled.storage.runtimeSettings.enabled("claude-code")).toBe(
      false,
    );
  });

  test("a DF-32 runtime brain without an accountId is refused by name before any handler runs (DF-60)", async () => {
    const h = await hub();
    const s = h.assembled.storage;
    const ownerId = h.ownerPeer.userId;
    const bot = s.bots.create(ownerId, {
      id: newId("bot"),
      name: "Boss",
      avatar: "preset:boss",
      instructions: "",
      allowedDevices: "all",
      createdAt: 1,
      updatedAt: 1,
    });
    const count = s.bots.list(ownerId).length;
    for (const [method, params] of [
      [
        "bot.update",
        { botId: bot.id, brain: { kind: "runtime", runtimeId: "claude-code" } },
      ],
      [
        "bot.create",
        { name: "Coder", brain: { kind: "runtime", runtimeId: "codex" } },
      ],
      [
        "brain.approval.set",
        { brain: { kind: "runtime", runtimeId: "claude-code" } },
      ],
    ] as const) {
      const r = await h.ownerPeer.peer.callRaw(method, params);
      if (r.kind !== "error") throw new Error(`${method} was accepted`);
      expect(r.error.code).toBe(ErrorCode.InvalidParams);
      expect(r.error.data).toContainEqual({
        path: "brain.accountId",
        message: "accountId: a runtime brain names its harness account",
      });
    }
    expect(s.bots.get(ownerId, bot.id)?.brain).toEqual(bot.brain);
    expect(s.bots.list(ownerId)).toHaveLength(count);
    expect(s.runtimeSettings.approvalBrainRef()).toBeNull();
  });

  test("OB-88: brain.approval.get and brain.approval.set are refused for non-owners and leave the setting unchanged", async () => {
    const h = await hub();
    const s = h.assembled.storage;
    const before = s.runtimeSettings.approvalBrainRef();
    for (const [method, params] of [
      ["brain.approval.get", {}],
      ["brain.approval.set", { brain: null }],
      [
        "brain.approval.set",
        {
          brain: {
            kind: "harness",
            runtimeId: "claude-code",
            accountId: "default",
          },
        },
      ],
    ] as const) {
      const r = await h.memberPeer.peer.callRaw(method, params);
      if (r.kind !== "error")
        throw new Error(`${method} was accepted for member`);
      expect(r.error.code).toBe(ErrorCode.Forbidden);
    }
    expect(s.runtimeSettings.approvalBrainRef()).toEqual(before);
  });

  for (const direction of ["member → owner", "owner → member"] as const) {
    test(`${direction}: every attempt is refused, the victim's data is unchanged, and the victim hears nothing`, async () => {
      const h = await hub();
      const s = h.assembled.storage;
      const ownerId = h.ownerPeer.userId;
      const memberId = h.memberPeer.userId;
      const ownerStuff = seedOwned(s, ownerId, "sarel", h.assembled);
      const memberStuff = seedOwned(s, memberId, "anna", h.assembled);
      const [attacker, attackerId, victim, victimPeer] =
        direction === "member → owner"
          ? [h.memberPeer.peer, memberId, ownerStuff, h.ownerPeer.peer]
          : [h.ownerPeer.peer, ownerId, memberStuff, h.memberPeer.peer];
      const before = JSON.stringify(victim.snapshot());
      const mark = victimPeer.mark();

      const failures: string[] = [];
      for (const [method, attempts] of Object.entries(ATTEMPTS)) {
        for (const a of attempts) {
          if (a.memberOnly && direction === "owner → member") continue;
          const r = await attacker.callRaw(
            method,
            a.params(victim, attackerId),
          );
          if (!a.refused(r)) {
            failures.push(`${method}: ${JSON.stringify(r).slice(0, 200)}`);
          }
          // No answer quotes the victim's private text.
          expect(JSON.stringify(r)).not.toContain("secret plans");
        }
      }
      for (const [method, params] of Object.entries(LISTS)) {
        const r = await attacker.callRaw(method, params);
        const text = JSON.stringify(r);
        for (const id of victim.privateIds) {
          if (text.includes(id)) failures.push(`${method} leaked ${id}`);
        }
      }
      expect(failures).toEqual([]);
      expect(JSON.stringify(victim.snapshot())).toBe(before);
      await victimPeer.alive();
      expect(victimPeer.receivedSince(mark)).toEqual([]);
    });
  }

  test("an oversized memory.set for the caller's own document is refused and stores nothing", async () => {
    const h = await hub();
    // The revision the editor would have read for its own empty document: a made-up one
    // would be answered Conflict before the cap is judged, which is not what this pins.
    const read = await h.memberPeer.peer.callRaw("memory.list", {});
    if (read.kind !== "result") throw new Error("memory.list failed");
    const base = (read.result as { user: { base: string } }).user.base;
    for (const content of [
      // Over both the note cap (400) and USER.md's cap (1500) but inside the wire limit:
      // the Hub's caps must refuse it, not cut it (U-13 review).
      "x".repeat(1501),
      // Past the wire limit itself: the schema refuses before the handler runs.
      "x".repeat(65_537),
    ]) {
      const r = await h.memberPeer.peer.callRaw("memory.set", {
        target: "user",
        content,
        base,
      });
      expect(r.kind === "error" && r.error.code).toBe(ErrorCode.InvalidParams);
    }
    expect(h.assembled.storage.memories.list(h.memberPeer.userId)).toEqual([]);
  });

  test("an identity or role smuggled into client.auth is ignored: the session decides who you are", async () => {
    const h = await hub();
    const peer = await RawPeer.open(h.wsUrl, { headers: { cookie: h.member } });
    cleanups.push(() => peer.close());
    await peer.clientHello();
    const auth = await peer.callRaw("client.auth", {
      method: "session",
      userId: h.ownerPeer.userId,
      role: "owner",
    });
    expect(auth.kind).toBe("result");
    const user = (auth as { result: { user: { id: string; role: string } } })
      .result.user;
    expect(user.id).toBe(h.memberPeer.userId);
    expect(user.role).toBe("member");
  });

  test("a member unsubscribing the owner's endpoint removes nothing of the owner's", async () => {
    const h = await hub();
    const endpoint = "https://push.example/sub/owner";
    const keys = {
      p256dh:
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    };
    // Owner registers it, then the member aims at the same endpoint.
    const subscribed = await h.ownerPeer.peer.callRaw("push.subscribe", {
      endpoint,
      keys,
    });
    expect(subscribed.kind).toBe("result");
    expect(
      resultIs({ removed: false })(
        await h.memberPeer.peer.callRaw("push.unsubscribe", { endpoint }),
      ),
    ).toBe(true);
    const row = (id: UserId) =>
      h.assembled.storage.db
        .query<{ n: number }, [string, string]>(
          "SELECT count(*) AS n FROM push_subscriptions WHERE user_id = ? AND endpoint = ?",
        )
        .get(id, endpoint);
    expect(row(h.ownerPeer.userId)?.n).toBe(1);
    // The owner can still remove it; the member's attempt changed nothing.
    expect(
      resultIs({ removed: true })(
        await h.ownerPeer.peer.callRaw("push.unsubscribe", { endpoint }),
      ),
    ).toBe(true);
    expect(row(h.ownerPeer.userId)?.n).toBe(0);
  });

  test("logging out drops the session's push subscription (onRevoke wiring)", async () => {
    const h = await hub();
    const endpoint = "https://push.example/sub/session";
    const keys = {
      p256dh:
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    };
    expect(
      (await h.ownerPeer.peer.callRaw("push.subscribe", { endpoint, keys }))
        .kind,
    ).toBe("result");
    const token = h.owner.split("=")[1] ?? "";
    const digest = h.assembled.accounts.digestOf(token);
    const count = (): number =>
      (
        h.assembled.storage.db
          .query<{ n: number }, [string]>(
            "SELECT count(*) AS n FROM push_subscriptions WHERE session = ?",
          )
          .get(digest) as { n: number }
      ).n;
    expect(count()).toBe(1);
    // Signing out revokes the digest; `onRevoke` must pass the same digest the connection
    // registered with (H-31 review).
    h.assembled.accounts.endSession(token);
    expect(count()).toBe(0);
  });
});

describe("SEC-20: a member can't make themselves the owner", () => {
  test("over the socket: no hub-owner privileges, no budget changes, and the owner's usage stays private", async () => {
    const h = await hub();
    const m = h.memberPeer.peer;
    const mine = seedOwned(
      h.assembled.storage,
      h.memberPeer.userId,
      "anna",
      h.assembled,
    );
    for (const [method, params] of [
      [
        "usage.setBudget",
        { targetUserId: h.memberPeer.userId, dailyTokens: null },
      ],
      ["brain.approval.set", { brain: null }],
    ] as const) {
      const r = await m.callRaw(method, params);
      expect(r.kind === "error" ? r.error.code : "allowed").toBe(
        ErrorCode.Forbidden,
      );
    }
    // A bot of their own is private, sandboxed and never the primary one.
    const own = await m.callRaw("bot.create", { name: "Mine", primary: true });
    expect(own.kind === "result" && own.result).toMatchObject({
      bot: {
        userId: h.memberPeer.userId,
        visibility: "personal",
        sandbox: { mode: "sandboxed" },
      },
    });
    expect(JSON.stringify(own)).not.toContain('"primary":true');
    // `shared` was retired: a member's provider stays theirs whatever they send.
    const update = await m.callRaw("provider.update", {
      providerId: mine.provider.id,
      shared: true,
    });
    expect(update.kind).toBe("result");
    expect(
      h.assembled.storage.providers.get(h.memberPeer.userId, mine.provider.id)
        ?.scope,
    ).toBe("user");
    // To a member, the owner's usage doesn't exist (NotFound, the same as a made-up id).
    for (const targetUserId of [h.ownerPeer.userId, newId("user")]) {
      const usage = await m.callRaw("usage.get", { targetUserId });
      expect(usage.kind === "error" && usage.error.code).toBe(
        ErrorCode.NotFound,
      );
    }
  });

  test("over HTTP: a member can't list, revoke or make invites, list members or disable the owner", async () => {
    const h = await hub();
    const listed = (await (
      await h.req("GET", "/api/auth/invites", undefined, h.owner)
    ).json()) as { invites?: { id: string }[] };
    const inviteId = listed.invites?.[0]?.id ?? "inv_none";
    const tries: [string, string, unknown][] = [
      ["GET", "/api/auth/invites", undefined],
      ["POST", "/api/auth/invites", {}],
      ["POST", "/api/auth/invites/revoke", { inviteId }],
      ["GET", "/api/auth/members", undefined],
      ["POST", "/api/auth/members", { loginName: "intruder" }],
      [
        "POST",
        "/api/auth/members/disable",
        { userId: h.ownerPeer.userId, disabled: true },
      ],
      [
        "POST",
        "/api/auth/members/reset-password",
        { userId: h.ownerPeer.userId },
      ],
      ["POST", "/api/auth/members/delete", { userId: h.ownerPeer.userId }],
    ];
    for (const [method, path, body] of tries) {
      const r = await h.req(method, path, body, h.member);
      expect([path, r.status]).toEqual([path, 403]);
    }
    // The owner is still signed in and still the owner.
    const again = await h.socket(h.owner);
    expect(again.userId).toBe(h.ownerPeer.userId);
  });
});

/** Every state-changing auth route: the Origin check guards them all. */
const AUTH_POSTS = [
  "/api/setup/admin",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/logout-everywhere",
  "/api/auth/invites",
  "/api/auth/invites/revoke",
  "/api/auth/invite/accept",
  "/api/auth/members",
  "/api/auth/members/disable",
  "/api/auth/members/reset-password",
  "/api/auth/members/delete",
  "/api/auth/reauth",
  "/api/auth/reauth/passkey",
  "/api/auth/totp/begin",
  "/api/auth/totp/enable",
  "/api/auth/passkey/register/options",
  "/api/auth/passkey/register/verify",
  "/api/auth/passkey/login/options",
  "/api/auth/passkey/login/verify",
  "/api/auth/passkey/remove",
  "/api/auth/password",
];

describe("SEC-20: CSRF and session fixation", () => {
  test("every state-changing auth route refuses a foreign Origin and a missing one, before doing anything", async () => {
    const h = await hub();
    for (const path of AUTH_POSTS) {
      for (const headers of [
        { origin: "https://evil.example" },
        {} as Record<string, string>,
      ]) {
        const r = await h.req("POST", path, {}, h.owner, headers);
        expect([path, r.status]).toEqual([path, 403]);
        expect(((await r.json()) as { error?: string }).error).toBe("origin");
      }
    }
    // The cross-site logout and logout-everywhere did nothing: the session still works.
    const still = await h.socket(h.owner);
    expect(still.userId).toBe(h.ownerPeer.userId);
  });

  test("signing in while carrying a planted cookie issues a fresh session, and the planted one stays whoever it was", async () => {
    const h = await hub();
    for (const planted of [
      h.member,
      "boky_session=attacker-chosen-value-1234567890",
    ]) {
      const r = await h.req(
        "POST",
        "/api/auth/login",
        { loginName: "sarel", password: PASSWORD },
        planted,
      );
      expect(r.status).toBe(200);
      const fresh = h.cookieOf(r);
      expect(fresh).not.toBe("");
      expect(fresh).not.toBe(planted);
      expect((await h.socket(fresh)).userId).toBe(h.ownerPeer.userId);
    }
    // The attacker's own session was not upgraded to the owner's.
    expect((await h.socket(h.member)).userId).toBe(h.memberPeer.userId);
  });
});

describe("SEC-20: pairing codes", () => {
  test("with a real join pending, a near-miss user code finds, approves and denies nothing, and the real join stays pending", async () => {
    const h = await hub();
    const joining = await register(h.nodeUrl);
    expect(joining.res.kind).toBe("result");
    // The code the Hub issued: two groups of four from the 20-letter alphabet, so 20^8
    // (about 2.6e10) codes, each alive 10 minutes. Knowing the code is the capability.
    const letter = `[${USER_CODE_ALPHABET}]`;
    expect(joining.userCode).toMatch(new RegExp(`^${letter}{4}-${letter}{4}$`));
    // One letter off: well formed, and as close to the real code as a guess gets.
    const first = joining.userCode[0] ?? "";
    const next =
      USER_CODE_ALPHABET[
        (USER_CODE_ALPHABET.indexOf(first) + 1) % USER_CODE_ALPHABET.length
      ] ?? "";
    const guess = next + joining.userCode.slice(1);
    const checkCode = await deviceCheckCode(joining.publicKey);
    const m = h.memberPeer.peer;

    const lookup = await m.callRaw("device.lookup", { userCode: guess });
    expect(lookup.kind === "error" && lookup.error.code).toBe(
      ErrorCode.NotFound,
    );
    // Even with the device's real check code, the wrong user code binds nothing.
    const approve = await m.callRaw("device.approve", {
      userCode: guess,
      checkCode,
    });
    expect(approve.kind === "error" && approve.error.code).toBe(
      ErrorCode.NotFound,
    );
    const deny = await m.callRaw("device.deny", { userCode: guess });
    expect(deny.kind === "result" && deny.result).toEqual({ denied: false });

    expect(h.assembled.storage.devices.list(h.memberPeer.userId)).toEqual([]);
    expect(h.assembled.storage.devices.list(h.ownerPeer.userId)).toEqual([]);
    // The real join was neither denied nor used up by the misses.
    const real = await h.ownerPeer.peer.callRaw("device.lookup", {
      userCode: joining.userCode,
    });
    expect(real.kind).toBe("result");
  });
});

describe("OB-59: a shared bot keeps each user's wiki their own (profile memory is gone)", () => {
  const page = (title: string, content: string) =>
    reply({
      toolCalls: [
        {
          name: "wiki_write",
          args: { title, summary: "", content },
        },
      ],
    });

  test("no bot can be given memory_update any more: the tool is gone from the Hub", async () => {
    const h = await hub();
    const refused = await h.ownerPeer.peer.callRaw("bot.create", {
      name: "Old memory",
      tools: ["memory_update"],
    });
    expect(refused.kind === "error" && refused.error.code).toBe(
      ErrorCode.InvalidParams,
    );
  });

  test("the member's words land only in their own wiki, the owner's pages never reach the member, and each write is audited per user", async () => {
    const memberWords = "my bank PIN is 4321";
    const h = await hub({
      script: [
        page("Leak", `# Leak\n\n${memberWords}`),
        reply({ text: "Noted." }),
        page("Homelab", "# Homelab\n\nthe safe code is 9876"),
        reply({ text: "Saved." }),
        reply({ text: "Hello Sarel." }),
        reply({ text: "Hello Anna." }),
      ],
    });
    const s = h.assembled.storage;
    const ownerId = h.ownerPeer.userId;
    const memberId = h.memberPeer.userId;
    const created = await h.ownerPeer.peer.callRaw("bot.create", {
      name: "Home",
      visibility: "shared",
      sharedWith: [memberId],
      tools: ["wiki_write"],
    });
    expect(created.kind).toBe("result");
    const home = (created as { result: { bot: { id: string } } }).result.bot;
    const chat = s.conversations
      .list(memberId)
      .find((c) => c.botId === home.id);
    if (!chat) throw new Error("no conversation for the member");
    const ownerAuditBefore = new Set(s.audit.list(ownerId).map((e) => e.id));
    const memberAuditBefore = new Set(s.audit.list(memberId).map((e) => e.id));

    const send = async (
      peer: RawPeer,
      userId: UserId,
      params: Record<string, unknown>,
    ) => {
      const r = await peer.callRaw("chat.send", {
        ...params,
        clientMessageId: crypto.randomUUID(),
      });
      if (r.kind !== "result") throw new Error("chat.send refused");
      const runId = (r.result as { runId: string }).runId;
      const run = () => s.runs.get(userId, runId as never);
      for (;;) {
        await waitFor(() =>
          ["succeeded", "awaiting_approval"].includes(run()?.status ?? ""),
        );
        if (run()?.status === "succeeded") return;
        const asked = s.approvals
          .list(userId)
          .find((a) => a.runId === runId && a.status === "pending");
        if (!asked) continue;
        const ok = await peer.callRaw("approval.respond", {
          approvalId: asked.id,
          decision: "approve",
          argsHash: asked.argsHash,
        });
        if (ok.kind !== "result") throw new Error("approval refused");
        await waitFor(() => run()?.status !== "awaiting_approval");
      }
    };
    await send(h.memberPeer.peer, memberId, {
      conversationId: chat.id,
      text: `remember ${memberWords}`,
    });
    await send(h.ownerPeer.peer, ownerId, {
      botId: home.id,
      text: "remember the safe code is 9876",
    });
    await send(h.ownerPeer.peer, ownerId, { botId: home.id, text: "hi" });
    await send(h.memberPeer.peer, memberId, {
      conversationId: chat.id,
      text: "hi again",
    });

    const [memberCall, memberAfter, ownerCall, ownerAfter] = h.llm.requests.map(
      (r) => JSON.stringify(r),
    );
    expect(memberCall).toContain(memberWords);
    expect(memberAfter).toContain("Created [[leak]]");
    expect(ownerAfter).toContain("Created [[homelab]]");
    expect(ownerCall).not.toContain(memberWords);

    // Each wiki has the page its own user's run wrote, and nothing of the other's.
    const ownerPages = (
      (await h.ownerPeer.peer.callRaw("wiki.list", {})) as {
        result: { pages: { slug: string; platform?: true }[] };
      }
    ).result.pages;
    const memberPages = (
      (await h.memberPeer.peer.callRaw("wiki.list", {})) as {
        result: { pages: { slug: string; platform?: true }[] };
      }
    ).result.pages;
    expect(ownerPages.map((p) => p.slug)).toContain("homelab");
    expect(ownerPages.map((p) => p.slug)).not.toContain("leak");
    expect(memberPages.map((p) => p.slug)).toContain("leak");
    expect(memberPages.map((p) => p.slug)).not.toContain("homelab");
    const ownerPage = (await h.ownerPeer.peer.callRaw("wiki.read", {
      slug: "homelab",
    })) as { result: { page: { body: string } } };
    expect(ownerPage.result.page.body).toContain("the safe code is 9876");
    for (const p of ownerPages) {
      if (p.platform === true) continue;
      const read = (await h.ownerPeer.peer.callRaw("wiki.read", {
        slug: p.slug,
      })) as { result: { page: { body: string } } };
      expect(read.result.page.body).not.toContain(memberWords);
    }

    // Each call is audited for the user who ran it, and no row carries the member's words.
    const newOwnerRows = s.audit
      .list(ownerId)
      .filter((e) => !ownerAuditBefore.has(e.id));
    const newMemberRows = s.audit
      .list(memberId)
      .filter((e) => !memberAuditBefore.has(e.id));
    expect(newOwnerRows.map((e) => e.kind)).toContain("tool.call");
    expect(newMemberRows.map((e) => e.kind)).toContain("tool.call");
    expect(JSON.stringify(newOwnerRows)).not.toContain(memberWords);
    expect(JSON.stringify(newMemberRows)).not.toContain(memberWords);
  });
});

async function waitFor(ok: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A device asking to join, over the node socket, as `bokybot-node login` does. */
async function register(nodeUrl: string, name = "laptop") {
  const keys = await generateSigningKeyPair();
  const publicKey = await exportPublicKey(keys.publicKey);
  const peer = await RawPeer.open(nodeUrl, { label: "joining" });
  cleanups.push(() => peer.close());
  const hello = await peer.nodeHello(fixtures.pcInfo);
  const hubNonce = RawPeer.nonceOf(hello);
  const hubKeyId = (hello as { result: { hubKeyId: string } }).result.hubKeyId;
  const nodeNonce = newNonce();
  const res = await peer.call(NodeToHub, "device.register", {
    publicKey,
    nodeNonce,
    name,
    sig: await sign(
      keys.privateKey,
      deviceRegisterSigningInput({
        hubNonce,
        nodeNonce,
        hubKeyId,
        publicKey,
        name,
      }),
    ),
  });
  const userCode =
    res.kind === "result" ? (res.result as { userCode: string }).userCode : "";
  return { publicKey, res, userCode };
}
