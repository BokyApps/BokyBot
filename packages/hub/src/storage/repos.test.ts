import { describe, expect, test } from "bun:test";
import {
  defaultDevicePolicy,
  newId,
  type TraceStep,
  type UserId,
} from "@bokybot/protocol";
import {
  ARGS_HASH,
  memoryStorage,
  seedTenant,
  T0,
  type Tenant,
} from "../../testing/storage/testing.ts";
import { isConstraintError, StorageError } from "./errors.ts";
import { openStorage } from "./repos.ts";

const RUN_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "succeeded",
  "failed",
  "cancelled",
] as const;

const fresh = () => {
  const s = memoryStorage();
  const t = seedTenant(s, "alice", "owner");
  return { s, t, uid: t.user.id as UserId };
};

/** Runs `fn` and returns the StorageError it throws (failing the test if it doesn't). */
function storageError(fn: () => unknown): StorageError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(StorageError);
    return e as StorageError;
  }
  throw new Error("expected a StorageError");
}

describe("users", () => {
  test("create, get, update and delete round-trip; disabled defaults to false", () => {
    const s = memoryStorage();
    const id = newId("user");
    const created = s.users.create({
      id,
      displayName: "Sarel",
      role: "owner",
      createdAt: T0,
    });
    expect(created).toEqual({
      id,
      displayName: "Sarel",
      role: "owner",
      createdAt: T0,
      disabled: false,
    });
    expect(s.users.get(id)).toEqual(created);

    const updated = s.users.update(id, {
      displayName: "Sarel M",
      disabled: true,
    });
    expect(updated).toEqual({
      ...created,
      displayName: "Sarel M",
      disabled: true,
    });
    expect(s.users.update(newId("user"), { disabled: true })).toBeNull();

    expect(s.users.delete(id)).toBe(true);
    expect(s.users.get(id)).toBeNull();
    expect(s.users.delete(id)).toBe(false);
  });

  test("an owner lists everyone; a member lists only themselves; a stranger lists nobody", () => {
    const s = memoryStorage();
    const owner = seedTenant(s, "alice", "owner").user;
    const member = seedTenant(s, "bob").user;
    expect(
      s.users
        .list(owner.id)
        .map((u) => u.id)
        .sort(),
    ).toEqual([owner.id, member.id].sort());
    expect(s.users.list(member.id)).toEqual([member]);
    expect(s.users.list(newId("user"))).toEqual([]);
  });

  test("invalid input and identity changes are refused", () => {
    const s = memoryStorage();
    const id = newId("user");
    expect(
      storageError(() =>
        s.users.create({ id, displayName: "", role: "owner", createdAt: T0 }),
      ).code,
    ).toBe("invalid_input");
    expect(() =>
      s.users.create({
        id,
        displayName: "x",
        role: "root" as never,
        createdAt: T0,
      }),
    ).toThrow(StorageError);
    s.users.create({ id, displayName: "x", role: "member", createdAt: T0 });
    for (const key of ["id", "createdAt"]) {
      expect(
        storageError(() => s.users.update(id, { [key]: "x" } as never)).message,
      ).toContain("can't be updated");
    }
    // The failed updates changed nothing.
    expect(s.users.get(id)?.displayName).toBe("x");
  });
});

describe("devices", () => {
  test("the protocol's secure defaults apply: policy, sharedWith", () => {
    const { s, uid } = fresh();
    const d = s.devices.create(uid, {
      id: newId("device"),
      name: "VM",
      kind: "server",
      status: "offline",
      createdAt: T0,
    });
    expect(d.policy).toEqual(defaultDevicePolicy());
    expect(d.policy).toEqual({
      read: "auto",
      write: "ask",
      exec: "ask",
      destructive: "ask",
      autoWhenTainted: [],
    });
    expect(d.sharedWith).toEqual([]);
    expect(d.info).toBeUndefined();
    expect(d.revokedAt).toBeUndefined();
  });

  test("full round trip with device info, sharing and update", () => {
    const s = memoryStorage();
    const owner = seedTenant(s, "alice", "owner");
    const bob = seedTenant(s, "bob");
    const carol = seedTenant(s, "carol");
    const id = newId("device");
    const created = s.devices.create(owner.user.id, {
      id,
      name: "Box",
      kind: "server",
      status: "online",
      lastSeenAt: T0 + 5,
      info: {
        os: "linux",
        arch: "x64",
        hostname: "box",
        username: "boky",
        homeDir: "/home/boky",
        nodeVersion: "0.0.0",
        tools: [{ name: "git", version: "2.43" }],
      },
      sharedWith: [carol.user.id, bob.user.id, bob.user.id],
      createdAt: T0,
    });
    expect(created.info?.shells).toEqual([]); // nested protocol default
    expect(created.info?.tools).toEqual([{ name: "git", version: "2.43" }]);
    // Shares read back de-duplicated and sorted.
    expect(created.sharedWith).toEqual([bob.user.id, carol.user.id].sort());
    expect(s.devices.get(owner.user.id, id)).toEqual(created);
    expect(s.devices.list(owner.user.id).map((d) => d.id)).toContain(id);

    const updated = s.devices.update(owner.user.id, id, {
      status: "offline",
      policy: { ...defaultDevicePolicy(), write: "deny" },
      sharedWith: [bob.user.id],
      lastSeenAt: null, // clears an optional field
      revokedAt: T0 + 9,
    });
    expect(updated?.status).toBe("offline");
    expect(updated?.policy.write).toBe("deny");
    expect(updated?.sharedWith).toEqual([bob.user.id]);
    expect(updated?.lastSeenAt).toBeUndefined();
    expect(updated?.revokedAt).toBe(T0 + 9);
    expect(updated?.info).toEqual(created.info);

    expect(s.devices.delete(owner.user.id, id)).toBe(true);
    expect(s.devices.get(owner.user.id, id)).toBeNull();
  });

  test("deleting a device removes its device-scoped memories without touching others", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const bob = seedTenant(s, "bob");
    const otherId = newId("device");
    s.devices.create(alice.user.id, {
      id: otherId,
      name: "Other",
      kind: "desktop",
      status: "offline",
      createdAt: T0,
    });
    s.memories.write(alice.user.id, {
      scope: "device",
      deviceId: alice.device.id,
      key: "learned:temp",
      content: "temporary box",
      source: "user",
    });
    s.memories.write(alice.user.id, {
      scope: "device",
      deviceId: otherId,
      key: "learned:keep",
      content: "main box",
      source: "user",
    });
    s.memories.write(alice.user.id, {
      scope: "user",
      key: "user:pref",
      content: "keep user memory",
      source: "user",
    });
    s.memories.write(bob.user.id, {
      scope: "device",
      deviceId: bob.device.id,
      key: "learned:bob",
      content: "bob box",
      source: "user",
    });

    expect(s.devices.delete(alice.user.id, alice.device.id)).toBe(true);
    expect(
      s.memories.list(alice.user.id, {
        scope: "device",
        deviceId: alice.device.id,
      }),
    ).toEqual([]);
    expect(
      s.memories.list(alice.user.id, { scope: "device", deviceId: otherId }),
    ).toHaveLength(1);
    expect(s.memories.list(alice.user.id, { scope: "user" })).toHaveLength(1);
    expect(
      s.memories.list(bob.user.id, {
        scope: "device",
        deviceId: bob.device.id,
      }),
    ).toHaveLength(1);
  });

  test("a policy that isn't valid is refused and nothing is stored", () => {
    const { s, t, uid } = fresh();
    expect(
      storageError(() =>
        s.devices.update(uid, t.device.id, {
          policy: { read: "yolo" } as never,
        }),
      ).code,
    ).toBe("invalid_input");
    expect(s.devices.get(uid, t.device.id)?.policy).toEqual(
      defaultDevicePolicy(),
    );
  });

  test("sharing with a user that doesn't exist, or with yourself, is refused atomically", () => {
    const { s, t, uid } = fresh();
    expect(() =>
      s.devices.update(uid, t.device.id, {
        name: "renamed",
        sharedWith: [newId("user")],
      }),
    ).toThrow(/FOREIGN KEY/);
    expect(() =>
      s.devices.update(uid, t.device.id, { sharedWith: [uid] }),
    ).toThrow(/CHECK/);
    // The whole update rolled back.
    expect(s.devices.get(uid, t.device.id)?.name).toBe("alice's PC");
  });
});

