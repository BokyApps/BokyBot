/**
 * OB-105 abuse cases (Sarel 2026-11-28): a harness brain (Codex, Claude Code) runs with its
 * OS sandbox off only for a bot whose sandbox mode resolves to `host` (INV-26): the Hub
 * owner's own bot, not shared. The Hub-wide `runtimeSandbox` switch no longer decides
 * anything, so a stored "off" never unsandboxes a sandboxed bot, and sharing or another
 * user's run never inherits the owner's host access (INV-03/04: identity from the run).
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentLoop,
  createEventStream,
  silentLogger,
  unattendedPolicy,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type Bot,
  type ConversationId,
  type DeviceId,
  newId,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { runtimeRegistry } from "../../packages/hub/src/runtimes/index.ts";
import {
  type FakeStep,
  fakeRuntime,
} from "../../packages/hub/testing/runtimes/fake.ts";

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

const answer: FakeStep[] = [{ type: "text", text: "ok" }, { type: "done" }];

/** Alice owns the Hub; Bob is a member. Each has a harness bot on the fake runtime. */
function setup(ceiling?: "sandboxed" | "scoped" | "host") {
  const dataDir = mkdtempSync(join(tmpdir(), "boky-scratch-host-access-"));
  scratch.push(dataDir);
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const brain = {
    kind: "harness" as const,
    runtimeId: "fake" as const,
    accountId: "default",
  };
  for (const t of [alice, bob])
    storage.bots.update(t.user.id, t.bot.id, { brain });
  const fake = fakeRuntime(Array.from({ length: 4 }, () => answer));
  const agent = createAgentLoop({
    storage,
    stream: createEventStream({ storage, logger: silentLogger }),
    router: {
      call: async () => {
        throw new Error("no device call in these cases");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null as DeviceId | null,
    }),
    provider: () => ({
      llm: new mockLlm.MockLlm([mockLlm.reply({ text: "x" })]),
      model: "m",
    }),
    tools: [],
    authorize: unattendedPolicy,
    logger: silentLogger,
    // The Hub node's own `maxSandboxMode` (SB-04), when a case sets one.
    ...(ceiling ? { sandboxCeiling: () => ceiling } : {}),
    runtimes: {
      registry: runtimeRegistry([fake.adapter]),
      dataDir,
      // The Hub's node device is the owner's (Alice's), as on a real Hub.
      folders: () => ({
        deviceId: alice.device.id,
        cwd: "/srv/bots/helper",
        roots: ["/srv/bots/helper"],
      }),
    },
  });
  /** One typed turn; the host access the runtime was opened with. */
  const hostAccessOf = async (userId: UserId, conversationId: string) => {
    const before = fake.opened.length;
    await (
      await agent.send(userId, {
        conversationId: conversationId as ConversationId,
        text: "run it",
      })
    ).done;
    expect(fake.opened.length).toBe(before + 1);
    return fake.opened.at(-1)?.hostAccess;
  };
  const sandbox = (t: typeof alice, mode: Bot["sandbox"]) =>
    storage.bots.update(t.user.id, t.bot.id, { sandbox: mode });
  return { storage, alice, bob, hostAccessOf, sandbox };
}

test("control: the Hub owner's own unshared host bot opens its harness with host access", async () => {
  const h = setup();
  h.sandbox(h.alice, { mode: "host" });
  expect(await h.hostAccessOf(h.alice.user.id, h.alice.conversation.id)).toBe(
    true,
  );
});

test("the old Hub-wide switch stored off never unsandboxes a sandboxed bot", async () => {
  const h = setup();
  h.storage.hubSettings.set("runtimeSandbox", false);
  expect(h.storage.hubSettings.get("runtimeSandbox")).toBe(false);
  expect(
    await h.hostAccessOf(h.alice.user.id, h.alice.conversation.id),
  ).toBeUndefined();
});

test("a member's own host bot stays sandboxed: the Hub's machine is the owner's, not theirs", async () => {
  const h = setup();
  h.sandbox(h.bob, { mode: "host" });
  expect(
    await h.hostAccessOf(h.bob.user.id, h.bob.conversation.id),
  ).toBeUndefined();
});

test("sharing a host bot takes its host access away, for the owner's run and the guest's", async () => {
  const h = setup();
  h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
    sandbox: { mode: "host" },
    visibility: "shared",
    sharedWith: [h.bob.user.id],
  });
  expect(
    await h.hostAccessOf(h.alice.user.id, h.alice.conversation.id),
  ).toBeUndefined();
  const bobChat = h.storage.conversations.create(h.bob.user.id, {
    id: newId("conversation"),
    botId: h.alice.bot.id,
    title: "bob's chat",
    createdAt: 1,
    updatedAt: 1,
  }).id;
  expect(await h.hostAccessOf(h.bob.user.id, bobChat)).toBeUndefined();
});

test("the Hub node's own sandbox ceiling below host keeps the owner's host bot sandboxed (SB-04, Sol #571)", async () => {
  const h = setup("scoped");
  h.sandbox(h.alice, { mode: "host" });
  expect(
    await h.hostAccessOf(h.alice.user.id, h.alice.conversation.id),
  ).toBeUndefined();
});
