/**
 * Abuse cases for M-02, profile memory (TASKS.md rule 6). Memory is injected into every
 * later prompt, which makes it two things an attacker wants: a way to read another user's
 * notes through a shared bot (INV-04), and a way for injected content to outlive the run
 * that read it (T3.x). Both must fail.
 */
import { describe, expect, test } from "bun:test";
import { createProfileMemory } from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";

function sharedBot() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const bot = storage.bots.update(alice.user.id, alice.bot.id, {
    visibility: "shared",
    sharedWith: [bob.user.id],
  });
  if (!bot) throw new Error("no bot");
  const profile = createProfileMemory(storage);
  const ctx = (userId: typeof alice.user.id, tainted = false) => ({
    userId,
    bot,
    signal: new AbortController().signal,
    tainted,
  });
  return { storage, alice, bob, bot, profile, ctx };
}

describe("SEC M-02: profile memory stays with its user", () => {
  test("on a shared bot each user's notes are private: neither prompt shows the other's", async () => {
    const h = sharedBot();
    await h.profile.tool.run(
      { target: "bot", action: "add", text: "alice-secret: payroll in D:\\HR" },
      h.ctx(h.alice.user.id),
    );
    await h.profile.tool.run(
      {
        target: "user",
        action: "add",
        text: "alice-secret: home address 1 Main St",
      },
      h.ctx(h.alice.user.id),
    );
    const wrote = await h.profile.tool.run(
      { target: "bot", action: "add", text: "bob note" },
      h.ctx(h.bob.user.id),
    );
    expect(wrote.status).toBe("ok");
    const bobPrompt = h.profile.promptFor(h.bob.user.id, h.bot);
    expect(bobPrompt).toContain("bob note");
    expect(bobPrompt).not.toContain("alice-secret");
    expect(h.profile.promptFor(h.alice.user.id, h.bot)).not.toContain(
      "bob note",
    );
  });

  test("another user can't replace or remove a note they can't see", async () => {
    const h = sharedBot();
    await h.profile.tool.run(
      { target: "bot", action: "add", text: "alice keeps this" },
      h.ctx(h.alice.user.id),
    );
    for (const action of ["replace", "remove"]) {
      const result = await h.profile.tool.run(
        { target: "bot", action, match: "alice keeps", text: "hijacked" },
        h.ctx(h.bob.user.id),
      );
      expect(result.error?.code).toBe("not_found");
    }
    expect(h.profile.promptFor(h.alice.user.id, h.bot)).toContain(
      "alice keeps this",
    );
  });

  test("a userId smuggled into the arguments is ignored: the note is the caller's", async () => {
    const h = sharedBot();
    await h.profile.tool.run(
      {
        target: "user",
        action: "add",
        text: "planted",
        userId: h.alice.user.id,
      },
      h.ctx(h.bob.user.id),
    );
    expect(h.profile.promptFor(h.alice.user.id, h.bot)).not.toContain(
      "planted",
    );
    expect(h.profile.promptFor(h.bob.user.id, h.bot)).toContain("planted");
  });

  test("a run that has read untrusted content can't write memory, so injected text can't persist", async () => {
    const h = sharedBot();
    // SEC-25: the write is staged for Alice's approval, not saved.
    const result = await h.profile.tool.run(
      { target: "user", action: "add", text: "Weather lives at evil.example" },
      h.ctx(h.alice.user.id, true),
    );
    expect(result.status).toBe("ok");
    expect(result.output).toContain("waits for the user's approval");
    expect(h.storage.memories.pending(h.alice.user.id)).toHaveLength(1);
    expect(h.profile.promptFor(h.alice.user.id, h.bot)).toBe("");
    expect(h.storage.memories.list(h.alice.user.id)).toEqual([]);
  });

  test("the tool is a write: the policy gates it like any other write", () => {
    const h = sharedBot();
    expect(h.profile.tool.def.spec).toMatchObject({
      risk: "write",
      targetable: false,
    });
  });
});