describe("providers", () => {
  test("round trip; models default to []; only a secretRef is kept", () => {
    const { s, uid } = fresh();
    const id = newId("provider");
    const p = s.providers.create(uid, {
      id,
      scope: "hub",
      kind: "mock",
      name: "Mock",
      auth: "none",
      enabled: true,
      createdAt: T0,
    });
    expect(p.models).toEqual([]);
    expect(p.secretRef).toBeUndefined();
    expect(p.baseUrl).toBeUndefined();

    const updated = s.providers.update(uid, id, {
      auth: "api_key",
      secretRef: "vault:abc",
      models: ["a", "b"],
      baseUrl: "https://api.example.com/v1",
      enabled: false,
    });
    expect(updated).toMatchObject({
      auth: "api_key",
      secretRef: "vault:abc",
      models: ["a", "b"],
      enabled: false,
    });
    expect(
      s.providers.update(uid, id, { secretRef: null })?.secretRef,
    ).toBeUndefined();
    expect(s.providers.list(uid).map((x) => x.id)).toContain(id);
    expect(s.providers.delete(uid, id)).toBe(true);
    expect(s.providers.get(uid, id)).toBeNull();
  });

  test("a non-http base URL is refused", () => {
    const { s, t, uid } = fresh();
    expect(
      storageError(() =>
        s.providers.update(uid, t.provider.id, {
          baseUrl: "file:///etc/passwd",
        }),
      ).code,
    ).toBe("invalid_input");
  });
});

describe("bots", () => {
  test("bots are personal by default (the protocol's default), with empty tools and skills", () => {
    const { s, t } = fresh();
    expect(t.bot.visibility).toBe("personal");
    expect(t.bot.tools).toEqual([]);
    expect(t.bot.skills).toEqual([]);
    expect(t.bot.archivedAt).toBeUndefined();
    expect(s.bots.get(t.user.id, t.bot.id)).toEqual(t.bot);
  });

  test("a bot's sandbox defaults to sandboxed and a scoped one round-trips (SB-02)", () => {
    const { s, t, uid } = fresh();
    expect(t.bot.sandbox).toEqual({ mode: "sandboxed" });
    expect(s.bots.get(uid, t.bot.id)?.sandbox).toEqual({ mode: "sandboxed" });
    const scoped = s.bots.create(uid, {
      id: newId("bot"),
      name: "Coder",
      avatar: "preset:coder",
      instructions: "",
      allowedDevices: "all",
      sandbox: {
        mode: "scoped",
        paths: [{ device: t.device.id, path: "/srv/projects", ro: false }],
      },
      createdAt: T0,
      updatedAt: T0,
    });
    expect(s.bots.get(uid, scoped.id)?.sandbox).toEqual(scoped.sandbox);
    expect(scoped.sandboxMigrated).toBeUndefined();
    const host = s.bots.update(uid, scoped.id, {
      sandbox: { mode: "host" },
      sandboxMigrated: true,
    });
    expect(host?.sandbox).toEqual({ mode: "host" });
    expect(s.bots.get(uid, scoped.id)?.sandboxMigrated).toBe(true);
    s.bots.update(uid, scoped.id, { sandboxMigrated: null });
    expect(s.bots.get(uid, scoped.id)?.sandboxMigrated).toBeUndefined();
  });

  test("removeDevice prunes a deleted device from explicit lists and scoped sandbox paths without widening", () => {
    const { s, t, uid } = fresh();
    const otherDevice = newId("device");
    s.devices.create(uid, {
      id: otherDevice,
      name: "Keep",
      kind: "desktop",
      status: "offline",
      createdAt: T0,
    });
    const sole = s.bots.create(uid, {
      id: newId("bot"),
      name: "Sole",
      avatar: "preset:boss",
      instructions: "",
      allowedDevices: [t.device.id],
      sandbox: {
        mode: "scoped",
        paths: [{ device: t.device.id, path: "/tmp", ro: false }],
      },
      createdAt: T0,
      updatedAt: T0,
    });
    const multi = s.bots.create(uid, {
      id: newId("bot"),
      name: "Multi",
      avatar: "preset:boss",
      instructions: "",
      allowedDevices: [t.device.id, otherDevice],
      sandbox: {
        mode: "scoped",
        paths: [
          { device: t.device.id, path: "/tmp", ro: false },
          { device: otherDevice, path: "/work", ro: true },
        ],
      },
      createdAt: T0,
      updatedAt: T0,
    });
    const allHost = s.bots.create(uid, {
      id: newId("bot"),
      name: "Wide",
      avatar: "preset:boss",
      instructions: "",
      allowedDevices: "all",
      sandbox: { mode: "host" },
      createdAt: T0,
      updatedAt: T0,
    });

    const changed = s.bots.removeDevice(t.device.id);
    expect(changed.map((b) => b.id).sort()).toEqual([sole.id, multi.id].sort());
    expect(s.bots.get(uid, sole.id)?.allowedDevices).toEqual([]);
    expect(s.bots.get(uid, sole.id)?.sandbox).toEqual({
      mode: "scoped",
      paths: [],
    });
    expect(s.bots.get(uid, multi.id)?.allowedDevices).toEqual([otherDevice]);
    expect(s.bots.get(uid, multi.id)?.sandbox).toEqual({
      mode: "scoped",
      paths: [{ device: otherDevice, path: "/work", ro: true }],
    });
    expect(s.bots.get(uid, allHost.id)?.allowedDevices).toBe("all");
    expect(s.bots.get(uid, allHost.id)?.sandbox).toEqual({ mode: "host" });
  });

  test("update stamps updatedAt from the clock unless given; null clears; archive hides", () => {
    const s = openStorage({ dir: ":memory:", now: () => 5_000 });
    const owner = seedTenant(s, "alice", "owner");
    const uid = owner.user.id;
    const id = owner.bot.id;

    const renamed = s.bots.update(uid, id, {
      name: "Boss",
      tools: ["shell", "files_read"],
      allowedDevices: [owner.device.id],
      model: { providerId: owner.provider.id, model: "m1" },
      visibility: "shared",
      sharedWith: [],
    });
    expect(renamed).toMatchObject({
      name: "Boss",
      tools: ["shell", "files_read"],
      allowedDevices: [owner.device.id],
      model: { providerId: owner.provider.id, model: "m1" },
      visibility: "shared",
      sharedWith: [],
      updatedAt: 5_000,
      createdAt: T0,
    });
    expect(s.bots.update(uid, id, { updatedAt: 77 })?.updatedAt).toBe(77);
    expect(s.bots.update(uid, id, { model: null })?.model).toBeUndefined();

    expect(s.bots.update(uid, id, { archivedAt: 6_000 })?.archivedAt).toBe(
      6_000,
    );
    expect(s.bots.list(uid)).toEqual([]);
    expect(
      s.bots.list(uid, { includeArchived: true }).map((b) => b.id),
    ).toEqual([id]);
    expect(s.bots.get(uid, id)).not.toBeNull(); // get still finds it
  });

  test("a bot's tool-safety preset round-trips and can be cleared", () => {
    const s = openStorage({ dir: ":memory:", now: () => 5_000 });
    const owner = seedTenant(s, "alice", "owner");
    const uid = owner.user.id;
    const id = owner.bot.id;
    expect(s.bots.get(uid, id)?.safetyPreset).toBeUndefined();
    expect(
      s.bots.update(uid, id, { safetyPreset: "cautious" })?.safetyPreset,
    ).toBe("cautious");
    expect(s.bots.get(uid, id)?.safetyPreset).toBe("cautious");
    expect(
      s.bots.update(uid, id, { safetyPreset: null })?.safetyPreset,
    ).toBeUndefined();
  });

  test("OB-41 personality and a backup brain round-trip, and an old empty row reads as absent", () => {
    const { s, t, uid } = fresh();
    const backup = {
      kind: "api" as const,
      providerId: t.provider.id,
      model: "m1",
    };
    const saved = s.bots.update(uid, t.bot.id, {
      personality: "Dry, warm, concise.\nNo emoji.",
      backupBrain: backup,
    });
    expect(saved?.personality).toBe("Dry, warm, concise.\nNo emoji.");
    expect(saved?.backupBrain).toEqual(backup);
    expect(s.bots.get(uid, t.bot.id)).toEqual(saved);
    // A row from before the migration: the column holds '', which is the protocol's absent.
    s.db
      .query(
        "UPDATE bots SET personality = '', backup_brain = NULL WHERE id = ?",
      )
      .run(t.bot.id);
    expect(s.bots.get(uid, t.bot.id)?.personality).toBeUndefined();
    expect(s.bots.get(uid, t.bot.id)?.backupBrain).toBeUndefined();
    // Both can be cleared again.
    expect(
      s.bots.update(uid, t.bot.id, { backupBrain: null })?.backupBrain,
    ).toBeUndefined();
  });

  test("a tool name that isn't valid is refused", () => {
    const { s, t, uid } = fresh();
    expect(
      storageError(() =>
        s.bots.update(uid, t.bot.id, { tools: ["Not A Tool"] }),
      ).code,
    ).toBe("invalid_input");
  });
});

