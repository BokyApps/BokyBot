/**
 * Helpers for tests of code that sits on the storage layer (and this layer's own tests):
 * an in-memory Hub database and a fully populated tenant. Not imported by production code.
 */
import {
  type Approval,
  type Bot,
  type Conversation,
  type Device,
  type Event,
  type Message,
  newId,
  type Provider,
  type Run,
  type TraceStep,
  type User,
  type UserId,
} from "@bokybot/protocol";
import { openStorage, type Storage } from "../../src/storage/repos.ts";

/** A fixed instant (2026-10-03) so test data is deterministic. */
export const T0 = 1_791_000_000_000;

/** A migrated in-memory database with a fixed clock. */
export function memoryStorage(
  now: () => number = () => T0 + 1_000_000,
): Storage {
  return openStorage({ dir: ":memory:", now });
}

export const ARGS_HASH = `sha256:${"ab".repeat(32)}` as Approval["argsHash"];

export interface Tenant {
  user: User;
  device: Device;
  provider: Provider;
  bot: Bot;
  conversation: Conversation;
  message: Message;
  run: Run;
  steps: TraceStep[];
  approval: Approval;
  event: Event;
}

/** Creates a user and one of everything they can own, through the repositories. */
export function seedTenant(
  s: Storage,
  name: string,
  role: User["role"] = "member",
): Tenant {
  const userId = newId("user");
  const user = s.users.create({
    id: userId,
    displayName: name,
    role,
    createdAt: T0,
  });
  const device = s.devices.create(userId, {
    id: newId("device"),
    name: `${name}'s PC`,
    kind: "desktop",
    status: "offline",
    createdAt: T0,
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
    createdAt: T0,
  });
  const bot = s.bots.create(userId, {
    id: newId("bot"),
    name: `${name}'s bot`,
    avatar: "preset:boss",
    instructions: "Be concise.",
    allowedDevices: "all",
    createdAt: T0,
    updatedAt: T0,
  });
  const conversation = s.conversations.create(userId, {
    id: newId("conversation"),
    botId: bot.id,
    title: `${name}'s chat`,
    createdAt: T0 + 1,
    updatedAt: T0 + 1,
  });
  const message = s.messages.create(userId, {
    id: newId("message"),
    conversationId: conversation.id,
    role: "user",
    text: `hello from ${name}`,
    final: true,
    createdAt: T0 + 2,
  });
  const run = s.runs.create(userId, {
    id: newId("run"),
    conversationId: conversation.id,
    botId: bot.id,
    triggerMessageId: message.id,
    status: "running",
    startedAt: T0 + 3,
  });
  const base = { runId: run.id, conversationId: conversation.id };
  const callId = newId("toolCall");
  const steps = [
    s.traceSteps.put(userId, {
      ...base,
      id: newId("traceStep"),
      index: 0,
      kind: "reasoning",
      text: "thinking",
      startedAt: T0 + 4,
    }),
    s.traceSteps.put(userId, {
      ...base,
      id: newId("traceStep"),
      index: 1,
      kind: "tool_call",
      callId,
      tool: "files_list",
      args: { path: "~" },
      deviceId: device.id,
      risk: "read",
      startedAt: T0 + 5,
    }),
    s.traceSteps.put(userId, {
      ...base,
      id: newId("traceStep"),
      index: 2,
      kind: "tool_result",
      callId,
      deviceId: device.id,
      status: "ok",
      output: "a\nb\n",
      startedAt: T0 + 6,
      endedAt: T0 + 7,
    }),
  ];
  const approval = s.approvals.create(userId, {
    id: newId("approval"),
    runId: run.id,
    conversationId: conversation.id,
    callId,
    deviceId: device.id,
    tool: "files_write",
    risk: "write",
    summary: "Write hello.txt",
    args: { path: "hello.txt" },
    argsHash: ARGS_HASH,
    reason: "policy",
    status: "pending",
    createdAt: T0 + 8,
    expiresAt: T0 + 60_000,
  });
  const event = s.events.append(userId, {
    ts: T0 + 9,
    type: "message.created",
    data: { message },
  });
  return {
    user,
    device,
    provider,
    bot,
    conversation,
    message,
    run,
    steps,
    approval,
    event,
  };
}

/** Everything the user can read through the repositories, for before/after comparisons. */
export function snapshot(s: Storage, t: Tenant) {
  const id = t.user.id as UserId;
  return {
    user: s.users.get(id),
    devices: s.devices.list(id),
    providers: s.providers.list(id),
    bots: s.bots.list(id, { includeArchived: true }),
    conversations: s.conversations.list(id, { includeArchived: true }),
    messages: s.messages.listByConversation(id, t.conversation.id),
    runs: s.runs.list(id),
    steps: s.traceSteps.listForRun(id, t.run.id),
    approvals: s.approvals.list(id),
    events: s.events.list(id),
  };
}