describe("conversations", () => {
  test("list is most-recently-updated first and hides archived ones", () => {
    const s = openStorage({ dir: ":memory:", now: () => T0 + 9_000 });
    const t = seedTenant(s, "alice", "owner");
    const uid = t.user.id;
    const mk = (title: string, at: number) =>
      s.conversations.create(uid, {
        id: newId("conversation"),
        botId: t.bot.id,
        title,
        createdAt: at,
        updatedAt: at,
      });
    const older = mk("older", T0 + 100);
    const newer = mk("newer", T0 + 200);
    expect(s.conversations.list(uid).map((c) => c.title)).toEqual([
      "newer",
      "older",
      "alice's chat",
    ]);

    // Touching a conversation moves it to the top; update stamps updatedAt.
    const touched = s.conversations.update(uid, older.id, { title: "older!" });
    expect(touched?.updatedAt).toBe(T0 + 9_000);
    expect(s.conversations.list(uid)[0]?.id).toBe(older.id);

    s.conversations.update(uid, newer.id, { archivedAt: T0 + 9_500 });
    expect(s.conversations.list(uid).map((c) => c.id)).not.toContain(newer.id);
    expect(
      s.conversations.list(uid, { includeArchived: true }).map((c) => c.id),
    ).toContain(newer.id);
    expect(s.conversations.list(uid, { limit: 1 })).toHaveLength(1);
    expect(() => s.conversations.list(uid, { limit: 0 })).toThrow(StorageError);
  });

  test("botId can't be changed", () => {
    const { s, t, uid } = fresh();
    expect(() =>
      s.conversations.update(uid, t.conversation.id, {
        botId: newId("bot"),
      } as never),
    ).toThrow(/can't be updated/);
  });

  test("delete removes the conversation and its history", () => {
    const { s, t, uid } = fresh();
    expect(s.conversations.delete(uid, t.conversation.id)).toBe(true);
    expect(s.messages.get(uid, t.message.id)).toBeNull();
    expect(s.runs.get(uid, t.run.id)).toBeNull();
    expect(s.traceSteps.listForRun(uid, t.run.id)).toEqual([]);
    expect(s.approvals.get(uid, t.approval.id)).toBeNull();
    expect(s.conversations.delete(uid, t.conversation.id)).toBe(false);
  });

  test("setParticipants refuses a bot the user can't see (INV-04)", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const bob = seedTenant(s, "bob");
    let error: unknown;
    try {
      s.conversations.setParticipants(alice.user.id, alice.conversation.id, [
        bob.bot.id,
      ]);
    } catch (e) {
      error = e;
    }
    expect(isConstraintError(error)).toBe(true);
    // Nothing changed: the lead is still the only participant.
    expect(
      s.conversations.participants(alice.user.id, alice.conversation.id),
    ).toEqual([alice.bot.id]);
  });

  test("create inserts a group's participants in one write, lead first", () => {
    const { s, t, uid } = fresh();
    const peer = s.bots.create(uid, {
      id: newId("bot"),
      name: "Peer",
      avatar: "preset:boss",
      instructions: "Be concise.",
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const conversation = s.conversations.create(uid, {
      id: newId("conversation"),
      botId: t.bot.id,
      title: "group",
      participantBotIds: [t.bot.id, peer.id],
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    expect(conversation.participantBotIds).toEqual([t.bot.id, peer.id]);
  });

  test("participants drop a bot its owner archived (review 90 #7)", () => {
    const { s, t, uid } = fresh();
    const peer = s.bots.create(uid, {
      id: newId("bot"),
      name: "Peer",
      avatar: "preset:boss",
      instructions: "Be concise.",
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const conversation = s.conversations.create(uid, {
      id: newId("conversation"),
      botId: t.bot.id,
      title: "group",
      participantBotIds: [t.bot.id, peer.id],
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    expect(s.conversations.participants(uid, conversation.id)).toEqual([
      t.bot.id,
      peer.id,
    ]);
    // The row stays, but an archived bot no longer comes back as a participant.
    s.bots.update(uid, peer.id, { archivedAt: T0 + 20 });
    expect(s.conversations.participants(uid, conversation.id)).toEqual([
      t.bot.id,
    ]);
    expect(
      s.conversations.get(uid, conversation.id)?.participantBotIds,
    ).toEqual([t.bot.id]);
  });

  test("list returns each conversation's participants (review 90 #8)", () => {
    const { s, t, uid } = fresh();
    const peer = s.bots.create(uid, {
      id: newId("bot"),
      name: "Peer",
      avatar: "preset:boss",
      instructions: "Be concise.",
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const group = s.conversations.create(uid, {
      id: newId("conversation"),
      botId: t.bot.id,
      title: "group",
      participantBotIds: [t.bot.id, peer.id],
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    const listed = s.conversations.list(uid).find((c) => c.id === group.id);
    expect(listed?.participantBotIds).toEqual([t.bot.id, peer.id]);
  });

  test("participants keep an archived lead first (review 90 #9)", () => {
    const { s, t, uid } = fresh();
    const peer = s.bots.create(uid, {
      id: newId("bot"),
      name: "Peer",
      avatar: "preset:boss",
      instructions: "Be concise.",
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const conversation = s.conversations.create(uid, {
      id: newId("conversation"),
      botId: t.bot.id,
      title: "group",
      participantBotIds: [t.bot.id, peer.id],
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    // The lead is the conversation's own bot; archiving it later must not drop it, or the
    // list no longer starts with `botId` (review 90 #9). An extra bot still drops.
    s.bots.update(uid, t.bot.id, { archivedAt: T0 + 20 });
    expect(s.conversations.participants(uid, conversation.id)).toEqual([
      t.bot.id,
      peer.id,
    ]);
    expect(
      s.conversations.get(uid, conversation.id)?.participantBotIds,
    ).toEqual([t.bot.id, peer.id]);
  });

  test("listOthersWithBot returns participants in one query (review 90 #8)", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const bob = seedTenant(s, "bob");
    s.bots.update(alice.user.id, alice.bot.id, {
      visibility: "shared",
      sharedWith: [bob.user.id],
    });
    const conversation = s.conversations.create(bob.user.id, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: "bob's chat",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    const listed = s.conversations.listOthersWithBot(
      alice.bot.id,
      alice.user.id,
      0,
    );
    expect(listed.map((c) => c.id)).toEqual([conversation.id]);
    expect(listed[0]?.participantBotIds).toEqual([alice.bot.id]);
  });

  test("listOthersWithBot and getOtherWithBot include a current and a former group (owner decision 2026-10-14)", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const bob = seedTenant(s, "bob");
    s.bots.update(alice.user.id, alice.bot.id, {
      visibility: "shared",
      sharedWith: [bob.user.id],
    });
    const group = s.conversations.create(bob.user.id, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: "bob's group",
      participantBotIds: [alice.bot.id, bob.bot.id],
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    // A current group is in the owner's read...
    expect(
      s.conversations
        .listOthersWithBot(alice.bot.id, alice.user.id, 0)
        .map((c) => c.id),
    ).toEqual([group.id]);
    expect(
      s.conversations.getOtherWithBot(alice.bot.id, alice.user.id, group.id, 0)
        ?.id,
    ).toBe(group.id);
    // ...and so is a former one, shrunk back to the lead: no group-based hiding.
    s.conversations.setParticipants(bob.user.id, group.id, []);
    expect(
      s.conversations
        .listOthersWithBot(alice.bot.id, alice.user.id, 0)
        .map((c) => c.id),
    ).toEqual([group.id]);
    expect(
      s.conversations.getOtherWithBot(alice.bot.id, alice.user.id, group.id, 0)
        ?.id,
    ).toBe(group.id);
  });

  test("owner-read finds a group where the shared bot is a non-lead participant, current or removed after it ran (review 90 secd2 B1)", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const bob = seedTenant(s, "bob");
    s.bots.update(alice.user.id, alice.bot.id, {
      visibility: "shared",
      sharedWith: [bob.user.id],
    });
    // Led by Bob's own bot: before the fix the lead was the only bot matched.
    const group = s.conversations.create(bob.user.id, {
      id: newId("conversation"),
      botId: bob.bot.id,
      title: "bob's group",
      participantBotIds: [bob.bot.id, alice.bot.id],
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    // A conversation the shared bot was never in stays out.
    s.conversations.create(bob.user.id, {
      id: newId("conversation"),
      botId: bob.bot.id,
      title: "bob alone",
      createdAt: T0 + 11,
      updatedAt: T0 + 11,
    });
    const ids = () =>
      s.conversations
        .listOthersWithBot(alice.bot.id, alice.user.id, 0)
        .map((c) => c.id);
    const one = () =>
      s.conversations.getOtherWithBot(alice.bot.id, alice.user.id, group.id, 0)
        ?.id;
    expect(ids()).toEqual([group.id]);
    expect(one()).toBe(group.id);
    // The shared bot answered once, then was removed: its answers stay, so does the read.
    s.runs.create(bob.user.id, {
      id: newId("run"),
      conversationId: group.id,
      botId: alice.bot.id,
      status: "succeeded",
      trigger: "user",
      startedAt: T0 + 20,
    });
    s.conversations.setParticipants(bob.user.id, group.id, []);
    expect(s.conversations.participants(bob.user.id, group.id)).toEqual([
      bob.bot.id,
    ]);
    expect(ids()).toEqual([group.id]);
    expect(one()).toBe(group.id);
  });

  test("owner-read skips a member's own chat whose bot delegated to the shared bot, but keeps a group the shared bot left before it ran (review 90 secd3 B1)", () => {
    const s = memoryStorage();
    const alice = seedTenant(s, "alice", "owner");
    const bob = seedTenant(s, "bob");
    s.bots.update(alice.user.id, alice.bot.id, {
      visibility: "shared",
      sharedWith: [bob.user.id],
    });
    // Bob's chat with his own bot, never a group: an H-41 delegate run to Alice's bot.
    const own = s.conversations.create(bob.user.id, {
      id: newId("conversation"),
      botId: bob.bot.id,
      title: "bob alone",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    s.runs.create(bob.user.id, {
      id: newId("run"),
      conversationId: own.id,
      botId: alice.bot.id,
      status: "succeeded",
      trigger: "delegation",
      startedAt: T0 + 20,
    });
    // A group the shared bot joined and left before it ever answered.
    const group = s.conversations.create(bob.user.id, {
      id: newId("conversation"),
      botId: bob.bot.id,
      title: "bob's group",
      participantBotIds: [bob.bot.id, alice.bot.id],
      createdAt: T0 + 11,
      updatedAt: T0 + 11,
    });
    s.conversations.setParticipants(bob.user.id, group.id, []);
    expect(
      s.conversations
        .listOthersWithBot(alice.bot.id, alice.user.id, 0)
        .map((c) => c.id),
    ).toEqual([group.id]);
    expect(
      s.conversations.getOtherWithBot(alice.bot.id, alice.user.id, own.id, 0),
    ).toBeNull();
    // Re-adding the removed bot restores it, and the visibility trigger checks it again.
    expect(
      s.conversations.setParticipants(bob.user.id, group.id, [alice.bot.id]),
    ).toEqual([bob.bot.id, alice.bot.id]);
    s.conversations.setParticipants(bob.user.id, group.id, []);
    s.bots.update(alice.user.id, alice.bot.id, { visibility: "personal" });
    expect(() =>
      s.conversations.setParticipants(bob.user.id, group.id, [alice.bot.id]),
    ).toThrow();
    expect(s.conversations.participants(bob.user.id, group.id)).toEqual([
      bob.bot.id,
    ]);
  });
});

describe("messages", () => {
  test("a streamed answer: created unfinished, grown, then finalised", () => {
    const { s, t, uid } = fresh();
    const id = newId("message");
    const created = s.messages.create(uid, {
      id,
      conversationId: t.conversation.id,
      role: "assistant",
      text: "",
      final: false,
      runId: t.run.id,
      deviceId: t.device.id,
      createdAt: T0 + 20,
    });
    expect(created).toMatchObject({
      final: false,
      runId: t.run.id,
      deviceId: t.device.id,
    });
    s.messages.update(uid, id, { text: "Hel" });
    const done = s.messages.update(uid, id, { text: "Hello!", final: true });
    expect(done).toMatchObject({
      text: "Hello!",
      final: true,
      role: "assistant",
    });
    expect(s.messages.get(uid, id)).toEqual(done);
  });

  test("list returns the most recent N, oldest first", () => {
    const { s, t, uid } = fresh();
    const ids = [t.message.id];
    for (let i = 0; i < 5; i++) {
      ids.push(
        s.messages.create(uid, {
          id: newId("message"),
          conversationId: t.conversation.id,
          role: i % 2 ? "assistant" : "user",
          text: `m${i}`,
          final: true,
          createdAt: T0 + 100 + i,
        }).id,
      );
    }
    expect(
      s.messages.listByConversation(uid, t.conversation.id).map((m) => m.id),
    ).toEqual(ids);
    expect(
      s.messages
        .listByConversation(uid, t.conversation.id, { limit: 2 })
        .map((m) => m.id),
    ).toEqual(ids.slice(-2));
  });

  test("messages with the same timestamp keep insertion order", () => {
    const { s, t, uid } = fresh();
    const made = [0, 1, 2].map((i) =>
      s.messages.create(uid, {
        id: newId("message"),
        conversationId: t.conversation.id,
        role: "user",
        text: `same-${i}`,
        final: true,
        createdAt: T0 + 500,
      }),
    );
    expect(
      s.messages
        .listByConversation(uid, t.conversation.id)
        .slice(-3)
        .map((m) => m.text),
    ).toEqual(made.map((m) => m.text));
  });

  test("recentBefore stops at the anchor, oldest first, and can filter by role and finality", () => {
    const { s, t, uid } = fresh();
    const make = (
      role: "user" | "assistant",
      text: string,
      createdAt: number,
      final = true,
    ) =>
      s.messages.create(uid, {
        id: newId("message"),
        conversationId: t.conversation.id,
        role,
        text,
        final,
        createdAt,
      });
    make("user", "older", T0 + 10);
    make("assistant", "the VM is shut off", T0 + 11);
    make("assistant", "still typing", T0 + 12, false);
    make("user", "tied with the anchor", T0 + 20);
    const anchor = make("user", "anchor", T0 + 20);
    make("user", "after the anchor", T0 + 30);

    const recent = (opts = {}) =>
      s.messages
        .recentBefore(uid, t.conversation.id, anchor.id, opts)
        .map((m) => m.text);
    expect(recent({ limit: 5 })).toEqual([
      t.message.text,
      "older",
      "the VM is shut off",
      "still typing",
      "tied with the anchor",
    ]);
    expect(recent({ limit: 2 })).toEqual([
      "still typing",
      "tied with the anchor",
    ]);
    expect(recent({ role: "user" })).toEqual([
      t.message.text,
      "older",
      "tied with the anchor",
    ]);
    expect(recent({ role: "assistant", finalOnly: true })).toEqual([
      "the VM is shut off",
    ]);
    // The anchor itself is never returned, even when it is the oldest message.
    expect(recent({ limit: 10 })).not.toContain("anchor");
    // An anchor that isn't a message at all finds nothing.
    expect(
      s.messages.recentBefore(uid, t.conversation.id, newId("message"), {
        limit: 10,
      }),
    ).toHaveLength(0);
  });

  test("role and conversation are immutable; oversized text is refused", () => {
    const { s, t, uid } = fresh();
    expect(() =>
      s.messages.update(uid, t.message.id, { role: "system" } as never),
    ).toThrow(/can't be updated/);
    expect(() =>
      s.messages.update(uid, t.message.id, { text: "x".repeat(64_001) }),
    ).toThrow(StorageError);
    expect(s.messages.delete(uid, t.message.id)).toBe(true);
  });

  test("hasFinalForRun needs a final assistant answer in the run's own conversation", () => {
    const { s, t, uid } = fresh();
    expect(s.messages.hasFinalForRun(uid, t.conversation.id, t.run.id)).toBe(
      false,
    );
    // A streaming answer is not final yet.
    const message = s.messages.create(uid, {
      id: newId("message"),
      conversationId: t.conversation.id,
      role: "assistant",
      text: "",
      final: false,
      runId: t.run.id,
      createdAt: T0 + 20,
    });
    expect(s.messages.hasFinalForRun(uid, t.conversation.id, t.run.id)).toBe(
      false,
    );
    s.messages.update(uid, message.id, { text: "done", final: true });
    expect(s.messages.hasFinalForRun(uid, t.conversation.id, t.run.id)).toBe(
      true,
    );
    // A message carrying the run id in another conversation does not count.
    const other = s.conversations.create(uid, {
      id: newId("conversation"),
      botId: t.bot.id,
      title: "other",
      createdAt: T0 + 21,
      updatedAt: T0 + 21,
    });
    expect(s.messages.hasFinalForRun(uid, other.id, t.run.id)).toBe(false);
  });
});

describe("runs", () => {
  test("a new run is untainted, user-triggered, with no taint sources (protocol defaults)", () => {
    const { t } = fresh();
    expect(t.run.tainted).toBe(false);
    expect(t.run.taintSources).toEqual([]);
    expect(t.run.trigger).toBe("user");
    expect(t.run.finishedAt).toBeUndefined();
  });

  test("lifecycle update and round trip of every optional field", () => {
    const { s, t, uid } = fresh();
    const done = s.runs.update(uid, t.run.id, {
      status: "succeeded",
      finishedAt: T0 + 50,
      usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 2 },
      model: { providerId: t.provider.id, model: "m1" },
    });
    expect(done).toMatchObject({
      status: "succeeded",
      finishedAt: T0 + 50,
      usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 2 },
      model: { providerId: t.provider.id, model: "m1" },
      triggerMessageId: t.message.id,
    });
    expect(s.runs.get(uid, t.run.id)).toEqual(done);
    // The usage of a finished run can still be corrected; its status can't.
    expect(
      s.runs.update(uid, t.run.id, {
        usage: { inputTokens: 11, outputTokens: 5 },
      })?.usage?.inputTokens,
    ).toBe(11);
  });

  test("delegated and routine runs keep trigger, parent and origin", () => {
    const { s, t, uid } = fresh();
    const child = s.runs.create(uid, {
      id: newId("run"),
      conversationId: t.conversation.id,
      botId: t.bot.id,
      status: "queued",
      trigger: "delegation",
      parentRunId: t.run.id,
      originDeviceId: t.device.id,
      startedAt: T0 + 60,
    });
    expect(child).toMatchObject({
      trigger: "delegation",
      parentRunId: t.run.id,
      originDeviceId: t.device.id,
    });
    expect(child.triggerMessageId).toBeUndefined();
  });

  test("list filters by conversation and status", () => {
    const { s, t, uid } = fresh();
    const other = s.conversations.create(uid, {
      id: newId("conversation"),
      botId: t.bot.id,
      title: "other",
      createdAt: T0 + 70,
      updatedAt: T0 + 70,
    });
    const r2 = s.runs.create(uid, {
      id: newId("run"),
      conversationId: other.id,
      botId: t.bot.id,
      status: "awaiting_approval",
      startedAt: T0 + 71,
    });
    expect(s.runs.list(uid).map((r) => r.id)).toEqual([r2.id, t.run.id]);
    expect(
      s.runs.list(uid, { conversationId: other.id }).map((r) => r.id),
    ).toEqual([r2.id]);
    expect(
      s.runs.list(uid, { statuses: ["running"] }).map((r) => r.id),
    ).toEqual([t.run.id]);
    expect(
      s.runs
        .list(uid, { statuses: ["running", "awaiting_approval"] })
        .map((r) => r.id),
    ).toEqual([r2.id, t.run.id]);
    expect(s.runs.list(uid, { statuses: [] })).toEqual([]);
    expect(
      s.runs.list(uid, { conversationId: other.id, statuses: ["running"] }),
    ).toEqual([]);
  });

  describe("rules the data layer enforces", () => {
    test("taint is sticky: it can be added, never cleared", () => {
      const { s, t, uid } = fresh();
      const tainted = s.runs.update(uid, t.run.id, {
        tainted: true,
        taintSources: ["web"],
      });
      expect(tainted).toMatchObject({ tainted: true, taintSources: ["web"] });

      const err = storageError(() =>
        s.runs.update(uid, t.run.id, { tainted: false }),
      );
      expect(err.code).toBe("invariant");
      expect(err.message).toMatch(/taint/);
      expect(s.runs.get(uid, t.run.id)?.tainted).toBe(true);

      // Sources can grow, but not shrink.
      expect(
        s.runs.update(uid, t.run.id, { taintSources: ["web", "file"] })
          ?.taintSources,
      ).toEqual(["web", "file"]);
      expect(
        storageError(() =>
          s.runs.update(uid, t.run.id, { taintSources: ["file"] }),
        ).code,
      ).toBe("invariant");
      expect(
        storageError(() => s.runs.update(uid, t.run.id, { taintSources: [] }))
          .code,
      ).toBe("invariant");
      expect(s.runs.get(uid, t.run.id)?.taintSources).toEqual(["web", "file"]);
    });

    test("a finished run stays finished", () => {
      const { s, t, uid } = fresh();
      for (const terminal of ["succeeded", "failed", "cancelled"] as const) {
        const r = s.runs.create(uid, {
          id: newId("run"),
          conversationId: t.conversation.id,
          botId: t.bot.id,
          status: "running",
          startedAt: T0,
        });
        s.runs.update(uid, r.id, { status: terminal, finishedAt: T0 + 1 });
        expect(
          storageError(() => s.runs.update(uid, r.id, { status: "running" }))
            .code,
        ).toBe("invariant");
        // Re-stating the same status is fine; any other status is not.
        expect(s.runs.update(uid, r.id, { status: terminal })?.status).toBe(
          terminal,
        );
        for (const other of RUN_STATUSES) {
          if (other === terminal) continue;
          expect(
            storageError(() => s.runs.update(uid, r.id, { status: other }))
              .code,
          ).toBe("invariant");
        }
      }
    });
  });
});

describe("trace steps", () => {
  const stepOf = (t: Tenant, i: number): TraceStep => t.steps[i] as TraceStep;

  test("every kind round-trips, with the protocol's defaults for tool results", () => {
    const { s, t, uid } = fresh();
    expect(stepOf(t, 0)).toMatchObject({
      kind: "reasoning",
      text: "thinking",
      index: 0,
    });
    expect(stepOf(t, 1)).toMatchObject({
      kind: "tool_call",
      tool: "files_list",
      args: { path: "~" },
      deviceId: t.device.id,
      risk: "read",
    });
    expect(stepOf(t, 2)).toMatchObject({
      kind: "tool_result",
      status: "ok",
      output: "a\nb\n",
      truncated: false,
      trust: "untrusted",
      endedAt: T0 + 7,
    });
    const note = s.traceSteps.put(uid, {
      runId: t.run.id,
      conversationId: t.conversation.id,
      id: newId("traceStep"),
      index: 3,
      kind: "note",
      level: "warn",
      text: "slow tool",
      startedAt: T0 + 8,
      usage: { inputTokens: 1, outputTokens: 2 },
    });
    expect(note.usage).toEqual({ inputTokens: 1, outputTokens: 2 });
    for (const step of [...t.steps, note]) {
      expect(s.traceSteps.get(uid, step.id)).toEqual(step);
    }
    expect(s.traceSteps.listForRun(uid, t.run.id)).toEqual([...t.steps, note]);
  });

  test("a tool_result keeps its trust label, source and error", () => {
    const { s, t, uid } = fresh();
    const call = stepOf(t, 1) as Extract<TraceStep, { kind: "tool_call" }>;
    const r = s.traceSteps.put(uid, {
      runId: t.run.id,
      conversationId: t.conversation.id,
      id: newId("traceStep"),
      index: 3,
      kind: "tool_result",
      callId: call.callId,
      status: "error",
      output: "boom",
      truncated: true,
      exitCode: 2,
      error: { code: "EXIT", message: "exited with 2" },
      trust: "untrusted",
      source: "shell",
      startedAt: T0 + 9,
    });
    expect(s.traceSteps.get(uid, r.id)).toMatchObject({
      status: "error",
      truncated: true,
      exitCode: 2,
      error: { code: "EXIT", message: "exited with 2" },
      source: "shell",
    });
  });

  test("put is an upsert keyed by id: a step is written again when it ends", () => {
    const { s, t, uid } = fresh();
    const first = stepOf(t, 1) as Extract<TraceStep, { kind: "tool_call" }>;
    const { endedAt: _ignored, ...input } = first;
    const ended = s.traceSteps.put(uid, {
      ...input,
      endedAt: T0 + 99,
      usage: { inputTokens: 3, outputTokens: 4 },
    });
    expect(ended).toMatchObject({ id: first.id, endedAt: T0 + 99 });
    expect(s.traceSteps.listForRun(uid, t.run.id)).toHaveLength(t.steps.length);
  });

  test("an id can't be reused for a different step", () => {
    const { s, t, uid } = fresh();
    const first = stepOf(t, 0);
    const clash = (patch: Record<string, unknown>) =>
      storageError(() =>
        s.traceSteps.put(uid, {
          runId: t.run.id,
          conversationId: t.conversation.id,
          id: first.id,
          index: 0,
          kind: "reasoning",
          text: "x",
          startedAt: T0 + 4,
          ...patch,
        } as never),
      );
    expect(clash({ kind: "note", level: "info" }).code).toBe("invariant");
    expect(clash({ index: 9 }).code).toBe("invariant");
    expect(clash({ startedAt: T0 + 1 }).code).toBe("invariant");
    expect(s.traceSteps.get(uid, first.id)).toEqual(first);
  });

  test("a large tool output is stored whole", () => {
    const { s, t, uid } = fresh();
    const big = "x".repeat(128_000);
    const r = s.traceSteps.put(uid, {
      runId: t.run.id,
      conversationId: t.conversation.id,
      id: newId("traceStep"),
      index: 3,
      kind: "tool_result",
      callId: newId("toolCall"),
      status: "ok",
      output: big,
      startedAt: T0 + 9,
    });
    expect(
      (s.traceSteps.get(uid, r.id) as { output: string }).output,
    ).toHaveLength(128_000);
    expect(() =>
      s.traceSteps.put(uid, {
        ...r,
        id: newId("traceStep"),
        output: `${big}x`,
      } as never),
    ).toThrow(StorageError);
  });

  test("delete", () => {
    const { s, t, uid } = fresh();
    expect(s.traceSteps.delete(uid, stepOf(t, 0).id)).toBe(true);
    expect(s.traceSteps.get(uid, stepOf(t, 0).id)).toBeNull();
    expect(s.traceSteps.delete(uid, stepOf(t, 0).id)).toBe(false);
  });
});

describe("approvals", () => {
  test("round trip", () => {
    const { s, t, uid } = fresh();
    expect(t.approval).toMatchObject({
      status: "pending",
      risk: "write",
      reason: "policy",
      args: { path: "hello.txt" },
      argsHash: ARGS_HASH,
      deviceId: t.device.id,
    });
    expect(t.approval.decidedBy).toBeUndefined();
    expect(s.approvals.get(uid, t.approval.id)).toEqual(t.approval);
  });

  test("resolve settles a pending approval, and only once (INV-13)", () => {
    const { s, t, uid } = fresh();
    const approved = s.approvals.resolve(uid, t.approval.id, {
      status: "approved",
      decidedBy: uid,
      decidedAt: T0 + 100,
      scope: "once",
      userVerified: true,
    });
    expect(approved).toMatchObject({
      status: "approved",
      decidedBy: uid,
      decidedAt: T0 + 100,
      scope: "once",
      userVerified: true,
    });

    // A second decision, in either direction, is refused and changes nothing.
    for (const status of [
      "approved",
      "denied",
      "expired",
      "cancelled",
    ] as const) {
      expect(
        s.approvals.resolve(uid, t.approval.id, {
          status,
          decidedBy: uid,
          decidedAt: T0 + 200,
          scope: "always_device",
        }),
      ).toBeNull();
    }
    expect(s.approvals.get(uid, t.approval.id)).toEqual(approved);
  });

  test("resolve of an unknown approval is null; 'pending' is not a resolution", () => {
    const { s, t, uid } = fresh();
    expect(
      s.approvals.resolve(uid, newId("approval"), {
        status: "denied",
        decidedAt: T0,
      }),
    ).toBeNull();
    expect(
      storageError(() =>
        s.approvals.resolve(uid, t.approval.id, {
          status: "pending" as never,
          decidedAt: T0,
        }),
      ).code,
    ).toBe("invalid_input");
    expect(s.approvals.get(uid, t.approval.id)?.status).toBe("pending");
  });

  test("a system expiry needs no approver", () => {
    const { s, t, uid } = fresh();
    expect(
      s.approvals.resolve(uid, t.approval.id, {
        status: "expired",
        decidedAt: T0 + 61_000,
      }),
    ).toMatchObject({ status: "expired", decidedAt: T0 + 61_000 });
  });

  test("list filters by status and run, newest first", () => {
    const { s, t, uid } = fresh();
    const second = s.approvals.create(uid, {
      id: newId("approval"),
      runId: t.run.id,
      conversationId: t.conversation.id,
      callId: newId("toolCall"),
      tool: "shell",
      risk: "exec",
      summary: "Run ls",
      args: { command: "ls" },
      argsHash: ARGS_HASH,
      reason: "tainted",
      status: "pending",
      createdAt: T0 + 20,
      expiresAt: T0 + 60_000,
    });
    s.approvals.resolve(uid, t.approval.id, {
      status: "denied",
      decidedAt: T0 + 30,
    });
    expect(s.approvals.list(uid).map((a) => a.id)).toEqual([
      second.id,
      t.approval.id,
    ]);
    expect(
      s.approvals.list(uid, { status: "pending" }).map((a) => a.id),
    ).toEqual([second.id]);
    expect(
      s.approvals.list(uid, { status: "denied" }).map((a) => a.id),
    ).toEqual([t.approval.id]);
    expect(s.approvals.list(uid, { runId: t.run.id })).toHaveLength(2);
    expect(s.approvals.list(uid, { runId: newId("run") })).toEqual([]);
    expect(s.approvals.delete(uid, second.id)).toBe(true);
  });

  test("claim succeeds before expiry and is refused once expires_at passes (H-77)", () => {
    const { s, t, uid } = fresh();
    // The seeded approval expiresAt is T0 + 60_000; approve it.
    const approved = s.approvals.resolve(uid, t.approval.id, {
      status: "approved",
      decidedBy: uid,
      decidedAt: T0 + 10,
      scope: "once",
    });
    expect(approved).not.toBeNull();
    expect(s.approvals.claim(uid, t.approval.id, T0 + 10)).toBe(true);

    // A second approval with an already-passed expires_at: claim is denied.
    const stale = s.approvals.create(uid, {
      id: newId("approval"),
      runId: t.run.id,
      conversationId: t.conversation.id,
      callId: newId("toolCall"),
      deviceId: t.device.id,
      tool: "files_write",
      risk: "write",
      summary: "Write y",
      args: { path: "y" },
      argsHash: ARGS_HASH,
      reason: "policy",
      status: "approved",
      decidedBy: uid,
      decidedAt: T0 + 10,
      scope: "once",
      createdAt: T0 + 10,
      expiresAt: T0 + 10,
    });
    // Exactly at expires_at is already too late (`<`, not `<=`).
    expect(s.approvals.claim(uid, stale.id, T0 + 10)).toBe(false);
    expect(s.approvals.claim(uid, stale.id, T0 + 1_000_000)).toBe(false);
  });
});

describe("events", () => {
  const msgEvent = (t: Tenant, ts = T0) => ({
    ts,
    type: "message.created" as const,
    data: { message: t.message },
  });

  test("seq is per user, strictly increasing, from 1", () => {
    const s = memoryStorage();
    const a = seedTenant(s, "alice", "owner"); // one event already appended by seedTenant
    const b = seedTenant(s, "bob");
    expect(a.event.seq).toBe(1);
    expect(b.event.seq).toBe(1); // bob's own counter, not alice's
    expect(s.events.append(a.user.id, msgEvent(a)).seq).toBe(2);
    expect(s.events.append(a.user.id, msgEvent(a)).seq).toBe(3);
    expect(s.events.append(b.user.id, msgEvent(b)).seq).toBe(2);
    expect(s.events.headSeq(a.user.id)).toBe(3);
    expect(s.events.headSeq(b.user.id)).toBe(2);
    expect(s.events.headSeq(newId("user"))).toBe(0);
  });

  test("list replays from a cursor, in order, with a page size", () => {
    const { s, t, uid } = fresh();
    for (let i = 0; i < 4; i++) s.events.append(uid, msgEvent(t, T0 + i));
    expect(s.events.list(uid).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(s.events.list(uid, { after: 2 }).map((e) => e.seq)).toEqual([
      3, 4, 5,
    ]);
    expect(s.events.list(uid, { after: 5 })).toEqual([]);
    expect(s.events.list(uid, { after: 99 })).toEqual([]);
    expect(
      s.events.list(uid, { after: 1, limit: 2 }).map((e) => e.seq),
    ).toEqual([2, 3]);
    expect(() => s.events.list(uid, { after: -1 })).toThrow(StorageError);
    expect(s.events.list(uid)[0]).toEqual({ ...t.event });
  });

  test("seq never goes backwards, even after the log is purged", () => {
    const { s, t, uid } = fresh();
    s.events.append(uid, msgEvent(t));
    expect(s.events.headSeq(uid)).toBe(2);
    s.db.query("DELETE FROM events WHERE user_id = ?").run(uid);
    expect(s.events.list(uid)).toEqual([]);
    expect(s.events.oldestSeq(uid)).toBeNull();
    expect(s.events.headSeq(uid)).toBe(2);
    expect(s.events.append(uid, msgEvent(t)).seq).toBe(3);
    expect(s.events.oldestSeq(uid)).toBe(3);
  });

  test("an append rolls back with its transaction (seq included)", () => {
    const { s, t, uid } = fresh();
    expect(() =>
      s.db.transaction(() => {
        s.events.append(uid, msgEvent(t));
        s.messages.update(uid, t.message.id, { text: "changed" });
        throw new Error("abort");
      })(),
    ).toThrow("abort");
    expect(s.events.headSeq(uid)).toBe(1);
    expect(s.events.list(uid)).toHaveLength(1);
    expect(s.messages.get(uid, t.message.id)?.text).toBe(t.message.text);
  });

  test("events are validated by the protocol schema; unknown fields are stripped", () => {
    const { s, t, uid } = fresh();
    expect(() =>
      s.events.append(uid, {
        ts: T0,
        type: "message.created",
        data: {},
      } as never),
    ).toThrow(StorageError);
    expect(() =>
      s.events.append(uid, { ts: T0, type: "nope.created", data: {} } as never),
    ).toThrow(StorageError);
    const withExtra = s.events.append(uid, {
      ts: T0,
      type: "message.created",
      data: { message: t.message, extra: "x" },
    } as never);
    expect(withExtra.data).toEqual({ message: t.message });
    expect(s.events.headSeq(uid)).toBe(2); // the invalid ones didn't consume a seq
  });

  test("every event type carrying an entity is accepted for its owner", () => {
    const { s, t, uid } = fresh();
    const step = t.steps[0] as TraceStep;
    const events = [
      { type: "conversation.created", data: { conversation: t.conversation } },
      { type: "conversation.updated", data: { conversation: t.conversation } },
      {
        type: "conversation.deleted",
        data: { conversationId: t.conversation.id },
      },
      { type: "message.updated", data: { message: t.message } },
      { type: "run.started", data: { run: t.run } },
      { type: "run.updated", data: { run: t.run } },
      { type: "run.finished", data: { run: t.run } },
      { type: "trace.step", data: { step } },
      { type: "approval.requested", data: { approval: t.approval } },
      { type: "approval.resolved", data: { approval: t.approval } },
      {
        type: "device.status",
        data: { deviceId: t.device.id, status: "online" },
      },
      { type: "device.updated", data: { device: t.device } },
    ];
    for (const e of events) {
      const stored = s.events.append(uid, { ts: T0, ...e } as never);
      expect(stored.type).toBe(e.type as never);
    }
    expect(s.events.list(uid)).toHaveLength(events.length + 1);
  });

  test("conversation_id is recorded for per-conversation purges (G7)", () => {
    const { s, t, uid } = fresh();
    s.events.append(uid, { ts: T0, type: "run.started", data: { run: t.run } });
    s.events.append(uid, {
      ts: T0,
      type: "device.status",
      data: { deviceId: t.device.id, status: "online" },
    });
    const rows = s.db
      .query(
        "SELECT type, conversation_id FROM events WHERE user_id = ? ORDER BY seq",
      )
      .all(uid);
    expect(rows).toEqual([
      { type: "message.created", conversation_id: t.conversation.id },
      { type: "run.started", conversation_id: t.conversation.id },
      { type: "device.status", conversation_id: null },
    ]);
  });
});

describe("stored data that fails the protocol schema is detected, never returned", () => {
  const CANARY = "CANARY-value-that-must-not-leak";

  type Case = [
    name: string,
    corrupt: (s: ReturnType<typeof memoryStorage>, t: Tenant) => void,
    read: (s: ReturnType<typeof memoryStorage>, t: Tenant) => unknown,
    expectInMessage: RegExp,
  ];
  const cases: Case[] = [
    [
      "user role",
      (s, t) =>
        s.db
          .query("UPDATE users SET role = ? WHERE id = ?")
          .run(CANARY, t.user.id),
      (s, t) => s.users.get(t.user.id),
      /role/,
    ],
    [
      "device policy (valid JSON, wrong shape)",
      (s, t) =>
        s.db
          .query("UPDATE devices SET policy = ? WHERE id = ?")
          .run(JSON.stringify({ read: CANARY }), t.device.id),
      (s, t) => s.devices.get(t.user.id, t.device.id),
      /policy/,
    ],
    [
      "device kind",
      (s, t) =>
        s.db
          .query("UPDATE devices SET kind = ? WHERE id = ?")
          .run(CANARY, t.device.id),
      (s, t) => s.devices.list(t.user.id),
      /kind/,
    ],
    [
      "device info",
      (s, t) =>
        s.db
          .query("UPDATE devices SET info = ? WHERE id = ?")
          .run(JSON.stringify({ os: CANARY }), t.device.id),
      (s, t) => s.devices.get(t.user.id, t.device.id),
      /info/,
    ],
    [
      "provider base URL scheme",
      (s, t) =>
        s.db
          .query("UPDATE providers SET base_url = ? WHERE id = ?")
          .run("javascript:alert(1)", t.provider.id),
      (s, t) => s.providers.get(t.user.id, t.provider.id),
      /baseUrl/,
    ],
    [
      "bot tools",
      (s, t) =>
        s.db
          .query("UPDATE bots SET tools = ? WHERE id = ?")
          .run(JSON.stringify([CANARY]), t.bot.id),
      (s, t) => s.bots.list(t.user.id),
      /tools/,
    ],
    [
      "bot visibility",
      (s, t) =>
        s.db
          .query("UPDATE bots SET visibility = ? WHERE id = ?")
          .run(CANARY, t.bot.id),
      (s, t) => s.bots.getVisible(t.user.id, t.bot.id),
      /visibility/,
    ],
    [
      "message role",
      (s, t) =>
        s.db
          .query("UPDATE messages SET role = ? WHERE id = ?")
          .run(CANARY, t.message.id),
      (s, t) => s.messages.listByConversation(t.user.id, t.conversation.id),
      /role/,
    ],
    [
      "run status",
      (s, t) =>
        s.db
          .query("UPDATE runs SET status = ? WHERE id = ?")
          .run(CANARY, t.run.id),
      (s, t) => s.runs.get(t.user.id, t.run.id),
      /status/,
    ],
    [
      "run taint sources",
      (s, t) =>
        s.db
          .query("UPDATE runs SET taint_sources = ? WHERE id = ?")
          .run(JSON.stringify([CANARY]), t.run.id),
      (s, t) => s.runs.list(t.user.id),
      /taintSources/,
    ],
    [
      "trace step data",
      (s, t) =>
        s.db
          .query("UPDATE trace_steps SET data = ? WHERE id = ?")
          .run(
            JSON.stringify({ text: 5, extra: CANARY }),
            (t.steps[0] as TraceStep).id,
          ),
      (s, t) => s.traceSteps.listForRun(t.user.id, t.run.id),
      /text/,
    ],
    [
      "trace step kind",
      (s, t) =>
        s.db
          .query("UPDATE trace_steps SET kind = ? WHERE id = ?")
          .run("tool_call", (t.steps[0] as TraceStep).id),
      (s, t) => s.traceSteps.get(t.user.id, (t.steps[0] as TraceStep).id),
      /./,
    ],
    [
      "approval args hash",
      (s, t) =>
        s.db
          .query("UPDATE approvals SET args_hash = ? WHERE id = ?")
          .run(CANARY, t.approval.id),
      (s, t) => s.approvals.get(t.user.id, t.approval.id),
      /argsHash/,
    ],
    [
      "event type",
      (s, t) =>
        s.db
          .query("UPDATE events SET type = ? WHERE user_id = ?")
          .run(CANARY, t.user.id),
      (s, t) => s.events.list(t.user.id),
      /./,
    ],
    [
      "event data",
      (s, t) =>
        s.db
          .query("UPDATE events SET data = ? WHERE user_id = ?")
          .run(JSON.stringify({ message: { text: CANARY } }), t.user.id),
      (s, t) => s.events.list(t.user.id),
      /message/,
    ],
  ];

  for (const [name, corrupt, read, expected] of cases) {
    test(name, () => {
      const s = memoryStorage();
      const t = seedTenant(s, "alice", "owner");
      corrupt(s, t);
      const err = storageError(() => read(s, t));
      expect(err.code).toBe("invalid_data");
      expect(err.message).toMatch(expected);
      // The message names where, never what.
      expect(err.message).not.toContain(CANARY);
    });
  }

  test("JSON that doesn't even parse is detected too", () => {
    const s = memoryStorage();
    const t = seedTenant(s, "alice", "owner");
    s.db.exec("PRAGMA ignore_check_constraints = ON"); // simulate a file edited outside the Hub
    s.db
      .query("UPDATE devices SET policy = '{broken' WHERE id = ?")
      .run(t.device.id);
    s.db.exec("PRAGMA ignore_check_constraints = OFF");
    const err = storageError(() => s.devices.get(t.user.id, t.device.id));
    expect(err.code).toBe("invalid_data");
    expect(err.message).toMatch(/unparseable JSON in policy/);
  });

  test("one corrupt row fails a whole list (it fails closed)", () => {
    const s = memoryStorage();
    const t = seedTenant(s, "alice", "owner");
    s.devices.create(t.user.id, {
      id: newId("device"),
      name: "second",
      kind: "server",
      status: "offline",
      createdAt: T0 + 1,
    });
    s.db
      .query("UPDATE devices SET status = 'weird' WHERE id = ?")
      .run(t.device.id);
    expect(storageError(() => s.devices.list(t.user.id)).code).toBe(
      "invalid_data",
    );
  });
});
